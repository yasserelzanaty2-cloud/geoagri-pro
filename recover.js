/* GeoAgri Pro — Round 127 pre-bundle foreign-SW recovery.
 *
 * Device evidence 2026-12-17: ChunkLoadError for
 * _next/static/chunks/935-*.js — a webpack/Next shell served from a
 * foreign service worker/cache on the device, while the live build
 * is Vite and has no _next at all. This classic script runs before
 * the module bundle (CSP forbids inline scripts): if a foreign SW
 * registration controls this app scope, or a cache holds _next
 * entries under this scope, unregister/delete them and reload once
 * (sessionStorage-guarded) so the device deterministically reaches
 * the current build. No-op on a clean device; never touches
 * localStorage, farms, chats or auth state.
 */
(function () {
  'use strict';
  var GUARD_KEY = 'geoagri-foreign-sw-recovered-at';
  var MIN_INTERVAL_MS = 60000;
  try {
    if (!('serviceWorker' in navigator) && !('caches' in window)) return;
    var last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
    if (last && Date.now() - last < MIN_INTERVAL_MS) return;
  } catch (e) {
    return; /* No guard storage => never risk a reload loop. */
  }
  var scopePath = location.pathname.replace(/[^/]*$/, '');
  function isOurs(scriptUrl) {
    try {
      return new URL(scriptUrl).pathname === scopePath + 'sw.js';
    } catch (e) {
      return false;
    }
  }
  function foreignRegistrations() {
    if (!('serviceWorker' in navigator)) return Promise.resolve([]);
    return navigator.serviceWorker
      .getRegistrations()
      .then(function (regs) {
        return regs.filter(function (reg) {
          var scope;
          try {
            scope = new URL(reg.scope).pathname;
          } catch (e) {
            return false;
          }
          if (scope !== scopePath) return false;
          var worker = reg.active || reg.waiting || reg.installing;
          return worker && !isOurs(worker.scriptURL);
        });
      })
      .catch(function () {
        return [];
      });
  }
  function foreignCaches() {
    if (!('caches' in window)) return Promise.resolve([]);
    return caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names
            .filter(function (name) {
              return name.indexOf('geoagri-') !== 0;
            })
            .map(function (name) {
              return caches
                .open(name)
                .then(function (cache) {
                  return cache.keys();
                })
                .then(function (requests) {
                  var foreign = requests.some(function (req) {
                    return req.url.indexOf(scopePath + '_next/') !== -1;
                  });
                  return foreign ? name : null;
                })
                .catch(function () {
                  return null;
                });
            })
        ).then(function (found) {
          return found.filter(Boolean);
        });
      })
      .catch(function () {
        return [];
      });
  }
  Promise.all([foreignRegistrations(), foreignCaches()]).then(function (parts) {
    var regs = parts[0];
    var cacheNames = parts[1];
    if (!regs.length && !cacheNames.length) return;
    try {
      sessionStorage.setItem(GUARD_KEY, String(Date.now()));
    } catch (e) {
      return;
    }
    Promise.all(
      regs
        .map(function (reg) {
          return reg.unregister().catch(function () {});
        })
        .concat(
          cacheNames.map(function (name) {
            return caches.delete(name).catch(function () {});
          })
        )
    ).then(function () {
      var url = new URL(location.href);
      url.searchParams.set('geoagri-recover', String(Date.now()));
      location.replace(url.toString());
    });
  });
})();
