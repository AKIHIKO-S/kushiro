// 閲覧画面のメニュー(2026-12-03 オーナー指示)の回帰テスト。
// 大会進行・マイ番号・ランキング・観戦ビューの入口は出さず、コードは残し、開いた直後は選手名鑑。
// 実行: node --test test/viewer-menu.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const html = fs.readFileSync(path.join(__dirname, "../public/viewer/index.html"), "utf8");

test("大会進行・マイ番号・ランキング・観戦ビューの入口を隠す(class 1つで戻せる)", () => {
  assert.match(html, /<body class="menu-lite">/);
  for (const sel of ['.tab[data-tab="live"]', '.tab[data-tab="myportal"]', '.tab[data-tab="ranking"]', '.tab[href^="/viewer/live"]', '.st-more[href="#ranking"]'])
    assert.ok(html.includes("body.menu-lite " + sel), "隠していない入口: " + sel);
  for (const id of ["tab-live", "tab-myportal", "tab-ranking"]) assert.ok(html.includes('id="' + id + '"'), "画面のコードは残す: " + id);
});

test("開いた直後は選手名鑑", () => {
  assert.match(html, /<button class="tab active" data-tab="search">/);
  assert.match(html, /<div class="tab-panel" id="tab-search">/);
  assert.match(html, /<div class="tab-panel hidden" id="tab-live">/);
  assert.match(html, /if \(!h\) return V\.showTab\("search", true\);/);
});
