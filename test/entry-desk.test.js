// 受付台帳(申込集計モードの受付画面)の集計の回帰テスト。
//
// 守らせる不変条件:
//   ① 出場数は申込の一覧・集計と同じ定義(取り消した出場は数えない)
//   ② 種目の並びは要項(event_config)の順。団体ごとに種目別の数が出る
//   ③ 別の団体から同じ人が同じ種目に申し込むと、両方の団体に「重複の疑い」が出る
//   ④ 電話・メールは返さない
//   ⑤ 大会一覧は 受付中 → 受付前 → 終了 の順
// 実行: node --test test/entry-desk.test.js
process.env.DB_PATH = require("path").join(require("os").tmpdir(), "ktta_entrydesk_" + process.pid + ".db");

const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");

after(() => {
  for (const ext of ["", "-wal", "-shm"]) {
    try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {}
  }
});

const EVENTS = [
  { name: "一般男子シングルス", type: "singles", fee: 700 },
  { name: "一般女子シングルス", type: "singles", fee: 700 },
  { name: "男子ダブルス", type: "doubles", fee: 1000 },
];

function tournament(name, open, deadline) {
  const t = db.createTournament({ name, date: "2099-12-06" });
  db.updateEntrySettings(t.id, { entries_open: open ? 1 : 0, entry_deadline: deadline || "", event_config: EVENTS });
  return db.getTournament(t.id);
}
function apply(t, team, entries) {
  const r = db.createTeamEntry(t.id, {
    team_name: team, contact_name: "連絡 担当", contact_tel: "0154-00-0000", contact_email: "desk@example.com",
    entries,
  }, "op-desk-" + Math.random().toString(36).slice(2), { enforce: true });
  assert.ok(!r.error, "前提の申込が通ること: " + r.error);
  return r.submission_id;
}

test("団体ごとの種目別の数・合計・重複の疑い・連絡先を出さないこと", () => {
  const t = tournament("受付台帳検証大会", true, "2099-11-20");
  const a = apply(t, "架空クラブ", [
    { event: "一般男子シングルス", type: "singles", name: "架空 太郎", furigana: "かくう たろう", team: "架空クラブ" },
    { event: "一般男子シングルス", type: "singles", name: "架空 次郎", furigana: "かくう じろう", team: "架空学園" },
    { event: "男子ダブルス", type: "doubles", name1: "架空 三郎", name2: "架空 四郎", team1: "架空卓球部", team2: "架空第2クラブ" },
  ]);
  apply(t, "見本中学校", [
    { event: "一般男子シングルス", type: "singles", name: "架空 太郎", furigana: "かくう たろう", team: "見本中学校" },
    { event: "一般女子シングルス", type: "singles", name: "見本 花子", furigana: "みほん はなこ", team: "見本中学校" },
  ]);

  const d = db.getEntryDesk(t.id);
  assert.ok(!d.error, d.error);
  assert.deepStrictEqual(d.events.map(e => e.name), EVENTS.map(e => e.name), "要項の順");
  assert.deepStrictEqual(d.events.map(e => e.count), [3, 1, 1]);
  assert.strictEqual(d.totals.entries, 5);
  assert.strictEqual(d.totals.submissions, 2);
  assert.strictEqual(d.totals.by_route.web, 2);

  const rowA = d.rows.find(r => r.submission_id === a);
  assert.strictEqual(rowA.entries, 3);
  assert.deepStrictEqual(rowA.by_event, { "一般男子シングルス": 2, "男子ダブルス": 1 });
  const single = rowA.players.find(p => p.label === "架空 次郎");
  assert.deepStrictEqual(single.people, [{ name: "架空 次郎", team: "架空学園", kana: "かくう じろう" }]);
  const pair = rowA.players.find(p => p.label === "架空 三郎・架空 四郎");
  assert.deepStrictEqual(pair.people.map(({ name, team }) => [name, team]), [
    ["架空 三郎", "架空卓球部"], ["架空 四郎", "架空第2クラブ"],
  ]);

  // ③ 重複の疑いは両方の団体に1件ずつ
  d.rows.forEach(r => {
    const dup = r.issues.filter(i => i.type === "dup");
    assert.strictEqual(dup.length, 1, r.team_name + " に重複の疑いが1件");
    assert.match(dup[0].detail, /架空 太郎/);
  });

  // ① 集計の定義が申込の一覧と同じ
  const list = db.getSubmissionList(t.id);
  assert.strictEqual(list.totals.confirmed, d.totals.entries);
  assert.strictEqual(list.rows.reduce((n, r) => n + r.entries, 0), d.rows.reduce((n, r) => n + r.entries, 0));

  // ④ 連絡先(電話・メール)を返さない
  const raw = JSON.stringify(d);
  assert.ok(!raw.includes("0154-00-0000") && !raw.includes("desk@example.com"), "電話・メールを含めない");

  // ① 取り消した出場は数えない
  const view = db.getSubmissionEditView(a, { admin: true });
  const one = view.entries.find(e => e.event === "男子ダブルス");
  const r = db.editSubmission(a, { entries: [{ entrant_id: one.entry_id, cancel: true }], reason: "検証" }, { actor: "admin" });
  assert.ok(!r.error, r.error);
  const d2 = db.getEntryDesk(t.id);
  const rowA2 = d2.rows.find(x => x.submission_id === a);
  assert.strictEqual(rowA2.entries, 2);
  assert.strictEqual(rowA2.cancelled, 1);
  assert.strictEqual(d2.totals.entries, 4);
});

test("大会一覧は 受付中 → 受付前 → 終了 の順で、出場数と団体数が出る", () => {
  const before = tournament("受付前の大会", false, "2099-10-01");
  const open = tournament("受付中の大会", true, "2099-10-05");
  const done = db.createTournament({ name: "終わった大会", date: "2000-01-01" });
  apply(open, "架空クラブ", [{ event: "一般男子シングルス", type: "singles", name: "一覧 太郎", furigana: "いちらん たろう", team: "架空クラブ" }]);
  const { items } = db.getEntryDeskList();
  const pos = (id) => items.findIndex(x => x.id === id);
  assert.ok(pos(open.id) < pos(before.id) && pos(before.id) < pos(done.id), "並び順");
  const it = items.find(x => x.id === open.id);
  assert.strictEqual(it.state, "open");
  assert.strictEqual(it.entries, 1);
  assert.strictEqual(it.teams, 1);
  assert.strictEqual(items.find(x => x.id === done.id).state, "closed");
  assert.strictEqual(items.find(x => x.id === before.id).state, "before");
});

test("受付台帳は選手単位の確定済みIDだけを返す。ペアと団体で未照合枠を推測しない", () => {
  const t = tournament("選手台帳リンク検証大会", true, "2099-11-20");
  const club = "合成受付クラブ";
  db.updateEntrySettings(t.id, {
    entries_open: 1, entry_deadline: "2099-11-20",
    event_config: [...EVENTS, { name: "男子団体戦", type: "team", fee: 1000, per_team: 3, per_team_min: 2 }],
  });
  const addPlayer = name => db.createPlayer({ name, team: club });
  const solo = addPlayer("見本 単一");
  const p1 = addPlayer("見本 一組");
  const unlinked = addPlayer("見本 二組"); // 同名・同所属でも、IDを確定させた申込ではない
  const member = addPlayer("見本 団一");
  const retired = addPlayer("見本 旧姓");
  const current = addPlayer("見本 新姓");
  const jttaId = "100000001";
  for (const person of [solo,member,retired,unlinked]) {
    assert.ok(db.playerJtta.set(person.id,{jtta_id:jttaId,verified:true},"test").ok);
  }
  assert.ok(db.playerJtta.set(p1.id,{jtta_id:"100000002",verified:false},"test").ok);
  const sub = apply(t, club, [
    { event: "一般男子シングルス", type: "singles", name: solo.name, team: club, player_id: solo.id },
    { event: "男子ダブルス", type: "doubles", name1: p1.name, name2: "見本 二組", team1: club, team2: club, player_id1: p1.id },
    { event: "男子団体戦", type: "team", team_name: club, members: [member.name, retired.name, "見本 団三"],
      members_detail: [{ name: member.name, team: club, player_id: member.id }, { name: retired.name, team: club, player_id: retired.id },
        { name: "見本 団三", team: club }] },
  ]);
  const before = db.getEntryDesk(t.id).rows.find(r => r.submission_id === sub);
  const people = (row, kind) => row.players.find(entry => entry.kind === kind).people;
  const marks = people => people.map(p => p.jtta_verified === true);
  assert.deepStrictEqual(people(before, "singles").map(p => p.player_id), [solo.id]);
  assert.deepStrictEqual(people(before, "doubles").map(p => p.player_id), [p1.id, undefined]);
  assert.deepStrictEqual(people(before, "team").map(p => p.player_id), [member.id, retired.id, undefined]);
  assert.deepStrictEqual(marks(people(before,"singles")), [true]);
  assert.deepStrictEqual(marks(people(before,"doubles")), [false,false]);
  assert.deepStrictEqual(marks(people(before,"team")), [true,true,false]);
  const detail = db.getEntryDesk(t.id,{submissionId:sub});
  assert.deepStrictEqual(marks(people(detail.row,"team")), [true,true,false]);
  assert.ok(!JSON.stringify(detail).includes(jttaId));
  assert.ok(!JSON.stringify(db.getEntryDesk(t.id,{summary:true})).includes("jtta_verified"));
  const full = db.getEntries(t.id);
  assert.deepStrictEqual(full.find(e=>e.entry_event==="一般男子シングルス").jtta_verified, [true]);
  assert.deepStrictEqual(full.find(e=>e.entry_event==="男子ダブルス").jtta_verified, [false,false]);
  assert.deepStrictEqual(full.find(e=>e.entry_event==="男子団体戦").jtta_verified, [true,true,false]);
  assert.ok(!JSON.stringify(full).includes(jttaId));
  assert.ok(db.playerJtta.set(p1.id,{verified:true},"test").ok);
  assert.deepStrictEqual(marks(people(db.getEntryDesk(t.id,{submissionId:sub}).row,"doubles")), [true,false]);

  const result = db.mergePlayers(current.id, retired.id);
  assert.ok(!result.error, result.error);
  const after = db.getEntryDesk(t.id).rows.find(r => r.submission_id === sub);
  assert.deepStrictEqual(people(after, "team").map(p => [p.name, p.player_id]), [
    [member.name, member.id], [retired.name, current.id], ["見本 団三", undefined],
  ]);
  assert.deepStrictEqual(marks(people(after,"team")), [true,true,false]);
  assert.ok(db.playerJtta.set(solo.id,{jtta_id:""},"test").ok);
  assert.deepStrictEqual(marks(people(db.getEntryDesk(t.id,{submissionId:sub}).row,"singles")), [false]);
});

test("存在しない大会は error", () => {
  assert.ok(db.getEntryDesk("nope").error);
});

test("種目の略称: 表の見出しに収まる短い名前。重なるときは先頭6字", () => {
  const { shortEventName } = require("../public/admin/entry-desk.js");
  const all = ["一般男子シングルス", "中学女子シングルス", "男子ダブルス", "混合ダブルス", "団体戦", "男子団体"];
  assert.deepStrictEqual(all.map(n => shortEventName(n, all)), ["一般男", "中学女", "男D", "混D", "団体戦", "男団体戦"]);
  assert.strictEqual(shortEventName("ラージボール"), "ラージボー", "当たらないものは先頭5字");
  const clash = ["一般男子シングルスA", "一般男子シングルスB"];
  assert.deepStrictEqual(clash.map(n => shortEventName(n, clash)), ["一般男子シン", "一般男子シン"]);
});

test("取り消しは「元に戻す」で復元できる(確認ダイアログなしの取り消しの裏付け)", () => {
  const t = tournament("取消戻し大会", true, "2099-11-20");
  const sid = apply(t, "取消戻しクラブ", [
    { event: "一般男子シングルス", type: "singles", name: "戻し 太郎", furigana: "もどし たろう", team: "取消戻しクラブ" },
    { event: "一般女子シングルス", type: "singles", name: "戻し 花子", furigana: "もどし はなこ", team: "取消戻しクラブ" },
  ]);
  const ids = () => db.getSubmissionEditView(sid, { admin: true }).entries.map(e => e.entry_id);
  const before = ids();
  const c = db.editSubmission(sid, { entries: before.map(id => ({ entrant_id: id, cancel: true })), reason: "運営が取り消し" }, { actor: "admin" });
  assert.ok(!c.error, c.error);
  assert.strictEqual(db.getEntryDesk(t.id).totals.entries, 0);
  const r = db.editSubmission(sid, { entries: before.map(id => ({ entrant_id: id, restore: true })), reason: "取り消しを元に戻した" }, { actor: "admin" });
  assert.ok(!r.error, r.error);
  assert.strictEqual(db.getEntryDesk(t.id).totals.entries, 2, "戻すと出場数が元に戻る");
});

test("開閉できる見出しは、右向き・下向きの矢印を持ち、標準の三角を消す", () => {
  const read = (f) => require("node:fs").readFileSync(require("node:path").join(__dirname, "../public/admin", f), "utf8");
  const css = read("entry-desk.css"), js = read("entry-desk.js");
  const details = js.match(/h\("details",\s*\{[^}]*\}/g) || [];
  assert.ok(details.length >= 3);
  details.forEach(d => assert.match(d, /ed-fold/, "矢印の無い開閉がある: " + d));
  assert.match(css, /\.ed-fold > summary::before[^}]*rotate\(45deg\)/);
  assert.match(css, /\.ed-fold\[open\] > summary::before[^}]*rotate\(135deg\)/);
  assert.match(css, /\.ed-fold > summary::-webkit-details-marker \{ display: none; \}/);
  assert.match(css, /\.ed-fold > summary \{[^}]*min-height: 44px[^}]*list-style: none/);
});

test("受付一覧は検索と一括操作に必要な項目を残し、個別詳細は指定大会の1件を返す", () => {
  const t = tournament("受付の部分取得検証", true, "2099-11-20");
  const id = apply(t, "検証クラブ", [
    { event: "一般男子シングルス", type: "singles", name: "部分 取得", furigana: "ぶぶん しゅとく", team: "検証学校" },
  ]);
  const full = db.getEntryDesk(t.id);
  const summary = db.getEntryDesk(t.id, { summary: true });
  assert.deepStrictEqual(summary.totals, full.totals);
  assert.deepStrictEqual(Object.keys(summary.rows[0].players[0]).sort(), ["entrant_id", "event", "kana", "label", "status"]);
  assert.deepStrictEqual(db.getEntryDesk(t.id, { submissionId: id }), { row: full.rows[0] });
  assert.ok(db.getEntryDesk(t.id, { submissionId: "不存在" }).error);
  assert.ok(db.getEntryDesk(tournament("他の受付検証", false).id, { submissionId: id }).error);
});

test("大会ホームは申込団体・実人数・出場枠・参加費を別集計し、台情報や個人情報を返さない", () => {
  const t = tournament("申込の合成大会", true, "2099-10-10");
  const a = db.createPlayer({name:"架空 ホーム甲",team:"学校甲"});
  const b = db.createPlayer({name:"架空 ホーム乙",team:"学校乙"});
  const add = (p,opts) => db.createEntrant({tournament_id:t.id, event:EVENTS[0].name,
    name:p.name,team:p.team,player_id:p.id,status:"confirmed",fee:700,...opts});
  add(a);
  add(b);
  add(a,{event:EVENTS[2].name,is_doubles:1,partner_name:b.name,partner_team:b.team,partner_player_id:b.id,fee:1000});
  add(a,{status:"cancelled",team:"取消クラブ"});
  add(b,{status:"rejected",team:"却下クラブ"});
  add(b,{status:"pending",team:"保留クラブ"});
  const summary = () => db.getEntryDeskList(true,t.id).items.find(x=>x.id===t.id).reception;
  const r = summary();
  assert.deepStrictEqual([r.teams,r.participants,r.slots,r.appearances,r.fee,r.pending,r.unmatched],[2,2,3,4,2400,1,0]);
  assert.deepStrictEqual(r.events.map(e=>[e.kind,e.count]),[["singles",2],["doubles",1]]);
  assert.doesNotMatch(JSON.stringify(r),/ホーム甲|学校甲|player_id|busy|free|table_no/);
  add(b,{event:"団体戦",team:"学校乙",name:"団体Ａ",team_members:[a.name,b.name],
    extra_json:JSON.stringify({members:[{name:a.name,player_id:a.id},{name:b.name,player_id:b.id}]}),fee:2000});
  const team = summary();
  assert.deepStrictEqual([team.teams,team.participants,team.appearances,team.fee],[2,2,6,4400]);
  assert.ok(!db.getEntryDeskList(true,"存在しない大会").items.some(x=>x.reception));
});

test("ホームの人数は未照合の氏名・所属を参考に重複を除き、申込チームは選手所属と区別する", () => {
  const t = tournament("合同の合成大会",true,"2098-01-10");
  apply(t,"Ａ クラブ",[
    {event:EVENTS[0].name,type:"singles",name:"架空 半田",team:"別学校"},
    {event:EVENTS[2].name,type:"doubles",name1:"架空　半田",name2:"架空 太郎二",team1:"別学校",team2:"別学校二"}
  ]);
  apply(t,"Aクラブ",[{event:EVENTS[1].name,type:"singles",name:"架空 花子二",team:"別学校三"}]);
  const items = db.getEntryDeskList(true).items;
  const r = items.find(x=>x.reception);
  assert.equal(r.id,t.id);
  assert.deepStrictEqual([r.reception.teams,r.reception.participants,r.reception.appearances,r.reception.slots],[1,3,4,3]);
  assert.ok(r.reception.unmatched>0);
  assert.equal(items.filter(x=>x.reception).length,1);
});

test("横断確認は台帳と同じ申込を返し、重複の確認と取消は両団体にだけ反映する", () => {
  const t = tournament("架空合同卓球大会", true, "2099-11-01");
  const add = team => apply(t,team,[{event:EVENTS[0].name,type:"singles",name:"架空 同名",furigana:"かくう どうめい",team}]);
  const a = add("架空東"), b = add("架空西");
  const queue = () => db.getReceptionReviews().groups.find(g=>g.id===t.id).rows;
  const dup = sid => db.getEntryDesk(t.id,{submissionId:sid}).row.issues.find(i=>i.type==="dup");
  assert.deepEqual(queue().map(r=>r.submission_id).sort(),[a,b].sort());
  assert.ok(queue().every(r=>Object.keys(r).sort().join(",")==="reasons,submission_id,team_name"));
  const action = {submission_id:a,fingerprint:dup(a).fingerprint,reviewed:true};
  assert.equal(dup(b).fingerprint,action.fingerprint);
  assert.equal(db.reviewEntryPair("別大会",action).status,409);
  assert.equal(db.reviewEntryPair(t.id,action).ok,true);
  assert.equal(db.reviewEntryPair(t.id,action).status,409);
  assert.ok(!dup(a) && !dup(b));
  assert.ok(queue().every(r=>!r.reasons.includes("別の団体と重複の疑い")));
  assert.equal(db.reviewEntryPair(t.id,{...action,submission_id:b,reviewed:false}).ok,true);
  assert.ok(dup(a) && dup(b));
});
