#!/usr/bin/env node
// The live conformance monitor for the iyi chrome kit.
//
// `chrome/` is vendored into guides, packs, docs and try, and compiled into
// iyi.dev. `chrome.lock` and `sync.sh check` keep each copy's bytes honest in
// its own repository, and say nothing about what is actually being served: a
// consumer can lag the kit, an image pin can lag the consumer, and four
// separate renderers produce the same masthead from the same partials. This is
// the one check that looks at the sites themselves.
//
// It fetches a few representative pages of each property (`PROPERTIES`, below,
// edit freely) with GET and nothing else, and compares what comes back with
// this repository's `chrome/`. Findings come in four classes:
//
//   asset      a served kit file is not the kit's bytes, or a page never
//              references it
//   markup     the masthead or the footer is not the partial, once the
//              `{{chrome}}` prefix, `aria-current` and the footer slot are set
//              aside, or the page's `theme-color` metas are not the pair
//              `head.html` ships (a second one of a consumer's own, or none)
//   structure  the document order is not masthead, at most one sub-row, one
//              `<main id="main">`, footer, or a property has a sub-row it
//              must not have
//   fetch      a page or an asset could not be fetched
//
// Structure and fetch findings always fail the run. Asset and markup findings
// fail it only when `chrome/CONFORMANCE_REQUIRED` names the current kit
// version: until every consumer has synced and deployed a change, the kit is
// ahead of them and reporting that is the honest outcome, failing on it would
// only make the nightly red for days. `chrome/README.md` has the rest.
//
//   node scripts/chrome-live.mjs                 compare, in the mode the kit says
//   node scripts/chrome-live.mjs --version       print the kit version and stop
//   node scripts/chrome-live.mjs --enforce       fail on every finding
//   node scripts/chrome-live.mjs --report        fail only on structure and fetch
//   node scripts/chrome-live.mjs --only docs     one property (repeatable)

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
export const KIT_DIR = resolve(here, "..", "chrome");

/**
 * Where to look.
 *
 * `pages` are fetched with GET. A bare path is expected to answer 200; an
 * object names another status, because a 404 is its own template and is part
 * of the chrome. `assets: "served"` means the property serves the kit's files at
 * their own URLs, so each is compared byte for byte. `"bundled"` means the
 * kit is compiled into hashed bundles (iyi.dev), so only what survives that is
 * compared. `subbar: "none"` means the property has no second row.
 */
export const PROPERTIES = [
  {
    name: "iyi.dev",
    origin: "https://iyi.dev",
    assets: "bundled",
    subbar: "none",
    pages: ["/", "/why/", "/agents/", "/blog/", "/install/", { path: "/chrome-live-404/", status: 404 }],
  },
  {
    name: "guides",
    origin: "https://guides.iyi.dev",
    assets: "served",
    subbar: "optional",
    pages: ["/", "/guides", "/about", "/search?q=iyi", { path: "/chrome-live-404", status: 404 }],
  },
  {
    name: "packs",
    origin: "https://packs.iyi.dev",
    assets: "served",
    subbar: "optional",
    pages: ["/", "/applications", "/about", "/search?q=json", { path: "/chrome-live-404", status: 404 }],
  },
  {
    name: "docs",
    origin: "https://docs.iyi.dev",
    assets: "served",
    subbar: "optional",
    pages: ["/", "/std", "/browse", "/packages", "/search?q=json", "/std/json", { path: "/chrome-live-404", status: 404 }],
  },
  {
    name: "try",
    origin: "https://try.iyi.dev",
    assets: "served",
    subbar: "none",
    pages: ["/", "/about", "/api", { path: "/chrome-live-404", status: 404 }],
  },
];

/** The kit files a page loads, and the ones compared with what is served. */
export const ASSET_FILES = ["theme.js", "chrome.js", "chrome.css", "tokens.css", "content.css", "fonts.css"];
const CSS_FILES = ["tokens.css", "chrome.css", "content.css", "fonts.css"];
const HARD = new Set(["structure", "fetch"]);
const CLASS_ORDER = ["fetch", "structure", "markup", "asset"];

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ------------------------------------------------------------------------ */
/* The kit                                                                   */
/* ------------------------------------------------------------------------ */

/**
 * `hash  path` for every file in the kit, sorted the way `sync.sh` sorts them
 * (bytewise, on the whole path), leaving out `chrome.lock`. These are the lines
 * `chrome.lock` carries under its header.
 */
export function kitManifest(dir = KIT_DIR) {
  const files = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name !== "chrome.lock") files.push(relative(dir, full).split(sep).join("/"));
    }
  };
  walk(dir);
  return files.sort().map((path) => `${sha(readFileSync(join(dir, path)))}  ${path}`);
}

/**
 * The kit's version: the first 12 hex of the digest of its manifest, without
 * `CONFORMANCE_REQUIRED`, which names a version and so cannot be part of one.
 * `sh chrome/sync.sh version chrome` prints the same.
 */
export function kitVersion(dir = KIT_DIR) {
  const lines = kitManifest(dir).filter((line) => !line.endsWith("  CONFORMANCE_REQUIRED"));
  return sha(lines.map((line) => `${line}\n`).join("")).slice(0, 12);
}

/** The version `CONFORMANCE_REQUIRED` names, or null when it names none. */
export function requiredVersion(dir = KIT_DIR) {
  let text;
  try {
    text = readFileSync(join(dir, "CONFORMANCE_REQUIRED"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const words = text.split("\n").map((line) => line.replace(/#.*$/, "").trim()).filter(Boolean);
  if (words.length === 0) return null;
  if (words.length > 1 || !/^[0-9a-f]{12}$/.test(words[0])) {
    throw new Error(`chrome/CONFORMANCE_REQUIRED must be empty or hold one kit version (12 hex), got: ${words.join(" ")}`);
  }
  return words[0];
}

/** Everything the comparison needs from `chrome/`, read once. */
export function loadKit(dir = KIT_DIR) {
  const bytes = (file) => readFileSync(join(dir, file));
  const text = (file) => bytes(file).toString("utf8");
  const masthead = text("masthead.html");
  const footer = text("footer.html");
  const colours = themeColors(text("head.html"));
  const assetNames = new Set();
  for (const partial of [masthead, footer]) {
    for (const [, name] of partial.matchAll(/\{\{chrome\}\}\/([^\s"',<>]+)/g)) assetNames.add(name);
  }
  return {
    dir,
    hashes: Object.fromEntries(ASSET_FILES.map((file) => [file, sha(bytes(file))])),
    text: Object.fromEntries(ASSET_FILES.map((file) => [file, text(file)])),
    masthead,
    footer,
    themeColors: colours,
    assetNames: [...assetNames],
    version: kitVersion(dir),
    required: requiredVersion(dir),
  };
}

/** `enforce` only when `CONFORMANCE_REQUIRED` names the kit as it is now. */
export function modeFor(kit, forced) {
  if (forced) return forced;
  return kit.required !== null && kit.required === kit.version ? "enforce" : "report";
}

/* ------------------------------------------------------------------------ */
/* Fetching: GET only, with a retry for what is probably a hiccup            */
/* ------------------------------------------------------------------------ */

export class FetchFailure extends Error {
  constructor(url, reason) {
    super(`${url}: ${reason}`);
    this.url = url;
    this.reason = reason;
  }
}

export function createFetcher({
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  attempts = 3,
  timeoutMs = 20000,
} = {}) {
  const cache = new Map();
  async function get(url) {
    let reason = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: "GET",
          redirect: "follow",
          headers: { "user-agent": "iyi-chrome-live (+https://github.com/iyilang/website)" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status >= 500 && attempt < attempts) {
          reason = `HTTP ${response.status}`;
        } else {
          return { url: response.url || url, status: response.status, body: Buffer.from(await response.arrayBuffer()) };
        }
      } catch (error) {
        reason = error && error.message ? error.message : String(error);
      }
      if (attempt < attempts) await sleep(500 * attempt * attempt);
    }
    throw new FetchFailure(url, reason);
  }
  return {
    page: get,
    /** A kit file or a stylesheet: fetched once per run however many pages name it. */
    asset(url) {
      if (!cache.has(url)) cache.set(url, get(url));
      return cache.get(url);
    },
  };
}

/* ------------------------------------------------------------------------ */
/* Reading a page                                                            */
/* ------------------------------------------------------------------------ */

function attributes(source) {
  const found = {};
  for (const [, name, quoted, single, bare] of source.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    found[name.toLowerCase()] = quoted ?? single ?? bare ?? "";
  }
  return found;
}

/** The document with script and style bodies blanked, so positions still line up. */
const scrubbed = (html) => html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, (block) => " ".repeat(block.length));

function slice(html, from, to) {
  const start = html.indexOf(from);
  if (start < 0) return null;
  const end = html.indexOf(to, start);
  return end < 0 ? null : html.slice(start, end + to.length);
}

/** Scripts, stylesheets and style blocks a page loads, with URLs made absolute. */
function resources(html, pageUrl) {
  const out = { scripts: [], inlineScripts: [], stylesheets: [], inlineStyles: [] };
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const a = attributes(attrs);
    if (a.src) out.scripts.push(new URL(a.src, pageUrl).href);
    else out.inlineScripts.push(body);
  }
  for (const [, attrs] of html.matchAll(/<link\b([^>]*)>/gi)) {
    const a = attributes(attrs);
    if (a.href && /(^|\s)stylesheet(\s|$)/i.test(a.rel || "")) out.stylesheets.push(new URL(a.href, pageUrl).href);
  }
  for (const [, , body] of html.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)) out.inlineStyles.push(body);
  return out;
}

const basename = (url) => new URL(url).pathname.split("/").pop();

/**
 * Markup with the three things a renderer is allowed to vary taken out: the
 * prefix the kit's files are served under (a bundler also hashes each file's
 * name, `mascot-28.DEPY4_rb.webp`), which page is current, and whitespace.
 */
export function normalize(markup, assetNames) {
  let out = markup;
  for (const name of assetNames) {
    const dot = name.lastIndexOf(".");
    const stem = escapeRegExp(name.slice(0, dot));
    const ext = escapeRegExp(name.slice(dot + 1));
    out = out.replace(new RegExp(`[^\\s"',=<>]*/${stem}(?:\\.[A-Za-z0-9_-]{6,12})?\\.${ext}(?![A-Za-z0-9_-])`, "g"), `{{chrome}}/${name}`);
  }
  return out.replace(/\saria-current="page"/g, "").replace(/>\s+</g, "><").replace(/\s+/g, " ").trim();
}

function firstDifference(expected, actual) {
  let i = 0;
  while (i < expected.length && i < actual.length && expected[i] === actual[i]) i++;
  const around = (text) => JSON.stringify(text.slice(Math.max(0, i - 24), i + 48));
  return `first difference at ${i}: kit ...${around(expected)} served ...${around(actual)}`;
}

/* ------------------------------------------------------------------------ */
/* The checks                                                                */
/* ------------------------------------------------------------------------ */

/**
 * The `theme-color` metas of a document head, as `media` and `content`, in the
 * order a browser reads them. The browser takes the first whose media matches,
 * so a page that keeps a consumer's own beside the kit's pair can be coloured by
 * the wrong one.
 */
export function themeColors(head) {
  return [...head.matchAll(/<meta\b([^>]*)>/gi)]
    .map((match) => attributes(match[1]))
    .filter((a) => (a.name ?? "").toLowerCase() === "theme-color")
    .map((a) => ({ media: a.media ?? "", content: a.content ?? "" }));
}

const describeColours = (list) =>
  list.length === 0 ? "none" : list.map((m) => `${m.media || "always"} ${m.content}`).join(", ");

/**
 * The masthead and the footer, against the partials, and the page's theme-color
 * metas against head.html's. A missing masthead or footer is a structure
 * finding, not a markup one.
 */
function checkMarkup(html, kit, add) {
  const headEnd = html.search(/<\/head>/i);
  const found = themeColors(headEnd < 0 ? html : html.slice(0, headEnd));
  /* Sorted by media: the two queries cannot both match, so their order is not
   * a difference a reader's browser would see. */
  const byMedia = (list) => [...list].sort((a, b) => a.media.localeCompare(b.media) || a.content.localeCompare(b.content));
  if (JSON.stringify(byMedia(found)) !== JSON.stringify(byMedia(kit.themeColors))) {
    add("markup", `theme-color metas are ${describeColours(found)}, not the pair head.html ships, ${describeColours(kit.themeColors)}`);
  }
  const masthead = slice(html, '<a class="iyi-skip"', "</header>");
  if (masthead !== null) {
    const expected = normalize(kit.masthead, kit.assetNames);
    const actual = normalize(masthead, kit.assetNames);
    if (actual !== expected) add("markup", `masthead differs from masthead.html, ${firstDifference(expected, actual)}`);
  }
  const footer = slice(html, '<footer class="iyi-colophon"', "</footer>");
  if (footer !== null) {
    const [before, after] = normalize(kit.footer, kit.assetNames).split("{{footer}}");
    const actual = normalize(footer, kit.assetNames);
    if (!actual.startsWith(before)) {
      add("markup", `footer opens differently from footer.html, ${firstDifference(before, actual)}`);
    } else if (actual.length < before.length + after.length || !actual.endsWith(after)) {
      add("markup", `footer closes differently from footer.html, ${firstDifference(after, actual.slice(actual.length - after.length))}`);
    }
  }
}

/** Document order: masthead, at most one sub-row, one main, footer. */
function checkStructure(html, property, add) {
  const flat = scrubbed(html);
  const headerAt = flat.indexOf('<header class="iyi-masthead"');
  const headerEnd = headerAt < 0 ? -1 : flat.indexOf("</header>", headerAt);
  const mains = [];
  const subrows = [];
  for (const match of flat.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g)) {
    const a = attributes(match[2]);
    if (match[1].toLowerCase() === "main" && a.id === "main") mains.push(match.index);
    if ((a.class || "").split(/\s+/).includes("iyi-subbar")) subrows.push(match.index);
  }
  const footerAt = flat.indexOf('<footer class="iyi-colophon"');
  if (headerAt < 0) add("structure", "no masthead: there is no header.iyi-masthead");
  else if (flat.indexOf('<a class="iyi-skip"') < 0) add("structure", "no skip link before the masthead");
  if (mains.length !== 1) add("structure", `${mains.length} main elements with id="main", want one`);
  if (footerAt < 0) add("structure", "no footer: there is no footer.iyi-colophon");
  const main = mains[0];
  if (headerEnd >= 0 && main !== undefined && main < headerEnd) add("structure", "main starts before the masthead ends");
  if (footerAt >= 0 && main !== undefined && footerAt < main) add("structure", "the footer comes before main");
  if (subrows.length > 1) add("structure", `${subrows.length} sub-rows, want at most one`);
  if (subrows.length > 0 && property.subbar === "none") add("structure", `${property.name} has a sub-row and must not have one`);
  for (const at of subrows) {
    if (headerEnd < 0 || at < headerEnd) add("structure", "the sub-row comes before the masthead ends");
    else if (main !== undefined && at > main) add("structure", "the sub-row comes after main starts");
  }
}

/** A minifier rewrites quotes and spacing, so selectors are compared with both taken out. */
const squash = (text) => text.replace(/["'\s]+/g, "");

/**
 * What a bundler cannot rename, from a stylesheet: every `--property:` it
 * declares and the heads of its scheme switch, each with its first declaration,
 * for tokens.css, every font family for fonts.css, every `.iyi-` class for the
 * rest.
 */
function needles(file, css) {
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const unique = (matches) => [...new Set(matches)];
  if (file === "tokens.css") {
    const properties = unique([...code.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1])).map((name) => ({
      label: name,
      test: (bundle) => new RegExp(`${escapeRegExp(name)}\\s*:`).test(bundle),
    }));
    /* A head with its first declaration, because a head alone is not
     * tokens.css's: chrome.css writes the same selectors for the scheme mark, so
     * a bundle with an old tokens.css and a new chrome.css would still hold every
     * head. A block that opens with a nested rule (the @media) has no first
     * declaration, and the rule inside it has. The declaration is taken without
     * its semicolon, which a minifier drops from the last one in a block. */
    const heads = unique([...code.matchAll(/(@media[^{}]*prefers-color-scheme[^{}]*|[^{}]*\[data-theme[^{}]*)\{(\s*(?:--[a-z0-9-]+|color-scheme)\s*:[^{};]*)?/g)].map((m) => `${m[1].trim()} {${(m[2] ?? "").trim()}`.trim())).map((head) => ({
      label: head,
      test: (bundle) => squash(bundle).includes(squash(head)),
    }));
    return [...properties, ...heads];
  }
  if (file === "fonts.css") {
    return unique([...code.matchAll(/font-family:\s*'([^']+)'/g)].map((m) => m[1])).map((name) => ({
      label: name,
      test: (bundle) => bundle.includes(name),
    }));
  }
  return unique([...code.matchAll(/\.(iyi-[a-z0-9_-]+)/g)].map((m) => m[1])).map((name) => ({
    label: `.${name}`,
    test: (bundle) => new RegExp(`\\.${escapeRegExp(name)}(?![a-z0-9_-])`).test(bundle),
  }));
}

/** A property that serves the kit's files at their own URLs. */
async function checkServedAssets({ refs, kit, fetcher, add }) {
  for (const file of ASSET_FILES) {
    const urls = [...new Set([...refs.scripts, ...refs.stylesheets].filter((url) => basename(url) === file))];
    if (urls.length === 0) add("asset", `${file} is not referenced by the page`, { file });
    for (const url of urls) {
      let served;
      try {
        served = await fetcher.asset(url);
      } catch (error) {
        add("fetch", error.message, { file });
        continue;
      }
      const where = `${file} at ${new URL(url).pathname}`;
      if (served.status !== 200) add("asset", `${where} answered ${served.status}`, { file });
      else if (sha(served.body) !== kit.hashes[file]) {
        add("asset", `${where} is not chrome/${file} (served ${sha(served.body).slice(0, 8)}, kit ${kit.hashes[file].slice(0, 8)})`, { file });
      }
    }
  }
}

/** A property that compiles the kit into its own bundles. */
async function checkBundledAssets({ refs, kit, fetcher, add }) {
  const external = refs.scripts.filter((url) => basename(url) === "theme.js");
  if (external.length === 0) {
    if (!refs.inlineScripts.some((body) => sha(body) === kit.hashes["theme.js"])) {
      add("asset", "no inline script is chrome/theme.js, byte for byte", { file: "theme.js" });
    }
  } else {
    for (const url of external) {
      try {
        const served = await fetcher.asset(url);
        if (served.status !== 200 || sha(served.body) !== kit.hashes["theme.js"]) add("asset", `theme.js at ${new URL(url).pathname} is not chrome/theme.js`, { file: "theme.js" });
      } catch (error) {
        add("fetch", error.message, { file: "theme.js" });
      }
    }
  }
  const sheets = [...refs.inlineStyles];
  for (const url of new Set(refs.stylesheets)) {
    try {
      const served = await fetcher.asset(url);
      if (served.status === 200) sheets.push(served.body.toString("utf8"));
      else add("fetch", `${url}: HTTP ${served.status}`, { file: "css" });
    } catch (error) {
      add("fetch", error.message, { file: "css" });
    }
  }
  const bundle = sheets.join("\n");
  for (const file of CSS_FILES) {
    const wanted = needles(file, kit.text[file]);
    const missing = wanted.filter((needle) => !needle.test(bundle)).map((needle) => needle.label);
    if (missing.length > 0) {
      const shown = missing.slice(0, 4).join(", ");
      add("asset", `the served stylesheets lack ${missing.length} of ${wanted.length} things chrome/${file} declares (${shown}${missing.length > 4 ? ", ..." : ""})`, { file });
    }
  }
}

/**
 * One property, every page. Returns findings, merged where the same finding
 * comes from several pages (a stale file is stale on all of them).
 */
export async function checkProperty({ property, kit, fetcher }) {
  const merged = new Map();
  const addFor = (pageUrl) => (cls, message, extra = {}) => {
    const key = [cls, property.name, extra.file ?? "", message].join("\u0000");
    if (!merged.has(key)) merged.set(key, { class: cls, property: property.name, file: extra.file, message, urls: [] });
    merged.get(key).urls.push(pageUrl);
  };
  for (const entry of property.pages) {
    const { path, status = 200 } = typeof entry === "string" ? { path: entry } : entry;
    const url = new URL(path, property.origin).href;
    const add = addFor(url);
    let page;
    try {
      page = await fetcher.page(url);
    } catch (error) {
      add("fetch", error.message);
      continue;
    }
    if (page.status !== status) {
      add("fetch", `answered ${page.status}, want ${status}`);
      continue;
    }
    const html = page.body.toString("utf8");
    checkStructure(html, property, add);
    checkMarkup(html, kit, add);
    const refs = resources(html, page.url);
    const check = property.assets === "bundled" ? checkBundledAssets : checkServedAssets;
    await check({ refs, kit, fetcher, add });
  }
  return [...merged.values()];
}

/* ------------------------------------------------------------------------ */
/* Running and reporting                                                     */
/* ------------------------------------------------------------------------ */

/** Does this finding fail the run in this mode? */
export const fails = (finding, mode) => HARD.has(finding.class) || mode === "enforce";

export async function run({ kit = loadKit(), properties = PROPERTIES, fetchImpl, sleep, mode, only, log = console.log } = {}) {
  const chosen = only && only.length > 0 ? properties.filter((property) => only.includes(property.name)) : properties;
  if (chosen.length === 0) throw new Error(`no property matches ${only}`);
  const fetcher = createFetcher({ fetchImpl, sleep });
  const results = await Promise.all(chosen.map((property) => checkProperty({ property, kit, fetcher })));
  const order = (finding) => [chosen.findIndex((p) => p.name === finding.property), CLASS_ORDER.indexOf(finding.class), finding.file ?? ""];
  const findings = results.flat().sort((a, b) => {
    const [x, y] = [order(a), order(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]) || a.message.localeCompare(b.message);
  });
  const resolved = modeFor(kit, mode);
  const failing = findings.filter((finding) => fails(finding, resolved));
  report({ kit, mode: resolved, forced: Boolean(mode), chosen, findings, log });
  return { findings, mode: resolved, exitCode: failing.length > 0 ? 1 : 0 };
}

function report({ kit, mode, forced, chosen, findings, log }) {
  const why = forced
    ? "forced on the command line"
    : kit.required === null
      ? "CONFORMANCE_REQUIRED names no version"
      : kit.required === kit.version
        ? "CONFORMANCE_REQUIRED names this kit"
        : `CONFORMANCE_REQUIRED names ${kit.required}, the kit has moved on`;
  log(`chrome-live: kit ${kit.version}, ${mode} mode (${why})`);
  const github = process.env.GITHUB_ACTIONS === "true";
  for (const property of chosen) {
    const mine = findings.filter((finding) => finding.property === property.name);
    const pages = property.pages.length;
    log(`${mine.length === 0 ? "ok  " : "    "} ${property.name}: ${pages} pages, ${mine.length === 0 ? "conforms" : `${mine.length} finding${mine.length === 1 ? "" : "s"}`}`);
    for (const finding of mine) {
      const failing = fails(finding, mode);
      const where = finding.urls.length === 1 ? finding.urls[0] : `${finding.urls.length} pages, e.g. ${finding.urls[0]}`;
      log(`  ${failing ? "FAIL" : "note"} [${finding.class}] ${finding.message} (${where})`);
      if (github) log(`::${failing ? "error" : "warning"} title=chrome-live ${finding.property}::[${finding.class}] ${finding.message}`);
    }
  }
  const failing = findings.filter((finding) => fails(finding, mode)).length;
  log(`chrome-live: ${findings.length} finding${findings.length === 1 ? "" : "s"}, ${failing} failing`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [`### Chrome kit conformance`, "", `Kit \`${kit.version}\`, ${mode} mode (${why}).`, ""];
    lines.push("| property | pages | " + CLASS_ORDER.join(" | ") + " |", "|---|---|" + CLASS_ORDER.map(() => "---").join("|") + "|");
    for (const property of chosen) {
      const counts = CLASS_ORDER.map((cls) => findings.filter((f) => f.property === property.name && f.class === cls).length);
      lines.push(`| ${property.name} | ${property.pages.length} | ${counts.join(" | ")} |`);
    }
    for (const finding of findings) lines.push("", `- **${finding.property}** [${finding.class}] ${finding.message}`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }
}

function parseArguments(argv) {
  const args = { only: [], mode: undefined, version: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") args.version = true;
    else if (arg === "--enforce") args.mode = "enforce";
    else if (arg === "--report") args.mode = "report";
    else if (arg === "--only" && argv[i + 1]) args.only.push(argv[++i]);
    else throw new Error(`unknown argument ${arg}; see the top of scripts/chrome-live.mjs`);
  }
  return args;
}

async function main(argv) {
  const args = parseArguments(argv);
  if (args.version) {
    console.log(kitVersion());
    return 0;
  }
  return (await run({ mode: args.mode, only: args.only })).exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`chrome-live: ${error.message}`);
      process.exitCode = 2;
    },
  );
}
