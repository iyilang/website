import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const expected = [
  ["Why iyi", "https://iyi.dev/why/"],
  ["Guides", "https://guides.iyi.dev/"],
  ["Agents", "https://iyi.dev/agents/"],
  ["Blog", "https://iyi.dev/blog/"],
  ["Install", "https://iyi.dev/install/"],
  ["Try", "https://try.iyi.dev/"],
  ["Docs", "https://docs.iyi.dev/"],
  ["Packages", "https://packs.iyi.dev/"],
  ["Forum", "https://forum.iyi.dev/"],
  ["GitHub", "https://github.com/iyilang/iyi"],
];

test("built header and footer use the canonical navigation", () => {
  const html = readFileSync(new URL("../dist/index.html", import.meta.url), "utf8");
  const nav = (label) => {
    const section = html.match(new RegExp(`<nav\\b[^>]*aria-label="${label}"[^>]*>([\\s\\S]*?)</nav>`));
    assert.ok(section, `missing ${label} navigation`);
    return [...section[1].matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>\s*([^<]+?)\s*<\/a>/g)]
      .map(([, href, text]) => [text.trim(), href]);
  };
  assert.deepEqual(nav("Sections"), expected);
  const footer = nav("Footer");
  assert.deepEqual(footer.slice(0, expected.length), expected);
  assert.ok(footer.every(([label]) => !["Learn", "Playground", "Reference"].includes(label)));
});
