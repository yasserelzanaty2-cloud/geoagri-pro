/* GeoAgri Pro — Round 127 kill-switch service worker.
 *
 * Published at legacy SW filenames (service-worker.js /
 * serviceWorker.js) so that a foreign SW registered under one of
 * these URLs on a visitor device is replaced by the browser update
 * check: this worker activates immediately, purges foreign _next
 * caches under its scope, unregisters itself, and navigates open
 * clients to the live app. The real GeoAgri SW is sw.js; nothing
 * registers this file.
 */
'use strict';
self.addEventListener('install', function () {
  self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  var scopePath = new URL(self.registration.scope).pathname;
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names.map(function (name) {
            if (name.indexOf('geoagri-') === 0) return null;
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
      .catch(function () {})
      .then(function () {
        return self.registration.unregister();
      })
      .then(function () {
        return self.clients.matchAll({ type: 'window' });
      })
      .then(function (clients) {
        clients.forEach(function (client) {
          try {
            var url = new URL(client.url);
            url.searchParams.set('geoagri-recover', String(Date.now()));
            client.navigate(url.toString());
          } catch (e) {}
        });
      })
      .catch(function () {})
  );
});
