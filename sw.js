// Offline support. Loads the newest version when there's signal (waits at most 3 s),
// otherwise opens the saved copy. A new version reloads open windows automatically.
const V = "pblog-app-v7";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-180.png", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(V)
    .then(c => c.addAll(SHELL.map(u => new Request(u, {cache: "reload"}))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== V).map(k => caches.delete(k))))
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
    const timeout = new Promise(r => setTimeout(r, 3000));
    e.respondWith(Promise.race([net.catch(() => null), timeout]).then(res =>
      (res && res.ok) ? res : caches.match("./index.html").then(hit => hit || net)
    ).catch(() => new Response("Offline. Open the app again when you have signal.", {headers: {"Content-Type": "text/plain"}})));
    return;
  }
  e.respondWith(caches.match(req).then(hit => hit || fresh(req.url)));
});
