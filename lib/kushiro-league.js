// くしろリーグの編成台帳。申込名簿と前回順位を読み、編成案・結果の保存と参照を扱う。
"use strict";
const { createHash } = require("node:crypto");
const { key, suggest, inspect, automatic } = require("../public/shared/kushiro");
const event = "くしろリーグ 団体戦";
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
function check(ok, message, status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}
function parse(text) {
  try { return JSON.parse(text) || {}; } catch { return {}; }
}
module.exports = function (db) {
  const sql = db.sqlite;
  const select = sql.prepare("SELECT payload FROM kushiro_plans WHERE tournament_id=?");
  const put = sql.prepare("INSERT INTO kushiro_plans VALUES (?,?) ON CONFLICT(tournament_id) DO UPDATE SET payload=excluded.payload");
  const entries = sql.prepare(`SELECT e.*, s.team_name AS organization FROM entrants e
    LEFT JOIN entry_submissions s ON s.id=e.submission_id AND s.tournament_id=e.tournament_id
    WHERE e.tournament_id=? ORDER BY e.id`);
  const history = sql.prepare(`SELECT
    SUM(m.winner_id=@player) AS wins, SUM(m.loser_id=@player) AS losses
    FROM matches m JOIN tournaments t ON t.id=m.tournament_id
    WHERE (m.winner_id=@player OR m.loser_id=@player) AND m.status='completed'
      AND t.date<>'' AND t.date<@date AND m.event LIKE '%シングルス%'
      AND COALESCE(m.is_walkover,0)=0 AND m.winner_name!='BYE' AND m.loser_name!='BYE'`);
  function roster(id,date,withStats) {
    return entries.all(id).filter(e => db.isConfirmedEntry(e) && db.entrantMembers(e).length).map(e => {
      const extra = parse(e.extra_json);
      const league = extra.league || {};
      const members = db.entrantMembers(e).map((name,i) => {
        const m = extra.members?.[i];
        const pid = typeof m?.player_id === "string" && key(m.name) === key(name) ? db.resolvePlayerId(m.player_id) : null;
        const stats = pid && withStats ? history.get({ player:pid, date:date || "" }) : {};
        return { name, id:pid || null, wins:stats.wins || 0, losses:stats.losses || 0 };
      });
      return { id:e.id, name:e.team || e.name, organization:e.organization || "", members,
        previous:String(league.previous || ""), wish:Number(league.wish) || 0, note:String(league.note || "") };
    });
  }
  function results(id) {
    const matches = db.getLeagueMatchResults(id, event);
    const standings = matches.length ? db.computeLeagueStandings(id, event) : {};
    return { matches, standings };
  }
  function read(id) {
    const tournament = sql.prepare("SELECT name,date,template_id FROM tournaments WHERE id=?").get(id);
    check(tournament, "大会がありません", 404);
    check(/^kushiro_league_/.test(tournament.template_id) || /(?:くしろ|釧路)リーグ/.test(tournament.name), "対象大会を確認してください");
    const state = parse(select.get(id)?.payload);
    const teams = roster(id,tournament.date,!state.final);
    const previousEvents = sql.prepare(`SELECT t.id,t.name,t.date FROM tournaments t JOIN kushiro_plans p
      ON p.tournament_id=t.id WHERE t.id<>? AND t.date<? ORDER BY t.date DESC`).all(id,tournament.date)
      .filter(t => parse(select.get(t.id).payload).final);
    const prior = state.previousId || previousEvents[0]?.id;
    const previous = state.previous || state.seed || [];
    if (prior && !state.seed && !state.previous) {
      const before = parse(select.get(prior)?.payload);
      const past = results(prior);
      if (before.archive) previous.push(...before.roster.filter(t => t.rank));
      else if (before.final && before.resultHash === hash(past)) {
        for (const [block, rows] of Object.entries(past.standings)) {
          const complete = past.matches.filter(m => m.block === block).every(m => m.done);
          for (const row of rows) {
            const team = before.roster.find(t => t.id === row.entrant_id);
            if (team) previous.push({ ...team, division:parseInt(block), rank:complete && row.tiebreak !== "抽選" ? row.rank : 0 });
          }
        }
      }
    }
    const current = results(id);
    // 申込前の試算を本物の出場者や対戦に変換しない。
    const preview = !!state.preview && !teams.length && !state.final;
    const active = state.roster || (preview ? state.preview : teams);
    const pending=entries.all(id).filter(e=>e.status==="pending" && db.entrantMembers(e).length).length;
    return { pending, auto:state.final ? null : automatic(active,previous), title:tournament.name, date:tournament.date, teams:active, previous, previousId:prior || "",
      archive:!!state.archive, preview,
      priorTitle:state.seed ? "初回取込" : previousEvents.find(t => t.id === prior)?.name || "", plans:(preview ? state.previewPlans : state.plans) || {},
      locked:state.final || "", changed:!state.archive && !!state.roster && state.rosterHash!==hash(teams),
      ...current, revision:hash([state,teams,current,previous,pending]) };
  }

  function save(id, body) {
    const data = read(id);
    check(body?.revision === data.revision, "更新があります。開き直して確認してください", 409);
    const state = parse(select.get(id)?.payload);
    check(!data.archive, "原本から取り込んだ記録は閲覧専用です");
    check(!data.preview || body.action === "draft", "出場確定後に編成を確定してください");
    if (body.action === "seed") {
      check(!state.final && !data.previous.length && !data.matches.length, "前回データを確認してください");
      check(Array.isArray(body.rows) && body.rows.length && body.rows.length <= 594, "前回名簿の行数を確認してください");
      const occupied = new Set();
      state.seed = body.rows.map(row => {
        check(Array.isArray(row), "前回順位の行を確認してください");
        const [division,rank,name,...names] = row;
        const place = division+"-"+rank;
        check(Number.isInteger(division) && division>=1 && division<=99 &&
          Number.isInteger(rank) && rank>=1 && rank<=6 && !occupied.has(place) &&
          typeof name === "string" && key(name) && name.length<=100 && names.length<=6 &&
          names.every(n=>typeof n==="string" && n.length<=80), "部・順位の重複または入力内容を確認してください");
        occupied.add(place);
        return { division, rank, name, members:names.filter(Boolean).map(name=>({name})) };
      });
    } else if (body.action === "score") {
      const m = data.matches.find(m => m.id === body.match);
      check(data.locked && m && (m.status === "pending" || m.done) && !m.tie_results?.length,
        "この対戦は進行管理から確認してください");
      const a = body.home;
      check(Number.isInteger(a) && a >= 0 && a <= 5, "5試合分のスコアが必要です");
      const score = { winner_slot:a > 2 ? 1 : 2, winner_sets:Math.max(a,5-a), loser_sets:Math.min(a,5-a) };
      const original = sql.prepare("SELECT sets_json FROM matches WHERE tournament_id=? AND id=?").get(id,m.id);
      check(!parse(original.sets_json).length, "点数の内訳があるため進行管理で訂正してください");
      const saved = (m.done ? db.correctResult : db.finishMatchOp)(m.id, score);
      check(saved && !saved.error, saved?.error || "結果を登録できません");
      const reset = sql.prepare("UPDATE entrants SET tiebreak_rank=0 WHERE tournament_id=? AND id=?");
      for (const team of data.standings[m.block]) reset.run(id,team.entrant_id);
    } else if (body.action === "tie") {
      const rows = data.standings[body.block];
      check(data.locked && Array.isArray(rows) && Array.isArray(body.ids), "部を確認してください");
      const tied = rows.filter(t => t.tiebreak === "抽選" && t.rank === body.rank);
      check(tied.length > 1 && tied.length === body.ids.length && tied.every(t => body.ids.includes(t.entrant_id)) &&
        data.matches.filter(m => m.block === body.block).every(m => m.done), "同率の全チームを順位順で指定してください");
      body.ids.forEach((eid,i) => sql.prepare("UPDATE entrants SET tiebreak_rank=? WHERE tournament_id=? AND id=?").run(i+1,id,eid));
    } else {
      check(!data.locked && !data.matches.length, "確定済みです");
      check(["draft","final"].includes(body.action) && ["A","B","C","D"].includes(body.slot), "保存先を確認してください");
      check(Number.isInteger(body.last) && body.last >= 1 && body.last <= 99, "部数を確認してください");
      const teams = suggest(data.teams,data.previous,body.last);
      check(teams.length && Array.isArray(body.rows) && teams.length === body.rows.length, "名簿を確認してください");
      const assignments = {};
      const counts = Array(body.last).fill(0);
      const rows = teams.map((t,i) => {
        const r = body.rows[i];
        check(r?.id === t.id && Number.isInteger(r.at) && r.at >= 0 && r.at <= body.last, "チームと移動先を確認してください");
        const reason = String(r.reason || "").trim().slice(0,160);
        if (body.action === "final") {
          check(r.at && (r.at === t.proposal || (reason && !(body.slot==="D" && reason.startsWith("変更前：")))), t.name+" の配置と理由が必要です");
          counts[r.at-1]++;
          assignments[t.id] = r.at+"部";
        }
        return { id:t.id, at:r.at, reason, proposal:t.proposal };
      });
      state.previousId = data.previousId;
      const plans = data.preview ? (state.previewPlans ||= {}) : (state.plans ||= {});
      plans[body.slot] = { last:body.last, rows };
      if (body.action === "final") {
        const issues=inspect(teams.map((t,i)=>({...t,...rows[i]})),body.last);
        const first=issues.find(t=>t.errors.length);
        check(!first,first ? teams.find(t=>t.id===first.id).name+"　"+first.errors.join("・") : "");
        check(counts.every(n => n>=2 && n<=6), "各部2〜6チームで編成してください");
        check(new Set(teams.map(t => key(t.name))).size === teams.length, "同名チームがあります");
        const leagueTeams = entries.all(id).filter(e => assignments[e.id]);
        check(!sql.prepare("SELECT 1 FROM matches WHERE tournament_id=? AND event=? LIMIT 1").get(id,event),
          "既存の団体戦があります。重複作成を停止しました");
        const clearRank = sql.prepare("UPDATE entrants SET tiebreak_rank=0 WHERE tournament_id=? AND id=?");
        for (const team of leagueTeams) clearRank.run(id,team.id);
        const generated = db.generateTeamLeague(id,event,{ leagueTeams,assignments,include_all_status:true });
        check(!generated.error && generated.total_matches === counts.reduce((sum,n) => sum+n*(n-1)/2,0), generated.error || "対戦数が一致しません");
        state.final = body.slot;
        state.roster = data.teams;
        state.rosterHash = hash(roster(id,"",false));
        if (!state.seed) state.previous = data.previous;
      }
    }
    if (state.final) state.resultHash = hash(results(id));
    put.run(id,JSON.stringify(state));
    return read(id);
  }
  // 管理者向け移行処理専用。既存の編成と対戦を置き換えない。
  function initialize(id,state) {
    const data=read(id);
    check(!select.get(id) && !data.matches.length && !data.teams.length, "既存データがあります");
    check(state.archive ? state.final && state.roster?.length : state.preview?.length && !state.final, "名簿が必要です");
    sql.prepare("INSERT INTO kushiro_plans VALUES (?,?)").run(id,JSON.stringify(state));
    return read(id);
  }
  return { initialize:sql.transaction(initialize).immediate, read:sql.transaction(read), save:sql.transaction(save).immediate };
};
