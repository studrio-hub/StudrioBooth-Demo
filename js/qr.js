/*
 * QR.JS — Generates the gallery QR code and drives the upload progress bar.
 *
 * Updated to:
 *   1. Generate the gallery URL first.
 *   2. Render the QR code immediately for the user.
 *   3. Generate the required blobs (Photo, stitched Video, Photo with QR,
 *      4 compressed individual photos).
 *   4. Use cloudStorage.saveSession() for a clean Supabase upload.
 *
 * Minor Fix — Print & QR / Gallery:
 *   The "video strip" (4 clips playing simultaneously, framed into the
 *   print-layout's photo slots) is replaced by a single STITCHED clip —
 *   the 4 selected videos played back-to-back in order, via
 *   stripModule.exportStitchedVideo() — used as sessionState.finalStripVideo
 *   for both the digital gallery and Page 6 (Print & QR). See
 *   exportStitchedVideo's doc comment in strip.js for the freeze-hold
 *   trimming / filter-baking details.
 *
 *   sessionState.finalStripVideoPromise is set synchronously as soon as
 *   generateAndRender() runs (before the cloud-availability check, and
 *   independently of the rest of the upload), so printing.js can await
 *   just the stitched video and swap Page 6's photo-strip preview over to
 *   it as soon as it's ready, without waiting on the (slower, or
 *   unavailable) cloud upload.
 *
 *   sessionState.individualPhotos is a new array of the 4 selected shots'
 *   photos, each re-encoded as JPEG and downscaled as needed so the 4
 *   together total 1.5MB or less, for upload to the digital gallery as
 *   individually-downloadable photos. NOTE: this file only prepares the
 *   compressed blobs — cloud-storage.js needs to actually upload each one
 *   and return public URLs (e.g. as session.individualPhotoUrls) for
 *   gallery.js's photo grid to use; that wiring isn't in this file.
 */

const qrModule = (() => {
  // Print & QR time budget. The page has ONE 60 s countdown (printing.js) and may hold the
  // kiosk on the page up to 75 s while work is still running. The strip video is the only
  // step with an unbounded cost, so it gets a hard deadline (ms from the start of the
  // pipeline): past it the render is abandoned and the session uploads WITHOUT the video
  // (qr.js already handles a null video), which keeps the whole pipeline inside the 75 s cap.
  const STRIP_VIDEO_DEADLINE_MS = 48000;

  let _resolve = null;
  // Gallery URL promise: resolved as soon as the URL is known (start of _run), NOT
  // when the upload ends -- printing.js needs the URL to bake the QR into the print.
  let _resolveGallery = null;
  let _busy = false;           // true while a session's video/upload pipeline is running
  let _runGalleryUrl = null;   // gallery URL of the run in progress / last run

  function generateAndRender() {
    sessionState.uploadPromise = new Promise((resolve) => { _resolve = resolve; });
    sessionState.galleryUrlPromise = new Promise((resolve) => { _resolveGallery = resolve; });
    _busy = true;

    _run().finally(() => {
      _busy = false;
      if (_resolveGallery) { _resolveGallery(_runGalleryUrl); _resolveGallery = null; }
      // Resolve with the actual gallery URL (set synchronously near the top
      // of _run(), on both the success and _fallback() paths) — NOT with no
      // value. printing.js awaits this exact promise to get the qrText it
      // bakes into the printed strip; resolving empty silently produced a
      // print with no QR code even though the on-screen QR rendered fine.
      if (_resolve) { _resolve(_runGalleryUrl); _resolve = null; }
    });
  }

  async function _run() {
    const qrUploading = document.getElementById("qrUploading");
    // Snapshot the session NOW. The kiosk can reset sessionState (id, frameType,
    // design, shots...) while the video/upload below is still running; everything
    // in this run must use the snapshot, never the live object, or the upload
    // lands under the wrong id/QR and exports fail with "Unknown frame type: null".
    const snap = Object.assign({}, sessionState, {
      selectedShots: (sessionState.selectedShots || []).slice(),
      shots: (sessionState.shots || []).slice()
    });
    const galleryUrl = `${CLOUD_CONFIG.galleryBaseUrl}${snap.id}`;
    _runGalleryUrl = galleryUrl;
    sessionState.galleryUrl = galleryUrl;
    if (_resolveGallery) { _resolveGallery(galleryUrl); _resolveGallery = null; }
    // Only write results back to the live session if it is still this session.
    const live = () => sessionState.id === snap.id;
    // Vintage Frames / Frameless Strip: the guest's chosen photo filter ("none" for every other frame).
    // Read now, before the kiosk can reset it, and used for the individual photos below.
    const vfId = (typeof stripModule._vintageFilterIdFor === "function") ? stripModule._vintageFilterIdFor(snap.frameType) : "none";

    // Show uploading spinner
    if (qrUploading) qrUploading.style.display = "";

    // Milestone 10%: Render QR immediately so the user can see it
    _renderQR(galleryUrl);
    if (typeof uploadProgress !== "undefined") uploadProgress.set(0.10);

    // Kick off the stitched video (Video 1 → 2 → 3 → 4, filtered,
    // freeze-hold trimmed — see exportStitchedVideo in strip.js)
    // immediately and independently of the cloud upload below. printing.js
    // awaits this exact promise so Page 6 can swap its photo-strip preview
    // over to the stitched video as soon as it's ready, without waiting on
    // the (potentially much slower, or entirely unavailable) cloud upload.
    // Video Update: this is now the photo STRIP at normal speed (4 s, ONE
    // loop, HD) -- frameType/designId tell it which strip layout to render.
    // Long Duo / Long Mini render only their left strip and Wide Mini only its
    // top half (4 clips, one per frame), same crop as the gallery photo and the
    // Print & QR preview. See STRIP_VIDEO_CONFIG in strip.js.
    const videoPromise = stripModule.exportStitchedVideo({
      selectedShots: snap.selectedShots,
      frameType:     snap.frameType,
      designId:      snap.design,
      deadlineAt:    performance.now() + STRIP_VIDEO_DEADLINE_MS
    }).catch((videoErr) => {
      console.warn("[qr] Stitched video generation failed:", videoErr);
      return null;
    });
    sessionState.finalStripVideoPromise = videoPromise;
    videoPromise.then((blob) => { if (blob) { snap.finalStripVideo = blob; if (live()) sessionState.finalStripVideo = blob; } });

    // Print-ready PNG (QR baked in) — started HERE, before the cloud check, and shared with
    // printing.js through sessionState.printReadyPngPromise. printing.js used to render the
    // exact same 2400x3600 composite a second time for the printer; now it renders once, the
    // printer gets it sooner, and it works even when cloud storage is unavailable.
    const printPngPromise = stripModule.exportPrintPNG({
      frameType: snap.frameType,
      selectedShots: snap.selectedShots,
      designId: snap.design,
      qrText: galleryUrl
    });
    printPngPromise.catch(() => {});   // consumers handle the rejection; avoid an unhandled-rejection log
    sessionState.printReadyPngPromise = printPngPromise;
    sessionState.printReadyPngSid     = snap.id;

    try {
      if (!cloudStorage.isAvailable()) {
        console.warn("[qr] Cloud storage not available, skipping upload.");
        _fallback(snap.id);
        return;
      }

      // Generate the photo strip, print-ready (QR-baked) PNG, and the 4
      // compressed individual photos concurrently — none of them depend on
      // each other's output, only on selectedShots/designId (and the print
      // PNG on the gallery URL, already known above). The stitched video
      // (videoPromise, above) runs alongside these too; it's awaited
      // separately below since saveSession() needs the finished blob, not
      // the still-pending promise.
      // singleStrip:true — for 2x6 sessions the print layout has two identical
      // strips side by side, but the gallery download/photo should be a single
      // clean strip. The print export (exportPrintPNG) still uses the full layout.
      const [finalStripPng, printReadyPng, individualPhotos] = await Promise.all([
        stripModule.exportPNG({
          frameType: snap.frameType,
          selectedShots: snap.selectedShots,
          designId: snap.design,
          singleStrip: true
        }),
        printPngPromise,
        _compressIndividualPhotos(
          snap.getAllPhotos ? snap.shots : snap.selectedShots,        // Get All Photos: the whole session
          1.5 * 1024 * 1024 * (snap.getAllPhotos ? Math.max(1, snap.shots.length / 4) : 1),
          vfId).catch((e) => {
          console.warn("[qr] Individual photo compression failed:", e);
          return [];
        })
      ]);
      snap.finalStripPng = finalStripPng;
      snap.printReadyPng = printReadyPng;
      snap.individualPhotos = individualPhotos;
      if (live()) {
        sessionState.finalStripPng = finalStripPng;
        sessionState.printReadyPng = printReadyPng;
        // See file header note — cloud-storage.js still needs to upload these.
        sessionState.individualPhotos = individualPhotos;
      }
      if (typeof uploadProgress !== "undefined") uploadProgress.set(0.60);

      // The other assets above don't depend on the stitched video, but the
      // upload below does need the finished blob rather than the pending
      // promise, so wait for it here (it's likely already done or close to
      // it, since it started at the very top of this function).
      //
      // Speed: while the video is still rendering, re-encode the two big PNG exports as JPEG for the
      // upload right now, so that work overlaps the video render instead of running after it
      // (cloudStorage skips blobs that are already JPEG). Only the upload snapshot (snap) is changed:
      // sessionState keeps the original PNGs, so the printer is unaffected.
      const earlyCompress = (typeof compressPhotoForUpload === "function")
        ? Promise.all([
            finalStripPng ? compressPhotoForUpload(finalStripPng) : null,
            printReadyPng ? compressPhotoForUpload(printReadyPng) : null
          ]).then(([strip, print]) => {
            if (strip) snap.finalStripPng = strip;
            if (print) snap.printReadyPng = print;
          }).catch((e) => console.warn("[qr] Early photo compression skipped:", e))
        : Promise.resolve();

      const finalStripVideo = await videoPromise;
      await earlyCompress;
      if (finalStripVideo) { snap.finalStripVideo = finalStripVideo; if (live()) sessionState.finalStripVideo = finalStripVideo; }
      if (typeof uploadProgress !== "undefined") uploadProgress.set(0.70);

      // 4. Upload all via cloudStorage (milestone 90%)
      await cloudStorage.saveSession(snap);
      if (typeof uploadProgress !== "undefined") uploadProgress.set(0.90);

      // Hide uploading spinner
      if (qrUploading) qrUploading.style.display = "none";

      // Progress: 100% — complete → enables Done button
      if (typeof uploadProgress !== "undefined") uploadProgress.complete();

    } catch (err) {
      console.error("[qr] Flow error:", err.message || err);
      _fallback(snap.id);
      if (qrUploading) qrUploading.style.display = "none";
      if (typeof uploadProgress !== "undefined") {
        uploadProgress.error("Upload failed — check your connection");
      }
    }
  }

  /*
   * Re-encodes the 4 selected shots' photos as JPEG, trying progressively
   * lower quality and (if still too big) progressively smaller dimensions,
   * until the 4 blobs together total maxTotalBytes or less. Order matches
   * selectedShots (nulls/missing photos are skipped). Falls back to the
   * smallest attempt if the target still isn't met, rather than uploading
   * nothing.
   */
  async function _compressIndividualPhotos(selectedShots, maxTotalBytes, vfId = "none") {
    const shots = (selectedShots || []).filter((s) => s && s.imageUrl);
    if (!shots.length) return [];

    let images = await Promise.all(shots.map((s) => stripModule.loadImage(s.imageUrl)));

    // Vintage Frames / Frameless Strip: each individual photo carries the guest's chosen filter, like the
    // strip. Filtered ONCE here at <= 1600 px on the long side (the per-pixel filter is too slow at full
    // DSLR size, and 1600 px is already the largest size this upload uses in practice); the size/quality
    // steps below then shrink these filtered canvases instead of the originals. If the filter fails for
    // a photo, that photo is uploaded unfiltered rather than not at all.
    if (vfId && vfId !== "none" && typeof vintageFilter !== "undefined") {
      images = images.map((img, i) => {
        if (!img) return img;
        try {
          const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
          const cv = document.createElement("canvas");
          cv.width  = Math.max(2, Math.round(img.naturalWidth * k));
          cv.height = Math.max(2, Math.round(img.naturalHeight * k));
          cv.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0, cv.width, cv.height);
          vintageFilter.applyToCanvas(cv, vfId, vintageFilter.hashSeed(`${shots[i].imageUrl}|${vfId}|individual`));
          return cv;
        } catch (e) {
          console.warn("[qr] Individual photo filter failed, using the original:", e);
          return img;
        }
      });
    }

    // Scale each photo ONCE per size step and re-encode that canvas at each quality, instead of
    // re-drawing the full-resolution DSLR image for every quality attempt.
    const scaledCanvas = (img, maxDim) => {
      if (!img) return null;
      let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (maxDim && Math.max(w, h) > maxDim) {
        const ratio = maxDim / Math.max(w, h);
        w = Math.round(w * ratio);
        h = Math.round(h * ratio);
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0, w, h);
      return canvas;
    };
    const encode = (canvas, quality) => new Promise((resolve) => {
      if (!canvas) { resolve(null); return; }
      canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
    });
    const pixelsAt = (maxDim) => images.reduce((sum, img) => {
      if (!img) return sum;
      let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      if (maxDim && Math.max(w, h) > maxDim) { const r = maxDim / Math.max(w, h); w *= r; h *= r; }
      return sum + w * h;
    }, 0);

    const QUALITY_STEPS = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.35, 0.3];
    const MAX_DIM_STEPS = [null, 1600, 1280, 1024, 800];
    // Even at the lowest quality step JPEG photos need roughly >= 0.10 bytes/pixel. A size
    // step whose pixel count could not possibly fit the byte budget is skipped instead of
    // being encoded 8 times at full DSLR resolution only to fail every time (that wasted
    // several seconds of main-thread work per session). The smallest step is never skipped.
    const MIN_BYTES_PER_PIXEL = 0.10;

    let lastAttempt = null;
    for (let di = 0; di < MAX_DIM_STEPS.length; di++) {
      const maxDim = MAX_DIM_STEPS[di];
      const isLastStep = di === MAX_DIM_STEPS.length - 1;
      if (!isLastStep && pixelsAt(maxDim) * MIN_BYTES_PER_PIXEL > maxTotalBytes) continue;
      const canvases = images.map((img) => scaledCanvas(img, maxDim));
      let fitted = null;
      for (const quality of QUALITY_STEPS) {
        const blobs = await Promise.all(canvases.map((c) => encode(c, quality)));
        lastAttempt = blobs;
        const total = blobs.reduce((sum, b) => sum + (b ? b.size : 0), 0);
        if (total <= maxTotalBytes) { fitted = blobs; break; }
      }
      canvases.forEach((c) => { if (c) { c.width = 0; c.height = 0; } });   // free the pixel buffers
      if (fitted) return fitted;
    }
    // Couldn't hit the target even at the smallest/lowest settings tried —
    // use that smallest attempt anyway rather than uploading nothing.
    return lastAttempt || [];
  }

  function _renderQR(url) {
    const container = document.getElementById("qrCodeCanvas");
    if (!container) return;
    container.innerHTML = "";

    try {
      new QRCode(container, {
        text: url,
        width:  160,
        height: 160,
        colorDark:  "#111111",
        colorLight: sessionState.getAllPhotos ? "#ffe27e" : "#ffffff",
        correctLevel: QRCode.CorrectLevel.M
      });
    } catch (e) {
      console.error("[qr] QR render error:", e);
    }
  }

  function _fallback(runId) {
    const fallbackUrl = `${CLOUD_CONFIG.galleryBaseUrl}${runId || sessionState.id}`;
    _runGalleryUrl = fallbackUrl;
    if (!runId || sessionState.id === runId) { sessionState.galleryUrl = fallbackUrl; _renderQR(fallbackUrl); }
    if (typeof uploadProgress !== "undefined") {
      uploadProgress.error("Upload unavailable — QR may not work");
    }
  }

  // true while this session's video render / upload is still running
  function isBusy() { return _busy; }

  return { generateAndRender, isBusy };
})();