// 申込フォームのふりがなを選手DBへ登録する規則(lib/entry-furigana.js)。架空名・合成データのテスト用DBだけで行う。
//  ① 氏名(漢字)が一致する選手に、ふりがなが空なら補完候補になる。カタカナは全角ひらがなに直す
//  ② 選手DBにふりがながある人は自動で上書きしない。食い違いは別に出し、上書きは行ごとの明示指定(overwrite)だけ
//  ③ 同姓同名は一括の対象から外し、個別に選べる。申込どうしで読みが違うものも個別
//  ④ 旧字・空白の揺れは現行の名寄せ規則(旧字畳み・空白除去)に合わせる
//  ⑤ 画面から来た値は信用しない(申込に無い読み・存在しないID・漢字入りの読みは書かない)
//  ⑥ 取り消した申込は使わない。ひらがなにできない読みは件数だけ数える
// 実行: node --test test/entry-furigana-register.test.js
process.env.DB_PATH = (process.env.TEST_TMP || "/tmp") + "/ktta_furireg_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
const { toHiraganaReading } = require("../lib/entry-furigana");
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

const T = db.createTournament({ name: "ふりがな検証大会", date: "2027-10-10" });
db.updateEntrySettings(T.id, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 500 }, { name: "男子ダブルス", type: "doubles", fee: 800 }],
  field_config: { version: 2, fields: { team_name: "required", furigana: "optional" }, custom: [], event_overrides: {} } });
let seq = 0;
const submit = (entries) => {
  const r = db.createTeamEntry(T.id, { team_name: "検証クラブ", contact_name: "担当 太郎", contact_tel: "0154-00-0000", contact_email: "t@example.com", entries }, "op-fr-" + (++seq), {});
  assert.ok(!r.error, r.error);
  return r;
};
const single = (name, furigana, team = "ク") => ({ event: "男子シングルス", type: "singles", name, furigana, team });
const mkPlayer = (name, furigana, team) => db.createPlayer({ name, furigana, team, _allowAnyName: true });
const fur = (id) => db.getPlayer(id).furigana;
const byName = (arr, n) => arr.find(x => x.name === n);

test("① 補完候補: ふりがなが空の選手に、全角ひらがなへ直して出る。1人ずつ・一括の両方で登録できる", () => {
  const p1 = mkPlayer("架空乙川一", "", "試験会");
  const p2 = mkPlayer("架空乙川二", "", "試験会");
  submit([single("架空乙川一", "カクウ オトカワイチ"), single("架空乙川二", "ｶｸｳ ｵﾄｶﾜﾆ")]);   // カタカナ・半角カナ
  const pv = db.previewEntryFurigana();
  assert.strictEqual(byName(pv.fill, "架空乙川一").to, "かくう おとかわいち");
  assert.strictEqual(byName(pv.fill, "架空乙川二").to, "かくう おとかわに", "半角カナも全角ひらがな");
  assert.ok(pv.counts.fill >= 2);
  const r = db.applyEntryFurigana(pv.fill.filter(x => x.name.startsWith("架空乙川")).map(x => ({ player_id: x.player_id, to: x.to })));
  assert.strictEqual(r.updated, 2);
  assert.strictEqual(fur(p1.id), "かくう おとかわいち");
  assert.strictEqual(fur(p2.id), "かくう おとかわに");
});

test("② 登録済みは上書きしない。食い違いは別に出し、上書きは overwrite の個別指定だけ", () => {
  const p = mkPlayer("架空丙山三", "かくう へいやまさん", "試験会");
  const same = mkPlayer("架空丙山四", "かくう へいやまよん", "試験会");
  submit([single("架空丙山三", "カクウ ヘイヤマミツ"), single("架空丙山四", "かくう へいやまよん")]);
  const pv = db.previewEntryFurigana();
  const cf = byName(pv.conflict, "架空丙山三");
  assert.ok(cf && cf.current === "かくう へいやまさん" && cf.variants[0].to === "かくう へいやまみつ");
  assert.ok(!byName(pv.fill, "架空丙山三"), "一括の補完には入らない");
  assert.ok(!byName(pv.conflict, "架空丙山四") && pv.counts.match >= 1, "一致済みは食い違いにも補完にも出ない");
  // 補完として送っても書かれない
  assert.strictEqual(db.applyEntryFurigana([{ player_id: p.id, to: "かくう へいやまみつ" }]).updated, 0);
  assert.strictEqual(fur(p.id), "かくう へいやまさん");
  // 明示の上書きだけ通る
  const r = db.applyEntryFurigana([{ player_id: p.id, to: "カクウ ヘイヤマミツ", overwrite: true }]);
  assert.strictEqual(r.overwritten, 1);
  assert.strictEqual(fur(p.id), "かくう へいやまみつ");
  assert.strictEqual(fur(same.id), "かくう へいやまよん");
});

test("③ 同姓同名は一括の対象から外す。読みが複数あるものも個別に選ぶ", () => {
  const a = mkPlayer("架空丁原五", "", "甲会");
  const b = mkPlayer("架空丁原五", "", "乙会");
  const m = mkPlayer("架空戊田六", "", "甲会");
  submit([single("架空丁原五", "かくう ていはらご"), single("架空戊田六", "かくう ぼだろく"), single("架空戊田六", "かくう ぼたろく", "別")]);
  const pv = db.previewEntryFurigana();
  assert.ok(!byName(pv.fill, "架空丁原五"), "同姓同名は一括に入らない");
  const amb = pv.ambiguous.find(x => x.name === "架空丁原五");
  assert.strictEqual(amb.players.length, 2);
  const mr = byName(pv.multi_reading, "架空戊田六");
  assert.strictEqual(mr.variants.length, 2);
  assert.ok(!byName(pv.fill, "架空戊田六"));
  assert.ok(pv.counts.ambiguous >= 1 && pv.counts.multi_reading >= 1);
  // 個別に選んだものだけ書ける
  assert.strictEqual(db.applyEntryFurigana([{ player_id: a.id, to: "かくう ていはらご" }]).updated, 1);
  assert.strictEqual(fur(a.id), "かくう ていはらご");
  assert.strictEqual(fur(b.id), "", "同姓同名のもう一方は変わらない");
  assert.strictEqual(db.applyEntryFurigana([{ player_id: m.id, to: "かくう ぼたろく" }]).updated, 1);
});

test("④ 旧字・空白の揺れは名寄せの規則に合わせる(髙橋=高橋・空白あり/なし)", () => {
  const p = mkPlayer("架空髙橋七", "", "試験会");
  submit([single("架空 高橋七", "かくう たかはしなな")]);
  const pv = db.previewEntryFurigana();
  const f = pv.fill.find(x => x.player_id === p.id);
  assert.ok(f, "旧字・空白が違っても同じ漢字として引き当てる");
  assert.strictEqual(f.to, "かくう たかはしなな");
});

test("⑤ 画面から来た値は信用しない(申込に無い読み・存在しないID・漢字入りの読み)", () => {
  const p = mkPlayer("架空己川八", "", "試験会");
  submit([single("架空己川八", "かくう きかわはち")]);
  assert.strictEqual(db.applyEntryFurigana([{ player_id: p.id, to: "ぜんぜん ちがう" }]).updated, 0, "申込に無い読み");
  assert.strictEqual(db.applyEntryFurigana([{ player_id: p.id, to: "架空 己川" }]).updated, 0, "漢字入り");
  assert.strictEqual(db.applyEntryFurigana([{ player_id: "no-such-id", to: "かくう きかわはち" }]).updated, 0, "存在しないID");
  assert.strictEqual(db.applyEntryFurigana("not-an-array").updated, 0);
  assert.strictEqual(fur(p.id), "");
  assert.strictEqual(db.applyEntryFurigana([{ player_id: p.id, to: "カクウ キカワハチ" }]).updated, 1, "申込にある読みはカタカナでも通る");
});

test("⑥ 取り消した申込は使わない。ひらがなにできない読みは件数だけ数える。形式の変換", () => {
  const p = mkPlayer("架空庚野九", "", "試験会");
  const r = submit([single("架空庚野九", "かくう こうのきゅう")]);
  const sid = r.submission_id;
  const raw = new (require("better-sqlite3"))(process.env.DB_PATH);
  raw.prepare("UPDATE entrants SET status='cancelled' WHERE submission_id=?").run(sid);   // 取り消し(テスト用DBだけ)
  raw.close();
  const pv = db.previewEntryFurigana();
  assert.ok(!pv.fill.find(x => x.player_id === p.id), "取り消した申込は対象外");
  const before = db.previewEntryFurigana().counts.invalid;
  submit([single("架空辛原十", "Kakuu Tsuruhara")]);
  assert.strictEqual(db.previewEntryFurigana().counts.invalid, before + 1, "英字の読みは数えるだけ");
  assert.strictEqual(toHiraganaReading("ヤマダ　タロウ"), "やまだ たろう");
  assert.strictEqual(toHiraganaReading("やまだ・たろう"), "やまだ たろう");
  assert.strictEqual(toHiraganaReading("ヤマダ"), "やまだ");
  assert.strictEqual(toHiraganaReading("山田 たろう"), null);
  assert.strictEqual(toHiraganaReading(""), null);
});
