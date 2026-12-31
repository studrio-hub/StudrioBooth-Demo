/*
 * GALLERY.JS — FotoShare-style carousel gallery for g/index.html.
 *
 * Media items shown (in order):
 *   1. Photo strip (finalStripUrl)          → label "Photo Strip"
 *   2. Individual photos × up to 4          → label "Photo 1" … "Photo 4"
 *   3. Stitched video (finalStripVideoUrl)  → label "Video"
 *
 * One download button (top-right corner) sits fixed over the carousel — it does not move when
 * slides swipe — and always downloads the item currently on screen.
 *
 * Download behavior — identical on every platform, no UA branching:
 *   fetch the file → get a blob → hand it to saveBlob(), which prefers the
 *   Web Share API (navigator.share with a File) when the browser supports
 *   sharing files, and falls back to a plain <a download> blob trigger
 *   everywhere else (mainly desktop browsers, which don't support sharing
 *   files). Web Share is what gives iOS a genuine native "Save Image" /
 *   "Save Video" action — no new tab, no long-press, no custom hint sheet.
 *
 * Carousel: pointer-drag swipe + filmstrip thumbnails (no arrow buttons). The track slides with a
 * CSS transform and an ease-out transition; keyboard left/right arrows also work on desktop.
 * Individual photos are shown full width; the video strip autoplays in a silent loop with no
 * controls or play button.
 *
 * URL format: https://studrio.cc/g/#<sessionId>
 *
 * Expiry: galleries last 72 hours from the session's creation time. A live
 * countdown pill shows ONE unit at a time — hours ("Expires in 60 Hours"), then once under an
 * hour minutes, then once under a minute seconds — instead of the full h/m/s string; once it
 * reaches 0 — or the link is opened after that point — the page shows
 * "This gallery has expired." instead of the media or "Gallery not found".
 * Creation time comes from the session row (created_at) when available;
 * otherwise it is decoded from the session id itself (the kiosk generates
 * ids as Date.now().toString(36)), which keeps the expired message working
 * even after the session row has been cleaned up.
 */

(function () {
  "use strict";

  // ── DOM refs ──────────────────────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);
  const els = {
    page:        $("galleryPage"),
    loading:     $("galleryLoading"),
    notFound:    $("galleryNotFound"),
    note:        $("galleryNote"),
    expiryBadge: $("galleryExpiryBadge"),
    expiryText:  $("galleryExpiryText"),
    toast:       $("galleryToast"),
    carousel:    $("galleryCarousel"),
    filmstrip:   $("galleryFilmstrip"),
    wrap:        document.querySelector(".gallery-carousel-wrap"),
    footer:      document.querySelector(".gallery-footer")
  };

  // ── Slide / item state ────────────────────────────────────────────────────
  const _loadedSlides = new Set();   // slide indexes whose image has finished loading
  let _loadTimer = null;
  let _items   = [];   // { type, url, label, mimeExt }
  let _current = 0;
  let _dlBtn  = null;   // the one fixed download button (created in render())

  // ── Expiry ────────────────────────────────────────────────────────────────
  const EXPIRY_MS = 72 * 60 * 60 * 1000;
  let _countdownTimer = null;
  let _expiresAt = null;

  // Session ids are Date.now().toString(36) — decode back to a timestamp.
  // Anything that doesn't decode to a plausible date returns null.
  function createdMsFromId(id) {
    if (!id || !/^[0-9a-z]+$/i.test(id)) return null;
    const n = parseInt(id, 36);
    if (!isFinite(n)) return null;
    if (n < Date.UTC(2020, 0, 1) || n > Date.now() + 24 * 60 * 60 * 1000) return null;
    return n;
  }

  function createdMsFromData(data) {
    const raw = data && (data.createdAt || data.created_at || data.takenAt || data.taken_at);
    const t = raw ? new Date(raw).getTime() : NaN;
    return isFinite(t) ? t : null;
  }

  function pad2(n) { return String(n).padStart(2, "0"); }

  function _tickCountdown() {
    const remaining = _expiresAt - Date.now();
    if (remaining <= 0) {
      showExpired();
      return;
    }
    const totalSec = Math.floor(remaining / 1000);
    // hours → then minutes → then seconds (one unit at a time, rounded down)
    let value, unit;
    if (totalSec >= 3600)     { value = Math.floor(totalSec / 3600); unit = "Hour"; }
    else if (totalSec >= 60)  { value = Math.floor(totalSec / 60);   unit = "Minute"; }
    else                      { value = Math.max(1, totalSec);       unit = "Second"; }
    if (els.expiryText) els.expiryText.textContent = `Expires in ${value} ${unit}${value === 1 ? "" : "s"}`;
  }

  function startCountdown(createdMs) {
    _expiresAt = createdMs + EXPIRY_MS;
    if (els.expiryBadge) els.expiryBadge.hidden = false;
    _tickCountdown();
    clearInterval(_countdownTimer);
    _countdownTimer = setInterval(_tickCountdown, 1000);
  }

  function isExpired(createdMs) {
    return createdMs != null && Date.now() - createdMs >= EXPIRY_MS;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function extOf(url, fallback) {
    const m = /\.([a-zA-Z0-9]+)(?:\?[^.]*)?$/.exec(url || "");
    return m ? m[1].toLowerCase() : fallback;
  }

  function showToast(msg, duration = 2800) {
    if (!els.toast) return;
    els.toast.textContent = msg;
    els.toast.classList.add("is-visible");
    clearTimeout(els.toast._timer);
    els.toast._timer = setTimeout(() => els.toast.classList.remove("is-visible"), duration);
  }

  // ── Download logic ────────────────────────────────────────────────────────
  /*
   * Same fetch → blob → save call on every platform; no UA branching, no
   * popup, no instructions. saveBlob() below is what actually adapts to
   * what the platform supports.
   */
  async function downloadItem(item, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("is-downloading");

    // Swap icon → spinner
    const iconEl = btn.querySelector(".gallery-dl-icon");
    const spinEl = btn.querySelector(".gallery-dl-spinner");
    if (iconEl) iconEl.style.display = "none";
    if (spinEl) spinEl.style.display = "";

    try {
      const res = await fetch(item.url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const filename = `studrio-${item.label.replace(/\s+/g, "-").toLowerCase()}.${item.mimeExt}`;
      await saveBlob(blob, filename, item.type);
    } catch (e) {
      console.error("[gallery] Download failed:", e);
      showToast("Download failed — tap to retry");
    } finally {
      // Restore icon
      if (iconEl) iconEl.style.display = "";
      if (spinEl) spinEl.style.display = "none";
      btn.disabled = false;
      btn.classList.remove("is-downloading");
    }
  }

  /*
   * Saves an already-fetched blob to the device.
   *
   * Minor Fix — iOS: the previous version opened the blob in a new tab and
   * showed a "long-press → Add to Photos / Save to Files" hint sheet,
   * because a plain <a download> click doesn't reliably save on iOS
   * Safari. Popping a tab after an async fetch also broke the user-gesture
   * chain half the time, so guests saw the hint but nothing actually saved.
   *
   * Real fix: hand the file straight to the OS via the Web Share API
   * (navigator.share with a File). Where that's supported — iOS Safari and
   * Android Chrome both support sharing files — it opens the native share
   * sheet with a genuine "Save Image" / "Save to Photos" action, no custom
   * message needed at all. Desktop browsers generally don't support
   * sharing files, so they transparently fall through to the same
   * <a download> blob trigger every platform already used for the normal
   * (non-iOS) case. Same button, same click handler, same code path
   * everywhere — only the OS-level save mechanism adapts.
   */
  // iPhone / iPad (incl. iPadOS, which reports itself as a Mac with a touch screen).
  function _isIOS() {
    const ua = navigator.userAgent || "";
    return /iPad|iPhone|iPod/.test(ua) ||
           (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  }

  /*
   * iOS only: hand the file to the OS share sheet ("Save Image" / "Save to
   * Photos"), because <a download> doesn't reliably save on iOS Safari.
   *
   * Android (and desktop) do NOT use the share sheet: there the button must
   * download immediately. Android Chrome supports sharing files too, which
   * is what used to open the share sheet instead of saving, so the share
   * path is now restricted to iOS and everything else goes straight to the
   * <a download> blob save below.
   */
  async function saveBlob(blob, filename, type) {
    if (_isIOS()) {
      try {
        const file = new File([blob], filename, { type: blob.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({ files: [file] });
            return; // saved via the native share sheet
          } catch (err) {
            // AbortError = the guest dismissed the share sheet themselves --
            // that's a cancel, not a failure; don't fall back or show an error.
            if (err && err.name === "AbortError") return;
            // Any other share failure: fall through to the anchor download.
          }
        }
      } catch (e) {
        // File/share construction unsupported in this browser -- fall through.
      }
    }

    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoking too soon can truncate the save on slower devices or large
    // video files, before the browser's own download manager has finished
    // reading it — give it headroom.
    setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
    showToast(type === "video" ? "Video saved" : "Photo saved");
  }

  // ── Download button HTML ──────────────────────────────────────────────────
  function _makeDownloadBtn() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gallery-slide-download";
    btn.setAttribute("aria-label", "Download");
    btn.innerHTML = `
      <svg class="gallery-dl-icon" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2.5"
           stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3v13M7 11l5 5 5-5"/>
        <path d="M5 21h14"/>
      </svg>
      <div class="gallery-dl-spinner" style="display:none;"></div>`;
    btn.addEventListener("click", () => {
      const it = _items[_current];
      if (it) downloadItem(it, btn);
    });
    return btn;
  }

  // ── Build slides ──────────────────────────────────────────────────────────
  function _buildSlide(item, index, total) {
    const slide = document.createElement("div");
    slide.className = "gallery-slide";
    if (item.kind) slide.classList.add("gallery-slide--" + item.kind);
    slide.dataset.index = index;

    // Media element
    let mediaEl;
    if (item.type === "video") {
      mediaEl = document.createElement("video");
      // Egress: the video is the biggest file in a gallery. Don't fetch it
      // until the guest reaches this slide (see _ensureLoaded()).
      mediaEl.preload = "none";
      mediaEl.setAttribute("data-src", item.url);
      mediaEl.loop = true;
      mediaEl.muted = true;
      mediaEl.playsInline = true;
      mediaEl.setAttribute("playsinline", "");
      // No native controls / play button: the clip autoplays as a silent, continuous loop.
      mediaEl.controls = false;
      mediaEl.removeAttribute("controls");
      mediaEl.autoplay = true;
      mediaEl.disablePictureInPicture = true;
      mediaEl.disableRemotePlayback = true;
      mediaEl.setAttribute("controlsList", "nodownload nofullscreen noremoteplayback");
      // Poster = the strip image (already cached from slide 1), so the slide isn't blank mid-swipe.
      if (item.posterUrl) mediaEl.poster = item.posterUrl;

      /*
       * Minor Fix — video long-press only showed a preview, no save option:
       * long-pressing a bare <video> gives a much more limited context menu
       * on mobile than long-pressing a real link to the same file does.
       * Wrap it in an <a> pointing at the actual remote URL (not a blob) so
       * long-press recognizes it as a downloadable file and offers "Save
       * Video" / "Download Linked File" — the same way photos already
       * work via their plain <img>. The click handler below prevents the
       * link from actually navigating on a normal tap (so tapping play/
       * scrub on the native controls doesn't accidentally open a new tab);
       * it has no effect on the OS's own long-press context menu, which is
       * driven by the href, not by this click handler.
       */
      const videoLink = document.createElement("a");
      videoLink.href = item.url;
      videoLink.target = "_blank";
      videoLink.rel = "noopener";
      videoLink.className = "gallery-slide-media-link";
      videoLink.draggable = false;
      videoLink.addEventListener("click", (e) => e.preventDefault());
      videoLink.appendChild(mediaEl);
      slide.appendChild(videoLink);
    } else {
      mediaEl = document.createElement("img");
      // Egress: only the current slide and its neighbours are fetched
      // (see _ensureLoaded()), not every photo up front.
      mediaEl.setAttribute("data-src", item.url);
      mediaEl.decoding = "async";
      mediaEl.alt = item.label;
      mediaEl.draggable = false;
      slide.appendChild(mediaEl);
    }

    // Counter badge
    const counter = document.createElement("div");
    counter.className = "gallery-slide-counter";
    counter.textContent = `${index + 1} / ${total}`;
    slide.appendChild(counter);

    // Bottom label bar
    const labelBar = document.createElement("div");
    labelBar.className = "gallery-slide-label";
    labelBar.innerHTML = `<span class="gallery-slide-label-text">${item.label}</span>`;
    slide.appendChild(labelBar);

    return slide;
  }

  // -- Build filmstrip thumbnail ----------------------------------------------
  /*
   * Egress: thumbnails never pull the full-size file.
   *   - image with a small thumbnail (item.thumbUrl, written by cloud-storage.js
   *     at upload time) -> that ~15 KB file
   *   - image without one (older sessions) -> a numbered tile that fills in
   *     from the already-loaded slide image (same URL = browser cache hit)
   *   - video -> a play tile, no <video> element, nothing downloaded
   */
  function _markPending(thumb, index) {
    thumb.classList.add("gallery-thumb--pending");
    if (!thumb.querySelector(".gallery-thumb-num")) {
      const num = document.createElement("span");
      num.className = "gallery-thumb-num";
      num.textContent = String(index + 1);
      thumb.appendChild(num);
    }
  }

  function _fillThumbFromSlide(index) {
    const thumb = els.filmstrip && els.filmstrip.querySelector(`.gallery-thumb[data-index="${index}"]`);
    const item  = _items[index];
    if (!thumb || !item || item.type === "video" || thumb.querySelector("img")) return;
    const img = document.createElement("img");
    img.src = item.url;          // already downloaded for the slide -> served from cache
    img.alt = item.label;
    thumb.classList.remove("gallery-thumb--pending");
    const num = thumb.querySelector(".gallery-thumb-num");
    if (num) num.remove();
    thumb.appendChild(img);
  }

  function _buildThumb(item, index) {
    const thumb = document.createElement("div");
    thumb.className = "gallery-thumb";
    thumb.dataset.index = index;

    if (item.type === "video") {
      thumb.classList.add("gallery-thumb--video");
      const playOverlay = document.createElement("div");
      playOverlay.className = "gallery-thumb-play";
      playOverlay.innerHTML = `
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M8 5v14l11-7z"/>
        </svg>`;
      thumb.appendChild(playOverlay);
    } else if (item.thumbUrl) {
      const img = document.createElement("img");
      img.loading = "lazy";
      img.alt = item.label;
      img.addEventListener("error", () => {
        img.remove();
        _markPending(thumb, index);
        if (_loadedSlides.has(index)) _fillThumbFromSlide(index);
      }, { once: true });
      img.src = item.thumbUrl;
      thumb.appendChild(img);
    } else {
      _markPending(thumb, index);
      if (_loadedSlides.has(index)) _fillThumbFromSlide(index);
    }

    thumb.addEventListener("click", () => goTo(index));
    return thumb;
  }

  // -- Lazy media loading ------------------------------------------------------
  // Fetch the current slide and its neighbours only. A video is fetched only
  // when it is the current slide (never as a neighbour).
  function _ensureLoaded(i, allowVideo) {
    if (i < 0 || i >= _items.length || !els.carousel) return;
    const slide = els.carousel.querySelector(`.gallery-slide[data-index="${i}"]`);
    const m = slide && slide.querySelector("[data-src]");
    if (!m) return;
    if (m.tagName === "VIDEO" && !allowVideo) return;
    const url = m.getAttribute("data-src");
    m.removeAttribute("data-src");
    if (m.tagName === "IMG") {
      m.addEventListener("load", () => { _loadedSlides.add(i); _fillThumbFromSlide(i); }, { once: true });
      m.src = url;
    } else {
      const item = _items[i];
      if (item && item.posterUrl) m.poster = item.posterUrl;   // no black box before the first frame
      m.src = url;
      m.play().catch(() => {});
    }
  }

  function _loadNear() {
    [_current - 1, _current, _current + 1].forEach((i) => _ensureLoaded(i, i === _current));
  }

  // Debounced so a long smooth-scroll (thumbnail jump) doesn't fetch every
  // slide it passes over -- only where it settles.
  function _scheduleLoad() {
    clearTimeout(_loadTimer);
    _loadTimer = setTimeout(_loadNear, 180);
  }

  // ── Carousel navigation ───────────────────────────────────────────────────
  function goTo(index) {
    if (!els.carousel) return;
    _current = Math.max(0, Math.min(index, _items.length - 1));

    // Slide the track to the target (ease-out transition, see gallery.css)
    _setTrack(0, true);

    _syncUI();
  }

  function _syncUI() {
    _scheduleLoad();
    _syncNav();

    // Thumbnails active state
    document.querySelectorAll(".gallery-thumb").forEach((t) => {
      t.classList.toggle("is-active", Number(t.dataset.index) === _current);
    });

    // Scroll active thumb into view within the filmstrip
    const activeThumb = els.filmstrip && els.filmstrip.querySelector(`.gallery-thumb[data-index="${_current}"]`);
    if (activeThumb) {
      activeThumb.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    }

    // The single fixed download button always describes the current item
    if (_dlBtn && _items[_current]) _dlBtn.setAttribute("aria-label", `Download ${_items[_current].label}`);

    // Pause all videos except the one on the current slide; play it if ready
    document.querySelectorAll(".gallery-slide video[src]").forEach((v) => {
      const slideIndex = Number(v.closest(".gallery-slide").dataset.index);
      if (slideIndex === _current) {
        v.play().catch(() => {});
      } else {
        v.pause();
      }
    });
  }

  // ── Swipe / slide movement ────────────────────────────────────────────────
  // The track follows the finger 1:1 while dragging (no transition), then on release it eases out to
  // the next / previous / same slide (CSS transition on .gallery-carousel, off while .is-dragging).
  // Slides also fade in / out with the same ease-out curve (opacity, see _setFade).
  const SWIPE_LOCK_PX   = 8;      // movement before we decide horizontal vs vertical
  const SWIPE_DIST_FRAC = 0.18;   // fraction of the width that commits a swipe
  const SWIPE_VELOCITY  = 0.35;   // px per ms flick that commits a swipe
  const EDGE_RESISTANCE = 0.3;    // rubber-band at the first / last slide
  let _drag = null;
  let _swipeWired = false;

  function _setTrack(dx, animate) {
    if (!els.carousel) return;
    els.carousel.classList.toggle("is-dragging", !animate);
    els.carousel.style.transform = `translate3d(calc(${-_current * 100}% + ${dx}px), 0, 0)`;
    _setFade(dx);
  }

  // Fade: a slide is fully visible when centred and fades out as it moves away; its neighbour fades in.
  // While dragging this follows the finger; on release the CSS opacity transition (ease-out) finishes it.
  function _setFade(dx) {
    if (!els.carousel) return;
    const w = els.carousel.clientWidth || 1;
    const pos = _current - dx / w;               // fractional slide position under the viewport
    const slides = els.carousel.children;
    for (let i = 0; i < slides.length; i++) {
      slides[i].style.opacity = String(Math.max(0, Math.min(1, 1 - Math.abs(i - pos))));
    }
  }

  // No controls on the video, so a tap restarts it if the browser refused to autoplay.
  function _resumeVideo() {
    if (!els.carousel) return;
    const v = els.carousel.querySelector(`.gallery-slide[data-index="${_current}"] video[src]`);
    if (v && v.paused) v.play().catch(() => {});
  }

  function _wireSwipe() {
    if (_swipeWired || !els.carousel) return;
    _swipeWired = true;
    const el = els.wrap;          // never moves, so touches keep working on every slide

    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (!_items.length || e.target.closest("button")) return;
      _drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY,
                lastX: e.clientX, lastT: e.timeStamp, vx: 0, dx: 0, locked: false };
    });

    el.addEventListener("pointermove", (e) => {
      if (!_drag || e.pointerId !== _drag.id) return;

      if (!_drag.locked) {
        const rawDx = e.clientX - _drag.x0;
        const rawDy = e.clientY - _drag.y0;
        if (Math.abs(rawDx) < SWIPE_LOCK_PX && Math.abs(rawDy) < SWIPE_LOCK_PX) return;
        if (Math.abs(rawDy) > Math.abs(rawDx)) { _drag = null; return; }   // vertical gesture: not ours
        _drag.locked = true;
        _drag.x0 = e.clientX;            // start from here so the track doesn't jump by the lock distance
        _drag.lastX = e.clientX;
        _drag.lastT = e.timeStamp;
        try { el.setPointerCapture(e.pointerId); } catch (err) {}
        return;
      }

      let dx = e.clientX - _drag.x0;
      const dt = e.timeStamp - _drag.lastT;
      if (dt > 0) _drag.vx = 0.6 * _drag.vx + 0.4 * ((e.clientX - _drag.lastX) / dt);
      _drag.lastX = e.clientX;
      _drag.lastT = e.timeStamp;
      _drag.dx = dx;

      const pastStart = _current === 0 && dx > 0;
      const pastEnd   = _current === _items.length - 1 && dx < 0;
      if (pastStart || pastEnd) dx *= EDGE_RESISTANCE;
      _setTrack(dx, false);
    });

    const end = (e) => {
      if (!_drag || e.pointerId !== _drag.id) return;
      const d = _drag;
      _drag = null;

      if (!d.locked) {                    // a tap, not a swipe
        if (e.type === "pointerup") _resumeVideo();
        return;
      }
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}

      let dir = 0;
      if (e.type === "pointerup") {
        if (e.timeStamp - d.lastT > 80) d.vx = 0;        // finger rested before lifting: no flick
        const w = el.clientWidth || 1;
        if (Math.abs(d.vx) > SWIPE_VELOCITY)              dir = d.vx < 0 ? 1 : -1;
        else if (Math.abs(d.dx) > w * SWIPE_DIST_FRAC)    dir = d.dx < 0 ? 1 : -1;
      }
      _current = Math.max(0, Math.min(_current + dir, _items.length - 1));
      _setTrack(0, true);                 // ease-out to the settled slide
      _syncUI();
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);

    // Once a horizontal swipe is ours, stop the browser from also panning / back-navigating on it.
    el.addEventListener("touchmove", (e) => {
      if (_drag && _drag.locked && e.cancelable) e.preventDefault();
    }, { passive: false });

    // Stop the browser's native image / link drag ghost from hijacking a mouse drag.
    el.addEventListener("dragstart", (e) => e.preventDefault());

    // Desktop has no arrow buttons any more: left / right keys move between items.
    document.addEventListener("keydown", (e) => {
      if (!_items.length) return;
      if (e.key === "ArrowLeft")       goTo(_current - 1);
      else if (e.key === "ArrowRight") goTo(_current + 1);
    });
  }

  // ── Render from session data ──────────────────────────────────────────────
  function render(data) {
    // The placeholder stays up until the photo strip has loaded (see _revealInOrder).

    // Build items list: strip → individual photos → video
    _items = [];
    _loadedSlides.clear();

    // Vintage Cuts: the four cut sections take the place of the combined strip.
    const sections = data.sectionsReady ? data.sectionUrls : [];
    sections.forEach((url, i) => _items.push({
      type: "image", url, thumbUrl: url, kind: "strip", label: `Section ${i + 1}`, mimeExt: "jpg"
    }));

    if (data.finalStripUrl && !sections.length) {
      _items.push({
        type:    "image",
        url:     data.finalStripUrl,
        thumbUrl: data.stripThumbUrl || null,
        kind:    "strip",
        label:   "Photo Strip",
        mimeExt: extOf(data.finalStripUrl, "jpg")
      });
    }

    // Thumbnails are index-aligned with individualPhotoUrls (nulls included),
    // so pair them BEFORE dropping empty slots.
    const rawPhotos = data.individualPhotoUrls || [];
    const rawThumbs = data.individualThumbUrls || [];
    let photoNo = 0;
    rawPhotos.forEach((url, i) => {
      if (!url) return;
      photoNo += 1;
      _items.push({
        type:    "image",
        url,
        thumbUrl: rawThumbs[i] || null,
        kind:    "photo",
        label:   `Photo ${photoNo}`,
        mimeExt: extOf(url, "jpg")
      });
    });

    if (data.finalStripVideoUrl) {
      _items.push({
        type:    "video",
        url:     data.finalStripVideoUrl,
        // The photo strip is already on screen/cached (slide 1), so using it as
        // the poster costs no extra download and the video slot is never black
        // while the clip starts loading.
        posterUrl: data.finalStripUrl || null,
        kind:    "video",
        label:   "Video",
        mimeExt: extOf(data.finalStripVideoUrl, "webm")
      });
    }

    if (!_items.length) {
      // Session exists but no media URLs yet — show processing state, not "not found"
      if (els.loading) {
        els.loading.innerHTML = `
          <p class="gallery-not-found-title">Uploading Session</p>
          <p class="gallery-not-found-body">Session uploading, please wait...</p>`;
        els.loading.hidden = false;
      }
      return;
    }

    const total = _items.length;

    // Build slides
    _items.forEach((item, i) => {
      const slide = _buildSlide(item, i, total);
      els.carousel.appendChild(slide);
    });

    // Single fixed download button — a sibling of the sliding track, so it never moves with a swipe
    if (!_dlBtn && els.wrap) {
      _dlBtn = _makeDownloadBtn();
      els.wrap.appendChild(_dlBtn);
    }
    if (_dlBtn) _dlBtn.hidden = false;

    // Swipe + keyboard — wired once
    _wireSwipe();
    _makeNav();
    _setTrack(0, false);

    _revealInOrder();
  }

  // 1) the photo strip, blurring in; 2) then all the thumbnails below, as one batch.
  const _settled = (img) => new Promise((done) => {
    if (!img || (img.complete && img.naturalWidth)) return done();
    img.addEventListener("load", done, { once: true });
    img.addEventListener("error", done, { once: true });
    setTimeout(done, 8000);                       // never leave the page stuck
  });

  async function _revealInOrder() {
    const items = _items;
    _ensureLoaded(0, true);
    _syncNav();
    await _settled(els.carousel.querySelector('.gallery-slide[data-index="0"] img'));
    if (_items !== items) return;                 // expired while loading
    if (els.loading) els.loading.hidden = true;
    els.carousel.classList.add("blur-in");

    await Promise.all(items.map((it) => {
      if (!it.thumbUrl) return null;
      const probe = new Image();
      probe.src = it.thumbUrl;
      return _settled(probe);
    }));
    if (_items !== items) return;
    items.forEach((item, i) => {
      const thumb = _buildThumb(item, i);
      thumb.querySelectorAll("img").forEach((img) => { img.loading = "eager"; });
      thumb.style.animationDelay = `${i * 0.08}s`;
      els.filmstrip.appendChild(thumb);
    });
    _loadedSlides.forEach(_fillThumbFromSlide);
    _syncUI();
  }

  // Arrows exist only while there is somewhere to go.
  function _syncNav() {
    if ($("navPrev")) $("navPrev").hidden = !_items.length || _current === 0;
    if ($("navNext")) $("navNext").hidden = !_items.length || _current >= _items.length - 1;
  }

  function _makeNav() {
    [["navPrev", -1, "Previous", "‹"], ["navNext", 1, "Next", "›"]].forEach(([id, step, label, mark]) => {
      if ($(id)) return;
      const b = document.createElement("button");
      b.type = "button"; b.id = id; b.className = "gallery-nav"; b.textContent = mark;
      b.setAttribute("aria-label", label);
      b.addEventListener("click", () => goTo(_current + step));
      els.wrap.appendChild(b);
    });
  }

  // ── Session ID from URL hash ──────────────────────────────────────────────
  function getSessionIdFromHash() {
    return window.location.hash.replace(/^#/, "").trim() || null;
  }

  // ── Welcome / scan page ───────────────────────────────────────────────────
  function showWelcome(note) {
    if (els.loading) els.loading.hidden = true;
    if (els.note) { els.note.textContent = note || ""; els.note.hidden = !note; }
    if (els.notFound) els.notFound.hidden = false;
    els.page.classList.add("is-welcome");
    _syncNav();
    if ($("welcomeHow").hidden) startScan();   // open the camera / ask permission right away
  }

  function showNotFound() {
    showWelcome(getSessionIdFromHash() ? "We couldn’t find that gallery. It may still be uploading, so try scanning again." : "");
  }

  // ── Show expired state ────────────────────────────────────────────────────
  // Also tears down any media already rendered (the 72h can run out while the
  // guest has the page open).
  function showExpired() {
    clearInterval(_countdownTimer);
    _countdownTimer = null;
    document.querySelectorAll(".gallery-slide video").forEach((v) => { try { v.pause(); } catch (e) {} });
    if (els.carousel)   els.carousel.innerHTML = "";
    if (els.filmstrip)  els.filmstrip.innerHTML = "";
    if (_dlBtn)         _dlBtn.hidden = true;
    _items = [];
    if (els.expiryBadge) els.expiryBadge.hidden = true;
    showWelcome("That gallery has expired. Photos and video are kept for 72 hours.");
  }

  // Used on every "no session data" path: if the id says the session is older
  // than 72h, that's an expired gallery, not a missing one.
  function showNotFoundOrExpired(galleryId) {
    if (isExpired(createdMsFromId(galleryId))) showExpired();
    else showNotFound();
  }

  // ── Init ──────────────────────────────────────────────────────────────────
  async function init() {
    const galleryId = getSessionIdFromHash();
    console.log("[gallery] Session ID from hash:", galleryId);

    if (!galleryId) {
      showNotFoundOrExpired(galleryId);
      return;
    }

    // Check cloudStorage availability with diagnostics
    if (typeof cloudStorage === "undefined") {
      console.error("[gallery] cloudStorage is not defined — cloud-storage.js may not have loaded.");
      showNotFoundOrExpired(galleryId);
      return;
    }

    const available = cloudStorage.isAvailable();
    console.log("[gallery] cloudStorage.isAvailable():", available);

    if (!available) {
      console.error("[gallery] cloudStorage reports unavailable — Supabase client may not have initialized. Check CLOUD_CONFIG / supabase credentials in cloud-storage.js.");
      showNotFoundOrExpired(galleryId);
      return;
    }

    let data = null;
    try {
      data = await cloudStorage.getSession(galleryId);
      console.log("[gallery] getSession() returned:", data
        ? `id=${data.id}, stripUrl=${!!data.finalStripUrl}, videoUrl=${!!data.finalStripVideoUrl}, photos=${(data.individualPhotoUrls||[]).length}`
        : "null");
    } catch (e) {
      console.error("[gallery] getSession() threw:", e);
    }

    if (!data) {
      showNotFoundOrExpired(galleryId);
      return;
    }

    // Prefer the session's own created_at; fall back to the timestamp encoded
    // in the id. Expired → no media, just the expired message.
    const createdMs = createdMsFromData(data) ?? createdMsFromId(galleryId);
    if (isExpired(createdMs)) {
      showExpired();
      return;
    }

    // Sections upload after the QR appears; use them only once every one of them loads.
    const urls = data.sectionUrls || [];
    data.sectionsReady = urls.length > 0 && (await Promise.all(urls.map((url) => new Promise((done) => {
      if (!url) return done(false);
      const probe = new Image();
      probe.onload = () => done(true);
      probe.onerror = () => done(false);
      probe.src = url;
    })))).every(Boolean);

    render(data);
    if (createdMs != null) startCountdown(createdMs);
  }

  // ── QR scanner ────────────────────────────────────────────────────────────
  let _stream = null;
  let _starting = false;    // waiting on the camera / permission prompt
  let _scanRun = 0;         // bumped by stopScan(), so a late camera or old loop is dropped
  let _leaving = false;     // a blur-out is playing
  const LEAVE_MS = 320;     // matches .is-leaving in gallery.css

  // Play the exit animation on the visible welcome section, then run `next`.
  function leaveSection(next) {
    const section = $("welcomeHow").hidden ? $("welcomeMain") : $("welcomeHow");
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    _leaving = true;
    section.classList.add("is-leaving");
    setTimeout(() => { _leaving = false; next(); section.classList.remove("is-leaving"); }, reduced ? 0 : LEAVE_MS);
  }
  const hint = (t) => { $("scanHint").textContent = t; };

  function stopScan() {
    _scanRun += 1;
    _starting = false;
    if (_stream) _stream.getTracks().forEach((t) => t.stop());
    _stream = null;
    $("scanVideo").srcObject = null;
  }

  // Only the session id is taken from the code, so a stranger's QR can't send the guest elsewhere.
  function openFromCode(text) {
    const m = /\/g\/?(?:index\.html)?#([0-9a-z]+)$/i.exec((text || "").trim());
    if (!m) { hint("That isn’t a Studrio gallery code."); return false; }
    _scanRun += 1;                       // stop scanning; the picture stays up while it blurs out
    leaveSection(() => {
      stopScan();
      if (location.hash === "#" + m[1]) location.reload();
      else location.hash = m[1];
    });
    return true;
  }

  function decode(source, w, h) {
    const k = Math.min(1, 1600 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * k); canvas.height = Math.round(h * k);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR && window.jsQR(px.data, px.width, px.height);
    return code ? code.data : null;
  }

  async function startScan() {
    if (_stream || _starting) return;
    const video = $("scanVideo");
    const run = _scanRun;
    _starting = true;
    hint("Allow camera access to scan your QR Code");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      if (run !== _scanRun) { stream.getTracks().forEach((t) => t.stop()); return; }
      _stream = stream;
      video.srcObject = stream;
      await video.play();
    } catch (e) {
      if (run !== _scanRun) return;
      stopScan();
      hint(e && e.name === "NotAllowedError"
        ? "Camera access is off. Allow it in your browser settings, then tap the frame. You can also upload a photo of your QR Code."
        : "Camera unavailable. Upload a photo of your QR Code, or open this page in Safari or Chrome.");
      return;
    }
    if (run !== _scanRun) return;
    _starting = false;
    hint("Point the camera at your QR Code");
    const tick = () => {
      if (!_stream || run !== _scanRun) return;
      const text = video.videoWidth ? decode(video, video.videoWidth, video.videoHeight) : null;
      if (!text || !openFromCode(text)) setTimeout(tick, 200);
    };
    tick();
  }

  function toggleHow(open) {
    if (_leaving) return;
    _scanRun += 1;                       // ignore codes while the section is leaving
    leaveSection(() => {
      stopScan();
      $("welcomeHow").hidden = !open;
      $("welcomeMain").hidden = open;
      if (!open) startScan();
    });
  }

  $("scanStart").addEventListener("click", startScan);
  $("howOpen").addEventListener("click", () => toggleHow(true));
  $("howClose").addEventListener("click", () => toggleHow(false));
  $("scanFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.src = URL.createObjectURL(file);
    try {
      await img.decode();
      const text = decode(img, img.naturalWidth, img.naturalHeight);
      if (text) openFromCode(text);
      else hint("No QR Code found. Try a closer, sharper photo.");
    } catch (err) {
      hint("That image couldn’t be opened.");
    }
    URL.revokeObjectURL(img.src);
    e.target.value = "";
  });
  addEventListener("hashchange", () => location.reload());
  addEventListener("pagehide", stopScan);
  // Coming back with the Back button can restore the page without re-running it.
  addEventListener("pageshow", (e) => {
    if (e.persisted && !els.notFound.hidden && $("welcomeHow").hidden) startScan();
  });

  init();
})();
