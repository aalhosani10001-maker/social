// Minimal service worker: lets راصد install as an app. Always uses the network (data stays fresh).
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
