// 過去結果の台帳。原本の出場枠・対戦候補と登録済み試合を突き合わせ、原本確認、ID照合、勝敗の保存を扱う。
const Database = require("better-sqlite3");
const crypto = require("crypto");
const {teamKey:identityTeam,affiliationMatch,rosterEvidence}=require("./lib/historical-affiliation");
const {createHistoricalIdentityDisplay} = require("./lib/historical-identity-display");
const {advancementOf} = require("./lib/historical-advance");
const {planPeople} = require("./lib/historical-people");
const { planPeopleList } = require("./lib/historical-people-list");
const {evidenceSql} = require("./lib/tournament-affiliations");

const ROUNDS = new Map([
  ["予備戦", 0],
  ["1回戦", 1], ["2回戦", 2], ["3回戦", 3], ["スーパーシード戦", 3.5], ["4回戦", 4],
  ["5回戦", 4.5], ["6回戦", 4.75], ["準々決勝", 5], ["準決勝", 6], ["決勝", 7],
]);
// 過去の台帳の順序値を保ったまま、原本指定の回戦の直後にスーパーシードを挿入する。
const rankOf = (round,after=3) => round==="スーパーシード戦" ?
  (ROUNDS.get(after+"回戦")+ROUNDS.get((after+1)+"回戦"))/2 : ROUNDS.get(round);
const roundRank = (row,after) => rankOf(row.round,after) ?? row.round_order;
const validGameScore = (win,loss) => Number.isInteger(win) && Number.isInteger(loss) && win>loss && loss>=0 && win<=9;
// 枠番号が同じでも対戦者が入れ替わったら、画面での確認をやり直す。
const slotRevision = s => crypto.createHash("sha256").update(JSON.stringify([
  s.slot,s.name,s.team,s.partner_name,s.partner_team,s.player_id,s.partner_player_id,
])).digest("hex");
const savedMatchRevision = m => crypto.createHash("sha256").update(JSON.stringify(m)).digest("hex");

function statedWinnerSlots(source, includeLineHint = false) {
  const slots = [...source.matchAll(/(?:勝者(?:枠は|は枠)\s*(\d+)|枠\s*(\d+)\s*が(?:勝利|進出)|(?:^|[\s。／])勝者枠\s*(\d+)(?=[。 、,\s]|$))/gu)]
    .map(m=>Number(m[1]||m[2]||m[3]));
  if (includeLineHint) {
    for (const m of source.matchAll(/勝ち上がり線は枠\s*(\d+)/gu)) slots.push(Number(m[1]));
  }
  return [...new Set(slots)];
}

const WITHDRAWAL_EVIDENCE = /(?:棄権|欠場|不戦[勝敗]|取(?:り)?消(?:し)?線|氏名(?:欄)?(?:に|の)(?:横線|横(?:の)?罫線)|[「『]キ[」』]|(?<![ァ-ヶー])キ(?![ァ-ヶー]))/u.source;
const WITHDRAWAL_MARK = new RegExp(`${WITHDRAWAL_EVIDENCE}|不戦`,"u");
const UNCERTAIN_RESULT = new RegExp(/推定|疑義|矛盾|不明|未判読|未確認|未確定|要確認|要照合|確認待ち|確認予定|可能性|の疑い|組[み]?合[わ]?せ表のみ|確認が必要|判読できない|かどうか|か(?:を)?確認|の(?:別|有無)|ではない|でない/u.source
  + `|${WITHDRAWAL_EVIDENCE}(?:の(?:印|記載|表記))?(?:は|が)?[ 　]*(?:なし|ない)`,"u");
const WITHDRAWAL_STATED = new RegExp(`${WITHDRAWAL_EVIDENCE}(?:の(?:印|記載|表記))?(?:あり|を確認|と(?:記載|明記))|^${WITHDRAWAL_EVIDENCE}$`,"u");
const WITHDRAWN_SLOT = new RegExp(/枠\s*(\d+)\s*(?:の選手)?\s*(?:は|が|に|を|の)?\s*(?!不戦勝)/u.source
  + WITHDRAWAL_EVIDENCE + /(?=$|[\s、,/()]|あり|を確認|と(?:記載|明記))/u.source,"gu");

// 旧取込が各対戦に付けた入力案内は、原本に棄権の印があるという記録ではない。
const resultEvidence = source => source.replace(
  /(^|[。;\n])\s*通常(?:の)?(?:試合|勝(?:利)?)か不戦勝か(?:を?確認(?:する)?|は要確認|[、,]\s*選手IDを要確認)\s*(?=$|[。;\n])/gu,"$1");

function withdrawalStatements(source) {
  const clauses = source.normalize("NFKC").split(/[。;\n]/u).map(s=>s.trim()).filter(s=>!UNCERTAIN_RESULT.test(s));
  const winners = [], losers = [];
  for (const clause of clauses) {
    for (const m of clause.matchAll(/不戦勝(?:者)?(?:枠は|は枠)\s*(\d+)(?!\d)|枠\s*(\d+)\s*(?:の選手)?(?:は|が)?\s*不戦勝(?=$|[\s、,/()]|を確認|と(?:記載|明記))/gu))
      winners.push(Number(m[1] || m[2]));
    for (const m of clause.matchAll(WITHDRAWN_SLOT))
      losers.push(Number(m[1]));
  }
  return {winners,losers,explicit:clauses.some(s=>WITHDRAWAL_STATED.test(s))};
}

function withdrawalHint(source, pair, declared, advanced, absent) {
  // 勝ち上がり線や判定保留のメモから、不戦勝の種別を補わない。
  if (WITHDRAWAL_MARK.test(source) && UNCERTAIN_RESULT.test(source)) return {note:false,winner:null};
  const {winners,losers,explicit}=withdrawalStatements(source);
  const withdrawn=[...new Set([...absent,...losers])];
  if (!withdrawn.length && !winners.length) return {note:explicit,winner:null};
  if (withdrawn.length>1 || [...withdrawn,...winners,...declared,...advanced].some(slot=>!pair.includes(slot))) return {note:true,winner:null};
  const hints=new Set([...winners,...declared,...advanced,...(withdrawn.length ? pair.filter(slot=>slot!==withdrawn[0]) : [])]);
  return {note:true,winner:hints.size===1 ? [...hints][0] : null};
}

function supportsWalkover(source, winner, loser) {
  if (UNCERTAIN_RESULT.test(source)) return false;
  const {winners,losers,explicit}=withdrawalStatements(source);
  if (winners.some(s=>s!==winner) || losers.some(s=>s!==loser)) return false;
  return explicit || winners.includes(winner) || losers.includes(loser);
}

function priorResult(source, advancingSlot) {
  if (WITHDRAWAL_MARK.test(source) || /取消|失格|\bBYE\b|推定|疑義|矛盾|不明|未判読|未確認|未確定|判読できない|確定できない|要確認|要照合|確認が必要|照合が必要|組[み]?合[わ]?せ表のみ|対戦(?:カード|票|相手).{0,16}(?:なし|ない|未発見|空欄)|(?:赤線|朱線|勝ち上がり線).{0,5}(?:なし|ない|空欄)/iu.test(source)) return null;
  const statedWinners = statedWinnerSlots(source);
  if (statedWinners.some(slot=>slot!==advancingSlot)) return null;
  const found = [...source.matchAll(/(?:原本(?:の)?(?:セット|ゲーム)数|赤線・セット数)(?:は|\s+)\s*([0-9]{1,2})[-–－]([0-9]{1,2})(?=\s|。|／|$)/gu)];
  if (found.length > 1) return null;
  if (found.length === 1) {
    const w = Number(found[0][1]), l = Number(found[0][2]);
    return w > l ? {sets:[w,l]} : null;
  }
  // ゲーム数がなくても、対戦表に結果の記入がある候補なら進出した選手の勝利を確定できる。
  if (statedWinners.length || /(?:赤線|朱線|勝ち上がり線)(?:あり|で|による|を確認|確認済み)|通常試合|試合実施を確認|勝敗を確認/u.test(source)) return {sets:null};
  return null;
}

const { historicalRoundView } = require("./lib/historical-rounds");

// 既存の大会DBでも原本枠と対戦候補を再現できるよう、不足している台帳用の列を起動時に補う。
function ensureReviewSchema(sql) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS historical_round_settings (
      tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      event TEXT NOT NULL, super_seed_after INTEGER NOT NULL CHECK(super_seed_after BETWEEN 1 AND 5),
      PRIMARY KEY(tournament_id,event)
    );
    CREATE TABLE IF NOT EXISTS historical_review_slots (
      tournament_id TEXT NOT NULL,
      event TEXT NOT NULL,
      slot INTEGER NOT NULL,
      name TEXT NOT NULL,
      team TEXT NOT NULL DEFAULT '',
      player_id TEXT,
      disposition TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '',
      review_by TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (tournament_id, event, slot),
      FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
      FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS historical_review_candidates (
      tournament_id TEXT NOT NULL,
      event TEXT NOT NULL,
      candidate_no INTEGER NOT NULL,
      round TEXT NOT NULL,
      slot_a INTEGER NOT NULL,
      slot_b INTEGER NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (tournament_id,event,candidate_no),
      FOREIGN KEY (tournament_id,event,slot_a) REFERENCES historical_review_slots(tournament_id,event,slot) ON DELETE CASCADE,
      FOREIGN KEY (tournament_id,event,slot_b) REFERENCES historical_review_slots(tournament_id,event,slot) ON DELETE CASCADE
    );
  `);
  const slotColumns = new Set(sql.pragma("table_info(historical_review_slots)").map(col => col.name));
  for (const [name, type] of [
    ["partner_name", "TEXT NOT NULL DEFAULT ''"], ["partner_team", "TEXT NOT NULL DEFAULT ''"],
    ["partner_player_id", "TEXT REFERENCES players(id) ON DELETE SET NULL"],
    ["verified_team", "TEXT NOT NULL DEFAULT ''"], ["verified_partner_team", "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!slotColumns.has(name)) sql.exec(`ALTER TABLE historical_review_slots ADD COLUMN ${name} ${type}`);
  const candidateColumns = new Set(sql.pragma("table_info(historical_review_candidates)").map(col => col.name));
  for (const name of ["historical_event","historical_round"]) {
    if (!candidateColumns.has(name)) sql.exec(`ALTER TABLE historical_review_candidates ADD COLUMN ${name} TEXT`);
  }
  }
  if (!sql.pragma("table_info(matches)").some(c=>c.name === "historical_advancement_from")) {
    sql.exec("ALTER TABLE matches ADD COLUMN historical_advancement_from TEXT");
  }
  if (!sql.pragma("table_info(matches)").some(c=>c.name === "historical_identity_corrected")) {
    sql.exec("ALTER TABLE matches ADD COLUMN historical_identity_corrected INTEGER NOT NULL DEFAULT 0");
  }
  sql.exec(`
    CREATE INDEX IF NOT EXISTS idx_historical_advancement_from
      ON matches(historical_advancement_from) WHERE historical_advancement_from IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS historical_advancement_on_delete BEFORE DELETE ON matches
      WHEN OLD.result_source='historical_manual' AND OLD.historical_advancement_from IS NULL
    BEGIN
      UPDATE matches SET status='void', public_player_history=0, review_state='void', review_at=datetime('now')
        WHERE historical_advancement_from=OLD.id AND status='completed';
    END;
  `);

}

// 主アプリと同じDB接続を受け取れるようにし、試合と出場枠を同じ処理の中で更新できるようにする。
function createHistoricalReviewStore(dbPath, connection, currentTeam = (_id,team)=>team || "") {
  const sql = connection || new Database(dbPath);
  sql.pragma("busy_timeout = 5000");
  sql.pragma("foreign_keys = ON");
  if (!sql.readonly) ensureReviewSchema(sql);
  const seedSetting=sql.pragma("table_info(historical_round_settings)").length ?
    sql.prepare("SELECT super_seed_after FROM historical_round_settings WHERE tournament_id=? AND event=?") : null;
  const seedAfter=(tid,event)=>seedSetting?.get(tid,event)?.super_seed_after ?? 3;
  function roundChoices(view,tid,event,count) {
    const after=seedAfter(tid,event);
    const six=after>=4 || count>256 || sql.prepare(`SELECT 1 FROM matches WHERE tournament_id=? AND event=? AND round='6回戦'
      UNION ALL SELECT 1 FROM historical_review_candidates WHERE tournament_id=? AND event=? AND round='6回戦' LIMIT 1`).get(tid,event,tid,event);
    return [...ROUNDS.keys()].filter(r=>(r!=="予備戦" || view.hasOpeningRound(event)) && (r!=="6回戦" || six))
      .sort((a,b)=>rankOf(a,after)-rankOf(b,after));
  }
  const key = (name, team) => `${name}\u0000${team}`;
  const pairTeam = s => [...new Set([s.team, s.partner_team].filter(Boolean))].join(" / ");
  const slotKey = s => key([s.name, s.partner_name].filter(Boolean).join("・"), pairTeam(s));
  const matchKey = (m, side) => {
    const n=m[side+"_name"], p=m[`historical_${side}_partner_name`];
    return key(p && !n?.endsWith("・"+p) ? [n,p].filter(Boolean).join("・") : n,m[side+"_team"]);
  };
  const pairKey = (round,a,b) => JSON.stringify([round,...[a,b].sort()]);
  const error = (message) => ({ error: message });
  const tournament = sql.prepare("SELECT id,name,date FROM tournaments WHERE id=?");
  const registerCandidateStage = sql.prepare(`UPDATE historical_review_candidates
    SET historical_event=?,historical_round=? WHERE tournament_id=? AND event=? AND round=?
    AND (historical_event IS NOT ? OR historical_round IS NOT ?)`);
  const registerMatchStage = sql.prepare(`UPDATE matches
    SET historical_event=?,historical_round=?,historical_round_order=?
    WHERE tournament_id=? AND event=? AND round=? AND round_order IS ?
      AND result_source IN ('historical_pdf','historical_manual')
      AND (historical_event IS NOT ? OR historical_round IS NOT ? OR historical_round_order IS NOT ?)`);
  const candidateStages = sql.prepare(`SELECT DISTINCT event,round FROM historical_review_candidates WHERE tournament_id=?`);
  const savedStages = sql.prepare(`SELECT DISTINCT event,round,round_order FROM matches WHERE tournament_id=?
    AND result_source IN ('historical_pdf','historical_manual')`);

  function registerStages(tid, event) {
    const view=historicalRoundView(sql,tid);
    const {base,block,shared}=view.eventInfo(event);
    if (!block && !shared && !view.hasOpeningRound(event)) return;
    // 後から別ブロックを取り込んでも、同じ種目の保存済み回戦が揃うようにする。
    for (const row of candidateStages.all(tid)) {
      if (view.eventInfo(row.event).base!==base) continue;
      const stage=view.registration(row);
      if (stage) registerCandidateStage.run(stage.event,stage.round,tid,row.event,row.round,stage.event,stage.round);
    }
    for (const row of savedStages.all(tid)) {
      if (view.eventInfo(row.event).base!==base) continue;
      const stage=view.registration(row);
      if (!stage) continue;
      const values=[stage.event,stage.round,stage.round_order];
      registerMatchStage.run(...values,tid,row.event,row.round,row.round_order,...values);
    }
  }
  const slotsFor = sql.prepare("SELECT * FROM historical_review_slots WHERE tournament_id=? AND event=? ORDER BY slot");
  const matchesFor = sql.prepare(`SELECT id,event,round,round_order,match_no,winner_name,loser_name,winner_team,loser_team,
    winner_id,loser_id,historical_winner_partner_name,historical_loser_partner_name,is_walkover,result_source,review_by,review_note,played_at,status,
    historical_advancement_from,historical_winner_partner_id,historical_loser_partner_id,
    player1_id,player2_id,player1_name,player2_name,player1_team,player2_team,winner_sets,loser_sets,review_state,next_match_id,player1_entrant_id,player2_entrant_id,winner_entrant_id,
    winner_rating_delta,loser_rating_delta
    FROM matches WHERE tournament_id=? AND event=? ORDER BY round_order,match_no,id`);
  const player = sql.prepare("SELECT id,name,merged_into FROM players WHERE id=?");
  const identityDisplay = createHistoricalIdentityDisplay(sql);
  const byNumber = sql.prepare("SELECT id,name,team,player_no FROM players WHERE player_no=? AND merged_into IS NULL");
  const active = id => id && player.get(id)?.merged_into === null;
  const historic = m => ["historical_manual","historical_pdf"].includes(m.result_source);
  const ownRole = (m,side,partner=false) => ({
    name: partner ? m["historical_"+side+"_partner_name"] || "" : m[side+"_name"] || "",
    team:m[side+"_team"] || "",
    id:(partner ? m["historical_"+side+"_partner_id"] : m[side+"_id"]) || null,
  });
  const reviewMatch = sql.prepare(`SELECT * FROM matches WHERE id=? AND tournament_id=? AND event=? AND
    (status='completed' OR (status='void' AND review_state='recheck')) AND result_source IN ('historical_pdf','historical_manual')`);
  const sides = ["winner","loser"];
  const playerNumber = sql.prepare("SELECT player_no FROM players WHERE id=?");
  const individual = m => !/(?:団体|総当たり|リーグ戦)/u.test(m.event) && !/(?:予選リーグ|決勝リーグ|総当たり|リーグ第)/u.test(m.round);
  const canEdit = m => m && individual(m) && !m.next_match_id && !m.player1_entrant_id && !m.player2_entrant_id &&
    !m.winner_entrant_id && !m.winner_rating_delta && !m.loser_rating_delta;
  const bracketReentry = m => m.status==="void" && m.review_state==="recheck" && !historic(m) && individual(m) &&
    !!m.player1_entrant_id && !!m.player2_entrant_id && m.player1_entrant_id!==m.player2_entrant_id &&
    [m.player1_name,m.player2_name].every(name=>name && name!=="BYE") && !m.winner_rating_delta && !m.loser_rating_delta;
  function bracketReviewNote(m) {
    if (m.status!=="void" || m.review_state!=="resolved") return null;
    try {
      const data=JSON.parse(m.review_note);
      return ["both_withdrew","unopposed"].includes(data?.bracket_outcome) ? data : null;
    } catch { return null; }
  }
  const sameEntrant=(first,second)=>!!first && first===second;
  // 組合せ表由来の確認待ちを訂正する。確定済みの台帳を別途直す操作は saveMatchReview が受け持つ。
  function saveBracketReentry(tid,event,id,data,actor) {
    return sql.transaction(()=>{
      const find=sql.prepare("SELECT * FROM matches WHERE id=? AND tournament_id=? AND event=?");
      const m=find.get(id,tid,event);
      if (!m || !bracketReentry(m)) return error("この対戦は進行用組合せの再入力対象ではありません");
      const kind=data.bracket_outcome;
      if (!["both_withdrew","unopposed"].includes(kind)) return error("原本で確認した結果を選んでください");
      const winningLane=data.winner_lane;
      if(kind==="unopposed" && ![1,2].includes(winningLane))return error("進出した選手を選んでください");
      const note=String(data.evidence||"").trim().slice(0,240);
      if(!note)return error("原本の該当箇所を確認メモに入力してください");
      const next=m.next_match_id ? find.get(m.next_match_id,tid,event) : null;
      if(m.next_match_id && (!next || ![1,2].includes(m.next_slot)))return error("次の対戦枠が見つかりません");
      const nextEntrant=next?.[`player${m.next_slot}_entrant_id`];
      const nextName=next?.[`player${m.next_slot}_name`];
      let feeder=null;
      if(kind==="both_withdrew") {
        const nextReview=next && bracketReviewNote(next);
        if (nextReview?.bracket_outcome==="unopposed" && nextReview.winning_lane===m.next_slot)
          return error("この枠の選手は次の対戦で進出が確定しています");
        if (next && next.status!=="void" && ((nextName && nextName!=="BYE") || nextEntrant))
          return error("次の対戦枠に選手が登録されています。勝ち上がりを確認してください");
      } else {
        if(!next || !sameEntrant(nextEntrant,m[`player${winningLane}_entrant_id`]))
          return error("原本で選んだ進出者が次の対戦枠と一致しません");
        const opposite=3-winningLane;
        const feeders=sql.prepare("SELECT * FROM matches WHERE next_match_id=? AND next_slot=? AND tournament_id=? AND event=?")
          .all(id,opposite,tid,event);
        feeder=feeders[0];
        if(feeders.length!==1 || bracketReviewNote(feeder)?.bracket_outcome!=="both_withdrew")
          return error("先に対戦相手側の試合を「両者棄権」で登録してください");
      }
      const advancing=kind==="unopposed" ? m[`player${winningLane}_name`] : "";
      const token=crypto.createHash("sha256").update(JSON.stringify([m,next,feeder,kind,winningLane,note])).digest("hex");
      if(data.preview===true)return {token,advancing,kind,round:m.round,match_no:m.match_no};
      if(data.token!==token || data.attested!==true)return error("確認後に対戦が変わりました。登録内容を確認し直してください");
      // 実施されなかった対戦を確定しても、勝敗・ゲーム数・レーティングには反映しない。
      // 進出者は確認メモに記録し、既存の組合せと次戦の結果をそのまま使う。
      sql.prepare(`UPDATE matches SET winner_id=NULL,loser_id=NULL,winner_entrant_id='',winner_name='',loser_name='',
        winner_team='',loser_team='',winner_sets=0,loser_sets=0,sets_json='[]',is_walkover=0,public_player_history=0,
        review_state='resolved',review_note=?,review_by=?,review_at=datetime('now') WHERE id=?`)
        .run(JSON.stringify({bracket_outcome:kind,winning_lane:kind==="unopposed"?winningLane:null,
          advancing,note,previous:m.review_note}),actor,id);
      return {ledger:getLedger(tid,event),created_players:[]};
    }).immediate();
  }
  const viewSide = s => s.map(p=>p?.name).filter(Boolean).join("・");
  const isDoubles = m => /ダブルス|混合複|ミックス|複(?:の部|$)/u.test(m.event) ||
    sides.some(side=>ownRole(m,side,true).name || ownRole(m,side,true).id);
  const hasDoublesEntrants = m => isDoubles(m) && !!m.player1_entrant_id && !!m.player2_entrant_id;
  const rolesOf = (m,side) => [ownRole(m,side),...(isDoubles(m)?[ownRole(m,side,true)]:[])];
  const sideMatchesSlot = (m,side,s) => matchKey(m,side)===slotKey(s) &&
    ownRole(m,side).name===s.name && ownRole(m,side,true).name===(s.partner_name || "");
  const withNumber = p => ({...p,number:active(p.id) ? playerNumber.get(p.id)?.player_no || "" : ""});
  const slotPeople = (s,doubles) => [
    {name:s.name,team:s.team,id:s.player_id},
    ...(doubles ? [{name:s.partner_name,team:s.partner_team,id:s.partner_player_id}] : []),
  ];
  const slotReady = (s,doubles) => Boolean(s.partner_name)===doubles &&
    slotPeople(s,doubles).every(p=>p.name && active(p.id)) && (!doubles || s.player_id!==s.partner_player_id);
  const gameScore = (win,loss) => win>loss ? [win,loss] : null;

  function originalSlot(slots,m,side,group=rolesOf(m,side)) {
    const byLabel=slots.filter(s=>sideMatchesSlot(m,side,s));
    if (byLabel.length<=1) return byLabel[0] || null;
    const matches=byLabel.filter(s=>
      [s.player_id,s.partner_player_id].every((id,i)=>!id || !group[i]?.id || id===group[i].id));
    return matches.length===1 ? matches[0] : null;
  }
  const missingIdentity = (m,isActive=active) => {
    if (!historic(m) || !individual(m)) return false;
    const ids=sides.flatMap(side=>rolesOf(m,side).map(p=>p.id));
    return !ids.every(isActive) || ids.length!==new Set(ids).size;
  };

  const identityKey = value => String(value || "").replace(/[\s\u3000]+/gu,"");
  const currentPersonTeam = p => currentTeam(p.id,p.team);

  const archiveEntry = sql.prepare(`SELECT name,team,partner_name,partner_team,player_id,partner_player_id,bracket_number
    FROM entrants WHERE tournament_id=? AND id=?`);
  const bulkEligible = m => m?.status==="completed" && historic(m) && !/(?:団体|リーグ|総当たり)/u.test(m.event+" "+m.round)
    && !m.next_match_id && !m.winner_rating_delta && !m.loser_rating_delta && m.review_state!=="recheck";

  function bulkMatchPeople(m,slots) {
    if (!bulkEligible(m)) return null;
    const hasRefs=!!(m.player1_entrant_id || m.player2_entrant_id);
    const winnerIndex=hasRefs ?
      [m.player1_entrant_id,m.player2_entrant_id].findIndex(r=>r && r===m.winner_entrant_id) :
      matchPositions(m,ownRole(m,"winner"),ownRole(m,"loser"));
    if (winnerIndex===null || (hasRefs && winnerIndex===-1))return null;
    const groups=sides.map((side,i)=>{
      const index=winnerIndex===-1 ? -1 : i===0 ? winnerIndex : 1-winnerIndex;
      const raw=rolesOf(m,side);
      const source=hasRefs ? archiveEntry.get(m.tournament_id,m[`player${index+1}_entrant_id`]) :
        originalSlot(slots.filter(slot=>slot.event===m.event),m,side);
      if (hasRefs && !source) return null;
      if (source) {
        const names=[source.name,source.partner_name || ""];
        const printed=m[side+"_name"];
        if ((printed!==names[0] && printed!==names.filter(Boolean).join("・")) ||
          (raw[1]?.name && raw[1].name!==names[1]) || (isDoubles(m) && !names[1]) ||
          (index>=0 && m[`player${index+1}_name`] && ![names[0],names.filter(Boolean).join("・")].includes(m[`player${index+1}_name`]))) return null;
      }
      return raw.map((original,j)=>{
        const sourceId=j===0?source?.player_id:source?.partner_player_id;
        const positionId=j===0 && index>=0?m[`player${index+1}_id`]:null;
        // 原本と再照合した試合のIDは、申込当時の参照IDより優先する。申込側は変更しない。
        const ids=[...new Set([original.id,m.historical_identity_corrected && active(original.id)?null:sourceId,positionId].filter(Boolean))];
        return {name:(j===0?source?.name:source?.partner_name) || original.name,
          team:source ? (j===0 ? source.team : source.partner_team || "") : original.team,
          id:ids[0] || null, conflicted:ids.length>1, rowId:original.id, position:j===0?index:-1};
      });
    });
    if (groups.some(g=>!g) || groups.flat().some(p=>p.conflicted)) return null;
    return Object.fromEntries(sides.map((side,i)=>[side,groups[i]]));
  }

  // 大会内の一括照合。原本の氏名・当時所属から本人を確認し、別IDとの競合がある種目を適用対象から外す。
  function bulkIdentity(tid,event,matchId,data,actor,recordOp) {
    return sql.transaction(()=>{
      const t=tournament.get(tid);
      const role=data.bulk_identity;
      const index=role?.index;
      const selected=/^\d{6}$/u.test(role?.number) ? byNumber.get(role.number) : null;
      if (!t || !selected || ![0,1].includes(index) || (matchId && !sides.includes(role.side)))
        return error("対象の選手と6桁の選手IDを確認してください");
      const slots=sql.prepare("SELECT * FROM historical_review_slots WHERE tournament_id=? ORDER BY event,slot").all(tid);
      const slotPerson=(s,i)=>i===0 ? {name:s.name,team:s.team,id:s.player_id} :
        {name:s.partner_name,team:s.partner_team,id:s.partner_player_id};
      const anchorSlot=!matchId && slots.find(s=>s.event===event && s.slot===Number(data.slot) &&
        s.disposition!=="absent" && !/団体|リーグ|総当たり/u.test(s.event));
      const anchorMatch=matchId && reviewMatch.get(matchId,tid,event);
      const anchor=matchId ? bulkMatchPeople(anchorMatch,slots)?.[role.side]?.[index] : anchorSlot && slotPerson(anchorSlot,index);
      const name=identityKey(anchor?.name), team=identityTeam(anchor?.team);
      if (!name || !team) return error("原本で選手ごとの氏名・所属を確認できないため、一括照合できません");
      if (anchor.id && anchor.id!==selected.id) return error("照合済みの選手IDは変更できません");
      const affiliation=sql.prepare("SELECT team,start_date,end_date FROM affiliations WHERE player_id=?");
      const others=rosterEvidence(slots);
      const belongs=p=>!!affiliationMatch(p,anchor.team,t.date?.slice(0,10),affiliation.all(p.id),event,t.name,others.get(p.id));
      if (!anchor.id && (identityKey(selected.name)!==name || !belongs(selected)))
        return error("氏名と当時の所属が選手DBと一致しません。元の枠で原本を確認して個別に照合してください");
      if (sql.prepare("SELECT id,name,team FROM players WHERE merged_into IS NULL AND id<>?").all(selected.id)
        .some(p=>identityKey(p.name)===name && belongs(p))) return error("氏名と所属が同じ選手が複数います。個別に照合してください");

      const fits=p=>identityKey(p.name)===name && identityTeam(p.team)===team;
      const counts=new Map();
      const append=(evt,field)=>{const r=counts.get(evt) || {event:evt,matches:0,slots:0,skipped:0};r[field]++;counts.set(evt,r);};
      const slotHits=slots.flatMap(s=>s.disposition!=="absent" && !/団体|リーグ|総当たり/u.test(s.event)
        ? [0,1].filter(i=>fits(slotPerson(s,i))).map(i=>({s,i,p:slotPerson(s,i)})) : []);
      const rows=sql.prepare(`SELECT * FROM matches WHERE tournament_id=? AND status='completed'
        AND result_source IN ('historical_pdf','historical_manual') ORDER BY event,round_order,match_no,id`).all(tid);
      const groupsByMatch=new Map(rows.filter(bulkEligible).map(m=>[m.id,bulkMatchPeople(m,slots)]));
      const invalidEvents=new Set(slotHits.filter(h=>(h.p.id && h.p.id!==selected.id) ||
        slotHits.some(x=>x!==h && x.s.event===h.s.event)).map(h=>h.s.event));
      for (const m of rows) {
        const groups=groupsByMatch.get(m.id);
        if (groups && Object.values(groups).flat().some(p=>fits(p) && p.id && p.id!==selected.id)) invalidEvents.add(m.event);
      }
      const slotChanges=[];
      for (const hit of slotHits) {
        const {s,p}=hit;
        if (invalidEvents.has(s.event) || (p.id && p.id!==selected.id)) {append(s.event,"skipped");continue;}
        if (p.id!==selected.id){slotChanges.push(hit);append(s.event,"slots");}
      }
      const changes=[];
      for (const m of rows) {
        if (!bulkEligible(m)) continue;
        const groups=groupsByMatch.get(m.id);
        if (!groups) {
          if (sides.some(side=>rolesOf(m,side).some(p=>identityKey(p.name)===name)))append(m.event,"skipped");
          continue;
        }
        const matching=sides.flatMap(side=>groups[side].flatMap((p,i)=>fits(p)?[{side,p,i}]:[]));
        if (!matching.length) {
          if (Object.values(groups).flat().some(p=>identityKey(p.name)===name && !p.id))append(m.event,"skipped");
          continue;
        }
        const [{side,p,i}]=matching;
        const others=Object.values(groups).flat().filter(x=>x!==p);
        const ids=[selected.id,...others.map(x=>x.rowId)].filter(Boolean);
        if (invalidEvents.has(m.event) || matching.length!==1 || (p.id && p.id!==selected.id) ||
          others.some(x=>x.id===selected.id) || (m.public_player_history && (!others.every(x=>active(x.rowId)) || new Set(ids).size!==ids.length))) {
          append(m.event,"skipped");continue;
        }
        if (p.rowId===selected.id && (p.position<0 || m[`player${p.position+1}_id`]===selected.id))continue;
        const fields=i===1 ? {[`historical_${side}_partner_id`]:selected.id} : {[`${side}_id`]:selected.id};
        if (i===1 && !m[`historical_${side}_partner_name`])fields[`historical_${side}_partner_name`]=p.name;
        if (p.position>=0)fields[`player${p.position+1}_id`]=selected.id;
        changes.push({m,fields});append(m.event,"matches");
      }
      const planned={person:{name:anchor.name,team:anchor.team,number:selected.player_no},
        matches:changes.length,slots:slotChanges.length,events:[...counts.values()]};
      const token=crypto.createHash("sha256").update(JSON.stringify([tid,event,matchId,data.slot,role,anchor,selected,planned,slotChanges,changes])).digest("hex");
      if (data.preview===true)return {...planned,token};
      if (!changes.length && !slotChanges.length) return error("この大会に反映できる未照合の枠・試合はありません");
      if (data.token!==token || data.attested!==true) return error("反映する枠や試合が変わりました。もう一度確認してください");
      for (const {s,i} of slotChanges)updateSlotIdentity(s,i===0?selected.id:s.player_id,i===1?selected.id:s.partner_player_id,s.evidence,actor);
      for (const {m,fields} of changes)
        sql.prepare(`UPDATE matches SET ${Object.keys(fields).map(c=>c+"=?").join(",")} WHERE id=?`).run(...Object.values(fields),m.id);
      if (recordOp) recordOp(tid,"historical_identity_bulk","過去大会の選手IDを一括照合",
        changes.map(x=>x.m.id),{matches:changes.map(x=>x.m),historicalSlots:slotChanges.map(x=>x.s)});
      return {...planned,ledger:getLedger(tid,event)};
    }).immediate();
  }

  function matchPositions(m, w, l) {
    const hints = new Set();
    const pair = [w,l];
    for (let i=0;i<2;i++) {
      const id=m[`player${i+1}_id`], name=m[`player${i+1}_name`];
      const fromId=pair.map(p=>!!id && p.id===id);
      const fromName=pair.map((p,j)=>!!name && [p.name,viewSide(rolesOf(m,sides[j]))].includes(name));
      if (fromId[0]!==fromId[1] && fromName[0]!==fromName[1] && fromId[0]!==fromName[0]) return null;
      const fits=fromId.some(Boolean)?fromId:fromName;
      if (fits[0]!==fits[1]) hints.add(fits[0]?i:1-i);
    }
    if (hints.size>1) return null;
    if (!hints.size && (m.player1_id || m.player2_id)) return null;
    // 位置の記録がない原本では、勝敗側のIDだけを補う。スコアの向きは推定しない。
    if (!hints.size) return -1;
    const winnerIndex=[...hints][0], pos=winnerIndex===0?[w,l]:[l,w];
    if (pos.some((p,i)=>m[`player${i+1}_id`] && p.id && m[`player${i+1}_id`]!==p.id)) return null;
    return winnerIndex;
  }

  function pointsAgree(json,winnerAt,wins,losses) {
    try {
      const games=JSON.parse(json);
      if (!Array.isArray(games) || games.length!==wins+losses) return false;
      if (!games.every(g=>Array.isArray(g) && g.length===2 && g.every(Number.isInteger) && g[0]!==g[1])) return false;
      return games.filter(g=>g[winnerAt]>g[1-winnerAt]).length===wins;
    } catch {
      return false;
    }
  }

  // 訂正画面に出す試合情報。原本の対戦者、現在の照合先、選べる回戦と出場枠を並べる。
  function getMatchReview(tid,event,id) {
    const m=reviewMatch.get(id,tid,event);
    const editable=canEdit(m);
    const roster=m && slotsFor.all(tid,event);
    const bulk=m && bulkMatchPeople(m,roster);
    if (!editable && !bulk) return error("この画面から照合・訂正できる試合ではありません");
    const paired=isDoubles(m);
    return {id,round:m.round,review_state:m.review_state,public:!!m.public_player_history,bulk_only:!editable,
      match_revision:savedMatchRevision(m),
      match_identity:!!(!editable && bulk && hasDoublesEntrants(m)),
      games:gameScore(m.winner_sets,m.loser_sets),walkover:!!m.is_walkover,
      rounds:editable ? roundChoices(historicalRoundView(sql,tid),tid,event,roster.length) : [],
      slots:editable ? roster.map(s=>({slot:s.slot,absent:s.disposition==="absent",ready:slotReady(s,paired),
        players:slotPeople(s,paired).map(withNumber)})) : [],
      current_slots:Object.fromEntries(sides.map(side=>[side,originalSlot(roster,m,side)?.slot ?? null])),
      sides:Object.fromEntries(sides.map(side=>[side,(editable?rolesOf(m,side):bulk[side])
        .map((p,i)=>({...p,source_team:bulk?.[side]?.[i]?.team ?? (paired ? "" : p.team),bulk:!!identityTeam(bulk?.[side]?.[i]?.team) && !!bulk[side][i].name}))
        .map(p=>{
          const person=withNumber(p),selected=person.number && byNumber.get(person.number);
          return {...person,matched_name:selected?.name || "",current_team:selected ? currentPersonTeam(selected) : ""};
        })]))};
  }

  // 登録済み対戦の選手IDだけを直す経路。確認時と保存時で対象が変わっていないことを照合する。
  function saveMatchIdentity(tid,event,id,data,actor,recordOp) {
    return sql.transaction(()=>{
      const m=reviewMatch.get(id,tid,event);
      if (!m || m.status!=="completed" || (!canEdit(m) && !hasDoublesEntrants(m)))
        return error("この試合は登録済み試合の個別照合の対象ではありません");
      if (data.expected_match!==undefined && data.expected_match!==savedMatchRevision(m))
        return error("登録済み試合の内容が変わりました。照合欄を開き直して確認してください");
      const paired=isDoubles(m), count=paired?2:1;
      const winnerIndex=canEdit(m) ? matchPositions(m,ownRole(m,"winner"),ownRole(m,"loser")) : null;
      const groups=canEdit(m) ? winnerIndex===null ? null : Object.fromEntries(sides.map((side,i)=>
        [side,rolesOf(m,side).map((p,j)=>({...p,rowId:p.id,position:j>0 || winnerIndex===-1 ? -1 : i===0?winnerIndex:1-winnerIndex}))])) :
        bulkMatchPeople(m,slotsFor.all(tid,event));
      if (!groups) return error("原本の対戦枠を特定できません。選手DBと原本を確認してください");
      const round=historicalRoundView(sql,tid).match(m).round;
      const details={round:m.round,round_label:round,games:gameScore(m.winner_sets,m.loser_sets)};
      const before={...details},after={...details};
      const fields={}, selectedIds=new Set();
      let corrected=false;
      for (const side of sides) {
        const numbers=data.match_identity?.[side];
        if (!Array.isArray(numbers) || numbers.length!==count) return error(paired?"両ペア4人の選手IDを指定してください":"両選手のIDを指定してください");
        const [main]=groups[side];
        const slot=archiveEntry.get(tid,m[`player${main.position+1}_entrant_id`])?.bracket_number ?? null;
        before[side]={slot,players:groups[side].map(p=>{
          const person=withNumber({name:p.name,team:p.team,id:p.rowId});
          return {...person,matched_name:person.number?byNumber.get(person.number)?.name || "":""};
        })};
        after[side]={slot,players:[]};
        for (const [index,p] of groups[side].entries()) {
          const number=numbers[index];
          const person=typeof number==="string" && /^\d{6}$/.test(number) && byNumber.get(number);
          if (!person || !p.name) return error("原本の対戦者と、有効な6桁の選手IDを確認してください");
          if (active(p.id) && p.id!==person.id && data.replace_identity!==true) return error("照合済みの選手IDは変更できません。選手IDの訂正を指定してください");
          if (p.id && p.id!==person.id) corrected=true;
          if (selectedIds.has(person.id)) return error("同じ選手IDを複数の位置に指定できません");
          selectedIds.add(person.id);
          after[side].players.push(withNumber({name:p.name,team:p.team,id:person.id,
            matched_name:person.name,current_team:currentPersonTeam(person)}));
          if (index===0) {
            fields[side+"_id"]=person.id;
            if(p.position>=0) fields[`player${p.position+1}_id`]=person.id;
          } else fields[`historical_${side}_partner_id`]=person.id;
        }
      }
      if (Object.keys(fields).every(key=>fields[key]===m[key])) return error("この試合の選手は照合済みです");
      if(corrected)fields.historical_identity_corrected=1;
      const plan={before,after,walkover:!!m.is_walkover,holds:[]};
      const token=crypto.createHash("sha256").update(JSON.stringify([m,groups,plan])).digest("hex");
      if (data.preview===true) return {...plan,token};
      if (data.token!==token || data.attested!==true) return error("原本と照合内容をもう一度確認してください");
      sql.prepare(`UPDATE matches SET ${Object.keys(fields).map(key=>key+"=?").join(",")},review_by=?,review_at=datetime('now') WHERE id=?`)
        .run(...Object.values(fields),actor,id);
      if (recordOp) recordOp(tid,"historical_match_link","登録済み試合の選手IDを照合・訂正",[id],[m]);
      return {ledger:getLedger(tid,event),linked_players:count*2};
    }).immediate();
  }

  // 勝敗・ゲーム数・回戦・対戦者の訂正。原本の枠と前後の対戦を確認してから同じ単位で保存する。
  function saveMatchReview(tid,event,id,data,actor,recordOp,newPlayer) {
    return sql.transaction(()=>{
      const m=reviewMatch.get(id,tid,event);
      if (!canEdit(m)) return error("この画面から照合・訂正できる試合ではありません");
      const input=data.sides || {};
      const flip=data.winner_side==="loser";
      if (data.winner_side!=="winner" && !flip) return error("原本で確認した勝者を選んでください");
      if (data.kind!==undefined && !["played","walkover"].includes(data.kind)) return error("試合の種別を確認してください");
      if (m.review_state==="recheck" && data.kind===undefined) return error("原本で試合の種別を確認してください");
      const wasWalkover=!!m.is_walkover;
      const walkover=data.kind===undefined ? wasWalkover : data.kind==="walkover";
      const walkoverChanged=walkover!==wasWalkover;
      const round=data.round===undefined ? m.round : data.round;
      const roundChanged=round!==m.round;
      if (roundChanged && !ROUNDS.has(round)) return error("原本で確認した回戦を選んでください");
      const precedingRound=seedAfter(tid,event);
      const roundOrder=roundChanged ? rankOf(round,precedingRound) : m.round_order;
      const view=historicalRoundView(sql,tid);
      const {shared,offset}=view.eventInfo(event);
      if (roundChanged && shared && offset && round!=="決勝" && !(offset===2 && round==="準決勝")) {
        return error("ブロック代表の対戦回戦を確認してください");
      }
      const stage=roundChanged ? view.registration({...m,round,round_order:roundOrder}) : null;
      const slots=slotsFor.all(tid,event);
      const paired=isDoubles(m);
      const beforeSlots=Object.fromEntries(sides.map(side=>[side,originalSlot(slots,m,side)]));
      const chosen={};
      let replaced=false;
      const additions=[];
      const next={};
      for (const side of sides) {
        const orig=rolesOf(m,side);
        const slotNumber=data.slots?.[side];
        if (slotNumber!==undefined) {
          const slot=Number.isInteger(slotNumber) && slots.find(s=>s.slot===slotNumber);
          if (!slot || !slotReady(slot,paired)) return error("同じ種目の照合済み出場枠を選んでください");
          if (slot.disposition==="absent" && (!walkover || side===(flip?"loser":"winner"))) {
            return error("欠場・取消の枠は不戦敗の側にだけ指定できます");
          }
          if (input[side] && (!Array.isArray(input[side]) ||
            input[side].some(field=>field && (field.number || field.replace || field.create)))) {
            return error("出場枠と個別の選手IDは同じ側に同時指定できません");
          }
          chosen[side]=slot;
          const people=slotPeople(slot,paired);
          if (sideMatchesSlot(m,side,slot) && people.every((p,i)=>p.id===orig[i]?.id) &&
            beforeSlots[side]?.slot===slot.slot) {
            next[side]=orig;
          } else {
            next[side]=people;
            replaced=true;
          }
          continue;
        }
        const players=[];
        for (const [index,old] of orig.entries()) {
          const field=input[side]?.[index] || {};
          const number=String(field.number || "").trim();
          if ((number || field.create===true) && !active(old.id) && (!old.name || /^(?:BYE|不明|未定)$/iu.test(old.name)) && field.replace!==true) {
            return error("氏名が不明な対戦者・相方は、原本の出場枠または個別訂正から指定してください");
          }
          if (field.create===true) {
            if (!newPlayer || old.id || number || field.replace===true || flip || m.status!=="completed") {
              return error("新規登録は、登録済み試合の空欄の選手IDを補うときに利用できます");
            }
            const teams=[...new Set(old.team.split(" / ").map(s=>s.trim()).filter(Boolean))];
            const team=teams.length>1 ? String(field.new_team || "") : teams[0] || "";
            if (teams.length>1 && !teams.includes(team)) return error("候補から当時の所属を選んでください");
            const edited=field.new_name!==undefined;
            if (edited && typeof field.new_name!=="string") return error("新規登録する氏名を入力してください");
            const check=newPlayer.validate(tid,event,["match",id,side,index,old.name,old.team],edited ? field.new_name : old.name,team,
              field.candidate_review);
            if (check.error) return {...check,side,index};
            if (additions.some(p=>p.new_profile.key===check.key)) return error("同じ氏名を複数の位置に新規登録できません");
            const plannedPerson={...old,id:`new:${side}:${index}`,new_profile:check};
            players.push(plannedPerson);
            additions.push(plannedPerson);
            continue;
          }
          if (!number) {
            if (field.replace===true) return error("訂正する選手の6桁の選手IDを入力してください");
            players.push(old);
            continue;
          }
          const selected=/^\d{6}$/.test(number) && byNumber.get(number);
          if (!selected) return error("有効な6桁の選手IDを確認してください");
          if (field.replace!==true && old.id && old.id!==selected.id) return error("登録済みIDを変更する場合は選手の訂正を指定してください");
          if (field.replace===true) {
            const team=String(field.team || "").trim().slice(0,120);
            players.push({name:selected.name,team,id:selected.id,number: selected.player_no});
            if (old.id!==selected.id || old.name!==selected.name || old.team!==team) replaced=true;
          } else {
            players.push({...old,id:selected.id,number:selected.player_no,matched_name:selected.name,current_team:currentPersonTeam(selected)});
          }
        }
        next[side]=players;
      }
      const ids=[...next.winner,...next.loser].map(p=>p.id).filter(Boolean);
      const outcome=flip || replaced || m.status==="void";
      const linkChanged=sides.some(side=>next[side].some((p,i)=>p.id!==ownRole(m,side,i===1).id));
      if (outcome || linkChanged) {
        if (sides.some(side=>next[side].some(p=>!p.new_profile && !active(p.id)))) {
          return error(paired?"両ペア4人の選手IDを照合、または新規登録してください":"両選手のIDを照合、または新規登録してください");
        }
        if (ids.length!==new Set(ids).size) return error("同じ選手IDを複数の位置に指定できません");
      }
      if (outcome && additions.length) return error("勝敗や対戦者の訂正と、選手の新規登録は別々に保存してください");
      const winnerSide=flip?"loser":"winner", loserSide=flip?"winner":"loser";
      const w=next[winnerSide], l=next[loserSide];
      if (outcome && (viewSide(w)===viewSide(l) && w[0].team===l[0].team)) return error("勝者と敗者を区別できません。原本と選手IDを確認してください");
      if (outcome && (next.winner.length!==next.loser.length)) return error("ダブルスの両ペアの構成を原本で確認してください");
      if (replaced && slots.length) {
        // 台帳と異なる対戦者は追加せず、所属付きで既存の出場枠と突き合わせる。
        for (const side of sides) {
          const p=next[side];
          if (chosen[side] || p.every((v,i)=>v.name===ownRole(m,side,i===1).name && v.team===ownRole(m,side,i===1).team)) continue;
          if (!slots.some(s=>(s.disposition!=="absent" || (walkover && side===loserSide)) &&
            s.name===p[0].name && (p[0].team===s.team || p[0].team===pairTeam(s)) &&
            (!s.player_id || s.player_id===p[0].id) && (s.partner_name || "")===(p[1]?.name || "") &&
            (!s.partner_player_id || s.partner_player_id===p[1]?.id))) return error("訂正先の氏名・所属が出場枠台帳と一致しません");
        }
      }
      const finalScore=data.games;
      let ws=flip || walkover ? 0 : m.winner_sets, ls=flip || walkover ? 0 : m.loser_sets;
      if (finalScore != null) {
        if (walkover || !Array.isArray(finalScore) || finalScore.length!==2 ||
          !validGameScore(finalScore[0],finalScore[1])) return error("原本のゲーム数を確認してください");
        [ws,ls]=finalScore;
      }
      const scoreChanged=ws!==m.winner_sets || ls!==m.loser_sets;
      const matchChanged=outcome || linkChanged || roundChanged || scoreChanged || walkoverChanged || additions.length;
      if (!matchChanged) return error("変更する選手ID・回戦・種別・ゲーム数を指定してください");
      const confirmed=matchesFor.all(tid,event).filter(row=>row.id!==id && row.status==="completed");
      const same=(a,b) => (a.id && b.id ? a.id===b.id : !!a.team && a.team===b.team && a.name===b.name);
      const includes=(group,other)=>group.some(a=>other.some(b=>same(a,b)));
      const sideOf=(row,side)=>[ownRole(row,side),ownRole(row,side,true)].filter(p=>p.name || p.id);
      const holds=[];
      const here=roundRank({round,round_order:roundOrder},precedingRound);
      if (roundChanged && round==="決勝" && confirmed.some(row=>row.round==="決勝")) {
        return error("同じ種目に決勝が登録済みです。原本と登録済みの決勝を確認してください");
      }
      if (outcome || roundChanged) for (const row of confirmed) {
        const rw=sideOf(row,"winner"), rl=sideOf(row,"loser");
        const there=roundRank(row,precedingRound);
        const eq=row.round===round;
        const later=there>here;
        const earlier=there<here;
        const collision=(eq && includes([...w,...l],[...rw,...rl])) ||
          (later && includes(l,[...rw,...rl])) || (earlier && includes([...w,...l],rl)) ||
          (row.historical_advancement_from===id && (replaced || (roundChanged && !earlier)));
        if (collision) {
          const raw=reviewMatch.get(row.id,tid,event);
          if (!historic(row) || !canEdit(raw)) return error("運営用の組合せと矛盾するため、この画面からは訂正できません");
          holds.push(raw);
        }
      }
      // 確認待ちへ戻す根拠に従属していた下位回戦も、確定したまま残さない。
      const holdIds=new Set(holds.map(r=>r.id));
      for (const parent of holds) {
        for (const row of confirmed.filter(r=>r.historical_advancement_from===parent.id && !holdIds.has(r.id))) {
          const raw=reviewMatch.get(row.id,tid,event);
          if (!canEdit(raw)) return error("関連する回戦を運営画面で確認してください");
          holds.push(raw);holdIds.add(row.id);
        }
      }
      const prior=[ownRole(m,"winner"),ownRole(m,"loser")];
      let positions=outcome || scoreChanged ? matchPositions(m,...prior) : -1;
      // 誤ったIDが対戦位置にも入っているときは、登録時の氏名で位置を取り直す。
      if (replaced && positions===null) positions=matchPositions({...m,player1_id:null,player2_id:null},...prior);
      if (!outcome && linkChanged) positions=matchPositions(m,w[0],l[0]);
      if (!outcome && linkChanged && positions===null) {
        return error("登録済みの対戦位置と選手IDが矛盾します。対戦者の訂正として原本を確認してください");
      }
      const slotLinks=[];
      const sourceSlots=!outcome && linkChanged ? slots : [];
      for (const [side, people] of [["winner",w],["loser",l]]) {
        const slot=originalSlot(sourceSlots,m,side,people);
        if (!slot) continue;
        if ([slot.player_id,slot.partner_player_id].some((id,i)=>id && id!==people[i]?.id)) {
          return error("出場枠台帳の選手IDと異なります。原本で選手を確認してください");
        }
        if (slot.player_id!==people[0].id || slot.partner_player_id!==(people[1]?.id || null)) slotLinks.push({slot,people});
      }
      const teams=p=>[...new Set(p.map(x=>x.team).filter(Boolean))].join(" / ");
      const winnerAt=positions===1 ? (flip?0:1) : (flip && positions===0 ? 1 : 0);
      const writePeople=replaced || flip || linkChanged;
      const knownPosition=positions===0 || positions===1;
      const clearPoints=(walkoverChanged && walkover) || flip || (replaced && !knownPosition) ||
        (scoreChanged && !(knownPosition && pointsAgree(m.sets_json,winnerAt,ws,ls)));
      const parent=confirmed.find(row=>row.id===m.historical_advancement_from);
      const detach=outcome || (roundChanged && parent && roundRank(parent,precedingRound)<=here);
      const makeSide=(slot,people)=>({slot:slot?.slot ?? null,players:people.map(withNumber)});
      const before={round:m.round,round_label:view.match(m).round,
        games:gameScore(m.winner_sets,m.loser_sets),walkover:wasWalkover,
        winner:makeSide(beforeSlots.winner,rolesOf(m,"winner")),loser:makeSide(beforeSlots.loser,rolesOf(m,"loser"))};
      const afterSide=side=>{
        const people=next[side];
        const projected={...m,[side+"_name"]:people[0].name,[side+"_team"]:teams(people),
          ["historical_"+side+"_partner_name"]:people[1]?.name || ""};
        return makeSide(chosen[side] || originalSlot(slots,projected,side,people),people);
      };
      const after={round,round_label:stage?.round || (roundChanged ? view.roundLabel(event,round) : before.round_label),
        games:gameScore(ws,ls),walkover,winner:afterSide(winnerSide),loser:afterSide(loserSide)};
      const walkoverEvidence=walkover && (outcome || walkoverChanged) ? String(data.evidence || "").trim().slice(0,400) : "";
      if (walkover && (outcome || walkoverChanged) && !supportsWalkover(walkoverEvidence,after.winner.slot,after.loser.slot))
        return error("原本の棄権・不戦勝の記載を確認根拠に入力してください");
      if ((outcome || walkoverChanged) && slots.some(s=>s.disposition==="absent" &&
        (s.slot===after.winner.slot || (!walkover && s.slot===after.loser.slot)))) {
        return error("欠場・取消の枠は不戦敗の側にだけ指定できます");
      }
      const planned={winner:viewSide(w),loser:viewSide(l),winner_players:after.winner.players,loser_players:after.loser.players,
        before,after,outcome,was_public:!!m.public_player_history,games:after.games,walkover,
        clears_games:walkoverChanged && walkover && !!before.games,
        clears_points:(clearPoints && !!m.sets_json && m.sets_json!=="[]") ||
          (walkoverChanged && walkover && !!m.live_sets_json && m.live_sets_json!=="[]"),
        detaches_advancement:!!m.historical_advancement_from && !!detach,
        holds:holds.map(r=>({round:r.round,winner:viewSide(sideOf(r,"winner")),loser:viewSide(sideOf(r,"loser"))}))};
      const token=crypto.createHash("sha256").update(JSON.stringify([m,holds,planned,roundOrder,stage,chosen,slotLinks,walkoverEvidence])).digest("hex");
      if (data.preview===true) return {...planned,token};
      if (data.token!==token || data.attested!==true || (holds.length && data.accept_holds!==true)) {
        return error("原本と訂正内容を確認してから保存してください。内容が変わった場合は確認をやり直してください");
      }
      const created_players=additions.map(p=>{
        const saved=newPlayer.create(p.new_profile,event);
        p.id=saved.id;
        return {name:saved.name,number:saved.player_no};
      });
      const fields={review_by:actor};
      if (walkoverEvidence) fields.review_note=walkoverEvidence;
      if (roundChanged) Object.assign(fields,{round,round_order:roundOrder,
        historical_event:stage?.event ?? null,historical_round:stage?.round ?? null,historical_round_order:stage?.round_order ?? null});
      if (scoreChanged) Object.assign(fields,{winner_sets:ws,loser_sets:ls});
      if (clearPoints) fields.sets_json="[]";
      if (walkoverChanged) {
        Object.assign(fields,{is_walkover:walkover ? 1 : 0,public_player_history:0});
        if (walkover) fields.live_sets_json="";
      }
      if (detach) fields.historical_advancement_from=null;
      if (outcome) Object.assign(fields,{status:"completed",review_state:"confirmed",public_player_history:0});
      if (writePeople) {
        for (const [side,original,group,index] of [["winner",winnerSide,w,winnerAt],["loser",loserSide,l,1-winnerAt]]) {
          fields[side+"_id"]=group[0].id;
          fields["historical_"+side+"_partner_id"]=group[1]?.id || null;
          const pos="player"+(index+1);
          if (replaced || flip || knownPosition) fields[pos+"_id"]=group[0].id;
          const nameChanged=group.some((p,i)=>p.name!==ownRole(m,original,i===1).name || p.team!==ownRole(m,original,i===1).team);
          if (flip || nameChanged) {
            fields[side+"_name"]=group[0].name;
            fields[side+"_team"]=teams(group);
            fields["historical_"+side+"_partner_name"]=group[1]?.name || "";
          }
          if (nameChanged || ((replaced || flip) && !knownPosition)) {
            fields[pos+"_name"]=group[0].name;
            fields[pos+"_team"]=teams(group);
          }
        }
      }
      sql.prepare(`UPDATE matches SET ${Object.keys(fields).map(c=>c+"=?").join(",")},review_at=datetime('now') WHERE id=?`)
        .run(...Object.values(fields),id);
      for (const {slot,people} of slotLinks) updateSlotIdentity(slot,people[0].id,people[1]?.id || null,slot.evidence,actor);
      const hold=sql.prepare(`UPDATE matches SET status='void',review_state='recheck',public_player_history=0,
        review_by=?,review_at=datetime('now') WHERE id=?`);
      for (const row of holds) hold.run(actor,row.id);
      const corrected=outcome || roundChanged || scoreChanged || walkoverChanged;
      if (recordOp) recordOp(tid,corrected?"historical_match_correct":"historical_match_link",
        corrected?"過去試合を訂正":"過去試合の選手IDを照合",[id,...holds.map(r=>r.id)],[m,...holds]);
      return {ledger:getLedger(tid,event),hold_count:holds.length,created_players};
    }).immediate();
  }

  // 全種目の明細を生成すると選手情報の整形まで走る。ここでは登録と枠の照合だけを行う。
  function identityOverview() {
    const activeIds=new Set(),mergedIds=new Set();
    for (const p of sql.prepare("SELECT id,merged_into FROM players").iterate()) {
      (p.merged_into===null?activeIds:mergedIds).add(p.id);
    }
    const live=id=>activeIds.has(id);
    const groups=new Map();
    function group(tid,event) {
      if(!groups.has(tid))groups.set(tid,new Map());
      const events=groups.get(tid);
      if(!events.has(event))events.set(event,{event,after:seedAfter(tid,event),slots:new Map(),registered:new Set(),voided:new Set(),reached:new Map(),played:new Set(),candidates:[],
        saved:0,blocked:0,ready:0,decided:0,registrable:0,people:0,missing:0,merged:0,paired:isDoubles({event})});
      return events.get(event);
    }
    for(const s of sql.prepare("SELECT tournament_id,event,slot,name,team,partner_name,partner_team,player_id,partner_player_id,disposition FROM historical_review_slots").iterate()) {
      const g=group(s.tournament_id,s.event);
      if(s.partner_name)g.paired=true;
      if(s.disposition!=="absent")g.merged+=Number(mergedIds.has(s.player_id))+Number(!!s.partner_name && mergedIds.has(s.partner_player_id));
      g.slots.set(s.slot,{key:slotKey(s),absent:s.disposition==="absent",first:live(s.player_id),partner:!!s.partner_name && live(s.partner_player_id)});
    }
    for(const m of sql.prepare('SELECT tournament_id,event,round,status,result_source,review_state,review_note,player1_name,player2_name,player1_team,player2_team,'+
        'winner_name,loser_name,winner_team,loser_team,winner_id,loser_id,historical_winner_partner_id,historical_loser_partner_id,'+
        'historical_winner_partner_name,historical_loser_partner_name FROM matches WHERE event<>? AND (status=? OR (status=? AND review_state IN (?,?,?)))')
        .iterate("","completed","void","recheck","resolved","void")) {
      if(m.status==="void" && m.review_state==="void") {
        groups.get(m.tournament_id)?.get(m.event)?.voided.add(pairKey(m.round,matchKey(m,"winner"),matchKey(m,"loser")));
        continue;
      }
      const record=bracketReviewNote(m);
      if(m.status==="void" && m.review_state!=="recheck" && !record)continue;
      let g=groups.get(m.tournament_id)?.get(m.event);
      if((m.status==="completed" || m.review_state==="recheck") && missingIdentity(m,live)) {
        g=g||group(m.tournament_id,m.event);
        if(m.status==="completed")g.saved++;
        else g.blocked++;
      }
      if(!g?.slots.size)continue;
      g.registered.add(record?pairKey(m.round,key(m.player1_name,m.player1_team),key(m.player2_name,m.player2_team)):
        pairKey(m.round,matchKey(m,"winner"),matchKey(m,"loser")));
      if(m.status==="completed")for(const side of sides) {
        const k=matchKey(m,side);
        g.reached.set(k,Math.max(g.reached.get(k) ?? -1,rankOf(m.round,g.after) ?? -1));
        g.played.add(m.round+"\n"+k);
      }
    }
    for(const events of groups.values())for(const g of events.values())for(const s of g.slots.values()) {
      // 同じ選手が複数の回戦に登場しても、出場枠の各人を一度だけ数える。
      s.count=Number(!s.first)+Number(g.paired && !s.partner);
      if(s.count && !s.absent){g.missing++;g.people+=s.count;}
    }
    for(const c of sql.prepare("SELECT tournament_id,event,candidate_no,round,slot_a,slot_b,source FROM historical_review_candidates").iterate())
      groups.get(c.tournament_id).get(c.event).candidates.push(c);
    for(const events of groups.values())for(const g of events.values()) {
      if(!g.candidates.length)continue;
      const pair=c=>pairKey(c.round,g.slots.get(c.slot_a)?.key,g.slots.get(c.slot_b)?.key);
      const reached=new Map([...g.slots].flatMap(([slot,s])=>g.reached.has(s.key)?[[slot,g.reached.get(s.key)]]:[]));
      const decide=advancementOf(g.candidates,{rank:round=>rankOf(round,g.after),reached,voided:c=>g.voided.has(pair(c)),
        played:(round,slot)=>g.played.has(round+"\n"+g.slots.get(slot)?.key)});
      for(const c of g.candidates) {
        const a=g.slots.get(c.slot_a),b=g.slots.get(c.slot_b);
        if(!a || !b || g.registered.has(pair(c)))continue;
        const settled=!!decide(c,[c.slot_a,c.slot_b].filter(slot=>g.slots.get(slot).absent)).slot;
        if(!a.count && !b.count) {g.ready++;g.registrable+=Number(settled);}
        else {g.blocked++;g.decided+=Number(settled);}
      }
    }
    const items=[];
    for(const t of sql.prepare("SELECT id,name,date FROM tournaments ORDER BY date DESC,name,id").iterate()) {
      const events=[];
      for(const {event,saved,blocked,ready,decided,registrable,people,missing,merged} of groups.get(t.id)?.values() || []) {
        if(saved || blocked || ready || missing)events.push({event,saved,blocked,ready,decided,registrable,people,missing,merged});
      }
      if(events.length)items.push({...t,events:events.sort((a,b)=>a.event.localeCompare(b.event,"ja",{numeric:true}))});
    }
    return {items};
  }

  // 出場枠の人について、登録済みの試合に入っている選手ID（未照合なら null）の一覧を返す。
  function savedIdentities() {
    const saved=new Map();
    for(const m of sql.prepare(`SELECT tournament_id,event,winner_name,loser_name,winner_team,loser_team,winner_id,loser_id,
      historical_winner_partner_name,historical_loser_partner_name,historical_winner_partner_id,historical_loser_partner_id
      FROM matches WHERE status='completed' AND event<>''`).iterate())for(const side of sides) {
      const k=JSON.stringify([m.tournament_id,m.event,matchKey(m,side)]);
      if(!saved.has(k))saved.set(k,[]);
      saved.get(k).push([m[side+"_id"],m[`historical_${side}_partner_id`]]);
    }
    return (s,index)=>(saved.get(JSON.stringify([s.tournament_id,s.event,slotKey(s)])) || []).map(ids=>ids[index] || null);
  }
  const ledgerPeople=()=>({
    slots:sql.prepare(`SELECT tournament_id,event,slot,name,team,partner_name,partner_team,player_id,partner_player_id,
      verified_team,verified_partner_team,disposition FROM historical_review_slots ORDER BY tournament_id,event,slot`).all(),
    tournaments:sql.prepare("SELECT id,name,date,public_view_enabled FROM tournaments").all(),
    players:sql.prepare("SELECT id,player_no,name,team,gender,name_aliases,merged_into FROM players").all(),
    savedIds:savedIdentities(),
  });

  // 全大会の未照合の枠から、選手DBの本人と決められる人を集める。決められない枠は理由ごとの数だけを返す。
  function peoplePlan() {
    const found=planPeople({...ledgerPeople(),records:sql.prepare(evidenceSql()).all()});
    const links=found.links.map(({tid,event,slot,index,name,raw,before,id,number,player,current,cup,evidence,step})=>
      ({tid,title:cup.name,day:cup.day,event,slot,index,name,team:raw,before,id,number,player,current,evidence,step}));
    const held={};
    for(const {reason} of found.held)held[reason]=(held[reason] || 0)+1;
    const token=crypto.createHash("sha256").update(JSON.stringify(links.map(l=>[l.tid,l.event,l.slot,l.index,l.name,l.before,l.id,l.step]))).digest("hex");
    return {links,held,token};
  }

  // 運営が確かめた一覧の人を、今の台帳の出場枠に当てる。選手IDの発行と保存は呼び出し側で行う。
  function listedPeople(people,nameError) {
    const found=planPeopleList({...ledgerPeople(),people,nameError});
    return {...found,token:crypto.createHash("sha256").update(JSON.stringify(found.people)).digest("hex")};
  }

  function linkPeople(links,actor,recordOp) {
    const changed=new Error("照合できる人が変わりました。もう一度確認してください");
    try {
      return sql.transaction(()=>{
        const cups=new Map();
        for(const l of links)cups.set(l.tid,[...(cups.get(l.tid) || []),l]);
        for(const [tid,people] of cups) {
          const before=sql.prepare("SELECT * FROM historical_review_slots WHERE tournament_id=?").all(tid), rows=new Map();
          for(const s of before)rows.set(s.event+"\n"+s.slot,{...s});
          const linked=new Set();
          for(const l of people) {
            const s=rows.get(l.event+"\n"+l.slot), field=(l.index?"partner_":"")+"player_id";
            if(!s || s.disposition==="absent" || s[l.index?"partner_name":"name"]!==l.name || s[field]!==l.before || !active(l.id))throw changed;
            s[field]=l.id;linked.add(l.event+"\n"+l.slot);
          }
          const used=new Set();
          for(const s of rows.values())if(s.disposition!=="absent")for(const id of [s.player_id,s.partner_player_id].filter(Boolean)) {
            const k=s.event+"\n"+id;
            if(used.has(k) && people.some(l=>l.event===s.event && l.id===id))throw changed;
            used.add(k);
          }
          const slots=before.filter(s=>linked.has(s.event+"\n"+s.slot));
          for(const s of slots) {
            const next=rows.get(s.event+"\n"+s.slot);
            updateSlotIdentity(s,next.player_id,next.partner_player_id,s.evidence,actor,{first:s.verified_team,partner:s.verified_partner_team});
          }
          if(recordOp)recordOp(tid,"historical_identity_bulk","過去大会の選手IDをまとめて照合",[],{matches:[],historicalSlots:slots});
        }
        return {people:new Set(links.map(l=>l.id)).size,slots:links.length,tournaments:cups.size};
      }).immediate();
    } catch(err) {
      if(err===changed)return error(changed.message);
      throw err;
    }
  }

  // 全大会の集計で他の申込や検索を待たせない。実行中の追加要求は次の読取にまとめ、
  // IDを保存した直後の再表示には、保存前に始まった集計を使い回さない。
  const views={identityOverview,peoplePlan}, queuedReads=new Map();
  let activeRead=Promise.resolve();
  function readAside(view) {
    if(sql.memory) return Promise.resolve(views[view]());
    if(!queuedReads.has(view)) {
      const read=activeRead.then(()=>{
        queuedReads.delete(view);
        return new Promise((resolve,reject)=>{
          const {Worker}=require("node:worker_threads");
          const worker=new Worker(require.resolve("./lib/historical-overview-worker"),{workerData:{file:sql.name,view}});
          const noResult=()=>reject(new Error("集計結果を受信できませんでした"));
          worker.once("message",data=>{worker.off("exit",noResult);resolve(data);});
          worker.once("error",reject);
          worker.once("exit",noResult);
        });
      });
      queuedReads.set(view,read);
      activeRead=read.catch(()=>{});
    }
    return queuedReads.get(view);
  }
  const readIdentityOverview=()=>readAside("identityOverview"), readPeoplePlan=()=>readAside("peoplePlan");

  function overview(tid) {
    const t = tournament.get(tid);
    if (!t) return error("大会が見つかりません");
    const events = sql.prepare(`SELECT event FROM historical_review_slots WHERE tournament_id=?
      UNION SELECT event FROM matches WHERE tournament_id=? AND event<>'' AND
        ((status='completed' AND result_source IN ('historical_pdf','historical_manual'))
          OR (status='void' AND (review_state='recheck' OR (review_state='resolved' AND
            CASE WHEN json_valid(review_note) THEN json_extract(review_note,'$.bracket_outcome') END IN ('both_withdrew','unopposed'))))) ORDER BY event`).all(tid,tid);
    const view=historicalRoundView(sql,tid);
    return { tournament: t, events: events.map(row => row.event),
      event_labels:Object.fromEntries(events.map(row=>[row.event,view.eventInfo(row.event).label])) };
  }

  // 種目ごとの画面データを組み立てる。確定済み結果と、未登録・訂正待ちの対戦を分けて返す。
  function getLedger(tid, event) {
    const t = tournament.get(tid);
    if (!t) return error("大会が見つかりません");
    if (!event || event.length > 100) return error("種目を指定してください");
    const slots = slotsFor.all(tid, event);
    const allMatches = matchesFor.all(tid, event);
    const display = identityDisplay();
    const view=historicalRoundView(sql,tid);
    const after=seedAfter(tid,event);
    const presentation={event_label:view.eventInfo(event).label,super_seed_after:after,round_options:roundChoices(view,tid,event,slots.length),
      round_labels:Object.fromEntries([...new Set([...ROUNDS.keys(),...allMatches.map(m=>m.round)])]
        .map(round=>[round,view.roundLabel(event,round)]))};
    const fullMatch = sql.prepare("SELECT * FROM matches WHERE id=?");
    const withIdentity = m=>{
      const editable=canEdit(m), bulk=!editable && bulkEligible(m) && !!bulkMatchPeople(fullMatch.get(m.id),slots);
      const identity_editable=historic(m) && !!editable;
      return {...m,...display.match(m,t.date,tid),identity_pending:missingIdentity(m),identity_editable,
        identity_bulk:bulk,identity_direct:m.status==="completed" && (identity_editable || bulk && hasDoublesEntrants(m))};
    };
    const matches = allMatches.filter(m => m.status === "completed").map(withIdentity);
    const recheck = allMatches.filter(m=>m.status==="void" && m.review_state==="recheck").map(m=>({
      ...withIdentity(m), bracket_reentry:bracketReentry(fullMatch.get(m.id)),
    }));
    const bracket_records=allMatches.flatMap(m=>{
      const confirmed=bracketReviewNote(m);
      return confirmed ? [{id:m.id,round:m.round,match_no:m.match_no,player1_name:m.player1_name,player2_name:m.player2_name,
        player1_team:m.player1_team,player2_team:m.player2_team,
        bracket_outcome:confirmed.bracket_outcome,advancing:confirmed.advancing}] : [];
    });
    const identityMatches=matches.filter(m=>m.identity_pending).length;
    if (!slots.length) {
      const archived = matches.filter(m=>["historical_pdf","historical_manual"].includes(m.result_source));
      if (!archived.length && !recheck.length && !bracket_records.length) return error("この種目の出場枠台帳は未登録です");
      return {tournament:t,event,...presentation,has_roster:false,slots:[],matches:archived,pending:[],candidates:[],voided:[],recheck,bracket_records,issues:[],
        summary:{entrants:0,matches:archived.length,losses:0,absent:0,pending:0,identity_slots:0,identity_matches:identityMatches,champion:null,complete:false}};
    }
    const roster = new Map(slots.map(s => [slotKey(s), s]));
    const losses = new Map();
    const wins = new Map();
    const lastRound = new Map();
    const played = new Set();
    const issues = [];
    for (const m of matches) {
      const loser = roster.get(matchKey(m, "loser"));
      if (!loser) { issues.push(`試合 ${m.id}: 敗者が出場枠台帳にありません`); continue; }
      if (losses.has(loser.slot)) issues.push(`枠${loser.slot}: 敗戦が重複しています`);
      losses.set(loser.slot, m.id);
      const winner = roster.get(matchKey(m, "winner"));
      if (!winner) issues.push(`試合 ${m.id}: 勝者が出場枠台帳にありません`);
      else wins.set(winner.slot, (wins.get(winner.slot) || 0) + 1);
      for (const s of [winner,loser]) {
        if (!s) continue;
        lastRound.set(s.slot, Math.max(lastRound.get(s.slot) ?? -1, roundRank(m,after)));
        played.add(m.round+":"+s.slot);
      }
    }
    const finals = matches.filter(m => m.round === "決勝");
    const champion = finals.length === 1 ? roster.get(matchKey(finals[0], "winner"))?.slot : null;
    if (finals.length > 1 || (finals.length === 1 && !champion)) issues.push("決勝の勝者を一意に確認できません");
    const pairedEvent=isDoubles({event}) || slots.some(s=>s.partner_name);
    const reviewedSlots = slots.map(s => ({ ...s, identity_revision:slotRevision(s),
      number:active(s.player_id)?playerNumber.get(s.player_id)?.player_no || "":"",
      partner_number:active(s.partner_player_id)?playerNumber.get(s.partner_player_id)?.player_no || "":"",
      ...display.slot(s,t.date),
      wins: wins.get(s.slot) || 0,
      identity_missing: Number(!active(s.player_id)) + Number(pairedEvent && (!s.partner_name || !active(s.partner_player_id))),
      identity_merged: [s.player_id,s.partner_name && s.partner_player_id].some(id=>id && !active(id) && player.get(id)?.merged_into),
      result: losses.has(s.slot) ? "敗戦確認済" : s.slot === champion ? "優勝" : s.disposition === "absent" ? "欠場・取消" : "要確認",
      match_id: losses.get(s.slot) || null,
    }));
    for(const s of reviewedSlots)s.identity_pending=s.identity_missing>0;
    const pending = reviewedSlots.filter(s => s.result === "要確認");
    const identitySlots = reviewedSlots.filter(s=>s.identity_pending && s.result!=="欠場・取消").length;
    const bySlot = new Map(slots.map(s => [s.slot, slotKey(s)]));
    const registered = new Set(matches.concat(recheck).map(m => pairKey(m.round,matchKey(m,"winner"),matchKey(m,"loser"))));
    for(const m of allMatches)if(bracketReviewNote(m))registered.add(pairKey(m.round,key(m.player1_name,m.player1_team),key(m.player2_name,m.player2_team)));
    const withSlot = matches.map(m=>({...m,
      winner_slot:roster.get(matchKey(m,"winner"))?.slot ?? null,
      loser_slot:roster.get(matchKey(m,"loser"))?.slot ?? null}));
    const rawCandidates = sql.prepare(`SELECT candidate_no,round,slot_a,slot_b,source FROM historical_review_candidates
      WHERE tournament_id=? AND event=? ORDER BY candidate_no`).all(tid,event);
    const absentSlots = new Set(slots.filter(s=>s.disposition==="absent").map(s=>s.slot));
    const voided = new Set(allMatches.filter(m=>m.status==="void" && m.review_state==="void")
      .map(m=>pairKey(m.round,matchKey(m,"winner"),matchKey(m,"loser"))));
    const decide = advancementOf(rawCandidates,{rank:round=>rankOf(round,after),reached:lastRound,
      voided:c=>voided.has(pairKey(c.round,bySlot.get(c.slot_a),bySlot.get(c.slot_b))),
      played:(round,slot)=>played.has(round+":"+slot)});
    const candidates = rawCandidates.filter(c => !registered.has(pairKey(c.round,bySlot.get(c.slot_a),bySlot.get(c.slot_b))))
      .map(c=>{
        const evidence=resultEvidence(c.source);
        const pair=[c.slot_a,c.slot_b], declared=statedWinnerSlots(evidence,true);
        const sourceWinner = declared.length===1 && pair.includes(declared[0]) &&
          (!WITHDRAWAL_MARK.test(evidence) || UNCERTAIN_RESULT.test(evidence)) &&
          !/組[み]?合[わ]?せ表のみ|推定|不明|未判読|矛盾/u.test(evidence) ? declared[0] : null;
        const advanced = pair.filter(slot=>lastRound.get(slot)>rankOf(c.round,after));
        const original = sourceWinner || (advanced.length===1?advanced[0]:null);
        const confirmed = original && advanced.length < 2 && (!advanced.length || advanced[0]===original) && priorResult(evidence,original);
        const absent=pair.filter(slot=>absentSlots.has(slot));
        const walkover=withdrawalHint(evidence,pair,declared,advanced,absent);
        const uncertainKind=/(?:試合(?:の)?(?:実施|種別)|通常(?:の試合|試合|勝))/u.test(evidence) && UNCERTAIN_RESULT.test(evidence);
        const kindPending=!walkover.winner && (walkover.note || WITHDRAWAL_MARK.test(evidence) || uncertainKind || absent.length>0);
        const confirmedWinner=confirmed && !kindPending && !walkover.winner ? original : null;
        const games=confirmed?.sets;
        // 勝者枠の記載と進出が矛盾せず、その枠に確かなゲーム数がある場合だけ返す。
        const sourceGames=confirmedWinner && games && validGameScore(...games) &&
          declared.every(slot=>slot===confirmedWinner) && !UNCERTAIN_RESULT.test(evidence) ? games : null;
        const decided=decide(c,absent);
        return {...c, decided_winner_slot:decided.slot,decided_kind:decided.kind,decided_basis:decided.basis,decided_hold:decided.hold,
          advanced_slots:advanced,source_winner_slot:sourceWinner,
          confirmed_winner_slot:confirmedWinner,source_games:sourceGames,source_games_winner_slot:sourceGames ? confirmedWinner : null,
          walkover_note:walkover.note,walkover_winner_slot:walkover.winner,result_kind_pending:kindPending};
      });
    return {
      tournament: t, event, ...presentation, has_roster:true, slots: reviewedSlots, matches:withSlot, pending, candidates,
      voided: allMatches.filter(m => m.status === "void"), recheck, bracket_records, issues,
      summary: { entrants: slots.length, matches: matches.length, losses: losses.size,
        absent: reviewedSlots.filter(s => s.result === "欠場・取消").length,
        pending: pending.length, identity_slots:identitySlots, identity_matches:identityMatches, champion: champion || null,
        complete: !pending.length && !issues.length && !candidates.length && !recheck.length && !identitySlots && !identityMatches && !!champion },
    };
  }

  // 取込原本の出場枠と対戦候補を保存する。勝者の確定は、後続の原本確認・結果入力で行う。
  function seedRoster(tid, event, roster, candidates = [], superSeedAfter = 3) {
    if (!Number.isInteger(superSeedAfter) || superSeedAfter<1 || superSeedAfter>5)
      return error("スーパーシード戦の直前の回戦を1〜5で指定してください");
    if (!tournament.get(tid)) return error("大会が見つかりません");
    if (!event || event.length > 100 || !Array.isArray(roster) || roster.length < 2 || roster.length > 1024) return error("出場枠が不正です");
    if (slotsFor.all(tid, event).length) return error("出場枠台帳は登録済みです");
    const usedSlots = new Set(), usedNames = new Set();
    for (const item of roster) {
      if (!item || typeof item !== "object") return error("出場枠の値が不正です");
      if (!Number.isSafeInteger(item.slot) || item.slot < 1 || item.slot > 2048 ||
        typeof item.name !== "string" || !item.name.trim() || item.name.length > 80 ||
        typeof item.team !== "string" || item.team.length > 100) return error("出場枠の値が不正です");
      if ((item.partner_name != null && (typeof item.partner_name !== "string" || item.partner_name.length > 80)) ||
          (item.partner_team != null && (typeof item.partner_team !== "string" || item.partner_team.length > 100))) return error("ペアの値が不正です");
      const pk = slotKey({name:item.name.trim(), team:item.team.trim(), partner_name:item.partner_name?.trim(), partner_team:item.partner_team?.trim()});
      if (usedSlots.has(item.slot) || usedNames.has(pk)) return error("枠番号または氏名・所属が重複しています");
      usedSlots.add(item.slot); usedNames.add(pk);
      if ((item.player_id && !active(item.player_id)) || (item.partner_player_id && (!active(item.partner_player_id) ||
          !item.partner_name?.trim() || item.partner_player_id === item.player_id))) return error("選手IDを確認してください");
    }
    if (!Array.isArray(candidates) || candidates.length > 2048) return error("要確認試合の件数が不正です");
    const view=historicalRoundView(sql,tid);
    const info=view.eventInfo(event);
    const blockMembership=new Map();
    if (info.shared && info.offset) {
      for (const row of sql.prepare(`SELECT event,name,team,partner_name,partner_team FROM historical_review_slots
        WHERE tournament_id=?`).all(tid)) {
        const block=view.eventInfo(row.event);
        if (block.base!==info.base || !block.block) continue;
        const key=identityKey(slotKey(row));
        const memberships=blockMembership.get(key) || new Set();
        memberships.add(block.block);
        blockMembership.set(key,memberships);
      }
    }
    const rosterBySlot=new Map(roster.map(row=>[row.slot,row]));
    const staged=[];
    const pairs = new Set();
    for (const c of candidates) {
      if (!c || !usedSlots.has(c.slot_a) || !usedSlots.has(c.slot_b) || c.slot_a === c.slot_b ||
          typeof c.source !== "string" || !c.source.trim() || c.source.length > 400) return error("要確認試合の回戦・出場枠・出典を確認してください");
      // 原本の出場枠で所属ブロックを特定できる場合、回戦名も組み合わせから確認する。
      const round=info.shared ? view.roundLabel(event,c.round) : c.round;
      if (!ROUNDS.has(round)) return error("要確認試合の回戦・出場枠・出典を確認してください");
      if (info.shared && info.offset && !["準決勝","決勝"].includes(round)) return error("ブロック代表の回戦は準決勝または決勝を指定してください");
      const memberships=[c.slot_a,c.slot_b].map(slot=>blockMembership.get(identityKey(slotKey(rosterBySlot.get(slot)))));
      if (memberships.every(blocks=>blocks?.size===1)) {
        const [a,b]=memberships.map(blocks=>[...blocks][0]).sort();
        const expected=info.offset===2 && ["AB","CD"].includes(a+b) ? "準決勝" : "決勝";
        if (a===b || round!==expected) return error("ブロック代表の組み合わせと回戦が一致しません。原本の勝ち上がりを確認してください");
      } else if (info.shared && info.offset===1 && round!=="決勝") {
        return error("A・Bのブロック代表同士の対戦は決勝です");
      }
      staged.push({...c,round});
      const pair = [c.slot_a,c.slot_b].sort().join("/");
      if (pairs.has(pair)) return error("要確認試合の対戦が重複しています");
      pairs.add(pair);
    }
    const insert = sql.prepare(`INSERT INTO historical_review_slots(tournament_id,event,slot,name,team,player_id,partner_name,partner_team,partner_player_id)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    sql.transaction(() => {
      sql.prepare("INSERT OR REPLACE INTO historical_round_settings(tournament_id,event,super_seed_after) VALUES(?,?,?)")
        .run(tid,event,superSeedAfter);
      for (const item of roster) insert.run(tid,event,item.slot,item.name.trim(),item.team.trim(),item.player_id || null,
        item.partner_name?.trim() || "", item.partner_team?.trim() || "", item.partner_player_id || null);
      const queue = sql.prepare(`INSERT INTO historical_review_candidates
        (tournament_id,event,candidate_no,round,slot_a,slot_b,source) VALUES(?,?,?,?,?,?,?)`);
      staged.forEach((c,i) => queue.run(tid,event,i+1,c.round,c.slot_a,c.slot_b,c.source.trim()));
      registerStages(tid,event);
    })();
    return getLedger(tid,event);
  }

  function getIdentitySlot(tid,event,number) {
    const slot=slotsFor.all(tid,event).find(s=>s.slot===Number(number));
    if (!slot) return null;
    return {...slot, number:active(slot.player_id)?playerNumber.get(slot.player_id)?.player_no || "":"",
      partner_number:active(slot.partner_player_id)?playerNumber.get(slot.partner_player_id)?.player_no || "":""};
  }

  function updateSlotIdentity(slot,first,partner,evidence,actor,verifiedTeams={}) {
    sql.prepare(`UPDATE historical_review_slots SET player_id=@first,partner_player_id=@partner,evidence=@evidence,
      verified_team=COALESCE(@team,CASE WHEN player_id IS @first THEN verified_team ELSE '' END),
      verified_partner_team=COALESCE(@partnerTeam,CASE WHEN partner_player_id IS @partner THEN verified_partner_team ELSE '' END),
      review_by=@actor,reviewed_at=datetime('now')
      WHERE tournament_id=@tid AND event=@event AND slot=@slot`).run({first,partner,evidence,actor,
        team:verifiedTeams.first ?? null,partnerTeam:verifiedTeams.partner ?? null,tid:slot.tournament_id,event:slot.event,slot:slot.slot});
  }

  function setIdentity(tid, event, data, actor, verifiedTeams) {
    return sql.transaction(() => {
      const slot = getIdentitySlot(tid,event,data.slot);
      if (!slot) return error("枠番号が見つかりません");
      if (data.expected_slot!==undefined && data.expected_slot!==slotRevision(slot))
        return error("出場枠の選手が変わりました。ページを再読み込みして、原本と照合してください");
      const first = /^\d{6}$/.test(data.number) ? byNumber.get(data.number) : null;
      const partner = /^\d{6}$/.test(data.partner_number) ? byNumber.get(data.partner_number) : null;
      if (!first || (slot.partner_name ? !partner || partner.id === first.id : !!data.partner_number)) return error("出場枠の選手番号を確認してください");
      const ids = [first.id,partner?.id].filter(Boolean);
      const replacing=[slot.player_id,slot.partner_player_id].some((id,i)=>id && id!==ids[i]);
      if (replacing && data.replace_identity!==true) return error("登録済みの選手IDは別人に変更できません。照合済みのIDを訂正を選択してください");
      if (replacing && slotsFor.all(tid,event).filter(s=>slotKey(s)===slotKey(slot)).length>1)
        return error("同じ氏名・所属の出場枠が複数あります。登録済み試合から1試合ずつIDを訂正してください");
      const changes = [];
      for (const m of matchesFor.all(tid,event).filter(m=>m.status==="completed")) {
        for (const [side,other] of [["winner","loser"],["loser","winner"]]) {
          if (!sideMatchesSlot(m,side,slot)) continue;
          const own = side+"_id", pair = "historical_"+side+"_partner_id";
          const existing = [m[own],m[pair],slot.player_id,slot.partner_player_id];
          if (existing.some((id,i)=>id && id!==(i%2 ? partner?.id : first.id) &&
              !(data.replace_identity===true && id===(i%2 ? slot.partner_player_id : slot.player_id)))) {
            return error("登録済みの選手IDは別人に変更できません");
          }
          if ([m[other+"_id"],m["historical_"+other+"_partner_id"]].some(id=>ids.includes(id))) {
            return error("同じ試合の相手側に紐づく選手は選べません");
          }
          if (m[own]===first.id && (!partner || m[pair]===partner.id)) continue;
          const raw=reviewMatch.get(m.id,tid,event);
          if (!canEdit(raw)) return error(`${m.round}に運営用の試合が含まれています。結果の管理画面で選手を確認してください`);
          if (isDoubles(raw) && !partner) return error(`${m.round}の相方を確認できません。「ID未照合」から該当試合を開き、原本と照合してください`);
          const people=sides.map(s=>s===side?{name:slot.name,id:slot.player_id || first.id}:ownRole(raw,s));
          const winnerIndex=matchPositions(raw,...people);
          if (winnerIndex===null) {
            return error(`${m.round}の対戦位置とIDが一致しません。「ID未照合」から該当試合を開き、原本と照合してください`);
          }
          const position=winnerIndex===-1 ? null : side==="winner" ? winnerIndex : 1-winnerIndex;
          changes.push([m.id,own,pair,position,raw]);
        }
      }
      // 新規選手の仮IDは確認時にロールバックするため、発番前に確定した氏名と所属で照合する。
      const confirmedPerson=(p,creating)=>p && creating===true ? [p.name,p.team] : p;
      const identity_token=crypto.createHash("sha256").update(JSON.stringify([slot,
        confirmedPerson(first,data.create_first),confirmedPerson(partner,data.create_partner),verifiedTeams,changes])).digest("hex");
      if (data.preview === true) {
        const current = p=>p && {name:p.name,team:currentPersonTeam(p)};
        return { first:current(first), partner:current(partner), matches:changes.length,
          replacing, before:{first:slot.number ? byNumber.get(slot.number) : null,
            partner:slot.partner_number ? byNumber.get(slot.partner_number) : null}, identity_token };
      }
      if ((replacing || data.expected_slot!==undefined || data.identity_token!==undefined) &&
          (data.identity_token!==identity_token || data.attested!==true))
        return error("照合内容が変わりました。変更前後の選手と対象試合をもう一度確認してください");
      const evidence = String(data.evidence || "").trim().slice(0,400) || slot.evidence;
      updateSlotIdentity(slot,first.id,partner?.id || null,evidence,actor,verifiedTeams);
      for (const [id,own,pair,position] of changes) {
        sql.prepare(`UPDATE matches SET ${own}=?,${pair}=?${position===null?"":`,player${position+1}_id=?`} WHERE id=?`)
          .run(first.id,partner?.id || null,...(position===null?[]:[first.id]),id);
      }
      return getLedger(tid,event);
    }).immediate();
  }

  function setDisposition(tid, event, slotNumber, data, actor) {
    const ledger = getLedger(tid,event);
    if (ledger.error) return ledger;
    const slot = ledger.slots.find(s => s.slot === slotNumber);
    if (!slot) return error("枠番号が見つかりません");
    if (slot.result === "敗戦確認済" || slot.result === "優勝") return error("結果が確定した枠は変更できません");
    const absent = data.disposition === "absent";
    if (absent && slot.wins) return error("勝利記録がある枠は欠場・取消にできません");
    if (!absent && data.disposition !== "") return error("判定が不正です");
    const evidence = String(data.evidence || "").trim().slice(0, 400);
    if (absent && !evidence) return error("欠場・取消の根拠を入力してください");
    sql.prepare(`UPDATE historical_review_slots SET disposition=?,evidence=?,review_by=?,
      reviewed_at=datetime('now') WHERE tournament_id=? AND event=? AND slot=?`).run(
      data.disposition, absent ? evidence : "", actor, tid,event,slotNumber);
    return getLedger(tid,event);
  }

  function checkMatch(ledger, winner, loser, round, kind = "played") {
    if (!winner || !loser) return "出場枠が見つかりません";
    const order=rankOf(round,ledger.super_seed_after), w=slotKey(winner), l=slotKey(loser);
    const matches=ledger.matches.map(m=>({round:roundRank(m,ledger.super_seed_after),w:matchKey(m,"winner"),l:matchKey(m,"loser")}));
    if (matches.some(m=>m.round>order && (m.w===l || m.l===l))) return "敗者に選んだ選手は後の回戦に進出済みです。勝者と対戦相手を確認してください";
    const withdrawn=kind==="walkover" && loser.result==="欠場・取消";
    if ((!withdrawn && loser.result !== "要確認") || matches.some(m=>m.l===l)) return "敗者は登録済み・欠場・優勝のいずれかです";
    if (winner.result === "欠場・取消") return "欠場・取消の選手を勝者にできません";
    if (matches.some(m=>m.round === order && (m.w===w || m.l===w || m.w===l))) return "同じ回戦で別の試合が登録済みです";
    if (round === "決勝" && matches.some(m=>m.round === order)) return "決勝はすでに登録済みです";
    const isPair=isDoubles({event:ledger.event}) || !!(winner.partner_name || loser.partner_name);
    const ids=[winner.player_id,winner.partner_player_id,loser.player_id,loser.partner_player_id];
    if (isPair && (!winner.partner_name || !loser.partner_name || !ids.every(active) || new Set(ids).size !== 4)) {
      return "両ペア4人を別々の選手IDに照合してください";
    }
    if (!isPair && (!active(winner.player_id) || !active(loser.player_id) || winner.player_id === loser.player_id)) {
      return "両選手を別々の選手IDに照合してください";
    }
    if (matches.some(m=>(m.w===w && m.l===l) || (m.w===l && m.l===w))) return "同じ対戦が登録済みです";
    if (matches.some(m=>m.l===w && m.round <= order)) return "勝者が前の回戦で敗退しています";
    if (matches.some(m=>m.w===l && m.round >= order)) return "敗者が後の回戦で勝利しています";
    return "";
  }

  // 確定した後半の結果を手掛かりに前の回戦を照合する。相手や原本の勝敗が確かめられる試合だけを候補に積む。
  function advancementPlan(ledger, anchor) {
    if (anchor.kind !== "played") return [];
    const order=rankOf(anchor.round,ledger.super_seed_after);
    const slots=new Map(ledger.slots.map(s=>[s.slot,s]));
    const affected=new Set([anchor.winner.slot,anchor.loser.slot]);
    const voided=new Set(ledger.voided.map(m=>pairKey(m.round,matchKey(m,"winner"),matchKey(m,"loser"))));
    const projected={...ledger,matches:[...ledger.matches,projectedMatch(anchor)]};
    const pending=[...ledger.candidates].sort((a,b)=>rankOf(b.round,ledger.super_seed_after)-rankOf(a.round,ledger.super_seed_after)||a.candidate_no-b.candidate_no);
    const roundSlots=new Map();
    for(const c of pending)for(const slot of [c.slot_a,c.slot_b]){
      const k=`${c.round}:${slot}`;
      roundSlots.set(k,(roundSlots.get(k)||0)+1);
    }
    const planned=[];
    for (const c of pending) {
      if (rankOf(c.round,ledger.super_seed_after)>=order || affected.has(c.slot_a)===affected.has(c.slot_b)) continue;
      const winner=slots.get(affected.has(c.slot_a)?c.slot_a:c.slot_b);
      const loser=slots.get(winner?.slot===c.slot_a?c.slot_b:c.slot_a);
      if (!winner || !loser || voided.has(pairKey(c.round,slotKey(winner),slotKey(loser)))) continue;
      if ([c.slot_a,c.slot_b].some(s=>roundSlots.get(`${c.round}:${s}`)!==1)) continue;
      const result=priorResult(c.source,winner.slot);
      if (!result || checkMatch(projected,winner,loser,c.round)) continue;
      // 後の未確定対戦に敗者が載る原本では、その場で敗者と断定しない。
      if (pending.some(r=>rankOf(r.round,ledger.super_seed_after)>rankOf(c.round,ledger.super_seed_after) && [r.slot_a,r.slot_b].includes(loser.slot))) continue;
      const spec={round:c.round,winner,loser,kind:"played",winnerSets:result.sets?.[0] ?? null,loserSets:result.sets?.[1] ?? null,
        evidence:`勝ち上がり確認（${anchor.round}）: ${c.source}`.slice(0,400),candidate:c.candidate_no};
      planned.push(spec);
      projected.matches.push(projectedMatch(spec));
    }
    return planned;
  }

  function projectedMatch({round,winner,loser}) {
    return {round,winner_name:winner.name,loser_name:loser.name,
      winner_team:pairTeam(winner),loser_team:pairTeam(loser),
      historical_winner_partner_name:winner.partner_name,historical_loser_partner_name:loser.partner_name};
  }

  function writeMatch(tid,event,ledger,spec,actor,anchorId=null) {
    const {round,winner,loser,kind,winnerSets,loserSets,evidence}=spec;
    const matchNo = sql.prepare("SELECT COALESCE(MAX(match_no),0)+1 no FROM matches WHERE tournament_id=? AND event=?").get(tid,event).no;
    const id = crypto.randomUUID();
    sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,match_no,winner_id,loser_id,
      winner_name,loser_name,winner_team,loser_team,player1_id,player2_id,player1_name,player2_name,
      player1_team,player2_team,played_at,note,status,is_walkover,referee_required,result_source,
      review_state,review_note,review_by,public_player_history,winner_sets,loser_sets,
      historical_winner_partner_id,historical_loser_partner_id,historical_winner_partner_name,historical_loser_partner_name,historical_advancement_from)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,tid,event,round,rankOf(round,ledger.super_seed_after),matchNo,winner.player_id,loser.player_id,
      winner.name,loser.name,pairTeam(winner),pairTeam(loser),winner.player_id,loser.player_id,
      winner.name,loser.name,pairTeam(winner),pairTeam(loser),ledger.tournament.date,
      `運営確認: ${evidence}`,"completed",kind === "walkover" ? 1 : 0,0,
      "historical_manual","confirmed",evidence,actor,0,winnerSets || 0,loserSets || 0,
      winner.partner_player_id,loser.partner_player_id,winner.partner_name,loser.partner_name,anchorId);
    return id;
  }

  function addMatch(tid, event, data, actor) {
    const winnerSlot = Number(data.winner_slot), loserSlot = Number(data.loser_slot);
    const round = String(data.round || "").trim();
    const kind = String(data.kind || "");
    const evidence = String(data.evidence || "").trim().slice(0,400);
    const bracketLine = data.bracket_line === true;
    if (!Number.isSafeInteger(winnerSlot) || !Number.isSafeInteger(loserSlot) || winnerSlot === loserSlot ||
      !ROUNDS.has(round) || !["played","walkover"].includes(kind) || (!evidence && !bracketLine)) return error("対戦・回戦・根拠を確認してください");
    if (bracketLine && kind!=="played") return error("不戦勝は不戦の根拠を記録してください");
    let winnerSets = null, loserSets = null;
    const hasWinnerSets = data.winner_sets !== "" && data.winner_sets != null;
    const hasLoserSets = data.loser_sets !== "" && data.loser_sets != null;
    if (hasWinnerSets !== hasLoserSets) return error("セット数は両方入力するか、両方空欄にしてください");
    if (hasWinnerSets) {
      winnerSets = Number(data.winner_sets); loserSets = Number(data.loser_sets);
      if (!Number.isSafeInteger(winnerSets) || !Number.isSafeInteger(loserSets) || winnerSets <= loserSets || loserSets < 0 || kind === "walkover") {
        return error("セット数は両方空欄、または勝者が多い整数で入力してください。不戦勝にセット数は付けられません");
      }
    }
    return sql.transaction(() => {
      const ledger = getLedger(tid,event);
      if (ledger.error) return ledger;
      if (!ledger.has_roster) return error("先にこの種目の出場枠を登録してください");
      if (ledger.issues.length) return error("台帳に矛盾があります。追加前に確認してください");
      const candidate = data.candidate_no == null ? null : ledger.candidates.find(c=>c.candidate_no===data.candidate_no);
      if (data.candidate_no != null && (!candidate || candidate.round!==round || ![candidate.slot_a,candidate.slot_b].includes(winnerSlot))) {
        return error("確認待ちの対戦が変わりました。一覧を開き直してください");
      }
      const winner = ledger.slots.find(s => s.slot === winnerSlot);
      const loser = ledger.slots.find(s => s.slot === loserSlot);
      if (kind==="walkover" && candidate?.walkover_winner_slot!==winnerSlot && !supportsWalkover(evidence,winnerSlot,loserSlot)) {
        return error("原本の棄権・不戦勝の記載を確認根拠に入力してください");
      }
      if (kind==="played" && candidate?.result_kind_pending && (bracketLine || UNCERTAIN_RESULT.test(evidence))) {
        return error("通常試合と確認できる原本の根拠を入力してください");
      }
      const problem=checkMatch(ledger,winner,loser,round,kind);
      if (problem) return error(problem);
      const corrected = candidate && ![candidate.slot_a,candidate.slot_b].includes(loserSlot);
      if (corrected && ledger.candidates.some(c=>c.candidate_no!==candidate.candidate_no &&
        pairKey(c.round,c.slot_a,c.slot_b)===pairKey(round,winnerSlot,loserSlot))) {
        return error("変更後の対戦は別の確認待ち行にあります。その行から登録してください");
      }
      const originalLoser = corrected ? (candidate.slot_a===winnerSlot ? candidate.slot_b : candidate.slot_a) : null;
      const audit = corrected ? `敗者の枠を${originalLoser}から${loserSlot}に訂正。 ` : "";
      const detail = bracketLine ? [...new Set(["原本の勝ち上がり線で通常試合の勝敗を確認。",evidence,candidate?.source])]
        .filter(Boolean).join(" ") : evidence;
      const spec={round,winner,loser,kind,winnerSets,loserSets,evidence:(audit+detail).slice(0,400)};
      const plan=!corrected && (data.preview === true || data.advancement_token !== undefined) ? advancementPlan(ledger,spec) : [];
      const summary=plan.map(p=>({round:p.round,winner_slot:p.winner.slot,loser_slot:p.loser.slot,
        sets:p.winnerSets===null ? null : [p.winnerSets,p.loserSets]}));
      if (data.preview === true || data.advancement_token !== undefined) {
        const token=crypto.createHash("sha256").update(JSON.stringify([tid,event,candidate,anchorSignature(spec),plan])).digest("hex");
        if (data.preview === true) return {advancement:summary,advancement_token:token};
        if (data.advancement_token !== token) return error("対戦の確認状況が変わりました。もう一度内容を確認してください");
      }
      if (corrected && !data.advancement_token) return error("対戦相手の変更内容を確認してから登録してください");
      if (bracketLine && !data.advancement_token) return error("勝者と敗者を確認してから登録してください");
      const id=writeMatch(tid,event,ledger,spec,actor);
      if (corrected) {
        sql.prepare(`UPDATE historical_review_candidates SET slot_a=?,slot_b=?,source=?
          WHERE tournament_id=? AND event=? AND candidate_no=?`).run(
          candidate.slot_a===winnerSlot?winnerSlot:loserSlot,
          candidate.slot_b===winnerSlot?winnerSlot:loserSlot,
          (`対戦相手を訂正済み。再登録時は原本の確認が必要。 `+candidate.source).slice(0,400),tid,event,candidate.candidate_no);
      }
      for (const p of plan) writeMatch(tid,event,ledger,p,actor,id);
      registerStages(tid,event);
      return {id,ledger:getLedger(tid,event),advancement:summary};
    })();
  }

  function anchorSignature(p) {
    return [p.round,p.winner,p.loser,p.kind,p.winnerSets,p.loserSets,p.evidence];
  }

  // 回戦まとめ入力。先に全行を検査し、プレビューで確認した対戦が保存時にも同じ内容か照合する。
  function addMatchBatch(tid,event,data,actor) {
    if (!Array.isArray(data.batch) || data.batch.length<1 || data.batch.length>128) return error("一度に1〜128試合を指定してください");
    if (data.preview!==true && data.source_confirmed!==true) return error("保存する対戦を原本で確認してください");
    const seen = new Set();
    for (const row of data.batch) {
      if (!row || !Number.isSafeInteger(row.candidate_no) || !Number.isSafeInteger(row.winner_slot) ||
        seen.has(row.candidate_no) || !["played","walkover"].includes(row.kind)) return error("対戦番号・勝者・種別を確認してください");
      seen.add(row.candidate_no);
    }
    return sql.transaction(() => {
      const ledger=getLedger(tid,event);
      if (ledger.error) return ledger;
      if (!ledger.has_roster || ledger.issues.length) return error("出場枠と登録済みの試合を確認してください");
      const candidates=new Map(ledger.candidates.map(c=>[c.candidate_no,c]));
      const original=sql.prepare(`SELECT candidate_no,round,slot_a,slot_b,source FROM historical_review_candidates
        WHERE tournament_id=? AND event=?`);
      const fixtures=new Map(original.all(tid,event).map(c=>[c.candidate_no,c]));
      const slots=new Map(ledger.slots.map(s=>[s.slot,s]));
      const requested=[...data.batch].sort((a,b)=>
        (rankOf(fixtures.get(b.candidate_no)?.round,ledger.super_seed_after)??-1)-(rankOf(fixtures.get(a.candidate_no)?.round,ledger.super_seed_after)??-1) ||
        a.candidate_no-b.candidate_no);
      const projected={...ledger,matches:[...ledger.matches]};
      const plan=[], summary={add:[],existing:[],hold:[]};
      for(const input of requested) {
        const c=fixtures.get(input.candidate_no), n=input.candidate_no;
        const hold=reason=>summary.hold.push({candidate_no:n,round:c?.round||"",reason});
        if(!c || ![c.slot_a,c.slot_b].includes(input.winner_slot)) { hold("対戦または勝者の枠が変わりました");continue; }
        const winner=slots.get(input.winner_slot), loser=slots.get(c.slot_a===input.winner_slot?c.slot_b:c.slot_a);
        const kind=input.kind;
        if (!winner || !loser) { hold("出場枠が見つかりません");continue; }
        if (input.expected_match!==undefined && JSON.stringify(input.expected_match)!==
            JSON.stringify([c.round,winner.identity_revision,loser.identity_revision])) {
          hold("対戦者または回戦が変わりました。ページを再読み込みして、勝者を選び直してください");continue;
        }
        // 省略した行だけ原本から補い、両方 null は記載なしとして扱う。
        const explicitScore=Object.hasOwn(input,"winner_sets") || Object.hasOwn(input,"loser_sets");
        const {winner_sets,loser_sets}=input;
        if (explicitScore && (winner_sets!==null || loser_sets!==null)) {
          if (!validGameScore(winner_sets,loser_sets)) { hold("ゲーム数は両方空欄か、勝者の方が多い0〜9の整数で入力してください");continue; }
          if (kind==="walkover") { hold("不戦勝にゲーム数は登録できません");continue; }
        }
        const row={candidate_no:n,round:c.round,winner_slot:winner.slot,loser_slot:loser.slot,kind};
        if (!candidates.has(n)) {
          const same=ledger.matches.find(m=>m.round===c.round && m.winner_slot===winner.slot && m.loser_slot===loser.slot &&
            !!m.is_walkover===(kind==="walkover"));
          if (!same) { hold("登録済みの結果と異なります");continue; }
          // 台帳で記載なしとして保存する 0–0 を API の null に戻す。
          const unrecorded=same.winner_sets===0 && same.loser_sets===0;
          const savedWin=unrecorded ? null : same.winner_sets, savedLoss=unrecorded ? null : same.loser_sets;
          if (explicitScore && (winner_sets!==savedWin || loser_sets!==savedLoss)) {
            hold("登録済みのゲーム数と異なります");continue;
          }
          summary.existing.push({...row,winner_sets:savedWin,loser_sets:savedLoss});
          continue;
        }
        const hinted=candidates.get(n);
        const note=typeof input.evidence==="string" ? input.evidence.trim().slice(0,400) : "";
        const hasEvidence=!!note && !UNCERTAIN_RESULT.test(note);
        const settled=hinted.decided_winner_slot===winner.slot && hinted.decided_kind===kind;
        if (explicitScore && kind==="played" && hinted.source_games_winner_slot===winner.slot &&
            hinted.source_games && (winner_sets!==hinted.source_games[0] || loser_sets!==hinted.source_games[1]) && !hasEvidence) {
          hold("原本メモのゲーム数と異なります。確認した原本の記載を入力してください");continue;
        }
        if (kind==="walkover" && !settled && hinted.walkover_winner_slot!==winner.slot && !supportsWalkover(note,winner.slot,loser.slot)) {
          hold("試合の種別を確認し、原本の棄権・不戦勝の記載を入力してください");continue;
        }
        const playedNeedsEvidence=hinted.walkover_winner_slot ||
          (hinted.result_kind_pending && (hinted.walkover_note || input.verified_kind!==true));
        if (kind==="played" && !settled && playedNeedsEvidence && !hasEvidence) {
          hold("試合の種別を確認し、通常試合と判断した原本の記載を入力してください");continue;
        }
        if ((hinted.advanced_slots.length>1 || (hinted.source_winner_slot && hinted.source_winner_slot!==winner.slot)) && !hasEvidence) {
          hold("勝者が原本メモや後の回戦と一致しません。確認した原本の記載を入力してください");continue;
        }
        const problem=checkMatch(projected,winner,loser,c.round,kind);
        if(problem) { hold(problem);continue; }
        const inferred=!explicitScore && kind==="played" ? priorResult(resultEvidence(c.source),winner.slot)?.sets : null;
        const [winnerSets,loserSets]=explicitScore ? [winner_sets,loser_sets] : inferred ?? [null,null];
        const evidence=(`原本を運営が確認し、回戦まとめ入力で${kind==="played"?"勝敗":"不戦勝"}を確定。 `+
          [note,c.source].filter(Boolean).join(" ／ ")).slice(0,400);
        const spec={round:c.round,winner,loser,kind,winnerSets,loserSets,evidence};
        plan.push(spec);
        summary.add.push({...row,winner_sets:winnerSets,loser_sets:loserSets,...(note ? {evidence:note} : {})});
        projected.matches.push(projectedMatch(spec));
      }
      const token=crypto.createHash("sha256").update(JSON.stringify([tid,event,summary,plan.map(anchorSignature)])).digest("hex");
      if(data.preview===true) return {...summary,batch_token:token};
      if(data.batch_token!==token) {
        if (!plan.length && !summary.hold.length && summary.existing.length===requested.length) return {...summary,added:0,ledger};
        return error("確認後に対戦状況が変わりました。登録前の確認を開き直してください");
      }
      for(const spec of plan)writeMatch(tid,event,ledger,spec,actor);
      if (plan.length) registerStages(tid,event);
      return {...summary,added:plan.length,ledger:getLedger(tid,event)};
    }).immediate();
  }

  /**
   * 原本で勝ち上がりが決まり、両側の選手IDがそろった対戦を登録する。
   * targets は [種目, 枠番号の配列] の一覧。枠番号を null にすると種目内の全対戦を対象にする。
   * IDがそろっているのに登録できない対戦は、理由を付けて held に返す。
   */
  function advanceDecided(tid,targets,actor,recordOp) {
    return sql.transaction(() => {
      const rows=[], held=[], saved=[];
      for (const [event,only] of targets) {
        const ledger=getLedger(tid,event);
        if (ledger.error || !ledger.has_roster) continue;
        const slots=new Map(ledger.slots.map(s=>[s.slot,s]));
        const projected={...ledger,matches:[...ledger.matches]};
        const person=slot=>viewSide(slotPeople(slot,!!slot.partner_name));
        const listed=ledger.candidates.filter(c=>!only || [c.slot_a,c.slot_b].some(n=>only.includes(n)))
          .sort((a,b)=>rankOf(b.round,ledger.super_seed_after)-rankOf(a.round,ledger.super_seed_after) || a.candidate_no-b.candidate_no);
        const plan=[];
        for (const c of listed) {
          const a=slots.get(c.slot_a), b=slots.get(c.slot_b), kind=c.decided_kind;
          if (!a || !b) continue;
          const [winner,loser]=c.decided_winner_slot===b.slot ? [b,a] : [a,b];
          const reason=ledger.issues.length ? "台帳に確認事項があります" :
            c.decided_winner_slot ? checkMatch(projected,winner,loser,c.round,kind) : c.decided_hold;
          if (reason) {
            if (!winner.identity_missing && !loser.identity_missing) held.push({event,round_label:ledger.round_labels[c.round] || c.round,
              candidate_no:c.candidate_no,people:[winner,loser].map(person),reason});
            continue;
          }
          const sets=kind==="played" ? priorResult(resultEvidence(c.source),winner.slot)?.sets : null;
          const spec={round:c.round,winner,loser,kind,winnerSets:sets?.[0] ?? null,loserSets:sets?.[1] ?? null,
            evidence:`原本の勝ち上がりから${kind==="played"?"勝敗":"不戦勝"}を登録（${c.decided_basis}）。 ${c.source}`.slice(0,400)};
          plan.push(spec);
          projected.matches.push(projectedMatch(spec));
          rows.push({event,round:c.round,round_label:ledger.round_labels[c.round] || c.round,candidate_no:c.candidate_no,kind,
            winner_slot:winner.slot,loser_slot:loser.slot,winner:person(winner),loser:person(loser),sets});
        }
        for (const spec of plan) saved.push(writeMatch(tid,event,ledger,spec,actor));
        if (plan.length) registerStages(tid,event);
      }
      // 取り消しは ID の照合と分け、登録した勝敗だけを先に戻せるようにする。
      if (recordOp && saved.length) recordOp(tid,"historical_match_advance",`勝ち上がりが決まっている過去結果を登録（${saved.length}試合）`,
        saved,saved.map(id=>({id,status:"void",review_state:"void",public_player_history:0})));
      const token=crypto.createHash("sha256").update(JSON.stringify([tid,rows])).digest("hex");
      return {rows,held,token};
    }).immediate();
  }

  function voidMatch(tid,event,id,actor) {
    return sql.transaction(() => {
      const match = sql.prepare("SELECT id,result_source,status FROM matches WHERE id=? AND tournament_id=? AND event=?").get(id,tid,event);
      if (!match || match.result_source !== "historical_manual" || match.status !== "completed") return error("この画面から取り消せる試合ではありません");
      sql.prepare("UPDATE matches SET status='void', public_player_history=0, review_state='void', review_by=?, review_at=datetime('now') WHERE id=?").run(actor,id);
      sql.prepare(`UPDATE matches SET status='void', public_player_history=0, review_state='void', review_by=?, review_at=datetime('now')
        WHERE historical_advancement_from=? AND tournament_id=? AND event=? AND status='completed'`).run(actor,id,tid,event);
      return getLedger(tid,event);
    })();
  }

  return { readIdentityOverview, identityOverview, readPeoplePlan, peoplePlan, listedPeople, linkPeople, overview, getLedger, getIdentitySlot, getMatchReview, saveMatchReview, saveBracketReentry, saveMatchIdentity, bulkIdentity, seedRoster, setIdentity, setDisposition, addMatch, addMatchBatch, advanceDecided, voidMatch, close: () => { if (!connection) sql.close(); } };
}

module.exports = { createHistoricalReviewStore };
