import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '..');
const kit = join(root, 'chrome');
const text = (file) => readFileSync(join(kit, file), 'utf8');
const html = ['head.html', 'masthead.html', 'footer.html'];

test('partials and assets satisfy the render contract', () => {
  for (const file of html) {
    const body = text(file);
    for (const [, placeholder] of body.matchAll(/\{\{([^}]+)\}\}/g)) assert.ok(['chrome', 'footer'].includes(placeholder));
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

function browser(hostname, protocol, initialCookie, storage) {
  let cookie = initialCookie;
  const writes = [];
  const root = { dataset: {} };
  const listeners = {};
  const scheme = { addEventListener(type, fn) { listeners.scheme = fn; } };
  const menu = { addEventListener() {}, setAttribute() {}, focus() {} };
  const nav = { addEventListener() {} };
  const masthead = { dataset: {}, querySelector(selector) { return selector === '.iyi-scheme-toggle' ? scheme : selector === '.iyi-menu-toggle' ? menu : nav; } };
  const meta = { content: '' };
  const document = {
    documentElement: root,
    get cookie() { return cookie; },
    set cookie(value) { writes.push(value); cookie = value.split(';')[0]; },
    head: { appendChild() {} }, createElement() { return meta; },
    querySelector(selector) { return selector === '.iyi-masthead' ? masthead : meta; },
    addEventListener() {}, visibilityState: 'visible',
  };
  const context = vm.createContext({ document, location: { hostname, protocol }, localStorage: { getItem: (key) => storage[key] || null }, getComputedStyle: () => ({ getPropertyValue: () => '#fff' }), window: { addEventListener() {} } });
  vm.runInContext(text('theme.js'), context);
  vm.runInContext(text('chrome.js'), context);
  return { root, writes, listeners };
}

test('theme cookie attributes and legacy adoption', () => {
  for (const [host, protocol, suffix] of [
    ['iyi.dev', 'https:', '; Domain=iyi.dev; Secure'],
    ['docs.iyi.dev', 'https:', '; Domain=iyi.dev; Secure'],
    ['notiyi.dev', 'https:', '; Secure'],
    ['localhost', 'http:', ''],
  ]) {
    const b = browser(host, protocol, '', { 'iyi-guides-theme': 'light' });
    assert.equal(b.root.dataset.theme, 'light');
    assert.equal(b.writes[0], `iyi-theme=light; Path=/; Max-Age=31536000; SameSite=Lax${suffix}`);
    b.listeners.scheme();
    assert.equal(b.writes[1], `iyi-theme=dark; Path=/; Max-Age=31536000; SameSite=Lax${suffix}`);
  }
  assert.equal(browser('localhost', 'http:', 'iyi-theme=dark', { 'iyi-theme': 'light' }).root.dataset.theme, 'dark');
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
    const lock = readFileSync(join(copy, 'chrome.lock'), 'utf8');
    writeFileSync(join(copy, 'chrome.lock'), lock.replace('https://github.com/iyilang/website', 'https://github.com/example/fork'));
    assert.equal(run('check', copy).status, 1);
    writeFileSync(join(copy, 'chrome.lock'), lock);
    writeFileSync(css, ':root { --paper: red; }');
    assert.equal(run('check', copy, css).status, 1);
    writeFileSync(css, '.iyi-masthead { color: red; }');
    assert.equal(run('check', copy, css).status, 1);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
