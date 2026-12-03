#!/usr/bin/env node
/**
 * PWA tests: the real app and its service worker (docs/sw.js) in headless
 * Chromium, served the way GitHub Pages serves it (Cache-Control: max-age=600,
 * an ETag, 304 "not modified" answers) — a no-store test server would hide
 * every caching problem. docs/ is copied to a temp folder, so the "deploys"
 * below change the copy, never the repo.
 *
 * Checks: the manifest has no errors and Chrome would offer install; the page
 * is controlled after a reload; a deploy (a changed page and script) shows on
 * the very next load by navigating, reloading and in a new tab; unchanged
 * files are answered 304; offline (server down) the app opens from the cache
 * and solves in its Web Worker (js/solve-worker.js and its importScripts come
 * from the cache too).
 *
 * The worker's timeout / slow mode are covered by the pwa skill's own test,
 * whose names (APP_SHELL, CACHE_VERSION, SLOW_MODE) sw.js keeps.
 *
 * Usage: node tests/run-pwa-tests.js [-v]
 *   CHROME=/path/to/chromium   to pick the browser (default: first found on PATH)
 * Prints SKIP and exits 0 when no browser is found.
 */
const { spawn, spawnSync, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

if (typeof WebSocket === 'undefined') {
    const r = spawnSync(process.execPath, ['--experimental-websocket', '--no-warnings', __filename, ...process.argv.slice(2)], { stdio: 'inherit' });
    process.exit(r.status ?? 1);
}

const VERBOSE = process.argv.includes('-v');
const DOCS = path.join(__dirname, '..', 'docs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function findChrome() {
    if (process.env.CHROME) return process.env.CHROME;
    for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome']) {
        try { return execFileSync('which', [name], { encoding: 'utf8' }).trim(); } catch { /* next */ }
    }
    for (const p of ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                     '/Applications/Chromium.app/Contents/MacOS/Chromium']) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

// ---------------------------------------------------------------- server
// Serves `root` like GitHub Pages: max-age=600 + ETag, 304 when current.
// mode 'down': every connection is dropped at once (offline).
let mode = 'normal';
const answers = [];   // [status, path] per answered request
function startServer(root) {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
                    '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
    const server = http.createServer((req, res) => {
        if (mode === 'down') { req.socket.destroy(); return; }
        let p = decodeURIComponent(req.url.split('?')[0]);
        if (p.endsWith('/')) p += 'index.html';
        const file = path.join(root, path.normalize(p));
        if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            answers.push([404, p]); res.writeHead(404); res.end(); return;
        }
        const body = fs.readFileSync(file);
        const etag = `"${crypto.createHash('sha1').update(body).digest('hex')}"`;
        const headers = { 'Cache-Control': 'max-age=600', ETag: etag };
        if (req.headers['if-none-match'] === etag) { answers.push([304, p]); res.writeHead(304, headers); res.end(); return; }
        answers.push([200, p]);
        res.writeHead(200, { ...headers, 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
        res.end(body);
    });
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// ---------------------------------------------------------------- CDP client
class Page {
    constructor(ws) {
        this.ws = ws; this.id = 0; this.pending = new Map();
        ws.onmessage = m => {
            const d = JSON.parse(m.data);
            const p = this.pending.get(d.id);
            if (p) { this.pending.delete(d.id); d.error ? p.reject(new Error(d.error.message)) : p.resolve(d.result); }
        };
    }
    send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++this.id;
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }
    async eval(expr) {
        const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
    }
}
async function connect(devPort, targetId) {
    const tabs = await (await fetch(`http://127.0.0.1:${devPort}/json`)).json();
    const tab = tabs.find(t => targetId ? t.id === targetId : t.type === 'page');
    const ws = new WebSocket(tab.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const page = new Page(ws);
    await page.send('Page.enable');
    return page;
}

// ---------------------------------------------------------------- harness
const results = [];
function ok(desc, pass, detail = '') {
    results.push({ desc, pass, detail });
    if (VERBOSE || !pass) console.log(`${pass ? 'PASS' : 'FAIL'}: ${desc}${detail ? ' — ' + detail : ''}`);
}
async function waitFor(page, expr, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        try { if (await page.eval(expr)) return true; } catch { /* page navigating */ }
        await sleep(100);
    }
    return false;
}
// Navigations aren't awaited without a limit: with a broken worker they never
// finish, and the test would hang instead of failing
const withLimit = (p, ms = 10000) => Promise.race([p, sleep(ms)]);
const LOADED = `typeof UIState !== 'undefined' && !!document.querySelector('.record-item')`;
// What this load is running: the page's and the script's deploy marks
const VERSION = `JSON.stringify({ page: document.querySelector('meta[name=deploy]')?.content || 'v1', script: window.__deploy || 'v1', fresh: !window.__before })`;

async function load(page, how, url) {
    await page.eval('window.__before = true').catch(() => {});
    if (how === 'reload') await withLimit(page.send('Page.reload', { ignoreCache: false }));
    else await withLimit(page.send('Page.navigate', { url }));
    return waitFor(page, `!window.__before && ${LOADED}`, 12000);
}

// A deploy: a changed page and a changed script, together
function deploy(root, v) {
    const index = path.join(root, 'index.html');
    fs.writeFileSync(index, fs.readFileSync(index, 'utf8')
        .replace(/<meta name="deploy"[^>]*>\n?/, '')
        .replace('<head>', `<head>\n<meta name="deploy" content="${v}">`));
    const ui = path.join(root, 'js', 'ui.js');
    fs.writeFileSync(ui, fs.readFileSync(ui, 'utf8').replace(/\nwindow\.__deploy = .*\n$/, '\n') + `\nwindow.__deploy = '${v}';\n`);
}

// ---------------------------------------------------------------- main
(async () => {
    const chrome = findChrome();
    if (!chrome) { console.log('SKIP: no Chromium/Chrome found (set CHROME=/path/to/browser)'); return; }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mathpad-pwa-site-'));
    fs.cpSync(DOCS, root, { recursive: true });
    const server = await startServer(root);
    const base = `http://127.0.0.1:${server.address().port}/`;
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mathpad-pwa-'));
    const proc = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
        '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1280,1000', 'about:blank'],
        { stdio: 'ignore' });
    const cleanup = () => {
        try { proc.kill('SIGKILL'); } catch { /* gone */ }
        server.close(); server.closeAllConnections?.();
        for (const d of [profile, root]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
    };

    let exitCode = 1;
    try {
        const portFile = path.join(profile, 'DevToolsActivePort');
        let devPort;
        for (let i = 0; i < 100 && !devPort; i++) {
            if (fs.existsSync(portFile)) devPort = fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
            if (!devPort) await sleep(100);
        }
        if (!devPort) throw new Error('Chromium did not start (no DevToolsActivePort)');
        const page = await connect(devPort);

        // First visit: installs the worker; a reload is controlled by it
        ok('app loads', await load(page, 'navigate', base));
        ok('service worker active', await waitFor(page, `navigator.serviceWorker.getRegistration().then(r => !!r?.active)`, 15000));
        ok('controlled after a reload', await load(page, 'reload') && await page.eval('!!navigator.serviceWorker.controller'));

        // Manifest and installability
        const manifest = await page.send('Page.getAppManifest');
        ok('manifest has no errors', manifest.errors.length === 0, JSON.stringify(manifest.errors));
        const inst = await page.send('Page.getInstallabilityErrors');
        ok('installable (no installability errors)', inst.installabilityErrors.length === 0, JSON.stringify(inst.installabilityErrors));

        // A deploy shows on the very next load, each way a user loads
        let v = 1;
        for (const how of ['navigate', 'reload', 'new tab']) {
            deploy(root, `v${++v}`);
            answers.length = 0;
            let p = page, loaded, targetId;
            if (how === 'new tab') {
                ({ targetId } = await page.send('Target.createTarget', { url: 'about:blank' }));
                p = await connect(devPort, targetId);
                loaded = await load(p, 'navigate', base);
            } else {
                loaded = await load(p, how, base);
            }
            const got = loaded ? JSON.parse(await p.eval(VERSION)) : null;
            ok(`deploy, ${how}: new page and new script`, !!got && got.page === `v${v}` && got.script === `v${v}`, JSON.stringify(got));
            if (how === 'navigate') {
                const unchanged = answers.filter(([, f]) => f === '/css/style.css' || f === '/js/parser.js');
                ok('unchanged files checked with the server: 304', unchanged.length > 0 && unchanged.every(([s]) => s === 304), JSON.stringify(unchanged));
            }
            if (targetId) await page.send('Target.closeTarget', { targetId });
        }

        // Offline: the server drops every connection. A URL this tab hasn't
        // loaded, so the browser's own caches can't answer for the worker.
        mode = 'down';
        const started = Date.now();
        const offline = await load(page, 'navigate', base + '?offline=1');
        ok('offline: the app opens from the cache, at once', offline && Date.now() - started < 5000, `${Date.now() - started} ms`);
        const got = offline ? JSON.parse(await page.eval(VERSION)) : null;
        ok('offline: the latest deploy, page and script', !!got && got.page === `v${v}` && got.script === `v${v}`, JSON.stringify(got));
        ok('offline: the solve worker loads (its scripts from the cache)', await waitFor(page, 'solveRunner.async', 8000));
        await page.eval(`(() => { const ta = [...document.querySelectorAll('textarea.editor-textarea')].find(t => t.offsetParent);
            ta.focus(); ta.value = 'b = a*3\\n\\na: 2\\nb->'; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.blur();
            document.getElementById('btn-solve').click(); })()`);
        ok('offline: solves in the worker', await waitFor(page, `/b-> 6/.test([...document.querySelectorAll('textarea.editor-textarea')].find(t => t.offsetParent).value) && solveRunner.async`));
        mode = 'normal';

        const failed = results.filter(r => !r.pass).length;
        console.log(`\n${results.length - failed} passed, ${failed} failed`);
        exitCode = failed ? 1 : 0;
    } catch (e) {
        console.error('ERROR:', e.stack || e.message);
    } finally {
        cleanup();
        process.exit(exitCode);
    }
})();
