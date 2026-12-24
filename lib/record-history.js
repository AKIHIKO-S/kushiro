// 運営のHTTP操作で大会・選手・申込・試合が変わったとき、SQLiteのトリガーで更新者と日時を記録する。
const { AsyncLocalStorage } = require("node:async_hooks");
const { randomUUID } = require("node:crypto");
const context = new AsyncLocalStorage();

const RECORDS = {
  tournament: ["tournaments", "name date venue status level description category organizer public_view_enabled court_count court_rows court_cols hq_position numbering_origin enforce_referee_rule event_config field_config entries_open entry_deadline entry_deadline_time entry_capacity entry_options entry_events entry_max_events entry_payment_note entry_suggest_players compare_tournament_id"],
  player: ["players", "name furigana team branch gender category note member_id player_no merged_into name_aliases birth_date"],
  submission: ["entry_submissions", "team_name contact_name contact_email contact_tel total_amount payload_json entrant_ids"],
  entrant: ["entrants", "name furigana team region category gender event status fee division player_id partner_player_id partner_name partner_furigana partner_team team_members extra_json submission_id"],
  match: ["matches", "event round round_order historical_round player1_id player1_name player1_team player2_id player2_name player2_team winner_id loser_id winner_name loser_name winner_team loser_team winner_sets loser_sets sets_json tie_results is_walkover historical_winner_partner_id historical_loser_partner_id public_player_history review_state pending_result status"],
};

function recordRequest(resolveActor, next) {
  return context.run({ id: randomUUID(), resolveActor }, next);
}

function installRecordHistory(sql) {
  const actor = () => context.getStore()?.resolveActor();
  sql.function("history_actor_role", () => actor()?.role || "");
  sql.function("history_actor_id", () => actor()?.id || "");
  sql.function("history_request_id", () => context.getStore()?.id || "");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS record_history (
      seq INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      record_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      UNIQUE (kind, record_id, request_id, action)
    );
    CREATE INDEX IF NOT EXISTS record_history_recent ON record_history(kind, record_id, seq DESC);
  `);
  const insert = (kind, id, action) => `INSERT OR IGNORE INTO record_history(kind,record_id,action,actor_role,actor_id,request_id)
    SELECT '${kind}',${id},${action},history_actor_role(),history_actor_id(),history_request_id()
    WHERE COALESCE(${id},'')<>'' AND history_actor_role()<>'' AND (${action}<>'edit' OR NOT EXISTS (
      SELECT 1 FROM record_history WHERE kind='${kind}' AND record_id=${id}
      AND request_id=history_request_id() AND action='record'
    ));`;
  const trigger = (label, table, event, condition, body) => sql.exec(`
    CREATE TEMP TRIGGER history_${label} AFTER ${event} ON main.${table}
    WHEN history_actor_role()<>'' ${condition ? "AND (" + condition + ")" : ""}
    BEGIN ${body} END;`);
  // TEMP: 運営アプリの接続だけで記録する。バックアップ・復元・原本の取込ツールに関数を要求しない。
  for (const [kind, [table, fields]] of Object.entries(RECORDS)) {
    const columns = new Set(sql.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    const tracked = fields.split(" ").filter(c => columns.has(c));
    const compared = tracked.map(c => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
    const created = kind === "match" ? "NEW.status='completed'" : "";
    const relevant = kind === "match" ? `(NEW.status='completed' OR OLD.status='completed') AND (${compared})` : compared;
    const updated = kind === "match" ? "CASE WHEN OLD.status IS NOT 'completed' AND NEW.status='completed' THEN 'record' ELSE 'edit' END" : "'edit'";
    const parent = (row) => kind === "entrant" ? insert("submission", row + ".submission_id", "'edit'") : "";
    // 申込は出場行が先に作られる場合がある。同じ受付の記録だけを二重に表示しない。
    const coalesceCreation = kind === "submission" ?
      "DELETE FROM record_history WHERE kind='submission' AND record_id=NEW.id AND request_id=history_request_id() AND action='edit';" : "";
    trigger(kind + "_insert", table, "INSERT", created, insert(kind, "NEW.id", "'record'") + coalesceCreation + parent("NEW"));
    trigger(kind + "_update", table, "UPDATE OF " + tracked.join(","), relevant, insert(kind, "NEW.id", updated) + parent("NEW"));
    trigger(kind + "_delete", table, "DELETE", kind === "match" ? "OLD.status='completed'" : "",
      insert(kind, "OLD.id", "'delete'") + parent("OLD"));
  }
  // 所属履歴だけを直した場合も、個人明細の編集履歴へ出す。
  for (const [suffix,event,row] of [["insert","INSERT","NEW"],["update","UPDATE","NEW"],["delete","DELETE","OLD"]]) {
    trigger("affiliations_" + suffix, "affiliations", event, "", insert("player", row + ".player_id", "'edit'"));
  }
  // JTTA Park登録の変更も同じ選手の編集履歴へ出す(中身は記録せず、いつ誰が直したかだけ)。表が無い古い接続では何もしない。
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='player_jtta'").get()) {
    for (const [suffix,event,row] of [["insert","INSERT","NEW"],["update","UPDATE","NEW"],["delete","DELETE","OLD"]]) {
      trigger("player_jtta_" + suffix, "player_jtta", event, "", insert("player", row + ".player_id", "'edit'"));
    }
  }
  const recent = sql.prepare(`SELECT action,actor_role,actor_id,at FROM record_history WHERE kind=? AND record_id=? ORDER BY seq DESC LIMIT 20`);
  const first = sql.prepare(`SELECT action,actor_role,actor_id,at FROM record_history WHERE kind=? AND record_id=? AND action='record' ORDER BY seq LIMIT 1`);
  const editing = sql.prepare(`SELECT action,actor_role,actor_id,at FROM record_history
    WHERE kind=?1 AND record_id=?2 AND (action<>'record' OR seq>(
      SELECT MIN(seq) FROM record_history WHERE kind=?1 AND record_id=?2 AND action='record'
    )) ORDER BY seq DESC LIMIT 1`);
  return (kind, id) => {
    if (!Object.hasOwn(RECORDS, kind) || typeof id !== "string" || !id || id.length > 128) return null;
    const rows = recent.all(kind,id);
    return { recorded: first.get(kind,id) || null, edited: editing.get({ 1:kind, 2:id }) || null, rows };
  };
}

module.exports = { recordRequest, installRecordHistory };
