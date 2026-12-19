// Tests for scripts/chrome-live.mjs. The sites are a fake fetch built from the
// kit's own partials, so a change to a partial that the monitor cannot follow
// fails here, and no test ever reaches the network: a URL the fake does not
// know throws, the way a refused connection does. `chrome.test.mjs` imports
// this file, which is how the existing `postbuild` command runs it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ASSET_FILES, KIT_DIR, PROPERTIES, createFetcher, fails, FetchFailure, kitManifest, kitVersion, loadKit, modeFor, normalize, requiredVersion, run,
} from './chrome-live.mjs';

const kit = loadKit();
const partial = (file) => readFileSync(join(KIT_DIR, file), 'utf8');
const fill = (text, slots) => Object.entries(slots).reduce((out, [name, value]) => out.replaceAll(`{{${name}}}`, value), text);
const nothing = async () => {};
const quiet = () => {};

/* The five properties in miniature: one bundled, three that serve the kit under
 * three different prefixes, and one with no sub-row. */
const SITES = [
  { name: 'site', origin: 'https://site.test', assets: 'bundled', subbar: 'none', pages: ['/', '/why/', { path: '/gone/', status: 404 }] },
  { name: 'guides', origin: 'https://guides.test', assets: 'served', subbar: 'optional', pages: ['/', '/search?q=x'] },
  { name: 'docs', origin: 'https://docs.test', assets: 'served', subbar: 'optional', pages: ['/'] },
  { name: 'try', origin: 'https://try.test', assets: 'served', subbar: 'none', pages: ['/'] },
];
const PREFIX = { guides: '/assets/chrome-0123456789ab', docs: '/chrome', try: 'https://try.test/chrome' };
// What a minifier does that matters here: comments and spacing go, and so does the semicolon after a block's last declaration.
const minify = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').replace(/\s*([{}:;,])\s*/g, '$1').replace(/;\}/g, '}');
const BUNDLE = minify(['fonts.css', 'tokens.css', 'chrome.css', 'content.css'].map((file) => kit.text[file]).join('\n'));
// A bundler hashes every file's name: mascot-28.webp becomes mascot-28.AbCd1_Ef.webp.
const hashed = (name) => name.replace(/(\.[a-z0-9]+)$/, '.AbCd1_Ef$1');

function subbar(property) {
  const search = fill(partial('search.html'), { placeholder: 'Search', query: '' });
  return fill(partial('subbar.html'), {
    label: 'Documentation', lead: '<ul class="iyi-subbar-links"><li><a href="/browse" aria-current="page">Browse</a></li></ul>', search, end: '',
  });
}

// The pair of metas a page that loads head.html has, and that iyi.dev's layout ships beside its own bundles.
const THEME_METAS = kit.themeColors.map((m) => `<meta name="theme-color" media="${m.media}" content="${m.content}">`).join('');

function pageHtml(property, path) {
  const bundled = property.assets === 'bundled';
  const head = bundled
    ? `${THEME_METAS}<script>${kit.text['theme.js']}</script><link rel="stylesheet" href="/_astro/Page.A1b2C3d4.css"><script type="module" src="/_astro/Page.astro.TcmkkWoB.js"></script>`
    : fill(partial('head.html'), { chrome: PREFIX[property.name] });
  let masthead = bundled
    ? partial('masthead.html').replace(/\{\{chrome\}\}\/([^\s"',<>]+)/g, (_, name) => `/_astro/${hashed(name)}`)
    : fill(partial('masthead.html'), { chrome: PREFIX[property.name] });
  if (path.startsWith('/why')) masthead = masthead.replace('data-nav="why"', 'data-nav="why" aria-current="page"');
  let footer = partial('footer.html').replace('{{footer}}', '<span>checked &amp; built</span><a href="/x">x</a>');
  footer = bundled
    ? footer.replace(/\{\{chrome\}\}\/([^\s"',<>]+)/g, (_, name) => `/_astro/${hashed(name)}`)
    : fill(footer, { chrome: PREFIX[property.name] });
  const row = property.subbar === 'none' ? '' : subbar(property);
  const main = property.name === 'guides' ? '<div class="frame"><aside>toc</aside><main id="main"><h1>Hi</h1></main></div>' : '<main id="main"><h1>Hi</h1></main>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title>${head}</head><body>${masthead}\n${row}\n${main}\n${footer}</body></html>`;
}

/** A fake fetch over the five properties. `tweak` bends one thing at a time. */
function web(properties = SITES, tweak = {}) {
  const files = new Map();
  const calls = [];
  const put = (url, body, status = 200) => files.set(url, { body, status });
  for (const property of properties) {
    for (const entry of property.pages) {
      const { path, status = 200 } = typeof entry === 'string' ? { path: entry } : entry;
      const html = pageHtml(property, path);
      put(new URL(path, property.origin).href, tweak.page ? tweak.page(property, path, html) : html, status);
    }
    if (property.assets === 'served') {
      for (const file of ASSET_FILES) {
        const served = tweak.asset ? tweak.asset(property, file, kit.text[file]) : undefined;
        const prefix = PREFIX[property.name];
        put(new URL(`${prefix}/${file}`, property.origin).href, served?.body ?? kit.text[file], served?.status ?? 200);
      }
    } else {
      const css = tweak.css ? tweak.css(BUNDLE) : BUNDLE;
      put(new URL('/_astro/Page.A1b2C3d4.css', property.origin).href, css);
    }
  }
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const hit = files.get(String(url));
    if (!hit) throw new TypeError(`fetch failed: ${url}`);
    if (hit.body instanceof Error) throw hit.body;
    return new Response(hit.body, { status: hit.status });
  };
  return { files, calls, fetchImpl, put };
}

const check = (tweak, options = {}) => {
  const site = web(options.properties ?? SITES, tweak);
  return run({ kit, properties: options.properties ?? SITES, fetchImpl: site.fetchImpl, sleep: nothing, mode: 'enforce', log: quiet, ...options }).then((result) => ({ ...result, site }));
};
const names = (result) => result.findings.map((f) => `${f.class}:${f.property}${f.file ? `:${f.file}` : ''}`);

test('the kit as it stands conforms, and the monitor only ever sends GET', async () => {
  const result = await check();
  assert.deepEqual(result.findings, []);
  assert.equal(result.exitCode, 0);
  assert.ok(result.site.calls.length > 20);
  for (const { url, init } of result.site.calls) {
    assert.match(url, /^https:\/\/[a-z]+\.test\//);
    assert.equal(init.method, 'GET');
    for (const forbidden of ['body', 'credentials']) assert.ok(!(forbidden in init), `${forbidden} in a request`);
    assert.deepEqual(Object.keys(init.headers), ['user-agent']);
  }
});

test('the real property list is well formed', () => {
  assert.deepEqual(PROPERTIES.map((p) => p.name), ['iyi.dev', 'guides', 'packs', 'docs', 'try']);
  for (const property of PROPERTIES) {
    assert.match(property.origin, /^https:\/\/[a-z.]+$/);
    assert.ok(['served', 'bundled'].includes(property.assets));
    assert.ok(['none', 'optional'].includes(property.subbar));
    assert.ok(property.pages.length >= 3);
    assert.ok(property.pages.some((entry) => typeof entry === 'object' && entry.status === 404), `${property.name} has no 404 page`);
  }
  assert.deepEqual(PROPERTIES.filter((p) => p.subbar === 'none').map((p) => p.name), ['iyi.dev', 'try']);
  assert.deepEqual(PROPERTIES.filter((p) => p.assets === 'bundled').map((p) => p.name), ['iyi.dev']);
});

test('an asset that is not the kit is an asset finding, on every page that loads it', async () => {
  const result = await check({ asset: (property, file, bytes) => (property.name === 'guides' && file === 'theme.js' ? { body: `${bytes}// stale` } : undefined) });
  assert.deepEqual(names(result), ['asset:guides:theme.js']);
  assert.match(result.findings[0].message, /theme\.js at \/assets\/chrome-0123456789ab\/theme\.js is not chrome\/theme\.js \(served [0-9a-f]{8}, kit [0-9a-f]{8}\)/);
  assert.equal(result.findings[0].urls.length, 2);
  assert.equal(result.exitCode, 1);
});

test('every one of the six kit files is compared', async () => {
  for (const file of ASSET_FILES) {
    const result = await check({ asset: (property, name, bytes) => (property.name === 'docs' && name === file ? { body: `${bytes} ` } : undefined) });
    assert.deepEqual(names(result), [`asset:docs:${file}`], file);
  }
});

test('a kit file the site answers 404 for, or never references, is a finding', async () => {
  const gone = await check({ asset: (property, file) => (property.name === 'try' && file === 'content.css' ? { body: 'Not found', status: 404 } : undefined) });
  assert.deepEqual(names(gone), ['asset:try:content.css']);
  assert.match(gone.findings[0].message, /answered 404/);
  const unlinked = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace(/<link[^>]*content\.css">\s*/, '') : html) });
  assert.deepEqual(names(unlinked), ['asset:docs:content.css']);
  assert.match(unlinked.findings[0].message, /content\.css is not referenced by the page/);
});

test('the masthead and the footer are the partials, and only a prefix, the current page and the footer slot may differ', async () => {
  assert.deepEqual((await check()).findings, []);
  const label = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace('>Guides</a>', '>Guide</a>') : html) });
  assert.deepEqual(names(label), ['markup:docs']);
  assert.match(label.findings[0].message, /^masthead differs from masthead\.html, first difference at \d+/);
  const link = await check({ page: (property, path, html) => (property.name === 'try' ? html.replaceAll('https://forum.iyi.dev/', 'https://forum.example.com/') : html) });
  assert.deepEqual(names(link), ['markup:try', 'markup:try']);
  assert.deepEqual(link.findings.map((f) => f.message.split(' ')[0]).sort(), ['footer', 'masthead']);
  const colophon = await check({ page: (property, path, html) => (property.name === 'site' ? html.replace('Turkish for good', 'Turkish for fine') : html) });
  assert.deepEqual(names(colophon), ['markup:site']);
  assert.match(colophon.findings[0].message, /^footer opens differently/);
  const tail = await check({ page: (property, path, html) => (property.name === 'guides' ? html.replace('</div></div></footer>', '</div></footer>') : html) });
  assert.ok(names(tail).includes('markup:guides'));
  assert.match(tail.findings[0].message, /^footer closes differently/);
});

test('the theme-color metas are the pair head.html ships: a consumer\'s own beside it, none, or another colour is a finding', async () => {
  assert.deepEqual(kit.themeColors.map((m) => m.media), ['(prefers-color-scheme: dark)', '(prefers-color-scheme: light)'], 'the premise: the kit ships a pair');
  assert.deepEqual((await check()).findings, [], 'every property, the bundled one included, carries the pair as it stands');
  // An edit that changed nothing would pass for the right reason of a wrong test, so each says so when it did.
  const edit = (name, change) => ({
    page: (property, path, html) => {
      if (property.name !== name) return html;
      const changed = change(html);
      assert.notEqual(changed, html, `the edit changed nothing on ${name} ${path}`);
      return changed;
    },
  });
  const own = await check(edit('docs', (html) => html.replace('</head>', '<meta name="theme-color" content="#111111"></head>')));
  assert.deepEqual(names(own), ['markup:docs'], 'a third, the consumer\'s own');
  assert.match(own.findings[0].message, /^theme-color metas are .*#111111.*, not the pair head\.html ships/);
  const none = await check(edit('guides', (html) => html.replaceAll(/<meta name="theme-color"[^>]*>/g, '')));
  assert.deepEqual(names(none), ['markup:guides'], 'the same finding on two pages is one finding');
  assert.equal(none.findings[0].urls.length, 2);
  assert.match(none.findings[0].message, /^theme-color metas are none, not the pair/);
  const colour = await check(edit('try', (html) => html.replace(/(media="\(prefers-color-scheme: light\)" content=")#ffffff/, '$1#fff')));
  assert.deepEqual(names(colour), ['markup:try']);
  const unconditional = await check(edit('site', (html) => html.replace(/ media="\(prefers-color-scheme: dark\)"/, '')));
  assert.deepEqual(names(unconditional), ['markup:site'], 'a meta that is not keyed to a scheme is read for both');
  const reordered = await check(edit('docs', (html) => html.replace(/(<meta name="theme-color"[^>]*>)\s*(<meta name="theme-color"[^>]*>)/, '$2$1')));
  assert.deepEqual(reordered.findings, [], 'two queries that cannot both match have no order a browser sees');
  const duplicate = await check(edit('try', (html) => html.replace('</head>', `${THEME_METAS}</head>`)));
  assert.deepEqual(names(duplicate), ['markup:try'], 'the kit\'s own pair twice is two too many');
});

test('a bundler hashing the kit images is not drift, and a different image is', () => {
  const partialMasthead = normalize(kit.masthead, kit.assetNames);
  const bundled = kit.masthead.replace(/\{\{chrome\}\}\/([^\s"',<>]+)/g, (_, name) => `/_astro/${hashed(name)}`);
  assert.equal(normalize(bundled, kit.assetNames), partialMasthead);
  const absolute = fill(kit.masthead, { chrome: 'https://cdn.example/x/chrome' });
  assert.equal(normalize(absolute, kit.assetNames), partialMasthead);
  assert.notEqual(normalize(fill(kit.masthead, { chrome: '/c' }).replace('mascot-28.webp 1x', 'mascot-29.webp 1x'), kit.assetNames), partialMasthead);
});

test('structure: the sub-row sits after the masthead and before main', async () => {
  const row = (property) => subbar(property);
  const insideMain = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace(row(property), '').replace('<main id="main">', `<main id="main">${row(property)}`) : html) });
  assert.deepEqual(names(insideMain), ['structure:docs']);
  assert.match(insideMain.findings[0].message, /sub-row comes after main starts/);
  const first = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace(row(property), '').replace('<body>', `<body>${row(property)}`) : html) });
  assert.deepEqual(names(first), ['structure:docs']);
  assert.match(first.findings[0].message, /sub-row comes before the masthead ends/);
  const after = await check({ page: (property, path, html) => (property.name === 'guides' ? html.replace(row(property), '').replace('</body>', `${row(property)}</body>`) : html) });
  assert.ok(names(after).includes('structure:guides'));
  const two = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace(row(property), row(property) + row(property)) : html) });
  assert.deepEqual(names(two), ['structure:docs']);
  assert.match(two.findings[0].message, /2 sub-rows, want at most one/);
});

test('structure: a sub-row is found by class token, so a wrapper and an inner part are not mistaken for one', async () => {
  const lookalike = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('<main id="main">', '<main id="main"><div class="iyi-subbar-inner not-iyi-subbar"></div>') : html) });
  assert.deepEqual(lookalike.findings, []);
  const script = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('</head>', '<script>const x = \'<div class="iyi-subbar">\';</script></head>') : html) });
  assert.deepEqual(script.findings, []);
});

test('structure: iyi.dev and try have no sub-row', async () => {
  const withRow = (name) => ({ page: (property, path, html) => (property.name === name ? html.replace('</header>', `</header>${subbar(property)}`) : html) });
  for (const name of ['site', 'try']) {
    const result = await check(withRow(name));
    assert.ok(names(result).every((entry) => entry === `structure:${name}`), names(result).join());
    assert.match(result.findings[0].message, /must not have one/);
  }
  const without = await check({ page: (property, path, html) => (property.name === 'docs' ? html.replace(subbar(property), '') : html) });
  assert.deepEqual(without.findings, [], 'a property that may have a sub-row may also have none');
});

test('structure: one main, after the masthead, before the footer', async () => {
  const noMain = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('<main id="main">', '<main>') : html) });
  assert.match(noMain.findings.map((f) => f.message).join('|'), /0 main elements/);
  const twoMain = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('</main>', '</main><main id="main"></main>') : html) });
  assert.match(twoMain.findings.map((f) => f.message).join('|'), /2 main elements/);
  const early = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('<body>', '<body><main id="main"></main>').replace('<main id="main"><h1>Hi</h1></main>', '') : html) });
  assert.match(early.findings.map((f) => f.message).join('|'), /main starts before the masthead ends/);
  const noMasthead = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace(/<a class="iyi-skip"[\s\S]*<\/header>/, '') : html) });
  assert.match(noMasthead.findings.map((f) => f.message).join('|'), /no masthead/);
  const noSkip = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('<a class="iyi-skip" href="#main">Skip to content</a>', '') : html) });
  assert.match(noSkip.findings.map((f) => f.message).join('|'), /no skip link/);
  const noFooter = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace(/<footer[\s\S]*<\/footer>/, '') : html) });
  assert.match(noFooter.findings.map((f) => f.message).join('|'), /no footer/);
  const footerFirst = await check({ page: (property, path, html) => {
    if (property.name !== 'try') return html;
    const footer = /<footer[\s\S]*<\/footer>/.exec(html)[0];
    return html.replace(footer, '').replace('<main id="main">', `${footer}<main id="main">`);
  } });
  assert.match(footerFirst.findings.map((f) => f.message).join('|'), /footer comes before main/);
});

test('fetch: a page that cannot be fetched, or answers the wrong status, fails whatever the mode', async () => {
  const down = await check({ page: (property, path, html) => (property.name === 'docs' ? new TypeError('connect ECONNREFUSED') : html) }, { mode: 'report' });
  assert.deepEqual(names(down), ['fetch:docs']);
  assert.match(down.findings[0].message, /ECONNREFUSED/);
  assert.equal(down.exitCode, 1);
  const servedOk = web(SITES);
  servedOk.put('https://site.test/gone/', pageHtml(SITES[0], '/gone/'), 200);
  const status = await run({ kit, properties: SITES, fetchImpl: servedOk.fetchImpl, sleep: nothing, mode: 'report', log: quiet });
  assert.deepEqual(names(status), ['fetch:site']);
  assert.match(status.findings[0].message, /answered 200, want 404/);
  assert.equal(status.exitCode, 1);
  const broken = web(SITES);
  broken.put('https://guides.test/', 'Bad gateway', 502);
  const five = await run({ kit, properties: SITES, fetchImpl: broken.fetchImpl, sleep: nothing, mode: 'report', log: quiet });
  assert.deepEqual(names(five), ['fetch:guides']);
  assert.match(five.findings[0].message, /answered 502, want 200/);
  assert.equal(five.exitCode, 1);
});

test('fetch: a kit file that cannot be fetched is a fetch finding, not a pass', async () => {
  const result = await check({ asset: (property, file) => (property.name === 'try' && file === 'chrome.js' ? { body: new TypeError('socket hang up') } : undefined) }, { mode: 'report' });
  assert.deepEqual(names(result), ['fetch:try:chrome.js']);
  assert.equal(result.exitCode, 1);
});

test('the fetcher retries a hiccup, waits longer each time, and gives up loudly', async () => {
  const waits = [];
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('reset');
    return new Response('ok');
  };
  const got = await createFetcher({ fetchImpl: flaky, sleep: async (ms) => waits.push(ms) }).page('https://x.test/');
  assert.equal(got.body.toString(), 'ok');
  assert.deepEqual(waits, [500, 2000]);
  const dead = createFetcher({ fetchImpl: async () => { throw new TypeError('reset'); }, sleep: nothing });
  await assert.rejects(dead.page('https://x.test/'), (error) => error instanceof FetchFailure && /x\.test\/: reset/.test(error.message));
  let five = 0;
  const unwell = createFetcher({ fetchImpl: async () => { five += 1; return new Response('no', { status: 503 }); }, sleep: nothing });
  assert.equal((await unwell.page('https://x.test/')).status, 503);
  assert.equal(five, 3);
  let fetched = 0;
  const cached = createFetcher({ fetchImpl: async () => { fetched += 1; return new Response('a'); }, sleep: nothing });
  await Promise.all([cached.asset('https://x.test/a.css'), cached.asset('https://x.test/a.css')]);
  assert.equal(fetched, 1);
});

test('iyi.dev compiles the kit into bundles, so it is compared where bytes survive', async () => {
  const theme = await check({ page: (property, path, html) => (property.name === 'site' ? html.replace(/<script>[\s\S]*?<\/script>/, `<script>${kit.text['theme.js']}\n</script>`) : html) });
  assert.deepEqual(names(theme), ['asset:site:theme.js']);
  assert.match(theme.findings[0].message, /no inline script is chrome\/theme\.js, byte for byte/);
  const token = await check({ css: (css) => css.replace('--paper-dark:', '--paper-dim:') });
  assert.deepEqual(names(token), ['asset:site:tokens.css']);
  assert.match(token.findings[0].message, /lack 1 of \d+ things chrome\/tokens\.css declares \(--paper-dark\)/);
  const osFollow = await check({ css: (css) => css.replaceAll('prefers-color-scheme', 'prefers-contrast') });
  assert.deepEqual(names(osFollow), ['asset:site:tokens.css'], 'a bundle from before the system-following switch');
  assert.match(osFollow.findings[0].message, /@media screen and \(prefers-color-scheme: dark\)/);
  const oldSwitch = await check({ css: (css) => css.replace(':root:not([data-theme="light"],[data-theme="dark"])', ':root:not([data-theme="light"])') });
  assert.deepEqual(names(oldSwitch), ['asset:site:tokens.css']);
  assert.match(oldSwitch.findings[0].message, /:root:not\(\[data-theme="light"\], \[data-theme="dark"\]\)/);
  const unquoted = await check({ css: (css) => css.replaceAll('"', '') });
  assert.deepEqual(unquoted.findings, [], 'what a minifier does to quotes is not drift');
  const cls = await check({ css: (css) => css.replaceAll('.iyi-button--brand', '.button-brand') });
  assert.deepEqual(names(cls), ['asset:site:content.css']);
  assert.match(cls.findings[0].message, /\.iyi-button--brand/);
  const prefix = await check({ css: (css) => css.replaceAll('.iyi-search-key', '.iyi-search-keys') });
  assert.deepEqual(names(prefix), ['asset:site:chrome.css'], 'a longer class name is not the shorter one');
  const font = await check({ css: (css) => css.replaceAll('JetBrains Mono Variable', 'Mono') });
  assert.deepEqual(names(font), ['asset:site:fonts.css']);
  const sheetGone = await check({ css: () => '' });
  assert.deepEqual(names(sheetGone).sort(), ['asset:site:chrome.css', 'asset:site:content.css', 'asset:site:fonts.css', 'asset:site:tokens.css']);
});

test('report mode lets kit drift through and never lets structure or fetch through', async () => {
  const drift = { asset: (property, file, bytes) => (file === 'tokens.css' ? { body: `${bytes}x` } : undefined), page: (property, path, html) => (property.name === 'docs' ? html.replace('>Docs</a>', '>Documents</a>') : html) };
  const report = await check(drift, { mode: 'report' });
  assert.deepEqual([...new Set(report.findings.map((f) => f.class))].sort(), ['asset', 'markup']);
  assert.equal(report.exitCode, 0);
  assert.equal((await check(drift, { mode: 'enforce' })).exitCode, 1);
  const hard = await check({ page: (property, path, html) => (property.name === 'try' ? html.replace('<main id="main">', '<main>') : html) }, { mode: 'report' });
  assert.equal(hard.exitCode, 1);
  assert.deepEqual(['asset', 'markup'].map((cls) => fails({ class: cls }, 'report')), [false, false]);
  assert.deepEqual(['structure', 'fetch'].map((cls) => fails({ class: cls }, 'report')), [true, true]);
});

test('the mode is the kit\'s own: enforced only when CONFORMANCE_REQUIRED names this kit', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'iyi-live-test-'));
  const copy = join(temp, 'chrome');
  try {
    cpSync(KIT_DIR, copy, { recursive: true });
    const required = join(copy, 'CONFORMANCE_REQUIRED');
    writeFileSync(required, '');
    assert.equal(requiredVersion(copy), null);
    assert.equal(modeFor(loadKit(copy)), 'report');
    writeFileSync(required, '# nothing yet\n\n');
    assert.equal(requiredVersion(copy), null);
    writeFileSync(required, `# ready\n${kitVersion(copy)}  # the version\n`);
    assert.equal(requiredVersion(copy), kitVersion(copy));
    assert.equal(kitVersion(copy), kitVersion(KIT_DIR), 'naming a version does not change it');
    assert.equal(modeFor(loadKit(copy)), 'enforce');
    assert.equal(modeFor(loadKit(copy), 'report'), 'report', 'a flag wins');
    // The kit moves on: the name no longer matches, so the monitor drops back to reporting.
    writeFileSync(join(copy, 'content.css'), `${readFileSync(join(copy, 'content.css'), 'utf8')}\n.iyi-extra { color: red; }\n`);
    assert.notEqual(kitVersion(copy), requiredVersion(copy));
    assert.equal(modeFor(loadKit(copy)), 'report');
    writeFileSync(required, 'not-a-version\n');
    assert.throws(() => requiredVersion(copy), /must be empty or hold one kit version/);
    writeFileSync(required, `${kitVersion(copy)}\n${kitVersion(copy)}\n`);
    assert.throws(() => requiredVersion(copy), /must be empty or hold one kit version/);
    rmSync(required);
    assert.equal(requiredVersion(copy), null);
    const committed = requiredVersion(KIT_DIR);
    assert.ok(committed === null || /^[0-9a-f]{12}$/.test(committed), 'the committed file is well formed');
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('a run with no flag takes its mode from the kit and says so', async () => {
  const lines = [];
  const site = web(SITES, { asset: (property, file, bytes) => (file === 'chrome.css' ? { body: `${bytes} ` } : undefined) });
  const result = await run({ kit: { ...kit, required: null }, properties: SITES, fetchImpl: site.fetchImpl, sleep: nothing, log: (line) => lines.push(line) });
  assert.equal(result.mode, 'report');
  assert.equal(result.exitCode, 0);
  assert.match(lines[0], new RegExp(`^chrome-live: kit ${kit.version}, report mode \\(CONFORMANCE_REQUIRED names no version\\)$`));
  assert.ok(lines.some((line) => /note \[asset\] chrome\.css at /.test(line)));
  assert.match(lines.at(-1), /^chrome-live: 3 findings, 0 failing$/);
  const enforced = await run({ kit: { ...kit, required: kit.version }, properties: SITES, fetchImpl: site.fetchImpl, sleep: nothing, log: (line) => lines.push(line) });
  assert.equal(enforced.mode, 'enforce');
  assert.equal(enforced.exitCode, 1);
  assert.ok(lines.some((line) => /FAIL \[asset\] chrome\.css at /.test(line)));
});

test('the kit version is the digest of the manifest chrome.lock carries', () => {
  const manifest = kitManifest(KIT_DIR);
  assert.ok(manifest.some((line) => line.endsWith('  CONFORMANCE_REQUIRED')));
  assert.ok(manifest.some((line) => line.endsWith('  fonts/mona-sans-latin-wdth-normal.woff2')));
  assert.ok(!manifest.some((line) => line.endsWith('chrome.lock')));
  const sorted = manifest.map((line) => line.slice(66));
  assert.deepEqual(sorted, [...sorted].sort());
  assert.match(kitVersion(KIT_DIR), /^[0-9a-f]{12}$/);
});
