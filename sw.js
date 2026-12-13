// Offline support. Opens instantly from the cached copy (no waiting on a weak gym signal)
// and fetches any update in the background for next launch.
const V = "pblog-app-v5";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-180.png", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== V).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function refresh(req, key) {
  return fetch(req).then(res => {
    if (res && res.ok && !res.redirected) {
      const copy = res.clone();
      caches.open(V).then(c => c.put(key || req, copy));
    }
    return res;
  });
}

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    e.respondWith(caches.match("./index.html").then(hit => {
      const net = refresh(req, "./index.html");
      if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
      return net.catch(() => new Response("Offline. Open the app again when you have signal.", {headers: {"Content-Type": "text/plain"}}));
    }));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || refresh(req)));
});
