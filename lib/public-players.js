// 選手DBの一般公開(/players)用の読み取りAPIの中身。2026-11-24 オーナー決定。
//
// 公開してよいもの(これだけを返す。画面で隠すのではなく、ここで作る項目を限定する):
//   氏名・所属(学校名)・支部・区分・年度別の大会成績・勝敗履歴(相手の氏名と所属・回戦・点数・棄権/不戦勝)
// 返さないもの: ふりがな・生年月日・連絡先・メール・内部ID(選手ID・試合ID・大会ID)・Elo・メモ・性別・選手番号
// 統合済みの選手は出さない。
//
// 選手を指す識別子は pid: 内部IDをHMACで変換した不透明な値(元のIDに戻せない・サーバーの秘密鍵が要る)。
// 一覧は固定のページ分け(1ページ PAGE_SIZE 人)で、1回の要求で全員を返さない。

const crypto = require("crypto");
const norm = require("../public/shared/player-search");
const { summarizeAppearances } = require("./player-appearances");
const { eventKind, eventTypes, compareEventGroups } = require("./player-history-order");

const PAGE_SIZE = 50;
const SCHOOL_PAGE_SIZE = 100;
const CAT_LABEL = { elementary: "小学生", middle: "中学生", high: "高校生", university: "大学生", general: "一般", individual: "個人",
  senior: "シニア", junior: "ジュニア", youth: "ユース", large: "ラージ", student: "中高生" };
const CAT_KEYS = Object.keys(CAT_LABEL);

// 返してよい項目(テストがこの一覧と実際の応答を突き合わせる)
const LIST_TOP_KEYS = ["page", "pages", "per_page", "total", "sort", "branches", "counts", "items"];
const LIST_KEYS = ["pid", "name", "team", "branch", "category", "category_label", "gender", "kana_row", "wins", "losses", "appearances"];
const DETAIL_KEYS = ["pid", "name", "team", "branch", "category", "category_label", "gender", "kana_row", "wins", "losses", "appearances", "tournament_appearances", "years", "tournaments", "same_school"];
const GROUP_KEYS = ["key", "label", "event", "date", "year", "kind", "rows"];
const ROW_KEYS = ["round", "result", "opp_name", "opp_team", "opp_pid", "partner_name", "partner_pid", "score", "sets"];

// 「個人」「○○個人」は、どこにも所属していない人を指す表記。クラブとしては扱わず、所属は「所属なし(個人)」と出す
const INDIVIDUAL_LABEL = "所属なし(個人)";
// ふりがなの先頭から「あ行」などの行を作る(ふりがなの文字そのものは公開しない。見出しの「あ行」だけをサーバーで作る)
const KANA_ROWS = [["あ行", "あいうえお"], ["か行", "かきくけこ"], ["さ行", "さしすせそ"], ["た行", "たちつてと"], ["な行", "なにぬねの"],
  ["は行", "はひふへほ"], ["ま行", "まみむめも"], ["や行", "やゆよ"], ["ら行", "らりるれろ"], ["わ行", "わをん"]];
const ROW_BY_KANA = new Map(KANA_ROWS.flatMap(([row, chars]) => [...chars].map(c => [c, row])));
const SMALL_KANA = { ぁ: "あ", ぃ: "い", ぅ: "う", ぇ: "え", ぉ: "お", っ: "つ", ゃ: "や", ゅ: "ゆ", ょ: "よ", ゎ: "わ", ゕ: "か", ゖ: "け" };
function kanaInitialOf(text) {
  // カタカナ・半角・濁点・小書きは見出し用の仮名にそろえる。
  const c = norm(text).normalize("NFD").charAt(0);
  const initial = SMALL_KANA[c] || c;
  return ROW_BY_KANA.has(initial) ? initial : "";
}
function kanaRowOf(furi) {
  return ROW_BY_KANA.get(kanaInitialOf(furi)) || "他";
}
function parseInitial(value) {
  if (typeof value !== "string" || value.length > 8) return "";
  const initial = value.trim().normalize("NFKC");
  if (initial === "other" || KANA_ROWS.some(([row]) => row === initial)) return initial;
  if (/^[A-Za-z]$/.test(initial)) return initial.toUpperCase();
  return initial.length === 1 ? kanaInitialOf(initial) : "";
}
function matchesInitial(p, initial) {
  if (initial === "other") return !p.kana_initial && !p.latin_initial;
  if (/^[A-Z]$/.test(initial)) return p.latin_initial === initial;
  if (KANA_ROWS.some(([row]) => row === initial)) return p.kana_row === initial;
  if (ROW_BY_KANA.has(initial)) return p.kana_initial === initial;
  return true;
}
const isIndividualTeam = (t) => /個人$/.test(String(t || "").normalize("NFKC").replace(/[\s　]+/g, ""));

function create(db, options = {}) {
  const isPublicTournament = options.isPublicTournament || (t => Number(t.public_view_enabled) === 1);
  let secret = null;
  function getSecret() {
    if (secret) return secret;
    let s = process.env.PUBLIC_ID_SECRET || db.kvGet("public_id_secret");
    if (!s) { s = crypto.randomBytes(32).toString("hex"); db.kvSet("public_id_secret", s); }
    secret = s;
    return s;
  }
  const pidOf = (id) => crypto.createHmac("sha256", getSecret()).update(String(id)).digest("hex").slice(0, 20);

  // 同じ台帳版の間だけ公開用の名簿と成績を使い回す。
  let cache = null, cacheRevision;
  let statCache = null;
  let statScope = "";
  function all() {
    const revision = db.kvGet("public_player_data_revision");
    if (cache && revision === cacheRevision) return cache;
    const historicalMatches = db.getDirectoryHistoricalMatches?.() || [];
    const historicalMatchIds = new Set();
    const historicalPlayers = new Set();
    const historicalPlayersByTournament = new Map();
    for (const match of historicalMatches) {
      historicalMatchIds.add(match.id);
      const participants = historicalPlayersByTournament.get(match.tournament_id) || new Set();
      for (const id of [match.winner_id, match.loser_id, match.winner_partner_id, match.loser_partner_id]) {
        if (!id) continue;
        historicalPlayers.add(id);
        participants.add(id);
      }
      historicalPlayersByTournament.set(match.tournament_id, participants);
    }
    const rows = db.getDirectoryPlayers().filter(p =>
      (!p.historical_roster_private || historicalPlayers.has(p.id)) && String(p.name || "").trim());
    const byPid = new Map(), byId = new Map();
    const list = rows.map(p => {
      const o = { id: p.id, pid: pidOf(p.id), name: String(p.name).trim(), team: String(p.team || "").trim(), branch: String(p.branch || "").trim(),
        category: CAT_KEYS.includes(p.category) ? p.category : "general", kana: String(p.furigana || "").trim(),
        gender: p.gender === "female" ? "female" : p.gender === "male" ? "male" : "" };
      o.searchKeys = [o.name, o.team, o.kana].map(norm);
      o.kana_initial = kanaInitialOf(o.kana) || kanaInitialOf(o.name);
      o.kana_row = kanaRowOf(o.kana_initial);
      o.latin_initial = (/^[A-Z]/.exec(o.name.normalize("NFKD").toUpperCase()) || [""])[0];
      byPid.set(o.pid, o); byId.set(o.id, o);
      return o;
    });
    cache = { list, byPid, byId, historicalMatchIds, historicalPlayersByTournament, tournaments: db.getDirectoryTournaments() };
    cacheRevision = revision;
    statCache = null;
    return cache;
  }
  const pub = (o) => ({ pid: o.pid, name: o.name, team: isIndividualTeam(o.team) ? INDIVIDUAL_LABEL : o.team, branch: o.branch, category: o.category, category_label: CAT_LABEL[o.category] || "一般", gender: o.gender, kana_row: o.kana_row });
  const intIn = (v, min, max, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };

  // 学校・クラブの区分(所属名から)。中学校/高校/小学校/クラブ・一般
  function groupOfTeam(team, category) {
    const c = db.detectSchoolCategory ? db.detectSchoolCategory(team, "") : null;
    if (c === "middle") return "middle";
    if (c === "high") return "high";
    if (c === "elementary") return "elementary";
    if (c === "university") return "university";
    return "club";
  }

  // 大会の公開設定に加え、照合済みの過去戦績を名鑑に載せる。
  const isDirectoryMatch = (m, tids, historicalMatchIds) => {
    if (m.status !== "completed" || ["pending", "recheck", "void"].includes(m.review_state)) return false;
    return historicalMatchIds.has(m.id) || (m.result_source !== "historical_manual" && tids.has(m.tournament_id)) ||
      (m.public_player_history === 1 && m.result_source === "historical_pdf" && !m.is_walkover);
  };
  const directoryMatchesOf = (full, tids, historicalMatchIds) =>
    (full.matches || []).concat(full.walkovers || []).filter(m => isDirectoryMatch(m, tids, historicalMatchIds));

  // 現在の台帳版・公開範囲について、一度の走査で一覧の勝敗と出場大会数を集計する。
  function directoryStats(tids, historicalMatchIds) {
    const scope = JSON.stringify([...tids].sort());
    if (statCache && scope === statScope) return statCache;
    const stats = new Map();
    for (const m of db.getDirectoryMatchSides()) {
      if (!isDirectoryMatch(m, tids, historicalMatchIds)) continue;
      const winners = new Set([m.winner_id, m.winner_partner_id]);
      for (const id of new Set([...winners, m.loser_id, m.loser_partner_id])) {
        if (!id) continue;
        const stat = stats.get(id) || { wins: 0, losses: 0, tournaments: new Set() };
        stat.tournaments.add(m.tournament_id);
        if (!m.is_walkover) {
          if (winners.has(id)) stat.wins++;
          else stat.losses++;
        }
        stats.set(id, stat);
      }
    }
    statCache = new Map([...stats].map(([id, stat]) => [id, {
      wins: stat.wins, losses: stat.losses, appearances: stat.tournaments.size,
    }]));
    statScope = scope;
    return statCache;
  }

  // 選手の一覧(ページ分け・固定の1ページ人数)。q・支部・区分・学校で絞れる。並びは school(学校順) または kana(50音順)
  function listPlayers(query) {
    const q = norm(query.q);
    const initial = parseInitial(query.initial);
    const school = String(query.school || "").trim();
    const branch = String(query.branch || "").trim();
    const category = String(query.category || "").trim();
    const gender = query.gender === "male" || query.gender === "female" ? query.gender : "";
    const { list, historicalMatchIds, historicalPlayersByTournament, tournaments } = all();
    let rows = list;
    const tournament = norm(query.tournament);
    const textSearch = !!(q || tournament);
    if (tournament) {
      const matching = tournaments.filter(t => !["hokkaido", "national"].includes(t.level) &&
        norm(db.tournamentLabel(t.name, t.date)).includes(tournament));
      const players = db.completedPlayerIdsForTournaments(matching.filter(isPublicTournament).map(t => t.id));
      for (const t of matching) {
        for (const id of historicalPlayersByTournament.get(t.id) || []) players.add(id);
      }
      rows = rows.filter(p => players.has(p.id));
    }
    if (gender) rows = rows.filter(p => p.gender === gender);
    if (!textSearch && initial) rows = rows.filter(p => matchesInitial(p, initial));
    if (q) rows = rows.filter(p => p.searchKeys.some(key => key.includes(q)));
    if (school) rows = rows.filter(p => p.team === school && !isIndividualTeam(p.team));
    if (branch) rows = rows.filter(p => p.branch === branch);
    if (category && CAT_KEYS.includes(category)) rows = rows.filter(p => p.category === category);
    const listSort = ["kana", "school", "branch", "category", "gender"].includes(query.sort) ? query.sort : "school";
    const sort = textSearch ? "kana" : listSort;
    const kanaKey = (p) => p.kana || p.name;
    const byKana = (a, b) => kanaKey(a).localeCompare(kanaKey(b), "ja") || a.name.localeCompare(b.name, "ja") || a.pid.localeCompare(b.pid);
    const last = "\uffff";   // 空欄は最後
    const keyOf = {
      kana: null,
      school: p => p.team || last,
      branch: p => p.branch || last,
      category: p => String(CAT_KEYS.indexOf(p.category) < 0 ? 99 : CAT_KEYS.indexOf(p.category)).padStart(2, "0"),
      gender: p => (p.gender === "male" ? "0" : p.gender === "female" ? "1" : "2"),
    }[sort];
    rows = rows.slice().sort(keyOf ? (a, b) => keyOf(a).localeCompare(keyOf(b), "ja") || byKana(a, b) : byKana);
    const counts = { male: rows.filter(p => p.gender === "male").length, female: rows.filter(p => p.gender === "female").length };
    const unknown = rows.length - counts.male - counts.female;
    if (unknown) counts.unknown = unknown;
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = intIn(query.page, 1, pages, 1);
    const bm = new Map(); list.forEach(p => { if (p.branch) bm.set(p.branch, (bm.get(p.branch) || 0) + 1); });
    const branches = [...bm.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ja")).map(e => e[0]);
    // その人の成績(一覧のカード用)。選手ページと同じ数え方=公開してよい試合だけ・棄権は数えない
    const tids = new Set(tournaments.filter(isPublicTournament).map(t => t.id));
    const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const stats = pageRows.length ? directoryStats(tids, historicalMatchIds) : null;
    const items = pageRows.map(p => Object.assign(pub(p), stats.get(p.id) || { wins: 0, losses: 0, appearances: 0 }));
    return { page, pages, per_page: PAGE_SIZE, total, sort, branches, counts, items };
  }

  // 学校・クラブの一覧(人数つき)。group で絞る。ページ分け
  function listSchools(query) {
    const group = ["middle", "high", "elementary", "university", "club"].includes(query.group) ? query.group : "";
    const q = norm(query.q);
    const m = new Map();
    all().list.forEach(p => {
      if (!p.team || isIndividualTeam(p.team)) return;   // 個人(所属なし)はクラブとして出さない
      const g = groupOfTeam(p.team, p.category);
      if (group && g !== group) return;
      if (q && !norm(p.team).includes(q)) return;
      const e = m.get(p.team) || { team: p.team, group: g, count: 0, branches: new Map() };
      e.count++;
      if (p.branch) e.branches.set(p.branch, (e.branches.get(p.branch) || 0) + 1);
      m.set(p.team, e);
    });
    const rows = [...m.values()].map(e => {
      let br = "", bc = 0; e.branches.forEach((c, b) => { if (c > bc) { br = b; bc = c; } });
      return { team: e.team, group: e.group, count: e.count, branch: br };
    }).sort((a, b) => a.team.localeCompare(b.team, "ja"));
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / SCHOOL_PAGE_SIZE));
    const page = intIn(query.page, 1, pages, 1);
    return { page, pages, per_page: SCHOOL_PAGE_SIZE, total, items: rows.slice((page - 1) * SCHOOL_PAGE_SIZE, page * SCHOOL_PAGE_SIZE) };
  }

  const fiscalYear = (date) => {
    const m = String(date || "").match(/^(\d{4})[-/.](\d{1,2})/);
    if (!m) return 0;
    const y = +m[1], mo = +m[2];
    return mo >= 4 ? y : y - 1;
  };
  const sameYearLabel = (y) => (y ? y + "年度" : "年度不明");

  function rowOf(m, selfId, byId) {
    const won = m.winner_id === selfId || m.winner_partner_id === selfId;
    const wo = !!m.is_walkover;
    const oppId = won ? m.loser_id : m.winner_id;
    const opp = oppId ? byId.get(oppId) : null;
    const ownMainId = won ? m.winner_id : m.loser_id;
    const ownPartnerId = won ? m.winner_partner_id : m.loser_partner_id;
    const mateId = selfId === ownMainId ? ownPartnerId : ownMainId;
    const mate = mateId ? byId.get(mateId) : null;
    const ownMainName = won ? m.winner_main_name : m.loser_main_name;
    const ownPartnerName = won ? m.winner_partner_name : m.loser_partner_name;
    const opponentMain = won ? m.loser_main_name : m.winner_main_name;
    const opponentPartner = won ? m.loser_partner_name : m.winner_partner_name;
    const opponentName = opponentPartner ? [opponentMain, opponentPartner].filter(Boolean).join("・") : (won ? m.loser_name : m.winner_name);
    const ownSide = won ? "winner" : "loser", opposite = won ? "loser" : "winner";
    const allowOpponentDisplay = (!oppId || !!opp) && (!m[opposite+"_partner_id"] || byId.has(m[opposite+"_partner_id"]));
    const displayTeam = allowOpponentDisplay || m[opposite+"_display_team"] === undefined ? m.opp_team : m[opposite+"_team"];
    const hasScore = !wo && (m.winner_sets || 0) > (m.loser_sets || 0);
    const winnerSlot = m.winner_slot || (m.winner_id && m.winner_id === m.player1_id ? 1 :
      m.winner_id && m.winner_id === m.player2_id ? 2 : 0);
    const first = (winnerSlot === 1) === won;
    const sets = hasScore && winnerSlot && Array.isArray(m.sets)
      ? m.sets.filter(s => Array.isArray(s) && s.length === 2).map(s => first ? s[0] + "-" + s[1] : s[1] + "-" + s[0]) : [];
    return {
      round: String(m.round || ""),
      result: wo ? (won ? "walkover_win" : "withdrew") : (won ? "win" : "loss"),
      opp_name: String((allowOpponentDisplay && m[opposite+"_display_name"]) || opponentName || "").trim(),
      opp_team: String(displayTeam || "").trim() || "所属不明",
      opp_pid: opp ? opp.pid : null,
      partner_name: String((mate && m[ownSide+(selfId === ownMainId ? "_display_partner_name" : "_display_main_name")] ||
        (selfId === ownMainId ? ownPartnerName : ownMainName)) || "").trim(),
      partner_pid: mate ? mate.pid : null,
      score: hasScore ? (won ? (m.winner_sets || 0) + "-" + (m.loser_sets || 0) : (m.loser_sets || 0) + "-" + (m.winner_sets || 0)) : null,
      sets,
    };
  }

  // 選手1人のページ。pid が無い・統合済みなら null
  function playerPage(pid) {
    const { byPid, byId, list, historicalMatchIds, tournaments } = all();
    const me = byPid.get(String(pid || ""));
    if (!me) return null;
    const full = db.getPlayer(me.id);
    if (!full || full.merged_into) return null;
    // 一覧と詳細で同じ公開範囲を使う。
    const tournamentById = new Map(tournaments.map(t => [t.id, t]));
    const publicIds = new Set(tournaments.filter(isPublicTournament).map(t => t.id));
    const matches = directoryMatchesOf(full, publicIds, historicalMatchIds);
    const configs = new Map();
    const configOf = tid => {
      if (!configs.has(tid)) {
        configs.set(tid, eventTypes(tournamentById.get(tid)?.event_config));
      }
      return configs.get(tid);
    };
    // 大会ごと(同じ大会・同じ種目)にまとめる。大会の並びは日付の新しい順、中は回戦順
    const groups = new Map();
    matches.forEach(m => {
      const key = m.tournament_id + "|" + (m.event || "");
      if (!groups.has(key)) groups.set(key, { label: String(m.tournament_label || m.tournament_name || "大会"), event: String(m.event || ""), date: String(m.tournament_date || ""), tid: m.tournament_id, ms: [] });
      groups.get(key).ms.push(m);
    });
    const gl = [...groups.values()].map(g => ({ ...g, kind: eventKind(g.event, configOf(g.tid).get(g.event), g.ms) }))
      .sort(compareEventGroups);
    // 回戦の若い順(1回戦→決勝)。round_order は決勝が小さい数なので大きい方から並べる
    gl.forEach(g => g.ms.sort((a, b) => {
      const historical = a.result_source === "historical_pdf" && b.result_source === "historical_pdf";
      return (historical ? (a.round_order || 0) - (b.round_order || 0) : (b.round_order || 0) - (a.round_order || 0))
        || (a.match_no || 0) - (b.match_no || 0);
    }));
    const years = new Map();   // 年度 → { tournaments:Set, wins, losses }
    matches.forEach(m => {
      const y = fiscalYear(m.tournament_date);
      const e = years.get(y) || { tids: new Set(), wins: 0, losses: 0 };
      e.tids.add(m.tournament_id);
      if (!m.is_walkover) {
        if (m.winner_id === me.id || m.winner_partner_id === me.id) e.wins++;
        else if (m.loser_id === me.id || m.loser_partner_id === me.id) e.losses++;
      }
      years.set(y, e);
    });
    const yl = [...years.entries()].sort((a, b) => b[0] - a[0]).map(([y, e]) => ({ year: sameYearLabel(y), tournaments: e.tids.size, wins: e.wins, losses: e.losses }));
    const wins = yl.reduce((s, y) => s + y.wins, 0), losses = yl.reduce((s, y) => s + y.losses, 0);
    const mates = me.team && !isIndividualTeam(me.team) ? list.filter(p => p.team === me.team && p.pid !== me.pid).sort((a, b) => (a.kana || a.name).localeCompare(b.kana || b.name, "ja")).slice(0, 12).map(p => ({ pid: p.pid, name: p.name })) : [];
    const tournamentAppearances = summarizeAppearances(db, matches.map(m => ({
      id: m.tournament_id, name: m.tournament_name, date: m.tournament_date,
    })));
    const out = Object.assign(pub(me), {
      wins, losses, appearances: tournamentAppearances.total, tournament_appearances: tournamentAppearances.by_tournament, years: yl,
      tournaments: gl.map(g => ({
        key: pidOf("tournament:" + g.tid), label: g.label, event: g.event, date: g.date,
        year: sameYearLabel(fiscalYear(g.date)), kind: g.kind,
        rows: g.ms.map(m => rowOf(m, me.id, byId)),
      })),
      same_school: mates,
    });
    return out;
  }

  // 大会の一覧(年度つき)。大会そのものの公開設定を使う。
  function listTournaments(filterTournament = isPublicTournament) {
    const rows = all().tournaments.filter(filterTournament);
    const out = [];
    rows.forEach(t => {
      const label = db.tournamentLabel(t.name, t.date);
      out.push({ label, year: sameYearLabel(fiscalYear(t.date)), date: String(t.date || ""), _y: fiscalYear(t.date) });
    });
    out.sort((a, b) => b.date.localeCompare(a.date));
    return { items: out.slice(0, 200).map(o => ({ label: o.label, year: o.year, date: o.date })) };
  }

  function _reset() { cache = null; secret = null; statCache = null; }
  return { listPlayers, listSchools, playerPage, listTournaments, pidOf, _reset };
}

module.exports = { create, kanaRowOf, INDIVIDUAL_LABEL, isIndividualTeam, PAGE_SIZE, SCHOOL_PAGE_SIZE, LIST_TOP_KEYS, LIST_KEYS, DETAIL_KEYS, GROUP_KEYS, ROW_KEYS };
