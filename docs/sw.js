/**
 * MathPad service worker — makes the app installable and usable offline, always
 * the latest version on a good connection, and opens within about
 * NETWORK_TIMEOUT on a poor one. From the pwa skill's template (the names
 * APP_SHELL / CACHE_VERSION / SLOW_MODE are kept so its test can run on this
 * file). Same-origin GETs only: Google (sign-in, Drive) goes straight to the
 * network and degrades gracefully offline. The solve worker (js/solve-worker.js)
 * and the scripts it importScripts come through here too, like the page's.
 */

// Bump CACHE_VERSION when APP_SHELL changes (files added, renamed or removed).
// Changed files don't need it: they're fetched from the network first.
const CACHE_VERSION = 'mathpad-v2';
// How long a request waits for the network before using the cached copy. The
// download carries on, so the next visit gets it.
const NETWORK_TIMEOUT = 3000;
// After a request times out, everything but pages comes straight from the cache
// for this long: the connection is poor, and the page's scripts (and the solve
// worker's) would otherwise each wait in turn.
const SLOW_MODE = 30000;
// The page to open for any navigation that has no cached copy of its own
const FALLBACK_PAGE = './';
// Large files that rarely change, served from the cache first (none here)
const CACHE_FIRST = [];

// Everything the app needs to start offline, relative to this file. Add new
// js/css files here (a missing file fails the install: keep the list right).
const APP_SHELL = [
    './',
    './index.html',
    './help.html',
    './manifest.json',
    './MathPad.png',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/icon-maskable-192.png',
    './icons/icon-maskable-512.png',
    './icons/apple-touch-icon.png',
    './css/style.css',
    './js/theme.js',
    './js/parser.js',
    './js/line-parser.js',
    './js/evaluator.js',
    './js/solver.js',
    './js/variables.js',
    './js/storage.js',
    './js/drive.js',
    './js/editor.js',
    './js/variables-panel.js',
    './js/solve-engine.js',
    './js/solve-runner.js',
    './js/solve-worker.js',
    './js/ui.js',
    './js/app.js',
];

// Until when to skip the network wait (see SLOW_MODE). (The browser may stop an
// idle worker, which resets this: it just starts trying the network again.)
let slowUntil = 0;

self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_VERSION);
        // Straight from the server ('reload'), not the browser's HTTP cache:
        // installed within 10 minutes of a visit, it could otherwise precache
        // the old copies GitHub Pages lets the browser keep (max-age=600), and
        // the first offline launch would run them.
        await cache.addAll(APP_SHELL.map((url) => new Request(url, { cache: 'reload' })));
        await self.skipWaiting(); // (take over from an older version without waiting for tabs to close)
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key)));
        await self.clients.claim(); // (control pages already open)
    })());
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    // Only this site's GETs; anything else goes to the browser as usual
    if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
    event.respondWith(respond(event).then(checkEachTime));
});

// Every response goes to the page marked 'no-cache'. Otherwise the browser keeps
// the server's max-age (10 minutes on GitHub Pages) and, within a tab, reuses
// its in-memory copy of a script or style without asking this worker at all:
// after a deploy a reload would run the new page with the old scripts. (Not
// redirects: they can't be rebuilt, and the browser follows them anyway.)
function checkEachTime(response) {
    if (response.type === 'opaqueredirect' || response.status !== 200) return response;
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'no-cache');
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function respond(event) {
    const { request } = event;
    const page = request.mode === 'navigate';
    // Pages are saved without their query string: one copy each, always the
    // latest (with it, ?a and ?b would be separate copies, and a lookup
    // ignoring the query could find an older page than the scripts beside it)
    const key = page ? request.url.split('?')[0] : request;
    const cache = await caches.open(CACHE_VERSION);
    // Always ask the network, and save what comes back, even after the cached
    // copy has been used. 'no-cache' makes the browser check with the server
    // instead of reusing its own HTTP copy for up to max-age; an unchanged file
    // costs only a "not modified" answer.
    const network = fetch(request, { cache: 'no-cache' }).then((response) => {
        if (response.status === 200) event.waitUntil(cache.put(key, response.clone()));
        return response;
    });
    event.waitUntil(network.catch(() => {}));
    // (A page without a copy of its own falls back to the app's page)
    const cached = (await cache.match(key)) || (page ? await cache.match(FALLBACK_PAGE) : undefined);
    if (!cached) return network; // (nothing to fall back to: first visit, or a new file)

    // Cache first: everything but pages while the connection is poor. (Pages
    // always try the network: they decide whether the connection is poor, so a
    // page and the files it loads come from the same version.)
    if (!page && (Date.now() < slowUntil || CACHE_FIRST.some((pattern) => pattern.test(request.url)))) return cached;

    // Network first, the cached copy when offline or after NETWORK_TIMEOUT
    let timer;
    const late = new Promise((resolve) => {
        timer = setTimeout(() => {
            slowUntil = Date.now() + SLOW_MODE;
            resolve(cached);
        }, NETWORK_TIMEOUT);
    });
    const answer = network.then((response) => {
        if (page) slowUntil = 0; // (a page in time: the connection is fine again)
        return response;
    }, () => cached); // (offline: fails at once, no wait)
    return Promise.race([answer.finally(() => clearTimeout(timer)), late]);
}
