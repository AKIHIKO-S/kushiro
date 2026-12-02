const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-historical-"));
process.env.DB_PATH = path.join(dir, "test.db");
require("../db");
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
