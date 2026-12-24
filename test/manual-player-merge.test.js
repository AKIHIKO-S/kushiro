// 選手DBの手動統合を検証する。旧姓、現在の氏名、過去の選手ID、取り消しを確認する。
process.env.DB_PATH = ":memory:";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");

const player = (name, furigana = "") => db.createPlayer({ name, furigana, team: "架空検証クラブ", _allowAnyName: true });
function prepare(a, b, kind = "surname_change", source = b) {
  const identity_change = { kind, name_source_id: source.id, changed_on: "2026-04-01" };
  return { identity_change, preview: db.mergePlayers(a.id, b.id, { identity_change, dry_run: true }) };
}

test("改姓: 古いIDに現在名を採用し、旧姓・日付・担当・取消まで保存する", () => {
  const a = player("旧姓 検証子", "きゅうせい けんしょうこ");
  const b = player("新姓 検証子", "しんせい けんしょうこ");
  const { identity_change, preview } = prepare(a, b);
  assert.equal(preview.ok, true);
  assert.equal(preview.dry_run, true);
  assert.equal(db.getPlayer(b.id).id, b.id, "プレビューは書き込まない");
  const result = db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true, operator: "ops-test" });
  assert.equal(result.ok, true);
  const p = db.getPlayer(a.id);
  assert.equal(p.name, b.name);
  assert.equal(p.furigana, b.furigana);
  assert.equal(p.player_no, a.player_no);
  assert.ok(p.former_names.includes(a.name));
  assert.equal(p.identity_history[0].kind, "surname_change");
  assert.equal(p.identity_history[0].old_name, a.name);
  assert.equal(p.identity_history[0].new_name, b.name);
  assert.equal(p.identity_history[0].changed_on, "2026-04-01");
  assert.equal(p.identity_history[0].operator, "ops-test");
  assert.equal(db.getPlayers({ search: a.name })[0].id, a.id, "旧姓も管理検索できる");
  assert.equal(db.getPlayer(b.id).id, a.id);
  assert.equal(db.listPlayerMerges()[0].identity_change.kind, "surname_change");
  assert.equal(db.unmergePlayers(result.merge_id).ok, true);
  const undone = db.getPlayer(a.id);
  assert.equal(undone.name, a.name);
  assert.equal(undone.furigana, a.furigana);
  assert.ok(undone.identity_history[0].undone_at, "改姓記録自体は消さない");
  assert.equal(db.getPlayer(b.id).id, b.id);
});

test("名字のみ: 氏名を補完しても番号は不変、変更日不明は空欄", () => {
  const a = player("補完"), b = player("補完 検証子");
  const identity_change = { kind: "name_completion", name_source_id: b.id };
  const preview = db.mergePlayers(a.id, b.id, { identity_change, dry_run: true });
  const r = db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true });
  assert.equal(r.ok, true);
  assert.equal(r.survivor.name, b.name);
  assert.equal(r.survivor.identity_history[0].changed_on, "");
  assert.equal(r.survivor.player_no, a.player_no);
});

test("手動統合は確認・最新プレビュー・正しい区分と日付を必須とする", () => {
  const a = player("確認 甲"), b = player("確認 乙");
  const { identity_change, preview } = prepare(a, b);
  assert.ok(db.mergePlayers(a.id, b.id, { dry_run: true }).error);
  assert.ok(db.mergePlayers(a.id, b.id, { identity_change }).error);
  assert.ok(db.mergePlayers(a.id, b.id, { identity_change, same_person_confirmed: true }).error);
  for (const invalid of [{ ...identity_change, kind: "unknown" }, { ...identity_change, changed_on: "2026-02-30" }, { ...identity_change, name_source_id: "other" }]) {
    assert.ok(db.mergePlayers(a.id, b.id, { identity_change: invalid, dry_run: true }).error);
  }
  db.updatePlayer(b.id, { name: "別の登録 乙" });
  assert.ok(db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true }).error);
  assert.equal(db.getPlayer(b.id).id, b.id);
});

test("チェーン統合でも改姓履歴を引き継ぎ、取消後の手動変更を上書きしない", () => {
  const a = player("旧名 連鎖"), b = player("新名 連鎖"), c = player("統合 連鎖");
  const { identity_change, preview } = prepare(a, b);
  const r = db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true });
  const next = db.mergePlayers(c.id, a.id);
  assert.equal(db.getPlayer(c.id).identity_history[0].old_name, a.name);
  assert.equal(db.unmergePlayers(next.merge_id).ok, true);
  db.updatePlayer(a.id, { name: "後日の変更 連鎖", furigana: "こうじつ" });
  assert.equal(db.unmergePlayers(r.merge_id).ok, true);
  assert.equal(db.getPlayer(a.id).name, "後日の変更 連鎖");
  assert.equal(db.getPlayer(a.id).furigana, "こうじつ");
});

test("過去戦績と複の相方IDを付け替え、原本氏名・得点・公開・申込金額を保持する", () => {
  const a = player("旧登録 複検証"), b = player("現登録 複検証"), other = player("相手 複検証");
  const t = db.createTournament({ name: "架空統合大会", date: "2026-01-01", public_view_enabled: false });
  const match = db.createMatch({ tournament_id: t.id, event: "単", round: "決勝", winner_id: b.id, loser_id: other.id, winner_sets: 3, loser_sets: 1, sets: [[11, 5]] });
  const entry = db.createEntrant({ tournament_id: t.id, event: "複", name: other.name, partner_name: b.name, is_doubles: 1, player_id: other.id, partner_player_id: b.id, fee: 1700 });
  const { identity_change, preview } = prepare(a, b);
  assert.equal(preview.counts.matches, 1);
  assert.equal(preview.counts.entrants, 1);
  const r = db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true });
  assert.equal(r.ok, true);
  assert.equal(db.getMatch(match.id).winner_id, a.id);
  assert.equal(db.getMatch(match.id).winner_name, match.winner_name);
  assert.equal(db.getMatch(match.id).winner_sets, 3);
  assert.equal(db.getMatch(match.id).loser_sets, 1);
  assert.equal(db.getEntrant(entry.id).partner_player_id, a.id);
  assert.equal(db.getEntrant(entry.id).fee, 1700);
  assert.equal(db.getTournament(t.id).public_view_enabled, 0);
  assert.ok(db.getPlayer(a.id).matches.some(m => m.id === match.id));
  const pp = require("../lib/public-players").create(db);
  const me = pp.listPlayers({ q: b.name }).items[0];
  const page = pp.playerPage(me.pid);
  assert.ok(!JSON.stringify(page).includes("identity_history"));
  assert.ok(!JSON.stringify(page).includes("old_name"));
  assert.equal(db.unmergePlayers(r.merge_id).ok, true);
  assert.equal(db.getMatch(match.id).winner_id, b.id);
  assert.equal(db.getEntrant(entry.id).partner_player_id, b.id);
});

test("対戦相手同士・同じペアの2人を手動統合しない", () => {
  const a = player("対戦確認 甲"), b = player("対戦確認 乙");
  const t = db.createTournament({ name: "架空競合検証", date: "2026-01-01" });
  db.createScheduledMatch(t.id, { player1_name: a.name, player2_name: b.name, player1_id: a.id, player2_id: b.id });
  assert.match(prepare(a, b).preview.error, /同じ対戦/);
  const c = player("相方確認 甲"), d = player("相方確認 乙");
  db.createEntrant({ tournament_id: t.id, event: "複", name: c.name, partner_name: d.name, is_doubles: 1, player_id: c.id, partner_player_id: d.id });
  assert.match(prepare(c, d).preview.error, /同じ対戦/);
});

test("新しい記録が増えたプレビューは、再確認するまで適用しない", () => {
  const a = player("並行確認 甲"), b = player("並行確認 乙");
  const { identity_change, preview } = prepare(a, b);
  const t = db.createTournament({ name: "架空並行検証", date: "2026-01-01" });
  db.createEntrant({ tournament_id: t.id, event: "単", name: b.name, player_id: b.id });
  assert.match(db.mergePlayers(a.id, b.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true }).error, /変わりました/);
});

test("申込集計モードでも管理者は参照のみ、オーナーだけ手動統合を実行できる", async t => {
  process.env.KTTA_APP_MODE = "entry";
  process.env.ADMIN_KEY = "merge-admin-fixture";
  process.env.OWNER_KEY = "merge-owner-fixture";
  const { app } = require("../server");
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const a = player("HTTP 旧登録"), b = player("HTTP 新登録");
  const body = { duplicate_id: b.id, identity_change: { kind: "surname_change", name_source_id: b.id } };
  const admin = db.createAuthSession({ principal_type: "admin", principal_id: "ops-admin", scope: {}, ttl_seconds: 300 });
  const owner = db.createAuthSession({ principal_type: "owner", principal_id: "ops-owner", scope: {}, ttl_seconds: 300 });
  const call = (token, data, origin = base) => fetch(base + `/api/players/${a.id}/merge`, { method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...(token ? { Cookie: "ktta_session=" + token } : {}) }, body: JSON.stringify(data) });
  for (const token of [null, admin.token]) assert.equal((await call(token, { ...body, dry_run: true })).status, 401);
  assert.equal((await call(owner.token, body, "https://untrusted.example.invalid")).status, 403);
  const preview = await (await call(owner.token, { ...body, dry_run: true })).json();
  assert.equal(preview.ok, true);
  const result = await (await call(owner.token, { ...body, preview_signature: preview.preview_signature, same_person_confirmed: true })).json();
  assert.equal(result.ok, true);
  assert.equal(db.getPlayer(a.id).identity_history[0].operator, "ops-owner");
});

test("改姓日を境に戦績・対戦相手・帳票の氏名を切り替え、統合の取消も反映する", () => {
  const old = player("旧姓 試験者"), current = player("新姓 試験者"), rival = player("対戦 検証者");
  for (const date of ["2026-03-31", "2026-04-01"]) {
    const t = db.createTournament({ name: "合成大会", date });
    db.createMatch({ tournament_id: t.id, event: "男子シングルス", round: "決勝",
      winner_id: current.id, winner_name: current.name, loser_id: rival.id, loser_name: rival.name,
      winner_sets: 3, loser_sets: 1 });
  }
  const { identity_change, preview } = prepare(old, current);
  const r = db.mergePlayers(old.id, current.id, { identity_change, preview_signature: preview.preview_signature, same_person_confirmed: true });
  assert.equal(r.ok, true);
  const matches = db.getPlayerMatchesForEdit(old.id);
  assert.deepEqual(matches.map(m => m.winner_display_name), [current.name, old.name]);
  assert.deepEqual(matches.map(m => m.winner_name), [current.name, current.name]);
  const { describePlayerMatch } = require("../public/shared/player-match-records");
  assert.deepEqual(db.getPlayerMatchesForEdit(rival.id).map(m => describePlayerMatch(rival.id, m).opponent), [current.name, old.name]);
  const { makeReport } = require("../lib/player-match-report");
  const report = makeReport(r.survivor, [], matches, new Set(["name", "summary", "matches"]), old.name);
  assert.equal(report.info[0], "氏名　" + old.name);
  assert.equal(report.rows.length, 1);
  assert.equal(db.unmergePlayers(r.merge_id).ok, true);
  assert.ok(db.getPlayerMatchesForEdit(current.id).every(m => !m.winner_former_name));
});

test("改姓日不明のダブルスは原本に残る相方の旧姓だけを使う", () => {
  const { recordNames } = require("../lib/player-record-names");
  const { describePlayerMatch } = require("../public/shared/player-match-records");
  const change = { kind: "surname_change", old_name: "旧姓 試験子", new_name: "新姓 試験子", changed_on: "" };
  const sql = { prepare: () => ({ all: () => [{ survivor_id: "b", survivor_before_json: JSON.stringify({ identity_change: change }) }] }) };
  const { match } = recordNames(sql, id => id);
  const raw = { winner_id: "a", winner_name: "合成 一郎・旧姓　試験子", winner_partner_id: "b",
    winner_partner_name: "旧姓　試験子", winner_display_partner_name: change.new_name, loser_id: "c", loser_name: "合成 二郎" };
  const m = match(raw);
  assert.equal(describePlayerMatch("a", m).partner, change.old_name);
  assert.equal(describePlayerMatch("b", m).formerName, change.old_name);
  assert.equal(describePlayerMatch("c", m).opponent, "合成 一郎・旧姓 試験子");
  assert.equal(match({ ...raw, winner_partner_name: change.new_name }).winner_partner_former_name, undefined);
});
