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

  async width(width) {
    await this.page('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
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
    this.child.kill('SIGKILL');
    this.child.stdio[3].destroy();
    this.child.stdio[4].destroy();
    rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  return out;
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
      await browser?.close();
      for (const one of [fixtures, site]) {
        one?.server.closeAllConnections();
        one?.server.close();
      }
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

    // iyi.dev compiles the kit into its own bundle, and a bundler may rewrite a media query on the way.
    // The built page is where it shows.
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
