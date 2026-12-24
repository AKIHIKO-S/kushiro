// 公開フォームの送信制限を検証する。制限を受けた場合も入力を残し、解除後に手動で再試行できるようにする。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { buildEntryFormHTML } = require("../entry_form");

const html = buildEntryFormHTML({ id: "synthetic", name: "合成大会", date: "2099-05-04" }, []);
const script = html.slice(html.indexOf("let ttLastEntry = null;"), html.indexOf("function showMessage(text, type)"));

function fixture(responses) {
  let time = 100_000, timerId = 0;
  const timers = new Map(), storage = new Map(), elements = new Map(), calls = [], messages = [];
  function node(id) {
    const classes = new Set();
    const result = { id, disabled: false, textContent: "", style: {}, dataset: {},
      classList: { add: s => classes.add(s), remove: s => classes.delete(s), contains: s => classes.has(s) },
      setAttribute(k, v) { this[k] = v; }, removeAttribute(k) { delete this[k]; },
      append(...children) { for (const child of children) if (child.id) elements.set(child.id, child); },
      remove() { elements.delete(this.id); } };
    if (id) elements.set(id, result);
    return result;
  }
  const button = node("submitBtn"), box = node("messageBox");
  const answer = { name: "custom_answer", type: "textarea", value: "削除した自由回答の合成控え", disabled: false,
    closest: () => null, getAttribute: () => null };
  class Clock extends Date { static now() { return time; } }
  const data = { entries: [{ event: "合成シングルス", name: "合成 選手" }], custom_answer: answer.value };
  const context = vm.createContext({
    Date: Clock, URL, AbortController, Uint8Array, crypto: webcrypto,
    TOURNAMENT_ID: "synthetic", EVENTS: [], FIELD_CFG: {}, TT_ONE: true, TT_WIZ: false,
    SUBMIT_URL: "https://example.invalid/api/public/tournaments/synthetic/submit-team-entry",
    location: { href: "https://example.invalid/entry" }, window: {},
    sessionStorage: { setItem(k, v) { storage.set(k, v); }, getItem: k => storage.get(k), removeItem: k => storage.delete(k) },
    document: { getElementById: id => elements.get(id), createElement: () => node(),
      querySelector: () => null, querySelectorAll: () => [answer] },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, due: time + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    FormData: class { get() { return ""; } }, gatherFormData: () => {
      const result = structuredClone(data);
      if (answer.disabled) delete result.custom_answer;
      return result;
    },
    ttFormSync() {}, recalcTotal() {}, ttValidateEntryNames: () => true,
    showConfirmModal: async () => true,
    showMessage(text) { messages.push(text); elements.delete("ttRetryWait"); },
    fetch: async (url, init) => {
      calls.push({ url: String(url), opId: init.headers["X-Op-Id"], data: JSON.parse(init.body) });
      assert.ok(responses.length, "予定外の送信がない");
      return responses.shift();
    },
  });
  vm.runInContext(script, context);
  const run = code => vm.runInContext(code, context);
  return { run, button, box, elements, calls, storage, messages, answer,
    async submit(receiptOnly = false) { await run(`submitForm({preventDefault() {}, receiptOnly: ${receiptOnly}})`); },
    advance(ms) {
      time += ms;
      const due = [...timers].filter(([, t]) => t.due <= time);
      for (const [id, t] of due) { timers.delete(id); t.fn(); }
    } };
}
const response = (status, body, seconds) => new Response(JSON.stringify(body), {
  status, headers: seconds ? { "Retry-After": String(seconds) } : {},
});
const limited = seconds => response(429, { code: "entry_rate_limited", error: "時間をおいてください。", retry_after_seconds: seconds }, seconds);

test("送信429は同じop_id・キー・自由回答を保持し、期限まで無効・期限後も自動送信しない", async () => {
  const f = fixture([response(200, { review_ok: true }), limited(17), response(200, { receipt_state: "not_found" }), limited(2)]);
  await f.submit();
  assert.equal(f.calls.length, 2);
  const saved = JSON.parse([...f.storage.values()][0]);
  assert.equal(saved.opId, f.calls[1].opId);
  assert.equal(saved.data.receipt_key, f.calls[1].data.receipt_key);
  assert.equal(saved.data.custom_answer, f.answer.value);
  assert.equal(saved.fields[0].value, f.answer.value);
  assert.equal(saved.retryAt, 117_000);
  assert.equal(f.button.disabled, true);
  assert.match(f.elements.get("ttRetryWait").textContent, /17秒/);
  assert.match(f.elements.get("ttRetryWait").textContent, /再試行できる時刻/);
  await f.submit(); assert.equal(f.calls.length, 2);
  f.advance(17_000);
  assert.equal(f.button.disabled, false);
  assert.equal(f.calls.length, 2);
  await f.submit();
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[3].opId, saved.opId);
  assert.equal(f.calls[3].data.receipt_key, saved.data.receipt_key);
  assert.equal(f.calls[3].data.custom_answer, saved.data.custom_answer);
});

test("プロキシのHTML 429でも受付照合を始めずRetry-Afterと入力を保持する", async () => {
  const f = fixture([response(200, { review_ok: true }),
    new Response("<html>busy</html>", { status: 429, headers: { "Retry-After": "19" } })]);
  await f.submit();
  assert.equal(f.calls.length, 2);
  assert.equal(f.run("ttPendingEntry.retryAt"), 119_000);
  assert.equal(f.run("ttPendingEntry.data.custom_answer"), f.answer.value);
  assert.equal(f.button.disabled, true);
});

test("本人用キーで見た確定情報がなければ新規の受付成功と判定しない", () => {
  const f = fixture([]);
  assert.equal(f.run('ttHasReceiptProof({ok:true, applicant_token:"test"}, 1)'), false);
  assert.equal(f.run('ttHasReceiptProof({ok:true, replayed:true, already_registered:true}, 1)'), false);
  f.run('let proof = {ok:true, receipt_state:"accepted", applicant_token:"test", submission_id:"s", entry_count:1, created_entries:[{}], entrant_ids:["1"]}');
  assert.equal(f.run('ttHasReceiptProof(proof, 1)'), true);
  assert.equal(f.run('ttHasReceiptProof(proof, 2)'), false);
});

test("待っている間に締め切られる場合は入力を残し、再送せずに照会だけできる", async () => {
  const f = fixture([response(200, { review_ok: true }),
    response(429, { retry_past_deadline: true, retry_after_seconds: 60 }, 60),
    response(200, { receipt_state: "not_found" })]);
  f.run("ttPendingSummary = () => {}");
  await f.submit();
  assert.match(f.messages.at(-1), /申込締切を過ぎる/);
  assert.equal(f.button.disabled, false);
  assert.equal(f.button.textContent, "受付結果を確認する");
  await f.submit();
  assert.equal(f.calls.length, 3);
  assert.match(f.calls.at(-1).url, /review=receipt/);
  assert.match(f.messages.at(-1), /保存済みの申込は確認できません/);
  assert.equal(f.run("ttPendingEntry.data.custom_answer"), f.answer.value);
});

test("再開時に明細が変わっていれば元の重複対象を示し、現在の別選手欄に紐づけない", () => {
  const f = fixture([]);
  const result = f.run(`let duplicateMessage;
    function showDuplicateEntryMessage(text) { duplicateMessage = text; }
    ttConfirmDuplicate({duplicate_review: {fields: [{row: 0, slot: 1}]}, duplicate_confirmation: "fixture"},
      [{inputs: []}], "fixture", {entries: [{event: "合成ダブルス", name1: "合成 甲", name2: "合成 乙"}]}, true);
    [duplicateMessage, ttDuplicateReview, document.getElementById("submitBtn").textContent];`);
  assert.match(result[0], /合成ダブルス：合成 乙/);
  assert.match(result[0], /確認し直して/);
  assert.equal(result[1], null);
  assert.doesNotMatch(result[2], /重複を確認する/);
});

test("重複の確認画面から修正に戻っても、確認用の応答を使って申込を保存しない", async () => {
  const f = fixture([]);
  f.run('ttDuplicateReview = {token:"fixture", opId:ttOpId(gatherFormData()), issues:[]};');
  f.run('let duplicateShown = false; showConfirmModal = async (_data, review) => { duplicateShown = review.token === "fixture"; return false; };');
  await f.submit();
  assert.equal(f.run("duplicateShown"), true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.button.textContent, "重複を確認する");
});

test("確認中の通知タイマーで後から表示された申込番号やエラーを消さない", () => {
  const show = html.slice(html.indexOf("function showMessage(text, type)"), html.indexOf("function showDuplicateEntryMessage("));
  let child, expire;
  const box = {
    set innerHTML(value) {
      const notice = { value, remove() { if (child === notice) child = null; } };
      child = notice;
    },
    get firstElementChild() { return child; },
  };
  const context = vm.createContext({
    document: { getElementById: () => box }, window: { scrollTo() {} },
    escapeHtml: value => value, setTimeout: fn => { expire = fn; },
  });
  vm.runInContext(show + 'showMessage("確認中", "ok")', context);
  box.innerHTML = "受付済みの申込番号";
  expire();
  assert.equal(box.firstElementChild.value, "受付済みの申込番号");
  vm.runInContext('showMessage("確認中", "ok")', context);
  expire();
  assert.equal(box.firstElementChild, null);
});

test("送信前確認429は受付未保存と断定せず、期限後も確認を飛ばさず同じ操作で再開する", async () => {
  const f = fixture([limited(9), limited(3)]);
  await f.submit();
  assert.equal(f.calls.length, 1);
  assert.equal(f.run("ttPendingEntry.reviewOnly"), true);
  assert.equal(f.button.disabled, true);
  assert.ok(f.messages.every(s => !/未保存|受け付けていません/.test(s)));
  f.advance(9000);
  await f.submit();
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].url, /review=duplicates/);
  assert.equal(f.calls[1].opId, f.calls[0].opId);
  assert.equal(f.calls[1].data.receipt_key, f.calls[0].data.receipt_key);
});

test("照合429は指数再試行を止め、not_foundと混同せず待機期限を保存する", async () => {
  const f = fixture([limited(11)]);
  f.run('ttOpId(gatherFormData()); ttKeepPending({...gatherFormData(), receipt_key: ttLastEntry.receiptKey}, ttLastEntry.key)');
  const lookup = await f.run("ttCheckReceipt(ttPendingEntry.data, ttPendingEntry.opId, 3)");
  assert.equal(f.calls.length, 1);
  assert.equal(lookup.resp.status, 429);
  const same = fixture([limited(11)]);
  same.run('ttOpId(gatherFormData()); ttKeepPending({...gatherFormData(), receipt_key: ttLastEntry.receiptKey}, ttLastEntry.key); ttPendingEntry.notFound = true');
  await same.submit(true);
  assert.equal(same.run("ttPendingEntry.notFound"), false);
  assert.equal(same.button.disabled, true);
  assert.equal(JSON.parse([...same.storage.values()][0]).retryAt, 111_000);
});

test("確認429後に確認が通れば、ロック中の自由回答と同じキーを保って送信する", async () => {
  const f = fixture([limited(2), response(200, { review_ok: true }), limited(4)]);
  await f.submit();
  const first = f.calls[0];
  f.advance(2000);
  await f.submit();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].opId, first.opId);
  assert.equal(f.calls[2].data.receipt_key, first.data.receipt_key);
  assert.equal(f.calls[2].data.custom_answer, first.data.custom_answer);
  assert.equal(f.run("!!ttPendingEntry.reviewOnly"), false);
});

test("生成HTMLの全インラインscriptは構文として有効", () => {
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
});

test("429待機期限を再読込で復元しても、同じ控えを保ち自動送信しない", async () => {
  const before = fixture([limited(8)]);
  await before.submit();
  const after = fixture([]);
  for (const [key, value] of before.storage) after.storage.set(key, value);
  after.run("ttRestorePending()");
  assert.equal(after.button.disabled, true);
  assert.equal(after.run("ttPendingEntry.opId"), before.calls[0].opId);
  assert.equal(after.run("ttLastEntry.receiptKey"), before.calls[0].data.receipt_key);
  after.advance(8000);
  assert.equal(after.button.disabled, false);
  assert.equal(after.calls.length, 0);
});

test("24時間を過ぎた控えは再保存せず、待機更新で機密の保持期限を延長しない", async () => {
  const f = fixture([limited(2)]);
  await f.submit();
  const expires = f.run("ttPendingEntry.expires");
  f.advance(24 * 60 * 60_000);
  assert.equal(f.storage.size, 0);
  f.run("ttSavePending()");
  assert.equal(f.storage.size, 0);
  assert.equal(f.run("ttPendingEntry.expires"), expires);
});

test("確認429後の確認画面を取り消したら、原本と鍵を保ち入力編集へ戻せる", async () => {
  const f = fixture([limited(2), response(200, { review_ok: true })]);
  await f.submit();
  const opId = f.calls[0].opId;
  f.advance(2000);
  f.run("showConfirmModal = async () => false");
  await f.submit();
  assert.equal(f.run("ttPendingEntry"), null);
  assert.equal(f.answer.disabled, false);
  assert.equal(f.answer.value, "削除した自由回答の合成控え");
  assert.equal(f.run("ttLastEntry.key"), opId);
});

test("Retry-After本文のみでも待機し、429以外の受付確認は維持する", async () => {
  const f = fixture([response(429, { retry_after_seconds: 6 })]);
  await f.submit();
  assert.equal(f.run("ttPendingEntry.retryAt"), 106_000);
  assert.equal(f.button.disabled, true);
  f.advance(6000);
  assert.equal(f.button.disabled, false);
});

test("復元時は待機を復元し、確認前429の状態で受付照合や自動送信を開始しない", () => {
  assert.match(script, /if \(!saved\.reviewOnly\)/);
  assert.match(script, /ttRefreshEntryRetry\(\)/);
  assert.match(script, /24 \* 60 \* 60_000/);
  assert.match(script, /delete copy\.cf_turnstile_token; delete copy\.hp_url/);
  assert.match(script, /sessionStorage\.removeItem\(TT_PENDING_KEY\)/);
  assert.match(script, /saved\.signature !== JSON\.stringify/);
  assert.match(script, /送信時/);
});
