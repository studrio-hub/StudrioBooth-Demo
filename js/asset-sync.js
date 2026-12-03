/*
 * ASSET-SYNC.JS — Kiosk-side template sync module
 * ─────────────────────────────────────────────────────────────────────────────
 * Fetches templates DIRECTLY from Supabase — no local server involved.
 *
 * On every boot (and every 3 minutes while the kiosk stays open) this module:
 *   1. Queries the `templates` table via the Supabase JS client.
 *   2. Compares each template's version number against the locally cached version.
 *   3. Downloads any new or updated asset files directly from Supabase Storage
 *      as public URLs — no proxy, no localhost, no server required.
 *   4. Stores downloaded blobs in IndexedDB and exposes them as blob: Object URLs.
 *   5. Falls back to the IndexedDB cache if Supabase is unreachable.
 *
 * After sync, assetSync.getTemplates() returns the resolved template list with
 * local overlayUrl2x6 / overlayUrl4x6 / thumbnailUrl blob: URLs that
 * strip.js uses for canvas compositing and the design picker.
 *
 * DEPENDS ON: cloud-storage.js (must load first — provides getSupabaseClient()
 * and CLOUD_CONFIG with the bucket name).
 *
 * NO LOCAL SERVER DEPENDENCY — templates and assets come directly from Supabase.
 */

const assetSync = (() => {

  const IDB_DB_NAME     = "studrio-asset-cache";
  const IDB_DB_VERSION  = 1;
  const IDB_STORE_BLOBS = "blobs";           // key = storage path, value = Blob
  const LS_KEY_META     = "studrio_template_meta"; // JSON array of cached template metadata
  // { [storagePath]: template.version the cached blob was downloaded at }. The admin panel
  // REPLACES thumbnail.png / overlay_*.png in place (same storage path, upsert) and only bumps
  // templates.version, so the path alone cannot tell the kiosk a file changed.
  const LS_KEY_ASSET_VERSIONS = "studrio_asset_versions";

  // Re-check Supabase for template changes every 3 minutes while the kiosk
  // stays open — so new templates uploaded in the admin panel appear without
  // needing a reboot or a manual sync step.
  const SYNC_POLL_INTERVAL_MS = 3 * 60 * 1000;

  // In-memory map of storage path → blob: Object URL
  const _objectUrls = new Map();

  let _assetVersions = {};   // see LS_KEY_ASSET_VERSIONS

  let _templates  = [];
  let _syncStatus = "idle";  // "idle" | "syncing" | "online" | "offline" | "error"
  let _lastSyncAt = null;
  let _syncing    = false;
  let _pollTimer  = null;

  // ── IndexedDB helpers ───────────────────────────────────────────────────────

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_DB_NAME, IDB_DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STORE_BLOBS)) {
          db.createObjectStore(IDB_STORE_BLOBS);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
    });
  }

  async function idbPut(key, blob) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx    = db.transaction(IDB_STORE_BLOBS, "readwrite");
      const store = tx.objectStore(IDB_STORE_BLOBS);
      const req   = store.put(blob, key);
      req.onsuccess = () => resolve();
      req.onerror   = () => reject(req.error);
    });
  }

  async function idbGet(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx    = db.transaction(IDB_STORE_BLOBS, "readonly");
      const store = tx.objectStore(IDB_STORE_BLOBS);
      const req   = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror   = () => reject(req.error);
    });
  }

  async function idbDelete(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx    = db.transaction(IDB_STORE_BLOBS, "readwrite");
      const store = tx.objectStore(IDB_STORE_BLOBS);
      const req   = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror   = () => reject(req.error);
    });
  }

  async function idbGetAllKeys() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx    = db.transaction(IDB_STORE_BLOBS, "readonly");
      const store = tx.objectStore(IDB_STORE_BLOBS);
      const req   = store.getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror   = () => reject(req.error);
    });
  }

  // ── Local on-disk template cache (Electron main process, via preload.js) ───
  // Templates are cached by storage PATH, not by the templates table's
  // `version` counter — admin-template-manager.js always gives a genuinely
  // new/changed asset a brand-new path (templates/<slug>-<timestamp>), so an
  // unchanged path always means an unchanged file. This avoids re-downloading
  // every asset just because an unrelated field (name, sort order, enabled)
  // was edited and bumped `version`. Falls back to the old IDB+version path
  // if electronAPI isn't available (e.g. running outside Electron).
  const _hasTemplateFsCache = typeof electronAPI !== "undefined" && !!electronAPI.templates;

  async function templateCacheGet(storagePath) {
    if (!_hasTemplateFsCache) return idbGet(storagePath);
    const buf = await electronAPI.templates.getAsset(storagePath);
    return buf ? new Blob([buf]) : null;
  }

  async function templateCacheSet(storagePath, blob) {
    if (!_hasTemplateFsCache) { await idbPut(storagePath, blob); return; }
    const buf = await blob.arrayBuffer();
    const res = await electronAPI.templates.saveAsset(storagePath, buf);
    if (!res || !res.success) console.warn(`[assetSync] Could not save ${storagePath} to local disk cache:`, res && res.error);
  }

  async function templateCacheDelete(storagePath) {
    if (!_hasTemplateFsCache) { await idbDelete(storagePath); return; }
    await electronAPI.templates.deleteAsset(storagePath);
  }

  async function loadLocalIndex() {
    if (!_hasTemplateFsCache) return null; // signals "use old IDB+version path"
    try { return (await electronAPI.templates.getIndex()) || {}; }
    catch (e) { console.warn("[assetSync] Could not read local template index:", e.message); return {}; }
  }

  async function saveLocalIndex(indexObj) {
    if (!_hasTemplateFsCache) return;
    try { await electronAPI.templates.saveIndex(indexObj); }
    catch (e) { console.warn("[assetSync] Could not save local template index:", e.message); }
  }

  // ── On-disk template metadata (templates/meta.json) ─────────────────────────
  // The template list used to live ONLY in localStorage, so a templates folder copied to
  // another computer had images but no list to show. Mirrored to disk here; localStorage
  // stays the primary source, the disk copy is the fallback (see loadFromCache).
  async function loadDiskMeta() {
    if (!_hasTemplateFsCache || typeof electronAPI.templates.getMeta !== "function") return [];
    try { const m = await electronAPI.templates.getMeta(); return Array.isArray(m) ? m : []; }
    catch (e) { console.warn("[assetSync] Could not read template meta from disk:", e.message || e); return []; }
  }

  function saveDiskMeta(templates) {
    if (!_hasTemplateFsCache || typeof electronAPI.templates.saveMeta !== "function") return;
    Promise.resolve(electronAPI.templates.saveMeta(templates)).catch((e) => {
      console.warn("[assetSync] Could not save template meta to disk:", e && e.message || e);
    });
  }

  // ── localStorage metadata cache ─────────────────────────────────────────────

  function loadCachedMeta() {
    try { return JSON.parse(localStorage.getItem(LS_KEY_META) || "[]"); }
    catch (e) { return []; }
  }

  function loadAssetVersions() {
    try {
      const v = JSON.parse(localStorage.getItem(LS_KEY_ASSET_VERSIONS) || "{}");
      return (v && typeof v === "object" && !Array.isArray(v)) ? v : {};
    } catch (e) { return {}; }
  }

  function saveAssetVersions() {
    try { localStorage.setItem(LS_KEY_ASSET_VERSIONS, JSON.stringify(_assetVersions)); }
    catch (e) { console.warn("[assetSync] Could not save asset versions:", e); }
  }

  function saveCachedMeta(templates) {
    try { localStorage.setItem(LS_KEY_META, JSON.stringify(templates)); }
    catch (e) { console.warn("[assetSync] Could not save metadata to localStorage:", e); }
    saveDiskMeta(templates);   // also keep a copy on disk next to the cached images
  }

  // ── Object URL helpers ──────────────────────────────────────────────────────

  function makeObjectUrl(blob, storagePath) {
    if (_objectUrls.has(storagePath)) {
      URL.revokeObjectURL(_objectUrls.get(storagePath));
    }
    const url = URL.createObjectURL(blob);
    _objectUrls.set(storagePath, url);
    return url;
  }

  // ── Supabase: fetch template list ───────────────────────────────────────────

  /*
   * Queries the `templates` table directly via the Supabase JS client.
   * Returns rows ordered by sort_order, then created_at.
   * No local server involved — this is a direct Supabase REST call.
   */
  async function fetchTemplatesFromSupabase() {
    const client = getSupabaseClient();
    if (!client) throw new Error("Supabase client not available.");

    const { data, error } = await client
      .from("templates")
      .select("*")
      .order("sort_order", { ascending: true })
      .order("created_at",  { ascending: true });

    if (error) throw new Error(`Supabase templates query failed: ${error.message}`);
    return data || [];
  }

  // ── Supabase: download a single asset blob ──────────────────────────────────

  /*
   * Downloads a template asset (overlay PNG or thumbnail) directly from
   * Supabase Storage using its public URL.
   *
   * The photobooth bucket is public, so we can fetch the public URL directly
   * without signing — same as how the admin panel displays thumbnails.
   * No local server proxy needed.
   */
  async function downloadAssetFromSupabase(storagePath, version) {
    const client = getSupabaseClient();
    if (!client) throw new Error("Supabase client not available.");

    // Get the public URL for this storage path
    const { data } = client.storage
      .from(CLOUD_CONFIG.bucketName)
      .getPublicUrl(storagePath);

    if (!data || !data.publicUrl) {
      throw new Error(`Could not resolve public URL for: ${storagePath}`);
    }

    // Fetch the blob directly from Supabase CDN. A replaced file keeps its URL, so bypass the
    // browser HTTP cache (the CDN serves public objects with a max-age) and key the request on
    // the template version as well.
    const bust = version ? `${data.publicUrl}${data.publicUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : data.publicUrl;
    const res = await fetch(bust, { cache: "reload" });
    if (!res.ok) throw new Error(`Asset fetch failed: HTTP ${res.status} for ${storagePath}`);

    const blob = await res.blob();
    await templateCacheSet(storagePath, blob);
    return makeObjectUrl(blob, storagePath);
  }

  // ── Per-asset sync (version-aware, IDB-cached) ──────────────────────────────

  function getCachedVersion(storagePath, cachedMeta) {
    for (const t of cachedMeta) {
      if (t.overlay_path_2x6       === storagePath && t._overlay_version_2x6 !== undefined) return t._overlay_version_2x6;
      if (t.overlay_path_4x6       === storagePath && t._overlay_version_4x6 !== undefined) return t._overlay_version_4x6;
      if (t.thumbnail_path          === storagePath && t._thumbnail_version    !== undefined) return t._thumbnail_version;
      // New frame type overlay paths — all share the same version number
      if (t.overlay_path_long_duo  === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_long_mini === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_film_duo  === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_wide_mini === storagePath) return t._overlay_version_2x6 || -1;
      // Flipbook — all 3 slots share the same template version number
      if (t.overlay_path_flipbook_cover === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_flipbook_a4_1  === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_flipbook_a4_2  === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_flipbook_a4_3  === storagePath) return t._overlay_version_2x6 || -1;
      if (t.overlay_path_flipbook_preview === storagePath) return t._overlay_version_2x6 || -1;
    }
    return -1;
  }

  /*
   * Downloads an asset from Supabase when this storage path hasn't been
   * cached locally before, OR when it was cached at an older template
   * `version`. The admin edit form re-uploads thumbnail.png / overlay_*.png to
   * the SAME path (upsert) and bumps `version`, so path alone is not enough.
   * Edits that don't touch a file (rename, sort order, enabled) don't bump
   * `version`, so they still cause no re-download.
   *
   * localIndex is a plain object { [storagePath]: true } persisted to disk
   * (via saveLocalIndex) — the "local table of downloaded templates" the
   * on-startup comparison is based on. When running outside Electron
   * (localIndex === null), falls back to the previous IDB+version behavior.
   */
  async function syncAsset(storagePath, localIndex, cachedMeta, version, refreshUnversioned) {
    if (!storagePath) return null;

    // The admin panel replaces thumbnail.png / overlay_*.png IN PLACE (same storage path,
    // upsert:true) and bumps templates.version. So "path already cached" is only trustworthy
    // when the version it was downloaded at still matches the template's current version.
    //   have === undefined  -> cached by an older kiosk build that did not record versions
    //   refreshUnversioned  -> re-download those once (used for thumbnails: small, and the
    //                          ones that were silently stuck on the old image)
    const want     = Number(version) || 1;
    const have     = _assetVersions[storagePath];
    const replaced = (have !== undefined && have !== want) || (have === undefined && refreshUnversioned === true);
    const useCached = (blob) => {
      if (have === undefined) _assetVersions[storagePath] = want;
      if (_objectUrls.has(storagePath)) return _objectUrls.get(storagePath);
      return makeObjectUrl(blob, storagePath);
    };

    if (!replaced) {
      if (localIndex === null) {
        // Fallback: no filesystem cache available — IDB cache.
        const cachedVersion = getCachedVersion(storagePath, cachedMeta);
        const existingBlob  = await idbGet(storagePath);
        if (existingBlob && cachedVersion >= 1) return useCached(existingBlob);
      } else if (localIndex[storagePath]) {
        const existingBlob = await templateCacheGet(storagePath);
        if (existingBlob) return useCached(existingBlob);
        // Index says we have it but it's missing on disk — fall through and re-download.
      }
    }

    // Needs download (new path, or same path replaced by a newer template version)
    try {
      console.log(`[assetSync] Downloading (${replaced ? "replaced in place" : "new"}): ${storagePath}`);
      const url = await downloadAssetFromSupabase(storagePath, want);
      if (localIndex !== null) localIndex[storagePath] = true;
      _assetVersions[storagePath] = want;
      return url;
    } catch (e) {
      console.warn(`[assetSync] Could not download ${storagePath}:`, e.message);
      // Fall back to stale cached blob rather than showing nothing. The version is NOT
      // recorded, so the next sync retries the download.
      const staleBlob = localIndex === null ? await idbGet(storagePath) : await templateCacheGet(storagePath);
      if (staleBlob) {
        if (_objectUrls.has(storagePath)) return _objectUrls.get(storagePath);
        return makeObjectUrl(staleBlob, storagePath);
      }
      return null;
    }
  }

  // ── Offline fallback: load from IDB ────────────────────────────────────────

  async function loadFromCache() {
    let cachedMeta = loadCachedMeta();
    if (!cachedMeta.length) {
      // New computer / cleared app data: localStorage is empty but the templates folder may
      // already hold the template list + images (copied over or downloaded earlier).
      cachedMeta = await loadDiskMeta();
      if (cachedMeta.length) {
        console.log(`[assetSync] localStorage empty — restored ${cachedMeta.length} templates from disk meta.`);
        try { localStorage.setItem(LS_KEY_META, JSON.stringify(cachedMeta)); } catch (_) {}
      }
    } else {
      saveDiskMeta(cachedMeta);   // upgrade path: write meta.json once for machines that already have templates
    }
    if (!cachedMeta.length) {
      console.warn("[assetSync] No cached templates available.");
      return [];
    }
    console.log(`[assetSync] Offline — loading ${cachedMeta.length} templates from cache.`);
    const resolved = [];
    for (const t of cachedMeta) {
      const overlayBlob2x6                = t.overlay_path_2x6                ? await templateCacheGet(t.overlay_path_2x6)                : null;
      const overlayBlob4x6                = t.overlay_path_4x6                ? await templateCacheGet(t.overlay_path_4x6)                : null;
      const thumbBlob                     = t.thumbnail_path                   ? await templateCacheGet(t.thumbnail_path)                   : null;
      const keychainOverlayBlob           = t.keychain_overlay_path            ? await templateCacheGet(t.keychain_overlay_path)            : null;
      const overlayBlobLongDuo            = t.overlay_path_long_duo            ? await templateCacheGet(t.overlay_path_long_duo)            : null;
      const overlayBlobLongMini           = t.overlay_path_long_mini           ? await templateCacheGet(t.overlay_path_long_mini)           : null;
      const overlayBlobFilmDuo            = t.overlay_path_film_duo            ? await templateCacheGet(t.overlay_path_film_duo)            : null;
      const overlayBlobWideMini           = t.overlay_path_wide_mini           ? await templateCacheGet(t.overlay_path_wide_mini)           : null;
      // Strip preview overlays (new frame types, preview canvas only)
      const previewOverlayBlobLongDuo     = t.preview_overlay_path_long_duo    ? await templateCacheGet(t.preview_overlay_path_long_duo)    : null;
      const previewOverlayBlobLongMini    = t.preview_overlay_path_long_mini   ? await templateCacheGet(t.preview_overlay_path_long_mini)   : null;
      const previewOverlayBlobFilmDuo     = t.preview_overlay_path_film_duo    ? await templateCacheGet(t.preview_overlay_path_film_duo)    : null;
      const previewOverlayBlobWideMini    = t.preview_overlay_path_wide_mini   ? await templateCacheGet(t.preview_overlay_path_wide_mini)   : null;
      // Flipbook — 3 independent template slots
      const flipbookCoverBlob             = t.overlay_path_flipbook_cover     ? await templateCacheGet(t.overlay_path_flipbook_cover)      : null;
      const flipbookA4Page1Blob           = t.overlay_path_flipbook_a4_1      ? await templateCacheGet(t.overlay_path_flipbook_a4_1)       : null;
      const flipbookA4Page2Blob           = t.overlay_path_flipbook_a4_2      ? await templateCacheGet(t.overlay_path_flipbook_a4_2)       : null;
      const flipbookA4Page3Blob           = t.overlay_path_flipbook_a4_3      ? await templateCacheGet(t.overlay_path_flipbook_a4_3)       : null;
      const flipbookPreviewBlob           = t.overlay_path_flipbook_preview   ? await templateCacheGet(t.overlay_path_flipbook_preview)    : null;

      resolved.push({
        ...t,
        overlayUrl2x6:              overlayBlob2x6             ? makeObjectUrl(overlayBlob2x6,             t.overlay_path_2x6)               : null,
        overlayUrl4x6:              overlayBlob4x6             ? makeObjectUrl(overlayBlob4x6,             t.overlay_path_4x6)               : null,
        thumbnailUrl:               thumbBlob                  ? makeObjectUrl(thumbBlob,                  t.thumbnail_path)                  : null,
        keychainOverlayUrl:         keychainOverlayBlob        ? makeObjectUrl(keychainOverlayBlob,        t.keychain_overlay_path)           : null,
        overlayUrlLongDuo:          overlayBlobLongDuo         ? makeObjectUrl(overlayBlobLongDuo,         t.overlay_path_long_duo)           : null,
        overlayUrlLongMini:         overlayBlobLongMini        ? makeObjectUrl(overlayBlobLongMini,        t.overlay_path_long_mini)          : null,
        overlayUrlFilmDuo:          overlayBlobFilmDuo         ? makeObjectUrl(overlayBlobFilmDuo,         t.overlay_path_film_duo)           : null,
        overlayUrlWideMini:         overlayBlobWideMini        ? makeObjectUrl(overlayBlobWideMini,        t.overlay_path_wide_mini)          : null,
        // Strip preview overlay blob: URLs (null if not uploaded)
        previewOverlayUrlLongDuo:   previewOverlayBlobLongDuo  ? makeObjectUrl(previewOverlayBlobLongDuo,  t.preview_overlay_path_long_duo)  : null,
        previewOverlayUrlLongMini:  previewOverlayBlobLongMini ? makeObjectUrl(previewOverlayBlobLongMini, t.preview_overlay_path_long_mini) : null,
        previewOverlayUrlFilmDuo:   previewOverlayBlobFilmDuo  ? makeObjectUrl(previewOverlayBlobFilmDuo,  t.preview_overlay_path_film_duo)  : null,
        previewOverlayUrlWideMini:  previewOverlayBlobWideMini ? makeObjectUrl(previewOverlayBlobWideMini, t.preview_overlay_path_wide_mini) : null,
        // Flipbook blob: URLs (null if not uploaded)
        flipbookCoverUrl:           flipbookCoverBlob          ? makeObjectUrl(flipbookCoverBlob,          t.overlay_path_flipbook_cover)    : null,
        flipbookA4Page1Url:         flipbookA4Page1Blob        ? makeObjectUrl(flipbookA4Page1Blob,        t.overlay_path_flipbook_a4_1)     : null,
        flipbookA4Page2Url:         flipbookA4Page2Blob        ? makeObjectUrl(flipbookA4Page2Blob,        t.overlay_path_flipbook_a4_2)     : null,
        flipbookA4Page3Url:         flipbookA4Page3Blob        ? makeObjectUrl(flipbookA4Page3Blob,        t.overlay_path_flipbook_a4_3)     : null,
        flipbookPreviewUrl:         flipbookPreviewBlob        ? makeObjectUrl(flipbookPreviewBlob,        t.overlay_path_flipbook_preview)  : null
      });
    }
    return resolved.filter((t) => t.enabled !== false);
  }

  // ── Prune assets for deleted templates ─────────────────────────────────────

  async function pruneDeletedAssets(serverTemplates, localIndex) {
    const activePaths = new Set();
    for (const t of serverTemplates) {
      if (t.overlay_path_2x6)                activePaths.add(t.overlay_path_2x6);
      if (t.overlay_path_4x6)                activePaths.add(t.overlay_path_4x6);
      if (t.thumbnail_path)                  activePaths.add(t.thumbnail_path);
      if (t.keychain_overlay_path)           activePaths.add(t.keychain_overlay_path);
      if (t.overlay_path_long_duo)           activePaths.add(t.overlay_path_long_duo);
      if (t.overlay_path_long_mini)          activePaths.add(t.overlay_path_long_mini);
      if (t.overlay_path_film_duo)           activePaths.add(t.overlay_path_film_duo);
      if (t.overlay_path_wide_mini)          activePaths.add(t.overlay_path_wide_mini);
      if (t.preview_overlay_path_long_duo)   activePaths.add(t.preview_overlay_path_long_duo);
      if (t.preview_overlay_path_long_mini)  activePaths.add(t.preview_overlay_path_long_mini);
      if (t.preview_overlay_path_film_duo)   activePaths.add(t.preview_overlay_path_film_duo);
      if (t.preview_overlay_path_wide_mini)  activePaths.add(t.preview_overlay_path_wide_mini);
      if (t.overlay_path_flipbook_cover)     activePaths.add(t.overlay_path_flipbook_cover);
      if (t.overlay_path_flipbook_a4_1)      activePaths.add(t.overlay_path_flipbook_a4_1);
      if (t.overlay_path_flipbook_a4_2)      activePaths.add(t.overlay_path_flipbook_a4_2);
      if (t.overlay_path_flipbook_a4_3)      activePaths.add(t.overlay_path_flipbook_a4_3);
      if (t.overlay_path_flipbook_preview)   activePaths.add(t.overlay_path_flipbook_preview);
    }

    if (localIndex === null) {
      // Fallback: old IDB-wide prune.
      const allKeys = await idbGetAllKeys();
      for (const key of allKeys) {
        if (!activePaths.has(key)) {
          console.log(`[assetSync] Pruning deleted asset: ${key}`);
          await idbDelete(key);
          delete _assetVersions[key];
          if (_objectUrls.has(key)) { URL.revokeObjectURL(_objectUrls.get(key)); _objectUrls.delete(key); }
        }
      }
      return;
    }

    for (const key of Object.keys(localIndex)) {
      if (!activePaths.has(key)) {
        console.log(`[assetSync] Pruning deleted asset: ${key}`);
        await templateCacheDelete(key);
        delete localIndex[key];
        delete _assetVersions[key];
        if (_objectUrls.has(key)) { URL.revokeObjectURL(_objectUrls.get(key)); _objectUrls.delete(key); }
      }
    }
  }

  // ── Main sync ───────────────────────────────────────────────────────────────

  async function sync() {
    if (_syncing) {
      console.log("[assetSync] Sync already in progress — skipping.");
      return;
    }
    _syncing    = true;
    _syncStatus = "syncing";

    try {
      // Step 1: fetch the template list directly from Supabase
      let serverTemplates;
      try {
        serverTemplates = await fetchTemplatesFromSupabase();
        console.log(`[assetSync] Fetched ${serverTemplates.length} templates from Supabase.`);
      } catch (e) {
        console.warn("[assetSync] Supabase unreachable:", e.message, "— falling back to cache.");
        _syncStatus = "offline";
        _templates  = await loadFromCache();
        _lastSyncAt = new Date();
        return;
      }

      // Local on-disk index of already-downloaded template asset paths —
      // the "local table of downloaded templates" compared against the
      // cloud list on every sync. null means no filesystem cache available
      // (running outside Electron), in which case syncAsset/pruneDeletedAssets
      // fall back to the previous IDB+version behavior.
      const localIndex = await loadLocalIndex();
      _assetVersions = loadAssetVersions();

      // Step 2: prune IDB of any assets that no longer exist in Supabase
      await pruneDeletedAssets(serverTemplates, localIndex);

      // Step 3: for each enabled template, sync its assets (download only if changed)
      const cachedMeta = loadCachedMeta();
      const resolved   = [];

      for (const template of serverTemplates) {
        if (!template.enabled) continue;

        const [
          overlayUrl2x6,
          overlayUrl4x6,
          thumbnailUrl,
          keychainOverlayUrl,
          overlayUrlLongDuo,
          overlayUrlLongMini,
          overlayUrlFilmDuo,
          overlayUrlWideMini,
          // Strip preview overlays — sized for preview canvas, not full print
          previewOverlayUrlLongDuo,
          previewOverlayUrlLongMini,
          previewOverlayUrlFilmDuo,
          previewOverlayUrlWideMini,
          // Flipbook — 3 independent template slots
          flipbookCoverUrl,
          flipbookA4Page1Url,
          flipbookA4Page2Url,
          flipbookA4Page3Url,
          // Flipbook Overlay — screen-preview-only decorative frame graphic
          flipbookPreviewUrl
        ] = await Promise.all([
          syncAsset(template.overlay_path_2x6, localIndex, cachedMeta, template.version),
          syncAsset(template.overlay_path_4x6, localIndex, cachedMeta, template.version),
          syncAsset(template.thumbnail_path, localIndex, cachedMeta, template.version, true),
          // Linked keychain overlay — optional (null when not set)
          template.keychain_overlay_path
            ? syncAsset(template.keychain_overlay_path, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          // New frame type overlays — optional (null when not set)
          template.overlay_path_long_duo
            ? syncAsset(template.overlay_path_long_duo, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_long_mini
            ? syncAsset(template.overlay_path_long_mini, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_film_duo
            ? syncAsset(template.overlay_path_film_duo, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_wide_mini
            ? syncAsset(template.overlay_path_wide_mini, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          // Strip preview overlays (optional — null when not uploaded)
          template.preview_overlay_path_long_duo
            ? syncAsset(template.preview_overlay_path_long_duo, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.preview_overlay_path_long_mini
            ? syncAsset(template.preview_overlay_path_long_mini, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.preview_overlay_path_film_duo
            ? syncAsset(template.preview_overlay_path_film_duo, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.preview_overlay_path_wide_mini
            ? syncAsset(template.preview_overlay_path_wide_mini, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          // Flipbook slots (optional — null when not uploaded)
          template.overlay_path_flipbook_cover
            ? syncAsset(template.overlay_path_flipbook_cover, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_flipbook_a4_1
            ? syncAsset(template.overlay_path_flipbook_a4_1, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_flipbook_a4_2
            ? syncAsset(template.overlay_path_flipbook_a4_2, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_flipbook_a4_3
            ? syncAsset(template.overlay_path_flipbook_a4_3, localIndex, cachedMeta, template.version)
            : Promise.resolve(null),
          template.overlay_path_flipbook_preview
            ? syncAsset(template.overlay_path_flipbook_preview, localIndex, cachedMeta, template.version)
            : Promise.resolve(null)
        ]);

        resolved.push({
          ...template,
          overlayUrl2x6,
          overlayUrl4x6,
          thumbnailUrl,
          // Resolved blob: URL for the linked keychain overlay (or null)
          keychainOverlayUrl,
          // Resolved blob: URLs for new frame type overlays (or null)
          overlayUrlLongDuo,
          overlayUrlLongMini,
          overlayUrlFilmDuo,
          overlayUrlWideMini,
          // Resolved blob: URLs for strip preview overlays (or null)
          previewOverlayUrlLongDuo,
          previewOverlayUrlLongMini,
          previewOverlayUrlFilmDuo,
          previewOverlayUrlWideMini,
          // Resolved blob: URLs for the 3 flipbook slots (or null)
          flipbookCoverUrl,
          flipbookA4Page1Url,
          flipbookA4Page2Url,
          flipbookA4Page3Url,
          // Resolved blob: URL for the Flipbook Overlay (screen preview only, or null)
          flipbookPreviewUrl,
          _overlay_version_2x6: template.version || 1,
          _overlay_version_4x6: template.version || 1,
          _thumbnail_version:   template.version || 1
        });
      }

      // Step 4: persist the local on-disk index + metadata for offline use
      await saveLocalIndex(localIndex);
      saveAssetVersions();
      saveCachedMeta(resolved);
      _templates  = resolved;
      _syncStatus = "online";
      _lastSyncAt = new Date();
      console.log(`[assetSync] Sync complete — ${resolved.length} templates ready.`);

      // If stripModule is already loaded, notify it to refresh its designs
      // so the UI stays in sync with background asset updates.
      if (typeof stripModule !== "undefined" && typeof stripModule.initDesigns === "function") {
        stripModule.initDesigns();
      }

    } finally {
      _syncing = false;
    }
  }

  // ── Periodic background polling ─────────────────────────────────────────────

  function startPolling() {
    if (_pollTimer) return;
    _pollTimer = setInterval(() => {
      console.log("[assetSync] Periodic re-sync check…");
      sync().catch((e) => console.error("[assetSync] Periodic sync error:", e));
    }, SYNC_POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  }

  // ── Filter sync from Supabase Storage ──────────────────────────────────────

  const FILTERS_CLOUD_PATH = "filters/filters.json";
  const FILTERS_LS_KEY     = "studrio_filters";
  let _filters = [];

  /*
   * _mergeFilters — merges cloud and local filter arrays by id.
   * Cloud entries are the authoritative source; local entries for the same id
   * are overwritten by cloud (cloud is the admin-published source of truth).
   * Entries that only exist locally (not yet pushed to cloud) are preserved.
   * This prevents Sync from losing filters that were just uploaded but whose
   * cloud write hasn't propagated to the CDN cache yet.
   */
  function _mergeFilters(cloudFilters, localFilters) {
    const merged = new Map();
    // Local first (preserves any filters not yet in cloud)
    (localFilters || []).forEach((f) => { if (f && f.id) merged.set(String(f.id), f); });
    // Cloud overwrites local (cloud is the admin-published truth)
    (cloudFilters || []).forEach((f) => { if (f && f.id) merged.set(String(f.id), f); });
    return Array.from(merged.values());
  }

  async function syncFilters() {
    let cloudFilters = null;
    try {
      const client = getSupabaseClient();
      if (!client) throw new Error("No Supabase client");
      const { data } = client.storage
        .from(CLOUD_CONFIG.bucketName)
        .getPublicUrl(FILTERS_CLOUD_PATH);
      const res = await fetch(`${data.publicUrl}?t=${Date.now()}`);
      if (!res.ok) {
        if (res.status === 404) {
          // No filters.json yet — use local cache as-is
          try { _filters = JSON.parse(localStorage.getItem(FILTERS_LS_KEY) || "[]"); } catch (e) { _filters = []; }
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      cloudFilters = await res.json();
      if (!Array.isArray(cloudFilters)) cloudFilters = [];
    } catch (e) {
      console.warn("[assetSync] Could not load filters from Supabase:", e.message || e);
      // Network error — keep whatever we have locally
      try { _filters = JSON.parse(localStorage.getItem(FILTERS_LS_KEY) || "[]"); } catch (ex) { _filters = []; }
      return;
    }

    // Merge cloud with local cache so recently uploaded filters aren't lost
    // if the CDN hasn't propagated the latest filters.json yet.
    let localFilters = [];
    try { localFilters = JSON.parse(localStorage.getItem(FILTERS_LS_KEY) || "[]"); } catch (e) {}

    _filters = _mergeFilters(cloudFilters, localFilters);

    // ── Download XMP/filter asset files and cache them in IDB ──────────────
    // Each filter entry may carry a `filePath` (Supabase Storage path to the
    // .xmp file) and a `version` number.  We download the file once and store
    // it in IDB under the path key; on subsequent boots the file is served
    // from the local cache without touching the network.
    // After loading, `fileData` is set to the base64-encoded XMP text so the
    // rest of the app (cameraFilterManager) can use it without another fetch.
    for (const filter of _filters) {
      if (!filter.filePath) continue;   // no storage path — skip download

      const storagePath  = filter.filePath;
      const serverVer    = filter.version || 1;
      // Check IDB for a cached copy
      const cachedBlob   = await idbGet(storagePath);
      // Determine if we already have the right version in IDB
      // We track filter versions in localStorage alongside template metadata.
      let cachedVer = -1;
      try {
        const cachedFilterMeta = JSON.parse(localStorage.getItem(FILTERS_LS_KEY) || "[]");
        const cachedEntry = cachedFilterMeta.find(f => f.filePath === storagePath);
        if (cachedEntry) cachedVer = cachedEntry._localVersion || -1;
      } catch (_) {}

      let xmpText = null;
      if (cachedBlob && cachedVer >= serverVer) {
        // Use the cached file — no network call
        xmpText = await cachedBlob.text().catch(() => null);
        console.log(`[assetSync] Filter ${filter.name}: using local cache (v${serverVer}).`);
      } else {
        // Download from Supabase Storage
        try {
          const client = getSupabaseClient();
          const { data: urlData } = client.storage
            .from(CLOUD_CONFIG.bucketName)
            .getPublicUrl(storagePath);
          const fileRes = await fetch(urlData.publicUrl);
          if (fileRes.ok) {
            const blob = await fileRes.blob();
            xmpText = await blob.text();
            // Store blob in IDB for future offline use
            await idbPut(storagePath, blob);
            console.log(`[assetSync] Filter ${filter.name}: downloaded and cached (v${serverVer}).`);
          }
        } catch (dlErr) {
          console.warn(`[assetSync] Could not download filter ${filter.name}:`, dlErr.message || dlErr);
          // Fall back to stale cached blob
          if (cachedBlob) {
            xmpText = await cachedBlob.text().catch(() => null);
          }
        }
      }

      if (xmpText) {
        // Store base64 of the XMP text so cameraFilterManager can parse it
        try { filter.fileData = btoa(unescape(encodeURIComponent(xmpText))); } catch (_) {}
        // Track the locally cached version
        filter._localVersion = serverVer;
      }
    }
    // ── End filter asset download ─────────────────────────────────────────

    // Persist the merged result (including _localVersion) locally for offline use
    try { localStorage.setItem(FILTERS_LS_KEY, JSON.stringify(_filters)); } catch (e) {}
    console.log(`[assetSync] Filters synced — ${cloudFilters.length} from cloud, ${_filters.length} after merge.`);

    // Notify any listening modules (e.g. cameraFilterManager, strip.js filter picker)
    document.dispatchEvent(new CustomEvent("studrio:filtersUpdated", { detail: { filters: _filters } }));
  }

  // ── Public API ───────────────────────────────────────────────────────────────────────────────

  return {
    /*
     * init() — call once in boot.js before initDesigns().
     *
     * FAST PATH: loads templates immediately from local cache (IndexedDB /
     * Electron FS) and returns without touching the network. Startup is
     * instant regardless of internet speed or availability.
     *
     * Templates are only fetched from Supabase when checkForUpdates() is
     * called explicitly (e.g. via the "Check for Updates" button on the
     * Camera Check page). Background polling has been removed.
     */
    async init() {
      try {
        // Load templates from local cache — no network call.
        _templates  = await loadFromCache();
        _syncStatus = _templates.length ? "offline" : "idle";
        _lastSyncAt = null;

        // Load filters from localStorage cache — no network call.
        try {
          _filters = JSON.parse(localStorage.getItem(FILTERS_LS_KEY) || "[]");
        } catch (_) {
          _filters = [];
        }

        console.log(`[assetSync] init() — loaded ${_templates.length} templates from local cache (no network).`);
      } catch (e) {
        console.error("[assetSync] Unexpected error loading local cache:", e);
        _syncStatus = "error";
        _templates  = [];
        _filters    = [];
      }
    },

    /*
     * checkForUpdates(onProgress?) — connects to Supabase, downloads any
     * new or changed templates, updates the local cache, and refreshes
     * stripModule. Called from the "Check for Updates" button on the
     * Camera Check page.
     *
     * onProgress(status, message) is called at key points:
     *   status: "syncing" | "online" | "offline" | "error"
     *
     * Returns { total, error? }.
     */
    async checkForUpdates(onProgress) {
      if (_syncing) {
        console.log("[assetSync] checkForUpdates: sync already in progress.");
        return { total: _templates.length, alreadyRunning: true };
      }

      try {
        if (typeof onProgress === "function") onProgress("syncing", "Connecting to cloud…");
        await sync();
        await syncFilters();

        if (typeof onProgress === "function") {
          if (_syncStatus === "online") {
            const n = _templates.length;
            onProgress("online", `Up to date — ${n} template${n !== 1 ? "s" : ""} loaded.`);
          } else {
            onProgress("offline", "Could not reach the cloud. Using local templates.");
          }
        }

        // Notify cameraFilterManager of any filter changes
        if (typeof cameraFilterManager !== "undefined") {
          cameraFilterManager.refresh();
        }

        return { total: _templates.length };
      } catch (e) {
        console.error("[assetSync] checkForUpdates error:", e);
        if (typeof onProgress === "function") {
          onProgress("error", "Update failed. Check your internet connection.");
        }
        return { total: _templates.length, error: e.message };
      }
    },

    /*
     * getTemplates() — returns the resolved template list with blob: URLs.
     * Each entry has the original Supabase columns plus:
     *   overlayUrl2x6  — blob: URL for the 2×6 overlay PNG (or null)
     *   overlayUrl4x6  — blob: URL for the 4×6 overlay PNG (or null)
     *   thumbnailUrl   — blob: URL for the swatch thumbnail (or null)
     */
    getTemplates() {
      return _templates;
    },

    /*
     * getFilters() — returns the current filter list synced from Supabase.
     * Each entry: { id, name, fileData (base64 LUT), format, opacity }
     */
    getFilters() {
      return _filters;
    },

    /* "idle" | "syncing" | "online" | "offline" | "error" */
    status() {
      return _syncStatus;
    },

    /* Date of the last completed sync, or null. */
    lastSyncAt() {
      return _lastSyncAt;
    },

    /*
     * forceRefresh() — kept for backwards compatibility with any existing
     * callers (e.g. admin panel). Runs a full cloud sync immediately.
     */
    async forceRefresh() {
      await sync();
      await syncFilters();
    },

    stopPolling
  };
})();
