// 閲覧画面のメニュー(2026-12-03 オーナー指示)の回帰テスト。
// 公開画面は大会一覧から開き、選手名鑑の入口は運営セッションでだけ表示する。
// 実行: node --test test/viewer-menu.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const html = fs.readFileSync(path.join(__dirname, "../public/viewer/index.html"), "utf8");

test("大会進行・マイ番号・ランキング・観戦ビューの入口を隠す(class 1つで戻せる)", () => {
  assert.match(html, /<body class="menu-lite">/);
  for (const sel of ['.tab[data-tab="live"]', '.tab[data-tab="myportal"]', '.tab[data-tab="ranking"]', '.tab[href^="/viewer/live"]', '.st-more[href="#ranking"]'])
    assert.ok(html.includes("body.menu-lite " + sel), "隠していない入口: " + sel);
  for (const id of ["tab-live", "tab-myportal", "tab-ranking"]) assert.ok(html.includes('id="' + id + '"'), "画面のコードは残す: " + id);
});

test("初期HTMLは大会一覧を選び、デスクトップ・モバイルとも選手DBのボタンを隠す", () => {
  const directoryButtons = html.match(/<button[^>]+data-tab="search"[^>]*>/g);
  assert.equal(directoryButtons?.length, 2);
  for (const button of directoryButtons) assert.match(button, /\shidden>/);
  assert.match(html, /<button class="tab active" data-tab="tournaments">/);
  assert.match(html, /<div class="tab-panel" id="tab-tournaments">/);
  assert.match(html, /<div class="tab-panel hidden" id="tab-search">/);
  assert.match(html, /<div class="tab-panel hidden" id="tab-live">/);
});

test("匿名の名鑑・選手詳細・ランキングの直リンクは大会一覧へ戻り、運営の直リンクは開く", () => {
  const location = { hash: "" };
  const history = { replaceState: (_state, _title, hash) => { location.hash = hash; } };
  const searchInput = { value: "" };
  const V = {
    _navStack: [],
    showTab: (name) => { V.activeTab = name; },
    openPlayer: (id) => { V.openedPlayer = id; },
  };
  const context = { V, location, history, document: { getElementById: () => searchInput } };
  const script = html.match(/const operatorTabs = [^\n]+/)[0];
  const handler = html.match(/^ handleHash\(\) \{[\s\S]*?^ \},/m)[0];
  const run = vm.runInNewContext(script + "\n({" + handler + "}).handleHash", context);

  run();
  assert.equal(V.activeTab, "tournaments");
  for (const hash of ["#search", "#search/検証", "#player/fixture", "#ranking"]) {
    location.hash = hash;
    run();
    assert.equal(V.activeTab, "tournaments");
    assert.equal(location.hash, "#tournaments");
  }
  assert.equal(searchInput.value, "");
  assert.equal(V.openedPlayer, undefined);

  V.canViewDirectory = true;
  location.hash = "#search/検証";
  run();
  assert.equal(V.activeTab, "search");
  assert.equal(searchInput.value, "検証");
  location.hash = "#player/fixture";
  run();
  assert.equal(V.openedPlayer, "fixture");
});

test("オーナー設定は名鑑のプレビューと公開履歴だけを提供する", () => {
  const admin = fs.readFileSync(path.join(__dirname, "../public/admin/admin-app.js"), "utf8");
  const panel = admin.slice(admin.indexOf(" async openPublicPlayersPanel()"), admin.indexOf(" async openOwnerPanel()"));
  assert.match(panel, /ownerFetch\("\/api\/owner\/public-players"\)/);
  assert.match(panel, /window\.open\("\/viewer#search"/);
  assert.match(panel, /st\.history\.map/);
  assert.doesNotMatch(panel, /method:\s*"POST"|一般公開する/);
});

const boardSource = fs.readFileSync(path.join(__dirname, "../public/shared/court-board.js"), "utf8");
test("公開観戦のダブルスは選手IDがあっても氏名と枠番号だけを表示する", () => {
  const live = fs.readFileSync(path.join(__dirname, "../public/viewer/live/index.html"), "utf8");
  const method = live.match(/^  playerNameNodes\([^\n]+\n[\s\S]*?^  \},/m)[0];
  const context = {
    TT: {},
    document: { createTextNode: (value) => value },
    h: (tag, _attrs, label) => ({ tag, label }),
  };
  vm.runInNewContext(boardSource, context);
  context.LV = vm.runInNewContext("({" + method + "})", context);
  const nodes = context.LV.playerNameNodes({
    player1_id: "123456", player1_main_name: "架空 一",
    player1_partner_id: "654321", player1_partner_name: "架空 二",
  }, 1, 15);
  assert.deepStrictEqual(Array.from(nodes), [
    { tag: "span", label: "#15" }, "架空 一", { tag: "span", label: "・" }, "架空 二",
  ]);
  const pair = context.LV.playerNameNodes({ player2_name: "甲 一 / 乙 二" }, 2);
  assert.deepStrictEqual(Array.from(pair), ["甲 一", { tag: "span", label: "・" }, "乙 二"]);
});

test("対戦時間は得点がなくても呼出から表示し、未記録・不戦勝には所要時間を付けない", () => {
  const TT = {
    h: (tag, attrs, text) => ({ attrs, text }),
    elapsedMinSince: () => 17,
    fmtElapsedClock: () => "17分",
    fmtDuration: sec => sec + "秒",
  };
  vm.runInNewContext(boardSource, { TT });
  const { elapsed, duration } = TT.courtBoard;
  const m = { status: "on_table", called_at: "2026-12-14 11:01:00", started_at: "2026-12-14 11:03:00" };
  assert.strictEqual(elapsed(m).attrs["data-elapsed-since"], "2026-12-14T11:01:00+09:00");
  assert.strictEqual(elapsed(m).text, "経過 17分");
  assert.strictEqual(duration(m), null);
  TT.elapsedMinSince = () => 1441;
  assert.strictEqual(elapsed(m, "").text, "12/14 呼出");
  const done = { ...m, status: "completed", duration_sec: 55, winner_slot: 1, winner_sets: 0, loser_sets: 0 };
  assert.strictEqual(elapsed(done), null);
  assert.strictEqual(duration(done).text, "所要 55秒");
  assert.strictEqual(duration({ ...done, is_walkover: 1 }), null);
  assert.strictEqual(duration({ ...done, duration_sec: 0 }), null);
});

test("観戦大会の切替後に届いた旧応答は破棄し、速報取得失敗は生存通知中でも再試行する", async () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/viewer/live/index.html"), "utf8");
  const methods = ["tick", "fetch"].map(name =>
    html.match(new RegExp(`^  async ${name}\\(\\) \\{[\\s\\S]*?^  \\},`, "m"))[0]);
  const requests = [];
  const context = {
    api: { get: url => new Promise(resolve => requests.push({url, resolve})) },
    document: { getElementById: () => ({ replaceChildren() {} }) },
    h() {},
  };
  const LV = context.LV = vm.runInNewContext("({" + methods.join("\n") + "})", context);
  const rendered = [];
  LV.render = () => rendered.push(LV.state.tournament.id);
  LV._updateConnBadge = () => {};
  LV.tournamentId = "old";
  const slow = LV.fetch();
  LV.tournamentId = "new";
  const fast = LV.fetch();
  requests[1].resolve({ tournament: { id: "new" }, revision: "a" });
  await fast;
  requests[0].resolve({ tournament: { id: "old" }, revision: "b" });
  await slow;
  assert.deepStrictEqual(rendered, ["new"]);

  const failed = LV.fetch();
  requests[2].resolve({ error: "一時的に取得できません" });
  await failed;
  assert.strictEqual(LV._fetchFailed, true);
  LV._sseLastMsg = Date.now();
  const retry = LV.tick();
  assert.strictEqual(requests[3].url, "/api/public/tournaments/new/live");
  requests[3].resolve({ tournament: { id: "new" }, revision: "c" });
  await retry;
  assert.strictEqual(LV._fetchFailed, false);
  assert.strictEqual(LV.state.revision, "c");
});
