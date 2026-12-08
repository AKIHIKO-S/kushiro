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
  const window = { document: { body, documentElement: new Element("html"), createElement: tag => new Element(tag), createTextNode: text => ({ text }) },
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

test("現在の受付ナビから観戦トライアルを開ける", () => {
  const all = render(true);
  const nav = all.find(e => e.tag === "nav");
  const link = nav.children.find(e => e.attrs.href === "#spectator-trial");
  assert.ok(link);
  assert.equal(link.attrs["aria-current"], "page");
  assert.equal(link.children[0].text, "観戦");
  assert.ok(all.some(e => e.tag === "h1" && e.children[0].text === "観戦トライアル"));
});

for (const entryOnly of [true, false]) test(`本番のデータを変更せず、別ログインの2画面へ案内する（受付モード=${entryOnly}）`, () => {
  const links = render(entryOnly).filter(e => e.tag === "a" && /^https:/.test(e.attrs.href || ""));
  assert.deepEqual(links.map(e => e.attrs.href), [
    "https://ktta-platform-trial.sakusaku-pate.workers.dev/admin#kanri-key",
    "https://ktta-platform-trial.sakusaku-pate.workers.dev/viewer/live/",
  ]);
  for (const link of links) {
    assert.equal(link.attrs.target, "_blank");
    assert.equal(link.attrs.rel, "noopener noreferrer");
    assert.ok(!/key=|token=|password=/i.test(link.attrs.href));
  }
});
