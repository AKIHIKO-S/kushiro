"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");

const playwrightModule = process.env.KTTA_PLAYWRIGHT_MODULE;
const viewport = { width: 375, height: 812 };
const event = "男子ダブルス";
const round = "1回戦";
const savedId = "synthetic-focus-saved";

function memoryDatabase() {
  const Database = require("better-sqlite3");
  const prepare = Database.prototype.prepare;
  let sql;
  // 旧取込済みの試合を作るため、既存のDBテストと同じ方法で接続を取得する。
  Database.prototype.prepare = function (...args) {
    sql ??= this;
    return prepare.apply(this, args);
  };
  try {
    const db = require("../db");
    assert.equal(sql.memory, true);
    return { db, sql };
  } finally {
    Database.prototype.prepare = prepare;
  }
}

function seed(db, sql) {
  const cup = db.createTournament({
    name: "合成 試合ごとの過去結果大会", date: "2025-02-16", public_view_enabled: false,
  });
  const pairs = Array.from({ length: 6 }, (_, i) => {
    const slot = i + 1;
    const team = "合成クラブ" + slot;
    const [first, partner] = ["甲", "乙"].map(role =>
      db.createPlayer({ name: `合成 ${slot}${role}`, team, gender: "male" }));
    return { slot, team, first, partner };
  });
  const roster = pairs.map(({ slot, team, first, partner }) => ({
    slot, team, name: first.name, player_id: first.id,
    partner_name: partner.name, partner_team: team, partner_player_id: slot === 1 ? null : partner.id,
  }));
  const store = db.historicalReviewStore();
  const seeded = store.seedRoster(cup.id, event, roster, [
    { round, slot_a: 3, slot_b: 4, source: "合成原本 1ページ" },
    { round, slot_a: 1, slot_b: 2, source: "合成原本 2ページ" },
  ]);
  assert.equal(seeded.error, undefined);
  const latest=db.createTournament({name:"合成の最新大会",date:"2025-07-01"});
  assert.equal(store.seedRoster(latest.id,"男子シングルス",[
    {slot:1,name:pairs[0].partner.name,team:"最新大会の卓球部",player_id:pairs[0].partner.id},
    {slot:2,name:pairs[1].partner.name,team:pairs[1].team,player_id:pairs[1].partner.id},
  ]).error,undefined);

  const [, , , , loser, winner] = pairs;
  // 旧結果の勝者は対戦表の右側。相方IDだけ空欄で、各ゲームの得点は対戦表順で記録済み。
  const points = JSON.stringify([[8, 11], [11, 9], [4, 11], [9, 11]]);
  sql.prepare(`
    INSERT INTO matches (
      id, tournament_id, event, round, round_order, match_no, status, result_source, review_state,
      winner_id, winner_name, winner_team, historical_winner_partner_name,
      loser_id, loser_name, loser_team, historical_loser_partner_name, historical_loser_partner_id,
      player1_id, player1_name, player1_team, player2_id, player2_name, player2_team,
      winner_sets, loser_sets, sets_json, public_player_history
    ) VALUES (
      ?, ?, ?, ?, 1, 1, 'completed', 'historical_pdf', 'confirmed',
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 3, 1, ?, 1
    )
  `).run(savedId, cup.id, event, round, winner.first.id, winner.first.name, winner.team, winner.partner.name,
    loser.first.id, loser.first.name, loser.team, loser.partner.name, loser.partner.id,
    loser.first.id, loser.first.name, loser.team, winner.first.id, winner.first.name, winner.team, points);
  const ledger = store.getLedger(cup.id, event);
  assert.deepEqual(ledger.issues, []);
  assert.equal(ledger.matches.find(match => match.id === savedId)?.identity_pending, true);
  assert.deepEqual(ledger.slots.filter(slot => slot.identity_pending).map(slot => slot.slot), [1]);
  return { cup, pairs, candidateNo: seeded.candidates.find(candidate => candidate.slot_a === 1).candidate_no, store };
}

async function assertMobileWidth(page, phase) {
  const width = await page.evaluate(() => ({
    viewport: window.innerWidth, document: document.documentElement.scrollWidth,
  }));
  assert.deepEqual(width, { viewport: viewport.width, document: viewport.width }, phase);
}

async function confirmSlotIdentity(page, submit, accept) {
  const [message] = await Promise.all([
    page.waitForEvent("dialog").then(async dialog => {
      const detail = dialog.message();
      await (accept ? dialog.accept() : dialog.dismiss());
      return detail;
    }),
    submit.click(),
  ]);
  return message;
}

test("過去結果の試合ごと入力を375pxのブラウザーから実台帳に保存する", {
  skip: !playwrightModule && "KTTA_PLAYWRIGHT_MODULE を指定すると実行します",
  timeout: 60000,
}, async t => {
  const key = randomUUID();
  Object.assign(process.env, { NODE_ENV: "test", DB_PATH: ":memory:", KTTA_APP_MODE: "entry", ADMIN_KEY: key, OWNER_KEY: "" });
  const { db, sql } = memoryDatabase();
  const { cup, pairs, candidateNo, store } = seed(db, sql);
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const ledgerPath = `/api/admin/historical-ledgers/${cup.id}?${new URLSearchParams({ event })}`;

  let browser;
  t.after(async () => {
    await browser?.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    sql.close();
  });
  const { chromium, webkit } = require(playwrightModule);
  const useWebKit = process.env.KTTA_TEST_ENGINE === "webkit";
  browser = await (useWebKit ? webkit : chromium).launch({
    executablePath: useWebKit ? process.env.KTTA_TEST_WEBKIT : process.env.KTTA_TEST_CHROME,
  });
  async function capture(page, label) {
    const folder = process.env.KTTA_SCREENSHOT_DIR;
    if (!folder) return;
    const engine = useWebKit ? "WebKit" : "Chrome";
    await page.screenshot({ path: path.join(folder, "20261215_"+label+"_"+engine+"_"+page.viewportSize().width+"px.png"), animations: "disabled" });
  }

  async function openPage(contextTest, selectedEvent = event) {
    const context = await browser.newContext({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    contextTest.after(() => context.close());
    await context.route("**/*", route =>
      new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    const session = await context.request.post(base + "/api/auth/admin/session", {
      data: { key, operator: "合成運営" },
    });
    assert.equal(session.status(), 200);

    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    contextTest.after(() => assert.deepEqual(errors, []));
    await page.goto(base + "/admin/historical-results.html?" + new URLSearchParams({ tournament: cup.id, event: selectedEvent }));
    await page.locator("#batchRows > li[data-candidate], #batchRows > li[data-saved]").first().waitFor();
    assert.equal(await page.locator("#batchFocusMode").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#batchRoundMode").getAttribute("aria-pressed"), "false");
    return page;
  }

  async function readLedger(page) {
    const response = await page.request.get(base + ledgerPath);
    assert.equal(response.status(), 200);
    return response.json();
  }

  await t.test("相方を照合し、左0・右3の入力から右側の選手の勝利を登録する", async subtest => {
    const page = await openPage(subtest);
    const [a, b] = pairs;
    const row = page.locator(`#batchRows > li[data-candidate="${candidateNo}"]`);
    const candidateQueue = page.locator(`#batchQueue button[data-entry="candidate:${candidateNo}"]`);

    await page.locator("#batchRoundMode").click();
    assert.equal(await page.locator("#batchRoundMode").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#batchRows > li[data-candidate]").count(), 2);
    await page.locator("#batchFocusMode").click();
    await candidateQueue.click();
    await row.waitFor();
    await assertMobileWidth(page, "対戦の選択");
    await capture(page, "A案の対戦");

    const winner = row.getByRole("button", { name: /枠\s*2(?!\d).*勝者/u });
    assert.equal(await winner.and(row.locator("button:enabled")).count(), 0);
    const link = row.getByRole("button", { name: "枠1のID照合", exact: true });
    await link.click();
    const identity = page.locator("#batchInlineEditor #identitySection");
    await identity.waitFor();
    const firstNumber = identity.locator("#firstNumber");
    const partnerNumber = identity.locator("#partnerNumber");
    const submit = identity.locator("#identitySubmit");
    await identity.locator("#partnerChoices").selectOption(a.partner.player_no);
    assert.equal(await firstNumber.inputValue(), a.first.player_no);
    assert.equal(await firstNumber.getAttribute("readonly"), "");
    assert.equal(await partnerNumber.inputValue(), a.partner.player_no);
    await assertMobileWidth(page, "相方の照合");
    await capture(page, "A案の相方照合");

    const readSlot = () => store.getIdentitySlot(cup.id, event, a.slot);
    assert.equal(readSlot().partner_player_id, null);
    const cancelled = await confirmSlotIdentity(page, submit, false);
    assert.ok(cancelled.includes(a.partner.player_no), cancelled);
    assert.ok(cancelled.includes("最新大会の卓球部"),cancelled);
    assert.equal(await identity.getByText("現在の所属を選ぶ",{exact:true}).count(),0);
    assert.equal(readSlot().partner_player_id, null);
    await confirmSlotIdentity(page, submit, true);
    await identity.waitFor({ state: "hidden" });
    await row.waitFor();
    await link.waitFor({ state: "hidden" });
    assert.equal(await page.locator("#batchRows > li[data-candidate]").count(), 1);
    assert.equal(await candidateQueue.getAttribute("aria-current"), "true");
    assert.deepEqual([readSlot().player_id, readSlot().partner_player_id], [a.first.id, a.partner.id]);

    const winnerLabel = await winner.getAttribute("aria-label");
    assert.ok(winnerLabel.includes(b.first.name) && winnerLabel.includes(b.partner.name), winnerLabel);
    await winner.click();
    assert.equal(await winner.getAttribute("aria-pressed"), "true");
    const leftGames = row.getByRole("group", { name: "枠1（敗者）のゲーム数", exact: true });
    const rightGames = row.getByRole("group", { name: "枠2（勝者）のゲーム数", exact: true });
    const score = (group,count)=>group.getByRole("button",{name:String(count),exact:true});
    const selected = (group,count)=>score(group,count).getAttribute("aria-pressed");
    assert.deepEqual(await row.locator(".hb-game-label").allTextContents(),
      ["枠1（敗者）のゲーム数", "枠2（勝者）のゲーム数"]);
    assert.deepEqual(await leftGames.getByRole("button").allTextContents(),["0","1","2","3"]);
    assert.deepEqual(await rightGames.getByRole("button").allTextContents(),["0","1","2","3"]);
    const checkResult = row.getByRole("button", { name: "登録内容を確認", exact: true });
    const review = page.locator("#batchReview[open]");
    // 勝者0・敗者3の下書きも開き直して訂正できる。
    await score(leftGames,3).click();
    await score(rightGames,0).click();
    await page.reload();
    await candidateQueue.click();
    assert.equal(await selected(leftGames,3),"true");
    assert.equal(await selected(rightGames,0),"true");
    await checkResult.click();
    assert.equal(await review.count(), 0);
    assert.match(await row.locator(".hb-score-warning").innerText(), /勝者に選んだ枠2/u);
    assert.equal(await rightGames.getAttribute("aria-invalid"), "true");
    await row.getByRole("button", { name: "左右のゲーム数を入れ替える", exact: true }).click();
    assert.equal(await selected(leftGames,0),"true");
    assert.equal(await selected(rightGames,3),"true");
    assert.equal(await winner.getAttribute("aria-pressed"), "true");
    assert.equal(await rightGames.getAttribute("aria-invalid"), "false");
    const omitGames = row.getByRole("button",{name:"原本にゲーム数の記載なし",exact:true});
    await omitGames.click();
    assert.equal(await omitGames.getAttribute("aria-pressed"),"true");
    assert.equal(await selected(leftGames,0),"false");
    await checkResult.click();
    await review.getByText(/ゲーム数の記載なし/u).waitFor();
    assert.equal((await readLedger(page)).matches.length,1);
    await review.getByRole("button",{name:"入力に戻る",exact:true}).click();
    await score(rightGames,3).click();
    assert.equal(await omitGames.getAttribute("aria-pressed"),"false");
    await rightGames.getByText("4以上",{exact:true}).click();
    await rightGames.getByRole("spinbutton").fill("4");
    await checkResult.click();
    await review.getByText(/ゲーム数 4－0/u).waitFor();
    await review.getByRole("button",{name:"入力に戻る",exact:true}).click();
    await score(rightGames,3).click();
    assert.equal(await rightGames.getByRole("spinbutton").count(),0);
    for (const group of [leftGames,rightGames]) {
      const sizes = await group.getByRole("button").evaluateAll(buttons => buttons.map(button => {
        const {width,height} = button.getBoundingClientRect();
        return Math.min(width,height);
      }));
      assert.equal(sizes.length,4);
      assert.ok(sizes.every(size => size>=44));
    }
    // 選択中のゲーム数と入力モードは同じ色を使い、上下に並ぶ数字を分離する。
    const chosen = await page.locator("#batchFocusMode").evaluate(el => getComputedStyle(el).backgroundColor);
    assert.equal(await score(rightGames,3).evaluate(el => getComputedStyle(el).backgroundColor), chosen);
    const first = await score(leftGames,0).boundingBox();
    const third = await score(leftGames,2).boundingBox();
    assert.ok(third.y > first.y + first.height);
    await assertMobileWidth(page, "左右のゲーム数入力");
    await capture(page, "修正後のゲーム数0対3");
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const [index, input] of [leftGames, rightGames].entries()) {
      const lane = await row.locator(".hb-lane").nth(index).boundingBox();
      const field = await input.boundingBox();
      assert.ok(lane && field && field.x >= lane.x && field.x + field.width <= lane.x + lane.width);
    }
    await score(rightGames,3).hover();
    const background = button => button.evaluate(element => getComputedStyle(element).backgroundColor);
    assert.equal(await background(score(rightGames,3)),await background(score(leftGames,0)));
    assert.notEqual(await background(score(rightGames,3)),await background(score(rightGames,2)));
    await capture(page, "修正後のゲーム数0対3");
    await page.setViewportSize(viewport);

    const changeSource = sql.prepare("UPDATE historical_review_slots SET team=? WHERE tournament_id=? AND event=? AND slot=?");
    // 別の画面で出場枠を直した場合は、古い対戦者のまま確認を通さない。
    changeSource.run("合成 変更後の所属", cup.id, event, b.slot);
    await checkResult.click();
    await review.getByText(/対戦者または回戦が変わりました/).waitFor();
    assert.equal(await review.locator("#batchCommit").isEnabled(), false);
    assert.equal((await readLedger(page)).matches.length, 1);
    await review.getByRole("button", { name: "入力に戻る", exact: true }).click();
    changeSource.run(b.team, cup.id, event, b.slot);
    await checkResult.click();
    await review.waitFor();
    const preview = await review.locator("#batchReviewItems").innerText();
    assert.ok(preview.includes(`勝 ${b.first.name}・${b.partner.name}（枠2）`), preview);
    assert.ok(preview.includes(`敗 ${a.first.name}・${a.partner.name}（枠1）`), preview);
    assert.match(preview, /ゲーム数\s*3\s*[－−–-]\s*0/u);
    const commit = review.getByRole("button",{name:"原本を確認して登録",exact:true});
    assert.equal(await commit.isEnabled(),true);
    assert.equal(await review.getByRole("checkbox").count(),0);
    assert.equal((await readLedger(page)).matches.length, 1);
    await assertMobileWidth(page, "登録前の原本確認");
    await capture(page, "A案の登録前確認");
    await commit.click();
    await review.waitFor({ state: "hidden" });

    const ledger = await readLedger(page);
    const recorded = ledger.matches.find(match => match.winner_slot === b.slot && match.loser_slot === a.slot);
    assert.ok(recorded, "指定した枠の試合が台帳に登録される");
    assert.deepEqual([recorded.winner_id, recorded.loser_id], [b.first.id, a.first.id]);
    assert.deepEqual([recorded.winner_sets, recorded.loser_sets], [3, 0]);
    assert.equal(Boolean(recorded.is_walkover), false);
    assert.equal(ledger.matches.length, 2);
    assert.equal(ledger.candidates.some(candidate => candidate.candidate_no === candidateNo), false);
  });

  await t.test("登録済み試合は相方IDだけを保存し、勝敗・得点・公開フラグを保持する", async subtest => {
    const page = await openPage(subtest);
    const winner = pairs[5];
    const readMatch = () => db.snapshotMatchRows([savedId])[0];
    const before = readMatch();
    assert.equal(before.historical_winner_partner_id, null);
    assert.deepEqual([before.winner_sets, before.loser_sets, before.public_player_history], [3, 1, 1]);
    assert.equal(JSON.parse(before.sets_json).length, 4);

    await page.locator(`#batchQueue button[data-entry="saved:${savedId}"]`).click();
    const row = page.locator(`#batchRows > li[data-saved="${savedId}"]`);
    await row.getByRole("button", { name: "選手IDだけを照合", exact: true }).click();
    const panel = page.locator("#batchInlineEditor #savedReview");
    await panel.waitFor();
    const winnerFields = panel.getByRole("group", { name: "登録時の勝者側", exact: true });
    await winnerFields.getByLabel("相方の選手ID（6桁）", { exact: true }).fill(winner.partner.player_no);
    assert.equal(await winnerFields.getByLabel("選手ID（6桁）", { exact: true }).inputValue(), winner.first.player_no);
    assert.equal(await panel.evaluate(element => element.matches(":modal")), false);
    for (const field of ["#savedReviewWinnerField", "#savedReviewKindField", "#savedReviewGames"]) {
      assert.equal(await panel.locator(field).isVisible(), false, field);
    }
    await assertMobileWidth(page, "登録済み試合のID照合");
    await capture(page, "A案の登録済みID照合");

    await panel.locator("#savedReviewPreview").click();
    const plan = panel.locator("#savedReviewPlan");
    await plan.waitFor();
    assert.match(await plan.innerText(), new RegExp(winner.partner.player_no));
    const commit = panel.locator("#savedReviewCommit");
    assert.equal(await commit.isEnabled(), false);
    assert.deepEqual(readMatch(), before);
    await panel.locator("#savedReviewAttest").check();
    await commit.click();
    await panel.waitFor({ state: "hidden" });

    const after = readMatch();
    assert.equal(after.historical_winner_partner_id, winner.partner.id);
    for (const field of [
      "winner_id", "loser_id", "player1_id", "player2_id", "historical_loser_partner_id",
      "winner_sets", "loser_sets", "sets_json", "public_player_history", "status", "is_walkover",
    ]) {
      assert.equal(after[field], before[field], field);
    }
    // 旧取込でIDの重複がある場合も、該当欄だけを展開して訂正できる。
    sql.prepare("UPDATE matches SET historical_winner_partner_id=? WHERE id=?").run(winner.first.id, savedId);
    await page.reload();
    await page.locator(`#batchQueue button[data-entry="saved:${savedId}"]`).click();
    await row.getByRole("button", { name: "選手IDだけを照合", exact: true }).click();
    await winnerFields.getByText(/複数の位置に同じIDがあります/).first().waitFor();
    await winnerFields.getByLabel("照合済みのIDを訂正する").last().check();
    await winnerFields.getByLabel("相方の選手ID（6桁）", { exact: true }).fill(winner.partner.player_no);
    await panel.locator("#savedReviewPreview").click();
    await plan.waitFor();
    await panel.locator("#savedReviewAttest").check();
    await commit.click();
    await panel.waitFor({ state: "hidden" });
    assert.equal(readMatch().historical_winner_partner_id, winner.partner.id);
    assert.deepEqual([readMatch().winner_sets,readMatch().loser_sets,readMatch().sets_json],
      [before.winner_sets,before.loser_sets,before.sets_json]);
  });

  await t.test("氏名の空白補正と候補の再確認から、別人の新規登録を完了できる", async subtest => {
    const singles = "合成の男子シングルス";
    const originals = ["架空森海人", "例示 遠星江"];
    const entered = ["架空 森海人", "合成 折庭代"];
    const candidates = ["架空 森海名", "合成 折庭世"].map(name=>db.createPlayer({ name, team:"合成候補クラブ" }));
    const seeded = store.seedRoster(cup.id, singles, originals.map((name,i)=>({slot:i+1,name,team:"合成原本クラブ"})),
      [{round,slot_a:1,slot_b:2,source:"合成原本"}]);
    assert.ok(!seeded.error, seeded.error);
    const page = await openPage(subtest, singles);
    const row = page.locator("#batchRows > li[data-candidate]");
    const form = page.locator("#batchInlineEditor #identitySection");
    const name = form.getByLabel("原本で確認した氏名", {exact:true});
    const distinct = form.getByLabel("候補を確認し、別人として選手を新規登録する", {exact:true});
    const submit = form.locator("#identitySubmit");
    const slot = number => store.getIdentitySlot(cup.id,singles,number);
    const before = db.getPlayers().length;

    await row.getByRole("button", {name:"枠1のID照合",exact:true}).click();
    await distinct.check();
    await name.fill(entered[0]);
    const confirmation = await confirmSlotIdentity(page,submit,true);
    assert.ok(confirmation.includes(entered[0]));
    await form.waitFor({state:"hidden"});
    assert.equal(db.getPlayer(slot(1).player_id).name,entered[0]);
    assert.notEqual(slot(1).player_id,candidates[0].id);

    await row.getByRole("button", {name:"枠2のID照合",exact:true}).click();
    await form.getByLabel("選手を新規登録する",{exact:true}).check();
    await name.fill(entered[1]);
    const [response]=await Promise.all([
      page.waitForResponse(res=>res.url().endsWith("/identity") && res.request().method()==="POST"),
      submit.click(),
    ]);
    const challenge=await response.json();
    assert.equal(challenge.candidate_check?.name,entered[1],challenge.error);
    const list = form.locator("#firstChoices");
    await list.waitFor();
    assert.equal(await form.locator("#firstChoicesCaption").textContent(),"「"+entered[1]+"」で新規登録する場合の候補");
    assert.ok((await list.locator("option").allTextContents()).some(label=>label.includes(candidates[1].name)));
    assert.equal(slot(2).player_id,null);
    await assertMobileWidth(page,"訂正した氏名の候補");
    await capture(page,"新規登録の候補確認");
    await form.getByLabel("候補を確認し、別人として選手を新規登録",{exact:true}).check();
    assert.equal(await name.inputValue(),entered[1]);
    assert.equal(await form.locator("#identityMessage").textContent(),"");
    const confirmed = await confirmSlotIdentity(page,submit,true);
    assert.ok(confirmed.includes(entered[1]) && confirmed.includes("別人として"));
    await form.waitFor({state:"hidden"});
    assert.equal(await row.getByRole("button",{name:/枠\s*2.*勝者/u}).isEnabled(),true);

    for(const [index,original] of originals.entries()) {
      const current=slot(index+1), person=db.getPlayer(current.player_id);
      assert.equal(current.name,original);
      assert.equal(person.name,entered[index]);
      assert.equal(person.historical_roster_private,1);
      assert.match(person.player_no,/^\d{6}$/);
      assert.notEqual(person.id,candidates[index].id);
    }
    assert.equal(db.getPlayers().length,before+2);
  });
});
