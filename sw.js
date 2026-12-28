/*
 * GeoAgri Pro service worker — Round 72 (Worker 3).
 *
 * THIN SHELL: the routing rules below duplicate src/utils/round72Sw.ts
 * (a service worker cannot import from the Vite bundle; it must live
 * at a stable, unhashed URL at the app root). The duplication is
 * pinned by src/utils/round72Sw.test.ts, which reads this file and
 * asserts the version, cache names and route markers match the util.
 * Change a rule in one place => change it in both, and bump
 * SW_VERSION in BOTH files.
 *
 * Safety contract (full reasoning in round72Sw.ts):
 *  - Navigation/index.html and data/live/index.json: NETWORK-FIRST.
 *    Online users always get the newest bundle and freshest baked
 *    data; the cache is an offline-only fallback.
 *  - Cache-first ONLY for content-hashed assets (assets/*-<hash>.*):
 *    the URL is the version, so a cached entry can never be stale.
 *  - cesiumStatic/* (unhashed): stale-while-revalidate, so a Cesium
 *    upgrade converges after at most one load.
 *  - Cross-origin weather/satellite/Firebase/AI/fonts, non-GET and
 *    Range requests: passthrough — respondWith is never called,
 *    nothing is stored or replayed. Live data stays live.
 *  - Round 101 exception: Esri raster TILES loaded with CORS (the
 *    3D stage's <img crossOrigin=anonymous>) are cache-first in a
 *    persistent tile cache (seen tiles only, LRU cap, 7-day TTL,
 *    2,521-byte grey placeholder never stored, heal ?gh= bypass).
 *    Tiles are a published mosaic, not live measurements. Mirrors
 *    round72Sw.ts tile rules; pinned by round72Sw.test.ts.
 *  - No precache, no skipWaiting: a new SW waits for tabs to close;
 *    the old SW + network-first navigation still delivers the newest
 *    bundle to open tabs, and activation-time purging can never
 *    delete chunks an open old tab might still lazy-load.
 *  - Every handler is failure-contained: a cache error degrades to a
 *    plain network fetch, never to a broken page.
 */
'use strict';

var SW_VERSION = 'r160-v1';
/* Round 97 mirrors of round72Sw.ts constants (pinned by tests). */
var SW_STATIC_MAX_ENTRIES = 120;
var SW_ASSET_FETCH_TIMEOUT_MS = 10000; /* Round 126 mirror */
var SW_CESIUM_REVALIDATE_AFTER_MS = 24 * 60 * 60 * 1000;
var SW_CACHED_AT_HEADER = 'x-geoagri-cached-at';
var SW_CACHE_PREFIX = 'geoagri-';
/* R139: hashed assets are immutable by name — cache survives deploys
 * (like tiles) so unchanged chunks (Cesium!) are not re-downloaded
 * after every publish. Pruned by entry cap. Shell stays versioned. */
var CACHE_STATIC = SW_CACHE_PREFIX + 'static-v1';
var CACHE_SHELL = SW_CACHE_PREFIX + 'shell-' + SW_VERSION;
var CACHE_CESIUM = SW_CACHE_PREFIX + 'cesium-v1';
/* Round 101 mirrors of round72Sw.ts tile-cache constants. The tile
 * cache name is NOT versioned: tiles survive deploys, bounded by
 * LRU + TTL. It is in CURRENT_CACHES so activation never purges it. */
var CACHE_TILES = 'geoagri-tiles-v1';
var CACHE_PYRAMID = 'geoagri-spatial-pyramid-v1';
var SW_TILE_MAX_ENTRIES = 2400; // R103: 600 evicted a city between two visits
var SW_TILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
var SW_TILE_FETCH_TIMEOUT_MS = 5000;
var SW_TILE_PLACEHOLDER_BYTES = 2521;
var SW_TILE_HOSTS = ['server.arcgisonline.com', 'services.arcgisonline.com'];
var SW_TILE_PATH_RE = /^\/ArcGIS\/rest\/services\/.+\/MapServer\/tile\/\d+\/\d+\/\d+$/;
var CURRENT_CACHES = [CACHE_STATIC, CACHE_SHELL, CACHE_CESIUM, CACHE_TILES, CACHE_PYRAMID];

var HASHED_ASSET_RE =
  /\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|wasm|json|png|jpe?g|gif|svg|webp|avif|woff2?|ttf)$/;

/* Returns {strategy, cacheName} or null for passthrough.
 * Mirrors classifySwRequest() in src/utils/round72Sw.ts. */
function classify(request) {
  if (request.method !== 'GET') return null;
  if (request.headers.has('range')) return null;

  var url;
  try {
    url = new URL(request.url);
  } catch (e) {
    return null;
  }
  /* Round 101: Esri tile cache (CORS loads only). Mirrors
   * tileCacheKeyForUrl() in round72Sw.ts: official hosts, tile
   * path, no query (heal ?gh= must reach the network), key
   * normalised to the primary host. */
  if (url.origin !== self.location.origin) {
    if (
      request.mode === 'cors' &&
      url.protocol === 'https:' &&
      SW_TILE_HOSTS.indexOf(url.hostname) !== -1 &&
      SW_TILE_PATH_RE.test(url.pathname) &&
      !url.search
    ) {
      return {
        strategy: 'tile-cache-first',
        cacheName: CACHE_TILES,
        cacheKey: 'https://' + SW_TILE_HOSTS[0] + url.pathname,
      };
    }
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;

  var scopePath = new URL(self.registration.scope).pathname;
  if (url.pathname.indexOf(scopePath) !== 0) return null;
  var rel = url.pathname.slice(scopePath.length);

  if (rel === 'sw.js') return null;

  if (
    request.mode === 'navigate' ||
    rel === '' ||
    rel === 'index.html' ||
    rel.slice(-1) === '/'
  ) {
    return { strategy: 'network-first', cacheName: CACHE_SHELL, shell: true };
  }
  if (rel === 'data/live/index.json' || rel === 'data/dynamic-world.json') {
    return { strategy: 'network-first', cacheName: CACHE_SHELL, shell: false };
  }
  if (HASHED_ASSET_RE.test(url.pathname)) {
    return { strategy: 'cache-first', cacheName: CACHE_STATIC, shell: false };
  }
  if (rel.indexOf('cesiumStatic/') === 0) {
    return {
      strategy: 'stale-while-revalidate',
      cacheName: CACHE_CESIUM,
      shell: false,
    };
  }
  return null;
}

function isCacheable(response) {
  return response && response.ok && response.type === 'basic';
}

function putInCache(cacheName, key, response) {
  return caches
    .open(cacheName)
    .then(function (cache) {
      return cache.put(key, response);
    })
    .catch(function () {
      /* Cache write failure (quota, private mode) must never break
       * the response the user is waiting for. */
    });
}

/* Round 97: stamp a response copy with its cache time so cesiumStatic
 * revalidation can throttle to daily per asset. Failure = store the
 * plain response (it then revalidates next visit, as before). */
function stampedCopy(response) {
  try {
    var headers = new Headers(response.headers);
    headers.set(SW_CACHED_AT_HEADER, String(Date.now()));
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: headers,
    });
  } catch (e) {
    return response;
  }
}

function cachedAtMs(response) {
  try {
    var raw = response.headers.get(SW_CACHED_AT_HEADER);
    var parsed = raw === null ? NaN : Number(raw);
    return isFinite(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

/* Round 97: prune the hashed-asset cache to the newest entries.
 * Mirrors planStaticCachePrune() in round72Sw.ts. Housekeeping only:
 * any failure leaves the cache as-is. */
function pruneStaticCache(keepUrl) {
  return caches
    .open(CACHE_STATIC)
    .then(function (cache) {
      return cache.keys().then(function (requests) {
        if (requests.length <= SW_STATIC_MAX_ENTRIES) return null;
        var excess = requests.length - SW_STATIC_MAX_ENTRIES;
        var deletions = [];
        for (var i = 0; i < requests.length && deletions.length < excess; i++) {
          if (requests[i].url === keepUrl) continue;
          deletions.push(cache.delete(requests[i]));
        }
        return Promise.all(deletions);
      });
    })
    .catch(function () {});
}

/* Round 101: prune the tile cache to the newest entries (LRU by
 * insertion order; a re-put refreshes position). Housekeeping
 * only: any failure leaves the cache as-is. */
function pruneTileCache(keepKey) {
  return caches
    .open(CACHE_TILES)
    .then(function (cache) {
      return cache.keys().then(function (requests) {
        if (requests.length <= SW_TILE_MAX_ENTRIES) return null;
        var excess = requests.length - SW_TILE_MAX_ENTRIES;
        var deletions = [];
        for (var i = 0; i < requests.length && deletions.length < excess; i++) {
          if (requests[i].url === keepKey) continue;
          deletions.push(cache.delete(requests[i]));
        }
        return Promise.all(deletions);
      });
    })
    .catch(function () {});
}

/* Round 101: may this tile response be stored? Mirrors
 * isCacheableTileResponse() in round72Sw.ts. The body is read from
 * a clone so the placeholder size check never consumes the
 * response the page is waiting for. */
function storeTileIfCacheable(cacheKey, response) {
  if (!response || response.status !== 200) return Promise.resolve();
  if (response.type !== 'cors' && response.type !== 'basic') {
    return Promise.resolve();
  }
  var contentType = response.headers.get('content-type') || '';
  if (contentType && contentType.toLowerCase().indexOf('image/') !== 0) {
    return Promise.resolve();
  }
  return response
    .clone()
    .arrayBuffer()
    .then(function (buf) {
      if (!buf || buf.byteLength <= 0) return null;
      if (buf.byteLength === SW_TILE_PLACEHOLDER_BYTES) return null;
      return putInCache(CACHE_TILES, cacheKey, stampedCopy(response.clone())).then(
        function () {
          return pruneTileCache(cacheKey);
        }
      );
    })
    .catch(function () {
      /* Unreadable body: serve the tile, store nothing. */
    });
}

self.addEventListener('install', function () {
  /* No precache (the asset list is only known from index.html, and a
   * precached shell is exactly the stale-bundle trap). Round 127:
   * skipWaiting so a device stuck behind a foreign/stale SW reaches
   * this version on the next navigation instead of waiting for every
   * tab to close; navigation is network-first, so claiming never
   * swaps a running bundle mid-session. */
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        var scopePath = new URL(self.registration.scope).pathname;
        return Promise.all(
          names.map(function (name) {
            if (CURRENT_CACHES.indexOf(name) !== -1) return null;
            if (name.indexOf(SW_CACHE_PREFIX) === 0) {
              return caches.delete(name);
            }
            /* Round 127: purge foreign caches holding _next entries
             * under this scope (a previous non-Vite app's shell);
             * other origins'/apps' caches are left alone. */
            return caches
              .open(name)
              .then(function (cache) {
                return cache.keys();
              })
              .then(function (requests) {
                var foreign = requests.some(function (req) {
                  return req.url.indexOf(scopePath + '_next/') !== -1;
                });
                return foreign ? caches.delete(name) : null;
              })
              .catch(function () {
                return null;
              });
          })
        );
      })
      .catch(function () {
        /* Purging is housekeeping; failure must not block activation. */
      })
      .then(function () {
        /* Control the already-open page for subsequent lazy chunks.
         * claim() never reloads and never swaps the running bundle. */
        return self.clients.claim();
      })
  );
});


/* Round 126: bounded hashed-asset fetch with one fresh retry.
 * A dead socket must not hold a module fetch forever: abort at
 * SW_ASSET_FETCH_TIMEOUT_MS, then retry once bypassing the HTTP
 * cache (new connection). Second failure rejects to the page,
 * whose lazy-chunk recovery reload is the next line of defence. */
function fetchAssetWithRetry(request) {
  function attempt(init) {
    var controller =
      typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller
      ? setTimeout(function () { controller.abort(); }, SW_ASSET_FETCH_TIMEOUT_MS)
      : null;
    var opts = {};
    if (init) { for (var k in init) opts[k] = init[k]; }
    if (controller) opts.signal = controller.signal;
    return fetch(request, opts).then(
      function (r) { if (timer) clearTimeout(timer); return r; },
      function (e) { if (timer) clearTimeout(timer); throw e; }
    );
  }
  return attempt(null).catch(function () {
    return attempt({ cache: 'reload' });
  });
}

self.addEventListener('fetch', function (event) {
  var decision;
  try {
    decision = classify(event.request);
  } catch (e) {
    return; /* Classification failure = plain browser fetch. */
  }
  if (!decision) return; /* Passthrough: do not call respondWith. */

  var request = event.request;

  if (decision.strategy === 'tile-cache-first') {
    /* Round 101: fresh cached tile wins with zero network; a miss
     * or expired entry fetches with a bounded budget so a stalled
     * SW fetch fails into the page's <img> retry discipline instead
     * of holding the tile past its 6 s timeout. Any cache-layer
     * failure degrades to a plain network fetch. */
    event.respondWith(
      caches
        .match(decision.cacheKey, { cacheName: CACHE_TILES })
        .then(function (cached) {
          if (cached) {
            var at = cachedAtMs(cached);
            if (at !== null && Date.now() - at < SW_TILE_TTL_MS) {
              return cached;
            }
          }
          var controller =
            typeof AbortController !== 'undefined'
              ? new AbortController()
              : null;
          var timer = controller
            ? setTimeout(function () {
                controller.abort();
              }, SW_TILE_FETCH_TIMEOUT_MS)
            : null;
          return fetch(
            request,
            controller ? { signal: controller.signal } : undefined
          )
            .then(function (response) {
              if (timer) clearTimeout(timer);
              event.waitUntil(
                storeTileIfCacheable(decision.cacheKey, response)
              );
              return response;
            })
            .catch(function (err) {
              if (timer) clearTimeout(timer);
              /* Expired cached tile beats a failed network: the
               * mosaic tile is still the honest paint. */
              if (cached) return cached;
              throw err;
            });
        })
        .catch(function () {
          return fetch(request);
        })
    );
    return;
  }

  if (decision.strategy === 'cache-first') {
    event.respondWith(
      caches
        .match(request, { cacheName: decision.cacheName })
        .then(function (cached) {
          if (cached) return cached;
          return fetchAssetWithRetry(request).then(function (response) {
            if (isCacheable(response)) {
              event.waitUntil(
                putInCache(decision.cacheName, request, response.clone()).then(
                  function () {
                    return pruneStaticCache(request.url);
                  }
                )
              );
            }
            return response;
          });
        })
        .catch(function () {
          /* Cache layer failed: fall back to the network, exactly as
           * if no service worker existed. */
          return fetch(request);
        })
    );
    return;
  }

  if (decision.strategy === 'stale-while-revalidate') {
    event.respondWith(
      caches
        .match(request, { cacheName: decision.cacheName })
        .then(function (cached) {
          /* Round 97: a fresh-enough cached Cesium asset is served
           * WITHOUT a background re-fetch (was: every visit). An
           * unstamped/old entry revalidates exactly as before. */
          if (cached) {
            var at = cachedAtMs(cached);
            if (
              at !== null &&
              Date.now() - at < SW_CESIUM_REVALIDATE_AFTER_MS
            ) {
              return cached;
            }
          }
          var network = fetch(request)
            .then(function (response) {
              if (isCacheable(response)) {
                return putInCache(
                  decision.cacheName,
                  request,
                  stampedCopy(response.clone())
                ).then(function () {
                  return response;
                });
              }
              return response;
            })
            .catch(function (err) {
              if (cached) return cached;
              throw err;
            });
          if (cached) {
            event.waitUntil(network.catch(function () {}));
            return cached;
          }
          return network;
        })
        .catch(function () {
          return fetch(request);
        })
    );
    return;
  }

  /* network-first: navigation shell + baked live data. The cached
   * copy is served ONLY when the network fetch rejects (offline);
   * an HTTP error status from the server is returned as-is, never
   * masked by a stale cache entry.
   * Round 79: fetch with cache:'no-cache' so the HTTP cache
   * (GitHub Pages max-age=600) can never hand back a pre-deploy
   * shell referencing deleted chunk hashes — revalidation returns
   * 304 when unchanged and the new shell right after a deploy.
   * Mirrors SW_NETWORK_FIRST_FETCH_CACHE in round72Sw.ts. */
  var shellKey = decision.shell
    ? new URL('index.html', self.registration.scope).href
    : request.url;
  event.respondWith(
    fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then(function (response) {
        if (isCacheable(response)) {
          event.waitUntil(
            putInCache(decision.cacheName, shellKey, response.clone())
          );
        }
        return response;
      })
      .catch(function (networkError) {
        return caches
          .match(shellKey, { cacheName: decision.cacheName })
          .then(function (cached) {
            if (cached) return cached;
            throw networkError;
          });
      })
  );
});
