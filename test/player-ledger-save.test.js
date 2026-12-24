// 所属歴の編集で、主所属と同じ時期の別所属を別々に扱うことを検証する。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.DB_PATH = ":memory:";
const db = require("../db");

test("台帳の所属変更は主所属だけを締める。兼籍先を選び直しても二重に追加しない", () => {
  const p = db.createPlayer({ name: "合成 甲", team: "旧所属" });
  db.addAffiliation(p.id, { team: "兼籍先", start_date: "2024-06-01" });
  const change = team => db.savePlayerLedger(p.id, { team, effective: "2026-04-01" });
  assert.equal(change("新所属").ok, true);
  assert.deepEqual(db.affiliationAt(p.id, "2026-03-31").map(a => a.team), ["旧所属", "兼籍先"]);
  assert.deepEqual(db.affiliationAt(p.id, "2026-04-01").map(a => a.team), ["兼籍先", "新所属"]);
  assert.equal(change("兼籍先").ok, true);
  assert.deepEqual(db.currentAffiliations(p.id).map(a => a.team), ["兼籍先"]);
  assert.equal(db.getPlayer(p.id).team, "兼籍先");
  assert.equal(change("").ok, true);
  assert.equal(db.currentAffiliations(p.id).length, 0);
});

test("台帳の確認内容は一括で保存し、古い画面・不正な日付・会員情報の不備では部分保存しない", () => {
  const p = db.createPlayer({ name: "合成 乙" });
  db.updatePlayer(p.id, { team: "旧所属" }); // 旧データ相当の履歴なし
  const data = { team: "新所属", effective: "2026-04-01" };
  for (const effective of ["", "2026-02-30"]) assert.ok(db.savePlayerLedger(p.id, { ...data, effective }).error);
  assert.equal(db.savePlayerLedger(p.id, { ...data, membership: { jtta_id: "123", verified: "不正", base_id: "", base_verified: false } }).status, 400);
  assert.equal(db.getPlayer(p.id).team, "旧所属");
  assert.equal(db.listAffiliations(p.id).length, 0);
  const membership = { jtta_id: "000000023", verified: true, base_id: "", base_verified: false };
  assert.equal(db.savePlayerLedger(p.id, { ...data, membership }, "試験").ok, true);
  assert.equal(db.playerJtta.get(p.id).verified, true);
  assert.equal(db.affiliationAt(p.id, "2025-01-01")[0].team, "旧所属");
  assert.equal(db.savePlayerLedger(p.id, { team: "他所属", effective: "2026-05-01", membership }).status, 409);
  assert.ok(db.savePlayerLedger(p.id, { team: "他所属", effective: "2025-04-01" }).error);
  assert.equal(db.getPlayer(p.id).team, "新所属");
  assert.equal(db.currentAffiliations(p.id).length, 1);
});
