// 組合せの取り込みAPI: 書き込む前に、申込との結びつきを一覧で返すこと。サーバーを待ち受けさせず、リクエストを直接アプリへ渡す。
//   ・dry_run は何も書き込まない / 確かめることが残っていれば、本番の取り込みも何も書き込まずに一覧を返す(force でも飛ばせない)
//   ・一覧で選んだ対応で取り込める / 一覧を見たあとに申込か表が変わっていたら、止めて新しい一覧を返す
// 氏名・団体はすべて架空。
// 実行: node --test test/import-entry-review-http.test.js
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { IncomingMessage, ServerResponse } = require("http");
const { Socket } = require("net");
const fixture = fs.mkdtempSync(path.join(__dirname, ".imprv-"));
process.env.DB_PATH = path.join(fixture, "fixture.db");
process.env.SNAPSHOT_DIR = path.join(fixture, "snapshots");
process.env.KTTA_APP_MODE = "full";
process.env.ADMIN_KEY = "fixture-import-review";
process.env.OWNER_KEY = "fixture-import-review-owner";
const db = require("../db");
const { app } = require("../server");
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const send = (url, body, headers, method="POST") => new Promise((resolve) => {
  const text = JSON.stringify(body);
  const sock = new Socket(); Object.defineProperty(sock, "remoteAddress", { value: "127.0.0.1" });
  const req = new IncomingMessage(sock); req.method = method; req.url = url;
  req.headers = { host: "localhost", origin: "http://localhost", "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), ...headers };
  const res = new ServerResponse(req); res.assignSocket(sock); const ch = [];
  res.write = (c) => { ch.push(Buffer.from(c)); return true; };
  res.end = (c) => { if (c) ch.push(Buffer.from(c)); const raw = Buffer.concat(ch).toString("utf8"); resolve({ status: res.statusCode, raw, json: JSON.parse(raw || "null") }); };
  app(req, res); req.push(text); req.push(null);
});
const post = (tid, body) => send(`/api/tournaments/${tid}/bracket/import`, body, { "x-admin-key": process.env.ADMIN_KEY });

const MS = "男子シングルス", WS = "女子シングルス", MD = "男子ダブルス";
let seq = 0;
function open() {
  const t = db.createTournament({ name: "架空大会" + (++seq), date: "2099-03-07" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: [
    { name: MS, type: "singles", fee: 700 }, { name: WS, type: "singles", fee: 700 }, { name: MD, type: "doubles", fee: 1400 }] });
  return t.id;
}
function apply(tid, org, entries) {
  const r = db.createTeamEntry(tid, { team_name: org, contact_name: "連絡 担当", contact_email: "himitsu" + (++seq) + "@example.com", contact_tel: "000-1111-2222", entries },
    "op-rv-" + (++seq), { enforce: true, confirm_player_links: true });
  assert.ok(r.ok, r.error);
  return r;
}
const single = (name, team = "架空クラブ", event = MS) => ({ event, type: "singles", name, team, furigana: "てすと" });
const list = (event, players, extra) => ({ format: "tabletennis-seed-list-v1", event, placement: "as_drawn", players: players.map(([name, team = "架空クラブ"], i) => ({ seed: i + 1, name, team })), ...(extra || {}) });
const state = (tid) => JSON.stringify([db.getEntrants(tid), [MS, WS, MD].map(ev => (db.exportBracket(tid, ev) || {}).matches)]);   // 表のない種目は null
const inBracket = (tid, event = MS) => new Set(db.exportBracket(tid, event).matches.filter(m => m.bracket_round === 1).flatMap(m => [m.player1_entrant_id, m.player2_entrant_id]).filter(Boolean));
const idOf = (tid, name, event = MS) => db.getEntrants(tid, event).find(e => e.name === name && e.submission_id).id;

const NAMES = ["架空 一郎", "架空 二郎", "架空 三郎", "架空 四郎", "見本 五郎"];
function five() { const tid = open(); return { tid, sub: apply(tid, "架空クラブ", NAMES.map(n => single(n))) }; }
// 表: 一郎は所属違い、二郎は申込どおり、三郎は1文字違い、見知らぬ人が1人、四郎と五郎は表にいない
const TABLE = [["架空 一郎", "別のクラブ"], ["架空 二郎"], ["架空 三朗"], ["例示 花子", "遠方クラブ"]];

test("dry_run: 何も書き込まずに、決められない人・申込のない人・表にいない申込者を分けて返す。連絡先は返さない", async () => {
  const { tid } = five();
  const before = state(tid);
  const r = await post(tid, { ...list(MS, TABLE), dry_run: true });
  assert.equal(r.status, 200);
  assert.equal(state(tid), before, "書き込まない");
  const ev = r.json.events[0];
  assert.equal(r.json.needs_review, true);
  assert.deepEqual([ev.event, ev.kind, ev.total, ev.applicants], [MS, "single", 4, 5]);
  assert.deepEqual(ev.linked.map(x => [x.u, x.label, x.entry.label]), [[1, "架空 二郎", "架空 二郎"]]);
  assert.deepEqual(ev.open.map(o => [o.label, o.team, o.why, o.candidates.map(c => c.label)]), [
    ["架空 一郎", "別のクラブ", "所属が違います", ["架空 一郎"]],
    ["架空 三朗", "架空クラブ", "氏名が1文字違います", ["架空 三郎"]],
    ["例示 花子", "遠方クラブ", "", []]]);
  assert.deepEqual(ev.not_in_table.map(x => [x.label, x.org]), ["架空 一郎", "架空 三郎", "架空 四郎", "見本 五郎"].map(n => [n, "架空クラブ"]));
  assert.ok(!/himitsu|000-1111-2222|連絡 担当/.test(r.raw), "申込者の連絡先は含めない");
});

test("dry_run: 番号の書き間違い・承認待ち・選手DBとの照合がまだの人を、印を付けて返す", async () => {
  const { tid } = five();
  const p = db.getPlayer(db.createPlayer({ name: "例示 別人", team: "遠方クラブ", gender: "male", furigana: "れいじ べつじん" }).id);
  const q = db.getPlayer(db.createPlayer({ name: "見本 五郎", team: "架空クラブ", gender: "male", furigana: "てすと" }).id);
  db.updateEntrant(idOf(tid, "架空 二郎"), { status: "pending" });
  assert.ok(!db.resolveEntrantPlayerMatch(idOf(tid, "架空 三郎"), "p1", "create", {}).error);
  const unused = ["999998", "999997", "999996"].find(no => !db.getPlayers().some(x => x.player_no === no));
  const body = list(MS, NAMES.map(n => [n]));
  Object.assign(body.players[0], { player_no: unused });
  Object.assign(body.players[1], { player_no: p.player_no });
  Object.assign(body.players[4], { player_no: q.player_no });
  const ev = (await post(tid, { ...body, dry_run: true })).json.events[0];
  assert.deepEqual(ev.linked.map(x => [x.label, x.notes, x.entry.status, x.entry.unset]), [
    ["架空 一郎", [`選手番号 ${unused} は選手DBにありません`], "confirmed", true],
    ["架空 二郎", [`選手番号 ${p.player_no} は、選手DBでは別の氏名です`], "pending", true],
    ["架空 三郎", [], "confirmed", false],
    ["架空 四郎", [], "confirmed", true],
    ["見本 五郎", [], "confirmed", false]]);   // 照合はまだでも、組合せの番号で選手につながる
});

test("確かめていない取り込みは、force を付けても何も書き込まずに一覧を返す", async () => {
  const { tid } = five();
  const before = state(tid);
  for (const extra of [{}, { force: true }, { entry_review: [{ event: MS, key: "ちがう鍵" }] }, { entry_review: "x" }]) {
    const r = await post(tid, { ...list(MS, TABLE), ...extra });
    assert.equal(r.status, 400);
    assert.equal(r.json.needs_entry_review, true);
    assert.match(r.json.error, /確かめて/);
    assert.equal(r.json.review.events[0].open.length, 3);
    assert.equal(state(tid), before);
  }
});

test("一覧で選んだ対応で取り込める。選ばなかった人は申込のない出場者になり、申込は全員残る", async () => {
  const { tid, sub } = five();
  const ev = (await post(tid, { ...list(MS, TABLE), dry_run: true })).json.events[0];
  const links = { [ev.open[0].u]: ev.open[0].candidates[0].entrant_id, [ev.open[1].u]: ev.open[1].candidates[0].entrant_id };
  const r = await post(tid, { ...list(MS, TABLE), entry_review: [{ event: MS, key: ev.key, links }] });
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.json.entry_counts, { applicants: 5, linked: 3, not_in_table: 2, no_entry: 1 });
  const placed = inBracket(tid);
  for (const n of ["架空 一郎", "架空 二郎", "架空 三郎"]) assert.ok(placed.has(idOf(tid, n)), n);
  for (const n of ["架空 四郎", "見本 五郎"]) assert.ok(!placed.has(idOf(tid, n)), n);
  const names = db.exportBracket(tid, MS).matches[0];
  assert.deepEqual([names.player1_name, names.player1_team], ["架空 一郎", "架空クラブ"], "表には申込の氏名と所属で載る");
  const view = db.getSubmissionByToken(sub.applicant_token);
  assert.equal(view.entries.length, 5);
  assert.equal(view.entries.reduce((s, e) => s + e.fee, 0), 3500);
});

test("一覧を見たあとに申込が変わったら、止めて新しい一覧を返す", async () => {
  const { tid } = five();
  const ev = (await post(tid, { ...list(MS, TABLE), dry_run: true })).json.events[0];
  apply(tid, "見本クラブ", [single("例示 花子", "遠方クラブ")]);
  const before = state(tid);
  const r = await post(tid, { ...list(MS, TABLE), entry_review: [{ event: MS, key: ev.key }] });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /変わりました/);
  assert.equal(state(tid), before);
  const next = r.json.review.events[0];
  assert.equal(next.linked.length, 2, "新しい申込が結びついた一覧になる");
  assert.notEqual(next.key, ev.key);
  assert.equal((await post(tid, { ...list(MS, TABLE), entry_review: [{ event: MS, key: next.key }] })).status, 200);
});

test("使えない対応(同じ申込を2人に・取り消した申込・すでに決まっている人・知らないID)は取り込まない", async () => {
  const { tid } = five();
  db.updateEntrant(idOf(tid, "見本 五郎"), { status: "cancelled" });
  const before = state(tid);
  const ev = (await post(tid, { ...list(MS, TABLE), dry_run: true })).json.events[0];
  const four = idOf(tid, "架空 四郎");
  for (const links of [{ 0: four, 2: four }, { 0: idOf(tid, "見本 五郎") }, { 1: four }, { 0: idOf(tid, "架空 二郎") }, { 0: "知らないID" }, { 9: four }]) {
    const r = await post(tid, { ...list(MS, TABLE), entry_review: [{ event: MS, key: ev.key, links }] });
    assert.equal(r.status, 400, JSON.stringify(links));
    assert.match(r.json.error, /選んだ申込が使えません/);
    assert.equal(r.json.review.events[0].key, ev.key, "選び直せるように、一覧も返す");
    assert.equal(state(tid), before);
  }
});

test("ダブルス: 相方のいない申込(ペア希望)は選べない。選ぼうとしても取り込まない", async () => {
  const tid = open();
  apply(tid, "架空クラブ", [{ event: MD, type: "doubles", name1: "架空 一郎", team1: "架空クラブ", name2: "", team2: "", furigana1: "てすと", furigana2: "" },
    { event: MD, type: "doubles", name1: "架空 三郎", team1: "架空クラブ", name2: "架空 四郎", team2: "架空クラブ", furigana1: "てすと", furigana2: "てすと" }]);
  const table = { format: "tabletennis-seed-list-v1", event: MD, placement: "as_drawn", players: [
    { seed: 1, name: "架空 一郎", team: "架空クラブ", partner_name: "例示 九郎", partner_team: "架空クラブ" },
    { seed: 2, name: "架空 四郎", team: "架空クラブ", partner_name: "架空 三郎", partner_team: "架空クラブ" }] };
  const ev = (await post(tid, { ...table, dry_run: true })).json.events[0];
  assert.equal(ev.kind, "pair");
  assert.deepEqual(ev.linked.map(x => x.entry.label), ["架空 三郎 / 架空 四郎"]);
  assert.equal(ev.open[0].candidates[0].blocked, true);
  assert.equal(ev.not_in_table[0].alone, true);
  const r = await post(tid, { ...table, entry_review: [{ event: MD, key: ev.key, links: { 0: ev.not_in_table[0].entrant_id } }] });
  assert.equal(r.status, 400);
});

test("複数種目: 1つでも確かめることが残っていれば、どの種目も取り込まない", async () => {
  const { tid } = five();
  apply(tid, "架空クラブ", ["見本 花", "見本 月"].map(n => single(n, "架空クラブ", WS)));
  const all = { format: "tabletennis-tournament-v1", brackets: [list(WS, [["見本 花"], ["見本 月"]]), list(MS, TABLE)] };
  const before = state(tid);
  const no = await post(tid, all);
  assert.equal(no.json.needs_entry_review, true);
  assert.equal(state(tid), before);
  const events = no.json.review.events;
  assert.deepEqual(events.map(e => [e.event, e.needs_review]), [[WS, false], [MS, true]]);
  const r = await post(tid, { ...all, import_revision: no.json.review.import_revision, entry_review: events.map(e => ({ event: e.event, key: e.key })) });
  assert.equal(r.status, 200, r.raw);
  assert.ok(r.json.imported.every(x => x.success));
  assert.equal(inBracket(tid, WS).size, 2);
  assert.equal(inBracket(tid, MS).size, 4);
});

test("複数種目: 後ろの種目の選び方が使えないときも、前の種目だけが取り込まれることはない", async () => {
  const { tid } = five();
  apply(tid, "架空クラブ", ["見本 花", "見本 月"].map(n => single(n, "架空クラブ", WS)));
  const all = { format: "tabletennis-tournament-v1", brackets: [list(WS, [["見本 花"], ["見本 月"]]), list(MS, TABLE)] };
  const { events, import_revision } = (await post(tid, { ...all, dry_run: true })).json;
  const before = state(tid);
  const r = await post(tid, { ...all, import_revision, entry_review: [{ event: WS, key: events[0].key }, { event: MS, key: events[1].key, links: { 0: "知らないID" } }] });
  assert.equal(r.status, 400, r.raw);
  assert.equal(r.json.needs_entry_review, true);
  assert.equal(state(tid), before);
});

test("氏名の読めない選手リストは取り込まない(申込者の全員で勝手に表を作らない)", async () => {
  const { tid } = five();
  const before = state(tid);
  const blank = { format: "tabletennis-seed-list-v1", event: MS, players: [{ "氏名": "架空 一郎" }, { "氏名": "架空 二郎" }, { name: "架空 三郎" }] };
  for (const extra of [{ dry_run: true }, {}, { placement: "as_drawn", regenerate: true }]) {
    const r = await post(tid, { ...blank, ...extra });
    assert.match((r.json.events ? r.json.events[0] : r.json).error, /氏名/);
    assert.equal(state(tid), before);
  }
});

test("種目名が申込と違うときは、申込のある種目名を添えて知らせる", async () => {
  const { tid } = five();
  const r = await post(tid, { ...list("男子シングルス一般", TABLE), dry_run: true });
  const ev = r.json.events[0];
  assert.equal(ev.applicants, 0);
  assert.deepEqual(ev.entry_events, [MS]);
  assert.equal(ev.needs_review, true);
  assert.equal((await post(tid, list("男子シングルス一般", TABLE))).json.needs_entry_review, true);
  assert.equal((await post(tid, { ...list("男子シングルス一般", TABLE), entry_review: [{ event: "男子シングルス一般", key: ev.key }] })).status, 200);
});

test("全員が申込と結びつく表と、申込のない大会は、そのまま取り込める", async () => {
  const { tid } = five();
  const r = await post(tid, list(MS, NAMES.map(n => [n])));
  assert.equal(r.status, 200, r.raw);
  assert.deepEqual(r.json.entry_counts, { applicants: 5, linked: 5, not_in_table: 0, no_entry: 0 });
  const t = db.createTournament({ name: "申込のない大会", date: "2099-05-05" });
  const dry = (await post(t.id, { ...list(MS, TABLE), dry_run: true })).json;
  assert.deepEqual([dry.needs_review, dry.events[0].applicants, dry.events[0].total], [false, 0, 4]);
  const r2 = await post(t.id, list(MS, TABLE));
  assert.equal(r2.status, 200, r2.raw);
  assert.equal(r2.json.entry_counts, undefined, "申込のない大会の結果は今までどおり");
});

test("結果入力済みの種目は、一覧の前に知らせる。管理者でなければ一覧も見られない", async () => {
  const { tid } = five();
  assert.equal((await post(tid, list(MS, NAMES.map(n => [n])))).status, 200);
  const m = db.exportBracket(tid, MS).matches.find(x => x.status_raw === "pending" && x.player1_entrant_id && x.player2_entrant_id);
  assert.ok(!db.finishMatchOp(m.id, { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]] }).error);
  const ev = (await post(tid, { ...list(MS, TABLE), dry_run: true })).json.events[0];
  assert.equal(ev.needs_force, true);
  assert.equal(ev.played_count, 1);
  assert.ok(!(await post(tid, { ...list(MS, TABLE), dry_run: true, force: true })).json.events[0].error);
  const anon = await send(`/api/tournaments/${tid}/bracket/import`, { ...list(MS, TABLE), dry_run: true }, {});
  assert.ok([401, 403].includes(anon.status), String(anon.status));
  assert.ok(!/架空 四郎/.test(anon.raw));
});

test("同一種目の複数表は先頭の別種目も含めて保存せず、既存の試合と申込を保持する", async () => {
  const { tid } = five();
  const existing = list(MS, NAMES.map(name => [name]));
  assert.equal((await post(tid, existing)).status, 200);
  const before = state(tid);
  const first = list(WS, [["例示 星"], ["例示 月"]]);
  const second = list(MS, NAMES.slice().reverse().map(name => [name]));
  for (const brackets of [[first, existing, second], [first, { brackets: [existing, second] }]]) {
    const data = { format: "tabletennis-tournament-v1", brackets, regenerate: true };
    for (const dry_run of [true, false]) {
      const r = await post(tid, { ...data, dry_run });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /男子シングルス.*重複/);
      assert.equal(state(tid), before);
    }
    assert.match(db.importBracket(tid, data).error, /重複/);
    assert.equal(state(tid), before);
  }
});

test("空白・全半角違いの重複は止め、明示された別ブロックは区別する", async () => {
  const tid = open();
  const block = event => list(event, [["架空 雪"], ["架空 霧"]]);
  const first = block(MS + " Ａ");
  const bad = await post(tid, { brackets: [first, block(MS + "A")] });
  assert.equal(bad.status, 400);
  assert.equal(db.getEntrants(tid).length, 0);
  const data = { brackets: [first, block(MS + " Ｂ")] };
  const plan = await post(tid, {...data, dry_run: true});
  const good = await post(tid, {...data, import_revision: plan.json.import_revision});
  assert.equal(good.status, 200);
  assert.ok(good.json.imported.every(r => r.success));
  assert.equal(db.getEntrants(tid).length, 4);
});

test("固定した原本は結果入力前でも、シード一覧と対戦表の再取込で上書きしない", async () => {
  const tid = open();
  const data = list(MS, [["確認 星"], ["確認 月"]]);
  assert.equal((await post(tid, data)).status, 200);
  db.setBracketLock(tid, MS, true);
  const before = state(tid);
  for (const input of [data, db.exportBracket(tid, MS)]) {
    const plan = await post(tid, { ...input, dry_run: true });
    assert.equal(plan.json.events[0].locked, true);
    assert.equal((await post(tid, input)).status, 400);
    assert.equal(state(tid), before);
  }
  db.setBracketLock(tid, MS, false);
  assert.equal((await post(tid, data)).status, 200);
});

test("選手一覧取込で所属違いの同名候補を誤って紐づけず、新しいIDも増やさない", async () => {
  const tid = open();
  const p = db.createPlayer({ name: "例示 碧", team: "別団体", gender: "female", _allowAnyName: true });
  const originalCount = db.getPlayers().length;
  const data = list(MS, [["例示 碧"], ["確認 朝"]]);
  assert.equal((await post(tid, data)).status, 200);
  const e = db.getEntrants(tid).find(x => x.name === p.name);
  assert.ok(!e.player_id);
  assert.equal(db.getPlayer(p.id).gender, "female");
  assert.equal(db.getPlayers().length, originalCount + 1);
});

test("ダブルスの相方も所属が異なる同名選手に紐づけない", async () => {
  const tid = open();
  const other = db.createPlayer({ name: "例示 光", team: "別団体", gender: "female", _allowAnyName: true });
  const data = list(MD, [["例示 朝"], ["例示 夕"]]);
  data.players[0].partner_name = other.name;
  data.players[0].partner_team = "架空クラブ";
  data.players[1].partner_name = "例示 星";
  const r = await post(tid, data);
  assert.equal(r.status, 200, r.raw);
  const e = db.getEntrants(tid).find(x => x.partner_name === other.name);
  assert.ok(!e.partner_player_id);
  assert.equal(db.getPlayer(other.id).gender, "female");
});

test("複数種目のプレビュー後に別端末で一方を更新したら、全種目を保存せず再確認する", async () => {
  const tid = open();
  const data = { brackets: [list(MS, TABLE), list(WS, [["合成 紅"], ["合成 白"]])] };
  const preview = async () => (await post(tid, { ...data, dry_run: true })).json;
  const plan = await preview();
  assert.match(plan.import_revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.events.map(e => e.existing_matches), [0, 0]);
  assert.equal((await post(tid, data)).status, 409, "旧画面の確認なし保存は止める");
  assert.equal((await post(tid, data.brackets[1])).status, 200);
  const before = state(tid);
  const stale = await post(tid, { ...data, import_revision: plan.import_revision });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.review.events[1].existing_matches, 1);
  assert.equal(state(tid), before);
  const latest = await preview();
  const changed = await post(tid, { brackets: data.brackets.slice().reverse(), import_revision: latest.import_revision });
  assert.equal(changed.status, 409);
  assert.equal(state(tid), before);
  const r = await post(tid, { ...data, import_revision: latest.import_revision });
  assert.equal(r.status, 200, r.raw);
  assert.ok(r.json.imported.every(x => x.success));
  assert.equal((await post(tid, { ...data, import_revision: latest.import_revision })).status, 409);
});

test("後ろの種目で表の作成に失敗しても、先頭の種目と選手DBを一緒に元に戻す", async () => {
  const tid = open();
  const data = { brackets: [list(WS, [["仮名 赤"], ["仮名 青"]]), list(MS, TABLE)], auto_create_players: true };
  data.brackets[1].players[1].seed = 1;
  const before = state(tid);
  const players = db.getPlayers().map(p => p.id);
  const revision = (await post(tid, { ...data, dry_run: true })).json.import_revision;
  const r = await post(tid, { ...data, import_revision: revision });
  assert.equal(r.status, 400, r.raw);
  assert.match(r.json.error, /男子シングルス/);
  assert.equal(state(tid), before);
  assert.deepEqual(db.getPlayers().map(p => p.id), players);
});

test("原本で進出先や進出枠が標準の配線と異なる表を勝手に組み直さない", async () => {
  const tid = open();
  const first = (id, pos) => ({ id, bracket_round: 1, bracket_pos: pos, next_match_id: "f", next_slot: pos + 1,
    player1_name: "合成 甲" + pos, player2_name: "合成 乙" + pos, player1_bracket_number: pos*2+1, player2_bracket_number: pos*2+2 });
  const a = first("a", 0), b = first("b", 1), f = { id: "f", bracket_pos: 0, bracket_round: 2, round: "決勝" };
  for (const bad of [{next_slot: 2}, {next_match_id: "b"}, {next_match_id: null}, {id: "b"}]) {
    const r = await post(tid, { event: MS, matches: [{...a,...bad},b,f] });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /進出|試合ID/);
    assert.equal(db.getEntrants(tid).length, 0);
  }
  const r = await post(tid, { event: MS, matches: [b,a,f] });
  assert.equal(r.status, 200, r.raw);
});

test("原本照合付きで準決勝と決勝を保存し、進出元の欠落・番号の重複・勝者の先取りは保存前に止める", async () => {
  const tid = open();
  const names = Array.from({length: 4}, (_,i) => "照合試験 枠" + (i+1));
  const players = names.map(name => db.createPlayer({name, team: "照合試験"}));
  const semi = p => {
    const m = {bracket_round:1, bracket_pos:p, round:"準決勝"};
    for (const s of [1,2]) {
      const i = p*2+s-1;
      Object.assign(m, {["player"+s+"_name"]: names[i], ["player"+s+"_team"]: "照合試験",
        ["player"+s+"_bracket_number"]: i+1, ["player"+s+"_player_no"]:players[i].player_no});
    }
    return m;
  };
  const a = semi(0), b = semi(1), f = {bracket_round:2, bracket_pos:0, round:"決勝"};
  const data = {event:MS, verify_draw:true, matches:[a,b,f], bracket_size:4};
  const seat=no=>({no,name:"照合試験 枠"+no,team:"照合試験"});
  data.paper_draw={event:MS,rows:[
    {code:"1-1",round:"準決勝",inputs:[seat(1),seat(2)],next:"2-1枠1"},
    {code:"1-2",round:"準決勝",inputs:[seat(3),seat(4)],next:"2-1枠2"},
    {code:"2-1",round:"決勝",inputs:["1-1勝者","1-2勝者"],next:"決勝終了"}
  ]};
  const without=await post(tid,{...data,paper_draw:undefined,dry_run:true});
  assert.match(without.json.events[0].error,/照合表/);
  for(const fields of [["bracket_number"],["bracket_number","name","team","player_no"]]) {
    const [left,right,final]=structuredClone(data.matches);
    for(const field of fields) {
      const k="player1_"+field;
      [left[k],right[k]]=[right[k],left[k]];
    }
    const result=await post(tid,{...data,matches:[left,right,final],dry_run:true});
    assert.match(result.json.events[0].error,/原本と一致しません/);
  }
  const bad = [[a,b], [a,f], [a,b,{...f,player1_name:names[0]}], [a,{...b,player1_bracket_number:1},f],
    [a,{...b,player1_bracket_number:null},f], [a,{...b,player1_player_no:players[0].player_no},f]];
  for (const matches of bad) {
    const r = await post(tid, {...data,matches,dry_run:true});
    assert.ok(r.json.events[0].error,r.raw);
  }
  const plan = (await post(tid, {...data,dry_run:true})).json;
  assert.deepEqual(plan.events[0].draw, {entries:4,later:0,matches:3});
  assert.equal(db.getEntrants(tid).length, 0);
  const sendPlan=()=>post(tid,{...data,import_revision:plan.import_revision});
  const sql=new (require("better-sqlite3"))(process.env.DB_PATH);
  // 保存時だけ番号が壊れた場合も、書き込み前の検査に頼らずロールバックする。
  sql.exec(`CREATE TRIGGER test_wrong_seat AFTER UPDATE OF bracket_number ON entrants
    WHEN NEW.bracket_number=2 BEGIN UPDATE entrants SET bracket_number=9 WHERE id=NEW.id; END;`);
  const broken=await sendPlan();
  assert.equal(broken.status,400);
  assert.match(broken.json.error,/原本照合表/);
  assert.equal(db.getEntrants(tid).length,0);
  assert.equal(db.getMatchesByTournament(tid).length,0);
  assert.equal(db.matchPapers.list(tid).length,0);
  sql.exec("DROP TRIGGER test_wrong_seat");
  const r=await sendPlan();
  assert.equal(r.status, 200, r.raw);
  const [check] = db.matchPapers.list(tid);
  assert.ok(check.ready && check.paperChecked);
  assert.deepEqual(check.rows.map(m => m.players.map(p => p.no)), [[1,2],[3,4],[null,null]]);
  const start=()=>send("/api/tournaments/"+tid,{status:"ongoing"},{"x-admin-key":process.env.ADMIN_KEY},"PUT");
  assert.equal((await start()).status,409);
  assert.ok(db.matchPapers.approve(tid,check).ok);
  const fix=sql.prepare("UPDATE matches SET round=? WHERE tournament_id=? AND bracket_pos=1");
  assert.equal(fix.run("1回戦",tid).changes,1);
  const denied=await start();
  assert.equal(denied.status,409,denied.raw);
  assert.match(denied.json.error,/開始できません/);
  assert.notEqual(db.getTournament(tid).status,"ongoing");
  fix.run("準決勝",tid);
  // 紙を再発行した場合、古い固定状態を引き継がない。
  assert.ok(db.setBracketLock(tid,MS,false).ok);
  const fresh=(await post(tid,{...data,dry_run:true})).json;
  const replace=await post(tid,{...data,import_revision:fresh.import_revision});
  assert.equal(replace.status,200,replace.raw);
  assert.equal((await start()).status,409);
  const [updated]=db.matchPapers.list(tid);
  assert.ok(updated.revised);
  assert.ok(db.matchPapers.approve(tid,{...updated,recheck:true}).ok);
  assert.equal((await start()).status,200);
  assert.equal(db.getTournament(tid).status,"ongoing");
  sql.close();
});

test("原本照合付きの2種目目のダブルスの相方だけIDが未照合でも、新規作成せず全体を戻す", async () => {
  const tid = open(), team = "原本照合用";
  const players = ["一","二","三","四"].map(n => db.createPlayer({name:"照合用 " + n,team}));
  const final = {bracket_round:1, bracket_pos:0, round:"決勝", player1_team:team,player2_team:team,
    player1_bracket_number:1,player2_bracket_number:2,player1_name:players[0].name,player2_name:players[1].name};
  const pair = {...final,player1_name:players[0].name+" / "+players[1].name,player2_name:players[2].name+" / 未照合 相方"};
  const data = {verify_draw:true, brackets:[{event:MS,matches:[final]},{event:MD,matches:[pair]}]};
  const save = async () => {
    for(const part of data.brackets)part.paper_draw=require("./_paper-fixture")(part.event,part.matches);
    const plan = await post(tid, {...data,dry_run:true});
    return post(tid,{...data,import_revision:plan.json.import_revision});
  };
  const before = state(tid);
  const bad = await save();
  assert.equal(bad.status, 400,bad.raw);
  assert.match(bad.json.error,/男子ダブルス.*選手ID/);
  assert.equal(state(tid),before);
  pair.player2_name = players[2].name+" / "+players[3].name;
  const good = await save();
  assert.equal(good.status, 200,good.raw);
  assert.equal(good.json.imported.length, 2);
  assert.ok(db.matchPapers.list(tid).every(c => c.ready));
});
