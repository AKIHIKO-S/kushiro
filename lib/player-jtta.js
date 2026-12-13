"use strict";

// 日本卓球協会(JTTA Park)の選手登録と、KTTAの選手を紐づける記録。
//
// 方針(2026-12-13 オーナー決定):
//  - 分かる人の分だけ紐づける。他支部などで分からない人は全員「未確認」(行が無い=未確認)。
//  - 状態は「確認済」と「未確認」の2つだけ。IDを入れただけでは確認済にならず、運営がJTTA Parkで見て自分でチェックする。
//  - IDの書式は未確認なので厳密に検証しない(前後の空白除去・全角数字の半角化・重複IDの警告だけ)。
//  - JTTA Parkの氏名・ふりがなが正式な表記(2026-12-13 オーナー指示)。別項目では持たず、一括取込で選手DBの氏名・ふりがなを更新する。
//    jtta_name / jtta_furigana 列は初期の設計で作った名残で、今は使わない(後方互換のため表には残す)。
//  - 公開画面・公開API・選手名鑑・観戦のどこにも出さない。
//    players 表には列を足さず別表に置く。SELECT * で選手行を返す経路から混ざらないようにするため。

const MAX_ID = 64;
const MAX_NAME = 80;
const MAX_FURIGANA = 120;
const MAX_IMPORT_ROWS = 5000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS player_jtta (
    player_id TEXT PRIMARY KEY,
    jtta_id TEXT NOT NULL DEFAULT '',
    jtta_name TEXT NOT NULL DEFAULT '',
    jtta_furigana TEXT NOT NULL DEFAULT '',
    verified INTEGER NOT NULL DEFAULT 0,
    verified_at TEXT NOT NULL DEFAULT '',
    verified_by TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  )`,
  "CREATE INDEX IF NOT EXISTS idx_player_jtta_id ON player_jtta(jtta_id) WHERE jtta_id <> ''",
];

// 前後の空白を除き、全角数字だけ半角にする(他の文字は触らない)。
function normalizeId(raw) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .trim();
}
function cleanText(raw, max) {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[ 　]+/g, " ").trim().slice(0, max);
}
// 突合用: 全半角・空白・大小・ひらがな/カタカナの差を吸収する
function matchKey(raw) {
  return String(raw ?? "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase()
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
}
// JTTAの会員IDは9桁の半角数字(2026-12-13 オーナー確認)。違っても保存はでき、警告だけ出す。
const idFormatOk = (id) => /^[0-9]{9}$/.test(id);
const toHira = (raw) => String(raw ?? "").replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
const stripSpace = (raw) => String(raw ?? "").normalize("NFKC").replace(/[\s　]+/g, "");
function todayJst() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
}

function create(sqlite, hooks = {}) {
  for (const statement of SCHEMA) sqlite.prepare(statement).run();
  // 氏名の照合キー: 空白除去・全半角・旧字の畳み込み(選手DBの名寄せと同じ規則)
  const nameKey = (raw) => matchKey(hooks.foldName ? hooks.foldName(String(raw ?? "").replace(/\s+/g, "")) : raw);
  const q = {
    get: sqlite.prepare("SELECT * FROM player_jtta WHERE player_id = ?"),
    insert: sqlite.prepare(`INSERT INTO player_jtta (player_id, jtta_id, jtta_name, jtta_furigana, verified, verified_at, verified_by)
      VALUES (@player_id, @jtta_id, @jtta_name, @jtta_furigana, @verified, @verified_at, @verified_by)`),
    update: sqlite.prepare(`UPDATE player_jtta SET jtta_id=@jtta_id, jtta_name=@jtta_name, jtta_furigana=@jtta_furigana,
      verified=@verified, verified_at=@verified_at, verified_by=@verified_by, updated_at=datetime('now','localtime')
      WHERE player_id=@player_id`),
    remove: sqlite.prepare("DELETE FROM player_jtta WHERE player_id = ?"),
    player: sqlite.prepare("SELECT id, name, merged_into FROM players WHERE id = ?"),
    sameId: sqlite.prepare(`SELECT j.player_id AS id, p.name AS name, p.player_no AS player_no FROM player_jtta j
      JOIN players p ON p.id = j.player_id
      WHERE j.jtta_id <> '' AND UPPER(j.jtta_id) = UPPER(?) AND j.player_id <> ? AND COALESCE(p.merged_into,'') = ''`),
    verifiedIds: sqlite.prepare(`SELECT j.player_id AS id FROM player_jtta j JOIN players p ON p.id = j.player_id
      WHERE j.verified = 1 AND j.jtta_id <> '' AND COALESCE(p.merged_into,'') = ''`),
    linkedIds: sqlite.prepare(`SELECT j.player_id AS id FROM player_jtta j JOIN players p ON p.id = j.player_id
      WHERE j.jtta_id <> '' AND COALESCE(p.merged_into,'') = ''`),
    roster: sqlite.prepare(`SELECT id, name, furigana, team, player_no FROM players WHERE COALESCE(merged_into,'') = ''`),
    move: sqlite.prepare("UPDATE player_jtta SET player_id=? WHERE player_id=?"),
  };

  const shape = row => row ? {
    jtta_id: row.jtta_id,
    verified: !!row.verified && !!row.jtta_id, verified_at: row.verified ? row.verified_at : "",
    verified_by: row.verified ? row.verified_by : "",
  } : { jtta_id: "", verified: false, verified_at: "", verified_by: "" };

  const get = playerId => shape(q.get.get(String(playerId || "")));
  const duplicatesOf = (jttaId, exceptPlayerId) => {
    const id = normalizeId(jttaId);
    return id ? q.sameId.all(id, String(exceptPlayerId || "")) : [];
  };

  // 1人分を保存する。指定が無い項目は現状を保つ。変化が無ければ何も書かない(履歴を汚さない)。
  function set(playerId, input = {}, actor = "") {
    const player = q.player.get(String(playerId || ""));
    if (!player) return { error: "選手が見つかりません", status: 404 };
    if (player.merged_into) return { error: "統合済みの選手には登録できません", status: 400 };
    const cur = q.get.get(player.id);
    const next = {
      player_id: player.id,
      jtta_id: input.jtta_id === undefined ? (cur?.jtta_id || "") : normalizeId(input.jtta_id),
      jtta_name: "", jtta_furigana: "",
      verified: cur?.verified ? 1 : 0,
      verified_at: cur?.verified_at || "",
      verified_by: cur?.verified_by || "",
    };
    if (next.jtta_id.length > MAX_ID) return { error: "JTTA IDが長すぎます(" + MAX_ID + "文字まで)", status: 400 };
    if (input.verified !== undefined && typeof input.verified !== "boolean" && input.verified !== 0 && input.verified !== 1) {
      return { error: "確認済みの指定が正しくありません", status: 400 };
    }
    // IDを消した保存では、チェックも一緒に外す(確認済みのまま残さない)。
    const clearingId = input.jtta_id !== undefined && !next.jtta_id;
    const wantVerified = clearingId ? false : input.verified === undefined ? !!cur?.verified : !!input.verified;
    if (wantVerified && !next.jtta_id) return { error: "JTTA IDを入れてから確認済みにしてください", status: 400 };
    if (!next.jtta_id || !wantVerified) {
      // IDを消したらチェックも外す。チェックを外したら確認日・確認者も消す。
      next.verified = 0; next.verified_at = ""; next.verified_by = "";
    } else {
      // 確認日・確認者は自動記録。新しく確認した時か、確認したIDを差し替えた時に付け直す。
      const idChanged = !cur || cur.jtta_id !== next.jtta_id;
      if (!cur?.verified || idChanged || !next.verified_at) {
        next.verified_at = todayJst(); next.verified_by = String(actor || "").slice(0, 40);
      }
      next.verified = 1;
    }
    const empty = !next.jtta_id;
    const same = cur && ["jtta_id", "verified", "verified_at", "verified_by"].every(k => cur[k] === next[k]);
    let changed = false;
    if (empty) { if (cur) { q.remove.run(player.id); changed = true; } }
    else if (!cur) { q.insert.run(next); changed = true; }
    else if (!same) { q.update.run(next); changed = true; }
    const warnings = [];
    const dup = duplicatesOf(next.jtta_id, player.id);
    if (dup.length) warnings.push({ type: "duplicate_id", players: dup });
    if (next.jtta_id && !idFormatOk(next.jtta_id)) warnings.push({ type: "format", message: "形式が違います(JTTAの会員IDは9桁の半角数字です)" });
    return { ok: true, changed, jtta: get(player.id), warnings };
  }

  // 一覧の状態タグ・絞り込み用。選手IDだけを返す(JTTA IDそのものは返さない)。
  function summary() {
    return { verified: q.verifiedIds.all().map(r => r.id), linked: q.linkedIds.all().map(r => r.id) };
  }

  // ── 一括取込 ──
  // 表の氏名・ふりがなはJTTA Parkの正式な表記。選手を探す順は
  //  1) すでにそのJTTA IDで紐づいている選手  2) 氏名もふりがなも一致する選手(1人なら自動)
  //  3) 氏名だけ・ふりがなだけ一致する候補(表記が違う可能性。運営が選ぶ)  4) 見つからない
  // 紐づけると、選手DBの氏名・ふりがなをJTTAの表記へ更新する(変更前後をプレビューに出す)。
  const changesOf = (p, row) => {
    const c = {};
    if (stripSpace(p.name) !== stripSpace(row.name)) c.name = [p.name || "", row.name];
    if (matchKey(p.furigana) !== matchKey(row.furigana)) c.furigana = [p.furigana || "", row.furigana];
    return c;
  };
  function previewRows(rows) {
    const list = Array.isArray(rows) ? rows.slice(0, MAX_IMPORT_ROWS) : [];
    const roster = q.roster.all();
    const byBoth = new Map(), byName = new Map(), byFuri = new Map(), byJtta = new Map();
    const add = (m, k, p) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(p); };
    for (const p of roster) {
      add(byName, nameKey(p.name), p); add(byFuri, matchKey(p.furigana), p);
      if (p.furigana) add(byBoth, nameKey(p.name) + "|" + matchKey(p.furigana), p);
      const cur = q.get.get(p.id);
      if (cur?.jtta_id) add(byJtta, cur.jtta_id.toUpperCase(), p);
    }
    const slim = p => ({ id: p.id, name: p.name, furigana: p.furigana, team: p.team, player_no: p.player_no });
    const idCount = new Map();
    const parsed = list.map((r, i) => {
      const row = { index: i, name: cleanText(r?.name, MAX_NAME), furigana: toHira(cleanText(r?.furigana, MAX_FURIGANA)), jtta_id: normalizeId(r?.jtta_id) };
      if (row.jtta_id) { const k = row.jtta_id.toUpperCase(); idCount.set(k, (idCount.get(k) || 0) + 1); }
      return row;
    });
    const claimed = new Map();   // 選手ID -> 先に割り当てた行
    return parsed.map(row => {
      const out = { ...row, status: "", reason: "", candidates: [], notes: [] };
      if (!row.name || !row.furigana || !row.jtta_id) {
        out.status = "invalid"; out.notes.push("氏名・ふりがな・JTTA IDのどれかが空です"); return out;
      }
      if (row.jtta_id.length > MAX_ID) { out.status = "invalid"; out.notes.push("JTTA IDが長すぎます"); return out; }
      if (idCount.get(row.jtta_id.toUpperCase()) > 1) out.notes.push("同じJTTA IDが表の中に複数あります");
      if (!idFormatOk(row.jtta_id)) { out.notes.push("形式が違います(会員IDは9桁の半角数字)"); out.id_format_warning = true; }
      let found = byJtta.get(row.jtta_id.toUpperCase()) || [];
      let reason = "id";
      if (found.length !== 1) { found = byBoth.get(nameKey(row.name) + "|" + matchKey(row.furigana)) || []; reason = "both"; }
      if (found.length === 1) {
        const target = found[0];
        if (claimed.has(target.id)) {
          out.status = "invalid"; out.notes.push((claimed.get(target.id) + 1) + "行目と同じ選手です。先の行だけを使います"); return out;
        }
        claimed.set(target.id, row.index);
        out.status = "match"; out.reason = reason; out.player = slim(target); out.candidates = [slim(target)];
        out.changes = changesOf(target, row);
        const cur = q.get.get(target.id);
        if (cur?.jtta_id && cur.jtta_id.toUpperCase() === row.jtta_id.toUpperCase()) out.notes.push("すでに同じIDで登録済み");
        else if (cur?.jtta_id) out.notes.push("今のID(" + cur.jtta_id + ")から変わります");
        if (duplicatesOf(row.jtta_id, target.id).length) out.notes.push("このIDを別の選手が使っています");
        return out;
      }
      if (found.length > 1) { out.status = "multiple"; out.reason = "both"; out.candidates = found.map(slim); return out; }
      // 氏名だけ・ふりがなだけ一致する候補(表記の違いかもしれないので、運営が選ぶ)
      const near = new Map();
      for (const p of (byName.get(nameKey(row.name)) || [])) near.set(p.id, p);
      for (const p of (byFuri.get(matchKey(row.furigana)) || [])) near.set(p.id, p);
      if (near.size) {
        out.status = "multiple"; out.reason = "near";
        out.candidates = [...near.values()].slice(0, 8).map(p => ({ ...slim(p), changes: changesOf(p, row) }));
        return out;
      }
      out.status = "none";
      return out;
    });
  }

  // 同名複数・表記違いの行は choices[行番号]=選手ID で選ばれたものだけ紐づける。書き込みは1回のトランザクション。
  function importApply(rows, { choices = {}, markVerified = false, actor = "" } = {}) {
    const preview = previewRows(rows);
    const result = { applied: 0, unchanged: 0, renamed: 0, skipped_multiple: 0, unmatched: 0, invalid: 0, warnings: [] };
    const targets = [];
    const taken = new Set();
    for (const r of preview) {
      if (r.status === "none") { result.unmatched++; continue; }
      if (r.status === "invalid") { result.invalid++; continue; }
      let playerId = null;
      if (r.status === "match") playerId = r.player.id;
      else if (r.status === "multiple") {
        const pick = String(choices?.[r.index] ?? "");
        if (r.candidates.some(c => c.id === pick)) playerId = pick;
        else { result.skipped_multiple++; continue; }
      }
      if (taken.has(playerId)) { result.invalid++; continue; }
      taken.add(playerId);
      targets.push({ playerId, row: r });
    }
    sqlite.transaction(() => {
      for (const { playerId, row } of targets) {
        const cur = q.get.get(playerId);
        const sameId = cur?.jtta_id && cur.jtta_id.toUpperCase() === row.jtta_id.toUpperCase();
        // 取込だけでは確認済みにしない。同じIDのままなら今の確認状態を保つ。
        const verified = markVerified === true ? true : !!(sameId && cur.verified);
        const r = set(playerId, { jtta_id: row.jtta_id, verified }, actor);
        if (r.error) { result.invalid++; continue; }
        // JTTA Parkの表記が正。違っていれば選手DBの氏名・ふりがなを更新する。
        const full = hooks.getPlayer ? hooks.getPlayer(playerId) : null;
        let renamed = false;
        if (full && hooks.updateNames && (stripSpace(full.name) !== stripSpace(row.name) || matchKey(full.furigana) !== matchKey(row.furigana))) {
          hooks.updateNames(playerId, { name: row.name, furigana: row.furigana }); renamed = true; result.renamed++;
        }
        if (r.changed || renamed) result.applied++; else result.unchanged++;
        if (r.warnings.length) result.warnings.push({ index: row.index, type: "duplicate_id" });
      }
    })();
    return result;
  }

  // マージ(重複選手の結合)で、残す側に登録が無ければ統合元の登録を引き継ぐ。取り消しで元へ戻す。
  function moveOnMerge(survivorId, dupId) {
    if (!q.get.get(dupId) || q.get.get(survivorId)) return false;
    q.move.run(survivorId, dupId);
    return true;
  }
  function moveBack(survivorId, dupId) {
    if (!q.get.get(survivorId) || q.get.get(dupId)) return false;
    q.move.run(dupId, survivorId);
    return true;
  }

  return { get, set, summary, duplicatesOf, previewRows, importApply, moveOnMerge, moveBack, normalizeId };
}

module.exports = { create, normalizeId, matchKey, MAX_IMPORT_ROWS };
