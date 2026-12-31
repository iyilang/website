// Layout tests for the kit, measured in a headless Chrome.
//
// A stylesheet can parse, pass every check that reads its text, and still draw
// a row wider than the column it sits in. Two rows shipped that way: the
// footer's link grid asked for 328px of a 280px column, and the sub-row's
// links, which could not wrap, ran under the search field whenever the lead was
// wider than its third of the page. Neither shows in a diff, and both show at
// once at the right width. So these tests put the kit's real partials in a
// page, set the viewport to each width, and measure what the browser laid out.
//
// There is no dependency: Chrome is driven over the DevTools protocol on a pipe
// by the node that runs the tests. It is looked for in CHROME_BIN, in
// Playwright's headless shell and on PATH. A machine with none skips these tests
// and says so. CI fails instead, because a test that skips where it runs is not
// a test. `chrome.test.mjs` imports this file, which is how the existing
// `postbuild` command runs it.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, extname, join, normalize, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const kit = join(root, 'chrome');
const dist = join(root, 'dist');
const built = existsSync(join(dist, 'index.html'));

/* ------------------------------------------------------------------------ */
/* Finding a browser                                                         */
/* ------------------------------------------------------------------------ */

function findChrome() {
  const executable = (file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const found = [];
  if (process.env.CHROME_BIN) found.push(process.env.CHROME_BIN);
  for (const cache of [join(homedir(), 'Library', 'Caches', 'ms-playwright'), join(homedir(), '.cache', 'ms-playwright')]) {
    if (!existsSync(cache)) continue;
    for (const entry of readdirSync(cache).filter((name) => name.startsWith('chromium_headless_shell-')).sort().reverse()) {
      for (const sub of readdirSync(join(cache, entry))) found.push(join(cache, entry, sub, 'chrome-headless-shell'));
    }
  }
  for (const name of ['chrome-headless-shell', 'google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']) {
    for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) found.push(join(dir, name));
  }
  return found.find(executable) ?? null;
}

/* ------------------------------------------------------------------------ */
/* A DevTools client over a pipe, with just what these tests use             */
/* ------------------------------------------------------------------------ */

class Browser {
  static async launch(binary) {
    const profile = mkdtempSync(join(tmpdir(), 'iyi-chrome-layout-'));
    const child = spawn(
      binary,
      [
        '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars',
        '--force-device-scale-factor=1', '--font-render-hinting=none', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-background-networking', '--disable-breakpad', `--user-data-dir=${profile}`,
        '--remote-debugging-pipe', 'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] },
    );
    const browser = new Browser(child, profile);
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('exit', (code, signal) => browser.died(`${binary} exited (${signal ?? code}) ${stderr.trim()}`));
    child.on('error', (error) => browser.died(`${binary}: ${error.message}`));
    try {
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      browser.session = sessionId;
      await browser.page('Page.enable');
      await browser.page('Network.enable');
      // The built pages carry an analytics tag. A layout test has no business fetching it.
      await browser.page('Network.setBlockedURLs', { urls: ['*googletagmanager.com*', '*google-analytics.com*'] });
    } catch (error) {
      await browser.close();
      throw error;
    }
    return browser;
  }

  constructor(child, profile) {
    this.child = child;
    this.profile = profile;
    this.next = 1;
    this.pending = new Map();
    this.waiting = [];
    this.dead = null;
    let buffered = Buffer.alloc(0);
    for (const pipe of [child.stdio[3], child.stdio[4]]) pipe.on('error', () => {});
    child.stdio[4].on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let end = buffered.indexOf(0); end >= 0; end = buffered.indexOf(0)) {
        const message = JSON.parse(buffered.subarray(0, end).toString('utf8'));
        buffered = buffered.subarray(end + 1);
        this.receive(message);
      }
    });
  }

  died(reason) {
    if (this.dead) return;
    this.dead = reason;
    for (const { reject } of this.pending.values()) reject(new Error(reason));
    this.pending.clear();
  }

  receive(message) {
    if (message.id !== undefined) {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
      else call.resolve(message.result);
      return;
    }
    this.waiting = this.waiting.filter((wait) => {
      if (wait.method !== message.method) return true;
      wait.resolve(message.params);
      return false;
    });
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.dead) return Promise.reject(new Error(this.dead));
    const id = this.next++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer in 30s`));
      }, 30000);
      this.pending.set(id, {
        method,
        resolve: (result) => (clearTimeout(timer), resolvePromise(result)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  page(method, params) {
    return this.send(method, params, this.session);
  }

  once(method) {
    return new Promise((resolvePromise) => this.waiting.push({ method, resolve: resolvePromise }));
  }

  async goto(url) {
    const loaded = this.once('Page.loadEventFired');
    await this.page('Page.navigate', { url });
    await loaded;
    await this.evaluate('document.fonts.ready.then(() => true)');
  }

  async size(width, height) {
    await this.page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }

  width(width) {
    return this.size(width, 900);
  }

  /** The system's colour scheme, as `prefers-color-scheme` reports it; `null` hands it back. */
  async scheme(value) {
    await this.page('Emulation.setEmulatedMedia', { features: value ? [{ name: 'prefers-color-scheme', value }] : [] });
  }

  /** A real press of the mouse at the middle of what `selector` finds, so a control that is covered cannot be pressed. */
  async click(selector) {
    const at = await this.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await this.page('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await this.page('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', clickCount: 1 });
    await this.page('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', clickCount: 1 });
    await this.frame();
  }

  /** One turn of the wheel over a point, as a trackpad or a mouse sends it. */
  async wheel(x, y, deltaY) {
    await this.page('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
  }

  /** A key going down and up on whatever has focus. Only the keys these tests press. */
  async press(key) {
    const code = { Tab: 9, Escape: 27 }[key];
    assert.ok(code, `no key code for ${key}`);
    await this.page('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code });
    await this.page('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
    await this.frame();
  }

  /** Let the page lay out and paint what the last input changed. */
  frame() {
    return this.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  }

  /** Wait until `read()` has said the same thing twice running, for a scroll that glides rather than jumps. */
  async settled(read) {
    let last = JSON.stringify(await read());
    for (let tries = 0; tries < 60; tries++) {
      await new Promise((done) => setTimeout(done, 50));
      const now = JSON.stringify(await read());
      if (now === last) return JSON.parse(now);
      last = now;
    }
    throw new Error(`never settled: ${last}`);
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }

  /** Measure the page as it is now. The viewport is read back, so a width that did not take fails loudly. */
  measure() {
    return this.evaluate(`(${probe})()`);
  }

  async close() {
    let timer;
    try {
      if (!this.dead) await Promise.race([this.send('Browser.close'), new Promise((done) => (timer = setTimeout(done, 2000)))]);
    } catch {}
    clearTimeout(timer);
    const exited = new Promise((done) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return done();
      this.child.once('exit', done);
      // A spawn that failed never exits.
      this.child.once('error', done);
    });
    this.child.kill('SIGKILL');
    await exited;
    this.child.stdio[3].destroy();
    this.child.stdio[4].destroy();
    // Chrome's helper processes can outlive it by a moment and write into the
    // profile as it is deleted. A leftover temp directory is not a layout
    // finding, and a throw here would skip the rest of the teardown.
    try {
      rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn(`left ${this.profile} behind: ${error.message}`);
    }
  }
}

/* ------------------------------------------------------------------------ */
/* What is read out of a page, run inside it                                 */
/* ------------------------------------------------------------------------ */

function probe() {
  const rect = (el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  };
  const root = document.documentElement;
  const out = {
    width: innerWidth,
    clientWidth: root.clientWidth,
    overflow: root.scrollWidth - root.clientWidth,
    faces: [...document.fonts].filter((face) => face.status === 'loaded').map((face) => face.family),
    footer: null,
    subbar: null,
    menu: null,
  };
  const colophon = document.querySelector('.iyi-colophon-inner');
  if (colophon) {
    const box = colophon.getBoundingClientRect();
    const style = getComputedStyle(colophon);
    const links = colophon.querySelector('.iyi-colophon-links');
    out.footer = {
      column: { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) },
      links: rect(links),
      lists: [...links.querySelectorAll('ul')].map(rect),
      anchors: [...links.querySelectorAll('a')].map(rect),
      reach: Math.max(...[...document.querySelectorAll('.iyi-colophon *')].map((el) => el.getBoundingClientRect().right)),
    };
  }
  const bar = document.querySelector('.iyi-subbar-inner');
  if (bar) {
    const lead = bar.querySelector('.iyi-subbar-lead');
    const search = bar.querySelector('.iyi-search');
    const end = bar.querySelector('.iyi-subbar-end');
    const named = (el) => ({ text: el.textContent.trim(), ...rect(el) });
    out.subbar = {
      bar: rect(bar),
      reach: Math.max(...[...bar.querySelectorAll('*')].map((el) => el.getBoundingClientRect().right)),
      lead: rect(lead),
      leadSpill: lead.scrollWidth - lead.clientWidth,
      search: search ? rect(search) : null,
      end: end && end.children.length > 0 ? rect(end) : null,
      endSpill: end ? end.scrollWidth - end.clientWidth : 0,
      links: [...lead.querySelectorAll('a')].map(named),
      actions: end ? [...end.children].map(named) : [],
    };
  }
  const header = document.querySelector('.iyi-masthead');
  if (header) {
    const nav = header.querySelector('.iyi-nav');
    const toggle = header.querySelector('.iyi-menu-toggle');
    const style = getComputedStyle(nav);
    out.menu = {
      viewport: { width: innerWidth, height: innerHeight },
      scrollY,
      expanded: toggle.getAttribute('aria-expanded'),
      open: header.dataset.open ?? null,
      header: rect(header),
      wordmark: rect(header.querySelector('.iyi-wordmark')),
      scheme: rect(header.querySelector('.iyi-scheme-toggle')),
      toggle: rect(toggle),
      toggleShown: getComputedStyle(toggle).display !== 'none',
      nav: rect(nav),
      navShown: style.display !== 'none',
      overflowY: style.overflowY,
      maxHeight: style.maxHeight,
      overscroll: style.overscrollBehaviorY,
      scrollHeight: nav.scrollHeight,
      clientHeight: nav.clientHeight,
      scrollWidth: nav.scrollWidth,
      clientWidth: nav.clientWidth,
      links: [...nav.querySelectorAll('a')].map((a) => ({ text: a.textContent.trim(), ...rect(a) })),
    };
  }
  return out;
}

/** Scroll the open panel, and only the panel, until each link has had its turn at the bottom of it, and say where each ended up. */
function reach() {
  const nav = document.querySelector('.iyi-nav');
  const seen = [];
  for (const link of nav.querySelectorAll('a')) {
    nav.scrollTop = 0;
    const panel = nav.getBoundingClientRect();
    const before = link.getBoundingClientRect();
    if (before.bottom > panel.bottom) nav.scrollTop = before.bottom - panel.bottom;
    const box = link.getBoundingClientRect();
    seen.push({ text: link.textContent.trim(), top: box.top, bottom: box.bottom, panelTop: panel.top, panelBottom: panel.bottom, screen: innerHeight, page: scrollY });
  }
  nav.scrollTop = 0;
  return seen;
}

/** What has keyboard focus, and where it is in relation to the panel and the screen. */
function focused() {
  const el = document.activeElement;
  const nav = document.querySelector('.iyi-nav');
  const box = el.getBoundingClientRect();
  const panel = nav.getBoundingClientRect();
  return {
    text: el.textContent.trim(),
    inNav: nav.contains(el),
    onToggle: el.classList.contains('iyi-menu-toggle'),
    top: box.top,
    bottom: box.bottom,
    panelTop: panel.top,
    panelBottom: panel.bottom,
    screen: innerHeight,
    page: scrollY,
  };
}

/* ------------------------------------------------------------------------ */
/* What counts as wrong                                                      */
/* ------------------------------------------------------------------------ */

const px = (value) => `${Math.round(value * 10) / 10}px`;
const meets = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;

function footerProblems(m) {
  if (!m.footer) return ['the page has no footer to measure'];
  const found = [];
  const f = m.footer;
  if (f.reach > m.clientWidth + 0.5) found.push(`something in the footer reaches ${px(f.reach)} on a ${m.clientWidth}px screen`);
  if (f.links.right > f.column.right + 0.5) found.push(`the link grid ends ${px(f.links.right - f.column.right)} past its column`);
  const stray = f.anchors.filter((a) => !inside(a, f.links));
  if (stray.length > 0) found.push(`${stray.length} of ${f.anchors.length} links sit outside the grid`);
  if (f.lists.length === 2 && f.lists[0].right > f.lists[1].left + 0.5) found.push('the two link columns overlap');
  return found;
}

function subbarProblems(m) {
  if (!m.subbar) return ['the page has no sub-row to measure'];
  const found = [];
  const s = m.subbar;
  if (s.reach > m.clientWidth + 0.5) found.push(`something in the sub-row reaches ${px(s.reach)} on a ${m.clientWidth}px screen`);
  if (s.leadSpill > 0.5) found.push(`the lead holds ${px(s.leadSpill)} more than its box`);
  if (s.endSpill > 0.5) found.push(`the end holds ${px(s.endSpill)} more than its box`);
  for (const link of s.links) {
    if (!inside(link, s.lead)) found.push(`"${link.text}" is outside the lead's box`);
    if (s.search && meets(link, s.search)) found.push(`"${link.text}" runs under the search field`);
    for (const action of s.actions) if (meets(link, action)) found.push(`"${link.text}" runs under "${action.text}"`);
  }
  for (const action of s.actions) {
    if (s.end && !inside(action, s.end)) found.push(`"${action.text}" is outside the end's box`);
    if (s.search && meets(action, s.search)) found.push(`"${action.text}" runs under the search field`);
  }
  s.links.forEach((a, i) => s.links.slice(i + 1).forEach((b) => {
    if (meets(a, b)) found.push(`"${a.text}" and "${b.text}" overlap`);
  }));
  return found;
}

/** The menu just after its button was pressed: shown, announced as open, and no taller than the screen. */
function menuProblems(m) {
  const h = m.menu;
  if (!h) return ['the page has no masthead to measure'];
  const found = [];
  if (h.expanded !== 'true' || h.open !== 'true') found.push(`after the press the button says aria-expanded="${h.expanded}" and the bar data-open="${h.open}"`);
  if (!h.navShown) return [...found, 'the menu is not shown after the press'];
  if (m.overflow > 0) found.push(`the page scrolls sideways by ${px(m.overflow)}`);
  if (h.scrollY !== 0) found.push(`the page scrolled ${h.scrollY}px behind the menu`);
  if (h.header.bottom > h.viewport.height + 0.5) found.push(`the open bar ends ${px(h.header.bottom - h.viewport.height)} below the screen`);
  if (h.scrollWidth > h.clientWidth + 0.5) found.push(`the panel holds ${px(h.scrollWidth - h.clientWidth)} more width than it shows`);
  return found;
}

/** The bar at 960px and up: the nav is part of it, in one line, with no menu button and no cap on it. */
function desktopNavProblems(m) {
  const h = m.menu;
  if (!h) return ['the page has no masthead to measure'];
  const found = [];
  if (h.toggleShown) found.push('the menu button is shown');
  if (!h.navShown) found.push('the nav is hidden');
  if (h.overflowY !== 'visible' || h.maxHeight !== 'none') found.push(`the nav is capped (overflow-y ${h.overflowY}, max-height ${h.maxHeight})`);
  if (Math.round(h.header.bottom - h.header.top) !== 61) found.push(`the bar is ${px(h.header.bottom - h.header.top)} tall, not 61px`);
  if (new Set(h.links.map((l) => Math.round(l.top))).size !== 1) found.push('the links are not on one line');
  return found;
}

/** What `reach()` found: every link must have been brought fully into view by scrolling the panel alone. */
function reachProblems(seen) {
  return seen.flatMap((l) => {
    const floor = Math.min(l.panelBottom, l.screen);
    const found = [];
    if (l.bottom > floor + 0.5) found.push(`"${l.text}" stays ${px(l.bottom - floor)} below the bottom of what can be seen, scrolled as far as the panel goes`);
    if (l.top < l.panelTop - 0.5) found.push(`"${l.text}" is above the panel`);
    if (l.page !== 0) found.push(`"${l.text}" needed the page to scroll (${l.page}px)`);
    return found;
  });
}

/** Where keyboard focus is after a Tab: on the link it should be, and in view. */
function focusProblems(f, link) {
  const found = [];
  if (!f.inNav || f.text !== link) found.push(`focus is on "${f.text}", not "${link}"`);
  const floor = Math.min(f.panelBottom, f.screen);
  if (f.bottom > floor + 0.5 || f.top < f.panelTop - 0.5) found.push(`"${f.text}" has focus but is ${f.bottom > floor ? `${px(f.bottom - floor)} below` : `${px(f.panelTop - f.top)} above`} the part of the panel in view`);
  if (f.page !== 0) found.push(`the page scrolled ${f.page}px to bring "${f.text}" into view`);
  return found;
}

/* ------------------------------------------------------------------------ */
/* The pages: the kit's own partials, filled the way a consumer fills them   */
/* ------------------------------------------------------------------------ */

const text = (file) => readFileSync(join(kit, file), 'utf8');
const fill = (body, slots) => Object.entries(slots).reduce((out, [name, value]) => out.replaceAll(`{{${name}}}`, value), body);
const list = (labels) => `<ul class="iyi-subbar-links">${labels.map((label) => `<li><a href="/x">${label}</a></li>`).join('')}</ul>`;

// The leads the properties have or are about to: docs, packs, and one longer than any of them.
const LEADS = {
  docs: list(['Browse docs', 'Standard library', 'Packages']),
  packs: list(['Browse packages', 'Categories', 'Applications', 'About']),
  long: list(['Browse the documentation', 'Standard library', 'Language reference', 'Packages', 'Release notes', 'Compiler flags', 'Tooling', 'Community']),
};
const ACTIONS = '<a class="iyi-button" href="/edit">Edit this page</a>';

function render({ lead, search = true, end = false }) {
  const slots = { chrome: '/chrome' };
  const field = search ? fill(text('search.html'), { placeholder: 'Search documentation', query: '' }) : '';
  const row = fill(text('subbar.html'), { label: 'Documentation', lead: LEADS[lead], search: field, end: end ? ACTIONS : '' });
  const footer = fill(text('footer.html'), { ...slots, footer: '<span>latest release <a href="/">0.22.0</a> · 2026-12-10</span><span>numbers on this site generated by bench/site_facts.py · measured at 259a875b0</span>' });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>layout</title>${fill(text('head.html'), slots)}</head><body>${fill(text('masthead.html'), slots)}${row}<main id="main"><h1>layout</h1></main>${footer}</body></html>`;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml', '.webmanifest': 'application/manifest+json' };

/** A static file server on loopback: `base` is served under `prefix`, and the kit's page is at `/page` when asked for. */
function serve({ base, prefix = '/', page = false }) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (page && url.pathname === '/page') {
      const q = url.searchParams;
      response.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store' });
      return response.end(render({ lead: q.get('lead'), search: q.get('search') !== '0', end: q.get('end') === '1' }));
    }
    const target = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
    const file = normalize(join(base, decodeURIComponent(target.slice(prefix.length))));
    if (!target.startsWith(prefix) || (file !== base && !file.startsWith(base + sep))) {
      response.writeHead(404);
      return response.end();
    }
    try {
      const body = readFileSync(file);
      response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, origin: `http://127.0.0.1:${server.address().port}` })));
}

/* ------------------------------------------------------------------------ */
/* The tests                                                                 */
/* ------------------------------------------------------------------------ */

const chrome = findChrome();

if (!chrome) {
  test('layout is measured in a headless Chrome', { skip: process.env.CI ? false : 'no Chrome found: set CHROME_BIN to run the layout tests' }, () => {
    assert.fail('this CI runner has no Chrome to measure layout with: install one, or set CHROME_BIN to its path');
  });
} else {
  describe('layout, measured in a headless Chrome', () => {
    let browser;
    let fixtures;
    let site;

    before(async () => {
      browser = await Browser.launch(chrome);
      fixtures = await serve({ base: kit, prefix: '/chrome/', page: true });
      site = built ? await serve({ base: dist }) : null;
    });
    after(async () => {
      // The servers first: one left listening keeps the test run from exiting.
      for (const one of [fixtures, site]) {
        one?.server.closeAllConnections();
        one?.server.close();
      }
      await browser?.close();
    });

    const open = async (query) => {
      await browser.width(1280);
      await browser.goto(`${fixtures.origin}/page?${query}`);
      const first = await browser.measure();
      assert.ok(first.faces.some((face) => face.includes('Mona Sans')), `the kit's own face did not load (${first.faces.join(', ') || 'none did'}), so these widths would not be the shipped ones`);
    };
    // Sweep a page across widths and collect what is wrong at each, as `@width: problem`.
    const sweep = async (widths, problemsOf) => {
      const wrong = [];
      for (const width of widths) {
        await browser.width(width);
        let m = await browser.measure();
        // The resize is the browser's to apply; read until it has, and fail by name if it never does.
        for (let tries = 0; m.width !== width && tries < 20; tries++) {
          await new Promise((done) => setTimeout(done, 25));
          m = await browser.measure();
        }
        assert.equal(m.width, width, `the viewport did not take ${width}px`);
        for (const problem of problemsOf(m)) wrong.push(`@${width}px: ${problem}`);
      }
      return wrong;
    };
    const range = (from, to, step = 1) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => from + i * step);

    test('the footer stays inside its column at every width from 280px up, the 140px columns included', async () => {
      await open('lead=docs');
      const widths = [...range(280, 480), 520, 600, 768, 960, 961, 1024, 1160, 1440];
      assert.deepEqual(await sweep(widths, footerProblems), []);
    });

    // The symptom a reader has, whichever part caused it: the page moves sideways under a thumb.
    test('a page made of the kit never scrolls sideways', async () => {
      for (const query of ['lead=docs', 'lead=packs', 'lead=long', 'lead=packs&search=0']) {
        await open(query);
        const wrong = await sweep([280, 320, 347, 360, 390, 600, 960, 961, 1024, 1440], (m) => (m.overflow > 0 ? [`the page scrolls sideways by ${px(m.overflow)}`] : []));
        assert.deepEqual(wrong.map((w) => `${query} ${w}`), []);
      }
    });

    test('from 368px the footer keeps the two 140px columns it has always had', async () => {
      await open('lead=docs');
      for (const width of [368, 375, 390, 414, 600, 1024, 1440]) {
        await browser.width(width);
        const { footer } = await browser.measure();
        assert.deepEqual(footer.lists.map((l) => Math.round(l.right - l.left)), [140, 140], `@${width}px`);
      }
      // Below that the floor goes, and each column is as wide as its links.
      await browser.width(320);
      const { footer } = await browser.measure();
      assert.ok(footer.lists.every((l) => l.right - l.left < 140), 'a 320px screen has no room for a 140px floor');
      assert.ok(footer.anchors.every((a) => a.bottom - a.top < 25), 'and no link wraps down to it');
    });

    for (const [name, query] of [
      ['a docs lead', 'lead=docs'],
      ['a packs lead', 'lead=packs'],
      ['a lead longer than the page', 'lead=long'],
      ['a docs lead with an action at the end', 'lead=docs&end=1'],
      ['a long lead with an action at the end', 'lead=long&end=1'],
      ['a lead with no search beside it', 'lead=packs&search=0'],
      ['a lead with an action and no search', 'lead=long&search=0&end=1'],
    ]) {
      test(`the sub-row keeps ${name} clear of its search, its end and the screen's edge`, async () => {
        await open(query);
        const widths = [280, 320, 360, 390, 600, 768, 960, 961, 1000, 1024, 1050, 1100, 1180, 1440];
        assert.deepEqual(await sweep(widths, subbarProblems), []);
      });
    }

    test('a lead that fits is left as it was: one line, and a row of the same height', async () => {
      await open('lead=docs');
      for (const width of [1180, 1440]) {
        await browser.width(width);
        const { subbar } = await browser.measure();
        assert.equal(new Set(subbar.links.map((l) => Math.round(l.top))).size, 1, `@${width}px: the docs lead wraps with room to spare`);
        assert.equal(Math.round(subbar.bar.bottom - subbar.bar.top), 52, `@${width}px`);
      }
    });

    test('a lead that does not fit wraps, and every link stays on the page', async () => {
      await open('lead=docs');
      await browser.width(1024);
      const { subbar } = await browser.measure();
      assert.ok(new Set(subbar.links.map((l) => Math.round(l.top))).size >= 2, 'three links in a 288px column wrap');
      assert.equal(subbar.links.length, 3);
      // Two lines of links have room above and below them, where one line sat in a row of its own height.
      assert.ok(Math.min(...subbar.links.map((l) => l.top)) - subbar.bar.top >= 7.5, 'the first line is not pressed against the top of the row');
      assert.ok(subbar.bar.bottom - Math.max(...subbar.links.map((l) => l.bottom)) >= 7.5, 'nor the last against the bottom');
    });

    // The checks above are only worth having if they can fail. Put the old rules back
    // over the new ones, and the same measurements have to find the defects again.
    test('the measurements find the footer defect when the old grid is put back', async () => {
      await open('lead=docs');
      await browser.evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.iyi-colophon-links { grid-template-columns: repeat(2, minmax(140px, auto)) !important; column-gap: 48px !important; }' })), true`);
      const wrong = await sweep([320, 360], footerProblems);
      assert.ok(wrong.some((w) => w.startsWith('@320px') && /something in the footer reaches/.test(w)), wrong.join('; '));
      assert.ok(wrong.some((w) => w.startsWith('@360px') && /past its column/.test(w)), wrong.join('; '));
    });

    test('the measurements find the sub-row defect when the links cannot wrap', async () => {
      await open('lead=docs');
      await browser.evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.iyi-subbar-links { flex-wrap: nowrap !important; }' })), true`);
      const wrong = await sweep([1024], subbarProblems);
      assert.ok(wrong.some((w) => /"Packages" runs under the search field/.test(w)), wrong.join('; '));
      assert.ok(wrong.some((w) => /the lead holds \d/.test(w)), wrong.join('; '));
    });

    // The menu, opened the way a reader opens it: with a press of the button.
    const PHONES = [[320, 568], [667, 375], [844, 390], [360, 640], [375, 667], [390, 844], [768, 1024], [959, 600]];
    // Where the ten links are shorter than the screen, so nothing has to scroll.
    const ROOMY = ['360x640', '375x667', '390x844', '768x1024'];
    const openMenu = async (width, height, url = `${fixtures.origin}/page?lead=docs`) => {
      await browser.size(width, height);
      await browser.goto(url);
      await browser.click('.iyi-menu-toggle');
      const m = await browser.measure();
      assert.equal(`${m.width}x${m.menu.viewport.height}`, `${width}x${height}`, 'the viewport did not take');
      return m;
    };
    const navState = () => browser.evaluate('(() => { const nav = document.querySelector(".iyi-nav"); return { top: nav.scrollTop, most: nav.scrollHeight - nav.clientHeight, page: scrollY }; })()');

    test('the open menu stays on the screen at every phone size, and every link can be scrolled to inside it', async () => {
      const wrong = [];
      for (const [width, height] of PHONES) {
        const m = await openMenu(width, height);
        for (const problem of menuProblems(m)) wrong.push(`${width}x${height}: ${problem}`);
        for (const problem of reachProblems(await browser.evaluate(`(${reach})()`))) wrong.push(`${width}x${height}: ${problem}`);
      }
      assert.deepEqual(wrong, []);
    });

    test('a menu that fits is left alone, and one that does not fills the screen to the pixel, no more and no less', async () => {
      for (const [width, height] of PHONES) {
        const { menu: h } = await openMenu(width, height);
        const label = `${width}x${height}`;
        const natural = h.scrollHeight + 62; // the 60px row, the panel's hairline above its links, and the bar's own below
        if (ROOMY.includes(label)) {
          assert.ok(natural <= height, `${label}: ten links are ${natural}px, which is not shorter than this screen: the sets of sizes are out of date`);
          assert.ok(h.clientHeight >= h.scrollHeight, `${label}: a menu that fits has a scrollbar (${h.clientHeight} of ${h.scrollHeight})`);
          assert.ok(Math.abs(h.header.bottom - natural) < 1, `${label}: the open bar is ${px(h.header.bottom)} tall, not the ${natural}px it needs`);
        } else {
          assert.ok(natural > height, `${label}: ten links are ${natural}px, which fits this screen: the sets of sizes are out of date`);
          assert.ok(h.clientHeight < h.scrollHeight, `${label}: the panel is not scrollable (${h.clientHeight} of ${h.scrollHeight})`);
          assert.ok(Math.abs(h.header.bottom - height) < 1, `${label}: the open bar ends at ${px(h.header.bottom)} on a ${height}px screen`);
        }
      }
    });

    test('the bar does not move when the menu opens, and the links start where the shut bar ended', async () => {
      for (const [width, height] of [[320, 568], [390, 844], [667, 375]]) {
        await browser.size(width, height);
        await browser.goto(`${fixtures.origin}/page?lead=docs`);
        const shut = (await browser.measure()).menu;
        await browser.click('.iyi-menu-toggle');
        const open = (await browser.measure()).menu;
        const at = `${width}x${height}`;
        assert.equal(Math.round(shut.header.bottom - shut.header.top), 61, `${at}: the shut bar is not 61px`);
        for (const part of ['wordmark', 'scheme', 'toggle']) assert.deepEqual(open[part], shut[part], `${at}: the ${part} moved when the menu opened`);
        assert.ok(Math.abs(open.nav.top - (shut.header.bottom - 1)) < 0.5, `${at}: the links start ${px(open.nav.top - shut.header.bottom + 1)} from where the shut bar ended`);
      }
    });

    test('pressing the button again shuts the menu, and the bar is the bar it was', async () => {
      await browser.size(390, 844);
      await browser.goto(`${fixtures.origin}/page?lead=docs`);
      const before = (await browser.measure()).menu;
      await browser.click('.iyi-menu-toggle');
      await browser.click('.iyi-menu-toggle');
      const after = (await browser.measure()).menu;
      assert.equal(after.expanded, 'false');
      assert.equal(after.open, 'false');
      assert.equal(after.navShown, false, 'the links are still shown');
      assert.deepEqual(after.header, before.header);
    });

    test('every link takes keyboard focus in turn, the panel brings it into view, and Escape shuts the menu', async () => {
      const wrong = [];
      for (const [width, height] of [[320, 568], [667, 375]]) {
        const { menu: h } = await openMenu(width, height);
        const names = h.links.map((l) => l.text);
        assert.equal(names.length, 10);
        await browser.evaluate('document.querySelector(".iyi-wordmark").focus()');
        for (const name of names) {
          await browser.press('Tab');
          for (const problem of focusProblems(await browser.evaluate(`(${focused})()`), name)) wrong.push(`${width}x${height}: ${problem}`);
        }
        await browser.press('Escape');
        const after = await browser.measure();
        const toggle = await browser.evaluate(`(${focused})()`);
        if (after.menu.expanded !== 'false' || after.menu.navShown) wrong.push(`${width}x${height}: Escape did not shut the menu`);
        if (!toggle.onToggle) wrong.push(`${width}x${height}: after Escape focus is on "${toggle.text}", not on the menu button`);
      }
      assert.deepEqual(wrong, []);
    });

    test('the panel takes the wheel, and a scroll that reaches its end does not carry on into the page behind it', async () => {
      const { menu: h } = await openMenu(667, 375);
      const at = { x: 333, y: (h.nav.top + h.nav.bottom) / 2 };
      for (let i = 0; i < 12; i++) await browser.wheel(at.x, at.y, 240);
      const after = await browser.settled(navState);
      assert.ok(after.most > 200, `the premise: there is something to scroll (${after.most}px)`);
      assert.equal(after.top, after.most, 'the wheel did not bring the panel to its end');
      assert.equal(after.page, 0, `the scroll carried on into the page, which moved ${after.page}px`);
    });

    test('from 960px the nav stays in the bar, uncapped, and a menu left open on a phone does not cap it', async () => {
      const wrong = [];
      for (const [width, height] of [[960, 500], [1024, 400], [1440, 900]]) {
        await browser.size(width, height);
        await browser.goto(`${fixtures.origin}/page?lead=docs`);
        for (const problem of desktopNavProblems(await browser.measure())) wrong.push(`${width}x${height}: ${problem}`);
      }
      await openMenu(390, 800);
      await browser.size(1280, 400);
      await browser.frame();
      const widened = await browser.measure();
      assert.equal(widened.menu.open, 'true', 'the premise: the menu is still marked open');
      for (const problem of desktopNavProblems(widened)) wrong.push(`opened at 390, then widened to 1280x400: ${problem}`);
      assert.deepEqual(wrong, []);
    });

    test('the measurements find the menu defect when the cap is taken off', async () => {
      await openMenu(320, 568);
      await browser.evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: '.iyi-masthead .iyi-nav { max-height: none !important; overflow: visible !important; }' })), true`);
      await browser.frame();
      const wrong = [...menuProblems(await browser.measure()), ...reachProblems(await browser.evaluate(`(${reach})()`))];
      assert.ok(wrong.some((w) => /the open bar ends \d+(\.\d)?px below the screen/.test(w)), wrong.join('; '));
      assert.ok(wrong.some((w) => /"GitHub" stays \d/.test(w)), wrong.join('; '));
    });

    // The system's scheme is the one thing that picks the colour before any script has run.
    test('before any script runs, the kit head tells the browser the colour of the system scheme', async () => {
      const css = text('tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
      const paper = { light: /--paper:\s*(#[0-9a-f]{6})\s*;/.exec(css)[1], dark: /--paper-dark:\s*(#[0-9a-f]{6})\s*;/.exec(css)[1] };
      try {
        for (const scheme of ['light', 'dark']) {
          await browser.scheme(scheme);
          await browser.width(1280);
          await browser.goto(`${fixtures.origin}/page?lead=docs`);
          // What the server sent, not what the page became: chrome.js has run by now and repainted every one.
          const sent = await browser.evaluate(`fetch(location.href).then((r) => r.text()).then((html) => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const metas = [...doc.querySelectorAll('meta[name="theme-color"]')];
            const picked = metas.find((meta) => !meta.media || matchMedia(meta.media).matches);
            return { count: metas.length, picked: picked ? picked.content : null };
          })`);
          assert.deepEqual(sent, { count: 2, picked: paper[scheme] }, `${scheme} system`);
        }
      } finally {
        await browser.scheme(null);
      }
    });

    // iyi.dev compiles the kit into its own bundle, and a bundler may rewrite a media query on the way.
    // The built page is where it shows.
    test('the built iyi.dev pages keep an open menu on the screen at 320x568, 667x375 and 844x390', { skip: !built && 'run after a build' }, async () => {
      const wrong = [];
      for (const path of ['/', '/why/', '/reference/std/int/', '/404.html']) {
        for (const [width, height] of [[320, 568], [667, 375], [844, 390]]) {
          const m = await openMenu(width, height, `${site.origin}${path}`);
          for (const problem of [...menuProblems(m), ...reachProblems(await browser.evaluate(`(${reach})()`))]) wrong.push(`${path} ${width}x${height}: ${problem}`);
        }
      }
      assert.deepEqual(wrong, [], 'dist is what the last build made of chrome/: if chrome/ changed since, run npm run build');
    });

    test('the built iyi.dev pages keep their footers inside the column at 320, 360 and 390px', { skip: !built && 'run after a build' }, async () => {
      const wrong = [];
      for (const path of ['/', '/why/', '/reference/std/int/', '/404.html']) {
        await browser.width(1280);
        await browser.goto(`${site.origin}${path}`);
        for (const problem of await sweep([320, 360, 390], footerProblems)) wrong.push(`${path} ${problem}`);
      }
      assert.deepEqual(wrong, [], 'dist is what the last build made of chrome/: if chrome/ changed since, run npm run build');
    });
  });
}
