// Offline support. Always opens instantly from the saved copy and refreshes it in the
// background. A new version (new sw.js) installs quietly and the page reloads once onto it.
const V = "pblog-app-v12";
const META = "pblog-meta"; // rest-timer label for alerts, kept across versions
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-180.png", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(V)
    .then(c => c.addAll(SHELL.map(u => new Request(u, {cache: "reload"}))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== V && k !== META).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function fresh(url, key) {
  return fetch(url, {cache: "no-cache"}).then(res => {
    if (res && res.ok && !res.redirected) {
      const copy = res.clone();
      caches.open(V).then(c => c.put(key || url, copy));
    }
    return res;
  });
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    const net = fresh(req.url, "./index.html");
    e.waitUntil(net.catch(() => {}));
    e.respondWith(caches.match("./index.html").then(hit => hit || net)
      .catch(() => new Response("Offline. Open the app again when you have signal.", {headers: {"Content-Type": "text/plain"}})));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fresh(req.url)));
});

// Rest timer alert. The server sends only {t, end}; the label comes from this phone.
self.addEventListener("push", e => {
  e.waitUntil(caches.open(META).then(c => c.match("rest-label")).then(r => r ? r.json() : {}).catch(() => ({}))
    .then(m => self.registration.showNotification("Rest over · time to lift", {
      body: (m && m.label) || "Your next set is up.", tag: "rest", renotify: true,
      icon: "icon-192.png", badge: "icon-192.png", vibrate: [200, 100, 200]
    })));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type: "window", includeUncontrolled: true}).then(list => {
    for (const c of list) if ("focus" in c) return c.focus();
    return self.clients.openWindow("./");
  }));
});
