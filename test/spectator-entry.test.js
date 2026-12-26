// 申込集計のナビゲーションと、別の試演環境への入口を検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

function render(entryOnly) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.classList = { add() {}, remove() {} }; }
    setAttribute(k, v) { this.attrs[k] = v; }
    addEventListener() {}
    appendChild(c) { this.children.push(c); return c; }
    append(...children) { children.forEach(c => this.appendChild(c)); }
    insertBefore(c) { this.children.unshift(c); }
    set textContent(text) { this.children = text ? [{ text }] : []; }
  }
  const body = new Element("body");
  const window = { document: { body, createElementNS: (_,tag)=>new Element(tag), documentElement: new Element("html"), createElement: tag => new Element(tag), createTextNode: text => ({ text }) },
    localStorage: { getItem() { return ""; } },
    A: { entryOnly, session: { label: "試演担当", role: "運営", kind: "key", owner: false } },
    TT: { api: new Proxy({}, { get() { throw new Error("トライアルの入口は本番データを取得・変更しない"); } }) } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../public/admin/entry-desk.js"), "utf8"), { window });
  assert.equal(window.EntryDesk.route("#spectator-trial"), true);
  const all = [];
  const walk = e => { all.push(e); (e.children || []).forEach(walk); };
  walk(body);
  return all;
}

test("申込集計の主ナビには観戦タブを出さず、観戦トライアルのURLは維持する", () => {
  const all = render(true);
  const nav = all.find(e => e.tag === "nav");
  const links = nav.children.filter(e => e.tag === "a");
  assert.ok(!links.some(e => /viewer|spectator/.test(e.attrs.href)));
  assert.deepEqual(links.map(e=>e.attrs.href), ["#home","#list","#reception","#statistics","#players","#teams","#operations","/admin/historical-results.html?queue=1","#league","#more"]);
  assert.ok(all.some(e => e.tag === "h1" && e.children[0].text === "観戦トライアル"));
});

for (const entryOnly of [true, false]) test(`本番データを変更せず、運営の引渡しと公開観戦へ案内する（受付モード=${entryOnly}）`, () => {
  const entries = render(entryOnly);
  const form = entries.find(e => e.tag === "form");
  assert.deepEqual(form.attrs, { action: "/api/auth/demo-launch", method: "post", target: "_blank", rel: "noopener" });
  assert.equal(form.children[0].tag, "button");
  const links = entries.filter(e => e.tag === "a" && /^https:/.test(e.attrs.href || ""));
  assert.deepEqual(links.map(e => e.attrs.href), [
    "https://ktta-platform-trial.sakusaku-pate.workers.dev/viewer/live/",
  ]);
  for (const link of links) {
    assert.equal(link.attrs.target, "_blank");
    assert.equal(link.attrs.rel, "noopener noreferrer");
    assert.ok(!/key=|token=|password=/i.test(link.attrs.href));
  }
});
