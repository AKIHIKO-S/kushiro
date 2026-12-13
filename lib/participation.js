// 年度の参加記録(「参加した」だけの記録)の取り込み・取り消し・集計。2026-12-03 オーナー依頼。
// 試合・勝敗・Elo・公開ページの戦績・entrants には一切触れない。別テーブル participation_records に入れる。
//  - 取り込みファイルは大会ごとに固定ID(ext_id)を持つ。同じ大会をもう一度入れると、その大会の記録を丸ごと置き換える(増えない)
//  - 取り消し = 大会単位の削除
//  - 選手DBの選手は参照しない(player_id を持たない)。突き合わせは表示のたびに行う(番号→氏名の順)。
//    同姓同名・表記ゆれは自動で確定せず「選べない」に数える。選手DBに無い人を新しく作らない
//  - 氏名は管理画面の中だけ。集計(stats)に氏名は含めない
"use strict";

const FORMAT = "ktta-participation-v1";
const MAX_TOURNAMENTS = 60;
const MAX_RECORDS = 20000;
const CATEGORIES = ["小学", "中学", "高校", "小中高", "一般"];
const TYPES = ["singles", "doubles", "mixed", "team"];

const str = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);
const squash = (v) => String(v || "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();

// 取り込みファイルを検査して整える。壊れていれば {error}
function normalizePayload(payload, nameKey) {
  if (!payload || payload.format !== FORMAT) return { error: "参加記録の取り込みファイルではありません(format が違います)" };
  const season = str(payload.season, 4);
  if (!/^20\d\d$/.test(season)) return { error: "年度(season)が正しくありません" };
  const ts = Array.isArray(payload.tournaments) ? payload.tournaments : [];
  if (!ts.length || ts.length > MAX_TOURNAMENTS) return { error: "大会の数が正しくありません" };
  const out = [], ids = new Set();
  let total = 0, skipped = 0;
  for (const t of ts) {
    const ext_id = str(t && t.id, 60), name = str(t && t.name, 80), date = str(t && t.date, 10);
    if (!/^[A-Za-z0-9._-]{3,60}$/.test(ext_id) || ids.has(ext_id)) return { error: "大会IDが不正か重複しています" };
    if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "大会名か開催日がありません: " + ext_id };
    ids.add(ext_id);
    const seen = new Set(), records = [];
    for (const r of Array.isArray(t.records) ? t.records : []) {
      if (++total > MAX_RECORDS) return { error: "記録が多すぎます" };
      const nm = str(r && r.name, 40), event = str(r && r.event, 60), team = str(r && r.team, 60);
      const nk = nm ? nameKey(nm) : "";
      if (!nk || !event) { skipped++; continue; }
      const dk = nk + "|" + squash(event) + "|" + squash(team);
      if (seen.has(dk)) { skipped++; continue; }
      seen.add(dk);
      const category = CATEGORIES.includes(r.category) ? r.category : "";
      const gender = r.gender === "male" || r.gender === "female" ? r.gender : "";
      const player_no = /^\d{6}$/.test(String(r.player_no || "")) ? String(r.player_no) : "";
      records.push({ name: nm, name_key: nk, dedup_key: dk, furigana: str(r.furigana, 60), team, event,
        event_type: TYPES.includes(r.type) ? r.type : "", grade: str(r.grade, 6), category, gender,
        category_inferred: r.category_inferred ? 1 : 0, gender_inferred: r.gender_inferred ? 1 : 0, player_no });
    }
    out.push({ ext_id, name, date, records });
  }
  return { season, tournaments: out, skipped };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS participation_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    season TEXT NOT NULL, ext_id TEXT NOT NULL, tournament_name TEXT NOT NULL, tournament_date TEXT NOT NULL,
    event TEXT NOT NULL, event_type TEXT DEFAULT '', name TEXT NOT NULL, name_key TEXT NOT NULL, furigana TEXT DEFAULT '',
    team TEXT DEFAULT '', grade TEXT DEFAULT '', category TEXT DEFAULT '', gender TEXT DEFAULT '',
    category_inferred INTEGER DEFAULT 0, gender_inferred INTEGER DEFAULT 0, player_no TEXT DEFAULT '', dedup_key TEXT NOT NULL,
    imported_at TEXT DEFAULT (datetime('now','localtime')),
    UNIQUE (ext_id, dedup_key)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_participation_season ON participation_records(season)",
  // 参加記録の大会(固定ID) → アプリの大会 の対応づけ。画面で運営が選んだものだけ入る(大会名からの自動確定はしない)
  "CREATE TABLE IF NOT EXISTS participation_links (ext_id TEXT PRIMARY KEY, tournament_id TEXT NOT NULL UNIQUE, linked_at TEXT DEFAULT (datetime('now','localtime')))",
];

function create(deps) {
  const { sqlite, foldName, normName } = deps;
  const nameKey = (s) => foldName(normName(s));
  for (const ddl of SCHEMA) sqlite.prepare(ddl).run();

  // 選手DBとの突き合わせ(読み取りのみ)。番号が一致して氏名キーも同じ → 番号一致 / 氏名キーが1人だけ → 氏名一致
  // / 2人以上 → 同姓同名(選べない) / 0人 → 選手DBに無し
  function matcher() {
    const byNo = new Map(), byName = new Map();
    for (const p of sqlite.prepare("SELECT id, name, player_no FROM players WHERE merged_into IS NULL").all()) {
      const nk = nameKey(p.name);
      if (p.player_no) byNo.set(String(p.player_no), nk);
      byName.set(nk, (byName.get(nk) || 0) + 1);
    }
    return (r) => {
      if (r.player_no && byNo.get(r.player_no) === r.name_key) return "by_no";
      const n = byName.get(r.name_key) || 0;
      return n === 1 ? "by_name" : n > 1 ? "ambiguous" : "not_found";
    };
  }

  const existingCount = (extId) => sqlite.prepare("SELECT COUNT(*) n FROM participation_records WHERE ext_id=?").get(extId).n;

  function preview(payload) {
    const p = normalizePayload(payload, nameKey);
    if (p.error) return p;
    const match = matcher();
    const tournaments = p.tournaments.map((t) => {
      const people = new Map();
      for (const r of t.records) if (!people.has(r.name_key)) people.set(r.name_key, r);
      const counts = { by_no: 0, by_name: 0, ambiguous: 0, not_found: 0 };
      const ambiguous = [], notFound = [];
      for (const r of people.values()) {
        const m = match(r);
        counts[m]++;
        if (m === "ambiguous") ambiguous.push(r.name);
        if (m === "not_found") notFound.push(r.name);
      }
      return { ext_id: t.ext_id, name: t.name, date: t.date, entries: t.records.length, people: people.size,
        existing: existingCount(t.ext_id), match: counts, ambiguous: ambiguous.slice(0, 200), not_found: notFound.slice(0, 200) };
    });
    return { season: p.season, tournaments, skipped: p.skipped };
  }

  function apply(payload) {
    const p = normalizePayload(payload, nameKey);
    if (p.error) return p;
    const del = sqlite.prepare("DELETE FROM participation_records WHERE ext_id=?");
    const ins = sqlite.prepare(`INSERT INTO participation_records
      (season, ext_id, tournament_name, tournament_date, event, event_type, name, name_key, furigana, team, grade, category, gender, category_inferred, gender_inferred, player_no, dedup_key)
      VALUES (@season, @ext_id, @tournament_name, @tournament_date, @event, @event_type, @name, @name_key, @furigana, @team, @grade, @category, @gender, @category_inferred, @gender_inferred, @player_no, @dedup_key)`);
    const result = { tournaments: [], inserted: 0, replaced: 0 };
    sqlite.transaction(() => {
      for (const t of p.tournaments) {
        const removed = del.run(t.ext_id).changes;
        for (const r of t.records) ins.run({ ...r, season: p.season, ext_id: t.ext_id, tournament_name: t.name, tournament_date: t.date });
        result.tournaments.push({ ext_id: t.ext_id, name: t.name, inserted: t.records.length, replaced: removed });
        result.inserted += t.records.length;
        result.replaced += removed;
      }
    })();
    return result;
  }

  function remove(extId) {
    const id = str(extId, 60);
    if (!id) return { error: "大会を指定してください" };
    const n = sqlite.prepare("DELETE FROM participation_records WHERE ext_id=?").run(id).changes;
    if (n) sqlite.prepare("DELETE FROM participation_links WHERE ext_id=?").run(id);
    return n ? { removed: n } : { error: "その大会の参加記録はありません" };
  }

  // 取り込み済みの大会の一覧と、対応づけ先(アプリの大会)
  function list() {
    return sqlite.prepare(`SELECT r.ext_id, MIN(r.tournament_name) name, MIN(r.tournament_date) date, MIN(r.season) season,
      COUNT(*) entries, COUNT(DISTINCT r.name_key) people, COALESCE(l.tournament_id,'') tournament_id
      FROM participation_records r LEFT JOIN participation_links l ON l.ext_id=r.ext_id GROUP BY r.ext_id ORDER BY date, r.ext_id`).all();
  }

  // 対応づける/外す(tournament_id="" で外す)。1つのアプリの大会には1つの参加記録だけ
  function link(extId, tournamentId) {
    const id = str(extId, 60), tid = str(tournamentId, 80);
    if (!sqlite.prepare("SELECT 1 FROM participation_records WHERE ext_id=? LIMIT 1").get(id)) return { error: "その大会の参加記録はありません" };
    if (!tid) { sqlite.prepare("DELETE FROM participation_links WHERE ext_id=?").run(id); return { ok: true, ext_id: id, tournament_id: "" }; }
    if (!sqlite.prepare("SELECT 1 FROM tournaments WHERE id=?").get(tid)) return { error: "アプリの大会が見つかりません" };
    const other = sqlite.prepare("SELECT ext_id FROM participation_links WHERE tournament_id=? AND ext_id<>?").get(tid, id);
    if (other) return { error: "その大会には、すでに別の参加記録が対応づけられています。先にそちらを外してください" };
    sqlite.prepare("INSERT INTO participation_links (ext_id, tournament_id) VALUES (?,?) ON CONFLICT(ext_id) DO UPDATE SET tournament_id=excluded.tournament_id").run(id, tid);
    return { ok: true, ext_id: id, tournament_id: tid };
  }

  // 統計用の1大会分。申込の選手と合算できるよう、選手DBで氏名が1人だけのときは選手IDを、ほか(同姓同名・DBに無し)は氏名キーを人の識別子にする。
  // 番号では分けない: 同じ氏名の記載が番号の有無で2人に数えられ、年度の実人数が集計表とずれるため。
  function createSourceReader({ includeDetails = false } = {}) {
    const byName = new Map();
    for (const p of sqlite.prepare("SELECT id, name, player_no FROM players WHERE merged_into IS NULL").all()) {
      const nk = nameKey(p.name);
      if (!byName.has(nk)) byName.set(nk, []);
      byName.get(nk).push(p);
    }
    const fields = includeDetails ? "*" : "id, team, name, name_key, furigana, gender, category, event, event_type";
    const rows = sqlite.prepare(`SELECT ${fields} FROM participation_records WHERE ext_id=? ORDER BY id`);
    return extId => rows.all(str(extId, 60)).map((r) => {
      const same = byName.get(r.name_key) || [];
      const player = same.length === 1 ? { id: same[0].id, no: same[0].player_no || "" } : null;
      return { ...r, person_id: player ? player.id : "name:" + r.name_key, person_no: player ? player.no : "" };
    });
  }

  function seasons() {
    return sqlite.prepare("SELECT season, COUNT(DISTINCT ext_id) tournaments, COUNT(*) entries FROM participation_records GROUP BY season ORDER BY season DESC").all();
  }

  // 集計。氏名は含めない。実人数は氏名キー(漢字一致=1人)
  function stats(season) {
    const s = str(season, 4);
    const rows = sqlite.prepare("SELECT * FROM participation_records WHERE season=? ORDER BY tournament_date, ext_id, event").all(s);
    const people = (list) => new Set(list.map((r) => r.name_key)).size;
    const group = (list, keyFn) => {
      const m = new Map();
      for (const r of list) {
        const k = keyFn(r);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(r);
      }
      return m;
    };
    const byT = [...group(rows, (r) => r.ext_id)].map(([ext_id, v]) => ({ ext_id, name: v[0].tournament_name, date: v[0].tournament_date, people: people(v), entries: v.length }));
    const byE = [...group(rows, (r) => r.ext_id + "\n" + r.event)].map(([, v]) => ({ tournament: v[0].tournament_name, event: v[0].event, people: people(v), entries: v.length }));
    const cat = group(rows, (r) => r.category || "不明");
    const byC = [...CATEGORIES, "不明"].filter((c) => cat.has(c)).map((c) => ({ label: c, people: people(cat.get(c)), entries: cat.get(c).length, inferred: cat.get(c).filter((r) => r.category_inferred).length }));
    const g = group(rows, (r) => r.gender || "unknown");
    const byG = [["male", "男"], ["female", "女"], ["unknown", "不明"]].filter(([k]) => g.has(k)).map(([k, label]) => ({ label, people: people(g.get(k)), entries: g.get(k).length, inferred: g.get(k).filter((r) => r.gender_inferred).length }));
    const byTeam = [...group(rows, (r) => squash(r.team).replace(/中学校$/, "中学").replace(/(高等学校|高校)$/, "高"))]
      .map(([, v]) => {
        const names = new Map();
        for (const r of v) names.set(r.team, (names.get(r.team) || 0) + 1);
        const label = [...names].sort((a, b) => b[1] - a[1])[0][0] || "(所属なし)";
        return { team: label, people: people(v), entries: v.length, tournaments: new Set(v.map((r) => r.ext_id)).size };
      }).sort((a, b) => b.people - a.people || b.entries - a.entries);
    const cnt = new Map();
    for (const v of group(rows, (r) => r.name_key).values()) {
      const n = new Set(v.map((r) => r.ext_id)).size;
      cnt.set(n, (cnt.get(n) || 0) + 1);
    }
    return { season: s, total_people: people(rows), total_entries: rows.length, tournaments: byT, by_event: byE, by_category: byC, by_gender: byG, by_team: byTeam,
      participation_count: [...cnt].sort((a, b) => a[0] - b[0]).map(([n, p]) => ({ n, people: p })) };
  }

  const sourceRows = extId => createSourceReader({ includeDetails: true })(extId);
  return { preview, apply, remove, seasons, stats, list, link, sourceRows, createSourceReader };
}

module.exports = { create, normalizePayload, FORMAT };
