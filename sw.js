// Solus MS offline mode service worker.
// Registered from index.html while Offline Mode is enabled in Settings (on by
// default); turning the setting off unregisters it and deletes every cache below.
//
// Games fall into two categories, both detected from the URL alone so new
// games are picked up automatically:
//   1. Mirrored pages - a launcher .html that iframes a page under one of
//      MIRROR_ORIGINS (e.g. https://katsugachi.github.io/<repo>/). A worker can
//      only control pages inside its own scope, so the iframe src is rewritten
//      to <scope>__mirror/<host>/<path> and this worker fetches the real page
//      and serves it from there, caching everything it loads.
//   2. CDN games - a launcher .html (with a <base> or absolute URLs) that pulls
//      its files from a CDN. The launcher page is controlled directly, so its
//      cross-origin requests are cached as they happen.

const CACHE_VERSION = 'v1';
const SITE_CACHE = 'solus-site-' + CACHE_VERSION;
const GAME_CACHE = 'solus-games-' + CACHE_VERSION;

const SCOPE = self.registration.scope;
const SCOPE_URL = new URL(SCOPE);
const MIRROR_PREFIX = SCOPE + '__mirror/';
// Only trusted, first-party prefixes may be mirrored: mirrored pages run
// with this site's origin, so they can read its saves and settings
const MIRROR_ORIGINS = ['https://katsugachi.github.io/', 'https://raw.githack.com/Katsugachi/'];

// Hosts that only serve static, versioned files: always cache-first
const STATIC_HOSTS = [
    'cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'raw.githack.com', 'rawcdn.githack.com',
    'raw.githubusercontent.com', 'unpkg.com', 'cdnjs.cloudflare.com',
    'fonts.googleapis.com', 'fonts.gstatic.com'
];
const DYNAMIC_EXT = /\.(php|aspx?|cgi|jsp)$/i;
const SHELL_FILES = ['./', 'favicon.ico'];
const NETWORK_TIMEOUT_MS = 3500;
const MAX_REWRITE_BYTES = 2 * 1024 * 1024;

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(SITE_CACHE);
        await Promise.all(SHELL_FILES.map(async (f) => {
            try {
                const res = await fetch(new Request(new URL(f, SCOPE), { cache: 'reload' }));
                if (res.ok) await cache.put(shellKey(new URL(f, SCOPE)), res);
            } catch (e) {}
        }));
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keep = [SITE_CACHE, GAME_CACHE];
        const names = await caches.keys();
        await Promise.all(names.filter(n => n.startsWith('solus-') && !keep.includes(n)).map(n => caches.delete(n)));
        await self.clients.claim();
    })());
});

// Sent by the page every time Offline Mode is (re)enabled. Re-enabling while
// old tabs keep a just-unregistered worker alive revives that same worker
// without a new install/activate, so take control and recreate the caches
// here too. Then warm the cache with cover images and other site files.
self.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'precache' && Array.isArray(data.urls)) {
        event.waitUntil((async () => {
            const cache = await caches.open(SITE_CACHE);
            await caches.open(GAME_CACHE);
            await self.clients.claim();
            for (const u of data.urls) {
                try {
                    if (!(await caches.has(SITE_CACHE))) return;
                    const url = new URL(u, SCOPE);
                    if (!url.href.startsWith(SCOPE)) continue;
                    if (await cache.match(url.href)) continue;
                    const res = await fetch(url.href);
                    if (res.ok && await caches.has(SITE_CACHE)) await cache.put(url.href, res);
                } catch (e) {}
            }
            if (event.source && await caches.has(SITE_CACHE)) {
                event.source.postMessage({ type: 'precached' });
            }
        })());
    }
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    let url;
    try { url = new URL(req.url); } catch (e) { return; }
    // Cache writes run in the background so responses stream straight to
    // the game instead of waiting for (possibly huge) files to be stored
    const keep = (p) => { try { event.waitUntil(p); } catch (e) {} };
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

    // Mirrored game pages: every method has to be proxied, the path does not
    // exist on this host
    if (url.href.startsWith(MIRROR_PREFIX)) {
        event.respondWith(handleMirror(req, url, keep));
        return;
    }

    if (req.method === 'HEAD') { event.respondWith(handleHead(req, req.url)); return; }
    if (req.method !== 'GET') return;
    if (req.headers.has('range')) { event.respondWith(handleRange(req, req.url, null, keep)); return; }

    const inScope = url.href.startsWith(SCOPE);
    if (inScope) {
        if (url.pathname.endsWith('/sw.js')) return;
        if (isShell(url)) { event.respondWith(networkFirst(req, SITE_CACHE, shellKey(url), keep)); return; }
        if (/\.html?$/i.test(url.pathname)) {
            event.respondWith(serveDocument(req, url.href, GAME_CACHE, () => fetch(req), keep));
            return;
        }
        event.respondWith(staleWhileRevalidate(req.url, SITE_CACHE, () => fetch(req), keep));
        return;
    }

    // Everything outside the scope is game content (or fonts/icons the site uses)
    if (isStatic(url)) event.respondWith(cacheFirst(req.url, GAME_CACHE, () => fetch(req), keep));
    else event.respondWith(networkFirst(req, GAME_CACHE, req.url, keep));
});

// ---------- classification ----------

function isShell(url) {
    const rel = url.pathname.slice(SCOPE_URL.pathname.length);
    return url.origin === SCOPE_URL.origin && (rel === '' || rel === 'index.html');
}

function shellKey(url) {
    return isShell(url) ? SCOPE : url.href;
}

function isStatic(url) {
    if (STATIC_HOSTS.includes(url.hostname)) return true;
    const last = url.pathname.split('/').pop();
    return last.includes('.') && !DYNAMIC_EXT.test(last);
}

function isMirrorable(href) {
    return MIRROR_ORIGINS.some(p => href.startsWith(p));
}

function toMirror(href) {
    const u = new URL(href);
    return MIRROR_PREFIX + u.host + u.pathname + u.search + u.hash;
}

function fromMirror(href) {
    return 'https://' + href.slice(MIRROR_PREFIX.length);
}

// ---------- caching strategies ----------

// 404s are kept too so files a game probes for but never finds fail the same
// way offline; they are only served when the network is unreachable
function cacheable(res) {
    return res && (res.ok || res.type === 'opaque' || res.status === 404) && res.status !== 206;
}

// Offline fallback: games often add cache-busting queries (e.g. ?v=Date.now())
// that never match the copy cached online, so retry ignoring the query string
async function matchOffline(key) {
    return (await caches.match(key, { ignoreVary: true })) ||
        (await caches.match(key, { ignoreVary: true, ignoreSearch: true }));
}

async function putSafe(cacheName, key, res) {
    try {
        // Offline Mode being turned off deletes the caches before the worker
        // unregisters; pages it still controls must not recreate them
        if (!(await caches.has(SITE_CACHE))) return;
        const cache = await caches.open(cacheName);
        await cache.put(key, res);
    } catch (e) {
        // Quota exceeded or an unstorable response: play on without caching
    }
}

async function fetchAndStore(key, cacheName, fetcher, keep) {
    const res = await fetcher();
    if (cacheable(res)) keep(putSafe(cacheName, key, res.clone()));
    return res;
}

async function cacheFirst(key, cacheName, fetcher, keep) {
    const hit = await caches.match(key, { ignoreVary: true });
    if (hit && hit.status !== 404) return hit;
    try {
        return await fetchAndStore(key, cacheName, fetcher, keep);
    } catch (e) {
        return (await matchOffline(key)) || Response.error();
    }
}

async function staleWhileRevalidate(key, cacheName, fetcher, keep) {
    const hit = await caches.match(key, { ignoreVary: true });
    const update = fetchAndStore(key, cacheName, fetcher, keep).catch(() => null);
    if (hit && hit.status !== 404) { keep(update); return hit; }
    return (await update) || (await matchOffline(key)) || Response.error();
}

async function networkFirst(req, cacheName, key, keep, fetcher = () => fetch(req)) {
    const network = fetchAndStore(key, cacheName, fetcher, keep);
    keep(network.catch(() => {}));
    try {
        return await withTimeout(network, NETWORK_TIMEOUT_MS);
    } catch (e) {
        const hit = await matchOffline(key);
        if (hit) return hit;
        try { return await network; } catch (err) {
            return req.mode === 'navigate' ? offlinePage() : Response.error();
        }
    }
}

function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), ms);
        promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });
}

// Launcher pages and mirrored entry pages: served from cache instantly, then
// revalidated in the background with a conditional request so an unchanged
// page (even the 78 MB Minecraft one) costs a 304 instead of a re-download.
async function serveDocument(req, key, cacheName, fetcher, keep, sameOrigin = true) {
    const hit = await caches.match(key, { ignoreVary: true });
    if (hit && hit.status !== 404) {
        keep(revalidate(key, cacheName, hit, fetcher, sameOrigin).catch(() => {}));
        return rewriteDocument(hit);
    }
    try {
        const res = await fetchAndStore(key, cacheName, fetcher, keep);
        return rewriteDocument(res);
    } catch (e) {
        if (e.redirectTo) throw e;
        if (hit) return rewriteDocument(hit);
        return req.mode === 'navigate' ? offlinePage() : Response.error();
    }
}

async function revalidate(key, cacheName, cached, fetcher, sameOrigin) {
    const etag = cached.headers.get('etag');
    const lastMod = cached.headers.get('last-modified');
    let res;
    if (sameOrigin && (etag || lastMod)) {
        const headers = {};
        if (etag) headers['If-None-Match'] = etag;
        if (lastMod) headers['If-Modified-Since'] = lastMod;
        res = await fetch(key, { headers, cache: 'no-store', credentials: 'same-origin' });
        if (res.status === 304) return;
    } else {
        res = await fetcher();
    }
    if (res.ok && !res.redirected) await putSafe(cacheName, key, res);
}

// Point iframes at mirrored hosts through this worker so they can be cached
async function rewriteDocument(res) {
    if (!(await caches.has(SITE_CACHE))) return res;
    const type = res.headers.get('content-type') || '';
    if (!res.ok || !type.includes('text/html')) return res;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_REWRITE_BYTES) return res;
    const blob = await res.clone().blob();
    if (blob.size > MAX_REWRITE_BYTES) return res;
    const html = await blob.text();
    let out = html.replace(/(<iframe\b[^>]*?\bsrc\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi, (m, pre, q, src) => {
        try {
            const u = new URL(src);
            if (!isMirrorable(u.href) || u.href.startsWith(SCOPE)) return m;
            return pre + q + toMirror(u.href) + q;
        } catch (e) { return m; }
    });
    const head = out.match(/<head\b[^>]*>/i);
    out = head ? out.replace(head[0], () => head[0] + PAGE_SHIM) : PAGE_SHIM + out;
    return new Response(out, { status: res.status, statusText: res.statusText, headers: cleanHeaders(res.headers) });
}

// Unity WebGL keys its IndexedDB (/idbfs) save directory by an MD5 hash of the
// page URL. When Offline Mode mirrors a same-origin game (e.g. Rain World or
// Hollow Knight on katsugachi.github.io) under __mirror/, the URL changes so
// existing saves would otherwise sit orphaned under the old hash. Copy them
// into the mirrored hash directory once before Unity mounts /idbfs, leaving
// the original keys intact in case Offline Mode is later turned off.
function unityIdbfsMigrateShim(MP) {
    let idb;
    try { idb = window.indexedDB; } catch (e) { return; }
    if (window.__solusIdbfsMigrated || !idb || !location.href.startsWith(MP)) return;
    window.__solusIdbfsMigrated = true;
    const upstream = 'https://' + location.href.slice(MP.length);
    let curUrl, upUrl;
    try { curUrl = new URL(location.href); upUrl = new URL(upstream); } catch (e) { return; }
    if (upUrl.origin !== curUrl.origin) return;

    const md5 = (str) => {
        const bytes = new TextEncoder().encode(str);
        const len = bytes.length;
        const n = (((len + 8) >>> 6) + 1) << 4;
        const w = new Uint32Array(n);
        for (let i = 0; i < len; i++) w[i >> 2] |= bytes[i] << ((i & 3) << 3);
        w[len >> 2] |= 0x80 << ((len & 3) << 3);
        w[n - 2] = (len << 3) >>> 0;
        w[n - 1] = len >>> 29;
        const s = [
            7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
            5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
            4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
            6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
        ];
        const k = new Uint32Array(64);
        for (let i = 0; i < 64; i++) k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
        let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
        for (let i = 0; i < n; i += 16) {
            let a = a0, b = b0, c = c0, d = d0;
            for (let j = 0; j < 64; j++) {
                let f, g;
                if (j < 16) { f = (b & c) | (~b & d); g = j; }
                else if (j < 32) { f = (d & b) | (~d & c); g = (5 * j + 1) & 15; }
                else if (j < 48) { f = b ^ c ^ d; g = (3 * j + 5) & 15; }
                else { f = c ^ (b | ~d); g = (7 * j) & 15; }
                const tmp = d;
                d = c;
                c = b;
                const x = (a + f + k[j] + w[i + g]) >>> 0;
                b = (b + ((x << s[j]) | (x >>> (32 - s[j])))) >>> 0;
                a = tmp;
            }
            a0 = (a0 + a) >>> 0;
            b0 = (b0 + b) >>> 0;
            c0 = (c0 + c) >>> 0;
            d0 = (d0 + d) >>> 0;
        }
        return [a0, b0, c0, d0].map((v) => {
            let h = '';
            for (let i = 0; i < 4; i++) h += ((v >>> (i * 8)) & 255).toString(16).padStart(2, '0');
            return h;
        }).join('');
    };

    const variants = (u) => {
        const clean = u.origin + u.pathname;
        const slash = clean.lastIndexOf('/');
        return [clean, clean.slice(0, slash), clean.slice(0, slash + 1)];
    };
    const upVars = variants(upUrl), curVars = variants(curUrl);
    const pairs = [];
    const seen = new Set();
    for (let i = 0; i < upVars.length; i++) {
        if (upVars[i] === curVars[i]) continue;
        const oldH = md5(upVars[i]), newH = md5(curVars[i]);
        const sig = oldH + '>' + newH;
        if (oldH !== newH && !seen.has(sig)) { seen.add(sig); pairs.push([oldH, newH]); }
    }
    if (!pairs.length) return;

    const run = () => {
        let req;
        try { req = idb.open('/idbfs'); } catch (e) { return; }
        req.onerror = () => {};
        req.onsuccess = () => {
            const db = req.result;
            db.onversionchange = () => db.close();
            if (!db.objectStoreNames.contains('FILE_DATA')) {
                db.close();
                return;
            }
            try {
                const tx = db.transaction('FILE_DATA', 'readwrite');
                const store = tx.objectStore('FILE_DATA');
                const keysReq = store.getAllKeys();
                keysReq.onsuccess = () => {
                    const keys = keysReq.result || [];
                    for (let i = 0; i < pairs.length; i++) {
                        const oldPrefix = '/idbfs/' + pairs[i][0];
                        const newPrefix = '/idbfs/' + pairs[i][1];
                        const srcKeys = keys.filter((k) => typeof k === 'string' && (k === oldPrefix || k.startsWith(oldPrefix + '/')));
                        if (!srcKeys.some((k) => k.startsWith(oldPrefix + '/'))) continue;
                        if (keys.some((k) => typeof k === 'string' && k.startsWith(newPrefix + '/'))) continue;
                        srcKeys.forEach((k) => {
                            const destKey = newPrefix + k.slice(oldPrefix.length);
                            const getReq = store.get(k);
                            getReq.onsuccess = () => {
                                if (getReq.result !== undefined) store.put(getReq.result, destKey);
                            };
                        });
                    }
                };
                tx.oncomplete = () => db.close();
                tx.onerror = tx.onabort = () => db.close();
            } catch (e) { db.close(); }
        };
    };

    if (idb.databases) {
        idb.databases().then((dbs) => {
            if (dbs.some((d) => d.name === '/idbfs')) run();
        }).catch(() => {});
    } else {
        run();
    }
}

// Browsers do not send synchronous XHRs through a service worker, so games
// that load files that way (e.g. Rain World's streaming assets) would hit the
// Solus host for mirrored URLs and get nothing offline. This page-side shim
// sends them to the real URL, keeps a copy in the game cache and replays that
// copy from a blob URL when the network is unavailable.
function syncXhrShim(MP, GC, SC) {
    if (window.__solusSyncXhr) return;
    const stats = window.__solusSyncXhr = { preloaded: 0, stored: 0, replayed: 0 };
    const IDX = 'solus_syncxhr:' + location.pathname;
    const blobs = {};
    const keyOf = (abs) => {
        const u = new URL(abs);
        u.search = ''; u.hash = '';
        return u.href.startsWith(MP) ? 'https://' + u.href.slice(MP.length) : u.href;
    };
    let known;
    try { known = new Set(JSON.parse(localStorage.getItem(IDX) || '[]')); } catch (e) { known = new Set(); }
    let saveTimer = null;
    const saveIndex = () => {
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            try { localStorage.setItem(IDX, JSON.stringify(Array.from(known))); } catch (e) {}
        }, 500);
    };
    if (window.caches && known.size) {
        caches.open(GC).then((c) => known.forEach((k) => c.match(k)
            .then((r) => r && r.blob())
            .then((b) => { if (b) { blobs[k] = URL.createObjectURL(b); stats.preloaded++; } })
            .catch(() => {}))).catch(() => {});
    }
    const store = (s, xhr) => {
        if (!window.caches) return;
        const type = xhr.getResponseHeader('content-type') || 'application/octet-stream';
        let body = xhr.responseText;
        if (s.mime && /x-user-defined/i.test(s.mime)) {
            const bytes = new Uint8Array(body.length);
            for (let i = 0; i < body.length; i++) bytes[i] = body.charCodeAt(i) & 255;
            body = bytes;
        }
        caches.has(SC).then((on) => on && caches.open(GC)
            .then((c) => c.put(s.key, new Response(body, { headers: { 'content-type': type } })))
            .then(() => { known.add(s.key); stats.stored++; saveIndex(); }))
            .catch(() => {});
    };
    const P = XMLHttpRequest.prototype, open = P.open, send = P.send, mime = P.overrideMimeType;
    P.open = function (method, url, async) {
        this.__solus = null;
        const args = Array.prototype.slice.call(arguments);
        if (args.length > 2 && async !== undefined && !async && String(method).toUpperCase() === 'GET') {
            try {
                const abs = new URL(url, location.href).href;
                if (/^https?:/.test(abs)) {
                    this.__solus = { key: keyOf(abs), mime: null };
                    if (abs.startsWith(MP)) args[1] = 'https://' + abs.slice(MP.length);
                }
            } catch (e) {}
        }
        return open.apply(this, args);
    };
    P.overrideMimeType = function (type) {
        if (this.__solus) this.__solus.mime = type;
        return mime.apply(this, arguments);
    };
    P.send = function () {
        const s = this.__solus;
        if (!s) return send.apply(this, arguments);
        let err = null;
        try { send.apply(this, arguments); } catch (e) { err = e; }
        if (!err && this.status >= 200 && this.status < 300) {
            // Re-store anything not found in the cache at page load (e.g. after Clear Cache)
            if (!blobs[s.key]) store(s, this);
            return;
        }
        const b = blobs[s.key];
        if (!b || (!err && this.status !== 0)) { if (err) throw err; return; }
        this.__solus = null;
        open.call(this, 'GET', b, false);
        if (s.mime) mime.call(this, s.mime);
        stats.replayed++;
        return send.call(this);
    };
}
const PAGE_SHIM = '<script>(' + unityIdbfsMigrateShim + ')(' + JSON.stringify(MIRROR_PREFIX) + ');(' +
    syncXhrShim + ')(' + [MIRROR_PREFIX, GAME_CACHE, SITE_CACHE].map(v => JSON.stringify(v)).join(',') + ')</script>';

function cleanHeaders(headers) {
    const h = new Headers(headers);
    h.delete('content-encoding');
    h.delete('content-length');
    return h;
}

// ---------- mirrored pages ----------

async function handleMirror(req, url, keep) {
    const upstream = fromMirror(url.href);
    if (!isMirrorable(upstream)) return new Response('Not found', { status: 404 });
    const upstreamUrl = new URL(upstream);
    const sameOrigin = upstreamUrl.origin === self.location.origin;
    const mode = sameOrigin ? 'same-origin' : 'cors';
    const fetchUpstream = (init = {}) => fetch(upstream, Object.assign({ mode, credentials: 'omit', redirect: 'follow' }, init));
    // GitHub Pages rate-limits games that load thousands of files at once
    // (429s without CORS headers surface as network errors), so retry
    // while online to keep the cached copy complete
    const fetchAsset = async () => {
        for (let attempt = 0; ; attempt++) {
            let res = null, err = null;
            try { res = await fetchUpstream(); } catch (e) { err = e; }
            if (res && res.status !== 429) return res;
            if (attempt >= 3 || !self.navigator.onLine) {
                if (err) throw err;
                return res;
            }
            await new Promise(r => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 500));
        }
    };

    if (req.method === 'HEAD') return handleHead(req, upstream, () => fetchUpstream({ method: 'HEAD' }));
    if (req.method !== 'GET') {
        try {
            return await fetchUpstream({ method: req.method, headers: req.headers, body: await req.arrayBuffer() });
        } catch (e) { return Response.error(); }
    }
    if (req.headers.has('range')) {
        return handleRange(req, upstream, () => fetchUpstream({ headers: { range: req.headers.get('range') } }), keep);
    }

    if (req.mode === 'navigate') {
        // Keep relative URLs resolving inside the mirror when GitHub Pages
        // redirects /repo to /repo/
        const fetcher = async () => {
            const res = await fetchAsset();
            if (res.redirected && res.url && res.url !== upstream) {
                const err = new Error('redirect');
                err.redirectTo = res.url;
                throw err;
            }
            return res;
        };
        try {
            return reframe(await serveDocument(req, upstream, GAME_CACHE, fetcher, keep, sameOrigin));
        } catch (e) {
            if (e.redirectTo) return Response.redirect(toMirror(e.redirectTo), 302);
            return offlinePage();
        }
    }

    const res = isStatic(upstreamUrl)
        ? await cacheFirst(upstream, GAME_CACHE, fetchAsset, keep)
        : await networkFirst(new Request(upstream, { mode, credentials: 'omit' }), GAME_CACHE, upstream, keep, fetchAsset);
    return reframe(res);
}

// Re-wrap a response so it is served as if it came from the mirror URL
function reframe(res) {
    if (!res || res.type === 'error' || res.type === 'opaque' || res.type === 'opaqueredirect') return res;
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: cleanHeaders(res.headers) });
}

// ---------- HEAD and Range ----------

async function handleHead(req, key, fetcher) {
    try {
        return await (fetcher ? fetcher() : fetch(req));
    } catch (e) {
        const hit = await matchOffline(key);
        if (hit && hit.type !== 'opaque') return new Response(null, { status: hit.status, headers: hit.headers });
        // Games probe for optional files with HEAD (e.g. split .data chunks);
        // anything never cached is reported missing rather than a network error
        return new Response(null, { status: 404, statusText: 'Not Found (offline)' });
    }
}

const rangeWarmups = new Set();

// Media elements stream with Range requests, which the Cache API cannot
// store. Serve slices of a cached full copy, and when a stream starts from the
// beginning fetch the full file once in the background for next time.
async function handleRange(req, key, fetcher, keep) {
    const range = req.headers.get('range') || '';
    const hit = await caches.match(key, { ignoreVary: true });
    if (hit && hit.type !== 'opaque') {
        const blob = await hit.blob();
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
            let start, end;
            if (m[1] === '') { start = Math.max(0, blob.size - Number(m[2])); end = blob.size - 1; }
            else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), blob.size - 1) : blob.size - 1; }
            if (start <= end && start < blob.size) {
                const headers = cleanHeaders(hit.headers);
                headers.set('Content-Range', `bytes ${start}-${end}/${blob.size}`);
                headers.set('Content-Length', String(end - start + 1));
                return new Response(blob.slice(start, end + 1), { status: 206, statusText: 'Partial Content', headers });
            }
        }
    }
    if (/^bytes=0-/.test(range) && isStatic(new URL(key)) && !rangeWarmups.has(key)) {
        rangeWarmups.add(key);
        keep(fetch(key, { credentials: 'omit' })
            .then((res) => res.ok ? putSafe(GAME_CACHE, key, res) : null)
            .catch(() => {})
            .finally(() => rangeWarmups.delete(key)));
    }
    try {
        return fetcher ? reframe(await fetcher()) : await fetch(req);
    } catch (e) {
        return Response.error();
    }
}

function offlinePage() {
    const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Offline</title><style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;' +
        'background:#0b1220;color:#e6edf7;font:16px system-ui,sans-serif;text-align:center;padding:20px;box-sizing:border-box}' +
        'h1{font-size:1.3rem;margin:0 0 8px}p{opacity:.7;margin:0;max-width:420px}</style></head><body><div>' +
        '<h1>You are offline</h1><p>This page has not been cached yet. Connect to the internet and open it once ' +
        'with Offline Mode on to make it available offline.</p></div></body></html>';
    return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
