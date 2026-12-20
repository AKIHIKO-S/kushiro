// 申込フォームの1画面化(2026-12-02 オーナー承認の見本。11-24の3段は廃止)の回帰テスト(生成されるHTMLの構造)。
// 画面の動き(段の移動・入力の保持・必須の確認・送信)は、ブラウザで実際に操作して確認した(手順は OPERATIONS.md ではなく作業記録)。
//
// 守らせる不変条件:
//   ① 受付中のフォームは3段(連絡先 / 種目と選手 / 確認して送信)で、TT_WIZARD が有効
//   ② 受付終了のフォームは3段にしない(従来のまま・送信ボタンは無効)
//   ③ 3段のときは、従来の確認画面(showConfirmModal)を出さずに送信へ進む(3段目が確認)
//   ④ 送信の直前に全段を確かめ、隠れた段の欄で送信が止まらないよう、段ごとの確認を自前で行う(noValidate)
//   ⑤ 段を切り替えても入力欄は消さない(表示の切替だけ)。送信成功後は道しるべと操作バーを隠し、リセットで1段目へ戻る
//   ⑥ 年配の方・スマホ向けに、入力欄とボタンの高さ・文字の大きさを確保する
// 実行: node --test test/entry-form-wizard.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const ef = require("../entry_form");

const T = { id: "t1", name: "架空大会", date: "2099-12-06", venue: "市民体育館", entry_deadline: "2099-11-30 17:00", status: "upcoming" };
const EV = [{ name: "一般男子シングルス", type: "singles", fee: 700 }, { name: "男子ダブルス", type: "doubles", fee: 1000 }];
const open = ef.buildEntryFormHTML(T, EV, { submit_url: "https://example.invalid/api/forms/submit" });

test("① 受付中は1画面(3段は廃止)。合計と送信は下に固定、選手名のまとめ入力がある", () => {
  assert.match(open, /const TT_WIZARD = false;/, "3段は動かさない");
  assert.match(open, /const TT_ONE = true;/);
  ["ttOneBuild", "ttBulkInit", "ttBulkOpen", "ttBulkClose", "ttEventKind"].forEach(f => assert.ok(open.includes("function " + f), f));
  assert.match(open, /if \(TT_ONE\) ttOneBuild\(\); else if \(!ttWizBuild\(\)\) ttBuildRail\(\);/);
  assert.match(open, /body\.one #ttBar \{ position: fixed;/, "合計と送信ボタンを下に固定");
  assert.ok(open.includes("申込内容を送信"), "従来の送信ボタンの文言も残る(受付終了の経路)");
});

test("② 受付終了のフォームは3段にしない", () => {
  const closed = ef.buildEntryFormHTML(T, EV, { submit_url: "https://example.invalid/api/forms/submit", capacity: { events: [], closed_reason: "締切を過ぎました。" } });
  assert.match(closed, /const TT_WIZARD = false;/);
  assert.match(closed, /const TT_ONE = false;/);
  assert.doesNotMatch(closed, /id="entry-name-note-title"/);
});

test("受付中は選手欄の前に手入力の注意と別タブの公式参加ガイドを表示する", () => {
  const note = open.match(/<section class="entry-name-note"[\s\S]*?<\/section>/)?.[0];
  assert.ok(note);
  assert.ok(open.indexOf(note) < open.indexOf('<div id="eventsContainer">'));
  assert.match(note, /候補が出ない場合や、候補に本人がいない場合/);
  assert.match(note, /漢字・ふりがなが違う場合も、必ず正しい表記に手入力で修正/);
  assert.match(note, /href="https:\/\/www\.kushirotta\.jp\/guide\/entry#players" target="_blank" rel="noopener noreferrer"/);
});

test("③④⑤ 送信前の確認画面は従来どおり出す。送信成功後は固定バーを隠す", () => {
  assert.match(open, /const needsReview = !pending \|\| \(pending.reviewOnly && !pending.retryPastDeadline\);/);
  assert.match(open, /if \(needsReview && !confirmation && !TT_WIZ\) \{[\s\S]*?if \(!await showConfirmModal\(data\)\) \{[\s\S]*?return false;/,
    "通常送信は確認画面を通り、送信済み内容の受付確認・同内容再送は確認済みの内容を使う");
  assert.match(open, /classList\.add\("wz-done"\)/);
  assert.match(open, /body\.one\.wz-done \{ padding-bottom: 0; \}/);
  assert.match(open, /#ttPendingSummary pre \{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;/,
    "設定変更で残す元の回答も、長文が横にはみ出さない");
});

test("⑥ 文字・入力欄・ボタンの大きさ", () => {
  assert.match(open, /body\.one \{[^}]*font-size: 16px/);
  assert.match(open, /min-height: 48px; font-size: 16px/, "入力欄");
  assert.match(open, /body\.one #ttBar #submitBtn \{[^}]*min-height: 54px/, "送信ボタン");
  assert.match(open, /border: 1\.5px solid #3d73b3 !important; background: #f6f9fd !important/, "直接入力欄は青い枠と淡い青地");
});

test("Excelは「申込済みの方」ボタンの横の小さなエリア(直接入力が主役)・入力候補は語の途中で折り返さない", () => {
  assert.match(open, /one-top/, "Excelの専用エリア");
  assert.match(open, /createElement\("details"\)[\s\S]*fold\.appendChild\(xl\)/);
  assert.match(open, /sb\.textContent = "入力内容を確認"/);
  assert.match(open, /id="xlFile"/, "テンプレートの読み込みは残る");
  assert.match(open, /entry-template\.xlsx/, "テンプレートのダウンロードは残る");
  // 候補: 名前を1行目、補足は1かたまりずつ(語の途中で切らない)
  assert.match(open, /\.tt-suggest__item \{\s*display: flex; flex-direction: column;/);
  assert.match(open, /\.tt-suggest__item small span \{ white-space: nowrap;/);
});
