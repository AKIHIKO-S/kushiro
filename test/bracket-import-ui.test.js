// 管理画面の「組合せを取り込む前の確認」(public/admin/bracket-import.js)。画面の部品を小さな模擬DOMで動かし、
// 一覧の中身と取り込みは本物のサーバー側の処理(db.planBracketImport / importBracket)につなぐ。氏名・団体はすべて架空。
// 実行: node --test test/bracket-import-ui.test.js
process.env.DB_PATH = ":memory:";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const db = require("../db");

const ADMIN = path.join(__dirname, "../public/admin");
const source = fs.readFileSync(path.join(ADMIN, "bracket-import.js"), "utf8");

// ── 模擬DOM(この部品が使うぶんだけ) ──
class El {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.on = {}; this.hidden = false; this.disabled = false; this.value = ""; this.isConnected = true;
    this.classList = { add: (c) => { this.className = (this.className || "") + " " + c; } }; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === "value") this.value = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(k, f) { this.on[k] = f; }
  append(...list) { this.children.push(...list); }
  remove() { this.isConnected = false; }
  focus() { El.focused = this; }
  querySelector() { return this; }
  get textContent() { return this.children.map(c => (c instanceof El ? (c.hidden ? "" : c.textContent) : String(c))).join(""); }
  set textContent(s) { this.children = s ? [s] : []; }
  all(test) { return this.children.filter(c => c instanceof El).flatMap(c => (c.hidden ? [] : [...(test(c) ? [c] : []), ...c.all(test)])); }
}
const h = (tag, attrs, ...children) => {
  const el = new El(tag);
  Object.entries(attrs || {}).forEach(([k, v]) => {
    if (v == null || v === false) return;
    if (k === "className") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v);
  });
  el.append(...children.flat(Infinity).filter(c => c != null && c !== false && c !== ""));
  return el;
};

function screen(tid, { answer = true, reply } = {}) {
  const s = { dialogs: [], asked: [], sent: [] };
  const window = {
    document: { activeElement: null },
    confirm: (text) => { s.asked.push(text); return answer; },
    TT: { h, clear: (el) => { el.children = []; },
      openModal: (title, body, foot, opts) => { const bg = new El("dialog"); bg.append(body, foot); s.dialogs.push(Object.assign(bg, { title, body, foot, opts })); return bg; },
      api: { post: async (url, body) => {
        assert.equal(url, `/api/tournaments/${tid}/bracket/import`);
        const sent = JSON.parse(JSON.stringify(body));   // 実際の通信と同じく undefined は落ちる
        s.sent.push(sent);
        if (reply) return reply(sent);
        return sent.dry_run ? db.planBracketImport(tid, sent) : db.importBracket(tid, sent, { require_review: true });
      } } },
  };
  vm.runInNewContext(source, { window });
  return Object.assign(s, { ui: window.BracketImport, top: () => s.dialogs[s.dialogs.length - 1] });
}
const settle = () => new Promise(r => setImmediate(r));
const button = (bg, text) => bg.all(e => e.tag === "button").find(b => b.textContent.startsWith(text));
const press = async (bg, text) => { const b = button(bg, text); assert.ok(b, "ボタン: " + text); await b.on.click(); await settle(); };
const selectOf = (bg, name) => bg.all(e => e.tag === "select").find(x => x.attrs["aria-label"].startsWith(name));
const choose = (bg, name, id) => { const x = selectOf(bg, name); assert.ok(x, "選ぶ欄: " + name); x.value = id; x.on.change(); };
const heading = (bg, text) => bg.all(e => /^h[34]$|^summary$/.test(e.tag)).map(e => e.textContent).find(t => t.startsWith(text));

const MS = "男子シングルス";
let seq = 0;
function tournament(names, team = "架空クラブ") {
  const t = db.createTournament({ name: "架空大会" + (++seq), date: "2099-03-07" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: [{ name: MS, type: "singles", fee: 700 }] });
  if (names.length) {
    const r = db.createTeamEntry(t.id, { team_name: "架空クラブ", contact_name: "連絡 担当", contact_email: "ui" + seq + "@example.com", contact_tel: "000-0000-0000",
      entries: names.map(name => ({ event: MS, type: "singles", name, team, furigana: "てすと" })) }, "op-ui-" + seq, { enforce: true, confirm_player_links: true });
    assert.ok(r.ok, r.error);
  }
  return t.id;
}
const list = (rows, extra) => ({ format: "tabletennis-seed-list-v1", event: MS, placement: "as_drawn", players: rows.map(([name, team = "架空クラブ"], i) => ({ seed: i + 1, name, team })), ...(extra || {}) });
const idOf = (tid, name) => db.getEntrants(tid, MS).find(e => e.name === name).id;
const state = (tid) => JSON.stringify([db.getEntrants(tid), (db.exportBracket(tid, MS) || {}).matches]);
const inBracket = (tid) => new Set(db.exportBracket(tid, MS).matches.filter(m => m.bracket_round === 1).flatMap(m => [m.player1_entrant_id, m.player2_entrant_id]).filter(Boolean));

const NAMES = ["架空 一郎", "架空 二郎", "架空 三郎", "架空 四郎"];
const TABLE = [["架空 一郎"], ["架空 二郎"], ["架空 三朗"], ["例示 花子", "遠方クラブ"]];   // 三郎は1文字違い、花子は申込なし、四郎は表にいない

test("申込のある大会: 取り込む前に、選んでもらう人・申込のない人・組合せにない申込・申込が見つかった人を見せる", async () => {
  const tid = tournament(NAMES), before = state(tid);
  const s = screen(tid), done = s.ui.run(tid, list(TABLE));
  await settle();
  const bg = s.top();
  assert.equal(bg.title, "組合せを取り込む前の確認");
  assert.match(bg.textContent, /今ある同じ種目のトーナメント表は消えて、この組合せに入れ替わります。申込は消えません。氏名、所属、参加料、連絡先も申込のままです。取り込んだあとは、その種目の申込の変更や取り消しができなくなります。/);
  assert.equal(heading(bg, "どの申込か"), "どの申込か、選んでください（1人）");
  assert.equal(heading(bg, "申込が見つからない"), "申込が見つからない人（1人）");
  assert.equal(heading(bg, "組合せにない"), "組合せにない申込（2人）");
  assert.equal(heading(bg, "申込が見つかった"), "申込が見つかった人（2人）");
  assert.match(bg.textContent, /架空 三朗（架空クラブ）氏名が1文字違います。申込では 架空 三郎（架空クラブ）/, "候補が1件なら、欄を開かなくても見える");
  assert.match(bg.textContent, /申込と参加料はそのまま残ります。出ない人は、取り込む前に「申込集計」モードで取り消してください。/);
  assert.match(bg.textContent, /選手DBとの照合がまだの申込が4件あります。.*「選手DBと照合・連携」/);
  assert.ok(!/ui\d+@example|連絡 担当|000-0000/.test(bg.textContent), "連絡先は出さない");
  assert.equal(state(tid), before, "見せただけでは何も書かない");

  // 選ばずに押しても送らない。最初の欄へ戻す
  await press(bg, "この内容で取り込む");
  assert.equal(s.sent.length, 1);
  assert.equal(El.focused, selectOf(bg, "架空 三朗"));
  assert.equal(selectOf(bg, "架空 三朗").attrs["aria-invalid"], "true");
  assert.match(bg.foot.textContent, /赤い枠の欄で、どの申込か選んでください（あと1人）/);

  // 選ぶと、その申込は「組合せにない申込」から外れ、ほかの人からは選べなくなる
  choose(bg, "架空 三朗", idOf(tid, "架空 三郎"));
  assert.equal(heading(bg, "組合せにない"), "組合せにない申込（1人）");
  assert.match(bg.foot.textContent, /申込のない人 1人、組合せにない申込 1人/);
  const other = selectOf(bg, "例示 花子").all(e => e.tag === "option").find(o => o.value === idOf(tid, "架空 三郎"));
  assert.equal(other.disabled, true);

  await press(bg, "この内容で取り込む");
  const r = await done;
  assert.ok(r.success, r.error);
  assert.equal(bg.isConnected, false, "閉じる");
  assert.equal(s.ui.countsText(r.entry_counts), "（申込のある出場者 3、申込のない出場者 1、組合せにない申込 1）");
  const placed = inBracket(tid);
  assert.ok(placed.has(idOf(tid, "架空 三郎")));
  assert.ok(!placed.has(idOf(tid, "架空 四郎")));
  assert.equal(db.getEntrants(tid, MS).filter(e => e.submission_id).length, 4);
});

test("やめると何も変わらない。選んだあとに閉じるときは、選んだ内容が消えることを確かめる", async () => {
  const tid = tournament(NAMES), before = state(tid);
  const a = screen(tid), first = a.ui.run(tid, list(TABLE));
  await settle();
  await press(a.top(), "やめる");
  assert.equal(await first, null);
  assert.equal(a.asked.length, 0);

  const b = screen(tid, { answer: false }), second = b.ui.run(tid, list(TABLE));
  await settle();
  choose(b.top(), "架空 三朗", idOf(tid, "架空 三郎"));
  assert.equal(b.top().opts.canDismiss(), false, "「やめない」なら閉じない(×や背景を押したときも同じ)");
  assert.match(b.asked[0], /選んだ内容は残りません/);
  assert.equal(b.top().isConnected, true);
  assert.equal(await Promise.race([second, settle().then(() => "待っている")]), "待っている");
  assert.deepEqual(b.sent.map(x => !!x.dry_run), [true]);
  assert.equal(state(tid), before);
});

test("氏名が同じで所属だけが違う人は、まとめて選べる。取り合いになる人は1人ずつ", async () => {
  const tid = tournament([...NAMES, "見本 五郎"]);
  const s = screen(tid), done = s.ui.run(tid, list([["架空 一郎", "別クラブ"], ["架空 二郎", "別クラブ"], ["架空 三朗"], ["見本 五郎", "別クラブ"], ["見本 五郎", "遠方クラブ"]]));
  await settle();
  const bg = s.top();
  await press(bg, "氏名が同じ人をまとめて選ぶ（2人）");
  assert.equal(selectOf(bg, "架空 一郎").value, idOf(tid, "架空 一郎"));
  assert.equal(selectOf(bg, "架空 二郎").value, idOf(tid, "架空 二郎"));
  assert.equal(selectOf(bg, "架空 三朗").value, "", "1文字違いはまとめて選ばない");
  assert.equal(selectOf(bg, "見本 五郎（別").value, "");
  assert.equal(button(bg, "氏名が同じ"), undefined, "選び終えたらボタンを隠す");
  assert.equal(El.focused, selectOf(bg, "架空 三朗"), "ボタンが消えても、次に選ぶ欄へ進める");
  ["架空 三朗", "見本 五郎（別", "見本 五郎（遠"].forEach(n => choose(bg, n, "-"));
  await press(bg, "この内容で取り込む");
  assert.deepEqual((await done).entry_counts, { applicants: 5, linked: 2, not_in_table: 3, no_entry: 3 });
});

test("団体: チーム名を2度書かない。学校名を略しただけのチームは結びつき、A・Bの書き忘れは選んでもらう", async () => {
  const TEAM = "男子団体戦", t = db.createTournament({ name: "架空団体戦", date: "2099-03-07" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: [{ name: TEAM, type: "team", fee: 3000 }] });
  const r = db.createTeamEntry(t.id, { team_name: "例示中学校", contact_name: "連絡 担当", contact_email: "ui-team@example.com", contact_tel: "000-0000-0000",
    entries: ["例示中学校A", "例示中学校B"].map(team_name => ({ event: TEAM, type: "team", team_name, members: ["例示 一太", "例示 二太", "例示 三太", "例示 四太"] })) }, "op-ui-team", { enforce: true });
  assert.ok(r.ok, r.error);
  const s = screen(t.id), done = s.ui.run(t.id, list([["例示中A", "例示中"], ["例示中学校", "例示中学校"]], { event: TEAM }));
  await settle();
  const bg = s.top();
  assert.equal(heading(bg, "申込が見つかった"), "申込が見つかったチーム（1チーム、うち書き方の違うチーム 1チーム）");
  assert.match(bg.textContent, /例示中学校A組合せでは 例示中A（例示中）/);
  assert.match(bg.textContent, /例示中学校チームの区別\(A・Bなど\)が、どちらかに書かれていません。申込では 例示中学校B/);
  assert.ok(!/例示中学校B（例示中学校B）|申込団体/.test(bg.textContent));
  assert.ok(!/選手DBとの照合/.test(bg.textContent), "団体は選手DBとの照合の対象にしない");
  await press(bg, "やめる");
  assert.equal(await done, null);
});

test("開いている間に申込が変わったら、新しい一覧を出し直し、もう一度確かめてもらう", async () => {
  const tid = tournament(NAMES);
  const s = screen(tid), done = s.ui.run(tid, list(TABLE));
  await settle();
  const bg = s.top();
  choose(bg, "架空 三朗", idOf(tid, "架空 三郎"));
  db.updateEntrant(idOf(tid, "架空 三郎"), { status: "cancelled" });
  await press(bg, "この内容で取り込む");
  assert.equal(bg.isConnected, true);
  assert.match(bg.textContent, /内容が変わりました。もう一度確かめてください/);
  assert.equal(heading(bg, "申込が見つからない"), "申込が見つからない人（2人）");
  await press(bg, "この内容で取り込む");
  assert.deepEqual((await done).entry_counts, { applicants: 3, linked: 2, not_in_table: 1, no_entry: 2 });
});

test("全員の申込が見つかるときも、申込への影響を見せてから取り込む", async () => {
  const tid = tournament(NAMES);
  const s = screen(tid), done = s.ui.run(tid, list(NAMES.map(n => [n])));
  await settle();
  assert.equal(heading(s.top(), "全員"), "全員の申込が見つかりました（4人）");
  assert.match(s.top().textContent, /申込は消えません/);
  await press(s.top(), "この内容で取り込む");
  const r = await done;
  assert.ok(r.success);
  assert.equal(s.ui.countsText(r.entry_counts), "（申込のある出場者 4）", "0人の項目は書かない");
});

test("承認待ち・番号の書き間違い・照合がまだの人数を知らせる。番号の書き間違いがあれば、はじめから開いておく", async () => {
  const tid = tournament(NAMES);
  db.updateEntrant(idOf(tid, "架空 二郎"), { status: "pending" });
  assert.ok(!db.resolveEntrantPlayerMatch(idOf(tid, "架空 三郎"), "p1", "create", {}).error);
  const table = list(NAMES.map(n => [n]));
  const linked = (bg) => bg.all(e => e.tag === "details")[0];
  const a = screen(tid), first = a.ui.run(tid, table);
  await settle();
  assert.match(a.top().textContent, /選手DBとの照合がまだの申込が3件あります。/);
  assert.match(linked(a.top()).textContent, /架空 二郎（架空クラブ）、承認待ち/);
  assert.equal(linked(a.top()).attrs.open, undefined);
  await press(a.top(), "やめる");
  assert.equal(await first, null);

  const wrong = db.getPlayer(db.createPlayer({ name: "例示 別人", team: "遠方クラブ", gender: "male", furigana: "れいじ べつじん" }).id).player_no;
  table.players[3].player_no = wrong;
  const b = screen(tid), second = b.ui.run(tid, table);
  await settle();
  assert.equal(linked(b.top()).attrs.open, "");
  assert.match(linked(b.top()).textContent, new RegExp(`で載ります。架空 四郎（架空クラブ）選手番号 ${wrong} は、選手DBでは別の氏名です架空 一郎`), "注意のある人を先に出す");
  await press(b.top(), "やめる");
  assert.equal(await second, null);

  NAMES.forEach(n => { if (n !== "架空 三郎") assert.ok(!db.resolveEntrantPlayerMatch(idOf(tid, n), "p1", "create", {}).error); });
  const c = screen(tid), third = c.ui.run(tid, list(NAMES.map(n => [n])));
  await settle();
  assert.ok(!/選手DBとの照合がまだ/.test(c.top().textContent), "全員の照合が済んでいれば知らせない");
  await press(c.top(), "やめる");
  assert.equal(await third, null);
});

test("申込のない大会: 一覧は出さず、今までどおり取り込む。確認文には申込への影響がないことまで書く", async () => {
  const tid = tournament([]), q = screen(tid);
  const r = await q.ui.run(tid, list(TABLE));
  assert.ok(r.success, r.error);
  assert.deepEqual([q.dialogs.length, q.asked.length], [0, 0]);
  assert.equal(q.ui.countsText(r.entry_counts), "");

  const no = screen(tid, { answer: false });
  assert.equal(await no.ui.run(tid, list(TABLE), "1種目を取り込みますか？"), null);
  assert.equal(no.asked[0], "1種目を取り込みますか？\n今ある同じ種目のトーナメント表は消えて、この組合せに入れ替わります。\nこの大会に申込はないので、申込への影響はありません。");
  assert.deepEqual(no.sent.map(x => !!x.dry_run), [true], "やめたら送らない");
});

test("種目名が申込と違うとき、結果を入力した種目があるときは、その種目の所で知らせる", async () => {
  const tid = tournament(NAMES);
  const a = screen(tid), first = a.ui.run(tid, list(TABLE, { event: "男子シングルス一般" }));
  await settle();
  assert.match(a.top().textContent, /この種目名の申込はありません。申込があるのは「男子シングルス」です。/);
  await press(a.top(), "やめる");
  assert.equal(await first, null);

  assert.ok(db.importBracket(tid, list(NAMES.map(n => [n]))).success);
  const m = db.exportBracket(tid, MS).matches.find(x => x.player1_entrant_id && x.player2_entrant_id);
  assert.ok(!db.finishMatchOp(m.id, { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]] }).error);
  const only = await screen(tid).ui.run(tid, list(TABLE));
  assert.match(only.error, /結果入力済みの試合が 1 件あります/, "1種目だけなら、今までどおり理由を返す");
  const b = screen(tid), all = b.ui.run(tid, { format: "tabletennis-tournament-v1", brackets: [list(TABLE), list([["見本 一"], ["見本 二"]], { event: "女子シングルス" })] });
  await settle();
  assert.match(b.top().textContent, /男子シングルスこの種目は取り込みません。結果を入力した試合が1件あります。/);
  await press(b.top(), "この内容で取り込む");
  assert.deepEqual((await all).imported.map(x => [x.event, !!x.success]), [[MS, false], ["女子シングルス", true]]);
});

test("ファイルの中の同じ名前の項目は使わない。読み取れない返事を、取り込めたことにしない", async () => {
  const tid = tournament([]);
  const s = screen(tid);
  const r = await s.ui.run(tid, list(TABLE, { dry_run: true, entry_review: [{ event: MS, key: "x" }] }));
  assert.equal(r.total_matches > 0, true, "確認だけで終わらず、取り込む");
  assert.deepEqual(s.sent.map(x => [!!x.dry_run, "entry_review" in x]), [[true, false], [false, false]]);
  const next = screen(tid, { reply: (x) => (x.dry_run ? db.planBracketImport(tid, x) : {}) });
  const pending = next.ui.run(tid, list(TABLE));
  await settle();
  assert.match(next.top().textContent, /現在の対戦表 3試合/);
  await press(next.top(), "この内容で取り込む");
  const broken = await pending;
  assert.match(broken.error, /確かめてください/);
});

test("管理画面の取り込みは、どこからもこの確認を通る", () => {
  for (const f of fs.readdirSync(ADMIN).filter(f => f.endsWith(".js") && f !== "bracket-import.js")) {
    const direct = fs.readFileSync(path.join(ADMIN, f), "utf8").split("\n").filter(line => /bracket\/import["'`]/.test(line));
    assert.deepEqual(direct, [], f + " が確認を通さずに取り込みを送っている");
  }
  const html = fs.readFileSync(path.join(ADMIN, "index.html"), "utf8");
  const at = (name) => html.indexOf('"/admin/' + name);
  assert.ok(at("bracket-import.js") > 0 && at("bracket-import.js") < at("entry-desk.js"), "使う画面より先に読み込む");
});

test("申込がない複数種目でも確認を開き、先に別端末で変更した表を見直してから保存する", async () => {
  const tid = tournament([]), s = screen(tid);
  const second = list([["見本 一"], ["見本 二"]], {event: "女子シングルス"});
  const r = s.ui.run(tid, {brackets:[list(TABLE), second], import_revision:"古いファイルの値", excluded_events:[MS]});
  await settle();
  const bg = s.top();
  assert.match(bg.textContent, /現在の対戦表 0試合/);
  assert.ok(db.importBracket(tid, second).success);
  await press(bg, "この内容で取り込む");
  assert.ok(bg.isConnected);
  assert.match(bg.textContent, /内容が変わりました/);
  assert.match(bg.textContent, /現在の対戦表 1試合/);
  assert.equal(db.exportBracket(tid, MS), null);
  await press(bg, "この内容で取り込む");
  assert.ok((await r).imported.every(x=>x.success));
  assert.equal(s.sent[0].import_revision, undefined);
  assert.notEqual(s.sent[1].import_revision, s.sent[2].import_revision);
});
