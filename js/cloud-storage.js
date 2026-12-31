/*
 * CLOUD-STORAGE.JS — Supabase Storage + Database backend.
 *
 * TO ENABLE:
 * 1. Create a free project at supabase.com.
 * 2. Storage → New bucket → name it "photobooth" → toggle Public ON.
 * 3. Project Settings → API → copy "Project URL" and "anon public" key
 *    into CLOUD_CONFIG below.
 * 4. Set CLOUD_CONFIG.enabled = true.
 * 5. Run supabase-templates-setup.sql in the Supabase SQL Editor to create
 *    the `templates` table and RLS policies.
 *
 * Gallery URL format: https://studrio.cc/g/#<sessionId>
 */

/* ===========================================================
 * OFFLINE UPLOAD QUEUE
 *
 * When an upload fails (no internet / Supabase unreachable), the full
 * session blob is saved to a local IndexedDB queue ("studrioQueue").
 * A background retry loop checks connectivity every 15 s and drains
 * the queue automatically once the connection returns.
 *
 * Public API (auto-starts on load):
 *   offlineQueue.enqueue(sessionData)   — called by cloudStorage.saveSession()
 *   offlineQueue.status()               — { pending: N }
 * =========================================================== */
const offlineQueue = (() => {
  const DB_NAME    = "studrioQueue";
  const DB_VERSION = 1;
  const STORE      = "sessions";
  const RETRY_MS   = 15_000;

  let _db   = null;
  let _loop = null;

  // ── IndexedDB helpers ──────────────────────────────────────────────────────
  function _openDB() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      req.onsuccess  = (e) => { _db = e.target.result; resolve(_db); };
      req.onerror    = (e) => reject(e.target.error);
    });
  }

  async function _put(record) {
    const db  = await _openDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, "readwrite");
      const st  = tx.objectStore(STORE);
      const req = st.put(record);
      req.onsuccess = () => resolve();
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function _getAll() {
    const db = await _openDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, "readonly");
      const st  = tx.objectStore(STORE);
      const req = st.getAll();
      req.onsuccess = (e) => resolve(e.target.result || []);
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function _delete(id) {
    const db = await _openDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, "readwrite");
      const st  = tx.objectStore(STORE);
      const req = st.delete(id);
      req.onsuccess = () => resolve();
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  // ── Blob serialization (IDB can't store Blob URLs, store actual bytes) ─────
  async function _serializeSession(sessionData) {
    async function blobToBase64(blob) {
      if (!blob) return null;
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload  = () => resolve({ b64: reader.result.split(",")[1], type: blob.type });
        reader.onerror = () => reject(new Error("FileReader failed"));
        reader.readAsDataURL(blob);
      });
    }
    const individualPhotos = Array.isArray(sessionData.individualPhotos)
      ? await Promise.all(sessionData.individualPhotos.map((b) => blobToBase64(b)))
      : null;
    return {
      id:         sessionData.id,
      frameType:  sessionData.frameType,
      design:     sessionData.design,
      getAllPhotos: !!sessionData.getAllPhotos,
      enqueuedAt: Date.now(),
      finalStripPng:   await blobToBase64(sessionData.finalStripPng),
      finalStripVideo: await blobToBase64(sessionData.finalStripVideo),
      printReadyPng:   await blobToBase64(sessionData.printReadyPng),
      individualPhotos
    };
  }

  function _deserializeSession(record) {
    function b64ToBlob(entry) {
      if (!entry) return null;
      const bytes = atob(entry.b64);
      const arr = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
      return new Blob([arr], { type: entry.type });
    }
    return {
      id:              record.id,
      frameType:       record.frameType,
      design:          record.design,
      getAllPhotos:    !!record.getAllPhotos,
      finalStripPng:   b64ToBlob(record.finalStripPng),
      finalStripVideo: b64ToBlob(record.finalStripVideo),
      printReadyPng:   b64ToBlob(record.printReadyPng),
      individualPhotos: Array.isArray(record.individualPhotos)
        ? record.individualPhotos.map((e) => b64ToBlob(e))
        : []
    };
  }

  // ── Online detection ───────────────────────────────────────────────────────
  async function _isOnline() {
    if (!navigator.onLine) return false;
    // Ping Supabase health endpoint (zero-byte HEAD is cheapest)
    try {
      const res = await fetch(
        `${CLOUD_CONFIG.supabaseUrl}/rest/v1/`,
        { method: "HEAD", signal: AbortSignal.timeout(5000) }
      );
      return res.ok || res.status < 500;
    } catch (_) {
      return false;
    }
  }

  // ── Retry loop ─────────────────────────────────────────────────────────────
  async function _drain() {
    let items;
    try { items = await _getAll(); } catch (e) { return; }
    if (!items.length) return;

    const online = await _isOnline();
    if (!online) return;

    console.info(`[offlineQueue] Connection restored — retrying ${items.length} queued session(s).`);

    for (const record of items) {
      try {
        const sessionData = _deserializeSession(record);
        // Call _saveSessionOnce directly — NOT saveSession() — to avoid
        // re-enqueuing the session if a transient error occurs mid-retry.
        // _saveSessionOnce treats "already exists" errors as success, so
        // partial uploads from the original session are handled gracefully.
        await cloudStorage._saveSessionOnce(sessionData);
        await _delete(record.id);
        console.info(`[offlineQueue] ✓ session ${record.id} uploaded and removed from queue.`);
      } catch (err) {
        console.warn(`[offlineQueue] Retry failed for ${record.id}:`, err.message || err);
        // Leave it in the queue; try again next interval
      }
    }
  }

  function _startLoop() {
    if (_loop) return;
    _loop = setInterval(_drain, RETRY_MS);
    // Also try immediately when coming back online
    window.addEventListener("online", _drain);
  }

  // ── Public API ─────────────────────────────────────────────────────────────
  async function enqueue(sessionData) {
    try {
      const record = await _serializeSession(sessionData);
      await _put(record);
      console.info(`[offlineQueue] Session ${sessionData.id} saved to offline queue (${await _getAll().then(a => a.length)} pending).`);
    } catch (err) {
      console.error("[offlineQueue] Could not save to IndexedDB:", err.message || err);
    }
  }

  async function status() {
    try {
      const all = await _getAll();
      return { pending: all.length };
    } catch (_) {
      return { pending: 0 };
    }
  }

  // Auto-start the retry loop as soon as the module loads
  _startLoop();

  return { enqueue, status };
})();

const CLOUD_CONFIG = {
  enabled: true,
  supabaseUrl: "https://gbhsitdxorjocsetueul.supabase.co",
  supabaseAnonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdiaHNpdGR4b3Jqb2NzZXR1ZXVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODkyNDg5NjksImV4cCI6MjEwNDgyNDk2OX0.n8flvS52X6Svhj1WmMrwORCxQIBzXf6ZexATmc_jJU4",
  bucketName: "photobooth",
  galleryBaseUrl: "https://studrio.cc/g/#"
};

let _supabaseClient = null;
function getSupabaseClient() {
  if (!CLOUD_CONFIG.enabled) return null;
  if (_supabaseClient) return _supabaseClient;
  if (typeof supabase === "undefined") {
    console.warn("[cloudStorage] Supabase SDK not loaded — check the script tag in index.html");
    return null;
  }
  _supabaseClient = supabase.createClient(CLOUD_CONFIG.supabaseUrl, CLOUD_CONFIG.supabaseAnonKey);
  return _supabaseClient;
}

function videoExtensionFor(blob) {
  return blob && blob.type && blob.type.includes("mp4") ? "mp4" : "webm";
}

/*
 * ── UPLOAD COMPRESSION ──────────────────────────────────────────────────
 *
 * stripModule.exportPNG()/exportPrintPNG() produce full-resolution
 * 2400×3600 RGBA PNG canvases (5MB+ each). That's fine for local use, but
 * it's what was making uploads slow, delaying the "upload complete" QR
 * state, and adding avoidable data to every session's storage footprint.
 *
 * compressPhotoForUpload() re-encodes that PNG as a 24-bit JPEG at the
 * SAME 2400×3600 pixel dimensions (no resizing, no crop) — matching the
 * DSLRBooth-style export spec (2400×3600 @ 96 DPI, 24-bit, ideally <1MB)
 * — while keeping quality effectively indistinguishable for photo content.
 * It only runs right before the network upload, on a throwaway canvas, so
 * it never touches sessionState's original blobs used anywhere else (e.g.
 * printing.js renders its own copy for the physical printer independently
 * of these Supabase uploads).
 */
async function compressPhotoForUpload(blob, { maxBytes = 1_000_000, startQuality = 0.92, minQuality = 0.6 } = {}) {
  if (!blob) return blob;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width  = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");

    // JPEG has no alpha channel. The exports are fully opaque already, but
    // flattening onto white first guards against stray semi-transparent
    // edge pixels turning black on re-encode.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    if (typeof bitmap.close === "function") bitmap.close();

    let quality  = startQuality;
    let jpegBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));

    // Step quality down only if still over target size; floors at minQuality
    // so we never sacrifice visible sharpness chasing the last few KB.
    while (jpegBlob && jpegBlob.size > maxBytes && quality > minQuality) {
      quality  = Math.max(minQuality, quality - 0.08);
      jpegBlob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    }

    if (!jpegBlob) return blob; // encoder failed — upload the original PNG rather than nothing
    return await _writeJpegDensity96(jpegBlob);
  } catch (e) {
    console.warn("[cloudStorage] Photo compression failed, uploading original:", e.message || e);
    return blob;
  }
}

/*
 * _writeJpegDensity96 — patches the JFIF APP0 header's density fields to
 * 96 DPI (units=1, X/Ydensity=96) so the uploaded JPEG carries the same
 * 96 DPI tag DSLRBooth stamps on its exports. canvas.toBlob's JPEG encoder
 * always writes a standard JFIF header at a fixed offset; if that shape
 * ever doesn't match (e.g. a future browser encoder), this just leaves the
 * blob untouched rather than risk corrupting it.
 */
async function _writeJpegDensity96(jpegBlob) {
  try {
    const bytes = new Uint8Array(await jpegBlob.arrayBuffer());
    const isJfif =
      bytes[0] === 0xFF && bytes[1] === 0xD8 &&       // SOI
      bytes[2] === 0xFF && bytes[3] === 0xE0 &&       // APP0
      bytes[9]  === 0x4A && bytes[10] === 0x46 &&      // 'J' 'F'
      bytes[11] === 0x49 && bytes[12] === 0x46;        // 'I' 'F'
    if (isJfif) {
      bytes[13] = 1;                        // units: 1 = dots per inch
      bytes[14] = 0x00; bytes[15] = 0x60;   // Xdensity = 96
      bytes[16] = 0x00; bytes[17] = 0x60;   // Ydensity = 96
      return new Blob([bytes], { type: "image/jpeg" });
    }
  } catch (e) {
    console.warn("[cloudStorage] Could not set JPEG DPI metadata:", e.message || e);
  }
  return jpegBlob;
}

/*
 * _isAlreadyExistsError — returns true for Supabase Storage / PostgREST
 * errors that mean "this resource was already uploaded".
 *
 * Supabase Storage surfaces this as:
 *   { statusCode: "23505", error: "Duplicate", message: "The resource already exists" }
 * PostgREST (DB insert) surfaces it as:
 *   { code: "23505", message: "duplicate key value violates unique constraint …" }
 *
 * Treating these as success in the offline-retry path prevents infinite loops
 * when reconnecting after a session that was already partially uploaded before
 * the connection dropped.
 */
function _isAlreadyExistsError(err) {
  if (!err) return false;
  const code    = String(err.code    || err.statusCode || "");
  const message = String(err.message || err.error      || "").toLowerCase();
  return (
    code === "23505" ||
    message.includes("already exists") ||
    message.includes("duplicate key") ||
    message.includes("duplicate")
  );
}

/*
 * makeThumbBlob -- small JPEG preview of an uploaded image, so the gallery
 * filmstrip and the admin session grid don't have to download the full
 * ~1 MB file just to draw a 80-300 px thumbnail. Best-effort: callers
 * treat null / a throw as "no thumbnail" and carry on.
 */
async function makeThumbBlob(blob, maxDim = 360, quality = 0.72) {
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width  * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, w, h);
    return await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  } finally {
    if (bitmap.close) bitmap.close();
  }
}

const cloudStorage = {
  isAvailable() {
    return CLOUD_CONFIG.enabled && typeof supabase !== "undefined"
      && !!CLOUD_CONFIG.supabaseUrl && !!CLOUD_CONFIG.supabaseAnonKey;
  },

  async uploadBlob(blob, path) {
    const client = getSupabaseClient();
    // upsert is intentionally false — every session has a unique ID so paths
    // are never reused. upsert:true internally requires UPDATE permission on
    // storage.objects which the anon role does not have.
    //
    // "The resource already exists" (Supabase error code "23505" or message
    // containing "already exists") means the file was uploaded successfully
    // during the original attempt before the connection dropped. In that case
    // the queued retry should treat it as done and just return the public URL
    // — NOT throw and loop forever.
    // Egress: session media never changes after upload (unique path per session,
    // upsert:false), so browsers and the CDN may keep it for a year instead of
    // Supabase's 1-hour default -- repeat gallery/admin views then cost nothing.
    // session.json keeps the short default lifetime.
    const cacheControl = /\/session\.json$/.test(path) ? "3600" : "31536000";
    const { error } = await client.storage.from(CLOUD_CONFIG.bucketName).upload(path, blob, {
      upsert: false,
      cacheControl,
      contentType: blob.type || "application/octet-stream"
    });
    if (error && !_isAlreadyExistsError(error)) throw error;
    const { data } = client.storage.from(CLOUD_CONFIG.bucketName).getPublicUrl(path);
    return data.publicUrl;
  },

  /*
   * _backupSessionMediaLocally — best-effort local disk copy of the raw
   * session blobs, purely as a fallback in case the Supabase upload never
   * goes through. Never awaited by callers and never throws outward — a
   * failure here must not affect the guest's session or the real upload
   * in _saveSessionOnce() below. Only runs when running inside Electron
   * (electronAPI.sessions is exposed by preload.js).
   */
  async _backupSessionMediaLocally(sessionData) {
    if (typeof electronAPI === "undefined" || !electronAPI.sessions) return;
    const id = sessionData.id;
    const jobs = [];

    const backup = async (blob, filename) => {
      if (!blob) return;
      try {
        const buf = await blob.arrayBuffer();
        const res = await electronAPI.sessions.saveMedia(id, filename, buf);
        if (!res || !res.success) console.warn(`[cloudStorage] Local backup of ${filename} failed (non-fatal):`, res && res.error);
      } catch (e) {
        console.warn(`[cloudStorage] Local backup of ${filename} threw (non-fatal):`, e.message || e);
      }
    };

    if (sessionData.finalStripPng)   jobs.push(backup(sessionData.finalStripPng,   "strip.jpg"));
    if (sessionData.finalStripVideo) jobs.push(backup(sessionData.finalStripVideo, `strip-live.${videoExtensionFor(sessionData.finalStripVideo)}`));
    if (sessionData.printReadyPng)   jobs.push(backup(sessionData.printReadyPng,   "strip-print.jpg"));
    if (Array.isArray(sessionData.individualPhotos)) {
      sessionData.individualPhotos.forEach((photoBlob, i) => {
        if (photoBlob) jobs.push(backup(photoBlob, `photo-${i + 1}.jpg`));
      });
    }
    await Promise.all(jobs);
  },

  async saveSession(sessionData) {
    // Fire-and-forget local backup — runs alongside the real upload below,
    // never blocks it and never affects its success/failure.
    this._backupSessionMediaLocally(sessionData).catch(() => {});

    // ── Offline guard: if upload throws, enqueue and return gracefully ────────
    // The actual upload attempt is wrapped below; on catch we hand off to the
    // offline queue so the booth can keep running without interruption.
    return this._saveSessionOnce(sessionData).catch(async (err) => {
      console.warn("[cloudStorage] Upload failed — queuing for retry:", err.message || err);
      await offlineQueue.enqueue(sessionData);
      // Propagate so qr.js can show the "Upload unavailable" fallback QR
      throw err;
    });
  },

  // Never rejects: a failed section leaves null in its place and the session still saves.
  async _uploadCutSections(sessionData) {
    const cuts = (typeof LAYOUT_CONFIGS !== "undefined") && LAYOUT_CONFIGS[sessionData.frameType]?.cutPieces;
    if (!cuts || !sessionData.finalStripPng) return null;
    try {
      const sheet = await createImageBitmap(sessionData.finalStripPng);
      // Cut coordinates are in print-canvas pixels; scale them to the image actually being uploaded.
      const k = sheet.width / LAYOUT_CONFIGS[sessionData.frameType].canvasWidth;
      const paths = await Promise.all(cuts.map(async (cut, i) => {
        try {
          const w = Math.round(cut.w * k), h = Math.round(cut.h * k);
          const canvas = document.createElement("canvas");
          canvas.width  = cut.turn ? h : w;
          canvas.height = cut.turn ? w : h;
          const ctx = canvas.getContext("2d");
          if (cut.turn) { ctx.translate(h, 0); ctx.rotate(Math.PI / 2); }
          ctx.drawImage(sheet, cut.x * k, cut.y * k, cut.w * k, cut.h * k, 0, 0, w, h);
          const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.92));
          if (!blob) return null;
          const path = `sessions/${sessionData.id}/section-${i + 1}.jpg`;
          await this.uploadBlob(blob, path);
          return path;
        } catch (e) {
          console.warn(`[cloudStorage] Section ${i + 1} upload failed:`, e.message || e);
          return null;
        }
      }));
      if (sheet.close) sheet.close();
      return paths;
    } catch (e) {
      console.warn("[cloudStorage] Cut sections skipped:", e.message || e);
      return null;
    }
  },

  async _saveSessionOnce(sessionData) {
    // Compress the two full-resolution PNG exports to 24-bit JPEG right
    // before they go over the network (see compressPhotoForUpload above).
    // Mutating sessionData in place means a failed attempt re-queues the
    // already-compressed blobs for offline retry instead of the original
    // 5MB+ PNGs, and the `type` check keeps a retry from re-compressing
    // an already-compressed blob.
    // Speed: the two PNG->JPEG compressions are independent, so they run together.
    await Promise.all([
      (async () => {
        if (sessionData.finalStripPng && sessionData.finalStripPng.type !== "image/jpeg") {
          sessionData.finalStripPng = await compressPhotoForUpload(sessionData.finalStripPng);
        }
      })(),
      (async () => {
        if (sessionData.printReadyPng && sessionData.printReadyPng.type !== "image/jpeg") {
          sessionData.printReadyPng = await compressPhotoForUpload(sessionData.printReadyPng);
        }
      })()
    ]);

    // Vintage Cuts: also upload each of the four cut sections as its own image (upright, the same
    // turn as Print & QR). Built here from the strip, so offline retries get them too. strip.jpg is
    // still uploaded because the current gallery reads it.
    // Not awaited: the QR must not wait for these. The paths are fixed, so session.json can list
    // them now, and the gallery shows the whole strip until all four have arrived.
    this._uploadCutSections(sessionData);
    const cutList = (typeof LAYOUT_CONFIGS !== "undefined") && LAYOUT_CONFIGS[sessionData.frameType]?.cutPieces;
    const sectionPaths = cutList ? cutList.map((_, i) => `sessions/${sessionData.id}/section-${i + 1}.jpg`) : null;

    // Speed: strip, video and print-ready uploads used to go one after another; they are
    // independent, so they now upload in parallel (same paths, same URLs, same failure rule:
    // any failure rejects and the session goes to the offline queue).
    // Speed: it is only STARTED here — the thumbnails and individual photos below now start right
    // away too (they used to wait for these three to finish), and everything is awaited together.
    const bigUploadsPromise = Promise.all([
      sessionData.finalStripPng
        ? this.uploadBlob(sessionData.finalStripPng, `sessions/${sessionData.id}/strip.jpg`)
        : null,
      sessionData.finalStripVideo
        ? this.uploadBlob(sessionData.finalStripVideo, `sessions/${sessionData.id}/strip-live.${videoExtensionFor(sessionData.finalStripVideo)}`)
        : null,
      sessionData.printReadyPng
        ? this.uploadBlob(sessionData.printReadyPng, `sessions/${sessionData.id}/strip-print.jpg`)
        : null
    ]);

    // Thumbnails (defined below) start NOW and upload alongside the individual photos instead
    // of after them. They never reject (putThumb catches its own errors).
    const _thumbsStart = () => {
      const putThumb = async (srcBlob, name, maxDim) => {
        if (!srcBlob) return null;
        try {
          const tb = await makeThumbBlob(srcBlob, maxDim);
          if (!tb) return null;
          const p = `sessions/${sessionData.id}/${name}`;
          await this.uploadBlob(tb, p);
          return p;
        } catch (e) {
          console.warn(`[cloudStorage] Thumbnail ${name} skipped:`, e.message || e);
          return null;
        }
      };
      return Promise.all([
        putThumb(sessionData.finalStripPng, "thumb-strip.jpg", 720),
        putThumb(sessionData.printReadyPng, "thumb-print.jpg", 720),
        ...(Array.isArray(sessionData.individualPhotos)
          ? sessionData.individualPhotos.map((b, i) => putThumb(b, `thumb-${i + 1}.jpg`, 360))
          : [])
      ]);
    };
    const thumbResultsPromise = _thumbsStart();

    // Individual photos — qr.js's _compressIndividualPhotos() already
    // re-encoded these 4 (or fewer) shots as JPEG and downscaled them so
    // the set totals ≤1.5MB, so no further compression happens here, just
    // upload. Order matches selectedShots (a missing/null shot at index i
    // uploads nothing for that slot and leaves a null in the paths array
    // so gallery.js's grid can skip it while keeping the other positions
    // correct). Each upload is isolated in its own try/catch — one failed
    // photo (e.g. a transient network blip) must not throw and abort the
    // Promise.all below, which would otherwise take the strip/video/QR
    // upload down with it even though those succeeded independently.
    const individualPhotoPaths = [];
    const photosPromise = (async () => {
    if (Array.isArray(sessionData.individualPhotos) && sessionData.individualPhotos.length) {
      await Promise.all(
        sessionData.individualPhotos.map(async (photoBlob, i) => {
          if (!photoBlob) { individualPhotoPaths[i] = null; return; }
          const path = `sessions/${sessionData.id}/photo-${i + 1}.jpg`;
          try {
            await this.uploadBlob(photoBlob, path);
            individualPhotoPaths[i] = path;
          } catch (e) {
            console.warn(`[cloudStorage] Individual photo ${i + 1} upload failed:`, e.message || e);
            individualPhotoPaths[i] = null;
          }
        })
      );
      console.info(
        `[cloudStorage] Individual photos: ${individualPhotoPaths.filter(Boolean).length}/${sessionData.individualPhotos.length} uploaded for session ${sessionData.id}.`
      );
    }
    })();

    // Now wait for everything that was started above. The three big uploads are checked first: if
    // one fails the whole save fails (and goes to the offline queue) exactly as before. The photos and
    // thumbnails never reject (each catches its own errors).
    const [finalStripUrl, finalStripVideoUrl, printReadyUrl] = await bigUploadsPromise;
    await photosPromise;

    // Small preview thumbnails — already uploading in parallel (started above).
    //   thumb-strip.jpg  gallery strip tile + admin card (flipbook)
    //   thumb-print.jpg  admin card (everything except flipbook)
    //   thumb-N.jpg      gallery filmstrip, one per individual photo
    const thumbResults = await thumbResultsPromise;
    const stripThumbPath   = thumbResults[0];
    const photoThumbPaths  = thumbResults.slice(2);

    const sessionJson = {
      id: sessionData.id,
      frameType: sessionData.frameType,
      design: sessionData.design,
      stripPath:       finalStripUrl      ? `sessions/${sessionData.id}/strip.jpg`                                             : null,
      stripVideoPath:  finalStripVideoUrl ? `sessions/${sessionData.id}/strip-live.${videoExtensionFor(sessionData.finalStripVideo)}` : null,
      printReadyPath:  printReadyUrl      ? `sessions/${sessionData.id}/strip-print.jpg`                                       : null,
      individualPhotoPaths: individualPhotoPaths.length ? individualPhotoPaths : null,
      stripThumbPath:       stripThumbPath || null,
      individualThumbPaths: photoThumbPaths.some(Boolean) ? photoThumbPaths : null,
      sectionPaths,                       // Vintage Cuts: [section-1 … section-4], else null
      createdAt: new Date().toISOString()
    };

    const jsonBlob = new Blob([JSON.stringify(sessionJson)], { type: "application/json" });
    await this.uploadBlob(jsonBlob, `sessions/${sessionData.id}/session.json`);

    try {
      const client = getSupabaseClient();
      const { error } = await client.from("sessions").insert({
        id: sessionData.id,
        frame_type: sessionData.frameType,
        design: sessionData.design,
        final_strip_url: finalStripUrl,
        final_strip_video_url: finalStripVideoUrl,
        print_ready_url: printReadyUrl
      });
      // 23505 = unique_violation: row was already inserted on the first
      // (partial) attempt before the connection dropped — safe to ignore.
      if (error && !_isAlreadyExistsError(error)) throw error;
      if (error && _isAlreadyExistsError(error)) {
        console.info("[cloudStorage] sessions row already exists — skipping insert (idempotent retry).");
      }
    } catch (e) {
      console.error("[cloudStorage] Could not mirror session into sessions table:", e.message || e);
    }

    // Admin > Sales: best-effort, never throws, not awaited (see salesRecorder).
    salesRecorder.recordSale(sessionData);

    return { url: `${CLOUD_CONFIG.galleryBaseUrl}${sessionData.id}` };
  },

  async getSession(sessionId) {
    const client = getSupabaseClient();
    const { data: urlData } = client.storage
      .from(CLOUD_CONFIG.bucketName)
      .getPublicUrl(`sessions/${sessionId}/session.json`);
    const res = await fetch(`${urlData.publicUrl}?t=${Date.now()}`);
    if (!res.ok) return null;
    const session = await res.json();

    function sign(path) {
      if (!path) return null;
      const { data } = client.storage
        .from(CLOUD_CONFIG.bucketName)
        .getPublicUrl(path);
      return data.publicUrl;
    }

    function isPath(v) { return v && v.startsWith("sessions/"); }

    const [finalStripUrl, finalStripVideoUrl, printReadyUrl] = await Promise.all([
      isPath(session.stripPath)      ? sign(session.stripPath)      : (session.finalStripUrl || null),
      isPath(session.stripVideoPath) ? sign(session.stripVideoPath) : (session.finalStripVideoUrl || null),
      isPath(session.printReadyPath) ? sign(session.printReadyPath) : (session.printReadyUrl || null)
    ]);

    // Individual photo grid (up to 4) — session.individualPhotoPaths is the
    // array _saveSessionOnce() wrote (nulls preserved for any skipped
    // slot); older sessions saved before this field existed just won't
    // have it, so the grid stays hidden for them (gallery.js already
    // handles an empty/missing array).
    if (!Array.isArray(session.individualPhotoPaths)) {
      console.info(`[cloudStorage] session ${sessionId} has no individualPhotoPaths — likely saved before that field existed; photo grid will stay hidden.`);
    }
    const individualPhotoUrls = Array.isArray(session.individualPhotoPaths)
      ? session.individualPhotoPaths.map((p) => (isPath(p) ? sign(p) : (p || null)))
      : (session.individualPhotoUrls || []);

    // Small thumbnails for the gallery filmstrip (absent on sessions saved
    // before thumbnails existed -> gallery.js falls back to lazy numbered tiles).
    const stripThumbUrl = isPath(session.stripThumbPath) ? sign(session.stripThumbPath) : null;
    const individualThumbUrls = Array.isArray(session.individualThumbPaths)
      ? session.individualThumbPaths.map((p) => (isPath(p) ? sign(p) : null))
      : [];

    return {
      id: session.id,
      frameType: session.frameType,
      design: session.design,
      finalStripUrl,
      finalStripVideoUrl,
      printReadyUrl,
      sectionUrls: Array.isArray(session.sectionPaths) ? session.sectionPaths.map((p) => (isPath(p) ? sign(p) : null)) : [],
      individualPhotoUrls,
      stripThumbUrl,
      individualThumbUrls,
      photos: []
    };
  },

  /*
   * thumbUrl -- public URL of a session's small admin thumbnail.
   *   kind "print" = the printed sheet, "strip" = the single strip.
   * Deterministic (no DB column needed); sessions saved before thumbnails
   * existed simply 404 and the admin grid falls back to the full image.
   */
  thumbUrl(sessionId, kind) {
    const client = getSupabaseClient();
    if (!client || !sessionId) return "";
    const { data } = client.storage
      .from(CLOUD_CONFIG.bucketName)
      .getPublicUrl(`sessions/${sessionId}/thumb-${kind === "strip" ? "strip" : "print"}.jpg`);
    return (data && data.publicUrl) || "";
  },

  // opts.isReprint — set by Admin > Sessions reprints so they are not added to the sale's original print_count.
  async logPrintEvent(sessionId, quantity, opts) {
    // print_events.session_id has a foreign key to the `sessions` row, and that row is only
    // inserted when the session UPLOAD finishes (end of _saveSessionOnce). Printing usually
    // finishes first, so the insert used to fail with 409 / print_events_session_id_fkey and
    // the print was never counted. On that specific error, retry in the background (callers
    // don't await this) until the session row exists; any other error is logged once.
    const RETRY_DELAYS_MS = [0, 5000, 10000, 20000, 30000];
    const isFkError = (err) => !!err && (err.code === "23503" || /foreign key/i.test(err.message || ""));
    for (let attempt = 0; attempt < RETRY_DELAYS_MS.length; attempt++) {
      if (RETRY_DELAYS_MS[attempt]) await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      try {
        const client = getSupabaseClient();
        const { error } = await client.from("print_events").insert({ session_id: sessionId, quantity: quantity || 1 });
        if (!error) {
          if (!(opts && opts.isReprint)) salesRecorder.addPrints(sessionId, quantity || 1);
          return;
        }
        if (!isFkError(error) || attempt === RETRY_DELAYS_MS.length - 1) throw error;
      } catch (e) {
        if (!isFkError(e) || attempt === RETRY_DELAYS_MS.length - 1) {
          console.error("[cloudStorage] Could not log print event:", e.message || e);
          return;
        }
      }
    }
  },

  /*
   * saveFlipbookPrintSheets — uploads the two pixel-exact A4 sheets a live
   * flipbook session just sent to the printer (see printing.js's flipbook
   * _autoPrint() branch) and records their URLs on the session's row so
   * Admin > Sessions can reprint later without regenerating the flipbook
   * (the guest's original 19 extracted frames aren't kept around after
   * this point — the sheets themselves are the only durable record).
   *
   * Reuses the existing `print_ready_url` column for sheet 1 (mirrors every
   * other product's single print-ready file) and a new `print_ready_url_2`
   * column for sheet 2 and `print_ready_url_3` for sheet 3 (only written when a
   * third sheet is passed) — requires:
   *   ALTER TABLE sessions ADD COLUMN IF NOT EXISTS print_ready_url_2 text;
   *   ALTER TABLE sessions ADD COLUMN IF NOT EXISTS print_ready_url_3 text;
   * (see supabase-add-flipbook-a4-page3.sql)
   * on Supabase, plus an UPDATE policy permitting the anon role to update
   * its own just-inserted row (INSERT-only policies, e.g. the one already
   * used by _saveSessionOnce()'s insert, will reject this call). Wrapped in
   * try/catch and never thrown to the caller — this is best-effort
   * bookkeeping and must never block or fail the guest's actual print job.
   */
  /*
   * saveFlipbookPrintSheetsLocally — writes the three generated A4 flipbook sheets to this
   * machine's disk (same electronAPI.sessions.saveMedia channel the session backup above uses,
   * so they land in the session's local folder) so staff can print them by hand even when the
   * upload is slow or fails. Independent of the Supabase upload: never throws, never blocks it.
   * Returns true only if all three sheets were written.
   */
  async saveFlipbookPrintSheetsLocally(sessionId, page1Blob, page2Blob, page3Blob) {
    if (typeof electronAPI === "undefined" || !electronAPI.sessions || !electronAPI.sessions.saveMedia) {
      console.warn("[cloudStorage] Flipbook sheets not saved locally — not running inside Electron.");
      return false;
    }
    const sheets = [
      [page1Blob, "flipbook-a4-page-1.png"],
      [page2Blob, "flipbook-a4-page-2.png"],
      [page3Blob, "flipbook-a4-page-3.png"]
    ];
    const results = await Promise.all(sheets.map(async ([blob, filename]) => {
      if (!blob) return false;
      try {
        const res = await electronAPI.sessions.saveMedia(sessionId, filename, await blob.arrayBuffer());
        if (res && res.success) {
          console.info(`[cloudStorage] Saved ${filename} locally${res.path ? ": " + res.path : ""}`);
          return true;
        }
        console.warn(`[cloudStorage] Local save of ${filename} failed:`, res && res.error);
      } catch (e) {
        console.warn(`[cloudStorage] Local save of ${filename} threw:`, e.message || e);
      }
      return false;
    }));
    return results.every(Boolean);
  },

  async saveFlipbookPrintSheets(sessionId, page1Blob, page2Blob, page3Blob) {
    try {
      const [printReadyUrl, printReadyUrl2, printReadyUrl3] = await Promise.all([
        this.uploadBlob(page1Blob, `sessions/${sessionId}/print-a4-1.png`),
        this.uploadBlob(page2Blob, `sessions/${sessionId}/print-a4-2.png`),
        // Third sheet (30-page flipbook). Optional so older callers that only pass 2 sheets still work.
        page3Blob ? this.uploadBlob(page3Blob, `sessions/${sessionId}/print-a4-3.png`) : Promise.resolve(null)
      ]);

      const client = getSupabaseClient();
      // .select() after .update() is required to detect an RLS-blocked
      // update: PostgREST does NOT return an `error` when an UPDATE's RLS
      // policy silently matches 0 rows — it reports success with an empty
      // result. Without forcing a return payload here, a missing/incorrect
      // UPDATE policy for the anon role would fail completely silently,
      // leaving print_ready_url null with no warning anywhere.
      const { data, error } = await client.from("sessions")
        .update(printReadyUrl3
          ? { print_ready_url: printReadyUrl, print_ready_url_2: printReadyUrl2, print_ready_url_3: printReadyUrl3 }
          : { print_ready_url: printReadyUrl, print_ready_url_2: printReadyUrl2 })
        .eq("id", sessionId)
        .select();
      if (error) throw error;
      if (!data || data.length === 0) {
        throw new Error(
          `Update matched 0 rows for session ${sessionId} — the sessions table's ` +
          `UPDATE row-level-security policy for the anon role is missing, disabled, ` +
          `or scoped incorrectly.`
        );
      }

      return { printReadyUrl, printReadyUrl2, printReadyUrl3 };
    } catch (e) {
      console.warn("[cloudStorage] Could not save flipbook print sheets for later reprint:", e.message || e);
      return null;
    }
  }
};

/* ===========================================================
 * ADMIN-ONLY FUNCTIONS — used exclusively by admin pages.
 * Relies on an authenticated Supabase session; RLS policies
 * in supabase-templates-setup.sql reject anonymous callers.
 * =========================================================== */
const adminStorage = {
  getClient() {
    return getSupabaseClient();
  },

  async signIn(email, password) {
    const client = getSupabaseClient();
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data.user;
  },

  async signOut() {
    const client = getSupabaseClient();
    await client.auth.signOut();
  },

  async getCurrentUser() {
    const client = getSupabaseClient();
    const { data } = await client.auth.getUser();
    return data?.user || null;
  },

  onAuthChange(callback) {
    const client = getSupabaseClient();
    client.auth.onAuthStateChange((_event, session) => callback(session?.user || null));
  },

  async listAllSessions() {
    const client = getSupabaseClient();
    const { data, error } = await client
      .from("sessions")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  async deleteSession(sessionId) {
    const client = getSupabaseClient();
    const prefix = `sessions/${sessionId}`;
    const { data: files, error: listError } = await client.storage
      .from(CLOUD_CONFIG.bucketName)
      .list(prefix);
    if (listError) throw listError;
    if (files && files.length) {
      const paths = files.map((f) => `${prefix}/${f.name}`);
      const { data: removed, error: removeError } = await client.storage.from(CLOUD_CONFIG.bucketName).remove(paths);
      if (removeError) throw removeError;
      // Supabase Storage returns NO error when row-level security silently
      // blocks a delete — it just returns fewer (or zero) removed objects.
      // Without this check the admin saw "Deleted" while nothing was removed.
      if (!removed || removed.length < paths.length) {
        throw new Error(
          `Storage removed ${removed ? removed.length : 0} of ${paths.length} files for session ${sessionId} — ` +
          `the storage.objects DELETE policy for signed-in users is probably missing.`
        );
      }
    }
    // Same silent-failure pattern on the table: .select() returns the deleted
    // rows, so zero rows back means RLS blocked the DELETE (or the row is gone).
    const { data: deletedRows, error: deleteRowError } = await client
      .from("sessions").delete().eq("id", sessionId).select();
    if (deleteRowError) throw deleteRowError;
    if (!deletedRows || deletedRows.length === 0) {
      throw new Error(
        `Session ${sessionId} was not deleted from the sessions table — the table's DELETE ` +
        `row-level-security policy for signed-in users is probably missing.`
      );
    }
  },

  async getStats() {
    const client = getSupabaseClient();
    const [{ count: photostripCount, error: countError }, printResult, sessions] = await Promise.all([
      client.from("sessions").select("*", { count: "exact", head: true }),
      client.from("print_events").select("quantity"),
      this.listAllSessions()
    ]);
    if (countError) throw countError;
    if (printResult.error) throw printResult.error;
    const totalCopiesPrinted = (printResult.data || []).reduce((sum, row) => sum + (row.quantity || 0), 0);
    let totalBytes = 0;
    for (const session of sessions) {
      const { data: files, error } = await client.storage
        .from(CLOUD_CONFIG.bucketName)
        .list(`sessions/${session.id}`);
      if (error) continue;
      totalBytes += (files || []).reduce((sum, f) => sum + (f.metadata?.size || 0), 0);
    }
    return { photostripCount: photostripCount || 0, totalCopiesPrinted, totalStorageBytes: totalBytes };
  }
};

/* ===========================================================
 * SALES RECORDER — kiosk side, best-effort.
 *
 * Writes one `sales` row (Admin > Sales) per saved session and keeps its print_count
 * current. Everything here is wrapped so it can NEVER throw or delay a session save,
 * print or upload. Sales has no foreign key to `sessions`, so these rows outlive the
 * 3-day session cleanup. Needs sql/2026-11-add-sales-expenses.sql; without it the
 * calls just log a warning.
 *
 * Price: sessions don't carry what the guest paid, so the sale is recorded at the
 * "Default price per session" saved in Admin > Sales > Sales settings (localStorage
 * key studrio_sales_default_price) and can be edited there afterwards.
 * =========================================================== */
const salesRecorder = {
  PRICE_KEY: "studrio_sales_default_price",
  ALL_PHOTOS_FEE: 25,

  // "standard" | "drop" | null (unknown). Same source Admin > Hardware uses.
  async _boothMode() {
    let raw = null;
    try {
      const api = window.electronAPI && window.electronAPI.boothMode;
      if (api && api.get) { const info = await api.get(); raw = info && info.current; }
    } catch (_) { /* fall through */ }
    if (!raw) { try { const bm = window.BOOTH_MODE; raw = bm && (bm.id || bm.mode); } catch (_) { /* ignore */ } }
    raw = String(raw || "").trim().toLowerCase();
    return raw === "standard" || raw === "drop" ? raw : null;
  },

  _templateName(designId) {
    try {
      if (typeof STRIP_DESIGNS !== "undefined") {
        const d = STRIP_DESIGNS.find((x) => String(x.id) === String(designId));
        if (d && d.label) return d.label;
      }
    } catch (_) { /* ignore */ }
    return null;
  },

  async recordSale(sessionData) {
    try {
      const client = getSupabaseClient();
      if (!client || !sessionData || !sessionData.id) return;
      const price = parseFloat(localStorage.getItem(this.PRICE_KEY));
      const fee = sessionData.getAllPhotos ? this.ALL_PHOTOS_FEE : 0;
      const row = {
        session_id: String(sessionData.id),
        total_price: (isFinite(price) && price >= 0 ? price : 0) + fee,   // includes the add-on
        booth_mode: await this._boothMode(),
        template_name: this._templateName(sessionData.design),
        frame_type: sessionData.frameType || null,
        print_count: 0,
        source: "kiosk"
      };
      if (fee) row.all_photos_fee = fee;                 // the add-on on its own (sales.all_photos_fee)
      let { error } = await client.from("sales").insert(row);
      if (error && fee && /all_photos_fee/.test(error.message || "")) {
        console.warn("[salesRecorder] sales.all_photos_fee column is missing — add-on saved in total_price only.");
        delete row.all_photos_fee;
        ({ error } = await client.from("sales").insert(row));
      }
      // 23505 = this session already has a sales row (idempotent retry) — fine.
      if (error && !_isAlreadyExistsError(error)) throw error;
    } catch (e) {
      console.warn("[salesRecorder] Could not record sale:", e.message || e);
    }
  },

  // Adds printed copies to the session's sale. The sale row is inserted at the end of the
  // session upload, so if it isn't there yet, retry a few times (same idea as logPrintEvent).
  async addPrints(sessionId, quantity) {
    const DELAYS_MS = [0, 4000, 12000, 30000];
    for (const delay of DELAYS_MS) {
      if (delay) await new Promise((r) => setTimeout(r, delay));
      try {
        const client = getSupabaseClient();
        if (!client) return;
        const { data, error } = await client.rpc("sales_add_print", { p_session_id: String(sessionId), p_quantity: quantity || 1 });
        if (error) throw error;
        if (data > 0) return;
      } catch (e) {
        console.warn("[salesRecorder] Could not add prints:", e.message || e);
        return;
      }
    }
  }
};

/* ===========================================================
 * FLIPBOOK PAGES — a Flipbook template is 30 individual page images.
 *
 * Stored in the `templates.flipbook_pages` column (jsonb): an array of exactly 30
 * Supabase Storage paths where ARRAY POSITION = PAGE ORDER (index 0 = page 1, index 29 = page 30).
 * Run this once in the Supabase SQL editor before uploading the first 30-page flipbook:
 *
 *     sql/2026-12-add-templates-flipbook-pages.sql
 *   (adds templates.flipbook_pages jsonb, the other flipbook columns the upload sends, sessions.print_ready_url_2/3,
 *    and reloads the API schema cache)
 *
 * Page files live in a dedicated Flipbook folder, separate from every other template:
 *     templates/flipbook/<slug>-<timestamp>/pages/page_01.png … page_30.png
 * A page that is replaced later is uploaded under a NEW name (page_05-<stamp>.png), so a page's
 * path always means the same file and the kiosk never re-downloads pages that did not change.
 * The kiosk mirrors the same path on disk, so the pages end up in a local Flipbook folder too.
 *
 * Shared by admin-template-manager.js (upload / edit) and asset-sync.js (kiosk validation).
 * =========================================================== */
const flipbookPages = {
  COUNT: 30,

  // templates/<slug>-<ts>  |  templates/flipbook/<slug>-<ts>  ->  templates/flipbook/<slug>-<ts>/pages
  folderFor(prefix) {
    const name = String(prefix || "")
      .replace(/\/pages$/, "")
      .replace(/^templates\//, "")
      .replace(/^flipbook\//, "");
    return `templates/flipbook/${name}/pages`;
  },

  pathFor(folder, order, stamp) {
    return `${folder}/page_${String(order).padStart(2, "0")}${stamp ? `-${stamp}` : ""}.png`;
  },

  // 1–30 from a stored path (page_07.png / page_07-k3x9.png), or null if it is not a page path
  orderOf(path) {
    const m = /\/page_(\d{2})(?:-[a-z0-9]+)?\.png$/i.exec(String(path || ""));
    return m ? parseInt(m[1], 10) : null;
  },

  // Is this saved list a complete, correctly ordered set? -> { ok, issues[] }
  check(paths) {
    const N = flipbookPages.COUNT, issues = [];
    if (!Array.isArray(paths) || !paths.length) return { ok: false, issues: ["No flipbook pages uploaded."] };
    const filled = paths.filter(Boolean).length;
    if (paths.length !== N || filled !== N) issues.push(`${filled} of ${N} pages uploaded.`);
    const seen = new Set();
    paths.forEach((p, i) => {
      if (!p) return;
      const o = flipbookPages.orderOf(p);
      if (o !== i + 1) issues.push(`Position ${i + 1} holds ${o === null ? "an unnumbered file" : `page ${o}`}.`);
      if (seen.has(p)) issues.push(`Position ${i + 1} repeats an earlier file.`);
      seen.add(p);
    });
    return { ok: !issues.length, issues };
  }
};

/* ===========================================================
 * TEMPLATE MANAGEMENT — admin-only, authenticated.
 * =========================================================== */
const adminTemplates = {
  getClient() {
    return getSupabaseClient();
  },

  /*
   * Lists all templates, ordered by sort_order then created_at.
   * Returns resolved public URLs for thumbnail and overlay files.
   */
  async listTemplates() {
    const client = getSupabaseClient();
    const { data, error } = await client
      .from("templates")
      .select("*")
      .order("sort_order", { ascending: true })
      .order("created_at",  { ascending: true });
    if (error) throw error;

    // Resolve public storage URLs for display in the admin panel
    return (data || []).map((t) => ({
      ...t,
      thumbnail_url:             t.thumbnail_path          ? this._publicUrl(t.thumbnail_path)          : null,
      overlay_url_2x6:           t.overlay_path_2x6        ? this._publicUrl(t.overlay_path_2x6)        : null,
      overlay_url_4x6:           t.overlay_path_4x6        ? this._publicUrl(t.overlay_path_4x6)        : null,
      keychain_overlay_url:      t.keychain_overlay_path   ? this._publicUrl(t.keychain_overlay_path)   : null,
      overlay_url_long_duo:               t.overlay_path_long_duo              ? this._publicUrl(t.overlay_path_long_duo)              : null,
      overlay_url_long_mini:              t.overlay_path_long_mini             ? this._publicUrl(t.overlay_path_long_mini)             : null,
      overlay_url_film_duo:               t.overlay_path_film_duo              ? this._publicUrl(t.overlay_path_film_duo)              : null,
      overlay_url_wide_mini:              t.overlay_path_wide_mini             ? this._publicUrl(t.overlay_path_wide_mini)             : null,
      // Strip preview overlays — used only on the selection/printing preview canvas,
      // never for the final print output. Each is sized to the preview region.
      preview_overlay_url_long_duo:       t.preview_overlay_path_long_duo      ? this._publicUrl(t.preview_overlay_path_long_duo)      : null,
      preview_overlay_url_long_mini:      t.preview_overlay_path_long_mini     ? this._publicUrl(t.preview_overlay_path_long_mini)     : null,
      preview_overlay_url_film_duo:       t.preview_overlay_path_film_duo      ? this._publicUrl(t.preview_overlay_path_film_duo)      : null,
      preview_overlay_url_wide_mini:      t.preview_overlay_path_wide_mini     ? this._publicUrl(t.preview_overlay_path_wide_mini)     : null,
      // Flipbook — 3 independent template slots (Cover Page, A4 Page 1, A4 Page 2).
      overlay_url_flipbook_cover:         t.overlay_path_flipbook_cover        ? this._publicUrl(t.overlay_path_flipbook_cover)        : null,
      overlay_url_flipbook_a4_1:          t.overlay_path_flipbook_a4_1         ? this._publicUrl(t.overlay_path_flipbook_a4_1)         : null,
      overlay_url_flipbook_a4_2:          t.overlay_path_flipbook_a4_2         ? this._publicUrl(t.overlay_path_flipbook_a4_2)         : null,
      overlay_url_flipbook_a4_3:          t.overlay_path_flipbook_a4_3         ? this._publicUrl(t.overlay_path_flipbook_a4_3)         : null,
      // Flipbook Overlay — screen-only decorative frame graphic for the
      // Video Selection preview and Print & QR video loop (never printed).
      overlay_url_flipbook_preview:       t.overlay_path_flipbook_preview      ? this._publicUrl(t.overlay_path_flipbook_preview)      : null,
      // Flipbook — the 30 individual page files, in page order (null entries = missing page)
      flipbook_page_urls:                 Array.isArray(t.flipbook_pages)
                                            ? t.flipbook_pages.map((p) => p ? this._publicUrl(p) : null)
                                            : null,
      // Print & QR "Custom Music & Background" — per-template music track (admin preview only;
      // the kiosk downloads it through asset-sync.js).
      print_music_url:                    t.print_music_path                   ? this._publicUrl(t.print_music_path)                   : null
    }));
  },

  _publicUrl(storagePath) {
    const client = getSupabaseClient();
    const { data } = client.storage.from(CLOUD_CONFIG.bucketName).getPublicUrl(storagePath);
    return data.publicUrl;
  },

  /*
   * Uploads a new template.
   * Parameters:
   *   name          — display name (string)
   *   assetType     — "Originals" | "Designs" | "Accessories"
   *   file2x6                — File object for the 2×6 overlay PNG (or null)
   *   file4x6                — File object for the 4×6 overlay PNG (or null)
   *   fileLongDuo            — File object for the Long Duo overlay PNG (or null)
   *   fileLongMini           — File object for the Long Mini overlay PNG (or null)
   *   fileFilmDuo            — File object for the Film Duo overlay PNG (or null)
   *   fileWideMini           — File object for the Wide Mini overlay PNG (or null)
   *   thumbFile              — File object for the thumbnail image (or null)
   *   previewFileLongDuo     — File object for the Long Duo STRIP PREVIEW overlay (or null)
   *   previewFileLongMini    — File object for the Long Mini STRIP PREVIEW overlay (or null)
   *   previewFileFilmDuo     — File object for the Film Duo STRIP PREVIEW overlay (or null)
   *   previewFileWideMini    — File object for the Wide Mini STRIP PREVIEW overlay (or null)
   *   fileFlipbookCover      — File object for the Flipbook Cover Page slot (or null)
   *   fileFlipbookA4Page1    — File object for the Flipbook A4 Page 1 slot (or null)
   *   fileFlipbookA4Page2    — File object for the Flipbook A4 Page 2 slot (or null)
   *   fileFlipbookA4Page3    — File object for the Flipbook A4 Page 3 slot (or null)
   *   fileFlipbookPreview    — File object for the Flipbook Overlay (screen preview only, or null)
   *   flipbookPageFiles      — array of EXACTLY 30 File objects in page order (index 0 = page 1), or null.
   *                            Replaces the old 3 A4 sheets; saved to templates.flipbook_pages (see flipbookPages above)
   *   onFlipbookProgress     — optional (done, total) callback while the 30 pages upload
   *   filePrintMusic         — File object for the Print & QR background music (or null)
   *   customPrintEnabled     — true to switch on "Custom Music & Background" for this template
   *   printBgColors          — array of 2-3 "#rrggbb" colours for the animated Print & QR background
   *
   * Strip preview overlays are used ONLY on the selection/printing preview canvas
   * (not for final print). They are sized to the preview region:
   *   long-duo / long-mini / film-duo → 1200 × 3600 px
   *   wide-mini                       → 2400 × 1800 px
   *
   * Flipbook templates are a single record with 3 independent overlay slots
   * instead of one shared frame PNG:
   *   Cover Page — 1200 × 666 px, 300 DPI
   *   A4 Page 1  — 2480 × 3508 px, 300 DPI (matches FLIPBOOK_LAYOUT_CONFIG)
   *   A4 Page 2  — 2480 × 3508 px, 300 DPI
   *   A4 Page 3  — 2480 × 3508 px, 300 DPI (column overlay_path_flipbook_a4_3 — see
   *                supabase-add-flipbook-a4-page3.sql)
   *
   * Storage layout in the photobooth bucket:
   *   templates/<slug>/overlay_2x6.png
   *   templates/<slug>/overlay_4x6.png
   *   templates/<slug>/overlay_long_duo.png
   *   templates/<slug>/overlay_long_mini.png
   *   templates/<slug>/overlay_film_duo.png
   *   templates/<slug>/overlay_wide_mini.png
   *   templates/<slug>/preview_overlay_long_duo.png
   *   templates/<slug>/preview_overlay_long_mini.png
   *   templates/<slug>/preview_overlay_film_duo.png
   *   templates/<slug>/preview_overlay_wide_mini.png
   *   templates/<slug>/overlay_flipbook_cover.png
   *   templates/<slug>/overlay_flipbook_a4_1.png
   *   templates/<slug>/overlay_flipbook_a4_2.png
   *   templates/<slug>/overlay_flipbook_a4_3.png
   *   templates/<slug>/overlay_flipbook_preview.png
   *   templates/<slug>/print_music.<mp3|wav|ogg|m4a|aac>
   *   templates/<slug>/thumbnail.png
   */
  async uploadTemplate({ name, assetType, boothMode, file2x6, file4x6, fileLongDuo, fileLongMini, fileFilmDuo, fileWideMini, thumbFile,
                         previewFileLongDuo, previewFileLongMini, previewFileFilmDuo, previewFileWideMini,
                         fileFlipbookCover, fileFlipbookA4Page1, fileFlipbookA4Page2, fileFlipbookA4Page3, fileFlipbookPreview,
                         flipbookPageFiles, onFlipbookProgress,
                         filePrintMusic, customPrintEnabled, printBgColors }) {
    const client = getSupabaseClient();

    // 30-page flipbook: refuse anything but a full set before a single byte is uploaded
    const hasFlipbookPages = Array.isArray(flipbookPageFiles) && flipbookPageFiles.length > 0;
    if (hasFlipbookPages && (flipbookPageFiles.length !== flipbookPages.COUNT || flipbookPageFiles.some((f) => !f))) {
      throw new Error(`A flipbook needs exactly ${flipbookPages.COUNT} page files (got ${flipbookPageFiles.filter(Boolean).length}).`);
    }

    // Derive a URL-safe slug from the name for the storage prefix
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .substring(0, 48);
    // Append a short timestamp to avoid collisions on same-name uploads.
    // Flipbook templates live in their own folder: templates/flipbook/<slug>-<ts>/
    const prefix = hasFlipbookPages
      ? `templates/flipbook/${slug}-${Date.now()}`
      : `templates/${slug}-${Date.now()}`;

    const [
      overlayPath2x6,
      overlayPath4x6,
      overlayPathLongDuo,
      overlayPathLongMini,
      overlayPathFilmDuo,
      overlayPathWideMini,
      thumbnailPath,
      previewOverlayPathLongDuo,
      previewOverlayPathLongMini,
      previewOverlayPathFilmDuo,
      previewOverlayPathWideMini,
      overlayPathFlipbookCover,
      overlayPathFlipbookA4Page1,
      overlayPathFlipbookA4Page2,
      overlayPathFlipbookA4Page3,
      overlayPathFlipbookPreview
    ] = await Promise.all([
      file2x6             ? this._uploadFile(file2x6,             `${prefix}/overlay_2x6.png`,              "image/png") : Promise.resolve(null),
      file4x6             ? this._uploadFile(file4x6,             `${prefix}/overlay_4x6.png`,              "image/png") : Promise.resolve(null),
      fileLongDuo         ? this._uploadFile(fileLongDuo,         `${prefix}/overlay_long_duo.png`,         "image/png") : Promise.resolve(null),
      fileLongMini        ? this._uploadFile(fileLongMini,        `${prefix}/overlay_long_mini.png`,        "image/png") : Promise.resolve(null),
      fileFilmDuo         ? this._uploadFile(fileFilmDuo,         `${prefix}/overlay_film_duo.png`,         "image/png") : Promise.resolve(null),
      fileWideMini        ? this._uploadFile(fileWideMini,        `${prefix}/overlay_wide_mini.png`,        "image/png") : Promise.resolve(null),
      thumbFile           ? this._uploadFile(thumbFile,           `${prefix}/thumbnail.png`,                 thumbFile.type || "image/png") : Promise.resolve(null),
      previewFileLongDuo  ? this._uploadFile(previewFileLongDuo,  `${prefix}/preview_overlay_long_duo.png`, "image/png") : Promise.resolve(null),
      previewFileLongMini ? this._uploadFile(previewFileLongMini, `${prefix}/preview_overlay_long_mini.png`,"image/png") : Promise.resolve(null),
      previewFileFilmDuo  ? this._uploadFile(previewFileFilmDuo,  `${prefix}/preview_overlay_film_duo.png`, "image/png") : Promise.resolve(null),
      previewFileWideMini ? this._uploadFile(previewFileWideMini, `${prefix}/preview_overlay_wide_mini.png`,"image/png") : Promise.resolve(null),
      fileFlipbookCover   ? this._uploadFile(fileFlipbookCover,   `${prefix}/overlay_flipbook_cover.png`,   "image/png") : Promise.resolve(null),
      fileFlipbookA4Page1 ? this._uploadFile(fileFlipbookA4Page1, `${prefix}/overlay_flipbook_a4_1.png`,    "image/png") : Promise.resolve(null),
      fileFlipbookA4Page2 ? this._uploadFile(fileFlipbookA4Page2, `${prefix}/overlay_flipbook_a4_2.png`,    "image/png") : Promise.resolve(null),
      fileFlipbookA4Page3 ? this._uploadFile(fileFlipbookA4Page3, `${prefix}/overlay_flipbook_a4_3.png`,    "image/png") : Promise.resolve(null),
      fileFlipbookPreview ? this._uploadFile(fileFlipbookPreview, `${prefix}/overlay_flipbook_preview.png`, "image/png") : Promise.resolve(null)
    ]);

    // Flipbook pages — 30 individual files, uploaded in page order into templates/flipbook/<slug>-<ts>/pages/.
    // The column is only sent for a flipbook, so every other upload keeps working on a database where
    // the flipbook_pages column has not been added yet (see the SQL above, at flipbookPages).
    const flipbookCols = {};
    if (hasFlipbookPages) {
      const entries = flipbookPageFiles.map((file, i) => ({ order: i + 1, file }));
      const byOrder = await this.uploadFlipbookPages(prefix, entries, onFlipbookProgress);
      flipbookCols.flipbook_pages = entries.map((e) => byOrder[e.order]);
    }

    // Print & QR "Custom Music & Background" (per template). These columns are only sent when the
    // admin actually used the feature, so uploads keep working on a database where
    // supabase-add-template-print-music.sql has not been run yet.
    const printCols = {};
    if (filePrintMusic) {
      const musicExt  = (String(filePrintMusic.name || "").split(".").pop() || "mp3").toLowerCase();
      const musicMime = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac" }[musicExt] || "audio/mpeg";
      printCols.print_music_path = await this._uploadFile(filePrintMusic, `${prefix}/print_music.${musicExt}`, musicMime);
      printCols.print_music_name = filePrintMusic.name || null;
    }
    if (customPrintEnabled) {
      printCols.custom_print_enabled = true;
      printCols.print_bg_colors      = Array.isArray(printBgColors) ? printBgColors : null;
    }

    // Get the current max sort_order and place the new template at the end
    const { data: maxRow } = await client
      .from("templates")
      .select("sort_order")
      .order("sort_order", { ascending: false })
      .limit(1)
      .single();
    const nextOrder = maxRow ? (maxRow.sort_order || 0) + 1 : 0;

    const { data, error } = await client.from("templates").insert({
      name,
      asset_type:                        assetType || "frame_template",
      booth_mode:                        this._cleanBoothMode(boothMode),   // "standard" | "drop" | "both"
      overlay_path_2x6:                  overlayPath2x6,
      overlay_path_4x6:                  overlayPath4x6,
      overlay_path_long_duo:             overlayPathLongDuo,
      overlay_path_long_mini:            overlayPathLongMini,
      overlay_path_film_duo:             overlayPathFilmDuo,
      overlay_path_wide_mini:            overlayPathWideMini,
      preview_overlay_path_long_duo:     previewOverlayPathLongDuo,
      preview_overlay_path_long_mini:    previewOverlayPathLongMini,
      preview_overlay_path_film_duo:     previewOverlayPathFilmDuo,
      preview_overlay_path_wide_mini:    previewOverlayPathWideMini,
      overlay_path_flipbook_cover:       overlayPathFlipbookCover,
      overlay_path_flipbook_a4_1:        overlayPathFlipbookA4Page1,
      overlay_path_flipbook_a4_2:        overlayPathFlipbookA4Page2,
      overlay_path_flipbook_a4_3:        overlayPathFlipbookA4Page3,
      overlay_path_flipbook_preview:     overlayPathFlipbookPreview,
      thumbnail_path:                    thumbnailPath,
      ...flipbookCols,
      ...printCols,
      enabled:                           true,
      sort_order:                        nextOrder,
      version:                           1
    }).select().single();

    if (error) {
      // The row was not created, so do not leave its 30 page files behind in Storage.
      if (flipbookCols.flipbook_pages) await this._removeQuietly(flipbookCols.flipbook_pages);
      throw this._boothModeError(error);
    }
    return data;
  },

  /*
   * Uploads flipbook page files into the template's Flipbook folder (4 at a time).
   *   prefix      — the template's storage prefix (templates/<slug>-<ts> or templates/flipbook/<slug>-<ts>)
   *   entries     — [{ order: 1–30, file }]
   *   onProgress  — optional (done, total)
   *   stamp       — optional short string; adds "-<stamp>" to every file name. Used when REPLACING pages so
   *                 the new file gets a new path (the kiosk only downloads paths it has not stored yet).
   * Returns { [order]: storagePath }. If any file fails, the ones already uploaded are removed and the error is thrown.
   */
  async uploadFlipbookPages(prefix, entries, onProgress, stamp) {
    const folder = flipbookPages.folderFor(prefix);
    const out = {}, uploaded = [];
    let next = 0, finished = 0, failure = null;

    const worker = async () => {
      while (!failure && next < entries.length) {
        const e = entries[next++];
        const path = flipbookPages.pathFor(folder, e.order, stamp);
        try {
          await this._uploadFile(e.file, path, "image/png");
          uploaded.push(path);
          out[e.order] = path;
          finished++;
          if (typeof onProgress === "function") onProgress(finished, entries.length);
        } catch (err) {
          failure = failure || err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));

    if (failure) {
      await this._removeQuietly(uploaded);
      throw failure;
    }
    return out;
  },

  // Best-effort removal of storage files (clean-up paths). Never throws.
  async _removeQuietly(paths) {
    const list = (paths || []).filter(Boolean);
    if (!list.length) return;
    try {
      const { error } = await getSupabaseClient().storage.from(CLOUD_CONFIG.bucketName).remove(list);
      if (error) console.warn("[adminTemplates] Could not remove storage file(s):", error.message || error);
    } catch (e) {
      console.warn("[adminTemplates] Could not remove storage file(s):", (e && e.message) || e);
    }
  },

  /*
   * Booth availability helpers. `templates.booth_mode` is "standard" | "drop" |
   * "both" (default "both"); the kiosk (js/booth-mode.js templateVisible) shows a
   * template only in the booth mode(s) it is assigned to.
   */
  _cleanBoothMode(v) {
    const s = String(v || "").trim().toLowerCase();
    return (s === "standard" || s === "drop" || s === "both") ? s : "both";
  },

  // Turns "column booth_mode does not exist" into an actionable message.
  _boothModeError(error) {
    const msg = String((error && (error.message || error.details)) || "");
    if (/booth_mode/i.test(msg)) {
      return new Error("Supabase is missing the templates.booth_mode column - run sql/2026-11-add-templates-booth-mode.sql in the Supabase SQL editor first.");
    }
    if (/flipbook_pages|overlay_path_flipbook|print_ready_url/i.test(msg)) {
      return new Error("Supabase is missing a flipbook column (templates.flipbook_pages) - run sql/2026-12-add-templates-flipbook-pages.sql in the Supabase SQL editor first (it ends with a schema-cache reload).");
    }
    if (/custom_print_enabled|print_music_path|print_music_name|print_bg_colors/i.test(msg)) {
      return new Error("Supabase is missing the Print & QR music/background columns - run supabase-add-template-print-music.sql in the Supabase SQL editor first.");
    }
    return error;
  },

  async _uploadFile(file, storagePath, mimeType) {
    const client = getSupabaseClient();
    const { error } = await client.storage.from(CLOUD_CONFIG.bucketName).upload(storagePath, file, {
      upsert: true,   // admin uploads use upsert:true (authenticated role has UPDATE permission)
      contentType: mimeType
    });
    if (error) throw error;
    return storagePath;
  },

  /*
   * Updates mutable template fields.
   * Bumps the version number on any file-changing fields so the kiosk
   * re-downloads the updated assets on next sync.
   */
  async updateTemplate(id, updates) {
    const client = getSupabaseClient();
    if (updates && updates.booth_mode !== undefined) {
      updates.booth_mode = this._cleanBoothMode(updates.booth_mode);
    }

    // If any overlay/thumbnail path changed, bump the version so kiosks re-download
    const bumpVersion = updates.overlay_path_2x6              || updates.overlay_path_4x6              ||
                        updates.overlay_path_long_duo         || updates.overlay_path_long_mini         ||
                        updates.overlay_path_film_duo         || updates.overlay_path_wide_mini         ||
                        updates.preview_overlay_path_long_duo || updates.preview_overlay_path_long_mini ||
                        updates.preview_overlay_path_film_duo || updates.preview_overlay_path_wide_mini ||
                        updates.overlay_path_flipbook_cover   || updates.overlay_path_flipbook_a4_1      ||
                        updates.overlay_path_flipbook_a4_2    || updates.overlay_path_flipbook_a4_3      ||
                        updates.overlay_path_flipbook_preview ||
                        updates.flipbook_pages                ||
                        updates.print_music_path              ||
                        updates.thumbnail_path;
    if (bumpVersion) {
      // Fetch current version first
      const { data: current } = await client
        .from("templates")
        .select("version")
        .eq("id", id)
        .single();
      updates.version = ((current && current.version) || 1) + 1;
    }

    const { data, error } = await client
      .from("templates")
      .update(updates)
      .eq("id", id)
      .select()
      .single();
    if (error) throw this._boothModeError(error);
    return data;
  },

  /*
   * Uploads a keychain overlay PNG and links it to the specified 2×6 template.
   * Parameters:
   *   templateId    — the id of the 2×6 template to link
   *   keychainFile  — File object (PNG) for the keychain overlay
   *
   * The keychain overlay is stored at:
   *   templates/<existing-prefix>/keychain_overlay.png
   *
   * Passing keychainFile = null clears the link (sets keychain_overlay_path to null).
   */
  async uploadKeychainOverlay(templateId, keychainFile) {
    const client = getSupabaseClient();

    // Fetch the template to derive the storage prefix from its existing overlay path
    const { data: current, error: fetchErr } = await client
      .from("templates")
      .select("overlay_path_2x6, overlay_path_4x6, thumbnail_path, version")
      .eq("id", templateId)
      .single();
    if (fetchErr) throw fetchErr;

    // Clear link if no file provided
    if (!keychainFile) {
      const { data, error } = await client
        .from("templates")
        .update({ keychain_overlay_path: null })
        .eq("id", templateId)
        .select()
        .single();
      if (error) throw error;
      return data;
    }

    // Derive storage prefix from existing paths
    let storagePrefix = null;
    if (current.overlay_path_2x6) {
      storagePrefix = current.overlay_path_2x6.replace(/\/overlay_2x6\.[^/]+$/, "");
    } else if (current.overlay_path_4x6) {
      storagePrefix = current.overlay_path_4x6.replace(/\/overlay_4x6\.[^/]+$/, "");
    } else if (current.thumbnail_path) {
      storagePrefix = current.thumbnail_path.replace(/\/thumbnail\.[^/]+$/, "");
    }
    if (!storagePrefix) {
      throw new Error("Cannot derive storage prefix — template has no existing overlay or thumbnail.");
    }

    const keychainPath = `${storagePrefix}/keychain_overlay.png`;
    await this._uploadFile(keychainFile, keychainPath, "image/png");

    // Bump version so kiosk re-downloads updated assets
    const newVersion = ((current.version) || 1) + 1;

    const { data, error } = await client
      .from("templates")
      .update({ keychain_overlay_path: keychainPath, version: newVersion })
      .eq("id", templateId)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  /*
   * Reorders templates by assigning sort_order = array index.
   * ids — array of template IDs in the desired order.
   */
  async reorderTemplates(ids) {
    const client = getSupabaseClient();
    // Supabase JS doesn't support bulk update in one query without a trigger,
    // so we send them sequentially. For typical template counts (<50) this
    // is fast enough; a stored procedure could batch this if needed.
    for (let i = 0; i < ids.length; i++) {
      const { error } = await client
        .from("templates")
        .update({ sort_order: i })
        .eq("id", ids[i]);
      if (error) throw error;
    }
  },

  /*
   * Deletes a template: removes Supabase Storage files then the table row.
   */
  async deleteTemplate(id) {
    const client = getSupabaseClient();

    // Fetch the row first to know which storage paths to remove
    const { data: template, error: fetchError } = await client
      .from("templates")
      .select("*")
      .eq("id", id)
      .single();
    if (fetchError) throw fetchError;

    const pathsToRemove = [
      template.overlay_path_2x6,
      template.overlay_path_4x6,
      template.overlay_path_long_duo,
      template.overlay_path_long_mini,
      template.overlay_path_film_duo,
      template.overlay_path_wide_mini,
      template.overlay_path_custom,
      template.preview_overlay_path_long_duo,
      template.preview_overlay_path_long_mini,
      template.preview_overlay_path_film_duo,
      template.preview_overlay_path_wide_mini,
      template.overlay_path_flipbook_cover,
      template.overlay_path_flipbook_a4_1,
      template.overlay_path_flipbook_a4_2,
      template.overlay_path_flipbook_a4_3,
      template.overlay_path_flipbook_preview,
      ...(Array.isArray(template.flipbook_pages) ? template.flipbook_pages : []),
      template.print_music_path,
      template.thumbnail_path
    ].filter(Boolean);

    if (pathsToRemove.length) {
      const { error: removeError } = await client.storage
        .from(CLOUD_CONFIG.bucketName)
        .remove(pathsToRemove);
      if (removeError) throw removeError;
    }

    const { error: deleteError } = await client
      .from("templates")
      .delete()
      .eq("id", id);
    if (deleteError) throw deleteError;
  }
};

/* ===========================================================
 * TEMPLATE & FILTER OFFLINE CACHE
 *
 * Persists the last successfully synced template list (and any
 * custom filter list) to IndexedDB so the kiosk can boot and
 * operate fully offline using cached data.
 *
 * Used by asset-sync.js:
 *   await templateCache.saveTemplates(templateRows)
 *   const rows = await templateCache.loadTemplates()   // null if never saved
 *   await templateCache.saveFilters(filterRows)
 *   const filters = await templateCache.loadFilters()  // null if never saved
 *
 * The cache is keyed by simple string keys ("templates", "filters")
 * in the "studrioAssets" IDB store, separate from the session queue.
 * =========================================================== */
const templateCache = (() => {
  const DB_NAME    = "studrioAssets";
  const DB_VERSION = 1;
  const STORE      = "cache";

  let _db = null;

  function _openDB() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = (e) => { _db = e.target.result; resolve(_db); };
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function _set(key, value) {
    const db = await _openDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, "readwrite");
      const st  = tx.objectStore(STORE);
      const req = st.put({ key, value, savedAt: Date.now() });
      req.onsuccess = () => resolve();
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  async function _get(key) {
    const db = await _openDB();
    return new Promise((resolve, reject) => {
      const tx  = db.transaction(STORE, "readonly");
      const st  = tx.objectStore(STORE);
      const req = st.get(key);
      req.onsuccess = (e) => resolve(e.target.result ? e.target.result.value : null);
      req.onerror   = (e) => reject(e.target.error);
    });
  }

  return {
    /*
     * Persist the full template list returned by Supabase after a
     * successful sync. Call this inside asset-sync.js after fetching.
     */
    async saveTemplates(rows) {
      try {
        await _set("templates", rows);
        console.info(`[templateCache] Saved ${rows.length} template(s) to local cache.`);
      } catch (err) {
        console.warn("[templateCache] Could not save templates:", err.message || err);
      }
    },

    /*
     * Load the last cached template list.
     * Returns the array, or null if the cache is empty (first ever run).
     */
    async loadTemplates() {
      try {
        return await _get("templates");
      } catch (err) {
        console.warn("[templateCache] Could not load templates:", err.message || err);
        return null;
      }
    },

    /*
     * Persist the active filter list (custom filters from admin panel,
     * or the built-in defaults if the admin hasn't configured any).
     */
    async saveFilters(rows) {
      try {
        await _set("filters", rows);
        console.info(`[templateCache] Saved ${rows.length} filter(s) to local cache.`);
      } catch (err) {
        console.warn("[templateCache] Could not save filters:", err.message || err);
      }
    },

    /*
     * Load the last cached filter list.
     * Returns the array, or null if the cache is empty.
     */
    async loadFilters() {
      try {
        return await _get("filters");
      } catch (err) {
        console.warn("[templateCache] Could not load filters:", err.message || err);
        return null;
      }
    }
  };
})();
