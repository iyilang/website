import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { kitManifest, kitVersion } from './chrome-live.mjs';
// The live monitor's tests and the layout tests that measure the kit in a headless
// Chrome ride along, so the one `node --test` line in package.json's postbuild runs them too.
import './chrome-live.test.mjs';
import './chrome-layout.test.mjs';

const root = resolve(import.meta.dirname, '..');
const kit = join(root, 'chrome');
const text = (file) => readFileSync(join(kit, file), 'utf8');
const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

// What each partial may leave for the server to fill, and nothing else.
const partials = {
  'head.html': ['chrome'],
  'masthead.html': ['chrome'],
  'subbar.html': ['label', 'lead', 'search', 'end'],
  'search.html': ['placeholder', 'query'],
  'footer.html': ['chrome', 'footer'],
};

test('partials and assets satisfy the render contract', () => {
  for (const [file, slots] of Object.entries(partials)) {
    const body = text(file);
    for (const [, placeholder] of body.matchAll(/\{\{([^}]+)\}\}/g)) assert.ok(slots.includes(placeholder), `${file}: {{${placeholder}}}`);
    for (const [, path] of body.matchAll(/\{\{chrome\}\}\/([^\s"',<>]+)/g)) assert.ok(existsSync(join(kit, path)), `${file}: ${path}`);
    assert.doesNotMatch(body, /\s(?:style|on[a-z]+)\s*=/i);
    for (const [tag] of body.matchAll(/<script\b[^>]*>/gi)) assert.match(tag, /\bsrc=/);
  }
  const masthead = text('masthead.html');
  assert.deepEqual([...masthead.matchAll(/data-nav="([^"]+)"/g)].map((m) => m[1]), ['why', 'guides', 'agents', 'blog', 'install', 'try', 'docs', 'packages', 'forum', 'github']);
  assert.doesNotMatch(text('footer.html'), /data-nav=/);
  assert.equal((text('footer.html').match(/\{\{footer\}\}/g) || []).length, 1);
  for (const file of ['favicon-32.png', 'apple-touch-icon.png']) assert.deepEqual(readFileSync(join(kit, file)), readFileSync(join(root, 'public', file)));
});

test('head.html loads the scheme script first and blocking, then the stylesheets in cascade order', () => {
  const head = text('head.html');
  const tags = [...head.matchAll(/<(?:script|link)\b[^>]*>/g)].map((m) => m[0]);
  const script = tags.find((tag) => tag.startsWith('<script'));
  assert.match(script, /src="\{\{chrome\}\}\/theme\.js"/);
  assert.doesNotMatch(script, /\b(?:defer|async|type=)/);
  const sheets = [...head.matchAll(/<link rel="stylesheet" href="\{\{chrome\}\}\/([a-z]+\.css)"/g)].map((m) => m[1]);
  assert.deepEqual(sheets, ['fonts.css', 'tokens.css', 'chrome.css', 'content.css']);
  assert.ok(head.indexOf('theme.js') < head.indexOf('fonts.css'));
  assert.match(head, /<script defer src="\{\{chrome\}\}\/chrome\.js"><\/script>/);
});

test('every kit class a partial uses has a rule', () => {
  const styled = new Set([...uncomment(text('chrome.css') + text('content.css')).matchAll(/\.(iyi-[a-z0-9_-]+)/g)].map((m) => m[1]));
  for (const file of Object.keys(partials)) {
    for (const [, value] of text(file).matchAll(/\bclass="([^"]*)"/g)) {
      for (const name of value.split(/\s+/).filter((word) => word.startsWith('iyi-'))) assert.ok(styled.has(name), `${file}: .${name} has no rule`);
    }
  }
});

test('the sub-row partial: a nav landmark, the lead, the search, the end, in that order', () => {
  const body = text('subbar.html');
  assert.match(body, /^<nav class="iyi-subbar" aria-label="\{\{label\}\}"><div class="iyi-subbar-inner">/);
  assert.ok(['{{lead}}', '{{search}}', '{{end}}'].every((slot) => body.split(slot).length === 2), 'each slot once');
  assert.ok(body.indexOf('{{lead}}') < body.indexOf('{{search}}') && body.indexOf('{{search}}') < body.indexOf('{{end}}'));
  assert.match(body, /<div class="iyi-subbar-lead">\{\{lead\}\}<\/div>/);
  assert.match(body, /<div class="iyi-subbar-end">\{\{end\}\}<\/div>/);
  assert.match(body, /<\/div><\/nav>\s*$/);
});

test('the search partial is GET /search?q= with a / hint, and is not part of the sub-row partial', () => {
  const body = text('search.html');
  assert.match(body, /^<form class="iyi-search" role="search" action="\/search" method="get">/);
  assert.equal((body.match(/<input\b/g) || []).length, 1);
  assert.match(body, /<input class="iyi-search-input" name="q" type="search" value="\{\{query\}\}" placeholder="\{\{placeholder\}\}"/);
  assert.match(body, /<kbd class="iyi-search-key" aria-hidden="true">\/<\/kbd>/);
  assert.match(body, /<span class="iyi-visually-hidden">\{\{placeholder\}\}<\/span>/);
  assert.match(body, /<button class="iyi-search-button" type="submit">Search<\/button>/);
  assert.doesNotMatch(text('subbar.html'), /<form/);
});

function cookieJar(host, protocol) {
  const store = [];
  let clock = 0;
  const applies = (cookie) => (cookie.hostOnly ? cookie.domain === host : host === cookie.domain || host.endsWith(`.${cookie.domain}`));
  const parse = (header) => {
    const [pair, ...attrs] = header.split(';').map((part) => part.trim());
    const at = pair.indexOf('=');
    const cookie = { name: pair.slice(0, at), value: pair.slice(at + 1), domain: host, hostOnly: true, path: '/', secure: false, maxAge: undefined };
    for (const attr of attrs) {
      const [key, ...rest] = attr.split('=');
      const value = rest.join('=');
      if (/^domain$/i.test(key)) Object.assign(cookie, { domain: value.replace(/^\./, ''), hostOnly: false });
      else if (/^path$/i.test(key)) cookie.path = value;
      else if (/^max-age$/i.test(key)) cookie.maxAge = Number(value);
      else if (/^secure$/i.test(key)) cookie.secure = true;
    }
    return cookie;
  };
  return {
    store,
    // A cookie is identified by name, domain, whether it names a domain, and path.
    set(header) {
      const cookie = parse(header);
      if (!cookie.hostOnly && !(host === cookie.domain || host.endsWith(`.${cookie.domain}`))) return;
      if (cookie.secure && protocol !== 'https:') return;
      const same = store.findIndex((other) => other.name === cookie.name && other.domain === cookie.domain && other.hostOnly === cookie.hostOnly && other.path === cookie.path);
      const created = same >= 0 ? store[same].created : ++clock;
      if (same >= 0) store.splice(same, 1);
      if (cookie.maxAge !== undefined && cookie.maxAge <= 0) return;
      store.push({ ...cookie, created });
    },
    // A cookie with no domain is host-only. `created` sets the order the browser lists them in.
    seed({ name, value, domain, created }) {
      store.push({ name, value, domain: domain ?? host, hostOnly: !domain, path: '/', created: created ?? ++clock });
    },
    // What document.cookie lists: longer paths first, then the older cookie first.
    get header() {
      return store.filter(applies).sort((a, b) => b.path.length - a.path.length || a.created - b.created).map((c) => `${c.name}=${c.value}`).join('; ');
    },
  };
}

const tokens = text('tokens.css');
// Read from the code and not the comments: tokens.css quotes `--paper: #0a0908` in a comment, and a regex that finds that first
// would hand the light scheme the dark colour and make every repaint assertion below true of any scheme.
const PAPER = { light: /--paper:\s*(#[0-9a-f]{6})\s*;/.exec(uncomment(tokens))[1], dark: /--paper-dark:\s*(#[0-9a-f]{6})\s*;/.exec(uncomment(tokens))[1] };
test('the two papers differ, or no repaint assertion could tell the schemes apart', () => {
  assert.match(PAPER.light, /^#[0-9a-f]{6}$/);
  assert.match(PAPER.dark, /^#[0-9a-f]{6}$/);
  assert.notEqual(PAPER.light, PAPER.dark);
});

// `shipped` names the schemes a page ships a <meta name="theme-color"> for, each with its own
// colour and a media gate on the system's scheme, as iyi.dev's layout does. A page that ships
// none gets one made by chrome.js. `metas` hands over the elements outright, which is how the
// pair the kit's own head.html ships is tried.
function browser({ host = 'guides.iyi.dev', protocol = 'https:', cookies = [], storage = {}, system = 'dark', shipped = [], metas: given = null } = {}) {
  const jar = cookieJar(host, protocol);
  for (const cookie of cookies) jar.seed(cookie);
  const writes = [];
  const root = { dataset: {} };
  const listeners = { document: {}, window: {} };
  const scheme = { addEventListener(type, fn) { listeners.scheme = fn; } };
  const menu = { addEventListener() {}, setAttribute() {}, focus() {} };
  const nav = { addEventListener() {} };
  const masthead = { dataset: {}, querySelector(selector) { return selector === '.iyi-scheme-toggle' ? scheme : selector === '.iyi-menu-toggle' ? menu : nav; } };
  const metas = given ?? shipped.map((scheme) => ({ name: 'theme-color', media: `(prefers-color-scheme: ${scheme})`, content: PAPER[scheme] }));
  const field = { focused: 0, focus() { this.focused += 1; } };
  const page = { search: field };
  const os = { dark: system === 'dark', listeners: [] };
  const document = {
    documentElement: root,
    get cookie() { return jar.header; },
    set cookie(value) { writes.push(value); jar.set(value); },
    head: { appendChild(element) { metas.push(element); } },
    createElement(tag) { assert.equal(tag, 'meta'); return { content: '' }; },
    querySelector(selector) { return selector === '.iyi-masthead' ? masthead : selector === '.iyi-search-input' ? page.search : null; },
    querySelectorAll(selector) { return selector === 'meta[name="theme-color"]' ? metas.filter((meta) => meta.name === 'theme-color') : []; },
    addEventListener(type, fn) { (listeners.document[type] ||= []).push(fn); },
    visibilityState: 'visible',
  };
  const window = {
    addEventListener(type, fn) { (listeners.window[type] ||= []).push(fn); },
    matchMedia(query) {
      assert.equal(query, '(prefers-color-scheme: dark)');
      return { get matches() { return os.dark; }, addEventListener(type, fn) { assert.equal(type, 'change'); os.listeners.push(fn); } };
    },
  };
  // What the stylesheet would resolve: the attribute if there is one, else the system.
  const computed = () => ({ getPropertyValue: (name) => (name === '--paper' ? PAPER[root.dataset.theme || (os.dark ? 'dark' : 'light')] : '') });
  const context = vm.createContext({ document, window, location: { hostname: host, protocol }, localStorage: { getItem: (key) => storage[key] ?? null }, getComputedStyle: computed });
  const api = {
    root, jar, writes, metas, search: field,
    get meta() { return metas[0]; },
    theme() { vm.runInContext(text('theme.js'), context); return api; },
    chrome() { vm.runInContext(text('chrome.js'), context); return api; },
    boot() { return api.theme().chrome(); },
    click: { scheme: () => listeners.scheme() },
    os: { set(dark) { os.dark = dark; os.listeners.forEach((fn) => fn()); } },
    show() { (listeners.window.pageshow || []).forEach((fn) => fn()); },
    visible() { (listeners.document.visibilitychange || []).forEach((fn) => fn()); },
    noSearch() { page.search = null; },
    key(extra) {
      const event = { key: '/', target: { tagName: 'BODY' }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      (listeners.document.keydown || []).forEach((fn) => fn(event));
      return event;
    },
    stored: () => jar.store.filter((c) => c.name === 'iyi-theme').map((c) => `${c.hostOnly ? 'host' : 'domain'}=${c.value}`).sort(),
    written: () => writes.filter((value) => !value.endsWith('Max-Age=0')),
  };
  return api;
}

test('theme cookie attributes and legacy adoption', () => {
  for (const [host, protocol, suffix] of [
    ['iyi.dev', 'https:', '; Domain=iyi.dev; Secure'],
    ['docs.iyi.dev', 'https:', '; Domain=iyi.dev; Secure'],
    ['notiyi.dev', 'https:', '; Secure'],
    ['localhost', 'http:', ''],
  ]) {
    const b = browser({ host, protocol, storage: { 'iyi-guides-theme': 'light' } }).boot();
    assert.equal(b.root.dataset.theme, 'light');
    assert.equal(b.written()[0], `iyi-theme=light; Path=/; Max-Age=31536000; SameSite=Lax${suffix}`);
    b.click.scheme();
    assert.equal(b.written()[1], `iyi-theme=dark; Path=/; Max-Age=31536000; SameSite=Lax${suffix}`);
  }
  assert.equal(browser({ host: 'localhost', protocol: 'http:', cookies: [{ name: 'iyi-theme', value: 'dark' }], storage: { 'iyi-theme': 'light' } }).boot().root.dataset.theme, 'dark');
});

test('with no stored choice the page follows the system, stores nothing, and the switch flips what is on screen', () => {
  for (const system of ['dark', 'light']) {
    const other = system === 'dark' ? 'light' : 'dark';
    const b = browser({ system }).boot();
    assert.equal(b.root.dataset.theme, undefined, 'unset: tokens.css decides');
    assert.deepEqual(b.stored(), []);
    assert.deepEqual(b.written(), []);
    assert.equal(b.meta.content, PAPER[system], 'the browser chrome follows what is on screen');
    b.click.scheme();
    assert.equal(b.root.dataset.theme, other, `${system} system: the first press is ${other}`);
    assert.deepEqual(b.stored(), [`domain=${other}`]);
    assert.equal(b.meta.content, PAPER[other]);
    b.click.scheme();
    assert.equal(b.root.dataset.theme, system, 'the second press flips back');
    assert.deepEqual(b.stored(), [`domain=${system}`]);
    assert.equal(b.meta.content, PAPER[system]);
  }
});

test('a stored choice wins over the system, whichever way they disagree', () => {
  for (const [stored, system] of [['dark', 'light'], ['light', 'dark']]) {
    const b = browser({ system, cookies: [{ name: 'iyi-theme', value: stored, domain: 'iyi.dev' }] }).boot();
    assert.equal(b.root.dataset.theme, stored);
    assert.equal(b.meta.content, PAPER[stored]);
    b.click.scheme();
    assert.equal(b.root.dataset.theme, system, 'the switch flips the stored choice');
  }
});

test('a change of system scheme repaints the browser chrome only while nobody has chosen', () => {
  const free = browser({ system: 'dark' }).boot();
  assert.equal(free.meta.content, PAPER.dark);
  free.os.set(false);
  assert.equal(free.meta.content, PAPER.light);
  const chosen = browser({ system: 'dark', cookies: [{ name: 'iyi-theme', value: 'dark', domain: 'iyi.dev' }] }).boot();
  chosen.os.set(false);
  assert.equal(chosen.meta.content, PAPER.dark);
});

const colours = (b) => b.metas.map((meta) => meta.content);

test('a page that ships a theme-color per scheme has every one set to the colour on screen, and no extra is made', () => {
  for (const system of ['dark', 'light']) {
    for (const stored of [undefined, 'dark', 'light']) {
      const shown = stored || system;
      const other = shown === 'dark' ? 'light' : 'dark';
      const b = browser({ system, shipped: ['dark', 'light'], cookies: stored ? [{ name: 'iyi-theme', value: stored, domain: 'iyi.dev' }] : [] });
      assert.deepEqual(colours(b), [PAPER.dark, PAPER.light], 'the premise: each ships its own scheme\'s colour');
      const label = `${system} system, ${stored ?? 'nothing'} stored`;
      b.boot();
      assert.deepEqual(colours(b), [PAPER[shown], PAPER[shown]], label);
      b.click.scheme();
      assert.deepEqual(colours(b), [PAPER[other], PAPER[other]], `${label}, after the switch`);
      assert.equal(b.metas.length, 2, `${label}: none added`);
    }
  }
});

test('a system scheme change repaints every shipped theme-color while nobody has chosen', () => {
  const free = browser({ system: 'dark', shipped: ['dark', 'light'] }).boot();
  free.os.set(false);
  assert.deepEqual(colours(free), [PAPER.light, PAPER.light]);
  free.os.set(true);
  assert.deepEqual(colours(free), [PAPER.dark, PAPER.dark]);
  const chosen = browser({ system: 'light', shipped: ['dark', 'light'], cookies: [{ name: 'iyi-theme', value: 'dark', domain: 'iyi.dev' }] }).boot();
  chosen.os.set(true);
  assert.deepEqual(colours(chosen), [PAPER.dark, PAPER.dark], 'the choice outranks the system');
});

const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
// The meta elements head.html ships, as a page that loads it has them.
const kitMetas = () => [...text('head.html').matchAll(/<meta\b[^>]*>/g)].map(([tag]) => ({ name: attribute(tag, 'name'), media: attribute(tag, 'media'), content: attribute(tag, 'content') }));

test('head.html ships the browser chrome colour once per scheme, in the paper colours, ahead of the first script', () => {
  const head = text('head.html');
  assert.deepEqual(kitMetas(), [
    { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: PAPER.dark },
    { name: 'theme-color', media: '(prefers-color-scheme: light)', content: PAPER.light },
  ]);
  // A script that blocks holds the parser, and the browser cannot colour its own chrome from a tag it has not read.
  assert.ok(head.lastIndexOf('<meta') < head.indexOf('<script'), 'a meta comes after the first script');
});

test('chrome.js repaints the pair head.html ships to the colour on screen, and makes no third', () => {
  for (const system of ['dark', 'light']) {
    for (const stored of [undefined, 'dark', 'light']) {
      const shown = stored || system;
      const b = browser({ system, metas: kitMetas(), cookies: stored ? [{ name: 'iyi-theme', value: stored, domain: 'iyi.dev' }] : [] });
      const label = `${system} system, ${stored ?? 'nothing'} stored`;
      b.boot();
      assert.deepEqual(colours(b), [PAPER[shown], PAPER[shown]], label);
      b.click.scheme();
      assert.deepEqual(colours(b), Array(2).fill(PAPER[shown === 'dark' ? 'light' : 'dark']), `${label}, after the switch`);
      assert.equal(b.metas.length, 2, `${label}: a third was made`);
    }
  }
});

test('a page that ships no theme-color gets exactly one, and keeps it through every repaint', () => {
  const b = browser({ system: 'light' }).boot();
  assert.equal(b.metas.length, 1);
  assert.equal(b.meta.name, 'theme-color');
  assert.equal(b.meta.content, PAPER.light);
  b.click.scheme();
  b.os.set(true);
  b.show();
  b.visible();
  assert.equal(b.metas.length, 1, 'never a second');
});

// Run by postbuild, after the build, against what the build wrote. A bare run of this file has no dist to read.
test('every built page ships a theme-color per scheme, in the colour its masthead is', { skip: !existsSync(join(root, 'dist', 'index.html')) && 'run after a build' }, () => {
  const dist = join(root, 'dist');
  const attr = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  let pages = 0;
  for (const file of readdirSync(dist, { recursive: true })) {
    if (!String(file).endsWith('.html')) continue;
    const html = readFileSync(join(dist, String(file)), 'utf8');
    if (!html.includes('iyi-masthead')) continue;
    pages += 1;
    const tags = [...html.matchAll(/<meta\b[^>]*\sname="theme-color"[^>]*>/g)].map((m) => [attr(m[0], 'media'), attr(m[0], 'content')]);
    assert.deepEqual(tags, [['(prefers-color-scheme: dark)', PAPER.dark], ['(prefers-color-scheme: light)', PAPER.light]], String(file));
  }
  assert.ok(pages > 100, `${pages} pages read: the build is there to read`);
});

test('a stale host-only cookie can never shadow the domain cookie', () => {
  // The older cookie is listed first, which is how it used to win.
  const cookies = [{ name: 'iyi-theme', value: 'light', created: 1 }, { name: 'iyi-theme', value: 'dark', domain: 'iyi.dev', created: 2 }];
  const b = browser({ system: 'light', cookies });
  assert.equal(b.jar.header, 'iyi-theme=light; iyi-theme=dark', 'the premise: the stale one is listed first');
  b.theme();
  assert.equal(b.root.dataset.theme, 'dark', 'theme.js alone already paints the domain cookie');
  assert.deepEqual(b.stored(), ['domain=dark']);
  b.chrome();
  assert.equal(b.root.dataset.theme, 'dark');
  assert.deepEqual(b.stored(), ['domain=dark'], 'and the stale value is not written back to the domain');
  assert.equal(b.meta.content, PAPER.dark);
});

test('flipping expires a host-only cookie that turned up after load, and leaves only the domain cookie', () => {
  const b = browser({ system: 'dark', cookies: [{ name: 'iyi-theme', value: 'dark', domain: 'iyi.dev' }] }).boot();
  b.jar.seed({ name: 'iyi-theme', value: 'light', created: 0 });
  assert.deepEqual(b.stored(), ['domain=dark', 'host=light']);
  b.click.scheme();
  assert.equal(b.root.dataset.theme, 'light');
  assert.deepEqual(b.stored(), ['domain=light']);
  assert.equal(b.written().at(-1), 'iyi-theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Domain=iyi.dev; Secure');
  b.jar.seed({ name: 'iyi-theme', value: 'dark', created: 0 });
  b.click.scheme();
  assert.deepEqual(b.stored(), ['domain=dark']);
});

test('a page shown again reads the domain cookie, not a stray one, and follows another tab', () => {
  const b = browser({ system: 'light', cookies: [{ name: 'iyi-theme', value: 'dark', domain: 'iyi.dev' }] }).boot();
  b.jar.seed({ name: 'iyi-theme', value: 'light', created: 0 });
  b.show();
  assert.equal(b.root.dataset.theme, 'dark');
  assert.deepEqual(b.stored(), ['domain=dark']);
  b.jar.set('iyi-theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Domain=iyi.dev; Secure');
  b.visible();
  assert.equal(b.root.dataset.theme, 'light');
  assert.equal(b.meta.content, PAPER.light);
});

test('a host that has no domain cookie keeps its host-only one', () => {
  for (const [host, protocol] of [['localhost', 'http:'], ['iyi-guides.web.app', 'https:'], ['notiyi.dev', 'https:']]) {
    const b = browser({ host, protocol, cookies: [{ name: 'iyi-theme', value: 'light' }] }).boot();
    assert.equal(b.root.dataset.theme, 'light', host);
    assert.deepEqual(b.stored(), ['host=light'], host);
    assert.ok(!b.writes.some((value) => value.endsWith('Max-Age=0')), `${host}: nothing to expire`);
  }
});

test('the legacy localStorage keys are read, adopted into the cookie, and never written', () => {
  // The fake localStorage has a getItem and nothing else, so a write would throw.
  const b = browser({ storage: { 'iyi-theme': 'dark' }, system: 'light' }).boot();
  assert.equal(b.root.dataset.theme, 'dark');
  assert.deepEqual(b.stored(), ['domain=dark']);
  assert.doesNotMatch(text('chrome.js') + text('theme.js'), /setItem|removeItem|localStorage\.clear/);
});

test('/ focuses the sub-row search, unless the reader is typing or there is no search to focus', () => {
  const b = browser().boot();
  const pressed = b.key();
  assert.equal(pressed.defaultPrevented, true);
  assert.equal(b.search.focused, 1);
  for (const extra of [
    { target: { tagName: 'INPUT' } }, { target: { tagName: 'TEXTAREA' } }, { target: { tagName: 'SELECT' } }, { target: { tagName: 'DIV', isContentEditable: true } },
    { ctrlKey: true }, { metaKey: true }, { altKey: true }, { key: 'a' }, { defaultPrevented: true },
  ]) {
    const event = b.key(extra);
    assert.equal(event.defaultPrevented, Boolean(extra.defaultPrevented), JSON.stringify(extra));
  }
  assert.equal(b.search.focused, 1);
  b.noSearch();
  assert.equal(b.key().defaultPrevented, false);
});

test('theme.js and chrome.js stay small, external and free of inline script or eval', () => {
  assert.ok(Buffer.byteLength(text('theme.js')) < 1024, 'theme.js is inlined on iyi.dev');
  for (const file of ['theme.js', 'chrome.js']) assert.doesNotMatch(text(file), /\beval\b|new Function|document\.write|innerHTML|<script/);
});

test('tokens.css: unset follows the system, light and dark are chosen, and the two dark blocks are one set of aliases', () => {
  const body = (pattern) => (pattern.exec(tokens) || [])[1];
  const chosenDark = body(/@media screen \{\s*:root\[data-theme="dark"\] \{([^}]*)\}/);
  const chosenLight = body(/:root\[data-theme="light"\] \{([^}]*)\}/);
  const system = body(/@media screen and \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme="light"\], \[data-theme="dark"\]\) \{([^}]*)\}/);
  assert.ok(chosenDark && chosenLight && system, 'all three states are declared');
  assert.equal(chosenLight.trim(), 'color-scheme: light;');
  assert.equal(system, chosenDark, 'the two dark blocks differ');
  // Every dark literal is aliased to the name without -dark, and nothing else is in the block.
  const root = /^:root \{\n([\s\S]*?)^\}/m.exec(tokens)[1];
  const literals = [...root.matchAll(/^\s*--([a-z0-9-]+)-dark:/gm)].map((m) => m[1]);
  assert.ok(literals.length >= 20);
  const aliases = [...system.matchAll(/^\s*--([a-z0-9-]+): var\(--([a-z0-9-]+)\);/gm)];
  assert.deepEqual(aliases.map((m) => [m[1], m[2]]), literals.map((name) => [name, `${name}-dark`]));
  assert.deepEqual(system.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('--')), ['color-scheme: dark;']);
  // Nothing makes dark the default any more, and the light literals are only ever the base.
  assert.doesNotMatch(tokens, /:root:not\(\[data-theme="light"\]\)\s*\{/);
  assert.equal((tokens.match(/--paper: var\(--paper-dark\)/g) || []).length, 2);
  assert.equal((tokens.match(/^\s*--paper:\s*#/gm) || []).length, 1);
});

function rules(css) {
  const out = [];
  const walk = (source, media = '') => {
    let at = 0;
    while (at < source.length) {
      const open = source.indexOf('{', at);
      if (open < 0) break;
      let depth = 1;
      let end = open + 1;
      while (end < source.length && depth > 0) {
        if (source[end] === '{') depth += 1;
        else if (source[end] === '}') depth -= 1;
        end += 1;
      }
      const selector = source.slice(at, open).trim();
      const inside = source.slice(open + 1, end - 1);
      if (selector.startsWith('@')) walk(inside, selector.replace(/^@media\s*/, ''));
      else out.push({ selector, body: inside, media });
      at = end;
    }
  };
  walk(uncomment(css));
  return out;
}

test('the scheme mark offers the sun on a dark page and the moon on a light one, stored or from the system', () => {
  // The only selector shapes chrome.css may use for the two icons, with what each needs to apply and how specific it is.
  const shapes = {
    '.iyi-scheme-toggle': { applies: () => true, weight: 1 },
    ':root[data-theme="dark"] .iyi-scheme-toggle': { applies: ({ attr }) => attr === 'dark', weight: 2 },
    ':root:not([data-theme="light"], [data-theme="dark"]) .iyi-scheme-toggle': { applies: ({ attr, system }) => attr === undefined && system === 'dark', weight: 2, media: 'screen and (prefers-color-scheme: dark)' },
  };
  const found = rules(text('chrome.css')).filter((rule) => /\.iyi-to-(?:dark|light)\b/.test(rule.selector));
  assert.equal(found.length, 5, 'one base rule, one stored rule and one system rule for each icon that needs them');
  const shown = (icon, state) => {
    let winner = { display: 'inline', weight: 0 }; // an svg's own display when no rule speaks
    for (const rule of found) {
      const [, prefix, name] = /^(.*) \.iyi-to-(dark|light)$/.exec(rule.selector) || [];
      const shape = shapes[prefix];
      assert.ok(shape, `an icon selector this test does not know: ${rule.selector}`);
      assert.equal(rule.media, shape.media ?? '', `${rule.selector}: the media it sits in`);
      if (name === icon && shape.applies(state) && shape.weight >= winner.weight) winner = { display: /display:\s*(\w+)/.exec(rule.body)[1], weight: shape.weight };
    }
    return winner.display;
  };
  for (const system of ['light', 'dark']) {
    for (const attr of [undefined, 'light', 'dark']) {
      const dark = (attr || system) === 'dark';
      const label = `data-theme=${attr ?? 'unset'}, ${system} system`;
      assert.notEqual(shown(dark ? 'light' : 'dark', { attr, system }), 'none', `${label}: a ${dark ? 'dark page offers the sun' : 'light page offers the moon'}`);
      assert.equal(shown(dark ? 'dark' : 'light', { attr, system }), 'none', `${label}: and not the other`);
    }
  }
});

test('content.css is opt in by class, uses only kit tokens, and declares none', () => {
  const css = text('content.css');
  const all = rules(css);
  assert.ok(all.length > 40, 'the parser found the rules');
  for (const { selector } of all) {
    for (const part of selector.split(',').map((s) => s.trim())) assert.match(part, /\.iyi-[a-z]/, `bare selector: ${part}`);
  }
  const code = uncomment(css);
  assert.doesNotMatch(code, /(?:^|[{;\s])--[a-z0-9-]+\s*:/, 'declares a custom property');
  const declared = new Set([...uncomment(tokens + text('chrome.css')).matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const used = [...code.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]);
  assert.ok(used.length > 40);
  for (const name of used) assert.ok(declared.has(name), `${name} is not a kit token`);
  assert.doesNotMatch(code, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/, 'a colour that is not a token');
});

test('content.css carries iyi.dev\'s primitives at iyi.dev\'s values', () => {
  const css = rules(text('content.css'));
  const rule = (selector) => {
    const found = css.filter((r) => r.selector.split(',').map((s) => s.trim()).includes(selector));
    assert.ok(found.length > 0, `no rule for ${selector}`);
    return found.map((r) => r.body).join('\n');
  };
  assert.match(rule('.iyi-h1'), /font-weight: 700;[\s\S]*font-size: var\(--step-4\);[\s\S]*line-height: 1\.03;[\s\S]*letter-spacing: -0\.04em;/);
  assert.match(rule('.iyi-h2'), /font-weight: 750;[\s\S]*font-size: var\(--step-3\);/);
  assert.match(rule('.iyi-h3'), /font-weight: 650;[\s\S]*font-size: 20px;/);
  assert.match(rule('.iyi-button--brand'), /background: var\(--brand\);[\s\S]*color: var\(--on-brand\);/);
  assert.match(rule('.iyi-button--ghost'), /background: var\(--card\);[\s\S]*border-color: var\(--boundary\);/);
  assert.match(text('chrome.css'), /\.iyi-button \{[^}]*height: 44px;[^}]*border-radius: var\(--radius\);/);
  assert.match(rule('.iyi-eyebrow'), /font-size: 14px;[\s\S]*font-weight: 600;[\s\S]*color: var\(--brand-deep\);/);
  assert.match(rule('.iyi-card'), /border-radius: var\(--radius-lg\);[\s\S]*background: var\(--card\);/);
  assert.match(rule('.iyi-chip'), /border-radius: 999px;[\s\S]*font-family: var\(--font-mono\);/);
  assert.match(rule('.iyi-chip--ok'), /var\(--ok-soft\)[\s\S]*var\(--ok\)/);
  assert.match(rule('.iyi-chip--brand'), /var\(--brand-soft\)[\s\S]*var\(--brand-deep\)/);
  assert.match(rule('.iyi-chip--warn'), /var\(--warn-soft\)[\s\S]*var\(--warn\)/);
  assert.match(rule('.iyi-code'), /background: var\(--code\);[\s\S]*border-radius: 14px;/);
  assert.match(rule('.iyi-prose > p'), /margin: 0 0 1\.05em;[\s\S]*max-width: var\(--measure\);/);
  assert.match(rule('.iyi-prose > pre'), /margin: 0 0 1\.2em;/);
});

test('the sub-row partial and its search have the CSS they need', () => {
  const css = uncomment(text('chrome.css'));
  for (const selector of ['.iyi-subbar', '.iyi-subbar-inner', '.iyi-subbar-lead', '.iyi-subbar-links', '.iyi-subbar-end', '.iyi-subbar--sticky', '.iyi-search', '.iyi-search-field', '.iyi-search-input', '.iyi-search-key', '.iyi-search-button']) {
    assert.ok(css.includes(selector), selector);
  }
  assert.match(css, /\.iyi-search-input:focus \+ \.iyi-search-key/, 'the hint steps aside while the field is in use');
  assert.match(css, /@media \(min-width: 961px\) \{ \.iyi-subbar-inner:not\(:has\(\.iyi-search\)\):has\(\.iyi-subbar-end\) \.iyi-subbar-lead/, 'a row with an end and no search keeps its end on the row');
});

test('sync rejects drift and reserved app styles', () => {
  const temp = mkdtempSync(join(tmpdir(), 'iyi-chrome-test-'));
  const copy = join(temp, 'chrome');
  const sync = join(copy, 'sync.sh');
  const run = (...args) => spawnSync('sh', [sync, ...args], { encoding: 'utf8' });
  try {
    cpSync(kit, copy, { recursive: true });
    execFileSync('sh', [sync, 'lock', copy, '0123456789abcdef0123456789abcdef01234567']);
    assert.equal(run('check', copy).status, 0);
    const css = join(temp, 'app.css');
    const clean = text('chrome.css');
    appendFileSync(join(copy, 'chrome.css'), 'x');
    assert.equal(run('check', copy).status, 1);
    writeFileSync(join(copy, 'chrome.css'), clean);
    writeFileSync(join(copy, 'extra'), 'x');
    assert.equal(run('check', copy).status, 1);
    rmSync(join(copy, 'extra'));
    rmSync(join(copy, 'theme.js'));
    assert.equal(run('check', copy).status, 1);
    writeFileSync(join(copy, 'theme.js'), text('theme.js'));
    for (const added of ['content.css', 'subbar.html', 'search.html', 'CONFORMANCE_REQUIRED']) {
      const body = readFileSync(join(copy, added));
      rmSync(join(copy, added));
      assert.equal(run('check', copy).status, 1, `${added} is part of the manifest`);
      writeFileSync(join(copy, added), body);
    }
    const lock = readFileSync(join(copy, 'chrome.lock'), 'utf8');
    writeFileSync(join(copy, 'chrome.lock'), lock.replace('https://github.com/iyilang/website', 'https://github.com/example/fork'));
    assert.equal(run('check', copy).status, 1);
    writeFileSync(join(copy, 'chrome.lock'), lock);
    writeFileSync(css, ':root { --paper: red; }');
    assert.equal(run('check', copy, css).status, 1);
    writeFileSync(css, '.iyi-masthead { color: red; }');
    assert.equal(run('check', copy, css).status, 1);
    writeFileSync(css, '.iyi-button--brand { color: red; }');
    assert.equal(run('check', copy, css).status, 1, 'the content layer is reserved too');
    writeFileSync(css, '.cta { background: var(--brand); }');
    assert.equal(run('check', copy, css).status, 0, 'using a kit token is fine');
    for (const old of [':root:not([data-theme="light"]) { --x: 1; }', ":root:not([data-theme='light']){--x:1}", '@media screen { :root:not( [data-theme=light] ) { --x: 1; } }']) {
      writeFileSync(css, old);
      const refused = run('check', copy, css);
      assert.equal(refused.status, 1, `${old} makes dark the default`);
      assert.match(refused.stderr, /makes dark the default/);
    }
    writeFileSync(css, ':root[data-theme="dark"] { --x: 1; }\n@media screen and (prefers-color-scheme: dark) { :root:not([data-theme="light"], [data-theme="dark"]) { --x: 1; } }');
    assert.equal(run('check', copy, css).status, 0, 'the three states are what a consumer should write');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('sync version agrees with the monitor, ignores the file that names it, and follows every other byte', () => {
  const temp = mkdtempSync(join(tmpdir(), 'iyi-chrome-version-'));
  const copy = join(temp, 'chrome');
  const sync = join(copy, 'sync.sh');
  const version = () => execFileSync('sh', [sync, 'version', copy], { encoding: 'utf8' }).trim();
  try {
    cpSync(kit, copy, { recursive: true });
    assert.match(version(), /^[0-9a-f]{12}$/);
    assert.equal(version(), kitVersion(kit), 'the shell and the monitor count the same files');
    execFileSync('sh', [sync, 'lock', copy, '0123456789abcdef0123456789abcdef01234567']);
    assert.deepEqual(readFileSync(join(copy, 'chrome.lock'), 'utf8').split('\n').slice(3, -1), kitManifest(copy), 'and the lock lists what the monitor lists');
    assert.equal(version(), kitVersion(kit), 'the lock is not part of the kit');
    writeFileSync(join(copy, 'CONFORMANCE_REQUIRED'), `${kitVersion(kit)}\n`);
    assert.equal(version(), kitVersion(kit), 'naming a version does not change it');
    appendFileSync(join(copy, 'content.css'), '\n');
    assert.notEqual(version(), kitVersion(kit));
    assert.equal(version(), kitVersion(copy));
    assert.equal(spawnSync('sh', [sync, 'version'], { encoding: 'utf8' }).status, 1);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
