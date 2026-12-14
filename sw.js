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
 *  - Cross-origin (tiles/weather/satellite/Firebase/AI/fonts),
 *    non-GET and Range requests: passthrough — respondWith is never
 *    called, nothing is stored or replayed. Live data stays live.
 *  - No precache, no skipWaiting: a new SW waits for tabs to close;
 *    the old SW + network-first navigation still delivers the newest
 *    bundle to open tabs, and activation-time purging can never
 *    delete chunks an open old tab might still lazy-load.
 *  - Every handler is failure-contained: a cache error degrades to a
 *    plain network fetch, never to a broken page.
 */
'use strict';

var SW_VERSION = 'r97-v1';
/* Round 97 mirrors of round72Sw.ts constants (pinned by tests). */
var SW_STATIC_MAX_ENTRIES = 80;
var SW_CESIUM_REVALIDATE_AFTER_MS = 24 * 60 * 60 * 1000;
var SW_CACHED_AT_HEADER = 'x-geoagri-cached-at';
var SW_CACHE_PREFIX = 'geoagri-';
var CACHE_STATIC = SW_CACHE_PREFIX + 'static-' + SW_VERSION;
var CACHE_SHELL = SW_CACHE_PREFIX + 'shell-' + SW_VERSION;
var CACHE_CESIUM = SW_CACHE_PREFIX + 'cesium-' + SW_VERSION;
var CURRENT_CACHES = [CACHE_STATIC, CACHE_SHELL, CACHE_CESIUM];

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
  if (url.origin !== self.location.origin) return null;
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
  if (rel === 'data/live/index.json') {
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

self.addEventListener('install', function () {
  /* No precache (the asset list is only known from index.html, and a
   * precached shell is exactly the stale-bundle trap), and NO
   * skipWaiting: this version activates once existing tabs close. */
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) {
              return (
                name.indexOf(SW_CACHE_PREFIX) === 0 &&
                CURRENT_CACHES.indexOf(name) === -1
              );
            })
            .map(function (name) {
              return caches.delete(name);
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

self.addEventListener('fetch', function (event) {
  var decision;
  try {
    decision = classify(event.request);
  } catch (e) {
    return; /* Classification failure = plain browser fetch. */
  }
  if (!decision) return; /* Passthrough: do not call respondWith. */

  var request = event.request;

  if (decision.strategy === 'cache-first') {
    event.respondWith(
      caches
        .match(request, { cacheName: decision.cacheName })
        .then(function (cached) {
          if (cached) return cached;
          return fetch(request).then(function (response) {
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
