// 実在選手を使わず、申込境界と本部受付のID紐付け契約を検証する。
process.env.DB_PATH = ':memory:';
process.env.ADMIN_KEY = 'entry-link-fixture';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const crypto = require('node:crypto');
const db = require('../db');
const { validatePlayerLink } = require('../lib/entry-player-link');
const SINGLE = '男子シングルス', DOUBLE = '男子ダブルス', TEAM = '男子団体';
const a = db.createPlayer({ name: '合成 甲', furigana: 'ごうせい こう', team: '架空甲クラブ' });
const b = db.createPlayer({ name: '合成 乙', furigana: 'ごうせい おつ', team: '架空乙クラブ' });
function tournament() {
  const t = db.createTournament({ name: '架空ID検証大会', date: '2099-05-04' });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_suggest_players: true, event_config: [
    { name: SINGLE, type: 'singles', fee: 500 }, { name: DOUBLE, type: 'doubles', fee: 1000 },
    { name: TEAM, type: 'team', fee: 2000, per_team: 3 },
  ] });
  return t;
}
const single = (p = a) => ({ event: SINGLE, type: 'singles', name: p.name, team: p.team, player_id: p.id });
const pair = () => ({ event: DOUBLE, type: 'doubles', name1: a.name, name2: b.name, team1: a.team, team2: b.team, player_id1: a.id, player_id2: b.id });
const form = entries => ({ team_name: '架空申込団体', contact_name: '合成 担当', contact_email: 'fixture@example.invalid', entries });

test('シングルスとダブルス両名の手動IDは保存・再照合でも保持される', () => {
  const t = tournament(), r = db.createTeamEntry(t.id, form([single(), pair()]));
  assert.equal(r.entry_count, 2);
  const s = db.getEntries(t.id).find(x => x.entry_event === SINGLE);
  const d = db.getEntries(t.id).find(x => x.entry_event === DOUBLE);
  assert.equal(s.player_id, a.id);
  assert.equal(d.player_id, a.id); assert.equal(d.partner_player_id, b.id);
  db.rematchTournamentPlayers(t.id);
  assert.equal(db.getEntrant(s.id).player_id, a.id);
  assert.equal(JSON.parse(db.getEntrant(d.id).player_match).p2.status, 'linked');
});

test('空白差だけなら氏名・読み・所属の一致で連携し、明示IDでは登録表記にそろえる', () => {
  const t = tournament();
  const date = t.date || '2099-05-04';
  for (const name of ['合成甲', '合成 甲', '合成　甲']) {
    assert.equal(db.suggestPlayers(name, a.team, 5, { exactName: true, entryDate: date })[0].player_id, a.id);
  }
  assert.equal(db.suggestPlayers('合成', a.team, 5, { exactName: true, entryDate: date }).length, 0);
  const entry = db.createTeamEntry(t.id, form([
    { ...single(), name: '合成甲', player_id: null, furigana: a.furigana },
    { ...pair(), name1: '合成　甲', name2: '合成乙' },
  ]), '', { confirm_player_links: true });
  assert.ok(entry.ok, entry.error);
  db.rematchTournamentPlayers(t.id);
  const [unconfirmed, confirmed] = entry.entrant_ids.map(id => db.getEntrant(id));
  assert.equal(unconfirmed.player_id, a.id);
  assert.equal(JSON.parse(unconfirmed.player_match).p1.status, 'linked');
  assert.equal(confirmed.name, a.name);
  assert.equal(confirmed.partner_name, b.name);
  assert.equal(confirmed.partner_player_id, b.id);
});

test('明示IDの氏名・所属の不一致と未知IDは申込全体を保存前に拒否する', () => {
  for (const bad of [{ name: '合成 別人' }, { team: b.team }, { team: '' }, { player_id: 'unknown' }, { player_id: {} }]) {
    const t = tournament();
    const r = db.createTeamEntry(t.id, form([pair(), { ...single(), ...bad }]));
    assert.ok(r.error, JSON.stringify(bad)); assert.equal(r.validation, true);
    assert.equal(db.getEntries(t.id).length, 0);
    assert.equal(db.getSubmissionList(t.id).rows.length, 0);
    assert.ok(!r.error.includes(a.team), '検証エラーにDB上の氏名・所属を返さない');
  }
});

test('選手2だけのペア希望はID・読み・申告を選手1へ同時に移す', () => {
  const t = tournament();
  const r = db.createTeamEntry(t.id, form([{ ...pair(), name1: '', player_id1: '', furigana2: 'ごうせい おつ', extra_json: { players: [{}, { age: 20 }] } }]));
  assert.ok(r.ok, r.error);
  const e = db.getEntrant(r.entrant_ids[0]);
  assert.equal(e.name, b.name); assert.equal(e.player_id, b.id); assert.equal(e.partner_player_id, null);
  assert.equal(e.furigana, 'ごうせい おつ'); assert.equal(JSON.parse(e.extra_json).players[0].age, 20);
});

test('団体はメンバーごとの所属・IDを詳細に保存し、氏名配列の対応違いを拒否する', () => {
  const t = tournament();
  const ent = { event: TEAM, type: 'team', team_name: '架空混成チーム', members: [a.name, b.name],
    members_detail: [a, b].map(p => ({ name: p.name, team: p.team, player_id: p.id })) };
  const r = db.createTeamEntry(t.id, form([ent]));
  assert.ok(r.ok, r.error);
  const detail = JSON.parse(db.getEntrant(r.entrant_ids[0]).extra_json).members;
  assert.deepEqual(detail.map(x => x.player_id), [a.id, b.id]);
  const bad = db.createTeamEntry(tournament().id, form([{ ...ent, members: [b.name, a.name] }]));
  assert.ok(bad.error);
});

test('氏名だけ一致してもentrantと旧tournament_playersへ強制リンクしない', () => {
  const t = tournament();
  const r = db.createTeamEntry(t.id, form([{ event: SINGLE, type: 'singles', name: a.name, team: b.team }]));
  assert.ok(r.ok); assert.equal(db.getEntrant(r.entrant_ids[0]).player_id, null);
  assert.equal(db.getTournamentPlayers(t.id).length, 0);
});

test('既存の6桁番号と旧内部IDは統合先へ解決し、先頭0を保持する', t => {
  const random = t.mock.method(crypto, 'randomInt', () => 12345);
  const p = db.createPlayer({ name: '架空 統合', furigana: 'かくう とうごう', team: '架空統合クラブ' });
  random.mock.restore();
  assert.equal(db.getPlayer(p.id).player_no, '012345');
  const byNo = db.createTeamEntry(tournament().id, form([single({ ...p, id: '012345' })]));
  assert.ok(byNo.ok, byNo.error); assert.equal(db.getEntrant(byNo.entrant_ids[0]).player_id, p.id);
  db.__resetSuggestCache();
  assert.equal(db.suggestPlayers('012345')[0].player_no, '012345');
  assert.deepEqual(db.suggestPlayers('01234'), [], '番号の前方一致で名簿を列挙しない');
  const dup = db.createPlayer({ name: p.name, team: p.team });
  db.mergePlayers(p.id, dup.id);
  const r = db.createTeamEntry(tournament().id, form([single({ ...p, id: dup.id })]));
  assert.ok(r.ok, r.error); assert.equal(db.getEntrant(r.entrant_ids[0]).player_id, p.id);
  assert.equal(db.getPlayer(dup.id).id, p.id);
});

test('新規発番は衝突時に再試行し、統合済み番号を再利用せず、既存番号を変えない', t => {
  const survivor = db.createPlayer({ name: '架空 保持', team: '架空クラブ' });
  const old = db.createPlayer({ name: '架空 廃番', team: '架空クラブ' });
  const no = db.getPlayer(old.id).player_no;
  db.mergePlayers(survivor.id, old.id);
  let tries = 0;
  const random = t.mock.method(crypto, 'randomInt', () => ++tries === 1 ? Number(no) : 999991);
  const fresh = db.createPlayer({ name: '架空 新規', team: '架空クラブ' });
  random.mock.restore();
  assert.equal(tries, 2); assert.equal(fresh.player_no, '999991'); assert.notEqual(fresh.player_no, no);
  const before = db.getPlayer(survivor.id).player_no;
  db.updatePlayer(survivor.id, { team: '架空変更クラブ' });
  assert.equal(db.getPlayer(survivor.id).player_no, before);
  const otherNo = before === '888881' ? '888882' : '888881';
  const plan = db.syncPlayerRegistry({ players: { [otherNo]: { name: survivor.name, main_team: '架空変更クラブ' } } }, { apply: true });
  assert.ok(plan.plan.hold.some(h => h.no === otherNo));
  assert.equal(db.getPlayer(survivor.id).player_no, before, '台帳の異番号で既存番号を上書きしない');
  assert.match(a.player_no, /^\d{6}$/); assert.match(b.player_no, /^\d{6}$/);
});

test('氏名旧字・別名の比較と所属は既存正規化規範を使う', () => {
  const context = { getPlayer: id => id === '012345' ? { id: 'real', name: '髙橋 甲', aliases: ['旧姓 甲'], teams: ['架空クラブ'] } : null,
    nameKey: s => String(s || '').replace(/\s/g, '').replace(/髙/g, '高'), teamKey: s => String(s || '').replace(/\s/g, '') };
  assert.equal(validatePlayerLink({ player_id: '012345', name: '高橋甲', team: '架空クラブ' }, context).player_id, 'real');
  assert.equal(validatePlayerLink({ player_id: '012345', name: '旧姓 甲', team: '架空クラブ' }, context).player_id, 'real');
  assert.ok(validatePlayerLink({ player_id: '012345', name: '高橋甲', team: '別クラブ' }, context).error);
});

test('申込編集はIDだけの変更と解除を保存し、氏名・所属変更は古いIDを外す', () => {
  const t = tournament(), r = db.createTeamEntry(t.id, form([single()]));
  const id = r.entrant_ids[0];
  const edit = fields => db.editSubmission(r.submission_id, { entries: [{ entrant_id: id, ...fields }] }, { actor: 'admin' });
  assert.ok(edit({ player_id: null }).ok); assert.equal(db.getEntrant(id).player_id, null);
  assert.ok(edit({ player_id: a.id }).ok); assert.equal(db.getEntrant(id).player_id, a.id);
  assert.ok(edit({ team: b.team, player_id: a.id }).error); assert.equal(db.getEntrant(id).team, a.team);
  assert.ok(edit({ team: b.team }).ok); assert.equal(db.getEntrant(id).player_id, null);
  db.rematchTournamentPlayers(t.id);
  assert.equal(db.getEntrant(id).player_id, null);
  assert.equal(JSON.parse(db.getEntrant(id).player_match).p1.status, 'dismissed');
});

test('団体編集でメンバーを変えたら以前のIDを引き継がない', () => {
  const t = tournament(), r = db.createTeamEntry(t.id, form([{ event: TEAM, type: 'team', team_name: '架空混成', members: [a.name], members_detail: [{ name: a.name, team: a.team, player_id: a.id }] }]));
  const id = r.entrant_ids[0];
  assert.ok(db.editSubmission(r.submission_id, { entries: [{ entrant_id: id, members: [b.name] }] }, { actor: 'admin' }).ok);
  assert.ok(!JSON.parse(db.getEntrant(id).extra_json).members[0].player_id);
});

test('本部手動受付は別UIのaddを正規化する経路でも全形式の明示IDを通す', () => {
  const t = tournament();
  const r = db.createManualSubmission(t.id, { contact: { team_name: '架空本部受付' }, add: [single(), pair(),
    { event: TEAM, team_name: '架空団体', members: [a.name], members_detail: [{ name: a.name, team: a.team, player_id: a.id }] }] }, 'fixture-operation-01');
  assert.ok(r.ok, r.error); assert.equal(r.entry_count, 3);
  assert.equal(db.getEntries(t.id).find(x => x.entry_event === DOUBLE).partner_player_id, b.id);
  assert.equal(JSON.parse(db.getEntrant(r.entrant_ids[2]).extra_json).members[0].player_id, a.id);
});

test('旧createEntryも不一致IDを拒否し、同姓同名だけでは既存マスタへ付けない', () => {
  const t = tournament();
  assert.ok(db.createEntry(t.id, { ...a, player_id: b.id, events: [SINGLE] }).error);
  const r = db.createEntry(t.id, { name: a.name, team: a.team, events: [SINGLE] });
  assert.ok(r.ok); assert.notEqual(r.player_id, a.id);
  const again = db.createEntry(t.id, { name: a.name, team: a.team, events: [SINGLE] });
  assert.equal(again.player_id, r.player_id); assert.equal(again.new_player, false);
});

test('公開候補と受付の実HTTP: ticket/大会スイッチ/最小文字数/最大5件/PII非開示を維持', async t => {
  const { app } = require('../server'), server = app.listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`, tour = tournament();
  const base = `${origin}/api/public/tournaments/${tour.id}/`;
  const ticket = await (await fetch(base + 'suggest-ticket', { method: 'POST' })).json();
  assert.equal((await fetch(base + 'suggest/players?q=合成')).status, 401);
  const headers = { 'X-Suggest-Ticket': ticket.ticket };
  const items = (await (await fetch(base + 'suggest/players?q=合成', { headers })).json()).items;
  assert.ok(items.some(x => x.player_id === a.id)); assert.ok(items.length <= 5);
  const byNo = (await (await fetch(base + 'suggest/players?q=' + a.player_no, { headers })).json()).items;
  assert.equal(byNo[0].player_id, a.id); assert.equal(byNo[0].player_no, a.player_no);
  items.forEach(x => assert.deepEqual(Object.keys(x).sort(), ['furigana', 'name', 'player_id', 'player_no', 'team']));
  const oneChar = (await (await fetch(base + 'suggest/players?q=合', { headers })).json()).items;
  assert.ok(oneChar.some(x => x.player_id === a.id));
  assert.ok(oneChar.length <= 5);
  assert.deepEqual((await (await fetch(base + 'suggest/players?q=%E3%80%80', { headers })).json()).items, []);
  assert.equal((await fetch(base + 'suggest/players?q=合成', { headers: { ...headers, Origin: 'https://outside.example.invalid' } })).status, 403);
  const submit = await fetch(base + 'submit-team-entry', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(form([{ ...single(), team: b.team }])) });
  assert.equal(submit.status, 400); assert.match((await submit.json()).error, /所属と選手ID/);
  assert.equal(db.getEntries(tour.id).length, 0);
  db.updateEntrySettings(tour.id, { entry_suggest_players: false });
  assert.equal((await fetch(base + 'suggest/players?q=合成', { headers })).status, 404);
});

test('中学生の申込は学校の略称と空欄を補完し、ペアを別々の学校・IDに紐づける', () => {
  const p = db.createPlayer({ name: '学校照合 甲', furigana: 'がっこうしょうごう こう', team: '架空星見中学校' });
  const q = db.createPlayer({ name: '学校照合 乙', furigana: 'がっこうしょうごう おつ', team: '架空風見中学校' });
  const t = tournament();
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [
    { name: SINGLE, type: 'singles', category: 'middle', fee: 500 },
    { name: DOUBLE, type: 'doubles', category: 'middle', fee: 1000 },
  ] });
  const r = db.createTeamEntry(t.id, form([
    { event: SINGLE, type: 'singles', name: p.name, furigana: p.furigana, team: '架空星見' },
    { event: DOUBLE, type: 'doubles', name1: p.name, furigana1: p.furigana, team1: '架空星見中', team: '架空星見中',
      name2: q.name, furigana2: q.furigana },
  ]), '', { confirm_player_links: true });
  assert.ok(r.ok, r.error);
  const [s, d] = r.entrant_ids.map(db.getEntrant);
  assert.equal(s.team, p.team);
  assert.equal(s.player_id, p.id);
  assert.equal(d.team, p.team);
  assert.equal(d.player_id, p.id);
  assert.equal(d.partner_team, q.team);
  assert.equal(d.partner_player_id, q.id);
  assert.match(JSON.parse(d.player_match).p2.reason, /中学校が一致/);
});

test('中学生の同姓同名は学校の略称で区別し、空欄や明示された別所属を誤照合しない', () => {
  const p = db.createPlayer({ name: '学校 同名', furigana: 'がっこう どうめい', team: '架空東中学校' });
  db.createPlayer({ name: p.name, furigana: p.furigana, team: '架空西中学校' });
  for (const [team, linked] of [['架空東', p.id], ['', null], ['架空クラブ', null]]) {
    const t = tournament();
    db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: SINGLE, type: 'singles', category: 'middle', fee: 500 }] });
    const r = db.createTeamEntry(t.id, form([{ event: SINGLE, type: 'singles', name: p.name, furigana: p.furigana, team }]));
    assert.ok(r.ok, r.error);
    const e = db.getEntrant(r.entrant_ids[0]);
    assert.equal(e.player_id, linked);
    assert.equal(e.team || '', linked ? p.team : team);
  }
  const open = db.createTeamEntry(tournament().id, form([{ ...single(p), team: '架空東' }]));
  assert.match(open.error, /所属と選手IDが一致しません/);
});

test('中学生の所属空欄は本人の学校が確認できれば公開申込で通り、根拠がなければ入力を促す', () => {
  const p = db.createPlayer({ name: '合成 中学生徒', furigana: 'ごうせい ちゅうがくせいと', team: '架空丘陵中学校' });
  const t = tournament();
  db.updateEntrySettings(t.id, {
    entries_open: 1, event_config: [{ name: SINGLE, type: 'singles', category: 'middle', fee: 500 }],
    field_config: { version: 2, fields: { player_team: 'required', furigana: 'required' } },
  });
  const submit = person => db.createTeamEntry(t.id, {
    ...form([{ event: SINGLE, type: 'singles', team: '', ...person }]),
    contact_tel: '000-0000-0000',
  }, '', { enforce: true, confirm_player_links: true });
  const ok = submit({ name: p.name, furigana: p.furigana });
  assert.ok(ok.ok, ok.error);
  assert.equal(db.getEntrant(ok.entrant_ids[0]).team, p.team);
  assert.equal(db.getEntrant(ok.entrant_ids[0]).player_id, p.id);
  assert.match(submit({ name: '該当 未登録', furigana: 'がいとう みとうろく' }).error, /所属を入力/);
});

test('受付で氏名・読み・所属がそろう枠だけを自動連携し、団体メンバーとペアのIDも個別に保持する', () => {
  const t = tournament();
  const ambiguous = db.createPlayer({ name: '合成 同名', furigana: 'ごうせい どうめい', team: a.team });
  db.createPlayer({ name: ambiguous.name, furigana: ambiguous.furigana, team: a.team });
  const r = db.createTeamEntry(t.id, form([
    { ...single(), player_id: null, furigana: a.furigana },
    { ...single(), player_id: null, furigana: a.furigana, team: b.team },
    { ...single(ambiguous), player_id: null, furigana: ambiguous.furigana },
    { ...pair(), player_id1: null, player_id2: null, furigana1: a.furigana, furigana2: b.furigana },
    { event: TEAM, type: 'team', team_name: '架空団体戦', members: [a.name, b.name],
      members_detail: [{ name: a.name, furigana: a.furigana, team: a.team }, { name: b.name, team: b.team }] },
  ]));
  assert.ok(r.ok, r.error);
  const [s, otherTeam, sameName, d, team] = r.entrant_ids.map(db.getEntrant);
  assert.equal(s.player_id, a.id);
  assert.equal(otherTeam.player_id, null);
  assert.equal(sameName.player_id, null);
  assert.deepEqual([d.player_id, d.partner_player_id], [a.id, b.id]);
  assert.deepEqual(JSON.parse(team.extra_json).members.map(m => m.player_id), [a.id, null]);
});

test('氏名相違は受付一覧と申込詳細に出し、採用した側にだけ訂正して別名・履歴・料金を保持する', () => {
  const t = tournament(), other = tournament();
  const prior = db.createPlayer({ name: '改姓前 例子', furigana: 'かいせいまえ れいこ', team: '架空改姓クラブ' });
  const renamed = '改姓後 例子', typo = '合生 乙';
  const r = db.createTeamEntry(t.id, form([
    { ...single(prior), name: renamed, player_id: null, furigana: prior.furigana },
    { ...pair(), name2: typo, player_id2: null, furigana2: b.furigana },
  ]));
  assert.ok(r.ok, r.error);
  const summary = () => db.getEntryDesk(t.id, { summary: true }).rows[0];
  const detail = () => db.getEntryDesk(t.id, { submissionId: r.submission_id }).row;
  assert.equal(summary().name_difference_count, 2);
  assert.equal(summary().name_differences, undefined);
  const [first, second] = detail().name_differences;
  assert.deepEqual([first.slot, second.slot], ['p1', 'p2']);
  assert.equal(second.candidates[0].player_id, b.id);
  assert.equal(db.getEntrant(second.entrant_id).partner_player_id, null);
  const payload = (diff, choice) => ({
    submission_id: r.submission_id, entrant_id: diff.entrant_id, slot: diff.slot, choice,
    player_id: diff.candidates[0].player_id, entry_name: diff.name, database_name: diff.candidates[0].name,
  });
  assert.equal(db.resolveEntryNameDifference(other.id, payload(second, 'database')).status, 404);
  assert.equal(db.resolveEntryNameDifference(t.id, { ...payload(second, 'database'), database_name: '古い表示' }).status, 409);
  assert.equal(db.resolveEntryNameDifference(t.id, { ...payload(second, 'database'), player_id: a.id }).status, 409);
  const fee = db.getSubmissionById(r.submission_id).total_amount;
  const useMaster = db.resolveEntryNameDifference(t.id, payload(second, 'database'));
  assert.ok(useMaster.ok, useMaster.error);
  const d = db.getEntrant(second.entrant_id);
  assert.deepEqual([d.player_id, d.partner_player_id, d.partner_name, d.partner_team], [a.id, b.id, b.name, b.team]);
  assert.equal(summary().name_difference_count, 1);
  const useEntry = db.resolveEntryNameDifference(t.id, payload(first, 'entry'));
  assert.ok(useEntry.ok, useEntry.error);
  const player = db.getPlayer(prior.id);
  assert.equal(player.name, renamed);
  assert.equal(player.player_no, prior.player_no);
  assert.equal(player.team, prior.team);
  assert.ok(JSON.parse(player.name_aliases).includes(prior.name));
  assert.equal(db.getEntrant(first.entrant_id).player_id, prior.id);
  assert.equal(summary().name_difference_count, 0);
  assert.equal(db.getSubmissionById(r.submission_id).total_amount, fee);
  assert.equal(db.listEntryChanges(t.id).filter(c => c.kind === 'edit').length, 2);
});

test('団体メンバーの氏名だけを訂正し、他のメンバーと回答を保持する', () => {
  const t = tournament(), typo = '合生 甲';
  const r = db.createTeamEntry(t.id, form([{ event: TEAM, type: 'team', team_name: '架空団体戦',
    members: [typo, b.name], members_detail: [{ name: typo, team: a.team, furigana: a.furigana, grade: '2' },
      { name: b.name, team: b.team, player_id: b.id }] }]));
  assert.ok(r.ok, r.error);
  const [diff] = db.getEntryDesk(t.id, { submissionId: r.submission_id }).row.name_differences;
  const result = db.resolveEntryNameDifference(t.id, { submission_id: r.submission_id, entrant_id: diff.entrant_id,
    slot: 'member:0', player_id: a.id, entry_name: typo, database_name: a.name, choice: 'database' });
  assert.ok(result.ok, result.error);
  const saved = db.getEntrant(diff.entrant_id);
  assert.deepEqual(JSON.parse(saved.team_members), [a.name, b.name]);
  assert.deepEqual(JSON.parse(saved.extra_json).members.map(m => m.player_id), [a.id, b.id]);
  assert.equal(JSON.parse(saved.extra_json).members[0].grade, '2');
});

test('実HTTP: 氏名相違は管理者だけに表示し、受付モードの管理者が詳細から訂正できる', async t => {
  const { app } = require('../server'), server = app.listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`, tour = tournament(), typo = '合生 乙';
  const submit = await fetch(`${origin}/api/public/tournaments/${tour.id}/submit-team-entry`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...form([{ ...single(b), name: typo, player_id: null, furigana: b.furigana }]), contact_tel: '000-0000-0000' }),
  });
  const receipt = await submit.json();
  assert.equal(submit.status, 201, receipt.error);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.name_differences, undefined);
  const { submission_id } = db.getSubmissionList(tour.id).rows[0];
  const base = `${origin}/api/tournaments/${tour.id}/desk`, detailUrl = `${base}?submission_id=${submission_id}`;
  assert.equal((await fetch(detailUrl)).status, 401);
  const headers = { 'X-Admin-Key': process.env.ADMIN_KEY, 'Content-Type': 'application/json', Origin: origin };
  const reviewsUrl = origin + '/api/entry-desk/reviews?tid=' + tour.id;
  assert.equal((await fetch(reviewsUrl)).status, 401);
  assert.equal((await fetch(base + '/pair-review', {method:'POST',headers:{Origin:origin}})).status, 401);
  const reviews = await fetch(reviewsUrl, {headers});
  assert.equal(reviews.status, 200);
  assert.match(reviews.headers.get('cache-control'), /no-store/);
  assert.ok((await reviews.json()).groups.find(g=>g.id===tour.id).rows.some(r=>r.submission_id===submission_id));
  const { row } = await (await fetch(detailUrl, { headers })).json();
  const [diff] = row.name_differences;
  assert.equal(diff.name, typo);
  assert.equal(diff.candidates[0].name, b.name);
  const body = JSON.stringify({ submission_id, entrant_id: diff.entrant_id, slot: 'p1', player_id: b.id,
    entry_name: typo, database_name: b.name, choice: 'database' });
  assert.equal((await fetch(base + '/name-review', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body })).status, 401);
  const resolved = await fetch(base + '/name-review', { method: 'POST', headers, body });
  assert.equal(resolved.status, 200, await resolved.clone().text());
  assert.equal(db.getEntrant(diff.entrant_id).player_id, b.id);
  assert.equal((await (await fetch(detailUrl, { headers })).json()).row.name_differences.length, 0);
});
