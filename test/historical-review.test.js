const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-historical-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
const { summarizeEntries } = require("../lib/entry-summary");
const Database = require("better-sqlite3");
const sql = new Database(process.env.DB_PATH);
sql.prepare("INSERT INTO tournaments(id,name,date) VALUES('test-cup','テスト大会','2026-09-01')").run();
const { createHistoricalReviewStore } = require("../historical-review");
const store = createHistoricalReviewStore(process.env.DB_PATH);
after(() => { store.close(); sql.close(); fs.rmSync(dir, { recursive:true, force:true }); });

const roster = [
  {slot:1,name:"選手甲",team:"団体甲"}, {slot:2,name:"選手乙",team:"団体乙"},
  {slot:3,name:"選手丙",team:"団体丙"}, {slot:4,name:"選手丁",team:"団体丁"},
];

test("決勝未登録の台帳でも1回戦から入力でき、完了扱いにはしない", () => {
  const event = "新規シングルス";
  assert.equal(store.seedRoster("test-cup", event, roster).summary.complete, false);
  const added = store.addMatch("test-cup", event, {
    winner_slot: 1, loser_slot: 2, round: "1回戦", kind: "played", evidence: "原本p.1"
  }, "owner");
  assert.ok(added.id, added.error);
  assert.equal(added.ledger.summary.complete, false);
});

test("不戦勝の決勝も優勝者を確定し、照合完了を判定する", () => {
  const event = "不戦勝決勝";
  store.seedRoster("test-cup", event, roster.slice(0, 2));
  const added = store.addMatch("test-cup", event, {
    winner_slot: 1, loser_slot: 2, round: "決勝", kind: "walkover", evidence: "原本p.1"
  }, "owner");
  assert.ok(added.id, added.error);
  assert.equal(added.ledger.summary.champion, 1);
  assert.equal(added.ledger.summary.complete, true);
});

test("結果専用大会のシングルスにも、別々の照合済み選手IDが必要", () => {
  const t=db.createTournament({name:"確認専用",state:{historical_results_only:true}});
  const event="シングルス", people=["照合元一","照合元二"].map(name=>db.createPlayer({name}));
  store.seedRoster(t.id,event,roster.slice(0,2));
  const data={winner_slot:1,loser_slot:2,round:"決勝",kind:"played",evidence:"確認資料"};
  assert.match(store.addMatch(t.id,event,data,"owner").error,/両選手/);
  for(let i=0;i<2;i++)store.setIdentity(t.id,event,{slot:i+1,number:people[i].player_no,evidence:"本人確認"},"owner");
  assert.ok(store.addMatch(t.id,event,data,"owner").id);
});

test("ダブルスを4人に反映し、申込枠を増やさず、取消後は戦績にも残さない", () => {
  const event = "男子ダブルス Aブロック";
  const people = ["甲組一","甲組二","乙組一","乙組二"].map(name => db.createPlayer({name}));
  db.createEntrant({tournament_id:"test-cup",event,name:"申込済みの架空選手",team:"申込クラブ"});
  const entrantsBefore = db.getEntrants("test-cup");
  const feesBefore = summarizeEntries(entrantsBefore);
  assert.equal(entrantsBefore.length,1);
  store.seedRoster("test-cup", event, [
    {slot:1,name:"甲組一",team:"甲",partner_name:"甲組二",partner_team:"甲別所属"},
    {slot:2,name:"乙組一",team:"乙",partner_name:"乙組二",partner_team:"乙"},
  ], [{round:"決勝",slot_a:2,slot_b:1,source:"原本p.2 勝者要確認"}]);
  assert.ok(store.overview("test-cup").events.includes(event));
  const result = {winner_slot:1, loser_slot:2, round:"決勝", kind:"played", evidence:"原本p.1"};
  assert.match(store.addMatch("test-cup",event,result,"owner").error,/4人/);
  for (const i of [0,2]) {
    const d = {slot:i/2+1, number:people[i].player_no, partner_number:people[i+1].player_no, evidence:"本人確認"};
    const preview = store.setIdentity("test-cup",event,{...d,preview:true},"owner");
    assert.equal(preview.partner.name,people[i+1].name);
    assert.equal(store.getLedger("test-cup",event).slots[i/2].identity_pending,true);
    assert.equal(store.setIdentity("test-cup",event,d,"owner").slots[i/2].identity_pending,false);
  }
  const match = store.addMatch("test-cup",event,result,"owner");
  assert.ok(match.id,match.error);
  assert.equal(match.ledger.summary.complete,true);
  assert.deepEqual(db.getEntrants("test-cup"),entrantsBefore);
  assert.deepEqual(summarizeEntries(db.getEntrants("test-cup")),feesBefore);
  assert.equal(match.ledger.candidates.length,0);
  for (let i=0;i<4;i++) {
    const person=db.getPlayer(people[i].id);
    assert.equal(person.matches[0].id,match.id);
    assert.equal(person.matches[0].winner_partner_id,people[1].id);
    assert.equal(person.matches[0].loser_partner_id,people[3].id);
    assert.equal(person.appearances,1);
    const stats=db.getPlayers({search:people[i].name})[0];
    assert.equal(stats.match_wins,i<2?1:0);
    assert.equal(stats.match_losses,i<2?0:1);
  }
  assert.equal(db.completedPlayerIdsForTournaments(["test-cup"]).size,0);
  store.voidMatch("test-cup",event,match.id,"owner");
  assert.equal(store.getLedger("test-cup",event).candidates.length,1);
  for (const p of people) {
    assert.equal(db.getPlayer(p.id).matches.length,0);
    assert.equal(db.getPlayer(p.id).appearances,0);
  }
});

test("出場枠を一度だけ登録し、元の試合と未決枠を照合する", () => {
  const seeded = store.seedRoster("test-cup", "女子シングルス", roster);
  assert.equal(seeded.summary.entrants, 4);
  assert.equal(store.seedRoster("test-cup", "女子シングルス", roster).error, "出場枠台帳は登録済みです");
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,winner_name,loser_name,winner_team,loser_team,status)
    VALUES('final','test-cup','女子シングルス','決勝',7,'選手甲','選手乙','団体甲','団体乙','completed')`).run();
  const ledger = store.getLedger("test-cup", "女子シングルス");
  assert.equal(ledger.summary.matches, 1);
  assert.equal(ledger.summary.champion, 1);
  assert.deepEqual(ledger.pending.map(s=>s.slot), [3,4]);
});

test("手入力の試合は非公開で保存し、二重敗戦と片側だけのセット数を拒否する", () => {
  const base = {winner_slot:1, loser_slot:3, round:"準決勝", kind:"played", evidence:"原本p.1"};
  assert.match(store.addMatch("test-cup","女子シングルス",{...base,winner_sets:3,loser_sets:""},"owner").error,/セット数/);
  const added = store.addMatch("test-cup","女子シングルス",base,"owner");
  assert.ok(added.id);
  const row = sql.prepare("SELECT public_player_history,result_source,status,review_by FROM matches WHERE id=?").get(added.id);
  assert.deepEqual(row,{public_player_history:0,result_source:"historical_manual",status:"completed",review_by:"owner"});
  assert.match(store.addMatch("test-cup","女子シングルス",base,"owner").error,/敗者/);
  assert.equal(store.voidMatch("test-cup","女子シングルス",added.id,"owner").summary.pending,2);
  assert.equal(store.voidMatch("test-cup","女子シングルス",added.id,"owner").error,"この画面から取り消せる試合ではありません");
});

test("欠場判断は根拠必須で試合数に含まれず、解除できる", () => {
  assert.match(store.setDisposition("test-cup","女子シングルス",4,{disposition:"absent",evidence:""},"owner").error,/根拠/);
  const absent=store.setDisposition("test-cup","女子シングルス",4,{disposition:"absent",evidence:"大会本部確認"},"owner");
  assert.equal(absent.summary.absent,1);
  assert.equal(absent.summary.matches,1);
  assert.equal(store.setDisposition("test-cup","女子シングルス",4,{disposition:"",evidence:""},"owner").summary.pending,2);
  const win=store.addMatch("test-cup","女子シングルス",{winner_slot:3,loser_slot:4,round:"1回戦",kind:"played",evidence:"原本p.1"},"owner");
  assert.ok(win.id);
  assert.match(store.setDisposition("test-cup","女子シングルス",3,{disposition:"absent",evidence:"誤操作"},"owner").error,/勝利記録/);
});
