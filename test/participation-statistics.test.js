// 参加記録を申込統計に反映する(合成データのみ)
const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
process.env.DB_PATH = path.join(process.env.TEST_TMP || "/tmp", "participation-stats-" + process.pid + ".db");
const db = require("../db");
const S = require("../lib/entry-statistics");

const rec = (name, event, team) => ({ name, event, team, event_type: "singles" });
const payload = { format: "ktta-participation-v1", season: "2026", tournaments: [
  { id: "t-aaa", name: "合成A大会", date: "2026-05-01", records: [rec("架空 一郎", "男子S", "架空中"), rec("架空 一郎", "男子D", "架空中"), rec("架空 二郎", "男子S", "架空高")] },
  { id: "t-bbb", name: "合成B大会", date: "2026-06-01", records: [rec("架空 一郎", "男子S", "架空中"), rec("架空 花子", "女子S", "架空中")] },
] };

test("参加記録だけの大会は0人ではなく人数が出て、件数と参加費は記録なし", () => {
  assert.ok(!db.participation.apply(payload).error);
  const out = S.buildStatistics(db, "participation:t-aaa");
  assert.strictEqual(out.selected.unique_players, 2);
  assert.strictEqual(out.selected.person_slots, 3);
  for (const k of ["entries", "known_fee", "saved_fee", "estimated_fee", "unknown_fee_entries"]) assert.strictEqual(out.selected[k], null, k);
  assert.strictEqual(out.selected.origin, "participation");
  assert.strictEqual(out.normalized_entries.length, 0);
  assert.strictEqual(out.groups.length, 2);
  const annual = S.buildAnnualStatistics(db, "2026");
  assert.strictEqual(annual.totals.unique_players, 3); // 同じ人は大会をまたいで1人
  assert.strictEqual(annual.totals.person_slots, 5);
  assert.strictEqual(annual.totals.entries, null);
  assert.strictEqual(annual.totals.known_fee, null);
  assert.strictEqual(annual.totals.participation_tournaments, 2);
});

test("集計表の選手索引を複数大会で共有し、次の集計では同姓同名の追加を反映する", () => {
  const p = db.createPlayer({ name: "架空 一郎", team: "架空中" });
  const read = db.participation.createSourceReader();
  assert.strictEqual(read("t-aaa")[0].person_id, p.id);
  assert.strictEqual(read("t-bbb")[0].person_id, p.id);
  db.createPlayer({ name: "架空 一郎", team: "別の合成団体" });
  const out = S.buildStatistics(db, "participation:t-aaa", { part: "appearances" });
  assert.strictEqual(out.player_appearances.find(x => x.name === p.name).player_id, "");
});

test("対応づけた大会は申込が無ければ参加記録、申込があれば申込だけ(二重に数えない)", () => {
  const t = db.createTournament({ name: "合成アプリ大会", date: "2026-05-01" });
  assert.strictEqual(db.participation.link("t-aaa", t.id).ok, true);
  assert.ok(db.participation.link("t-bbb", t.id).error);
  assert.ok(db.participation.link("t-bbb", "none").error);
  let out = S.buildStatistics(db, t.id);
  assert.strictEqual(out.selected.unique_players, 2);
  assert.strictEqual(out.selected.person_slots, 3);
  assert.ok(!out.tournaments.some(x => x.id === "participation:t-aaa"));

  const original = db.getEntryStatisticsSource;
  db.getEntryStatisticsSource = id => {
    const src = original(id);
    if (id === t.id) src.entries = [{ id: "e1", status: "confirmed", event: "男子S", group_id: "g", group_name: "架空中", saved_fee: 500, estimated_fee: null, checks: [], people: [{ name: "架空 三郎", player_id: "p-3" }] }];
    return src;
  };
  try {
    out = S.buildStatistics(db, t.id);
    assert.strictEqual(out.selected.unique_players, 1);
    assert.strictEqual(out.selected.entries, 1);
    assert.strictEqual(out.selected.known_fee, 500);
    assert.strictEqual(out.participation.ignored, 3);
    const annual = S.buildAnnualStatistics(db, "2026");
    assert.strictEqual(annual.totals.person_slots, 3);
    assert.strictEqual(annual.totals.unique_players, 3);
    assert.strictEqual(annual.totals.entries, 1);
    assert.strictEqual(annual.totals.participation_ignored, 3);
  } finally { db.getEntryStatisticsSource = original; }

  assert.ok(db.participation.remove("t-aaa").removed);
  assert.strictEqual(db.participation.list().length, 1);
});
