// ═══════════════════════════════════════════════════════
// 卓球大会DB - SQLite layer (標準形式 match records)
// ═══════════════════════════════════════════════════════
// データの保存と集計を担当する。テーブル定義と版の移行に続き、選手・組合せ・試合進行・申込・過去結果・復元を扱う。
// HTTPの入口と権限判定は server.js、画面の操作は public/ に置き、このファイルでは保存内容の整合性を守る。
const Database = require("better-sqlite3");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const databaseRestore = require("./lib/database-restore");
const entryMailRecovery = require("./lib/entry-mail-recovery");
const { mulberry32, shuffle, randomSeed } = require("./lib/rng");
const { historicalRoundView } = require("./lib/historical-rounds");
const { summarizeAppearances } = require("./lib/player-appearances");
const { eventKind, eventTypes, compareEventGroups } = require("./lib/player-history-order");
const TTTieOrder = require("./public/shared/tie-order");   // 団体戦オーダー検証 (admin と同一実装)
const appMode = require("./app-mode");
const { summarizeEntries, isConfirmedEntry, savedEntryFee } = require("./lib/entry-summary");
const { prepareEntryPlayerLinks, isMiddleSchoolEntry } = require("./lib/entry-player-link");
const { participantFees } = require("./lib/participant-fees");

const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "tournament.db");
const entryMailJournal = entryMailRecovery.createJournal(entryMailRecovery.journalPath(DB_PATH));
const MANUAL_TID = "__manual_records__";
if (DB_PATH !== ":memory:" && fs.lstatSync(path.resolve(DB_PATH) + ".restore-lock", { throwIfNoEntry: false })) {
  throw new Error("復元用の排他ロックが残っているため起動を停止しました。復元状態を確認してください: " + DB_PATH + ".restore-lock");
}
// 新規に指定されたDB_PATHまで「空DBの破損」と扱うと、同じスナップショット置き場の
// 別大会を誤って復元してしまう。起動前に存在した空ファイルだけを復旧対象にする。
const DB_FILE_EXISTED_AT_BOOT = fs.existsSync(DB_PATH);
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
// SQLiteはWALなどに本体の権限を引き継ぐため、初回作成の瞬間から所有者専用にする。
if (!DB_FILE_EXISTED_AT_BOOT && DB_PATH !== ":memory:") {
  fs.closeSync(fs.openSync(DB_PATH, "wx", 0o600));
}
const snapshots = require("./lib/snapshot-storage").snapshotStorage(DB_PATH, process.env.SNAPSHOT_DIR);

// ── DBの原子的差し替え + 起動時 自己修復 ──────────────────────────
// 起動失敗時の生データはSQLiteで加工せず、本体とsidecarを同じprivateな場所へ残す。
function copyPrivateDb(src, dest) {
  const input = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(input);
    if (!st.isFile() || st.nlink !== 1) throw new Error("退避元が通常の単独ファイルではありません");
    const output = fs.openSync(dest, "wx", 0o600);
    try {
      const block = Buffer.allocUnsafe(256 * 1024);
      let n;
      while ((n = fs.readSync(input, block, 0, block.length, null)) > 0) {
        for (let offset = 0; offset < n;) {
          const written = fs.writeSync(output, block, offset, n - offset);
          if (!written) throw new Error("破損DBの退避を完了できませんでした");
          offset += written;
        }
      }
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}
function _snapshotCaptureTime(name) {
  const match = String(name).match(/^(?:auto|manual|prerestore)_(\d{4}-\d\d-\d\d)_(\d\d)-(\d\d)-(\d\d)/);
  return match ? `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z` : "";
}
function _discardRestoreCopy(file) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try { fs.rmSync(file + suffix, { force: true }); } catch (_) {}
  }
}
function _preserveCorruptDb(file) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = `${file}.corrupt-${ts}-${crypto.randomUUID()}`;
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) {
      copyPrivateDb(file + suffix, path.join(dir, path.basename(file) + suffix));
    }
  }
  databaseRestore.syncDirectory(dir);
  databaseRestore.syncDirectory(path.dirname(file));
  return dir;
}
function _inspectBootCopy(file) {
  const dir = fs.mkdtempSync(file + ".boot-check-");
  const working = path.join(dir, path.basename(file));
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) copyPrivateDb(file + suffix, working + suffix);
    }
    let probe;
    try {
      probe = new Database(working);
      probe.pragma("trusted_schema = OFF");
      const integrity = probe.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error("integrity_check=" + integrity);
      if (_looksEmptyButHasSnapshots(probe)) throw new Error("空DBだが安全網が存在します");
    } catch (error) { return error; }
    finally { if (probe?.open) probe.close(); }
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function _recoverDbThenOpen(p, origErr, handle) {
  console.error("[boot] DBを安全に開けません: " + p + " (" + origErr.message + ")");
  const candidates = snapshots.inspect().sort((a, b) =>
    _snapshotCaptureTime(b.name).localeCompare(_snapshotCaptureTime(a.name)) || b.st.mtimeMs - a.st.mtimeMs);
  const latest = candidates[0];
  if (!latest) throw new Error("復旧候補がありません。手動復旧が必要です: " + origErr.message);
  console.error("[boot] 最新候補: " + latest.name + " / 撮影日時: " + _snapshotCaptureTime(latest.name));
  if (process.env.KTTA_RECOVERY_SNAPSHOT !== latest.name) {
    throw new Error("未承認の巻き戻しを防ぐため起動を停止しました。手動で内容と保存日時を確認し、最新候補 "
      + latest.name + " を KTTA_RECOVERY_SNAPSHOT に正確に指定してください");
  }
  const incoming = p + ".incoming-" + crypto.randomUUID();
  let release;
  try {
    release = databaseRestore.acquireRestoreLock(p);
    // closeによる変更より先に、復旧判断前の本体と3種類のsidecarを確実に保存する。
    databaseRestore.prepareRestore(latest.file, incoming);
    const quarantineDirectory = _preserveCorruptDb(p);
    if (handle?.open) handle.close();
    databaseRestore.installPrepared(incoming, p, { quarantineDirectory });
    const restored = new Database(p);
    try {
      if (restored.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("復旧後の整合性検査に失敗しました");
    } catch (error) { restored.close(); throw error; }
    console.error("[boot] 最新候補から復旧しました: " + latest.name + " (撮影日時: " + _snapshotCaptureTime(latest.name) + ")");
    return restored;
  } catch (error) {
    throw new Error("最新候補からの自動復旧を中止しました。古い世代は自動選択しません。手動復旧が必要です: " + error.message);
  } finally {
    _discardRestoreCopy(incoming);
    if (release) release();
  }
}

// 空/不在DBは integrity_check=ok を通ってしまう。KTTAテーブルが無い(=空)のに健全な安全網が
// 存在するなら「本来データがあったのに消えた」とみなす(真の初回起動はスナップ無しなので巻き込まない)。
function _looksEmptyButHasSnapshots(handle) {
  if (!DB_FILE_EXISTED_AT_BOOT) return false; // 初回作成DBは安全網から復元しない。
  let hasTables = 1;   // 取得失敗時は「テーブルあり=通常起動」に倒す(誤復旧を避ける)
  try { hasTables = handle.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name IN ('tournaments','players','matches')").get().c; } catch (e) {}
  if (hasTables >= 1) return false;   // 既存DB(テーブルあり)=通常起動
  return snapshots.inspect().length > 0;
}

// 通常は DB_PATH を「読み書きで」開いて integrity_check。破損(torn/不正)なら安全網から自動復旧。
// 読み書きで開くので残った -wal も正しく適用され、健全DBを誤検知して巻き戻すことが無い。新規/空DBは "ok"。
let sqlite;
// 本体だけではtorn pageを補うWALを無視してしまう。元ファイルを変更しない作業コピーで、
// WAL・rollback journalをSQLite自身に適用させてから復旧が必要かを判断する。
if (DB_FILE_EXISTED_AT_BOOT && DB_PATH !== ":memory:") {
  const failure = _inspectBootCopy(DB_PATH);
  if (failure) sqlite = _recoverDbThenOpen(DB_PATH, failure, null);
}
if (!sqlite) {
  try {
    sqlite = new Database(DB_PATH);
    const integ = (sqlite.pragma("integrity_check", { simple: true }) || "").toString();
    if (integ !== "ok") throw new Error("integrity_check=" + integ);
    if (_looksEmptyButHasSnapshots(sqlite)) throw new Error("空DBだが安全網が存在するため復旧を検証します");
  } catch (e0) {
    sqlite = _recoverDbThenOpen(DB_PATH, e0, sqlite);
  }
}
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("synchronous = NORMAL");   // WAL下では安全。fsync頻度を下げ書込/読込の遅延を低減
sqlite.pragma("busy_timeout = 5000");    // 同時書込時に最大5秒待機しSQLITE_BUSYエラーを回避
sqlite.pragma("foreign_keys = ON");

const uid = () => crypto.randomUUID();

// ── スキーマ ────────────────────────────────────────────
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS players (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    furigana TEXT DEFAULT '',
    team TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    gender TEXT DEFAULT 'male',
    category TEXT DEFAULT 'general',
    note TEXT DEFAULT '',
    appearances INTEGER DEFAULT 0,
    rating INTEGER DEFAULT 1500,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS achievements (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    event TEXT NOT NULL,
    tournament TEXT DEFAULT '',
    place INTEGER NOT NULL,
    type TEXT DEFAULT 'シングルス',
    year INTEGER NOT NULL,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tournaments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    date TEXT DEFAULT '',
    venue TEXT DEFAULT '',
    court_count INTEGER DEFAULT 4,
    status TEXT DEFAULT 'scheduled',
    description TEXT DEFAULT '',
    public_view_enabled INTEGER DEFAULT 0,
    state_json TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    event TEXT NOT NULL DEFAULT '',
    round TEXT NOT NULL DEFAULT '',
    round_order INTEGER DEFAULT 99,
    match_no INTEGER DEFAULT 0,
    winner_id TEXT,
    loser_id TEXT,
    winner_name TEXT DEFAULT '',
    loser_name TEXT DEFAULT '',
    winner_team TEXT DEFAULT '',
    loser_team TEXT DEFAULT '',
    public_player_history INTEGER DEFAULT 0,
    sets_json TEXT DEFAULT '[]',
    winner_sets INTEGER DEFAULT 0,
    loser_sets INTEGER DEFAULT 0,
    played_at TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
    FOREIGN KEY (winner_id) REFERENCES players(id) ON DELETE SET NULL,
    FOREIGN KEY (loser_id) REFERENCES players(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS tournament_players (
    tournament_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    event TEXT DEFAULT '',
    seed INTEGER DEFAULT 0,
    PRIMARY KEY (tournament_id, player_id, event),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  );

  -- entrants: 大会参加選手 (マスタDB players とは完全に独立)
  -- entrant は大会・種目別の参加エントリ。player_id で任意にマスタにリンク可能。
  CREATE TABLE IF NOT EXISTS entrants (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    event TEXT NOT NULL DEFAULT '',
    seed INTEGER DEFAULT 0,
    is_doubles INTEGER DEFAULT 0,

    -- 計算済み表示 (UIで頻用)
    display_name TEXT NOT NULL DEFAULT '',
    display_short TEXT NOT NULL DEFAULT '',

    -- メンバー1
    name TEXT NOT NULL DEFAULT '',
    surname TEXT DEFAULT '',
    given_name TEXT DEFAULT '',
    furigana TEXT DEFAULT '',
    team TEXT DEFAULT '',

    -- メンバー2 (ダブルスのみ使用)
    partner_name TEXT DEFAULT '',
    partner_surname TEXT DEFAULT '',
    partner_given_name TEXT DEFAULT '',
    partner_furigana TEXT DEFAULT '',
    partner_team TEXT DEFAULT '',

    -- 属性
    category TEXT DEFAULT 'general',
    gender TEXT DEFAULT 'male',
    age_group TEXT DEFAULT '',
    region TEXT DEFAULT '',

    -- 任意リンク: マスタDB players へ
    player_id TEXT,
    partner_player_id TEXT,

    status TEXT DEFAULT 'confirmed',
    note TEXT DEFAULT '',

    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime')),

    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE SET NULL,
    FOREIGN KEY (partner_player_id) REFERENCES players(id) ON DELETE SET NULL
  );

  -- Phase4: 申込原本(監査) + 申込者本人の閲覧トークン。
  -- entrants は「1選手1行」に分解されるが、ここに「1回の申込」を丸ごと保存する:
  -- 原本JSON・連絡先・合計額・作成した entrant 群・閲覧トークンのハッシュ。
  -- これにより (1) 漏れ/取り違えの監査・復元、(2) 申込者本人がトークンで閲覧、が可能になる。
  -- 重複に関する判断だけを両方の受付台帳で共有する。申込原本や選手情報には書き込まない。
  CREATE TABLE IF NOT EXISTS entry_pair_reviews (
    tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (tournament_id, fingerprint)
  );
  CREATE TABLE IF NOT EXISTS entry_submissions (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    token_hash TEXT DEFAULT '',
    op_id TEXT DEFAULT '',
    contact_name TEXT DEFAULT '',
    contact_email TEXT DEFAULT '',
    contact_tel TEXT DEFAULT '',
    team_name TEXT DEFAULT '',
    total_amount INTEGER DEFAULT 0,
    entrant_ids TEXT DEFAULT '',
    payload_json TEXT DEFAULT '',
    source TEXT DEFAULT 'form',
    screened_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_submissions_tournament ON entry_submissions(tournament_id);
  CREATE INDEX IF NOT EXISTS idx_submissions_token ON entry_submissions(token_hash);
  CREATE TABLE IF NOT EXISTS entry_receipts (
    tournament_id TEXT NOT NULL,
    op_id TEXT NOT NULL,
    submission_id TEXT NOT NULL REFERENCES entry_submissions(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (tournament_id, op_id)
  );
  CREATE TABLE IF NOT EXISTS entry_edit_receipts (
    submission_id TEXT NOT NULL REFERENCES entry_submissions(id) ON DELETE CASCADE,
    actor TEXT NOT NULL,
    request_id TEXT NOT NULL,
    body_hash TEXT NOT NULL,
    change_group TEXT NOT NULL,
    PRIMARY KEY (submission_id, actor, request_id)
  );
  CREATE TABLE IF NOT EXISTS entry_mail_jobs (
    submission_id TEXT NOT NULL REFERENCES entry_submissions(id) ON DELETE CASCADE,
    recipient TEXT NOT NULL CHECK(recipient IN ('applicant','admin')),
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (submission_id, recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_entry_mail_due ON entry_mail_jobs(state, due_at);
  CREATE TABLE IF NOT EXISTS entry_change_mail_jobs (
    id TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL REFERENCES entry_submissions(id) ON DELETE CASCADE,
    lines_json TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_change_mail_due ON entry_change_mail_jobs(state,due_at);
  CREATE INDEX IF NOT EXISTS idx_change_mail_submission ON entry_change_mail_jobs(submission_id);
  -- Google スプレッドシートへの控え(lib/sheets-backup.js)の送信記録。送った行をそのまま持つので、
  -- 保存と同じトランザクションで固定し、外部通信だけを受付から分離する。
  CREATE TABLE IF NOT EXISTS sheet_backup_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT '',
    rows_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT NOT NULL DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_sheet_backup_t ON sheet_backup_log(tournament_id, status);
  CREATE TABLE IF NOT EXISTS bulk_mail_quota (
    id TEXT PRIMARY KEY,
    consumed_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'reserved'
  );
  CREATE INDEX IF NOT EXISTS idx_bulk_mail_quota_window ON bulk_mail_quota(state, consumed_at);
  -- 申込1件を削除したときの控え。削除前の中身(申込原本・出場者・変更履歴・閲覧トークン)をそのまま持ち、
  -- 後から元に戻せる(restoreDeletedSubmission)。連絡先などPIIを含むので公開APIには出さない。
  CREATE TABLE IF NOT EXISTS deleted_submissions (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    team_name TEXT DEFAULT '',
    entrant_count INTEGER DEFAULT 0,
    reason TEXT DEFAULT '',
    operator TEXT DEFAULT '',
    snapshot_json TEXT NOT NULL DEFAULT '{}',
    deleted_at TEXT DEFAULT (datetime('now','localtime')),
    restored_at TEXT DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_deleted_sub_t ON deleted_submissions(tournament_id, deleted_at);
  -- idx_submissions_opid(op_id列を使う索引)は、既存DBでは op_id を ALTER で足した後でないと
  -- 「no such column: op_id」で失敗するため、ここではなく移行ブロックで ALTER の直後に作成する。

  -- 申込番号トークン → 申込原本(submission) の対応表。1申込に複数トークンを持てる
  -- (部分再送で併合した際、旧トークンと新トークンの両方が同じ submission を指す)。
  -- 平文は保持せず SHA-256 ハッシュのみ。閲覧は submission_id 経由で entrants を引く。
  CREATE TABLE IF NOT EXISTS submission_tokens (
    token_hash TEXT PRIMARY KEY,
    submission_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_submission_tokens_sub ON submission_tokens(submission_id);

  -- 申込後の変更履歴。「誰がいつ何を変えたか」を残し、後から辿れるようにする
  -- (選手の差し替え・出場の取消)。申込者が申込番号で行った操作も、本部が行った操作も同じ台帳に載せる。
  -- before_json/after_json は氏名・所属など変更前後の要点のみ(連絡先などのPIIは載せない)。
  CREATE TABLE IF NOT EXISTS entry_changes (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    submission_id TEXT DEFAULT '',
    entrant_id TEXT DEFAULT '',
    event TEXT DEFAULT '',
    kind TEXT NOT NULL,              -- replace(差し替え) cancel(取消) restore(取消の戻し) edit(修正) contact(連絡先) options(オプション) payment(入金) reprice(料金改定)
    before_json TEXT DEFAULT '',
    after_json TEXT DEFAULT '',
    reason TEXT DEFAULT '',
    actor TEXT DEFAULT 'applicant',  -- 'applicant'(申込者本人) | 'admin'(本部)
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_entry_changes_t ON entry_changes(tournament_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_entry_changes_sub ON entry_changes(submission_id);

  CREATE INDEX IF NOT EXISTS idx_entrants_tournament ON entrants(tournament_id);
  CREATE INDEX IF NOT EXISTS idx_entrants_event ON entrants(tournament_id, event);
  CREATE INDEX IF NOT EXISTS idx_entrants_name ON entrants(name);
  CREATE INDEX IF NOT EXISTS idx_entrants_surname ON entrants(surname);
  CREATE INDEX IF NOT EXISTS idx_entrants_player ON entrants(player_id);

  CREATE INDEX IF NOT EXISTS idx_players_name ON players(name);
  CREATE INDEX IF NOT EXISTS idx_players_team ON players(team);
  CREATE INDEX IF NOT EXISTS idx_players_furigana ON players(furigana);
  CREATE INDEX IF NOT EXISTS idx_achievements_player ON achievements(player_id);
  CREATE INDEX IF NOT EXISTS idx_achievements_player_place ON achievements(player_id, place);
  CREATE INDEX IF NOT EXISTS idx_matches_tournament ON matches(tournament_id);
  CREATE INDEX IF NOT EXISTS idx_matches_winner ON matches(winner_id);
  CREATE INDEX IF NOT EXISTS idx_matches_loser ON matches(loser_id);
  CREATE INDEX IF NOT EXISTS idx_tp_tournament ON tournament_players(tournament_id);

  -- くしろリーグの配置案と確定時名簿
  CREATE TABLE IF NOT EXISTS kushiro_plans (
    tournament_id TEXT PRIMARY KEY REFERENCES tournaments(id) ON DELETE CASCADE,
    payload TEXT NOT NULL
  );
  -- アプリ設定 (VAPID鍵などの key-value)
  CREATE TABLE IF NOT EXISTS app_kv (
    k TEXT PRIMARY KEY,
    v TEXT DEFAULT ''
  );

  -- 認証セッション: 平文トークンはサーバーが発行時に一度返すだけで、DBにはハッシュだけを保持する。
  -- principal_type / principal_id が行単位認可の唯一の主体情報になる。
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    principal_type TEXT NOT NULL,
    principal_id TEXT NOT NULL DEFAULT '',
    scope_json TEXT NOT NULL DEFAULT '{}',
    expires_at TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    last_seen_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_token ON auth_sessions(token_hash);
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);

  -- アクセス監査: URLクエリ・本文・氏名・連絡先・認証情報は保存しない。
  CREATE TABLE IF NOT EXISTS access_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT DEFAULT (datetime('now','localtime')),
    principal_type TEXT NOT NULL DEFAULT 'anonymous',
    principal_id TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL DEFAULT '',
    resource_id TEXT NOT NULL DEFAULT '',
    method TEXT NOT NULL DEFAULT '',
    route TEXT NOT NULL DEFAULT '',
    status INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_access_audit_time ON access_audit(occurred_at);
  CREATE INDEX IF NOT EXISTS idx_access_audit_principal ON access_audit(principal_type, principal_id, occurred_at);

  -- 選手本人ポータル用の確認コード。選手ID自体は公開識別子なので、認証には絶対に使わない。
  CREATE TABLE IF NOT EXISTS player_access_codes (
    player_id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    issued_at TEXT DEFAULT (datetime('now','localtime')),
    expires_at TEXT DEFAULT '',
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  );

  -- Web Push 購読 (マイ番号=選手 ごと・端末ごと)
  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    subscription_json TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_push_player ON push_subscriptions(player_id);

  -- 操作ログ (誤操作/抗議対応の取り消し用)。before_json に影響した試合行の前状態を保持。
  CREATE TABLE IF NOT EXISTS op_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT,
    ts TEXT DEFAULT (datetime('now','localtime')),
    action TEXT,
    summary TEXT,
    match_ids TEXT,
    before_json TEXT,
    undone INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_oplog_t ON op_log(tournament_id, id);

  -- 抽選ドローの一次記録(監査証跡)。誰が・いつ・どの種(draw_seed)・どの名簿(snapshot/hash)で
  -- 引いたかを残し、抗議に反証可能・再現可能にする。引き直しは superseded で連鎖し全試行を保持。
  -- before_state で抽選直前のブラケットを保存し『抽選を取り消す』(undoDraw)を可能にする。
  CREATE TABLE IF NOT EXISTS draw_log (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    event TEXT NOT NULL DEFAULT '',
    draw_seed INTEGER,
    separate_by TEXT DEFAULT '',
    algo_version TEXT DEFAULT '',
    bracket_size INTEGER DEFAULT 0,
    seeded_count INTEGER DEFAULT 0,
    entrant_count INTEGER DEFAULT 0,
    entrants_snapshot TEXT DEFAULT '',   -- 抽選時点の名簿 [{id,name,team,region,seed}]
    entrants_hash TEXT DEFAULT '',       -- 名簿スナップショットの SHA-256
    leaves_json TEXT DEFAULT '',         -- 確定リーフ順 [entrant_id|null]
    leaves_hash TEXT DEFAULT '',         -- 確定配置の SHA-256(封印=後の手修正検知に使える)
    warnings TEXT DEFAULT '',            -- JSON
    drawn_by TEXT DEFAULT '',            -- 操作担当コード(氏名は監査へ保存しない)
    before_state TEXT DEFAULT '',        -- 抽選直前のブラケット(undoDraw 用): {matches:[...], entrants:[{id,bracket_number,bracket_side}]}
    status TEXT DEFAULT 'committed',     -- committed / superseded / undone
    superseded_by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_drawlog_te ON draw_log(tournament_id, event, id);

  -- 監督・顧問アカウント (#285)。Admin が個別コードを発行。マイ選手は上限まで登録。
  CREATE TABLE IF NOT EXISTS coach_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    team TEXT DEFAULT '',
    login_code TEXT NOT NULL UNIQUE,
    player_cap INTEGER DEFAULT 50,
    active INTEGER DEFAULT 1,
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  -- 監督のマイ選手 (master players への参照)
  CREATE TABLE IF NOT EXISTS coach_players (
    coach_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (coach_id, player_id),
    FOREIGN KEY (coach_id) REFERENCES coach_accounts(id) ON DELETE CASCADE,
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  );
  -- 選手DBの修正/削除 申請 (監督が提出→本部が承認/却下)
  -- 選手の重複候補で「別人(統合しない)」と人が判断した組。以後その組は重複候補に出さない。取り消し(削除)で候補に戻る。
  -- 選手の既存のデータ(playersの列)は変えない。a<b の順に並べて持つ。
  CREATE TABLE IF NOT EXISTS player_not_same (
    a TEXT NOT NULL,
    b TEXT NOT NULL,
    by TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (a, b)
  );
  CREATE TABLE IF NOT EXISTS player_requests (
    id TEXT PRIMARY KEY,
    coach_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    type TEXT NOT NULL,            -- 'edit' | 'delete'
    payload_json TEXT DEFAULT '{}',-- edit時の修正案
    reason TEXT DEFAULT '',
    status TEXT DEFAULT 'pending', -- 'pending' | 'approved' | 'rejected'
    created_at TEXT DEFAULT (datetime('now','localtime')),
    resolved_at TEXT DEFAULT '',
    FOREIGN KEY (coach_id) REFERENCES coach_accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_preq_status ON player_requests(status, id);
  -- 監督端末のプッシュ購読 (マイ選手の呼出をまとめて受信) #287
  CREATE TABLE IF NOT EXISTS coach_subscriptions (
    endpoint TEXT PRIMARY KEY,
    coach_id TEXT NOT NULL,
    member_id TEXT REFERENCES coach_members(id) ON DELETE CASCADE,
    registration_id TEXT,
    subscription_json TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (coach_id) REFERENCES coach_accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_csub_coach ON coach_subscriptions(coach_id);
  -- 本部→監督への一斉お知らせ (#290)。「◯番コート集合」「昼食12時」等。
  CREATE TABLE IF NOT EXISTS coach_announcements (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    pushed INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_cann_active ON coach_announcements(active, id);
  -- 共同監督・引き継ぎ (#292)。1チーム(coach_account)を複数の顧問コードで共有。
  -- 主監督コードは coach_accounts.login_code のまま。ここは「追加メンバー」を保持。
  CREATE TABLE IF NOT EXISTS coach_members (
    id TEXT PRIMARY KEY,
    coach_id TEXT NOT NULL,
    name TEXT DEFAULT '',
    login_code TEXT NOT NULL UNIQUE,
    role TEXT DEFAULT '顧問',
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (coach_id) REFERENCES coach_accounts(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_cmember_coach ON coach_members(coach_id);

  -- チーム停止は全員、コード変更はそのコードで入った本人だけ。同じ更新の中で全端末を失効させる。
  CREATE TRIGGER IF NOT EXISTS coach_account_revoke_sessions AFTER UPDATE OF active, login_code ON coach_accounts
  WHEN NEW.active=0 OR NEW.login_code<>OLD.login_code
  BEGIN
    DELETE FROM auth_sessions WHERE principal_type='coach' AND principal_id=NEW.id
      AND (NEW.active=0 OR json_extract(scope_json, '$.member_id') IS NULL);
  END;
  CREATE TRIGGER IF NOT EXISTS coach_member_revoke_sessions AFTER UPDATE OF active, login_code ON coach_members
  WHEN NEW.active=0 OR NEW.login_code<>OLD.login_code
  BEGIN
    DELETE FROM auth_sessions WHERE principal_type='coach' AND principal_id=NEW.coach_id
      AND json_extract(scope_json, '$.member_id')=NEW.id;
  END;

  -- 登録団体マスタ(クラブ・学校)。取込で団体名を選手名に誤判定しないための正本リスト。
  -- normalized は照合用(全半角統一/空白除去/異体字畳み/ラテン小文字)。管理画面で追加/削除。
  CREATE TABLE IF NOT EXISTS registered_teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    normalized TEXT NOT NULL,
    active INTEGER DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_regteam_norm ON registered_teams(normalized);

  -- 選手マージの台帳 (リダイレクト方式 #275改)。refs_json=付け替えた行IDの台帳(テーブル.列ごと)、
  -- survivor_before_json=空欄補完前の survivor フィールド。unmerge(取り消し)が正確に戻すための機械可読状態。
  -- 証跡(いつ/誰が)は owner_audit と二重記録(役割分担: audit=証跡 / 本テーブル=undo用状態)。
  CREATE TABLE IF NOT EXISTS player_merges (
    id TEXT PRIMARY KEY,
    survivor_id TEXT NOT NULL,
    dup_id TEXT NOT NULL,
    operator TEXT DEFAULT '',
    refs_json TEXT DEFAULT '{}',
    survivor_before_json TEXT DEFAULT '{}',
    merged_at TEXT DEFAULT (datetime('now','localtime')),
    undone_at TEXT DEFAULT '',
    undo_operator TEXT DEFAULT ''
  );
`);

// 所属履歴 (#298): players.team は「現所属キャッシュ」、正本はこの履歴。上書きせず期間で持つ。
//   end_date='' = 現所属(現役)。同時に複数の現所属を許す(部活+クラブの二重所属など)。
//   過去大会の成績は affiliationAt(playerId, 大会日付) で「当時の所属」を逆引きできる。
//   選手IDを参照するため MERGE_REPOINT に登録済み(マージで survivor へ付替・undo で復元)。
const AFFILIATIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS affiliations (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    team TEXT NOT NULL DEFAULT '',
    kind TEXT DEFAULT '',
    start_date TEXT DEFAULT '',
    end_date TEXT DEFAULT '',
    note TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_affiliations_player ON affiliations(player_id);
`;
sqlite.exec(AFFILIATIONS_SCHEMA);

// 旧購読には本人の識別がない。登録世代が空の行は推定せず、再登録まで配送しない。
sqlite.transaction(() => {
  const cols = sqlite.pragma("table_info(coach_subscriptions)").map(c => c.name);
  if (!cols.includes("member_id")) sqlite.exec("ALTER TABLE coach_subscriptions ADD COLUMN member_id TEXT REFERENCES coach_members(id) ON DELETE CASCADE");
  if (!cols.includes("registration_id")) sqlite.exec("ALTER TABLE coach_subscriptions ADD COLUMN registration_id TEXT");
  sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS coach_account_revoke_push AFTER UPDATE OF active, login_code ON coach_accounts
    WHEN NEW.active=0 OR NEW.login_code<>OLD.login_code
    BEGIN
      DELETE FROM coach_subscriptions WHERE coach_id=NEW.id AND (NEW.active=0 OR (registration_id IS NOT NULL AND member_id IS NULL));
    END;
    CREATE TRIGGER IF NOT EXISTS coach_member_revoke_push AFTER UPDATE OF active, login_code ON coach_members
    WHEN NEW.active=0 OR NEW.login_code<>OLD.login_code
    BEGIN
      DELETE FROM coach_subscriptions WHERE coach_id=NEW.coach_id AND member_id=NEW.id;
    END;
  `);
})();

// 割当表正本(案B 2026-07-17 / 実装計画v2=scratchpad/20260717_案B実装計画v2.md):
//   組合せの正本を「種目ごとの 枠番号1..N × 出場(entrant) × 登場回戦」の一枚(bracket_sheets)にし、
//   matches(木)は確定済みシートからの導出でのみ作る。紙・Excel・アプリを結ぶ鍵=版番号+sheet_hash。
//   sheet_log=下書きundo用の全席スナップショット / print_log=出力履歴(掲示実態は知らない=参考表示)。
const BRACKET_SHEETS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS bracket_sheets (
    id TEXT PRIMARY KEY,
    tournament_id TEXT NOT NULL,
    event TEXT NOT NULL,
    rev_no INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'draft',
    size INTEGER NOT NULL DEFAULT 0,
    seats_json TEXT NOT NULL DEFAULT '[]',
    sheet_hash TEXT NOT NULL DEFAULT '',
    tree_hash TEXT DEFAULT '',
    reason TEXT DEFAULT '',
    confirmed_by TEXT DEFAULT '',
    source TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    confirmed_at TEXT DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_bracket_sheets_te ON bracket_sheets(tournament_id, event);
  CREATE TABLE IF NOT EXISTS sheet_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sheet_id TEXT NOT NULL,
    op_label TEXT DEFAULT '',
    before_seats_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_sheet_log_sheet ON sheet_log(sheet_id);
  CREATE TABLE IF NOT EXISTS print_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT NOT NULL,
    event TEXT NOT NULL,
    sheet_rev INTEGER DEFAULT 0,
    kind TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_print_log_te ON print_log(tournament_id, event);
`;
sqlite.exec(BRACKET_SHEETS_SCHEMA);

// 既存DBにカラムがない場合は追加
try {
  const pcols = sqlite.prepare("PRAGMA table_info(players)").all();
  if (!pcols.find(c => c.name === "rating")) {
    sqlite.exec("ALTER TABLE players ADD COLUMN rating INTEGER DEFAULT 1500");
  }
  if (!pcols.find(c => c.name === "branch")) {
    sqlite.exec("ALTER TABLE players ADD COLUMN branch TEXT DEFAULT ''");
  }
  // 選手マージのリダイレクト (NULL=現役 / 値=統合先の選手ID。統合済み行は一覧から除外される)
  if (!pcols.find(c => c.name === "merged_into")) {
    sqlite.exec("ALTER TABLE players ADD COLUMN merged_into TEXT");
  }
  // 選手登録番号(ランダム6桁・変えない・使い回さない)と、統合した書き間違いの別名(JSON配列)。
  // 申込の自動照合で「漢字+ふりがな一致」を判定するとき、別名も同じ人として数える。
  // 単文DDLは prepare().run() で実行(静的SQL・注入なし)。
  if (!pcols.find(c => c.name === "player_no")) {
    sqlite.prepare("ALTER TABLE players ADD COLUMN player_no TEXT DEFAULT ''").run();
  }
  if (!pcols.find(c => c.name === "name_aliases")) {
    sqlite.prepare("ALTER TABLE players ADD COLUMN name_aliases TEXT DEFAULT ''").run();
  }
  if (!pcols.find(c => c.name === "historical_roster_private")) {
    sqlite.exec("ALTER TABLE players ADD COLUMN historical_roster_private INTEGER NOT NULL DEFAULT 0");
  }
  sqlite.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_players_player_no ON players(player_no) WHERE player_no <> ''").run();
  sqlite.prepare("INSERT OR IGNORE INTO app_kv(k,v) SELECT 'issued_player_no:'||player_no,'1' FROM players WHERE player_no<>''").run();
  const tcols = sqlite.prepare("PRAGMA table_info(tournaments)").all();
  if (!tcols.find(c => c.name === "status")) {
    sqlite.exec("ALTER TABLE tournaments ADD COLUMN status TEXT DEFAULT 'scheduled'");
  }
  if (!tcols.find(c => c.name === "description")) {
    sqlite.exec("ALTER TABLE tournaments ADD COLUMN description TEXT DEFAULT ''");
  }
  // 進行管理用カラム (court layout)
  const addTCol = (col, def) => {
    if (!tcols.find(c => c.name === col)) {
      sqlite.exec(`ALTER TABLE tournaments ADD COLUMN ${col} ${def}`);
    }
  };
  addTCol("court_rows", "INTEGER DEFAULT 4");
  addTCol("court_cols", "INTEGER DEFAULT 11");
  addTCol("hq_position", "TEXT DEFAULT 'bottom'");
  addTCol("min_rest_matches", "INTEGER DEFAULT 1");
  addTCol("enforce_referee_rule", "INTEGER DEFAULT 1"); // 1=敗者審判ルール適用、0=任意
  // 奇数の間だけ選手報告を受け付ける。オフにして再開した後の古い入力も区別する。
  addTCol("paper_report_revision", "INTEGER NOT NULL DEFAULT 0");
  // 台番号の振り方: 'bottom-right' = 本部右下から1番、左へ進み2段目折返し (卓球協会 標準)
  addTCol("numbering_origin", "TEXT DEFAULT 'bottom-right'");
  // テンプレート由来の大会識別子 (任意)
  addTCol("template_id", "TEXT DEFAULT ''");
  // 申込管理用カラム
  addTCol("entries_open", "INTEGER DEFAULT 0");
  addTCol("entry_deadline", "TEXT DEFAULT ''");
  // 締切の時刻("HH:MM")。空なら締切日の終日(23:59)まで受け付ける=従来どおり。
  // 日付列を分けたままにするのは、既存の日付比較SQL(開催予定の抽出など)を壊さないため。
  addTCol("entry_deadline_time", "TEXT DEFAULT ''");
  // 大会全体の受付上限(申込枠の数。0=無制限)。種目ごとの上限は event_config[].capacity。
  addTCol("entry_capacity", "INTEGER DEFAULT 0");
  // 有料オプション(弁当・懇親会など)の定義。JSON配列
  // [{key,label,price,unit,max,note}]。申込者は数量を入れ、合計に加算される。
  addTCol("entry_options", "TEXT DEFAULT ''");
  // 1人が申し込める種目数の上限(0=無制限)。要項の「一人最大3種目にエントリーできます」
  // (タンチョウオープン等)を機械的に守るため。同一申込内で氏名が一致する選手を数える。
  addTCol("entry_max_events", "INTEGER DEFAULT 0");
  // 参加料の納め方の案内文。既定は「大会当日の開会式前に受付でお支払いください」だが、
  // 上部団体(道連)の大会を支部で取りまとめる場合など、当日払いではない大会がある。
  // 埋込URLのクエリ任せにすると、URLを作り直さない限り誤った案内が出続けるため大会に持たせる。
  addTCol("entry_payment_note", "TEXT DEFAULT ''");
  addTCol("entry_events", "TEXT DEFAULT ''"); // JSON配列: ["男子シングルス","女子シングルス",...]
  addTCol("event_config", "TEXT DEFAULT ''"); // JSON配列: 詳細 [{name, fee, type, per_team, note}]
  addTCol("entry_gas_url", "TEXT DEFAULT ''"); // GAS Web App URL (申込先 スプレッドシート)
  // 申込フォームの必須項目設定 + 主催者定義の自由項目 (JSON object)。
  // {version, fields:{key:"required|optional|hidden"}, custom:[{key,label,type,options,required,scope}],
  //  event_overrides:{種目名:{key:"required|optional|hidden"}}}。空('')なら DEFAULT_FIELD_CONFIG を適用
  // = 現行フォームと完全一致(後方互換の要)。連絡先(責任者名/メール/電話)は常に必須固定でここに載せない。
  addTCol("field_config", "TEXT DEFAULT ''");
  addTCol("category", "TEXT DEFAULT 'general'"); // 公式戦/オープン/練習試合 等
  addTCol("organizer", "TEXT DEFAULT ''");
  addTCol("entry_suggest_players", "INTEGER DEFAULT 0");   // 申込フォームで選手名の候補を出すか(標準OFF)
  // 大会レベル: 'district'(地区) | 'hokkaido'(全道) | 'national'(全国) | 'other'
  addTCol("level", "TEXT DEFAULT 'district'");
  // 対昨年 進捗レース: 「昨年の同大会」への手動リンク(系列リンクが無いため運営が指定)。
  // 空=未指定(ヒーローは今年のみのグレースフル縮退)。指定時は同経過時点のペースを比較。
  addTCol("compare_tournament_id", "TEXT DEFAULT ''");
  // 審判結果入力 (本部に来ずに審判が結果報告): トークン + ON/OFFフラグ
  // referee_token: ランダム文字列 (空=未発行)。referee_input_enabled=1 のときのみ有効。
  // 既定OFF。テスト大会で先に有効化して裏側検証 → 問題なければ本番大会で解禁する運用。
  addTCol("referee_token", "TEXT DEFAULT ''");
  addTCol("referee_input_enabled", "INTEGER DEFAULT 0");
  // 会場パスコード (#261): 会場にいる審判だけが報告できるよう、報告前に要求する暗証番号。
  // referee_passcode_required=1 のときのみ要求。code は大会ごとに1つ(全コート共通)。
  // 本部は会場の掲示/口頭で審判に伝える → 会場にいる人だけが知り得る運用。
  addTCol("referee_passcode", "TEXT DEFAULT ''");
  addTCol("referee_passcode_required", "INTEGER DEFAULT 0");
  // 公開閲覧は大会ごとの明示許可制。既存大会を勝手に公開しないため既定は0。
  addTCol("public_view_enabled", "INTEGER DEFAULT 0");

  // 監督・顧問アカウントに所属チームを追加 (#285 拡張)
  const ccols = sqlite.prepare("PRAGMA table_info(coach_accounts)").all();
  if (ccols.length && !ccols.find(c => c.name === "team")) {
    sqlite.exec("ALTER TABLE coach_accounts ADD COLUMN team TEXT DEFAULT ''");
  }

  // 申請の却下理由コメント (#289)。本部が却下時にコメントを返せる。
  const prcols = sqlite.prepare("PRAGMA table_info(player_requests)").all();
  if (prcols.length && !prcols.find(c => c.name === "resolution_note")) {
    sqlite.exec("ALTER TABLE player_requests ADD COLUMN resolution_note TEXT DEFAULT ''");
  }

  // tournament_players 申込ステータス
  const tpcols = sqlite.prepare("PRAGMA table_info(tournament_players)").all();
  const addTPCol = (col, def) => {
    if (!tpcols.find(c => c.name === col)) {
      sqlite.exec(`ALTER TABLE tournament_players ADD COLUMN ${col} ${def}`);
    }
  };
  addTPCol("status", "TEXT DEFAULT 'confirmed'"); // pending/confirmed/rejected
  addTPCol("applied_at", "TEXT DEFAULT ''");
  addTPCol("entry_note", "TEXT DEFAULT ''");

  // 進行管理用カラム (matches)
  const mcols = sqlite.prepare("PRAGMA table_info(matches)").all();
  const addMCol = (col, def) => {
    if (!mcols.find(c => c.name === col)) {
      sqlite.exec(`ALTER TABLE matches ADD COLUMN ${col} ${def}`);
    }
  };
  addMCol("status", "TEXT DEFAULT 'completed'"); // 'waiting'|'pending'|'on_table'|'completed'
  addMCol("table_no", "INTEGER DEFAULT 0");
  addMCol("referee_id", "TEXT");
  addMCol("referee_name", "TEXT DEFAULT ''");
  addMCol("player1_id", "TEXT");
  addMCol("player2_id", "TEXT");
  addMCol("player1_name", "TEXT DEFAULT ''");
  addMCol("player2_name", "TEXT DEFAULT ''");
  addMCol("player1_team", "TEXT DEFAULT ''");
  addMCol("player2_team", "TEXT DEFAULT ''");
  addMCol("next_match_id", "TEXT");
  addMCol("next_slot", "INTEGER DEFAULT 1");
  addMCol("called_at", "TEXT DEFAULT ''");
  addMCol("started_at", "TEXT DEFAULT ''");
  addMCol("finished_at", "TEXT DEFAULT ''");
  addMCol("duration_sec", "INTEGER DEFAULT 0"); // 呼出→結果入力 の所要秒数 (自動記録)
  addMCol("result_source", "TEXT DEFAULT ''"); // ''=本部入力 / 'referee'=審判入力 / 'hq'=本部で確認済
  addMCol("historical_event", "TEXT");
  addMCol("historical_round", "TEXT");
  addMCol("historical_round_order", "INTEGER");
  addMCol("pending_result", "TEXT DEFAULT ''"); // 審判が報告し本部承認待ちの暫定結果(JSON)。空=承認待ちなし
  addMCol("bracket_pos", "INTEGER DEFAULT 0");
  addMCol("bracket_round", "INTEGER DEFAULT 0");
  // 同秒の終了・後日の訂正でも、台で行われた順番を取り違えない。
  addMCol("referee_turn", "INTEGER DEFAULT 0");
  // 同秒に同じ台へ呼び直しても、取消前の画面を区別する。手動で直せる再コール回数とは分ける。
  addMCol("court_revision", "INTEGER NOT NULL DEFAULT 0");
  addMCol("next_referee", "INTEGER DEFAULT 0"); // 1 は敗者全員が待機、0 は待機なし
  addMCol("referee_source_id", "TEXT"); // 待機元の試合。次戦の担当を確定後は結果訂正でも当日の担当者を残す
  addMCol("referee_partner_id", "TEXT");
  addMCol("referee_partner_name", "TEXT DEFAULT ''");
  addMCol("referee_required", "INTEGER DEFAULT 1"); // 0=審判不要としてマーク
  // entrant への参照 (大会参加選手と完全分離した運用に必要)
  addMCol("player1_entrant_id", "TEXT");
  addMCol("player2_entrant_id", "TEXT");
  addMCol("referee_entrant_id", "TEXT");
  // 団体戦の追加台 (2台同時使用): カンマ区切り "5,6" 等
  addMCol("extra_tables", "TEXT DEFAULT ''");
  // 団体戦(tie)の内訳: この対戦を構成する各個別試合の結果(JSON配列)。
  // 例 [{slot:"S1",type:"S",winner:"home",home:"…",away:"…",score:"3-1",
  //     games:[[11,9],[11,7],[9,11],[11,5]],home_sets:3,away_sets:1,home_pts:42,away_pts:34}, …]。
  // games(各ゲームの[home,away]得点)から home_sets/away_sets/home_pts/away_pts を導出し、
  // 団体リーグの「セット率・得点率」を自動算出する。チームスコアは winner_sets/loser_sets を流用。
  addMCol("tie_results", "TEXT DEFAULT ''");
  // 団体リーグ(総当たり)のブロック識別子。'' = ノックアウト/個人戦, 'A'/'B'/… = そのブロックの
  // 総当たり対戦。リーグ戦は next_match_id を持たず、順位は finished な対戦から算出する。
  addMCol("league_block", "TEXT DEFAULT ''");
  // リーグ戦の総当たり巡目(表示順用, 1始まり)。
  addMCol("league_round", "INTEGER DEFAULT 0");
  // 再コール回数 (1=初回,2=再コール1回目=注意,3=再コール2回目=警告,4+ = 最終警告)
  addMCol("call_count", "INTEGER DEFAULT 0");  // 互換用 (累計)
  addMCol("call_count_p1", "INTEGER DEFAULT 0");  // 選手1の再コール回数
  addMCol("call_count_p2", "INTEGER DEFAULT 0");  // 選手2の再コール回数
  // 試合中のセットカウント速報 (審判入力・表示専用の暫定値)。確定値(winner_sets等)とは別カラムで
  // 進出処理・Elo・undoに一切関与しない。{"s1":2,"s2":1,"at":ISO,"by":"referee"} / '' = 速報なし。
  addMCol("live_sets_json", "TEXT DEFAULT ''");
  // 速報の改訂カウンタ (単調増加・リセットしない)。getOpsFingerprint が SUM で拾い SSE/ETag を
  // 起動する。クリア時も +1 する(=0リセットだと SUM が逆行し変化検知が漏れる)。
  addMCol("live_score_rev", "INTEGER DEFAULT 0");
  addMCol("match_label", "TEXT DEFAULT ''");  // "1-1", "2-1" 形式の試合番号 (R-N)
  addMCol("is_walkover", "INTEGER DEFAULT 0");  // 1=不戦勝/BYE (DB戦績・参加記録に算入しない)
  // 取込で勝者を確定できなかった対戦(曖昧・読み違いの疑い)の「要確認」印。'pending'=運営の確定待ち(勝敗に入れない) /
  // 'resolved'=運営が確定済み / ''=通常の試合。review_note=読み取りの候補など(JSON)。review_by/at=確定した人(担当コード)と日時。
  addMCol("review_state", "TEXT DEFAULT ''");
  addMCol("review_note", "TEXT DEFAULT ''");
  addMCol("review_by", "TEXT DEFAULT ''");
  addMCol("review_at", "TEXT DEFAULT ''");
  addMCol("public_player_history", "INTEGER DEFAULT 0");
  addMCol("historical_winner_partner_id", "TEXT REFERENCES players(id) ON DELETE SET NULL");
  addMCol("historical_loser_partner_id", "TEXT REFERENCES players(id) ON DELETE SET NULL");
  addMCol("historical_winner_partner_name", "TEXT DEFAULT ''");
  addMCol("historical_loser_partner_name", "TEXT DEFAULT ''");
  // finish 時に適用したElo差分を保存し、訂正/undo/編集で厳密に逆算する (#3/#4/#6/#10/#12/#22)。
  addMCol("winner_rating_delta", "INTEGER DEFAULT 0");
  addMCol("loser_rating_delta", "INTEGER DEFAULT 0");
  // 勝者の entrant_id を保存 (#21: player_id=null・同名のentrantブラケットで冪等ガードが誤短絡しないように)。
  addMCol("winner_entrant_id", "TEXT DEFAULT ''");
  // op_log に entrant 行スナップショットを追加。matches だけでなく entrants 列を書き換える操作
  // (ダブルスのペア入替/選手1↔2 入替)も undo できるようにする(undoLastOp が before へ復元)。
  const ocols = sqlite.prepare("PRAGMA table_info(op_log)").all();
  if (ocols.length && !ocols.find(c => c.name === "entrants_json")) {
    sqlite.exec("ALTER TABLE op_log ADD COLUMN entrants_json TEXT DEFAULT ''");
  }
  // entrants にブロック情報・大会固有番号追加
  const ecols = sqlite.prepare("PRAGMA table_info(entrants)").all();
  const addECol = (col, def) => {
    if (ecols.length && !ecols.find(c => c.name === col)) {
      sqlite.exec(`ALTER TABLE entrants ADD COLUMN ${col} ${def}`);
      ecols.push({ name: col });   // 同一トランザクション内の後続判定が誤検出しないよう反映
    }
  };
  addECol("block", "TEXT DEFAULT ''");
  addECol("bracket_number", "INTEGER DEFAULT 0");
  addECol("bracket_side", "TEXT DEFAULT ''");
  // ── Phase4: データ形状の完全性 ──
  // 申込時の区分(general/middle/high/student)と課金額を entrant に保存し、料金・集計を後から正確に監査できるようにする。
  addECol("division", "TEXT DEFAULT ''");
  addECol("fee", "INTEGER DEFAULT 0");
  // 団体メンバーを構造化(JSON配列)。従来は note の "[団体] メンバー: …" を脆く再パースしていた。
  addECol("team_members", "TEXT DEFAULT ''");
  // 連絡先を note から分離した構造化列(PIIを名簿表示から切り離す)。
  addECol("contact_name", "TEXT DEFAULT ''");
  addECol("contact_email", "TEXT DEFAULT ''");
  addECol("contact_tel", "TEXT DEFAULT ''");
  // 申込日時(フォームの submitted_at 由来。未指定時は created_at)。
  addECol("applied_at", "TEXT DEFAULT ''");
  // 申込原本(entry_submissions)への参照 = 申込者本人の閲覧トークン束。
  addECol("submission_id", "TEXT DEFAULT ''");
  // 混合ダブルス等で相方の性別を別途保持(集計の男女別が崩れないように)。
  addECol("partner_gender", "TEXT DEFAULT ''");
  addECol("partner_region", "TEXT DEFAULT ''");   // ダブルスでパートナーの支部が異なる場合(名簿取込)
  // 選手行スコープの自由回答 + 生年月日/年齢/学年の申告 (JSON)。
  // {birth_date, age, grade, answers:{customKey:value}}。生年月日は選手マスタ(players)には絶対載せず
  // 大会エントリー申告として entrants のみに保持する(PII最小化・identity.md 準拠)。
  addECol("extra_json", "TEXT DEFAULT ''");
  // 申込時の選手照合の結果(JSON)。{p1:{status,player_id,reason,candidates}, p2:{…}, at}。
  // status: matched(自動一致) / review(要確認) / new(初出場の新規候補) / linked・created・dismissed(人が判断済み)。
  addECol("player_match", "TEXT DEFAULT ''");
  // スーパーシード(登場ラウンド): 上位選手の予選免除。1=1回戦から(既定), R=R回戦から登場。
  // 標準配置の生成時に 2^(entry_round-1) ラウンドぶん BYE 上がりにする。
  addECol("entry_round", "INTEGER DEFAULT 1");
  // リーグ同率の抽選結果(手動確定順位)。0=未確定。同率グループ内の並び順にのみ使う(勝敗等の上位判定は覆さない)
  addECol("tiebreak_rank", "INTEGER DEFAULT 0");
  // シード根拠の記録(説明責任): 誰が・何を根拠に・いつシードを付けたか。
  // source 例: 'manual'(手動) / 'auto:blend'(Elo+成績の自動提案) / 'region_rep' / 'recommend'。
  addECol("seed_source", "TEXT DEFAULT ''");
  addECol("seed_reason", "TEXT DEFAULT ''");
  addECol("seed_set_by", "TEXT DEFAULT ''");
  addECol("seed_set_at", "TEXT DEFAULT ''");
  // Phase4残: 既存 entry_submissions に op_id 列を追加(コールド再送の replay 判定用)。
  // op_id を使う索引は、列が存在することを保証してからここで作る(新規DB/既存DBの双方で安全)。
  try {
    const scols = sqlite.prepare("PRAGMA table_info(entry_submissions)").all();
    if (scols.length && !scols.find(c => c.name === "op_id")) {
      sqlite.exec("ALTER TABLE entry_submissions ADD COLUMN op_id TEXT DEFAULT ''");
    }
    // 申込単位スコープの自由回答 + 引率者/顧問/コーチ (JSON)。
    // {supervisor, advisor, coach, answers:{customKey:value}}。現状 supervisor/coach はフォーム収集
    // されるが未保存だった取りこぼしをここで塞ぐ。生の生年月日は載せない(entrant側のみ)。
    // 単文DDLは better-sqlite3 の prepare().run() で実行(静的SQL・注入なし)。
    if (scols.length && !scols.find(c => c.name === "extra_json")) {
      sqlite.prepare("ALTER TABLE entry_submissions ADD COLUMN extra_json TEXT DEFAULT ''").run();
    }
    // 有料オプション(弁当・懇親会など)の確定明細。受付時にサーバが権威計算した結果を
    // [{key,label,qty,price,amount}] で保存する。メール・帳票・集計はこれを読むだけにして、
    // 同じ計算を何箇所にも書かない(金額の食い違いを構造的に防ぐ)。
    if (scols.length && !scols.find(c => c.name === "options_json")) {
      sqlite.prepare("ALTER TABLE entry_submissions ADD COLUMN options_json TEXT DEFAULT ''").run();
    }
    // 集計スプレッドシートへ届いたかの記録。
    // 「申込は受け付けたのにシートに無い」事故を後から追えるようにするための列で、
    //   gas_status: ''(GAS未設定)/ok(記録を確認)/failed(届いていない)/pending(送信前)
    //   gas_at:     最後に判定した時刻
    //   gas_detail: 失敗理由や台帳の行番号など、人が読む手がかり
    // これが無いと、失敗はログに流れて消え、どの申込が漏れたか特定できない。
    if (scols.length && !scols.find(c => c.name === "gas_status")) {
      sqlite.prepare("ALTER TABLE entry_submissions ADD COLUMN gas_status TEXT DEFAULT ''").run();
    }
    if (scols.length && !scols.find(c => c.name === "gas_at")) {
      sqlite.prepare("ALTER TABLE entry_submissions ADD COLUMN gas_at TEXT DEFAULT ''").run();
    }
    if (scols.length && !scols.find(c => c.name === "gas_detail")) {
      sqlite.prepare("ALTER TABLE entry_submissions ADD COLUMN gas_detail TEXT DEFAULT ''").run();
    }
    if (scols.length) {
      sqlite.exec("CREATE INDEX IF NOT EXISTS idx_submissions_opid ON entry_submissions(tournament_id, op_id)");
    }
    // 入金の記録(申込=団体単位)。参加料は当日受付で払う大会が多く、本部が「誰が払ったか」を
    // 申込の隣に持っていないと、当日に紙と突き合わせることになる。
    //   pay_status: unpaid(未入金) / partial(一部) / paid(入金済) / refunded(返金済)
    //   paid_amount: 実際に受け取った額(請求額と別に持つ。過不足を出すため)
    // 申込後の修正をシートへ反映した結果(新規申込の gas_status とは別に持つ)。
    //   sheet_upd_status: ''(修正なし) / ok / failed
    const addSub = (name, ddl) => {
      if (scols.length && !scols.find(c => c.name === name)) {
        sqlite.prepare(`ALTER TABLE entry_submissions ADD COLUMN ${name} ${ddl}`).run();
      }
    };
    addSub("pay_status", "TEXT DEFAULT 'unpaid'");
    addSub("paid_amount", "INTEGER DEFAULT 0");
    addSub("paid_at", "TEXT DEFAULT ''");
    addSub("pay_note", "TEXT DEFAULT ''");
    addSub("updated_at", "TEXT DEFAULT ''");
    addSub("sheet_upd_status", "TEXT DEFAULT ''");
    addSub("sheet_upd_at", "TEXT DEFAULT ''");
    addSub("sheet_upd_detail", "TEXT DEFAULT ''");
    // 併合された申込は、シートの申込台帳に申込ID(op_id)ごとの行が複数ある。op_id は併合のたびに
    // 最新へ上書きされるので、台帳行を全部たどれるよう受け付けた順に控える(JSON配列・先頭が元の申込)。
    addSub("ledger_keys", "TEXT DEFAULT ''");
  } catch (e) { console.error("entry_submissions op_id migration error:", e.message); }
  // 変更履歴: 1回の保存で複数の行(選手ごと・連絡先・オプション)が出るので、まとめて辿れる鍵を持つ。
  try {
    const ccols = sqlite.prepare("PRAGMA table_info(entry_changes)").all();
    if (ccols.length && !ccols.find(c => c.name === "change_group")) {
      sqlite.prepare("ALTER TABLE entry_changes ADD COLUMN change_group TEXT DEFAULT ''").run();
    }
  } catch (e) { console.error("entry_changes migration error:", e.message); }
  const mailCols = sqlite.prepare("PRAGMA table_info(entry_change_mail_jobs)").all();
  for (const name of ["applicant_sent", "admin_sent", "applicant_sent_at", "admin_sent_at"]) {
    if (!mailCols.some(c => c.name === name)) {
      sqlite.exec(`ALTER TABLE entry_change_mail_jobs ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    }
  }
  if (!sqlite.prepare("PRAGMA table_info(entry_mail_jobs)").all().some(c => c.name === "sent_at")) {
    sqlite.exec("ALTER TABLE entry_mail_jobs ADD COLUMN sent_at INTEGER NOT NULL DEFAULT 0");
  }
} catch (e) { console.error("migration error:", e.message); }

// 配送待ちの移行は失敗時に起動を止める。旧Sheets行へのID自動付与は二重追記を起こすため禁止。
sqlite.transaction(() => {
  for (const table of ["entry_mail_jobs", "entry_change_mail_jobs"]) {
    const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all();
    for (const col of ["lease_token", "wait_reason"]) {
      if (!cols.some(c => c.name === col)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
    }
  }
  const cols = sqlite.prepare("PRAGMA table_info(sheet_backup_log)").all();
  for (const [name, def] of Object.entries({
    delivery_id: "TEXT NOT NULL DEFAULT ''", due_at: "INTEGER NOT NULL DEFAULT 0",
    lease_token: "TEXT NOT NULL DEFAULT ''", leased_until: "INTEGER NOT NULL DEFAULT 0",
    retryable: "INTEGER NOT NULL DEFAULT 1", dedupe_key: "TEXT NOT NULL DEFAULT ''",
  })) {
    if (!cols.some(c => c.name === name)) sqlite.exec(`ALTER TABLE sheet_backup_log ADD COLUMN ${name} ${def}`);
  }
  sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sheet_delivery_id ON sheet_backup_log(delivery_id) WHERE delivery_id<>'';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sheet_dedupe ON sheet_backup_log(submission_id,dedupe_key) WHERE dedupe_key<>'';
    CREATE INDEX IF NOT EXISTS idx_sheet_backup_submission ON sheet_backup_log(submission_id);
    CREATE INDEX IF NOT EXISTS idx_sheet_delivery_due ON sheet_backup_log(status,due_at,leased_until)`);
}).immediate();

entryMailRecovery.migrateReview(sqlite);
sqlite.transaction(() => {
  const candidates = sqlite.prepare("SELECT * FROM entry_mail_recovery WHERE status<>'sent'").all();
  for (const row of candidates) {
    const proof = entryMailEvidence(row);
    if (proof?.state === "sent") entryMailRecovery.setKnownSent(sqlite, row, proof.at);
    else if (row.status === "queued" && proof?.state !== "unsent")
      recordEntryMailRecoveryAttempt(row.kind, row.job_id, row.recipient, false);
  }
}).immediate();

sqlite.transaction(() => {
  const marker = "bulk_mail_quota_seed_v1";
  if (sqlite.prepare("SELECT 1 FROM app_kv WHERE k=?").get(marker)) return;
  const now = Date.now(), cutoff = now - 86400000;
  const sent = sqlite.prepare(`SELECT 'entry:'||submission_id||':'||recipient AS id, sent_at AS at
    FROM entry_mail_jobs WHERE state='sent'
    UNION ALL SELECT 'change:'||id||':applicant', applicant_sent_at FROM entry_change_mail_jobs WHERE applicant_sent=1
    UNION ALL SELECT 'change:'||id||':admin', admin_sent_at FROM entry_change_mail_jobs WHERE admin_sent=1`).all();
  // 同じ履歴キーは一度だけ数える。同時刻の別送信を同一視すると過少計上になるため時刻で名寄せしない。
  const insert = sqlite.prepare("INSERT OR IGNORE INTO bulk_mail_quota(id,consumed_at,state) VALUES (?,?,'accepted')");
  let seeded = 0, alreadyCounted = 0;
  for (const row of sent.filter(r => r.at > cutoff && r.at <= now && r.at > 0)) {
    const changes = insert.run(row.id, row.at).changes;
    seeded += changes;
    alreadyCounted += 1 - changes;
  }
  sqlite.prepare("INSERT INTO app_kv(k,v) VALUES (?,?)").run(marker, JSON.stringify({
    at: now, seeded, already_counted: alreadyCounted, unknown: sent.filter(r => !(r.at > 0)).length,
  }));
}).immediate();

// 旧版の送信時刻なし記録は「未使用」と扱わない。送信日時は捏造せず、移行時点から
// 24時間だけ不明分を予約する。同じ履歴IDは再起動しても予約し直さない。
sqlite.transaction(() => {
  const now = Date.now();
  const unknown = sqlite.prepare(`SELECT 'entry:'||submission_id||':'||recipient AS id
    FROM entry_mail_jobs WHERE state='sent' AND (COALESCE(sent_at,0)<=0 OR sent_at>?)
    UNION ALL SELECT 'change:'||id||':applicant' FROM entry_change_mail_jobs
      WHERE applicant_sent=1 AND (COALESCE(applicant_sent_at,0)<=0 OR applicant_sent_at>?)
    UNION ALL SELECT 'change:'||id||':admin' FROM entry_change_mail_jobs
      WHERE admin_sent=1 AND (COALESCE(admin_sent_at,0)<=0 OR admin_sent_at>?)`).all(now,now,now);
  const insert = sqlite.prepare("INSERT OR IGNORE INTO bulk_mail_quota(id,consumed_at,state) VALUES (?,?,'reserved')");
  let reserved = 0;
  for (const row of unknown) reserved += insert.run(row.id,now).changes;
  const marker = "bulk_mail_quota_unknown_reserve_v1";
  if (reserved || !sqlite.prepare("SELECT 1 FROM app_kv WHERE k=?").get(marker)) {
    sqlite.prepare("INSERT INTO app_kv(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(marker,JSON.stringify({at:now,reserved,unknown:unknown.length}));
  }
}).immediate();

// ── 追加インデックス (#23) ──────────────────────────────
// matches には tournament_id/winner_id/loser_id の索引は既にあるが、status の索引が無く、
// 公開試合検索(searchMatches: WHERE status='completed' + 任意で tournament_id) が status で
// 全表スキャンしていた。status 単体 + (tournament_id,status) 複合を追加。IF NOT EXISTS で冪等。
try {
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_matches_status ON matches(status);
    CREATE INDEX IF NOT EXISTS idx_matches_tournament_status ON matches(tournament_id, status);
  `);
} catch (e) { console.error("index error:", e.message); }

// ── ふりがな辞書 ────────────────────────────────────────
const FD = {
  "佐藤":"さとう","鈴木":"すずき","高橋":"たかはし","田中":"たなか","伊藤":"いとう",
  "渡辺":"わたなべ","山本":"やまもと","中村":"なかむら","小林":"こばやし","加藤":"かとう",
  "吉田":"よしだ","山田":"やまだ","佐々木":"ささき","松本":"まつもと","井上":"いのうえ",
  "木村":"きむら","林":"はやし","斎藤":"さいとう","清水":"しみず","山口":"やまぐち",
  "森":"もり","阿部":"あべ","池田":"いけだ","橋本":"はしもと","山崎":"やまざき",
  "石川":"いしかわ","中島":"なかじま","前田":"まえだ","藤田":"ふじた","小川":"おがわ",
  "後藤":"ごとう","岡田":"おかだ","長谷川":"はせがわ","村上":"むらかみ","近藤":"こんどう",
  "石井":"いしい","遠藤":"えんどう","坂本":"さかもと","藤井":"ふじい","福田":"ふくだ",
  "西村":"にしむら","太田":"おおた","三浦":"みうら","藤原":"ふじわら","松田":"まつだ",
  "岡本":"おかもと","中川":"なかがわ","原田":"はらだ","小野":"おの","田村":"たむら",
  "竹内":"たけうち","金子":"かねこ","和田":"わだ","中山":"なかやま","石田":"いしだ",
  "上田":"うえだ","森田":"もりた","柴田":"しばた","酒井":"さかい","工藤":"くどう",
  "横山":"よこやま","宮崎":"みやざき","宮本":"みやもと","内田":"うちだ","高木":"たかぎ",
  "安藤":"あんどう","谷口":"たにぐち","大野":"おおの","丸山":"まるやま","今井":"いまい",
  "藤本":"ふじもと","武田":"たけだ","杉山":"すぎやま","増田":"ますだ","平野":"ひらの",
  "久保":"くぼ","松井":"まつい","千葉":"ちば","岩崎":"いわさき","桜井":"さくらい",
  "木下":"きのした","松尾":"まつお","野村":"のむら","新井":"あらい","渡部":"わたなべ",
  "佐野":"さの","杉本":"すぎもと","山下":"やました","永井":"ながい","北村":"きたむら",
  "本田":"ほんだ","飯田":"いいだ","秋山":"あきやま","市川":"いちかわ","小松":"こまつ",
  "黒田":"くろだ","水野":"みずの","菊池":"きくち","片山":"かたやま","大久保":"おおくぼ",
  "川崎":"かわさき","小池":"こいけ","五十嵐":"いがらし","青木":"あおき","福島":"ふくしま",
  "白石":"しらいし","浅野":"あさの","安田":"やすだ","広瀬":"ひろせ","石原":"いしはら",
  "小島":"こじま","上原":"うえはら","青山":"あおやま","大谷":"おおたに","高野":"たかの",
  "成田":"なりた","栗原":"くりはら","北川":"きたがわ",
  // ── 一般的な苗字の読み(公開の姓読み参照データ・網羅拡充。フリガナ推定の的中率向上) ──
  "大西":"おおにし","村田":"むらた","增田":"ますだ","中野":"なかの","原":"はら","高田":"たかだ","上野":"うえの","千田":"せんだ",
  "菅原":"すがわら","野口":"のぐち","菊地":"きくち","小山":"こやま","古川":"ふるかわ","大塚":"おおつか","樋口":"ひぐち","川口":"かわぐち",
  "松岡":"まつおか","星野":"ほしの","高山":"たかやま","河野":"こうの","石橋":"いしばし","荒木":"あらき","土屋":"つちや","浅田":"あさだ",
  "内藤":"ないとう","堀":"ほり","大島":"おおしま","早川":"はやかわ","梅田":"うめだ","西田":"にしだ","堀内":"ほりうち","矢野":"やの",
  "川上":"かわかみ","本間":"ほんま","浜田":"はまだ","岡崎":"おかざき","小田":"おだ","森本":"もりもと","関":"せき","服部":"はっとり",
  "平田":"ひらた","栗山":"くりやま","沢田":"さわだ","澤田":"さわだ","浜野":"はまの","相沢":"あいざわ","相澤":"あいざわ","須藤":"すどう",
  "武藤":"むとう","伊東":"いとう","有田":"ありた","篠原":"しのはら","南":"みなみ","東":"ひがし","西":"にし","泉":"いずみ",
  "越智":"おち","天野":"あまの","小森":"こもり","森川":"もりかわ","山内":"やまうち","山中":"やまなか","山根":"やまね","山際":"やまぎわ",
  "田口":"たぐち","田島":"たじま","田辺":"たなべ","中田":"なかた","中西":"なかにし","松浦":"まつうら","松村":"まつむら","松原":"まつばら",
  "森下":"もりした","森山":"もりやま","石塚":"いしづか","井口":"いぐち","井田":"いだ","今田":"いまだ","大森":"おおもり","大橋":"おおはし",
  "大石":"おおいし","大山":"おおやま","大内":"おおうち","川島":"かわしま","川村":"かわむら","川端":"かわばた","河合":"かわい","河村":"かわむら",
  "北野":"きたの","小野寺":"おのでら","小柳":"こやなぎ","斉藤":"さいとう","齊藤":"さいとう","坂口":"さかぐち","櫻井":"さくらい","篠田":"しのだ",
  "下田":"しもだ","白鳥":"しらとり","菅野":"かんの","鈴田":"すずた","瀬戸":"せと","高松":"たかまつ","武井":"たけい","立花":"たちばな",
  "田畑":"たばた","土田":"つちだ","寺田":"てらだ","戸田":"とだ","富田":"とみた","長尾":"ながお","長田":"ながた","永田":"ながた",
  "中尾":"なかお","楢崎":"ならさき","西川":"にしかわ","野田":"のだ","萩原":"はぎわら","橋口":"はしぐち","長谷部":"はせべ","畑中":"はたなか",
  "馬場":"ばば","東野":"ひがしの","日野":"ひの","平山":"ひらやま","福井":"ふくい","福本":"ふくもと","古田":"ふるた","堀田":"ほった",
  "前川":"まえかわ","牧田":"まきた","増井":"ますい","町田":"まちだ","三上":"みかみ","水口":"みずぐち","溝口":"みぞぐち","宮川":"みやがわ",
  "宮田":"みやた","向井":"むかい","村山":"むらやま","百瀬":"ももせ","諸星":"もろほし","矢田":"やだ","柳":"やなぎ","山岸":"やまぎし",
  "湯浅":"ゆあさ","横田":"よこた","吉川":"よしかわ","吉岡":"よしおか","吉村":"よしむら","米田":"よねだ",
  // 追加(実データの未補完頻出姓・2026-07)。新字形で登録=旧字は下の _foldNameVariants で畳んで一致させる。
  "熊谷":"くまがい","児玉":"こだま","大友":"おおとも","荒井":"あらい","奈良":"なら","長嶋":"ながしま",
  "大倉":"おおくら","門脇":"かどわき","皆川":"みなかわ","谷川":"たにがわ","大越":"おおこし","金野":"こんの",
  "田沢":"たざわ","中沢":"なかざわ","大野":"おおの","大西":"おおにし","大山":"おおやま","大森":"おおもり",
  "小野寺":"おのでら","佐野":"さの","柴田":"しばた","杉山":"すぎやま","関口":"せきぐち","高木":"たかぎ",
  "武田":"たけだ","田村":"たむら","土屋":"つちや","中田":"なかた","西田":"にしだ","野村":"のむら",
  "橋本":"はしもと","浜口":"はまぐち","本間":"ほんま","松井":"まつい","三浦":"みうら","森下":"もりした"
};

const { foldNameVariants: _foldNameVariants } = require("./lib/name-variants");

// ═══════════════════════════════════════════════════════
// 名前正規化 (Japanese name handling)
// ═══════════════════════════════════════════════════════
// 全角空白・連続空白を半角単一空白に正規化
function normalizeName(s) {
  if (!s) return "";
  return String(s).trim().replace(/[\s　 ]+/g, " ");
}

// "山田 太郎" → { surname: "山田", given_name: "太郎", full: "山田 太郎" }
// "山田太郎" (空白なし) → { surname: "山田太郎", given_name: "", full: "山田太郎" }
// "山田" (苗字のみ・ダブルス由来) → { surname: "山田", given_name: "", full: "山田" }
function parsePersonName(s) {
  const n = normalizeName(s);
  if (!n) return { surname: "", given_name: "", full: "" };
  const parts = n.split(" ");
  if (parts.length === 1) return { surname: parts[0], given_name: "", full: parts[0] };
  return { surname: parts[0], given_name: parts.slice(1).join(" "), full: n };
}

// 苗字 + 名 → "山田 太郎" (空白1個。どちらか欠落時は片方のみ返す)
function joinPersonName(surname, given_name) {
  const s = (surname || "").trim();
  const g = (given_name || "").trim();
  if (s && g) return s + " " + g;
  return s || g;
}

// 入力データから entrant の名前関連フィールド一式を計算
// 受付ける入力例:
//   シングル: { name: "山田 太郎", team: "..." }
//   シングル(分離): { surname: "山田", given_name: "太郎", team: "..." }
//   ダブルス(フル): { name: "山田 太郎", partner_name: "鈴木 一郎" }
//   ダブルス(苗字のみ): { surname: "山田", partner_surname: "鈴木" }
function buildEntrantNames(data) {
  // メンバー1
  let p1;
  if (data.surname !== undefined || data.given_name !== undefined) {
    p1 = { surname: data.surname || "", given_name: data.given_name || "" };
    p1.full = joinPersonName(p1.surname, p1.given_name);
  } else {
    p1 = parsePersonName(data.name);
  }
  p1.furigana = data.furigana || "";

  // メンバー2
  let p2 = null;
  const hasP2 = data.partner_name || data.partner_surname || data.partner_given_name;
  if (hasP2) {
    if (data.partner_surname !== undefined || data.partner_given_name !== undefined) {
      p2 = { surname: data.partner_surname || "", given_name: data.partner_given_name || "" };
      p2.full = joinPersonName(p2.surname, p2.given_name);
    } else {
      p2 = parsePersonName(data.partner_name);
    }
    p2.furigana = data.partner_furigana || "";
  }

  const is_doubles = data.is_doubles !== undefined
    ? !!data.is_doubles
    : !!p2 || /ダブルス|団体/.test(data.event || "");

  // 表示用
  let display_name, display_short;
  if (is_doubles && p2) {
    display_name = (p1.full && p2.full) ? `${p1.full} / ${p2.full}` : (p1.full || p2.full);
    // 苗字のみのコンパクト表示。苗字なければ名前で代用
    const s1 = p1.surname || p1.full;
    const s2 = p2.surname || p2.full;
    display_short = (s1 && s2) ? `${s1}/${s2}` : (s1 || s2);
  } else {
    display_name = p1.full;
    display_short = p1.surname || p1.full;
  }

  return {
    is_doubles: is_doubles ? 1 : 0,
    name: p1.full,
    surname: p1.surname,
    given_name: p1.given_name,
    furigana: p1.furigana,
    partner_name: p2 ? p2.full : "",
    partner_surname: p2 ? p2.surname : "",
    partner_given_name: p2 ? p2.given_name : "",
    partner_furigana: p2 ? p2.furigana : "",
    display_name,
    display_short,
  };
}

function lookupFurigana(name) {
  if (!name) return "";
  // 空白除去 + 旧字→新字の畳み込み(髙橋→高橋 として辞書を引く)。表示名は呼び出し側で旧字のまま。
  const n = _foldNameVariants(String(name).replace(/\s+/g, ""));
  if (FD[n]) return FD[n];
  // prefix フォールバックは2文字以上に限定する。1文字だと「西野→西(にし)」「関口→関(せき)」のように
  // 実在の複漢字姓が単漢字姓へ誤マッチし、誤読が無言で確定してブラケットのふりがな順が崩れる。
  // 単漢字姓(原・南 等)は上の完全一致(n===キー)で拾えるため、prefix で1文字を許す必要はない。
  for (let len = Math.min(4, n.length); len >= 2; len--) {
    const prefix = n.substring(0, len);
    if (FD[prefix]) return FD[prefix];
  }
  return "";
}

// ── ラウンド順序 ────────────────────────────────────────
const ROUND_ORDER = {
  "決勝":1, "準決勝":2, "準々決勝":3,
  "ベスト8":3, "ベスト16":4, "ベスト32":5, "ベスト64":6,
  "6回戦":4, "5回戦":5, "4回戦":6, "3回戦":7, "2回戦":8, "1回戦":9,
  "予選":10, "予選リーグ":10, "本戦":8, "その他":99
};
function getRoundOrder(round) {
  if (!round) return 99;
  if (ROUND_ORDER[round] != null) return ROUND_ORDER[round];
  const m = String(round).match(/(\d+)回戦/);
  if (m) return 15 - parseInt(m[1]);
  return 99;
}

// ── Elo レーティング ───────────────────────────────────
function calcElo(rWin, rLose, K = 32) {
  const rW = rWin || 1500, rL = rLose || 1500;
  const expW = 1 / (1 + Math.pow(10, (rL - rW) / 400));
  return {
    newWin:  Math.round(rW + K * (1 - expW)),
    newLose: Math.round(rL + K * (0 - (1 - expW))),
  };
}
// finish 時に試合行へ保存した Elo 差分を「厳密に」巻き戻す (訂正/undo 共通)。
// post-rating からの再計算 (rating*2-newWin) は途中で他試合が rating を変えると不正確だったため、
// 保存済み差分を引くことで常に正確に逆算する (#10/#12/#22)。
function reverseEloForMatch(m) {
  if (!m) return;
  const wd = m.winner_rating_delta || 0, ld = m.loser_rating_delta || 0;
  if (!wd && !ld) return;
  if (m.winner_id) { const wp = stmts.getPlayer.get(m.winner_id); if (wp) stmts.updateRating.run(wp.rating - wd, wp.id); }
  if (m.loser_id)  { const lp = stmts.getPlayer.get(m.loser_id);  if (lp) stmts.updateRating.run(lp.rating - ld, lp.id); }
}
// 復元された完了試合の Elo 差分を再適用する (undo で旧結果のEloを復活させる用)。
function reapplyEloForMatch(m) {
  if (!m || m.status !== "completed") return;
  const wd = m.winner_rating_delta || 0, ld = m.loser_rating_delta || 0;
  if (!wd && !ld) return;
  if (m.winner_id) { const wp = stmts.getPlayer.get(m.winner_id); if (wp) stmts.updateRating.run(wp.rating + wd, wp.id); }
  if (m.loser_id)  { const lp = stmts.getPlayer.get(m.loser_id);  if (lp) stmts.updateRating.run(lp.rating + ld, lp.id); }
}

// ── プリペアドステートメント ───────────────────────────
// 1試合・1選手を1回だけ数える。紙のペアIDと出場枠のペアIDが重複しても二重計上しない。
const RANKING_MATCH_TOTALS = `
  WITH played AS MATERIALIZED (
    SELECT m.id, m.winner_id, m.loser_id, m.historical_winner_partner_id, m.historical_loser_partner_id,
      we.partner_player_id AS winner_partner_id, le.partner_player_id AS loser_partner_id
    FROM matches m
    LEFT JOIN entrants we ON we.id=m.winner_entrant_id
    LEFT JOIN entrants le ON le.id=CASE
      WHEN m.winner_entrant_id=m.player1_entrant_id THEN m.player2_entrant_id
      WHEN m.winner_entrant_id=m.player2_entrant_id THEN m.player1_entrant_id END
    WHERE m.status!='void' AND m.loser_name!='BYE' AND m.winner_name!='BYE' AND COALESCE(m.is_walkover,0)=0
  ), wins AS (
    SELECT player_id, COUNT(*) AS count FROM (
      SELECT id, winner_id AS player_id FROM played WHERE winner_id IS NOT NULL
      UNION SELECT id, historical_winner_partner_id FROM played WHERE historical_winner_partner_id IS NOT NULL
      UNION SELECT id, winner_partner_id FROM played WHERE winner_partner_id IS NOT NULL
    ) GROUP BY player_id
  ), losses AS (
    SELECT player_id, COUNT(*) AS count FROM (
      SELECT id, loser_id AS player_id FROM played WHERE loser_id IS NOT NULL
      UNION SELECT id, historical_loser_partner_id FROM played WHERE historical_loser_partner_id IS NOT NULL
      UNION SELECT id, loser_partner_id FROM played WHERE loser_partner_id IS NOT NULL
    ) GROUP BY player_id
  )
`;
const RANKING_MATCH_COLUMNS = "COALESCE(w.count,0) AS match_wins, COALESCE(l.count,0) AS match_losses";
const RANKING_MATCH_JOINS = "LEFT JOIN wins w ON w.player_id=p.id LEFT JOIN losses l ON l.player_id=p.id";
const TOURNAMENT_LIST_ORDER = `ORDER BY
      CASE COALESCE(status,'scheduled')
        WHEN 'ongoing'     THEN 0
        WHEN 'preparation' THEN 1
        WHEN 'scheduled'   THEN 2
        WHEN 'completed'   THEN 3
        WHEN 'cancelled'   THEN 4
        ELSE 5
      END ASC,
      date DESC,
      created_at DESC`;
// JTTA Park登録の紐づけ(別表・追加のみ・既存データに触れない)。公開側へは出さない。
const playerJtta = require("./lib/player-jtta").create(sqlite, {
  // JTTA Parkの表記が正。取込で選手DBの氏名・ふりがなを更新するときに使う(通常の選手編集と同じ更新経路)
  getPlayer: (id) => stmts.getPlayer.get(id),
  foldName: (s) => _foldNameVariants(s),
  updateNames: (id, data) => updatePlayer(id, data),
});

const stmts = {
  // 戦績/入賞は相関サブクエリ(p1件ごとにmatches/achievementsを走査)だと O(選手数×試合数) になり
  // 選手・試合が増えるほど重化。集約を GROUP BY で1パス化し LEFT JOIN で O(選手数+試合数) へ。出力は不変。
  getPlayers: sqlite.prepare(`
    SELECT p.*,
      COALESCE(ac.wins_ach,0) AS wins_ach,
      COALESCE(ac.seconds,0) AS seconds,
      COALESCE(ac.thirds,0) AS thirds,
      COALESCE(ac.total_achievements,0) AS total_achievements,
      COALESCE(mw.match_wins,0) AS match_wins,
      COALESCE(ml.match_losses,0) AS match_losses
    FROM players p
    LEFT JOIN (
      SELECT player_id,
        SUM(CASE WHEN place=1 THEN 1 ELSE 0 END) AS wins_ach,
        SUM(CASE WHEN place=2 THEN 1 ELSE 0 END) AS seconds,
        SUM(CASE WHEN place=3 THEN 1 ELSE 0 END) AS thirds,
        COUNT(*) AS total_achievements
      FROM achievements GROUP BY player_id
    ) ac ON ac.player_id = p.id
    LEFT JOIN (
      SELECT pid, COUNT(*) AS match_wins FROM (
        SELECT winner_id AS pid FROM matches WHERE winner_id IS NOT NULL AND status!='void' AND loser_name!='BYE' AND winner_name!='BYE' AND COALESCE(is_walkover,0)=0
        UNION ALL
        SELECT historical_winner_partner_id FROM matches WHERE historical_winner_partner_id IS NOT NULL AND status='completed' AND COALESCE(is_walkover,0)=0
        UNION ALL
        SELECT e.partner_player_id AS pid FROM matches m JOIN entrants e ON e.id=m.winner_entrant_id
        WHERE e.partner_player_id IS NOT NULL AND m.loser_name!='BYE' AND m.winner_name!='BYE' AND COALESCE(m.is_walkover,0)=0
      ) GROUP BY pid
    ) mw ON mw.pid = p.id
    LEFT JOIN (
      SELECT pid, COUNT(*) AS match_losses FROM (
        SELECT loser_id AS pid FROM matches WHERE loser_id IS NOT NULL AND status!='void' AND loser_name!='BYE' AND winner_name!='BYE' AND COALESCE(is_walkover,0)=0
        UNION ALL
        SELECT historical_loser_partner_id FROM matches WHERE historical_loser_partner_id IS NOT NULL AND status='completed' AND COALESCE(is_walkover,0)=0
        UNION ALL
        SELECT e.partner_player_id AS pid FROM matches m JOIN entrants e
          ON e.id=CASE WHEN m.winner_entrant_id=m.player1_entrant_id THEN m.player2_entrant_id
            WHEN m.winner_entrant_id=m.player2_entrant_id THEN m.player1_entrant_id END
        WHERE e.partner_player_id IS NOT NULL AND m.loser_name!='BYE' AND m.winner_name!='BYE' AND COALESCE(m.is_walkover,0)=0
      ) GROUP BY pid
    ) ml ON ml.pid = p.id
    WHERE p.merged_into IS NULL
  `),
  getPlayer: sqlite.prepare(`SELECT * FROM players WHERE id = ?`),
  // 集計を伴わない軽量版 (バルク取込の重複判定用 #5)。getPlayers の 3 LEFT JOIN+GROUP BY を避ける。
  getPlayersLite: sqlite.prepare(`SELECT id, name, furigana, team, branch, gender, category, note, appearances, rating FROM players WHERE merged_into IS NULL`),
  getAchievements: sqlite.prepare(`SELECT * FROM achievements WHERE player_id = ? ORDER BY year DESC`),
  insertPlayer: sqlite.prepare(`
    INSERT INTO players (id, player_no, name, furigana, team, branch, gender, category, note, appearances, rating)
    VALUES (@id, @player_no, @name, @furigana, @team, @branch, @gender, @category, @note, @appearances, @rating)
  `),
  updatePlayer: sqlite.prepare(`
    UPDATE players SET name=@name, furigana=@furigana, team=@team, branch=@branch,
      gender=@gender, category=@category, note=@note,
      appearances=@appearances, rating=@rating,
      updated_at=datetime('now','localtime') WHERE id=@id
  `),
  updateRating: sqlite.prepare(`UPDATE players SET rating=?, updated_at=datetime('now','localtime') WHERE id=?`),
  deletePlayer: sqlite.prepare(`DELETE FROM players WHERE id = ?`),
  deleteAllPlayers: sqlite.prepare(`DELETE FROM players`),

  insertAchievement: sqlite.prepare(`
    INSERT INTO achievements (id, player_id, event, tournament, place, type, year)
    VALUES (@id, @player_id, @event, @tournament, @place, @type, @year)
  `),
  deleteAchievement: sqlite.prepare(`DELETE FROM achievements WHERE id = ?`),

  getTournaments: sqlite.prepare(`
    SELECT t.*,
      (SELECT COUNT(*) FROM matches m WHERE m.tournament_id=t.id) AS match_count,
      (SELECT COUNT(*) FROM matches m WHERE m.tournament_id=t.id AND m.status='completed') AS completed_count,
      (SELECT COUNT(DISTINCT player_id) FROM tournament_players tp WHERE tp.tournament_id=t.id) AS player_count
    FROM tournaments t
    ${TOURNAMENT_LIST_ORDER}
  `),
  getTournament: sqlite.prepare(`SELECT * FROM tournaments WHERE id = ?`),
  insertTournament: sqlite.prepare(`
    INSERT INTO tournaments (id, name, date, venue, court_count, status, description, public_view_enabled, state_json)
    VALUES (@id, @name, @date, @venue, @court_count, @status, @description, @public_view_enabled, @state_json)
  `),
  updateTournament: sqlite.prepare(`
    UPDATE tournaments SET name=@name, date=@date, venue=@venue, court_count=@court_count,
      status=@status, description=@description, public_view_enabled=@public_view_enabled, state_json=@state_json,
      updated_at=datetime('now','localtime') WHERE id=@id
  `),
  deleteTournament: sqlite.prepare(`DELETE FROM tournaments WHERE id = ?`),

  // 試合
  getMatchesByTournament: sqlite.prepare(`
    SELECT m.*,
           pe1.partner_player_id AS player1_partner_id, pe1.partner_name AS player1_partner_name, pe1.name AS player1_main_name,
           pe2.partner_player_id AS player2_partner_id, pe2.partner_name AS player2_partner_name, pe2.name AS player2_main_name,
           pe1.bracket_number AS player1_bracket_number, pe2.bracket_number AS player2_bracket_number,
           pe1.entry_round AS player1_entry_round, pe2.entry_round AS player2_entry_round
    FROM matches m
      LEFT JOIN entrants pe1 ON pe1.id = m.player1_entrant_id
      LEFT JOIN entrants pe2 ON pe2.id = m.player2_entrant_id
    WHERE m.tournament_id = ? ORDER BY m.round_order ASC, m.match_no ASC, m.created_at ASC
  `),
  getMatch: sqlite.prepare(`SELECT * FROM matches WHERE id = ?`),
  getMatchesByPlayer: sqlite.prepare(`
    SELECT m.*, t.name AS tournament_name, t.date AS tournament_date,
           pe1.player_id AS player1_main_id, pe1.partner_player_id AS player1_partner_id,
           pe1.partner_name AS player1_partner_name, pe1.name AS player1_main_name,
           pe2.player_id AS player2_main_id, pe2.partner_player_id AS player2_partner_id,
           pe2.partner_name AS player2_partner_name, pe2.name AS player2_main_name,
           pe1.seed AS player1_seed, pe2.seed AS player2_seed
    FROM matches m
      LEFT JOIN tournaments t ON m.tournament_id = t.id
      LEFT JOIN entrants pe1 ON pe1.id = m.player1_entrant_id
      LEFT JOIN entrants pe2 ON pe2.id = m.player2_entrant_id
    WHERE @id IN (m.winner_id,m.loser_id,pe1.partner_player_id,pe2.partner_player_id,m.historical_winner_partner_id,m.historical_loser_partner_id)
      AND m.status!='void'
      AND m.loser_name != 'BYE' AND m.winner_name != 'BYE' AND COALESCE(m.is_walkover,0) = 0
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    ORDER BY t.date DESC, m.round_order ASC, m.match_no ASC
  `),
  // 棄権・不戦勝(is_walkover=1。BYEは除く)の試合。勝敗履歴にだけ載せる(勝敗数・Elo・セット数には入れない)
  getWalkoversByPlayer: sqlite.prepare(`
    SELECT m.*, t.name AS tournament_name, t.date AS tournament_date
    FROM matches m
      LEFT JOIN tournaments t ON m.tournament_id = t.id
    WHERE @id IN (m.winner_id,m.loser_id,m.historical_winner_partner_id,m.historical_loser_partner_id)
      AND m.status!='void'
      AND m.loser_name != 'BYE' AND m.winner_name != 'BYE' AND COALESCE(m.is_walkover,0) = 1
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    ORDER BY t.date DESC, m.round_order ASC, m.match_no ASC
  `),
  insertMatch: sqlite.prepare(`
    INSERT INTO matches (id, tournament_id, event, round, round_order, match_no,
      winner_id, loser_id, winner_name, loser_name, winner_team, loser_team,
      sets_json, winner_sets, loser_sets, played_at, note)
    VALUES (@id, @tournament_id, @event, @round, @round_order, @match_no,
      @winner_id, @loser_id, @winner_name, @loser_name, @winner_team, @loser_team,
      @sets_json, @winner_sets, @loser_sets, @played_at, @note)
  `),
  updateMatch: sqlite.prepare(`
    UPDATE matches SET event=@event, round=@round, round_order=@round_order, match_no=@match_no,
      winner_id=@winner_id, loser_id=@loser_id, winner_name=@winner_name, loser_name=@loser_name,
      winner_team=@winner_team, loser_team=@loser_team, sets_json=@sets_json,
      winner_sets=@winner_sets, loser_sets=@loser_sets, played_at=@played_at, note=@note
    WHERE id=@id
  `),
  deleteMatch: sqlite.prepare(`DELETE FROM matches WHERE id = ?`),
  deleteMatchesByTournament: sqlite.prepare(`DELETE FROM matches WHERE tournament_id = ?`),

  // 出場選手
  getTournamentPlayers: sqlite.prepare(`
    SELECT p.*, tp.event AS entry_event, tp.seed
    FROM tournament_players tp
    JOIN players p ON tp.player_id = p.id
    WHERE tp.tournament_id = ?
    ORDER BY tp.seed ASC, p.furigana ASC
  `),
  insertTournamentPlayer: sqlite.prepare(`
    INSERT OR IGNORE INTO tournament_players (tournament_id, player_id, event, seed)
    VALUES (@tournament_id, @player_id, @event, @seed)
  `),
  deleteTournamentPlayer: sqlite.prepare(`
    DELETE FROM tournament_players WHERE tournament_id=? AND player_id=?
  `),
  clearTournamentPlayers: sqlite.prepare(`DELETE FROM tournament_players WHERE tournament_id=?`),

  // 統計
  checkDatabase: sqlite.prepare("SELECT 1 FROM sqlite_schema LIMIT 1"),
  countPlayers: sqlite.prepare(`SELECT COUNT(*) AS count FROM players WHERE merged_into IS NULL`),
  countTeams: sqlite.prepare(`SELECT COUNT(DISTINCT team) AS count FROM players WHERE team != '' AND merged_into IS NULL`),
  countAchievements: sqlite.prepare(`SELECT COUNT(*) AS count FROM achievements`),
  countMatches: sqlite.prepare(`SELECT COUNT(*) AS count FROM matches`),
  countTournaments: sqlite.prepare(`SELECT COUNT(*) AS count FROM tournaments`),
  topPlayers: sqlite.prepare(`
    ${RANKING_MATCH_TOTALS}
    SELECT p.id, p.name, p.team, p.rating,
      (SELECT COUNT(*) FROM achievements a WHERE a.player_id=p.id AND a.place=1) AS wins,
      (SELECT COUNT(*) FROM achievements a WHERE a.player_id=p.id AND a.place=2) AS seconds,
      (SELECT COUNT(*) FROM achievements a WHERE a.player_id=p.id AND a.place=3) AS thirds,
      (SELECT COUNT(*) FROM achievements a WHERE a.player_id=p.id) AS total,
      ${RANKING_MATCH_COLUMNS}
    FROM players p
    ${RANKING_MATCH_JOINS}
    WHERE p.merged_into IS NULL AND (
         (SELECT COUNT(*) FROM achievements a WHERE a.player_id=p.id) > 0
      OR (SELECT COUNT(*) FROM matches m WHERE m.winner_id=p.id OR m.loser_id=p.id) > 0)
    ORDER BY total DESC, match_wins DESC
    LIMIT 20
  `),
  ratingRanking: sqlite.prepare(`
    ${RANKING_MATCH_TOTALS}
    SELECT p.id, p.name, p.team, p.rating, p.gender, p.category,
      ${RANKING_MATCH_COLUMNS}
    FROM players p
    ${RANKING_MATCH_JOINS}
    WHERE p.merged_into IS NULL
      AND (SELECT COUNT(*) FROM matches m WHERE m.winner_id=p.id OR m.loser_id=p.id) > 0
    ORDER BY rating DESC LIMIT 50
  `),
};

// ── 選手 ────────────────────────────────────────────────
// 検索語の正規化(2026-07-17): 全半角(NFKC)・カタカナ→ひらがな・空白除去・小文字化。
// 「サトウ」「ｻﾄｳ」「さとう」「佐藤」のどれで打っても同じ選手に当たるようにする。
// admin(/api/players)と viewer(/api/public/players)の両方が getPlayers を通るため挙動が統一される。
const _searchNorm = require("./public/shared/player-search");

// 公開判定済みの大会だけを対象に、完了試合の選手をまとめて抽出する。
function completedPlayerIdsForTournaments(ids) {
  if (!ids.length) return new Set();
  const rows = sqlite.prepare(`SELECT m.winner_id, m.loser_id,
    CASE WHEN COALESCE(m.is_walkover,0)=0 THEN a.partner_player_id END AS partner1,
    CASE WHEN COALESCE(m.is_walkover,0)=0 THEN b.partner_player_id END AS partner2
    FROM matches m
    LEFT JOIN entrants a ON a.id=m.player1_entrant_id
    LEFT JOIN entrants b ON b.id=m.player2_entrant_id
    WHERE m.tournament_id IN (SELECT value FROM json_each(?)) AND m.result_source IS NOT 'historical_manual'
      AND m.status='completed' AND COALESCE(m.review_state,'') NOT IN ('pending','recheck','void')
      AND m.winner_name NOT IN ('','BYE') AND m.loser_name NOT IN ('','BYE')`).all(JSON.stringify(ids));
  return new Set(rows.flatMap(r => [r.winner_id, r.loser_id, r.partner1, r.partner2]).filter(Boolean));
}

// 公開用名鑑には、終了した大会の原本取込・手修正のうち、両者を照合済みの結果を載せる。
function getDirectoryHistoricalMatches() {
  return sqlite.prepare(`
    SELECT m.id, m.tournament_id, m.winner_id, m.loser_id,
      wp.id AS winner_partner_id, lp.id AS loser_partner_id
    FROM matches m
    JOIN tournaments t ON t.id=m.tournament_id
    JOIN players w ON w.id=m.winner_id AND w.merged_into IS NULL
    JOIN players l ON l.id=m.loser_id AND l.merged_into IS NULL
    LEFT JOIN players wp ON wp.id=m.historical_winner_partner_id AND wp.merged_into IS NULL
    LEFT JOIN players lp ON lp.id=m.historical_loser_partner_id AND lp.merged_into IS NULL
    WHERE t.status IN ('completed','archived') AND t.id<>?
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
      AND m.status='completed' AND m.result_source IN ('historical_pdf','historical_manual')
      AND COALESCE(m.review_state,'') IN ('','confirmed','resolved')
      AND m.winner_id<>m.loser_id AND m.winner_name NOT IN ('','BYE') AND m.loser_name NOT IN ('','BYE')
  `).all(MANUAL_TID);
}

// 名鑑の初期化で戦績や入賞の全体集計を先に行う必要はない。
const directoryPlayers = sqlite.prepare(`
  SELECT id, name, furigana, team, branch, gender, category, historical_roster_private
  FROM players WHERE merged_into IS NULL
`);
const directoryTournaments = sqlite.prepare(`
  SELECT id, name, date, level, public_view_enabled, event_config FROM tournaments WHERE id<>?
  ${TOURNAMENT_LIST_ORDER}
`);
function getDirectoryPlayers() {
  return directoryPlayers.all();
}
function getDirectoryTournaments() {
  return directoryTournaments.all(MANUAL_TID);
}

// 名鑑の一覧に使う列だけを全体で一度読む。回戦・得点・所属履歴は個人詳細で読む。
const directoryMatchSides = sqlite.prepare(`
  SELECT m.id, m.tournament_id, m.status, m.review_state, m.result_source, m.public_player_history, m.is_walkover,
    m.winner_id, m.loser_id, m.historical_winner_partner_id, m.historical_loser_partner_id,
    m.winner_entrant_id, m.player1_entrant_id, m.player2_entrant_id,
    a.player_id AS player1_main_id, a.partner_player_id AS player1_partner_id,
    b.player_id AS player2_main_id, b.partner_player_id AS player2_partner_id
  FROM matches m
  LEFT JOIN tournaments t ON t.id=m.tournament_id
  LEFT JOIN entrants a ON a.id=m.player1_entrant_id
  LEFT JOIN entrants b ON b.id=m.player2_entrant_id
  WHERE m.status='completed' AND m.winner_name!='BYE' AND m.loser_name!='BYE'
    AND COALESCE(m.is_walkover,0) IN (0,1)
    AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
`);
function getDirectoryMatchSides() {
  return directoryMatchSides.all().map(m => {
    const sides = m.is_walkover
      ? { winnerPartner: m.historical_winner_partner_id, loserPartner: m.historical_loser_partner_id }
      : matchPlayerSides(m);
    m.winner_partner_id = sides.winnerPartner;
    m.loser_partner_id = sides.loserPartner;
    return m;
  });
}

// 実選手同士の確定結果がある開催回を数える。不戦勝・棄権は含み、BYEと個別記録は除く。
const appearanceResult = `m.status='completed' AND m.tournament_id!='${MANUAL_TID}'
  AND m.winner_name NOT IN ('','BYE') AND m.loser_name NOT IN ('','BYE')`;
const _appearanceCountStmt = sqlite.prepare(`
  SELECT pid, COUNT(DISTINCT tournament_id) AS n FROM (
    SELECT winner_id AS pid, tournament_id FROM matches m WHERE winner_id IS NOT NULL AND ${appearanceResult}
    UNION ALL
    SELECT loser_id AS pid, tournament_id FROM matches m WHERE loser_id IS NOT NULL AND ${appearanceResult}
    UNION ALL
    SELECT historical_winner_partner_id, tournament_id FROM matches m WHERE historical_winner_partner_id IS NOT NULL AND ${appearanceResult}
    UNION ALL
    SELECT historical_loser_partner_id, tournament_id FROM matches m WHERE historical_loser_partner_id IS NOT NULL AND ${appearanceResult}
    UNION ALL
    SELECT e.partner_player_id AS pid, m.tournament_id FROM matches m JOIN entrants e
      ON e.id=m.player1_entrant_id OR e.id=m.player2_entrant_id
    WHERE e.partner_player_id IS NOT NULL AND ${appearanceResult}
  ) GROUP BY pid`);
const _appearanceEditionsStmt = sqlite.prepare(`
  SELECT DISTINCT t.id, t.name, t.date FROM matches m JOIN tournaments t ON t.id=m.tournament_id
  WHERE ${appearanceResult} AND (@id IN (m.winner_id,m.loser_id,m.historical_winner_partner_id,m.historical_loser_partner_id) OR EXISTS (
    SELECT 1 FROM entrants e WHERE (e.id=m.player1_entrant_id OR e.id=m.player2_entrant_id) AND e.partner_player_id=@id
  ))`);
function _appearanceMap() {
  const m = new Map();
  for (const r of _appearanceCountStmt.all()) if (r.pid) m.set(r.pid, r.n);
  return m;
}

// 管理用の選手一覧。氏名・ふりがな・番号・所属で検索できるようにし、出場回数は戦績から集計する。
function getPlayers({ search, gender, category, team, sort, showTournamentTeam } = {}) {
  let rows = stmts.getPlayers.all();
  // 出場回数は試合データ由来の自動集計に一本化(手動列は表示・ソートに使わない・2026-07-18)。
  const appMap = _appearanceMap();
  rows.forEach(r => { r.appearances = appMap.get(r.id) || 0; });
  if (showTournamentTeam) {
    const history = tournamentAffiliationStore().all(_todayJST());
    const dates = new Map(sqlite.prepare("SELECT player_id,max(start_date) day FROM affiliations WHERE coalesce(end_date,'')='' GROUP BY player_id").all().map(a=>[a.player_id,a.day]));
    for (const row of rows) Object.assign(row,preferredResultTeam(row.id,history.get(row.id) || [],row.team,dates.get(row.id)||""));
  }
  if (search) {
    const q = _searchNorm(search);
    rows = rows.filter(r =>
      _searchNorm(r.name).includes(q) ||
      _parseAliases(r.name_aliases).some(n => _searchNorm(n).includes(q)) ||
      (r.player_no || "") === q ||
      _searchNorm(r.furigana).includes(q) ||
      _searchNorm(r.display_team).includes(q) ||
      _searchNorm(r.team).includes(q) ||
      _searchNorm(r.branch).includes(q)
    );
  }
  if (gender && gender !== "all") rows = rows.filter(r => r.gender === gender);
  if (category && category !== "all") rows = rows.filter(r => r.category === category);
  const effectiveTeam = r => r.display_team ?? r.team ?? "";
  if (team && team !== "all") rows = rows.filter(r => effectiveTeam(r) === team);

  switch (sort) {
    case "furigana": rows.sort((a, b) => (a.furigana || "").localeCompare(b.furigana || "", "ja")); break;
    case "team": rows.sort((a, b) => effectiveTeam(a).localeCompare(effectiveTeam(b), "ja")); break;
    case "appearances": rows.sort((a, b) => (b.appearances || 0) - (a.appearances || 0)); break;
    case "rating": rows.sort((a, b) => (b.rating || 1500) - (a.rating || 1500)); break;
    case "wins": rows.sort((a, b) => (b.match_wins || 0) - (a.match_wins || 0)); break;
    case "achievements": rows.sort((a, b) => (b.total_achievements || 0) - (a.total_achievements || 0)); break;
    case "name": rows.sort((a, b) => a.name.localeCompare(b.name, "ja")); break;
    default: rows.sort((a, b) => (a.furigana || a.name).localeCompare(b.furigana || b.name, "ja"));
  }
  return rows;
}

// 統合(マージ)済みの選手IDを統合先へ解決する (A→B→C のチェーン対応・最大10段)。
// 「IDで選手を引く」共通経路はここを通すことで、旧IDのリンク/QR/ブックマークが切れない。
function resolvePlayerId(id) {
  let cur = id, hops = 0;
  while (cur && hops < 10) {
    const row = sqlite.prepare("SELECT merged_into FROM players WHERE id = ?").get(cur);
    if (!row || !row.merged_into) return cur;
    cur = row.merged_into; hops++;
  }
  return cur;
}

// 戦績に出す大会名: 「2026年度 中学新人戦」。年度は大会日付から学校年度(4月始まり)。
// 大会名にすでに年(2026年・2026年度・令和8年度・R8 など)が入っていれば足さない。日付が読めなければ大会名のまま。
function tournamentLabel(name, date) {
  const n = String(name || "").trim() || "大会";
  if (/(19|20)\d{2}\s*年|令和\s*\d+\s*年|平成\s*\d+\s*年|(?:^|[^0-9A-Za-z])R\s*\d+\s*年度|(?:19|20)\d{2}/.test(n)) return n;
  const m = String(date || "").match(/^(\d{4})[-/.](\d{1,2})/);
  if (!m) return n;
  const y = +m[1], mo = +m[2];
  if (mo < 1 || mo > 12) return n;
  return (mo >= 4 ? y : y - 1) + "年度 " + n;
}

// 対戦相手の所属。試合に書かれた所属が空なら、その大会の日付時点の所属履歴(affiliationAt)で補う。
// それでも分からなければ空文字(表示側が「所属不明」と出す)。
function _oppTeamOf(m, playerId, winnerSide) {
  const won = winnerSide === undefined ? m.winner_id === playerId : winnerSide;
  const own = String((won ? m.loser_team : m.winner_team) || "").trim();
  if (own) return own;
  const oppId = won ? m.loser_id : m.winner_id;
  if (!oppId) return "";
  try {
    const a = affiliationAt(oppId, m.tournament_date || m.played_at || "");
    const hit = (a || []).find(x => String(x.team || "").trim());
    return hit ? String(hit.team).trim() : "";
  } catch (_) { return ""; }
}

function matchPlayerSides(m) {
  const winnerIsP1 = m.winner_entrant_id
    ? m.winner_entrant_id === m.player1_entrant_id
    : !!(m.winner_id && m.winner_id === m.player1_main_id);
  const winnerIsP2 = m.winner_entrant_id
    ? m.winner_entrant_id === m.player2_entrant_id
    : !!(m.winner_id && m.winner_id === m.player2_main_id);
  const winnerSide = winnerIsP1 ? 1 : winnerIsP2 ? 2 : 0;
  const winnerPartner = m.historical_winner_partner_id || (winnerSide === 1 ? m.player1_partner_id : winnerSide === 2 ? m.player2_partner_id : null);
  const loserPartner = m.historical_loser_partner_id || (winnerSide === 1 ? m.player2_partner_id : winnerSide === 2 ? m.player1_partner_id : null);
  return { winnerSide, winnerPartner, loserPartner };
}

function getPlayerRecord(id) {
  let player = stmts.getPlayer.get(id);
  if (player && player.merged_into) {
    // 統合済みID → 統合先(正)の選手を返す。redirected_from で旧ID経由だと分かるようにする。
    const resolved = stmts.getPlayer.get(resolvePlayerId(id));
    if (resolved) { player = resolved; player.redirected_from = id; }
  }
  return player || null;
}

let historicalPlayerDisplay;
function getPlayer(id, { includeAppearanceBreakdown = false } = {}) {
  const player = getPlayerRecord(id);
  if (!player) return null;
  player.achievements = stmts.getAchievements.all(player.id);
  player.matches = stmts.getMatchesByPlayer.all({ id: player.id }).map(m => {
    const { winnerSide, winnerPartner, loserPartner } = matchPlayerSides(m);
    const onWinnerSide = m.winner_id === player.id || winnerPartner === player.id;
    const winnerMainName = winnerSide === 1 ? m.player1_main_name : winnerSide === 2 ? m.player2_main_name : m.winner_name;
    const loserMainName = winnerSide === 1 ? m.player2_main_name : winnerSide === 2 ? m.player1_main_name : m.loser_name;
    return {
      ...m, sets: JSON.parse(m.sets_json || "[]"), winner_slot: winnerSide ||
        (m.winner_id && m.winner_id === m.player1_id ? 1 : m.winner_id && m.winner_id === m.player2_id ? 2 : 0),
      opp_team: _oppTeamOf(m, player.id, onWinnerSide),
      tournament_label: tournamentLabel(m.tournament_name, m.tournament_date),
      winner_partner_id: winnerPartner || null, loser_partner_id: loserPartner || null,
      winner_main_name: winnerMainName || m.winner_name, loser_main_name: loserMainName || m.loser_name,
      winner_partner_name: m.historical_winner_partner_name || (winnerSide === 1 ? m.player1_partner_name : winnerSide === 2 ? m.player2_partner_name : ""),
      loser_partner_name: m.historical_loser_partner_name || (winnerSide === 1 ? m.player2_partner_name : winnerSide === 2 ? m.player1_partner_name : ""),
    };
  }).filter(m => m.winner_id === player.id || m.loser_id === player.id ||
    m.winner_partner_id === player.id || m.loser_partner_id === player.id);
  // 棄権・不戦勝は勝敗履歴にだけ載せる別の並び。勝敗数・Elo・セット数の元(player.matches)には混ぜない
  player.walkovers = stmts.getWalkoversByPlayer.all({ id: player.id }).map(m => ({
    ...m, winner_partner_id: m.historical_winner_partner_id, loser_partner_id: m.historical_loser_partner_id,
    winner_partner_name: m.historical_winner_partner_name, loser_partner_name: m.historical_loser_partner_name,
    winner_main_name: m.winner_name, loser_main_name: m.loser_name,
    sets: [], opp_team: _oppTeamOf(m, player.id, m.winner_id === player.id || m.historical_winner_partner_id === player.id),
    withdrew: m.loser_id === player.id || m.historical_loser_partner_id === player.id, tournament_label: tournamentLabel(m.tournament_name, m.tournament_date)
  }));
  const roundViews = new Map();
  let display;
  const tournamentRound = m => {
    if (!["historical_pdf","historical_manual"].includes(m.result_source)) return m;
    historicalPlayerDisplay ??= require("./lib/historical-identity-display").createHistoricalIdentityDisplay(sqlite);
    display ??= historicalPlayerDisplay();
    const labels = display.match(m,m.tournament_date || m.played_at);
    const won = m.winner_id === player.id || m.winner_partner_id === player.id;
    if (!roundViews.has(m.tournament_id)) roundViews.set(m.tournament_id,historicalRoundView(sqlite,m.tournament_id));
    return {...roundViews.get(m.tournament_id).match(m),...labels,
      opp_team:labels[won ? "loser_display_team" : "winner_display_team"] || m.opp_team};
  };
  player.matches=player.matches.map(tournamentRound);
  player.walkovers=player.walkovers.map(tournamentRound);
  // 出場回数は試合データ由来の自動集計に一本化(オーナー決定 2026-07-18・手動appearances列は表示に使わない)。
  // = その選手が対戦した(winner/loser)大会の異なり数。閲覧・詳細の「出場大会」と同義になり、カードの
  //   「出場N回」と食い違わない。統合(merged_into)後はmatchesがsurvivorへ張り替わるので統合先で合算される。
  const editions = _appearanceEditionsStmt.all({ id: player.id });
  player.appearances = editions.length;
  if (includeAppearanceBreakdown) player.tournament_appearances = summarizeAppearances({ kvGet }, editions);
  // 大会レベル別の勝敗内訳 (全道/全国の戦績を別記録)
  player.level_stats = getPlayerLevelStats(player.id);
  player.affiliations = listAffiliations(player.id);   // 所属履歴 (#298)
  // 統合(マージ)で吸収した旧登録名(表記が異なるもののみ・チェーン対応)。
  // 過去大会の紙面・旧表記と同一人物であることを閲覧者が照合できる(2026-07-17)。
  try {
    player.former_names = sqlite.prepare(`
      WITH RECURSIVE chain(id) AS (
        SELECT id FROM players WHERE merged_into = @root
        UNION ALL
        SELECT p.id FROM players p JOIN chain c ON p.merged_into = c.id
      )
      SELECT DISTINCT name FROM players WHERE id IN (SELECT id FROM chain) AND name != @name
    `).all({ root: player.id, name: player.name }).map(r => r.name);
  } catch (e) { player.former_names = []; }
  player.identity_history = sqlite.prepare(`WITH RECURSIVE chain(id) AS (
      SELECT @id UNION SELECT p.id FROM players p JOIN chain c ON p.merged_into=c.id)
    SELECT pm.* FROM player_merges pm WHERE pm.survivor_id IN (SELECT id FROM chain)
      OR pm.dup_id IN (SELECT id FROM chain) ORDER BY pm.rowid DESC`).all({ id: player.id })
    .map(r => ({ id: r.id, ...mergeIdentityChange(r), operator: r.operator,
      recorded_at: r.merged_at, undone_at: r.undone_at })).filter(r => r.kind);
  player.former_names = [...new Set([...player.former_names, ...player.identity_history
    .filter(r => !r.undone_at).flatMap(r => [r.old_name, r.new_name])])].filter(n => n && n !== player.name);
  return player;
}

// 選手の勝敗を大会レベル(地区/オープン)別に集計。
// 全道/全国(hokkaido/national)は「選手DBに反映しない独立運用」のため除外 (#227)。
function getPlayerLevelStats(playerId) {
  const rows = sqlite.prepare(`
    SELECT COALESCE(t.level,'district') AS level,
      SUM(CASE WHEN @id IN (m.winner_id,we.partner_player_id,m.historical_winner_partner_id) THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN @id IN (m.loser_id,le.partner_player_id,m.historical_loser_partner_id) THEN 1 ELSE 0 END) AS losses
    FROM matches m
    JOIN tournaments t ON t.id = m.tournament_id
    LEFT JOIN entrants we ON we.id=m.winner_entrant_id
    LEFT JOIN entrants le ON le.id=CASE WHEN m.winner_entrant_id=m.player1_entrant_id THEN m.player2_entrant_id
      WHEN m.winner_entrant_id=m.player2_entrant_id THEN m.player1_entrant_id END
    WHERE @id IN (m.winner_id,m.loser_id,we.partner_player_id,le.partner_player_id,m.historical_winner_partner_id,m.historical_loser_partner_id)
      AND m.status='completed'
      AND m.winner_name != 'BYE' AND m.loser_name != 'BYE' AND COALESCE(m.is_walkover,0) = 0
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    GROUP BY COALESCE(t.level,'district')
  `).all({ id: playerId });
  const out = {};
  rows.forEach(r => { out[r.level] = { wins: r.wins || 0, losses: r.losses || 0 }; });
  return out;
}

// 全試合の平均値 (選手プロフィールの「全体平均との相対」比較用 #243)。
// 地区大会のみ集計 (選手DBの対象範囲に合わせ hokkaido/national は除外)。60秒キャッシュ。
let _gmaCache = null, _gmaAt = 0;
function getGlobalMatchAverages() {
  const now = Date.now();
  if (_gmaCache && now - _gmaAt < 60000) return _gmaCache;
  const row = sqlite.prepare(`
    SELECT COUNT(*) AS n,
      SUM(CASE WHEN winner_sets>0 AND loser_sets=winner_sets-1 THEN 1 ELSE 0 END) AS fullset,
      AVG(CASE WHEN duration_sec>0 AND duration_sec<86400 THEN duration_sec END) AS avgdur,
      SUM(CASE WHEN duration_sec>0 AND duration_sec<86400 THEN 1 ELSE 0 END) AS durn
    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
    WHERE m.status='completed' AND COALESCE(m.is_walkover,0)=0
      AND m.winner_name!='BYE' AND m.loser_name!='BYE'
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
  `).get();
  const n = (row && row.n) || 0;
  _gmaCache = {
    matches: n,
    // 全対戦は勝敗・セットが 1:1 のため、勝率/セット率/フルセット勝率の全体平均は定義上50%。
    winRatePct: 50, setRatePct: 50, fullSetWinPct: 50,
    fullSetFreqPct: n ? Math.round(((row.fullset || 0) / n) * 100) : 0,
    avgDurationSec: row && row.avgdur ? Math.round(row.avgdur) : 0,
    durationSamples: (row && row.durn) || 0,
  };
  _gmaAt = now;
  return _gmaCache;
}

// 全体統計ダッシュボード用の横断集計 (viewer 統計タブ)。母集団は選手DB統計と同じ
// 地区大会・BYE不戦勝除外。データが薄い指標は「n」を返し、呼び出し側(viewer)が母数ガードで
// 「集計中」表示にする(空カード・n過小の誤誘導を防ぐ)。60秒キャッシュ。
let _breakdownCache = null, _breakdownAt = 0;
function getPublicBreakdowns() {
  const now = Date.now();
  if (_breakdownCache && now - _breakdownAt < 60000) return _breakdownCache;
  const all = (s) => sqlite.prepare(s).all();
  const get = (s) => sqlite.prepare(s).get();
  // 活動量系の母集団: 結果が記録された実試合(勝者名あり・BYE不戦勝除外・地区大会)。
  // winner_id ではなく winner_name で判定する(取込データは選手マスタ未リンクで winner_id が
  // 空でも「試合は行われた」ため。id 必須にすると種目別・年度別が大幅に欠落する)。
  const MJOIN = `FROM matches m JOIN tournaments t ON t.id = m.tournament_id
    WHERE COALESCE(m.is_walkover,0)=0 AND m.winner_name<>'' AND m.winner_name<>'BYE' AND m.loser_name<>'BYE'
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')`;

  // 選手構成 (players。試合と独立)
  const categoryDist = all(`SELECT COALESCE(NULLIF(category,''),'general') AS k, COUNT(*) AS c
    FROM players WHERE merged_into IS NULL GROUP BY k ORDER BY c DESC`);
  const genderDist = all(`SELECT COALESCE(NULLIF(gender,''),'unknown') AS k, COUNT(*) AS c
    FROM players WHERE merged_into IS NULL GROUP BY k ORDER BY c DESC`);
  const branchPlayerDist = all(`SELECT branch AS k, COUNT(*) AS c
    FROM players WHERE merged_into IS NULL AND branch<>'' GROUP BY branch ORDER BY c DESC LIMIT 12`);

  // 試合の活動量 (種目別・年度別・月別)
  const eventCounts = all(`SELECT m.event AS k, COUNT(*) AS c ${MJOIN} AND m.event<>'' GROUP BY m.event ORDER BY c DESC LIMIT 12`);
  const byYear = all(`SELECT substr(t.date,1,4) AS k, COUNT(*) AS c ${MJOIN} AND t.date<>'' GROUP BY k ORDER BY k`);
  const byMonth = all(`SELECT substr(t.date,1,7) AS k, COUNT(*) AS c ${MJOIN} AND t.date<>'' GROUP BY k ORDER BY k`);

  // 試合の中身 (スコアが入った試合=winner_sets>0 のみ。母数が少なければ呼び出し側で「集計中」)
  const g = get(`SELECT COUNT(*) AS n,
      AVG(m.winner_sets + m.loser_sets) AS avgg,
      SUM(CASE WHEN m.winner_sets>0 AND m.loser_sets=m.winner_sets-1 THEN 1 ELSE 0 END) AS fullset,
      SUM(CASE WHEN m.loser_sets=0 THEN 1 ELSE 0 END) AS shut
    ${MJOIN} AND m.winner_sets>0`);
  const gn = (g && g.n) || 0;
  const gameStats = {
    n: gn,
    avgGames: gn ? Math.round((g.avgg || 0) * 10) / 10 : null,
    fullSetPct: gn ? Math.round(((g.fullset || 0) / gn) * 100) : null,
    shutoutPct: gn ? Math.round(((g.shut || 0) / gn) * 100) : null,
  };

  // 規模
  const venueCount = (get(`SELECT COUNT(DISTINCT venue) AS c FROM tournaments WHERE venue<>''`) || {}).c || 0;
  const activeMatches = (get(`SELECT COUNT(*) AS c ${MJOIN}`) || {}).c || 0;
  const branchCount = (get(`SELECT COUNT(DISTINCT branch) AS c FROM players WHERE merged_into IS NULL AND branch<>''`) || {}).c || 0;

  _breakdownCache = {
    categoryDist, genderDist, branchPlayerDist,
    eventCounts, byYear, byMonth, gameStats,
    venueCount, activeMatches, branchCount,
  };
  _breakdownAt = now;
  return _breakdownCache;
}

// 所属(または現カテゴリ文字列)から学年カテゴリを推定。該当なし=null。(#247)
// 所属名(学校名)から学種カテゴリを判定する。オーナー要望(2026-07-17)で判定を強めに:
// 正式名称(中学/高校/大学/小学…)に加え、末尾の略字(○○中/○○高/○○大/○○小)も拾う。
// 略字は【末尾限定】=中間一致にしない。これで「大楽毛/中標津/小樽」等の地名や「田中」等の
// 氏名を誤って学校と判定するのを避ける(所属欄の末尾に学種略字が付くのが実際の表記のため)。
function detectSchoolCategory(team, category) {
  const s = String(team || "") + " " + String(category || "");
  // 1) 正式名称(どこにあっても学種が確定する語)を優先
  if (/高等学校|高校|高等専門|高専/.test(s)) return "high";
  if (/中学|中等/.test(s)) return "middle";
  if (/小学/.test(s)) return "elementary";
  if (/大学/.test(s)) return "university";   // 大学校(防大等)も含む
  // 2) 略字(所属名の末尾のみ)。全半角空白と末尾のチーム区分マーカー(A)/（1）を落としてから判定。
  const t = String(team || "").replace(/[\s　]+/g, "").replace(/[（(][A-D0-9][)）]$/, "");
  if (/高$/.test(t)) return "high";        // ○○高
  if (/中$/.test(t)) return "middle";       // ○○中
  if (/大$/.test(t)) return "university";    // ○○大(教育大 等)
  if (/小$/.test(t)) return "elementary";    // ○○小
  return null;
}
const _VALID_CATS = ["elementary", "middle", "high", "university", "general", "individual"];
// カテゴリ自動補完: 明示的に選ばれた正規カテゴリは尊重し、general/不正値のみ所属から推定。
function _autoCategory(team, cat) {
  let c = cat || "general";
  const auto = detectSchoolCategory(team, cat);
  if (auto && (c === "general" || !_VALID_CATS.includes(c))) c = auto;
  return c;
}
// 既存全選手のカテゴリを所属から一括自動振り分け (#247)。
// opts.dry_run=true でプレビュー(変更一覧のみ返し、DBは書き換えない=人が確認してから適用)。
function normalizePlayerCategories(opts) {
  opts = opts || {};
  const all = stmts.getPlayers.all();
  const changes = [];
  for (const p of all) {
    const cat = detectSchoolCategory(p.team, p.category);
    if (cat && cat !== (p.category || "general"))
      changes.push({ id: p.id, name: p.name, team: p.team || "", from: p.category || "general", to: cat });
  }
  if (opts.dry_run) return { updated: 0, total: all.length, changes };
  const upd = sqlite.prepare("UPDATE players SET category=?, updated_at=datetime('now','localtime') WHERE id=?");
  const tx = sqlite.transaction(() => { changes.forEach(c => upd.run(c.to, c.id)); });
  tx();
  return { updated: changes.length, total: all.length, changes };
}

// 既存全選手の支部名を、取込と同じ正規化ルール(normalizeShibuName: 釧路市→釧路・根室管内→根室
// ・根釧→釧根 等)で一括整形する。空欄の支部は触らない(データを捏造しない)。
// opts.dry_run=true でプレビュー。
function normalizePlayerBranches(opts) {
  opts = opts || {};
  const all = stmts.getPlayers.all();
  const changes = [];
  for (const p of all) {
    const cur = (p.branch || "").trim();
    if (!cur) continue;
    const norm = normalizeShibuName(cur);
    if (norm && norm !== cur) changes.push({ id: p.id, name: p.name, from: cur, to: norm });
  }
  if (opts.dry_run) return { updated: 0, total: all.length, changes };
  const upd = sqlite.prepare("UPDATE players SET branch=?, updated_at=datetime('now','localtime') WHERE id=?");
  const tx = sqlite.transaction(() => { changes.forEach(c => upd.run(c.to, c.id)); });
  tx();
  return { updated: changes.length, total: all.length, changes };
}

// 大会に出た選手(申込・組合せの出場者。ダブルスは相方も)の支部を、指定した1つにそろえる(オーナー依頼 2026-11-24)。
// 支部(players.branch)だけを書き換え、所属(学校名・クラブ名)と所属履歴には触れない。
// overwrite=false(既定)は支部が空欄の人だけ。true は別の支部が入っている人も書き換える(変更前の支部がプレビューに出る)。
// opts.dry_run=true でプレビュー(DB不変)。統合済みの選手は統合先で数える。
function setTournamentPlayersBranch(tournamentId, branch, opts) {
  opts = opts || {};
  const tid = String(tournamentId || "");
  if (!sqlite.prepare("SELECT 1 FROM tournaments WHERE id=?").get(tid)) return { error: "大会が見つかりません" };
  const to = normalizeShibuName(String(branch || "").trim());
  if (!to) return { error: "支部を指定してください" };
  const ids = new Set();
  sqlite.prepare("SELECT player_id, partner_player_id FROM entrants WHERE tournament_id=?").all(tid)
    .forEach(r => { [r.player_id, r.partner_player_id].forEach(x => { if (x) ids.add(resolvePlayerId(x)); }); });
  const changes = []; let same = 0, kept = 0;
  ids.forEach(id => {
    const p = sqlite.prepare("SELECT id, name, team, branch FROM players WHERE id=? AND merged_into IS NULL").get(id);
    if (!p) return;
    const cur = String(p.branch || "").trim();
    if (cur && normalizeShibuName(cur) === to) { same++; return; }
    if (cur && !opts.overwrite) { kept++; return; }
    changes.push({ id: p.id, name: p.name, team: p.team || "", from: cur, to });
  });
  changes.sort((a, b) => String(a.team).localeCompare(String(b.team), "ja") || String(a.name).localeCompare(String(b.name), "ja"));
  const base = { total: ids.size, already_same: same, kept_other: kept, changes };
  if (opts.dry_run) return { updated: 0, ...base };
  const upd = sqlite.prepare("UPDATE players SET branch=?, updated_at=datetime('now','localtime') WHERE id=?");
  sqlite.transaction(() => { changes.forEach(c => upd.run(c.to, c.id)); })();
  return { updated: changes.length, ...base };
}

// 支部が空欄の選手に、【入力済みの選手からの推測】で支部を補完する(オーナー要望 2026-07-17)。
// 手がかりは所属(team): 支部が入っている選手から「所属→支部」の多数決マップを作り、同じ所属で
// 支部が空欄の選手に埋める。所属の表記ゆれは _normClub、支部の表記ゆれは normalizeShibuName で吸収。
// 同数で割れる所属は曖昧なので埋めない(人の判断へ)。所属が無い/対応が無い選手は変更しない。
// opts.dry_run=true でプレビュー(DB不変)。
function inferPlayerBranches(opts) {
  opts = opts || {};
  const all = stmts.getPlayers.all();
  // 1) 入力済みの選手から 所属(正規化)→支部(正規化) の出現数を集計
  const tally = new Map();   // normTeam -> Map(branch -> count)
  for (const p of all) {
    const tk = _normClub(p.team), br = normalizeShibuName(p.branch || "");
    if (!tk || !br) continue;
    if (!tally.has(tk)) tally.set(tk, new Map());
    const m = tally.get(tk); m.set(br, (m.get(br) || 0) + 1);
  }
  // 2) 所属ごとに多数決の支部を決める(同数の割れは採用しない)
  const teamBranch = new Map();
  tally.forEach((m, tk) => {
    let best = "", bc = -1, tie = false;
    m.forEach((c, br) => { if (c > bc) { best = br; bc = c; tie = false; } else if (c === bc) tie = true; });
    if (best && !tie) teamBranch.set(tk, best);
  });
  // 3) 支部空欄・所属既知の選手へ提案
  const changes = [];
  for (const p of all) {
    if ((p.branch || "").trim()) continue;
    const tk = _normClub(p.team);
    if (!tk) continue;
    const br = teamBranch.get(tk);
    if (br) changes.push({ id: p.id, name: p.name, team: p.team || "", to: br });
  }
  if (opts.dry_run) return { updated: 0, total: all.length, changes, teams_with_branch: teamBranch.size };
  const upd = sqlite.prepare("UPDATE players SET branch=?, updated_at=datetime('now','localtime') WHERE id=?");
  const tx = sqlite.transaction(() => { changes.forEach(c => upd.run(c.to, c.id)); });
  tx();
  return { updated: changes.length, total: all.length, changes, teams_with_branch: teamBranch.size };
}

function teamsMissingBranches() {
  const rows = sqlite.prepare(`
    SELECT team, TRIM(COALESCE(branch,'')) AS branch, COUNT(*) AS count
    FROM players
    WHERE merged_into IS NULL AND TRIM(COALESCE(team,''))!=''
    GROUP BY team, TRIM(COALESCE(branch,''))
  `).all();
  const teams = new Map();
  const known = new Set();
  for (const row of rows) {
    if (!teams.has(row.team)) teams.set(row.team, { team: row.team, total: 0, missing: 0, existing_branches: [] });
    const item = teams.get(row.team);
    item.total += row.count;
    if (row.branch) { item.existing_branches.push(row.branch); known.add(row.branch); }
    else item.missing += row.count;
  }
  return {
    teams: [...teams.values()].filter(t => t.missing > 0)
      .sort((a, b) => b.missing - a.missing || a.team.localeCompare(b.team, "ja")),
    branch_options: [...known].sort((a, b) => a.localeCompare(b, "ja")),
  };
}

function setBranchesByTeam(input, opts) {
  const changes = Array.isArray(input) ? input : [];
  if (!changes.length || changes.length > 200) return { error: "1〜200チームを指定してください" };
  const seen = new Set();
  const current = new Map(teamsMissingBranches().teams.map(t => [t.team, t]));
  const preview = [];
  for (const item of changes) {
    const team = String(item?.team ?? "");
    const raw = String(item?.branch ?? "").trim();
    const branch = normalizeShibuName(raw);
    if (!team.trim() || team.length > 200 || !raw || raw.length > 40 || !branch || branch.length > 40 || /[\x00-\x1f\x7f]/.test(branch)) {
      return { error: "チーム名または支部名を確認してください" };
    }
    if (seen.has(team)) return { error: "同じチームが重複しています" };
    seen.add(team);
    const entry = current.get(team);
    if (!entry) return { error: `支部未設定の選手がいないチームです: ${team}` };
    if (item?.expected_missing != null && Number(item.expected_missing) !== entry.missing) {
      return { error: `対象人数が変わりました。再確認してください: ${team}` };
    }
    preview.push({ team, branch, affected: entry.missing, existing_branches: entry.existing_branches });
  }
  const result = { teams: preview, updated: 0, affected: preview.reduce((n, p) => n + p.affected, 0) };
  if (opts?.dry_run) return result;
  const update = sqlite.prepare(`UPDATE players SET branch=?, updated_at=datetime('now','localtime')
    WHERE merged_into IS NULL AND team=? AND TRIM(COALESCE(branch,''))=''`);
  let updated;
  try {
    updated = sqlite.transaction(() => {
      const count = preview.reduce((n, p) => n + update.run(p.branch, p.team).changes, 0);
      if (count !== result.affected) throw new Error("対象人数が変わりました。再確認してください");
      return count;
    })();
  } catch (e) { return { error: e.message }; }
  return { ...result, updated };
}

// ふりがなが空欄の選手に、【一般的な日本の名字の読み(辞書FD)】から姓の読みを推測して補完する
// (オーナー要望 2026-07-17)。lookupFurigana は完全一致→2〜4字prefixで姓を引く(単字姓の誤マッチは回避済)。
// 既にふりがながある選手は上書きしない。名(下の名前)の読みは推測できないため姓の読みのみ入る
// =ふりがな順の並びが姓で揃うのが主目的。多読み姓(東=あずま/ひがし 等)はプレビューで人が弾ける。
// opts.dry_run=true でプレビュー(DB不変)。
function inferPlayerFurigana(opts) {
  opts = opts || {};
  const all = stmts.getPlayers.all();
  const changes = [];
  for (const p of all) {
    if ((p.furigana || "").trim()) continue;   // 人の入力を上書きしない
    const f = lookupFurigana(p.name);
    if (f) changes.push({ id: p.id, name: p.name, to: f });
  }
  if (opts.dry_run) return { updated: 0, total: all.length, changes };
  const upd = sqlite.prepare("UPDATE players SET furigana=?, updated_at=datetime('now','localtime') WHERE id=?");
  const tx = sqlite.transaction(() => { changes.forEach(c => upd.run(c.to, c.id)); });
  tx();
  return { updated: changes.length, total: all.length, changes };
}

// 所属名の統一(表記ゆれの一括変更): team=from の選手・参加者・所属履歴を team=to に付け替える。
// 例「鳥取中学→鳥取中学校」。氏名の完全一致(from)のみ変更=部分一致で別チームを巻き込まない。
// 過去の試合結果の team 表記(matches.winner_team 等)は当時の記録として残す(選手IDが同一性の正)。
// opts.dry_run=true で件数プレビュー(DB不変)。
function renameTeam(from, to, opts) {
  opts = opts || {};
  from = String(from == null ? "" : from);
  to = String(to == null ? "" : to);
  if (!from.trim() || !to.trim()) return { error: "変更前・変更後の所属名を入力してください" };
  // 候補から選んだ表記は、前後に空白がある旧データも元の文字列で指定する。
  if (!opts.exact) {
    from = from.trim();
    to = to.trim();
  }
  if (from === to) return { error: "変更前と変更後が同じです" };
  const n = (sql, ...a) => { try { return sqlite.prepare(sql).get(...a).n; } catch (e) { return 0; } };
  const counts = {
    players: n("SELECT COUNT(*) n FROM players WHERE team=? AND merged_into IS NULL", from),
    entrants: n("SELECT COUNT(*) n FROM entrants WHERE team=?", from),
    partners: n("SELECT COUNT(*) n FROM entrants WHERE partner_team=?", from),
    affiliations: n("SELECT COUNT(*) n FROM affiliations WHERE team=?", from),
  };
  const total = counts.players + counts.entrants + counts.partners + counts.affiliations;
  if (opts.dry_run) return { ok: true, from, to, counts, total };
  const tx = sqlite.transaction(() => {
    sqlite.prepare("UPDATE players SET team=?, updated_at=datetime('now','localtime') WHERE team=?").run(to, from);
    sqlite.prepare("UPDATE entrants SET team=? WHERE team=?").run(to, from);
    sqlite.prepare("UPDATE entrants SET partner_team=? WHERE partner_team=?").run(to, from);
    try { sqlite.prepare("UPDATE affiliations SET team=? WHERE team=?").run(to, from); } catch (e) {}
  });
  tx();
  return { ok: true, from, to, counts, total };
}

// 所属名の一括統一(オーナー依頼 2026-11-24): 「変更前→変更後」の一覧を、1つの取引でまとめて反映する。
// 1組あたりの書き換えは renameTeam と同じ(選手・参加記録・パートナー・所属履歴の表記だけ。所属の追加・削除・期間は変えない)。
// 行の判定: same=変更前と変更後が同じ / missing=変更前の所属が見つからない / dup=同じ変更前が複数 /
//           chain=変更後が、別の行の変更前になっている(順番で結果が変わるので実行しない) /
//           merge=変更後がすでに存在する(統合になる。実行はするが印をつける) / rename=新しい表記への変更
// opts.dry_run=true でプレビュー(DB不変)。適用は apply 対象の行だけを1つのトランザクションで行い、途中で失敗したら全体を戻す。
function bulkRenameTeams(pairs, opts) {
  opts = opts || {};
  const list = (Array.isArray(pairs) ? pairs : []).map(p => ({ from: String(p && p.from != null ? p.from : "").trim(), to: String(p && p.to != null ? p.to : "").trim() }))
    .filter(p => p.from || p.to);
  if (!list.length) return { error: "変更前・変更後の一覧がありません" };
  if (list.length > 2000) return { error: "行が多すぎます(2000行まで)" };
  const n = (sql, ...a) => { try { return sqlite.prepare(sql).get(...a).n; } catch (e) { return 0; } };
  const countsOf = (name) => ({
    players: n("SELECT COUNT(*) n FROM players WHERE team=? AND merged_into IS NULL", name),
    entrants: n("SELECT COUNT(*) n FROM entrants WHERE team=?", name),
    partners: n("SELECT COUNT(*) n FROM entrants WHERE partner_team=?", name),
    affiliations: n("SELECT COUNT(*) n FROM affiliations WHERE team=?", name),
  });
  const total = (c) => c.players + c.entrants + c.partners + c.affiliations;
  const fromCount = new Map(); list.forEach(p => fromCount.set(p.from, (fromCount.get(p.from) || 0) + 1));
  const fromSet = new Set(list.map(p => p.from));
  const rows = list.map(p => {
    const r = { from: p.from, to: p.to, status: "", counts: { players: 0, entrants: 0, partners: 0, affiliations: 0 }, total: 0, note: "" };
    if (!p.from || !p.to) { r.status = "invalid"; r.note = "変更前または変更後が空です"; return r; }
    if (p.from === p.to) { r.status = "same"; r.note = "変更前と変更後が同じ"; return r; }
    if (fromCount.get(p.from) > 1) { r.status = "dup"; r.note = "同じ変更前が複数の行にあります"; return r; }
    r.counts = countsOf(p.from); r.total = total(r.counts);
    if (!r.total) { r.status = "missing"; r.note = "この所属名は見つかりません"; return r; }
    if (fromSet.has(p.to)) { r.status = "chain"; r.note = "変更後が、別の行の変更前になっています(順番で結果が変わるため実行しません)"; return r; }
    r.to_exists = n("SELECT COUNT(*) n FROM players WHERE team=? AND merged_into IS NULL", p.to) > 0;
    r.status = r.to_exists ? "merge" : "rename";
    r.note = r.to_exists ? "変更後の所属名がすでにあります(統合になります)" : "";
    return r;
  });
  const run = rows.filter(r => r.status === "rename" || r.status === "merge");
  const summary = { rows: rows.length, apply: run.length, rename: rows.filter(r => r.status === "rename").length, merge: rows.filter(r => r.status === "merge").length,
    same: rows.filter(r => r.status === "same").length, missing: rows.filter(r => r.status === "missing").length,
    chain: rows.filter(r => r.status === "chain").length, dup: rows.filter(r => r.status === "dup").length, invalid: rows.filter(r => r.status === "invalid").length,
    players: run.reduce((a, r) => a + r.counts.players, 0), total: run.reduce((a, r) => a + r.total, 0) };
  if (opts.dry_run) return { ok: true, dry_run: true, rows, summary };
  const up = {
    players: sqlite.prepare("UPDATE players SET team=?, updated_at=datetime('now','localtime') WHERE team=?"),
    entrants: sqlite.prepare("UPDATE entrants SET team=? WHERE team=?"),
    partners: sqlite.prepare("UPDATE entrants SET partner_team=? WHERE partner_team=?"),
    affiliations: sqlite.prepare("UPDATE affiliations SET team=? WHERE team=?"),
  };
  // 1つの取引: 途中で失敗したら全体を戻す(better-sqlite3 の transaction は例外で自動ロールバック)
  sqlite.transaction(() => {
    run.forEach(r => { up.players.run(r.to, r.from); up.entrants.run(r.to, r.from); up.partners.run(r.to, r.from); try { up.affiliations.run(r.to, r.from); } catch (e) { if (!/no such table/i.test(String(e.message))) throw e; } });
  })();
  return { ok: true, rows, summary, applied: run.length };
}

// プレビューで人が選んだ行だけを書き込む(推測補完の確定側)。field は branch|furigana のみ許可
// (文字列連結でSQLに埋めるためホワイトリスト必須)。空欄の選手だけ更新する(その後に誰かが
// 入力していたら尊重して上書きしない=競合安全)。list=[{id,to},...]。
function applyInferredFill(field, list) {
  if (field !== "branch" && field !== "furigana") return { error: "対象外の項目です" };
  const rows = Array.isArray(list) ? list.filter(x => x && x.id && x.to != null && String(x.to).trim() !== "") : [];
  const upd = sqlite.prepare(`UPDATE players SET ${field}=?, updated_at=datetime('now','localtime') WHERE id=? AND COALESCE(${field},'')=''`);
  let updated = 0;
  const tx = sqlite.transaction(() => { rows.forEach(r => { updated += upd.run(String(r.to), String(r.id)).changes; }); });
  tx();
  return { updated };
}

// 個人名らしいかをチェック (チーム名・学校名・地名と区別)
// チーム名と判定された場合 false を返す
function looksLikeValidPlayerName(name) {
  if (!name) return { ok: false, reason: "氏名が空です" };
  const s = String(name).trim();
  if (s.length < 1) return { ok: false, reason: "氏名が空です" };
  if (s.length > 24) return { ok: false, reason: "氏名が長すぎます (24文字超)" };
  // チーム・学校・組織名の末尾パターン
  const TEAM_SUFFIX = /(大学|高校|高等学校|中学校?|小学校?|クラブ|協会|アリーナ|体育館|スタジオ|TTC|プラザ|スポーツ|店|社|塾|教室|チーム|ジム|市役所|町役場|区役所|村役場|庁舎?|商店|会社|株式会社|有限会社|病院|医院|クリニック|連盟|連合|館|院|寺|神社|工業|商業|職業|銀行|信用|信金|営業所|支店|本店|事業所)$/;
  if (TEAM_SUFFIX.test(s)) {
    return { ok: false, reason: `「${s}」はチーム名/団体名と判定されました。個人氏名を入力してください。` };
  }
  // ラベル系
  const LABELS = ["氏名", "名前", "選手", "代表者", "出場チーム", "団体名",
    "学校名", "監督", "コーチ", "顧問", "申込責任者", "金額", "備考", "BYE"];
  if (LABELS.includes(s)) {
    return { ok: false, reason: `「${s}」は項目名と判定されました。個人氏名を入力してください。` };
  }
  // 文字種チェック: 日本語/英字を含むこと (数字や記号のみは NG)
  if (!/[ぁ-んァ-ヶー一-龯A-Za-z]/.test(s)) {
    return { ok: false, reason: "氏名に日本語または英字を含めてください" };
  }
  // 数値のみ
  if (/^\d+$/.test(s)) {
    return { ok: false, reason: "数値のみは氏名として無効です" };
  }
  // 登録団体マスタに一致する名は選手名として無効(団体を選手に取り込まない)
  if (isRegisteredTeam(s)) {
    return { ok: false, reason: `「${s}」は登録団体(クラブ/学校)です。個人氏名を入力してください。` };
  }
  return { ok: true };
}

// ─── 登録団体マスタ(取込で団体名を選手名に誤判定しない) ──────────────────────
// 初期シード(現状判明分)。空テーブルのときだけ投入し、以降は管理画面で増減する。
const REGISTERED_TEAMS_SEED = [
  ".Rball", "AMATAKU", "infinity", "MPC", "Neo俱楽部", "Relier標茶", "TTA.C", "T-Union",
  "クラブ柏", "サザンクロス", "シニアクラブ", "トウタス", "ひまわり", "ワンスター", "ワンスターTTC",
  "教育大釧路", "暁クラブ", "釧友会", "釧路公立大", "釧路市役所", "青雲クラブ", "釧路高専",
  "湖陵高校", "工業高校", "江南高校", "商業高校", "標茶高校", "武修館高校", "北陽高校", "明輝高校",
  "共栄中学校", "景雲中学校", "桜が丘中学校", "春採中学校", "茶内中学校", "鳥取中学校", "標茶中学校",
  "浜中中学校", "富原中学校", "幣舞中学校", "北中学校",
];
// 照合用の正規化: NFKC(全半角統一)→ 全空白除去 → 既知異体字畳み → ラテン小文字。
function normalizeTeam(s) {
  let t = String(s == null ? "" : s);
  try { t = t.normalize("NFKC"); } catch (_) {}
  t = t.replace(/\s+/g, "");
  t = t.replace(/俱/g, "倶");   // 俱(U+4FF1) → 倶(U+5036)
  t = t.toLowerCase();
  return t;
}

function getTeamRenameCandidates() {
  const spellings = sqlite.prepare(`
    SELECT name, SUM(players) AS players FROM (
      SELECT team AS name, COUNT(*) AS players FROM players WHERE merged_into IS NULL GROUP BY team
      UNION ALL SELECT DISTINCT team, 0 FROM entrants
      UNION ALL SELECT DISTINCT partner_team, 0 FROM entrants
      UNION ALL SELECT DISTINCT team, 0 FROM affiliations
    ) WHERE name <> '' GROUP BY name ORDER BY name
  `).all();
  const mostRegisteredFirst = (a, b) => b.players - a.players || a.name.localeCompare(b.name, "ja");
  spellings.sort(mostRegisteredFirst);
  const candidates = new Map();
  for (const item of spellings) {
    const name = normalizeTeam(item.name).replace(/[‐‑‒–—―−]/gu, "-");
    if (!name || /^(?:個人|無所属|なし|(?:所属)?(?:不明|未定|未記載)|bye|[-ー?]+)$/u.test(name)) continue;
    // 学校だと分かる表記だけに絞り、地域名だけのクラブ名やチームのA・Bはそのまま区別する。
    const school = /(?:中学校|中学|中|高等学校|高校|高)$/u.test(name) ? historicalAffiliation.schoolName(name) : "";
    const key = school || name.replace(/(.+)中学$/u, "$1中学校").replace(/(.+)高等学校$/u, "$1高校")
      .replace(/(.+)小学$/u, "$1小学校");
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(item);
  }
  const groups = [...candidates.values()].filter(items => items.length > 1)
    .sort((a, b) => mostRegisteredFirst(a[0], b[0]));
  return { teams: spellings.map(p => p.name).filter(name => name.trim()), groups };
}
let _regTeamCache = null;   // 正規化文字列の Set(メモリキャッシュ)
function _invalidateRegTeamCache() { _regTeamCache = null; }
function registeredTeamSet() {
  if (_regTeamCache) return _regTeamCache;
  const set = new Set();
  try {
    for (const r of sqlite.prepare("SELECT normalized FROM registered_teams WHERE active=1").all()) {
      if (r.normalized) set.add(r.normalized);
    }
  } catch (_) { /* テーブル未作成等は空扱い=従来動作 */ }
  _regTeamCache = set;
  return set;
}
function isRegisteredTeam(s) {
  const n = normalizeTeam(s);
  return !!n && registeredTeamSet().has(n);
}
// パーサへ渡す用の正規化済みリスト(配列)。
function registeredTeamNormalizedList() { return [...registeredTeamSet()]; }
// 文字列の末尾が登録団体に一致すれば {name, team} に分離(最長一致)。無ければ {name:s, team:""}。
function splitTrailingTeam(s) {
  const raw = String(s == null ? "" : s);
  const norm = normalizeTeam(raw);
  if (!norm) return { name: raw, team: "" };
  const set = registeredTeamSet();
  if (set.has(norm)) return { name: "", team: raw };   // 全体が団体
  // 末尾から最長一致を探す(元文字列の接尾を切り出して正規化照合)
  for (let i = 1; i < raw.length; i++) {
    const tail = raw.slice(i);
    if (set.has(normalizeTeam(tail))) {
      return { name: raw.slice(0, i).trim(), team: tail.trim() };
    }
  }
  return { name: raw, team: "" };
}
// 取込レコード {name, team, partner_name, partner_team} を整形: 氏名スロットの登録団体を所属へ回す。
// 戻り値は同じ参照(破壊的)。登録団体が選手名/選手として残らないことを保証するための関所。
function guardRegisteredTeams(rec) {
  if (!rec) return rec;
  const fix = (nameKey, teamKey) => {
    const nm = rec[nameKey];
    if (!nm) return;
    if (isRegisteredTeam(nm)) {
      // 氏名スロットが丸ごと団体 → 所属へ。所属が空ならそこへ、埋まっていれば破棄。
      if (!String(rec[teamKey] || "").trim()) rec[teamKey] = nm;
      rec[nameKey] = "";
      return;
    }
    // 末尾に団体が紛れている("山田太郎北陽高校") → 所属が空のときだけ分離
    if (!String(rec[teamKey] || "").trim()) {
      const sp = splitTrailingTeam(nm);
      if (sp.team) { rec[nameKey] = sp.name; rec[teamKey] = sp.team; }
    }
  };
  fix("name", "team");
  fix("partner_name", "partner_team");
  return rec;
}
function _seedRegisteredTeams() {
  try {
    const n = sqlite.prepare("SELECT COUNT(*) AS c FROM registered_teams").get().c;
    if (n > 0) return;
    const ins = sqlite.prepare("INSERT INTO registered_teams (id, name, normalized) VALUES (?,?,?)");
    const tx = sqlite.transaction(() => {
      for (const name of REGISTERED_TEAMS_SEED) ins.run(uid(), name, normalizeTeam(name));
    });
    tx();
    _invalidateRegTeamCache();
  } catch (e) { console.error("registered_teams seed error:", e && e.message); }
}
function listRegisteredTeams() {
  return sqlite.prepare("SELECT id, name, active, created_at FROM registered_teams ORDER BY name").all();
}
function addRegisteredTeam(name) {
  const nm = String(name || "").trim();
  if (!nm) return { error: "団体名を入力してください" };
  const norm = normalizeTeam(nm);
  const dup = sqlite.prepare("SELECT id FROM registered_teams WHERE normalized=?").get(norm);
  if (dup) return { error: "すでに登録されています", id: dup.id };
  const id = uid();
  sqlite.prepare("INSERT INTO registered_teams (id, name, normalized) VALUES (?,?,?)").run(id, nm, norm);
  _invalidateRegTeamCache();
  return { ok: true, id, name: nm };
}
function deleteRegisteredTeam(id) {
  sqlite.prepare("DELETE FROM registered_teams WHERE id=?").run(id);
  _invalidateRegTeamCache();
  return { ok: true };
}
// 初期シードはこの位置で実行(REGISTERED_TEAMS_SEED 等の const 初期化後・空テーブルのみ投入)。
_seedRegisteredTeams();

// brief: 戦績の集計を付けずに返す。何百人も続けて作るときに、集計で待たせない。
function createPlayer(data, {historicalRosterPrivate=false,brief=false}={}) {
  // 名前バリデーション (チーム名や項目名が誤って登録されるのを防ぐ)
  const v = looksLikeValidPlayerName(data.name);
  if (!v.ok) {
    if (data._allowAnyName) {
      // 強制作成フラグ (テスト用)
    } else {
      const err = new Error(v.reason || "選手名が無効です");
      err.code = "INVALID_NAME";
      err.invalidName = data.name;
      throw err;
    }
  }
  const id = uid();
  const furigana = data.furigana || lookupFurigana(data.name);
  const category = _autoCategory(data.team, data.category);   // 所属から小/中/高を自動補完 (#247)
  // 同時登録でも同じ番号を取らないよう、重複確認からINSERTまで書込ロック内で行う。
  sqlite.transaction(() => stmts.insertPlayer.run({
    id,
    player_no: _genPlayerNo(),
    name: data.name || "",
    furigana,
    team: data.team || "",
    branch: data.branch || "",
    gender: historicalRosterPrivate ? (data.gender || "") : (data.gender || "male"),
    category,
    note: data.note || "",
    appearances: data.appearances || 0,
    rating: data.rating || 1500,
  })).immediate();
  if (historicalRosterPrivate) {
    sqlite.prepare("UPDATE players SET historical_roster_private=1 WHERE id=?").run(id);
  }
  if (data.achievements) {
    for (const a of data.achievements) {
      stmts.insertAchievement.run({
        id: uid(),
        player_id: id,
        event: a.event,
        tournament: a.tournament || "",
        place: a.place,
        type: a.type || "",   // type列は廃止(自由文一本化・2026-07-18)=見せかけの既定値を書かない
        year: a.year || new Date().getFullYear(),
      });
    }
  }
  // 所属履歴の初期1件を team から作る (#298)。空 team は履歴を作らない。
  if (String(data.team || "").trim()) {
    sqlite.prepare(`INSERT INTO affiliations (id, player_id, team, kind, start_date) VALUES (?,?,?,?,?)`)
      .run(uid(), id, data.team, detectSchoolCategory(data.team, data.category) || "", "");
  }
  return brief ? getPlayerRecord(id) : getPlayer(id);
}

function updatePlayer(id, data) {
  const existing = stmts.getPlayer.get(id);
  if (!existing) return null;
  if (existing.merged_into) return null;   // 統合済み行は編集不可 (リダイレクト/undo の正確性を守る)
  stmts.updatePlayer.run({
    id,
    name: data.name ?? existing.name,
    furigana: data.furigana ?? existing.furigana,
    team: data.team ?? existing.team,
    branch: data.branch ?? existing.branch ?? "",
    gender: data.gender ?? existing.gender,
    category: data.category ?? existing.category,
    note: data.note ?? existing.note,
    appearances: data.appearances ?? existing.appearances,
    rating: data.rating ?? existing.rating ?? 1500,
  });
  return getPlayer(id);
}

// 戦績台帳の確認画面1回分を同時に保存する。変更日は旧所属の終了日（当日は含まない）。
const savePlayerLedger = sqlite.transaction((id, data, actor) => {
  const p = stmts.getPlayer.get(id);
  if (!p || p.merged_into) return { error: "選手一覧を更新してください", status: 404 };
  const changes = {};
  for (const k of ["name", "furigana", "team", "branch", "gender", "category"]) {
    if (data[k] === undefined) continue;
    if (typeof data[k] !== "string" || (k === "name" && !data[k].trim())) return { error: "選手情報を確認してください" };
    changes[k] = data[k].trim();
  }
  const next = changes.team, date = data.effective;
  const transfer = next !== undefined && next !== (p.team || "");
  const history = transfer ? listAffiliations(id) : [];
  const previous = history.filter(a => !a.end_date && a.team === p.team);
  if (transfer && (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date ||
      previous.some(a => a.start_date > date))) {
    return { error: "所属の変更日には現在の所属の開始日以降の日付を指定してください" };
  }
  let warnings = [];
  if (data.membership) {
    const m = data.membership, cur = playerJtta.get(id);
    if (cur.jtta_id !== m.base_id || cur.verified !== m.base_verified) {
      return { error: "会員情報が更新されました。一覧を再読み込みしてください", status: 409 };
    }
    const r = playerJtta.set(id, { jtta_id: m.jtta_id, verified: m.verified }, actor);
    if (r.error) return r;
    warnings = r.warnings;
  }
  if (transfer) {
    // 兼籍先と過去の記録は残す。履歴が無かった旧データは開始日不明で補う。
    for (const a of previous) endAffiliation(a.id, date);
    if (p.team?.trim() && !history.some(a => a.team === p.team)) addAffiliation(id, { team: p.team, end_date: date });
    if (next && !history.some(a => !a.end_date && a.team === next)) addAffiliation(id, { team: next, start_date: date });
  }
  if (Object.keys(changes).length) updatePlayer(id, changes);
  return { ok: true, warnings };
});

function deletePlayer(id) {
  const p = stmts.getPlayer.get(id);
  if (p && p.merged_into) {
    return { error: "統合済みの選手は削除できません。先にマージを取り消してください" };
  }
  // この選手を統合先とする旧ID(リダイレクト)が残っている間は削除不可 (リンク切れ防止)
  if (sqlite.prepare("SELECT 1 FROM players WHERE merged_into = ? LIMIT 1").get(id)) {
    return { error: "この選手には統合済みの旧IDがあります。先にマージを取り消してください" };
  }
  if (!stmts.deletePlayer.run(id).changes) return { error: "選手が見つかりません。一覧を再読み込みしてください" };
  return { ok: true };
}
function deleteAllPlayers() { stmts.deleteAllPlayers.run(); }

// ── 所属履歴 (#298) ──────────────────────────────────────
// players.team は現所属キャッシュ。正本はこの affiliations(期間つき履歴)。読みは redirect 解決。
function listAffiliations(playerId) {
  const pid = resolvePlayerId(playerId);
  return sqlite.prepare(`SELECT * FROM affiliations WHERE player_id = ?
    ORDER BY (CASE WHEN COALESCE(end_date,'')='' THEN 0 ELSE 1 END),
             COALESCE(start_date,'') DESC, rowid DESC`).all(pid);
}
function currentAffiliations(playerId) {
  const pid = resolvePlayerId(playerId);
  return sqlite.prepare(`SELECT * FROM affiliations WHERE player_id = ? AND COALESCE(end_date,'')=''
    ORDER BY rowid`).all(pid);
}
// 指定日に有効だった所属(複数可)。過去大会の「当時の所属」表示に使う。
function affiliationAt(playerId, date) {
  const pid = resolvePlayerId(playerId);
  const d = String(date || "").slice(0, 10);
  return sqlite.prepare(`SELECT * FROM affiliations WHERE player_id = ?
    AND (COALESCE(start_date,'')='' OR start_date <= ?)
    AND (COALESCE(end_date,'')='' OR end_date > ?)
    ORDER BY rowid`).all(pid, d, d);
}
function addAffiliation(playerId, data = {}) {
  const pid = resolvePlayerId(playerId);
  const p = stmts.getPlayer.get(pid);
  if (!p) return { error: "選手が見つかりません" };
  if (p.merged_into) return { error: "統合済みの選手には追加できません" };
  const team = String(data.team || "").trim();
  if (!team) return { error: "所属(団体名)を指定してください" };
  const id = uid();
  const kind = data.kind || detectSchoolCategory(team) || "";
  sqlite.prepare(`INSERT INTO affiliations (id, player_id, team, kind, start_date, end_date, note)
    VALUES (?,?,?,?,?,?,?)`)
    .run(id, pid, team, kind, data.start_date || "", data.end_date || "", data.note || "");
  return { ok: true, id, affiliations: listAffiliations(pid) };
}
// 所属を締める(クラブ変更・卒業など)。現所属(end_date='')のみ締められる。
function endAffiliation(affId, endDate) {
  const end = String(endDate || "").slice(0, 10) || new Date().toISOString().slice(0, 10);
  const r = sqlite.prepare(`UPDATE affiliations SET end_date = ? WHERE id = ? AND COALESCE(end_date,'')=''`)
    .run(end, affId);
  return r.changes ? { ok: true, id: affId, end_date: end } : { error: "対象の現所属が見つかりません" };
}
function deleteAffiliation(affId) {
  const r = sqlite.prepare(`DELETE FROM affiliations WHERE id = ?`).run(affId);
  return r.changes ? { ok: true } : { error: "対象が見つかりません" };
}
// 既存選手の team から所属履歴の初期1件を生成(冪等)。履歴が1件も無い選手のみ対象。
function backfillAffiliations() {
  const players = sqlite.prepare(`SELECT id, team, category FROM players
    WHERE merged_into IS NULL AND COALESCE(team,'') != ''
      AND NOT EXISTS (SELECT 1 FROM affiliations a WHERE a.player_id = players.id)`).all();
  const ins = sqlite.prepare(`INSERT INTO affiliations (id, player_id, team, kind, start_date) VALUES (?,?,?,?,?)`);
  let created = 0;
  const tx = sqlite.transaction(() => {
    for (const p of players) {
      ins.run(uid(), p.id, p.team, detectSchoolCategory(p.team, p.category) || "", "");
      created++;
    }
  });
  tx();
  return { ok: true, created };
}

// ── 選手の重複結合 (マージ) #275 → リダイレクト方式 ──
// dupId の参照(下の MERGE_REPOINT + 複合PKテーブル)をすべて survivorId へ付け替え、
// dup 行は削除せず merged_into=survivorId の「統合済み(リダイレクト)」として残す。
// 付け替えた行は player_merges.refs_json に台帳として記録し、unmergePlayers で正確に取り消せる。
// ドメインルール: 残す側は「古いID(先に登録された方)」が既定。消える側のIDは物理削除しない。
// rating は dup 行に凍結し合算しない(Elo の post-rating 再計算禁止規約)。
// ※ 選手IDを参照するテーブルを増やしたら、必ず MERGE_REPOINT(単純列) か
//    mergePlayers/unmergePlayers の複合PK処理に追加すること(回帰: test/player-merge.test.js)。
const MERGE_REPOINT = [
  ["matches", "winner_id"], ["matches", "loser_id"], ["matches", "referee_id"], ["matches", "referee_partner_id"],
  ["matches", "historical_winner_partner_id"], ["matches", "historical_loser_partner_id"],
  ["matches", "player1_id"], ["matches", "player2_id"],
  ["achievements", "player_id"],
  ["entrants", "player_id"], ["entrants", "partner_player_id"],
  ["player_requests", "player_id"],
  ["affiliations", "player_id"],   // 所属履歴 (#298): マージで survivor へ付替・undo で復元
];
// 監査列は氏名ではなく運営が発行する担当コードだけを受け入れる。サーバーAPI以外から
// DALを呼ぶ経路でも同じ制約を効かせ、ログへ個人情報を戻さない。
function auditOperatorCode(value) {
  const code = String(value || "").trim();
  return /^[A-Za-z0-9_-]{3,32}$/.test(code) ? code : "";
}
function mergeIdentityChange(row) {
  try { return JSON.parse(row.survivor_before_json || "{}").identity_change || {}; } catch (_) { return {}; }
}

// 氏名の違いだけでは本人判定しない。選んだ2件と付替対象を固定してから承認する。
function prepareManualPlayerMerge(survivor, dup, change) {
  if (!change || !["surname_change", "name_completion", "duplicate"].includes(change.kind)) {
    return { error: "統合の区分を選択してください" };
  }
  const selected = [survivor, dup].find(p => p.id === change.name_source_id);
  if (!selected) return { error: "現在の氏名として採用する登録を選んでください" };
  const changedOn = String(change.changed_on || "");
  const date = new Date(changedOn + "T00:00:00Z");
  if (changedOn && (!/^\d{4}-\d{2}-\d{2}$/.test(changedOn) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== changedOn)) {
    return { error: "変更日は実在する日付を指定するか、不明の場合は空欄にしてください" };
  }
  const clash = sqlite.prepare(`SELECT m.id FROM matches m
    LEFT JOIN entrants a ON a.id=m.player1_entrant_id LEFT JOIN entrants b ON b.id=m.player2_entrant_id
    WHERE @s IN (m.winner_id,m.loser_id,m.player1_id,m.player2_id,m.historical_winner_partner_id,
      m.historical_loser_partner_id,a.player_id,a.partner_player_id,b.player_id,b.partner_player_id)
    AND @d IN (m.winner_id,m.loser_id,m.player1_id,m.player2_id,m.historical_winner_partner_id,
      m.historical_loser_partner_id,a.player_id,a.partner_player_id,b.player_id,b.partner_player_id) LIMIT 1`)
    .get({ s: survivor.id, d: dup.id });
  const pair = sqlite.prepare(`SELECT id FROM entrants WHERE (player_id=@s AND partner_player_id=@d)
    OR (player_id=@d AND partner_player_id=@s) LIMIT 1`).get({ s: survivor.id, d: dup.id });
  if (clash || pair) return { error: "同じ対戦またはペアに両方の選手IDがあります。原本とID照合を訂正してから統合してください" };
  const refs = {};
  for (const [table, col] of MERGE_REPOINT) {
    refs[table + "." + col] = sqlite.prepare(`SELECT id FROM ${table} WHERE ${col}=? ORDER BY id`).all(dup.id).map(r => r.id);
  }
  for (const [table, key] of [["tournament_players", "tournament_id || ':' || event"], ["coach_players", "coach_id"], ["push_subscriptions", "endpoint"]]) {
    refs[table] = sqlite.prepare(`SELECT ${key} AS id FROM ${table} WHERE player_id=? ORDER BY 1`).all(dup.id).map(r => r.id);
  }
  const identity = { kind: change.kind, changed_on: changedOn, name_source_id: selected.id,
    old_name: (selected.id === survivor.id ? dup : survivor).name, new_name: selected.name,
    survivor_name: survivor.name, survivor_furigana: survivor.furigana || "", new_furigana: selected.furigana || "",
    source_name: dup.name, survivor_no: survivor.player_no || "", source_no: dup.player_no || "" };
  const signature = crypto.createHash("sha256").update(JSON.stringify({ survivor, dup, refs, identity })).digest("hex");
  const count = prefix => new Set(Object.entries(refs).filter(([k]) => k.startsWith(prefix + ".")).flatMap(([, ids]) => ids)).size;
  const slim = p => ({ id: p.id, name: p.name, team: p.team, furigana: p.furigana, player_no: p.player_no });
  return { ok: true, dry_run: true, preview_signature: signature, identity_change: identity,
    survivor: slim(survivor), duplicate: slim(dup), counts: { matches: count("matches"), entrants: count("entrants"),
      achievements: count("achievements"), affiliations: count("affiliations") } };
}
function mergePlayers(survivorId, dupId, opts = {}) {
  if (opts.dry_run && opts.identity_change === undefined) return { error: "確認する統合の区分と現在の氏名を指定してください" };
  if (!survivorId || !dupId) return { error: "結合する2名を指定してください" };
  if (survivorId === dupId) return { error: "同一の選手は結合できません" };
  const survivor = stmts.getPlayer.get(survivorId);
  const dup = stmts.getPlayer.get(dupId);
  if (!survivor || !dup) return { error: "選手が見つかりません" };
  if (survivor.merged_into) return { error: "統合先の選手が既に別の選手へ統合済みです。先にそのマージを取り消してください" };
  if (dup.merged_into) return { error: "統合元の選手は既に統合済みです。先にそのマージを取り消してください" };
  let manual = null;
  if (opts.identity_change !== undefined) {
    manual = prepareManualPlayerMerge(survivor, dup, opts.identity_change);
    if (manual.error || opts.dry_run) return manual;
    if (opts.same_person_confirmed !== true) return { error: "同一人物であることを確認してください" };
    if (opts.preview_signature !== manual.preview_signature) return { error: "統合対象の内容が変わりました。変更内容をもう一度確認してください" };
  }
  const mergeId = uid();
  const tx = sqlite.transaction(() => {
    const refs = {};
    // 単純列(各行は TEXT PRIMARY KEY の id を持つ): 付け替えた行IDを台帳に記録してから UPDATE
    for (const [tbl, col] of MERGE_REPOINT) {
      const ids = sqlite.prepare(`SELECT id FROM ${tbl} WHERE ${col} = ?`).all(dupId).map(r => r.id);
      if (!ids.length) continue;
      refs[tbl + "." + col] = ids;
      sqlite.prepare(`UPDATE ${tbl} SET ${col} = ? WHERE ${col} = ?`).run(survivorId, dupId);
    }
    // push_subscriptions: PK は endpoint
    const eps = sqlite.prepare(`SELECT endpoint FROM push_subscriptions WHERE player_id = ?`).all(dupId).map(r => r.endpoint);
    if (eps.length) {
      refs["push_subscriptions.player_id"] = eps;
      sqlite.prepare(`UPDATE push_subscriptions SET player_id = ? WHERE player_id = ?`).run(survivorId, dupId);
    }
    // tournament_players (tournament_id, player_id, event) 複合PK:
    // survivor 側と衝突する行はスナップショット保存のうえ削除、残りは付け替え(旧実装の OR IGNORE+CASCADE 任せを置換)
    const tpConf = sqlite.prepare(`SELECT * FROM tournament_players tp WHERE tp.player_id = ? AND EXISTS (
      SELECT 1 FROM tournament_players s WHERE s.player_id = ? AND s.tournament_id = tp.tournament_id AND s.event = tp.event)`)
      .all(dupId, survivorId);
    if (tpConf.length) {
      refs["tournament_players.deleted"] = tpConf;
      const del = sqlite.prepare(`DELETE FROM tournament_players WHERE tournament_id=? AND player_id=? AND event=?`);
      tpConf.forEach(r => del.run(r.tournament_id, dupId, r.event));
    }
    const tpMoved = sqlite.prepare(`SELECT tournament_id, event FROM tournament_players WHERE player_id = ?`).all(dupId);
    if (tpMoved.length) {
      refs["tournament_players.moved"] = tpMoved;
      sqlite.prepare(`UPDATE tournament_players SET player_id = ? WHERE player_id = ?`).run(survivorId, dupId);
    }
    // coach_players (coach_id, player_id) 複合PK: 監督のマイ選手リンク(旧実装は付け替え漏れ=CASCADEで消失していた)
    const cpConf = sqlite.prepare(`SELECT * FROM coach_players WHERE player_id = ? AND coach_id IN (
      SELECT coach_id FROM coach_players WHERE player_id = ?)`).all(dupId, survivorId);
    if (cpConf.length) {
      refs["coach_players.deleted"] = cpConf;
      const del = sqlite.prepare(`DELETE FROM coach_players WHERE coach_id=? AND player_id=?`);
      cpConf.forEach(r => del.run(r.coach_id, dupId));
    }
    const cpMoved = sqlite.prepare(`SELECT coach_id FROM coach_players WHERE player_id = ?`).all(dupId).map(r => r.coach_id);
    if (cpMoved.length) {
      refs["coach_players.moved"] = cpMoved;
      sqlite.prepare(`UPDATE coach_players SET player_id = ? WHERE player_id = ?`).run(survivorId, dupId);
    }
    // JTTA登録: 残す側に無ければ統合元の登録を引き継ぐ(取り消しで戻す)
    if (playerJtta.moveOnMerge(survivorId, dupId)) refs["player_jtta.moved"] = [dupId];
    // survivor の空欄を dup の値で補完 + 出場回数を合算 (undo 用に補完前の値を記録)
    const before = { furigana: survivor.furigana || "", team: survivor.team || "",
      branch: survivor.branch || "", note: survivor.note || "",
      added_appearances: dup.appearances || 0 };
    if (manual) before.identity_change = manual.identity_change;
    sqlite.prepare(`UPDATE players SET
      furigana = CASE WHEN COALESCE(furigana,'')='' THEN ? ELSE furigana END,
      team     = CASE WHEN COALESCE(team,'')=''     THEN ? ELSE team END,
      branch   = CASE WHEN COALESCE(branch,'')=''   THEN ? ELSE branch END,
      note     = CASE WHEN COALESCE(note,'')=''     THEN ? ELSE note END,
      appearances = COALESCE(appearances,0) + ?,
      updated_at  = datetime('now','localtime')
      WHERE id = ?`).run(dup.furigana || "", dup.team || "", dup.branch || "", dup.note || "", dup.appearances || 0, survivorId);
    // dup の氏名と別名を survivor の別名へ引き継ぐ(統合した書き間違いで申し込まれても自動照合で一致させる)。
    {
      const finalName = manual ? manual.identity_change.new_name : survivor.name;
      const have = new Set([_playerNameKey(finalName), ..._parseAliases(survivor.name_aliases).map(_playerNameKey)]);
      const merged = _parseAliases(survivor.name_aliases);
      [survivor.name, dup.name, ..._parseAliases(dup.name_aliases)].forEach(n => {
        const k = _playerNameKey(n);
        if (k && !have.has(k)) { have.add(k); merged.push(normalizeName(n)); }
      });
      const after = merged.length ? JSON.stringify(merged) : (survivor.name_aliases || "");
      before.aliases = survivor.name_aliases || "";
      before.aliases_after = after;
      if (after !== (survivor.name_aliases || "")) sqlite.prepare("UPDATE players SET name_aliases=? WHERE id=?").run(after, survivorId);
    }
    if (manual) sqlite.prepare("UPDATE players SET name=?,furigana=? WHERE id=?")
      .run(manual.identity_change.new_name, manual.identity_change.new_furigana, survivorId);
    // dup は削除せず「統合済み」として残す (旧IDのリンク温存 + 取り消し可能 + 改姓前表記の証跡)
    sqlite.prepare(`UPDATE players SET merged_into = ?, updated_at = datetime('now','localtime') WHERE id = ?`)
      .run(survivorId, dupId);
    sqlite.prepare(`INSERT INTO player_merges (id, survivor_id, dup_id, operator, refs_json, survivor_before_json)
      VALUES (?,?,?,?,?,?)`)
      .run(mergeId, survivorId, dupId, auditOperatorCode(opts.operator), JSON.stringify(refs), JSON.stringify(before));
  });
  tx();
  return { ok: true, merge_id: mergeId, survivor: getPlayer(survivorId), merged_name: dup.name };
}

// マージの取り消し(分離)。refs_json の台帳に記録された行「だけ」を dup へ戻すため、
// マージ後に survivor へ新規蓄積した戦績は影響を受けない(設計上の正しい挙動)。
// LIFO 制約: 当該2選手が関与する、より新しい未取消マージがあれば先にそちらを取り消す。
function unmergePlayers(mergeId, opts = {}) {
  const log = sqlite.prepare(`SELECT * FROM player_merges WHERE id = ?`).get(mergeId);
  if (!log) return { error: "マージ記録が見つかりません" };
  if (log.undone_at) return { error: "このマージは既に取り消し済みです" };
  const dup = stmts.getPlayer.get(log.dup_id);
  const survivor = stmts.getPlayer.get(log.survivor_id);
  if (!dup || !survivor || dup.merged_into !== log.survivor_id) {
    return { error: "統合元の状態がマージ時と一致しません(取り消し不可)" };
  }
  const newer = sqlite.prepare(`SELECT id FROM player_merges
    WHERE undone_at = '' AND rowid > (SELECT rowid FROM player_merges WHERE id = ?)
      AND (survivor_id IN (?,?) OR dup_id IN (?,?)) LIMIT 1`)
    .get(mergeId, log.survivor_id, log.dup_id, log.survivor_id, log.dup_id);
  if (newer) {
    return { error: "この選手が関与する、より新しいマージがあります。新しい方から順に取り消してください",
      blocking_merge_id: newer.id };
  }
  let refs = {}, before = {};
  try { refs = JSON.parse(log.refs_json || "{}") || {}; } catch (_) {}
  try { before = JSON.parse(log.survivor_before_json || "{}") || {}; } catch (_) {}
  const skipped = [];   // マージ後に手修正されて survivor を指さなくなった行(触らない)
  const tx = sqlite.transaction(() => {
    for (const [tbl, col] of MERGE_REPOINT) {
      for (const id of refs[tbl + "." + col] || []) {
        const r = sqlite.prepare(`UPDATE ${tbl} SET ${col} = ? WHERE id = ? AND ${col} = ?`)
          .run(log.dup_id, id, log.survivor_id);
        if (!r.changes) skipped.push(tbl + "." + col + ":" + id);
      }
    }
    for (const ep of refs["push_subscriptions.player_id"] || []) {
      const r = sqlite.prepare(`UPDATE push_subscriptions SET player_id = ? WHERE endpoint = ? AND player_id = ?`)
        .run(log.dup_id, ep, log.survivor_id);
      if (!r.changes) skipped.push("push_subscriptions:" + ep);
    }
    for (const m of refs["tournament_players.moved"] || []) {
      const r = sqlite.prepare(`UPDATE tournament_players SET player_id = ? WHERE tournament_id = ? AND event = ? AND player_id = ?`)
        .run(log.dup_id, m.tournament_id, m.event, log.survivor_id);
      if (!r.changes) skipped.push("tournament_players:" + m.tournament_id + "/" + m.event);
    }
    for (const row of refs["tournament_players.deleted"] || []) {
      sqlite.prepare(`INSERT OR IGNORE INTO tournament_players (tournament_id, player_id, event, seed) VALUES (?,?,?,?)`)
        .run(row.tournament_id, log.dup_id, row.event, row.seed || 0);
    }
    for (const cid of refs["coach_players.moved"] || []) {
      const r = sqlite.prepare(`UPDATE coach_players SET player_id = ? WHERE coach_id = ? AND player_id = ?`)
        .run(log.dup_id, cid, log.survivor_id);
      if (!r.changes) skipped.push("coach_players:" + cid);
    }
    for (const row of refs["coach_players.deleted"] || []) {
      sqlite.prepare(`INSERT OR IGNORE INTO coach_players (coach_id, player_id) VALUES (?,?)`)
        .run(row.coach_id, log.dup_id);
    }
    if ((refs["player_jtta.moved"] || []).length) playerJtta.moveBack(log.survivor_id, log.dup_id);
    // 空欄補完の取り消し: 「マージで dup の値が入った(=元は空欄で、今も dup の値のまま)」フィールドだけ空欄へ戻す。
    // マージ後に手で書き換えた値は温存する。
    const cur = stmts.getPlayer.get(log.survivor_id);
    const undoFill = f => (before[f] === "" && (cur[f] || "") === (dup[f] || "")) ? "" : (cur[f] || "");
    const identity = before.identity_change;
    const oldName = identity && cur.name === identity.new_name ? identity.survivor_name : cur.name;
    const oldFuri = identity && (cur.furigana || "") === identity.new_furigana ? identity.survivor_furigana : undoFill("furigana");
    sqlite.prepare(`UPDATE players SET name=?, furigana=?, team=?, branch=?, note=?,
      appearances = MAX(0, COALESCE(appearances,0) - ?),
      updated_at = datetime('now','localtime') WHERE id = ?`)
      .run(oldName, oldFuri, undoFill("team"), undoFill("branch"), undoFill("note"),
        before.added_appearances || 0, log.survivor_id);
    // 別名の引き継ぎを戻す(統合後に手で変えていなければ)
    if (before.aliases_after != null && (cur.name_aliases || "") === before.aliases_after) {
      sqlite.prepare("UPDATE players SET name_aliases=? WHERE id=?").run(before.aliases || "", log.survivor_id);
    }
    sqlite.prepare(`UPDATE players SET merged_into = NULL, updated_at = datetime('now','localtime') WHERE id = ?`)
      .run(log.dup_id);
    sqlite.prepare(`UPDATE player_merges SET undone_at = datetime('now','localtime'), undo_operator = ? WHERE id = ?`)
      .run(auditOperatorCode(opts.operator), mergeId);
  });
  tx();
  return { ok: true, merge_id: mergeId, survivor_id: log.survivor_id, dup_id: log.dup_id,
    skipped: skipped.length ? skipped : undefined };
}

// マージ履歴 (オーナーパネルの一覧/取り消し用)
function listPlayerMerges(limit = 50) {
  return sqlite.prepare(`SELECT pm.id, pm.survivor_id, pm.dup_id, pm.operator, pm.merged_at,
      pm.undone_at, pm.undo_operator, pm.survivor_before_json,
      s.name AS survivor_name, s.team AS survivor_team,
      d.name AS dup_name, d.team AS dup_team
    FROM player_merges pm
    LEFT JOIN players s ON s.id = pm.survivor_id
    LEFT JOIN players d ON d.id = pm.dup_id
    ORDER BY pm.rowid DESC LIMIT ?`).all(Math.min(parseInt(limit) || 50, 500)).map(row => {
      const { survivor_before_json, ...item } = row;
      return { ...item, identity_change: mergeIdentityChange(row) };
    });
}

function _normName(s) { return String(s == null ? "" : s).replace(/[\s　]+/g, ""); }

// ふりがなの照合キー: カタカナ→ひらがなに統一し、長音符・中黒・空白を除去する。
// 「ヤマダ」と「やまだ」、「とうおん」と「とーおん」を同じ読みとして一致させる(表記だけ違う同一人物を拾う)。
function _normFuri(s) {
  let t = String(s == null ? "" : s);
  t = t.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)); // カタカナ→ひらがな
  t = t.replace(/[\s　ー・･]+/g, "");                                                    // 空白・長音・中黒除去
  return t;
}

// 申込フォームのふりがなを選手DBへ登録する照合・登録(lib/entry-furigana.js。規則はそちらの冒頭)
const _entryFurigana = require("./lib/entry-furigana").create({ sqlite, foldName: _foldNameVariants, normName: _normName, normFuri: _normFuri });
// 年度の参加記録(「参加した」記録だけ。lib/participation.js)
const _participation = require("./lib/participation").create({ sqlite, foldName: _foldNameVariants, normName: _normName });

// 漢字一字の差を候補抽出にだけ使う。別候補を連結して一括統合しない。
function _hanNameMasks(name) {
  const chars = [..._playerNameKey(name)];
  return chars.flatMap((c, i) => /\p{Script=Han}/u.test(c)
    ? [chars.slice(0, i).join("") + "\0" + chars.slice(i + 1).join("")] : []);
}
function _teamDiff(a, b) {
  const left = normalizeTeam(a || ""), right = normalizeTeam(b || "");
  return !!left && !!right && left !== right;
}

function findDuplicatePlayerCandidates() {
  const players = getPlayers();   // match_wins/match_losses/total_achievements を含む
  const slim = p => ({ id: p.id, name: p.name, team: p.team || "", furigana: p.furigana || "",
    gender: p.gender, appearances: p.appearances || 0, wins: p.match_wins || 0,
    losses: p.match_losses || 0, achievements: p.total_achievements || 0,
    created_at: p.created_at || "", player_no: p.player_no || "" });
  const groups = [];
  const byName = new Map(), byMask = new Map(), seen = new Set();
  // 「別人(統合しない)」と判断済みの組は候補に出さない
  const notSame = new Set(sqlite.prepare("SELECT a, b FROM player_not_same").all().map(r => r.a + "|" + r.b));
  const addPair = (p, q, reason) => {
    const key = [p.id, q.id].sort().join("|");
    if (seen.has(key) || notSame.has(key)) return;
    seen.add(key);
    groups.push({ reason, players: [slim(p), slim(q)] });
  };
  const index = (map, key, p) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(p);
  };
  for (const p of players) {
    const name = _playerNameKey(p.name), reading = _normFuri(p.furigana);
    if (!name) continue;
    for (const q of byName.get(name) || []) {
      if (_teamDiff(p.team, q.team)) addPair(p, q, "所属クラブが違う");
      else if (reading.length >= 2 && reading === _normFuri(q.furigana)) addPair(p, q, "氏名・ふりがな一致");
    }
    for (const mask of _hanNameMasks(p.name)) {
      for (const q of byMask.get(mask) || []) {
        if (name !== _playerNameKey(q.name)) {
          addPair(p, q, _teamDiff(p.team, q.team) ? "氏名の漢字一字・所属クラブが違う" : "氏名の漢字が一字違う");
        }
      }
      index(byMask, mask, p);
    }
    index(byName, name, p);
  }
  return { count: groups.length, groups };
}

// ═══ 監督・顧問アカウント (#285) ════════════════════════
// ソルトは秘密鍵ではない。DB内に保存し、別のホストへの復元でも同じコードを照合できる。
const COACH_KDF = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
function coachNorm(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return /^[a-zA-Z0-9]{4,12}$/.test(text) ? text.toLowerCase() : "";
}
function coachVerifier(norm, salt) {
  return "s1:" + crypto.scryptSync(norm, salt, 32, COACH_KDF).toString("hex");
}
const coachSalt = sqlite.transaction(() => {
  const key = "coach_code_scrypt_salt_v1";
  const stored = sqlite.prepare("SELECT v FROM app_kv WHERE k=?").get(key);
  if (stored && !/^[0-9a-f]{32}$/.test(stored.v)) throw new Error("監督コードの照合設定が不正です");
  const salt = stored ? Buffer.from(stored.v, "hex") : crypto.randomBytes(16);
  // 新旧が混在する復元にも対応する。正常な照合値は再ハッシュ・再更新しない。
  const tables = ["coach_accounts", "coach_members"];
  const groups = tables.map(table => sqlite.prepare("SELECT id, login_code FROM " + table).all());
  const counts = new Map();
  for (const rows of groups) for (const row of rows) {
    const raw = row.login_code;
    if (stored && typeof raw === "string" && /^locked:[0-9a-f-]{36}$/.test(raw)) continue;
    const norm = coachNorm(raw);
    row.value = stored && typeof raw === "string" && /^s1:[0-9a-f]{64}$/.test(raw) ? raw
      : norm ? coachVerifier(norm, salt) : null;
    row.valid = row.value && (!norm || raw === raw.trim());
    if (row.value) counts.set(row.value, (counts.get(row.value) || 0) + 1);
  }
  for (const [i, rows] of groups.entries()) {
    const save = sqlite.prepare("UPDATE " + tables[i] + " SET login_code=? WHERE id=?");
    for (const row of rows) {
      if (row.value === undefined) continue;
      const value = row.valid && counts.get(row.value) === 1 ? row.value : "locked:" + crypto.randomUUID();
      if (value !== row.login_code) save.run(value, row.id);
    }
  }
  if (!stored) sqlite.prepare("INSERT INTO app_kv(k,v) VALUES (?,?)").run(key, salt.toString("hex"));
  return salt;
}).immediate();

const coachFields = "id, name, team, player_cap, active, note, created_at, login_code LIKE 'locked:%' AS code_needs_reissue";
const memberFields = "id, coach_id, name, role, active, created_at, login_code LIKE 'locked:%' AS code_needs_reissue";
const coachCodeOwners = sqlite.prepare("SELECT id, 'account' AS kind FROM coach_accounts WHERE login_code=@value " +
  "UNION ALL SELECT id, 'member' AS kind FROM coach_members WHERE login_code=@value");
function newCoachCredential() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 50; attempt++) {
    const code = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
    const value = coachVerifier(code, coachSalt);
    if (!coachCodeOwners.get({ value })) return { code, value };
  }
  throw new Error("監督コードを発行できませんでした");
}
function getCoachAccount(id) {
  return sqlite.prepare("SELECT " + coachFields + " FROM coach_accounts WHERE id=?").get(id) || null;
}
const createCoachAccount = sqlite.transaction((data = {}) => {
  const id = uid();
  let cap = parseInt(data.player_cap); if (!(cap > 0)) cap = 50; cap = Math.min(50, cap);
  const { code, value } = newCoachCredential();
  sqlite.prepare("INSERT INTO coach_accounts (id,name,team,login_code,player_cap,active,note) VALUES (?,?,?,?,?,1,?)")
    .run(id, String(data.name || "").trim() || "監督", String(data.team || "").trim(), value, cap, String(data.note || ""));
  return { ...getCoachAccount(id), login_code: code };
}).immediate;
function listCoachAccounts() {
  return sqlite.prepare("SELECT " + coachFields + " FROM coach_accounts ORDER BY created_at DESC").all().map(c => ({
    ...c, player_count: sqlite.prepare("SELECT COUNT(*) n FROM coach_players WHERE coach_id=?").get(c.id).n,
    members: listCoachMembers(c.id) }));
}
function updateCoachAccount(id, data) {
  const c = getCoachAccount(id); if (!c) return null;
  data = data || {};
  const cap = data.player_cap != null ? Math.min(50, Math.max(1, parseInt(data.player_cap) || c.player_cap)) : c.player_cap;
  sqlite.prepare("UPDATE coach_accounts SET name=?, team=?, player_cap=?, active=?, note=? WHERE id=?")
    .run(data.name != null ? String(data.name).trim() : c.name,
         data.team != null ? String(data.team).trim() : (c.team || ""), cap,
         data.active != null ? (data.active ? 1 : 0) : c.active,
         data.note != null ? String(data.note) : c.note, id);
  return getCoachAccount(id);
}
// 発行応答にだけ平文を添える。曖昧な照合値は優先順位でどちらかに割り当てない。
const changeCoachCredential = sqlite.transaction((kind, id, manual, input) => {
  const main = kind === "account";
  const read = main ? getCoachAccount : getCoachMember;
  if (!read(id)) return { error: main ? "アカウントが見つかりません" : "メンバーが見つかりません" };
  let code, value;
  if (manual) {
    code = coachNorm(input);
    if (code.length < 8) return { error: "コードは英小文字・数字 8〜12文字で入力してください" };
    value = coachVerifier(code, coachSalt);
    if (coachCodeOwners.all({ value }).some(o => o.kind !== kind || o.id !== id)) return { error: "そのコードは既に使われています" };
  } else {
    ({ code, value } = newCoachCredential());
  }
  const table = main ? "coach_accounts" : "coach_members";
  sqlite.prepare("UPDATE " + table + " SET login_code=? WHERE id=?").run(value, id);
  return { ok: true, [main ? "coach" : "member"]: { ...read(id), login_code: code } };
}).immediate;
function regenerateCoachCode(id) { return changeCoachCredential("account", id, false).coach || null; }
function setCoachCode(id, code) { return changeCoachCredential("account", id, true, code); }
function deleteCoachAccount(id) { sqlite.prepare("DELETE FROM coach_accounts WHERE id=?").run(id); }
function coachForVerifier(value) {
  const owners = coachCodeOwners.all({ value });
  if (owners.length !== 1) return null;
  const { id, kind } = owners[0];
  if (kind === "account") {
    const c = getCoachAccount(id);
    return c?.active === 1 ? c : null;
  }
  const m = getCoachMember(id);
  const c = m?.active === 1 && getCoachAccount(m.coach_id);
  return c?.active === 1 ? { ...c, member_id: m.id, member_name: m.name, member_role: m.role } : null;
}
function coachByCode(code) {
  const norm = coachNorm(code);
  return norm ? coachForVerifier(coachVerifier(norm, coachSalt)) : null;
}
async function coachByCodeAsync(code) {
  const norm = coachNorm(code);
  if (!norm) return null;
  const bytes = await new Promise((resolve, reject) => crypto.scrypt(norm, coachSalt, 32, COACH_KDF,
    (err, result) => err ? reject(err) : resolve(result)));
  return coachForVerifier("s1:" + bytes.toString("hex"));
}
function listCoachMembers(coachId) {
  return sqlite.prepare("SELECT " + memberFields + " FROM coach_members WHERE coach_id=? ORDER BY created_at").all(coachId);
}
function getCoachMember(memberId) {
  return sqlite.prepare("SELECT " + memberFields + " FROM coach_members WHERE id=?").get(memberId) || null;
}
const addCoachMember = sqlite.transaction((coachId, data = {}) => {
  if (!getCoachAccount(coachId)) return { error: "アカウントが見つかりません" };
  const id = uid();
  const { code, value } = newCoachCredential();
  sqlite.prepare("INSERT INTO coach_members (id, coach_id, name, login_code, role, active) VALUES (?,?,?,?,?,1)")
    .run(id, coachId, String(data.name || "").trim(), value, String(data.role || "顧問").trim() || "顧問");
  return { ok: true, member: { ...getCoachMember(id), login_code: code } };
}).immediate;
function updateCoachMember(memberId, data) {
  const m = getCoachMember(memberId); if (!m) return { error: "メンバーが見つかりません" };
  data = data || {};
  sqlite.prepare("UPDATE coach_members SET name=?, role=?, active=? WHERE id=?")
    .run(data.name != null ? String(data.name).trim() : m.name,
         data.role != null ? (String(data.role).trim() || "顧問") : m.role,
         data.active != null ? (data.active ? 1 : 0) : m.active, memberId);
  return { ok: true, member: getCoachMember(memberId) };
}
function regenerateCoachMemberCode(id) { return changeCoachCredential("member", id, false); }
function setCoachMemberCode(id, code) { return changeCoachCredential("member", id, true, code); }
function deleteCoachMember(memberId) { sqlite.prepare("DELETE FROM coach_members WHERE id=?").run(memberId); return { ok: true }; }
// 名簿の自己登録は授権ではない。所属履歴と主所属が矛盾するときも、整備まで開示しない。
const coachPlayerScope = `c.active=1 AND c.team<>'' AND p.merged_into IS NULL AND p.historical_roster_private=0
  AND EXISTS (SELECT 1 FROM affiliations a WHERE a.player_id=p.id AND a.team=c.team AND coalesce(a.note,'')!='大会結果から自動反映'
    AND COALESCE(a.start_date,'')<=date('now','+9 hours')
    AND (COALESCE(a.end_date,'')='' OR a.end_date>date('now','+9 hours')))
  AND (p.team=c.team OR EXISTS (SELECT 1 FROM affiliations a WHERE a.player_id=p.id AND a.team=p.team
    AND COALESCE(a.start_date,'')<=date('now','+9 hours')
    AND (COALESCE(a.end_date,'')='' OR a.end_date>date('now','+9 hours'))))`;
const coachPlayerFields = "p.id, p.name, p.furigana, p.team";
function getCoachRoster(coachId) {
  return sqlite.prepare(`SELECT ${coachPlayerFields} FROM coach_players cp JOIN players p ON p.id=cp.player_id
    JOIN coach_accounts c ON c.id=cp.coach_id WHERE c.id=? AND ${coachPlayerScope}
    ORDER BY p.furigana, p.name`).all(coachId);
}
function searchCoachPlayers(coachId, query) {
  const q = _searchNorm(String(query || "").trim().slice(0, 100));
  if (!q) return [];
  return sqlite.prepare(`SELECT ${coachPlayerFields} FROM players p JOIN coach_accounts c ON c.id=?
    WHERE ${coachPlayerScope} ORDER BY p.furigana,p.name`).all(coachId)
    .filter(p => [p.name, p.furigana, p.team].some(x => _searchNorm(x).includes(q))).slice(0, 30);
}
function addCoachPlayer(coachId, playerId) {
  const c = getCoachAccount(coachId); if (!c) return { error: "アカウントが見つかりません" };
  if (typeof playerId !== "string" || !sqlite.prepare(`SELECT 1 FROM players p JOIN coach_accounts c ON c.id=?
    WHERE p.id=? AND ${coachPlayerScope}`).get(coachId, playerId)) return { error: "担当する選手が見つかりません" };
  if (sqlite.prepare("SELECT 1 FROM coach_players WHERE coach_id=? AND player_id=?").get(coachId, playerId)) return { ok: true, already: true };
  const n = getCoachRoster(coachId).length;
  if (n >= c.player_cap) return { error: `登録上限(${c.player_cap}人)に達しています` };
  sqlite.prepare("INSERT INTO coach_players (coach_id,player_id) VALUES (?,?)").run(coachId, playerId);
  return { ok: true };
}
function removeCoachPlayer(coachId, playerId) {
  sqlite.prepare("DELETE FROM coach_players WHERE coach_id=? AND player_id=?").run(coachId, playerId);
  return { ok: true };
}
function createPlayerRequest(coachId, data) {
  data = data || {};
  if (!getCoachRoster(coachId).some(p => p.id === data.player_id)) return { error: "担当する選手が見つかりません" };
  const type = data.type === "delete" ? "delete" : "edit";
  const id = uid();
  sqlite.prepare(`INSERT INTO player_requests (id,coach_id,player_id,type,payload_json,reason,status) VALUES (?,?,?,?,?,?,'pending')`)
    .run(id, coachId, data.player_id, type, JSON.stringify(data.payload || {}), String(data.reason || "").slice(0, 500));
  return { ok: true, id };
}
function getCoachRequests(coachId) {
  return sqlite.prepare(`SELECT pr.*, p.name AS player_name, p.team AS player_team
    FROM player_requests pr JOIN coach_accounts c ON c.id=pr.coach_id
    LEFT JOIN players p ON p.id=pr.player_id AND ${coachPlayerScope}
    WHERE pr.coach_id=? ORDER BY pr.created_at DESC`).all(coachId)
    .map(r => ({ ...r, payload: JSON.parse(r.payload_json || "{}") }));
}
function listPlayerRequests(status) {
  const filtered = status && status !== "all";
  const sql = `SELECT pr.*, p.name AS player_name, p.team AS player_team, p.furigana AS player_furigana,
    c.name AS coach_name FROM player_requests pr
    LEFT JOIN players p ON p.id=pr.player_id
    LEFT JOIN coach_accounts c ON c.id=pr.coach_id
    ${filtered ? "WHERE pr.status=?" : ""} ORDER BY (pr.status='pending') DESC, pr.created_at DESC`;
  const rows = filtered ? sqlite.prepare(sql).all(status) : sqlite.prepare(sql).all();
  return rows.map(r => ({ ...r, payload: JSON.parse(r.payload_json || "{}") }));
}
function resolvePlayerRequest(id, action, note, { canDelete = true } = {}) {
  const r = sqlite.prepare("SELECT * FROM player_requests WHERE id=?").get(id);
  if (!r) return { error: "申請が見つかりません" };
  if (r.status !== "pending") return { error: "この申請は既に処理済みです" };
  const rn = String(note || "").slice(0, 500);   // 却下理由コメント (#289)
  if (action === "approve") {
    if (r.type === "delete" && !canDelete) return { error: "削除の承認はオーナーのみ操作できます", owner_required: true };
    if (r.type === "delete") { deletePlayer(r.player_id); }
    else {
      const payload = JSON.parse(r.payload_json || "{}");
      const allowed = {};
      ["name", "furigana", "team", "branch", "gender", "category", "note"].forEach(k => { if (payload[k] != null && payload[k] !== "") allowed[k] = payload[k]; });
      if (Object.keys(allowed).length) updatePlayer(r.player_id, allowed);
    }
    sqlite.prepare("UPDATE player_requests SET status='approved', resolution_note=?, resolved_at=datetime('now','localtime') WHERE id=?").run(rn, id);
    return { ok: true, applied: true };
  }
  sqlite.prepare("UPDATE player_requests SET status='rejected', resolution_note=?, resolved_at=datetime('now','localtime') WHERE id=?").run(rn, id);
  return { ok: true, applied: false };
}
// 監督が承認待ちの申請を自分で取り消す (#289)。本人の pending のみ。
function cancelPlayerRequest(coachId, id) {
  const r = sqlite.prepare("SELECT * FROM player_requests WHERE id=? AND coach_id=?").get(id, coachId);
  if (!r) return { error: "申請が見つかりません" };
  if (r.status !== "pending") return { error: "承認待ちの申請のみ取り消せます" };
  sqlite.prepare("UPDATE player_requests SET status='cancelled', resolved_at=datetime('now','localtime') WHERE id=?").run(id);
  return { ok: true };
}
function countPendingRequests() { return sqlite.prepare("SELECT COUNT(*) n FROM player_requests WHERE status='pending'").get().n; }

// 監督ダッシュボード: マイ選手のライブ状況 (/live を名簿で絞る) #286
function getCoachDashboard(coachId, tournamentId) {
  const roster = getCoachRoster(coachId);
  const st = getOperationState(tournamentId);
  if (!st) return { error: "大会が見つかりません" };
  const norm = s => String(s == null ? "" : s).replace(/[\s　]/g, "");
  const split = s => String(s == null ? "" : s).split(/\s*[\/／・]\s*/).map(x => norm(x)).filter(Boolean);
  const inMatch = (m, p) => {
    if (!m) return false;
    if (p.id && [m.player1_id, m.player2_id, m.winner_id, m.loser_id].includes(p.id)) return true;
    const pn = norm(p.name); if (!pn) return false;
    return [].concat(split(m.player1_name), split(m.player2_name), split(m.winner_name), split(m.loser_name)).includes(pn);
  };
  const oppOf = (m, p) => {
    const pn = norm(p.name);
    if (p.id && m.player1_id === p.id) return m.player2_name || "";
    if (p.id && m.player2_id === p.id) return m.player1_name || "";
    if (split(m.player1_name).includes(pn)) return m.player2_name || "";
    if (split(m.player2_name).includes(pn)) return m.player1_name || "";
    return m.player2_name || m.player1_name || "";
  };
  const onTable = st.on_table || [], callable = st.callable || [], finished = st.recent_finished || [];
  // 注意: getOperationState は waiting を「件数(number)」で返すため st.waiting.find は TypeError(500)。
  // 監督ダッシュボードでは待機中の試合実体が要るので直接取得する。
  const waiting = sqlite.prepare(
    "SELECT id, player1_id, player2_id, winner_id, loser_id, player1_name, player2_name, winner_name, loser_name, event FROM matches WHERE tournament_id=? AND status='waiting'"
  ).all(tournamentId);
  const slim = p => ({ id: p.id, name: p.name, furigana: p.furigana || "", team: p.team || "" });
  const items = roster.map(p => {
    let m;
    if ((m = onTable.find(x => inMatch(x, p)))) return { ...slim(p), status: "playing", label: "台" + (m.table_no || "?") + " で試合中", table_no: m.table_no || 0, opponent: oppOf(m, p), event: m.event || "" };
    if ((m = callable.find(x => inMatch(x, p)))) return { ...slim(p), status: "callable", label: "まもなく呼出", opponent: oppOf(m, p), event: m.event || "" };
    if ((m = waiting.find(x => inMatch(x, p)))) return { ...slim(p), status: "waiting", label: "待機中", opponent: oppOf(m, p), event: m.event || "" };
    if ((m = finished.find(x => inMatch(x, p)))) {
      const won = p.id ? (m.winner_id === p.id) : split(m.winner_name).includes(norm(p.name));
      return { ...slim(p), status: won ? "won" : "lost", label: won ? "勝ち" : "負け",
        opponent: won ? (m.loser_name || "") : (m.winner_name || ""),
        score: (m.winner_sets != null ? (won ? m.winner_sets + "-" + m.loser_sets : m.loser_sets + "-" + m.winner_sets) : ""), event: m.event || "" };
    }
    return { ...slim(p), status: "none", label: "対戦前" };
  });
  // 状況の重み付け順 (試合中→呼出→待機→結果→なし)
  const order = { playing: 0, callable: 1, waiting: 2, won: 3, lost: 3, none: 4 };
  items.sort((a, b) => (order[a.status] - order[b.status]) || String(a.furigana || a.name).localeCompare(String(b.furigana || b.name), "ja"));
  return { tournament: { id: st.tournament.id, name: st.tournament.name, status: st.tournament.status }, items };
}

// 監督端末プッシュ購読 #287
function saveCoachSubscription(coachId, memberId, subscription) {
  if (!coachId || memberId === undefined || !subscription || typeof subscription.endpoint !== "string" || !subscription.endpoint)
    return { error: "購読情報が不正です" };
  const result = sqlite.prepare(`INSERT INTO coach_subscriptions (endpoint, coach_id, member_id, registration_id, subscription_json)
    SELECT @endpoint, c.id, @memberId, @registrationId, @json FROM coach_accounts c
    WHERE c.id=@coachId AND c.active=1 AND (@memberId IS NULL OR EXISTS (
      SELECT 1 FROM coach_members m WHERE m.id=@memberId AND m.coach_id=c.id AND m.active=1))
    ON CONFLICT(endpoint) DO UPDATE SET member_id=excluded.member_id, registration_id=excluded.registration_id,
      subscription_json=excluded.subscription_json
    WHERE coach_subscriptions.coach_id=excluded.coach_id
      AND (coach_subscriptions.registration_id IS NULL OR coach_subscriptions.member_id IS excluded.member_id)`)
    .run({ coachId, memberId, endpoint: subscription.endpoint, registrationId: uid(), json: JSON.stringify(subscription) });
  return result.changes ? { ok: true } : { error: "この購読は登録できません" };
}
function deleteCoachSubscription(coachId, memberId, endpoint) {
  if (memberId === undefined) return;
  sqlite.prepare(`DELETE FROM coach_subscriptions WHERE coach_id=? AND member_id IS ? AND endpoint=?
    AND registration_id IS NOT NULL`).run(coachId, memberId, endpoint);
}
// 配送中に同じ端末が再登録されても、古い配送失敗で新しい購読を消さない。
function expireCoachSubscription(endpoint, registrationId) {
  sqlite.prepare("DELETE FROM coach_subscriptions WHERE endpoint=? AND registration_id=?").run(endpoint, registrationId);
}
function activeCoachSubscriptions(playerId) {
  const roster = playerId === null ? "" : `AND EXISTS (SELECT 1 FROM coach_players cp
    JOIN players p ON p.id=cp.player_id WHERE cp.coach_id=c.id AND p.id=? AND ${coachPlayerScope})`;
  return sqlite.prepare(`SELECT cs.endpoint, cs.registration_id, cs.subscription_json FROM coach_subscriptions cs
    JOIN coach_accounts c ON c.id=cs.coach_id AND c.active=1
    WHERE cs.registration_id IS NOT NULL AND (cs.member_id IS NULL OR EXISTS (
      SELECT 1 FROM coach_members m WHERE m.id=cs.member_id AND m.coach_id=c.id AND m.active=1)) ${roster}`)
    .all(...(playerId === null ? [] : [playerId]))
    .map(r => { try { return { endpoint: r.endpoint, registrationId: r.registration_id, sub: JSON.parse(r.subscription_json) }; } catch { return null; } })
    .filter(Boolean);
}
function getCoachSubscriptionsForPlayer(playerId) { return playerId ? activeCoachSubscriptions(playerId) : []; }
function getAllCoachSubscriptions() { return activeCoachSubscriptions(null); }

// ═══ 本部→監督への一斉お知らせ (#290) ════════════════════
function createCoachAnnouncement(data) {
  data = data || {};
  const body = String(data.body || "").trim().slice(0, 1000);
  if (!body) return { error: "本文を入力してください" };
  const id = uid();
  sqlite.prepare("INSERT INTO coach_announcements (id, body, pushed) VALUES (?,?,?)")
    .run(id, body, data.pushed ? 1 : 0);
  return sqlite.prepare("SELECT * FROM coach_announcements WHERE id=?").get(id);
}
function listCoachAnnouncements(limit) {
  const n = Math.min(100, Math.max(1, parseInt(limit) || 30));
  return sqlite.prepare("SELECT * FROM coach_announcements WHERE active=1 ORDER BY rowid DESC LIMIT ?").all(n);
}
function deleteCoachAnnouncement(id) {
  sqlite.prepare("UPDATE coach_announcements SET active=0 WHERE id=?").run(id);
  return { ok: true };
}

function addAchievement(playerId, data) {
  const id = uid();
  stmts.insertAchievement.run({
    id,
    player_id: playerId,
    event: data.event,
    tournament: data.tournament || "",
    place: data.place,
    type: data.type || "",   // type列は廃止(自由文一本化・2026-07-18)=見せかけの既定値を書かない
    year: data.year || new Date().getFullYear(),
  });
  return { id, ...data };
}

function deleteAchievement(id) { stmts.deleteAchievement.run(id); }

// 名前から選手を検索（厳密一致のみ）
// includes での部分一致はシングル選手とダブル選手の誤リンクを起こすので使わない。
// 緩い検索は明示的に opts.fuzzy=true で有効化（外部アプリ連動など限られた用途向け）
// opts.requireTeam=true かつ team 指定時は「氏名のみ一致」フォールバックを禁じる（無人の一括取込で
// 同姓同名・別所属を誤って束ねるのを防ぐ。見つからなければ null=新規作成に回す＝誤結合より重複の方が
// 後から統合で救える）。
function findPlayerByName(name, team, opts) {
  if (!name) return null;
  const norm = String(name).replace(/\s+/g, "");
  // opts.pool: 呼出側が用意した選手スナップショット(配列)。名簿一括取込で毎回の全件DB走査(O(N^2))を避ける。
  const all = (opts && opts.pool) || stmts.getPlayers.all();
  // 1. 完全一致 (name + team)
  let hit = all.find(p =>
    p.name.replace(/\s+/g, "") === norm &&
    (!team || p.team === team));
  if (hit) return hit;
  if (opts && opts.requireTeam && team) return null;   // 所属一致必須：氏名のみ一致には落ちない
  // 2. 完全一致 (name のみ)
  hit = all.find(p => p.name.replace(/\s+/g, "") === norm);
  if (hit) return hit;
  // 3. fuzzy オプション時のみ includes
  if (opts && opts.fuzzy) {
    hit = all.find(p => p.name.replace(/\s+/g, "").includes(norm) && norm.length >= 2);
    return hit || null;
  }
  return null;
}

// 種目名から性別を推定 (手動追加選手の既定 gender 用)
function _genderFromEvent(event) {
  return /女|レディース|ガール/.test(String(event || "")) ? "female" : "male";
}
// 種目名→性別の厳密判定。"male" / "female" / "mixed"(混合) / null(性別の記載なし)。
// マスタDB自動登録の方針: 混合("mixed")は性別が一意に決まらないので自動作成しない(手動)。
// 男子/女子など性別が明記された種目は、その性別でマスタ登録する。
function _eventGender(event) {
  const e = String(event || "");
  if (/混合|ミックス|mix/i.test(e)) return "mixed";
  if (/女|レディース|ガール/.test(e)) return "female";
  if (/男|メンズ|ボーイ/.test(e)) return "male";
  return null;
}

// 手動追加の試合データから、master選手DBに未登録の人を自動登録する (#274)。
// player1_name / player2_name は「氏名 / パートナー」連結のことがあるので分解して個別に登録。
function autoAddPlayersFromMatchData(data) {
  const gender = _genderFromEvent(data && data.event);
  const added = [];
  const splitNames = s => String(s == null ? "" : s).split(/\s*[\/／・]\s*/).map(x => x.trim()).filter(Boolean);
  const splitTeams = s => String(s == null ? "" : s).split(/\s*[\/／]\s*/).map(x => x.trim());
  const pairs = [
    [data.player1_name, data.player1_team],
    [data.player2_name, data.player2_team],
  ];
  for (const [nm, tm] of pairs) {
    const names = splitNames(nm);
    const teams = splitTeams(tm);
    names.forEach((name, i) => {
      if (!name || name === "BYE") return;
      const team = teams[i] || teams[0] || "";
      if (findPlayerByName(name, team)) return;       // 既存はスキップ
      try {
        const p = createPlayer({ name, team, gender });
        added.push(p.name);
      } catch (e) { /* INVALID_NAME 等 (チーム名・記号など) はスキップ */ }
    });
  }
  return added;
}

// ── 大会 ────────────────────────────────────────────────
// 手動戦績用の隠し大会 (個別の試合記録の受け皿)
function getOrCreateManualTournament() {
  let t = stmts.getTournament.get(MANUAL_TID);
  if (!t) {
    sqlite.prepare(`INSERT INTO tournaments (id, name, date, status, level)
      VALUES (?, ?, ?, ?, ?)`).run(MANUAL_TID, "（個別記録）", "", "archived", "other");
    t = stmts.getTournament.get(MANUAL_TID);
  }
  return t;
}

function getTournaments() {
  // 隠し大会 (個別記録) は一覧から除外
  return stmts.getTournaments.all().filter(t => t.id !== MANUAL_TID);
}

// 選手に個別の試合戦績を手動追加
function createManualMatch(playerId, data) {
  const player = stmts.getPlayer.get(playerId);
  if (!player) return { error: "選手が見つかりません" };
  getOrCreateManualTournament();
  const won = !!data.won;
  const oppName = String(data.opponent_name || "").trim().slice(0, 80) || "相手不明";
  const oppTeam = String(data.opponent_team || "").trim().slice(0, 80);
  let myScore = parseInt(data.my_score); if (isNaN(myScore)) myScore = won ? 3 : 0;
  let oppScore = parseInt(data.opp_score); if (isNaN(oppScore)) oppScore = won ? 0 : 3;
  const ws = won ? myScore : oppScore;
  const ls = won ? oppScore : myScore;
  const rec = {
    id: uid(),
    tournament_id: MANUAL_TID,
    event: String(data.event || data.tournament_name || "個別記録").slice(0, 100),
    round: String(data.round || "").slice(0, 40),
    round_order: 99, match_no: 0,
    winner_id: won ? playerId : null,
    loser_id: won ? null : playerId,
    winner_name: won ? player.name : oppName,
    loser_name: won ? oppName : player.name,
    winner_team: won ? (player.team || "") : oppTeam,
    loser_team: won ? oppTeam : (player.team || ""),
    sets_json: "[]",
    winner_sets: ws, loser_sets: ls,
    played_at: data.date || "",
    note: "manual",
  };
  stmts.insertMatch.run(rec);
  // 大会日付に手動戦績の日付を反映 (一覧ソート用・任意)
  return { ok: true, id: rec.id };
}

// 選手の試合一覧 (手動戦績の編集用)
function getPlayerMatchesForEdit(playerId, profile = getPlayer(playerId)) {
  const real = (profile?.matches || []).map(m => ({
    ...m, is_manual: m.tournament_id === MANUAL_TID, withdrew: false,
  }));
  const wo = (profile?.walkovers || []).map(m => ({ ...m, is_manual: m.tournament_id === MANUAL_TID }));
  const eventsByTournament = new Map();
  for (const m of real.concat(wo)) {
    if (!eventsByTournament.has(m.tournament_id)) eventsByTournament.set(m.tournament_id, new Map());
    const events = eventsByTournament.get(m.tournament_id);
    const event = m.event || "";
    if (!events.has(event)) events.set(event, []);
    events.get(event).push(m);
  }
  // 同じ大会の種目をまとめてから並べると、棄権・不戦勝も該当種目の位置に入る。
  const groups = [];
  for (const [tid, events] of eventsByTournament) {
    const types = eventTypes(stmts.getTournament.get(tid)?.event_config);
    for (const [event, matches] of events) {
      groups.push({ tid, event, kind: eventKind(event, types.get(event), matches), matches,
        date: matches[0].tournament_date || "", label: matches[0].tournament_label || "" });
    }
  }
  const ordered = groups.sort(compareEventGroups)
    .flatMap(g => g.matches.sort((a, b) => (a.round_order || 0) - (b.round_order || 0) || (a.match_no || 0) - (b.match_no || 0)));
  // 旧姓の復元は管理用戦績に限る。公開用の選手情報や対戦原本はここで書き換えない。
  if (!ordered.length) return ordered;
  const names = require("./lib/player-record-names").recordNames(sqlite, resolvePlayerId);
  return names.size ? ordered.map(names.match) : ordered;
}

function getTournament(id) {
  const t = stmts.getTournament.get(id);
  if (!t) return null;
  t.state = JSON.parse(t.state_json || "{}");
  t.matches = stmts.getMatchesByTournament.all(id).map(m => ({
    ...m, sets: JSON.parse(m.sets_json || "[]")
  }));
  t.players = stmts.getTournamentPlayers.all(id);
  return t;
}

// 軽量版 getTournament: 全試合の埋込み(t.matches=大規模大会で~1MB)を省く。
// 大会メタ + state + 出場選手のみ返す。試合一覧が要る画面は別途 /matches を取得する想定 (公開閲覧)。
function getTournamentMeta(id) {
  const t = stmts.getTournament.get(id);
  if (!t) return null;
  t.state = JSON.parse(t.state_json || "{}");
  t.players = stmts.getTournamentPlayers.all(id);
  return t;
}

function createTournament(data) {
  const id = uid();
  stmts.insertTournament.run({
    id,
    name: data.name || "",
    date: data.date || new Date().toISOString().split("T")[0],
    venue: data.venue || "",
    court_count: data.court_count || 4,
    status: data.status || "scheduled",
    description: data.description || "",
    public_view_enabled: data.public_view_enabled === true || data.public_view_enabled === 1 || data.public_view_enabled === "1" ? 1 : 0,
    state_json: JSON.stringify(data.state || {}),
  });
  // テンプレ由来の付随設定を反映 (court layout / referee rule / template_id)
  const extra = [];
  const vals = [];
  if (data.template_id !== undefined) { extra.push("template_id = ?"); vals.push(data.template_id || ""); }
  if (data.court_rows !== undefined) { extra.push("court_rows = ?"); vals.push(parseInt(data.court_rows) || 4); }
  if (data.court_cols !== undefined) { extra.push("court_cols = ?"); vals.push(parseInt(data.court_cols) || 11); }
  if (data.hq_position !== undefined) { extra.push("hq_position = ?"); vals.push(data.hq_position || "bottom"); }
  if (data.numbering_origin !== undefined) { extra.push("numbering_origin = ?"); vals.push(data.numbering_origin || "bottom-right"); }
  if (data.enforce_referee_rule !== undefined) {
    extra.push("enforce_referee_rule = ?"); vals.push(data.enforce_referee_rule ? 1 : 0);
  }
  if (extra.length) {
    vals.push(id);
    sqlite.prepare(`UPDATE tournaments SET ${extra.join(", ")} WHERE id = ?`).run(...vals);
  }
  // 申込フォーム設定 (種目・受付ON/OFF・締切・主催) を作成と同時に保存する。
  // これが無いと、作成後に「フォーム設定」モーダルを毎回開いて種目を入れ直す必要があった
  // (= 毎回スクラッチで作る状態)。新規作成モーダルで種目を選べば、作った瞬間に
  // 種目入り・受付設定済み・公開URL発行済みの申込フォームが完成する。
  //
  // ★発火条件は「event_config か entry_events が配列」のときだけ。admin の新規作成モーダルは
  //   event_config を配列で送る。一方 sync/tournament は大会 row 丸ごと(event_config は JSON文字列)を
  //   渡すため、ここでは発火させず既存の同期挙動を一切変えない(ミラーが勝手に受付ONになる事故を防ぐ)。
  const wantsEntrySetup = Array.isArray(data.event_config) || Array.isArray(data.entry_events);
  if (wantsEntrySetup) {
    const nameStr = (n) => { while (n && typeof n === "object") n = n.name; return n == null ? "" : String(n); };
    const evCfg = (Array.isArray(data.event_config) ? data.event_config : [])
      .filter(e => e && nameStr(e.name).trim());
    const open = (data.entries_open === true || data.entries_open === 1);   // 文字列"false"等の truthy 事故を殺す
    // 申込プリセット(テンプレート由来)。大会の性格ごとに「聞くこと」が決まっているので、
    // 作った時点でフォームが整うようにする。個別指定(field_config 等)があればそちらが勝つ。
    const preset = (data.entry_preset && typeof data.entry_preset === "object") ? data.entry_preset : {};
    const presetFields = (preset.field_config && typeof preset.field_config === "object") ? preset.field_config : null;
    updateEntrySettings(id, {
      entry_deadline_time: data.entry_deadline_time !== undefined ? data.entry_deadline_time : preset.entry_deadline_time,
      entry_capacity: data.entry_capacity !== undefined ? data.entry_capacity : preset.entry_capacity,
      entry_max_events: data.entry_max_events !== undefined ? data.entry_max_events : preset.entry_max_events,
      entry_options: data.entry_options !== undefined ? data.entry_options : preset.entry_options,
      entry_payment_note: data.entry_payment_note !== undefined ? data.entry_payment_note : preset.payment_note,
      entries_open: open && evCfg.length > 0,   // 種目ゼロで受付ONは作らない(DB層の不変条件)
      entry_deadline: data.entry_deadline,
      entry_events: (Array.isArray(data.entry_events) && data.entry_events.length)
        ? data.entry_events.map(n => nameStr(n).trim()).filter(Boolean)
        : evCfg.map(e => nameStr(e.name).trim()).filter(Boolean),
      event_config: evCfg,
      // 必須項目設定。admin がオブジェクトで送った時だけ保存(未指定はプリセット→既定の順)。
      field_config: data.field_config || presetFields,
      organizer: data.organizer,
      category: data.category,
    });
  }
  return getTournament(id);
}

function updateTournament(id,data) {
  if (data.status==="ongoing") return sqlite.transaction(()=>saveTournament(id,data)).immediate();
  return saveTournament(id,data);
}
function saveTournament(id, data) {
  const existing = stmts.getTournament.get(id);
  if (!existing) return null;
  if (data.status==="ongoing" && existing.status!=="ongoing") {
    const error=matchPapers.startError(id);
    if (error) return {error};
  }
  if (data.status === "completed" && existing.status !== "completed") {
    const error = matchPapers.closeError(id);
    if (error) return { error };
  }
  if (data.court_count != null) {
    const blocked = courtReductionError(existing, courtCapacity({ ...existing, court_count: data.court_count }));
    if (blocked) return blocked;
  }
  stmts.updateTournament.run({
    id,
    name: data.name ?? existing.name,
    date: data.date ?? existing.date,
    venue: data.venue ?? existing.venue,
    court_count: data.court_count ?? existing.court_count,
    status: data.status ?? existing.status ?? "scheduled",
    description: data.description ?? existing.description ?? "",
    public_view_enabled: data.public_view_enabled === undefined
      ? (existing.public_view_enabled || 0)
      : (data.public_view_enabled === true || data.public_view_enabled === 1 || data.public_view_enabled === "1" ? 1 : 0),
    state_json: data.state ? JSON.stringify(data.state) : existing.state_json,
  });
  // 大会レベル (district/hokkaido/national/other) を個別更新
  if (data.level !== undefined) {
    sqlite.prepare("UPDATE tournaments SET level = ? WHERE id = ?")
      .run(data.level || "district", id);
  }
  return getTournament(id);
}

// matches/entrants/tournament_players は FK ON DELETE CASCADE で消えるが、op_log は tournaments への
// FK を持たないため孤児が残る (#24)。op_log を明示削除し、大会削除と同一トランザクションで原子的に行う。
const deleteTournamentTxn = sqlite.transaction((id) => {
  sqlite.prepare("DELETE FROM op_log WHERE tournament_id=?").run(id);
  stmts.deleteTournament.run(id);
});
function deleteTournament(id) { deleteTournamentTxn(id); }

// ── 試合 ────────────────────────────────────────────────
function buildMatchRecord(data) {
  const id = data.id || uid();
  let winner_name = data.winner_name || "";
  let loser_name = data.loser_name || "";
  let winner_team = data.winner_team || "";
  let loser_team = data.loser_team || "";

  if (data.winner_id) {
    const p = stmts.getPlayer.get(data.winner_id);
    if (p) { winner_name = winner_name || p.name; winner_team = winner_team || p.team; }
  }
  if (data.loser_id) {
    const p = stmts.getPlayer.get(data.loser_id);
    if (p) { loser_name = loser_name || p.name; loser_team = loser_team || p.team; }
  }

  let sets = data.sets || [];
  if (typeof sets === "string") { try { sets = JSON.parse(sets); } catch { sets = []; } }
  let winner_sets = data.winner_sets, loser_sets = data.loser_sets;
  if (winner_sets == null || loser_sets == null) {
    let w = 0, l = 0;
    for (const s of sets) {
      if (Array.isArray(s) && s.length === 2) {
        if (s[0] > s[1]) w++; else if (s[1] > s[0]) l++;
      }
    }
    winner_sets = winner_sets ?? w;
    loser_sets = loser_sets ?? l;
  }

  return {
    id,
    tournament_id: data.tournament_id,
    event: data.event || "",
    round: data.round || "",
    round_order: data.round_order ?? getRoundOrder(data.round),
    match_no: data.match_no || 0,
    winner_id: data.winner_id || null,
    loser_id: data.loser_id || null,
    winner_name,
    loser_name,
    winner_team,
    loser_team,
    sets_json: JSON.stringify(sets),
    winner_sets: winner_sets || 0,
    loser_sets: loser_sets || 0,
    played_at: data.played_at || "",
    note: data.note || "",
  };
}

function createMatch(data) {
  const rec = buildMatchRecord(data);
  stmts.insertMatch.run(rec);
  if (rec.winner_id && rec.loser_id) {
    const w = stmts.getPlayer.get(rec.winner_id);
    const l = stmts.getPlayer.get(rec.loser_id);
    if (w && l) {
      const { newWin, newLose } = calcElo(w.rating, l.rating);
      stmts.updateRating.run(newWin, w.id);
      stmts.updateRating.run(newLose, l.id);
    }
  }
  const out = { ...rec, sets: JSON.parse(rec.sets_json) };
  if (data.add_to_db) out.added_players = autoAddPlayersFromMatchData(data);  // #274
  return out;
}

function updateMatch(id, data) {
  const existing = stmts.getMatch.get(id);
  if (!existing) return null;
  const rec = buildMatchRecord({ ...existing, ...data, id });
  stmts.updateMatch.run(rec);
  return { ...rec, sets: JSON.parse(rec.sets_json) };
}

// 進行管理から「予定試合」を追加 (3位決定戦・特別試合など)。
// createMatch (= 確定済み戦績用) と異なり player1/player2・status・table を保存する。
function createScheduledMatch(tournamentId, data) {
  data = data || {};
  const p1 = String(data.player1_name || "").trim();
  const p2 = String(data.player2_name || "").trim();
  if (!p1 || !p2) return { error: "選手1・選手2 の氏名が必要です" };
  const status = ["pending", "waiting", "on_table"].includes(data.status) ? data.status : "pending";
  const rec = {
    id: uid(),
    tournament_id: tournamentId,
    event: String(data.event || "").trim() || "(追加対戦)",
    round: String(data.round || "").trim() || "追加対戦",
    round_order: data.round_order != null ? data.round_order : getRoundOrder(data.round),
    match_no: parseInt(data.match_no) || 0,
    match_label: data.match_label || "",
    winner_id: null, loser_id: null,
    winner_name: "", loser_name: "", winner_team: "", loser_team: "",
    sets_json: "[]", winner_sets: 0, loser_sets: 0,
    played_at: "", note: data.note || "manual-add",
    status,
    table_no: parseInt(data.table_no) || 0,
    referee_id: null, referee_name: "",
    player1_id: data.player1_id || null, player2_id: data.player2_id || null,
    player1_name: p1, player2_name: p2,
    player1_team: String(data.player1_team || "").trim(),
    player2_team: String(data.player2_team || "").trim(),
    next_match_id: null, next_slot: null,
    called_at: "", started_at: "", finished_at: "",
    bracket_pos: null, bracket_round: null,
    player1_entrant_id: null, player2_entrant_id: null,
  };
  opStmts.insertFullMatch.run(rec);
  const out = { ok: true, id: rec.id };
  if (data.add_to_db) out.added_players = autoAddPlayersFromMatchData(data);  // #274
  return out;
}

function deleteMatch(id) {
  // 削除前に、この試合が次戦へ送り込んだ勝者を除去してブラケットの孤立を防ぐ (#190)
  const m = stmts.getMatch.get(id);
  const tx = sqlite.transaction(() => {
    if (m && m.next_match_id) {
      const nm = stmts.getMatch.get(m.next_match_id);
      if (nm) {
        const ns = (m.next_slot === 2) ? 2 : 1;
        // 次戦の該当スロットを空にし、結果をリセットして status を再計算
        sqlite.prepare(`UPDATE matches SET player${ns}_id=NULL, player${ns}_name='', player${ns}_team='', player${ns}_entrant_id=NULL WHERE id=?`).run(nm.id);
        sqlite.prepare(`UPDATE matches SET winner_id=NULL,loser_id=NULL,winner_name='',loser_name='',
          winner_team='',loser_team='',sets_json='[]',winner_sets=0,loser_sets=0,is_walkover=0,finished_at='',
          status=CASE WHEN player1_name!='' AND player2_name!='' AND player1_name!='BYE' AND player2_name!='BYE'
            THEN 'pending' ELSE 'waiting' END
          WHERE id=?`).run(nm.id);
      }
    }
    stmts.deleteMatch.run(id);
  });
  tx();
}

function _parseTieResults(v) {
  if (!v) return [];
  try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}
function getMatch(id) {
  const m = stmts.getMatch.get(id);
  if (!m) return null;
  m.sets = JSON.parse(m.sets_json || "[]");
  m.tie_results = _parseTieResults(m.tie_results);   // 団体戦の内訳(個人戦は [])
  return m;
}

function getMatchesByTournament(tournamentId) {
  return stmts.getMatchesByTournament.all(tournamentId).map(m => ({
    ...m, sets: JSON.parse(m.sets_json || "[]"), tie_results: _parseTieResults(m.tie_results)
  }));
}

// ── 出場選手 ────────────────────────────────────────────
function addTournamentPlayer(tournamentId, playerId, event = "", seed = 0) {
  stmts.insertTournamentPlayer.run({
    tournament_id: tournamentId, player_id: playerId, event, seed
  });
}

function removeTournamentPlayer(tournamentId, playerId) {
  stmts.deleteTournamentPlayer.run(tournamentId, playerId);
}

function getTournamentPlayers(tournamentId) {
  return stmts.getTournamentPlayers.all(tournamentId);
}

// ── 大会運営アプリ連動: バルクインポート ───────────────
const bulkImportMatchesTxn = sqlite.transaction((tournamentId, matches) => {
  let created = 0, updated = 0;
  for (const m of matches) {
    let winner_id = m.winner_id;
    let loser_id = m.loser_id;
    if (!winner_id && m.winner_name) {
      const p = findPlayerByName(m.winner_name, m.winner_team);
      if (p) winner_id = p.id;
    }
    if (!loser_id && m.loser_name) {
      const p = findPlayerByName(m.loser_name, m.loser_team);
      if (p) loser_id = p.id;
    }
    const existing = m.id ? stmts.getMatch.get(m.id) : null;
    if (existing) {
      const rec = buildMatchRecord({ ...m, tournament_id: tournamentId, winner_id, loser_id, id: existing.id });
      stmts.updateMatch.run(rec); updated++;
    } else {
      const rec = buildMatchRecord({ ...m, tournament_id: tournamentId, winner_id, loser_id });
      stmts.insertMatch.run(rec);
      if (rec.winner_id && rec.loser_id) {
        const w = stmts.getPlayer.get(rec.winner_id);
        const l = stmts.getPlayer.get(rec.loser_id);
        if (w && l) {
          const { newWin, newLose } = calcElo(w.rating, l.rating);
          stmts.updateRating.run(newWin, w.id);
          stmts.updateRating.run(newLose, l.id);
        }
      }
      created++;
    }
  }
  return { created, updated };
});

function bulkImportMatches(tournamentId, matches) {
  return bulkImportMatchesTxn(tournamentId, matches || []);
}

// ── 選手バルクインポート ───────────────────────────────
const importPlayersTxn = sqlite.transaction((players) => {
  let added = 0, merged = 0;
  // 取込前に既存選手を一度だけ軽量ロードし name+team で索引する (#5)。
  // 以前は行ごとに重い集計クエリ(getPlayers: 3 LEFT JOIN+GROUP BY)を実行し O(取込数×選手×試合) で
  // イベントループを数秒固めていた。集計値はここで未使用なので JOIN 不要。
  const idx = new Map();
  const keyOf = (name, team) => (name || "") + "\u0000" + (team || "");
  for (const e of stmts.getPlayersLite.all()) {
    const k = keyOf(e.name, e.team);
    if (!idx.has(k)) idx.set(k, e);   // getPlayers の find と同じく先勝ち
  }
  for (const p of players) {
    const existing = idx.get(keyOf(p.name, p.team || ""));
    if (existing) {
      stmts.updatePlayer.run({
        id: existing.id,
        name: existing.name,
        furigana: p.furigana || existing.furigana,
        team: existing.team,
        branch: p.branch || existing.branch || "",
        gender: p.gender || existing.gender,
        category: p.category || existing.category,
        note: p.note || existing.note,
        appearances: Math.max(existing.appearances || 0, p.appearances || 0),
        rating: p.rating || existing.rating || 1500,
      });
      // 同一バッチ内の後続重複が最新値を見るよう索引も更新 (旧: 毎回再クエリで最新を取得していた)。
      existing.furigana = p.furigana || existing.furigana;
      existing.branch = p.branch || existing.branch || "";
      existing.gender = p.gender || existing.gender;
      existing.category = p.category || existing.category;
      existing.note = p.note || existing.note;
      existing.appearances = Math.max(existing.appearances || 0, p.appearances || 0);
      existing.rating = p.rating || existing.rating || 1500;
      merged++;
    } else {
      const id = uid();
      const row = {
        id,
        name: p.name || "",
        furigana: p.furigana || lookupFurigana(p.name),
        team: p.team || "",
        branch: p.branch || "",
        gender: p.gender || "male",
        category: _autoCategory(p.team, p.category),   // 所属から小/中/高を自動補完 (#247)
        note: p.note || "",
        appearances: p.appearances || 0,
        rating: p.rating || 1500,
      };
      stmts.insertPlayer.run(row);
      // 新規挿入を索引へ登録 → 同一バッチ内の同名同所属は次行以降マージされる (旧挙動を維持)。
      idx.set(keyOf(row.name, row.team), row);
      if (p.achievements) {
        for (const a of p.achievements) {
          stmts.insertAchievement.run({
            id: uid(),
            player_id: id,
            event: a.event,
            tournament: a.tournament || "",
            place: a.place,
            type: a.type || "",   // type列は廃止(自由文一本化・2026-07-18)=見せかけの既定値を書かない
            year: a.year || new Date().getFullYear(),
          });
        }
      }
      added++;
    }
  }
  return { added, merged };
});

function importPlayers(players) { return importPlayersTxn(players); }

// ── エクスポート ────────────────────────────────────────
function exportAllData() {
  const players = stmts.getPlayers.all().map(p => ({
    ...p,
    achievements: stmts.getAchievements.all(p.id),
  }));
  const tournaments = stmts.getTournaments.all().map(t => ({
    ...t,
    state: JSON.parse(t.state_json || "{}"),
    matches: getMatchesByTournament(t.id),
    players: stmts.getTournamentPlayers.all(t.id),
  }));
  return { players, tournaments, exportedAt: new Date().toISOString() };
}

// ── 統計 ────────────────────────────────────────────────
function checkDatabase() {
  return !!stmts.checkDatabase.get();
}

function getStats({ includeRankings = true } = {}) {
  return {
    playerCount: stmts.countPlayers.get().count,
    teamCount: stmts.countTeams.get().count,
    achievementCount: stmts.countAchievements.get().count,
    matchCount: stmts.countMatches.get().count,
    tournamentCount: stmts.countTournaments.get().count,
    topPlayers: includeRankings ? stmts.topPlayers.all() : [],
    ratingRanking: includeRankings ? stmts.ratingRanking.all() : [],
  };
}

function getLastUpdated() {
  const p = sqlite.prepare("SELECT MAX(updated_at) AS t FROM players").get().t;
  const t = sqlite.prepare("SELECT MAX(updated_at) AS t FROM tournaments").get().t;
  const m = sqlite.prepare("SELECT MAX(created_at) AS t FROM matches").get().t;
  const base = [p, t, m].filter(Boolean).sort().reverse()[0] || new Date().toISOString();
  // セットカウント速報(live_score_rev)は matches のUPDATEのみで日時列を動かさないため、
  // 改訂カウンタの総和を連結して変化検知に含める(クライアントは t の文字列比較しかしない)。
  // これが無いと観戦の詳細ページのポーラーが速報だけの更新で発火しない。
  const lrev = sqlite.prepare("SELECT COALESCE(SUM(COALESCE(live_score_rev,0)),0) AS n FROM matches").get().n;
  return lrev ? base + "." + lrev : base;
}

// 勝者だけの訂正や同秒内の書き込みも、件数・時刻の集計に頼らず検知する。
const OPS_REVISION_PREFIX = "operation_revision:";
const _opsFpStmt = sqlite.prepare(`
  SELECT t.status, COALESCE(k.v, '0') AS v FROM tournaments t
  LEFT JOIN app_kv k ON k.k = '${OPS_REVISION_PREFIX}' || t.id WHERE t.id = ?
`);
function getOpsFingerprint(tournamentId) {
  return _opsFpStmt.get(tournamentId) || { v: "0", status: null, error: true };
}

// ═══════════════════════════════════════════════════════
// Entrants (大会参加選手 - マスタDBと完全分離)
// ═══════════════════════════════════════════════════════
const entrantStmts = {
  insert: sqlite.prepare(`
    INSERT INTO entrants (
      id, tournament_id, event, seed, block, is_doubles,
      display_name, display_short,
      name, surname, given_name, furigana, team,
      partner_name, partner_surname, partner_given_name, partner_furigana, partner_team,
      category, gender, partner_gender, age_group, region, partner_region,
      player_id, partner_player_id,
      division, fee, team_members, contact_name, contact_email, contact_tel,
      applied_at, submission_id, extra_json,
      status, note
    ) VALUES (
      @id, @tournament_id, @event, @seed, @block, @is_doubles,
      @display_name, @display_short,
      @name, @surname, @given_name, @furigana, @team,
      @partner_name, @partner_surname, @partner_given_name, @partner_furigana, @partner_team,
      @category, @gender, @partner_gender, @age_group, @region, @partner_region,
      @player_id, @partner_player_id,
      @division, @fee, @team_members, @contact_name, @contact_email, @contact_tel,
      @applied_at, @submission_id, @extra_json,
      @status, @note
    )
  `),
  update: sqlite.prepare(`
    UPDATE entrants SET
      event=@event, seed=@seed, block=@block, is_doubles=@is_doubles,
      display_name=@display_name, display_short=@display_short,
      name=@name, surname=@surname, given_name=@given_name, furigana=@furigana, team=@team,
      partner_name=@partner_name, partner_surname=@partner_surname,
      partner_given_name=@partner_given_name, partner_furigana=@partner_furigana,
      partner_team=@partner_team,
      category=@category, gender=@gender, partner_gender=@partner_gender, partner_region=@partner_region,
      age_group=@age_group, region=@region,
      player_id=@player_id, partner_player_id=@partner_player_id,
      division=@division, fee=@fee, team_members=@team_members,
      contact_name=@contact_name, contact_email=@contact_email, contact_tel=@contact_tel,
      applied_at=@applied_at, submission_id=@submission_id, extra_json=@extra_json,
      status=@status, note=@note,
      updated_at = datetime('now','localtime')
    WHERE id=@id
  `),
  get: sqlite.prepare(`SELECT * FROM entrants WHERE id = ?`),
  delete: sqlite.prepare(`DELETE FROM entrants WHERE id = ?`),
  listByTournament: sqlite.prepare(`
    SELECT * FROM entrants WHERE tournament_id = ? ORDER BY event, seed, surname
  `),
  listByEvent: sqlite.prepare(`
    SELECT * FROM entrants WHERE tournament_id = ? AND event = ? ORDER BY seed, surname
  `),
  setPlayerLink: sqlite.prepare(`
    UPDATE entrants SET player_id = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `),
  setPartnerPlayerLink: sqlite.prepare(`
    UPDATE entrants SET partner_player_id = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `),
  setBracketNumber: sqlite.prepare(`
    UPDATE entrants SET bracket_number = ?, bracket_side = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `),
  // 取込時に登場回戦(シード)を保存する軽量UPDATE(ブラケット再構築は呼び元でまとめて1回)。
  setEntryRound: sqlite.prepare(`
    UPDATE entrants SET entry_round = ?, updated_at = datetime('now','localtime') WHERE id = ?
  `),
  // 申込承認フロー用 (entrants を申込の唯一の正本にする / Phase1)
  setStatus: sqlite.prepare(`
    UPDATE entrants SET status = ?, updated_at = datetime('now','localtime') WHERE id = ?
  `),
  setSeedById: sqlite.prepare(`
    UPDATE entrants SET seed = ?, updated_at = datetime('now','localtime') WHERE id = ?
  `),
};

function createEntrant(data) {
  const names = buildEntrantNames(data);
  const id = data.id || uid();
  const rec = {
    id,
    tournament_id: data.tournament_id,
    event: data.event || "",
    seed: Math.max(0, Math.min(9999, parseInt(data.seed) || 0)),  // 巨大組番号でのbracketSize爆発を抑止
    block: data.block || "",
    is_doubles: names.is_doubles,
    display_name: names.display_name,
    display_short: names.display_short,
    name: names.name,
    surname: names.surname,
    given_name: names.given_name,
    furigana: names.furigana || lookupFurigana(names.surname),
    team: normalizeName(data.team),
    partner_name: names.partner_name,
    partner_surname: names.partner_surname,
    partner_given_name: names.partner_given_name,
    // 相方のふりがなも未指定なら苗字から辞書補完(ブラケットのふりがな順が崩れないように / Phase4)
    partner_furigana: names.partner_furigana || lookupFurigana(names.partner_surname),
    partner_team: normalizeName(data.partner_team),
    category: data.category || "general",
    gender: data.gender || "male",
    partner_gender: data.partner_gender || "",
    partner_region: normalizeName(data.partner_region),
    age_group: data.age_group || "",
    region: normalizeName(data.region),
    player_id: data.player_id || null,
    partner_player_id: data.partner_player_id || null,
    // Phase4: 申込区分/課金額/団体メンバー/連絡先/申込日時/申込原本参照
    division: data.division || "",
    fee: parseInt(data.fee) || 0,
    team_members: Array.isArray(data.team_members)
      ? JSON.stringify(data.team_members)
      : (typeof data.team_members === "string" ? data.team_members : ""),
    contact_name: data.contact_name || "",
    contact_email: data.contact_email || "",
    contact_tel: data.contact_tel || "",
    applied_at: data.applied_at || "",
    submission_id: data.submission_id || "",
    // 選手行スコープの自由回答 + 生年月日/年齢/学年の申告 (JSON文字列で保持)。
    // object/配列で渡されたら文字列化、string はそのまま、未指定は '' (team_members と同じ流儀)。
    extra_json: (data.extra_json && typeof data.extra_json === "object")
      ? JSON.stringify(data.extra_json)
      : (typeof data.extra_json === "string" ? data.extra_json : ""),
    status: data.status || "confirmed",
    note: data.note || "",
  };
  entrantStmts.insert.run(rec);
  return entrantStmts.get.get(id);
}

function updateEntrant(id, data) {
  const existing = entrantStmts.get.get(id);
  if (!existing) return null;
  // 入力に応じて名前再計算 (片方だけ来た時も既存と合成)
  const merged = {
    ...existing,
    ...data,
    is_doubles: data.is_doubles !== undefined ? data.is_doubles : existing.is_doubles,
  };
  const names = buildEntrantNames(merged);
  const saved = entrantStmts.update.run({
    id,
    event: data.event !== undefined ? data.event : existing.event,
    seed: data.seed !== undefined ? Math.max(0, Math.min(9999, parseInt(data.seed) || 0)) : existing.seed,
    block: data.block !== undefined ? data.block : (existing.block || ""),
    is_doubles: names.is_doubles,
    display_name: names.display_name,
    display_short: names.display_short,
    name: names.name,
    surname: names.surname,
    given_name: names.given_name,
    // names.furigana は merged(=existing+data)由来なので、furigana 未指定なら既存値、明示指定(空含む)
    // ならその値になる。`|| existing` は付けない: 付けると空文字での明示クリア/交換が旧値に巻き戻る
    // (ダブルスのペア入替で旧相方の読みが残る等)。指定=反映/未指定=保持 を names 側で表現する。
    furigana: names.furigana,
    team: data.team !== undefined ? normalizeName(data.team) : existing.team,
    partner_name: names.partner_name,
    partner_surname: names.partner_surname,
    partner_given_name: names.partner_given_name,
    partner_furigana: names.partner_furigana,
    partner_team: data.partner_team !== undefined ? normalizeName(data.partner_team) : existing.partner_team,
    category: data.category !== undefined ? data.category : existing.category,
    gender: data.gender !== undefined ? data.gender : existing.gender,
    partner_gender: data.partner_gender !== undefined ? data.partner_gender : (existing.partner_gender || ""),
    partner_region: data.partner_region !== undefined ? normalizeName(data.partner_region) : (existing.partner_region || ""),
    age_group: data.age_group !== undefined ? data.age_group : existing.age_group,
    region: data.region !== undefined ? normalizeName(data.region) : existing.region,
    player_id: data.player_id !== undefined ? data.player_id : existing.player_id,
    partner_player_id: data.partner_player_id !== undefined ? data.partner_player_id : existing.partner_player_id,
    // Phase4 列: 指定が来たら更新、無ければ既存値を保持
    division: data.division !== undefined ? data.division : (existing.division || ""),
    fee: data.fee === undefined ? existing.fee : data.fee === null ? null : (parseInt(data.fee) || 0),
    team_members: data.team_members !== undefined
      ? (Array.isArray(data.team_members) ? JSON.stringify(data.team_members) : (data.team_members || ""))
      : (existing.team_members || ""),
    contact_name: data.contact_name !== undefined ? data.contact_name : (existing.contact_name || ""),
    contact_email: data.contact_email !== undefined ? data.contact_email : (existing.contact_email || ""),
    contact_tel: data.contact_tel !== undefined ? data.contact_tel : (existing.contact_tel || ""),
    applied_at: data.applied_at !== undefined ? data.applied_at : (existing.applied_at || ""),
    submission_id: data.submission_id !== undefined ? data.submission_id : (existing.submission_id || ""),
    extra_json: data.extra_json !== undefined
      ? (typeof data.extra_json === "object" ? JSON.stringify(data.extra_json) : (data.extra_json || ""))
      : (existing.extra_json || ""),
    status: data.status !== undefined ? data.status : existing.status,
    note: data.note !== undefined ? data.note : existing.note,
  });
  if (existing.submission_id) requireEntryWrite(saved.changes === 1);
  return entrantStmts.get.get(id);
}

// エントラントのバリデーション (重複・空フィールド検出)
function validateEntrants(tournamentId, event) {
  const all = event
    ? entrantStmts.listByEvent.all(tournamentId, event)
    : entrantStmts.listByTournament.all(tournamentId);

  const errors = [];
  const warnings = [];

  // 重複検出: 正準キー entrantDupKey(ダブルスは A/B と B/A を同一視・空白畳み)。
  // クライアント TMgmt._dupKey と同一規則=画面間で重複件数が一致する。氏名空は対象外(null)。
  const byKey = new Map();
  all.forEach(e => {
    const key = entrantDupKey(e);
    if (!key) return;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(e);
  });
  byKey.forEach((group, key) => {
    if (group.length > 1) {
      errors.push({
        type: "duplicate",
        message: `重複: ${group[0].display_name}${group[0].team ? " ("+group[0].team+")" : ""} が ${group.length} 件`,
        entrant_ids: group.map(e => e.id),
      });
    }
  });

  // seed# 重複検出 (同 event 内)
  const seedMap = new Map();
  all.forEach(e => {
    if (!e.seed) return;
    const k = `${e.event}::${e.seed}`;
    if (!seedMap.has(k)) seedMap.set(k, []);
    seedMap.get(k).push(e);
  });
  seedMap.forEach((group, k) => {
    if (group.length > 1) {
      warnings.push({
        type: "seed_duplicate",
        message: `seed#${group[0].seed} が ${group.length} 件 (event=${group[0].event})`,
        entrant_ids: group.map(e => e.id),
      });
    }
  });

  // 必須フィールド欠落
  all.forEach(e => {
    if (!e.name) {
      errors.push({
        type: "missing_name",
        message: `氏名未入力: entrant ${e.id}`,
        entrant_ids: [e.id],
      });
    }
    if (e.is_doubles && !e.partner_name) {
      warnings.push({
        type: "missing_partner",
        message: `ダブルス相方未入力: ${e.name}`,
        entrant_ids: [e.id],
      });
    }
  });

  // 所属相違の検出 (進学/転職などでマスタDBと所属(team)が違う可能性) #192
  // シングルス本人のみ対象 (ダブルスはペア構造が複雑なため除外)。
  const masters = stmts.getPlayers.all();
  const normN = (s) => String(s || "").replace(/\s+/g, "");
  all.forEach(e => {
    if (!e.name || e.is_doubles) return;
    const et = (e.team || "").trim();
    if (!et) return; // 今回の所属が未入力ならスキップ
    const en = normN(e.name);
    const sameName = masters.filter(p => normN(p.name) === en);
    if (!sameName.length) return;
    // 所属一致のマスタが居れば相違なし
    if (sameName.some(p => (p.team || "").trim() === et)) return;
    // 同名で所属が異なるマスタが存在 → 所属相違の可能性
    const diff = sameName.find(p => (p.team || "").trim() && (p.team || "").trim() !== et);
    if (diff) {
      warnings.push({
        type: "branch_mismatch",
        message: `所属相違の可能性: ${e.name} は今回「${et}」、選手DBでは「${diff.team}」（進学/転職などで所属が変わった可能性）`,
        entrant_ids: [e.id],
        player_id: diff.id,
        old_team: diff.team || "",
        new_team: et,
      });
    }
  });

  return {
    total: all.length,
    errors,
    warnings,
    error_count: errors.length,
    warning_count: warnings.length,
  };
}

// 所属相違の解決: 同一人物としてマスタDBの所属を更新 (+entrant をその選手にリンク)
function resolveBranchChange(entrantId, playerId, newTeam) {
  const e = entrantStmts.get.get(entrantId);
  const p = stmts.getPlayer.get(playerId);
  if (!e || !p) return { error: "対象が見つかりません" };
  const team = (newTeam != null ? newTeam : e.team) || "";
  const tx = sqlite.transaction(() => {
    // 所属履歴 (#298): 転校/クラブ変更として履歴を積む(上書きしない)。
    // team が変わるとき: 異なる現所属を今日付けで締め、同 team の現所属が無ければ追加。
    if (team && team !== (p.team || "")) {
      const today = new Date().toISOString().slice(0, 10);
      sqlite.prepare(`UPDATE affiliations SET end_date = ?
        WHERE player_id = ? AND COALESCE(end_date,'')='' AND team != ?`).run(today, playerId, team);
      const exists = sqlite.prepare(`SELECT 1 FROM affiliations
        WHERE player_id = ? AND team = ? AND COALESCE(end_date,'')='' LIMIT 1`).get(playerId, team);
      if (!exists) {
        sqlite.prepare(`INSERT INTO affiliations (id, player_id, team, kind, start_date) VALUES (?,?,?,?,?)`)
          .run(uid(), playerId, team, detectSchoolCategory(team) || "", today);
      }
    }
    updatePlayer(playerId, { team });    // 現所属キャッシュも更新
    entrantStmts.setPlayerLink.run(playerId, entrantId);
  });
  tx();
  return { ok: true, player_id: playerId, team };
}

// イベント内 entrant 統計 (admin UI 用)
function getEntrantStats(tournamentId) {
  const all = entrantStmts.listByTournament.all(tournamentId);
  const byEvent = {};
  all.forEach(e => {
    const ev = e.event || "(未分類)";
    if (!byEvent[ev]) byEvent[ev] = { total: 0, blocks: {}, linked: 0, doubles: 0, male: 0, female: 0 };
    byEvent[ev].total++;
    const b = e.block || "(未割当)";
    byEvent[ev].blocks[b] = (byEvent[ev].blocks[b] || 0) + 1;
    if (e.player_id) byEvent[ev].linked++;
    if (e.is_doubles) byEvent[ev].doubles++;
    // 男女別 (#257): 種目名に女子/男子があれば優先、無ければ entrant.gender
    const evg = /女子|レディース|女/.test(ev) ? "female" : (/男子|メンズ|男/.test(ev) ? "male" : null);
    const g = evg || (e.gender === "female" ? "female" : "male");
    byEvent[ev][g]++;
  });
  return byEvent;
}

function deleteEntrant(id) {
  // matches 側の entrant 参照をクリア。未消化(completed以外)の枠は非正規化された氏名/所属も消す:
  // 進出済み(2回戦以降)の枠には advanceWinnerInline が氏名を焼き込むため、FK だけ外すと削除後に
  // バッキングの無い「ゴースト名」が残り、表/観戦に出続ける(1回戦のみ操作するUIからは消せない)。
  // 確定済み(completed)の試合は対戦履歴として氏名を残し、entrant 参照(FK)だけ外す。
  const tx = sqlite.transaction(() => {
    sqlite.prepare(`UPDATE matches SET player1_entrant_id=NULL, player1_name='', player1_team='' WHERE player1_entrant_id=? AND status!='completed'`).run(id);
    sqlite.prepare(`UPDATE matches SET player2_entrant_id=NULL, player2_name='', player2_team='' WHERE player2_entrant_id=? AND status!='completed'`).run(id);
    sqlite.prepare(`UPDATE matches SET player1_entrant_id=NULL WHERE player1_entrant_id=? AND status='completed'`).run(id);
    sqlite.prepare(`UPDATE matches SET player2_entrant_id=NULL WHERE player2_entrant_id=? AND status='completed'`).run(id);
    sqlite.prepare(`UPDATE matches SET referee_entrant_id=NULL WHERE referee_entrant_id=?`).run(id);
    entrantStmts.delete.run(id);
  });
  tx();
}

function getEntrant(id) { return entrantStmts.get.get(id); }
function getEntrants(tournamentId, event) {
  return event
    ? entrantStmts.listByEvent.all(tournamentId, event)
    : entrantStmts.listByTournament.all(tournamentId);
}

// entrant → master player リンク (任意)
function linkEntrantToPlayer(entrantId, playerId, isPartner) {
  if (isPartner) entrantStmts.setPartnerPlayerLink.run(playerId || null, entrantId);
  else entrantStmts.setPlayerLink.run(playerId || null, entrantId);
  return entrantStmts.get.get(entrantId);
}

// ─── 抽選番号 (No.) 自動付与 ───────────────────────────
// 申込締切後、種目別に 1, 2, 3, ... を一括割当。
// シード(seed > 0)が設定されている entrant は seed 順を尊重し小さい番号を割当。
// opts: { event?: string, mode?: 'shuffle'|'submitted'|'surname', force?: boolean }
//   mode=shuffle (default): ランダム
//   mode=submitted        : 申込順
//   mode=surname          : 苗字50音順
//   force=true            : 既存の bracket_number も上書き (default: 既存維持して未割当のみ)
function autoAssignDrawNumbers(tournamentId, opts) {
  opts = opts || {};
  const mode = opts.mode || "shuffle";
  const force = !!opts.force;
  // 種目リスト
  let events;
  if (opts.event) {
    events = [opts.event];
  } else {
    const rows = sqlite.prepare(`
      SELECT DISTINCT event FROM entrants WHERE tournament_id = ? AND event != ''
    `).all(tournamentId);
    events = rows.map(r => r.event);
  }

  const summary = [];
  const updateNumberStmt = sqlite.prepare(`
    UPDATE entrants SET bracket_number = ?, updated_at = datetime('now','localtime')
    WHERE id = ?
  `);

  const txn = sqlite.transaction(() => {
    for (const ev of events) {
      // 抽選番号も承認済(confirmed)のみに付与 (Phase2: ブラケットと整合)。pending/却下は番号を振らない。
      const list = entrantStmts.listByEvent.all(tournamentId, ev)
        .filter(e => opts.include_all_status || (e.status || "confirmed") === "confirmed");
      if (!list.length) continue;

      // シード付き選手 (seed > 0) は予約番号 1〜N に配置 (seed昇順)
      const seeded = list.filter(e => e.seed > 0).sort((a, b) => a.seed - b.seed);
      const unseeded = list.filter(e => !(e.seed > 0));

      // unseeded を mode で並べ替え
      if (mode === "shuffle") {
        // Fisher-Yates
        for (let i = unseeded.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [unseeded[i], unseeded[j]] = [unseeded[j], unseeded[i]];
        }
      } else if (mode === "submitted") {
        unseeded.sort((a, b) => String(a.created_at || "").localeCompare(b.created_at || ""));
      } else if (mode === "surname") {
        unseeded.sort((a, b) => String(a.furigana || a.surname || "").localeCompare(b.furigana || b.surname || ""));
      }

      const all = [...seeded, ...unseeded];
      let assigned = 0;
      if (force) {
        // 全再割当: 1..N を順に
        let n = 0;
        for (const e of all) { n++; updateNumberStmt.run(n, e.id); assigned++; }
      } else {
        // 既存番号は維持し、未割当には「未使用の最小番号」を割当 (#190: 番号衝突を防止)
        const used = new Set(all.map(e => e.bracket_number).filter(x => x && x > 0));
        let next = 1;
        for (const e of all) {
          if (e.bracket_number && e.bracket_number > 0) continue; // 既存維持
          while (used.has(next)) next++;
          updateNumberStmt.run(next, e.id);
          used.add(next);
          assigned++;
        }
      }
      summary.push({ event: ev, total: all.length, assigned });
    }
  });
  txn();

  return { ok: true, events: summary };
}

// ─── 名簿 (Roster) データ生成 ─────────────────────────
// ニッタク杯形式の重複管理表用データを返す。
// 戻り値:
//   {
//     tournament: { id, name, date, venue },
//     events: [
//       { name, type:'single'|'double'|'team', count,
//         entrants: [{ no, name, team, partner_name, partner_team, doubles, status, dups }]
//       }, ...
//     ],
//     duplicates: [   // 同一選手が複数種目に出ているケース
//       { key, name, team, events: ['男子S','男子D','混合D'] }
//     ]
//   }
function buildRosterData(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  const all = entrantStmts.listByTournament.all(tournamentId).filter(isConfirmedEntry);

  // 種目別にまとめる (entrants table の event 順に出現)
  const byEvent = new Map();
  for (const e of all) {
    const ev = e.event || "(種目未設定)";
    if (!byEvent.has(ev)) byEvent.set(ev, []);
    byEvent.get(ev).push(e);
  }

  // 重複検出キー (name + team)
  // 同じ key の entrant が 2つ以上の event に登場 → duplicate
  const dupMap = new Map(); // key -> { name, team, events: Set }
  const memberKey = (name, team) => `${(name || "").replace(/\s+/g, "")}::${(team || "").replace(/\s+/g, "")}`;

  for (const [ev, list] of byEvent.entries()) {
    for (const e of list) {
      const k1 = memberKey(e.name, e.team);
      if (k1) {
        if (!dupMap.has(k1)) dupMap.set(k1, { key: k1, name: e.name, team: e.team, events: new Set() });
        dupMap.get(k1).events.add(ev);
      }
      // ダブルスのパートナーも検出対象
      if (e.partner_name) {
        const k2 = memberKey(e.partner_name, e.partner_team);
        if (k2 && k2 !== k1) {
          if (!dupMap.has(k2)) dupMap.set(k2, { key: k2, name: e.partner_name, team: e.partner_team, events: new Set() });
          dupMap.get(k2).events.add(ev);
        }
      }
    }
  }
  const duplicates = [];
  for (const v of dupMap.values()) {
    if (v.events.size >= 2) {
      duplicates.push({ key: v.key, name: v.name, team: v.team, events: Array.from(v.events) });
    }
  }
  duplicates.sort((a, b) => b.events.length - a.events.length || a.name.localeCompare(b.name));

  // 各 entrant に「この選手は重複している?」フラグを付ける
  const dupKeySet = new Set(duplicates.map(d => d.key));
  const events = [];
  for (const [evName, list] of byEvent.entries()) {
    // bracket_number 順 → 0 は末尾
    const sorted = [...list].sort((a, b) => {
      const an = a.bracket_number > 0 ? a.bracket_number : 9999;
      const bn = b.bracket_number > 0 ? b.bracket_number : 9999;
      if (an !== bn) return an - bn;
      return String(a.furigana || a.surname || "").localeCompare(b.furigana || b.surname || "");
    });
    const hasDoubles = sorted.some(e => e.is_doubles);
    const type = hasDoubles ? "double" : "single";
    const entrants = sorted.map((e, i) => {
      const dups1 = dupKeySet.has(memberKey(e.name, e.team));
      const dups2 = e.partner_name ? dupKeySet.has(memberKey(e.partner_name, e.partner_team)) : false;
      return {
        id: e.id,
        no: e.bracket_number > 0 ? e.bracket_number : (i + 1),
        no_assigned: e.bracket_number > 0,
        name: e.name,
        team: e.team,
        partner_name: e.partner_name || "",
        partner_team: e.partner_team || "",
        is_doubles: !!e.is_doubles,
        status: e.status,
        seed: e.seed,
        gender: e.gender || "",
        furigana: e.furigana || "",
        partner_furigana: e.partner_furigana || "",
        region: e.region || "",
        dup_self: dups1,
        dup_partner: dups2,
      };
    });
    events.push({ name: evName, type, count: entrants.length, entrants });
  }

  return {
    tournament: {
      id: t.id, name: t.name, date: t.date, venue: t.venue,
      entry_deadline: t.entry_deadline,
    },
    events,
    duplicates,
  };
}

// 選手番号 (大会固有・左右別) を手動設定
function setEntrantBracketNumber(entrantId, number, side) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return null;
  const n = Math.max(0, Math.min(999, parseInt(number) || 0));
  const s = side === "L" || side === "R" ? side : (e.bracket_side || "");
  entrantStmts.setBracketNumber.run(n, s, entrantId);
  return entrantStmts.get.get(entrantId);
}

// 名前+所属から master player を検索 (リンク提案用)
function suggestPlayerForEntrant(name, team) {
  return findPlayerByName(name, team); // 厳密一致のみ
}

// マスタ player 作成して entrant にリンク
function createPlayerFromEntrant(entrantId, isPartner, opts) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return null;
  const name = isPartner ? e.partner_name : e.name;
  const team = isPartner ? e.partner_team : e.team;
  if (!name) return null;
  // 一括取込(opts.requireTeam)では所属一致必須＝同姓同名別所属を誤連携しない。手動連携は従来どおり(緩い)。
  let player = findPlayerByName(name, team, opts ? { requireTeam: !!opts.requireTeam, pool: opts.pool } : undefined);
  if (!player) {
    // 性別: 明記された種目はその性別。混合/不明は本人/相方の性別を使う(手動連携なので作成自体はする)。
    const _eg = _eventGender(e.event);
    const g = (_eg === "male" || _eg === "female") ? _eg
      : (isPartner ? (e.partner_gender || e.gender || "male") : (e.gender || "male"));
    player = createPlayer({
      name, team,
      gender: g, category: e.category,
      furigana: isPartner ? e.partner_furigana : e.furigana,
    });
  }
  linkEntrantToPlayer(entrantId, player.id, isPartner);
  return player;
}

// ═══════════════════════════════════════════════════════
// 進行管理 (Operations): トーナメント生成・台割・審判・進行
// ═══════════════════════════════════════════════════════

// 進行管理用プリペアドステートメント
const opStmts = {
  insertFullMatch: sqlite.prepare(`
    INSERT INTO matches (
      id, tournament_id, event, round, round_order, match_no, match_label,
      winner_id, loser_id, winner_name, loser_name, winner_team, loser_team,
      sets_json, winner_sets, loser_sets, played_at, note,
      status, table_no, referee_id, referee_name,
      player1_id, player2_id, player1_name, player2_name, player1_team, player2_team,
      next_match_id, next_slot, called_at, started_at, finished_at,
      bracket_pos, bracket_round,
      player1_entrant_id, player2_entrant_id
    ) VALUES (
      @id, @tournament_id, @event, @round, @round_order, @match_no, @match_label,
      @winner_id, @loser_id, @winner_name, @loser_name, @winner_team, @loser_team,
      @sets_json, @winner_sets, @loser_sets, @played_at, @note,
      @status, @table_no, @referee_id, @referee_name,
      @player1_id, @player2_id, @player1_name, @player2_name, @player1_team, @player2_team,
      @next_match_id, @next_slot, @called_at, @started_at, @finished_at,
      @bracket_pos, @bracket_round,
      @player1_entrant_id, @player2_entrant_id
    )
  `),
  setSlot1: sqlite.prepare(`
    UPDATE matches SET player1_id=?, player1_name=?, player1_team=?,
      status = CASE WHEN player2_name != '' AND ? != '' THEN 'pending' ELSE status END
      WHERE id = ?
  `),
  setSlot2: sqlite.prepare(`
    UPDATE matches SET player2_id=?, player2_name=?, player2_team=?,
      status = CASE WHEN player1_name != '' AND ? != '' THEN 'pending' ELSE status END
      WHERE id = ?
  `),
  setStatus: sqlite.prepare(`UPDATE matches SET status=? WHERE id=?`),
  setTable: sqlite.prepare(`
    UPDATE matches SET table_no=?, status='on_table', called_at=datetime('now','localtime'),
      court_revision = court_revision + 1, started_at=datetime('now','localtime'),
      call_count = COALESCE(call_count,0) + 1 WHERE id=?
  `),
  // 台から戻す(uncall)。割当審判と追加台もクリアする。残すと getPlayerRefereeLock が
  // pending のこの試合を理由にその選手を「審判担当中」と判定し、本人の対戦呼出を阻む(取り残し)。
  clearTable: sqlite.prepare(`UPDATE matches SET table_no=0, status='pending', referee_id=NULL, referee_name='', referee_source_id=NULL, referee_partner_id=NULL, referee_partner_name='', extra_tables='' WHERE id=?`),
  setCallCount: sqlite.prepare(`UPDATE matches SET call_count=? WHERE id=?`),
  bumpCallCount: sqlite.prepare(`UPDATE matches SET call_count = COALESCE(call_count,0) + 1 WHERE id=?`),
  resetCallCount: sqlite.prepare(`
    UPDATE matches SET call_count=0, call_count_p1=0, call_count_p2=0 WHERE id=?
  `),
  // 選手別 再コール
  bumpCallCountP1: sqlite.prepare(`
    UPDATE matches SET call_count_p1 = COALESCE(call_count_p1,0) + 1,
                       call_count = COALESCE(call_count,0) + 1 WHERE id=?
  `),
  bumpCallCountP2: sqlite.prepare(`
    UPDATE matches SET call_count_p2 = COALESCE(call_count_p2,0) + 1,
                       call_count = COALESCE(call_count,0) + 1 WHERE id=?
  `),
  setCallCountP1: sqlite.prepare(`UPDATE matches SET call_count_p1=? WHERE id=?`),
  setCallCountP2: sqlite.prepare(`UPDATE matches SET call_count_p2=? WHERE id=?`),
  setCourtReferees: sqlite.prepare(`UPDATE matches SET referee_id=?, referee_name=?, referee_partner_id=?,
    referee_partner_name=?, referee_source_id=? WHERE id=?`),
  setReferee: sqlite.prepare(`UPDATE matches SET referee_id=?, referee_name=? WHERE id=?`),
  setResult: sqlite.prepare(`
    UPDATE matches SET
      winner_id=@winner_id, loser_id=@loser_id,
      winner_name=@winner_name, loser_name=@loser_name,
      winner_team=@winner_team, loser_team=@loser_team,
      sets_json=@sets_json, winner_sets=@winner_sets, loser_sets=@loser_sets,
      status='completed',
      finished_at=datetime('now','localtime'),
      played_at=COALESCE(NULLIF(played_at,''), datetime('now','localtime'))
    WHERE id=@id
  `),
  getBracketMatches: sqlite.prepare(`
    SELECT * FROM matches WHERE tournament_id=? AND event=?
    ORDER BY bracket_round ASC, bracket_pos ASC, match_no ASC
  `),
  deleteEventMatches: sqlite.prepare(`DELETE FROM matches WHERE tournament_id=? AND event=?`),
  getOnTableMatches: sqlite.prepare(`
    SELECT * FROM matches WHERE tournament_id=? AND status='on_table'
    ORDER BY table_no ASC
  `),
  getPendingMatches: sqlite.prepare(`
    SELECT * FROM matches WHERE tournament_id=? AND status='pending'
    ORDER BY bracket_round ASC, bracket_pos ASC, match_no ASC
  `),
  getRecentFinished: sqlite.prepare(`
    SELECT * FROM matches WHERE tournament_id=? AND status='completed' AND finished_at != ''
    ORDER BY finished_at DESC LIMIT ?
  `),
};

// ── 標準ドローシート順(外/中シード)を生成 ──────────────────────
// 卓球/テニスの紙トーナメント表の標準配置。
//   外シード: 第1シード=最上端(slot0)、第2シード=最下端(slot size-1)。
//   中シード: 第3/4シード=各半分の中央側(山頭)。第5-8=各1/4の中央側…と外側から内側へ。
// 決勝[1,2]から各ラウンドで各対戦を2分割し、上位シードを外側の端へ寄せる(even/oddで向きを交互に=蛇行)。
//   例: bracketPositions(8) = [1,8,5,4,3,6,7,2]（隣接ペアが1回戦の対戦カード）。
// ※旧実装 [1,8,4,5,2,7,3,6] とは「物理位置(描画順)」のみ異なり、競技構造(同じ山・R1対戦カードの集合)は同一。
//   → 描画(両山)が紙どおり S1最上端/S2最下端/S3・4中央 になり、下流(進出・番号採番)は新配置に整合して再計算される。
function bracketPositions(size) {
  if (size <= 1) return [1];
  let arr = [1, 2];
  while (arr.length < size) {
    const next = [];
    const sum = arr.length * 2 + 1;   // このラウンドの上下ペア和(外側=上位・内側=下位)
    for (let i = 0; i < arr.length; i++) {
      if (i % 2 === 0) { next.push(arr[i]); next.push(sum - arr[i]); }
      else { next.push(sum - arr[i]); next.push(arr[i]); }   // 蛇行: 奇数位置は上下反転して外側に上位を残す
    }
    arr = next;
  }
  return arr;
}

// ── スーパーシード対応: 重み付きシード配置 ──────────────
// entries = シード強い順 [{p, w}]。w = 2^(entry_round-1) = そのシードが消費するリーフ数
// (= BYE段差)。登場ラウンドR の選手は (R-1) ラウンドぶん BYE で繰り上がり、R回戦から登場する。
// 標準シードで上下に振り分けつつ、各半分の「重み容量」を尊重する。区画を単独で専有できる
// スーパーシードは、実際のシード席(絶対位置)に本人を置き残りをBYE(null)にする →
// 既存の autoAdvanceByes が多段BYEを自動進行させ、R回戦の相手(反対側の予選サブブラケット
// 勝者)と当たる。
// シードの絶対物理位置(rankToSlot)は size全体で1回だけ計算して固定する(抽選ドロー側
// computeDrawLeavesと同一アルゴリズム)。以前は再帰の各段階で計算し直しており、深い階層
// (特にスーパーシードが絡む場合)で標準式とズレる不具合があった(2026-07-16解消。
// test/kushiro-seed-order.test.jsで往復一致性を固定)。
// ── 釧路式シード順(物理順): シード番号は紙の上から順に振る(2026-07-14ユーザー承認) ──
// 構造アンカー(標準ドローのシード席: rank1,2,{3,4},{5-8},…の席)をK人を覆う最小ティアまで取り、
// その席を「上から順(スロット昇順)」に rank 1..K へ割り当てる。
// 例 size32: K=4 → [0,15,16,31](第1=上端外・第2=上の山の中央・第3=下の山の中央・第4=最下端)、
//            K=8 → [0,7,8,15,16,23,24,31]。第1と第2が同じ山=準決勝で当たり得るのが釧路の正。
function kushiroSeedSlots(size, K) {
  const positions = bracketPositions(size);
  const posOfRank = {};
  positions.forEach((rank, i) => { posOfRank[rank] = i; });
  const slots = [];
  let tierEnd = 1;   // ティア境界: 1,2,4,8,16,...
  for (let rank = 1; rank <= size && slots.length < K; rank++) {
    slots.push(posOfRank[rank]);
    if (rank === tierEnd && slots.length < K) tierEnd = tierEnd === 1 ? 2 : tierEnd * 2;
  }
  // ティアを完結させる(途中で切ると物理順が不安定になるため、最後のティアは丸ごと含めて先頭K席を使う)
  while (slots.length < Math.min(size, tierEnd)) slots.push(posOfRank[slots.length + 1]);
  slots.sort((a, b) => a - b);
  return slots.slice(0, K);
}

function buildSeededLeaves(entries, size, opts2) {
  const kushiro = !!(opts2 && opts2.kushiroOrder);
  const leaves = new Array(size).fill(null);
  // シードの絶対物理位置(rankToSlot)を size全体で1回だけ計算し固定する(抽選ドロー側
  // computeDrawLeavesと同一アルゴリズム)。以前は再帰の各段階で(kushiroはkushiroSeedSlotsを、
  // 通常はentries配列インデックスのスネークを)計算し直しており、深い階層(特にスーパーシードが
  // 絡む場合)で常に上位区画へ寄る浅い蛇行が生まれ標準式とズレていた(実測: シードの過半数が
  // 不一致。TODO解消・2026-07-16)。kushiro=釧路物理順(2026-07-14ユーザー承認・第1と第2が
  // 同じ山) / 通常=for_mac.xls標準位置番号式(bracketPositionsの逆写像)。
  const seededEntries = entries.filter(e => (parseInt(e.p && e.p.seed) || 0) >= 1);
  const rankToSlot = {};
  if (kushiro) {
    const maxRank = seededEntries.reduce((mx, e) => Math.max(mx, parseInt(e.p.seed) || 0), 0);
    const kSlots = maxRank >= 1 ? kushiroSeedSlots(size, Math.min(maxRank, size)) : [];
    seededEntries.forEach(e => {
      const r = parseInt(e.p.seed) || 0;
      if (r >= 1 && r <= kSlots.length) rankToSlot[r] = kSlots[r - 1];
    });
  } else {
    const positions = bracketPositions(size);
    const posOfRank = {};
    positions.forEach((rank, i) => { posOfRank[rank] = i; });
    seededEntries.forEach(e => {
      const r = parseInt(e.p.seed) || 0;
      if (r >= 1 && posOfRank[r] != null) rankToSlot[r] = posOfRank[r];
    });
  }
  function place(ents, lo, span) {
    if (span === 1) { if (ents[0]) leaves[lo] = ents[0].p; return; }
    if (!ents.length) return;
    if (ents.length === 1 && ents[0].w >= span) {
      // 単独=区画専有(残りBYE)。本人は「区画の先頭」ではなく rankToSlot が指す実際の絶対位置
      // (=標準シード席そのもの)に置く(区画の先頭固定だと外/中シードの席がlo以外のケースで
      // ズレていた)。
      const r0 = parseInt(ents[0].p && ents[0].p.seed) || 0;
      const targetSlot = (r0 >= 1 && rankToSlot[r0] != null) ? rankToSlot[r0] : lo;
      leaves[targetSlot] = ents[0].p;
      return;
    }
    const half = span / 2;
    const top = [], bot = []; let wt = 0, wb = 0;
    // 絶対物理位置(rankToSlot、size全体で1回だけ計算済み)がこの区画の上半分/下半分の
    // どちらかで判定する(spanごとの再計算をやめ、常に同じ位置基準を使う=標準式と完全一致)。
    ents.forEach((e) => {
      let side;
      const r = parseInt(e.p && e.p.seed) || 0;
      const slot = (r >= 1) ? rankToSlot[r] : null;
      if (slot != null) side = (slot - lo) < half ? 0 : 1;
      else side = (wt + e.w <= half) ? 0 : 1;
      if (side === 0 && wt + e.w > half) side = 1;          // 容量ガード
      if (side === 1 && wb + e.w > half) side = (wt <= wb) ? 0 : 1;
      if (side === 0) { top.push(e); wt += e.w; } else { bot.push(e); wb += e.w; }
    });
    place(top, lo, half);
    place(bot, lo + half, half);
  }
  place(entries, 0, size);
  return leaves;
}

// ラウンド名生成 (卓球協会慣習)
// ・残り 2人  = 決勝
// ・残り 4人  = 準決勝
// ・残り 8人  = 準々決勝
// ・残り 16人 = ベスト16
// ・それより前 = N回戦 (1回戦から開始)
function roundNameForBracket(roundNumber, totalRounds) {
  const remaining = totalRounds - roundNumber + 1; // この round 開始時点で残ってる試合数
  if (remaining === 1) return "決勝";
  if (remaining === 2) return "準決勝";
  if (remaining === 3) return "準々決勝";
  if (remaining === 4) return "ベスト16";
  // ベスト32以前は「N回戦」表示
  return `${roundNumber}回戦`;
}

// 進行中と記録済みの試合を再生成・取込・削除から守る。空き枠の自動進出だけを除き、
// 同じ不戦扱いでも両者がいる試合の棄権は審判の記録として残す。
const _eventResultsStmt = sqlite.prepare(
  `SELECT COUNT(*) AS n FROM matches WHERE tournament_id=? AND event=?
     AND (status='on_table' OR (status='completed' AND (COALESCE(is_walkover,0)=0
       OR (TRIM(COALESCE(player1_name,'')) <> 'BYE' AND TRIM(COALESCE(player2_name,'')) <> 'BYE'))))`);
function eventResultCount(tournamentId, event) {
  if (!event) return 0;
  return (_eventResultsStmt.get(tournamentId, event) || {}).n || 0;
}
function _destructiveGuard(tournamentId, event, force, what) {
  const n = eventResultCount(tournamentId, event);
  if (n > 0 && !force) {
    return { error: "この種目には結果入力済みの試合が " + n + " 件あります。" + (what || "やり直し") +
      "すると消えてしまいます。本当に作り直す場合は「強制(force)」を指定してください。",
      needs_force: true, played_count: n };
  }
  return null;
}

// ── トーナメント生成 (entrants ベース) ──────────
// 標準配置(seed+entry_round)の結果ブラケットを「書込なし」で構築する純関数(プレビュー用)。
// generateBracket が txn 前に作る matchesByRound を受け、BYE自動進行(autoAdvanceByes 相当)を
// in-memory で再現し、exportBracket と同形式の {matches:[...]} を返す。DB/Elo/txn に一切触れない。
function _previewBracketStructure(matchesByRound, totalRounds, bracketSize, N, event, nameOf) {
  const idIndex = {};
  matchesByRound.flat().forEach(m => { idIndex[m.id] = m; });
  // 各 match の実効スロット名/所属を初期化(round1=配置から, 上位ラウンド=空)
  matchesByRound.forEach((rnd, r) => {
    rnd.forEach(m => {
      if (r === 0) {
        m._n1 = m.player1 ? nameOf(m.player1) : "BYE";
        m._n2 = m.player2 ? nameOf(m.player2) : "BYE";
        m._t1 = m.player1 ? (m.player1.team || "") : "";
        m._t2 = m.player2 ? (m.player2.team || "") : "";
      } else { m._n1 = ""; m._n2 = ""; m._t1 = ""; m._t2 = ""; }
      m._adv = false;
    });
  });
  // BYE自動進行を反復で写経: 片側だけ実選手(他方BYE)→上へ繰り上げ、両側BYE→BYEを上へ。
  // 両側とも実選手(=実試合)は勝者未定なので進めない(次スロットは空のまま=TBD)。
  for (let pass = 0; pass <= totalRounds + 1; pass++) {
    let changed = false;
    matchesByRound.forEach(rnd => {
      rnd.forEach(m => {
        if (m._adv) return;
        const a = (m._n1 || "").trim(), b = (m._n2 || "").trim();
        const aReal = a && a !== "BYE", bReal = b && b !== "BYE";
        let winName, winTeam;
        if (aReal && b === "BYE") { winName = m._n1; winTeam = m._t1; }
        else if (bReal && a === "BYE") { winName = m._n2; winTeam = m._t2; }
        else if (a === "BYE" && b === "BYE") { winName = "BYE"; winTeam = ""; }
        else return; // 両側実選手(未定) or スロット未充填 → まだ進めない
        m._adv = true;
        if (m.next_match_id != null && idIndex[m.next_match_id]) {
          const nm = idIndex[m.next_match_id];
          if (m.next_slot === 1) { nm._n1 = winName; nm._t1 = winTeam; }
          else { nm._n2 = winName; nm._t2 = winTeam; }
        }
        changed = true;
      });
    });
    if (!changed) break;
  }
  // exportBracket 同形にマップ(BYE/未充填スロットは空名=描画側で「ー」表示)
  const matches = [];
  matchesByRound.forEach((rnd, r) => {
    rnd.forEach(m => {
      const a = (m._n1 || "").trim(), b = (m._n2 || "").trim();
      const aReal = a && a !== "BYE", bReal = b && b !== "BYE";
      matches.push({
        id: m.id,
        bracket_round: r + 1,
        bracket_pos: m.bracket_pos,
        round: "",
        match_no: m.match_no,
        status: (aReal && bReal) ? "pending" : "waiting",
        player1_name: aReal ? m._n1 : "", player1_team: aReal ? m._t1 : "",
        player2_name: bReal ? m._n2 : "", player2_team: bReal ? m._t2 : "",
        // R1のみ entrant_id を載せる(統合エディタの氏名タップ→選手選択モーダルが枠を特定するため)
        player1_entrant_id: (r === 0 && m.player1 && m.player1.id) ? m.player1.id : null,
        player2_entrant_id: (r === 0 && m.player2 && m.player2.id) ? m.player2.id : null,
        result: null,
        // グラフベース描画(renderPaperBracket/buildSideLines)が罫線を辿るのに必要。
        // このプレビューは確定前の仮IDだが、matchesByRound内で既にnext_match_id/next_slotが
        // セットされている(上のBYE自動進行シミュレーションが読んでいるのと同じ値)。
        next_match_id: m.next_match_id != null ? m.next_match_id : null,
        next_slot: m.next_slot || 1,
        match_label: m.match_label || "",
      });
    });
  });
  return {
    preview: true, format: "tabletennis-bracket-v1", event: event || "",
    bracket_size: bracketSize, total_rounds: totalRounds,
    player_count: N, bye_count: bracketSize - N, matches,
  };
}

// トーナメント表に選手を「シード」として追加する(⑤)。既存の1回戦配置(対戦カード)はそのまま保ち、
// 追加選手を上(side=top)/下(bottom)に、登場回戦 R(BYE上がりで R回戦から登場)で合流させる。
// 仕組み: 現R1リーフを復元 → 追加選手の領域 2^(R-1) リーフ(本人+BYE) を端に足す → 2^k にパディング →
//         generateBracket({fixedLeaves}) で配置を凍結。既存の対戦の組み合わせは崩れない。
function addBracketSeed(tournamentId, event, opts) {
  opts = opts || {};
  if (!event) return { error: "event が必要です" };
  // 再構築するため結果入力済みガード(取込やり直し同様、通常はプレー前=素通り)
  const g = _destructiveGuard(tournamentId, event, opts.force, "トーナメント表に選手を追加");
  if (g) return g;
  const r1 = sqlite.prepare(
    "SELECT bracket_pos, player1_entrant_id p1, player2_entrant_id p2 FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1 ORDER BY bracket_pos"
  ).all(tournamentId, event);
  if (!r1.length) return { error: "この種目のトーナメント表がありません。先に生成してから追加してください。" };
  const byId = {};
  entrantStmts.listByEvent.all(tournamentId, event).forEach(e => { byId[e.id] = e; });
  const existing = [];   // 現R1リーフ(entrant or null=BYE)を順番どおりに復元(配置保持)。
  // 既存選手を「シードに繰り上げ」る場合(entrant_id が既に表に居る)は、その枠を外す(=元の相手は不戦勝で上がる)。
  const _exclude = opts.entrant_id || null;
  r1.forEach(m => {
    existing.push((_exclude && m.p1 === _exclude) ? null : (m.p1 ? (byId[m.p1] || null) : null));
    existing.push((_exclude && m.p2 === _exclude) ? null : (m.p2 ? (byId[m.p2] || null) : null));
  });
  // 登場回戦 R の領域 = 2^(R-1) リーフ(本人 + BYE)。R=1 は通常の1回戦エントリー。
  const R = Math.max(1, Math.min(10, parseInt(opts.entry_round) || 1));
  const region = Math.pow(2, R - 1);
  // サイズ超過は entrant 作成より前に検証(失敗時の孤児entrantを防ぐ)
  const size = Math.pow(2, Math.ceil(Math.log2(Math.max(2, existing.length + region))));
  if (size > 2048) return { error: "ブラケットが大きすぎます。登場回戦を下げてください。", bracket_size: size };
  // 追加選手(既存 entrant_id or 新規作成)
  let newE = opts.entrant_id ? byId[opts.entrant_id] : null;
  if (!newE) {
    const nm = (opts.name || "").trim();
    if (!nm) return { error: "追加する選手名(name)か entrant_id が必要です" };
    newE = createEntrant({ tournament_id: tournamentId, event, name: nm, team: opts.team || "", seed: parseInt(opts.seed) || 0, status: "confirmed" });
  }
  const seedRegion = [newE].concat(new Array(Math.max(0, region - 1)).fill(null));
  let leaves = (opts.side === "bottom") ? existing.concat(seedRegion) : seedRegion.concat(existing);
  while (leaves.length < size) leaves.push(null);   // BYE で 2^k に
  // fixedLeaves で配置を凍結して再構築(既存の組み合わせ保持・自動進行はしない=確認後に進行開始)
  const _r = generateBracket(tournamentId, event, { regenerate: true, force: true, fixedLeaves: leaves, no_auto_advance: true });
  if (_r && !_r.error && !opts._fromSheet) markSheetDirty(tournamentId, event);   // 旧経路の再構築=シートとズレる
  return _r;
}

// トーナメント表で既存の選手を「シードに繰り上げ」る(クリックした枠の選手を、登場回戦Rのシードとして
// 上/下に再配置)。pos/slot から対象 entrant を特定し addBracketSeed に委譲(元の枠は外れて相手はBYE上がり)。
function promoteToSeed(tournamentId, event, pos, slot, opts) {
  opts = opts || {};
  if (!event) return { error: "event が必要です" };
  const m = sqlite.prepare(
    "SELECT player1_entrant_id p1, player2_entrant_id p2 FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1 AND bracket_pos=?"
  ).get(tournamentId, event, parseInt(pos) || 0);
  if (!m) return { error: "対象の枠が見つかりません" };
  const entrantId = (parseInt(slot) === 2) ? m.p2 : m.p1;
  if (!entrantId) return { error: "その枠に選手が居ません(BYE)" };
  return addBracketSeed(tournamentId, event, {
    entrant_id: entrantId, side: opts.side, entry_round: opts.entry_round || 2, force: opts.force,
  });
}

// ── 紙どおりのシード(登場回戦)配置 ──────────────────────────────
// as_drawn の紙順を保ったまま、各 entrant の entry_round に従って「seed＋BYE区画(2^(R-1)枚)」を
// その位置に展開して再構築する。→ シードは1回戦なしで登場回戦に直接(BYE上がりで進出)、
// 巡目をまたぐスーパーシードも同様。紙の並びを崩さず、他者への巻き込みBYEも作らない。
function rebuildSeededBracket(tournamentId, event, opts) {
  opts = opts || {};
  if (!event) return { error: "event が必要です" };
  const g = _destructiveGuard(tournamentId, event, opts.force, "シード配置の再構築");
  if (g) return g;
  // 出場(entrant)を紙順(seed=取込時の登場番号)で安定整列。BYE は entrant ではないので対象外。
  // entrant_ids を渡すと、その人だけを並べる(取込: 表にいない申込者を入れない)。
  const only = opts.entrant_ids && new Set(opts.entrant_ids);
  const ents = entrantStmts.listByEvent.all(tournamentId, event)
    .filter(e => !e.is_bye && (!only || only.has(e.id)))
    .sort((a, b) => ((a.seed || 99999) - (b.seed || 99999)) || String(a.id).localeCompare(String(b.id)));
  if (ents.length < 2) return { error: "出場が2名未満です" };
  // 各出場の消費リーフ数 w=2^(R-1)(スーパーシードは大きい区画を専有)
  const items = ents.map(e => ({ e, w: Math.pow(2, Math.max(0, Math.min(7, (parseInt(e.entry_round) || 1) - 1))) }));
  const totalW = items.reduce((s, it) => s + it.w, 0);
  const maxW = items.reduce((m, it) => Math.max(m, it.w), 1);
  let size = Math.pow(2, Math.ceil(Math.log2(Math.max(2, totalW))));
  while (size / 2 < maxW) size *= 2;   // 最大区画が片側(size/2)に収まる大きさを確保
  if (size > 2048) return { error: "ブラケットが大きすぎます。登場回戦を下げてください。", bracket_size: size };
  const hasSS = items.some(it => it.w > 1);
  let leaves;
  if (!hasSS) {
    // スーパーシード無し=通常。紙順に詰める(左山=前半/右山=後半で元々ほぼ左右対称)。
    leaves = [];
    items.forEach(it => { leaves.push(it.e); for (let i = 1; i < it.w; i++) leaves.push(null); });
    while (leaves.length < size) leaves.push(null);
  } else {
    // スーパーシードあり=大区画が片側に寄って左右の人数が偏るのを防ぐ。左右の実人数が
    // 均等になるよう、区画ごと(順序は保つ)に人数の少ない側へ振り分ける(オーナー要望 2026-07-17)。
    const half = size / 2;
    const Lh = [], Rh = []; let lw = 0, rw = 0, lr = 0, rr = 0;
    items.forEach(it => {
      const canL = lw + it.w <= half, canR = rw + it.w <= half;
      const toL = (canL && canR) ? (lr <= rr) : canL;   // 両方可なら実人数の少ない側へ
      const arr = toL ? Lh : Rh;
      arr.push(it.e); for (let i = 1; i < it.w; i++) arr.push(null);
      if (toL) { lw += it.w; lr++; } else { rw += it.w; rr++; }
    });
    while (Lh.length < half) Lh.push(null);
    while (Rh.length < half) Rh.push(null);
    leaves = Lh.concat(Rh);
  }
  // no_auto_advance は付けない=BYE自動進行でシードが登場回戦の枠まで上がる(表示が紙どおりになる)。
  const _r = generateBracket(tournamentId, event, { regenerate: true, force: true, fixedLeaves: leaves, entrant_ids: opts.entrant_ids });
  if (_r && !_r.error && !opts._fromSheet) markSheetDirty(tournamentId, event);   // 旧経路の再構築=シートとズレる
  return _r;
}

// 1ペア(entrant)の登場回戦を設定し、紙順を保ったまま再構築する。
//  entryRound=1: 通常(1回戦から) / 2: シード(2回戦から) / 3以上: スーパーシード。
function setEntrantSeedRound(entrantId, entryRound, opts) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "エントリーが見つかりません" };
  const R = Math.max(1, Math.min(8, parseInt(entryRound) || 1));
  // 破壊ガードは entry_round を書き込む「前」に判定する(2026-07-17修正)。
  // 従来は先に UPDATE していたため、needs_force の確認をキャンセルしても値だけが残り、
  // 後日の別の再構築(他選手のシード指定等)で「やめたはずの登場回戦」が突然発火していた。
  const g = _destructiveGuard(e.tournament_id, e.event, opts && opts.force, "シード配置の再構築");
  if (g) return g;
  const prev = parseInt(e.entry_round) || 1;
  sqlite.prepare("UPDATE entrants SET entry_round=? WHERE id=?").run(R, entrantId);
  const r = rebuildSeededBracket(e.tournament_id, e.event, opts || {});
  // 再構築がガード以外の理由で失敗したら entry_round も元へ戻す(半端な状態を残さない)。
  if (r && r.error) sqlite.prepare("UPDATE entrants SET entry_round=? WHERE id=?").run(prev, entrantId);
  return r;
}

// ═══ 割当表正本(案B) P1: 正準化・逆算・ID非依存コンパレータ・導出 ═══════════
// 正典=scratchpad/20260717_案B実装計画v2.md。ここは「シート⇔木」の変換層のみ(API/UIはP3/P4)。

// シートの正準形: 全枠0..size-1を昇順で列挙し、空き枠は entrant_id=null / entry_round=1。
// 入力の順序・余分なキー・欠落枠に依存しない(同じ配置なら必ず同じJSON→同じハッシュ)。
function _canonSeats(size, seats) {
  const byPos = new Map();
  (seats || []).forEach(s => {
    if (!s) return;
    const pos = parseInt(s.pos);
    if (!Number.isInteger(pos) || pos < 0 || pos >= size) return;
    byPos.set(pos, {
      pos,
      entrant_id: s.entrant_id || null,
      entry_round: Math.max(1, Math.min(8, parseInt(s.entry_round) || 1)),
    });
  });
  const out = [];
  for (let p = 0; p < size; p++) out.push(byPos.get(p) || { pos: p, entrant_id: null, entry_round: 1 });
  return out;
}

function sheetHashOf(size, seats) {
  const canon = _canonSeats(size, seats);
  return crypto.createHash("sha256")
    .update(JSON.stringify({ size, seats: canon })).digest("hex");
}

// 現物の木からシートを逆算する(移行と往復一致テストの共通部品)。
// R1の枠占有(entrant_id)+entrants.entry_round のみを読む。R2以降・結果・match IDは見ない
// (進行中でもR1スロットは書き換わらないため、当日途中でも正しく逆算できる)。
function synthesizeSheetFromMatches(tournamentId, event) {
  const round1 = sqlite.prepare(
    `SELECT bracket_pos, player1_entrant_id, player2_entrant_id
     FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1
     ORDER BY bracket_pos`).all(tournamentId, event);
  if (!round1.length) return null;
  const size = round1.length * 2;
  const erOf = new Map();
  entrantStmts.listByEvent.all(tournamentId, event).forEach(e => {
    erOf.set(e.id, Math.max(1, parseInt(e.entry_round) || 1));
  });
  const seats = [];
  round1.forEach(m => {
    const p = m.bracket_pos || 0;
    if (m.player1_entrant_id) seats.push({ pos: 2 * p, entrant_id: m.player1_entrant_id, entry_round: erOf.get(m.player1_entrant_id) || 1 });
    if (m.player2_entrant_id) seats.push({ pos: 2 * p + 1, entrant_id: m.player2_entrant_id, entry_round: erOf.get(m.player2_entrant_id) || 1 });
  });
  return { size, seats: _canonSeats(size, seats) };
}

// ID非依存の構造コンパレータ(移行突合の正)。match ID・R2以降の勝ち上がり氏名・作成時刻に
// 依存せず、「R1の枠占有 + 配線トポロジ(回戦・位置へ写像) + 登場回戦」だけを正準化してハッシュする。
// ※既存 bracketRev は match ID と進行中の氏名を材料に含むため移行突合には使えない
//   (導出し直した木はIDが変わるので、同じ形でも常に不一致になる)。
function canonicalStructHash(tournamentId, event) {
  const ms = sqlite.prepare(
    `SELECT id, bracket_round, bracket_pos, player1_entrant_id, player2_entrant_id,
            next_match_id, next_slot
     FROM matches WHERE tournament_id=? AND event=?
     ORDER BY bracket_round, bracket_pos`).all(tournamentId, event);
  if (!ms.length) return "";
  const rpOf = new Map();   // match id → "回戦:位置"
  ms.forEach(m => rpOf.set(m.id, (m.bracket_round || 1) + ":" + (m.bracket_pos || 0)));
  const leaves = [];
  const wiring = [];
  ms.forEach(m => {
    if ((m.bracket_round || 1) === 1) {
      leaves.push([(m.bracket_pos || 0) * 2, m.player1_entrant_id || null]);
      leaves.push([(m.bracket_pos || 0) * 2 + 1, m.player2_entrant_id || null]);
    }
    wiring.push([rpOf.get(m.id),
      m.next_match_id ? (rpOf.get(m.next_match_id) || "?") + ":" + (m.next_slot || 1) : ""]);
  });
  const erOf = {};
  entrantStmts.listByEvent.all(tournamentId, event).forEach(e => {
    const er = parseInt(e.entry_round) || 1;
    if (er > 1) erOf[e.id] = er;   // 既定値1は載せない(正準形を小さく保つ)
  });
  return crypto.createHash("sha256")
    .update(JSON.stringify({ leaves, wiring, entry_rounds: erOf })).digest("hex");
}

// シート→木の導出(確定のコア)。既存 generateBracket({fixedLeaves}) を流用し、
// 枠番号どおりのリーフ配列(entrant or null=BYE)に変換して全再生成する。
// 自動進行はしない(従来どおり「進行開始」で明示発火)。結果入力済みは
// generateBracket 内の破壊ガード(needs_force)がそのまま効く。
function materializeSheet(tournamentId, event, sheet, opts) {
  opts = opts || {};
  const size = parseInt(sheet && sheet.size) || 0;
  if (size < 2 || (size & (size - 1)) !== 0) return { error: "枠数が不正です(2の累乗が必要): " + size };
  const canon = _canonSeats(size, sheet.seats);
  const seen = new Set();
  const leaves = new Array(size).fill(null);
  for (const s of canon) {
    if (!s.entrant_id) continue;
    if (seen.has(s.entrant_id)) return { error: "同じ出場が2つの枠に指定されています(枠" + (s.pos + 1) + ")" };
    seen.add(s.entrant_id);
    const ent = entrantStmts.get.get(s.entrant_id);
    if (!ent) return { error: "枠" + (s.pos + 1) + " の出場が見つかりません" };
    if (ent.tournament_id !== tournamentId || ent.event !== event) {
      return { error: "枠" + (s.pos + 1) + " の出場はこの種目のものではありません" };
    }
    leaves[s.pos] = ent;
  }
  if (seen.size < 2) return { error: "配置されている出場が2名未満です" };
  // 木を先に導出する。破壊ガード(結果入力済みでforce無し)で失敗しうるので、entrants(登場回戦・組番号)の
  // 書き換えは generateBracket が成功してから行う(失敗時に entrants を半端に書き換えない・2026-07-18修正)。
  const made = generateBracket(tournamentId, event, {
    regenerate: true, force: !!opts.force, fixedLeaves: leaves, no_auto_advance: true,
  });
  if (made && made.error) return made;
  // 確定の共通経路で「登場回戦」を entrants へ書き戻す(座席表の値を正とする)。
  //
  // ここで seed(組番号) には触らない。seed は「シード順位」であり、抽選(computeDrawLeaves)と
  // 標準配置(buildSeededLeaves)が「seed>=1 ならシード選手」として読む入力だからである。
  // 以前は番号一致保証のつもりで seed=枠番号(1..N) を全員に書いていたが、その結果
  // 「確定した種目は全員がシード扱いになり、抽選し直しても抽選種を変えても配置が変わらない」
  // (同所属の1回戦対戦も分離できず悪化する)という回帰を起こしていた。実測で確認済み。
  // 紙に出る通し番号は generateBracket 内の numberTxn が bracket_number へ採番しており
  // (BYEを除く左山1..k/右山k+1..N)、番号一致はそちらで既に成立している。
  const erUpd = sqlite.prepare("UPDATE entrants SET entry_round=? WHERE id=?");
  canon.forEach(s => { if (s.entrant_id) erUpd.run(s.entry_round, s.entrant_id); });
  return made;
}

// 配線が標準二分木(pos p の次戦=次回戦の floor(p/2)・slot=p%2+1)か判定する。
// シートからの導出は常に標準配線なので、非標準(過去のrelink自由配線の痕跡)の種目は
// シートで表現できない=移行時に legacy_review へ落とす。next が null(欠落)は非標準扱いしない
// (欠落は描画側が標準合成で補う系であり、relinkの痕跡ではない)。
function _isStandardWiring(tournamentId, event) {
  const ms = sqlite.prepare(
    `SELECT id, bracket_round, bracket_pos, next_match_id, next_slot
     FROM matches WHERE tournament_id=? AND event=?`).all(tournamentId, event);
  if (!ms.length) return true;
  const byRP = new Map();
  let maxRound = 1;
  ms.forEach(m => {
    const r = m.bracket_round || 1;
    byRP.set(r + ":" + (m.bracket_pos || 0), m.id);
    if (r > maxRound) maxRound = r;
  });
  for (const m of ms) {
    const r = m.bracket_round || 1;
    if (r >= maxRound || !m.next_match_id) continue;
    const pos = m.bracket_pos || 0;
    const expectId = byRP.get((r + 1) + ":" + Math.floor(pos / 2));
    const expectSlot = (pos % 2) + 1;
    if (m.next_match_id !== expectId || (m.next_slot || 1) !== expectSlot) return false;
  }
  return true;
}

// 移行(起動時1回・冪等): 準備中(scheduled)/進行中(ongoing)の大会について、matchesが存在し
// bracket_sheets 未作成の種目からシートを合成する。標準配線なら「第1版(移行)」として確定済みに、
// 非標準(relink痕跡)なら legacy_review に(勝手に木を書き換えない)。
// 終了済み大会は対象外=閲覧専用のまま(外部検証の要修正: 移行範囲の限定)。
// tournamentId を渡すとその大会だけを対象にする(案B 2-5)。決勝T生成など特定大会の後処理から
// 呼ぶ場合に全大会スキャン(過去大会累積で線形増)を避ける。未指定=起動時の全体移行。
function migrateBracketSheets(tournamentId) {
  const scope = tournamentId ? " AND m.tournament_id = @tid" : "";
  const sql = `
    SELECT DISTINCT m.tournament_id, m.event FROM matches m
    JOIN tournaments t ON t.id = m.tournament_id
    WHERE COALESCE(t.status,'scheduled') IN ('scheduled','ongoing')${scope}
      AND NOT EXISTS (SELECT 1 FROM bracket_sheets s
                      WHERE s.tournament_id = m.tournament_id AND s.event = m.event)
  `;
  const targets = tournamentId ? sqlite.prepare(sql).all({ tid: tournamentId }) : sqlite.prepare(sql).all();
  let confirmed = 0, review = 0;
  const ins = sqlite.prepare(`
    INSERT INTO bracket_sheets (id, tournament_id, event, rev_no, status, size, seats_json,
                                sheet_hash, tree_hash, reason, source, confirmed_at)
    VALUES (@id, @tournament_id, @event, @rev_no, @status, @size, @seats_json,
            @sheet_hash, @tree_hash, @reason, 'migration', @confirmed_at)`);
  for (const tg of targets) {
    const sheet = synthesizeSheetFromMatches(tg.tournament_id, tg.event);
    if (!sheet) continue;
    const std = _isStandardWiring(tg.tournament_id, tg.event);
    ins.run({
      id: crypto.randomUUID(),
      tournament_id: tg.tournament_id, event: tg.event,
      rev_no: std ? 1 : 0,
      status: std ? "confirmed" : "legacy_review",
      size: sheet.size,
      seats_json: JSON.stringify(sheet.seats),
      sheet_hash: sheetHashOf(sheet.size, sheet.seats),
      tree_hash: std ? canonicalStructHash(tg.tournament_id, tg.event) : "",
      reason: std ? "第1版(既存の表から移行)" : "旧方式の配線編集を含むため要確認",
      confirmed_at: std ? new Date().toISOString() : "",
    });
    if (std) confirmed++; else review++;
  }
  return { migrated: confirmed, legacy_review: review, scanned: targets.length };
}

// ── 割当表正本(案B) P3: シートの下書き・編集・確定・共存フック(DAL) ──────────

const sheetStmts = {
  latestConfirmed: sqlite.prepare(
    `SELECT * FROM bracket_sheets WHERE tournament_id=? AND event=? AND status='confirmed'
     ORDER BY rev_no DESC LIMIT 1`),
  draft: sqlite.prepare(
    `SELECT * FROM bracket_sheets WHERE tournament_id=? AND event=? AND status='draft'
     ORDER BY created_at DESC LIMIT 1`),
  byId: sqlite.prepare(`SELECT * FROM bracket_sheets WHERE id=?`),
  maxRev: sqlite.prepare(
    `SELECT COALESCE(MAX(rev_no),0) r FROM bracket_sheets WHERE tournament_id=? AND event=?`),
};

// 種目のシート状態(下書き・最新確定版・未配置)をまとめて返す。UI(座席表エディタ)の読み取り面。
function getSheetState(tournamentId, event) {
  const draft = sheetStmts.draft.get(tournamentId, event) || null;
  const confirmed = sheetStmts.latestConfirmed.get(tournamentId, event) || null;
  const legacy = sqlite.prepare(
    `SELECT * FROM bracket_sheets WHERE tournament_id=? AND event=? AND status='legacy_review' LIMIT 1`)
    .get(tournamentId, event) || null;
  const dirty = sqlite.prepare(
    `SELECT COUNT(*) c FROM bracket_sheets WHERE tournament_id=? AND event=? AND status='dirty'`)
    .get(tournamentId, event).c > 0;
  const parse = (row) => row ? { ...row, seats: JSON.parse(row.seats_json || "[]") } : null;
  // 出力履歴の最新(print_log)。「掲示中の紙が最新版か」の参考情報(掲示の実態は知らない=目視確認前提)。
  const lastPrint = sqlite.prepare(
    `SELECT sheet_rev, kind, created_at FROM print_log WHERE tournament_id=? AND event=?
     ORDER BY id DESC LIMIT 1`).get(tournamentId, event) || null;
  const active = draft || confirmed;
  // 未配置: この種目の出場のうち、アクティブなシートのどの枠にも居ない者
  const placed = new Set(active ? JSON.parse(active.seats_json || "[]").map(s => s.entrant_id).filter(Boolean) : []);
  const unplaced = entrantStmts.listByEvent.all(tournamentId, event)
    .filter(e => !e.is_bye && !placed.has(e.id))
    .map(e => ({ id: e.id, name: e.display_name || e.name, team: e.team || "", entry_round: parseInt(e.entry_round) || 1 }));
  const out = { draft: parse(draft), confirmed: parse(confirmed), legacy_review: parse(legacy), dirty, unplaced,
    last_print: lastPrint };
  // 確定前の差分(「確定するとこう変わる」): 下書きと最新確定版の両方があるときだけ。
  if (out.draft && out.confirmed) {
    try { out.diff = _sheetDiff({ size: out.confirmed.size, seats: out.confirmed.seats },
      { size: out.draft.size, seats: out.draft.seats }); } catch (e) {}
  }
  return out;
}

// 版間差分(A4差分掲示票用): 第fromRev版→第toRev版で誰がどう動いたか。
// 「大判は貼り直さず、変更のお知らせを横に貼る」という実際の掲示運用に紙で追随するための材料。
function getSheetDiffBetween(tournamentId, event, fromRev, toRev) {
  const rowOf = (rev) => sqlite.prepare(
    `SELECT * FROM bracket_sheets WHERE tournament_id=? AND event=? AND rev_no=?
     ORDER BY CASE status WHEN 'confirmed' THEN 0 ELSE 1 END LIMIT 1`).get(tournamentId, event, rev);
  const a = rowOf(fromRev), b = rowOf(toRev);
  if (!a || !b) return { error: "指定した版が見つかりません(第" + fromRev + "版→第" + toRev + "版)" };
  const sheetOf = (r) => ({ size: r.size, seats: JSON.parse(r.seats_json || "[]") });
  return {
    ok: true, event, from_rev: fromRev, to_rev: toRev,
    diff: _sheetDiff(sheetOf(a), sheetOf(b)),
    reason: b.reason || "", confirmed_at: b.confirmed_at || "", sheet_hash6: String(b.sheet_hash || "").slice(0, 6),
  };
}

// 出力履歴を記録する(kind: large_print/xlsx/match_cards等)。呼ぶのは管理画面の明示的な
// 印刷・出力操作のみ(公開GETでは記録しない=バナーの誤発火防止。外部検証の要修正)。
function recordPrintLog(tournamentId, event, kind) {
  const conf = sheetStmts.latestConfirmed.get(tournamentId, event);
  sqlite.prepare(`INSERT INTO print_log (tournament_id, event, sheet_rev, kind) VALUES (?, ?, ?, ?)`)
    .run(tournamentId, event, conf ? conf.rev_no : 0, String(kind || ""));
  return { ok: true, sheet_rev: conf ? conf.rev_no : 0 };
}

// 下書きを用意する(無ければ作る): 最新確定版→現物の表→空、の順で初期化。
function ensureDraftSheet(tournamentId, event, opts) {
  opts = opts || {};
  const cur = sheetStmts.draft.get(tournamentId, event);
  if (cur) return { ...cur, seats: JSON.parse(cur.seats_json || "[]") };
  let size, seats, source;
  const conf = sheetStmts.latestConfirmed.get(tournamentId, event);
  const synth = synthesizeSheetFromMatches(tournamentId, event);
  if (conf) { size = conf.size; seats = JSON.parse(conf.seats_json || "[]"); source = "confirmed"; }
  else if (synth) { size = synth.size; seats = synth.seats; source = "matches"; }
  else {
    // 表も確定版も無い: 出場者数から最小の2累乗で空シート(順序=紙順=bracket_number/seed昇順)
    const ents = entrantStmts.listByEvent.all(tournamentId, event).filter(e => !e.is_bye);
    if (ents.length < 2) return { error: "出場が2名未満です" };
    size = 2; while (size < ents.length) size *= 2;
    ents.sort((a, b) => ((a.bracket_number || a.seed || 99999) - (b.bracket_number || b.seed || 99999)) ||
      String(a.id).localeCompare(String(b.id)));
    seats = ents.map((e, i) => ({ pos: i, entrant_id: e.id, entry_round: parseInt(e.entry_round) || 1 }));
    source = "roster";
  }
  const canon = _canonSeats(size, seats);
  const row = {
    id: crypto.randomUUID(), tournament_id: tournamentId, event,
    rev_no: 0, status: "draft", size,
    seats_json: JSON.stringify(canon),
    sheet_hash: sheetHashOf(size, canon), tree_hash: "",
    reason: "", source,
  };
  sqlite.prepare(`INSERT INTO bracket_sheets (id, tournament_id, event, rev_no, status, size,
    seats_json, sheet_hash, tree_hash, reason, source)
    VALUES (@id, @tournament_id, @event, @rev_no, @status, @size, @seats_json, @sheet_hash, @tree_hash, @reason, @source)`)
    .run(row);
  return { ...row, seats: canon };
}

// 下書きへ編集操作を適用する(単一トランザクション・全席スナップショットundo・楽観ロック)。
// ops: [{op:'place', pos, entrant_id} | {op:'clear', pos} | {op:'swap', a, b} | {op:'set_entry_round', pos, entry_round} | {op:'set_size', size}]
// base_hash には編集開始時の sheet_hash を渡す(不一致=他端末が先に編集→409相当のconflict)。
// 組合せ表の枠移動や差し替えを保存する。編集前の表を識別する値と照合し、他の端末が先に保存した変更を保護する。
function applySheetOps(tournamentId, event, baseHash, ops, opts) {
  opts = opts || {};
  const draft = ensureDraftSheet(tournamentId, event);
  if (draft.error) return draft;
  if (baseHash && draft.sheet_hash !== baseHash) {
    return { error: "他の端末がこの下書きを先に変更しています。読み込み直してください。", conflict: true };
  }
  let size = draft.size;
  const byPos = new Map(_canonSeats(size, draft.seats).map(s => [s.pos, { ...s }]));
  const posOf = (eid) => { for (const [p, s] of byPos) if (s.entrant_id === eid) return p; return null; };
  const labels = [];
  const displaced = new Set();   // 大罫線化で区画から押し出された出場ID(=未配置に落ちる)
  for (const op of (ops || [])) {
    if (!op || !op.op) return { error: "不正な操作です" };
    if (op.op === "set_size") {
      const ns = parseInt(op.size);
      if (!ns || ns < 2 || (ns & (ns - 1)) !== 0) return { error: "枠数は2の累乗で指定してください" };
      const occupied = [...byPos.values()].filter(s => s.entrant_id && s.pos >= ns);
      if (occupied.length) return { error: "枠数を減らすには、枠" + ns + "以降の選手(" + occupied.length + "名)を先に外してください" };
      size = ns;
      for (let p = 0; p < size; p++) if (!byPos.has(p)) byPos.set(p, { pos: p, entrant_id: null, entry_round: 1 });
      for (const p of [...byPos.keys()]) if (p >= size) byPos.delete(p);
      labels.push("枠数を" + ns + "に変更");
      continue;
    }
    const pos = parseInt(op.pos);
    if (op.op !== "swap" && (!Number.isInteger(pos) || pos < 0 || pos >= size)) return { error: "枠番号が不正です: " + op.pos };
    if (op.op === "place") {
      const ent = entrantStmts.get.get(op.entrant_id);
      if (!ent || ent.tournament_id !== tournamentId || ent.event !== event) return { error: "この種目の出場ではありません" };
      const old = posOf(op.entrant_id);
      if (old != null) byPos.get(old).entrant_id = null;                 // 旧枠は空く(重複配置は構造的に不可能)
      byPos.get(pos).entrant_id = op.entrant_id;
      byPos.get(pos).entry_round = Math.max(1, parseInt(ent.entry_round) || 1);
      labels.push("枠" + (pos + 1) + "に" + (ent.display_name || ent.name) + "を配置");
    } else if (op.op === "clear") {
      byPos.get(pos).entrant_id = null; byPos.get(pos).entry_round = 1;
      labels.push("枠" + (pos + 1) + "を空きに");
    } else if (op.op === "swap") {
      const a = parseInt(op.a), b = parseInt(op.b);
      if (![a, b].every(x => Number.isInteger(x) && x >= 0 && x < size)) return { error: "入替の枠番号が不正です" };
      const sa = byPos.get(a), sb = byPos.get(b);
      [sa.entrant_id, sb.entrant_id] = [sb.entrant_id, sa.entrant_id];
      [sa.entry_round, sb.entry_round] = [sb.entry_round, sa.entry_round];
      labels.push("枠" + (a + 1) + "と枠" + (b + 1) + "を入替");
    } else if (op.op === "set_entry_round") {
      const er = Math.max(1, Math.min(8, parseInt(op.entry_round) || 1));
      byPos.get(pos).entry_round = er;
      // 自動で大罫線(オーナー承認 2026-07-18): 登場回戦R>1 の選手は 2^(R-1) 枠の区画を専有する。
      // 本人の枠を含む「整列した2^(R-1)枠の区画」の残りをBYE(空き)にして、「線を引っ張ってシードに
      // 上げた」紙の大罫線を作る。materializeSheet(fixedLeaves)は空き枠=BYEとして凍結し、既存の
      // autoAdvanceByes が多段BYEを自動進行させ、本人がR回戦から登場する(buildSeededLeavesと同じ構造)。
      // 押し出された選手は席を失う=未配置(displaced)に落ちる(消えない・トレイに現れる)。
      if (er > 1) {
        const w = Math.pow(2, er - 1);
        const blockStart = Math.floor(pos / w) * w;
        let cleared = 0;
        for (let q = blockStart; q < blockStart + w && q < size; q++) {
          if (q === pos) continue;
          const s = byPos.get(q);
          if (!s) continue;
          if (s.entrant_id) { displaced.add(s.entrant_id); s.entrant_id = null; cleared++; }
          s.entry_round = 1;
        }
        labels.push("枠" + (pos + 1) + "を" + er + "回戦からのシード(大罫線)に" + (cleared ? "・区画の" + cleared + "名を未配置へ" : ""));
      } else {
        labels.push("枠" + (pos + 1) + "の登場回戦を1(通常)に戻す");
      }
    } else return { error: "未知の操作: " + op.op };
  }
  const displacedNames = [...displaced].map(id => {
    const e = entrantStmts.get.get(id); return e ? (e.display_name || e.name) : null;
  }).filter(Boolean);
  const canon = _canonSeats(size, [...byPos.values()]);
  const hash = sheetHashOf(size, canon);
  const tx = sqlite.transaction(() => {
    sqlite.prepare(`INSERT INTO sheet_log (sheet_id, op_label, before_seats_json)
      VALUES (?, ?, ?)`).run(draft.id, labels.join(" / ").slice(0, 200), draft.seats_json);
    sqlite.prepare(`UPDATE bracket_sheets SET size=?, seats_json=?, sheet_hash=? WHERE id=?`)
      .run(size, JSON.stringify(canon), hash, draft.id);
  });
  tx();
  return { ok: true, sheet: { ...draft, size, seats: canon, sheet_hash: hash }, labels, displaced: displacedNames };
}

// 下書きの取り消し(直前の全席スナップショットを1枚戻す)。
function undoSheetOp(tournamentId, event) {
  const draft = sheetStmts.draft.get(tournamentId, event);
  if (!draft) return { error: "下書きがありません" };
  const last = sqlite.prepare(
    `SELECT * FROM sheet_log WHERE sheet_id=? ORDER BY id DESC LIMIT 1`).get(draft.id);
  if (!last) return { error: "取り消せる操作がありません" };
  const seats = JSON.parse(last.before_seats_json || "[]");
  const size = Math.max(draft.size, seats.length);
  const canon = _canonSeats(size, seats);
  const tx = sqlite.transaction(() => {
    sqlite.prepare(`UPDATE bracket_sheets SET size=?, seats_json=?, sheet_hash=? WHERE id=?`)
      .run(size, JSON.stringify(canon), sheetHashOf(size, canon), draft.id);
    sqlite.prepare(`DELETE FROM sheet_log WHERE id=?`).run(last.id);
  });
  tx();
  return { ok: true, undone: last.op_label };
}

// 確定: 下書き(または指定シート)を検査→導出→第N版として封印する。
// 進行中(ongoing)は「その種目に確定版が無い初回確定」のみ許可(予選リーグ→決勝Tの新種目を通すため。
// 実測: 決勝Tは srcEvent+" 決勝T" の別種目として生成される=generateLeaguePlayoff)。
function confirmSheet(tournamentId, event, opts) {
  opts = opts || {};
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const draft = sheetStmts.draft.get(tournamentId, event);
  if (!draft) return { error: "確定する下書きがありません" };
  const prev = sheetStmts.latestConfirmed.get(tournamentId, event);
  if (t.status === "ongoing" && prev) {
    return { error: "進行中の大会では、確定済みの組合せを作り直せません。棄権などの当日対応は結果処理で行ってください。", ongoing: true };
  }
  const sheet = { size: draft.size, seats: JSON.parse(draft.seats_json || "[]") };
  const made = materializeSheet(tournamentId, event, sheet, { force: !!opts.force });
  if (made && made.error) return made;
  const revNo = (sheetStmts.maxRev.get(tournamentId, event).r || 0) + 1;
  const now = new Date().toISOString();
  const tx = sqlite.transaction(() => {
    if (prev) sqlite.prepare(`UPDATE bracket_sheets SET status='superseded' WHERE id=?`).run(prev.id);
    sqlite.prepare(`UPDATE bracket_sheets SET status='superseded' WHERE tournament_id=? AND event=? AND status IN ('legacy_review','dirty')`)
      .run(tournamentId, event);   // 確定し直しで「旧配線の要確認」「旧経路編集のズレ」は解消(履歴行として残す)
    sqlite.prepare(`UPDATE bracket_sheets SET status='confirmed', rev_no=?, tree_hash=?,
      reason=?, confirmed_by=?, confirmed_at=? WHERE id=?`)
      .run(revNo, canonicalStructHash(tournamentId, event),
        String(opts.reason || ""), String(opts.by || ""), now, draft.id);
  });
  tx();
  return { ok: true, rev_no: revNo, sheet_hash: draft.sheet_hash, matches: made };
}

// シート間の人間可読な差分(所属併記=同定ミスを目で見抜けるように)。案B P6。
function _sheetDiff(before, after) {
  const label = (eid) => {
    const e = entrantStmts.get.get(eid);
    return e ? (e.display_name || e.name || "?") + (e.team ? "(" + e.team + ")" : "") : "?";
  };
  const posOf = (sheet) => {
    const m = new Map();
    if (sheet) _canonSeats(sheet.size, sheet.seats).forEach(s => { if (s.entrant_id) m.set(s.entrant_id, s.pos); });
    return m;
  };
  const A = posOf(before), B = posOf(after);
  const moves = [], added = [], removed = [];
  B.forEach((pos, eid) => {
    if (!A.has(eid)) added.push(label(eid) + " → 枠" + (pos + 1));
    else if (A.get(eid) !== pos) moves.push(label(eid) + ": 枠" + (A.get(eid) + 1) + " → 枠" + (pos + 1));
  });
  A.forEach((pos, eid) => { if (!B.has(eid)) removed.push(label(eid) + " (枠" + (pos + 1) + "から外れる=未配置へ)"); });
  return { moves, added, removed };
}

// 割当表(編集用)シートの取込(案B P6): 編集する面=機械が読む面。適用先は常に「下書き」で、
// 確定は座席表で人が行う(検収フロー)。選手同定は entrant_id 優先(安定キー)。ID空欄の行は
// 種目内で一意な氏名一致のみ解決し、同名複数・不明は具体的な確認リストにして取り込まない。
// rows: [{event, pos(1始まり), name, team, entrant_id, entry_round, rev}]
function importSheetRows(tournamentId, rows, opts) {
  opts = opts || {};
  const byEvent = {};
  (rows || []).forEach(r => {
    const ev = String(r.event || "").trim();
    if (ev) (byEvent[ev] = byEvent[ev] || []).push(r);
  });
  const events = Object.keys(byEvent);
  if (!events.length) return { error: "取込データに種目がありません" };
  const results = [];
  for (const event of events) {
    const evRows = byEvent[event];
    const ents = entrantStmts.listByEvent.all(tournamentId, event).filter(e => !e.is_bye);
    const byId = new Map(ents.map(e => [e.id, e]));
    const byName = new Map();
    ents.forEach(e => {
      const key = normalizeName(e.display_name || e.name || "");
      if (!key) return;
      byName.set(key, byName.has(key) ? "DUP" : e);
    });
    const problems = [];
    const seats = [];
    const seenPos = new Set(), seenEnt = new Set();
    let maxPos = 0;
    for (const r of evRows) {
      const pos1 = parseInt(r.pos);
      if (!Number.isInteger(pos1) || pos1 < 1) { problems.push("枠番号が不正: " + JSON.stringify(r.pos)); continue; }
      if (seenPos.has(pos1)) { problems.push("枠" + pos1 + " の行が重複しています"); continue; }
      seenPos.add(pos1);
      maxPos = Math.max(maxPos, pos1);
      const nm = String(r.name || "").trim();
      const eid = String(r.entrant_id || "").trim();
      let ent = null;
      if (eid) {
        ent = byId.get(eid) || null;
        if (!ent) { problems.push("枠" + pos1 + ": 選手IDがこの種目の名簿にありません(" + eid.slice(0, 8) + "…)"); continue; }
      } else if (nm) {
        const hit = byName.get(normalizeName(nm));
        if (hit === "DUP") { problems.push("枠" + pos1 + ": 「" + nm + "」は同名が複数いるため選手IDが必要です"); continue; }
        if (hit) ent = hit;
        else if (opts.create_missing) {
          // 取込テンプレ経由(オーナー要望 2026-07-18): 名簿に居ない選手はその場で出場登録する。
          // 番号一致保証のため組番号(seed)=枠番号で作成(preview中は作らず「新規」として差分に載せる)。
          if (opts.preview) {
            ent = { id: "__new__" + pos1, display_name: nm, name: nm, _new: true };
          } else {
            ent = createEntrant({ tournament_id: tournamentId, event,
              name: nm, furigana: String(r.furigana || "").trim(), team: String(r.team || "").trim(),
              partner_name: String(r.partner_name || "").trim() || undefined,
              partner_furigana: String(r.partner_furigana || "").trim(),
              partner_team: String(r.partner_team || "").trim(),
              // seed(シード順位)は入れない。枠の位置は seats_json が持ち、紙の通し番号は
              // 確定時に bracket_number へ採番される。ここで seed に枠番号を入れると
              // 「取込で作った選手が全員シード扱い」になり、その種目の抽選が機能しなくなる。
              region: String(r.region || "").trim(), seed: 0, status: "confirmed" });
            byId.set(ent.id, ent);
          }
        } else {
          problems.push("枠" + pos1 + ": 「" + nm + "」が名簿に見つかりません(先に申込管理で登録)"); continue;
        }
      }
      if (ent) {
        if (seenEnt.has(ent.id)) { problems.push("「" + (ent.display_name || ent.name) + "」が複数の枠に指定されています"); continue; }
        seenEnt.add(ent.id);
        seats.push({ pos: pos1 - 1, entrant_id: ent.id, _new: !!ent._new, _nm: ent.display_name || ent.name,
          entry_round: Math.max(1, Math.min(8, parseInt(r.entry_round) || 1)) });
      }
    }
    if (problems.length) {
      results.push({ event, error: "取込できません: " + problems.slice(0, 6).join(" / ") + (problems.length > 6 ? " ほか" + (problems.length - 6) + "件" : ""), problems });
      continue;
    }
    if (seats.length < 2) { results.push({ event, error: "配置が2名未満です" }); continue; }
    let size = 2; while (size < maxPos) size *= 2;
    // stale警告: Excelの版列と現在の確定版を突合(古いファイルの黙った上書きを防ぐ)
    const conf = sheetStmts.latestConfirmed.get(tournamentId, event);
    const revIn = parseInt((evRows.find(x => parseInt(x.rev)) || {}).rev) || 0;
    const warnings = [];
    if (conf && revIn && revIn < conf.rev_no) {
      warnings.push("このExcelは第" + revIn + "版から作られています(現在は第" + conf.rev_no + "版)。下の差分をよく確認してください");
    }
    const st = getSheetState(tournamentId, event);
    const base = st.draft || st.confirmed;
    const diff = _sheetDiff(base ? { size: base.size, seats: base.seats } : null, { size, seats });
    const newPlayers = seats.filter(s => s._new).map(s => "枠" + (s.pos + 1) + ": " + s._nm + "(新規に出場登録されます)");
    if (opts.preview) { results.push({ event, preview: true, placed: seats.length, size, warnings, diff, new_players: newPlayers }); continue; }
    const draft = ensureDraftSheet(tournamentId, event);
    if (draft.error) { results.push({ event, error: draft.error }); continue; }
    const canon = _canonSeats(size, seats);
    const tx = sqlite.transaction(() => {
      sqlite.prepare(`INSERT INTO sheet_log (sheet_id, op_label, before_seats_json) VALUES (?, ?, ?)`)
        .run(draft.id, "Excel割当表を取込", JSON.stringify(draft.seats));
      sqlite.prepare(`UPDATE bracket_sheets SET size=?, seats_json=?, sheet_hash=?, source='excel' WHERE id=?`)
        .run(size, JSON.stringify(canon), sheetHashOf(size, canon), draft.id);
      // 番号一致保証の 組番号(seed)=枠番号 同期は「確定時」(materializeSheet)に一本化した(2026-07-18)。
      // 下書き段階でentrants.seedをグローバルに書き換えると、確定しないまま放置した時に組番号だけ
      // 動くリークになるため。create_missingの新規出場は作成時にseed=枠番号で作る(下記)ので取込直後の
      // 表示も番号一致する。既存出場のseedは確定を通した瞬間に枠番号へ揃う。
    });
    tx();
    results.push({ event, success: true, placed: seats.length, size, warnings, diff, new_players: newPlayers, to_draft: true });
  }
  return { ok: results.every(r => r.success || r.preview), results, sheet_flow: true };
}

// 下書きシートから「確定するとこうなる」表を書込なしで導出する(統合エディタの表示用)。
// generateBracket の preview 経路(txn直前return=DB/Elo副作用ゼロ)+fixedLeaves を流用。
// 下書きが無ければ最新確定版から(=現物と同形)。返り値は exportBracket 同形の {matches:[…]}。
function previewSheetBracket(tournamentId, event) {
  const st = getSheetState(tournamentId, event);
  const sheet = st.draft || st.confirmed;
  if (!sheet) return { error: "割当表がありません(先に下書きを作成してください)" };
  const size = sheet.size;
  const canon = _canonSeats(size, sheet.seats);
  const leaves = new Array(size).fill(null);
  for (const s of canon) {
    if (!s.entrant_id) continue;
    const ent = entrantStmts.get.get(s.entrant_id);
    if (ent) leaves[s.pos] = ent;
  }
  if (leaves.filter(Boolean).length < 2) return { error: "配置が2名未満です" };
  const r = generateBracket(tournamentId, event, {
    regenerate: true, force: true, preview: true, fixedLeaves: leaves,
  });
  if (r && r.error) return r;
  return { ...r, sheet_status: st.draft ? "draft" : "confirmed",
    sheet_hash: sheet.sheet_hash, rev_no: st.confirmed ? st.confirmed.rev_no : 0 };
}

// 当日の変更(案B P7): 進行中(ongoing)でも許す限定的な組合せ修正。matches(木)と確定シートを
// 同一トランザクションで同時更新(write-through)し、必ず新版を採番して理由を記録する。
//  type:'swap'       = 2枠の入替(両方の1回戦試合が未開始のときだけ)
//  type:'substitute' = 枠の選手を未配置の出場(補欠)に差替(対象枠の試合が未開始のときだけ)
// 欠場は対象外=不戦勝の結果処理で扱う(表の構造・紙は変えない)。
function patchSheet(tournamentId, event, args) {
  args = args || {};
  const reason = String(args.reason || "").trim();
  if (!reason) return { error: "理由を選んでください(体調不良・無断欠席・遅刻・その他)" };
  const conf = sheetStmts.latestConfirmed.get(tournamentId, event);
  if (!conf) return { error: "確定済みの組合せがありません。確定前は座席表で直接編集してください。" };
  const size = conf.size;
  const seats = _canonSeats(size, JSON.parse(conf.seats_json || "[]"));
  const r1 = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1`).all(tournamentId, event);
  const matchOfLeaf = (pos) => r1.find(m => (m.bracket_pos || 0) === Math.floor(pos / 2));
  // 「未開始」= pending/waiting のみ。試合中・完了(不戦勝含む)は勝ち上がりが動いているため対象外。
  const notStarted = (m) => m && (m.status === "pending" || m.status === "waiting");
  const leafToRP = (pos) => ({ pos: Math.floor(pos / 2), slot: (pos % 2) + 1 });

  let apply = null, label = "";
  if (args.type === "swap") {
    const a = parseInt(args.a_pos), b = parseInt(args.b_pos);
    if (![a, b].every(x => Number.isInteger(x) && x >= 0 && x < size)) return { error: "枠番号が不正です" };
    if (a === b) return { error: "同じ枠です" };
    const ma = matchOfLeaf(a), mb = matchOfLeaf(b);
    if (!notStarted(ma) || !notStarted(mb)) {
      return { error: "試合が始まっている(または不戦勝が確定した)枠は当日入替できません。結果の修正で対応してください。" };
    }
    const sa = seats[a], sb = seats[b];
    if (!sa.entrant_id && !sb.entrant_id) return { error: "両方とも空き枠です" };
    apply = () => {
      const r = swapBracketSlots(tournamentId, event, leafToRP(a), leafToRP(b), { force: false });
      if (r && r.error) throw Object.assign(new Error("patch_abort"), { _result: r });
      [seats[a].entrant_id, seats[b].entrant_id] = [seats[b].entrant_id, seats[a].entrant_id];
      [seats[a].entry_round, seats[b].entry_round] = [seats[b].entry_round, seats[a].entry_round];
    };
    const nm = (s) => { const e = s.entrant_id && entrantStmts.get.get(s.entrant_id); return e ? (e.display_name || e.name) : "(空き)"; };
    label = "当日入替: 枠" + (a + 1) + " " + nm(sa) + " ⇄ 枠" + (b + 1) + " " + nm(sb);
  } else if (args.type === "substitute") {
    const pos = parseInt(args.pos);
    if (!Number.isInteger(pos) || pos < 0 || pos >= size) return { error: "枠番号が不正です" };
    const ent = entrantStmts.get.get(args.entrant_id);
    if (!ent || ent.tournament_id !== tournamentId || ent.event !== event) return { error: "この種目の出場ではありません" };
    if (seats.some(s => s.entrant_id === ent.id)) return { error: "その選手は既に別の枠にいます。入替(swap)を使ってください。" };
    const m = matchOfLeaf(pos);
    if (!notStarted(m)) return { error: "試合が始まっている枠は当日差替できません。" };
    apply = () => {
      const rp = leafToRP(pos);
      const r = setBracketSlot(tournamentId, event, rp.pos, rp.slot,
        { mode: "player", name: ent.display_name || ent.name, team: ent.team || "", entrant_id: ent.id, player_id: ent.player_id || null });
      if (r && r.error) throw Object.assign(new Error("patch_abort"), { _result: r });
      seats[pos].entrant_id = ent.id;
      // 登場回戦は「枠の属性」であって人の属性ではない。3回戦から始まる大罫線の枠に補欠を
      // 入れたら、その補欠も3回戦から登場する。ここで入ってくる人の entry_round を書くと、
      // 木は大罫線のままなのに正本(シート)だけ通常配置に戻り、次の版で大罫線が消えていた。
      // 枠の既存値をそのまま保つ(seats[pos].entry_round は触らない)。
      // 差し替わった本人の entrants.entry_round も枠に合わせておく(表示・再導出の整合)。
      sqlite.prepare("UPDATE entrants SET entry_round=? WHERE id=?")
        .run(Math.max(1, parseInt(seats[pos].entry_round) || 1), ent.id);
    };
    label = "当日差替: 枠" + (pos + 1) + " に " + (ent.display_name || ent.name) + " を配置";
  } else return { error: "未知の当日修正: " + args.type };

  const revNo = (sheetStmts.maxRev.get(tournamentId, event).r || 0) + 1;
  const now = new Date().toISOString();
  const tx = sqlite.transaction(() => {
    apply();   // matches 側(内部フックで旧confirmedはdirty化するが、直後に新版へ置き換える)
    sqlite.prepare(`UPDATE bracket_sheets SET status='superseded'
      WHERE tournament_id=? AND event=? AND status IN ('confirmed','dirty')`).run(tournamentId, event);
    const canon = _canonSeats(size, seats);
    // seed(シード順位)は書き換えない。理由は materializeSheet のコメントを参照
    // (書き換えると以後その種目の抽選が全員シード扱いになり機能しなくなる)。
    // 紙の通し番号は bracket_number 側で採番済み。
    sqlite.prepare(`INSERT INTO bracket_sheets (id, tournament_id, event, rev_no, status, size,
      seats_json, sheet_hash, tree_hash, reason, confirmed_by, source, confirmed_at)
      VALUES (?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, 'patch', ?)`)
      .run(crypto.randomUUID(), tournamentId, event, revNo, size,
        JSON.stringify(canon), sheetHashOf(size, canon), canonicalStructHash(tournamentId, event),
        reason + "｜" + label, String(args.by || ""), now);
  });
  try { tx(); }
  catch (e) {
    if (e && e._result) return e._result;
    throw e;
  }
  return { ok: true, rev_no: revNo, label,
    reprint: "組合せが第" + revNo + "版になりました。掲示中の紙の差し替え(再印刷)が必要です。" };
}

// 共存フック: 旧経路(木の直接編集API)が matches を書いたら、確定済みシートを dirty に落とす。
// dirty=「シートと現物の木が食い違っている(要再確定)」。版スタンプ印刷はP5で保留対象になる。
function markSheetDirty(tournamentId, event) {
  try {
    sqlite.prepare(`UPDATE bracket_sheets SET status='dirty'
      WHERE tournament_id=? AND event=? AND status='confirmed'`).run(tournamentId, event);
  } catch (e) {}
}

function generateBracket(tournamentId, event, options) {
  options = options || {};
  // 破壊的再生成ガード: 結果入力済みの試合がある種目を force 無しで再生成しない(当日の不可逆データ破壊防止)。
  if (options.regenerate) {
    const g = _destructiveGuard(tournamentId, event, options.force, "トーナメント表を再生成");
    if (g) return g;
  }
  // ① entrants から取得 (entrant_ids 指定時はそれ、なければ event 全件)
  let entrants;
  if (options.entrant_ids && options.entrant_ids.length) {
    const ids = new Set(options.entrant_ids);
    entrants = entrantStmts.listByTournament.all(tournamentId).filter(e => ids.has(e.id));
  } else if (event) {
    entrants = entrantStmts.listByEvent.all(tournamentId, event);
  } else {
    entrants = entrantStmts.listByTournament.all(tournamentId);
  }

  // ② レガシー互換: entrants が空の場合は tournament_players から自動移行
  // (preview では DB に entrant を作る副作用を避けるためスキップ)
  if (!entrants.length && event && !options.preview) {
    const legacyPlayers = stmts.getTournamentPlayers.all(tournamentId)
      .filter(p => !p.entry_event || p.entry_event === event || p.entry_event === "");
    if (options.player_ids) {
      const ids = new Set(options.player_ids);
      legacyPlayers.filter(p => ids.has(p.id)).forEach(p => {
        const e = createEntrant({
          tournament_id: tournamentId,
          event,
          seed: p.seed || 0,
          name: p.name,
          team: p.team,
          gender: p.gender,
          category: p.category,
          player_id: p.id,
        });
        entrants.push(e);
      });
    } else {
      legacyPlayers.forEach(p => {
        const e = createEntrant({
          tournament_id: tournamentId,
          event,
          seed: p.seed || 0,
          name: p.name,
          team: p.team,
          gender: p.gender,
          category: p.category,
          player_id: p.id,
        });
        entrants.push(e);
      });
    }
  }

  // 承認フロー実効化 (Phase2): entrant_ids で本部が明示選択した場合はその指定を尊重し、
  // それ以外(種目全件/全件)は「承認済(confirmed)のみ」を出場対象とし pending/却下を除外する。
  // 旧 tournament_players からの自動移行 entrant は status 未指定=既定 'confirmed' なので含まれる。
  const explicitIds = !!(options.entrant_ids && options.entrant_ids.length);
  if (!explicitIds && !options.include_all_status) {
    const before = entrants.length;
    entrants = entrants.filter(e => (e.status || "confirmed") === "confirmed");
    if (entrants.length < 2 && before >= 2) {
      return {
        error: "承認済みの出場選手が2人未満です。申込管理で承認(confirmed)してからブラケットを生成してください。",
        confirmed: entrants.length, total: before, needs_approval: true,
      };
    }
  }

  if (!entrants || entrants.length < 2) {
    return { error: "出場選手が2人未満です", count: entrants.length };
  }

  // シード順ソート（seed昇順 → 苗字ふりがな昇順）
  const sorted = [...entrants].sort((a, b) => {
    const sa = a.seed || 9999, sb = b.seed || 9999;
    if (sa !== sb) return sa - sb;
    return (a.furigana || a.surname || a.name).localeCompare(
      b.furigana || b.surname || b.name, "ja");
  });

  const N = sorted.length;
  // placement: "as_drawn" = 選手番号(通し番号)をそのまま位置に固定配置 (取込表通り)
  //            それ以外 = 標準シード配置 (1 vs N, 2 vs N-1 …)
  const asDrawn = options.placement === "as_drawn";
  // fixedLeaves: 抽選ドロー(drawSingleBracket)が確定したリーフ配列(各要素=entrant or null=BYE)を
  // そのまま round1 の並びに固定する。seed(=シードランク, 運営が指定した値)を一切上書きせずに
  // 任意配置を凍結できる(as_drawn のように seed を組番号へ転用しないので非破壊)。
  const fixed = (options.fixedLeaves && options.fixedLeaves.length) ? options.fixedLeaves : null;
  const seedOf = (p) => parseInt(p.seed) || 0;

  let bracketSize, totalRounds;
  // 相対スロット(0始まり)→選手 (as_drawn 用)
  const playerByDrawNo = {};
  const nameOf = (p) => p && (p.display_name || p.name || p.surname || "?");
  const conflicts = [];   // as_drawn の組番号衝突 (#9)
  if (asDrawn) {
    // #2: as_drawn は組番号で位置を確定する。番号未設定(seed<1)の選手は黙って配置から漏れ、
    //     その枠が幻のBYEになるため、ここで明示エラーにして取りこぼしを防ぐ。
    const seedless = sorted.filter(p => seedOf(p) < 1);
    if (seedless.length) {
      const names = seedless.map(nameOf).slice(0, 10).join("・");
      return {
        error: "取込どおりの配置(as_drawn)には全選手に1以上の組番号が必要です。番号未設定: " +
          names + (seedless.length > 10 ? " ほか" : ""),
        seedless: seedless.length,
      };
    }
    const blocks = [...new Set(sorted.map(p => (p.block || "").trim()).filter(Boolean))].sort();
    // 1サイド(L/R)分を配置するヘルパ: 各サイド内を最小番号で正規化して相対スロットへ
    const placeSide = (list, offset, sideSize, dest) => {
      const seeds = list.map(seedOf).filter(s => s >= 1);
      const minS = seeds.length ? Math.min(...seeds) : 1;
      list.forEach(p => {
        const r = seedOf(p) - minS;
        if (r >= 0 && r < sideSize) {
          if (dest[offset + r]) conflicts.push({ seed: seedOf(p), a: dest[offset + r], b: p });  // #9
          else dest[offset + r] = p;
        }
      });
    };
    // 各グループ(ブロック or 全体)の必要サイドサイズを算出
    const sideSpan = (list) => {
      const lefts = list.filter(p => p.bracket_side !== "R");
      const rights = list.filter(p => p.bracket_side === "R");
      const span = (arr) => {
        const s = arr.map(seedOf).filter(x => x >= 1);
        return s.length ? (Math.max(...s) - Math.min(...s) + 1) : 0;
      };
      return Math.max(1, span(lefts), span(rights));
    };

    if (blocks.length >= 2) {
      // 複数ブロック → 各ブロック=1セクション(クォーター)。ブロック内は左右二分。
      let maxSpan = 1;
      blocks.forEach(bk => { maxSpan = Math.max(maxSpan, sideSpan(sorted.filter(p => (p.block || "").trim() === bk))); });
      const sideSize = Math.pow(2, Math.ceil(Math.log2(Math.max(2, maxSpan))));
      const blockSize = sideSize * 2;
      const nBlocks = Math.pow(2, Math.ceil(Math.log2(blocks.length))); // 2,4,8 に丸め
      bracketSize = blockSize * nBlocks;
      blocks.forEach((bk, bi) => {
        const bp = sorted.filter(p => (p.block || "").trim() === bk);
        const off = bi * blockSize;
        placeSide(bp.filter(p => p.bracket_side !== "R"), off, sideSize, playerByDrawNo);
        placeSide(bp.filter(p => p.bracket_side === "R"), off + sideSize, sideSize, playerByDrawNo);
      });
    } else if (sorted.some(p => p.bracket_side === "L") && sorted.some(p => p.bracket_side === "R")) {
      // 単一の両側トーナメント: 左=上半分/右=下半分 (左右の人数差でも境界を取り違えない)
      const sideSize = Math.pow(2, Math.ceil(Math.log2(Math.max(2, sideSpan(sorted)))));
      bracketSize = sideSize * 2;
      placeSide(sorted.filter(p => p.bracket_side !== "R"), 0, sideSize, playerByDrawNo);
      placeSide(sorted.filter(p => p.bracket_side === "R"), sideSize, sideSize, playerByDrawNo);
    } else {
      // 片側 / サイド情報なし: 最小番号を0スロットに正規化した連続配置 (ブロックまたぎ対応)
      const seeds = sorted.map(seedOf).filter(s => s >= 1);
      const minSeed = seeds.length ? Math.min(...seeds) : 1;
      const maxSeed = seeds.length ? Math.max(...seeds) : N;
      bracketSize = Math.pow(2, Math.ceil(Math.log2(Math.max(2, maxSeed - minSeed + 1, N))));
      sorted.forEach(p => {
        const s = seedOf(p); if (s < 1) return;
        const r = s - minSeed;
        if (r >= 0 && r < bracketSize) {
          if (playerByDrawNo[r]) conflicts.push({ seed: s, a: playerByDrawNo[r], b: p });  // #9
          else playerByDrawNo[r] = p;
        }
      });
    }
    // #9: 組番号の重複は黙って上書き(=選手消失)せず、明示エラーで停止する。
    if (conflicts.length) {
      const c = conflicts[0];
      return {
        error: "取込どおりの配置(as_drawn)で組番号が重複しています: 番号" + c.seed +
          " に「" + nameOf(c.a) + "」と「" + nameOf(c.b) + "」。組番号を一意にしてから再生成してください。",
        conflicts: conflicts.length,
      };
    }
  } else if (fixed) {
    // 抽選ドローが渡したリーフ配列の長さがそのままブラケット枠数(2の累乗・要検証)。
    bracketSize = fixed.length;
  } else {
    bracketSize = Math.pow(2, Math.ceil(Math.log2(N)));
  }

  // ── スーパーシード(登場ラウンド): entrant.entry_round>1 は (entry_round-1) ラウンドBYE上がり ──
  // 標準配置(非as_drawn)のときのみ有効。各シードの重み = 2^(entry_round-1) を消費リーフ数として
  // 重み付きシード配置を行い、上位シードを予選免除でR回戦から登場させる。
  const entryRoundOf = (p) => Math.max(1, parseInt(p.entry_round) || 1);
  // シード順の分岐(v6): SS大会(open種目)=釧路物理順 / 通常=for_mac標準(スネーク)
  let genOpen = false;
  try {
    const _tg = getTournament(tournamentId);
    const _cfgG = typeof _tg.event_config === "string" ? JSON.parse(_tg.event_config || "[]") : (_tg.event_config || []);
    genOpen = !!_cfgG.find(c => c && c.name === event && c.open);
  } catch (e) { genOpen = false; }
  let superLeaves = null;
  if (!asDrawn && !fixed && sorted.some(p => entryRoundOf(p) > 1)) {
    const weighted = sorted.map(p => ({ p, w: Math.pow(2, entryRoundOf(p) - 1) }));
    const totalW = weighted.reduce((s, e) => s + e.w, 0);
    bracketSize = Math.pow(2, Math.ceil(Math.log2(Math.max(2, totalW))));
    const maxR = Math.max(...sorted.map(entryRoundOf));
    if (Math.pow(2, maxR - 1) > bracketSize / 2) {
      return {
        error: "登場ラウンドが大きすぎます(選手数に対しブラケットが不足)。登場ラウンドを下げるか選手を増やしてください。",
        max_entry_round: maxR, bracket_size: bracketSize,
      };
    }
    superLeaves = buildSeededLeaves(weighted, bracketSize, { kushiroOrder: genOpen });
  }

  // DoS/運用事故ガード: 巨大 seed(組番号)や登場ラウンドで bracketSize が爆発すると、
  // bracketPositions の倍々配列確保と round1 ループ(size/2 件の match生成+巨大トランザクション)で
  // イベントループ凍結~OOMクラッシュに至る。最大1024名(2048枠=11回戦)で頭打ちにし即時拒否する。
  const MAX_BRACKET_SIZE = 2048;
  if (!(bracketSize >= 2) || bracketSize > MAX_BRACKET_SIZE || !Number.isInteger(Math.log2(bracketSize))) {
    return {
      error: "ブラケットが大きすぎます(最大" + MAX_BRACKET_SIZE + "枠=約1024名)。組番号(seed)や登場ラウンドが過大でないか確認してください。",
      bracket_size: bracketSize,
    };
  }

  totalRounds = Math.log2(bracketSize);
  const positions = bracketPositions(bracketSize);

  // seed番号→選手 (標準配置用: ふりがな順の順位)
  const playerBySeed = {};
  sorted.forEach((p, i) => { playerBySeed[i + 1] = p; });

  // 既存試合の削除はトランザクション内(下の txn 冒頭)で行う。
  // 外で先に消すと、その後の挿入が throw した際に旧ブラケットだけ消えて
  // event が試合ゼロになる(復旧不能)ため、削除+挿入を1トランザクションに束ねる。

  // 全round/全matchを構築
  const matchesByRound = [];
  // round 1
  const round1 = [];
  for (let i = 0; i < bracketSize; i += 2) {
    let p1, p2;
    if (asDrawn) {
      // 相対スロット i が player1、i+1 が player2 (上→下の並びそのまま)
      p1 = playerByDrawNo[i] || null;
      p2 = playerByDrawNo[i + 1] || null;
    } else if (fixed) {
      // 抽選ドローのリーフ配列をそのまま round1 の物理スロットに固定
      p1 = fixed[i] || null;
      p2 = fixed[i + 1] || null;
    } else if (superLeaves) {
      // スーパーシード: 重み付き配置のリーフ列をそのまま使う(BYE区画で多段繰り上げ)
      p1 = superLeaves[i] || null;
      p2 = superLeaves[i + 1] || null;
    } else {
      p1 = playerBySeed[positions[i]] || null;
      p2 = playerBySeed[positions[i + 1]] || null;
    }
    round1.push({
      id: uid(),
      bracket_pos: i / 2,
      match_no: i / 2 + 1,
      player1: p1, // null = BYE
      player2: p2,
    });
  }
  matchesByRound.push(round1);

  // round 2..totalRounds (空の matches)
  for (let r = 2; r <= totalRounds; r++) {
    const numMatches = bracketSize / Math.pow(2, r);
    const rnd = [];
    for (let i = 0; i < numMatches; i++) {
      rnd.push({ id: uid(), bracket_pos: i, match_no: i + 1, player1: null, player2: null });
    }
    matchesByRound.push(rnd);
  }

  // next_match_id をリンク
  for (let r = 0; r < totalRounds - 1; r++) {
    matchesByRound[r].forEach((m, i) => {
      const next = matchesByRound[r + 1][Math.floor(i / 2)];
      m.next_match_id = next.id;
      m.next_slot = (i % 2) + 1;
    });
  }

  // ── 書込なしプレビュー: txn を実行せず in-memory 構造を exportBracket 同形で返す(副作用ゼロ) ──
  // 配置(matchesByRound)はここまで完全に in-memory。以後の txn/numberTxn/autoAdvanceByes は
  // 全て書込なので、ここで return すれば DB/Elo/トランザクションに一切触れない。
  if (options.preview) return _previewBracketStructure(matchesByRound, totalRounds, bracketSize, N, event, nameOf);

  // SQLite トランザクションで一括挿入 (小さい山=round1 から順に挿入)
  const txn = sqlite.transaction(() => {
    // 再生成時の削除も同一トランザクション内で(挿入失敗時に旧ブラケットごと巻き戻す)
    if (options.regenerate) {
      opStmts.deleteEventMatches.run(tournamentId, event);
    }
    matchesByRound.forEach((rnd, r) => {
      const roundName = roundNameForBracket(r + 1, totalRounds);
      const roundIdx = r + 1;  // 1=1回戦, 2=2回戦, ...
      rnd.forEach(m => {
        const isFirstRound = r === 0;
        // entrant の display_name (ダブルスは "山田 太郎 / 鈴木 一郎" / シングルは "山田 太郎")
        const p1Name = m.player1 ? m.player1.display_name : (isFirstRound ? "BYE" : "");
        const p2Name = m.player2 ? m.player2.display_name : (isFirstRound ? "BYE" : "");
        const bothReady = m.player1 && m.player2;
        // match_label: 「R-N」形式 (例: "1-1", "1-2", "2-1", ..., "決-1")
        const matchLabel = roundIdx + "-" + m.match_no;
        opStmts.insertFullMatch.run({
          id: m.id,
          tournament_id: tournamentId,
          event: event || "",
          round: roundName,
          round_order: getRoundOrder(roundName),
          match_no: m.match_no,
          match_label: matchLabel,
          winner_id: null, loser_id: null,
          winner_name: "", loser_name: "", winner_team: "", loser_team: "",
          sets_json: "[]", winner_sets: 0, loser_sets: 0,
          played_at: "", note: "",
          status: bothReady ? "pending" : "waiting",
          table_no: 0,
          referee_id: null, referee_name: "",
          // player_id は entrant.player_id (リンク先) を使う。リンクなしなら NULL
          player1_id: m.player1?.player_id || null,
          player2_id: m.player2?.player_id || null,
          player1_name: p1Name,
          player2_name: p2Name,
          player1_team: m.player1?.team || "",
          player2_team: m.player2?.team || "",
          // entrant 参照 (大会参加選手と完全分離)
          player1_entrant_id: m.player1?.id || null,
          player2_entrant_id: m.player2?.id || null,
          next_match_id: m.next_match_id || null,
          next_slot: m.next_slot || 1,
          called_at: "", started_at: "", finished_at: "",
          bracket_pos: m.bracket_pos,
          bracket_round: r + 1,
        });
      });
    });

    // round1 のBYE試合を自動完了 → 勝者を次へ進める。
    // ★no_auto_advance(抽選ドロー): 抽選直後は1回戦を「配置するだけ」で自動進行させない。
    //   不戦勝も pending のまま残し、運営が編集後に『進行開始(不戦勝確定)』で初めて進めるようにする
    //   (自動で全員2回戦に上がって編集できなくなる問題の修正)。
    matchesByRound[0].forEach(m => {
      if (options.no_auto_advance) return;
      if (!m.player1 || !m.player2) {
        const winner = m.player1 || m.player2;
        if (!winner) return;
        opStmts.setResult.run({
          id: m.id,
          winner_id: winner.player_id || null,
          loser_id: null,
          winner_name: winner.display_name,
          loser_name: "BYE",
          winner_team: winner.team || "",
          loser_team: "",
          sets_json: "[]",
          winner_sets: 0,
          loser_sets: 0,
        });
        // BYE(シード不戦勝)は戦績・参加記録に算入しない
        sqlite.prepare("UPDATE matches SET is_walkover=1 WHERE id=?").run(m.id);
        if (m.next_match_id) {
          advanceWinnerInline(m.next_match_id, m.next_slot,
            { id: winner.player_id || null, entrant_id: winner.id,
              name: winner.display_name, team: winner.team });
        }
      }
    });
  });
  txn();

  // 内部生成だけを識別する。既に取り込んだ紙の記録は再生成で消さない。
  if (!asDrawn) sqlite.prepare("INSERT OR IGNORE INTO draw_references(tid,event,hashes) VALUES(?,?,NULL)").run(tournamentId,event || "");
  else sqlite.prepare("DELETE FROM draw_references WHERE tid=? AND event=? AND hashes IS NULL").run(tournamentId,event || "");
  // ─── 選手番号 (大会固有) を割り当て ───
  // 紙のトーナメント表と同じ「BYEを除く通し番号」: 左山の上から 1,2,3,... と振り、
  // 右山へ続けて N まで(紙の 1〜38 / 39〜72 方式)。BYE枠は欠番にせず番号を消費しない。
  // 近接警告(computeBracketProximity)の番号定義とも一致する。
  const numberTxn = sqlite.transaction(() => {
    const halfSize = bracketSize / 2;
    let serial = 0;   // BYEを除く通し番号(非as_drawn)
    matchesByRound[0].forEach((m, i) => {
      // round1 における順序: bracket_pos = i (= 0, 1, 2, ...)
      const slot1 = i * 2;     // 0, 2, 4, ...
      const slot2 = i * 2 + 1; // 1, 3, 5, ...
      const isLeft1 = slot1 < halfSize;
      const isLeft2 = slot2 < halfSize;
      // as_drawn は取り込んだ通し番号(seed)と左右をそのまま維持(再生成2回目で潰さないため)。
      [[m.player1, slot1, isLeft1], [m.player2, slot2, isLeft2]].forEach(([p, slot, isLeft]) => {
        if (!p || !p.id) return;   // BYE=番号を振らない(欠番も作らない)
        const num = asDrawn ? (parseInt(p.seed) || (slot + 1)) : ++serial;
        const side = asDrawn ? (p.bracket_side || (isLeft ? "L" : "R")) : (isLeft ? "L" : "R");
        entrantStmts.setBracketNumber.run(num, side, p.id);
      });
    });
  });
  try { numberTxn(); } catch (e) { console.error("bracket_number assignment error:", e); }

  // 残ったシードBYEの取りこぼしを念のため解消 (通常はround1ループで処理済)。
  // no_auto_advance(抽選ドロー)では不戦勝も進めない=1回戦を編集可能な状態で据え置く。
  if (!options.no_auto_advance) autoAdvanceByes(tournamentId, event);

  return {
    success: true,
    tournament_id: tournamentId,
    event,
    bracket_size: bracketSize,
    total_rounds: totalRounds,
    total_matches: matchesByRound.flat().length,
    player_count: N,
    bye_count: bracketSize - N,
  };
}

// ════════════════════════════════════════════════════════════════════
// 抽選ドロー (シード固定 + 非シードのランダム抽選 + 同一所属/地区の分散)
//   for_mac.xls のマクロ(KUJI2/KUJI5/HAITI)の本質を個人戦向けに縮約した実装。
//   ① シードを標準シード位置(bracketPositions)に固定
//   ② 非シードを seedable RNG でシャッフルし、「同じ所属/地区が同じブロックで早く当たらない」
//      よう分散スコア最小の空き枠へ配置(同点はRNGで一様抽選)
//   ③ 確定したリーフ配列を generateBracket({fixedLeaves}) で凍結(seed=シードランクは非破壊)
// ════════════════════════════════════════════════════════════════════

// 所属名の正規化(表記ゆれ・類似チーム名の分散用)。KTTA規範: 名前が似た別チームも1回戦で離す。
//   ・全角英数→半角、空白除去(「北陽 高校」=「北陽高校」、「ＴＴＣ」=「TTC」)
//   ・末尾のチーム区分マーカーを保守的に除去(「ワンスターA」「ワンスターB」→「ワンスター」)。
//     ただし基部の直前が和字のときのみ(「ワンスターTTC」の末尾Cのような英字連結は誤除去しない)。
// 過剰統合(別チームを同一視)は「不要に離すだけ」で誤対戦は作らないため軽害。基部が短すぎる時は非除去。
function _normClub(s) {
  let t = String(s == null ? "" : s).trim();
  if (!t) return "";
  t = t.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)); // 全角英数→半角
  t = t.replace(/[\s　]+/g, "");                                                          // 空白除去
  // 末尾のチーム区分マーカーはA-Dの英字のみ除去(数字は「第2/クラブ1」等の別チームが多いため残す)。
  const a = t.replace(/[（(][A-D][)）]$/, "");                                            // 末尾 (A)/（B）
  if (a.length >= 2) t = a;
  const b = t.replace(/([^\x00-\x7F])[A-D](チーム|隊|組)?$/, "$1");                        // 和字+A の区分
  if (b.length >= 2) t = b;
  return t;
}
// 所属(クラブ)集合の重なり判定。シングルスは [team] の1要素、ダブルスは [team, partner_team] の
// 2要素。どれか1つでも共有すれば「同所属」とみなす(別クラブ混成ペアの片方一致も衝突)。
// 集合の要素は clubsOf で _normClub 済み=表記ゆれ/類似チーム名も一致扱いで分散対象になる。
function _clubsOverlap(xs, ys) { for (const x of xs) if (ys.indexOf(x) >= 0) return true; return false; }

// ════════════════════════════════════════════════════════════════════
// 名簿(エントリー表)Excel取込: 大会申込集計の「男女シングルス/男女ダブルス」シートから
// entrants を作る。パーサは純関数(行配列→正規化レコード+issues)でテスト可能に保つ。
// ════════════════════════════════════════════════════════════════════

// 支部名の正規化(取込プレビューで手修正可能な初期値)。
//   「支部」「市」「県」の接尾辞を除去(釧路市→釧路・札幌支部→札幌・秋田県→秋田)、
//   根室管内卓球連盟/根室管内→根室、根釧→釧根(表記ゆれ統一)、括弧/閉じ括弧の残骸を除去。
function normalizeShibuName(s) {
  let t = String(s == null ? "" : s).trim().replace(/[()（）]/g, "");
  if (!t) return "";
  if (/根室管内/.test(t)) return "根室";
  // 団体接尾(総合振興局・振興局・卓球連盟/協会・連盟/協会)を先に除去してから地名接尾を落とす。
  t = t.replace(/(総合振興局|振興局|卓球連盟|卓球協会|連盟|協会)$/, "");
  t = t.replace(/(支部|地区|市|県)$/, "");
  if (t === "根釧") return "釧根";
  return t;
}

// 区分(一般男子/高校女子/マスターズ男子/…)→ 性別・年代区分・年代ラベル。
// division は学種(小学生/中学生/高校生/大学生/一般)。年代カテゴリ(マスターズ/シニア/ジュニア等)は
// division=一般 のまま age_label に保持(種目名生成や絞込に使えるよう情報を落とさない)。
function _parseKubun(k) {
  const s = String(k || "").trim();
  const gender = /混合|ミックス|mix/i.test(s) ? "mixed" : /女/.test(s) ? "female" : "male";
  const division = /小学|小学生|ホープス|カブ|バンビ/.test(s) ? "小学生"
    : /中学|中学生|カデット/.test(s) ? "中学生"
    : /高校|高等学校/.test(s) ? "高校生"
    : /大学/.test(s) ? "大学生"
    : "一般";
  const ageLabel = /マスターズ/.test(s) ? "マスターズ" : /シニア/.test(s) ? "シニア"
    : /ジュニア/.test(s) ? "ジュニア" : "";
  return { gender, division, age_label: ageLabel, label: s };
}

// 名簿の行配列(ヘッダ込み)→ 正規化レコード + issues。純関数(DB非依存)。
//   singles: [申込チーム, No, 区分, 氏名, チーム名, 支部, 備考]
//   doubles: [申込チーム, No, 区分, 氏名1, 氏名2, チーム名1, チーム名2, 支部, 備考]
//     支部は「深川・札幌」の連記あり(・区切り=氏名1/氏名2に対応。1つなら両者共通)。
//   規則: 氏名空白の行はスキップ / 備考・申込チーム番号は不考慮 / チーム名と氏名を優先
//   (チーム名空欄のみ申込チーム名でフォールバック)。
// ── 名簿パーサ共通ヘルパ(精度強化) ────────────────────────────────
// 列見出し→列index(NFKC・空白除去で表記ゆれ吸収)。見つからなければ -1。
function _colIndex(head, labels) {
  const norm = (x) => { let t = String(x == null ? "" : x); try { t = t.normalize("NFKC"); } catch (_) {} return t.replace(/\s+/g, "").toLowerCase(); };
  const wants = labels.map(norm);
  for (let i = 0; i < head.length; i++) if (wants.includes(norm(head[i]))) return i;
  return -1;
}
// 合計/小計/ラベル/人数 等の「選手でない行」を氏名セルで判定(取込から除外)。純関数。
function _isNonPlayerName(name) {
  const s = String(name || "").trim();
  if (!s) return true;
  if (/^(選手|参加者|申込者|代表)?(氏名|名前|選手名)([（(][^)）]*[)）])?[12１２]?$/.test(s)) return true;   // 見出し変種(選手氏名/氏名(かな)/氏名1)
  if (/^(代表者|監督|コーチ|顧問|申込責任者|合計|小計|総計|総合計|計|人数|参加人数|参加者数|申込者数|申込数|備考|注意事項?|以上|欠席|棄権|未定|なし|No\.?|ＮＯ)$/i.test(s)) return true;
  if (/^\d+\s*(名|人|組|ペア|チーム|件)$/.test(s)) return true;                 // 「2名」「3組」
  if (/^[※*＊注]/.test(s)) return true;                                          // 注記
  return false;
}
// 氏名見出しの柔軟判定(選手氏名/参加者氏名/氏名(かな)等の変種も拾う。ふりがな列は除外)。
function _looksLikeNameHeader(c) {
  let t = String(c == null ? "" : c); try { t = t.normalize("NFKC"); } catch (_) {}
  t = t.replace(/\s+/g, "");
  if (!/(氏名|名前|選手名)/.test(t)) return false;
  if (/^(ふりがな|フリガナ|かな|よみ|読み|カナ|ローマ字)$/.test(t)) return false;   // 読み列は氏名でない
  return true;
}
// 氏名列を柔軟に検出。which=0:番号無し(シングルス)/1:氏名1/2:氏名2。無ければ -1。
function _nameColIndex(head, which) {
  for (let i = 0; i < head.length; i++) {
    let t = String(head[i] == null ? "" : head[i]); try { t = t.normalize("NFKC"); } catch (_) {}
    t = t.replace(/\s+/g, "");
    if (!_looksLikeNameHeader(t)) continue;
    const m = t.match(/([12１２])\s*$/);
    const n = m ? (/[2２]/.test(m[1]) ? 2 : 1) : 0;
    if ((which || 0) === n) return i;
  }
  return -1;
}
// 名簿ヘッダ行を探す(氏名系見出しを含む最初の行。先頭12行を走査。変種見出しも検出)。無ければ -1。
function _findHeaderRow(rows) {
  const lim = Math.min((rows || []).length, 12);
  for (let i = 0; i < lim; i++) if ((rows[i] || []).some(_looksLikeNameHeader)) return i;
  return -1;
}

// 名簿の行配列(ヘッダ込み)→ 正規化レコード + issues。純関数(DB非依存)。
//   singles: 見出し[氏名, チーム名, 支部, 区分, 申込チーム]をヘッダ行から検出(列順・列増減に非依存)。
//   doubles: 見出し[氏名1, 氏名2, チーム名1, チーム名2, 支部, 区分, 申込チーム]。
//     支部は「深川・札幌」の連記あり(・区切り=氏名1/氏名2に対応。1つなら両者共通)。
//   規則: 氏名空=スキップ / 合計・ラベル行はスキップ / 区分は上のセルから前方補完(結合セル対策)
//   / チーム名優先(空欄のみ申込チーム名でフォールバック)。ヘッダ未検出時のみ既定の固定列にフォールバック。
function parseRosterRows(sheets) {
  const singles = Array.isArray(sheets && sheets.singles) ? sheets.singles : [];
  const doubles = Array.isArray(sheets && sheets.doubles) ? sheets.doubles : [];
  const entries = [];
  const issues = [];
  const cell = (r, i) => (i >= 0 ? String((r && r[i]) == null ? "" : r[i]).trim() : "");
  let skipped = 0;

  // ── シングルス ──
  {
    const hdr = _findHeaderRow(singles);
    let cName, cTeam, cShibu, cKubun, cApply, dataStart;
    if (hdr >= 0) {
      const head = (singles[hdr] || []).map(v => String(v == null ? "" : v));
      cName = _colIndex(head, ["氏名", "名前", "選手名"]);
      if (cName < 0) cName = _nameColIndex(head, 0);   // 選手氏名/氏名(かな)等の変種
      cTeam = _colIndex(head, ["チーム名", "所属", "チーム", "所属団体"]);
      cShibu = _colIndex(head, ["支部", "支部名", "地区"]);
      cKubun = _colIndex(head, ["区分", "種別", "部門", "カテゴリ", "種目"]);
      cApply = _colIndex(head, ["申込チーム", "申込団体", "申込", "団体名"]);
      dataStart = hdr + 1;
    } else if (singles.length) {
      cName = 3; cTeam = 4; cShibu = 5; cKubun = 2; cApply = 0; dataStart = 0;
      issues.push({ sheet: "S", row: 1, level: "warn", msg: "シングルスのヘッダ行(氏名)が見つからないため既定の列順(氏名=4列目)で解釈します。列がずれていると全項目が誤って読まれます。必ずプレビューで氏名・所属を確認してください" });
    } else { dataStart = 0; }
    let lastKubun = "";
    for (let idx = dataStart; idx < singles.length; idx++) {
      const r = singles[idx];
      const name = cell(r, cName);
      if (!name) { if ((r || []).some(v => String(v || "").trim())) skipped++; continue; }
      if (_isNonPlayerName(name)) { skipped++; issues.push({ sheet: "S", row: idx + 1, level: "info", msg: "「" + name + "」は合計/ラベル行と判断しスキップしました" }); continue; }
      const team = cell(r, cTeam) || cell(r, cApply);
      const kubunCell = cell(r, cKubun);
      if (kubunCell) lastKubun = kubunCell;                          // 結合セル: 空欄は直前の区分を継承
      else if (lastKubun && cKubun >= 0) issues.push({ sheet: "S", row: idx + 1, level: "info", msg: name + ": 区分が空欄のため直前の「" + lastKubun + "」を継承(別区分なら区分列を確認)" });
      const kb = _parseKubun(kubunCell || lastKubun);
      const shibuRaw = cell(r, cShibu);
      const region = normalizeShibuName(shibuRaw);
      if (shibuRaw && region !== shibuRaw) issues.push({ sheet: "S", row: idx + 1, level: "info", msg: name + ": 支部「" + shibuRaw + "」→「" + region + "」に正規化" });
      if (!shibuRaw) issues.push({ sheet: "S", row: idx + 1, level: "warn", msg: name + "(" + team + "): 支部が空欄(DB照合で補完・無ければ保留)" });
      entries.push({ type: "singles", kubun: kb.label, gender: kb.gender, division: kb.division, age_label: kb.age_label,
        name, team, region, srcRow: idx + 1, sheet: "S" });
    }
  }

  // ── ダブルス ──
  {
    const hdr = _findHeaderRow(doubles);
    let cN1, cN2, cT1, cT2, cShibu, cKubun, cApply, dataStart;
    if (hdr >= 0) {
      const head = (doubles[hdr] || []).map(v => String(v == null ? "" : v));
      cN1 = _colIndex(head, ["氏名1", "名前1", "選手名1"]);
      if (cN1 < 0) cN1 = _nameColIndex(head, 1);
      cN2 = _colIndex(head, ["氏名2", "名前2", "選手名2"]);
      if (cN2 < 0) cN2 = _nameColIndex(head, 2);
      cT1 = _colIndex(head, ["チーム名1", "所属1", "チーム1"]);
      cT2 = _colIndex(head, ["チーム名2", "所属2", "チーム2"]);
      cShibu = _colIndex(head, ["支部", "支部名", "地区"]);
      cKubun = _colIndex(head, ["区分", "種別", "部門", "カテゴリ", "種目"]);
      cApply = _colIndex(head, ["申込チーム", "申込団体", "申込", "団体名"]);
      dataStart = hdr + 1;
      // 氏名1/2 が無い(単一氏名列)ヘッダは固定列にフォールバックせず、下の既定へ委ねる。
      if (cN1 < 0) { cN1 = 3; cN2 = 4; cT1 = 5; cT2 = 6; cShibu = 7; cKubun = 2; cApply = 0; }
    } else if (doubles.length) {
      cN1 = 3; cN2 = 4; cT1 = 5; cT2 = 6; cShibu = 7; cKubun = 2; cApply = 0; dataStart = 0;
      issues.push({ sheet: "D", row: 1, level: "warn", msg: "ダブルスのヘッダ行(氏名1)が見つからないため既定の列順で解釈します。列がずれていると全項目が誤って読まれます。必ずプレビューで確認してください" });
    } else { dataStart = 0; }
    let lastKubun = "";
    for (let idx = dataStart; idx < doubles.length; idx++) {
      const r = doubles[idx];
      const name1 = cell(r, cN1), name2 = cell(r, cN2);
      if (!name1 && !name2) { if ((r || []).some(v => String(v || "").trim())) skipped++; continue; }
      if (_isNonPlayerName(name1) && _isNonPlayerName(name2)) { skipped++; issues.push({ sheet: "D", row: idx + 1, level: "info", msg: "「" + (name1 || name2) + "」は合計/ラベル行と判断しスキップしました" }); continue; }
      if (!name1 || !name2) {
        issues.push({ sheet: "D", row: idx + 1, level: "warn", msg: "ペア不成立(氏名が片方だけ): " + (name1 || name2) + " — この行は取り込みません" });
        skipped++; continue;
      }
      const team1 = cell(r, cT1) || cell(r, cApply);
      const team2 = cell(r, cT2);
      if (!team2) issues.push({ sheet: "D", row: idx + 1, level: "warn", msg: name2 + ": パートナーのチーム名が空欄(プレビューで確認してください)" });
      const kubunCell = cell(r, cKubun);
      if (kubunCell) lastKubun = kubunCell;
      else if (lastKubun && cKubun >= 0) issues.push({ sheet: "D", row: idx + 1, level: "info", msg: name1 + "組: 区分が空欄のため直前の「" + lastKubun + "」を継承(別区分なら区分列を確認)" });
      const kb = _parseKubun(kubunCell || lastKubun);
      const shibuRaw = cell(r, cShibu);
      const sp = _shibuPair(shibuRaw);
      const region1 = sp.r1, region2 = sp.r2;
      if (sp.multi > 2) issues.push({ sheet: "D", row: idx + 1, level: "warn", msg: name1 + "組: 支部の連記が3つ以上「" + shibuRaw + "」(先頭2つを採用)" });
      else if (sp.multi === 2) issues.push({ sheet: "D", row: idx + 1, level: "info", msg: name1 + "組: 支部連記「" + shibuRaw + "」→ " + name1 + "=「" + region1 + "」/ " + name2 + "=「" + region2 + "」" });
      else if (shibuRaw && region1 !== shibuRaw) issues.push({ sheet: "D", row: idx + 1, level: "info", msg: name1 + "組: 支部「" + shibuRaw + "」→「" + region1 + "」に正規化" });
      if (!shibuRaw) issues.push({ sheet: "D", row: idx + 1, level: "warn", msg: name1 + "/" + name2 + "組: 支部が空欄(DB照合で補完・無ければ保留)" });
      entries.push({ type: "doubles", kubun: kb.label, gender: kb.gender, division: kb.division, age_label: kb.age_label,
        name: name1, team: team1, region: region1,
        partner_name: name2, partner_team: team2, partner_region: region2,
        srcRow: idx + 1, sheet: "D" });
    }
  }

  return { entries, issues, stats: { singles: entries.filter(e => e.type === "singles").length,
    doubles: entries.filter(e => e.type === "doubles").length, skipped } };
}


// ── エントリーリスト形式(タブ=種目)の直接取込 ──
// シート名がそのまま種目名(例「男子シングルス」「一般女子ダブルス」)。列はヘッダ行で判定:
//   シングルス: 氏名 / チーム名(所属) / 支部(無い場合あり=小規模大会) / 備考(不考慮)
//   ダブルス:   氏名1 / 氏名2 / チーム名1 / チーム名2 / 支部(連記あり)
// 種目シートの条件=「氏名(または氏名1)」と「チーム名(所属)」の両ヘッダを持つこと。
// ※「参加人数」シートはヘッダが氏名で始まるが「申込チーム」でありチーム名ヘッダが無い→対象外。
//   重複チェック/差し込み用等のユーティリティシートも名前で除外する。
// 支部の連記(氏名1・氏名2に対応)。位置保持: 「・札幌」(先頭空=氏名1側空)は r1='' のまま(DB補完に回す)。
// 区切りが無ければ単一値=両者共通。multi は非空要素の数(=2で連記・3以上で警告)。
function _shibuPair(raw) {
  const s = String(raw || "").trim();
  if (!/[・･、,，/／]/.test(s)) { const r = normalizeShibuName(s); return { r1: r, r2: r, multi: s ? 1 : 0 }; }
  const parts = s.split(/[・･、,，/／]/).map(x => x.trim());
  return { r1: normalizeShibuName(parts[0] || ""), r2: normalizeShibuName(parts[1] || ""), multi: parts.filter(Boolean).length };
}
function parseEntryListSheets(sheets) {
  const entries = [], issues = [];
  let skipped = 0;
  const usedSheets = [];
  const UTIL = /重複|差し込み|参加人数/;   // 明確なユーティリティシートのみ除外(「マスターズ」等の種目名を巻き込まない)
  (sheets || []).forEach(sh => {
    const name = String((sh && sh.name) || "").trim();
    const rows = Array.isArray(sh && sh.rows) ? sh.rows : [];
    if (!name || !rows.length) return;
    const isEventLike = /シングルス|ダブルス/.test(name);   // シート名が種目らしいか(黙殺を避けるため警告対象)
    if (UTIL.test(name)) {
      if (isEventLike) issues.push({ sheet: name, row: 1, level: "warn", msg: "シート「" + name + "」はユーティリティ名(重複/差し込み/参加人数)を含むため取り込みません。種目シートなら名前を変えてください" });
      return;
    }
    // タイトル行/空行が先頭にあってもヘッダ(氏名を含む行)を検出する。
    const hdrIdx = _findHeaderRow(rows);
    const headRowIdx = hdrIdx >= 0 ? hdrIdx : 0;
    const head = (rows[headRowIdx] || []).map(v => String(v == null ? "" : v).trim());
    const col = (labels) => _colIndex(head, labels);
    let iName1 = col(["氏名1", "名前1", "選手名1"]);
    if (iName1 < 0) iName1 = _nameColIndex(head, 1);
    let iName = col(["氏名", "名前", "選手名"]);
    if (iName < 0) iName = _nameColIndex(head, 0);
    const kubunLabel = name.replace(/(シングルス|ダブルス)\s*$/, "").trim() || name;
    const kb = _parseKubun(kubunLabel);
    const cellAt = (r, i) => (i >= 0 ? String((r && r[i]) == null ? "" : r[i]).trim() : "");
    // 行ごとの区分/性別列(「一般女子」「高校男子」等)。あれば行の値がシート名由来より優先。
    // シート名だけで性別が確定するのは「男子/女子/混合」を含み「男女」を含まないとき。
    const iKubun = col(["区分", "種別", "部門", "カテゴリ", "カテゴリー", "性別"]);
    const sheetGenderKnown = /男子|女子|混合|ミックス/.test(name) && !/男女/.test(name);
    const rowKb = (r) => { const v = cellAt(r, iKubun); return v ? _parseKubun(v) : null; };

    if (iName1 >= 0) {
      // ダブルス種目シート
      const iName2 = col(["氏名2", "名前2"]);
      const iTeam1 = col(["チーム名1", "所属1", "チーム1"]);
      const iTeam2 = col(["チーム名2", "所属2", "チーム2"]);
      const iShibu = col(["支部", "支部名"]);
      if (iName2 < 0 || iTeam1 < 0) {
        issues.push({ sheet: name, row: 1, level: "warn", msg: "シート「" + name + "」はダブルスの列(氏名2/チーム名1)が見つからないため取り込みません。ヘッダを確認してください" });
        return;
      }
      usedSheets.push(name);
      if (iShibu < 0) issues.push({ sheet: name, row: 1, level: "info", msg: "シート「" + name + "」に支部列がありません(支部はDB照合で補完・無ければ保留)" });
      rows.slice(headRowIdx + 1).forEach((r, k) => {
        const idx = k + headRowIdx + 2;
        const n1 = cellAt(r, iName1), n2 = cellAt(r, iName2);
        if (!n1 && !n2) { if ((r || []).some(v => String(v || "").trim())) skipped++; return; }
        if (_isNonPlayerName(n1) && _isNonPlayerName(n2)) { skipped++; issues.push({ sheet: name, row: idx, level: "info", msg: "「" + (n1 || n2) + "」は合計/ラベル行と判断しスキップしました" }); return; }
        if (!n1 || !n2) {
          issues.push({ sheet: name, row: idx, level: "warn", msg: "ペア不成立(氏名が片方だけ): " + (n1 || n2) + " — この行は取り込みません" });
          skipped++; return;
        }
        const t1 = cellAt(r, iTeam1), t2 = cellAt(r, iTeam2);
        if (!t2) issues.push({ sheet: name, row: idx, level: "warn", msg: n2 + ": パートナーのチーム名が空欄(プレビューで確認してください)" });
        const raw = cellAt(r, iShibu);
        const sp = _shibuPair(raw);
        if (sp.multi > 2) issues.push({ sheet: name, row: idx, level: "warn", msg: n1 + "組: 支部の連記が3つ以上「" + raw + "」(先頭2つを採用)" });
        else if (sp.multi === 2) issues.push({ sheet: name, row: idx, level: "info", msg: n1 + "組: 支部連記「" + raw + "」→ " + n1 + "=「" + sp.r1 + "」/ " + n2 + "=「" + sp.r2 + "」" });
        else if (raw && sp.r1 !== raw) issues.push({ sheet: name, row: idx, level: "info", msg: n1 + "組: 支部「" + raw + "」→「" + sp.r1 + "」に正規化" });
        if (iShibu >= 0 && !raw) issues.push({ sheet: name, row: idx, level: "warn", msg: n1 + "/" + n2 + "組: 支部が空欄(DB照合で補完・無ければ保留)" });
        const kbr = rowKb(r);
        entries.push({ type: "doubles", event: name,
          kubun: (kbr || kb).label, gender: (kbr || kb).gender, division: (kbr || kb).division, age_label: (kbr || kb).age_label,
          gender_known: !!kbr || sheetGenderKnown,
          name: n1, team: t1, region: sp.r1, partner_name: n2, partner_team: t2, partner_region: sp.r2,
          srcRow: idx, sheet: name });
      });
    } else if (iName >= 0) {
      // シングルス種目シート。シート名は「ダブルス」なのに氏名1が無い=列がシングルス型
      // → 種目タイプ不整合を下流に流さないよう取り込まず警告(プレビューで確認)。
      if (/ダブルス/.test(name)) {
        issues.push({ sheet: name, row: 1, level: "warn", msg: "シート「" + name + "」はダブルスですが氏名1/氏名2の列がありません(個人戦の列に見えます)。ヘッダを確認してください。このシートは取り込みません" });
        return;
      }
      const iTeam = col(["チーム名", "所属", "チーム"]);
      const iShibu = col(["支部", "支部名"]);
      if (iTeam < 0) {
        // 種目らしいシートでチーム名列が無いのは異常→警告。氏名+申込チーム型(参加人数等)は静かにスキップ。
        if (isEventLike) issues.push({ sheet: name, row: 1, level: "warn", msg: "シート「" + name + "」はチーム名(所属)の列が見つからないため取り込みません。ヘッダを確認してください" });
        return;
      }
      usedSheets.push(name);
      if (iShibu < 0) issues.push({ sheet: name, row: 1, level: "info", msg: "シート「" + name + "」に支部列がありません(支部はDB照合で補完・無ければ保留)" });
      rows.slice(headRowIdx + 1).forEach((r, k) => {
        const idx = k + headRowIdx + 2;
        const nm = cellAt(r, iName);
        if (!nm) { if ((r || []).some(v => String(v || "").trim())) skipped++; return; }
        if (_isNonPlayerName(nm)) { skipped++; issues.push({ sheet: name, row: idx, level: "info", msg: "「" + nm + "」は合計/ラベル行と判断しスキップしました" }); return; }
        const tm = cellAt(r, iTeam);
        const raw = cellAt(r, iShibu);
        const region = normalizeShibuName(raw);
        if (raw && region !== raw) issues.push({ sheet: name, row: idx, level: "info", msg: nm + ": 支部「" + raw + "」→「" + region + "」に正規化" });
        if (iShibu >= 0 && !raw) issues.push({ sheet: name, row: idx, level: "warn", msg: nm + "(" + tm + "): 支部が空欄(DB照合で補完・無ければ保留)" });
        const kbr = rowKb(r);
        entries.push({ type: "singles", event: name,
          kubun: (kbr || kb).label, gender: (kbr || kb).gender, division: (kbr || kb).division, age_label: (kbr || kb).age_label,
          gender_known: !!kbr || sheetGenderKnown,
          name: nm, team: tm, region, srcRow: idx, sheet: name });
      });
    } else if (isEventLike) {
      // 種目名なのに氏名列すら無い→黙殺せず警告
      issues.push({ sheet: name, row: 1, level: "warn", msg: "シート「" + name + "」に氏名の列が見つかりません。ヘッダを確認してください" });
    }
  });
  if (!usedSheets.length) issues.push({ sheet: "-", row: 0, level: "warn",
    msg: "種目シートが見つかりません(タブ名=種目・1行目に「氏名」と「チーム名」のヘッダが必要)" });
  return { entries, issues, stats: { singles: entries.filter(e => e.type === "singles").length,
    doubles: entries.filter(e => e.type === "doubles").length, skipped, sheets: usedSheets } };
}

// 種目名のマッピング。mode='open'(オープン大会)=年齢カテゴリ無視で男女別S/D(4種目)。
// mode='category'=区分ごと(一般男子シングルス等)。
function rosterEventName(entry, mode) {
  const sd = entry.type === "doubles" ? "ダブルス" : "シングルス";
  if (mode === "open") return (entry.gender === "female" ? "女子" : "男子") + sd;
  return entry.kubun + sd;
}

// 支部が空欄のレコードを過去の entrants 履歴から補完する(DB照合)。見つからなければ保留(空のまま)。
// 氏名は空白(半角/全角)を除いた完全一致で照合し、直近の登録の支部を使う。
function enrichRosterRegions(entries) {
  const stmt = sqlite.prepare(`
    SELECT region FROM entrants
    WHERE replace(replace(name,' ',''),'　','') = ? AND region != ''
    ORDER BY created_at DESC LIMIT 1`);
  const issues = [];
  const key = (nm) => String(nm || "").replace(/[ 　]/g, "");
  (entries || []).forEach(e => {
    if (!e.region) {
      const hit = stmt.get(key(e.name));
      if (hit && hit.region) { e.region = hit.region; e.region_from_db = true;
        issues.push({ sheet: e.sheet, row: e.srcRow, level: "info", msg: e.name + ": 支部をDBから補完 →「" + hit.region + "」" }); }
      else issues.push({ sheet: e.sheet, row: e.srcRow, level: "warn", msg: e.name + ": 支部未定(保留のまま取込)" });
    }
    if (e.type === "doubles" && !e.partner_region) {
      const hit = stmt.get(key(e.partner_name));
      if (hit && hit.region) { e.partner_region = hit.region; e.partner_region_from_db = true;
        issues.push({ sheet: e.sheet, row: e.srcRow, level: "info", msg: e.partner_name + ": 支部をDBから補完 →「" + hit.region + "」" }); }
    }
  });
  return issues;
}

// 名簿取込の確定: 種目を event_config に追加し、entrants を冪等に作成(既存はスキップ)。
// entries はプレビューで手修正済みの値を受ける。open/category は種目名をサーバ側で mode から再計算する。
// direct(エントリーリスト形式)のみ e.event(=シート名)を使うが、制御文字除去+長さ上限でサニタイズする
// (種目名が改行/巨大文字列だと event_config・/live・fingerprint を汚し、種目完全一致の下流が壊れるため)。
function importRoster(tournamentId, payload) {
  payload = payload || {};
  const t = getTournament(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const mode = payload.mode === "open" ? "open" : payload.mode === "direct" ? "direct" : "category";
  // direct(エントリーリスト形式)は種目=シート名をそのまま使う。payload.open=true でオープン扱い(SS必須)。
  const markOpen = mode === "open" || (mode === "direct" && payload.open === true);
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  if (!entries.length) return { error: "取込対象がありません" };
  // 初参加(DB未登録)を選手DBに登録するか(既定=する)。氏名+所属の完全一致で照合し、無ければ作成して
  // entrant に player_id を張る=以降 選手DBで修正でき、結果入力で成績/Eloに反映される。組合せ表取込と同方針。
  const registerPlayers = payload.register_players !== false;
  const dup = sqlite.prepare(`SELECT id FROM entrants WHERE tournament_id=? AND event=? AND name=? AND team=? AND partner_name=? LIMIT 1`);
  let created = 0, skippedDup = 0, playerNew = 0, playerLinked = 0, playerSkipped = 0;
  const genderWarns = [];
  // direct + split_gender: 種目名を性別で男子/女子(/混合)に分ける。
  //  「男女シングルス」→「男子シングルス/女子シングルス」 / 既に男子・女子入り→そのまま /
  //  それ以外(「シングルス」等)→ 性別を前置。性別が判定できない行は元の種目名に残して警告。
  const splitGender = mode === "direct" && payload.split_gender === true;
  const genderPrefix = (g) => g === "female" ? "女子" : g === "mixed" ? "混合" : "男子";
  const splitEventName = (ev, e) => {
    if (/男子|女子|混合|ミックス/.test(ev) && !/男女/.test(ev)) return ev;   // 既に性別入り
    const known = e.gender_known !== false && !!e.gender;
    if (!known) {
      if (genderWarns.length < 40) genderWarns.push((e.name || "?") + ": 性別を判定できないため「" + ev + "」のまま取り込みました(区分列に「一般女子」等を入れるかプレビューで性別を指定してください)");
      return ev;
    }
    const g = genderPrefix(e.gender);
    return /男女/.test(ev) ? ev.replace(/男女/g, g) : (g + ev);
  };
  // 選手スナップショット(1回だけ全件取得)。連携中に作った選手は push して次の照合に反映=全件DB走査の反復を避ける。
  const playerPool = registerPlayers ? stmts.getPlayers.all() : null;
  const eventsUsed = new Map();   // name → type
  const txn = sqlite.transaction(() => {
    for (const e of entries) {
      if (!e || !String(e.name || "").trim()) continue;
      let ev = mode === "direct"
        ? String(e.event || "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60)   // 制御文字除去+空白圧縮+60字上限
        : rosterEventName(e, mode);
      if (!ev) continue;
      if (splitGender) ev = splitEventName(ev, e);
      eventsUsed.set(ev, e.type === "doubles" ? "doubles" : "singles");
      // 重複チェックは「格納と同じ正規化後の氏名」で照合する(buildEntrantNames が空白を整えるため、
      // 生の氏名で照合すると全角空白などの表記で二重登録がすり抜ける)。
      const nm = String(e.name).trim(), tm = normalizeName(e.team || ""), pn = String(e.partner_name || "").trim();
      const canon = buildEntrantNames({ name: nm, partner_name: pn });
      if (dup.get(tournamentId, ev, canon.name, tm, canon.partner_name || "")) { skippedDup++; continue; }
      const ent = createEntrant({
        tournament_id: tournamentId, event: ev,
        name: nm, team: tm, region: e.region || "",
        partner_name: pn, partner_team: e.partner_team || "", partner_region: e.partner_region || "",
        gender: e.gender || "male", partner_gender: e.gender || "male",
        division: e.division || "", category: "general",
        status: "confirmed", note: "名簿取込",
      });
      created++;
      // 選手DB連携: 本人(と相方)を find-or-create してリンク。1件失敗しても取込全体は止めない。
      if (registerPlayers && ent && ent.id) {
        const sides = e.type === "doubles" && pn ? [false, true] : [false];
        for (const isP of sides) {
          const who = isP ? pn : nm, wTeam = isP ? (e.partner_team || "") : tm;
          if (!who || who === "BYE") continue;
          try {
            const existed = !!findPlayerByName(who, wTeam, { requireTeam: true, pool: playerPool });
            const p = createPlayerFromEntrant(ent.id, isP, { requireTeam: true, pool: playerPool });   // 所属一致必須で連携・初参加は作成(誤結合防止)
            if (p) { if (existed) playerLinked++; else { playerNew++; if (playerPool) playerPool.push(p); } }
          } catch (err) { playerSkipped++; }
        }
      }
    }
    // event_config に不足種目を追加(admin種目セレクタ用)
    let cfg = [];
    try { cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); } catch (err) { cfg = []; }
    let cfgChanged = false;
    for (const [name, type] of eventsUsed) {
      if (!cfg.some(c => c && c.name === name)) { cfg.push(Object.assign({ name, type, fee: 0, note: "名簿取込" }, markOpen ? { open: true } : {})); cfgChanged = true; }
    }
    if (cfgChanged) sqlite.prepare("UPDATE tournaments SET event_config=? WHERE id=?").run(JSON.stringify(cfg), tournamentId);
  });
  txn();
  return { ok: true, created, skipped_duplicate: skippedDup, events: [...eventsUsed.keys()], mode,
    players_new: playerNew, players_linked: playerLinked, players_skipped: playerSkipped, register_players: registerPlayers,
    ...(genderWarns.length ? { gender_warnings: genderWarns } : {}) };
}

// ── トーナメント近接警告(作成プランのポカヨケ) ──
// 「同チーム or 同支部の2者が、トーナメント番号(BYEを除く通し番号)で10番以内」を列挙する。
// 例外: 両者の支部がすべて釧路なら警告しない(地元同士は近くても問題なしの運用)。
// ダブルスは所属・支部とも集合(本人+パートナー)で判定。支部未定(空欄)は釧路と確認できないため除外しない。
function _proximityWarnings(list, opts) {
  const windowN = Math.max(1, parseInt(opts && opts.window) || 10);
  const homeRegion = (opts && opts.home_region) || "釧路";
  const clubsOf = (e) => { const a = _normClub(e.team), b = _normClub(e.partner_team); const o = []; if (a) o.push(a); if (b && b !== a) o.push(b); return o; };
  const regionsOf = (e) => { const a = normalizeShibuName(e.region), b = normalizeShibuName(e.partner_region); const o = []; if (a) o.push(a); if (b && b !== a) o.push(b); return o; };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length && (list[j].num - list[i].num) <= windowN; j++) {
      const A = list[i], B = list[j];
      const ra = regionsOf(A), rb = regionsOf(B);
      if (ra.length && rb.length && ra.concat(rb).every(r => r === homeRegion)) continue;   // 釧路同士は問題なし
      const ca = clubsOf(A);
      let reason = "";
      if (ca.length && _clubsOverlap(ca, clubsOf(B))) reason = "同チーム";
      else if (ra.length && _clubsOverlap(ra, rb)) reason = "同支部(" + ra.filter(r => rb.indexOf(r) >= 0).join("・") + ")";
      if (!reason) continue;
      out.push({ reason, a_num: A.num, b_num: B.num,
        msg: reason + "が近接: " + A.num + "番 " + A.name + (A.team ? "(" + A.team + ")" : "") +
          " ↔ " + B.num + "番 " + B.name + (B.team ? "(" + B.team + ")" : "") + " (距離" + (B.num - A.num) + ")" });
    }
  }
  return out;
}
// 抽選のリーフ配列(確定前の並び)に番号を振って近接警告(プレビュー/確定の両方で使う)
function proximityFromLeaves(leaves) {
  const list = []; let n = 0;
  (leaves || []).forEach(e => { if (!e) return; n++;
    list.push({ num: n, name: e.display_name || e.name || "?", team: e.team || "", partner_team: e.partner_team || "",
      region: e.region || "", partner_region: e.partner_region || "" }); });
  return _proximityWarnings(list, {});
}
// 確定済みブラケット(R1)から近接警告を再計算(手修正後の再チェック用)
function computeBracketProximity(tournamentId, event) {
  const r1 = sqlite.prepare(`SELECT * FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1 ORDER BY bracket_pos`)
    .all(tournamentId, event);
  if (!r1.length) return { error: "この種目のトーナメント表がありません" };
  const ents = new Map(entrantStmts.listByEvent.all(tournamentId, event).map(e => [e.id, e]));
  const list = []; let n = 0;
  r1.forEach(m => [[m.player1_name, m.player1_entrant_id], [m.player2_name, m.player2_entrant_id]].forEach(([nm, eid]) => {
    if (!nm || nm === "BYE") return;
    n++;
    const e = eid != null ? ents.get(eid) : null;
    list.push({ num: n, name: nm, team: e ? e.team : "", partner_team: e ? e.partner_team : "",
      region: e ? e.region : "", partner_region: e ? e.partner_region : "" });
  }));
  const warns = _proximityWarnings(list, {});
  return { ok: true, count: warns.length, warnings: warns.map(w => w.msg).slice(0, 60), entrants: n };
}

// あるブロック(2,4,8,…サイズ)に所属集合の重なる相手が既に居るほど高い「衝突スコア」。
// 浅い(小さい)ブロックほど重く罰する → まず1回戦同士、次に同1/4・同1/8…の順で散る。
// clubs = 候補の所属集合(配列)。clubsOf = entrant→所属集合。
function _drawConflictScore(leaves, idx, clubs, size, clubsOf) {
  if (!clubs.length) return 0;
  let s = 0;
  for (let blk = 2; blk <= size; blk *= 2) {
    const base = Math.floor(idx / blk) * blk;
    let same = 0;
    for (let i = base; i < base + blk; i++) {
      const o = leaves[i];
      if (o && _clubsOverlap(clubsOf(o), clubs)) same++;
    }
    const weight = blk === 2 ? 16 : blk === 4 ? 8 : blk === 8 ? 4 : blk === 16 ? 2 : 1;
    s += same * weight;
    if (blk === size) break;
  }
  return s;
}

// 抽選のリーフ配列(物理スロット 0..size-1 → entrant or null=BYE)を組み立てる純関数。
// entrants: 出場者(各 {seed, team, region, display_name, id, ...})。size: 2の累乗の枠数。
// rng: [0,1) を返す関数。opts.separateBy: 'team'(既定) | 'region' | 'none'。
// 返り値 { leaves, warnings }。テスト容易性のため DB に触れない純粋ロジック。
function computeDrawLeaves(entrants, size, rng, opts) {
  opts = opts || {};
  const sep = opts.separateBy === "region" ? "region" : opts.separateBy === "none" ? "none" : "team";
  // 所属集合: region=[地区], none=[], team=シングルス[team]/ダブルス[team,partner_team](重複・空除去)。
  // ※シングルス(is_doubles無・partner_team無)は [team] の1要素=従来の単一キー挙動と完全に等価。
  // 所属名は _normClub で正規化(表記ゆれ・類似チーム名も同一視して1回戦で離す。KTTA規範 formats.md)。
  const clubsOf = sep === "region"
    ? (e => { const r = _normClub(e.region); return r ? [r] : []; })
    : sep === "none" ? (() => [])
    : (e => {
      const a = _normClub(e.team);
      const b = (parseInt(e.is_doubles) || 0) ? _normClub(e.partner_team) : "";
      const out = []; if (a) out.push(a); if (b && b !== a) out.push(b); return out;
    });
  const primaryKey = (e) => { const c = clubsOf(e); return c.length ? c.join("") : ""; };  // グループ化(配置順)の代表キー
  const seedOf = (e) => parseInt(e.seed) || 0;
  const nameOf = (e) => e && (e.display_name || e.name || e.surname || "?");

  const N = entrants.length;
  const positions = bracketPositions(size);     // positions[i] = 物理スロット i に入る標準シードのランク
  const posOfRank = {};                          // ランク → 物理スロット(逆写像)
  positions.forEach((rank, i) => { posOfRank[rank] = i; });

  const leaves = new Array(size).fill(null);     // null = BYE
  const warnings = [];
  const byeSlot = new Array(size).fill(false);   // 確定は (A2) の後(スーパーシード区画を先に固定するため)

  // (A) シード配置: rank 1..size を標準位置へ。範囲外/重複は非シードに格下げして警告。
  const seeded = entrants.filter(e => seedOf(e) >= 1).sort((a, b) => seedOf(a) - seedOf(b));
  // 同格シードの山割り抽選: 完全に埋まったシード階層({3,4}/{5-8}/{9-16}…)内で、どのランクが
  // どの標準スロット(山頭)に入るかを RNG で抽選する。外シード(1,2)は固定。部分的にしか埋まらない
  // 階層・BYE階層は触らない(BYEを上位シードの相手に付ける不変条件を保つ)。rng無し(標準生成)は固定配置。
  // シード順(v6・種目により分岐):
  //  - SS大会(open種目・opts.kushiroOrder=true): 釧路物理順=紙の上から1→2→…(2026-07-14承認)
  //  - 通常大会: for_mac.xls マクロ準拠=標準位置番号式(シードランク=標準ドロー位置番号。
  //    1=上端・2=下端・4が3の上…。KUJI5は選手名簿のランクをからくり位置番号へ直入れする)。
  //    どちらも決定的(同格の山割り抽選は行わない=マクロと同じ)。
  const maxRank = seeded.reduce((mx, e) => Math.max(mx, seedOf(e)), 0);
  const seedSlotOf = {};
  if (opts.kushiroOrder) {
    const kSlots = maxRank >= 1 ? kushiroSeedSlots(size, Math.min(maxRank, size)) : [];
    seeded.forEach(e => {
      const r = seedOf(e);
      if (r >= 1 && r <= kSlots.length) seedSlotOf[r] = kSlots[r - 1];
    });
  } else {
    seeded.forEach(e => {
      const r = seedOf(e);
      if (r >= 1 && posOfRank[r] != null) seedSlotOf[r] = posOfRank[r];
    });
  }
  const demoted = [];
  for (const e of seeded) {
    const rank = seedOf(e);
    const idx = (rank in seedSlotOf) ? seedSlotOf[rank] : null;
    if (idx == null) {
      warnings.push("シード番号" + rank + "(" + nameOf(e) + ")は枠数" + size + "を超えるため抽選に回しました");
      demoted.push(e); continue;
    }
    if (leaves[idx]) {
      warnings.push("シード番号" + rank + "が重複(" + nameOf(e) + ")。抽選に回しました");
      demoted.push(e); continue;
    }
    leaves[idx] = e;
  }

  // (A2) スーパーシード(entry_round>1)の区画確保: シードの標準位置を含む「重み w=2^(R-1) の
  //   整列区画」の他リーフを BYE 固定し、R回戦から登場する構造(多段BYE)を抽選でも保存する。
  //   SS本人は標準シード位置のまま(第2シードなら最下端)= autoAdvanceByes が BYE同士の試合も
  //   BYE を次戦へ送るため、区画内のどの位置でも正しく繰り上がる(as_drawn取込と同じ表現)。
  //   衝突(他シードのスロットが区画内 / 区画同士の重複)は、抽選を止めず警告つきで通常配置(1回戦)に
  //   降格する。BYE予算超過・w≧size は drawSingleBracket の重み込み枠数会計の下では発生しない(保険)。
  //   ※同格階層(3-4位等)の山割り抽選が先に走るため、SSが3位以下だと draw_seed により衝突/回避が変わる
  //     (プレビューの警告で確認できる)。実運用のSSは両端の特別シード(1・2位)で、この経路に入らない。
  const entryROf = (e) => Math.max(1, Math.min(8, parseInt(e.entry_round) || 1));
  const totalBye = size - N;
  const ssRegions = [];   // {start, w, slot}
  {
    let forced = 0;
    const inRegion = (i) => ssRegions.some(g => i >= g.start && i < g.start + g.w);
    entrants.filter(e => seedOf(e) < 1 && entryROf(e) > 1).forEach(e => {
      warnings.push("登場回戦の指定(" + nameOf(e) + ")はシード番号が無いため抽選では1回戦扱いになります");
    });
    for (const e of seeded) {
      const R = entryROf(e);
      if (R <= 1) continue;
      const w = Math.pow(2, R - 1);
      const slot = leaves.indexOf(e);
      if (slot < 0) continue;   // 格下げ済み(範囲外/重複)は対象外(警告済み)
      const label = "登場" + R + "回戦(" + nameOf(e) + ")";
      if (w >= size) { warnings.push(label + "は枠数" + size + "に対し大きすぎるため1回戦扱いにしました"); continue; }
      const start = Math.floor(slot / w) * w;
      let conflict = "";
      for (let i = start; i < start + w && !conflict; i++) {
        if (i !== slot && leaves[i]) conflict = "区画内に他のシードがあるため";
        else if (i !== slot && inRegion(i)) conflict = "他のスーパーシード区画と重なるため";
      }
      if (!conflict && forced + (w - 1) > totalBye) conflict = "不戦勝(BYE)枠が足りないため";
      // 中シードSS対応: 区画衝突(他シード/区画重複)は1回戦降格ではなく、まず同じ山(half)内の
      // 空き整列区画へ移設を試みる。外シード(1・2位=両端)は衝突しないためこの分岐に入らず従来同一。
      // (中シード=3位以下は中央寄りの標準位置の周囲に他シードが居て衝突しやすい=紙の「中のSS」)
      let placedStart = start, placedSlot = slot;
      if (conflict && conflict !== "不戦勝(BYE)枠が足りないため") {
        const half = size / 2;
        const sameHalf = (s0) => (slot < half) === (s0 < half);
        let found = -1;
        // 元区画に近い順に、同じ山内の幅wの整列区画で「全リーフ空+既存SS区画と非重複」を探す
        const cand = [];
        for (let s0 = 0; s0 + w <= size; s0 += w) if (sameHalf(s0) && s0 !== start) cand.push(s0);
        cand.sort((a2, b2) => Math.abs(a2 - start) - Math.abs(b2 - start));
        for (const s0 of cand) {
          let ok = true;
          for (let i = s0; i < s0 + w && ok; i++) if (leaves[i] || inRegion(i) || byeSlot[i]) ok = false;
          if (ok) { found = s0; break; }
        }
        if (found >= 0 && forced + (w - 1) <= totalBye) {
          leaves[slot] = null;
          leaves[found] = e;
          const rank = seedOf(e);
          if (rank >= 1) seedSlotOf[rank] = found;   // 再現ログ/後段整合のため記録も移設先へ
          placedStart = found; placedSlot = found;
          warnings.push(label + "の区画を確保するため、同じ山内で位置を移動しました(中シードSS)");
          conflict = "";
        }
      }
      if (conflict) { warnings.push(label + "は" + conflict + "1回戦扱いにしました"); continue; }
      for (let i = placedStart; i < placedStart + w; i++) if (i !== placedSlot) byeSlot[i] = true;
      forced += w - 1;
      ssRegions.push({ start: placedStart, w, slot: placedSlot });
    }
    // BYE枠の確定: スーパーシード区画で使った残りの予算を、標準どおり「上位シードの1回戦相手」
    // (最高位ファントムランク)から降順に割り当てる。区画なしのときは従来の positions[i] > N と完全一致。
    let marked = forced;
    if (opts.blockSizes && opts.blockSizes.length >= 2 && size % opts.blockSizes.length === 0) {
      // ブロック別人数指定: 各ブロック(128リーフ)のBYE数 = ブロック枠 - 指定人数 になるよう、
      // ブロック内の最高位ファントムランクから降順に割り当てる(ブロック内の配置規則は従来と同じ)。
      const BLK = size / opts.blockSizes.length;
      const byeBudget = opts.blockSizes.map(n => BLK - n);
      // SS区画などで既に確定済みのBYEをブロック別に差し引く
      for (let i = 0; i < size; i++) if (byeSlot[i]) byeBudget[Math.floor(i / BLK)]--;
      byeBudget.forEach((bud, bi) => {
        if (bud < 0) warnings.push("ブロック" + String.fromCharCode(0xFF21 + bi) +
          "の人数指定がシード/スーパーシード区画と両立しないため、超過分は他ブロックのBYEになります");
      });
      for (let rank = size; rank >= 1; rank--) {
        const i = posOfRank[rank];
        if (i == null || byeSlot[i] || leaves[i]) continue;
        const bi = Math.floor(i / BLK);
        if (byeBudget[bi] <= 0) continue;
        byeSlot[i] = true; byeBudget[bi]--; marked++;
      }
      // 予算超過(負)ブロックがあった場合の帳尻: 残り必要BYEを従来どおり全体から降順で埋める
      for (let rank = size; rank >= 1 && marked < totalBye; rank--) {
        const i = posOfRank[rank];
        if (i == null || byeSlot[i] || leaves[i]) continue;
        byeSlot[i] = true; marked++;
      }
    } else {
      for (let rank = size; rank >= 1 && marked < totalBye; rank--) {
        const i = posOfRank[rank];
        if (i == null || byeSlot[i] || leaves[i]) continue;
        byeSlot[i] = true; marked++;
      }
    }
  }

  // (B) 非シード(+格下げシード)を配置。
  //   配置順は「制約の厳しい所属から先(most-constrained-first)」= 大きい所属を先に置く。
  //   単純シャッフル順だと、スコア0のユニーク所属がまず空き試合を先食いし、後続の大所属選手が
  //   『同所属入り試合の相手枠』しか残らず、分離可能でも1回戦同所属対戦が出る(レビュー指摘)。
  //   大所属を先に散らし、ユニーク(所属なし/単独)を最後に詰めることで回避可能衝突をほぼ消す。
  const rest = shuffle(entrants.filter(e => seedOf(e) < 1).concat(demoted), rng);
  const groups = new Map();
  for (const e of rest) { const k = primaryKey(e); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  // 所属サイズ降順。空キー(=分散制約なし)は最後。同サイズはシャッフル順を保つ(rng再現性)。
  const order = [...groups.entries()]
    .sort((a, b) => (a[0] === "" ? 1 : b[0] === "" ? -1 : (b[1].length - a[1].length)))
    .reduce((acc, [, arr]) => acc.concat(arr), []);
  let empty = [];   // BYE固定枠を除いた、非シードを入れられる空きスロット
  for (let i = 0; i < size; i++) if (!leaves[i] && !byeSlot[i]) empty.push(i);
  for (const e of order) {
    if (!empty.length) break; // 念のため(entrants>size は呼び元で弾く)
    const clubs = clubsOf(e);
    let pick;
    if (!clubs.length) {
      pick = empty[Math.floor(rng() * empty.length)];
    } else {
      let best = Infinity, ties = [];
      for (const idx of empty) {
        const sc = _drawConflictScore(leaves, idx, clubs, size, clubsOf);
        if (sc < best) { best = sc; ties = [idx]; }
        else if (sc === best) ties.push(idx);
      }
      pick = ties[Math.floor(rng() * ties.length)];
    }
    leaves[pick] = e;
    empty.splice(empty.indexOf(pick), 1);
  }

  // (C) R1同所属の修復: 貪欲配置で残った「回避可能な1回戦の同一所属対戦」を、非シード同士の
  //   入替えで解消する(分離可能なら0件にする)。種・BYE枠は不動。1回の入替で新たな衝突を作らない
  //   ターゲット(相手も提供元ペアも別所属)に限定するため、各入替は衝突を確実に1件ずつ減らす。
  if (sep !== "none") {
    const isSeedLeaf = (e) => e && (parseInt(e.seed) || 0) >= 1;
    const partnerSlot = (s) => (s % 2 === 0 ? s + 1 : s - 1);
    const r1Conflicts = () => { let n = 0; for (let i = 0; i < size; i += 2) { const a = leaves[i], b = leaves[i + 1]; if (a && b) { const ca = clubsOf(a); if (ca.length && _clubsOverlap(ca, clubsOf(b))) n++; } } return n; };
    let pass = 0, prev = -1;
    while (pass++ < 12) {
      const cur = r1Conflicts();
      if (cur === 0 || cur === prev) break;  // 解消済 or これ以上改善できない
      prev = cur;
      for (let i = 0; i < size; i += 2) {
        const a = leaves[i], b = leaves[i + 1];
        if (!a || !b) continue;
        const ka = clubsOf(a);
        if (!ka.length || !_clubsOverlap(ka, clubsOf(b))) continue;   // 所属が重なるR1ペアでなければ対象外
        // 動かせる側(非シード)を選ぶ。両方シードの同所属は動かせない(稀)。
        const moverSlot = !isSeedLeaf(b) ? i + 1 : (!isSeedLeaf(a) ? i : -1);
        if (moverSlot < 0) continue;
        const moverClubs = clubsOf(leaves[moverSlot]);
        let swapped = false;
        for (let j = 0; j < size && !swapped; j++) {
          if (j === i || j === i + 1) continue;
          const c = leaves[j];
          if (!c || isSeedLeaf(c)) continue;            // 入替相手も動かせる非シードに限る
          if (_clubsOverlap(clubsOf(c), ka)) continue;  // 所属が重なる相手を入れたらペアiが解消しない
          const jp = leaves[partnerSlot(j)];
          if (jp && _clubsOverlap(clubsOf(jp), moverClubs)) continue;  // 提供元ペアが所属重なりになる
          // 入替: moverSlot ⇔ j (ペアi=別所属化, 提供元ペアも非衝突)
          const tmp = leaves[moverSlot]; leaves[moverSlot] = leaves[j]; leaves[j] = tmp;
          swapped = true;
        }
      }
    }
  }
  // 残存R1同所属(所属集合の重なり。分離不能時のみ>0)。ダブルスは team+partner_team の集合で判定。
  let r1SameClub = 0;
  for (let i = 0; i < size; i += 2) {
    const a = leaves[i], b = leaves[i + 1];
    if (a && b) { const ca = clubsOf(a); if (ca.length && _clubsOverlap(ca, clubsOf(b))) r1SameClub++; }
  }
  return { leaves, warnings, r1_same_club: r1SameClub };
}

const DRAW_ALGO_VERSION = "6";   // computeDrawLeaves のアルゴリズム版数(再現/検証の固定キー)
// v5: 釧路式シード順(物理順)を導入し同格山割り抽選を廃止。
// v6: シード順を種目で分岐。SS大会(open)=釧路物理順 / 通常大会=for_mac.xlsマクロ準拠の標準位置番号式。
// v4: 中シードSSの区画衝突を1回戦降格でなく「同じ山内の空き整列区画へ移設」に変更(外/中SSの2種対応)。
// v2: 標準ドローシート配置(外/中シード)+ 同格シード階層の山割り抽選を導入(v1は旧再帰配置・同格固定)
// v3: 抽選でもスーパーシード(entry_round>1)を保存(重み区画のBYE固定+枠数の重み込み確保)
function _sha256(s) { return crypto.createHash("sha256").update(String(s)).digest("hex"); }
function _drawEntrantSnapshot(ents) {
  return ents.map(e => ({ id: e.id, name: e.display_name || e.name, team: e.team || "", region: e.region || "", seed: parseInt(e.seed) || 0 }));
}

// 抽選の事前検査(プリフライト・ポカヨケ)。抽選後・印刷直前に発覚→全やり直しを防ぐ。
// 返り値 { ok, issues:[{level:'block'|'warn', code, msg}], confirmed, bracket_size, bye_count, seeded }
// ブラケット(組合せ)の版。種目内の各試合の「スロット割当(配置)」だけから作る内容フィンガープリント。
// (matches に updated_at 列は無いので時刻ではなく内容で版を作る。)
// 抽選/生成/手修正(swap/set-slot)/取込 で変わる=組合せ(配置)の変更を検知する。
// 勝者・状態(winner_name/status)は意図的に含めない: 結果入力や台への呼出で版が動くと、無関係な
// 組合せ編集が偽の競合(409)になるため。結果の同時編集は別系統(finish の競合ガード)で保護する。
function bracketRev(tournamentId, event) {
  try {
    // next_match_id/next_slot も材料に含める(罫線の自由配線=relinkBracketMatchは氏名を
    // 変えず配線だけを書き換えるため、これが無いと配線編集を検知できず楽観ロックに穴が空く)。
    const rows = sqlite.prepare(
      `SELECT id, COALESCE(player1_entrant_id,'') p1, COALESCE(player2_entrant_id,'') p2,
              COALESCE(player1_name,'') n1, COALESCE(player2_name,'') n2,
              COALESCE(next_match_id,'') nm, COALESCE(next_slot,1) ns
         FROM matches WHERE tournament_id=? AND event=? ORDER BY id`
    ).all(tournamentId, event || "");
    if (!rows.length) return "0:";
    const sig = rows.map(r => `${r.id}:${r.p1}:${r.p2}:${r.n1}:${r.n2}:${r.nm}:${r.ns}`).join("|");
    return rows.length + ":" + crypto.createHash("sha1").update(sig).digest("hex").slice(0, 16);
  } catch (e) { return ""; }
}

function checkDrawReadiness(tournamentId, event) {
  if (!event) return { ok: false, issues: [{ level: "block", code: "no_event", msg: "種目が必要です" }] };
  const all = entrantStmts.listByEvent.all(tournamentId, event);
  const confirmed = all.filter(e => (e.status || "confirmed") === "confirmed");
  const issues = [];
  if (confirmed.length < 2) issues.push({ level: "block", code: "too_few", msg: `承認済みの出場者が${confirmed.length}人です(2人以上必要)` });
  const pending = all.filter(e => (e.status || "confirmed") !== "confirmed" && (e.status || "") !== "rejected");
  if (pending.length) issues.push({ level: "warn", code: "pending", msg: `承認待ちが${pending.length}件あります(このままだと抽選対象外)。先に承認するか確認してください` });
  // 枠数は drawSingleBracket と同じ会計(シード付きのみスーパーシード重み 2^(min(R,8)-1)、
  // シード無しの entry_round 指定は抽選で1回戦扱いのため重みに数えない) → 表示と実抽選を一致させる。
  // 会計は抽選本体と同式: シード番号なしの登場回戦指定も自動補完されるため重みに数える。
  const totalW = confirmed.reduce((s, e) => {
    const R = Math.max(1, Math.min(8, parseInt(e.entry_round) || 1));
    return s + ((((parseInt(e.seed) || 0) >= 1) || R > 1) ? Math.pow(2, R - 1) : 1);
  }, 0);
  const size = Math.pow(2, Math.ceil(Math.log2(Math.max(2, totalW))));
  const seedMap = {};
  confirmed.forEach(e => { const s = parseInt(e.seed) || 0; if (s >= 1) (seedMap[s] = seedMap[s] || []).push(e); });
  const dups = Object.keys(seedMap).filter(s => seedMap[s].length > 1);
  if (dups.length) issues.push({ level: "block", code: "seed_dup", msg: `シード番号が重複しています: ${dups.join("・")}` });
  const over = confirmed.filter(e => (parseInt(e.seed) || 0) > size);
  if (over.length) issues.push({ level: "warn", code: "seed_over", msg: `枠数(${size})を超えるシード番号があります(抽選に回されます)` });
  const seedNonConf = all.filter(e => (parseInt(e.seed) || 0) >= 1 && (e.status || "confirmed") !== "confirmed");
  if (seedNonConf.length) issues.push({ level: "warn", code: "seed_unconfirmed", msg: `未承認なのにシードが付いた選手が${seedNonConf.length}件あります` });
  // スーパーシード(登場ラウンド)の妥当性
  if (confirmed.some(e => (parseInt(e.entry_round) || 1) > 1)) {
    const maxR = Math.max(1, ...confirmed.filter(e => (parseInt(e.seed) || 0) >= 1)
      .map(e => Math.max(1, Math.min(8, parseInt(e.entry_round) || 1))));
    if (Math.pow(2, maxR - 1) > size / 2) issues.push({ level: "block", code: "entry_round_overflow", msg: "登場ラウンド(スーパーシード)が選手数に対し大きすぎます。登場ラウンドを下げてください" });
    const ssNoSeed = confirmed.filter(e => (parseInt(e.seed) || 0) < 1 && (parseInt(e.entry_round) || 1) > 1);
    if (ssNoSeed.length) issues.push({ level: "warn", code: "entry_round_no_seed", msg: `登場回戦の指定があるのにシード番号が無い選手が${ssNoSeed.length}名います(抽選時にシード番号を自動補完します)` });
  }
  // オープン種目(名簿取込 mode=open)はスーパーシード必須
  {
    let isOpenEvent = false;
    try {
      const _t = getTournament(tournamentId);
      const _cfg = typeof _t.event_config === "string" ? JSON.parse(_t.event_config || "[]") : (_t.event_config || []);
      isOpenEvent = !!_cfg.find(c => c && c.name === event && c.open);
    } catch (e) { isOpenEvent = false; }
    if (isOpenEvent && !confirmed.some(e => (parseInt(e.entry_round) || 1) > 1)) {
      issues.push({ level: "block", code: "open_needs_super_seed", msg: "オープン大会の種目はスーパーシード(登場回戦)が必須です。シード選手に登場回戦を指定してください(確定時に強制も可)" });
    }
    // SS区画とシード標準位置の空間衝突を事前検知: 区画(重み2^(R-1)の整列区画)に他シードの標準
    // スロットが入ると抽選でそのSSは1回戦扱いに降格される。3位以下は山割り抽選次第で回避も
    // あり得るため block ではなく warn(降格時も抽選側が警告する)。
    const posArr = bracketPositions(size);
    const posOf = {}; posArr.forEach((r, i) => { posOf[r] = i; });
    const slotRank = {};
    confirmed.forEach(e => { const r = parseInt(e.seed) || 0; if (r >= 1 && posOf[r] != null) slotRank[posOf[r]] = r; });
    for (const e of confirmed) {
      const r = parseInt(e.seed) || 0;
      const R = Math.max(1, Math.min(8, parseInt(e.entry_round) || 1));
      if (r < 1 || R <= 1 || posOf[r] == null) continue;
      const w = Math.pow(2, R - 1), slot = posOf[r], start = Math.floor(slot / w) * w;
      for (let i = start; i < start + w; i++) {
        if (i !== slot && slotRank[i] != null) {
          issues.push({ level: "warn", code: "entry_round_conflict", msg: `シード${r}の登場${R}回戦の区画にシード${slotRank[i]}の標準位置が重なっています(抽選で1回戦扱いに降格されます)。登場回戦かシード番号を調整してください` });
          break;
        }
      }
    }
  }
  return { ok: !issues.some(i => i.level === "block"), issues, confirmed: confirmed.length, bracket_size: size, bye_count: size - confirmed.length, seeded: Object.keys(seedMap).length, bracket_rev: bracketRev(tournamentId, event) };
}

// 種目の出場者を抽選する。opts:
//   { draw_seed?, separate_by?('team'|'region'|'none'), force?, preview?, drawn_by? }
//   preview=true: DBを一切書かずに組合せを返す(確定前プレビュー=dry_run)。
//   それ以外: generateBracket で凍結し、draw_log に一次記録を残す(監査・取消用)。
function drawSingleBracket(tournamentId, event, opts) {
  opts = opts || {};
  if (!event) return { error: "event(種目)が必要です" };

  // 承認済(confirmed)の出場者のみを抽選対象にする(generateBracket と同方針)。
  // ★再現性の前提保証: 抽選入力は安定キー(id)で決定的にソートしてから渡す。
  //   listByEvent の ORDER BY は seed,surname で、同姓・seed同値(=0)だと SQLite の物理行順に
  //   依存し『同じ draw_seed でも並びが変わる』(=再現性が静かに破綻)。非シードは入力配列順を
  //   種に基づきシャッフルするため、入力順が一意に定まっていないと再現できない。idで全順序化する。
  const entrants = entrantStmts.listByEvent.all(tournamentId, event)
    .filter(e => (e.status || "confirmed") === "confirmed")
    .sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  if (entrants.length < 2) {
    return { error: "承認済みの出場選手が2人未満です。申込管理で承認してから抽選してください。", count: entrants.length };
  }

  // ── シード番号なしのスーパーシード(登場回戦だけ指定)を自動補完 ──
  // 従来は「シード番号が無いため1回戦扱い」に無言降格し、登場回戦の指定が消えていた。
  // 未使用の最小シード番号をふりがな順に自動で振り(抽選入力のコピー上のみ・entrant行は不変)、
  // 区画を確保する。恒久的な番号はシード設定パネルで指定するのが正だが、忘れても消えない。
  const usedSeeds = new Set(entrants.map(e => parseInt(e.seed) || 0).filter(x => x >= 1));
  const seedlessSS = entrants
    .filter(e => (parseInt(e.seed) || 0) < 1 && (parseInt(e.entry_round) || 1) > 1)
    .sort((a, b) => String(a.furigana || a.name).localeCompare(String(b.furigana || b.name), "ja"));
  const autoSeedMap = new Map();
  const autoSeedNotes = [];
  {
    let nx = 1;
    for (const e of seedlessSS) {
      while (usedSeeds.has(nx)) nx++;
      autoSeedMap.set(e.id, nx); usedSeeds.add(nx);
      autoSeedNotes.push((e.display_name || e.name) + "→第" + nx + "シード");
    }
  }
  const drawEntrants = autoSeedMap.size
    ? entrants.map(e => autoSeedMap.has(e.id) ? Object.assign({}, e, { seed: autoSeedMap.get(e.id) }) : e)
    : entrants;

  // 枠数はスーパーシードの消費リーフ(重み 2^(entry_round-1))込みで確保する(checkDrawReadiness と同式)。
  const totalW = drawEntrants.reduce((s, e) => {
    const R = Math.max(1, Math.min(8, parseInt(e.entry_round) || 1));
    return s + (((parseInt(e.seed) || 0) >= 1) ? Math.pow(2, R - 1) : 1);
  }, 0);
  const size = Math.pow(2, Math.ceil(Math.log2(Math.max(2, totalW))));
  if (size > 2048) {
    return { error: "選手数が多すぎます(最大約1024名)。", count: entrants.length };
  }

  // ── ブロック構成 ──
  // SS大会(open種目)=Ａ〜Ｄの4ブロック固定+選手数は均等自動割り(2026-07-14ユーザー指定)。
  // それ以外の大規模(256枠以上)は従来どおり128リーフ=1ブロックで人数は手動指定必須。
  let isOpenEventEarly = false;
  try {
    const _t0 = getTournament(tournamentId);
    const _cfg0 = typeof _t0.event_config === "string" ? JSON.parse(_t0.event_config || "[]") : (_t0.event_config || []);
    isOpenEventEarly = !!_cfg0.find(c => c && c.name === event && c.open);
  } catch (e) { isOpenEventEarly = false; }
  const nBlocksDraw = isOpenEventEarly && size >= 16 ? 4 : (size >= 256 ? size / 128 : 1);
  let blockSizes = null;
  if (nBlocksDraw > 1) {
    const N = entrants.length;
    // 端数は末尾ブロックへ(なごやか亭2026の実紙: 309名=Ａ77/Ｂ77/Ｃ77/Ｄ78)
    const even = (() => {
      const base = Math.floor(N / nBlocksDraw), r = N % nBlocksDraw;
      return [...Array(nBlocksDraw)].map((_, i) => base + (i >= nBlocksDraw - r ? 1 : 0));
    })();
    let raw = Array.isArray(opts.block_sizes) ? opts.block_sizes.map(x => parseInt(x)) : null;
    if (!raw || raw.length !== nBlocksDraw || raw.some(x => !Number.isFinite(x) || x < 1)) {
      if (isOpenEventEarly) {
        raw = even;   // SS大会は均等自動(手入力不要)
      } else {
        return {
          error: "ブロックごとの人数指定が必要です(" + nBlocksDraw + "ブロック・合計" + N + "名)。",
          needs_block_sizes: true, blocks: nBlocksDraw, total: N, suggested: even,
        };
      }
    }
    const sum = raw.reduce((a, b) => a + b, 0);
    if (sum !== N) {
      return {
        error: "ブロック人数の合計(" + sum + ")が出場者数(" + N + ")と一致しません。",
        needs_block_sizes: true, blocks: nBlocksDraw, total: N, suggested: even,
      };
    }
    const blkCap = size / nBlocksDraw;
    if (raw.some(x => x > blkCap)) {
      return { error: "1ブロックの人数は最大" + blkCap + "名です。", needs_block_sizes: true, blocks: nBlocksDraw, total: N, suggested: even };
    }
    blockSizes = raw;
  }

  // オープン種目(名簿取込 mode=open)はスーパーシード必須: 両端の特別シード(登場回戦)を指定してから
  // 抽選する運用。プレビューは通し(プランの確認はできる)、確定のみ needs_force でブロック(強制可)。
  if (!opts.preview && !opts.force) {
    let isOpenEvent = false;
    try {
      const _t = getTournament(tournamentId);
      const _cfg = typeof _t.event_config === "string" ? JSON.parse(_t.event_config || "[]") : (_t.event_config || []);
      isOpenEvent = !!_cfg.find(c => c && c.name === event && c.open);
    } catch (e) { isOpenEvent = false; }
    if (isOpenEvent && !drawEntrants.some(e => (parseInt(e.entry_round) || 1) > 1)) {
      return { error: "オープン大会の種目はスーパーシード(登場回戦)が必須です。申込管理でシード選手に登場回戦を指定してから抽選を確定してください。", needs_force: true };
    }
  }
  const drawSeed = (opts.draw_seed != null && Number.isFinite(+opts.draw_seed))
    ? ((+opts.draw_seed) >>> 0) : randomSeed();
  const rng = mulberry32(drawSeed);
  const sep = opts.separate_by === "region" ? "region" : opts.separate_by === "none" ? "none" : "team";
  const { leaves, warnings, r1_same_club: r1SameClub } = computeDrawLeaves(drawEntrants, size, rng, { separateBy: sep, blockSizes, kushiroOrder: isOpenEventEarly });
  if (autoSeedNotes.length) warnings.unshift("シード番号を自動補完(登場回戦の指定を保つため): " + autoSeedNotes.join("・"));
  // チーム台帳での机上比較には同じ配置結果を使い、記録・進行を変えない。
  if (opts.preview && opts.teamLedger) return { leaves, warnings, r1_same_club:r1SameClub, blockSizes };
  const seededCount = drawEntrants.filter(e => (parseInt(e.seed) || 0) >= 1).length;
  const byeCount = size - entrants.length;
  const cell = (e) => e ? { name: e.display_name || e.name, team: e.team || "", seed: (parseInt(e.seed) || 0) || null }
    : { bye: true };
  const ssCount = drawEntrants.filter(e => (parseInt(e.seed) || 0) >= 1 && (parseInt(e.entry_round) || 1) > 1).length;
  // 近接警告(プラン段階のポカヨケ): 同チーム/同支部が番号10以内(釧路支部同士は除外)
  const prox = proximityFromLeaves(leaves);
  const meta = {
    draw_seed: drawSeed, separate_by: sep, warnings, seeded_count: seededCount,
    bracket_size: size, bye_count: byeCount, r1_same_club: r1SameClub, algo_version: DRAW_ALGO_VERSION,
    ...(blockSizes ? { block_sizes: blockSizes } : {}),
    ...(ssCount ? { super_seed_count: ssCount } : {}),
    proximity_count: prox.length, proximity_warnings: prox.map(w => w.msg).slice(0, 40),
  };

  // ── 確定前プレビュー(dry_run): DBを書かず組合せだけ返す ──
  if (opts.preview) {
    const pairs = [];
    const byes = [];
    for (let i = 0; i < size; i += 2) {
      const a = leaves[i], b = leaves[i + 1];
      pairs.push({ pos: i / 2, p1: cell(a), p2: cell(b) });
      if (a && !b) byes.push(a.display_name || a.name);
      if (b && !a) byes.push(b.display_name || b.name);
    }
    return Object.assign({ preview: true, pairs, byes }, meta);
  }

  // ── 確定: 抽選直前の状態を退避 → 凍結 → draw_log に一次記録 ──
  const before = {
    matches: sqlite.prepare("SELECT * FROM matches WHERE tournament_id=? AND event=?").all(tournamentId, event),
    entrants: sqlite.prepare("SELECT id, bracket_number, bracket_side FROM entrants WHERE tournament_id=? AND event=?").all(tournamentId, event),
  };
  // ★抽選では1回戦を「配置するだけ」(no_auto_advance)=不戦勝も自動進行させず編集可能に据え置く。
  //   運営が編集後に『進行開始(不戦勝確定)』(advanceEventByes / autoAdvanceByes)で初めて進める。
  const r = generateBracket(tournamentId, event, { regenerate: true, force: !!opts.force, fixedLeaves: leaves, no_auto_advance: true });
  if (r && r.error) return r;

  const drawId = uid();
  const snap = _drawEntrantSnapshot(entrants);
  const leafIds = leaves.map(e => (e ? e.id : null));
  try {
    const tx = sqlite.transaction(() => {
      sqlite.prepare("UPDATE draw_log SET status='superseded', superseded_by=? WHERE tournament_id=? AND event=? AND status='committed'")
        .run(drawId, tournamentId, event);
      sqlite.prepare(
        `INSERT INTO draw_log (id, tournament_id, event, draw_seed, separate_by, algo_version, bracket_size,
           seeded_count, entrant_count, entrants_snapshot, entrants_hash, leaves_json, leaves_hash, warnings,
           drawn_by, before_state, status)
         VALUES (@id,@tid,@event,@seed,@sep,@algo,@size,@seeded,@ecount,@snap,@ehash,@leaves,@lhash,@warn,@by,@before,'committed')`
      ).run({
        id: drawId, tid: tournamentId, event, seed: drawSeed, sep, algo: DRAW_ALGO_VERSION, size,
        seeded: seededCount, ecount: entrants.length,
        snap: JSON.stringify(snap), ehash: _sha256(JSON.stringify(snap)),
        leaves: JSON.stringify(leafIds), lhash: _sha256(JSON.stringify(leafIds)),
        warn: JSON.stringify(warnings), by: auditOperatorCode(opts.drawn_by), before: JSON.stringify(before),
      });
    });
    tx();
  } catch (e) { console.error("draw_log write error:", e.message); }

  return Object.assign({}, r, meta, { draw_log_id: drawId });
}

// 直前の抽選を取り消し、抽選直前のブラケットへ戻す(抽選専用Undo。op_log/finish系には触れない)。
function undoDraw(tournamentId, event, opts) {
  opts = opts || {};
  const row = sqlite.prepare(
    "SELECT * FROM draw_log WHERE tournament_id=? AND event=? AND status='committed' ORDER BY id DESC LIMIT 1"
  ).get(tournamentId, event);
  if (!row) return { error: "取り消せる抽選がありません" };
  // 2026-07-17: 結果入力済みガードを追加(結果消失の唯一の無防備経路だった)。
  // 抽選取り消しは当該種目の全 matches を DELETE して抽選前へ戻すため、入力済みの結果も消える。
  const g = _destructiveGuard(tournamentId, event, opts.force, "抽選を取り消し");
  if (g) return g;
  let before = {};
  try { before = JSON.parse(row.before_state || "{}"); } catch (e) {}
  const tx = sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM matches WHERE tournament_id=? AND event=?").run(tournamentId, event);
    for (const m of (before.matches || [])) {
      const cols = Object.keys(m);
      sqlite.prepare(`INSERT INTO matches (${cols.map(c => `"${c}"`).join(",")}) VALUES (${cols.map(c => "@" + c).join(",")})`).run(m);
    }
    for (const e of (before.entrants || [])) {
      entrantStmts.setBracketNumber.run(e.bracket_number || 0, e.bracket_side || "", e.id);
    }
    sqlite.prepare("UPDATE draw_log SET status='undone' WHERE id=?").run(row.id);
    // この抽選が上書きした直前の抽選を committed に戻す(連鎖の整合)
    sqlite.prepare("UPDATE draw_log SET status='committed', superseded_by='' WHERE superseded_by=?").run(row.id);
  });
  tx();
  return { ok: true, restored_matches: (before.matches || []).length, draw_log_id: row.id };
}

// 統合Undo(1ボタンで「元に戻す」): 未取消の編集操作(op_log・大会全体=入替/枠設定/結果入力/訂正)が
// あればそれを先に戻し、無ければ選択種目の抽選(draw_log)を取り消す。編集は抽選の後に行われるため、
// この順で「直前の操作」を安全に1段ずつ巻き戻せる(抽選専用Undoと編集用Undoの二本立てを1本に集約)。
function undoLast(tournamentId, event) {
  const op = sqlite.prepare("SELECT id, summary, match_ids FROM op_log WHERE tournament_id=? AND undone=0 ORDER BY id DESC LIMIT 1").get(tournamentId);
  if (op) {
    // 種目指定つきUndo(紙面ビューの↶等)は、直前の操作が別種目なら黙って巻き込まず明示エラーにする
    // (op_logにevent列が無いため、対象試合の種目で判定。試合に紐づかない操作は従来どおり対象)。
    if (event) {
      let mid = null;
      try { mid = ((JSON.parse(op.match_ids || "[]") || [])[0]) || null; } catch (e) { mid = null; }
      const ev = mid ? ((sqlite.prepare("SELECT event FROM matches WHERE id=?").get(mid) || {}).event || "") : "";
      if (ev && ev !== event) {
        return { error: "直前の操作は別種目(" + ev + ")のものです: " + (op.summary || "") +
          "。その種目の表の↶から取り消してください。", other_event: ev };
      }
    }
    const r = undoLastOp(tournamentId);
    return Object.assign({ kind: "op", label: op.summary || "直前の操作" }, r);
  }
  if (event) {
    const dr = sqlite.prepare("SELECT id FROM draw_log WHERE tournament_id=? AND event=? AND status=\'committed\' ORDER BY id DESC LIMIT 1").get(tournamentId, event);
    if (dr) { const r = undoDraw(tournamentId, event); return Object.assign({ kind: "draw", label: event + " の抽選" }, r); }
  }
  return { error: "取り消せる操作がありません" };
}

// 種目の抽選履歴(監査用。PIIは最小=名簿スナップショットは含めず件数とメタのみ)。
function getDrawLog(tournamentId, event) {
  const rows = sqlite.prepare(
    `SELECT id, event, draw_seed, separate_by, algo_version, bracket_size, seeded_count, entrant_count,
            entrants_hash, leaves_hash, drawn_by, status, superseded_by, created_at
     FROM draw_log WHERE tournament_id=?` + (event ? " AND event=?" : "") + " ORDER BY id DESC LIMIT 50"
  ).all(...(event ? [tournamentId, event] : [tournamentId]));
  return rows;
}

// 確定封印の検証: 抽選確定時に封印した leaves(draw_log) と、現在のブラケットround1配置を突合し、
// 抽選後にどの枠が手修正(swap/差替/取込)されたかを返す。「公正に引いた直後に黙って動かす」抜け穴を
// 隠蔽でなく可視化するのが目的(原配置からの差分を誰でも確認可能に)。読み取りのみ=非破壊。
function getBracketDrawDiff(tournamentId, event) {
  const row = sqlite.prepare(
    "SELECT * FROM draw_log WHERE tournament_id=? AND event=? AND status='committed' ORDER BY id DESC LIMIT 1"
  ).get(tournamentId, event);
  if (!row) return { has_draw: false };
  let sealed = []; try { sealed = JSON.parse(row.leaves_json || "[]"); } catch (e) {}
  let snap = []; try { snap = JSON.parse(row.entrants_snapshot || "[]"); } catch (e) {}
  const nameById = new Map(snap.map(s => [String(s.id), s.name]));
  const size = sealed.length;
  const current = new Array(size).fill(null), curName = new Array(size).fill("");
  sqlite.prepare(
    "SELECT bracket_pos, player1_entrant_id, player2_entrant_id, player1_name, player2_name FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1"
  ).all(tournamentId, event).forEach(m => {
    const p = m.bracket_pos || 0;
    if (2 * p < size) { current[2 * p] = m.player1_entrant_id || null; curName[2 * p] = m.player1_name || ""; }
    if (2 * p + 1 < size) { current[2 * p + 1] = m.player2_entrant_id || null; curName[2 * p + 1] = m.player2_name || ""; }
  });
  const changes = [];
  for (let i = 0; i < size; i++) {
    const o = sealed[i] != null ? String(sealed[i]) : null;
    const c = current[i] != null ? String(current[i]) : null;
    if (o !== c) changes.push({
      slot: i, original_name: o ? (nameById.get(o) || "(不明)") : "（BYE）",
      current_name: c ? (curName[i] || "(不明)") : "（BYE）",
    });
  }
  return {
    has_draw: true, draw_seed: row.draw_seed, separate_by: row.separate_by, drawn_by: row.drawn_by, drawn_at: row.created_at,
    bracket_size: size, modified: changes.length, intact: changes.length === 0, changes: changes.slice(0, 60),
    sealed_hash: String(row.leaves_hash || "").slice(0, 12),
    current_hash: _sha256(JSON.stringify(current.map(x => x != null ? String(x) : null))).slice(0, 12),
  };
}

// Excelラウンドトリップ取込: buildBracketXlsx の _import データ(手修正後)から、entrantを消さず
// 『位置だけ』差分でブラケットを再構成する(出力→手修正→取込で正本化のループを閉じる)。
//   rows = [{event,bracket_pos,slot(1|2),entrant_id,name,team,bye}]。
//   解決順: entrant_id → 氏名+所属 → 氏名。見つからない選手があれば中止(勝手に作らない)。
//   opts: { force?, preview? }。preview=true は解決状況だけ返しDBを書かない。
function importBracketRoundtrip(tournamentId, rows, opts) {
  opts = opts || {};
  if (!Array.isArray(rows) || !rows.length) return { error: "取込データが空です(_importシートが見つかりません)" };
  const byEvent = {};
  for (const r of rows) { const ev = String(r.event || "").trim(); if (ev) (byEvent[ev] = byEvent[ev] || []).push(r); }
  const events = Object.keys(byEvent);
  if (!events.length) return { error: "取込データに event 列がありません" };

  const results = [];
  for (const event of events) {
    const evRows = byEvent[event];
    const ents = entrantStmts.listByEvent.all(tournamentId, event);
    const byId = new Map(); ents.forEach(e => byId.set(String(e.id), e));
    const byName = new Map(); const byNameTeam = new Map();
    ents.forEach(e => {
      const nm = normalizeName(e.display_name || e.name);
      byName.set(nm, byName.has(nm) ? null : e);                 // 同名複数は null(曖昧)
      byNameTeam.set(nm + "|" + normalizeName(e.team), e);
    });
    let maxPos = 0; evRows.forEach(r => { maxPos = Math.max(maxPos, parseInt(r.bracket_pos) || 0); });
    const size = (maxPos + 1) * 2;
    if (!(size >= 2) || size > 2048 || !Number.isInteger(Math.log2(size))) { results.push({ event, error: "枠数が不正です(" + size + ")" }); continue; }
    const leaves = new Array(size).fill(null);
    const unresolved = []; const usedIds = new Set(); let placed = 0, byes = 0, dupErr = null;
    for (const r of evRows) {
      const pos = parseInt(r.bracket_pos) || 0;
      const idx = pos * 2 + ((parseInt(r.slot) === 2) ? 1 : 0);
      if (idx < 0 || idx >= size) continue;
      const isBye = String(r.bye) === "1" || r.bye === 1 || r.bye === true || (!r.entrant_id && !String(r.name || "").trim());
      if (isBye) { byes++; continue; }
      let e = null;
      if (r.entrant_id && byId.has(String(r.entrant_id))) e = byId.get(String(r.entrant_id));
      if (!e) { const k = normalizeName(r.name) + "|" + normalizeName(r.team); if (byNameTeam.has(k)) e = byNameTeam.get(k); }
      if (!e) { const n = byName.get(normalizeName(r.name)); if (n) e = n; }
      if (!e) { unresolved.push(r.name || ("位置" + idx)); continue; }
      if (usedIds.has(e.id)) { dupErr = (e.display_name || e.name); break; }
      leaves[idx] = e; usedIds.add(e.id); placed++;
    }
    if (dupErr) { results.push({ event, error: "同じ選手が複数の枠に指定されています: " + dupErr }); continue; }
    if (unresolved.length) { results.push({ event, error: "取込先の選手が見つかりません(先に申込管理で登録/承認を): " + unresolved.slice(0, 8).join("・") + (unresolved.length > 8 ? " ほか" : ""), unresolved: unresolved.length }); continue; }
    if (placed < 2) { results.push({ event, error: "配置できた選手が2人未満です" }); continue; }
    if (opts.preview) { results.push({ event, preview: true, placed, byes, bracket_size: size }); continue; }
    const r = generateBracket(tournamentId, event, { regenerate: true, force: !!opts.force, fixedLeaves: leaves });
    if (r && r.error) { results.push({ event, error: r.error, needs_force: r.needs_force }); continue; }
    results.push({ event, success: true, placed, byes, bracket_size: size });
  }
  return { ok: results.every(r => r.success || r.preview), results };
}

// ════════════════════════════════════════════════════════════════════
// 団体リーグ(総当たり) — round-robin 生成 + 順位算出(勝敗数→セット得失差→総得点)
// ════════════════════════════════════════════════════════════════════

// tie_results(個別試合の配列)から各試合のセット数・得点と tie 全体の集計を導出する。
// games([[home,away],…] 各セットの得点)があればそれを正とし、無ければ home_sets/away_sets、
// さらに無ければ score:"a-b" をパース、最後に winner のみ(セット/得点0)。すべて後方互換。
function summarizeTie(tieResults) {
  const arr = Array.isArray(tieResults) ? tieResults : [];
  let homeWins = 0, awayWins = 0, homeSets = 0, awaySets = 0, homePts = 0, awayPts = 0;
  const slots = arr.map(s => {
    let hs = 0, as = 0, hp = 0, ap = 0;
    const games = Array.isArray(s.games) ? s.games.filter(g => Array.isArray(g) && g.length === 2) : [];
    if (games.length) {
      games.forEach(([h, a]) => {
        h = parseInt(h) || 0; a = parseInt(a) || 0; hp += h; ap += a;
        if (h > a) hs++; else if (a > h) as++;
      });
    } else if (s.home_sets != null || s.away_sets != null) {
      hs = parseInt(s.home_sets) || 0; as = parseInt(s.away_sets) || 0;
    } else if (typeof s.score === "string" && /^\d+\s*[-－]\s*\d+$/.test(s.score)) {
      const p = s.score.split(/[-－]/).map(x => parseInt(x) || 0); hs = p[0]; as = p[1];
    }
    let w = (s.winner === "home" || s.winner === "away") ? s.winner : (hs > as ? "home" : as > hs ? "away" : "");
    if (w === "home") homeWins++; else if (w === "away") awayWins++;
    homeSets += hs; awaySets += as; homePts += hp; awayPts += ap;
    return { ...s, home_sets: hs, away_sets: as, home_pts: hp, away_pts: ap, winner: w };
  });
  return {
    slots, home_wins: homeWins, away_wins: awayWins,
    home_sets: homeSets, away_sets: awaySets, home_pts: homePts, away_pts: awayPts,
    winner: homeWins > awayWins ? "home" : awayWins > homeWins ? "away" : "",
  };
}

// 個人戦(単一試合)のリーグ集計。tie_results が無い試合から home(選手1)/away(選手2)視点の
// セット数・総得点・勝敗を求める。セットは sets_json(選手1視点 [p1,p2])から、無ければ winner_sets/
// loser_sets を勝敗で割当(得点は不明=0)。summarizeTie と同じ返り値形状(slots は空=個人戦印)。
function _singlesSummary(m) {
  let sets = [];
  try { sets = Array.isArray(m.sets) ? m.sets : JSON.parse(m.sets_json || "[]"); } catch (e) { sets = []; }
  let hs = 0, as = 0, hp = 0, ap = 0;
  sets.forEach(g => {
    if (Array.isArray(g) && g.length === 2) {
      const h = parseInt(g[0]) || 0, a = parseInt(g[1]) || 0;
      hp += h; ap += a; if (h > a) hs++; else if (a > h) as++;
    }
  });
  const p1Won = !!m.winner_name && m.winner_name === m.player1_name && m.winner_name !== m.player2_name;
  const p2Won = !!m.winner_name && m.winner_name === m.player2_name && m.winner_name !== m.player1_name;
  if (!hs && !as) {   // セット内訳なし(直接スコア入力): winner_sets/loser_sets を勝敗で割当
    const ws = parseInt(m.winner_sets) || 0, ls = parseInt(m.loser_sets) || 0;
    if (p1Won) { hs = ws; as = ls; } else if (p2Won) { hs = ls; as = ws; }
  }
  return { slots: [], home_wins: p1Won ? 1 : 0, away_wins: p2Won ? 1 : 0,
    home_sets: hs, away_sets: as, home_pts: hp, away_pts: ap,
    winner: p1Won ? "home" : p2Won ? "away" : "" };
}

// 団体戦の「勝者指定(winner_slot/winner_id)」と「星取内訳(tie_results)」の矛盾を検出する防御。
// クライアントは内訳から勝者を導くため通常一致するが、入力ミスや別経路だとブラケット進出と
// 対戦詳細/順位表が恒久的に食い違う。矛盾時はエラー文字列を返し、呼出側が書込み前に reject する。
// 引分/未確定(home_wins===away_wins)や winner未解決のときは null(=本体の勝者解決に委ねる)。
// home=slot1=player1 / away=slot2=player2。
function tieWinnerConflict(m, data) {
  if (!data || data.tie_results === undefined) return null;
  const arr = typeof data.tie_results === "string"
    ? _parseTieResults(data.tie_results)
    : (Array.isArray(data.tie_results) ? data.tie_results : []);
  if (!Array.isArray(arr) || !arr.length) return null;          // 直接チームスコア([])は対象外
  const sum = summarizeTie(arr);
  if (!sum || sum.home_wins === sum.away_wins) return null;     // 引分/未確定は winner_slot に委ねる
  const tieSlot = sum.home_wins > sum.away_wins ? 1 : 2;
  const slot = data.winner_slot === 1 ? 1 : data.winner_slot === 2 ? 2 :
    (data.winner_id != null && data.winner_id === m.player1_id) ? 1 :
    (data.winner_id != null && data.winner_id === m.player2_id) ? 2 : 0;
  if (!slot || slot === tieSlot) return null;
  const nm = s => (s === 1 ? (m.player1_name || "home") : (m.player2_name || "away"));
  return "団体戦の星取(内訳)と勝者指定が矛盾しています(内訳=" + nm(tieSlot) +
    "の勝ち / 指定=" + nm(slot) + "の勝ち)。内訳または勝者を見直してください。";
}

// 団体戦オーダー(出場選手)の連続マッチ禁止検証 (KTTAルール: 同一選手は隣接2マッチに連続出場不可)。
// tie_results に home_players/away_players が1件でも入っているときだけ判定する
// (選手名なし=紙運用は従来どおり素通し)。force 指定時はスキップ(運営の最終判断を残す)。
// 違反があれば violations 配列を返す。なければ null。
function tieOrderViolations(m, data) {
  if (data.tie_results === undefined || data.force === true) return null;
  const arr = typeof data.tie_results === "string"
    ? _parseTieResults(data.tie_results)
    : (Array.isArray(data.tie_results) ? data.tie_results : []);
  if (!arr.some(e => e && ((Array.isArray(e.home_players) && e.home_players.length) ||
                           (Array.isArray(e.away_players) && e.away_players.length)))) return null;
  const t = stmts.getTournament.get(m.tournament_id);
  let cfg = [];
  try {
    const c = typeof (t && t.event_config) === "string"
      ? JSON.parse(t.event_config || "[]") : ((t && t.event_config) || []);
    cfg = Array.isArray(c) ? c : [];
  } catch (_) { /* 壊れた設定は判定不能=スキップ */ }
  const evCfg = cfg.find(e => e && e.name === m.event);
  const v = TTTieOrder.validateTieOrder(evCfg ? evCfg.tie_format : "", arr);
  return v.length ? v : null;
}

// 得失差(取得-失)の降順比較。KTTA正式規則のタイブレーク用。
// 取得0・失0(=未消化チーム)は実際に戦って負けたチームより下位に置く。
// 未消化同士は 0(同率)として次のタイブレーク(総得点)へ委ねる。
function cmpDiffDesc(aw, al, bw, bl) {
  const aNone = aw === 0 && al === 0;
  const bNone = bw === 0 && bl === 0;
  if (aNone && bNone) return 0;
  if (aNone) return 1;    // a が未消化 → 下位
  if (bNone) return -1;   // b が未消化 → 下位
  return (bw - bl) - (aw - al);   // 得失差の降順
}

// 円卓法で総当たりの巡(round)を生成。各巡は [home,away] ペアの配列。奇数はBYE。
function roundRobinRounds(teams) {
  const arr = teams.slice();
  if (arr.length % 2 === 1) arr.push(null); // BYE枠
  const n = arr.length, rounds = [];
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i], b = arr[n - 1 - i];
      if (a && b) pairs.push(r % 2 === 0 ? [a, b] : [b, a]); // home/away を巡ごとに入替え
    }
    rounds.push(pairs);
    arr.splice(1, 0, arr.pop()); // 先頭固定で回転
  }
  return rounds;
}

// 団体リーグ(総当たり)を生成。opts: { num_blocks, assignments:{entrantId:block}, regenerate, force }
function generateTeamLeague(tournamentId, event, opts = {}) {
  // 破壊的再生成ガード: 生成は常にリーグ対戦を置換する。結果入力済みなら force 無しで作り直さない。
  const g = _destructiveGuard(tournamentId, event, opts.force, "リーグを生成(作り直し)");
  if (g) return g;
  let teams = opts.leagueTeams || entrantStmts.listByEvent.all(tournamentId, event);
  if (!opts.include_all_status) teams = teams.filter(e => (e.status || "confirmed") === "confirmed");
  if (teams.length < 2) return { error: "リーグには2チーム以上必要です", count: teams.length };
  teams.sort((a, b) => ((a.seed || 9999) - (b.seed || 9999)) ||
    (a.furigana || a.team || a.name || "").localeCompare(b.furigana || b.team || b.name || "", "ja"));

  // ブロック割当: 明示(assignments)優先、無ければ num_blocks にシードをスネーク分配
  const LABELS = "ABCDEFGHIJKLMNOP".split("");
  const assign = {};
  if (opts.assignments && Object.keys(opts.assignments).length) {
    teams.forEach(t => { assign[t.id] = String(opts.assignments[t.id] || "A").toUpperCase(); });
  } else {
    const nb = Math.max(1, Math.min(16, parseInt(opts.num_blocks) || 1));
    teams.forEach((t, i) => {
      const cycle = Math.floor(i / nb), pos = i % nb;
      assign[t.id] = LABELS[(cycle % 2 === 0) ? pos : (nb - 1 - pos)]; // スネークでシードを分散
    });
    // 所属分散(best-effort): 同一基部(正規化)のチーム(例 北陽A/北陽B)が同ブロックに固まらないよう、
    // ブロック間swapで散らす。1回のswapはブロックサイズを保ち(シードバランス維持)、新たな同基部衝突を
    // 作らないターゲットに限定=衝突を確実に1件ずつ減らす。分離不能(同基部がブロック数超)なら残す。
    if (nb >= 2) {
      const baseOf = (t) => _normClub(t.team || t.name || "");
      for (let pass = 0; pass < 8; pass++) {
        const byB = {}; teams.forEach(t => { (byB[assign[t.id]] = byB[assign[t.id]] || []).push(t); });
        let improved = false;
        outer:
        for (const [blk, ts] of Object.entries(byB)) {
          const cnt = {}; ts.forEach(t => { const b = baseOf(t); if (b) cnt[b] = (cnt[b] || 0) + 1; });
          for (const t of ts) {
            const b = baseOf(t);
            if (!b || cnt[b] < 2) continue;                       // 同基部が重複しているチームtだけ動かす
            for (const [blk2, ts2] of Object.entries(byB)) {
              if (blk2 === blk) continue;
              for (const u of ts2) {
                const ub = baseOf(u);
                const blk2HasB = ts2.some(x => x !== u && baseOf(x) === b);   // 移動先に既に基部b(=解消しない)
                const blkHasUb = ub && ts.some(x => x !== t && baseOf(x) === ub); // 提供元が基部ubの衝突に
                if (!blk2HasB && !blkHasUb) { assign[t.id] = blk2; assign[u.id] = blk; improved = true; break outer; }
              }
            }
          }
        }
        if (!improved) break;
      }
    }
  }
  const byBlock = {};
  teams.forEach(t => { const b = assign[t.id] || "A"; (byBlock[b] = byBlock[b] || []).push(t); });
  const thin = Object.entries(byBlock).filter(([, ts]) => ts.length < 2).map(([b]) => b);
  if (thin.length) return { error: "各ブロックに2チーム以上必要です(不足ブロック: " + thin.join(",") + ")" };

  const nameOf = (t) => t.display_name || t.team || t.name || "?";
  const txn = sqlite.transaction(() => {
    // リーグ生成は常に「置換」(冪等)。regenerate 未指定でDB直叩きしても重複挿入しない。
    sqlite.prepare("DELETE FROM matches WHERE tournament_id=? AND event=? AND league_block!=''").run(tournamentId, event);
    let created = 0;
    Object.keys(byBlock).sort().forEach(block => {
      const blockTeams = byBlock[block];
      blockTeams.forEach(t => sqlite.prepare("UPDATE entrants SET block=? WHERE id=?").run(block, t.id));
      roundRobinRounds(blockTeams).forEach((pairs, ri) => {
        pairs.forEach((pair, pi) => {
          const [home, away] = pair;
          const id = uid();
          opStmts.insertFullMatch.run({
            id, tournament_id: tournamentId, event: event || "",
            round: "予選リーグ", round_order: getRoundOrder("予選リーグ"),
            match_no: created + 1, match_label: block + "-" + (ri + 1) + "-" + (pi + 1),
            winner_id: null, loser_id: null, winner_name: "", loser_name: "", winner_team: "", loser_team: "",
            sets_json: "[]", winner_sets: 0, loser_sets: 0, played_at: "", note: "",
            status: "pending", table_no: 0, referee_id: null, referee_name: "",
            player1_id: null, player2_id: null,
            player1_name: nameOf(home), player2_name: nameOf(away),
            player1_team: home.team || "", player2_team: away.team || "",
            next_match_id: null, next_slot: 1, called_at: "", started_at: "", finished_at: "",
            bracket_pos: pi, bracket_round: 0,
            player1_entrant_id: home.id, player2_entrant_id: away.id,
          });
          sqlite.prepare("UPDATE matches SET league_block=?, league_round=? WHERE id=?").run(block, ri + 1, id);
          created++;
        });
      });
    });
    return created;
  });
  const created = txn();
  return { success: true, event, blocks: Object.keys(byBlock).length, total_matches: created, teams: teams.length };
}

// 団体リーグの順位を算出(派生・読取専用。matches を集計するだけで行は変更しない)。
// 順位(KTTAルール): 勝敗数(勝った対戦数) → セット得失差(Σ取得-Σ失) → 総得点(Σ取得点) → 同率は抽選フラグ。
// 直接対決は使用しない。block 省略時は全ブロックを返す(blocks:{A:[…],B:[…]})。
function computeLeagueStandings(tournamentId, event, block) {
  const blocksStmt = block
    ? sqlite.prepare("SELECT DISTINCT league_block AS b FROM matches WHERE tournament_id=? AND event=? AND league_block=?")
    : sqlite.prepare("SELECT DISTINCT league_block AS b FROM matches WHERE tournament_id=? AND event=? AND league_block!=''");
  const blockRows = block ? blocksStmt.all(tournamentId, event, block) : blocksStmt.all(tournamentId, event);
  const result = {};
  blockRows.map(r => r.b).filter(Boolean).sort().forEach(bk => {
    const teams = {};
    const ensure = (eid, name) => {
      const key = eid || ("name:" + name);
      if (!teams[key]) teams[key] = { entrant_id: eid || null, team_name: name || "?",
        wins: 0, losses: 0, draws: 0, played: 0, sets_won: 0, sets_lost: 0, pts_won: 0, pts_lost: 0 };
      return teams[key];
    };
    // ブロック所属を先に登録(未消化でも順位表に出す)。表示名は name 優先=団体はチーム名・個人は選手名。
    // (試合側の ensure は player1_name を使うため、name 優先にすると個人戦でも表示が一致する)
    sqlite.prepare("SELECT id, team, name, tiebreak_rank FROM entrants WHERE tournament_id=? AND event=? AND block=?")
      .all(tournamentId, event, bk).forEach(e => { ensure(e.id, e.name || e.team).tiebreak_rank = e.tiebreak_rank || 0; });
    const matches = sqlite.prepare(`SELECT * FROM matches WHERE tournament_id=? AND event=? AND league_block=?
      AND status='completed' AND COALESCE(is_walkover,0)=0`).all(tournamentId, event, bk);
    matches.forEach(m => {
      // 団体(tie_results)は内訳から、個人戦(単一試合)は試合自体からセット/得点を集計。
      const tie = _parseTieResults(m.tie_results);
      const sum = (Array.isArray(tie) && tie.length) ? summarizeTie(tie) : _singlesSummary(m);
      const t1 = ensure(m.player1_entrant_id, m.player1_name);
      const t2 = ensure(m.player2_entrant_id, m.player2_name);
      t1.played++; t2.played++;
      t1.sets_won += sum.home_sets; t1.sets_lost += sum.away_sets; t1.pts_won += sum.home_pts; t1.pts_lost += sum.away_pts;
      t2.sets_won += sum.away_sets; t2.sets_lost += sum.home_sets; t2.pts_won += sum.away_pts; t2.pts_lost += sum.home_pts;
      // 勝敗は団体スコア(個別試合の勝ち数)を正とする。内訳が無い直接スコア入力のみ winner_name にフォールバック。
      // これで偶数フォーマットの引き分け(2-2)が draws として正しく集計され、editMatch等での winner_name 単独書換とも齟齬しない。
      const hasTie = sum.slots.length > 0;
      const homeWon = hasTie ? (sum.home_wins > sum.away_wins) : (!!m.winner_name && m.winner_name === m.player1_name && m.winner_name !== m.player2_name);
      const awayWon = hasTie ? (sum.away_wins > sum.home_wins) : (!!m.winner_name && m.winner_name === m.player2_name && m.winner_name !== m.player1_name);
      if (homeWon && !awayWon) { t1.wins++; t2.losses++; }
      else if (awayWon && !homeWon) { t2.wins++; t1.losses++; }
      else { t1.draws++; t2.draws++; }
    });
    // 率は「失0」のとき算出不能(∞ or データ無し) → null。表示は星取表側が生カウントから ∞/— を出し分ける。
    const rateOf = (won, lost) => lost === 0 ? null : +(won / lost).toFixed(3);
    if (event === "くしろリーグ 団体戦") {
      const tieRank = sqlite.prepare("SELECT tiebreak_rank FROM entrants WHERE tournament_id=? AND id=?");
      for (const team of Object.values(teams)) team.tiebreak_rank = tieRank.get(tournamentId,team.entrant_id)?.tiebreak_rank || 0;
    }
    const arr = Object.values(teams).map(t => ({
      ...t,
      set_diff: t.sets_won - t.sets_lost, pts_diff: t.pts_won - t.pts_lost,
      // null=データ無し(0-0/未消化)。Infinity=失0かつ取得>0(JSONでは大きな数)。表示は星取表側で整える。
      set_rate: rateOf(t.sets_won, t.sets_lost), pts_rate: rateOf(t.pts_won, t.pts_lost),
    }));
    arr.sort((a, b) =>
      (b.wins - a.wins) ||
      cmpDiffDesc(a.sets_won, a.sets_lost, b.sets_won, b.sets_lost) ||
      (b.pts_won - a.pts_won) ||
      String(a.team_name).localeCompare(String(b.team_name), "ja"));
    // 同順位: 勝敗数・セット得失差・総得点がすべて同じ。抽選フラグは「両者とも1試合以上消化」のときだけ付ける
    // (未消化 0-0 同士に「順位は抽選」と公開表示してしまうのを防ぐ)。
    const sameKey = (x, y) => (x.wins === y.wins) &&
      cmpDiffDesc(x.sets_won, x.sets_lost, y.sets_won, y.sets_lost) === 0 &&
      x.pts_won === y.pts_won;
    let rank = 0;
    arr.forEach((t, i) => { if (i === 0 || !sameKey(t, arr[i - 1])) rank = i + 1; t.rank = rank; });
    arr.forEach((t) => {
      const grp = arr.filter(x => x.rank === t.rank);
      t.tiebreak = (grp.length > 1 && grp.every(x => x.played > 0)) ? "抽選" : "";
    });
    // 同率抽選の確定: 同率グループ全員に tiebreak_rank(手動入力の抽選結果・重複なし)が入っていれば、
    // グループ内をその順に並べ替えて順位を確定(rank r..r+k-1)し「抽選済」を付ける。
    // 上位判定(勝敗/セット得失差/総得点)は覆さない=グループ内の並びにのみ作用。部分入力は未確定のまま。
    for (let i = 0; i < arr.length;) {
      let j = i; while (j < arr.length && arr[j].rank === arr[i].rank) j++;
      const grp = arr.slice(i, j);
      if (grp.length > 1 && grp[0].tiebreak === "抽選") {
        const tbs = grp.map(x => parseInt(x.tiebreak_rank) || 0);
        if (tbs.every(v => v > 0) && new Set(tbs).size === grp.length) {
          const base = grp[0].rank;
          grp.sort((a, b) => (parseInt(a.tiebreak_rank) || 0) - (parseInt(b.tiebreak_rank) || 0));
          grp.forEach((t, k) => { arr[i + k] = t; t.rank = base + k; t.tiebreak = "抽選済"; });
        }
      }
      i = j;
    }
    result[bk] = arr;
  });
  return block ? (result[block] || []) : result;
}

// リーグ戦(league_blockあり)の種目名一覧(順位表Excel等の対象列挙用)
function listLeagueEvents(tournamentId) {
  return sqlite.prepare("SELECT DISTINCT event FROM matches WHERE tournament_id=? AND league_block!=''")
    .all(tournamentId).map(r => r.event).filter(Boolean).sort();
}

// リーグ同率の抽選結果(手動確定順位)を保存。ranks = { entrantId: 1..k }(同率グループ内の抽選順)。
// 0/null で解除。対象 entrant が大会+種目に属することを検証してから書き込む。
function setLeagueTiebreak(tournamentId, event, ranks) {
  if (!ranks || typeof ranks !== "object") return { error: "ranks(entrantId→順位)が必要です" };
  const ids = Object.keys(ranks);
  if (!ids.length) return { error: "対象がありません" };
  const own = sqlite.prepare("SELECT id FROM entrants WHERE id=? AND tournament_id=? AND event=?");
  for (const id of ids) {
    if (!own.get(id, tournamentId, event)) return { error: "対象外の選手/チームが含まれています: " + id };
  }
  const upd = sqlite.prepare("UPDATE entrants SET tiebreak_rank=?, updated_at=datetime('now','localtime') WHERE id=?");
  const txn = sqlite.transaction(() => {
    ids.forEach(id => upd.run(Math.max(0, Math.min(99, parseInt(ranks[id]) || 0)), id));
  });
  txn();
  return { ok: true, updated: ids.length };
}

// 予選リーグ→決勝トーナメント通過処理(KTTA formats.md)。予選の順位から通過者を確定し、
// 決勝Tを「新種目」として生成する=既存のブラケット機構(生成/進行/描画/Excel)にそのまま載る。
//   mode='top'   : 各ブロック上位 advance_n 名を集めて1つの決勝T(srcEvent+" 決勝T")。
//   mode='byrank': 各ブロックの同順位を集めて順位別T(srcEvent+" 1位T"/" 2位T"…)を rank ごとに生成。
// 通過者は seed=リーグ実績順(勝→セット得失差→総得点)で標準配置=外/中シードで山が割れる(主催の調整余地は残す)。
// 決勝Tは event_config に追加(admin種目セレクタ用)。冪等: 生成先種目の既存 entrants/matches を置換
// (結果入力済みは _destructiveGuard が force 無しでブロック)。
function generateLeaguePlayoff(tournamentId, srcEvent, opts = {}) {
  opts = opts || {};
  // 再帰ガード: 生成済みの決勝T/順位別T種目を元にさらに決勝Tを作らせない(「〜決勝T 決勝T」防止)
  if (/(決勝T|\d+位T)\s*$/.test(String(srcEvent || ""))) {
    return { error: "決勝T・順位別トーナメントからは再生成できません。元の予選リーグ種目を指定してください" };
  }
  const mode = opts.mode === "byrank" ? "byrank" : "top";
  const advanceN = Math.max(1, Math.min(8, parseInt(opts.advance_n) || 1));
  const standings = computeLeagueStandings(tournamentId, srcEvent);
  const blocks = Object.keys(standings).filter(b => (standings[b] || []).length).sort();
  if (!blocks.length) return { error: "予選リーグの結果が見つかりません(先にリーグを生成・入力してください)" };

  const warnings = [];
  // seed用の強さ比較(降順): 勝→セット得失差→総得点。KTTA順位規則と同順(直接対決は不使用)。
  const strengthCmp = (a, b) => (b.wins - a.wins) ||
    ((b.sets_won - b.sets_lost) - (a.sets_won - a.sets_lost)) || (b.pts_won - a.pts_won);
  const evName = (suffix) => srcEvent + " " + suffix;
  const targets = [];  // [{ event, entries:[{ row, block, blockRank, seed }] }]

  if (mode === "top") {
    const quals = [];
    blocks.forEach(bk => {
      const arr = standings[bk];
      if (arr.length > advanceN && arr[advanceN - 1] && arr[advanceN] &&
          arr[advanceN - 1].rank === arr[advanceN].rank) {
        warnings.push("ブロック" + bk + ": " + advanceN + "位が同順位(抽選)で通過者が未確定。上位行を暫定採用");
      }
      arr.slice(0, advanceN).forEach((row, i) => {
        if (row.played === 0) warnings.push("ブロック" + bk + ": " + (i + 1) + "位が未消化(暫定順位)");
        quals.push({ row, block: bk, blockRank: i + 1 });
      });
    });
    if (quals.length < 2) return { error: "決勝Tには2名以上の通過者が必要です(通過者" + quals.length + "名)" };
    // 1位群→2位群…の順、各群内は実績順=1位群が上位シード。同ブロックは山が分かれるよう散る。
    quals.sort((a, b) => (a.blockRank - b.blockRank) || strengthCmp(a.row, b.row));
    targets.push({ event: evName("決勝T"), entries: quals.map((q, i) => ({ ...q, seed: i + 1 })) });
  } else {
    for (let r = 1; r <= advanceN; r++) {
      const group = [];
      blocks.forEach(bk => {
        const row = standings[bk][r - 1];   // r 番目の行(同率も行順)
        if (row) { if (row.played === 0) warnings.push("ブロック" + bk + ": " + r + "位が未消化(暫定順位)"); group.push({ row, block: bk, blockRank: r }); }
      });
      if (group.length < 2) { warnings.push(r + "位トーナメント: 通過者" + group.length + "名で生成をスキップ"); continue; }
      group.sort((a, b) => strengthCmp(a.row, b.row));
      targets.push({ event: evName(r + "位T"), entries: group.map((g, i) => ({ ...g, seed: i + 1 })) });
    }
    if (!targets.length) return { error: "順位別トーナメントの対象がありません(各ブロック同順位が2名以上必要)" };
  }

  // 破壊ガード: 生成先種目に結果入力済みがあれば force 無しで作り直さない。
  for (const tg of targets) {
    const guard = _destructiveGuard(tournamentId, tg.event, opts.force, "決勝Tを生成(作り直し)");
    if (guard) return guard;
  }

  const txn = sqlite.transaction(() => {
    const t = getTournament(tournamentId);
    let cfg = [];
    try { cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); } catch (e) { cfg = []; }
    const srcCfg = cfg.find(c => c && c.name === srcEvent) || {};
    for (const tg of targets) {
      if (!cfg.some(c => c && c.name === tg.event)) {
        cfg.push({ name: tg.event, type: srcCfg.type || "singles", fee: 0, note: "予選リーグからの決勝トーナメント" });
      }
      sqlite.prepare("DELETE FROM matches WHERE tournament_id=? AND event=?").run(tournamentId, tg.event);
      sqlite.prepare("DELETE FROM entrants WHERE tournament_id=? AND event=?").run(tournamentId, tg.event);
      // 決勝Tの作り直しは entrant を新IDで作り直す=既存シートの席が旧IDを指し全BYE化する(案B 2-5)。
      // 古いシート行を消して、直後の migrateBracketSheets(この大会だけ)が新しい木から作り直せるようにする。
      sqlite.prepare("DELETE FROM bracket_sheets WHERE tournament_id=? AND event=?").run(tournamentId, tg.event);
      tg.entries.forEach(en => {
        createEntrant({
          tournament_id: tournamentId, event: tg.event, seed: en.seed,
          name: en.row.team_name, team: en.row.team_name, status: "confirmed",
          note: srcEvent + " " + en.block + "ブロック" + en.blockRank + "位",
        });
      });
    }
    sqlite.prepare("UPDATE tournaments SET event_config=? WHERE id=?").run(JSON.stringify(cfg), tournamentId);
  });
  txn();

  const created = [];
  for (const tg of targets) {
    const r = generateBracket(tournamentId, tg.event, { regenerate: true, force: true });
    if (r && r.error) return { error: "決勝T(" + tg.event + ")の生成に失敗: " + r.error };
    created.push({ event: tg.event, entrants: tg.entries.length });
  }
  return { ok: true, mode, advance_n: advanceN, created, warnings };
}

// 団体リーグの対戦結果一覧(星取表/交差表の描画用)。完了対戦は home/away のセット・得点・勝敗を含む。
function getLeagueMatchResults(tournamentId, event, block) {
  const where = block ? "tournament_id=? AND event=? AND league_block=?"
    : "tournament_id=? AND event=? AND league_block!=''";
  const args = block ? [tournamentId, event, block] : [tournamentId, event];
  return sqlite.prepare(`SELECT * FROM matches WHERE ${where} ORDER BY league_block, league_round, bracket_pos`)
    .all(...args).map(m => {
      const done = m.status === "completed" && !m.is_walkover;
      const sum = done ? summarizeTie(_parseTieResults(m.tie_results)) : null;
      const hasTie = !!(sum && sum.slots.length);
      // 内訳があれば team score を正に、無ければ(直接スコア入力)winner_sets/loser_sets をフォールバック。
      let p1w = sum ? sum.home_wins : 0, p2w = sum ? sum.away_wins : 0, winner = "";
      if (done) {
        if (hasTie) winner = p1w > p2w ? "p1" : p2w > p1w ? "p2" : "";
        else { // 直接スコア入力: 内訳なし。winner_name と winner_sets/loser_sets から復元
          const p1Win = !!m.winner_name && m.winner_name === m.player1_name && m.winner_name !== m.player2_name;
          winner = p1Win ? "p1" : (!!m.winner_name && m.winner_name === m.player2_name) ? "p2" : "";
          const hi = Math.max(m.winner_sets || 0, m.loser_sets || 0), lo = Math.min(m.winner_sets || 0, m.loser_sets || 0);
          if (winner === "p1") { p1w = hi; p2w = lo; } else if (winner === "p2") { p1w = lo; p2w = hi; }
        }
      }
      return {
        id: m.id, block: m.league_block, round: m.league_round, label: m.match_label, status: m.status, done,
        // 進行中(コート上)はセットカウント速報を添付(星取表セルが「● 2-1」を出す。表示専用・確定値と無関係)
        live: m.status === "on_table" ? parseLiveScore(m.live_sets_json) : undefined,
        p1_id: m.player1_entrant_id, p1_name: m.player1_name, p2_id: m.player2_entrant_id, p2_name: m.player2_name,
        winner, team_score: done ? (Math.max(p1w, p2w) + "-" + Math.min(p1w, p2w)) : "",
        p1_wins: p1w, p2_wins: p2w,
        p1_sets: sum ? sum.home_sets : 0, p2_sets: sum ? sum.away_sets : 0,
        p1_pts: sum ? sum.home_pts : 0, p2_pts: sum ? sum.away_pts : 0,
        // 公開エンドポイント: 必要なフィールドだけ射影(slotを ...s で素通しせず、将来/旧データに
        // home_name/away_name 等の個人名が紛れても公開に漏らさない=PII防御)。
        tie_results: sum ? sum.slots.map(s => ({
          slot: s.slot, type: s.type, winner: s.winner,
          home_sets: s.home_sets, away_sets: s.away_sets, walkover: !!s.walkover,
        })) : [],
      };
    });
}

// ════════════════════════════════════════════════════════════════════
// 釧路リーグ — 部別(division)の昇降格振り分け提案(前回大会の各部順位→今回の部)
// ════════════════════════════════════════════════════════════════════
// 前回大会の団体リーグ各部(league_block=部番号)の順位から、今回の部を提案する。
// ルール: 1..promote_top位 → 1つ上の部(昇格)、relegate_from位以上 → 1つ下の部(降格)、その間 → 残留。
// 前回チーム名で今回エントラントを正規化照合。前回結果が無いチームは status:"new"(提案なし=運営が手動指定)。
// ※提案はあくまで素のルール値。退会・新規・定員(5〜6)の調整は運営が UI 上で手動で行う前提。
function computePromotionSuggestion(prevTournamentId, prevEvent, currentEntrants, opts = {}) {
  const promoteTop = parseInt(opts.promote_top) || 2;
  const relegateFrom = parseInt(opts.relegate_from) || 4;
  const norm = (s) => String(s || "").replace(/[\s　・,，.．]/g, "").toLowerCase();
  const prevStandings = computeLeagueStandings(prevTournamentId, prevEvent); // {block: [teams]}
  const prevByName = {};
  let maxDiv = 1;
  Object.entries(prevStandings || {}).forEach(([block, teams]) => {
    const div = parseInt(block);
    if (!Number.isFinite(div) || div < 1) return; // 部番号(数値)でないブロックは対象外
    maxDiv = Math.max(maxDiv, div);
    (teams || []).forEach(t => { prevByName[norm(t.team_name)] = { division: div, rank: t.rank, played: t.played }; });
  });
  const suggestions = (currentEntrants || []).map(e => {
    const name = e.team || e.name || "";
    const prev = prevByName[norm(name)];
    if (!prev || !prev.division) {
      return { entrant_id: e.id, team_name: name, status: "new",
        prev_division: null, prev_rank: null, suggested_division: null, move: null };
    }
    let sd = prev.division, move = "stay";
    if (prev.rank <= promoteTop && prev.division > 1) { sd = prev.division - 1; move = "promote"; }
    else if (prev.rank >= relegateFrom) { sd = Math.min(maxDiv, prev.division + 1); move = (sd > prev.division ? "relegate" : "stay"); }
    return { entrant_id: e.id, team_name: name, status: "returning",
      prev_division: prev.division, prev_rank: prev.rank, suggested_division: String(sd), move };
  });
  // 前回参加で今回エントリが見当たらないチーム(退会の可能性)= 部の空き要因として参考提示
  const currentNames = new Set((currentEntrants || []).map(e => norm(e.team || e.name)));
  const missing = Object.entries(prevByName)
    .filter(([k]) => !currentNames.has(k))
    .map(([, v]) => v);
  return {
    max_division: maxDiv, promote_top: promoteTop, relegate_from: relegateFrom,
    suggestions,
    missing_count: missing.length,
    returning_count: suggestions.filter(s => s.status === "returning").length,
    new_count: suggestions.filter(s => s.status === "new").length,
  };
}

// 次の試合へ勝者をセット（次の試合の player1 or player2 を埋める）
function advanceWinnerInline(nextMatchId, slot, player) {
  const nm = stmts.getMatch.get(nextMatchId);
  if (!nm) return;
  const pid = player.id || player.winner_id || null;
  const pname = player.name || player.winner_name || "";
  const pteam = player.team || player.winner_team || "";
  const pentrant = player.entrant_id || player.player1_entrant_id || player.player2_entrant_id || null;
  if (nm.status === "completed" || nm.status === "on_table") {
    const existingId = slot === 1 ? nm.player1_id : nm.player2_id;
    const existingEntrant = slot === 1 ? nm.player1_entrant_id : nm.player2_entrant_id;
    const existingName = slot === 1 ? nm.player1_name : nm.player2_name;
    const samePlayer = existingId && pid ? existingId === pid :
      existingEntrant && pentrant ? existingEntrant === pentrant : existingName === pname;
    // 紙の結果を先に取り込んだ次戦へ再進出しても、結果・Elo・進行状態を巻き戻さない。
    if (samePlayer) return;
    throw new Error("先の試合が進行中または終了済みのため、出場者を変更できません");
  }
  if (slot === 1) {
    opStmts.setSlot1.run(pid, pname, pteam, nm.player2_name || "", nextMatchId);
    if (pentrant) sqlite.prepare(`UPDATE matches SET player1_entrant_id=? WHERE id=?`).run(pentrant, nextMatchId);
  } else {
    opStmts.setSlot2.run(pid, pname, pteam, nm.player1_name || "", nextMatchId);
    if (pentrant) sqlite.prepare(`UPDATE matches SET player2_entrant_id=? WHERE id=?`).run(pentrant, nextMatchId);
  }
  // 両者揃ったか確認
  const updated = stmts.getMatch.get(nextMatchId);
  if (updated.player1_name && updated.player2_name &&
      updated.player1_name !== "BYE" && updated.player2_name !== "BYE" &&
      updated.status === "waiting") {
    opStmts.setStatus.run("pending", nextMatchId);
  }
  // 片方BYEの場合は自動進行
  if (updated.player1_name === "BYE" && updated.player2_name === "BYE") {
    finishMatchInternal(nextMatchId, { both_absent: true, sets: [], auto: true });
  } else if (updated.player1_name === "BYE" && updated.player2_name && updated.player2_name !== "BYE") {
    finishMatchInternal(nextMatchId, { winner_slot: 2, sets: [], auto: true });
  } else if (updated.player2_name === "BYE" && updated.player1_name && updated.player1_name !== "BYE") {
    finishMatchInternal(nextMatchId, { winner_slot: 1, sets: [], auto: true });
  }
}

// 内部用: 試合終了処理＋勝者を次へ進める＋敗者を審判プールへ
function finishMatchInternal(matchId, data, correcting = false) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return null;
  // entrant_id も携えて勝者・敗者を構築
  const p1 = { id: m.player1_id, entrant_id: m.player1_entrant_id, name: m.player1_name, team: m.player1_team };
  const p2 = { id: m.player2_id, entrant_id: m.player2_entrant_id, name: m.player2_name, team: m.player2_team };
  let winner, loser;
  if (data.both_absent === true) { winner = {}; loser = {}; }
  else if (data.winner_slot === 1) { winner = p1; loser = p2; }
  else if (data.winner_slot === 2) { winner = p2; loser = p1; }
  // winner_id は実プレイヤーに一致する場合のみ採用。どちらにも一致しなければ
  // 黙って player2 を勝者にせず null を返す(誤った勝者記録/ブラケット破壊を防ぐ)。
  else if (data.winner_id != null && data.winner_id === m.player1_id) { winner = p1; loser = p2; }
  else if (data.winner_id != null && data.winner_id === m.player2_id) { winner = p2; loser = p1; }
  else return null;

  // sets 集計や冪等判定で「勝者が p1 側か」を使う。player_id が両方 null の entrant ブラケットでは
  // m.player1_id===winner.id が null===null で誤判定するため、解決済みの winner 参照そのもので判定する。
  const winnerIsP1 = (winner === p1);

  // 団体戦: 星取内訳と勝者指定が矛盾するなら書込み前に弾く(ブラケットと表示の恒久的な食い違いを防ぐ)。
  const tieErr = tieWinnerConflict(m, data);
  if (tieErr) return { error: tieErr, tie_mismatch: true };

  // 団体戦: オーダーの連続マッチ禁止違反は書込み前に弾く(force で強制保存可)。
  const orderV = tieOrderViolations(m, data);
  if (orderV) {
    return { error: orderV.map(TTTieOrder.describeViolation).join(" / ") +
      "。オーダーを見直すか、強制保存してください。", needs_force: true, violations: orderV };
  }

  // 冪等ガード: 既に「同じ勝者」で完了済みなら何もしない。連打/オフライン再送で finish が
  // 2回適用されると二重Elo・勝者の再進出が起きるため(op_id は呼出ごとに新規=連打を防げない)。
  // correctResult は status を pending/on_table に戻してから呼ぶので、ここには該当しない。
  // #21: 同名・player_id=null のentrantブラケットで「別人(同名)の勝ち」を同一視しないよう、
  //      player_id→entrant_id の順で識別子一致を確認し、どちらも無い場合のみ名前一致にフォールバック。
  if (m.status === "completed") {
    // まず「同じ勝者」なら冪等(連打/オフライン再送)で無害に現状を返す。
    const sameWinner = m.winner_name && winner.name === m.winner_name && (
      (winner.id != null && m.winner_id != null) ? (winner.id === m.winner_id) :
      (winner.entrant_id != null && m.winner_entrant_id) ? (winner.entrant_id === m.winner_entrant_id) :
      (winner.id == null && m.winner_id == null));
    if (sameWinner) return m;
    // 別の勝者で確定し直そうとしている = 別端末が先に確定した可能性(同時編集の衝突)。
    // 黙って上書きすると先に入れた結果が消え、ブラケット進出も二重/不整合になり得るので、
    // ここで止めて競合を返す。変更したい時は「修正(correct)」を明示的に使う
    // (correct は status を pending/on_table に戻してから finish を呼ぶのでここには来ない)。
    return {
      conflict: true,
      error: "この試合は既に別の結果で確定されています（他の端末で入力された可能性があります）。最新を確認のうえ、変更する場合は「修正」を使ってください。",
      current: {
        winner_name: m.winner_name, loser_name: m.loser_name,
        winner_sets: m.winner_sets, loser_sets: m.loser_sets, status: m.status,
      },
    };
  }

  // セットスコア集計 (sets は [p1, p2] 視点。勝者が p1 側か p2 側かで数え方を反転)
  const sets = data.sets || [];
  let ws = 0, ls = 0;
  sets.forEach(s => {
    if (Array.isArray(s) && s.length === 2) {
      if (winnerIsP1) {
        if (s[0] > s[1]) ws++; else if (s[1] > s[0]) ls++;
      } else {
        if (s[1] > s[0]) ws++; else if (s[0] > s[1]) ls++;
      }
    }
  });

  // 結果書込み〜次戦への送り込みを1トランザクションに束ねる。途中で throw すると
  // 「完了済みなのに勝者が未進出」という半端なブラケット状態が残るため(correctResult と同じ原子性)。
  // better-sqlite3 のネストは SAVEPOINT なので、再帰(BYE自動進行)や外側 txn からの呼出も安全。
  const applyFinish = sqlite.transaction(() => {
    matchPapers.freezeFormat(m);
  opStmts.setResult.run({
    id: matchId,
    winner_id: winner.id || null,
    loser_id: loser.id || null,
    winner_name: winner.name || "",
    loser_name: loser.name || "",
    winner_team: winner.team || "",
    loser_team: loser.team || "",
    sets_json: JSON.stringify(sets),
    winner_sets: data.winner_sets ?? ws,
    loser_sets: data.loser_sets ?? ls,
  });
  // 不戦勝(W.O.)/BYE は DB戦績・参加記録に算入しないようフラグ
  const isWO = data.both_absent === true || !!data.walkover || winner.name === "BYE" || loser.name === "BYE";
  sqlite.prepare("UPDATE matches SET is_walkover=? WHERE id=?").run(isWO ? 1 : 0, matchId);
  if (m.status==="on_table" && m.table_no>0 && (!correcting || m.referee_turn)) {
    const turn = correcting ? m.referee_turn : sqlite.prepare(
      "SELECT COALESCE(MAX(referee_turn),0)+1 AS n FROM matches WHERE tournament_id=? AND table_no=?"
    ).get(m.tournament_id,m.table_no).n;
    // 過去結果の取込、棄権、団体名そのものからは審判を選ばない。
    const eligible = !isWO && loser.name && !/団体|チーム/.test(m.event) &&
      stmts.getTournament.get(m.tournament_id)?.enforce_referee_rule!==0;
    const standby = !eligible ? 0 : correcting ? m.next_referee : 1;
    sqlite.prepare("UPDATE matches SET referee_turn=?, next_referee=? WHERE id=?").run(turn,standby,matchId);
  }

  // セットカウント速報は確定値に役目を引き継いで消す(completed後に暫定 2-1 が残らない)
  clearLiveScore(matchId);

  // 団体戦(tie)の内訳を保存(指定があれば)。correct 経由でも data.tie_results を渡せば上書きされる。
  // 個人戦の finish では未指定なので既存値を触らない。
  if (data.tie_results !== undefined) {
    const tr = typeof data.tie_results === "string"
      ? data.tie_results : JSON.stringify(data.tie_results || []);
    sqlite.prepare("UPDATE matches SET tie_results=? WHERE id=?").run(tr, matchId);
  }

  // 所要時間 (呼出→結果入力) を自動記録。called_at が無ければ started_at を起点に。
  if (!isWO) {
    try {
      const row = stmts.getMatch.get(matchId);
      const startStr = row && (row.called_at || row.started_at);
      if (startStr && row.finished_at) {
        const t0 = Date.parse(String(startStr).replace(" ", "T"));
        const t1 = Date.parse(String(row.finished_at).replace(" ", "T"));
        const sec = Math.round((t1 - t0) / 1000);
        if (sec > 0 && sec < 24 * 3600) {
          sqlite.prepare("UPDATE matches SET duration_sec=? WHERE id=?").run(sec, matchId);
        }
      }
    } catch (e) { /* 所要時間記録は本処理に影響させない */ }
  }

  // Elo 更新 (不戦勝は除外)。適用した差分を試合行に保存し、訂正/undo/編集で厳密に逆算する。
  let wDelta = 0, lDelta = 0;
  if (!isWO && winner.id && loser.id) {
    const wp = stmts.getPlayer.get(winner.id);
    const lp = stmts.getPlayer.get(loser.id);
    if (wp && lp) {
      const { newWin, newLose } = calcElo(wp.rating, lp.rating);
      wDelta = newWin - wp.rating;
      lDelta = newLose - lp.rating;
      stmts.updateRating.run(newWin, wp.id);
      stmts.updateRating.run(newLose, lp.id);
    }
  }
  // 0 でも必ず上書き (再finish=correct で前回の差分が残らないように)。winner_entrant_id も #21 用に保存。
  sqlite.prepare("UPDATE matches SET winner_rating_delta=?, loser_rating_delta=?, winner_entrant_id=? WHERE id=?")
    .run(wDelta, lDelta, winner.entrant_id || "", matchId);

  // 勝者を次の試合へ
  if (m.next_match_id) {
    advanceWinnerInline(m.next_match_id, m.next_slot, data.both_absent === true ? {name:"BYE"} : winner);
    matchPapers.enqueue(m.next_match_id);
  }
  });
  applyFinish();

  return stmts.getMatch.get(matchId);
}

// ─── シード(BYE)の自動繰り上げ ─────────────────────────────
// 「実選手 vs BYE」の未完了試合を不戦勝処理し、勝者を次の対戦へ自動的に上げる。
// シードで初戦が BYE の選手を、対戦相手の確定を待たずに次戦へ進めるための共通処理。
// ・対象は片側が実選手・もう片側が「明示的な BYE」の試合のみ。
//   空欄("")は前の試合の勝者待ちなので絶対に触らない(誤って繰り上げると実戦を飛ばすため)。
// ・進出先がさらに BYE になる連鎖にも対応するため、変化が無くなるまで数回繰り返す。
function autoAdvanceByes(tournamentId, event) {
  const where = event
    ? "tournament_id=? AND event=? AND status!='completed'"
    : "tournament_id=? AND status!='completed'";
  const sel = sqlite.prepare(`SELECT id, player1_name, player2_name FROM matches WHERE ${where}`);
  const args = event ? [tournamentId, event] : [tournamentId];
  let advanced = 0;
  for (let pass = 0; pass < 12; pass++) {
    let changed = false;
    for (const m of sel.all(...args)) {
      const p1 = (m.player1_name || "").trim();
      const p2 = (m.player2_name || "").trim();
      if (p1 && p1 !== "BYE" && p2 === "BYE") { finishMatchInternal(m.id, { winner_slot: 1, sets: [] }); changed = true; advanced++; }
      else if (p2 && p2 !== "BYE" && p1 === "BYE") { finishMatchInternal(m.id, { winner_slot: 2, sets: [] }); changed = true; advanced++; }
      // 両側 BYE (大きいブラケットに小人数=BYE多数で生じる) は次戦へ "BYE" を送り、
      // 進出先が「実選手 vs BYE」になった時点で実選手が繰り上がる。送らないと
      // 相手スロットが永久に空のままで進行が停止するため。空欄("")は前試合待ちなので対象外。
      else if (p1 === "BYE" && p2 === "BYE") { finishMatchInternal(m.id, { winner_slot: 1, sets: [] }); changed = true; advanced++; }
    }
    if (!changed) break;
  }
  return advanced;
}

// ─── 試合結果の修正 (完了済み試合を再編集) ────
// 完了済み試合の勝者を反転 or セット数を修正
// 次の試合に既に進出済みなら自動でその進出を取り消し → 新勝者で再進出
// 次の試合が既に進行中/完了の場合は警告して中止
function correctResult(matchId, data) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return { error: "試合が見つかりません" };

  // 新しい結果で勝者を特定できることを先に検証 (途中で失敗してブラケットを壊さないため)
  data = data || {};
  const mismatch = matchPapers.guard(m) || matchPapers.validateResult(m,data,true);
  if (mismatch) return mismatch;
  if (!(data.both_absent === true || data.winner_slot === 1 || data.winner_slot === 2 || data.winner_id)) {
    return { error: "勝者を特定できません (winner_slot か winner_id が必要です)" };
  }

  // 団体戦: 星取内訳と勝者指定が矛盾するなら reset 前に弾く(部分適用を防ぐ)。
  const tieErr = tieWinnerConflict(m, data);
  if (tieErr) return { error: tieErr, tie_mismatch: true };

  // 団体戦: オーダーの連続マッチ禁止も reset 前に弾く(force で強制可)。
  const orderV = tieOrderViolations(m, data);
  if (orderV) {
    return { error: orderV.map(TTTieOrder.describeViolation).join(" / ") +
      "。オーダーを見直すか、強制保存してください。", needs_force: true, violations: orderV };
  }

  // 完了済みかどうかチェック
  const wasCompleted = m.status === "completed";
  // 直近 next だけでなく前方チェーン全体を見る。下流(C,D..)が完了/進行中のまま修正すると、
  // クリアするのは直近 next のみで下流の進出が古い勝者のまま残り、ブラケットが恒久的に不整合になる。
  if (wasCompleted) {
    for (const cid of collectForwardChain(matchId)) {
      if (cid === matchId) continue;
      const cm = stmts.getMatch.get(cid);
      if (cm && cm.status === "completed") {
        return {
          error: "この先の試合 (" + (cm.match_label || cm.match_no) + " " +
            (cm.round || "") + ") が既に完了しています。" +
            "先にその試合の結果を取り消してから修正してください。",
          next_match_id: cm.id,
          next_match_label: cm.match_label || cm.match_no,
        };
      }
      if (cm && cm.status === "on_table") {
        return {
          error: "この先の試合 (" + (cm.match_label || cm.match_no) + ") が進行中です。" +
            "進行中の試合は先にコートから戻してから修正してください。",
          next_match_id: cm.id,
          next_match_label: cm.match_label || cm.match_no,
        };
      }
    }
  }

  // 一連の更新は1トランザクションで (途中失敗時は全てロールバック)
  const apply = sqlite.transaction(() => {
    // 次の試合の対応する slot をクリア (前の勝者を取り除く)
    if (wasCompleted && m.next_match_id) {
      const nm = stmts.getMatch.get(m.next_match_id);
      if (nm) {
        if (m.next_slot === 1) {
          opStmts.setSlot1.run(null, "", "", nm.player2_name || "", nm.id);
          sqlite.prepare(`UPDATE matches SET player1_entrant_id=NULL WHERE id=?`).run(nm.id);
        } else {
          opStmts.setSlot2.run(null, "", "", nm.player1_name || "", nm.id);
          sqlite.prepare(`UPDATE matches SET player2_entrant_id=NULL WHERE id=?`).run(nm.id);
        }
        opStmts.setStatus.run("waiting", nm.id); // 次の試合は再度 "waiting" に
      }
    }

    // 元の試合をリセット (winner_id, loser_id等をクリア)
    opStmts.setResult.run({
      id: matchId,
      winner_id: null, loser_id: null,
      winner_name: "", loser_name: "",
      winner_team: "", loser_team: "",
      sets_json: "[]", winner_sets: 0, loser_sets: 0,
    });
    // 団体戦の内訳もクリア(再 finish が新しい tie_results を渡せば再設定される)。
    sqlite.prepare("UPDATE matches SET tie_results='' WHERE id=?").run(matchId);
    // 元の rating 変更を厳密に巻き戻す (#10/#12/#22)。保存済み差分を引くので post-rating 再計算による
    // ドリフトが起きない。直後の finishMatchInternal が新結果の差分を改めて適用する。
    if (wasCompleted) reverseEloForMatch(m);
    // 試合ステータスを pending or on_table に
    opStmts.setStatus.run(m.table_no > 0 ? "on_table" : "pending", matchId);

    // 新しい結果を適用
    return finishMatchInternal(matchId, data, wasCompleted);
  });
  return apply();
}

// ─── 取込の「要確認(手動推奨)」対戦: 一覧・確定・取り消し ─────────────────
// 確定するまで試合は未実施のまま(勝敗・Elo・選手の履歴に入らない)。確定は誰がいつ行ったかを試合に残す。
function _reviewRow(m) {
  let note = {}; try { note = JSON.parse(m.review_note || "{}") || {}; } catch (e) { note = {}; }
  return {
    id: m.id, event: m.event, round: m.round, match_label: m.match_label || "",
    state: m.review_state, p1: m.player1_name || "", p1_team: m.player1_team || "", p2: m.player2_name || "", p2_team: m.player2_team || "",
    note: note.note || "", guess: note.guess_winner ? { winner: note.guess_winner, winner_sets: note.guess_winner_sets, loser_sets: note.guess_loser_sets, walkover: !!note.guess_walkover } : null,
    winner: m.review_state === "resolved" ? (m.winner_name || "") : "", winner_sets: m.winner_sets || 0, loser_sets: m.loser_sets || 0,
    walkover: !!m.is_walkover, by: m.review_by || "", at: m.review_at || "",
  };
}
function getReviewMatches(tournamentId) {
  return sqlite.prepare("SELECT * FROM matches WHERE tournament_id=? AND review_state IN ('pending','resolved') ORDER BY (review_state='pending') DESC, event, bracket_round, bracket_pos")
    .all(tournamentId).map(_reviewRow);
}
// data: { winner_slot: 1|2, winner_sets?, loser_sets?, walkover?, by }
function resolveReviewMatch(tournamentId, matchId, data) {
  data = data || {};
  const m = stmts.getMatch.get(matchId);
  if (!m || m.tournament_id !== tournamentId) return { error: "試合が見つかりません" };
  if (m.review_state !== "pending") return { error: m.review_state === "resolved" ? "この試合は、すでに確定済みです" : "この試合は「要確認」ではありません" };
  if (data.winner_slot !== 1 && data.winner_slot !== 2) return { error: "どちらが勝ったかを選んでください" };
  if (!(m.player1_name && m.player2_name) || m.player1_name === "BYE" || m.player2_name === "BYE") return { error: "対戦の2人が揃っていないため確定できません" };
  const winnerName = data.winner_slot === 1 ? m.player1_name : m.player2_name;
  // 先の試合にすでに別の人が入っていれば、食い違うので止める(先の組合せは変えない)
  if (m.next_match_id) {
    const nm = stmts.getMatch.get(m.next_match_id);
    const slotName = nm ? (m.next_slot === 1 ? nm.player1_name : nm.player2_name) : "";
    if (slotName && slotName !== winnerName) {
      return { error: "この勝者だと、先の試合(" + (nm.round || "") + ")の組合せと食い違います。先の試合には " + slotName + " が入っています。", conflict_next: true };
    }
  }
  const num = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 && n <= 9 ? n : null; };
  const ws = num(data.winner_sets), ls = num(data.loser_sets);
  if ((ws === null) !== (ls === null)) return { error: "セット数は、勝った側と負けた側の両方を入れてください(分からなければ両方空欄)" };
  if (ws !== null && !data.walkover && !(ws > ls)) return { error: "セット数は、勝った側が多くなる数を入れてください" };
  const by = String(data.by || "").slice(0, 40), at = new Date().toISOString();
  const tx = sqlite.transaction(() => {
    const fin = finishMatchInternal(matchId, { winner_slot: data.winner_slot, sets: [], walkover: !!data.walkover,
      winner_sets: data.walkover ? 0 : (ws === null ? 0 : ws), loser_sets: data.walkover ? 0 : (ls === null ? 0 : ls) });
    if (!fin || fin.error || fin.conflict) throw Object.assign(new Error((fin && fin.error) || "確定できませんでした"), { _review: true });
    sqlite.prepare("UPDATE matches SET review_state='resolved', review_by=?, review_at=? WHERE id=?").run(by, at, matchId);
  });
  try { tx(); } catch (e) { if (e._review) return { error: e.message }; throw e; }
  return { ok: true, match: _reviewRow(stmts.getMatch.get(matchId)) };
}
// 確定の取り消し: 勝敗・セット数・Eloを外して「要確認」へ戻す。先の試合の並びは変えない。
function undoReviewMatch(tournamentId, matchId, by) {
  const m = stmts.getMatch.get(matchId);
  if (!m || m.tournament_id !== tournamentId) return { error: "試合が見つかりません" };
  if (m.review_state !== "resolved") return { error: "この試合は、確定済みの「要確認」ではありません" };
  const tx = sqlite.transaction(() => {
    reverseEloForMatch(m);
    opStmts.setResult.run({ id: matchId, winner_id: null, loser_id: null, winner_name: "", loser_name: "", winner_team: "", loser_team: "",
      sets_json: "[]", winner_sets: 0, loser_sets: 0 });
    sqlite.prepare("UPDATE matches SET tie_results='', is_walkover=0, review_state='pending', review_by=?, review_at=? WHERE id=?")
      .run("取消:" + String(by || "").slice(0, 36), new Date().toISOString(), matchId);
    opStmts.setStatus.run("pending", matchId);
  });
  tx();
  return { ok: true, match: _reviewRow(stmts.getMatch.get(matchId)) };
}

function finishMatchOp(matchId, data) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return null;
  if (m.pending_result) return {error:"本部で届いた報告を確認してから確定してください",conflict:true};
  const mismatch = matchPapers.guard(m) || matchPapers.validateResult(m,data);
  if (mismatch) return mismatch;
  return finishMatchInternal(matchId,data);
}

// ═══════════════════════════════════════════════════════
// 種目優先順位ロジック (このシステムの中核)
// 団体戦 > 混合ダブルス > ダブルス > シングルス
// 上位種目で生存中(=未敗退かつ未審判完了)の選手は、
// 下位種目では呼べない (player1/player2 のどちらでも、両方でも)
// ═══════════════════════════════════════════════════════

// 種目名から優先順位を返す (小さい数値ほど優先・上位)
// 団体・ミックス・男女ダブルスは全て上位グループ、シングルスは大きく下位
function getEventPriority(eventName) {
  const n = String(eventName || "");
  if (/団体|チーム/.test(n)) return 1;
  if (/混合|ミックス|mixed/i.test(n)) return 2;
  if (/ダブルス|doubles/i.test(n)) return 3;          // 男子/女子ダブルス
  return 10;                                            // シングルス・その他 (大きくギャップ)
}

// 指定選手の、指定大会内の「全体生存状況」を取得
// 戻り値: { event_name → { state, has_active_match, has_referee_duty, has_future_match } }
const _survivalStmt = sqlite.prepare(`
    SELECT m.status, m.event, m.player1_id, m.player2_id, m.loser_id, m.referee_id, m.referee_partner_id,
      a.partner_player_id AS partner1, b.partner_player_id AS partner2
    FROM matches m
    LEFT JOIN entrants a ON a.id=m.player1_entrant_id
    LEFT JOIN entrants b ON b.id=m.player2_entrant_id
    WHERE m.tournament_id = ? AND ? IN (m.player1_id, m.player2_id, m.winner_id, m.loser_id, m.referee_id, m.referee_partner_id,
      a.partner_player_id, b.partner_player_id)
`);
function getPlayerSurvivalByEvent(playerId, tournamentId, ctx) {
  if (!playerId) return {};
  // 同一進行集計内では選手ごとの生存状況は不変 → ctx.survival にメモ化 (per-match 再計算/再prepare を回避)
  if (ctx && ctx.survival && ctx.survival.has(playerId)) return ctx.survival.get(playerId);
  // この player が player として or 審判として関わる match を取得
  const matches = _survivalStmt.all(tournamentId, playerId);

  const byEvent = {};
  for (const m of matches) {
    const ev = m.event || "";
    if (!byEvent[ev]) {
      byEvent[ev] = {
        eliminated: false,         // この種目で既に敗退済み
        has_active_match: false,   // 現在 on_table の試合あり
        has_referee_duty: false,   // 現在 referee として担当中
        has_future_match: false,   // pending/waiting の試合あり (出場予定)
      };
    }
    const e = byEvent[ev];
    const plays = [m.player1_id, m.player2_id, m.partner1, m.partner2].includes(playerId);
    if (m.status === "completed") {
      if (m.loser_id && (m.loser_id === playerId ||
          (m.loser_id === m.player1_id && m.partner1 === playerId) ||
          (m.loser_id === m.player2_id && m.partner2 === playerId))) e.eliminated = true;
      // winner_id === playerId で次がないなら優勝 (eliminated にはしない)
    } else if (m.status === "on_table") {
      if (plays) e.has_active_match = true;
      if (m.referee_id === playerId || m.referee_partner_id === playerId) e.has_referee_duty = true;
    } else if (m.status === "pending" || m.status === "waiting") {
      if (plays) e.has_future_match = true;
      // pending で referee assigned もカウント
      if ((m.referee_id === playerId || m.referee_partner_id === playerId) && m.status === "pending") e.has_referee_duty = true;
    }
  }
  if (ctx && ctx.survival) ctx.survival.set(playerId, byEvent);
  return byEvent;
}

function getPriorityLockForPlayer(playerId, tournamentId, currentEventName, ctx) {
  if (!playerId) return null;
  const myPriority = getEventPriority(currentEventName);
  const byEvent = getPlayerSurvivalByEvent(playerId, tournamentId, ctx);
  for (const [ev, st] of Object.entries(byEvent)) {
    if (ev === currentEventName) continue;
    const otherPriority = getEventPriority(ev);
    if (otherPriority >= myPriority) continue; // 同位 or 下位は無視
    // 上位種目: ロック条件
    if (st.has_active_match) {
      return { event: ev, reason: "active", label: `${ev} で試合中` };
    }
    if (st.has_referee_duty) {
      return { event: ev, reason: "referee", label: `${ev} で審判担当中` };
    }
    if (!st.eliminated && st.has_future_match) {
      return { event: ev, reason: "surviving", label: `${ev} で勝ち上がり中 (未敗退)` };
    }
  }
  return null;
}

const operationIndex = require("./lib/operation-conflicts");
const planCall = require("./lib/operation-plan");
const courtEntrants = sqlite.prepare(`SELECT id,name,team,surname,player_id,partner_player_id,partner_name,
  partner_surname,partner_team,team_members,note,seed,entry_round FROM entrants WHERE tournament_id=?`);
function courtIndex(tid, matches, desk = false, tournament = stmts.getTournament.get(tid)) {
  const rows = courtEntrants.all(tid);
  const byId = new Map(rows.map(e => [e.id, e]));
  const active = matches || sqlite.prepare(`SELECT * FROM matches WHERE tournament_id=?
    AND (status IN ('pending','on_table','waiting') OR (status='completed' AND referee_turn>0))`).all(tid);
  // 設定の変更は次の敗戦から適用する。待機済みの人は台ごとの明示解除まで維持する。
  const reserve=tournament?.status==="ongoing" &&
    active.some(m=>m.status==="pending" || m.status==="waiting" || m.status==="on_table");
  return operationIndex(active, byId, getEventPriority, entrantMembers, desk, reserve);
}
function getMatchPriorityBlocks(match) {
  return courtIndex(match.tournament_id).blocks(match).filter(b => b.type === "priority");
}

// 選手が現在「審判」として他の進行中/呼出中試合に拘束されているかチェック
function getPlayerRefereeLock(playerId, tournamentId, excludeMatchId) {
  if (!playerId) return null;
  const duty=courtIndex(tournamentId).dutyOf({id:playerId,name:stmts.getPlayer.get(playerId)?.name},excludeMatchId);
  if (!duty) return null;
  const {id,table_no,status,event,round,player1_name,player2_name}=duty.m;
  return {id,table_no,status,event,round,player1_name,player2_name,waiting:!!duty.waiting};
}

// 選手が現在「選手として」他の進行中試合にいるかチェック
function getPlayerPlayingLock(playerId, tournamentId, excludeMatchId) {
  if (!playerId) return null;
  const lock = sqlite.prepare(`
    SELECT m.id, m.table_no, m.event, m.round
    FROM matches m LEFT JOIN entrants a ON a.id=m.player1_entrant_id LEFT JOIN entrants b ON b.id=m.player2_entrant_id
    WHERE m.tournament_id = ? AND m.status = 'on_table'
      AND ? IN (m.player1_id, m.player2_id, a.player_id, b.player_id, a.partner_player_id, b.partner_player_id)
      AND m.id != COALESCE(?, '')
    LIMIT 1
  `).get(tournamentId, playerId, excludeMatchId || "");
  return lock || null;
}

// 台に呼ぶ（敗者審判ルールを enforce）
// opts:
//   force: 種目の優先順のみ変更
//   referee_name: DB外の任意名を審判に指定 (referee_id が指定されていない時のみ)
//   auto_assign_referee: 同台の直前敗者を自動審判アサイン (default: true)
function callMatch(matchId, tableNo, refereeId, opts) {
  opts = opts || {};
  const m = stmts.getMatch.get(matchId);
  if (!m) return { error: "試合が見つかりません" };
  const mismatch = matchPapers.guard(m);
  if (mismatch) return mismatch;
  if (m.status !== "pending") return { error: "呼べる状態ではありません (status=" + m.status + ")" };

  const t = stmts.getTournament.get(m.tournament_id);
  // 大会が「進行中(ongoing)」でなければ対戦を呼べない(#9)。予定/準備中/終了/中止 では台に出さない。
  // これは force でも貫通させない運用ルール(誤って準備中・終了後に呼ぶ事故を防ぐ)。
  if (t && t.status !== "ongoing")
    return { error: "大会が進行中ではないため対戦を呼べません。大会ステータスを『進行中』にしてください（現在: " + (t.status || "不明") + "）。" };
  const enforce = t && t.enforce_referee_rule !== 0;

  // 別端末が選択後に呼び出すこともあるため、主台と団体追加台を同じ条件で確認する。
  const occupied = sqlite.prepare(`
    SELECT id FROM matches WHERE tournament_id=? AND status='on_table' AND id != ?
      AND (table_no=? OR instr(',' || extra_tables || ',', ',' || ? || ',') > 0)
  `);
  const inUse = no => occupied.get(m.tournament_id, matchId, no, String(no));
  const available = courtCapacity(t);
  // 古い端末で保存した呼出でも、現在の台配置にない台へは割り当てない。
  const validTable = n => Number.isInteger(n) && n > 0 && n <= available;
  if (!validTable(tableNo)) return { error:"現在の台配置から呼出先を選び直してください" };
  if (m.pending_result) return {error:"結果の確認が終わるまで呼び出せません"};
  if (tableNo > 0 && inUse(tableNo)) return { error: `コート${tableNo}は既に使用中です` };

  // 強制呼出は種目の優先順だけを変更できる。試合中・審判中の二重配置は許さない。
  const index = courtIndex(m.tournament_id);
  const blocks = index.blocks(m, enforce && !opts.force);
  if (blocks.length) {
    const soft = blocks.every(b => b.type === "priority");
    return { error: soft ? "上位種目で勝ち上がり中の選手がいるため呼べません" : "選手が他の試合に拘束されています",
      blocked: blocks, can_force: soft };
  }
  const standby=index.nextRefs.get(tableNo);
  if (opts.expected_duty!==undefined && opts.expected_duty!==dutyKey(standby))
    return {error:"この台の審判が変更されました。台を選び直してください。"};

  // 団体戦の追加台 — 状態変更の「前」に競合チェック (#198: ロールバック不要に・原子性確保)
  let extrasStr = "";
  if (opts.extra_tables && Array.isArray(opts.extra_tables) && opts.extra_tables.length) {
    const extra = new Set();
    for (const et of opts.extra_tables) {
      const etNo = Number(et);
      if (!validTable(etNo) || etNo === tableNo || extra.has(etNo))
        return {error:"追加する台の番号と重複を確認してください"};
      extra.add(etNo);
      if (index.nextRefs.has(etNo)) return {error:etNo+"番台は審判が待機中です。追加台にするには本部で待機を解除してください"};
      if (inUse(etNo)) return { error: `追加コート${etNo}は既に使用中です` };
    }
    extrasStr = [...extra].join(",");
  }

  // 待機を解除しない限り、別端末や旧画面の「審判なし」で片方が外れることを防ぐ。
  const refs=[];
  if (standby) {
    if (refereeId || opts.referee_name || m.referee_id || m.referee_name || m.referee_required===0 || opts.auto_assign_referee===false)
      return {error:"この台には待機中の審判がいます。同じ台の敗者を指定するか、台を閉じる場合は本部で待機を解除してください"};
    refs.push(...standby.candidates);
  } else if (refereeId || opts.referee_name) {
    refs.push(refereePerson(refereeId,opts.referee_name));
  } else if (m.referee_id || m.referee_name) {
    refs.push({id:m.referee_id,name:m.referee_name});
  }
  for (const person of refs) {
    if (person.error) return person;
    const error=index.refereeError(m,person,standby?.source);
    if (error) return {error};
  }
  // 検証はすべて通過。台割当・追加台・審判を原子的に適用。
  return _allOrNothing(() => {
    opStmts.setTable.run(tableNo, matchId);
    clearLiveScore(matchId);   // 前回コート投入時の速報が残らないように(再呼出で古い 2-1 が出る事故防止)
    if (extrasStr) sqlite.prepare(`UPDATE matches SET extra_tables = ? WHERE id = ?`).run(extrasStr, matchId);
    if (refs.length) opStmts.setCourtReferees.run(refs[0].id || null, refs[0].name,
      refs[1]?.id || null, refs[1]?.name || "", standby?.source || null, matchId);
    const assigned = stmts.getMatch.get(matchId);
    // 印刷を指定したときは台番号の確定と発券を一緒に保存し、自動印刷との二重発行を防ぐ。
    if (opts.desk_print && (opts.print_paper || !matchPapers.hasPrinter(m.tournament_id) || !matchPapers.isFixed(m) || matchPapers.hasTicket(matchId)))
      return {error:"本部の印刷設定または発行状況が変わりました。最新の台配置を確認してください。"};
    if (opts.print_paper) {
      const ticket = matchPapers.issue(matchId, { tid:m.tournament_id, token:operationToken(getMatch(matchId)) });
      if (ticket.error) return ticket;
      return { ...assigned, paper_ticket:ticket.ticket };
    }
    matchPapers.enqueue(matchId);
    return assigned;
  });
}

// 試合の「審判要否」を切り替え
function setRefereeRequired(matchId, required) {
  const m=getMatch(matchId);
  if (m?.referee_source_id && !required) return {error:"敗者審判の担当は試合終了まで変更できません"};
  if (!required && m?.status==="on_table" && (m.referee_id || m.referee_name))
    return {error:"試合中の審判は交代するか、結果を確定してください"};
  sqlite.prepare(`UPDATE matches SET referee_required = ? WHERE id = ?`)
    .run(required ? 1 : 0, matchId);
  // 不要にする場合、現在の審判を解除
  if (!required) {
    opStmts.setReferee.run(null, "", matchId);
  }
  return stmts.getMatch.get(matchId);
}

// 再コール回数を設定 (manual override)
// slot 引数で選手別: 1=選手1, 2=選手2, 'both'=両方リセット
function setCallCount(matchId, count, slot) {
  const c = Math.max(0, Math.min(99, parseInt(count) || 0));
  if (slot === 1) {
    opStmts.setCallCountP1.run(c, matchId);
  } else if (slot === 2) {
    opStmts.setCallCountP2.run(c, matchId);
  } else {
    // 全体リセット (互換性: count=0 でクリア)
    opStmts.setCallCount.run(c, matchId);
    if (c === 0) {
      opStmts.setCallCountP1.run(0, matchId);
      opStmts.setCallCountP2.run(0, matchId);
    }
  }
  return stmts.getMatch.get(matchId);
}

// 再コール +1 (slot で選手指定: 1=選手1, 2=選手2)
function bumpCallCount(matchId, slot) {
  if (slot === 2) {
    opStmts.bumpCallCountP2.run(matchId);
  } else if (slot === 1) {
    opStmts.bumpCallCountP1.run(matchId);
  } else {
    // slot 未指定 (互換性): 両方+1
    opStmts.bumpCallCount.run(matchId);
  }
  return stmts.getMatch.get(matchId);
}

function dutyKey(duty) {
  return !duty ? "" : crypto.createHash("sha256").update(JSON.stringify(duty)).digest("base64url");
}
function refereePerson(id,name) {
  if (!id) return {id:null,name:String(name||"").trim()};
  const person=stmts.getPlayer.get(id);
  return person ? {id, name:person.name} : {error:"選手が見つかりません"};
}
// 台を閉じる本部操作で、同じ台の敗者全員を一緒に解除する。
function updateStandby(matchId,member,expected) {
  const m=getMatch(matchId);
  if (!m || m.status!=="completed") return {error:"待機中の試合が見つかりません"};
  const index=courtIndex(m.tournament_id);
  const duty=index.nextRefs.get(m.table_no);
  if (!duty || duty.source!==matchId || expected!==dutyKey(duty))
    return {error:"台または審判が更新されました。最新の表示で確認してください。"};
  if (member!==0) return {error:"待機中の審判はペア単位でのみ解除できます"};
  sqlite.prepare("UPDATE matches SET next_referee=0 WHERE id=?").run(matchId);
  return {ok:true};
}
// 本部で確認した試合と審判が現在も同じときだけ、一緒に待機を解除する。
function releaseForCall(matchId, key) {
  return _allOrNothing(() => {
    const m = getMatch(matchId);
    const state = m && getOperationState(m.tournament_id, true);
    const plan = state?.call_plan;
    if (!plan?.release || plan.match !== matchId || !key || plan.key !== key || state.on_table.length)
      return {error:"進行状況が変わりました。最新の台配置を確認してください。"};
    const mismatch = matchPapers.guard(m);
    if (mismatch) return mismatch;
    for (const no of plan.release) {
      const d = state.referee_standby.find(x => x.table === no);
      const result = updateStandby(d.source, 0, d.key);
      if (result.error) return result;
    }
    return {ok:true};
  });
}
// 種目の優先順を変更しても、選手と審判の二重配置は禁止する。
function assignAnyReferee(matchId, refereeId, opts={}) {
  const m = getMatch(matchId);
  if (!m || !["pending","on_table"].includes(m.status)) return {error:"呼出前または進行中の試合を選んでください"};
  if (m.referee_source_id) return {error:"敗者審判の担当は試合終了まで変更できません"};
  const p=refereePerson(refereeId,opts.referee_name);
  if (p.error) return p;
  if (!p.name && m.status==="on_table" && (m.referee_id || m.referee_name))
    return {error:"担当中の審判を外すには交代の選手を指定してください"};
  if (p.name) {
    const error=courtIndex(m.tournament_id).refereeError(m,p);
    if (error) return {error};
  }
  opStmts.setReferee.run(p.id,p.name,matchId);
  return stmts.getMatch.get(matchId);
}

function uncallMatch(matchId) {
  const m = stmts.getMatch.get(matchId);
  if (m?.pending_result) return {error:"報告を確認してから台を戻してください",conflict:true};
  if (m?.status !== "on_table")
    return {error:"進行中の試合だけを台から戻せます"};
  opStmts.clearTable.run(matchId);
  clearLiveScore(matchId);   // 速報の残留防止(コートを離れた試合に 2-1 が残らない)
  return stmts.getMatch.get(matchId);
}

// 審判を割り当て
function assignReferee(matchId, refereeId) {
  return assignAnyReferee(matchId,refereeId);
}

// 呼べる試合一覧
// 今呼べる候補の算出。前の対戦の進出、同時出場する種目、待機中の審判などの条件に従う。
function getCallableMatches(tournamentId) {
  return opStmts.getPendingMatches.all(tournamentId).map(m => ({
    ...m, sets: JSON.parse(m.sets_json || "[]")
  }));
}

// 進行中の試合（台割込み）
function getOnTableMatches(tournamentId) {
  return opStmts.getOnTableMatches.all(tournamentId).map(m => ({
    ...m, sets: JSON.parse(m.sets_json || "[]")
  }));
}

// 敗者→審判候補 (直近敗者で、まだ審判アサインされていない選手)
// ※ 一度審判を担当した選手は履歴から外し、再アサインしない
function getRefereeQueue(tournamentId, event) {
  const finished = sqlite.prepare(`
    SELECT m.loser_id, m.loser_name, m.loser_team, m.event, m.finished_at, m.id AS match_id
    FROM matches m
    WHERE m.tournament_id=? AND m.status='completed' AND m.loser_id IS NOT NULL AND COALESCE(m.is_walkover,0)=0
      AND m.loser_name != 'BYE' AND m.finished_at != ''
    ORDER BY m.finished_at DESC
    LIMIT 30
  `).all(tournamentId);

  // 同大会内で 過去に審判を担当 (現在 進行中 or 完了 を含む) 選手の id 集合
  const referedIds = new Set(), referedKeys = new Set();
  for (const m of sqlite.prepare(`SELECT referee_id, referee_name, referee_partner_id, referee_partner_name
      FROM matches WHERE tournament_id=? AND (referee_id IS NOT NULL OR referee_name!='' OR referee_partner_id IS NOT NULL OR referee_partner_name!='')`).all(tournamentId)) {
    for (const id of [m.referee_id,m.referee_partner_id]) if (id) referedIds.add(id);
    for (const name of [m.referee_name,m.referee_partner_name]) if (name) referedKeys.add(name.trim());
  }
  return finished.filter(f => {
    if (event && f.event !== event) return false;
    // 過去に審判済?
    if (f.loser_id && referedIds.has(f.loser_id)) return false;
    if (f.loser_name && referedKeys.has(f.loser_name.trim())) return false;
    return true;
  });
}

// 団体戦の所属選手(名簿)抽出。entrant.note の "[団体] メンバー: A、B、C" 部分のみを
// 解析し、連絡先などの PII (担当/email/TEL/備考) は一切返さない。最大6名。
function parseTeamMembers(note) {
  if (!note) return [];
  // note は " | " 区切り。メンバー区画だけを取り出す (連絡先は含めない)
  const seg = String(note).split(" | ").map(s => s.trim())
    .find(s => /^\[団体\]\s*メンバー[:：]/.test(s));
  if (!seg) return [];
  const list = seg.replace(/^\[団体\]\s*メンバー[:：]\s*/, "").trim();
  if (!list) return [];
  return list.split(/[、,，･・・]/).map(s => s.trim()).filter(Boolean).slice(0, 6);
}

// 大会の団体戦チームと所属選手の一覧 (メンバー名のみ・PIIなし)
function getTeamRosters(tournamentId) {
  const rows = sqlite.prepare(
    `SELECT id, event, name, team, team_members, note, extra_json FROM entrants WHERE tournament_id = ?`
  ).all(tournamentId);
  const out = [];
  for (const r of rows) {
    // Phase4: 構造化列(team_members)優先、無ければ旧note解析へフォールバック。
    const members = entrantMembers(r);
    if (!members.length) continue; // メンバー情報の無いエントリーは対象外
    // メンバーごとの申告(ふりがな・学年・性別・自由回答)。種目別設定でそれらを表示した
    // 団体種目のみ入る。氏名で突き合わせて members と同じ並びに整える。
    let detail = null;
    try {
      const ex = r.extra_json ? JSON.parse(r.extra_json) : null;
      if (ex && Array.isArray(ex.members) && ex.members.length) {
        const byName = {};
        ex.members.forEach(m => { if (m && m.name) byName[String(m.name).trim()] = m; });
        detail = members.map(nm => byName[String(nm).trim()] || { name: nm });
      }
    } catch (_) { detail = null; }
    out.push({
      entrant_id: r.id,
      event: r.event || "",
      team_name: r.team || r.name || "",
      members,
      members_detail: detail,   // 無ければ null(従来の団体申込)
    });
  }
  return out;
}

// 進行状況サマリ
// ── 対昨年 進捗レース(vs 昨年バー)の計算 ──────────────────────────
// finished_at は "YYYY-MM-DD HH:MM:SS"(localtime)。Node/V8 は空白区切りを確実に解釈しないため T 区切りへ。
function _parseTs(ts) {
  if (!ts) return null;
  const t = new Date(String(ts).replace(" ", "T")).getTime();
  return isNaN(t) ? null : t;
}
// 大会の「開始基準時刻」= 最初の活動(呼出/開始/完了のいずれか最小)。専用の開始列が無いため導出。
function _minActivity(matches) {
  let min = null;
  for (const m of matches) {
    for (const f of [m.called_at, m.started_at, m.finished_at]) {
      const t = _parseTs(f);
      if (t != null && (min == null || t < min)) min = t;
    }
  }
  return min;
}
// 純ロジック(DB非依存・テスト可能): 昨年の試合配列・昨年の開始時刻(ms)・今年の経過分・
// 今年の完了数から、同経過時点の昨年ペースと差を算出。データ不足は null。
function _vsPrevCore(prevMatches, startPrev, elapsedMin, doneNow, compareName) {
  const isReal = (m) => m.winner_name !== "BYE" && m.loser_name !== "BYE" && !m.is_walkover;
  const prevTotal = prevMatches.filter(isReal).length;
  const prevReal = prevMatches.filter((m) => isReal(m) && m.status === "completed" && m.finished_at);
  if (!prevReal.length || !prevTotal) return null;
  const prevDoneAtElapsed = prevReal.filter((m) => {
    const t = _parseTs(m.finished_at);
    return t != null && (t - startPrev) / 60000 <= elapsedMin;
  }).length;
  return {
    name: compareName,
    total: prevTotal,
    done: prevDoneAtElapsed,
    pct: prevTotal ? prevDoneAtElapsed / prevTotal : 0,
    delta: doneNow - prevDoneAtElapsed,
    elapsed_min: elapsedMin,
  };
}
// 今年の同経過時点における昨年ペースとの差を算出。比較対象未指定/データ無しは null(グレースフル)。
// 返却: { name, total, done(=昨年が同経過時点で完了していた数), pct, delta(=今年-昨年), elapsed_min }
function _computeVsPrev(tournament, allMatches, doneNow) {
  try {
    const compareId = tournament && tournament.compare_tournament_id;
    if (!compareId) return null;
    const compare = getTournament(compareId);
    if (!compare || compare.id === tournament.id) return null;
    const startNow = _minActivity(allMatches);
    if (startNow == null) return null;
    const elapsedMin = Math.max(0, Math.round((Date.now() - startNow) / 60000));
    const prevMatches = sqlite.prepare(
      "SELECT called_at, started_at, finished_at, winner_name, loser_name, is_walkover, status FROM matches WHERE tournament_id=?"
    ).all(compareId);
    if (!prevMatches.length) return null;
    const startPrev = _minActivity(prevMatches);
    if (startPrev == null) return null;
    return _vsPrevCore(prevMatches, startPrev, elapsedMin, doneNow, compare.name);
  } catch (_) { return null; }
}
// 「昨年の同大会」への手動リンクを設定/解除。空文字で解除。自分自身/不在は拒否。
function setCompareTournament(tournamentId, compareId) {
  const t = getTournament(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const cid = compareId ? String(compareId) : "";
  if (cid && cid === tournamentId) return { error: "自分自身は比較対象にできません" };
  if (cid && !getTournament(cid)) return { error: "比較対象の大会が見つかりません" };
  sqlite.prepare("UPDATE tournaments SET compare_tournament_id=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(cid, tournamentId);
  return { ok: true, compare_tournament_id: cid };
}

function operationWinnerSlot(m) {
  const uniqueSide = (left, right) => left === right ? 0 : left ? 1 : 2;
  if (m.winner_entrant_id) return uniqueSide(m.winner_entrant_id === m.player1_entrant_id, m.winner_entrant_id === m.player2_entrant_id);
  if (m.winner_id) return uniqueSide(m.winner_id === m.player1_id, m.winner_id === m.player2_id);
  // 旧記録にIDがなければ、記録上の氏名と所属が片側だけに一致する場合に限る。
  if (!m.winner_name) return 0;
  const matchesSide = side => m.winner_name === m[`player${side}_name`] &&
    (!m.winner_team || m.winner_team === m[`player${side}_team`]);
  return uniqueSide(matchesSide(1), matchesSide(2));
}

// 別の台の更新では保留中の操作を妨げず、対象の対戦が変わった場合だけ再確認する。
function operationToken(m) {
  if (!m) return "";
  return crypto.createHash("sha256").update(JSON.stringify([
    m.tournament_id, m.id, m.event, m.round, m.match_no, m.status,
    m.player1_id, m.player2_id, m.player1_entrant_id, m.player2_entrant_id, m.player1_name, m.player2_name,
    m.table_no, m.extra_tables, m.called_at, m.started_at, m.referee_id, m.pending_result,
    ...(m.court_revision ? [m.court_revision] : []),
    ...(m.referee_source_id ? [m.referee_source_id,m.referee_partner_id,m.referee_partner_name] : []),
    ...(!m.referee_id && m.referee_name ? [m.referee_name] : []),
    ...(m.referee_required===0 ? ["referee_off"] : []),
    m.winner_id, m.winner_name, m.winner_sets, m.loser_sets, m.is_walkover, m.sets_json, m.tie_results, m.finished_at,
  ])).digest("base64url");
}

function getOperationState(tournamentId, desk = false) {
  const tournament = getTournament(tournamentId);
  if (!tournament) return null;
  const revision = getOpsFingerprint(tournamentId).v;

  // entrants から bracket_number / bracket_side を join (LEFT JOIN なので未登録選手も問題なし)
  const allMatches = sqlite.prepare(`
    SELECT m.*,
      e1.bracket_number AS player1_bracket_number,
      e1.bracket_side AS player1_bracket_side,
      e1.furigana AS player1_furigana,
      e1.partner_furigana AS player1_partner_furigana,
      e1.name AS player1_main_name,
      e1.partner_name AS player1_partner_name,
      e1.partner_player_id AS player1_partner_id,
      e2.bracket_number AS player2_bracket_number,
      e2.bracket_side AS player2_bracket_side,
      e2.furigana AS player2_furigana,
      e2.partner_furigana AS player2_partner_furigana,
      e2.name AS player2_main_name,
      e2.partner_name AS player2_partner_name,
      e2.partner_player_id AS player2_partner_id
    FROM matches m
    LEFT JOIN entrants e1 ON e1.id = m.player1_entrant_id
    LEFT JOIN entrants e2 ON e2.id = m.player2_entrant_id
    WHERE m.tournament_id=?
    ORDER BY m.bracket_round ASC, m.bracket_pos ASC, m.match_no ASC
  `).all(tournamentId).map(m => ({ ...m, sets: JSON.parse(m.sets_json || "[]"), tie_results: _parseTieResults(m.tie_results) }));

  // localtime 文字列 ("YYYY-MM-DD HH:MM:SS") を分差に (サーバー時計基準で一貫)
  const _minsSince = (s) => {
    if (!s) return null;
    const t = Date.parse(String(s).replace(" ", "T"));
    return isNaN(t) ? null : Math.max(0, Math.floor((Date.now() - t) / 60000));
  };
  const _durMin = (a, b) => {
    if (!a || !b) return null;
    const ta = Date.parse(String(a).replace(" ", "T")), tb = Date.parse(String(b).replace(" ", "T"));
    if (isNaN(ta) || isNaN(tb)) return null;
    const d = (tb - ta) / 60000;
    return d > 0 ? d : null;
  };
  const _parsePend = (s) => { if (!s) return null; try { return JSON.parse(s); } catch (e) { return null; } };
  const onTable = allMatches.filter(m => m.status === "on_table")
    .map(m => ({ ...m, elapsed_min: _minsSince(m.started_at), pending: _parsePend(m.pending_result),
      live: parseLiveScore(m.live_sets_json) }));
  const callableRaw = allMatches.filter(m => m.status === "pending");
  const waiting = allMatches.filter(m => m.status === "waiting");
  const finished = allMatches.filter(m => m.status === "completed");
  // 直近結果: BYE (シード繰り上がり) は実試合ではないため除外
  const recent = finished
    .filter(m => m.finished_at && m.winner_name !== "BYE" && m.loser_name !== "BYE")
    .sort((a, b) => (b.finished_at || "").localeCompare(a.finished_at || ""))
    .slice(0, 50).map(m => ({ ...m, winner_slot: operationWinnerSlot(m) }));

  if (desk) for (const m of [...onTable, ...recent, ...callableRaw]) m.op_token = operationToken(m);

  // 表示用のコピーに限り両名を併記。照合には元の別々の氏名・IDを使う。
  for (const m of [...onTable,...recent]) if (m.referee_partner_name) m.referee_name += "・"+m.referee_partner_name;

  // callable に拘束情報を付与 (バッチクエリで高速化)
  const enforce = tournament.enforce_referee_rule !== 0;
  const index = courtIndex(tournamentId, allMatches, desk, tournament);
  // シード可視化: entrant→{seed, entry_round} を1クエリで引き、呼出行にシード印を出す
  // (「シード選手が誰か・2回戦から登場するシード/スーパーシードが誰か」を進行管理で明示する)。
  const seedByEntrant = new Map();
  for (const e of sqlite.prepare("SELECT id, seed, entry_round FROM entrants WHERE tournament_id=? AND seed>=1").all(tournamentId))
    seedByEntrant.set(e.id, { seed: e.seed, entry_round: Math.max(1, parseInt(e.entry_round) || 1) });
  const seedInfo = (eid) => seedByEntrant.get(eid) || null;
  const callable = callableRaw.map(m => {
    const blocks = index.blocks(m, enforce);
    const s1 = seedInfo(m.player1_entrant_id), s2 = seedInfo(m.player2_entrant_id);
    return { ...m, blocks, is_blocked: blocks.length > 0,
             event_priority: getEventPriority(m.event),
             player1_seed: s1 ? s1.seed : 0, player1_entry_round: s1 ? s1.entry_round : 1,
             player2_seed: s2 ? s2.seed : 0, player2_entry_round: s2 ? s2.entry_round : 1 };
  });
  // 優先度順ソート: 団体 → 混合D → ダブルス → シングルス
  // ロックなし > ロック有り の順、さらに同 priority ではラウンド順 (deep round → 早く)
  callable.sort((a, b) => {
    // ロック有りは末尾へ
    if (a.is_blocked !== b.is_blocked) return a.is_blocked ? 1 : -1;
    // 優先度 (小さいほど上位)
    if (a.event_priority !== b.event_priority) return a.event_priority - b.event_priority;
    // ラウンド (round_order 小さい = 決勝に近い = 優先)
    return (a.round_order || 99) - (b.round_order || 99);
  });

  // 台ごとに割り当て (numbering_origin に応じてdisplay順とtable_noを対応付け)
  let rows = tournament.court_rows || 4;
  let cols = tournament.court_cols || 11;
  // 既定レイアウト(4×11=44)のままで court_count が 44 以外なら、court_count から実コート数の
  // グリッドを導出する(小規模大会の観戦ライブで空き44台が並ぶ不具合の解消)。
  // ※ admin のレイアウト編集で明示設定したレイアウトは rows/cols が既定と異なるため尊重される。
  const _cc = courtCapacity(tournament);
  const autoLayout = _cc !== rows * cols;
  if (autoLayout) {
    cols = _cc <= 11 ? _cc : Math.ceil(_cc / Math.ceil(_cc / 11));  // 1行最大11、超えたら均等折返し
    rows = Math.ceil(_cc / cols);
  }
  const origin = tournament.numbering_origin || "bottom-right";
  const tables = [];
  // display_row=1..rows (top→bottom), display_col=1..cols (left→right) で描画される順に table_no を計算
  for (let r = 1; r <= rows; r++) {
    for (let c = 1; c <= cols; c++) {
      let table_no;
      switch (origin) {
        case "bottom-right": // 右下=1, 左に増加、上に折返し (卓球協会 標準)
          table_no = (rows - r) * cols + (cols - c + 1);
          break;
        case "bottom-left":
          table_no = (rows - r) * cols + c;
          break;
        case "top-right":
          table_no = (r - 1) * cols + (cols - c + 1);
          break;
        case "bottom-right-snake": { // 蛇行: 右下開始・行ごとに向き反転 (歩行距離が最短)
          const br = rows - r;        // 0 = 最下行
          table_no = br * cols + (br % 2 === 0 ? (cols - c + 1) : c);
          break;
        }
        case "bottom-left-snake": {  // 蛇行: 左下開始
          const br = rows - r;
          table_no = br * cols + (br % 2 === 0 ? c : (cols - c + 1));
          break;
        }
        case "col-top-left":         // 列優先(縦): 左上開始・各列を上→下
          table_no = (c - 1) * rows + r;
          break;
        case "col-bottom-right":     // 列優先(縦): 右下開始・右列から・各列 下→上
          table_no = (cols - c) * rows + (rows - r + 1);
          break;
        case "top-left":
        default:
          table_no = (r - 1) * cols + c;
      }
      // 主台 or 追加台 (extra_tables) のいずれかに該当する試合を表示
      let match = onTable.find(m => m.table_no === table_no) || null;
      let isExtra = false;
      if (!match) {
        // extra_tables の文字列 "5,6" を split して該当チェック
        match = onTable.find(m => {
          if (!m.extra_tables) return false;
          return m.extra_tables.split(",").map(s => parseInt(s.trim()))
            .includes(table_no);
        });
        if (match) isExtra = true;
      }
      // 折返しの余りを空き台にしない。旧配置で使用中の台は結果入力まで残す。
      if (autoLayout && table_no > _cc && !match) continue;
      tables.push({ table_no, display_row: r, display_col: c, match,
                    is_extra: isExtra });
    }
  }

  // イベント別 統計
  const eventStats = {};
  allMatches.forEach(m => {
    const e = m.event || "(未分類)";
    if (!eventStats[e]) eventStats[e] = { total: 0, completed: 0, on_table: 0, pending: 0, waiting: 0 };
    eventStats[e].total++;
    eventStats[e][m.status] = (eventStats[e][m.status] || 0) + 1;
  });

  // 対昨年 進捗レース(比較対象大会が指定されていれば同経過時点の昨年ペースと差を算出)
  const _vsDoneNow = finished.filter(m => m.winner_name !== "BYE" && m.loser_name !== "BYE" && !m.is_walkover).length;
  const vs_prev = _computeVsPrev(tournament, allMatches, _vsDoneNow);

  const standby = desk ? [...index.nextRefs.values()].map(d => ({...d, key:dutyKey(d)})) : [];
  const plan = desk && tournament.status === "ongoing" ? planCall(tables, callable, standby) : null;
  if (plan?.release) {
    const target = callable.find(m => m.id === plan.match);
    plan.key = dutyKey([revision, target.op_token, ...plan.release.map(no => standby.find(d => d.table === no).key)]);
  }
  return {
    tournament: {
      id: tournament.id, name: tournament.name, date: tournament.date,
      venue: tournament.venue, status: tournament.status,
      public_view_enabled: !!tournament.public_view_enabled,
      court_rows: rows, court_cols: cols, hq_position: tournament.hq_position || "bottom", numbering_origin: origin,
      enforce_referee_rule: tournament.enforce_referee_rule,
      referee_input_enabled: !!tournament.referee_input_enabled,
      ...(desk ? {paper_report_revision: tournament.paper_report_revision} : {}),
      // 団体戦の結果入力UIが種目の type / tie_format を参照できるよう同梱 (Phase: 団体戦運営)。
      event_config: (() => {
        try {
          const c = typeof tournament.event_config === "string"
            ? JSON.parse(tournament.event_config || "[]") : (tournament.event_config || []);
          return Array.isArray(c) ? c : [];
        } catch (_) { return []; }
      })(),
    },
    revision,
    tables,
    on_table: onTable,
    callable,
    waiting: waiting.length,
    recent_finished: recent,
    // 終了タブのバッジ用: BYE/不戦勝を除いた「実際に行われ終了した」試合数 (recent は最大50件に丸めるため別途正確な件数を返す)
    finished_count: finished.filter(m => m.winner_name !== "BYE" && m.loser_name !== "BYE" && !m.is_walkover).length,
    referee_queue: getRefereeQueue(tournamentId).filter(r=>!index.refereeError(null,{id:r.loser_id,name:r.loser_name})),
    event_stats: eventStats,
    ...(desk ? { player_progress:index.players, referee_standby:standby, call_plan:plan } : {}),
    total_matches: allMatches.length,
    progress: (() => {
      // 平均試合時間と推定終了時刻 (目安)。不戦勝/BYE は除外。
      const durs = finished
        .filter(m => m.winner_name !== "BYE" && m.loser_name !== "BYE" && !m.is_walkover)
        .map(m => _durMin(m.started_at, m.finished_at))
        .filter(d => d != null && d < 240);
      const avg = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0;
      const remaining = callableRaw.length + waiting.length + onTable.length;
      const lanes = Math.max(1, onTable.length);
      let etaText = "", minsLeft = 0;
      if (avg && remaining) {
        minsLeft = Math.ceil(remaining / lanes) * avg;
        etaText = new Date(Date.now() + minsLeft * 60000)
          .toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
      }
      return { avg_match_min: avg, remaining, eta_text: etaText, eta_minutes_left: minsLeft };
    })(),
    vs_prev: (vs_prev === undefined ? null : vs_prev),   // 対昨年 進捗レース(未指定/データ無しは null)
  };
}

// 大会進行「タブ」の参照タブ用 (待機中/終了/総試合) — 全試合をコンパクトに返す。
// 進行中/次に呼ぶ は /live・/operations の既存ペイロードで描画するため、こちらは
// 「ユーザーが参照タブを開いた時だけ」遅延取得する想定 (公開 /live を軽量に保つ #233)。
// 1試合あたりの列を表示に必要なものへ絞り、bracket_number は entrants から join。
function getOpMatchList(tournamentId) {
  const tournament = getTournament(tournamentId);
  if (!tournament) return null;
  const rows = sqlite.prepare(`
    SELECT m.id, m.event, m.round, m.round_order, m.match_label, m.status, m.table_no,
      m.player1_name, m.player2_name, m.player1_team, m.player2_team,
      m.winner_name, m.loser_name, m.winner_team, m.loser_team, m.winner_sets, m.loser_sets,
      COALESCE(m.is_walkover,0) AS is_walkover, m.tie_results, m.live_sets_json,
      m.called_at, m.started_at, m.finished_at, m.duration_sec, m.result_source,
      e1.bracket_number AS player1_bracket_number,
      e2.bracket_number AS player2_bracket_number
    FROM matches m
    LEFT JOIN entrants e1 ON e1.id = m.player1_entrant_id
    LEFT JOIN entrants e2 ON e2.id = m.player2_entrant_id
    WHERE m.tournament_id=?
    ORDER BY m.bracket_round ASC, m.bracket_pos ASC, m.match_no ASC
  `).all(tournamentId);
  rows.forEach(m => {
    m.tie_results = _parseTieResults(m.tie_results);
    m.live = parseLiveScore(m.live_sets_json);
    delete m.live_sets_json;   // 生JSONは出さない(参照タブはパース済みliveのみ使う)
  });
  return { matches: rows, total: rows.length };
}

// 選手個人の試合状況 (マイ番号ポータル用)
// 進行中の試合・次の試合・直近結果を返す
function getPlayerLiveStatus(playerId, tournamentId) {
  playerId = resolvePlayerId(playerId);   // 統合済み旧IDのマイ選手登録/QRを生かす
  const player = stmts.getPlayer.get(playerId);
  if (!player) return null;

  // tournamentId が指定されていない場合、その選手が出場している ongoing 大会を自動選択
  let activeTournamentId = tournamentId;
  if (!activeTournamentId) {
    const ongoing = sqlite.prepare(`
      SELECT DISTINCT t.id, t.name, t.date FROM tournaments t
      JOIN tournament_players tp ON tp.tournament_id = t.id
      WHERE tp.player_id = ? AND t.status IN ('ongoing','scheduled')
      ORDER BY t.date DESC LIMIT 1
    `).get(playerId);
    if (ongoing) activeTournamentId = ongoing.id;
  }

  if (!activeTournamentId) {
    return {
      player: { id: player.id, name: player.name, team: player.team, rating: player.rating },
      tournament: null,
      current: null, next: null, recent: [],
      message: "出場中の大会がありません",
    };
  }

  const tournament = stmts.getTournament.get(activeTournamentId);
  // 指定された tournament_id が存在しない場合の防御 (#190: 不正IDでの 500 を防ぐ)
  if (!tournament) {
    return {
      player: { id: player.id, name: player.name, team: player.team, rating: player.rating },
      tournament: null,
      current: null, next: null, recent: [],
      message: "指定された大会が見つかりません",
    };
  }

  // 該当選手が player1/player2/referee として関わる試合を取得
  const allMine = sqlite.prepare(`
    SELECT * FROM matches
    WHERE tournament_id = ?
      AND ? IN (player1_id,player2_id,referee_id,referee_partner_id)
    ORDER BY bracket_round ASC, bracket_pos ASC, match_no ASC
  `).all(activeTournamentId, playerId)
    .map(m => ({ ...m, sets: JSON.parse(m.sets_json || "[]") }));

  // 現在 on_table の試合 (自分が選手 or 審判)
  const current = allMine.find(m => m.status === "on_table" &&
    (m.player1_id === playerId || m.player2_id === playerId)) || null;

  // 自分が審判担当中の試合
  const refereeing = allMine.find(m => m.status === "on_table" &&
    (m.referee_id === playerId || m.referee_partner_id === playerId)) || null;

  // 次に呼ばれる試合 (pending 状態で自分が選手)
  const nextCallable = allMine.find(m => m.status === "pending" &&
    (m.player1_id === playerId || m.player2_id === playerId)) || null;

  // それも無ければ waiting で自分が居る試合 (待機中)
  const nextWaiting = allMine.find(m => m.status === "waiting" &&
    (m.player1_id === playerId || m.player2_id === playerId)) || null;

  // 直近終了の自分の試合 (勝敗結果表示用)
  const recent = allMine
    .filter(m => m.status === "completed" &&
      (m.winner_id === playerId || m.loser_id === playerId))
    .sort((a, b) => (b.finished_at || "").localeCompare(a.finished_at || ""))
    .slice(0, 5);

  // 自分の状況判定 (画面表示用 enum)
  let myState;
  if (current) myState = "playing";        // 進行中
  else if (refereeing) myState = "refereeing"; // 審判中
  else if (nextCallable) myState = "callable"; // 呼出可能
  else if (nextWaiting) myState = "waiting";   // 待機
  else if (recent.length && allMine.every(m => m.status === "completed"))
    myState = "finished";                  // 大会終了 (全試合終了)
  else myState = "idle";

  return {
    player: { id: player.id, name: player.name, team: player.team,
              rating: player.rating, furigana: player.furigana },
    tournament: {
      id: tournament.id, name: tournament.name, date: tournament.date,
      venue: tournament.venue, status: tournament.status,
      court_rows: tournament.court_rows, court_cols: tournament.court_cols,
      hq_position: tournament.hq_position,
      numbering_origin: tournament.numbering_origin,
    },
    my_state: myState,
    current,            // 進行中試合 (自分が選手)
    refereeing,         // 審判担当中試合
    next: nextCallable || nextWaiting,  // 次の試合
    next_status: nextCallable ? "pending" : (nextWaiting ? "waiting" : null),
    recent,             // 直近結果
    // タイムスタンプ (変化検知用 - クライアントが diff してnotify)
    last_event_at: [
      current?.called_at, current?.started_at,
      nextCallable?.called_at,
      ...recent.map(r => r.finished_at)
    ].filter(Boolean).sort().reverse()[0] || tournament.updated_at,
  };
}

// イベント別ブラケット
function getBracket(tournamentId, event) {
  const matches = opStmts.getBracketMatches.all(tournamentId, event).map(m => ({
    ...m, sets: JSON.parse(m.sets_json || "[]")
  }));
  // round別にグループ化
  const byRound = {};
  matches.forEach(m => {
    const r = m.bracket_round || 0;
    (byRound[r] = byRound[r] || []).push(m);
  });
  return {
    event,
    rounds: Object.entries(byRound)
      .sort((a, b) => parseInt(a[0]) - parseInt(b[0]))
      .map(([r, ms]) => ({ round_number: parseInt(r), round_name: ms[0]?.round || "", matches: ms })),
  };
}

// イベントの全試合を削除（ブラケット再生成用）
// 2026-07-17: 結果入力済みガードを追加。全種目版(deleteAllBrackets)には needs_force があるのに
// 種目単位版は confirm 1回で確定結果ごと不可逆に消えていた(保護レベルの逆転)。
// 表(matches)や名簿の削除で、確定シートが「空の木/消えた出場を指す第N版」として孤児化する
// (dirty=falseのまま無警告で残る)のを防ぐ後始末(案B 2-1)。対象種目の生きているシート(確定/dirty/
// 旧配線)を superseded にする(履歴は残す)。event 未指定=大会全種目。includeDraft=名簿削除など出場
// そのものが消える削除では下書きも無効化する。
function _supersedeSheetsOnDelete(tournamentId, event, opts) {
  opts = opts || {};
  const inStatuses = opts.includeDraft
    ? "('confirmed','dirty','legacy_review','draft')"
    : "('confirmed','dirty','legacy_review')";
  const where = event ? " AND event=?" : "";
  const args = event ? [tournamentId, event] : [tournamentId];
  try {
    sqlite.prepare(`UPDATE bracket_sheets SET status='superseded'
      WHERE tournament_id=?${where} AND status IN ${inStatuses}`).run(...args);
  } catch (e) {}
}

function deleteEventMatches(tournamentId, event, opts) {
  opts = opts || {};
  const g = _destructiveGuard(tournamentId, event, opts.force, "トーナメント表を削除");
  if (g) return g;
  opStmts.deleteEventMatches.run(tournamentId, event);
  _supersedeSheetsOnDelete(tournamentId, event);   // 確定シートが空の木を指す孤児化を防ぐ
  return { ok: true };
}

// ── トーナメント表の手動ロック(event_config[].bracket_locked) ──
// 進行状態による自動ロックは廃止(force+確認で入替可)。守りたいときは運営が手動でロックする。
function _bracketLocked(tournamentId, event) {
  try {
    const t = stmts.getTournament.get(tournamentId);
    const cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
    return !!((cfg.find(c => c && c.name === event) || {}).bracket_locked);
  } catch (e) { return false; }
}
function setBracketLock(tournamentId, event, locked) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  let cfg = [];
  try { cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); } catch (e) { cfg = []; }
  let c = cfg.find(x => x && x.name === event);
  if (!c) { c = { name: event, type: /ダブルス|団体/.test(event) ? "doubles" : "singles", fee: 0, note: "ロック設定" }; cfg.push(c); }
  if (!locked) {
    const blocked = matchPapers.unlock(tournamentId,event);
    if (blocked) return blocked;
  }
  c.bracket_locked = !!locked;
  sqlite.prepare("UPDATE tournaments SET event_config=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(JSON.stringify(cfg), tournamentId);
  return { ok: true, event, locked: !!locked };
}

// 現在の全試合(matches)のnext_match_id/next_slotが、generateBracketが機械生成する
// 標準の位置演算配線(wantPos=floor(pos/2), wantSlot=(pos%2)+1)と完全一致しているかを判定する
// 純粋関数。罫線の自由配線編集(relinkBracketMatch)を一度も行っていない表は常にtrueになる
// (=既存の全回帰テストの挙動は一切変わらない)。運営が意図的に配線を組み替えた表はfalseになり、
// バリデータの決勝固定ペア検査がその場合だけ warn に格下げする根拠として使う。
function _isCanonicalTopology(matches, totalRounds) {
  const byId = new Map(matches.map(m => [m.id, m]));
  for (const m of matches) {
    if ((m.bracket_round || 1) >= totalRounds) continue;
    const pos = m.bracket_pos || 0;
    const wantPos = Math.floor(pos / 2), wantSlot = (pos % 2) + 1;
    const nx = m.next_match_id ? byId.get(m.next_match_id) : null;
    if (!nx || nx.bracket_round !== (m.bracket_round || 1) + 1 ||
        (nx.bracket_pos || 0) !== wantPos || (m.next_slot || 0) !== wantSlot) {
      return false;
    }
  }
  return true;
}

// ── トーナメント表の構造バリデータ ──────────────────────────
// 生成/抽選/手修正後の表が「細かな対戦設定どおり確実に通る」ことを機械検証する。
// 検査: 全員1回配置 / 枠・試合数の会計 / 登場回戦(entry_round)の区画成立 /
//       next_match連結(進出経路=罫線の整合。in-tree構造としての一般的な整合性) /
//       ブロック配分 / 決勝の固定ペア(Ａ×Ｂ・Ｃ×Ｄ、標準配置からの変更はwarnに格下げ)。
// missing(名簿に居るが未配置)は warn(後から申込が増えた等の正常運用があり得るため)。
// 二重配置・リンク不整合・登場回戦の不成立・標準配置での決勝ペア崩れは block(ok=false)。
function validateBracketStructure(tournamentId, event) {
  if (!event) return { ok: false, issues: [{ level: "block", msg: "event が必要です" }], summary: {} };
  const ms = opStmts.getBracketMatches.all(tournamentId, event);
  const issues = [];
  const push = (level, msg) => issues.push({ level, msg });
  if (!ms.length) return { ok: false, issues: [{ level: "block", msg: "トーナメント表がありません" }], summary: {} };
  const byId = new Map(ms.map(m => [m.id, m]));
  const rounds = {};
  ms.forEach(m => { (rounds[m.bracket_round] = rounds[m.bracket_round] || []).push(m); });
  const totalRounds = Math.max(...Object.keys(rounds).map(Number));
  const round1 = (rounds[1] || []).sort((a, b) => (a.bracket_pos || 0) - (b.bracket_pos || 0));
  const size = round1.length * 2;
  if (!Number.isInteger(Math.log2(size))) push("block", "1回戦の枠数(" + size + ")が2の累乗ではありません");
  for (let r = 1; r <= totalRounds; r++) {
    const want = size / Math.pow(2, r);
    const got = (rounds[r] || []).length;
    if (got !== want) push("block", r + "回戦の試合数が不正: " + got + "件(期待" + want + "件)");
  }
  // リーフ構成(1回戦の物理並び)
  const leaf = new Array(size).fill(null);
  round1.forEach(m => {
    [[1, m.player1_name, m.player1_entrant_id], [2, m.player2_name, m.player2_entrant_id]].forEach(([sk, nm, eid]) => {
      leaf[2 * (m.bracket_pos || 0) + (sk - 1)] = (nm && nm !== "BYE") ? { name: nm, eid } : null;
    });
  });
  const placedIds = new Map();
  leaf.forEach(lf => { if (lf && lf.eid) placedIds.set(lf.eid, (placedIds.get(lf.eid) || 0) + 1); });
  const entrants = entrantStmts.listByEvent.all(tournamentId, event)
    .filter(e => (e.status || "confirmed") === "confirmed");
  const missing = entrants.filter(e => !placedIds.has(e.id));
  missing.slice(0, 10).forEach(e => push("warn", "名簿の選手が表に居ません(未配置): " + (e.display_name || e.name)));
  if (missing.length > 10) push("warn", "…ほか未配置 " + (missing.length - 10) + " 名");
  [...placedIds.entries()].filter(([, c]) => c > 1).slice(0, 10).forEach(([id, c]) => {
    const e = entrants.find(x => x.id === id);
    push("block", "二重配置: " + ((e && (e.display_name || e.name)) || id) + " が" + c + "箇所に居ます");
  });
  const placedCount = leaf.filter(Boolean).length;
  // 登場回戦(entry_round>1)の区画成立(SS・2回戦シードの双方)
  let ssOk = 0;
  entrants.filter(e => (parseInt(e.entry_round) || 1) > 1).forEach(e => {
    const R = Math.max(1, Math.min(10, parseInt(e.entry_round) || 1));
    const w = Math.pow(2, R - 1);
    const g = leaf.findIndex(lf => lf && lf.eid === e.id);
    if (g < 0 || w > size) return;
    const start = Math.floor(g / w) * w;
    let clean = true;
    for (let i = start; clean && i < start + w; i++) if (i !== g && leaf[i]) clean = false;
    if (clean) ssOk++;
    else push("block", (e.display_name || e.name) + " の「" + R + "回戦から登場」が成立していません(区画に他の選手が居ます)");
  });
  // next_match 連結(進出経路=罫線の整合)。罫線の自由配線編集(relinkBracketMatch)後も
  // 成立する、6つの不変条件による検証(in-tree構造としての一般的な整合性チェック):
  //   ①存在 ②回戦前進(飛び越え禁止) ③スロット範囲 ④スロット競合なし ⑤入力の完全被覆
  //   ⑥到達可能性(防御的二重チェック)。
  // 「次は必ずfloor(pos/2)・slot=(pos%2)+1でなければならない」という“標準配置そのものか”の
  // 判定はここでは行わない(自由配線で意図的に変わり得るため)。標準からの逸脱有無は決勝固定
  // ペア検査の isCanonical 判定でのみ扱う(下記)。
  const slotOwners = new Map();   // "matchId:slot" -> [送り元試合,...](競合検出用)
  for (let r = 1; r < totalRounds; r++) {
    for (const m of (rounds[r] || [])) {
      const pos = m.bracket_pos || 0;
      const nx = m.next_match_id ? byId.get(m.next_match_id) : null;
      if (!nx) { push("block", r + "回戦 " + (pos + 1) + "試合目の進出先リンクがありません"); continue; }
      if (nx.bracket_round !== r + 1) {
        push("block", r + "回戦 " + (pos + 1) + "試合目の進出先が前後の回戦を飛び越えています(" +
          nx.bracket_round + "回戦を指しています)");
        continue;
      }
      const ns = m.next_slot || 0;
      if (ns !== 1 && ns !== 2) {
        push("block", r + "回戦 " + (pos + 1) + "試合目の進出先スロットが不正です(" + ns + ")");
        continue;
      }
      const key = nx.id + ":" + ns;
      if (!slotOwners.has(key)) slotOwners.set(key, []);
      slotOwners.get(key).push(m);
    }
  }
  // ④スロット競合なし: 同じ(次の試合・スロット)を2つ以上の試合が指していないか
  for (const [key, owners] of slotOwners.entries()) {
    if (owners.length > 1) {
      const nx = byId.get(key.split(":")[0]);
      const nxLabel = nx ? (nx.bracket_round + "回戦" + ((nx.bracket_pos || 0) + 1)) : key.split(":")[0];
      push("block", "進出先が重複しています: " +
        owners.map(o => o.bracket_round + "回戦" + ((o.bracket_pos || 0) + 1)).join(" と ") +
        " が同じ枠(" + nxLabel + "・slot" + key.split(":")[1] + ")を指しています");
    }
  }
  // ⑤入力の完全被覆: 2回戦以降の各試合の2スロットは、必ず前回戦のいずれかの試合から
  // 1本ずつ埋まっていること(直接DB改変等で欠落した進出経路を検出)
  for (let r = 2; r <= totalRounds; r++) {
    for (const m of (rounds[r] || [])) {
      for (const s of [1, 2]) {
        if (!slotOwners.has(m.id + ":" + s)) {
          push("block", r + "回戦 " + ((m.bracket_pos || 0) + 1) + "試合目のslot" + s + "へ進出してくる試合がありません");
        }
      }
    }
  }
  // ⑥到達可能性(防御的二重チェック): 決勝がちょうど1つで、そこから逆向きに全試合が辿れること
  {
    const finalMatches = rounds[totalRounds] || [];
    if (finalMatches.length === 1) {
      const incomingOf = new Map();   // matchId -> [送り元試合,...]
      for (const owners of slotOwners.values()) owners.forEach(() => {});
      for (const m of ms) {
        if (!m.next_match_id) continue;
        if (!incomingOf.has(m.next_match_id)) incomingOf.set(m.next_match_id, []);
        incomingOf.get(m.next_match_id).push(m.id);
      }
      const reach = new Set([finalMatches[0].id]);
      const queue = [finalMatches[0].id];
      while (queue.length) {
        const cur = queue.shift();
        for (const srcId of (incomingOf.get(cur) || [])) {
          if (!reach.has(srcId)) { reach.add(srcId); queue.push(srcId); }
        }
      }
      if (reach.size !== ms.length) {
        push("block", "到達できない試合があります(" + (ms.length - reach.size) + "件)。表の構造が壊れています");
      }
    }
  }
  // ブロック配分 + 決勝の固定ペア(4ブロック時: 準決勝=Ａ×Ｂ/Ｃ×Ｄ → 決勝)
  const t = stmts.getTournament.get(tournamentId);
  let isOpen = false;
  try {
    const cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
    isOpen = !!((cfg.find(c => c && c.name === event) || {}).open);
  } catch (e) { isOpen = false; }
  const nB = (isOpen && size >= 16) ? 4 : (size >= 256 ? size / 128 : 1);
  let blocks = null, finalsFixed = null;
  if (nB >= 2) {
    const BLK = size / nB;
    blocks = new Array(nB).fill(0);
    leaf.forEach((lf, g) => { if (lf) blocks[Math.floor(g / BLK)]++; });
    if (isOpen && Math.max(...blocks) - Math.min(...blocks) > 1) {
      push("warn", "ブロック人数が不均等です: " + blocks.join("・"));
    }
    if (nB === 4 && totalRounds >= 3) {
      const bf = (rounds[totalRounds - 2] || []).sort((a, b) => (a.bracket_pos || 0) - (b.bracket_pos || 0));
      const semi = rounds[totalRounds - 1] || [];
      finalsFixed = bf.length === 4 &&
        bf[0].next_match_id === bf[1].next_match_id &&
        bf[2].next_match_id === bf[3].next_match_id &&
        bf[0].next_match_id !== bf[2].next_match_id &&
        semi.every(s2 => s2.next_match_id && byId.get(s2.next_match_id) && byId.get(s2.next_match_id).bracket_round === totalRounds);
      if (!finalsFixed) {
        // 罫線の自由配線編集(relinkBracketMatch)により、運営が標準配置から意図的に組み替えた
        // 形跡がある(isCanonical=false)場合は、この崩れを「異常」ではなく「意図的な変更」として
        // warnに格下げする。何も自由配線していない(常にgenerateBracketの機械生成配線のまま)
        // 場合は、従来どおり厳格にblockのまま(既存の全回帰テストの挙動を一切変えない)。
        const canonical = _isCanonicalTopology(ms, totalRounds);
        push(canonical ? "block" : "warn",
          canonical
            ? "決勝トーナメントの固定ペア(Ａ優勝×Ｂ優勝/Ｃ優勝×Ｄ優勝→決勝)が崩れています"
            : "決勝トーナメントの組み合わせが標準(Ａ×Ｂ/Ｃ×Ｄ)から手動変更されています(意図的な変更であれば問題ありません)");
      }
    }
  }
  const ok = !issues.some(i => i.level === "block");
  return { ok, issues, summary: {
    size, total_rounds: totalRounds, players: placedCount, byes: size - placedCount,
    entrants: entrants.length, unplaced: missing.length, ss_ok: ssOk,
    ...(blocks ? { blocks } : {}), ...(finalsFixed != null ? { finals_fixed: finalsFixed } : {}),
  } };
}

// 作成済みトーナメント表(全種目の matches=ブラケット/リーグとも)を一括削除する。名簿(entrants)は残す。
// 結果入力済みの実対戦(不戦勝を除く)があるときは needs_force で確認を求める(当日データの誤消去防止)。
function deleteAllBrackets(tournamentId, opts) {
  opts = opts || {};
  const events = sqlite.prepare(
    "SELECT event, COUNT(*) c FROM matches WHERE tournament_id=? GROUP BY event ORDER BY event"
  ).all(tournamentId);
  if (!events.length) return { ok: true, deleted: 0, events: [] };
  const done = sqlite.prepare(`
    SELECT COUNT(*) c FROM matches WHERE tournament_id=? AND status='completed'
      AND winner_name != 'BYE' AND loser_name != 'BYE' AND COALESCE(is_walkover,0)=0
  `).get(tournamentId).c;
  if (done > 0 && !opts.force) {
    return {
      error: "結果入力済みの試合が" + done + "件あります。全削除すると結果も消えます。",
      needs_force: true, completed: done, events: events.map(e => e.event),
    };
  }
  const deleted = sqlite.prepare("DELETE FROM matches WHERE tournament_id=?").run(tournamentId).changes;
  _supersedeSheetsOnDelete(tournamentId, null);   // 全種目の確定シートを孤児化させない(案B 2-1)
  return { ok: true, deleted, events: events.map(e => e.event), completed_deleted: done };
}

// 名簿(出場者)の一括削除。event 指定=その種目, 未指定=大会全種目。entrants と該当 matches(表)を消す。
// 取込のやり直し用。結果入力済みの有無は呼出側(server)が rosterStats で確認・ガードする。
function deleteRoster(tournamentId, event) {
  const run = sqlite.transaction(() => {
    let m, e;
    if (event) {
      m = sqlite.prepare("DELETE FROM matches WHERE tournament_id=? AND event=?").run(tournamentId, event).changes;
      e = sqlite.prepare("DELETE FROM entrants WHERE tournament_id=? AND event=?").run(tournamentId, event).changes;
    } else {
      m = sqlite.prepare("DELETE FROM matches WHERE tournament_id=?").run(tournamentId).changes;
      e = sqlite.prepare("DELETE FROM entrants WHERE tournament_id=?").run(tournamentId).changes;
    }
    // 出場そのものが消える=シートの席が死んだIDを指す。下書きも含めて無効化する(案B 2-1)。
    _supersedeSheetsOnDelete(tournamentId, event || null, { includeDraft: true });
    return { matches: m, entrants: e };
  });
  return { ok: true, ...run() };
}
// 削除対象の件数 + 結果入力済み試合数(確認ダイアログ/ガード用)。
function rosterStats(tournamentId, event) {
  const w = event ? " AND event=?" : "";
  const args = event ? [tournamentId, event] : [tournamentId];
  const entrants = sqlite.prepare("SELECT COUNT(*) c FROM entrants WHERE tournament_id=?" + w).get(...args).c;
  const completed = sqlite.prepare("SELECT COUNT(*) c FROM matches WHERE tournament_id=?" + w + " AND status='completed'").get(...args).c;
  return { entrants, completed };
}

// ═══════════════════════════════════════════════════════
// 試合検索 (試合結果DB)
// ═══════════════════════════════════════════════════════
function searchMatches(filters) {
  filters = filters || {};
  let sql = `
    SELECT m.*, t.name AS tournament_name, t.date AS tournament_date,
           t.venue AS tournament_venue, t.category AS tournament_category
    FROM matches m
    LEFT JOIN tournaments t ON m.tournament_id = t.id
    WHERE m.status = 'completed' AND m.winner_name != ''
      AND m.loser_name != 'BYE' AND m.winner_name != 'BYE'
  `;
  const params = [];

  if (filters.tournament_id) {
    sql += ` AND m.tournament_id = ?`;
    params.push(filters.tournament_id);
  }
  if (filters.year) {
    sql += ` AND (substr(COALESCE(NULLIF(t.date,''), m.played_at), 1, 4) = ?)`;
    params.push(String(filters.year));
  }
  if (filters.event) {
    sql += ` AND m.event LIKE ?`;
    params.push("%" + filters.event + "%");
  }
  if (filters.round) {
    sql += ` AND m.round = ?`;
    params.push(filters.round);
  }
  if (filters.category) {
    sql += ` AND t.category = ?`;
    params.push(filters.category);
  }
  if (filters.player_id) {
    sql += ` AND (m.winner_id = ? OR m.loser_id = ?)`;
    params.push(filters.player_id, filters.player_id);
  }
  if (filters.player_name) {
    sql += ` AND (m.winner_name LIKE ? OR m.loser_name LIKE ?)`;
    const q = "%" + filters.player_name + "%";
    params.push(q, q);
  }
  if (filters.team) {
    sql += ` AND (m.winner_team LIKE ? OR m.loser_team LIKE ?)`;
    const q = "%" + filters.team + "%";
    params.push(q, q);
  }
  if (filters.opponent_name) {
    // 選手指定がある時のみ意味あり: 対戦相手で絞り込み
    sql += ` AND (m.winner_name LIKE ? OR m.loser_name LIKE ?)`;
    const q = "%" + filters.opponent_name + "%";
    params.push(q, q);
  }
  if (filters.min_total_sets != null) {
    sql += ` AND (m.winner_sets + m.loser_sets) >= ?`;
    params.push(parseInt(filters.min_total_sets));
  }
  if (filters.max_total_sets != null) {
    sql += ` AND (m.winner_sets + m.loser_sets) <= ?`;
    params.push(parseInt(filters.max_total_sets));
  }

  sql += ` ORDER BY t.date DESC, m.round_order ASC, m.match_no ASC`;
  const limit = Math.min(parseInt(filters.limit) || 50, 500);
  const offset = parseInt(filters.offset) || 0;
  sql += ` LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const rows = sqlite.prepare(sql).all(...params);
  return rows.map(m => ({ ...m, sets: JSON.parse(m.sets_json || "[]") }));
}

function countMatchesForSearch(filters) {
  filters = filters || {};
  let sql = `
    SELECT COUNT(*) AS c FROM matches m
    LEFT JOIN tournaments t ON m.tournament_id = t.id
    WHERE m.status = 'completed' AND m.winner_name != ''
      AND m.loser_name != 'BYE' AND m.winner_name != 'BYE'
  `;
  const params = [];
  if (filters.tournament_id) { sql += ` AND m.tournament_id = ?`; params.push(filters.tournament_id); }
  if (filters.year) {
    sql += ` AND (substr(COALESCE(NULLIF(t.date,''), m.played_at), 1, 4) = ?)`;
    params.push(String(filters.year));
  }
  if (filters.event) { sql += ` AND m.event LIKE ?`; params.push("%" + filters.event + "%"); }
  if (filters.round) { sql += ` AND m.round = ?`; params.push(filters.round); }
  if (filters.category) { sql += ` AND t.category = ?`; params.push(filters.category); }
  if (filters.player_id) {
    sql += ` AND (m.winner_id = ? OR m.loser_id = ?)`;
    params.push(filters.player_id, filters.player_id);
  }
  if (filters.player_name) {
    sql += ` AND (m.winner_name LIKE ? OR m.loser_name LIKE ?)`;
    const q = "%" + filters.player_name + "%";
    params.push(q, q);
  }
  if (filters.team) {
    sql += ` AND (m.winner_team LIKE ? OR m.loser_team LIKE ?)`;
    const q = "%" + filters.team + "%";
    params.push(q, q);
  }
  return sqlite.prepare(sql).get(...params).c;
}

// 検索フィルターオプション(プルダウン用)
function getSearchFilters() {
  return {
    tournaments: sqlite.prepare(`
      SELECT id, name, date, category FROM tournaments
      ORDER BY date DESC LIMIT 200
    `).all(),
    years: sqlite.prepare(`
      SELECT DISTINCT substr(date, 1, 4) AS year FROM tournaments
      WHERE date != '' ORDER BY year DESC
    `).all().map(r => r.year).filter(Boolean),
    events: sqlite.prepare(`
      SELECT DISTINCT event FROM matches WHERE event != '' ORDER BY event
    `).all().map(r => r.event),
    rounds: sqlite.prepare(`
      SELECT DISTINCT round, round_order FROM matches WHERE round != ''
      ORDER BY round_order ASC
    `).all().map(r => r.round),
    categories: sqlite.prepare(`
      SELECT DISTINCT category FROM tournaments WHERE category != '' ORDER BY category
    `).all().map(r => r.category),
  };
}

// ═══════════════════════════════════════════════════════
// 対戦相手別戦績 (Head-to-Head)
// ═══════════════════════════════════════════════════════
// 集計母集団は通算(getMatchesByPlayer/getPlayerLevelStats)と同一=地区大会のみ
// (全道/全国 hokkaido/national は選手DBに反映しない独立運用 #227)。2026-07-17統一:
// 従来ここだけ除外が無く、選手詳細の「通算」と「対戦相手別」で勝敗合計が食い違っていた。
function getPlayerOpponents(playerId) {
  playerId = resolvePlayerId(playerId);
  const wins = sqlite.prepare(`
    SELECT m.loser_id AS opp_id, m.loser_name AS opp_name, m.loser_team AS opp_team,
      COUNT(*) AS count
    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
    WHERE m.winner_id = ? AND m.loser_id IS NOT NULL
      AND m.status = 'completed' AND m.loser_name != 'BYE'
      AND COALESCE(m.is_walkover,0) = 0
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    GROUP BY m.loser_id
  `).all(playerId);
  const losses = sqlite.prepare(`
    SELECT m.winner_id AS opp_id, m.winner_name AS opp_name, m.winner_team AS opp_team,
      COUNT(*) AS count
    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
    WHERE m.loser_id = ? AND m.winner_id IS NOT NULL
      AND m.status = 'completed' AND m.winner_name != 'BYE'
      AND COALESCE(m.is_walkover,0) = 0
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    GROUP BY m.winner_id
  `).all(playerId);
  const map = {};
  wins.forEach(w => {
    if (!w.opp_id) return;
    map[w.opp_id] = { opp_id: w.opp_id, name: w.opp_name, team: w.opp_team, wins: w.count, losses: 0 };
  });
  losses.forEach(l => {
    if (!l.opp_id) return;
    if (!map[l.opp_id]) map[l.opp_id] = { opp_id: l.opp_id, name: l.opp_name, team: l.opp_team, wins: 0, losses: 0 };
    map[l.opp_id].losses = l.count;
  });
  return Object.values(map).map(o => ({
    ...o, total: o.wins + o.losses,
    win_rate: o.wins + o.losses === 0 ? 0 : Math.round(o.wins / (o.wins + o.losses) * 100),
  })).sort((a, b) => b.total - a.total);
}

// 選手の種目別統計(母集団は通算と同一=地区のみ。2026-07-17統一)
function getPlayerEventStats(playerId) {
  playerId = resolvePlayerId(playerId);
  const stats = sqlite.prepare(`
    SELECT m.event,
      SUM(CASE WHEN m.winner_id = ? THEN 1 ELSE 0 END) AS wins,
      SUM(CASE WHEN m.loser_id = ? THEN 1 ELSE 0 END) AS losses,
      SUM(CASE WHEN m.winner_id = ? THEN m.winner_sets WHEN m.loser_id = ? THEN m.loser_sets ELSE 0 END) AS sets_won,
      SUM(CASE WHEN m.winner_id = ? THEN m.loser_sets WHEN m.loser_id = ? THEN m.winner_sets ELSE 0 END) AS sets_lost
    FROM matches m JOIN tournaments t ON t.id = m.tournament_id
    WHERE (m.winner_id = ? OR m.loser_id = ?)
      AND m.status = 'completed' AND m.event != ''
      AND m.loser_name != 'BYE' AND m.winner_name != 'BYE' AND COALESCE(m.is_walkover,0) = 0
      AND COALESCE(t.level,'district') NOT IN ('hokkaido','national')
    GROUP BY m.event
    ORDER BY (wins + losses) DESC
  `).all(playerId, playerId, playerId, playerId, playerId, playerId, playerId, playerId);
  return stats;
}

// ═══════════════════════════════════════════════════════
// 大会申込 (Entry / Application)
// ═══════════════════════════════════════════════════════
const entryStmts = {
  insertOrUpdateEntry: sqlite.prepare(`
    INSERT INTO tournament_players (tournament_id, player_id, event, seed, status, applied_at, entry_note)
    VALUES (@tournament_id, @player_id, @event, @seed, @status, @applied_at, @entry_note)
    ON CONFLICT(tournament_id, player_id, event) DO UPDATE SET
      status = excluded.status,
      applied_at = COALESCE(NULLIF(tournament_players.applied_at, ''), excluded.applied_at),
      entry_note = excluded.entry_note
  `),
  setEntryStatus: sqlite.prepare(`
    UPDATE tournament_players SET status = ?
    WHERE tournament_id = ? AND player_id = ?
  `),
  setEntryStatusForEvent: sqlite.prepare(`
    UPDATE tournament_players SET status = ?
    WHERE tournament_id = ? AND player_id = ? AND event = ?
  `),
  setEntrySeed: sqlite.prepare(`
    UPDATE tournament_players SET seed = ?
    WHERE tournament_id = ? AND player_id = ? AND event = ?
  `),
};

// ── Phase4: 申込原本(entry_submissions) + 申込者本人の閲覧トークン ──
const submissionStmts = {
  insert: sqlite.prepare(`
    INSERT INTO entry_submissions (
      id, tournament_id, token_hash, op_id, contact_name, contact_email, contact_tel,
      team_name, total_amount, entrant_ids, payload_json, source, screened_count, extra_json,
      options_json
    ) VALUES (
      @id, @tournament_id, @token_hash, @op_id, @contact_name, @contact_email, @contact_tel,
      @team_name, @total_amount, @entrant_ids, @payload_json, @source, @screened_count, @extra_json,
      @options_json
    )
  `),
  getByTokenHash: sqlite.prepare(`SELECT * FROM entry_submissions WHERE token_hash = ?`),
  getById: sqlite.prepare(`SELECT * FROM entry_submissions WHERE id = ?`),
  getByOpId: sqlite.prepare(
    `SELECT * FROM entry_submissions WHERE tournament_id = ? AND op_id = ? AND op_id <> '' LIMIT 1`),
  listByTournament: sqlite.prepare(
    `SELECT * FROM entry_submissions WHERE tournament_id = ? ORDER BY created_at DESC`),
  // 併合時に原本の集計を更新
  updateTotals: sqlite.prepare(
    `UPDATE entry_submissions SET entrant_ids = @entrant_ids, total_amount = @total_amount,
       token_hash = @token_hash, op_id = @op_id WHERE id = @id`),
  // 申込番号トークン → submission の対応表(1申込に複数トークン可)
  addToken: sqlite.prepare(
    `INSERT OR IGNORE INTO submission_tokens (token_hash, submission_id) VALUES (?, ?)`),
  subIdByToken: sqlite.prepare(`SELECT submission_id FROM submission_tokens WHERE token_hash = ?`),
};

// team_members 列(JSON配列文字列)を安全に配列へ。壊れていれば空配列。
function safeParseMembers(jsonStr) {
  if (!jsonStr) return [];
  try {
    const a = JSON.parse(jsonStr);
    return Array.isArray(a) ? a.filter(Boolean).map(String) : [];
  } catch (_) { return []; }
}
// entrant の団体メンバー: 構造化列(team_members)優先、無ければ旧note解析へフォールバック。
function entrantMembers(e) {
  if (!e) return [];
  const fromCol = safeParseMembers(e.team_members);
  if (fromCol.length) return fromCol;
  return parseTeamMembers(e.note);
}
// 「団体 entrant か / 実ダブルスのペアか」の唯一の判定。種目名と入替/品質チェックの両方で使い、
// 散在した /団体/ 正規表現や entrantMembers チェックの食い違い(=入替スコープと表示のズレ)を防ぐ。
function isTeamEntrant(e) {
  return !!e && (/団体/.test(String(e.event || "")) || entrantMembers(e).length > 0);
}
function hasPartner(e) {
  return !!(e && (e.partner_name || e.partner_surname || e.partner_given_name));
}
function isRealDoublesPair(e) {
  return !!(e && e.is_doubles) && !isTeamEntrant(e) && hasPartner(e);
}
// 重複エントリー判定の正準キー。サーバ(validateEntrants)とクライアント(TMgmt._dupKey)で
// 同一規則を使い、画面ごとに重複件数が食い違うのを防ぐ。シングルス=種目+氏名+所属、
// ダブルス=種目+「2名(氏名@所属)を整列して連結」(A/B と B/A を同一視)。空白は畳む。
// 氏名が空(ダブルスは両名空)の行は重複対象外として null を返す(別途 missing_name で扱う)。
function _dupNorm(s) { return String(s == null ? "" : s).replace(/\s+/g, "").trim(); }
function entrantDupKey(e) {
  if (!e) return null;
  const ev = _dupNorm(e.event);
  if (e.is_doubles) {
    if (!_dupNorm(e.name) && !_dupNorm(e.partner_name)) return null;
    const pair = [_dupNorm(e.name) + "@" + _dupNorm(e.team),
                  _dupNorm(e.partner_name) + "@" + _dupNorm(e.partner_team)].sort().join("|");
    return "D:" + ev + ":" + pair;
  }
  if (!_dupNorm(e.name)) return null;
  return "S:" + ev + ":" + _dupNorm(e.name) + "@" + _dupNorm(e.team);
}

// 申込者本人用トークン: 紛らわしい文字を除いた12桁(ハイフン無し。旧データは4-4-4区切りで、照合は両対応)。
// 平文は申込者にのみ返し、DBには SHA-256 ハッシュのみ保持する(漏洩時も逆算不可)。
// 文字種(2026-12-02 オーナー指示): 0/O/1/I/l を使わない。小文字も大文字として照合するので I と l は同じ字=L も外す。
// 大文字23字(A-Z から I・L・O を除く)+数字8字(2-9) = 31種。31^12 ≒ 7.9e17(約59.5bit)。旧は32種(Lを含む)。
// 既に発行済みの番号(L を含むものがある)は、照合側が従来どおり受け付けるのでそのまま使える。
const _TOKEN_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function _genApplicantToken() {
  const A = _TOKEN_ALPHABET, n = A.length;   // 31
  const limit = 256 - (256 % n);             // 248。これ以上の乱数は捨てる(モジュロ偏りを無くす)
  let s = "";
  while (s.length < 12) {
    const buf = crypto.randomBytes(16);
    for (let i = 0; i < buf.length && s.length < 12; i++) if (buf[i] < limit) s += A[buf[i] % n];
  }
  return s;   // ハイフン無し12桁
}
// 申込番号の正規化(入口すべてで共通): 全角英数→半角、空白・ハイフン類を除去、大文字化。
// 0とOなどの読み替えはしない(入力側の曖昧な補正は入れない)。照合は正規化後の文字列のSHA-256。
function _normToken(token) {
  return String(token || "").normalize("NFKC")
    .replace(/[\s\u3000\-\u2010-\u2015\u2212\u30FC]/g, "").toUpperCase();
}
function _hashToken(token) {
  return crypto.createHash("sha256").update(_normToken(token)).digest("hex");
}

// トークン(申込番号)から submission 行を引く。新方式: submission_tokens 対応表。
// 旧データ(対応表未backfill)向けに entry_submissions.token_hash 直引きもフォールバック。
function _submissionByToken(token) {
  const h = _hashToken(token);
  const map = submissionStmts.subIdByToken.get(h);
  if (map) return submissionStmts.getById.get(map.submission_id) || null;
  return submissionStmts.getByTokenHash.get(h) || null;
}

// セッション交換専用。表示用の申込内容や連絡先を返さず、所有者IDだけを返す。
function resolveSubmissionToken(token) {
  if (!token) return null;
  const sub = _submissionByToken(token);
  return sub ? { id: sub.id, tournament_id: sub.tournament_id } : null;
}

// 申込者本人がトークンで自分の申込を閲覧する(閲覧のみ)。連絡先メール等の生PIIは返さない。
// 閲覧する申込内容は submission_id に紐づく entrants を「生で」引くため、部分再送で
// 後から併合された種目も(同じトークンで)常に全件表示される (Phase4残: 併合)。
// ── 申込PIIの保持・削除 ──
// 申込原本(entry_submissions)とそれが作った entrants の連絡先(氏名/メール/電話)を匿名化する。
// 構造(件数・トークン・集計)は残しつつ生PIIだけ消す。削除依頼(本人/保護者)対応・保持期間超過の purge に使う。
function deleteSubmissionPII(submissionId, opts = {}) {
  const sub = sqlite.prepare("SELECT * FROM entry_submissions WHERE id=?").get(submissionId);
  if (!sub) return { error: "申込原本が見つかりません" };
  const txn = sqlite.transaction(() => {
    // 連絡先 + 申込単位の構造化データ(引率者/顧問/コーチ名・自由回答=PIIを含みうる)を匿名化。
    sqlite.prepare("DELETE FROM entry_mail_jobs WHERE submission_id=?").run(submissionId);
    sqlite.prepare("DELETE FROM entry_change_mail_jobs WHERE submission_id=?").run(submissionId);
    sqlite.prepare("DELETE FROM sheet_backup_log WHERE submission_id=?").run(submissionId);   // 控えの送信記録(氏名を含む)
    sqlite.prepare("DELETE FROM entry_receipts WHERE submission_id=?").run(submissionId);
    sqlite.prepare("DELETE FROM entry_edit_receipts WHERE submission_id=?").run(submissionId);
    sqlite.prepare("UPDATE entry_submissions SET contact_name='', contact_email='', contact_tel='', extra_json='' WHERE id=?").run(submissionId);
    // 入金メモは自由記述(振込名義などが書かれうる)なので連絡先と同じ扱いで消す。金額と状態は集計のため残す。
    sqlite.prepare("UPDATE entry_submissions SET pay_note='' WHERE id=?").run(submissionId);
    // 原本JSON(payload_json)から連絡先 + 引率者/顧問/コーチ/自由回答を除去
    let pj = null; try { pj = JSON.parse(sub.payload_json || "null"); } catch (e) {}
    if (pj && typeof pj === "object") {
      ["contact", "contact_info", "contact_name", "contact_email", "contact_tel", "email", "tel", "phone",
        "supervisor", "advisor", "coach", "extra"].forEach(k => { delete pj[k]; });
      // 各種目行の自由回答/学年/生年月日申告も落とす(entries[].extra)
      if (Array.isArray(pj.entries)) pj.entries = pj.entries.map(e => { const c = { ...e }; delete c.extra; return c; });
      sqlite.prepare("UPDATE entry_submissions SET payload_json=? WHERE id=?").run(JSON.stringify(pj), submissionId);
    } else if (sub.payload_json) {
      sqlite.prepare("UPDATE entry_submissions SET payload_json='' WHERE id=?").run(submissionId);
    }
    // 紐づく entrants の連絡先列 + 選手行スコープの申告(生年月日/学年/自由回答)を匿名化
    // (submission_id と原本 entrant_ids の両経路で漏れなく)。
    sqlite.prepare("UPDATE entrants SET contact_name='', contact_email='', contact_tel='', extra_json='' WHERE submission_id=?").run(submissionId);
    let ids = []; try { ids = JSON.parse(sub.entrant_ids || "[]"); } catch (e) {}
    if (Array.isArray(ids)) { const u = sqlite.prepare("UPDATE entrants SET contact_name='', contact_email='', contact_tel='', extra_json='' WHERE id=?"); ids.forEach(id => id && u.run(id)); }
    // 閲覧トークン: 明示削除時のみ失効(purge では閲覧導線は残り、中身が匿名化されるだけ)
    if (opts.revoke_tokens) sqlite.prepare("DELETE FROM submission_tokens WHERE submission_id=?").run(submissionId);
  });
  txn();
  return { ok: true, id: submissionId, anonymized: true };
}

// 領収書の印刷用: 申込団体ごとの金額(lib/receipt-print.js の receiptTeams)。入金の記録ではなく、申込時に保存した参加費の合計。
function getReceiptTeams(tournamentId) {
  const { receiptTeams } = require("./lib/receipt-print");
  const subs = sqlite.prepare("SELECT id, team_name FROM entry_submissions WHERE tournament_id=?").all(String(tournamentId || ""));
  const ents = entrantStmts.listByTournament.all(String(tournamentId || ""));
  return receiptTeams(subs, ents, savedEntryFee);
}

// ── 申込1件の削除(受付台帳の「この申込を削除」) ──
// 取り消し(出場を数から外すだけ)と違い、申込そのものを台帳から消す。誤操作に備え、削除前の中身を
// deleted_submissions に丸ごと控え、restoreDeletedSubmission で元に戻せる。既存テーブルの列は変えない。
// 組合せ(試合)に入っている出場がある申込は消さない(表が壊れるため)。
function deleteSubmission(submissionId, opts = {}) {
  const sub = sqlite.prepare("SELECT * FROM entry_submissions WHERE id=?").get(String(submissionId || ""));
  if (!sub) return { error: "申込が見つかりません" };
  const ents = sqlite.prepare("SELECT * FROM entrants WHERE submission_id=?").all(sub.id);
  let ids = []; try { ids = JSON.parse(sub.entrant_ids || "[]") || []; } catch (_) { ids = []; }
  const have = new Set(ents.map(e => e.id));
  ids.forEach(id => { if (id && !have.has(id)) { const e = entrantStmts.get.get(id); if (e) { ents.push(e); have.add(id); } } });
  const used = ents.length ? sqlite.prepare(
    `SELECT COUNT(*) c FROM matches WHERE player1_entrant_id IN (${ents.map(() => "?").join(",")}) OR player2_entrant_id IN (${ents.map(() => "?").join(",")})`
  ).get(...ents.map(e => e.id), ...ents.map(e => e.id)).c : 0;
  if (used) return { error: "組合せに入っている出場があるため、この申込は削除できません。" };
  // 2段階: 先に「取り消し」(出場を数から外す)をしてから削除する。生きている出場が残る申込は消さない
  if (ents.some(e => e.status !== "cancelled")) return { error: "先に取り消してください。取り消し済みの申込だけ削除できます。", need_cancel: true };
  const snap = {
    submission: sub,
    entrants: ents,
    tokens: sqlite.prepare("SELECT * FROM submission_tokens WHERE submission_id=?").all(sub.id),
    changes: sqlite.prepare("SELECT * FROM entry_changes WHERE submission_id=?").all(sub.id),
    mail_jobs: sqlite.prepare("SELECT * FROM entry_mail_jobs WHERE submission_id=?").all(sub.id),
    change_mail_jobs: sqlite.prepare("SELECT * FROM entry_change_mail_jobs WHERE submission_id=?").all(sub.id),
  };
  const backupId = uid();
  sqlite.transaction(() => {
    sqlite.prepare(`INSERT INTO deleted_submissions (id, tournament_id, submission_id, team_name, entrant_count, reason, operator, snapshot_json)
      VALUES (?,?,?,?,?,?,?,?)`).run(backupId, sub.tournament_id, sub.id, sub.team_name || "", ents.length,
      String(opts.reason || "").slice(0, 200), String(opts.operator || "").slice(0, 80), JSON.stringify(snap));
    ents.forEach(e => entrantStmts.delete.run(e.id));
    sqlite.prepare("DELETE FROM submission_tokens WHERE submission_id=?").run(sub.id);
    sqlite.prepare("DELETE FROM entry_mail_jobs WHERE submission_id=?").run(sub.id);
    sqlite.prepare("DELETE FROM entry_submissions WHERE id=?").run(sub.id);
    _recordEntryChange({ tournament_id: sub.tournament_id, submission_id: sub.id, kind: "delete_submission",
      before: { team: sub.team_name || "", entrants: ents.length }, reason: opts.reason, actor: "admin" });
  })();
  return { ok: true, backup_id: backupId, team_name: sub.team_name || "", entrants: ents.length, tournament_id: sub.tournament_id };
}

function listDeletedSubmissions(tournamentId) {
  return sqlite.prepare(`SELECT id, submission_id, team_name, entrant_count, reason, operator, deleted_at, restored_at
    FROM deleted_submissions WHERE tournament_id=? ORDER BY deleted_at DESC, rowid DESC LIMIT 50`).all(String(tournamentId || ""));
}

function restoreDeletedSubmission(backupId) {
  const b = sqlite.prepare("SELECT * FROM deleted_submissions WHERE id=?").get(String(backupId || ""));
  if (!b) return { error: "削除の控えが見つかりません" };
  if (b.restored_at) return { error: "すでに元に戻してあります" };
  let snap; try { snap = JSON.parse(b.snapshot_json); } catch (_) { return { error: "控えの中身を読めません" }; }
  if (sqlite.prepare("SELECT 1 FROM entry_submissions WHERE id=?").get(b.submission_id)) return { error: "同じ申込がすでにあります" };
  if (!stmts.getTournament.get(b.tournament_id)) return { error: "大会が見つかりません" };
  const put = (table, row) => {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(",")}) VALUES (${cols.map(c => "@" + c).join(",")})`).run(row);
  };
  sqlite.transaction(() => {
    put("entry_submissions", snap.submission);
    (snap.entrants || []).forEach(e => put("entrants", e));
    (snap.tokens || []).forEach(t => put("submission_tokens", t));
    (snap.mail_jobs || []).forEach(m => put("entry_mail_jobs", m));
    (snap.change_mail_jobs || []).forEach(m => put("entry_change_mail_jobs", m));
    sqlite.prepare("UPDATE deleted_submissions SET restored_at=datetime('now','localtime') WHERE id=?").run(b.id);
    _recordEntryChange({ tournament_id: b.tournament_id, submission_id: b.submission_id, kind: "restore_delete",
      after: { team: b.team_name, entrants: b.entrant_count }, reason: "削除を元に戻した", actor: "admin" });
  })();
  return { ok: true, submission_id: b.submission_id, team_name: b.team_name, tournament_id: b.tournament_id };
}

// 大会日が retentionDays より前の大会の申込原本PIIを一括匿名化(起動時 env PII_RETENTION_DAYS で有効化 / 手動)。
function purgeOldSubmissionPII(retentionDays) {
  const days = parseInt(retentionDays);
  if (!(days > 0)) return { skipped: true, reason: "retentionDays 未指定/0" };
  const cutoff = sqlite.prepare("SELECT date('now','localtime',?) AS c").get("-" + days + " days").c;
  const subs = sqlite.prepare(`
    SELECT s.id FROM entry_submissions s JOIN tournaments t ON t.id = s.tournament_id
    WHERE t.date != '' AND t.date < ?
      AND (s.contact_email != '' OR s.contact_tel != '' OR s.contact_name != '' OR s.payload_json LIKE '%contact%')
  `).all(cutoff);
  let n = 0;
  subs.forEach(r => { if (deleteSubmissionPII(r.id).ok) n++; });
  return { ok: true, purged: n, cutoff, retention_days: days };
}

function _submissionView(sub) {
  if (!sub) return { error: "申込が見つかりません" };
  const ents = sqlite.prepare(
    `SELECT * FROM entrants WHERE submission_id = ? ORDER BY event, seed, furigana`).all(sub.id);
  // 万一 submission_id 紐付けが無い旧データは、原本の entrant_ids にフォールバック。
  const rows = ents.length ? ents : (() => {
    let ids = []; try { ids = JSON.parse(sub.entrant_ids || "[]"); } catch (_) {}
    return ids.map(id => entrantStmts.get.get(id)).filter(Boolean);
  })();
  // 種目ごとの変更可否は同じ判定を何度も走らせないよう1回だけ引いて使い回す。
  const _tForLock = stmts.getTournament.get(sub.tournament_id);
  const _lockCache = {};
  const lockOf = (ev) => {
    if (!_tForLock) return "";
    const k = String(ev || "");
    if (!(k in _lockCache)) _lockCache[k] = _entryEditLock(_tForLock, k);
    return _lockCache[k];
  };
  const entries = rows.map(e => {
    // 選手行スコープの自由回答/学年を確認ページで表示できるよう parse(生年月日は表示しない=PII最小)。
    let ex = null; try { ex = e.extra_json ? JSON.parse(e.extra_json) : null; } catch (_) { ex = null; }
    // ダブルスは {players:[{grade,answers},...]} 構造。学年は選手ぶんを "/" で連結して表示する。
    let grade = (ex && ex.grade) || "";
    let answers = (ex && ex.answers) || null;
    if (ex && Array.isArray(ex.players)) {
      grade = ex.players.map(p => (p && p.grade) || "").filter(Boolean).join(" / ");
      const merged = {};
      ex.players.forEach(p => { if (p && p.answers) Object.assign(merged, p.answers); });
      if (Object.keys(merged).length) answers = merged;
    }
    return {
      // 申込者が「この出場を変更する」と指せるように id も返す(操作対象の特定に使う)。
      // 推測できない値ではないが、操作にはトークンと所有チェックが要るので単体では意味を持たない。
      entrant_id: e.id,
      name: e.display_name || e.name,
      // ダブルスの差し替えUIで選手1/2を個別に指せるように、氏名を分けて返す
      name1: e.is_doubles ? (e.name || "") : "",
      name2: e.is_doubles ? (e.partner_name || "") : "",
      furigana: e.furigana || "",
      furigana2: e.partner_furigana || "",
      team: e.team || "",
      team2: e.partner_team || "",
      event: e.event || "",
      division: e.division || "",
      category: e.category || "general",
      is_doubles: !!e.is_doubles,
      partner_name: e.partner_name || "",
      team_members: entrantMembers(e),
      fee: e.fee || 0,
      status: e.status || "confirmed",
      cancelled: (e.status || "confirmed") === "cancelled",
      // 申込者が今この出場を変更できるか(締切前・組合せ作成前)。できない場合は理由を添える。
      // 団体戦のメンバー変更は本部対応にしているため、ここでは変更不可にする。
      editable: !lockOf(e.event) && (e.status || "confirmed") !== "cancelled" && !entrantMembers(e).length,
      lock_reason: lockOf(e.event) ||
        (entrantMembers(e).length ? "団体戦のメンバー変更は大会本部までご連絡ください" : ""),
      grade: grade,
      answers: answers,
    };
  });
  // 有料オプション(弁当等)の確定明細。受付時にサーバが計算した結果をそのまま読む。
  let optionItems = [];
  try { optionItems = sub.options_json ? (JSON.parse(sub.options_json) || []) : []; } catch (_) { optionItems = []; }
  const optionTotal = optionItems.reduce((s, o) => s + (parseInt(o.amount) || 0), 0);
  // 参加料の合計はentrantから引き直す(重複除去後の実体に合わせる)。オプションは明細の合計を足す。
  // 取り消した出場(cancelled)と却下(rejected)は請求から外す。
  const total = rows
    .filter(e => ["cancelled", "rejected"].indexOf(e.status || "confirmed") < 0)
    .reduce((s, e) => s + (e.fee || 0), 0) + optionTotal;
  const t = stmts.getTournament.get(sub.tournament_id);
  const amount = rows.length || optionItems.length ? total : (sub.total_amount || 0);
  const feeCfg = t && _eventCfgOf(t);
  const feeView = t ? participantFees(rows.map(e => _entrantToPayloadEntry(e, t, feeCfg)), amount) : null;
  // 申込単位スコープの構造化データ(引率者/顧問/コーチ + 自由回答)。生の生年月日は含まない。
  let subExtra = null; try { subExtra = sub.extra_json ? JSON.parse(sub.extra_json) : null; } catch (_) { subExtra = null; }
  return {
    ok: true,
    tournament: t ? { id: t.id, name: t.name, date: t.date } : null,
    // 種目の並び順(大会の種目設定順)。確認ページが種目ごとの色を、他の申込と同じ順で割り当てるために使う。
    event_order: (() => { try { return t ? Object.keys(_eventCfgOf(t) || {}) : []; } catch (_) { return []; } })(),
    team_name: sub.team_name || "",
    contact_name: sub.contact_name || "",
    total_amount: amount,
    participant_fees: feeView,
    player_suggestions: !!t?.entry_suggest_players,
    created_at: sub.created_at,
    entries,
    options: optionItems,   // 申込者の確認ページに出す(何をいくつ頼んだか)
    extra: subExtra || null,
  };
}

function getSubmissionByToken(token) {
  if (!token) return { error: "申込番号を入力してください" };
  const sub = _submissionByToken(token);
  if (!sub) return { error: "申込が見つかりません。申込番号をご確認ください" };
  return _submissionView(sub);
}

function applicantReceiptStatus(submissionId) {
  // 申込者に返すのは本人宛ての状態だけ。事務局の配送記録・宛先・照合番号は含めない。
  const latest = sqlite.prepare("SELECT id FROM entry_change_mail_jobs WHERE submission_id=? ORDER BY rowid DESC LIMIT 1").get(submissionId);
  if (latest) return { kind: "change", state: entryChangeMailStatus(submissionId,latest.id).applicant_state };
  const initial = sqlite.prepare("SELECT state FROM entry_mail_jobs WHERE submission_id=? AND recipient='applicant'").get(submissionId);
  const held = entryMailDeliveryRule("entry",submissionId,"applicant") === "held";
  return { kind: "entry", state: held ? "restore_hold" : initial?.state || "not_requested" };
}

// 申込番号をセッションへ交換した後は、このID経路だけを使う。
function getSubmissionById(submissionId) {
  const sub = submissionStmts.getById.get(String(submissionId || ""));
  if (!sub) return { error: "申込が見つかりません" };
  return { ..._submissionView(sub), updated_at: sub.updated_at || sub.created_at, receipt_mail: applicantReceiptStatus(sub.id) };
}

function queueEntryChangeMail(id, submissionId, lines, mode) {
  if (!mode) return;
  const job = sqlite.prepare("INSERT INTO entry_change_mail_jobs(id,submission_id,lines_json,state) VALUES (?,?,?,?)")
    .run(id, submissionId, JSON.stringify(lines), mode === "disabled" ? "failed" : "pending");
  requireEntryWrite(job.changes === 1);
}

function claimEntryChangeMail(now = Date.now()) {
  return sqlite.prepare(`UPDATE entry_change_mail_jobs
    SET state='sending', due_at=@lease, attempts=attempts+1, lease_token=@token, wait_reason=''
    WHERE id IN (SELECT j.id FROM entry_change_mail_jobs j
      WHERE j.state IN ('pending','sending') AND j.due_at<=@now
        AND ((j.applicant_sent=0 AND ${entryMailRecovery.eligible("change", "j.id", "'applicant'")})
          OR (j.admin_sent=0 AND ${entryMailRecovery.eligible("change", "j.id", "'admin'")}))
      ORDER BY j.due_at,j.rowid LIMIT 4)
    RETURNING id, submission_id, lines_json, attempts, due_at, lease_token, applicant_sent, admin_sent`)
    .all({now,lease:now+300000,token:crypto.randomUUID()});
}

function getEntryChangeMailContent(job) {
  const sub = submissionStmts.getById.get(job.submission_id);
  const tournament = sub && stmts.getTournament.get(sub.tournament_id);
  if (!tournament) return null;
  const revision = sqlite.prepare("SELECT reason,actor FROM entry_changes WHERE submission_id=? AND change_group=? LIMIT 1")
    .get(job.submission_id,job.id);
  return {...getEntryMailContent(sub.id, "admin"), tournament, kind:"edit", actor:revision?.actor || "applicant",
    lines:_parseArr(job.lines_json), reason:revision?.reason || ""};
}

function finishEntryChangeRecipient(job, recipient, now = Date.now(), sentAt = now, recoveryApproved = false) {
  if (!["applicant", "admin"].includes(recipient)) return false;
  return sqlite.transaction(() => {
    const saved = sqlite.prepare(`UPDATE entry_change_mail_jobs SET ${recipient}_sent=1,${recipient}_sent_at=?
      WHERE id=? AND state='sending' AND attempts=? AND due_at=? AND due_at>? AND lease_token=?`)
      .run(sentAt, job.id, job.attempts, job.due_at, now, job.lease_token).changes > 0;
    if (saved && recoveryApproved) recordEntryMailRecoveryAttempt("change", job.id, recipient, true);
    return saved;
  })();
}

function finishEntryChangeMail(job, ok, now = Date.now()) {
  const state = ok ? "sent" : job.attempts>=3 ? "failed" : "pending";
  return sqlite.prepare(`UPDATE entry_change_mail_jobs SET state=?,due_at=?,lease_token='',wait_reason=''
    WHERE id=? AND state='sending' AND attempts=? AND due_at=? AND due_at>? AND lease_token=?`)
    .run(state,state==="pending"?now+job.attempts*60000:0,job.id,job.attempts,job.due_at,now,job.lease_token).changes;
}

function entryChangeMailStatus(submissionId, id) {
  const row = sqlite.prepare("SELECT id,state,applicant_sent,admin_sent,due_at,wait_reason FROM entry_change_mail_jobs WHERE submission_id=? AND id=?").get(submissionId,id);
  if (!row) return null;
  const held = recipient => entryMailDeliveryRule("change", id, recipient) === "held";
  return {id:row.id, state:held("admin") || held("applicant") ? "restore_hold" : row.state, due_at:row.due_at, wait_reason:row.wait_reason,
    office_state:row.admin_sent || row.state === "sent" ? "sent" : held("admin") ? "restore_hold" : row.state,
    applicant_state:row.applicant_sent ? "sent" : row.state === "sent" ? "not_requested" : held("applicant") ? "restore_hold" : row.state};
}

function retryEntryChangeMail(submissionId, id) {
  return sqlite.prepare(`UPDATE entry_change_mail_jobs SET state='pending',attempts=0,due_at=0,lease_token='',wait_reason=''
    WHERE submission_id=? AND id=? AND state IN ('failed','pending')
      AND NOT EXISTS (SELECT 1 FROM entry_mail_recovery r WHERE r.kind='change' AND r.job_id=entry_change_mail_jobs.id)`)
    .run(submissionId,id).changes>0;
}

function claimEntryMail(submissionId = null, now = Date.now()) {
  return sqlite.prepare(`UPDATE entry_mail_jobs
    SET state='sending', due_at=@lease, attempts=attempts+1, lease_token=@token, wait_reason=''
    WHERE rowid IN (SELECT j.rowid FROM entry_mail_jobs j
      WHERE j.state IN ('pending','sending') AND j.due_at<=@now
        AND (@id IS NULL OR j.submission_id=@id)
        AND ${entryMailRecovery.eligible("entry", "j.submission_id", "j.recipient")}
      ORDER BY j.due_at,j.rowid LIMIT 4)
    RETURNING submission_id, recipient, attempts, due_at, lease_token`)
    .all({ id: submissionId, now, lease: now + 300000, token: crypto.randomUUID() });
}

function holdEntryMail(kind, id, submissionId, recipient) {
  sqlite.prepare(`INSERT INTO entry_mail_recovery(kind,job_id,submission_id,recipient,status,restored_at)
    VALUES(?,?,?,?,'held',?) ON CONFLICT(kind,job_id,recipient) DO UPDATE SET status='held' WHERE status='queued'`)
    .run(kind, id, submissionId, recipient, Date.now());
}

function holdEntryChangeMail(job, recipient) {
  if (!["applicant","admin"].includes(recipient)) return;
  sqlite.transaction(() => {
    const current = sqlite.prepare(`SELECT id FROM entry_change_mail_jobs WHERE id=? AND submission_id=?
      AND state='sending' AND lease_token=? AND ${recipient}_sent=0`).get(job.id, job.submission_id, job.lease_token);
    if (current) holdEntryMail("change", job.id, job.submission_id, recipient);
  }).immediate();
}

function finishEntryMail(job, ok, now = Date.now(), skipped = false, sentAt = now, recoveryApproved = false, hold = false) {
  const state = skipped ? "skipped" : ok ? "sent" : job.attempts >= 3 ? "failed" : "pending";
  return sqlite.transaction(() => {
    const saved = sqlite.prepare(`UPDATE entry_mail_jobs SET state=?, due_at=?, sent_at=CASE WHEN ?='sent' THEN ? ELSE sent_at END,
      lease_token='',wait_reason=''
      WHERE submission_id=? AND recipient=? AND state='sending' AND attempts=? AND due_at=? AND due_at>? AND lease_token=?`)
      .run(state, state === "pending" ? now + job.attempts * 60000 : 0, state, sentAt,
        job.submission_id, job.recipient, job.attempts, job.due_at, now, job.lease_token).changes;
    if (saved && hold && !ok) holdEntryMail("entry", job.submission_id, job.submission_id, job.recipient);
    else if (saved && recoveryApproved) recordEntryMailRecoveryAttempt("entry", job.submission_id, job.recipient, ok);
    return saved;
  })();
}

function deferEntryMail(job, retryAt, now = Date.now(), reason = "mail_quota_wait") {
  return sqlite.prepare(`UPDATE entry_mail_jobs SET state='pending',due_at=?,attempts=MAX(0,attempts-1),
    wait_reason=?,lease_token=''
    WHERE submission_id=? AND recipient=? AND state='sending' AND attempts=? AND due_at=? AND due_at>? AND lease_token=?`)
    .run(Math.max(now + 1000, Number(retryAt) || 0), reason === "mail_quota_wait" ? "quota" : reason,
      job.submission_id,job.recipient,job.attempts,job.due_at,now,job.lease_token).changes;
}

function deferEntryChangeMail(job, retryAt, now = Date.now(), reason = "mail_quota_wait") {
  return sqlite.prepare(`UPDATE entry_change_mail_jobs SET state='pending',due_at=?,attempts=MAX(0,attempts-1),
    wait_reason=?,lease_token=''
    WHERE id=? AND state='sending' AND attempts=? AND due_at=? AND due_at>? AND lease_token=?`)
    .run(Math.max(now + 1000, Number(retryAt) || 0), reason === "mail_quota_wait" ? "quota" : reason,
      job.id,job.attempts,job.due_at,now,job.lease_token).changes;
}

function reserveBulkMailQuota(limit, now = Date.now()) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("送信上限は正の整数で指定してください");
  return sqlite.transaction(() => {
    const holdUntil = Number(sqlite.prepare("SELECT v FROM app_kv WHERE k='mail_bulk_restore_hold_until'").get()?.v) || 0;
    if (holdUntil > now) return { ok: false, retry_at: holdUntil };
    const used = sqlite.prepare(`SELECT COUNT(*) AS n FROM bulk_mail_quota
      WHERE state IN ('reserved','accepted') AND consumed_at>?`).get(now - 86400000);
    if (used.n >= limit) {
      // 上限を下げた場合も、枠が実際に空く時刻まで待つ。
      const release = sqlite.prepare(`SELECT consumed_at FROM bulk_mail_quota WHERE state IN ('reserved','accepted')
        AND consumed_at>? ORDER BY consumed_at LIMIT 1 OFFSET ?`).get(now - 86400000, used.n - limit);
      return { ok: false, retry_at: release.consumed_at + 86400000 };
    }
    const id = crypto.randomUUID();
    sqlite.prepare("INSERT INTO bulk_mail_quota(id,consumed_at) VALUES (?,?)").run(id, now);
    return { ok: true, id };
  }).immediate();
}

function finishBulkMailQuota(id, accepted, now = Date.now()) {
  // 結果不明・クラッシュは予約を残す。false は確実に未送信のときだけ渡す。
  if (accepted !== true && accepted !== false) return false;
  return sqlite.prepare(`UPDATE bulk_mail_quota SET state=?,consumed_at=CASE WHEN ? THEN MAX(consumed_at,?) ELSE consumed_at END
    WHERE id=? AND state='reserved'`).run(accepted ? "accepted" : "released", +accepted, now, id).changes > 0;
}

function retryEntryMail(id, recipient) {
  return sqlite.prepare(`UPDATE entry_mail_jobs SET state='pending', attempts=0, due_at=0,lease_token='',wait_reason=''
    WHERE submission_id=? AND recipient=? AND state IN ('pending','failed')
      AND NOT EXISTS (SELECT 1 FROM entry_mail_recovery r WHERE r.kind='entry'
        AND r.job_id=entry_mail_jobs.submission_id AND r.recipient=entry_mail_jobs.recipient)`).run(id, recipient).changes > 0;
}

function entryMailDeliveryRule(kind, id, recipient) {
  const row = sqlite.prepare("SELECT status FROM entry_mail_recovery WHERE kind=? AND job_id=? AND recipient=?").get(kind, id, recipient);
  return row ? row.status : "";
}

function entryMailEvidence(row) {
  try { return entryMailJournal.get(entryMailRecovery.deliveryKey(row.kind, row.job_id, row.recipient)); }
  catch (_) { return null; }
}

function recordEntryMailRecoveryAttempt(kind, id, recipient, sent) {
  sqlite.prepare("UPDATE entry_mail_recovery SET status=? WHERE kind=? AND job_id=? AND recipient=? AND status='queued'")
    .run(sent ? "sent" : "held", kind, id, recipient);
}

function reviewRestoredEntryMail(submissionId, input, operator) {
  const { kind, job_id: id, recipient, decision, source, reference, confirmed } = input;
  const error = (status, message) => ({ status, error: message });
  if (!["entry","change"].includes(kind) || typeof id !== "string" || !id || id.length > 120 ||
      !["applicant","admin"].includes(recipient) || !["sent","resend"].includes(decision) ||
      !["record","provider"].includes(source) || confirmed !== true)
    return error(400, "対象のメールと照合結果を確認してください。");
  if (source === "provider" && (typeof reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._:+/-]{4,119}$/.test(reference.trim())))
    return error(400, "送信サービスで照合した記録番号を入力してください。");
  return sqlite.transaction(() => {
    const row = sqlite.prepare("SELECT * FROM entry_mail_recovery WHERE kind=? AND job_id=? AND recipient=? AND submission_id=?")
      .get(kind, id, recipient, submissionId);
    if (!row || row.status !== "held") return error(409, "このメールは確認待ちではありません。");
    const job = kind === "entry" ? sqlite.prepare("SELECT state,due_at FROM entry_mail_jobs WHERE submission_id=? AND recipient=?").get(id, recipient)
      : sqlite.prepare("SELECT state,due_at FROM entry_change_mail_jobs WHERE id=? AND submission_id=?").get(id, submissionId);
    if (!job || (job.state === "sending" && job.due_at > Date.now())) return error(409, "送信処理が終わってから確認してください。");
    const key = entryMailRecovery.deliveryKey(kind, id, recipient);
    const proof = entryMailJournal.get(key);
    if (decision === "resend" && proof?.state === "sent") return error(409, "送信サーバーの受付記録があるため、再送できません。");
    const ideal = decision === "sent" ? "sent" : "unsent";
    if (source === "record" && proof?.state !== ideal) return error(409, "その判定を裏付ける送信記録がありません。保留のままにしてください。");
    if (source === "provider" && !entryMailJournal.verify(key, ideal)) return error(409, "送信記録と矛盾するため再送できません。");
    if (decision === "sent") {
      entryMailRecovery.setKnownSent(sqlite, row, proof?.state === "sent" ? proof.at : 0);
    } else {
      const table = kind === "entry" ? "entry_mail_jobs" : "entry_change_mail_jobs";
      const where = kind === "entry" ? "submission_id=? AND recipient=?" : "id=? AND submission_id=?";
      sqlite.prepare(`UPDATE ${table} SET state='pending',attempts=0,due_at=0,lease_token='',wait_reason='' WHERE ${where}`)
        .run(id, kind === "entry" ? recipient : submissionId);
      sqlite.prepare("UPDATE entry_mail_recovery SET status='queued' WHERE kind=? AND job_id=? AND recipient=?")
        .run(kind, id, recipient);
    }
    sqlite.prepare("INSERT INTO owner_audit(action,operator,privacy_v2) VALUES (?,?,1)")
      .run("復元メール照合:" + key + ":" + decision + ":" + (source === "provider" ? reference.trim() : "record"), auditOperatorCode(operator));
    return { ok: true, queued: decision === "resend" };
  }).immediate();
}

function getEntryMailContent(id, recipient) {
  const sub = submissionStmts.getById.get(id);
  const tournament = sub && stmts.getTournament.get(sub.tournament_id);
  if (!tournament) return null;
  const cfg = _eventCfgOf(tournament);
  const rows = sqlite.prepare("SELECT * FROM entrants WHERE submission_id=? ORDER BY rowid").all(id);
  const entries = rows.filter(isConfirmedEntry).map(e => _entrantToPayloadEntry(e, tournament, cfg));
  const documentEntries = rows.map(e => _entrantToPayloadEntry(e, tournament, cfg));
  const extra = _parseObj(sub.extra_json);
  const answers = resolveFieldConfig(tournament).custom;
  const fields = { submission: answers.filter(c => c.scope !== "player"), player: answers.filter(c => c.scope === "player") };
  const formData = { team_name: sub.team_name, contact_name: sub.contact_name, contact_email: sub.contact_email,
    contact_tel: sub.contact_tel, supervisor: extra.supervisor, advisor: extra.advisor, coach: extra.coach,
    extra: extra.answers, note: _parseObj(sub.payload_json).note };
  // 再送時も同じ申込へ戻れるよう、メール専用の確認番号を発行する。平文は保存しない。
  const token = recipient === "applicant" ? _genApplicantToken() : "";
  if (token) submissionStmts.addToken.run(_hashToken(token), id);
  const options = _parseObj(sub.options_json);
  // 同じ操作で複数の明細を変更しても版は一つ。再送では版を進めない。
  const { edition } = sqlite.prepare("SELECT 1 + COUNT(DISTINCT NULLIF(change_group,'')) AS edition FROM entry_changes WHERE submission_id=?").get(id);
  return { tournament, formData, fields, result: { submission_id: id, applicant_token: token, edition, entry_count: entries.length,
    created_entries: entries, document_entries: documentEntries, total_amount: sub.total_amount,
    updated_at: sub.updated_at || sub.created_at, options: Array.isArray(options) ? options : [] } };
}

// ── 申込設定のコピー(去年の同じ大会の設定をそのまま使う) ────────────────
// 毎年ある大会は申込の決まりもほぼ同じなので、前回の設定を引き写せるようにする。
// コピーするのは「大会をまたいで意味が同じもの」だけ。日付・受付フラグ・GAS連携先や
// 実際の申込データは引き継がない(取り違えると事故になる)。
function copyEntrySettings(targetId, sourceId, opts) {
  opts = opts || {};
  const dst = stmts.getTournament.get(targetId);
  if (!dst) return { error: "コピー先の大会が見つかりません" };
  const src = stmts.getTournament.get(sourceId);
  if (!src) return { error: "コピー元の大会が見つかりません" };
  if (targetId === sourceId) return { error: "同じ大会は選べません" };

  const settings = {
    // 受付フラグは引き継がない(コピーした瞬間に受付が開くのを避ける)。現状を維持する。
    entries_open: dst.entries_open ? 1 : 0,
    // 締切日は大会ごとに設定する。旧時刻は履歴としてコピー先に残す。
    entry_deadline: dst.entry_deadline || "",
    entry_deadline_time: dst.entry_deadline_time || "",
    entry_capacity: src.entry_capacity || 0,
    entry_max_events: src.entry_max_events || 0,
    entry_payment_note: src.entry_payment_note || "",
    field_config: resolveFieldConfig(src),
    entry_options: resolveEntryOptions(src),
    entry_events: (() => { try { return JSON.parse(dst.entry_events || "[]"); } catch (_) { return []; } })(),
  };
  // 種目(料金・定員・人数の決まりを含む)も引き継ぐかは選べる。
  // 既に申込が入っている大会では、種目名が変わると申込が宙に浮くため既定では触らない。
  const copyEvents = !!opts.with_events;
  if (copyEvents) {
    // 申込が1件でも入っていたら種目の差し替えは拒否する。
    // 種目名は entrants.event と文字列で結ばれているだけなので、名前が変われば
    // その申込はどの種目にも属さない宙ぶらりんの行になり、名簿にも表に出てこなくなる。
    const n = sqlite.prepare(
      "SELECT COUNT(*) c FROM entrants WHERE tournament_id=? AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected')"
    ).get(targetId).c;
    if (n > 0) {
      return { error: `この大会には既に${n}件の申込が入っているため、種目ごとのコピーはできません。`
        + "（種目名が変わると、その申込がどの種目にも属さなくなります）"
        + "「種目も一緒に」のチェックを外すと、項目設定・オプション・定員だけをコピーできます。" };
    }
  }
  if (copyEvents) {
    let evs = [];
    try { evs = typeof src.event_config === "string" ? JSON.parse(src.event_config || "[]") : (src.event_config || []); }
    catch (_) { evs = []; }
    if (Array.isArray(evs) && evs.length) {
      settings.event_config = evs;
      settings.entry_events = evs.map(e => e && e.name).filter(Boolean);
    }
  }
  const updated = updateEntrySettings(targetId, settings);
  if (!updated) return { error: "コピーに失敗しました" };
  return {
    ok: true,
    from: { id: src.id, name: src.name, date: src.date },
    copied: {
      項目設定: true,
      有料オプション: (settings.entry_options || []).length,
      定員: settings.entry_capacity || 0,
      種目数上限: settings.entry_max_events || 0,
      種目: copyEvents ? (settings.event_config || []).length : 0,
    },
  };
}

// 申込設定のコピー元候補(申込の決まりが入っている大会を新しい順に)。
function listEntrySettingSources(excludeId, limit) {
  const n = Math.max(1, Math.min(100, parseInt(limit) || 30));
  const rows = sqlite.prepare(
    `SELECT id, name, date, field_config, entry_options, entry_capacity, entry_max_events,
            event_config
       FROM tournaments
      WHERE id <> ? AND COALESCE(status,'') <> 'cancelled'
      ORDER BY date DESC LIMIT ?`).all(String(excludeId || ""), n);
  return rows.map(r => {
    let evN = 0;
    try { evN = (JSON.parse(r.event_config || "[]") || []).length; } catch (_) { evN = 0; }
    let optN = 0;
    try { optN = (JSON.parse(r.entry_options || "[]") || []).length; } catch (_) { optN = 0; }
    return {
      id: r.id, name: r.name, date: r.date,
      has_field_config: !!(r.field_config && r.field_config !== ""),
      options: optN, events: evN,
      capacity: r.entry_capacity || 0,
      max_events: r.entry_max_events || 0,
    };
  });
}

// ── 申込後の選手変更(申込者が申込番号で自分で行う) ─────────────────────
// 対応する場面は「締切前に出場選手が変わった/出られなくなった」。
// 締切後〜組合せ作成前は本部が名簿を編集し、組合せ確定後は当日修正(patchSheet)で扱う。

// その種目が今も申込者側から変更できるかを判定する。変更できないなら理由(日本語)、できるなら ""。
// 締切・受付フラグは大会単位、組合せの有無は種目単位で見る。
function _entryEditLock(t, event) {
  const closed = _entryClosedReason(t);
  if (closed) return closed + "。変更が必要な場合は大会本部までご連絡ください";
  const made = sqlite.prepare(
    `SELECT COUNT(*) c FROM matches WHERE tournament_id=? AND event=?`).get(t.id, event).c;
  if (made > 0) return "組合せの作成後は変更できません。大会本部までご連絡ください";
  if (sheetStmts.latestConfirmed.get(t.id, event)) {
    return "組合せの確定後は変更できません。大会本部までご連絡ください";
  }
  return "";
}

// 変更を受け付けてよいかを判定する。OKなら {ok, sub, ent, t}、ダメなら {error}。
// 順に検査し、最初に引っかかった理由を日本語で返す。
function _checkApplicantEditableBySubmission(submissionId, entrantId) {
  const sub = submissionStmts.getById.get(String(submissionId || ""));
  if (!sub) return { error: "申込が見つかりません" };
  const ent = entrantStmts.get.get(String(entrantId || ""));
  if (!ent) return { error: "対象の申込が見つかりません" };
  // 他人の申込を触れないこと。submission_id が一致するか、原本の entrant_ids に含まれること。
  let owned = ent.submission_id && ent.submission_id === sub.id;
  if (!owned) {
    let ids = []; try { ids = JSON.parse(sub.entrant_ids || "[]") || []; } catch (_) { ids = []; }
    owned = ids.indexOf(ent.id) >= 0;
  }
  if (!owned) return { error: "この申込番号では変更できません" };
  if ((ent.status || "confirmed") === "cancelled") return { error: "この出場は既に取り消されています" };

  const t = stmts.getTournament.get(ent.tournament_id);
  if (!t) return { error: "大会が見つかりません" };
  // 締切・受付フラグ・組合せの有無(種目単位)。申込者ページの表示判定と同じ規則を使う。
  const lock = _entryEditLock(t, ent.event);
  if (lock) return { error: lock };
  return { ok: true, sub, ent, t };
}

function _checkApplicantEditable(token, entrantId, submissionId) {
  if (submissionId) return _checkApplicantEditableBySubmission(submissionId, entrantId);
  const sub = _submissionByToken(token);
  if (!sub) return { error: "申込が見つかりません。申込番号をご確認ください" };
  return _checkApplicantEditableBySubmission(sub.id, entrantId);
}

// 変更履歴を1件記録する。
// シートの申込台帳で、この申込に当たる行の申込ID(受け付けた順。先頭が元の申込)。
function _ledgerKeysOf(sub) {
  let keys = [];
  try { keys = sub && sub.ledger_keys ? (JSON.parse(sub.ledger_keys) || []) : []; } catch (_) { keys = []; }
  keys = (Array.isArray(keys) ? keys : []).map(k => String(k || "").trim()).filter(Boolean);
  if (sub && sub.op_id && !keys.includes(sub.op_id)) keys.push(sub.op_id);
  return keys;
}

function publicEntryOperationId(tournamentId, requestId) {
  const raw = String(requestId || "").trim();
  // 既存の申込は再送時も旧キーを維持し、新規キーは大会ごとに名前空間を分ける。
  if (raw && submissionStmts.getByOpId.get(tournamentId, raw)) return raw;
  const key = raw ? crypto.createHash("sha256").update(raw).digest("hex") : crypto.randomUUID();
  return `entry:${tournamentId}:${key}`;
}

function entryReceiptDigest(payload) {
  const excluded = new Set(["receipt_key", "duplicate_confirmation", "cf_turnstile_token", "submitted_at", "hp_url"]);
  const canonical = value => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  const body = Object.fromEntries(Object.entries(payload || {}).filter(([key]) => !excluded.has(key)));
  return crypto.createHash("sha256").update(JSON.stringify(canonical(body))).digest("hex");
}

function _receiptApplicantToken(key, tournamentId, opId) {
  // 256bitの本人用キーから再現し、申込番号の平文をDBに保存せず応答喪失から復帰する。
  let token = "", counter = 0;
  while (token.length < 12) {
    const bytes = crypto.createHmac("sha256", Buffer.from(key, "hex"))
      .update(JSON.stringify(["entry-receipt-v1", tournamentId, opId, counter++])).digest();
    for (const byte of bytes) if (byte < 248 && token.length < 12) token += _TOKEN_ALPHABET[byte % 31];
  }
  return token;
}

function getPublicEntryReceipt(tournamentId, opId, key, digest) {
  if (!/^[a-f0-9]{64}$/.test(String(key || ""))) return { error: "受付結果の確認情報が正しくありません。", status: 403 };
  const row = sqlite.prepare("SELECT * FROM entry_receipts WHERE tournament_id=? AND op_id=?").get(tournamentId, opId);
  if (!row) {
    if (submissionStmts.getByOpId.get(tournamentId, opId)) return { error: "この送信は受付済みです。控えメールの申込番号からご確認ください。", status: 410 };
    return null;
  }
  const hash = crypto.createHash("sha256").update(key).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(row.key_hash, "hex"))) {
    return { error: "受付結果を確認できません。控えメールの申込番号からご確認ください。", status: 403 };
  }
  if (row.body_hash !== digest) return { error: "送信済みの内容と異なります。申込番号から内容を確認・修正してください。", status: 409 };
  if (row.created_at < Date.now() - 24 * 60 * 60_000) return { error: "受付結果の確認期限を過ぎました。控えメールの申込番号からご確認ください。", status: 410 };
  const token = _receiptApplicantToken(key, tournamentId, opId);
  if (_submissionByToken(token)?.id !== row.submission_id) return { error: "申込の状態が変更されています。控えメールの申込番号からご確認ください。", status: 410 };
  return { ...JSON.parse(row.result_json), applicant_token: token, receipt_state: "accepted", recovered: true, accepted_at: row.created_at };
}

function pruneEntryReceipts() {
  return sqlite.prepare("DELETE FROM entry_receipts WHERE created_at<?").run(Date.now() - 24 * 60 * 60_000).changes;
}

function requireEntryWrite(ok) {
  if (!ok) throw new Error("申込の保存内容を照合できませんでした。");
}

function _recordEntryChange(row) {
  const saved = sqlite.prepare(`INSERT INTO entry_changes
      (id, tournament_id, submission_id, entrant_id, event, kind, before_json, after_json, reason, actor, change_group)
      VALUES (@id, @tournament_id, @submission_id, @entrant_id, @event, @kind, @before_json, @after_json, @reason, @actor, @change_group)`)
    .run({
      id: uid(),
      tournament_id: row.tournament_id, submission_id: row.submission_id || "",
      entrant_id: row.entrant_id || "", event: row.event || "", kind: row.kind,
      before_json: row.before ? JSON.stringify(row.before) : "",
      after_json: row.after ? JSON.stringify(row.after) : "",
      reason: String(row.reason || "").slice(0, 200),
      actor: row.actor === "admin" ? "admin" : "applicant",
      change_group: row.change_group || "",
    });
  requireEntryWrite(saved.changes === 1);
}

// 受付を返す前に確定分を書き出す。大量の試合操作など、他の書込みの設定は変えない。
function withDurableEntryWrite(fn) {
  if (sqlite.inTransaction) return fn();
  const synchronous = sqlite.pragma("synchronous", { simple: true });
  if (synchronous >= 2) return fn();
  sqlite.pragma("synchronous = FULL");
  try { return fn(); }
  finally { sqlite.pragma(`synchronous = ${synchronous}`); }
}

// 申込原本の合計金額を、生きている entrant + 有料オプションから計算し直す。
function _recalcSubmissionTotal(submissionId) {
  const sub = submissionStmts.getById.get(submissionId);
  if (!sub) return 0;
  const rows = sqlite.prepare(
    `SELECT fee, status FROM entrants WHERE submission_id=?`).all(submissionId);
  const fees = rows
    .filter(r => (r.status || "confirmed") !== "cancelled" && (r.status || "confirmed") !== "rejected")
    .reduce((s, r) => s + (parseInt(r.fee) || 0), 0);
  let optTotal = 0;
  try {
    const items = sub.options_json ? (JSON.parse(sub.options_json) || []) : [];
    optTotal = items.reduce((s, o) => s + (parseInt(o.amount) || 0), 0);
  } catch (_) { optTotal = 0; }
  const total = fees + optTotal;
  requireEntryWrite(sqlite.prepare(`UPDATE entry_submissions SET total_amount=? WHERE id=?`).run(total, submissionId).changes === 1);
  return total;
}

// 申込者が出場選手を差し替える。氏名(ダブルスは選手1/2のどちらか)と付随項目を入れ替える。
// args: { slot:1|2(ダブルスのみ), name, furigana?, team?, grade?, answers?, reason? }
function applicantReplaceEntrant(token, entrantId, args, submissionId) {
  args = args || {};
  const chk = _checkApplicantEditable(token, entrantId, submissionId);
  if (chk.error) return chk;
  const { sub, ent, t } = chk;
  const name = String(args.name || "").trim();
  if (!name) return { error: "新しい選手の氏名を入力してください" };
  if (ent.team_members) {
    return { error: "団体戦のメンバー変更は大会本部までご連絡ください" };
  }
  const isPair = !!(parseInt(ent.is_doubles) || 0);
  const slot = isPair ? (parseInt(args.slot) === 2 ? 2 : 1) : 1;
  const link = _prepareEntryPlayerLinks({ type: "singles", name, event: ent.event, furigana: args.furigana,
    team: args.team !== undefined ? args.team : (slot === 2 ? ent.partner_team : ent.team), player_id: args.player_id }, t);
  if (link.error) return link;

  // 変更前の姿(履歴・通知用)
  const before = {
    event: ent.event, name: ent.display_name || ent.name,
    slot: isPair ? slot : undefined,
    target: isPair ? (slot === 2 ? ent.partner_name : ent.name) : ent.name,
    team: isPair ? (slot === 2 ? ent.partner_team : ent.team) : ent.team,
  };

  // 候補の選択があれば検証済みIDを使い、手入力で交代したときは以前のリンクを外す。
  // 姓・名(surname/given_name)は undefined を明示して既存値を消す。残すと buildEntrantNames が
  // 「姓名があればそちらを優先」して古い氏名に復元してしまい、新しい氏名が反映されない。
  const patch = {};
  if (isPair && slot === 2) {
    patch.partner_name = link.entry.name || name;
    patch.partner_surname = undefined;
    patch.partner_given_name = undefined;
    if (args.furigana !== undefined) patch.partner_furigana = String(args.furigana || "").trim();
    if (args.team !== undefined || link.entry.team) patch.partner_team = String(link.entry.team || "").trim();
    patch.partner_player_id = link.entry.player_id;
  } else {
    patch.name = link.entry.name || name;
    patch.surname = undefined;
    patch.given_name = undefined;
    if (args.furigana !== undefined) patch.furigana = String(args.furigana || "").trim();
    if (args.team !== undefined || link.entry.team) patch.team = String(link.entry.team || "").trim();
    patch.player_id = link.entry.player_id;
  }
  // 学年・自由回答などの申告(extra_json)。ダブルスは players[slot-1] を差し替える。
  if (args.grade !== undefined || args.answers !== undefined || args.birth_date !== undefined) {
    let ex = {};
    try { ex = ent.extra_json ? (JSON.parse(ent.extra_json) || {}) : {}; } catch (_) { ex = {}; }
    const slotEx = {};
    if (args.grade !== undefined) slotEx.grade = String(args.grade || "").trim();
    if (args.birth_date !== undefined) slotEx.birth_date = String(args.birth_date || "").trim();
    if (args.answers && typeof args.answers === "object") slotEx.answers = args.answers;
    if (isPair) {
      const players = Array.isArray(ex.players) ? ex.players.slice() : [];
      players[slot - 1] = { ...(players[slot - 1] || {}), ...slotEx };
      ex.players = players;
    } else {
      Object.assign(ex, slotEx);
    }
    patch.extra_json = ex;
  }

  // 差し替え後の内容で、必須項目と年齢資格をもう一度検証する(空欄のまま差し替えられないように)。
  {
    const merged = { ...ent, ...patch };
    const exj = (patch.extra_json && typeof patch.extra_json === "object") ? patch.extra_json
      : (() => { try { return ent.extra_json ? JSON.parse(ent.extra_json) : {}; } catch (_) { return {}; } })();
    const probe = isPair
      ? {
        event: ent.event, type: "doubles",
        name1: merged.name, name2: merged.partner_name,
        team1: merged.team, team2: merged.partner_team,
        furigana1: merged.furigana, furigana2: merged.partner_furigana,
        extra_json: exj,
      }
      : {
        event: ent.event, type: "singles", name: merged.name, team: merged.team,
        furigana: merged.furigana, extra_json: exj,
      };
    // 検証するのは「選手行の項目」だけ。団体名・顧問・通信欄などの申込全体の項目は
    // 受付時に検証済みで今回変わらないため、一時的に任意扱いにして対象から外す。
    const base = resolveFieldConfig(t);
    const rowOnly = {
      ...base,
      fields: { ...base.fields, team_name: "optional", supervisor: "optional", advisor: "optional", coach: "optional", note: "optional" },
      custom: (base.custom || []).filter(c => c && c.scope === "player"),
    };
    const tRowOnly = { ...t, field_config: JSON.stringify(rowOnly) };
    const vmsg = _enforceRequiredFields(tRowOnly, { contact_name: "x", contact_tel: "x", contact_email: "x" }, [probe]);
    if (vmsg) return { error: vmsg, validation: true };
    const amsg = _enforceAgeEligibility(t, {}, [{ ...probe, division: ent.division || "" }]);
    if (amsg) return { error: amsg, validation: true };
  }

  return withDurableEntryWrite(() => sqlite.transaction(() => {
    const updated = updateEntrant(ent.id, patch);
    if (!updated) return { error: "変更に失敗しました" };
    const after = {
      event: ent.event, name: updated.display_name || updated.name,
      slot: isPair ? slot : undefined,
      target: name, team: patch.team !== undefined ? patch.team : (patch.partner_team !== undefined ? patch.partner_team : before.team),
    };
    const group = uid();
    _recordEntryChange({
      tournament_id: ent.tournament_id, submission_id: sub.id, entrant_id: ent.id, event: ent.event,
      kind: "replace", before, after, reason: args.reason, actor: "applicant", change_group: group,
    });
    queueEntryChangeMail(group, sub.id, [`${ent.event}: ${before.target || before.name} → ${after.target || after.name}`], args.notifyOffice);
    sqlite.prepare("UPDATE entry_submissions SET updated_at=datetime('now','localtime') WHERE id=?").run(sub.id);
    queueSubmissionBackup(sub.id, "変更", { dedupe_key: group });
    return { ok: true, group, entrant_id: ent.id, before, after, tournament: t };
  }).immediate());
}

function applicantReplaceEntrantBySubmission(submissionId, entrantId, args) {
  return applicantReplaceEntrant("", entrantId, args, submissionId);
}

// 申込者が出場を取り消す。物理削除せず status='cancelled' にし、枠と金額を戻す。
function applicantCancelEntrant(token, entrantId, reason, submissionId, opts = {}) {
  const chk = _checkApplicantEditable(token, entrantId, submissionId);
  if (chk.error) return chk;
  const { sub, ent, t } = chk;
  const before = { event: ent.event, name: ent.display_name || ent.name, team: ent.team || "", fee: ent.fee || 0 };
  return withDurableEntryWrite(() => sqlite.transaction(() => {
    const updated = updateEntrant(ent.id, { status: "cancelled" });
    if (!updated) return { error: "取消に失敗しました" };
    const total = _recalcSubmissionTotal(sub.id);
    const group = uid();
    _recordEntryChange({
      tournament_id: ent.tournament_id, submission_id: sub.id, entrant_id: ent.id, event: ent.event,
      kind: "cancel", before, after: null, reason, actor: "applicant", change_group: group,
    });
    queueEntryChangeMail(group, sub.id, [`${ent.event}: ${before.name} の出場を取消`], opts.notifyOffice);
    sqlite.prepare("UPDATE entry_submissions SET updated_at=datetime('now','localtime') WHERE id=?").run(sub.id);
    queueSubmissionBackup(sub.id, "取消", { dedupe_key: group });
    return { ok: true, group, entrant_id: ent.id, before, total_amount: total, tournament: t };
  }).immediate());
}

function applicantCancelEntrantBySubmission(submissionId, entrantId, reason, opts) {
  return applicantCancelEntrant("", entrantId, reason, submissionId, opts);
}

// 大会の変更履歴(新しい順)。管理画面の申込管理で表示する。
function listEntryChanges(tournamentId, limit) {
  const n = Math.max(1, Math.min(500, parseInt(limit) || 200));
  return sqlite.prepare(
    `SELECT c.*, s.team_name AS sub_team_name FROM entry_changes c
       LEFT JOIN entry_submissions s ON s.id = c.submission_id
      WHERE c.tournament_id=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT ?`)
    .all(tournamentId, n).map(r => {
      const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch (_) { return null; } };
      const before = parse(r.before_json), after = parse(r.after_json);
      return { ...r, before, after, summary: _changeSummary(r.kind, before, after) };
    });
}

// ── 申込の後日修正(申込者・本部共通) ────────────────────────────────
// 申込用紙の全パターン(団体名・責任者・連絡先・引率/顧問/コーチ、選手の氏名・ふりがな・所属・
// 学年・自由項目、団体メンバー、区分/種目の付け替え、弁当・懇親会の数量、出場の取消)を
// 申込の後から直せるようにする。正本は DB。直した結果は申込の「今の姿」としてシートへ送る
// (差分ではなく全体を送るので、送り直しても結果が同じ=再送が安全)。

const _PAY_STATUS = { unpaid: "未入金", partial: "一部入金", paid: "入金済", refunded: "返金済" };
const _ENTRY_FIELD_LABELS = {
  event: "種目", division: "区分", name: "氏名", furigana: "ふりがな", team: "所属",
  name1: "氏名1", name2: "氏名2", furigana1: "ふりがな1", furigana2: "ふりがな2",
  team1: "所属1", team2: "所属2", team_name: "チーム名", members: "メンバー", extra: "学年・回答",
  partner_name: "氏名2", partner_team: "所属2", partner_furigana: "ふりがな2", status: "状態", age_group: "区分",
};
const _CONTACT_FIELD_LABELS = {
  team_name: "団体名", contact_name: "申込者", contact_tel: "電話番号", contact_email: "メールアドレス",
  supervisor: "引率顧問", advisor: "顧問", coach: "コーチ", answers: "申込全体の回答",
};

function _eventCfgOf(t) {
  let evCfg = [];
  try { evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); }
  catch (_) { evCfg = []; }
  const map = {};
  (Array.isArray(evCfg) ? evCfg : []).forEach(c => { if (c && c.name) map[String(c.name)] = c; });
  return map;
}

// 種目の形式。設定にあればそれ、無ければ entrant の形から推定する。
function _entrantKind(t, ent, cfgMap) {
  const cfg = (cfgMap || _eventCfgOf(t))[String(ent.event || "")];
  const ty = cfg && cfg.type;
  if (ty === "team" || ty === "doubles" || ty === "mixed" || ty === "singles") return ty;
  if (entrantMembers(ent).length) return "team";
  if (parseInt(ent.is_doubles) || 0) return /混合|ミックス/.test(String(ent.event || "")) ? "mixed" : "doubles";
  return "singles";
}
// 形式の系統。種目の付け替えは同じ系統の中だけ許す(シングルス→団体のような付け替えは申込し直し)。
const _kindFamily = (k) => (k === "doubles" || k === "mixed") ? "pair" : k;

function _parseObj(s) {
  if (s && typeof s === "object") return s;
  try { const v = s ? JSON.parse(s) : null; return (v && typeof v === "object") ? v : {}; } catch (_) { return {}; }
}

// entrant を「申込フォームが送る1行」と同じ形に戻す。検証・料金計算・シート書込で同じ形を使うため。
function _entrantToPayloadEntry(ent, t, cfgMap) {
  const type = _entrantKind(t, ent, cfgMap);
  const ex = _parseObj(ent.extra_json);
  const base = {
    entry_id: ent.id, event: ent.event || "", type,
    division: ent.division || "", division_label: ent.age_group || "",
    status: ent.status || "confirmed", fee: ent.fee || 0, extra_json: ex,
  };
  if (type === "team") {
    return { ...base, team_name: ent.team || "", members: entrantMembers(ent),
      members_detail: Array.isArray(ex.members) ? ex.members : undefined };
  }
  if (type === "doubles" || type === "mixed") {
    return { ...base, name1: ent.name || "", name2: ent.partner_name || "",
      player_id1: ent.player_id || null, player_id2: ent.partner_player_id || null,
      team1: ent.team || "", team2: ent.partner_team || "",
      furigana1: ent.furigana || "", furigana2: ent.partner_furigana || "",
      gender: ent.gender || "", partner_gender: ent.partner_gender || "" };
  }
  return { ...base, name: ent.name || "", team: ent.team || "", player_id: ent.player_id || null, furigana: ent.furigana || "", gender: ent.gender || "" };
}

// 学年・回答などの申告を部分的に上書きする。生年月日は空で送られてきたら消さない
// (確認画面に生年月日を出さないため、空=「触っていない」の意味になる)。
function _mergeExtra(cur, patch) {
  const out = JSON.parse(JSON.stringify(cur || {}));
  if (!patch || typeof patch !== "object") return out;
  const mergeSlot = (dst, src) => {
    Object.keys(src || {}).forEach(k => {
      const v = src[k];
      if (k === "answers" && v && typeof v === "object") dst.answers = { ...(dst.answers || {}), ...v };
      else if (k === "birth_date" && !String(v || "").trim()) { /* 空は保持 */ }
      else if (v && typeof v === "object" && !Array.isArray(v)) dst[k] = { ...(dst[k] || {}), ...v };
      else dst[k] = typeof v === "string" ? v.slice(0, 300) : v;
    });
    return dst;
  };
  Object.keys(patch).forEach(k => {
    if (k === "players" && Array.isArray(patch.players)) {
      const ps = Array.isArray(out.players) ? out.players.slice() : [];
      patch.players.forEach((p, i) => { if (p && typeof p === "object") ps[i] = mergeSlot({ ...(ps[i] || {}) }, p); });
      out.players = ps;
    } else if (k === "members" && Array.isArray(patch.members)) {
      out.members = patch.members.filter(m => m && String(m.name || "").trim()).slice(0, 30);
    } else {
      const o = {}; o[k] = patch[k];
      mergeSlot(out, o);
    }
  });
  return out;
}

const _str = (v, n) => String(v == null ? "" : v).trim().slice(0, n || 200);

// 申込の変更可否(本部用)。締切は見ないが、組合せ作成後の選手変更は表の側(当日修正)で行う。
function _adminEditLock(t, event) {
  const made = sqlite.prepare(`SELECT COUNT(*) c FROM matches WHERE tournament_id=? AND event=?`).get(t.id, event).c;
  if (made > 0) return "組合せの作成後は、選手の変更は「表を編集」(当日修正)で行ってください";
  return "";
}

function _maskTel(s) {
  const d = String(s || "");
  if (!d) return "";
  return d.replace(/[0-9]/g, (c, i) => (i >= d.length - 4 ? c : "*"));
}
function _maskEmail(s) {
  const m = String(s || "").match(/^(.)[^@]*(@.*)$/);
  return m ? m[1] + "***" + m[2] : "";
}

// 本部の手入力フォーム用データ。受付済みの申込を直す画面と同じ入力部品で扱える形にする。
function getManualSubmissionView(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const fc = resolveFieldConfig(t);
  return {
    entries: [], can_edit_options: true,
    form: {
      fields: fc.fields,
      labels: Object.fromEntries(Object.keys(fc.fields).map(k => [k, fieldLabelOf(fc, k)])),
      option_defs: resolveEntryOptions(t),
      events: Object.entries(_eventCfgOf(t)).map(([name, c]) => ({
        name, type: c.type || "singles", add_lock: _adminEditLock(t, name),
        per_team: c.per_team, per_team_min: c.per_team_min,
        categories: (Array.isArray(c.entry_categories) ? c.entry_categories : []).map(x => ({ value: x.value || x.label, label: x.short || x.label || x.value })),
      })),
    },
  };
}

function createManualSubmission(tournamentId, patch, opId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  if (["cancelled", "completed"].includes(t.status)) return { error: "中止・終了した大会には登録できません" };
  const contact = patch.contact || {};
  const teamName = _str(contact.team_name, 200);
  if (!teamName) return { error: "団体名を入力してください" };
  if (contact.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(_str(contact.contact_email))) return { error: "メールアドレスの形式が正しくありません" };
  if (contact.contact_tel && !/^[0-9+\-() ]+$/.test(_str(contact.contact_tel, 50))) return { error: "電話番号は数字とハイフンで入力してください" };
  if (!Array.isArray(patch.add) || !patch.add.length || patch.add.length > 100) return { error: "出場を1件以上、100件以内で追加してください" };
  const cfgMap = _eventCfgOf(t);
  const entries = [];
  for (const input of patch.add) {
    const parsed = _normalizeAddEntry(cfgMap, input);
    if (parsed.error) return parsed;
    const e = parsed.entry;
    const lock = _adminEditLock(t, e.event);
    if (lock) return { error: lock };
    e.team = e.team || teamName;
    if (e.type === "doubles" || e.type === "mixed") {
      e.team1 = e.team1 || teamName;
      e.team2 = e.team2 || teamName;
    }
    entries.push(e);
  }
  return createTeamEntry(tournamentId, {
    team_name: teamName, contact_name: contact.contact_name, contact_tel: contact.contact_tel,
    contact_email: contact.contact_email, supervisor: contact.supervisor, advisor: contact.advisor,
    coach: contact.coach, extra: contact.answers, options: patch.options, entries, source: "admin",
  }, "manual:" + opId, { allow_closed: true, skip_sheet: true, explicit_additions: true });
}

// 申込1件を「今の姿」で計算する(請求額・現行料金での額・人数)。集計と画面で共通に使う。
function _submissionMoney(t, sub, ents, fr, cfgMap) {
  fr = fr || _feeResolver(t);
  cfgMap = cfgMap || _eventCfgOf(t);
  let billed = 0, current = 0, live = 0, cancelled = 0, cancelledAmount = 0, people = 0;
  const repriceItems = [];
  ents.forEach(e => {
    const st = e.status || "confirmed";
    if (st === "cancelled" || st === "rejected") {
      cancelled++; cancelledAmount += (e.fee || 0); return;
    }
    live++;
    const p = _entrantToPayloadEntry(e, t, cfgMap);
    const qty = fr.feeQtyOf(p, p.type);
    people += p.type === "team" ? Math.max(1, (p.members || []).length) : (p.type === "doubles" || p.type === "mixed") ? 2 : 1;
    const now = fr.hasEvent(e.event) ? fr.resolveFee(e.event, e.division || e.category, e.fee, qty) : (e.fee || 0);
    billed += (e.fee || 0);
    current += now;
    if (now !== (e.fee || 0)) repriceItems.push({ entrant_id: e.id, event: e.event, from: e.fee || 0, to: now });
  });
  let opts = [];
  try { opts = sub && sub.options_json ? (JSON.parse(sub.options_json) || []) : []; } catch (_) { opts = []; }
  const optTotal = opts.reduce((s, o) => s + (parseInt(o.amount) || 0), 0);
  // オプションも現行の単価で計算し直した額を出す(単価を変えたとき差が見えるように)
  let optNow = optTotal;
  if (opts.length) {
    const q = {}; opts.forEach(o => { q[o.key] = o.qty; });
    const pr = priceEntryOptions(t, q);
    if (!pr.error) optNow = pr.total;
  }
  return {
    billed: billed + optTotal, current: current + optNow, options_total: optTotal,
    live, cancelled, cancelled_amount: cancelledAmount, people, reprice: repriceItems,
    options_reprice: optNow !== optTotal ? { from: optTotal, to: optNow } : null,
  };
}

// 修正画面用のデータ。admin=true のときだけ連絡先を素のまま返す(申込者には伏せ字)。
function getSubmissionEditView(submissionId, opts) {
  opts = opts || {};
  const sub = submissionStmts.getById.get(String(submissionId || ""));
  if (!sub) return { error: "申込が見つかりません" };
  const t = stmts.getTournament.get(sub.tournament_id);
  if (!t) return { error: "大会が見つかりません" };
  const cfgMap = _eventCfgOf(t);
  const ents = sqlite.prepare(`SELECT * FROM entrants WHERE submission_id=? ORDER BY event, seed, furigana`).all(sub.id);
  const subExtra = _parseObj(sub.extra_json);
  const closed = _entryClosedReason(t);
  const entries = ents.map(e => {
    const p = _entrantToPayloadEntry(e, t, cfgMap);
    const cancelledNow = p.status === "cancelled";
    const lock = opts.admin ? _adminEditLock(t, e.event) : _entryEditLock(t, e.event);
    const ex = { ...p.extra_json };
    // 生年月日は画面に返さない(本人確認できない経路で見せない)。入力欄は空=変更なし。
    delete ex.birth_date;
    if (Array.isArray(ex.players)) ex.players = ex.players.map(x => { const c = { ...(x || {}) }; delete c.birth_date; return c; });
    if (Array.isArray(ex.members)) ex.members = ex.members.map(x => { const c = { ...(x || {}) }; delete c.birth_date; return c; });
    // members_detail は書込み用の別表現。同じ名簿を未加工のまま応答に混ぜない。
    const { members_detail, ...view } = p;
    return { ...view, extra_json: ex, cancelled: cancelledNow,
      editable: !lock && (opts.admin || !cancelledNow), lock_reason: lock };
  });
  const money = _submissionMoney(t, sub, ents, null, cfgMap);
  const fc = resolveFieldConfig(t);
  const events = Object.keys(cfgMap).map(n => {
    const c = cfgMap[n];
    return {
      name: n, type: c.type || "singles", family: _kindFamily(c.type || "singles"),
      fee: parseInt(c.fee) || 0, fee_unit: c.fee_unit === "person" ? "person" : "entry",
      per_team: parseInt(c.per_team) || 0, per_team_min: parseInt(c.per_team_min) || 0,
      // 修正画面から追加できるか(空=できる)。締切・組合せ作成後は申込者は追加できない
      add_lock: opts.admin ? _adminEditLock(t, n) : _entryEditLock(t, n),
      categories: (Array.isArray(c.entry_categories) ? c.entry_categories : []).map(x => ({
        value: String(x.value || x.label || ""), label: String(x.short || x.label || x.value || ""),
      })),
    };
  });
  let options = [];
  try { options = sub.options_json ? (JSON.parse(sub.options_json) || []) : []; } catch (_) { options = []; }
  const contact = opts.admin
    ? { contact_tel: sub.contact_tel || "", contact_email: sub.contact_email || "" }
    : { contact_tel_masked: _maskTel(sub.contact_tel), contact_email_masked: _maskEmail(sub.contact_email) };
  return {
    ok: true,
    revision: _entryEditRevision(sub.id),
    submission: {
      id: sub.id, created_at: sub.created_at, updated_at: sub.updated_at || "",
      team_name: sub.team_name || "", contact_name: sub.contact_name || "", ...contact,
      supervisor: subExtra.supervisor || "", advisor: subExtra.advisor || "", coach: subExtra.coach || "",
      answers: subExtra.answers || {},
    },
    tournament: { id: t.id, name: t.name, date: t.date },
    entries, options,
    counts: { live: money.live, cancelled: money.cancelled, people: money.people },
    // 申込者側で今できること(締切後は連絡先だけ直せる)
    can_edit_options: opts.admin ? true : !closed,
    closed_reason: closed || "",
    form: {
      events,
      fields: fc.fields,
      labels: Object.fromEntries(Object.keys(fc.fields).map(k => [k, fieldLabelOf(fc, k)])),
      custom: (fc.custom || []).map(c => ({ key: c.key, label: c.label || c.key, type: c.type || "text",
        options: Array.isArray(c.options) ? c.options : [], scope: c.scope || "submission",
        required: !!c.required })),
      option_defs: resolveEntryOptions(t),
    },
  };
}

// 1行ぶんの修正を当てた「次の姿」と、entrant へ書く patch を作る。エラーなら {error}。
function _planEntryEdit(t, ent, p, cfgMap, fr, actor) {
  const cur = _entrantToPayloadEntry(ent, t, cfgMap);
  let next = JSON.parse(JSON.stringify(cur));
  const kind = cur.type;
  // 種目の付け替え
  if (p.event !== undefined && _str(p.event, 100) && _str(p.event, 100) !== cur.event) {
    const ne = _str(p.event, 100);
    const nc = cfgMap[ne];
    if (!nc) return { error: `「${ne}」という種目はこの大会にありません` };
    if (_kindFamily(nc.type || "singles") !== _kindFamily(kind)) {
      return { error: `${cur.event} から ${ne} へは変更できません（形式が違う種目は、取り消して申し込み直してください）` };
    }
    next.event = ne;
    next.type = nc.type || kind;
  }
  const ncfg = cfgMap[next.event] || {};
  const cats = Array.isArray(ncfg.entry_categories) ? ncfg.entry_categories : [];
  if (p.division !== undefined) next.division = _str(p.division, 60);
  if (cats.length) {
    const cat = cats.find(x => x && String(x.value || x.label) === String(next.division));
    if (!cat) {
      if (next.event !== cur.event || p.division !== undefined) return { error: `${next.event}: 区分を選んでください` };
    } else {
      next.division_label = String(cat.short || cat.label || cat.value || "").slice(0, 60);
    }
  } else if (next.event !== cur.event) {
    next.division_label = "";
  }
  if (kind === "team") {
    if (p.team_name !== undefined) next.team_name = _str(p.team_name);
    if (Array.isArray(p.members)) next.members = p.members.map(m => _str(m)).filter(Boolean);
    const memberError = _teamStorageLimit(next.event, next.members, p.members_detail, p.extra?.members);
    if (memberError) return { error: memberError, validation: true };
    if (!next.team_name && !next.members.length) return { error: `${next.event}: チーム名かメンバーを入力してください` };
  } else if (kind === "doubles" || kind === "mixed") {
    ["name1", "name2", "team1", "team2", "furigana1", "furigana2"].forEach(k => { if (p[k] !== undefined) next[k] = _str(p[k]); });
    if (!next.name1 || (!next.name2 && !(actor === "admin" && !cur.name2 && p.name2 === undefined))) {
      return { error: `${next.event}: 2人の氏名を入力してください` };
    }
  } else {
    ["name", "team", "furigana"].forEach(k => { if (p[k] !== undefined) next[k] = _str(p[k]); });
    if (!next.name) return { error: `${next.event}: 氏名を入力してください` };
  }
  if (p.extra && typeof p.extra === "object") next.extra_json = _mergeExtra(cur.extra_json, p.extra);
  if (kind === "team" && next.extra_json && Array.isArray(next.extra_json.members)) next.members_detail = next.extra_json.members;

  if (kind === "team") {
    if (Array.isArray(p.members_detail)) next.members_detail = p.members_detail;
    else if (Array.isArray(p.members) && Array.isArray(next.members_detail)) {
      next.members_detail = next.members.map((name, i) => {
        const old = next.members_detail[i] || {};
        return _playerNameKey(old.name) === _playerNameKey(name) ? { ...old, name } : { name };
      });
    }
  } else {
    const slots = kind === "doubles" || kind === "mixed" ? [["player_id1", "name1", "team1"], ["player_id2", "name2", "team2"]] : [["player_id", "name", "team"]];
    for (const [id, name, team] of slots) {
      if (p[id] !== undefined) next[id] = p[id];
      else if (next[name] !== cur[name] || next[team] !== cur[team]) next[id] = null;
    }
  }
  // 空欄は未変更。同じ氏名が一意に一致する場合だけ復元し、交代選手へ転記しない。
  if (kind === "team" && Array.isArray(next.members_detail) && Array.isArray(cur.members_detail)) {
    const key = m => String(m?.name || "").normalize("NFC").replace(/\s/g, "");
    next.members_detail = next.members_detail.map(m => {
      if (!m || m.birth_date || !key(m)) return m;
      const before = cur.members_detail.filter(old => key(old) === key(m));
      if (before.length !== 1 || next.members_detail.filter(other => key(other) === key(m)).length !== 1) return m;
      const old = before[0];
      return old.birth_date && !(old.player_id && m.player_id && old.player_id !== m.player_id)
        ? { ...m, birth_date: old.birth_date } : m;
    });
  }
  // 明示解除を含む明細の編集では、選んだIDの検証と学校名補完だけを行う。
  const linked = _prepareEntryPlayerLinks(next, t, undefined, false);
  if (linked.error) return linked;
  next = linked.entry;
  if (kind === "team" && next.members_detail) next.extra_json = { ...next.extra_json, members: next.members_detail };

  // 差分(画面・履歴・メールに出す)。値は氏名など大会運営で既に扱っている項目だけで、連絡先は含まない。
  const diff = {};
  const cmp = (k, a, b) => { if (JSON.stringify(a == null ? "" : a) !== JSON.stringify(b == null ? "" : b)) diff[k] = { from: a, to: b }; };
  cmp("event", cur.event, next.event);
  cmp("division", cur.division_label || cur.division, next.division_label || next.division);
  if (kind === "team") { cmp("team_name", cur.team_name, next.team_name); cmp("members", (cur.members || []).join("、"), (next.members || []).join("、")); }
  else if (kind === "doubles" || kind === "mixed") ["name1", "name2", "team1", "team2", "furigana1", "furigana2"].forEach(k => cmp(k, cur[k], next[k]));
  else ["name", "team", "furigana"].forEach(k => cmp(k, cur[k], next[k]));
  for (const k of ["player_id", "player_id1", "player_id2"]) cmp(k, cur[k], next[k]);
  const exChanged = JSON.stringify(cur.extra_json || {}) !== JSON.stringify(next.extra_json || {});
  if (exChanged) diff.extra = { from: "", to: "変更あり" };
  if (!Object.keys(diff).length) return { unchanged: true, cur, next };

  // 申込者の検証(受付時と同じ規則)。本部は締切後の差し替え等を正当に行うので名前の有無だけ見る。
  if (actor !== "admin") {
    const base = resolveFieldConfig(t);
    const rowOnly = {
      ...base,
      fields: { ...base.fields, team_name: "optional", supervisor: "optional", advisor: "optional", coach: "optional", note: "optional" },
      custom: (base.custom || []).filter(c => c && c.scope === "player"),
    };
    const tRowOnly = { ...t, field_config: JSON.stringify(rowOnly) };
    const vmsg = _enforceRequiredFields(tRowOnly, { contact_name: "x", contact_tel: "x", contact_email: "x" }, [next]);
    if (vmsg) return { error: vmsg, validation: true };
    const amsg = _enforceAgeEligibility(t, {}, [next]);
    if (amsg) return { error: amsg, validation: true };
  }

  // entrant へ書く内容
  const patch = { event: next.event, division: next.division, age_group: next.division_label || "", extra_json: next.extra_json };
  if (next.event !== cur.event) {
    const gc = inferGenderCategory(next.event, undefined, undefined);
    let cat = gc.category;
    if (next.division === "general" || next.division === "middle" || next.division === "high") cat = next.division;
    patch.category = cat; patch.gender = gc.gender;
  }
  if (kind === "team") {
    patch.name = next.team_name || next.members[0] || "";
    patch.team = next.team_name;
    patch.team_members = next.members;
    const rest = String(ent.note || "").split(" | ").filter(x => x && !/^\[団体\] メンバー:/.test(x));
    patch.note = [`[団体] メンバー: ${next.members.join("、")}`].concat(rest).join(" | ");
  } else if (kind === "doubles" || kind === "mixed") {
    if (next.name1 !== cur.name1) { patch.name = next.name1; patch.surname = undefined; patch.given_name = undefined; patch.player_id = null; }
    if (next.name2 !== cur.name2) { patch.partner_name = next.name2; patch.partner_surname = undefined; patch.partner_given_name = undefined; patch.partner_player_id = null; }
    patch.team = next.team1; patch.partner_team = next.team2;
    patch.furigana = next.furigana1; patch.partner_furigana = next.furigana2;
    patch.player_id = next.player_id1; patch.partner_player_id = next.player_id2;
  } else {
    if (next.name !== cur.name) { patch.name = next.name; patch.surname = undefined; patch.given_name = undefined; patch.player_id = null; }
    patch.team = next.team; patch.furigana = next.furigana;
    patch.player_id = next.player_id;
  }
  // 料金: 種目・区分・(1人あたり料金の)人数が変わったときだけ、その時点の料金で付け直す。
  // それ以外は申込時の金額のまま(料金改定の扱いは「料金改定の一括適用」で本部が決める)。
  const qtyCur = fr.feeQtyOf(cur, kind), qtyNext = fr.feeQtyOf(next, kind);
  if (next.event !== cur.event || next.division !== cur.division || qtyCur !== qtyNext) {
    patch.fee = fr.resolveFee(next.event, next.division || patch.category || ent.category, ent.fee, qtyNext);
    if (patch.fee !== (ent.fee || 0)) diff.fee = { from: ent.fee || 0, to: patch.fee };
  }
  const playerMatch = _readPlayerMatch(ent);
  const slots = kind === "doubles" || kind === "mixed" ? [["p1", "player_id1", "name1", "team1"], ["p2", "player_id2", "name2", "team2"]]
    : kind === "team" ? [] : [["p1", "player_id", "name", "team"]];
  let matchChanged = false;
  for (const [slot, id, name, team] of slots) {
    if (cur[id] === next[id] && cur[name] === next[name] && cur[team] === next[team]) continue;
    matchChanged = true;
    playerMatch[slot] = { status: next[id] ? "linked" : "dismissed", player_id: next[id] || null,
      name: next[name], reason: next[id] ? "申込編集でIDを指定" : "申込編集で紐付けを解除" };
  }
  return { cur, next, patch, diff, playerMatch: matchChanged ? JSON.stringify(playerMatch) : undefined };
}

function _diffSummary(diff) {
  return Object.keys(diff).map(k => {
    const d = diff[k];
    if (k === "extra") return "学年・回答を変更";
    if (k === "fee") return "";   // 金銭は運営アプリでは扱わない(記録は残すが文面には出さない)
    return `${_ENTRY_FIELD_LABELS[k] || k} ${d.from || "(空)"} → ${d.to || "(空)"}`;
  }).filter(Boolean).join("、");
}

// 変更履歴1件の要約(シートの変更履歴・管理画面の履歴で共通)。連絡先は項目名だけで値は出さない。
function _changeSummary(kind, before, after) {
  const b = before || {}, a = after || {};
  if (kind === "cancel") return `${b.name || ""}${b.team ? "（" + b.team + "）" : ""} の出場を取消`;
  if (kind === "restore") return `${a.name || ""} の取消を戻した`;
  if (kind === "add") return `${a.event || ""} に ${a.name || ""} を追加`;
  if (kind === "delete") return `${b.event || ""} の ${b.name || ""} を削除`;
  if (kind === "delete_submission") return `${b.team || "(団体名なし)"} の申込（${b.entrants || 0}件）を削除`;
  if (kind === "restore_delete") return `${a.team || "(団体名なし)"} の申込の削除を元に戻した`;
  if (kind === "replace") return `${b.target || b.name || ""} → ${a.target || a.name || ""}`;
  if (kind === "edit") return a.diff ? _diffSummary(a.diff) : "修正";
  if (kind === "contact") return Array.isArray(a.fields) ? a.fields.join("・") + "を変更" : "連絡先を変更";
  if (kind === "options") return a.summary || "オプションを変更";
  if (kind === "payment") return `入金 ${_PAY_STATUS[b.status] || b.status || ""} ¥${b.amount || 0} → ${_PAY_STATUS[a.status] || a.status || ""} ¥${a.amount || 0}`;
  if (kind === "reprice") return `${a.summary ? a.summary + " " : ""}料金改定 ¥${b.fee || 0} → ¥${a.fee || 0}`;
  return "";
}

// 修正画面で追加する1種目を、申込フォームと同じ形(createTeamEntry の entries 要素)に整える。
// 料金・カテゴリはサーバーが決めるので、画面から来た値は使わない。
function _normalizeAddEntry(cfgMap, a) {
  a = a || {};
  const ev = _str(a.event, 100);
  const c = cfgMap[ev];
  if (!c) return { error: ev ? `「${ev}」という種目はこの大会にありません` : "追加する種目を選んでください" };
  const type = c.type || "singles";
  const out = { event: ev, type };
  const cats = Array.isArray(c.entry_categories) ? c.entry_categories : [];
  if (cats.length) {
    const cat = cats.find(x => x && String(x.value || x.label) === String(a.division || ""));
    if (!cat) return { error: `${ev}: 区分を選んでください` };
    out.division = String(cat.value || cat.label);
    out.division_label = String(cat.short || cat.label || cat.value || "").slice(0, 60);
  }
  const ex = (a.extra_json && typeof a.extra_json === "object") ? _mergeExtra({}, a.extra_json) : null;
  if (type === "team") {
    out.team_name = _str(a.team_name);
    out.members = (Array.isArray(a.members) ? a.members : []).map(m => _str(m)).filter(Boolean);
    const memberError = _teamStorageLimit(ev, out.members, a.members_detail, a.extra_json?.members);
    if (memberError) return { error: memberError };
    if (!out.team_name && !out.members.length) return { error: `${ev}: チーム名かメンバーを入力してください` };
  } else if (type === "doubles" || type === "mixed") {
    ["name1", "name2", "team1", "team2", "furigana1", "furigana2"].forEach(k => { out[k] = _str(a[k]); });
    if (!out.name1 || !out.name2) return { error: `${ev}: 2人の氏名を入力してください` };
  } else {
    ["name", "team", "furigana"].forEach(k => { out[k] = _str(a[k]); });
    if (!out.name) return { error: `${ev}: 氏名を入力してください` };
  }
  if (ex && Object.keys(ex).length) out.extra_json = ex;
  if (type === "team" && Array.isArray(a.members_detail)) out.members_detail = a.members_detail;
  for (const k of ["player_id", "player_id1", "player_id2"]) if (a[k] !== undefined) out[k] = a[k];
  return { entry: out };
}

function _entryEditRevision(submissionId) {
  return sqlite.prepare("SELECT id FROM entry_changes WHERE submission_id=? ORDER BY rowid DESC LIMIT 1").get(submissionId)?.id || "";
}

// 修正と操作番号を同時に確定。照会と再送では、締切や画面の版を検証し直す前に保存済みか調べる。
// 後日修正の保存。対象の申込・変更できる項目・出場枠を確かめ、変更記録と通知の予約につなぐ。
function editSubmission(submissionId, patch = {}, opts = {}) {
  const actor = opts.actor === "admin" ? "admin" : "applicant";
  const requestId = opts.requestId;
  const lookupOnly = opts.lookupOnly === true;
  if ((requestId !== undefined || lookupOnly) && (typeof requestId !== "string" || !/^[a-f0-9]{32}$/.test(requestId))) {
    return { error: "保存を確認するための情報が正しくありません。", status: 400 };
  }
  const hash = requestId && entryReceiptDigest({ patch, revision: opts.revision });
  const lookup = () => {
    const r = sqlite.prepare("SELECT body_hash,change_group FROM entry_edit_receipts WHERE submission_id=? AND actor=? AND request_id=?")
      .get(submissionId, actor, requestId);
    if (!r) return null;
    if (r.body_hash !== hash) return { error: "この操作番号では別の修正が保存されています。申込内容を開き直して確認してください。", status: 409 };
    const changes = r.change_group ? sqlite.prepare(`SELECT kind,event,before_json,after_json FROM entry_changes
      WHERE submission_id=? AND change_group=? ORDER BY rowid`).all(submissionId, r.change_group)
      .map(c => ({ kind: c.kind, event: c.event, summary: _changeSummary(c.kind, _parseObj(c.before_json), _parseObj(c.after_json)) })) : [];
    return { ok: true, unchanged: !r.change_group, recovered: true, submission_id: submissionId, group: r.change_group, changes };
  };
  if (lookupOnly) return lookup() || { not_found: true };

  const txn = sqlite.transaction(() => {
    const saved = requestId && lookup();
    if (saved) return saved;
    if (opts.revision !== undefined && opts.revision !== _entryEditRevision(submissionId)) {
      return { error: "別の画面で申込が更新されました。入力内容は残っています。最新の申込を確認してから修正してください。", status: 409 };
    }
    const result = _applySubmissionEdit(submissionId, patch || {}, { ...opts, actor });
    if (requestId && result.ok) {
      sqlite.prepare("INSERT INTO entry_edit_receipts(submission_id,actor,request_id,body_hash,change_group) VALUES(?,?,?,?,?)")
        .run(submissionId, actor, requestId, hash, result.group || "");
      const check = lookup();
      requireEntryWrite(check?.ok && check.group === (result.group || "") && check.changes.length === (result.changes?.length || 0));
    }
    return result;
  });
  return withDurableEntryWrite(() => txn.immediate());
}

function _applySubmissionEdit(submissionId, patch, opts) {
  const { actor } = opts;
  const sub = submissionStmts.getById.get(String(submissionId || ""));
  if (!sub) return { error: "申込が見つかりません" };
  const t = stmts.getTournament.get(sub.tournament_id);
  if (!t) return { error: "大会が見つかりません" };
  const cfgMap = _eventCfgOf(t);
  const fr = _feeResolver(t);
  const reason = _str(patch.reason, 200);
  const ents = sqlite.prepare(`SELECT * FROM entrants WHERE submission_id=?`).all(sub.id);
  const byId = new Map(ents.map(e => [e.id, e]));
  if (patch.entries !== undefined && !Array.isArray(patch.entries)) return { error: "修正する出場を確認してください。" };
  if (patch.add !== undefined && (!Array.isArray(patch.add) || patch.add.length > 100)) return { error: "出場の追加は1回につき100件までです。" };

  const plans = [];     // {ent, kind:'edit'|'cancel'|'restore', plan}
  const seen = new Set();
  for (const [i, p] of (patch.entries || []).entries()) {
    if (!p || typeof p.entrant_id !== "string" || !p.entrant_id) return { error: `修正の${i + 1}行目で対象の出場が指定されていません。` };
    if (seen.has(p.entrant_id) || (p.cancel && p.restore)) return { error: `修正の${i + 1}行目で同じ出場の修正が重複しています。` };
    seen.add(p.entrant_id);
    const ent = byId.get(p.entrant_id);
    if (!ent) return { error: "この申込に含まれない出場が指定されました" };
    const st = ent.status || "confirmed";
    const lockOf = (ev) => actor === "admin" ? _adminEditLock(t, ev) : _entryEditLock(t, ev);
    if (p.cancel) {
      if (st === "cancelled") continue;
      const lk = lockOf(ent.event); if (lk) return { error: `${ent.event}: ${lk}` };
      plans.push({ ent, kind: "cancel" });
      continue;
    }
    if (p.restore) {
      if (actor !== "admin") return { error: "取り消した出場を戻すには大会本部へご連絡ください" };
      if (st !== "cancelled") continue;
      const lk = lockOf(ent.event); if (lk) return { error: `${ent.event}: ${lk}` };
      plans.push({ ent, kind: "restore" });
      continue;
    }
    if (st === "cancelled") return { error: `${ent.event}: 取り消した出場は修正できません` };
    const plan = _planEntryEdit(t, ent, p, cfgMap, fr, actor);
    if (plan.error) return plan;
    if (plan.unchanged) continue;
    const lk = lockOf(ent.event) || (plan.next.event !== ent.event ? lockOf(plan.next.event) : "");
    if (lk) return { error: `${ent.event}: ${lk}` };
    plans.push({ ent, kind: "edit", plan });
  }

  // 種目を付け替える出場は、移る先の定員を確かめる(自分の分はまだ元の種目で数えられている)。
  const moving = plans.filter(x => x.kind === "edit" && x.plan.next.event !== x.ent.event);
  if (actor !== "admin" && moving.length) {
    const cap = getEntryCapacityState(t.id);
    const add = {};
    moving.forEach(x => { add[x.plan.next.event] = (add[x.plan.next.event] || 0) + 1; });
    for (const ev of Object.keys(add)) {
      const row = (cap.events || []).find(r => r.event === ev);
      if (row && row.capacity && row.used + add[ev] > row.capacity) return { error: `「${ev}」は定員に達しているため変更できません` };
    }
  }
  // 種目の追加(申込フォームと同じ受付規則。新しい申込番号は出さず、この申込に加える)
  const adds = [];
  for (const a of (patch.add || [])) {
    const n = _normalizeAddEntry(cfgMap, a);
    if (n.error) return { error: n.error, validation: true };
    const lk = actor === "admin" ? _adminEditLock(t, n.entry.event) : _entryEditLock(t, n.entry.event);
    if (lk) return { error: `${n.entry.event}: ${lk}` };
    adds.push(n.entry);
  }
  // 人数・種目数の決まり(団体の人数、1人あたりの種目数)を、修正後の申込全体で確かめる。
  if (actor !== "admin" && (plans.length || adds.length)) {
    const byEntrant = new Map(plans.map(plan => [plan.ent.id, plan]));
    const after = ents.map(e => {
      const pl = byEntrant.get(e.id);
      if (pl && pl.kind === "cancel") return null;
      if ((e.status || "confirmed") === "cancelled" && !(pl && pl.kind === "restore")) return null;
      return pl && pl.kind === "edit" ? pl.plan.next : _entrantToPayloadEntry(e, t, cfgMap);
    }).filter(Boolean).concat(adds);
    const lmsg = _enforceEntryLimits(t, after);
    if (lmsg) return { error: lmsg, validation: true };
  }

  // 連絡先・団体情報
  let contactNext = null, contactChanged = [];
  if (patch.contact && typeof patch.contact === "object") {
    const c = patch.contact;
    const subExtra = _parseObj(sub.extra_json);
    const curC = {
      team_name: sub.team_name || "", contact_name: sub.contact_name || "",
      contact_tel: sub.contact_tel || "", contact_email: sub.contact_email || "",
      supervisor: subExtra.supervisor || "", advisor: subExtra.advisor || "", coach: subExtra.coach || "",
      answers: subExtra.answers || {},
    };
    const nx = { ...curC, answers: { ...curC.answers } };
    ["team_name", "contact_name", "supervisor", "advisor", "coach"].forEach(k => { if (c[k] !== undefined) nx[k] = _str(c[k], k === "contact_name" ? 100 : 200); });
    // 電話・メールは申込者には伏せ字で見せているので、空=「変えない」。
    if (c.contact_tel !== undefined && (_str(c.contact_tel, 50) || actor === "admin")) nx.contact_tel = _str(c.contact_tel, 50);
    if (c.contact_email !== undefined && (_str(c.contact_email) || actor === "admin")) nx.contact_email = _str(c.contact_email);
    if (c.answers && typeof c.answers === "object") {
      const keys = Object.keys(c.answers);
      if (keys.length > 50) return { error: "自由回答は50項目までです。" };
      keys.forEach(k => {
        const v = c.answers[k];
        nx.answers[k] = typeof v === "string" ? v.slice(0, 300) : v;
      });
    }
    if (!nx.contact_name && !(actor === "admin" && sub.source === "admin")) return { error: "申込者の氏名を入力してください" };
    if (nx.contact_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nx.contact_email)) return { error: "メールアドレスの形式が正しくありません" };
    if (nx.contact_tel && !/^[0-9+\-() ]+$/.test(nx.contact_tel)) return { error: "電話番号は数字とハイフンで入力してください" };
    if (actor !== "admin") {
      const fc = resolveFieldConfig(t);
      if ((fc.fields || {}).team_name === "required" && !nx.team_name) return { error: "団体名を入力してください" };
      for (const cu of (fc.custom || []).filter(x => x && x.scope !== "player")) {
        const err = _customValueError(cu, nx.answers[cu.key]);
        if (err) return { error: err };
      }
    }
    Object.keys(_CONTACT_FIELD_LABELS).forEach(k => {
      if (JSON.stringify(curC[k]) !== JSON.stringify(nx[k])) contactChanged.push(_CONTACT_FIELD_LABELS[k]);
    });
    if (contactChanged.length) contactNext = nx;
  }

  // 有料オプション(弁当・懇親会など)
  let optNext = null, optSummary = "";
  if (patch.options && typeof patch.options === "object") {
    if (actor !== "admin") {
      const closed = _entryClosedReason(t);
      if (closed) return { error: closed + "。お弁当などの数の変更は大会本部へご連絡ください" };
    }
    const pr = priceEntryOptions(t, patch.options);
    if (pr.error) return { error: pr.error, validation: true };
    let curItems = [];
    try { curItems = sub.options_json ? (JSON.parse(sub.options_json) || []) : []; } catch (_) { curItems = []; }
    const q = (items) => { const m = {}; items.forEach(o => { m[o.key] = o.qty; }); return m; };
    const a = q(curItems), b = q(pr.items);
    const keys = [...new Set(Object.keys(a).concat(Object.keys(b)))];
    const parts = keys.filter(k => (a[k] || 0) !== (b[k] || 0)).map(k => {
      const d = resolveEntryOptions(t).find(x => x.key === k);
      return `${(d && d.label) || k} ${a[k] || 0}→${b[k] || 0}`;
    });
    if (parts.length) { optNext = pr.items; optSummary = parts.join("、"); }
  }

  if (!plans.length && !contactNext && !optNext && !adds.length) return { ok: true, unchanged: true, submission_id: sub.id };

  const group = uid();
  const changes = [];
  const txn = sqlite.transaction(() => {
    for (const x of plans) {
      const e = x.ent;
      if (x.kind === "cancel") {
        updateEntrant(e.id, { status: "cancelled" });
        const before = { event: e.event, name: e.display_name || e.name, team: e.team || "", fee: e.fee || 0 };
        changes.push({ kind: "cancel", entrant_id: e.id, event: e.event, before, after: null,
          summary: `${e.display_name || e.name} の出場を取消` });
      } else if (x.kind === "restore") {
        updateEntrant(e.id, { status: "confirmed" });
        changes.push({ kind: "restore", entrant_id: e.id, event: e.event,
          before: { status: "cancelled" }, after: { event: e.event, name: e.display_name || e.name },
          summary: `${e.display_name || e.name} の取消を戻した` });
      } else {
        const updated = updateEntrant(e.id, x.plan.patch);
        if (x.plan.playerMatch !== undefined) sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(x.plan.playerMatch, e.id);
        changes.push({ kind: "edit", entrant_id: e.id, event: x.plan.next.event,
          before: { event: e.event, name: e.display_name || e.name },
          after: { event: updated.event, name: updated.display_name || updated.name, diff: x.plan.diff },
          summary: _diffSummary(x.plan.diff) });
      }
    }
    if (contactNext) {
      const subExtra = _parseObj(sub.extra_json);
      const nx = contactNext;
      const newExtra = { ...subExtra };
      ["supervisor", "advisor", "coach"].forEach(k => { if (nx[k]) newExtra[k] = nx[k]; else delete newExtra[k]; });
      if (Object.keys(nx.answers || {}).length) newExtra.answers = nx.answers; else delete newExtra.answers;
      const contactWrite = sqlite.prepare(`UPDATE entry_submissions SET team_name=?, contact_name=?, contact_tel=?, contact_email=?, extra_json=? WHERE id=?`)
        .run(nx.team_name, nx.contact_name, nx.contact_tel, nx.contact_email,
          Object.keys(newExtra).length ? JSON.stringify(newExtra) : "", sub.id);
      requireEntryWrite(contactWrite.changes === 1);
      // entrants 側にも連絡先の写しがあるので揃える(名簿・受付帳票はそちらを読む)
      const copyWrite = sqlite.prepare(`UPDATE entrants SET contact_name=?, contact_tel=?, contact_email=? WHERE submission_id=?`)
        .run(nx.contact_name, nx.contact_tel, nx.contact_email, sub.id);
      requireEntryWrite(copyWrite.changes === ents.length);
      // 履歴には「どの項目を変えたか」だけを残す(連絡先の値そのものは残さない)
      changes.push({ kind: "contact", entrant_id: "", event: "", before: null,
        after: { fields: contactChanged }, summary: `${contactChanged.join("・")}を変更` });
    }
    if (optNext) {
      const optionWrite = sqlite.prepare(`UPDATE entry_submissions SET options_json=? WHERE id=?`)
        .run(optNext.length ? JSON.stringify(optNext) : "", sub.id);
      requireEntryWrite(optionWrite.changes === 1);
      changes.push({ kind: "options", entrant_id: "", event: "", before: null, after: { summary: optSummary },
        summary: optSummary });
    }
    if (adds.length) {
      const cs = submissionStmts.getById.get(sub.id);
      const cx = _parseObj(cs.extra_json);
      const formData = {
        team_name: cs.team_name || "", contact_name: cs.contact_name || "", contact_tel: cs.contact_tel || "",
        contact_email: cs.contact_email || "", supervisor: cx.supervisor || "", advisor: cx.advisor || "",
        coach: cx.coach || "", extra: cx.answers || undefined, entries: adds, source: "form",
      };
      const r = createTeamEntry(t.id, formData, "", { into_submission: sub.id, enforce: actor !== "admin",
        explicit_additions: true,
        allow_closed: actor === "admin" });
      if (r.error) throw Object.assign(new Error(r.error), { editResult: { error: r.error, validation: !!r.validation, full: !!r.full } });
      if (r.duplicate_events && r.duplicate_events.length && !r.entry_count) {
        throw Object.assign(new Error("dup"), { editResult: { error: `${[...new Set(r.duplicate_events)].join("・")} は既に同じ内容で申し込まれています。修正は保存されていません。` } });
      }
      (r.entrant_ids || []).forEach(id => {
        const e = entrantStmts.get.get(id);
        if (!e) return;
        changes.push({ kind: "add", entrant_id: e.id, event: e.event, before: null,
          after: { event: e.event, name: e.display_name || e.name, fee: e.fee || 0 },
          summary: `${e.event} に ${e.display_name || e.name} を追加` });
      });
    }
    changes.forEach(c => _recordEntryChange({
      tournament_id: t.id, submission_id: sub.id, entrant_id: c.entrant_id, event: c.event,
      kind: c.kind, before: c.before, after: c.after, reason, actor, change_group: group,
    }));
    if (opts.notifyOffice && changes.length) {
      const lines=changes.map(c=>(c.event ? c.event+": " : "")+c.summary);
      queueEntryChangeMail(group, sub.id, lines, opts.notifyOffice);
    }
    _recalcSubmissionTotal(sub.id);
    sqlite.prepare(`UPDATE entry_submissions SET updated_at=datetime('now','localtime') WHERE id=?`).run(sub.id);
    if (changes.length) queueSubmissionBackup(sub.id, "変更", { dedupe_key: group });
  });
  try { txn(); } catch (err) { if (err && err.editResult) return err.editResult; throw err; }
  const after = submissionStmts.getById.get(sub.id);
  return { ok: true, group, submission_id: sub.id, tournament: t, actor, reason,
    changes: changes.map(c => ({ kind: c.kind, event: c.event, summary: c.summary })),
    total_amount: after.total_amount || 0 };
}

// 本部が出場者を直接編集・削除したとき(PUT/DELETE /api/entrants/:id)も、申込に属する出場なら
// 変更履歴に残し、シートへの反映待ちにする。申込に属さない出場(本部の手入力など)は何もしない。
function _parseArr(s) {
  if (Array.isArray(s)) return s;
  try { const v = s ? JSON.parse(s) : null; return Array.isArray(v) ? v : []; } catch (_) { return []; }
}
const _STATUS_JA = { confirmed: "受付済", pending: "承認待ち", rejected: "却下", cancelled: "取消" };
// 変更本体・履歴・配送待ちを一括確定する。通知の起動はこの同期処理が戻った後に行う。
function withEntryChangeTransaction(fn) {
  return sqlite.transaction(fn).immediate();
}

function recordAdminEntrantChange(before, after, opts) {
  opts = opts || {};
  if (!before || !before.submission_id) return null;
  const sub = submissionStmts.getById.get(before.submission_id);
  if (!sub) return null;
  const group = uid();
  let kind = "edit", rowBefore, rowAfter;
  if (!after) {
    kind = "delete";
    rowBefore = { event: before.event, name: before.display_name || before.name, team: before.team || "", fee: before.fee || 0 };
    rowAfter = null;
  } else {
    const diff = {};
    const cmp = (k, a, b) => { if (String(a == null ? "" : a) !== String(b == null ? "" : b)) diff[k] = { from: a == null ? "" : a, to: b == null ? "" : b }; };
    ["event", "name", "furigana", "team", "partner_name", "partner_furigana", "partner_team", "age_group"].forEach(k => cmp(k, before[k], after[k]));
    cmp("members", _parseArr(before.team_members).join("、"), _parseArr(after.team_members).join("、"));
    if ((before.fee || 0) !== (after.fee || 0)) diff.fee = { from: before.fee || 0, to: after.fee || 0 };
    const sb = before.status || "confirmed", sa = after.status || "confirmed";
    if (sb !== sa) diff.status = { from: _STATUS_JA[sb] || sb, to: _STATUS_JA[sa] || sa };
    if (!Object.keys(diff).length) return null;
    if (sa === "cancelled" && sb !== "cancelled" && Object.keys(diff).length === 1) kind = "cancel";
    else if (sb === "cancelled" && sa !== "cancelled" && Object.keys(diff).length === 1) kind = "restore";
    rowBefore = kind === "cancel"
      ? { event: before.event, name: before.display_name || before.name, team: before.team || "", fee: before.fee || 0 }
      : { event: before.event, name: before.display_name || before.name };
    rowAfter = { event: after.event, name: after.display_name || after.name, diff };
  }
  const t = stmts.getTournament.get(sub.tournament_id);
  sqlite.transaction(() => {
    _recordEntryChange({ tournament_id: sub.tournament_id, submission_id: sub.id, entrant_id: before.id,
      event: (after || before).event, kind, before: rowBefore, after: rowAfter,
      reason: _str(opts.reason, 200) || "管理画面の出場者編集", actor: "admin", change_group: group });
    _recalcSubmissionTotal(sub.id);
    sqlite.prepare(`UPDATE entry_submissions SET updated_at=datetime('now','localtime') WHERE id=?`).run(sub.id);
    queueEntryChangeMail(group, sub.id, [_changeSummary(kind, rowBefore, rowAfter)], opts.notifyOffice);
    queueSubmissionBackup(sub.id, kind === "cancel" ? "取消" : kind === "delete" ? "削除" : "変更", { dedupe_key: group });
  })();
  return { group, submission_id: sub.id, tournament: t, kind };
}

// ── Google スプレッドシートへの控え ─────────────────────────────────
// 申込1件の「今の姿」を、出場者1人(1組・1チーム)=1行の配列にする。列の並びは
// lib/sheets-backup.js の HEADER と同じ。連絡先は個人情報なので、メールは「あり/なし」だけ。
// 申込番号は内部ID。申込者が本人確認に使う番号(トークン)は載せない(持っていれば申込を直せてしまうため)。
let entrySheetEnabled = false;
function configureEntryDelivery({ sheet_enabled = false } = {}) {
  entrySheetEnabled = !!sheet_enabled;
}

function queueSubmissionBackup(submissionId, kind, { dedupe_key = "" } = {}) {
  if (!entrySheetEnabled) return null;
  const backup = buildBackupRows(submissionId, kind);
  if (!backup) return null;
  const deliveryId = crypto.randomUUID();
  const inserted = sqlite.prepare(`INSERT INTO sheet_backup_log
    (tournament_id,submission_id,kind,rows_json,delivery_id,dedupe_key) VALUES (?,?,?,?,?,?)
    ON CONFLICT(submission_id,dedupe_key) WHERE dedupe_key<>'' DO NOTHING`)
    .run(backup.tournament_id,backup.submission_id,backup.kind,JSON.stringify(backup.rows),deliveryId,dedupe_key);
  return inserted.changes ? Number(inserted.lastInsertRowid)
    : sqlite.prepare("SELECT id FROM sheet_backup_log WHERE submission_id=? AND dedupe_key=?").get(backup.submission_id,dedupe_key).id;
}

function claimSheetBackups(tournamentId = null, now = Date.now(), limit = 4) {
  return sqlite.prepare(`UPDATE sheet_backup_log SET status='sending',lease_token=@token,leased_until=@lease,
    attempts=attempts+1,updated_at=datetime('now','localtime')
    WHERE id IN (SELECT id FROM sheet_backup_log WHERE delivery_id<>''
      AND (@tid IS NULL OR tournament_id=@tid)
      AND ((status='pending' AND due_at<=@now) OR (status='sending' AND leased_until<=@now)
        OR (status='failed' AND retryable=1 AND due_at<=@now))
      ORDER BY due_at,id LIMIT @limit)
    RETURNING *`).all({ tid:tournamentId,now,limit:Math.max(1,Math.min(100,parseInt(limit) || 4)),
      token:crypto.randomUUID(),lease:now+300000 }).map(r => ({ ...r, rows:JSON.parse(r.rows_json) }));
}

function finishSheetBackup(job, result, now = Date.now()) {
  const ok = !!result?.ok;
  const retryable = result?.retryable !== false && !["permission","configuration","auth"].includes(result?.code)
    && ![400,401,403,404].includes(result?.status);
  const retryAt = typeof result?.retry_at === "string" ? Date.parse(result.retry_at) : Number(result?.retry_at);
  const due = ok || !retryable ? 0
    : Math.max(now+1000,retryAt || now+Math.min(3600000,60000*2**Math.min(6,Math.max(0,job.attempts-1))));
  return sqlite.prepare(`UPDATE sheet_backup_log SET status=?,error=?,retryable=?,due_at=?,lease_token='',leased_until=0,
    updated_at=datetime('now','localtime')
    WHERE id=? AND delivery_id=? AND status='sending' AND lease_token=? AND leased_until=? AND leased_until>?`)
    .run(ok ? "ok" : "failed",ok ? "" : String(result?.error || "不明").slice(0,300),+retryable,due,
      job.id,job.delivery_id,job.lease_token,job.leased_until,now).changes;
}

function retrySheetBackups(tournamentId, limit = 30) {
  return sqlite.transaction(() => {
    const rows = sqlite.prepare(`SELECT id,delivery_id FROM sheet_backup_log WHERE tournament_id=?
      AND status IN ('pending','failed') ORDER BY id LIMIT ?`)
      .all(String(tournamentId),Math.max(1,Math.min(100,parseInt(limit) || 30)));
    const update = sqlite.prepare(`UPDATE sheet_backup_log SET delivery_id=?,status='pending',due_at=0,retryable=1,
      lease_token='',leased_until=0,error='',updated_at=datetime('now','localtime') WHERE id=?`);
    for (const row of rows) update.run(row.delivery_id || crypto.randomUUID(),row.id);
    return rows.length;
  }).immediate();
}

function queueMissingBackups(tournamentId) {
  if (!entrySheetEnabled) return 0;
  return sqlite.transaction(() => {
    const missing = sqlite.prepare(`SELECT s.id FROM entry_submissions s WHERE s.tournament_id=?
      AND NOT EXISTS (SELECT 1 FROM sheet_backup_log b WHERE b.submission_id=s.id)`).all(String(tournamentId));
    for (const sub of missing) queueSubmissionBackup(sub.id,"控え再作成",{dedupe_key:"missing:"+sub.id});
    return missing.length;
  }).immediate();
}

function buildBackupRows(submissionId, kind) {
  const sub = submissionStmts.getById.get(String(submissionId || ""));
  if (!sub) return null;
  const t = stmts.getTournament.get(sub.tournament_id);
  if (!t) return null;
  const ents = sqlite.prepare(`SELECT * FROM entrants WHERE submission_id=? ORDER BY event, seed, furigana`).all(sub.id);
  const at = String(kind) === "新規" ? (sub.created_at || "")
    : sqlite.prepare("SELECT datetime('now','localtime') AS t").get().t;
  const players = (e) => {
    if (isTeamEntrant(e)) { const m = entrantMembers(e); return m.length ? m.join("、") : (e.display_name || e.name || ""); }
    if (e.is_doubles && e.partner_name) return `${normalizeName(e.name)}・${normalizeName(e.partner_name)}`;
    return e.display_name || normalizeName(e.name || "");
  };
  const teams = (e) => (e.partner_team && e.partner_team !== e.team) ? `${e.team || ""}／${e.partner_team}` : (e.team || "");
  const rows = ents.map(e => [
    String(kind || ""), at, sub.id, t.name || "", sub.team_name || "", e.event || "", players(e), teams(e),
    e.age_group || "", e.fee || 0, _STATUS_JA[e.status || "confirmed"] || (e.status || ""),
    sub.contact_email ? "あり" : "なし",
  ]);
  // 最後の出場の物理削除も追記先に事実を残す。空配列の成功では削除履歴が消えてしまう。
  if (!rows.length) rows.push([String(kind || ""),at,sub.id,t.name || "",sub.team_name || "",
    "","","","",0,"出場なし",sub.contact_email ? "あり" : "なし"]);
  return { tournament_id: t.id, submission_id: sub.id, kind: String(kind || ""), rows };
}

function recordBackupAttempt(b) {
  return sqlite.prepare(`INSERT INTO sheet_backup_log (tournament_id, submission_id, kind, rows_json) VALUES (?,?,?,?)`)
    .run(b.tournament_id, b.submission_id, b.kind, JSON.stringify(b.rows)).lastInsertRowid;
}
function finishBackup(id, result) {
  const ok = !!(result && result.ok);
  sqlite.prepare(`UPDATE sheet_backup_log SET status=?, error=?, attempts=attempts+1, updated_at=datetime('now','localtime') WHERE id=? AND delivery_id=''`)
    .run(ok ? "ok" : "failed", ok ? "" : String((result && result.error) || "不明").slice(0, 300), id);
}
// 控えの件数。pending は送信中か、送信途中で止まったもの(再送の対象にする)。
function getBackupState(tournamentId) {
  const r = sqlite.prepare(`SELECT
      SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END) ok,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed,
      SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) pending,
      SUM(CASE WHEN status='sending' THEN 1 ELSE 0 END) sending,
      SUM(CASE WHEN status IN ('pending','failed') AND delivery_id<>'' AND retryable=1 AND due_at>? THEN 1 ELSE 0 END) deferred,
      SUM(CASE WHEN status IN ('pending','failed') AND delivery_id='' THEN 1 ELSE 0 END) legacy
    FROM sheet_backup_log WHERE tournament_id=?`).get(Date.now(),String(tournamentId));
  const last = sqlite.prepare(`SELECT error FROM sheet_backup_log WHERE tournament_id=? AND status='failed' ORDER BY id DESC LIMIT 1`)
    .get(String(tournamentId));
  const missing = sqlite.prepare(`SELECT COUNT(*) AS n FROM entry_submissions s WHERE s.tournament_id=?
    AND NOT EXISTS (SELECT 1 FROM sheet_backup_log b WHERE b.submission_id=s.id)`).get(String(tournamentId)).n;
  return { ok:r.ok || 0,failed:r.failed || 0,pending:r.pending || 0,sending:r.sending || 0,
    deferred:r.deferred || 0,legacy:r.legacy || 0,missing,last_error:last ? last.error : "" };
}
function listBackupToResend(tournamentId, limit) {
  return sqlite.prepare(`SELECT id, rows_json FROM sheet_backup_log WHERE tournament_id=? AND status IN ('failed','pending')
    ORDER BY id LIMIT ?`).all(String(tournamentId), Math.max(1, Math.min(100, parseInt(limit) || 30)))
    .map(r => { let rows = []; try { rows = JSON.parse(r.rows_json) || []; } catch (_) {} return { id: r.id, rows }; });
}

// ── 申込フォームの入力補助(候補表示) ────────────────────────────────
// 公開フォームから呼ばれるので、返す項目は最小限にする:
//   チーム名 … 個人情報ではないので、登録チームと選手DBの所属から返す。
//   選手名   … 氏名・ふりがな・所属だけ(オーナー指示 2026-11-20: 選ぶと所属も入るように)。学年・生年月日・成績は返さない。
//   支部は候補の所属表示に使う頭文字だけを渡す。
// 呼び出し側(server.js)が、受付中の大会・チケット・回数制限・大会ごとのスイッチを確かめる。
const SUGGEST_MIN_CHARS = 1;
let _suggestCache = { at: 0, teams: [], players: [] };
function candidateTeamLabel(team, branch) {
  const [initial] = String(branch || "").trim();
  return team && initial ? initial + "：" + team : "";
}
const suggestPlayerRow = p => ({ player_id: p.id, player_no: p.player_no || "", nameKey: _playerNameKey(p.name), name: normalizeName(p.name),
  furiKey: _normFuri(p.furigana), furigana: normalizeName(p.furigana), team: String(p.team || "").trim(), teamKey: normalizeTeam(p.team), branch: p.branch, n: p.appearances || 0 });
function suggestPlayerRows() {
  return sqlite.prepare("SELECT id, player_no, name, furigana, team, branch, appearances FROM players WHERE merged_into IS NULL").all();
}
function _suggestSource() {
  if (Date.now() - _suggestCache.at < 60000) return _suggestCache;   // 60秒キャッシュ(連続入力でDBを叩かない)
  const teams = new Map();   // 正規化 → 表示名
  const add = (n) => { const k = normalizeTeam(n); if (k && !teams.has(k)) teams.set(k, String(n).trim()); };
  try { sqlite.prepare("SELECT name FROM registered_teams WHERE active=1").all().forEach(r => add(r.name)); } catch (_) {}
  const players = suggestPlayerRows();
  players.forEach(p => add(p.team));
  _suggestCache = { at: Date.now(), teams: [...teams.entries()].map(([k, v]) => ({ key: k, name: v })),
    players: players.map(suggestPlayerRow) };
  return _suggestCache;
}
function __resetSuggestCache() { _suggestCache = { at: 0, teams: [], players: [] }; }   // テスト用
function suggestTeams(q, limit) {
  const key = normalizeTeam(q);
  if (key.length < 1) return [];
  const src = _suggestSource().teams;
  const pre = src.filter(t => t.key.startsWith(key)), inc = src.filter(t => !t.key.startsWith(key) && t.key.includes(key));
  return pre.concat(inc).slice(0, Math.max(1, Math.min(10, parseInt(limit) || 8))).map(t => t.name);
}
// team は「並べ替え」にだけ使う(絞り込みはしない)=別のチームで出場する人も選べる。
function suggestPlayers(q, team, limit, { exactName = false, entryDate, requireNumber = false, historical } = {}) {
  const raw = String(q == null ? "" : q).replace(/[\s　]+/g, "");
  if ([...raw].length < SUGGEST_MIN_CHARS) return [];
  const nk = _playerNameKey(raw), fk = _normFuri(raw), tk = normalizeTeam(team);
  const hits = [];
  // 過去戦績の照合では、新規登録・統合直後の現在の番号だけを候補にする。
  const rank=historical && historicalTeamMatcher(historical.tid,historical.event,team);
  const players = requireNumber ? suggestPlayerRows().filter(p=>/^\d{6}$/.test(p.player_no)).map(suggestPlayerRow) : _suggestSource().players;
  for (const p of players) {
    const byName = p.nameKey.startsWith(nk), byFuri = !!fk && p.furiKey.startsWith(fk);
    const byNo = /^\d{6}$/.test(raw) && p.player_no === raw;
    if (exactName ? p.nameKey !== nk : (/^\d+$/.test(raw) ? !byNo : (!byName && !byFuri))) continue;
    // 同名・同所属でも別IDなら候補を残す。ここでまとめると本人が選び分けられない。
    hits.push({ player_id: p.player_id, player_no: p.player_no, name: p.name, furigana: p.furigana, team: p.team, branch: p.branch, exact: p.nameKey === nk,
      teamHit: rank ? rank({id:p.player_id,name:p.name,team:p.team})?.rank || 0 : tk && p.teamKey && (p.teamKey === tk || p.teamKey.includes(tk) || tk.includes(p.teamKey)) ? 1 : 0, n: p.n });
  }
  hits.sort((a, b) => (b.exact - a.exact) || (b.teamHit - a.teamHit) || (b.n - a.n) || a.furigana.localeCompare(b.furigana, "ja"));
  const selected=hits.slice(0, Math.max(1, Math.min(5, parseInt(limit) || 5)));
  const history=historical && tournamentAffiliationStore().forPlayers(selected.map(h=>h.player_id),_todayJST());
  return selected.map(h => {
    const latest=history && preferredResultTeam(h.player_id,history.get(h.player_id)||[],h.team).display_team;
    const item = { player_id: h.player_id, player_no: h.player_no, name: h.name, furigana: h.furigana, team: latest || h.team };
    const label = candidateTeamLabel(item.team, h.branch);
    if (label) item.team_label = label;
    if (entryDate !== undefined) item.can_link = tk ? normalizeTeam(h.team) === tk ||
      affiliationAt(h.player_id, entryDate || _todayJST()).some(a => normalizeTeam(a.team) === tk) : !!h.team;
    return item;
  });
}

// ── 管理画面の通知(ナビの鈴) ─────────────────────────────────────
// items は「前に見た時刻(since)」より後に起きた出来事(未読。鈴の数字はこれを数える)。
// recent は一覧に出す分で、既読を含む最新5件(未読が5件より多いときは未読を全部)。unread で見分ける。
// 時刻はこの関数が返す now と同じ書式(サーバーの時計)で比べるので、端末の時計のずれに影響されない。
// 個人情報は載せない(団体名・大会名・件数・種別だけ)。
const _CHANGE_KIND_JA = { replace: "選手の差し替え", cancel: "取消", restore: "取消の取り消し", edit: "内容の修正", contact: "連絡先の修正", options: "オプションの変更" };
function listAdminNotifications(since) {
  const now = sqlite.prepare("SELECT datetime('now','localtime') AS t").get().t;
  const s = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(since || "")) ? String(since) : now;   // 初回(または不正)は「いま」から数える
  const all = [];
  sqlite.prepare(`SELECT s.id, s.tournament_id, s.team_name, s.created_at, t.name AS tname,
      (SELECT COUNT(*) FROM entrants e WHERE e.submission_id = s.id) AS n
      FROM entry_submissions s JOIN tournaments t ON t.id = s.tournament_id
      ORDER BY s.created_at DESC LIMIT 50`).all().forEach(r => all.push({
    kind: "entry", at: r.created_at, tournament_id: r.tournament_id, submission_id: r.id,
    title: "新しい申込", detail: `${r.team_name || "(団体名なし)"}（${r.tname}）${r.n ? " " + r.n + "件" : ""}` }));
  // 申込者本人による修正・取消(本部の操作は自分たちで分かっているので出さない)。1回の修正は1件にまとめる
  sqlite.prepare(`SELECT c.submission_id, c.tournament_id, MAX(c.created_at) AS at, GROUP_CONCAT(DISTINCT c.kind) AS kinds, t.name AS tname, COALESCE(sb.team_name,'') AS team
      FROM entry_changes c JOIN tournaments t ON t.id = c.tournament_id LEFT JOIN entry_submissions sb ON sb.id = c.submission_id
      WHERE c.actor = 'applicant'
      GROUP BY COALESCE(NULLIF(c.change_group,''), c.id) ORDER BY MAX(c.created_at) DESC LIMIT 50`).all().forEach(r => {
    const kinds = String(r.kinds || "").split(",").map(k => _CHANGE_KIND_JA[k] || "修正").filter((v, i, a) => a.indexOf(v) === i).join("・");
    all.push({ kind: "change", at: r.at, tournament_id: r.tournament_id, submission_id: r.submission_id,
      title: "申込者が申込を変更", detail: `${r.team || "(団体名なし)"}（${r.tname}）: ${kinds}` });
  });
  all.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const items = all.filter(it => String(it.at) > s).slice(0, 50);
  const recent = all.slice(0, Math.max(5, items.length)).map(it => ({ ...it, unread: String(it.at) > s }));
  // 状態として残る「要対応」(見たら消えるのではなく、直るまで出す)
  const mailFailed = sqlite.prepare(`SELECT (SELECT COUNT(*) FROM entry_mail_jobs WHERE state='failed')
    + (SELECT COUNT(*) FROM entry_change_mail_jobs WHERE state='failed') AS n`).get().n;
  let sheetFailed = 0;
  try { sheetFailed = sqlite.prepare("SELECT COUNT(*) AS n FROM sheet_backup_log WHERE status IN ('failed','pending')").get().n; } catch (_) {}
  return { now, since: s, items, recent, alerts: { mail_failed: mailFailed, sheet_failed: sheetFailed } };
}

// 申込の一覧(本部の「申込の一覧」画面)。金銭の収受は運営アプリでは扱わない(オーナー方針 2026-11-03)ので、
// 件数・修正・別団体との重複だけを返す。
function getSubmissionList(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const subs = submissionStmts.listByTournament.all(t.id);
  const all = sqlite.prepare(`SELECT id, submission_id, status, team FROM entrants WHERE tournament_id=?`).all(t.id);
  let cross = {};
  try { cross = findCrossGroupDuplicates(t.id); } catch (err) { console.error("cross dup:", err.message); }
  const rows = subs.map(s => {
    const ents = all.filter(e => e.submission_id === s.id);
    const live = ents.filter(e => !["cancelled", "rejected"].includes(e.status || "confirmed"));
    return {
      submission_id: s.id, team_name: s.team_name || "", contact_name: s.contact_name || "",
      created_at: s.created_at, updated_at: s.updated_at || "",
      entries: live.filter(isConfirmedEntry).length, pending: live.filter(e => e.status === "pending").length,
      cancelled: ents.length - live.length,
      cross_dup: live.reduce((n, e) => n + ((cross[e.id] || []).length ? 1 : 0), 0),
    };
  }).sort((a, b) => String(a.team_name).localeCompare(String(b.team_name), "ja"));
  return { ok: true, tournament: { id: t.id, name: t.name, date: t.date }, rows, totals: summarizeEntries(all),
    unlinked: all.filter(e => !e.submission_id || !subs.find(s => s.id === e.submission_id)).length };
}

// ── 受付台帳(申込集計モードの受付画面) ─────────────────────────────
// 申込(entry_submissions)を団体ごとの1行にし、種目ごとの出場数を並べる。
// 出場数の定義は集計Excel・summarizeEntries と同じ「status=confirmed の出場」。
function _deskState(t) {
  const today = _nowJST().slice(0, 10);
  if (["cancelled", "completed"].includes(t.status)) return "closed";
  if (/^\d{4}-\d{2}-\d{2}$/.test(t.date || "") && t.date < today) return "closed";
  const limit = entryDeadlineAt(t);
  if (limit && _nowJST() > limit) return "closed";
  return t.entries_open ? "open" : "before";
}
function _deskDaysLeft(t) {
  const d = String(t.entry_deadline || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const today = _nowJST().slice(0, 10);
  return Math.round((Date.parse(d + "T00:00:00Z") - Date.parse(today + "T00:00:00Z")) / 86400000);
}
// 申込の経路。手入力(本部)とExcel取込は admin として入り、payload に経路が残る
function _deskRoute(sub) {
  if (sub.source !== "admin") return "web";
  let p = null;
  try { p = sub.payload_json ? JSON.parse(sub.payload_json) : null; } catch (_) {}
  const r = String((p && (p.route || p.intake || p.channel)) || "");
  return /excel|xlsx/i.test(r) ? "excel" : "manual";
}
// 確認事項の種類と、本部の人に見せる平易な見出し
const _DESK_ISSUE = {
  missing_furigana: ["kana", "ふりがなが空欄です"],
  club_variant: ["name", "所属の表記が揺れています"],
  age_mismatch: ["class", "区分と年齢が合いません"],
  birth_missing: ["class", "生年月日が入っていません"],
  gender_mismatch: ["other", "性別が種目と合いません"],
  category_mismatch: ["other", "区分が種目と合いません"],
  missing_name: ["other", "氏名が空欄です"],
  duplicate_entry: ["other", "同じ団体の中で重なっています"],
  player_link_mismatch: ["other", "選手の結びつけを確認してください"],
};
// 受付台帳に出す「全道大会に出場する意思」(選手ごと。ダブルスは2人ぶんを「／」でつなぐ)。未回答は空
function _deskZendo(e) {
  let ex = null; try { ex = e.extra_json ? JSON.parse(e.extra_json) : null; } catch (_) { ex = null; }
  if (!ex) return "";
  const one = p => (p && (p.zendo_intent === "あり" || p.zendo_intent === "なし")) ? p.zendo_intent : "";
  if (Array.isArray(ex.players)) return ex.players.map(one).filter(Boolean).join("／");
  return one(ex);
}
// ペア希望: ダブルスで、選手2が空(パートナーを探している)。種目の形式は大会設定のtypeか、申込時のis_doublesで見る
function _isPairWish(e) {
  return !!(e && e.is_doubles && !String(e.partner_name || "").trim() && String(e.name || "").trim() && !entrantMembers(e).length);
}
function _deskLabel(e) {
  const mem = entrantMembers(e);
  if (mem && mem.length && isTeamEntrant(e)) return `${e.display_name || e.name || e.team || ""}（${mem.length}名）`;
  if (e.is_doubles && e.partner_name) return `${normalizeName(e.name)}・${normalizeName(e.partner_name)}`;
  return e.display_name || normalizeName(e.name || "");
}
function _entryPersonIdentityLookup() {
  const identities = new Map();
  const byActiveId = new Map();
  return (id) => {
    if (typeof id !== "string" || !id) return null;
    if (!identities.has(id)) {
      const resolved = resolvePlayerId(id);
      if (!byActiveId.has(resolved)) {
        const player = stmts.getPlayer.get(resolved);
        byActiveId.set(resolved, player && !player.merged_into ? {
          player_id: player.id, ...(playerJtta.get(player.id).verified ? { jtta_verified: true } : {}),
        } : null);
      }
      identities.set(id, byActiveId.get(resolved));
    }
    return identities.get(id);
  };
}
function _deskPeople(e, members, teamEntry, identityFor) {
  const slot = (name, team, kana, id) => ({ name, team, kana, ...(name ? identityFor(id) : null) });
  if (teamEntry) {
    const saved = _parseObj(e.extra_json).members;
    const details = Array.isArray(saved) ? saved : [];
    // 団体のメンバー名と詳細が古い申込でずれていても、別の人の所属を表示しない。
    const key = name => normalizeName(name).replace(/\s+/g, "");
    return members.map((name, i) => {
      const same = person => person && key(person.name) === key(name);
      const matches = details.filter(same);
      const person = same(details[i]) ? details[i] : matches.length === 1 ? matches[0] : null;
      // 詳細がずれた旧申込では、同名だけで選手DBへのリンクを引き継がない。
      const id = matches.length === 1 && members.filter(n => key(n) === key(name)).length === 1
        ? person?.player_id : null;
      return slot(name, person?.team || "", person?.furigana || "", id);
    });
  }
  const people = [slot(e.name || "", e.team || "", e.furigana || "", e.player_id)];
  if (e.is_doubles && e.partner_name) {
    people.push(slot(e.partner_name, e.partner_team || "", e.partner_furigana || "", e.partner_player_id));
  }
  return people;
}

function _sameEntryName(a, b) {
  return _normName(String(a || "").normalize("NFC")) === _normName(String(b || "").normalize("NFC"));
}
function _entryNameMatchContext(tournament, sharedPool) {
  const teams = new Map();
  let pool;
  return {
    pool: () => pool ??= sharedPool ? sharedPool() : _loadPlayerMatchPool(),
    sameTeam(player, team) {
      const key = normalizeTeam(team);
      if (!key) return false;
      if (key === normalizeTeam(player.team)) return true;
      if (!teams.has(player.id)) teams.set(player.id,
        new Set(affiliationAt(player.id, tournament.date || _todayJST()).map(a => normalizeTeam(a.team))));
      return teams.get(player.id).has(key);
    },
  };
}

function _entryNameDifferences(e, identityFor, matchContext) {
  if (["cancelled", "rejected"].includes(e.status)) return [];
  const teamEntry = isTeamEntrant(e);
  const members = teamEntry ? entrantMembers(e) : [];
  const saved = teamEntry ? _parseObj(e.extra_json).members : [];
  const pm = _readPlayerMatch(e);
  return _deskPeople(e, members, teamEntry, identityFor).flatMap((person, i) => {
    const slot = teamEntry ? `member:${i}` : i ? "p2" : "p1";
    const { name } = person;
    if (!name?.trim() || pm[slot]?.status === "dismissed") return [];
    if (teamEntry && (!Array.isArray(saved) || !_sameEntryName(saved[i]?.name, name) ||
        members.filter(n => _sameEntryName(n, name)).length !== 1 ||
        saved.filter(m => _sameEntryName(m?.name, name)).length !== 1)) return [];
    let candidates;
    if (person.player_id) {
      candidates = [stmts.getPlayer.get(person.player_id)];
    } else {
      const reading = _normFuri(teamEntry ? saved[i].furigana : pm[slot]?.furigana);
      const team = person.team || (teamEntry ? e.team : "");
      if (!team) return [];
      const pool = matchContext.pool();
      const previouslySuggested = (pm[slot]?.candidates || []).filter(c => c.reason === "1字違い")
        .map(c => stmts.getPlayer.get(c.player_id)).filter(p => p && !p.merged_into && _oneCharOff(_playerNameKey(p.name), _playerNameKey(name)));
      const possible = [...(pool.byKey.get(_playerNameKey(name)) || []), ...(pool.byFuri.get(reading) || []), ...previouslySuggested];
      candidates = [...new Map(possible.map(p => [p.id, p])).values()].filter(p => matchContext.sameTeam(p, team));
      // 本人を絞れない場合も、同姓同名の候補を除外して別人だけを提示しない。
      if (candidates.some(p => _sameEntryName(p.name, name))) return [];
    }
    candidates = candidates.filter(p => p?.name && !_sameEntryName(p.name, name))
      .slice(0, 8).map(p => _matchCandidate(p, ""));
    return candidates.length ? [{ entrant_id: e.id, slot, event: e.event, name, team: person.team || (teamEntry ? e.team : ""),
      linked: !!person.player_id, candidates }] : [];
  });
}

function resolveEntryNameDifference(tournamentId, data, opts = {}) {
  const invalid = (error, status = 400) => ({ error, status });
  if (!["entry", "database"].includes(data.choice)) return invalid("正しい氏名を選んでください。");
  const txn = sqlite.transaction(() => {
    const e = entrantStmts.get.get(String(data.entrant_id || ""));
    const t = stmts.getTournament.get(tournamentId);
    const sub = e?.submission_id && submissionStmts.getById.get(e.submission_id);
    if (!t || !sub || sub.tournament_id !== t.id || e.tournament_id !== t.id || sub.id !== data.submission_id) {
      return invalid("この大会の申込が見つかりません。", 404);
    }
    const context = _entryNameMatchContext(t);
    const diff = _entryNameDifferences(e, _entryPersonIdentityLookup(), context).find(d => d.slot === data.slot);
    const candidate = diff?.candidates.find(p => p.player_id === data.player_id);
    if (!candidate || diff.name !== data.entry_name || candidate.name !== data.database_name) {
      return invalid("申込または選手DBの内容が変わりました。詳細を開き直してください。", 409);
    }
    const player = stmts.getPlayer.get(candidate.player_id);
    const cur = _entrantToPayloadEntry(e, t, _eventCfgOf(t));
    const patch = { entrant_id: e.id };
    const name = data.choice === "entry" ? diff.name : player.name;
    let otherIds;
    if (cur.type === "team") {
      const i = Number(diff.slot.split(":")[1]);
      otherIds = cur.members_detail.filter((_, j) => j !== i).map(m => m?.player_id);
      patch.members = cur.members.map((n, j) => j === i ? name : n);
      patch.members_detail = cur.members_detail.map((m, j) => j === i ? { ...m, name, player_id: player.id } : m);
    } else if (cur.type === "doubles" || cur.type === "mixed") {
      const suffix = diff.slot === "p2" ? "2" : "1";
      otherIds = [suffix === "2" ? cur.player_id1 : cur.player_id2];
      patch["name" + suffix] = name;
      patch["player_id" + suffix] = player.id;
    } else {
      otherIds = [];
      patch.name = name;
      patch.player_id = player.id;
    }
    if (otherIds.some(id => id && resolvePlayerId(id) === player.id)) {
      return invalid("同じ出場枠の別の選手がこのIDを使用しています。");
    }
    if (data.choice === "entry") {
      const key = _playerNameKey(name);
      if ((context.pool().byKey.get(key) || []).some(p => p.id !== player.id &&
          (context.sameTeam(p, diff.team) || (p._furi && p._furi === _normFuri(player.furigana))))) {
        return invalid("この氏名の別の選手が登録されています。本人を確認し、選手DB側で訂正してください。", 409);
      }
      const aliases = _parseAliases(player.name_aliases);
      if (![...aliases, name].some(a => _sameEntryName(a, player.name))) aliases.push(player.name);
      updatePlayer(player.id, { name });
      sqlite.prepare("UPDATE players SET name_aliases=? WHERE id=?").run(JSON.stringify(aliases), player.id);
    }
    const result = editSubmission(sub.id, { entries: [patch], reason: "選手DBと申込の氏名を照合" }, { ...opts, actor: "admin" });
    // 選手DBの氏名と申込は一体で扱う。申込の修正が拒否されたら氏名変更も戻す。
    if (result.error) throw Object.assign(new Error(result.error), { nameReviewResult: result });
    return result;
  });
  try { return withDurableEntryWrite(() => txn.immediate()); }
  catch (error) { if (error.nameReviewResult) return error.nameReviewResult; throw error; }
}

// 申込統計と同じ確定枠・選手ID・料金を使う。氏名と所属は集計中だけ参照し、ホームには渡さない。
function homeReception(tid) {
  const source = getEntryStatisticsSource(tid, {includeDetails:false});
  const total = require("./lib/entry-statistics").summarize({...source, settings:{}});
  const groups = new Set(), events = new Map(), ids = new Set(), linkedNames = new Set(), unresolved = new Set();
  let pending = 0, missing = 0, ungrouped = 0;
  for (const e of source.entries) {
    if (e.status === "pending") pending++;
    if (e.status !== "confirmed") continue;
    const group = e.group_name === "（申込団体なし）" ? "" : normalizeTeam(e.group_name);
    if (group) groups.add(group);
    else ungrouped++;
    const name = e.event || "種目未設定";
    if (!events.has(name)) events.set(name, {name, kind:e.kind, count:0});
    events.get(name).count++;
    for (const p of e.people) {
      const nameKey = normalizeName(p.name).normalize("NFKC").replace(/\s/g,"");
      if (!nameKey) { missing++; continue; }
      const key = JSON.stringify([nameKey, normalizeTeam(p.team) || group]);
      if (p.player_id) {
        ids.add(p.player_id);
        linkedNames.add(key);
      } else unresolved.add(key);
    }
  }
  // IDが違う同姓同名は常に別人。未照合枠は同一氏名・所属の名寄せを参考値にだけ使う。
  const estimate = ids.size + [...unresolved].filter(k => !linkedNames.has(k)).length;
  return {
    teams:groups.size, ungrouped, participants:total.unique_players ?? estimate, missing,
    slots:total.entries, appearances:total.person_slots, unmatched:total.unmatched_players, pending,
    fee:total.known_fee, estimated:total.estimated_fee_entries, unknown:total.unknown_fee_entries,
    events:[...events.values()].sort((a,b) => b.count - a.count)
  };
}

function getEntryDeskList(home = false, selectedId = "") {
  const ts = sqlite.prepare(`SELECT id,name,date,venue,entry_deadline,entries_open,status FROM tournaments`).all();
  const cnt = sqlite.prepare(`SELECT e.tournament_id AS tid, COUNT(*) AS n, COUNT(DISTINCT s.id) AS subs
    FROM entrants e LEFT JOIN entry_submissions s ON s.id=e.submission_id AND s.tournament_id=e.tournament_id
    WHERE COALESCE(NULLIF(e.status,''),'confirmed')='confirmed' GROUP BY e.tournament_id`).all();
  const by = {}; cnt.forEach(r => { by[r.tid] = r; });
  const items = ts.filter(t => t.id !== MANUAL_TID).map(t => ({
    id: t.id, name: t.name, date: t.date || "", venue: t.venue || "", deadline: t.entry_deadline || "",
    entry_open: !!t.entries_open, state: _deskState(t), days_left: _deskDaysLeft(t),
    entries: by[t.id]?.n || 0, teams: by[t.id]?.subs || 0,
  }));
  const rank = { open: 0, before: 1, closed: 2 };
  items.sort((a, b) => rank[a.state] - rank[b.state]
    || (a.state === "closed" ? String(b.date).localeCompare(String(a.date))
      : String(a.deadline || a.date || "9999").localeCompare(String(b.deadline || b.date || "9999"))));
  if (home) {
    // 受付中のうち締切の早い大会を優先し、詳細の集計は表示中の1大会に限る。
    const today = _nowJST().slice(0,10);
    const pick = (selectedId ? items.find(t => t.id === selectedId) :
      items.find(t => t.state === "open") ||
      items.filter(t => t.date >= today && t.state !== "closed").sort((a,b) => a.date.localeCompare(b.date))[0] ||
      items.find(t => t.state === "closed" && t.entries > 0) || items[0]);
    if (pick) pick.reception = homeReception(pick.id);
  }
  return { items };
}
// 台帳と同じ判定で、受付中の大会と明示的に選んだ大会だけを対象にする。
// ホームにメール・選手名・申込原本を送らず、照合用の選手一覧はリクエスト内だけで共有する。
function getReceptionReviews(selectedId = "") {
  let pool;
  const sharedPool = () => pool ??= _loadPlayerMatchPool();
  const list = sqlite.prepare(`SELECT id, date, status, entries_open, entry_deadline
    FROM tournaments WHERE id<>? AND (entries_open=1 OR id=?)`).all(MANUAL_TID, selectedId);
  const groups = list.filter(t=>t.id===selectedId || _deskState(t)==="open").map(t=>({
    id:t.id, rows:getEntryDesk(t.id, {summary:true,reviewsOnly:true,sharedPool})
  }));
  return {groups};
}

function reviewEntryPair(tid, {submission_id, fingerprint, reviewed}) {
  if (typeof submission_id!=="string" || !submission_id || typeof reviewed!=="boolean" ||
      typeof fingerprint!=="string" || !/^[a-f0-9]{64}$/.test(fingerprint)) return {error:"確認する申込を選んでください。",status:400};
  return sqlite.transaction(()=>{
    const {row}=getEntryDesk(tid,{submissionId:submission_id});
    const items=reviewed ? row?.issues : row?.reviewed_pairs;
    if (!items?.some(i=>i.type==="dup" && i.fingerprint===fingerprint)) {
      return {error:"申込または確認状況が変わりました。最新の台帳で確認してください。",status:409};
    }
    if (reviewed) sqlite.prepare("INSERT INTO entry_pair_reviews(tournament_id,fingerprint) VALUES(?,?)").run(tid,fingerprint);
    else sqlite.prepare("DELETE FROM entry_pair_reviews WHERE tournament_id=? AND fingerprint=?").run(tid,fingerprint);
    return {ok:true};
  }).immediate();
}

function getEntryDesk(tournamentId, { summary = false, submissionId = "", reviewsOnly = false, sharedPool } = {}) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const subs = reviewsOnly ? sqlite.prepare("SELECT id,team_name FROM entry_submissions WHERE tournament_id=?").all(t.id)
    : submissionStmts.listByTournament.all(t.id);
  if (reviewsOnly && !subs.length) return [];
  const selected = submissionId ? subs.find(s => s.id === submissionId) : null;
  if (submissionId && !selected) return { error: "申込が見つかりません" };
  const mailScope = selected ? " AND j.submission_id=?" : "";
  const mailParams = selected ? [t.id, selected.id] : [t.id];
  const recoveryBy = new Map();
  for (const row of sqlite.prepare(`SELECT j.* FROM entry_mail_recovery j
    JOIN entry_submissions s ON s.id=j.submission_id
    WHERE s.tournament_id=? AND j.status<>'sent'${mailScope} ORDER BY j.restored_at,j.kind,j.job_id,j.recipient`).all(...mailParams)) {
    if (!recoveryBy.has(row.submission_id)) recoveryBy.set(row.submission_id, []);
    recoveryBy.get(row.submission_id).push(row);
  }
  const mailBy = new Map();
  for (const job of sqlite.prepare(`SELECT j.submission_id, j.recipient, j.state, j.attempts, j.sent_at, j.due_at, j.wait_reason FROM entry_mail_jobs j
    JOIN entry_submissions s ON s.id=j.submission_id WHERE s.tournament_id=?${mailScope}`).all(...mailParams)) {
    if (!mailBy.has(job.submission_id)) mailBy.set(job.submission_id, []);
    mailBy.get(job.submission_id).push(job);
  }
  for (const job of sqlite.prepare(`SELECT j.submission_id,'change' AS recipient,j.state,j.attempts,j.id AS notice_id,j.created_at,j.applicant_sent,j.admin_sent,j.applicant_sent_at,j.admin_sent_at,j.due_at,j.wait_reason
    FROM entry_change_mail_jobs j JOIN entry_submissions s ON s.id=j.submission_id
    WHERE s.tournament_id=?${mailScope} ORDER BY j.created_at DESC,j.rowid DESC`).all(...mailParams)) {
    if (!mailBy.has(job.submission_id)) mailBy.set(job.submission_id,[]);
    const mail=mailBy.get(job.submission_id);
    if (!mail.some(j=>j.recipient==="change") || ["pending","failed"].includes(job.state)) mail.push(job);
  }
  const all = sqlite.prepare(`SELECT * FROM entrants WHERE tournament_id=?`).all(t.id);
  const identityFor = _entryPersonIdentityLookup();
  const nameMatches = _entryNameMatchContext(t, sharedPool);
  const subTeam = {}; subs.forEach(s => { subTeam[s.id] = s.team_name || ""; });
  let cross = {};
  try { cross = findCrossGroupDuplicates(t.id, { rows: all, subTeam }); } catch (err) { console.error("desk cross dup:", err.message); }
  let data = [];
  try { data = findEntrantDataIssues(t.id, all).items || []; } catch (err) { console.error("desk issues:", err.message); }
  const dataBy = {}; data.forEach(d => { dataBy[d.id] = d.issues; });
  const ents = {};   // submission_id -> entrants
  all.forEach(e => { if (e.submission_id) (ents[e.submission_id] = ents[e.submission_id] || []).push(e); });
  const entSub = {}; all.forEach(e => { entSub[e.id] = e.submission_id || ""; });
  const byId = new Map(all.map(e=>[e.id,e]));
  const reviewed = new Set(sqlite.prepare("SELECT fingerprint FROM entry_pair_reviews WHERE tournament_id=?").all(t.id).map(r=>r.fingerprint));

  // 種目の並び: 要項(event_config)の順。実データだけにある種目は末尾
  const evNames = [];
  try {
    const cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
    (Array.isArray(cfg) ? cfg : []).forEach(c => { if (c && c.name && !evNames.includes(String(c.name))) evNames.push(String(c.name)); });
  } catch (_) {}
  const evCount = new Map();
  all.filter(isConfirmedEntry).forEach(e => {
    const name = e.event || "種目未設定";
    if (!evNames.includes(name)) evNames.push(name);
    evCount.set(name, (evCount.get(name) || 0) + 1);
  });

  const byRoute = { web: 0, excel: 0, manual: 0 };
  let checks = 0;
  const rows = (selected ? [selected] : subs).map(s => {
    const list = ents[s.id] || [];
    const live = list.filter(isConfirmedEntry);
    const route = _deskRoute(s);
    byRoute[route]++;
    const byEvent = {};
    live.forEach(e => {
      const name = e.event || "種目未設定";
      byEvent[name] = (byEvent[name] || 0) + 1;
    });
    const issues = [], reviewedPairs = [];
    const nameDifferences = list.flatMap(e => _entryNameDifferences(e, identityFor, nameMatches));
    if (nameDifferences.length) {
      issues.push({ key: "name:difference", type: "name_difference", title: "選手DBと氏名が異なります" });
    }
    list.filter(e => e.status === "pending").forEach(e => {
      issues.push({ key: `pending:${e.id}`, type: "other", title: "承認待ち", entrant_id: e.id,
        detail: `${_deskLabel(e)}（${e.event}）は確定出場に含まれていません` });
    });
    live.forEach(e => {
      (cross[e.id] || []).forEach(c => {
        const ids = [e.id, c.other_entrant_id].sort();
        const key = `dup:${e.event}:${ids.join("+")}`;
        // 両方の申込で同じ判定を表示する。名前・所属・ペア・ID等が変われば必ず再確認。
        const fingerprint = crypto.createHash("sha256").update(JSON.stringify(ids.map(id=>[byId.get(id),subTeam[entSub[id]]]))).digest("hex");
        const target = reviewed.has(fingerprint) ? reviewedPairs : issues;
        if (target.some(i => i.key === key)) return;
        const other = subTeam[entSub[c.other_entrant_id]] || c.other_team || "別の団体";
        target.push({ key, type:"dup", fingerprint, title:"別の団体と重複の疑い", entrant_id:e.id,
          other_submission:entSub[c.other_entrant_id], detail:`${_deskLabel(e)} ／ ${other}：${_deskLabel(byId.get(c.other_entrant_id))}（${e.event}）` });
      });
      if (_isPairWish(e)) {
        issues.push({ key: `pair:${e.id}`, type: "other", title: "ペア希望", entrant_id: e.id,
          detail: `${_deskLabel(e)}（${e.event}）は選手2が空欄です。パートナーを探している申込です` });
      }
      (dataBy[e.id] || []).forEach(d => {
        const m = _DESK_ISSUE[d.code] || ["other", "内容を確認してください"];
        const key = `${d.code}:${e.id}`;
        let detail = `${_deskLabel(e)}（${e.event}）`;
        if (d.code === "club_variant" && d.suggested) detail += `：多くの申込では「${d.suggested}」と書かれています`;
        issues.push({ key, type: m[0], title: m[1], entrant_id: e.id, detail });
      });
    });
    const recovery = recoveryBy.get(s.id) || [];
    const reviewForJob = job => recovery.some(row => job.recipient === "change"
      ? row.kind === "change" && row.job_id === job.notice_id
      : row.kind === "entry" && row.recipient === job.recipient);
    const mail = (mailBy.get(s.id) || []).map(job => reviewForJob(job) ? {
      ...job, state: "restore_hold", wait_reason: "",
    } : job);
    if (recovery.some(row => row.status === "held")) {
      issues.push({ key: "mail:restore", type: "mail_recovery", title: "メール送信状況の照合",
        detail: "送信記録を確認するまで再送しません。" });
    }
    for (const job of mail) if (job.state === "failed" || (job.state === "pending" && job.attempts)) {
      const label = job.recipient === "change" ? "申込修正の控え・事務局通知" : job.recipient === "admin" ? "運営通知" : "申込者控え";
      issues.push({ key: `mail:${job.notice_id || job.recipient}`, type: "mail", recipient: job.recipient, notice_id:job.notice_id,
        title: `${label}を送信できていません`,
        detail: "申込は保存済みです。メールだけを再送できます。" });
    }
    checks += issues.length;
    if (reviewsOnly) return issues.length ? {submission_id:s.id, team_name:s.team_name || "",
      reasons:[...new Set(issues.map(i=>i.title))]} : null;
    return {
      ...(!summary && reviewedPairs.length ? {reviewed_pairs:reviewedPairs} : {}),
      submission_id: s.id, team_name: s.team_name || "", contact_name: s.contact_name || "",
      route, received_at: s.created_at || "", entries: live.length,
      cancelled: list.filter(e => ["cancelled", "rejected"].includes(e.status || "")).length,
      by_event: byEvent,
      ...(summary ? { name_difference_count: nameDifferences.length } : { name_differences: nameDifferences }),
      players: list.filter(e => e.status !== "rejected").map(e => {
        const shared = {
          entrant_id: e.id, event: e.event, label: _deskLabel(e),
          kana: e.is_doubles && e.partner_name ? [e.furigana || "", e.partner_furigana || ""].filter(Boolean).join("・") : (e.furigana || ""),
          status: e.status || "confirmed",
        };
        if (summary) return shared;
        const teamEntry = isTeamEntrant(e);
        const members = teamEntry ? entrantMembers(e) : [];
        return {
          ...shared,
          kind: teamEntry ? "team" : (e.is_doubles && e.partner_name ? "doubles" : "singles"),
          team_label: teamEntry ? String(e.display_name || e.name || e.team || "") : "",
          members, people: _deskPeople(e, members, teamEntry, identityFor),
          zendo: _deskZendo(e), pair_wish: _isPairWish(e),
        };
      }),
      issues: summary ? issues.map(({key, type, title}) => ({key, type, title})) : issues,
      ...(selected && recovery.length ? { mail_recovery: recovery.map(row => ({
        kind: row.kind, job_id: row.job_id, recipient: row.recipient, status: row.status,
        created_at: row.kind === "entry" ? s.created_at : mail.find(job => job.notice_id === row.job_id)?.created_at,
        evidence_state: row.status === "held" ? entryMailEvidence(row)?.state || "unknown" : undefined,
        message_id: row.status === "held" ? entryMailRecovery.messageId(entryMailRecovery.deliveryKey(row.kind, row.job_id, row.recipient)) : undefined,
      })) } : {}),
      mail: summary ? mail.map(({state}) => ({state})) : mail.map(({ recipient, state, created_at, applicant_sent, admin_sent, sent_at, applicant_sent_at, admin_sent_at, due_at, wait_reason }) =>
        ({ recipient, state, created_at, applicant_sent, admin_sent, sent_at, applicant_sent_at, admin_sent_at, due_at, wait_reason })),
    };
  }).filter(Boolean).sort((a, b) => String(a.team_name).localeCompare(String(b.team_name), "ja"));
  if (reviewsOnly) return rows;
  if (selected) return { row: rows[0] };
  const sumAll = summarizeEntries(all);
  return {
    tournament: { id: t.id, name: t.name, kushiro: /^kushiro_league_/.test(t.template_id), date: t.date || "", venue: t.venue || "", deadline: t.entry_deadline || "",
      days_left: _deskDaysLeft(t), state: _deskState(t), zendo_enabled: zendoEnabled(t) },
    events: evNames.map(n => ({ name: n, count: evCount.get(n) || 0 })),
    totals: { teams: rows.filter(r => r.entries > 0).length, entries: sumAll.confirmed, submissions: subs.length,
      checks, by_route: byRoute },
    unlinked: all.filter(e => isConfirmedEntry(e) && (!e.submission_id || !ents[e.submission_id] || !subTeam.hasOwnProperty(e.submission_id))).length,
    rows,
  };
}

// 申込の集計Excel(lib/entry-workbook.js)の元データ。受付台帳と同じ「申込団体」単位でまとめる。
// 確定のみを名簿・参加費集計に入れる。承認待ちなどは確認用の行へ分ける。
// 生年月日・メール・電話は返さない。
// 区分の表示名(集計表・名簿用)。内部値(general など)をそのまま出さず、日本語にする。
// 参加区分(entry_categories)があれば、その short/label を優先する。
const _DIVISION_JA = { general: "一般", middle: "中学生", high: "高校生", elementary: "小学生", university: "大学生", junior: "ジュニア", senior: "シニア" };
function divisionLabelFor(e, evCfg) {
  const age = String(e.age_group || "").trim();
  if (age) return _DIVISION_JA[age] || age;
  const v = String(e.division || "").trim();
  if (!v || v === "student") return "";
  const cats = evCfg && Array.isArray(evCfg.entry_categories) ? evCfg.entry_categories : [];
  const c = cats.find(x => x && String(x.value || x.label) === v);
  if (c) return String(c.short || c.label || c.value);
  return _DIVISION_JA[v] || v;
}
// 種目の参加料の併記用テキスト(例: 「¥2,000」「¥2,000（学生 ¥1,000）」「¥500（ホープス ¥400・カブ ¥300）」)。料金が未設定なら空。
function eventFeeText(c) {
  if (!c) return "";
  const yen = n => "¥" + Number(n).toLocaleString("ja-JP");
  const base = parseInt(c.fee, 10);
  if (!(base >= 0)) return "";
  const parts = [];
  const cats = Array.isArray(c.entry_categories) ? c.entry_categories : [];
  if (cats.length) {
    cats.forEach(x => {
      const f = parseInt(x && x.fee_override, 10);
      if (f >= 0 && f !== base) parts.push(String(x.short || x.label || x.value) + " " + yen(f));
    });
  } else {
    const s = parseInt(c.fee_student, 10);
    if (s >= 0 && s !== base) parts.push("学生 " + yen(s));
  }
  return yen(base) + (parts.length ? "（" + parts.join("・") + "）" : "");
}

// 全道大会に出場する意思の項目を、この大会が聞いているか(大会全体、または種目ごとの上書きでONのとき)
function zendoEnabled(t) {
  const fc = resolveFieldConfig(t);
  if ((fc.fields || {}).zendo_intent && fc.fields.zendo_intent !== "hidden") return true;
  return Object.values(fc.event_overrides || {}).some(o => o && o.zendo_intent && o.zendo_intent !== "hidden");
}

function entryExportConfig(t) {
  let cfg = [];
  try { cfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); } catch (_) { cfg = []; }
  if (!Array.isArray(cfg)) cfg = [];
  const cfgBy = {}; cfg.forEach(c => { if (c && c.name) cfgBy[String(c.name)] = c; });
  return { cfg, cfgBy };
}

function entryExportKind(e, c, members = entrantMembers(e)) {
  if (c && ["singles", "doubles", "team"].includes(c.type)) return c.type;
  if (members.length) return "team";
  return e.is_doubles ? "doubles" : "singles";
}

function entryExportAmounts(e, kind, members, c, feeRules) {
  const fee = savedEntryFee(e);
  const base = c && c.fee !== "" && c.fee != null ? Number(c.fee) : NaN;
  const division = String(e.division || "").trim();
  const categories = Array.isArray(c?.entry_categories) ? c.entry_categories : [];
  const variableCategoryFee = categories.some(x => x?.fee_override != null && x.fee_override !== "" && Number(x.fee_override) !== base);
  const studentFee = c?.fee_student != null && c.fee_student !== "" ? Number(c.fee_student) : base;
  const variableStudentFee = Number.isSafeInteger(studentFee) && studentFee !== base;
  const qty = kind === "team" ? members.length : kind === "doubles" ? [e.name, e.partner_name].filter(Boolean).length : 1;
  const canCalculate = Number.isSafeInteger(base) && base >= 0 &&
    (!variableCategoryFee || categories.some(x => String(x?.value || x?.label || "") === division)) &&
    (!variableStudentFee || division) && (c?.fee_unit !== "person" || qty > 0);
  const configuredFee = canCalculate ? feeRules.resolveFee(e.event, division || e.category || "", 0, qty) : null;
  return { fee, configuredFee, displayFee: fee ?? configuredFee };
}

// 疑義検査には確定した行だけでなく、同じ大会の全申込を渡す。
function entryExportChecks(t, rows, subs) {
  const subTeam = {}; subs.forEach(s => { subTeam[s.id] = s.team_name || ""; });
  let cross = {};
  try { cross = findCrossGroupDuplicates(t.id, { rows, subTeam }); } catch (err) { console.error("export cross dup:", err.message); }
  let data = [];
  try { data = findEntrantDataIssues(t.id, rows).items || []; } catch (err) { console.error("export issues:", err.message); }
  const dataBy = {}; data.forEach(d => { dataBy[d.id] = d.issues || []; });
  const entSub = {}; rows.forEach(e => { entSub[e.id] = e.submission_id || ""; });
  return (e, kind, fee, configuredFee) => {
    const checks = [];
    if (!isConfirmedEntry(e)) checks.push("承認待ち");
    if (fee === null) {
      checks.push(configuredFee !== null ? "保存額なし・大会設定から算出（要確認）" : "参加費を算出できません（要確認）");
    } else if (configuredFee !== null && fee !== configuredFee) checks.push("保存額と現在の料金設定が異なります（要確認）");
    if (kind === "doubles" && !String(e.partner_name || "").trim() && String(e.name || "").trim()) checks.push("ペア希望(選手2が空欄)");
    (cross[e.id] || []).forEach(c => {
      const other = subTeam[entSub[c.other_entrant_id]] || c.other_team || "別の団体";
      const msg = "重複の疑い：" + other + "からも申込";
      if (!checks.includes(msg)) checks.push(msg);
    });
    (dataBy[e.id] || []).forEach(d => {
      const m = (_DESK_ISSUE[d.code] || [null, "内容を確認してください"])[1];
      if (!checks.includes(m)) checks.push(m);
    });
    if (!String(e.name || "").trim() && kind !== "team") { if (!checks.includes("氏名が空欄です")) checks.push("氏名が空欄です"); }
    return checks;
  };
}

// 出場名簿・金額の書き出しに共通で使う受付データを集める。
function getEntryExport(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const subs = submissionStmts.listByTournament.all(t.id);
  const rows = sqlite.prepare(`SELECT * FROM entrants WHERE tournament_id=? ORDER BY rowid`).all(t.id);
  const all = rows.filter(e => !["cancelled", "rejected"].includes(e.status || ""))
    .sort((a, b) => (a.applied_at || "") < (b.applied_at || "") ? -1 : (a.applied_at || "") > (b.applied_at || "") ? 1 : 0);
  const checksFor = entryExportChecks(t, rows, subs);
  const { cfg, cfgBy } = entryExportConfig(t);
  const feeRules = _feeResolver(t);
  const kindOf = e => entryExportKind(e, cfgBy[e.event]);
  const eventName = e => e.event || "種目未設定";
  const confirmedByEvent = new Map(all.filter(isConfirmedEntry).map(e => [eventName(e), e]));
  const events = [...new Set([...cfg.filter(c => c?.name).map(c => String(c.name)), ...confirmedByEvent.keys()])]
    .filter(name => confirmedByEvent.has(name)).map(name => ({ name, kind: kindOf(confirmedByEvent.get(name)), fee_text: eventFeeText(cfgBy[name]) }));
  const custom = (resolveFieldConfig(t).custom || []).filter(c => c && c.key && c.label && c.scope === "player")
    .map(c => ({ key: String(c.key), label: String(c.label).slice(0, 40) }));
  const join = arr => arr.filter(v => v !== "" && v != null).join("\n");
  const shape = e => {
    let ex = {}; try { ex = e.extra_json ? JSON.parse(e.extra_json) : {}; } catch (_) { ex = {}; }
    const kind = kindOf(e);
    const people = kind === "doubles" ? (Array.isArray(ex.players) ? ex.players : [{}, {}])
      : kind === "team" ? (Array.isArray(ex.members) ? ex.members : []) : [ex || {}];
    const members = entrantMembers(e);
    let name, kana, team;
    if (kind === "doubles") {
      name = join([e.name, e.partner_name || "（ペア希望）"]); kana = join([e.furigana, e.partner_furigana]);
      team = (e.partner_team && e.partner_team !== e.team) ? join([e.team, e.partner_team]) : (e.team || "");
    } else if (kind === "team") {
      // 団体戦は個人名を1行に1人ずつ並べる(チーム名は所属欄)。メンバー未記入ならチーム名を出す。
      const tname = e.team || e.name || "";
      name = members.length ? members.join("\n") : tname;
      kana = join(members.map(m => { const d = people.find(p => p && p.name === m); return d && d.furigana ? d.furigana : ""; }));
      team = tname;
    } else { name = e.name || ""; kana = e.furigana || ""; team = e.team || ""; }
    const answers = {};
    custom.forEach(c => {
      const vals = people.map(p => p && p.answers && p.answers[c.key]).filter(v => v !== undefined && v !== "" && v !== false)
        .map(v => v === true ? "はい" : String(v));
      if (vals.length) answers[c.key] = vals.join("\n");
    });
    const { fee, configuredFee, displayFee } = entryExportAmounts(e, kind, members, cfgBy[e.event], feeRules);
    const checks = checksFor(e, kind, fee, configuredFee);
    const lines = Math.max(1, name.split("\n").length);
    return {
      id: e.id, event: eventName(e), kind, name_text: name, kana_text: kana, team_text: team,
      class_text: divisionLabelFor(e, cfgBy[e.event]),
      grade_text: join(people.map(p => p && p.grade ? String(p.grade) : "")),
      zendo_text: join(people.map(p => p && p.zendo_intent ? String(p.zendo_intent) : "")),
      age_text: join(people.map(p => p && p.age != null && p.age !== "" ? String(p.age) : "")),
      answers, fee, display_fee: displayFee, fee_estimated: fee === null && displayFee !== null, checks, lines,
    };
  };
  const evOrder = {}; events.forEach((ev, i) => { evOrder[ev.name] = i; });
  const groupsBy = new Map();
  subs.forEach(s => groupsBy.set("s:" + s.id, { name: s.team_name || "（団体名なし）", contact_name: s.contact_name || "", entries: [] }));
  const review = [];
  all.forEach(e => {
    let key = e.submission_id && groupsBy.has("s:" + e.submission_id) ? "s:" + e.submission_id : "";
    if (!key) {
      key = "t:" + (e.team || "");
      if (!groupsBy.has(key)) groupsBy.set(key, { name: (e.team || "所属なし") + "（申込記録なし）", contact_name: "", entries: [] });
    }
    const group = groupsBy.get(key);
    const row = shape(e);
    if (isConfirmedEntry(e)) group.entries.push(row);
    if (row.checks.length) review.push({ ...row, group: group.name, status: isConfirmedEntry(e) ? "確定" : "承認待ち" });
  });
  const groups = [...groupsBy.values()].filter(g => g.entries.length).map(g => {
    g.entries.sort((a, b) => (evOrder[a.event] ?? 999) - (evOrder[b.event] ?? 999));
    g.fee_total = g.entries.reduce((n, e) => n + (e.display_fee || 0), 0);
    g.fee_unknown = g.entries.some(e => e.fee === null);
    g.fee_unresolved = g.entries.some(e => e.display_fee === null);
    return g;
  }).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const now = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
  return {
    tournament: { id: t.id, name: t.name || "", date: t.date || "", venue: t.venue || "" },
    events, custom_fields: custom, groups, review, generated_at: now,
    zendo_enabled: zendoEnabled(t),
  };
}

// 学校名の根拠は、DBに登録されている中学校名か、大会日に有効な本人の所属。
function _entrySchoolResolver(tournament) {
  const cfg = _eventCfgOf(tournament);
  let pool, knownSchools;
  const schoolName = team => String(team || "").trim().replace(/(?:中学校|中学|中)$/u, "中学校");
  const schoolStem = team => normalizeTeam(team).replace(/(?:中学校|中学|中)$/u, "");
  const isSchool = team => /.+(?:中学校|中学|中)$/u.test(String(team || "").trim());
  const uniq = list => [...new Map(list.map(team => [normalizeTeam(team), team])).values()];
  const date = tournament.date || _todayJST();
  return {
    enabled: event => {
      const name = String(event || "").trim();
      return isMiddleSchoolEntry(tournament, name, Object.hasOwn(cfg, name) ? cfg[name] : null);
    },
    person({ name, team, player_id, furigana }) {
      const tk = normalizeTeam(team);
      const stem = schoolStem(team);
      // 正式に登録されたクラブ名が学校の略称と同じ場合も、申告された所属を尊重する。
      if (tk && !isSchool(team) && _suggestSource().teams.some(t => t.key === tk)) return null;
      const furi = _normFuri(furigana);
      let candidates = [];
      if (player_id && typeof player_id === "string" && player_id.length <= 100) {
        const raw = stmts.getPlayer.get(player_id.trim()) || sqlite.prepare("SELECT * FROM players WHERE player_no=?").get(player_id.trim());
        const player = raw && stmts.getPlayer.get(resolvePlayerId(raw.id));
        if (player) candidates = [player];
      } else if (furi) {
        pool ??= _loadPlayerMatchPool();
        candidates = (pool.byKey.get(_playerNameKey(name)) || []).filter(p => p._furi === furi && _sameEntryName(p.name, name));
      }
      if (!tk && candidates.length > 1) return null;
      const matches = [];
      for (const player of candidates) {
        const dated = affiliationAt(player.id, date).map(a => a.team).filter(isSchool);
        const schools = uniq((dated.length ? dated : [player.team]).filter(isSchool).map(schoolName));
        const fit = tk ? schools.filter(t => schoolStem(t) === stem) : schools;
        if (fit.length === 1) matches.push({ team: fit[0], player_id: player.id });
        if (fit.length > 1) return null;
      }
      if (matches.length === 1) return matches[0];
      if (!stem || matches.length > 1) return null;
      // 未登録選手でも既知の学校の略称なら表記を補う。氏名だけでIDは推定しない。
      knownSchools ??= uniq(_suggestSource().teams.map(t => t.name).filter(isSchool).map(schoolName));
      const schools = knownSchools.filter(t => schoolStem(t) === stem);
      return schools.length === 1 ? { team: schools[0] } : null;
    },
  };
}

function _prepareEntryPlayerLinks(entry, tournament, schools = _entrySchoolResolver(tournament), infer = true, exactMatch) {
  const middle = schools.enabled(entry.event);
  return prepareEntryPlayerLinks(entry, {
    nameKey: _playerNameKey,
    spaceKey: _normName,
    teamKey: middle ? team => normalizeTeam(team).replace(/(?:中学|中)$/u, "中学校") : normalizeTeam,
    school: middle ? person => schools.person({ ...person, furigana: infer ? person.furigana : "" }) : null,
    exactMatch,
    getPlayer: (id) => {
      const raw = stmts.getPlayer.get(id) || sqlite.prepare("SELECT * FROM players WHERE player_no=?").get(id);
      const p = raw && stmts.getPlayer.get(resolvePlayerId(raw.id));
      if (!p || p.merged_into) return null;
      return { ...p, aliases: _parseAliases(p.name_aliases),
        teams: [p.team, ...affiliationAt(p.id, tournament.date || _todayJST()).map(a => a.team)] };
    },
  });
}

// 統計の選択肢には対戦表や試合・登録者数の集計が要らない。並び順は大会一覧と共通。
const statisticsTournaments = sqlite.prepare(`
  SELECT id, name, date, level FROM tournaments WHERE id<>?
  AND CASE WHEN json_valid(state_json) THEN json_type(state_json, '$.historical_results_only') IS NOT 'true' ELSE 1 END
  ${TOURNAMENT_LIST_ORDER}
`);
function getEntryStatisticsTournaments() {
  return statisticsTournaments.all(MANUAL_TID);
}
const statisticsEntries = sqlite.prepare(`
  SELECT id, event, is_doubles, name, furigana, team, gender, region, player_id,
    partner_name, partner_furigana, partner_team, partner_gender, partner_region,
    partner_player_id, category, division, fee, status, submission_id, applied_at,
    note, team_members, extra_json
  FROM entrants WHERE tournament_id=? ORDER BY event, seed, surname
`);
const statisticsGroups = sqlite.prepare("SELECT id, team_name FROM entry_submissions WHERE tournament_id=?");
const statisticsPlayer = sqlite.prepare("SELECT id, name, furigana, branch, player_no, merged_into FROM players WHERE id=?");

// 統計と修正Excelの共通原票。明細の版照合には元の全列が必要。
function getEntryStatisticsSource(tournamentId, { includeDetails = true, resolvedPlayers = new Map() } = {}) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const rows = (includeDetails ? entrantStmts.listByTournament : statisticsEntries).all(tournamentId);
  const submissions = (includeDetails ? submissionStmts.listByTournament : statisticsGroups).all(tournamentId);
  const subs = new Map(submissions.map(s => [s.id, s.team_name || ""]));
  const { cfg, cfgBy } = entryExportConfig(t);
  const feeRules = _feeResolver(t);
  const checksFor = includeDetails ? entryExportChecks(t, rows, submissions) : null;
  const groupKey = require("./lib/entry-statistics").groupKey;
  const groupKeys = new Map();
  const person = (p, slot) => {
    const id = p.player_id;
    if (id && !resolvedPlayers.has(id)) {
      const row = statisticsPlayer.get(id);
      resolvedPlayers.set(id, row?.merged_into ? statisticsPlayer.get(resolvePlayerId(id)) : row);
    }
    const pl = id && resolvedPlayers.get(id);
    // 承認済みIDを正本にし、改名・ふりがな修正・統合を過去の明細にも反映する。出場所属は当時の記録を残す。
    const valid=pl && !pl.merged_into;
    return {slot,name:valid?pl.name:p.name||"",furigana:valid?(pl.furigana||""):p.furigana||"",team:p.team||"",region:p.region||(valid?pl.branch:"")||"",gender:p.gender||"",category:p.category||"",player_id:valid?pl.id:null,player_no:valid?(pl.player_no||""):""};
  };
  const entries = rows.filter(e=>e.name!=="BYE").map(e=>{
    let ex={};try{ex=JSON.parse(e.extra_json||"{}");}catch(_){}
    const members=entrantMembers(e), rawKind=(Array.isArray(cfg)&&cfg.find(c=>c?.name===e.event)?.type)|| (isTeamEntrant(e)?"team":e.is_doubles?"doubles":"singles"), kind=rawKind==="mixed"?"doubles":rawKind;
    let people;
    if(kind==="team") {
      people=members.map((name,i)=>{const p=Array.isArray(ex.members)?ex.members[i]||{}:{};return person({...p,name,team:p.team||e.team,region:p.region||e.region,category:p.category||e.category,gender:p.gender||e.gender},"member:"+i);});
      if(!people.length)people=[person({name:"",team:e.team},"member:0")];
    }else {
      people=[person(e,"player")];
      if(kind==="doubles")people.push(person({name:e.partner_name,furigana:e.partner_furigana,team:e.partner_team,region:e.partner_region,gender:e.partner_gender,category:e.category,player_id:e.partner_player_id},"partner"));
    }
    const groupName = subs.get(e.submission_id) || e.team || "（申込団体なし）";
    if (!groupKeys.has(groupName)) groupKeys.set(groupName, groupKey(groupName));
    const exportKind = entryExportKind(e, cfgBy[e.event], members);
    // 取消・却下行はExcel側で金額推定と確認の対象外。
    const excluded = ["cancelled", "rejected"].includes(e.status || "");
    const amounts = excluded
      ? { fee: savedEntryFee(e), configuredFee: null, displayFee: null }
      : entryExportAmounts(e, exportKind, members, cfgBy[e.event], feeRules);
    const { fee, configuredFee, displayFee } = amounts;
    return {id:e.id,tournament_id:t.id,event:e.event||"",kind,status:e.status||"confirmed",division:e.division||e.category||"",submission_id:e.submission_id||"",has_submission_team:!!subs.get(e.submission_id),group_id:groupKeys.get(groupName),group_name:groupName,
      applied_at:e.applied_at||"",saved_fee:fee,estimated_fee:fee===null?displayFee:null,
      people,checks:checksFor&&!excluded?checksFor(e,exportKind,fee,configuredFee):[],
      version:includeDetails?crypto.createHash("sha256").update(JSON.stringify({entry:e,people})).digest("hex"):""};
  });
  return {tournament:{id:t.id,name:t.name||"",date:t.date||"",year:Number(String(t.date||"").slice(0,4))||null,closed:!!_entryClosedReason(t)&&(_deskState(t)==="closed"||t.status==="completed")},entries};
}

// 全行の版と対象大会を照合してから同じトランザクションで適用する。古いExcelによる上書きを防ぐ。
// 申込統計の修正を保存する入口。元の申込行と照合してから変更し、画面とExcelで確認できる履歴を残す。
function applyEntryStatisticsCorrections(tournamentId, changes, opts) {
  opts=opts||{};
  if(!Array.isArray(changes)||!changes.length||changes.length>2000)return {error:"修正対象を1〜2000件で指定してください",status:400};
  return sqlite.transaction(()=>{
    const source=getEntryStatisticsSource(tournamentId);if(source.error)return {...source,status:404};
    const current=new Map(source.entries.map(e=>[e.id,e])), patches=new Map(), preview=[], seen=new Set();
    for(const change of changes){
      const e=current.get(String(change.entrant_id||""));
      if(!e || !change.version || change.version!==e.version)return {error:"対象大会が異なるか、申込が更新されています。最新の明細を取得し直してください",status:409};
      const slot=String(change.slot||"player"), p=e.people.find(x=>x.slot===slot), key=e.id+":"+slot;
      if(!p || seen.has(key))return {error:"修正枠が存在しないか、同じ枠が重複しています",status:400};seen.add(key);
      const fields=change.fields||{}, allowed=["name","furigana","team","region","gender","division","player_id","fee"];
      if(Object.keys(fields).some(k=>!allowed.includes(k)))return {error:"修正できない項目が含まれます",status:400};
      if(p.player_id && (fields.name!==undefined || fields.furigana!==undefined) && fields.player_id===undefined)return {error:"紐づけ済み選手の氏名・ふりがなは選手DBで修正してください",status:400};
      const next={...p};for(const k of ["name","furigana","team","region","gender"])if(fields[k]!==undefined)next[k]=String(fields[k]??"").trim().slice(0,200);
      if(!next.name)return {error:"氏名を空欄にはできません",status:400};
      if(fields.gender!==undefined&&!['','male','female','mixed'].includes(next.gender))return {error:"性別の値が正しくありません",status:400};
      if(fields.player_id!==undefined){
        if(!fields.player_id)next.player_id=null;
        else{
          const rawPlayer=stmts.getPlayer.get(String(fields.player_id))||sqlite.prepare("SELECT * FROM players WHERE player_no=?").get(String(fields.player_id));
          const id=rawPlayer&&resolvePlayerId(rawPlayer.id),pl=id&&stmts.getPlayer.get(id);
          if(!pl || ![pl.name,..._parseAliases(pl.name_aliases)].some(n=>_playerNameKey(n)===_playerNameKey(next.name)))return {error:"選手IDと氏名が一致しません。選手候補を確認してください",status:400};
          const validTeams=[pl.team,...affiliationAt(pl.id,source.tournament.date||_todayJST()).map(a=>a.team)];
          if(next.team&&pl.team&&!validTeams.some(team=>normalizeTeam(next.team)===normalizeTeam(team)))return {error:"選手IDと所属が一致しません。移籍や所属を確認してください",status:400};
          next.player_id=pl.id;
        }
      }else if(fields.name!==undefined&&_playerNameKey(next.name)!==_playerNameKey(p.name)||fields.team!==undefined&&normalizeTeam(next.team)!==normalizeTeam(p.team))next.player_id=null;
      const raw=entrantStmts.get.get(e.id), patch=patches.get(e.id)||{before:raw,fields:{}};
      if(slot.startsWith("member:")){
        const i=Number(slot.split(":")[1]),names=patch.fields.team_members||entrantMembers(raw);let ex;try{ex=JSON.parse(patch.fields.extra_json||raw.extra_json||"{}");}catch(_){ex={};}
        if(!Array.isArray(ex.members))ex.members=names.map(name=>({name}));
        names[i]=next.name;ex.members[i]={...(ex.members[i]||{}),...next};delete ex.members[i].slot;
        patch.fields.team_members=names;patch.fields.extra_json=JSON.stringify(ex);
      }else{
        const prefix=slot==="partner"?"partner_":"";
        for(const k of ["name","furigana","team","region","gender","player_id"])if(next[k]!==p[k] || k==="player_id" && (fields.player_id!==undefined || fields.name!==undefined || fields.team!==undefined))patch.fields[prefix+k]=next[k];
        if(fields.name!==undefined){const parsed=parsePersonName(next.name);patch.fields[prefix+"surname"]=parsed.surname;patch.fields[prefix+"given_name"]=parsed.given_name;}
      }
      if(fields.division!==undefined)patch.fields.division=String(fields.division||"").trim().slice(0,100);
      if(fields.fee!==undefined){
        if(slot!=="player"&&slot!=="member:0")return {error:"参加費は申込の先頭枠でだけ修正してください",status:400};
        const fee=fields.fee===null?null:Number(fields.fee);
        if(fee!==null&&(fields.fee===""||!Number.isSafeInteger(fee)||fee<0||fee>10000000))return {error:"参加費は0以上の整数で入力してください",status:400};
        patch.fields.fee=fee;let ex;try{ex=JSON.parse(patch.fields.extra_json||raw.extra_json||"{}");}catch(_){ex={};}
        ex.entry_fee_confirmed=fee!==null;patch.fields.extra_json=JSON.stringify(ex);
      }
      patches.set(e.id,patch);preview.push({entrant_id:e.id,slot,before:{...p,division:e.division,fee:e.saved_fee},after:{...next,division:fields.division??e.division,fee:fields.fee===undefined?e.saved_fee:fields.fee},fields});
    }
    if(opts.preview)return {ok:true,preview:true,count:preview.length,changes,preview_changes:preview};
    const changed=[];
    for(const [id,patch]of patches){
      updateEntrant(id,patch.fields);
      if(Object.hasOwn(patch.fields,"fee")&&patch.fields.fee===null)sqlite.prepare("UPDATE entrants SET fee=NULL WHERE id=?").run(id);
      let after=entrantStmts.get.get(id);
      const pm=_readPlayerMatch(after);
      for(const c of preview.filter(c=>c.entrant_id===id&&!c.slot.startsWith("member:")&&["name","furigana","team","player_id"].some(k=>Object.hasOwn(c.fields,k)))){
        const partner=c.slot==="partner",slot=partner?"p2":"p1",pid=partner?after.partner_player_id:after.player_id;
        pm[slot]={name:partner?after.partner_name:after.name,furigana:partner?after.partner_furigana:after.furigana,status:pid?"linked":"review",player_id:pid||null,reason:"申込統計で修正",candidates:[]};
      }
      if(Object.keys(pm).length)sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(JSON.stringify(pm),id);
      after=entrantStmts.get.get(id);recordAdminEntrantChange(patch.before,after);changed.push(id);
    }
    return {ok:true,count:changed.length,entrant_ids:changed};
  }).immediate();
}

function createEntry(tournamentId, data) {
  // 別接続が検証と保存の間に枠を取らないよう、最初の読取より前に書込ロックを取得する。
  return sqlite.transaction(() => {
    const t = stmts.getTournament.get(tournamentId);
    if (!t) return { error: "大会が見つかりません" };
    // 申込締切チェック(受付フラグ + 締切日時。時刻はJST基準)
    const closed = _entryClosedReason(t);
    if (closed) return { error: closed };

    if (!data.name || !data.name.trim()) return { error: "氏名は必須です" };
    // events は文字列の配列を期待。オブジェクト等が混入しても SQLite バインドエラー(500)に
    // ならないよう文字列へ正規化し、空要素は除去・長さも制限する。
    const events = (Array.isArray(data.events) ? data.events : (data.events != null ? [data.events] : []))
      .map(e => (e && typeof e === "object") ? String(e.name || e.event || "") : String(e == null ? "" : e))
      .map(s => s.trim().slice(0, 100))
      .filter(Boolean);
    if (!events.length) return { error: "出場種目を1つ以上選択してください" };

    // 入力長を安全に制限 (createTeamEntry と同様の DoS/巨大データ対策。氏名は createPlayer 側で検証されるため除く) #QA-2026-05-30
    const _clipEntry = (s, n) => String(s == null ? "" : s).slice(0, n);
    data.team = _clipEntry(data.team, 200);
    data.furigana = _clipEntry(data.furigana, 200);
    data.note = _clipEntry(data.note, 500);

    const schools = _entrySchoolResolver(t);
    const allMiddle = events.every(schools.enabled);
    const link = _prepareEntryPlayerLinks({ ...data, type: "singles" }, t, { ...schools, enabled: () => allMiddle });
    if (link.error) return link;
    data.team = link.entry.team;
    // 氏名だけで既存の別人へ結び付けない。明示ID、または氏名・読みの一意一致のみ。
    const match = matchPersonToPlayers({ name: data.name, furi: data.furigana }, _loadPlayerMatchPool());
    let player = link.entry.player_id ? stmts.getPlayer.get(link.entry.player_id) : null;
    if (!player && !allMiddle && match.status === "matched") {
      const checked = _prepareEntryPlayerLinks({ ...data, player_id: match.player_id, type: "singles" }, t);
      if (!checked.error) player = stmts.getPlayer.get(checked.entry.player_id);
    }
    let isNewPlayer = false;
    // 冪等再送は追加枠を消費しない。取消・却下を復帰させるときだけ再び枠を確保する。
    const existingEntry = sqlite.prepare(
      `SELECT id, status, player_id FROM entrants WHERE tournament_id=? AND event=? AND (player_id=? OR (name=? AND team=?)) LIMIT 1`
    );
    if (!player) {
      const previous = [...new Set(events)].map(ev => existingEntry.get(tournamentId, ev, null, data.name.trim(), data.team));
      // 同一大会・全種目が既存出場の再送である場合だけ、保存済み応答のIDを再利用する。
      // 新しい出場を氏名だけで別人のマスタへ結び付ける処理には使わない。
      if (previous.every(e => e && e.player_id) && new Set(previous.map(e => resolvePlayerId(e.player_id))).size === 1) {
        player = stmts.getPlayer.get(resolvePlayerId(previous[0].player_id));
      }
    }
    const adding = [...new Set(events)].filter(ev => {
      const exists = existingEntry.get(tournamentId, ev, player ? player.id : null,
        player ? player.name : data.name.trim(), player ? player.team || "" : data.team);
      return !exists || exists.status === "rejected" || exists.status === "cancelled";
    }).map(event => ({ event, name: data.name.trim() }));
    const cmsg = _enforceCapacity(t, adding);
    if (cmsg) return { error: cmsg, validation: true, full: true };

    if (!player) {
      try {
        // 氏名エラー等を通常応答へ変換しても、作成途中の選手・所属をコミットしない。
        player = sqlite.transaction(() => createPlayer({
          name: data.name.trim(),
          furigana: data.furigana || "",
          team: data.team || "",
          gender: data.gender || "male",
          category: data.category || "general",
          note: data.note || "",
        }))();
      } catch (e) {
        // createPlayer は不正氏名(長すぎ/項目名/数値のみ等)で throw する。公開申込は500ではなく明確な400で返す #QA-2026-05-30
        return { error: e.message || "氏名が正しくありません" };
      }
      isNewPlayer = true;
    } else {
      // 不足情報を補完（ふりがな等）
      if (data.furigana && !player.furigana) {
        updatePlayer(player.id, { ...player, furigana: data.furigana });
      }
    }

    const now = new Date().toISOString().slice(0, 19).replace("T", " ");
    // 公開申込はいたずらスクリーニング(明らかなjunkは黙って受理扱い=作成しない)。admin直接追加は対象外。
    if (!data.auto_confirm && looksLikeSpamText(`${data.name} ${data.team || ""}`)) {
      return { ok: true, screened: true };
    }
    const status = "confirmed";   // 自動承認(無人運用)。事後の却下は本部が手動で。
    events.forEach(ev => {
      entryStmts.insertOrUpdateEntry.run({
        tournament_id: tournamentId,
        player_id: player.id,
        event: ev,
        seed: 0,
        status,
        applied_at: now,
        entry_note: data.note || "",
      });
      // entrants(申込の唯一の正本)にも記録 → 申込管理一覧・件数に必ず出る (Phase1: 旧経路を entrants へ寄せる/H-1)。
      // 同一(大会・種目・選手)の entrant が既にあれば status のみ更新し重複作成しない(冪等)。
      const exists = existingEntry.get(tournamentId, ev, player.id, player.name, player.team || "");
      if (exists) {
        entrantStmts.setStatus.run(status, exists.id);
      } else {
        // Phase4: 種目名から性別・カテゴリを自動推定する(admin直接追加/Excel取込も既定の male/general に落ちない)。
        // 明示指定(data.gender/category)があればそれを優先。
        const gc = inferGenderCategory(ev, data.gender, data.category);
        createEntrant({
          tournament_id: tournamentId, event: ev,
          name: player.name, team: player.team || "",
          furigana: player.furigana || data.furigana || "",
          gender: gc.gender,
          category: gc.category,
          division: data.division || "",
          fee: parseInt(data.fee) || 0,
          applied_at: now,
          status, player_id: player.id, note: data.note || "",
        });
      }
    });
    return { ok: true, player_id: player.id, player_name: player.name, events, status, new_player: isNewPlayer };
  }).immediate();
}

// ── チーム/個人混在のフォーム送信を受け取って entrants + tournament_players 両方に記録
// formData は entry_form.js の gatherFormData() が出すシェイプ:
//   { tournament_id, team_name, contact_name, contact_tel, contact_email,
//     supervisor, coach, note, submitted_at, total_amount,
//     entries: [
//       { event, type:"singles", fee, name, team },
//       { event, type:"doubles", fee, name1, name2, team },
//       { event, type:"team", fee, team_name, members:[...] },
//       { event, type:"custom", fee, name, team },
//     ] }
// いたずら/spam 申込の無料ヒューリスティック判定 (Turnstile と併用)。
// 誤検知で正規の申込を捨てないよう「明らかなjunkのみ true」で保守的に判定する。
// 将来 AI 分類(Cloudflare Workers AI / 無料LLM)へ差し替え可能なよう単一関数に隔離。
function looksLikeSpamText(s) {
  const str = String(s || "").trim();
  if (!str) return false;
  if (/https?:\/\/|www\.|\.(com|net|org|ru|cn|info|xyz|top|tk)\b/i.test(str)) return true;   // URL
  if (/<[^>]+>|javascript:|onerror\s*=|<script|\{\{|\}\}/i.test(str)) return true;            // markup/script/template
  if (/[\u0000-\u001f\u007f]/.test(str)) return true;                                  // 制御文字
  if ((str.match(/\d/g) || []).length >= 7) return true;                                      // 数字過多(連投ID/電話羅列)
  if (/(.)\1{6,}/.test(str)) return true;                                                     // 同一文字7連以上(aaaaaaa)
  if (/(死ね|殺す|fuck|shit|bitch|asshole|porn|viagra|casino|くたばれ)/i.test(str)) return true; // 暴言/spam語(最小限)
  return false;
}

// 締切判定用の「今日」を JST(日本時間)で返す (#JST締切)。UTC比較だと最大9時間ずれて
// 締切日付近で誤って締切扱い/受付扱いになるため、UTC+9 の日付(YYYY-MM-DD)で比較する。
function _todayJST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 方式A: 種目名から性別・カテゴリを自動推定する (フォームに入力欄を増やさない)。
// 明示値(g/c)があればそれを優先。判定できなければ既定(male/general)。
function inferGenderCategory(eventName, g, c) {
  const n = String(eventName || "");
  let gender = g || "";
  if (!gender) {
    if (/混合|ミックス|mix/i.test(n)) gender = "mixed";
    else if (/女子|女性|女/.test(n)) gender = "female";
    else if (/男子|男性|男/.test(n)) gender = "male";
  }
  let category = c || "";
  if (!category) {
    if (/高校|高等学校/.test(n)) category = "high";
    else if (/中学/.test(n)) category = "middle";
    else if (/小学/.test(n)) category = "elementary";
    else if (/大学/.test(n)) category = "university";
    else if (/シニア|高齢|年代別|ベテラン/.test(n)) category = "senior";
    else if (/ジュニア/.test(n)) category = "junior";
    else if (/カデット|ホープス|カブ|バンビ|ユース/.test(n)) category = "youth";
    else if (/ラージ/.test(n)) category = "large";
  }
  return { gender: gender || "male", category: category || "general" };
}

// ── 有料オプション(P4): 弁当・懇親会など ───────────────────────────
// 主催者の定義を無害化する。key は英数字_のみ(フォームの input 名になるため)。
function sanitizeEntryOptions(raw) {
  if (typeof raw === "string") { try { raw = raw ? JSON.parse(raw) : []; } catch { raw = []; } }
  if (!Array.isArray(raw)) return [];
  const KEY_RE = /^[A-Za-z0-9_]{1,40}$/;
  const seen = new Set();
  return raw.map(o => {
    if (!o || typeof o !== "object") return null;
    const key = String(o.key || "");
    if (!KEY_RE.test(key) || seen.has(key)) return null;
    seen.add(key);
    return {
      key,
      label: String(o.label || key).slice(0, 60),
      price: Math.max(0, Math.min(9999999, parseInt(o.price) || 0)),
      unit: String(o.unit || "個").slice(0, 10),
      max: Math.max(0, Math.min(9999, parseInt(o.max) || 0)),   // 0 = 上限なし
      note: String(o.note || "").slice(0, 200),
    };
  }).filter(Boolean).slice(0, 20);
}
// 大会のオプション定義を返す(空なら [])。
function resolveEntryOptions(tournament) {
  return sanitizeEntryOptions(tournament && tournament.entry_options);
}
// 申込のオプション数量から、確定明細と合計を権威計算する。
// 単価も上限も定義側(サーバ)の値だけを使い、クライアントが送ってきた金額は一切見ない。
// 返り値: { items:[{key,label,qty,price,amount}], total, error }
function priceEntryOptions(tournament, rawQty) {
  const defs = resolveEntryOptions(tournament);
  if (!defs.length) return { items: [], total: 0 };
  const q = (rawQty && typeof rawQty === "object") ? rawQty : {};
  const items = [];
  let total = 0;
  for (const d of defs) {
    const n = Math.max(0, parseInt(q[d.key]) || 0);
    if (!n) continue;
    if (d.max && n > d.max) {
      return { items: [], total: 0, error: `「${d.label}」は${d.max}${d.unit}までです` };
    }
    const amount = d.price * n;
    items.push({ key: d.key, label: d.label, qty: n, unit: d.unit, price: d.price, amount });
    total += amount;
  }
  return { items, total };
}

// ── 受付の制御(P3): 締切日時・定員 ─────────────────────────────────
// JST の「今」を "YYYY-MM-DD HH:MM" で返す(締切の時刻比較用。文字列辞書順=時系列順)。
function _nowJST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}
// 日本時間の締切日の最終分。運営画面の表示モード・旧時刻設定では変えない。
function entryDeadlineAt(t) {
  const d = entryDeadlineLabel(t);
  return d ? d + " 23:59" : "";
}
function entryDeadlineLabel(t) {
  return String(t?.entry_deadline || "").trim();
}

function entryDeadlineExclusiveMs(tournamentId) {
  const date = entryDeadlineLabel(stmts.getTournament.get(tournamentId));
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + "T00:00:00+09:00") + 86_400_000 : null;
}

// 種目ごと・大会全体の受付状況(受付済み枠数・上限・残り)を返す。
// 枠の数え方は「entrant 1件=1枠」(ダブルスは1ペア、団体は1チームで1枠)。
// 却下(rejected)と申込者が取り消したもの(cancelled)は数えない=枠が空く。
// 承認待ち(pending)は枠を押さえる扱いにする
// (自動承認の運用では差は出ないが、手動承認に切り替えたとき二重取りを防ぐため)。
// BYEは entrant を作らない設計(generateBracket が null として扱う)ので除外条件は不要。
const _capCountStmt = () => sqlite.prepare(`
  SELECT event, COUNT(*) c FROM entrants
   WHERE tournament_id = ? AND COALESCE(status,'confirmed') NOT IN ('rejected','cancelled')
   GROUP BY event`);
function getEntryCapacityState(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  let evCfg = [];
  try {
    evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
  } catch (_) { evCfg = []; }
  if (!Array.isArray(evCfg)) evCfg = [];
  const counts = {};
  let total = 0;
  _capCountStmt().all(tournamentId).forEach(r => { counts[r.event] = r.c; total += r.c; });
  const capTotal = Math.max(0, parseInt(t.entry_capacity) || 0);
  const events = evCfg.filter(c => c && c.name).map(c => {
    const name = String(c.name);
    const cap = Math.max(0, parseInt(c.capacity) || 0);
    const used = counts[name] || 0;
    return {
      event: name, used, capacity: cap,
      remaining: cap > 0 ? Math.max(0, cap - used) : null,   // null = 無制限
      full: cap > 0 && used >= cap,
    };
  });
  return {
    events, total_used: total, total_capacity: capTotal,
    total_remaining: capTotal > 0 ? Math.max(0, capTotal - total) : null,
    total_full: capTotal > 0 && total >= capTotal,
    deadline_at: entryDeadlineAt(t),
    deadline_label: entryDeadlineLabel(t),
    closed: !!_entryClosedReason(t),
    closed_reason: _entryClosedReason(t) || "",
  };
}

// 定員の検証。この申込を受けたら上限を超える種目があれば日本語エラー、無ければ null。
// 申込1件に複数種目が入るので、種目ごとに「今回の申込分」を足してから判定する。
// 満員の種目はフォーム側で選べないようにしてあるため、ここに来るのは
// 「フォームを開いたまま時間が経ち、その間に埋まった」場合。何が満員かを明示して知らせる。
function _enforceCapacity(t, entries) {
  const st = getEntryCapacityState(t.id);
  if (!st || st.error) return null;
  const byEvent = {};
  (entries || []).forEach(e => {
    const ev = String((e && e.event) || "").trim();
    if (!ev) return;
    // 記入のない行は申込にならないので数えない(gatherFormData と同じ規則)
    const filled = String(e.name || "").trim() || String(e.name1 || "").trim() || String(e.name2 || "").trim()
      || String(e.team_name || "").trim() || (Array.isArray(e.members) && e.members.some(m => String(m).trim()));
    if (!filled) return;
    byEvent[ev] = (byEvent[ev] || 0) + 1;
  });
  const adding = Object.values(byEvent).reduce((s, n) => s + n, 0);
  if (!adding) return null;
  for (const ev of Object.keys(byEvent)) {
    const row = st.events.find(x => x.event === ev);
    if (!row || !row.capacity) continue;
    if (row.used + byEvent[ev] > row.capacity) {
      const left = Math.max(0, row.capacity - row.used);
      return left === 0
        ? `「${ev}」は定員（${row.capacity}）に達したため受け付けられません`
        : `「${ev}」は残り${left}枠です（${byEvent[ev]}件の申込は受け付けられません）`;
    }
  }
  if (st.total_capacity && st.total_used + adding > st.total_capacity) {
    const left = Math.max(0, st.total_capacity - st.total_used);
    return left === 0
      ? `この大会は定員（${st.total_capacity}）に達したため受け付けられません`
      : `この大会は残り${left}枠です（${adding}件の申込は受け付けられません）`;
  }
  return null;
}

function _teamStorageLimit(event, ...lists) {
  return lists.some(rows => Array.isArray(rows) && rows.filter(m => String(m?.name || (typeof m === "string" ? m : "")).trim()).length > 30)
    ? `${event}: 団体メンバーは30人までです。入力を確認してください。` : "";
}

// 要項の人数・種目数の決まりを検証する。満たさなければ日本語エラー、満たせば null。
//  ・団体戦の最少人数: 要項は「1チーム4人以上」「3〜4人」「6〜8人」のように幅がある。
//    event_config[].per_team が入力欄の数(=最大)、per_team_min が成立に必要な最少人数。
//  ・1人あたりの種目数上限: 「一人最大3種目にエントリーできます」(タンチョウオープン等)。
//    同一申込の中で氏名が一致する選手を数える(ダブルスは2人ともそれぞれ1種目と数える)。
function _enforceEntryLimits(t, entries) {
  let evCfg = [];
  try { evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); }
  catch (_) { evCfg = []; }
  const cfgOf = {};
  (Array.isArray(evCfg) ? evCfg : []).forEach(c => { if (c && c.name) cfgOf[String(c.name)] = c; });

  const perPerson = {};   // 正規化氏名 → 出場した種目数
  const countPerson = (nm) => {
    const k = normalizeName(String(nm || ""));
    if (!k) return;
    perPerson[k] = (perPerson[k] || 0) + 1;
  };

  for (const ent of (entries || [])) {
    const evName = String(ent.event || "").trim();
    if (!evName) continue;
    const type = ent.type || "singles";
    const cfg = cfgOf[evName] || {};
    if (cfg.kushiro && (type !== "team" || !String(ent.team_name || "").trim())) {
      return evName+"のチーム名を入力してください";
    }
    if (type === "team") {
      const members = Array.isArray(ent.members) ? ent.members.filter(m => String(m || "").trim()) : [];
      const filled = String(ent.team_name || "").trim() || members.length;
      if (!filled) continue;
      const min = Math.max(0, parseInt(cfg.per_team_min) || 0);
      if (min && members.length < min) {
        return `${evName}: メンバーは${min}人以上必要です（現在${members.length}人）`;
      }
      const max = Math.max(0, parseInt(cfg.per_team) || 0);
      if (max && members.length > max) {
        return `${evName}: メンバーは${max}人までです（現在${members.length}人）`;
      }
      members.forEach(countPerson);
    } else if (type === "doubles" || type === "mixed") {
      const n1 = String(ent.name1 || "").trim(), n2 = String(ent.name2 || "").trim();
      if (!n1 && !n2) continue;
      if (n1) countPerson(n1);
      if (n2) countPerson(n2);
    } else {
      const nm = String(ent.name || "").trim();
      if (!nm) continue;
      countPerson(nm);
    }
  }

  const maxEvents = Math.max(0, parseInt(t.entry_max_events) || 0);
  if (maxEvents) {
    for (const k of Object.keys(perPerson)) {
      if (perPerson[k] > maxEvents) {
        return `1人が申し込めるのは${maxEvents}種目までです（${perPerson[k]}種目の申込があります）`;
      }
    }
  }
  return null;
}

// 受付が閉じている理由(日本語)。開いていれば null。
function _entryClosedReason(t) {
  if (!t) return "大会が見つかりません";
  if (["cancelled", "completed"].includes(t.status)) return "この大会の申込は終了しました";
  if (!t.entries_open) return "現在この大会は申込を受け付けていません";
  const limit = entryDeadlineAt(t);
  if (limit && _nowJST() > limit) {
    return `申込締切（${entryDeadlineLabel(t)}）を過ぎています`;
  }
  // 締切の設定漏れや受付の閉じ忘れがあっても、開催済み大会は公開受付しない。
  if (/^\d{4}-\d{2}-\d{2}$/.test(t.date || "") && t.date < _nowJST().slice(0, 10)) {
    return "この大会は開催日を過ぎたため、申込は終了しました";
  }
  return null;
}

// 自由項目の表示条件を評価する。when 未設定=常に表示。equals 指定=その値のとき表示、
// 未指定=参照先が入力/チェックされていれば表示。参照先の可視状態は再帰評価しない(1段のみ)——
// 非表示の参照先は値が空なので条件不成立=自分も非表示、で自然に閉じる。
function _customVisible(c, getVal) {
  if (!c || !c.when) return true;
  const v = getVal(c.when.key);
  if (c.when.equals != null) return String(v == null ? "" : v) === String(c.when.equals);
  return !(v == null || v === "" || v === false);
}
// 自由項目の値の書式検証(入力があるときのみ。必須の空チェックは呼び出し側)。
// エラーなら日本語文字列、OKなら null。
function _customValueError(c, v) {
  if (v == null || v === "" || v === false) return null;
  const label = c.label || c.key;
  if (c.type === "select") {
    const opts = Array.isArray(c.options) ? c.options : [];
    if (opts.length && !opts.includes(String(v))) return `「${label}」の選択肢が正しくありません`;
  }
  if (c.type === "text") {
    const s = String(v);
    if (c.maxlen && s.length > c.maxlen) return `「${label}」は${c.maxlen}文字以内で入力してください`;
    if (c.input === "number" && !/^[0-9]+$/.test(s)) return `「${label}」は数字で入力してください`;
    if (c.input === "tel" && !/^[0-9+\-() ]+$/.test(s)) return `「${label}」は電話番号の形式で入力してください`;
  }
  return null;
}

// 申込の必須項目をサーバ側で検証する(field_config 準拠)。満たさなければ日本語エラー文字列、
// 満たせば null を返す。記入済みの種目行のみ検証し、空行(未申込)は弾かない。
function _enforceRequiredFields(t, formData, entries) {
  const fc = resolveFieldConfig(t);
  const F = fc.fields || {};
  const miss = (v) => !(v != null && String(v).trim());
  // 種目の設定(category・名前)。学年を学生の種目だけに限るために使う。
  let _evCfgList = [];
  try {
    _evCfgList = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
  } catch (_) { _evCfgList = []; }
  const _evOf = {};
  (Array.isArray(_evCfgList) ? _evCfgList : []).forEach(c => { if (c && c.name) _evOf[String(c.name)] = c; });
  // 学生対象の種目か(フォーム側 isStudentEvent と同じ規則)。
  const _isStudentEvent = (evName) => {
    const ev = _evOf[evName] || { name: evName };
    const c = String(ev.category || "");
    if (["elementary", "middle", "high", "junior", "youth", "student"].indexOf(c) >= 0) return true;
    if (["general", "senior", "large"].indexOf(c) >= 0) return false;
    return /小学|中学|高校|中高|高中|ジュニア|カデット|ホープス|カブ|バンビ|学生/.test(String(ev.name || evName));
  };
  const stFor = (evName, key) => {
    const ov = fc.event_overrides && fc.event_overrides[evName];
    if (ov && ov[key]) return ov[key];
    const base = F[key] || "hidden";
    // 学年の扱い(フォーム側 gradeStateFor と同じ規則):
    //  シニア/ラージの年代別は出さない / 学生の種目は設定どおり /
    //  一般の種目は任意(一般の部に学生が出場する場合に記入してもらうため必須にはしない)
    if (key === "grade" && base !== "hidden") {
      const ev = _evOf[evName] || { name: evName };
      const c = String(ev.category || "");
      if (c === "senior" || c === "large") return "hidden";
      // 2026-12-02 オーナー承認: 学年は「学年別の種目」だけ必須。ふつうの種目では聞かない
      // (年齢別の種目は age_check の生年月日・年齢が別に必須)。大会の学年スイッチがオフなら全種目で聞かない。
      return _isStudentEvent(evName) ? "required" : "hidden";
    }
    // 所属は団体戦ではない種目(個人戦・ダブルス・混合)で必須。団体戦のメンバー欄では聞かないので
    // 判定に来ない。大会設定で「聞かない」にしている場合(hidden)と、種目ごとの上書きはそのまま尊重する。
    if (key === "player_team" && base !== "hidden") return "required";
    return base;
  };
  // 連絡先は常に必須(責任者名・電話・メール)
  if (miss(formData.contact_name)) return "申込者名を入力してください";
  if (miss(formData.contact_tel)) return "連絡先(電話番号)を入力してください";
  if (miss(formData.contact_email)) return "メールアドレスを入力してください";
  if (F.team_name === "required" && miss(formData.team_name)) return "団体名を入力してください";
  if (F.supervisor === "required" && miss(formData.supervisor)) return "引率顧問を入力してください";
  if (F.advisor === "required" && miss(formData.advisor)) return "顧問を入力してください";
  if (F.coach === "required" && miss(formData.coach)) return "コーチを入力してください";
  if (F.note === "required" && miss(formData.note)) return "通信欄を入力してください";
  // 申込単位の自由項目: 表示条件を評価し、非表示の値は捨てる(クライアント改造で送り込まれた値を
  // 記録しない)。表示中のものだけ 必須チェック → 書式チェック(文字数上限・数字のみ・選択肢の実在)。
  const subGetVal = (k) => formData.extra && formData.extra[k];
  for (const c of (fc.custom || [])) {
    if (!c || c.scope === "player") continue;
    if (!_customVisible(c, subGetVal)) {
      if (formData.extra && (c.key in formData.extra)) delete formData.extra[c.key];
      continue;
    }
    const a = subGetVal(c.key);
    if (c.required && (a == null || a === "" || a === false)) return `「${c.label || c.key}」を入力してください`;
    const em = _customValueError(c, a); if (em) return em;
  }
  const playerCustoms = (fc.custom || []).filter(c => c && c.scope === "player");
  // 選手スロット1つ分の必須検証(ふりがな/学年/選手 custom)。extra は当該選手の申告 object。
  const checkSlot = (evName, extra, slotOpts) => {
    const ex = (extra && typeof extra === "object") ? extra : {};
    const person = !(slotOpts && slotOpts.team);   // 団体メンバーには支部・出場経験・姓名の分割を聞かない
    if (person && stFor(evName, "name_split") !== "hidden" && slotOpts && slotOpts.name != null
      && !/\s/.test(normalizeName(slotOpts.name))) return `${evName}: 氏名は姓と名の両方を入力してください`;
    if (stFor(evName, "furigana") === "required" && miss(ex.furigana)) return `${evName}: ふりがなを入力してください`;
    if (person && stFor(evName, "name_split") !== "hidden" && stFor(evName, "furigana") === "required"
      && !/\s/.test(normalizeName(ex.furigana))) return `${evName}: ふりがなは「せい」と「めい」の両方を入力してください`;
    if (stFor(evName, "grade") === "required" && miss(ex.grade)) return `${evName}: 学年を入力してください`;
    if (person && stFor(evName, "player_region") === "required" && miss(ex.player_region)) return `${evName}: 支部を選んでください`;
    if (person && stFor(evName, "first_time") === "required" && miss(ex.first_time)) return `${evName}: 初めて出場するかどうかを選んでください`;
    // 全道大会に出場する意思(選手ごと)。「あり」「なし」だけを受け付ける
    if (person && ex.zendo_intent != null && ex.zendo_intent !== "" && !["あり", "なし"].includes(String(ex.zendo_intent))) return `${evName}: 全道大会に出場する意思は「あり」か「なし」を選んでください`;
    if (person && stFor(evName, "zendo_intent") === "required" && miss(ex.zendo_intent)) return `${evName}: 全道大会に出場する意思を選んでください`;
    // 選手ごとの自由項目。表示条件の参照先は「同じ選手の回答」→無ければ「申込単位の回答」の順で解決
    // (申込単位の「宿泊が必要」チェック→選手ごとの「宿泊日数」のような組合せを許すため)。
    const getVal = (k) => {
      const pv = ex.answers && ex.answers[k];
      if (pv != null && pv !== "" && pv !== false) return pv;
      return subGetVal(k);
    };
    for (const c of playerCustoms) {
      if (!_customVisible(c, getVal)) {
        if (ex.answers && (c.key in ex.answers)) delete ex.answers[c.key];
        continue;
      }
      const a = ex.answers && ex.answers[c.key];
      if (c.required && (a == null || a === "" || a === false)) return `${evName}: 「${c.label || c.key}」を入力してください`;
      const em = _customValueError(c, a); if (em) return `${evName}: ${em}`;
    }
    return null;
  };
  for (const ent of entries) {
    const evName = String(ent.event || "").trim(); if (!evName) continue;
    const type = ent.type || "singles";
    const ex = (ent.extra_json && typeof ent.extra_json === "object") ? ent.extra_json : {};
    if (type === "team") {
      const filled = String(ent.team_name || "").trim() ||
        (Array.isArray(ent.members) && ent.members.some(m => String(m).trim()));
      if (!filled) continue;
      // メンバーごとの項目を表示している種目でだけ、記入済みメンバーの必須を検証する。
      // 項目を出していない種目(既定)では members_detail が来ないので従来どおり素通し。
      const md = Array.isArray(ent.members_detail) ? ent.members_detail : [];
      for (let i = 0; i < md.length; i++) {
        const m = md[i];
        if (!m || !String(m.name || "").trim()) continue;
        const msg = checkSlot(evName, { furigana: m.furigana, grade: m.grade, answers: m.answers }, { team: true });
        if (msg) return msg.replace(evName + ":", `${evName}: メンバー${i + 1}`);
      }
    } else if (type === "doubles" || type === "mixed") {
      const n1 = String(ent.name1 || "").trim(), n2 = String(ent.name2 || "").trim();
      if (!n1 && !n2) continue;
      const players = Array.isArray(ex.players) ? ex.players : [];
      // 記入済みスロットのみ所属・ふりがな等を必須にする(片名のみの未完成ペアで誤エラーを出さない / W3)。
      // ふりがなはペアでは ent.furigana1/2 に載る(players[i] には無い)ため、明示的に合流させる。
      // 合流しないと「ふりがな必須のダブルス種目は記入済みでも常にエラー」になる(2026-07-27修正)。
      if (n1) {
        if (stFor(evName, "player_team") === "required" && miss(ent.team1)) return `${evName}: 選手1の所属を入力してください`;
        const m = checkSlot(evName, { furigana: ent.furigana1, ...(players[0] || {}) }, { name: n1 });
        if (m) return m.replace(evName + ":", evName + ": 選手1");
      }
      if (n2) {
        if (stFor(evName, "player_team") === "required" && miss(ent.team2)) return `${evName}: 選手2の所属を入力してください`;
        const m = checkSlot(evName, { furigana: ent.furigana2, ...(players[1] || {}) }, { name: n2 });
        if (m) return m.replace(evName + ":", evName + ": 選手2");
      }
    } else {
      const name = String(ent.name || "").trim();
      if (!name) continue;
      if (stFor(evName, "player_team") === "required" && miss(ent.team)) return `${evName}: 所属を入力してください`;
      // singles は furigana を entrant 直列(ent.furigana)+ 学年/custom を extra_json で持つ。
      const m = checkSlot(evName, { furigana: ent.furigana, grade: ex.grade, answers: ex.answers,
        player_region: ex.player_region, first_time: ex.first_time, zendo_intent: ex.zendo_intent }, { name });
      if (m) return m;
    }
  }
  return null;
}

// 種目・区分・人数から参加料を求める規則。申込の受付・後日の修正・料金改定の一括適用で
// 同じ規則を使うために1か所にまとめてある(計算が2か所にあると、修正時だけ金額がずれる)。
function _feeResolver(t) {
  // クライアント供給の fee は信用しない(mailer/reports と同じ方針)。未設定種目は申込側 fee をフォールバック。
  let evCfg = [];
  try {
    evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
  } catch (_) { evCfg = []; }
  const feeMap = {};
  (Array.isArray(evCfg) ? evCfg : []).forEach(c => {
    if (c && c.name) feeMap[String(c.name)] = {
      fee: parseInt(c.fee) || 0,
      fee_student: (c.fee_student != null && c.fee_student !== "" && !isNaN(parseInt(c.fee_student)))
        ? (parseInt(c.fee_student) || 0) : null,
      // 大会が定義した参加区分(自己申告)。区分ごとに料金 fee_override を持てる。
      categories: Array.isArray(c.entry_categories) && c.entry_categories.length ? c.entry_categories : null,
      // 料金の単位。"person"=1人あたり(人数を掛ける) / 既定は1申込あたり。
      // 実例: まりもオープンの団体戦は「1人1,000円」(4人チームなら4,000円)、
      // 中学選抜やくしろリーグの団体戦は「1チーム2,000円」。要項によって単位が違う。
      fee_unit: c.fee_unit === "person" ? "person" : "entry",
    };
  });
  // 1申込が何人分の請求になるか。fee_unit="person" のときだけ効く。
  // 団体は記入されたメンバーの人数、ダブルス/混合は2、シングルスは1。
  const feeQtyOf = (ent, type) => {
    if (type === "team") {
      const ms = Array.isArray(ent.members) ? ent.members.filter(m => String(m || "").trim()) : [];
      return Math.max(1, ms.length);
    }
    // ダブルス/混合は記入された人数(ペア希望=片方だけなら1)。通常は2
    if (type === "doubles" || type === "mixed") return Math.max(1, [ent.name1, ent.name2].filter(n => String(n || "").trim()).length);
    return 1;
  };
  const resolveFee = (evName, division, fallback, qty) => {
    const cfg = feeMap[evName];
    if (!cfg) return parseInt(fallback) || 0;
    const mul = (u) => cfg.fee_unit === "person" ? u * Math.max(1, parseInt(qty) || 1) : u;
    if (cfg.categories) {
      const cat0 = cfg.categories.find(x => x && String(x.value || x.label) === String(division));
      if (cat0 && cat0.fee_override != null && cat0.fee_override !== "") return mul(parseInt(cat0.fee_override) || 0);
      return mul(cfg.fee);
    }
    // 中高生料金(fee_student)は「一般以外の区分」に適用する
    const isStudent = division && division !== "general";
    return mul((isStudent && cfg.fee_student != null) ? cfg.fee_student : cfg.fee);
  };
  return { resolveFee, feeQtyOf, hasEvent: (n) => !!feeMap[String(n)] };
}

// 応答には入力の位置と一致理由だけを使い、先に登録した側の情報は返さない。
function _alreadyEnteredConflicts(tournamentId, entries) {
  const rows = sqlite.prepare(`SELECT event, name, partner_name, team, is_doubles, team_members, note FROM entrants
    WHERE tournament_id=? AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected')`).all(tournamentId);
  const taken = new Set();
  const seen = new Map();
  const conflicts = new Map();
  const key = (event, name, team = false) => JSON.stringify([event, team, team ? _teamKey(name) : _playerNameKey(name)]);
  for (const e of rows) {
    const members = entrantMembers(e);
    if (members.length || e.team_members) taken.add(key(e.event, e.team || e.name, true));
    const names = members.length ? members : [e.name, e.is_doubles ? e.partner_name : ""];
    for (const name of names) if (name) taken.add(key(e.event, name));
  }
  const mark = (hit, reason) => {
    hit[reason] = true;
    conflicts.set(hit.row + ":" + hit.slot, hit);
  };
  entries.forEach((ent, row) => {
    if (!ent) return;
    const event = String(ent.event || "").trim();
    if (!event) return;
    const kind = ent.type || "singles";
    const names = kind === "team" ? (Array.isArray(ent.members) ? ent.members.slice(0, 30) : [])
      : (kind === "doubles" || kind === "mixed") ? [ent.name1, ent.name2] : [ent.name];
    const check = (name, slot) => {
      name = String(name || "").trim();
      if (!name) return;
      const id = key(event, name, slot === -1);
      const hit = { row, slot, label: event + " " + name };
      if (taken.has(id)) mark(hit, "registered");
      if (seen.has(id)) {
        mark(seen.get(id), "repeated");
        mark(hit, "repeated");
      }
      else seen.set(id, hit);
    };
    names.forEach(check);
    if (kind === "team") check(ent.team_name, -1);
  });
  return [...conflicts.values()].sort((a, b) => a.row - b.row || a.slot - b.slot);
}

// 団体名の比較用の形(全角半角・空白・大文字小文字のゆれを吸収)
function _teamKey(s) { return String(s == null ? "" : s).normalize("NFKC").toLowerCase().replace(/[\s\u3000]+/g, ""); }

// 同じ団体名・同じ申込者名で、まだ有効な申込(取り消し・却下だけになっていないもの)があるか。
// 同名の別団体・同じ団体の別の申込者は対象外。有効な申込があればその申込を返す(呼び出し側は中身を外へ出さない)。
function findSameApplicantSubmission(tournamentId, teamName, contactName) {
  const tk = _teamKey(teamName);
  const ck = _foldNameVariants(_normName(contactName));
  if (!tk || ck.length < 2) return null;
  const subs = sqlite.prepare("SELECT id, team_name, contact_name FROM entry_submissions WHERE tournament_id=?").all(tournamentId);
  const live = sqlite.prepare("SELECT 1 FROM entrants WHERE submission_id=? AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected') LIMIT 1");
  for (const s of subs) {
    if (_teamKey(s.team_name) !== tk) continue;
    if (_foldNameVariants(_normName(s.contact_name)) !== ck) continue;
    if (live.get(s.id)) return s;
  }
  return null;
}

// 申込番号の平文は復元できない。同じ申込へ戻れる番号を追加し、メールの宛先は登録値を使う。
function issueApplicantRecoveryNumbers(tournamentId, teamName, email) {
  const teamKey = _teamKey(teamName);
  return sqlite.transaction(() => {
    const tournament = sqlite.prepare("SELECT id,name FROM tournaments WHERE id=?").get(tournamentId);
    if (!tournament) return [];
    const matches = sqlite.prepare(`SELECT id, team_name, contact_email, created_at FROM entry_submissions
      WHERE tournament_id=? AND lower(trim(contact_email))=? AND token_hash<>''
      ORDER BY created_at DESC, id`).all(tournamentId, email);
    const deliveries = new Map();
    for (const row of matches) {
      if (_teamKey(row.team_name) !== teamKey) continue;
      const to = row.contact_email.trim();
      if (!deliveries.has(to)) deliveries.set(to, { to, tournament, numbers: [] });
      let token, hash;
      do {
        token = _genApplicantToken();
        hash = _hashToken(token);
      } while (submissionStmts.getByTokenHash.get(hash) || !submissionStmts.addToken.run(hash, row.id).changes);
      deliveries.get(to).numbers.push({ token, created_at: row.created_at });
    }
    return [...deliveries.values()];
  }).immediate();
}

function revokeApplicantRecoveryNumbers(numbers) {
  const remove = sqlite.prepare("DELETE FROM submission_tokens WHERE token_hash=?");
  sqlite.transaction(() => {
    for (const { token } of numbers) remove.run(_hashToken(token));
  })();
}

// 同じ大会・同じ種目に、この名前の選手が既に申込まれているか(取り消し・却下は除く)。
// 申込フォームの入力中の警告用。返すのは有無だけ(団体名・人数・申込番号は出さない)。
// excludeSubmissionId: 自分の申込を直している最中は、その申込の出場を数えない。
function isNameEnteredInEvent(tournamentId, event, name, excludeSubmissionId) {
  const k = _foldNameVariants(_normName(name));
  if (k.length < 2) return false;
  const rows = sqlite.prepare(`SELECT name, partner_name, is_doubles, team_members, note, submission_id FROM entrants
    WHERE tournament_id=? AND event=? AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected')`).all(tournamentId, String(event || ""));
  for (const e of rows) {
    if (excludeSubmissionId && e.submission_id === excludeSubmissionId) continue;
    const mem = entrantMembers(e);
    const names = (mem && mem.length) ? mem : [e.name, e.is_doubles ? e.partner_name : ""];
    if (names.some(n => _foldNameVariants(_normName(n)) === k)) return true;
  }
  return false;
}

// 公開フォームからの新規申込。出場者・定員・料金と受付状態を確かめ、申込原本と出場枠を保存する。
function createTeamEntry(tournamentId, formData, opId, opts) {
  opts = opts || {};
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return { error: "大会が見つかりません" };

  // 真のDB冪等(Phase4残): 同一 op_id の申込原本が既にあれば「処理済み」を返す。
  // HTTPの op_id キャッシュ(メモリ)が再起動で消えた後の再送でも、entrant二重作成や
  // 「空成功(entry_count:0)」の混乱を避ける(平文トークンは保持しないので返さない)。
  // into_submission: 申込後の修正画面から、既存の申込へ種目を追加する経路(新しい申込番号は出さない)。
  const intoSub = opts.into_submission ? submissionStmts.getById.get(String(opts.into_submission)) : null;
  if (opts.into_submission && (!intoSub || intoSub.tournament_id !== tournamentId)) return { error: "申込が見つかりません" };
  opId = intoSub ? "" : String(opId || formData.op_id || "").trim();
  if (opts.receipt) {
    if (!opId || !/^[a-f0-9]{64}$/.test(opts.receipt.key || "") || !/^[a-f0-9]{64}$/.test(opts.receipt.digest || "")) {
      return { error: "受付結果の確認情報が正しくありません。", validation: true };
    }
    const accepted = getPublicEntryReceipt(tournamentId, opId, opts.receipt.key, opts.receipt.digest);
    if (accepted) return accepted;
  }
  if (opId) {
    const prev = submissionStmts.getByOpId.get(tournamentId, opId);
    if (prev) {
      let n = 0; try { n = (JSON.parse(prev.entrant_ids || "[]") || []).length; } catch (_) {}
      return {
        ok: true, replayed: true, already_registered: true,
        entry_count: 0, registered_count: n,
        total_amount: prev.total_amount || 0,
        entrant_ids: [], submission_id: prev.id, applicant_token: "",
        contact: { name: prev.contact_name || "", email: prev.contact_email || "", tel: prev.contact_tel || "" },
      };
    }
  }

  // 申込受付チェック(受付フラグ + 締切日時。時刻はJST基準)
  if (!opts.allow_closed) {
    const closed = _entryClosedReason(t);
    if (closed) return { error: closed };
  }

  const entries = Array.isArray(formData.entries) ? formData.entries : [];
  if (!entries.length) return { error: "出場種目を1つ以上選択してください" };
  if (entries.length > 100) return { error: "1回の申込は100件までです" };
  const strict = opts.enforce || opts.explicit_additions || !!opts.receipt;
  if (opts.enforce) {
    // 公開申込では空欄行も黙って読み飛ばさず、保存時の文字数上限で全行を検査する。
    const entryText = (value, limit = 200) => String(value || "").slice(0, limit).trim();
    const emptyRows = [];
    entries.forEach((ent, row) => {
      if (!ent || !entryText(ent.event, 100)) { emptyRows.push(row + 1); return; }
      const type = ent.type || "singles";
      const filled = type === "team"
        ? entryText(ent.team_name || formData.team_name) ||
          (Array.isArray(ent.members) && ent.members.some(member => entryText(member)))
        : (type === "doubles" || type === "mixed")
          ? entryText(ent.name1) || entryText(ent.name2)
          : entryText(ent.name);
      if (!filled) emptyRows.push(row + 1);
    });
    if (emptyRows.length) {
      return { error: `申込の${emptyRows.map(row => `${row}行目`).join("、")}に種目または出場者・団体の記入がありません。入力内容を確認・修正してから、もう一度送信してください。`,
        validation: true };
    }
    const lmsg = _enforceEntryLimits(t, entries);
    if (lmsg) return { error: lmsg, validation: true };
  }
  if (strict) {
    for (const ent of entries) {
      if (ent?.type !== "team") continue;
      const error = _teamStorageLimit(ent.event, ent.members, ent.members_detail, ent.extra_json?.members);
      if (error) return { error, validation: true };
    }
  }
  // 一部の行だけを捨てて受付成功にしない。重複確認も含め、保存前に全行を検査する。
  const screenedRows = [];
  entries.forEach((ent, row) => {
    if (!String(ent.event || "").trim()) return;
    // 年号などの数字が別々の氏名・所属に含まれても、一つの長い数字列と見なさない。
    const fields = [ent.name, ent.name1, ent.name2, ent.team, ent.team1, ent.team2, ent.team_name,
      ...(Array.isArray(ent.members) ? ent.members : [])];
    if (fields.some(looksLikeSpamText)) screenedRows.push(row + 1);
  });
  if (screenedRows.length) {
    return { error: `申込の${screenedRows.map(row => `${row}行目`).join("、")}に使用できない文字列が含まれています。入力内容を確認・修正してから、もう一度送信してください。`,
      validation: true };
  }
  let duplicatesConfirmed = false;
  if (!intoSub) {
    const applicant = !!(opts.reject_same_applicant &&
      findSameApplicantSubmission(tournamentId, formData.team_name, formData.contact_name));
    const hits = opts.reject_registered ? _alreadyEnteredConflicts(tournamentId, entries) : [];
    if (applicant || hits.length) {
      const review = { applicant, fields: hits.map(({ row, slot, registered, repeated }) => ({
        row, slot, registered: !!registered, repeated: !!repeated,
      })) };
      duplicatesConfirmed = !opts.review_only && opts.confirm_duplicates?.(review) === true;
      if (!duplicatesConfirmed) {
        return {
          error: applicant ? "この団体・申込者の申込は既にあります。内容の変更・追加は、控えメールの申込番号から行ってください。"
            : "次の選手は、同じ種目で重複している可能性があります。\n" + [...new Set(hits.map(hit =>
              hit.label + (hit.repeated ? "（同じ申込の中で重複）" : "（すでに申込があります）")))].slice(0, 10).join("\n")
              + "\n申込内容の修正・追加は、控えメールの申込番号から行ってください。",
          validation: true, duplicate_applicant: applicant, already_entered: hits.length > 0, duplicate_review: review,
        };
      }
    }
  }
  if (opts.review_only) return { review_ok: true };

  const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
  // 各文字列フィールドを安全な長さに切り詰め (200字)
  for (const ent of entries) {
    if (ent.event) ent.event = clip(ent.event, 100);
    if (ent.name) ent.name = clip(ent.name, 200);
    if (ent.name1) ent.name1 = clip(ent.name1, 200);
    if (ent.name2) ent.name2 = clip(ent.name2, 200);
    if (ent.team) ent.team = clip(ent.team, 200);
    if (ent.team1) ent.team1 = clip(ent.team1, 200);
    if (ent.team2) ent.team2 = clip(ent.team2, 200);
    if (ent.team_name) ent.team_name = clip(ent.team_name, 200);
    if (Array.isArray(ent.members)) {
      ent.members = (strict ? ent.members.filter(m => String(m || "").trim()) : ent.members.slice(0, 30))
        .map(m => clip(m, 200));
    }
  }
  // 連絡先・備考も制限
  formData.team_name = clip(formData.team_name, 200);
  formData.contact_name = clip(formData.contact_name, 100);
  formData.contact_email = clip(formData.contact_email, 200);
  formData.contact_tel = clip(formData.contact_tel, 50);
  formData.note = clip(formData.note, 2000);
  // 自由回答/申告(extra_json / extra)の文字列値も他フィールドと対称に長さ制限(巨大投入抑止 / W2)。
  const clipExtra = (obj, depth) => {
    if (!obj || typeof obj !== "object" || depth > 3) return;
    for (const k of Object.keys(obj)) {
      if (typeof obj[k] === "string") obj[k] = clip(obj[k], 300);
      else if (obj[k] && typeof obj[k] === "object") clipExtra(obj[k], depth + 1);
    }
  };
  if (formData.extra && typeof formData.extra === "object") clipExtra(formData.extra, 0);
  for (const _e of entries) { if (_e && _e.extra_json && typeof _e.extra_json === "object") clipExtra(_e.extra_json, 0); }

  // 全行の明示IDを保存前に検証し、不一致なら申込原本も一部の出場も作らない。
  const schools = _entrySchoolResolver(t);
  const inferredPlayerLinks = [];
  let playerPool;
  const matchContext = _entryNameMatchContext(t);
  const exactMatch = person => {
    const key = _playerNameKey(person.name), reading = _normFuri(person.furigana);
    if (!key || !reading || !normalizeTeam(person.team)) return null;
    playerPool ??= _loadPlayerMatchPool();
    const exact = (playerPool.byKey.get(key) || []).filter(p => p._furi === reading);
    if (exact.length !== 1 || !_sameEntryName(exact[0].name, person.name) ||
        !matchContext.sameTeam(exact[0], person.team)) return null;
    return exact[0].id;
  };
  for (let i = 0; i < entries.length; i++) {
    const linked = _prepareEntryPlayerLinks(entries[i], t, schools, true, exactMatch);
    if (linked.error) return linked;
    entries[i] = linked.entry;
    inferredPlayerLinks[i] = linked.inferred;
  }

  // ── サーバ側 必須項目検証(クライアントを信用しない / opts.enforce のときのみ) ──
  // 公開フォーム経路(server.js の submit-team-entry)だけが enforce:true を渡す。admin/GAS/import/
  // テスト等の内部・信頼済み経路は検証しない(部分データを正当に投入するため)。
  // 不完全なら validation:true 付き error を返し、呼び出し側は GAS/シートへも中継しない(F1)。
  // 有料オプション(弁当等)の権威計算。単価・上限は大会の定義だけを使い、クライアントが
  // 送ってきた金額は見ない。数量が上限を超えていれば申込を受け付けない。
  const optionPricing = priceEntryOptions(t, formData.options);
  if (optionPricing.error) return { error: optionPricing.error, validation: true };

  if (opts.enforce) {
    const cmsg = _enforceCapacity(t, entries);
    if (cmsg) return { error: cmsg, validation: true, full: true };
    const vmsg = _enforceRequiredFields(t, formData, entries);
    if (vmsg) return { error: vmsg, validation: true };
    const amsg = _enforceAgeEligibility(t, formData, entries);
    if (amsg) return { error: amsg, validation: true };
  }

  const submittedAt = (formData.submitted_at
    ? new Date(formData.submitted_at)
    : new Date()).toISOString().slice(0, 19).replace("T", " ");

  // 自動承認。スクリーニングは保存前に全体を拒否し、受付後の却下は本部が手動上書きする。
  const status = "confirmed";
  const spamSkipped = 0;
  let dupSkipped = 0;
  const noteBase = String(formData.note || "").trim();
  // Phase4: 連絡先(PII)は note に埋め込まず、entrant の構造化列 + 申込原本に保存する。
  const contact = {
    name: formData.contact_name || "",
    email: formData.contact_email || "",
    tel: formData.contact_tel || "",
  };

  // 料金は event_config(種目別 fee / fee_student)を正として再計算し entrant.fee に保存する。
  // クライアント供給の fee は信用しない(mailer/reports と同じ方針)。計算規則は _feeResolver に一本化。
  const { resolveFee, feeQtyOf } = _feeResolver(t);

  // 申込原本(entry_submissions)の id を先に採番し、作成する entrant 全てに紐づける。
  const submissionId = uid();
  // 同一(大会・種目・氏名・所属・相方)の重複作成を防ぐ(冪等)。createEntry と同じ方針。
  // 既存 entrant の submission_id も取り、部分再送を既存申込へ併合する手掛かりにする。
  const dupStmt = sqlite.prepare(
    `SELECT id, submission_id FROM entrants WHERE tournament_id=? AND event=? AND name=? AND team=? AND partner_name=?
      ${opts.confirm_duplicates ? "AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected')" : ""} LIMIT 1`);

  const createdEntrants = [];
  const matchQueue = [];   // 保存後に選手DBと照合する entrant(個人戦・ダブルスのみ)
  const pricedEntries = [];   // 確認メール用: 実際に作成した申込のみ・権威料金(クライアント値に依存しない)
  const tpEntries = [];       // for tournament_players (status tracking)
  let token = "";
  const receiptToken = opts.receipt ? _receiptApplicantToken(opts.receipt.key, tournamentId, opId) : "";
  let computedTotal = 0;
  let existingSubId = intoSub ? intoSub.id : "";      // 重複で見つかった既存 entrant の申込原本(併合先)
  let mergedInto = "";         // 併合した場合の既存原本 id
  const dupEntries = [];       // into_submission で「もう申し込み済み」だった種目

  // 申込単位スコープの構造化データ: 引率者/顧問/コーチ + 自由項目(scope=submission)の回答。
  // 新規・併合の両分岐で使うため persist の外で1度だけ組む(現状 supervisor/coach が未保存だった
  // 取りこぼしを塞ぐ。生の生年月日は載せない=PII最小)。
  const subExtra = {};
  if (formData.supervisor) subExtra.supervisor = clip(formData.supervisor, 200);
  if (formData.advisor) subExtra.advisor = clip(formData.advisor, 200);
  if (formData.coach) subExtra.coach = clip(formData.coach, 200);
  if (formData.extra && typeof formData.extra === "object") subExtra.answers = formData.extra;
  const subExtraStr = Object.keys(subExtra).length ? JSON.stringify(subExtra) : "";

  // entrant 作成 + tournament_players + 申込原本 を1トランザクションで原子的に行う。
  // 途中で例外が出ても全てロールバックし「entrant だけ残って原本/トークンが無い」不整合を防ぐ
  // (Phase4 review: createTeamEntry 非原子性 / 漏れゼロ方針)。
  const mixedDuplicate = new Error("登録済みの出場が含まれています。追加・修正は申込番号から行ってください。");
  const incomplete = new Error("送信した出場を全件保存できないため、申込は変更されていません。入力内容を確認してください。");
  const persist = sqlite.transaction(() => {
    for (let _srcIdx = 0; _srcIdx < entries.length; _srcIdx++) {
      const ent = entries[_srcIdx];
      const evName = String(ent.event || "").trim();
      if (!evName) continue;
      const type = ent.type || "singles";

      // 方式A: フォームは性別/カテゴリを集めないので、種目名から自動推定する。
      const gc = inferGenderCategory(evName, ent.gender, ent.category);
      // フォームの参加区分が来ていればカテゴリ=料金区分を上書きする。
      // 一般→general / 中学生→middle / 高校生→high。旧2区分の "student" は後方互換で high。
      // division = フォームで選ばれた区分の value。標準3区分はカテゴリ推定にも反映し、
      // entry_categories の独自 value(例 "hopes")はそのまま保持する(料金は resolveFee が fee_override 解決)。
      let division = ent.division || "";
      if (division === "general") gc.category = "general";
      else if (division === "middle") gc.category = "middle";
      else if (division === "high") gc.category = "high";
      else if (division === "student") { if (gc.category === "general") gc.category = "high"; }
      // 「1人あたり料金」の種目では申込の人数を掛ける(団体=記入メンバー数 / ダブルス=2)
      const fee = resolveFee(evName, division || gc.category, ent.fee, feeQtyOf(ent, type));
      // 区分の表示ラベル(entry_categories の short/label)を age_group に保存(名簿・集計の区分表示用)。
      const divLabel = String(ent.division_label || "").slice(0, 60);

      // createEntrant に渡す共通属性 (Phase4: 区分/料金/連絡先/申込日時/原本参照を保存)
      // extra_json = 選手行スコープの自由回答 + 学年/生年月日/年齢の申告(フォームが構築した object)。
      // createEntrant 側で object→JSON文字列化される。未指定なら '' で無害。
      const common = {
        tournament_id: tournamentId, event: evName,
        category: gc.category, gender: gc.gender, status,
        division, fee, age_group: divLabel, submission_id: submissionId, applied_at: submittedAt,
        contact_name: contact.name, contact_email: contact.email, contact_tel: contact.tel,
        extra_json: (ent.extra_json && typeof ent.extra_json === "object") ? ent.extra_json : undefined,
      };

      let data = null, emailItem = null, canDedup = true;
      if (type === "team") {
        // 団体戦: 1チーム=1 entrant。メンバーは team_members(構造化列) + note(後方互換) に保持。
        const tn = String(ent.team_name || formData.team_name || "").trim();
        const members = Array.isArray(ent.members) ? ent.members.filter(Boolean) : [];
        if (!tn && members.length === 0) continue;
        // メンバーごとの申告(ふりがな・学年・性別・自由回答)。種目別設定でそれらを表示した
        // ときだけフォームが送ってくる。team_members(氏名の配列)は形を変えず、詳細は
        // extra_json.members に持つ(既存の名簿表示・集計を壊さないため)。
        const memberDetail = Array.isArray(ent.members_detail)
          ? ent.members_detail.filter(m => m && String(m.name || "").trim()).slice(0, 30)
          : null;
        data = {
          ...common,
          name: tn || (members[0] || ""),
          team: tn,
          team_members: members,
          note: [`[団体] メンバー: ${members.join("、")}`, noteBase].filter(Boolean).join(" | "),
        };
        if (memberDetail && memberDetail.length) {
          data.extra_json = Object.assign({}, common.extra_json || {}, { members: memberDetail });
        }
        emailItem = { type: "team", event: evName, team_name: tn, members, fee, division_label: divLabel };
        // 団体名が空のときは name=members[0] になり、別チームでも先頭選手が同名だと衝突するので
        // 重複判定をしない(正当な別チームを誤って捨てない / Phase4 review #11)。
        canDedup = !!tn;
      } else if (type === "doubles" || type === "mixed") {
        // mixed=混合ダブルス。貼付フォーム(旧)や直APIが type:"mixed" を送るため doubles と同様に処理 (#269)
        let n1 = String(ent.name1 || "").trim();
        let n2 = String(ent.name2 || "").trim();
        let team1 = String(ent.team1 || ent.team || "").trim();
        let team2 = String(ent.team2 ||
          (schools.enabled(evName) ? (!ent.team1 && ent.team) : ent.team1 || ent.team) || "").trim();
        if (!n1 && !n2) continue;
        // ペア希望(片方だけ記入): 選手2だけが書かれていたら選手1として扱い、選手2は空のまま登録する
        if (!n1 && n2) { n1 = n2; n2 = ""; team1 = String(ent.team2 || ent.team || "").trim() || team1; team2 = ""; }
        data = {
          ...common,
          name: n1, team: team1, partner_name: n2, partner_team: team2, is_doubles: true,
          // フォームが集めた選手ごとのふりがな/性別(field_config で furigana/player_gender が可視のとき)。
          // 空なら createEntrant 側で苗字辞書補完にフォールバック(既存挙動)。
          furigana: ent.furigana1 || "", partner_furigana: ent.furigana2 || "",
          partner_gender: ent.partner_gender || "",
          player_id: ent.player_id1, partner_player_id: ent.player_id2,
          // 選手ごとの支部(フォームが選手1・選手2それぞれで集める)。
          region: String(ent.region1 || ent.region || "").slice(0, 40),
          partner_region: String(ent.region2 || "").slice(0, 40),
          note: noteBase,
        };
        emailItem = { type: "doubles", event: evName, name1: n1, name2: n2, team1, team2, fee, division_label: divLabel };
      } else {
        // singles / custom
        const name = String(ent.name || "").trim();
        const team = String(ent.team || "").trim();
        if (!name) continue;
        // フォームが集めた選手のふりがな(field_config で furigana が可視のとき)。空なら苗字辞書補完。
        data = { ...common, name, team, player_id: ent.player_id, furigana: ent.furigana || "", note: noteBase,
          region: String(ent.region || "").slice(0, 40) };
        emailItem = { type: "singles", event: evName, name, team, fee, division_label: divLabel };
      }

      // 重複チェック(createEntrant が実際に保存する正規化名で判定)。
      if (canDedup && !duplicatesConfirmed) {
        const nm = buildEntrantNames(data);
        const exists = dupStmt.get(tournamentId, evName, nm.name, normalizeName(data.team), nm.partner_name || "");
        if (exists) {
          dupSkipped++;
          // 既存 entrant が属する申込原本を併合先として控える(部分再送のトークン分裂を防ぐ)。
          if (!opts.explicit_additions && !existingSubId && exists.submission_id) existingSubId = exists.submission_id;
          if (intoSub) dupEntries.push(evName);
          continue;
        }
      }

      const e = createEntrant(data);
      createdEntrants.push(e);
      const manualMatch = {};
      const autoLinks = inferredPlayerLinks[_srcIdx];
      for (const [slot, id] of [["p1", e.player_id], ["p2", e.partner_player_id]]) {
        if (!id) continue;
        manualMatch[slot] = { status: "linked", player_id: id,
          reason: autoLinks.has(slot) ? (schools.enabled(evName) ? "氏名・ふりがな・中学校が一致" : "氏名・ふりがな・所属が一致")
            : "申込時に候補を手動選択" };
      }
      if (Object.keys(manualMatch).length) sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(JSON.stringify(manualMatch), e.id);
      // 選手照合の入力。entrant の furigana は空だと苗字辞書で補完されるため、照合には
      // 申込者が実際に書いたふりがなだけを使う(推定の読みで「一致」と判定しない)。
      if (type !== "team") matchQueue.push({ entrant_id: e.id, event: evName, persons: _declaredPersons(ent, type) });
      // 集計シートの各行を申込へ紐づけるための識別子。どの申込のどの行かを一意に辿れるよう、
      // 作成された entrant の id と、送信データ内での位置を控える
      // (重複でスキップされた行があると位置がずれるため、位置も一緒に持つ)。
      emailItem.entry_id = e.id;
      emailItem.entry_index = _srcIdx;
      pricedEntries.push(emailItem);

      // tournament_players はマスタDB に該当する選手がいる場合のみ追加 (重複管理用)。団体は対象外。
      for (const player_id of [e.player_id, e.partner_player_id].filter(Boolean)) tpEntries.push({ player_id, event: evName });
    }

    if (opts.explicit_additions && dupSkipped && createdEntrants.length) throw mixedDuplicate;
    if (strict && createdEntrants.length !== entries.length && (createdEntrants.length || !dupSkipped || opts.receipt)) {
      throw incomplete;
    }

    // tournament_players へ記録 (重複は ON CONFLICT で更新)
    for (const tp of tpEntries) {
      try {
        entryStmts.insertOrUpdateEntry.run({
          tournament_id: tournamentId, player_id: tp.player_id, event: tp.event,
          seed: 0, status, applied_at: submittedAt, entry_note: noteBase,
        });
      } catch (_) { /* ignore duplicate-key races */ }
    }

    // 参加料 + 有料オプション(弁当等)。オプションは受付時にサーバが権威計算した明細を使う。
    computedTotal = createdEntrants.reduce((s, e) => s + (e.fee || 0), 0) + optionPricing.total;

    // 既存申込への併合: 一部が重複で既存原本(existingSubId)に属し、かつ新規作成もある場合、
    // 新規 entrant をその既存原本へ張り替える。原本の集計を更新し、新トークンも同原本へ対応付ける
    // (旧トークン・新トークンの双方が、併合後の全種目を表示できる / Phase4残: 部分再送の併合)。
    const mergeTarget = (existingSubId && createdEntrants.length > 0)
      ? submissionStmts.getById.get(existingSubId) : null;

    if (mergeTarget) {
      // 新規 entrant の submission_id を既存原本へ付け替え
      sqlite.prepare(`UPDATE entrants SET submission_id=? WHERE submission_id=?`)
        .run(mergeTarget.id, submissionId);
      // 原本の集計を「その原本に属する全 entrant」から再計算
      const all = sqlite.prepare(`SELECT id, fee FROM entrants WHERE submission_id=?`).all(mergeTarget.id);
      const mergedTotal = all.reduce((s, e) => s + (e.fee || 0), 0);
      // 修正画面からの追加は申込番号を増やさない(申込者は今の番号のまま確認ページを使い続ける)
      token = intoSub ? "" : (receiptToken || _genApplicantToken());
      submissionStmts.updateTotals.run({
        id: mergeTarget.id,
        entrant_ids: JSON.stringify(all.map(e => e.id)),
        total_amount: mergedTotal,
        token_hash: token ? _hashToken(token) : mergeTarget.token_hash,   // 最新トークン(表示用)
        op_id: opId || mergeTarget.op_id || "",
      });
      if (token) submissionStmts.addToken.run(_hashToken(token), mergeTarget.id);   // 新トークン→既存原本
      if (opId && opId !== mergeTarget.op_id) {
        const keys = _ledgerKeysOf(mergeTarget);
        if (!keys.includes(opId)) keys.push(opId);
        sqlite.prepare(`UPDATE entry_submissions SET ledger_keys=? WHERE id=?`).run(JSON.stringify(keys), mergeTarget.id);
      }
      // 再送で新たに引率者/顧問/コーチ/自由回答が来ていれば既存原本の extra_json を更新(併合時の
      // 取りこぼし防止 / M1)。空の再送では既存値を維持(上書きで消さない)。
      if (subExtraStr && !intoSub) {
        sqlite.prepare("UPDATE entry_submissions SET extra_json=? WHERE id=?").run(subExtraStr, mergeTarget.id);
      }
      // 返す total_amount は「今回の追加分」(created_entries と整合=確認メールの明細と合計が一致)。
      // 原本の total_amount は全体(mergedTotal)。/entry/status は entrants から都度再計算するため全体が出る。
      mergedInto = mergeTarget.id;
    } else if (createdEntrants.length > 0) {
      // 新規申込: 申込番号(トークン)発行 + 申込原本を保存。subExtra は persist 外で組み済み。
      token = opts.skip_sheet ? "" : (receiptToken || _genApplicantToken());
      const safePayload = {
        team_name: formData.team_name || "",
        contact, note: noteBase, submitted_at: submittedAt,
        supervisor: subExtra.supervisor, advisor: subExtra.advisor, coach: subExtra.coach,  // 監査用に原本にも残す
        extra: subExtra.answers,
        spam_skipped: spamSkipped, dup_skipped: dupSkipped,   // 監査用: 落とした件数の内訳 (#12)
        entries: pricedEntries.map(({ entry_index, ...saved }) => {
          const e = entries[entry_index];
          return {
            ...saved, division: e.division, furigana: e.furigana, furigana1: e.furigana1, furigana2: e.furigana2,
            extra: (e.extra_json && typeof e.extra_json === "object") ? e.extra_json : undefined,
          };
        }),
      };
      submissionStmts.insert.run({
        id: submissionId,
        tournament_id: tournamentId,
        token_hash: token ? _hashToken(token) : "",
        op_id: opId || "",
        contact_name: contact.name, contact_email: contact.email, contact_tel: contact.tel,
        team_name: formData.team_name || "",
        total_amount: computedTotal,
        entrant_ids: JSON.stringify(createdEntrants.map(e => e.id)),
        payload_json: JSON.stringify(safePayload),
        source: formData.source === "gas" ? "gas" : (formData.source === "admin" ? "admin" : "form"),
        screened_count: spamSkipped,
        extra_json: subExtraStr,
        options_json: optionPricing.items.length ? JSON.stringify(optionPricing.items) : "",
      });
      if (token) submissionStmts.addToken.run(_hashToken(token), submissionId);
      if (opts.queue_mail) {
        sqlite.prepare("INSERT INTO entry_mail_jobs (submission_id, recipient) VALUES (?, 'applicant'), (?, 'admin')")
          .run(submissionId, submissionId);
      }
      if (opId) sqlite.prepare(`UPDATE entry_submissions SET ledger_keys=? WHERE id=?`).run(JSON.stringify([opId]), submissionId);
    }
    if (createdEntrants.length && !intoSub) {
      queueSubmissionBackup(mergedInto || submissionId, formData.source === "admin" ? "本部登録" : mergedInto ? "併合" : "新規",
        { dedupe_key: opId ? "entry:"+opId : "entry:"+submissionId });
    }
    if (opts.receipt && createdEntrants.length) {
      const acceptedAt = Date.now();
      const result = {
        ok: true, entry_count: createdEntrants.length, total_amount: computedTotal,
        entrant_ids: createdEntrants.map(e => e.id), created_entries: pricedEntries,
        participant_fees: participantFees(createdEntrants.map(e => _entrantToPayloadEntry(e, t, _eventCfgOf(t))), computedTotal),
        options: optionPricing.items, options_total: optionPricing.total, merged: !!mergedInto,
        submission_id: mergedInto || submissionId, accepted_at: acceptedAt,
      };
      pruneEntryReceipts();
      sqlite.prepare(`INSERT INTO entry_receipts(tournament_id,op_id,submission_id,key_hash,body_hash,result_json,created_at)
        VALUES(?,?,?,?,?,?,?)`).run(tournamentId, opId, result.submission_id,
          crypto.createHash("sha256").update(opts.receipt.key).digest("hex"), opts.receipt.digest, JSON.stringify(result), acceptedAt);
    }
    // 受付番号を返す前に、原本・出場明細・通知予約・再照会結果の一致を同じ取引内で確かめる。
    if (strict && createdEntrants.length && !intoSub && !mergedInto) {
      const saved = submissionStmts.getById.get(submissionId);
      requireEntryWrite(saved?.tournament_id === tournamentId && saved.total_amount === computedTotal &&
        saved.contact_email === contact.email && saved.entrant_ids === JSON.stringify(createdEntrants.map(e => e.id)));
      const rows = sqlite.prepare(`SELECT id,event,fee,name,partner_name,team,partner_team,team_members,status,division,extra_json
        FROM entrants WHERE submission_id=? AND tournament_id=?`).all(submissionId, tournamentId);
      const byId = new Map(createdEntrants.map(e => [e.id, e]));
      requireEntryWrite(rows.length === createdEntrants.length &&
        rows.every(row => Object.keys(row).every(k => row[k] === byId.get(row.id)?.[k])));
      if (opts.queue_mail) {
        const jobs = sqlite.prepare("SELECT COUNT(DISTINCT recipient) AS n FROM entry_mail_jobs WHERE submission_id=? AND recipient IN ('applicant','admin') AND state='pending'").get(submissionId);
        requireEntryWrite(jobs.n === 2);
      }
    }
    if (opts.receipt && createdEntrants.length) {
      const check = getPublicEntryReceipt(tournamentId, opId, opts.receipt.key, opts.receipt.digest);
      requireEntryWrite(check?.submission_id === (mergedInto || submissionId) && check.entry_count === createdEntrants.length && check.total_amount === computedTotal);
    }
  });
  try {
    if (strict) withDurableEntryWrite(() => persist.immediate());
    else persist();
  }
  catch (e) {
    if (e !== mixedDuplicate && e !== incomplete) throw e;
    return { error: e.message, validation: true };
  }
  // 申込の保存が済んでから選手DBと照合する。照合の失敗で申込そのものを落とさない。
  if (matchQueue.length) {
    try {
      const pool = playerPool ?? _loadPlayerMatchPool();
      for (const q of matchQueue) _applyEntrantPlayerMatch(q.entrant_id, q.persons, pool, true);
    } catch (err) { console.error("[player-match]", err && err.message); }
  }

  const feeCfg = _eventCfgOf(t);
  return {
    ok: true,
    entry_count: createdEntrants.length,
    // 既に申込済み(全て重複で新規作成なし)。UI が「失敗」と誤認しないよう明示する (Phase4 review #5)。
    already_registered: createdEntrants.length === 0 && dupSkipped > 0,
    merged: !!mergedInto,     // 既存申込へ追加併合した (Phase4残: 部分再送)
    duplicate_events: dupEntries,
    skipped_spam: spamSkipped,
    skipped_duplicate: dupSkipped,
    total_amount: computedTotal,
    entrant_ids: createdEntrants.map(e => e.id),
    created_entries: pricedEntries,   // 確認メール用(作成分のみ・権威料金)
    participant_fees: createdEntrants.length ? participantFees(createdEntrants.map(e => _entrantToPayloadEntry(e, t, feeCfg)), computedTotal) : null,
    options: optionPricing.items,     // 有料オプションの確定明細(確認メール・控えで使う)
    options_total: optionPricing.total,
    submission_id: mergedInto || (createdEntrants.length ? submissionId : ""),
    applicant_token: token,   // 申込番号(平文)。DBには SHA-256 ハッシュのみ保持。
    contact,
  };
}

// 申込一覧。entrants(公開フォーム本線の保存先)を唯一の正本として読む (Phase1: C-1/C-2/H-3 解消)。
// 以前は tournament_players を読んでいたため、フォーム申込(entrants)が一覧に出ず「申込なし」表示だった。
// admin の申込管理UIが期待する形(entry_event/entry_status/applied_at/name)へ整形して返す。id は entrant.id。
function getEntries(tournamentId, statusFilter) {
  let sql = `SELECT * FROM entrants WHERE tournament_id = ?`;
  const params = [tournamentId];
  if (statusFilter) { sql += ` AND status = ?`; params.push(statusFilter); }
  // 承認待ち(pending)を先頭に → confirmed → rejected。同status内は種目・seed・ふりがな順。
  sql += ` ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'rejected' THEN 2 ELSE 3 END,
           event, seed, furigana`;
  // 支部を「DB通り」に出すための補完: entrant.region が空なら連携先の選手DBの branch を引く。
  const _brStmt = sqlite.prepare("SELECT branch FROM players WHERE id=?");
  const _plBranch = (pid) => { if (!pid) return ""; try { const r = _brStmt.get(pid); return (r && r.branch) || ""; } catch (e) { return ""; } };
  const identityFor = _entryPersonIdentityLookup();
  let cross = {};
  try { cross = findCrossGroupDuplicates(tournamentId); } catch (err) { console.error("cross dup:", err.message); }
  return sqlite.prepare(sql).all(...params).map(e => ({
    id: e.id,                                   // entrant id (status/seed 操作のキー)
    cross_dup: cross[e.id] || [],               // 別団体から同じ人物・組(注意マーカー)
    name: e.display_name || e.name,             // 表示名(ダブルスは「選手1 / 選手2」)
    p1_name: e.name,                            // 選手1の氏名のみ(ダブルス行を別々に描くため)
    display_short: e.display_short,
    furigana: e.furigana,                       // 選手1のふりがな
    team: e.team,                               // 選手1の所属
    region: e.region || _plBranch(e.player_id), // 選手1の支部(entrant.region 優先・空なら連携選手DBのbranch=DB通り)
    gender: e.gender,
    category: e.category,
    division: e.division || "",                 // Phase4: 申込区分(general/middle/high/student)
    fee: e.fee || 0,                            // Phase4: 申込時の課金額
    is_doubles: e.is_doubles,
    partner_name: e.partner_name,               // 選手2の氏名
    partner_furigana: e.partner_furigana || "", // 選手2のふりがな
    partner_team: e.partner_team || "",         // 選手2の所属(別々に表記)
    partner_region: e.partner_region || _plBranch(e.partner_player_id), // 選手2の支部(DB通り)
    partner_player_id: e.partner_player_id || null,
    team_members: entrantMembers(e),            // Phase4: 団体メンバー(構造化)
    jtta_verified: _deskPeople(e, entrantMembers(e), isTeamEntrant(e), identityFor).map(p => p.jtta_verified === true),
    entry_event: e.event,
    seed: e.seed,
    entry_round: e.entry_round || 1,            // スーパーシード: 登場ラウンド(1=1回戦から)
    entry_status: e.status || "confirmed",
    applied_at: e.applied_at || e.created_at,   // Phase4: 申込日時(無ければ作成日時)
    contact_name: e.contact_name || "",         // Phase4: 連絡先(admin閲覧用)
    contact_email: e.contact_email || "",
    contact_tel: e.contact_tel || "",
    submission_id: e.submission_id || "",
    player_id: e.player_id,
  }));
}

// 別々の団体から、同じ種目へ同じ人物・同じダブルスの組が申し込まれていないかを調べる。
// 「団体」は申込の団体名(申込原本が無い出場は所属)。同じ団体の中の二重申込は受付時の重複防止と
// 品質チェック(duplicate_entry)の担当なので、ここでは扱わない。
// 同じ人物の判定は選手DBの名寄せと同じく「漢字氏名(空白除去・旧字を新字へ畳む)+ふりがな」の両方一致。
// ふりがなが片方でも無いときは裏が取れないので、漢字一致だけの「要確認」(level=name_only)として出す。
// 取消・却下の出場は数えない。返り値: { entrant_id: [{kind, level, event, name, other_team, other_entrant_id}] }
// ═══════════════════════════════════════════════════════
// 申込の選手照合 (案A・2026-11-14 オーナー決定)
// ═══════════════════════════════════════════════════════
// 公開フォームには選手一覧も候補も出さない。申込を保存した後にサーバ側で選手DBと照らし合わせ、
//   ・漢字(旧字・空白を畳む)とふりがなの両方が一致 → その選手IDを自動で付ける(matched)
//   ・統合済みの書き間違い(name_aliases)も同じ人として数える
//   ・漢字だけ一致/読みだけ一致/1字違い/DBに読みが無い → 要確認(review)。統合・確定は人の承認
//   ・該当なしで「初めて出場する」 → 新規登録の候補(new)
// 照合キーの正規化は名寄せ(findCrossGroupDuplicates)と同じ _foldNameVariants/_normName/_normFuri。
const PLAYER_MATCH_DONE = new Set(["linked", "created", "dismissed"]);
function _playerNameKey(s) { return _foldNameVariants(_normName(s)); }
function _parseAliases(raw) {
  try { const a = JSON.parse(raw || "[]"); return Array.isArray(a) ? a.filter(x => typeof x === "string") : []; }
  catch (_) { return []; }
}
function _firstTimeOf(x) {
  const v = x && typeof x === "object" ? x.first_time : "";
  if (v === true || v === "yes" || v === "初めて") return "yes";
  if (v === false || v === "no" || v === "出場したことがある") return "no";
  return "";
}
// 申込データ(1行)から照合する人を取り出す。ふりがなは申込者が書いた値のみ。
function _declaredPersons(ent, type) {
  const ex = (ent && ent.extra_json && typeof ent.extra_json === "object") ? ent.extra_json : {};
  if (type === "doubles" || type === "mixed") {
    const pl = Array.isArray(ex.players) ? ex.players : [];
    return [
      { name: String(ent.name1 || "").trim(), furi: String(ent.furigana1 || ""), first_time: _firstTimeOf(pl[0]) },
      { name: String(ent.name2 || "").trim(), furi: String(ent.furigana2 || ""), first_time: _firstTimeOf(pl[1]) },
    ];
  }
  return [{ name: String(ent.name || "").trim(), furi: String(ent.furigana || ""), first_time: _firstTimeOf(ex) }];
}
function _loadPlayerMatchPool() {
  const rows = sqlite.prepare(`SELECT id, name, furigana, team, branch, player_no, name_aliases, gender
    FROM players WHERE merged_into IS NULL`).all();
  const byKey = new Map(), byFuri = new Map();
  const push = (m, k, r) => { if (!k) return; const l = m.get(k) || []; if (!l.includes(r)) l.push(r); m.set(k, l); };
  for (const r of rows) {
    r._keys = [_playerNameKey(r.name), ..._parseAliases(r.name_aliases).map(_playerNameKey)].filter(Boolean);
    r._furi = _normFuri(r.furigana);
    r._keys.forEach(k => push(byKey, k, r));
    push(byFuri, r._furi, r);
  }
  return { rows, byKey, byFuri };
}
function _oneCharOff(a, b) {
  if (a.length !== b.length || a.length < 3) return false;
  const A = [...a], B = [...b];
  let d = 0;
  for (let i = 0; i < A.length; i++) if (A[i] !== B[i] && ++d > 1) return false;
  return d === 1;
}
function _matchCandidate(r, reason) {
  return { player_id: r.id, player_no: r.player_no || "", name: r.name, furigana: r.furigana || "",
    team: r.team || "", branch: r.branch || "", reason };
}
// 1人ぶんの照合。pool は _loadPlayerMatchPool() の戻り値。
function matchPersonToPlayers(person, pool) {
  const key = _playerNameKey(person && person.name);
  const furi = _normFuri(person && person.furi);
  const first = _firstTimeOf(person);
  if (!key) return { status: "none" };
  const exact = pool.byKey.get(key) || [];
  const strong = furi ? exact.filter(r => r._furi && r._furi === furi) : [];
  if (strong.length === 1) {
    return { status: "matched", player_id: strong[0].id, first_time: first,
      reason: first === "yes" ? "漢字・ふりがな一致(本人は初出場と回答)" : "漢字・ふりがな一致",
      candidates: [_matchCandidate(strong[0], "漢字・ふりがな一致")] };
  }
  const cands = [], seen = new Set();
  const add = (r, why) => { if (!seen.has(r.id)) { seen.add(r.id); cands.push(_matchCandidate(r, why)); } };
  strong.forEach(r => add(r, "漢字・ふりがな一致(同じ人が複数)"));
  exact.forEach(r => add(r, !furi ? "漢字一致(申込にふりがな無し)"
    : (!r._furi ? "漢字一致(登録にふりがな無し)" : "漢字一致・読みが違う")));
  if (furi) (pool.byFuri.get(furi) || []).forEach(r => { if (!r._keys.includes(key)) add(r, "読み一致・漢字が違う"); });
  for (const r of pool.rows) {
    if (cands.length >= 8) break;
    if (r._keys.some(k => _oneCharOff(k, key))) add(r, "1字違い");
  }
  if (cands.length) return { status: "review", first_time: first, reason: cands[0].reason, candidates: cands.slice(0, 8) };
  if (first === "yes") return { status: "new", first_time: first, reason: "初出場(登録なし)", candidates: [] };
  return { status: "review", first_time: first, reason: first === "no" ? "出場歴ありと回答・登録が見つからない" : "登録が見つからない", candidates: [] };
}
const historicalAffiliation = require("./lib/historical-affiliation");
function historicalTeamMatcher(tid,event,team) {
  if (!tid || !historicalAffiliation.teamKey(team)) return ()=>null;
  const t=sqlite.prepare("SELECT date,name FROM tournaments WHERE id=?").get(tid);
  if (!t?.date) return ()=>null;
  const rows=sqlite.prepare("SELECT team,start_date,end_date FROM affiliations WHERE player_id=?");
  const others=historicalAffiliation.rosterEvidence(sqlite.prepare(`SELECT event,name,team,player_id,
    partner_name,partner_team,partner_player_id FROM historical_review_slots WHERE tournament_id=?
    AND event<>? AND disposition<>'absent' AND (player_id IS NOT NULL OR partner_player_id IS NOT NULL)`).all(tid,event));
  return p=>historicalAffiliation.affiliationMatch(p,team,t.date.slice(0,10),rows.all(p.id),event,t.name,others.get(p.id));
}
// 過去の出場枠の候補。元の氏名で探し、当時所属で候補を並べ、選ぶときに使う登録上の所属も返す。
function historicalIdentityCandidates(slot, {
  pool = _loadPlayerMatchPool(),
  merged = sqlite.prepare("SELECT id,name,merged_into FROM players WHERE merged_into IS NOT NULL").all(),
} = {}) {
  const guidance={}, candidateIds=new Map();
  const active = new Map(pool.rows.map(p=>[p.id,p]));
  const successors = new Map(merged.map(p=>[p.id,p.merged_into]));
  const lookup = (name,team,role) => {
    const key = _playerNameKey(name);
    const info=guidance[role]={source:team || "",hold:"原本で氏名を確認してください。"};
    if (!key) return [];
    // 同名候補を8件に切る前に全員の当時所属を照合する。
    const matches=historicalTeamMatcher(slot.tournament_id,slot.event,team);
    const exact=pool.byKey.get(key) || [];
    const same=exact.map(p=>({p,hit:matches(p)}))
      .sort((a,b)=>(b.hit?.rank||0)-(a.hit?.rank||0));
    const unique=same.filter(c=>c.hit).length===1 && !merged.some(old=>_playerNameKey(old.name)===key);
    if ([...key].length === 2 && !historicalAffiliation.hasFullNameParts(name)) {
      info.hold = "原本で姓と名を確認してください。新規登録する場合は姓と名の間に空白を入れてください。";
    }
    if(historicalAffiliation.fullNameMatch(name,name)){
      if(!same.length)info.hold="氏名が一致する候補がありません。旧姓・旧字や読取結果を確認してください。";
      else if(!historicalAffiliation.teamKey(team))info.hold="当時の所属が不明です。申込名簿を確認してください。";
      else if(!same.some(c=>c.hit))info.hold="当時の所属を確認できません。別種目の名簿や所属期間を確認してください。";
      else if(!unique || same.length>1)info.hold="同名や統合済みの記録があります。本人を確認してください。";
      else if(!same[0].hit.eligible)info.hold="所属期間・学校の略称・種目と登録内容を確認してください。";
      else info.hold="別名・異体字や選手番号を確認してください。";
    }
    const result=[];
    for(const {p,hit} of same) {
      if(!/^\d{6}$/.test(p.player_no)) continue;
      const row={number:p.player_no,name:p.name,team:p.team || "",reason:_playerNameKey(p.name)===key?"氏名一致":"別名一致"};
      candidateIds.set(row.number,p.id);
      if(hit) {
        row.evidence=hit.rank===3?"同じ大会の別種目":hit.rank===2?"大会日の所属履歴":"取込名簿と選手DB";
        row.event_team=hit.team;
        row.reason+="・"+(hit.rank===3?"同じ大会の別種目の所属":hit.rank===2?"大会当日の所属":"原本とDBの所属")+"一致　"+hit.team;
        if(unique && (same.length===1 || hit.rank===2) && hit.eligible &&
            historicalAffiliation.fullNameMatch(name,p.name)) {
          row.preferred=true;
          info.hold="";
        }
      }
      result.push(row);
    }
    if(result.length<8) {
      for(const c of matchPersonToPlayers({name},pool).candidates || []) {
        if(/^\d{6}$/.test(c.player_no) && !result.some(r=>r.number===c.player_no)) {
          candidateIds.set(c.player_no,c.id || c.player_id);
          result.push({number:c.player_no,name:c.name,team:c.team,reason:"氏名が1字違い"});
        }
      }
    }
    for (const old of merged) {
      if (_playerNameKey(old.name)!==key) continue;
      let id=old.merged_into;
      const seen=new Set();
      while (successors.has(id) && !seen.has(id)) { seen.add(id); id=successors.get(id); }
      const p=active.get(id);
      if (p && /^\d{6}$/.test(p.player_no) && !result.some(c=>c.number===p.player_no)) {
        candidateIds.set(p.player_no,p.id);
        result.splice(same.length,0,{number:p.player_no,name:p.name,team:p.team,reason:"旧台帳からの統合先"});
      }
    }
    return result;
  };
  const first=lookup(slot.name,slot.team,"first"), partner=slot.partner_name ? lookup(slot.partner_name,slot.partner_team,"partner") : [];
  const current=tournamentAffiliationStore().forPlayers([...new Set(candidateIds.values())].filter(Boolean),_todayJST());
  for (const row of [...first,...partner]) {
    const id = candidateIds.get(row.number);
    row.team=preferredResultTeam(id,current.get(id)||[],row.team).display_team || row.team;
    const label = candidateTeamLabel(row.team, active.get(id)?.branch);
    if (label) row.team_label = label;
  }
  if(first[0]?.preferred && first[0].number===partner[0]?.number && partner[0].preferred) {
    guidance.first.hold=guidance.partner.hold="ペアの両方に同じIDが該当します。別々に確認してください。";
    delete first[0].preferred;
    delete partner[0].preferred;
  }
  return {first,partner,guidance};
}
let historicalReview;
function historicalReviewStore() {
  if (!historicalReview) historicalReview = require("./historical-review")
    .createHistoricalReviewStore(null,sqlite,(id,team)=>getTournamentAffiliations(id,team).display_team || team || "");
  return historicalReview;
}
const tournamentAffiliations = require("./lib/tournament-affiliations");
let historicalTeams;
function tournamentAffiliationStore() {
  if (!historicalTeams) {
    historicalReviewStore();
    historicalTeams = tournamentAffiliations.tournamentAffiliations(sqlite);
  }
  return historicalTeams;
}
const openTeamDate=sqlite.prepare("SELECT max(start_date) day FROM affiliations WHERE player_id=? AND coalesce(end_date,'')=''");
function preferredResultTeam(id,history,team,start=openTeamDate.get(id).day) {
  const result=tournamentAffiliations.preferredTeam(history,team);
  // 大会より後に明示された現所属を古い大会名簿で隠さない。
  if(start && start>=result.latest_tournament_team_date && team!==result.display_team) delete result.display_team;
  return result;
}
function getTournamentAffiliations(playerId,team) {
  const history = tournamentAffiliationStore().forPlayer(playerId,_todayJST());
  return {...preferredResultTeam(playerId,history,team),tournament_affiliations:history};
}
function historicalUnidentifiedName(name) {
  return /^(?:(?:氏名|選手|相方)(?:要確認|未確認|不明|不詳)|名無し|不明|不詳|未定)(?:\(枠\d+\))?$/u
    .test(String(name ?? "").normalize("NFKC").replace(/\s/g,""));
}

function historicalRegistrationProfile(rawName, team) {
  const name=normalizeName(rawName), key=_playerNameKey(name);
  if (historicalUnidentifiedName(name) || !looksLikeValidPlayerName(name).ok || [...key].length<2 ||
      /\d|[（）()・／/]|名無し|不明|未定|欠場|棄権|希望者/u.test(name)) {
    return {error:"原本の枠に、選手個人の正式な氏名が必要です"};
  }
  if (!historicalAffiliation.hasFullNameParts(name)) {
    return {error:"姓と名の間に空白を入れてください。", needsSpace:true};
  }
  return {name,key,team};
}

function historicalRegistrationReview(context,name,candidates) {
  if (!candidates.length) return "";
  // 姓名の間の空白だけを変えた場合は、確認済みの候補をそのまま使える。
  const rows = candidates.map(({number,name,team})=>({number,name,team})).sort((a,b)=>a.number.localeCompare(b.number));
  return crypto.createHash("sha256").update(JSON.stringify([...context,normalizeName(name).replace(/ /g,""),rows])).digest("hex");
}

function historicalRegistrationOption(context,name,team,id,candidates) {
  const manual_name = !id && historicalUnidentifiedName(name);
  // 空白なしの2文字は、原本を確認して入力欄で区切りを補えるようにする。
  const profile = !id && !manual_name ? historicalRegistrationProfile(name,team) : null;
  const allowed = manual_name || !!profile && (!profile.error || profile.needsSpace === true);
  const review = allowed && !manual_name ? historicalRegistrationReview(context,name,candidates) : "";
  return {allowed,review,...(manual_name ? {manual_name:true} : {})};
}

function historicalSlotRegistrationOptions(slot) {
  const candidates = historicalIdentityCandidates(slot);
  const occupied=sqlite.prepare(`SELECT 1 FROM historical_review_slots s JOIN players p
    ON p.id=s.player_id OR p.id=s.partner_player_id
    WHERE s.tournament_id=? AND s.event=? AND p.player_no=? LIMIT 1`);
  const registration = {};
  for (const [role,name,team,id] of [["first",slot.name,slot.team,slot.player_id],
    ["partner",slot.partner_name,slot.partner_team,slot.partner_player_id]]) {
    const info=candidates.guidance[role];
    if(info && id) {
      const current=sqlite.prepare("SELECT team FROM players WHERE id=? AND merged_into IS NULL").get(id);
      if(current) {info.current=getTournamentAffiliations(id,current.team).display_team || current.team || "";info.hold="";}
      else {
        info.hold="統合前のIDです。統合先を確認し、「照合済みのIDを訂正」を選んでください。";
        for(const c of candidates[role])delete c.preferred;
      }
    }
    for(const row of candidates[role]) {
      if(row.preferred && occupied.get(slot.tournament_id,slot.event,row.number)) {
        if(!id)info.hold="同じ種目にこのIDの登録があります。枠番号を確認してください。";
        delete row.preferred;
      }
    }
    registration[role] = historicalRegistrationOption([slot.tournament_id,slot.event,slot.slot,role,name,team],
      name,team,id,candidates[role]);
  }
  return {...candidates,registration};
}

function historicalPlayerRegistration() {
  let pool, merged;
  return {
    matchOption(tid,event,matchId,side,index,person,candidates=historicalIdentityCandidates({name:person.name}).first) {
      if (historicalUnidentifiedName(person.name)) return {allowed:false,review:""};
      return historicalRegistrationOption([tid,event,"match",matchId,side,index,person.name,person.team],
        person.name,person.team,person.id,candidates);
    },
    validate(tid,event,position,rawName,team,review) {
      const profile=historicalRegistrationProfile(rawName,team);
      if (profile.error) return profile;
      pool ??= _loadPlayerMatchPool();
      merged ??= sqlite.prepare("SELECT id,name,merged_into FROM players WHERE merged_into IS NOT NULL").all();
      const {first:candidates,guidance}=historicalIdentityCandidates({tournament_id:tid,event,name:profile.name,team},{pool,merged});
      if (candidates.length) {
        const current=historicalRegistrationReview([tid,event,...position],profile.name,candidates);
        if (review!==current) return {
          error:"既存の選手候補が見つかりました。本人がいれば照合し、別人なら新規登録を選び直してください。",
          code:"historical_identity_candidate",
          candidate_check:{name:profile.name,candidates,guidance:guidance.first,review:current},
        };
      } else if (matchPersonToPlayers({name:profile.name},pool).candidates?.length ||
          merged.some(p=>_playerNameKey(p.name)===profile.key)) {
        return {error:"候補に照合できるIDがありません。選手DBで既存IDまたは統合先を確認してください"};
      }
      return profile;
    },
    create({name,team},event) {
      const gender=/^女子(?!男子)/u.test(event)?"female":/^男子(?!女子)/u.test(event)?"male":"";
      return createPlayer({name,team,gender},{historicalRosterPrivate:true});
    },
  };
}
function correctHistoricalSlotNumbers(tid,event,data) {
  return require("./lib/historical-slot-numbers").correctHistoricalSlotNumbers(sqlite,historicalReviewStore(),tid,event,data);
}
// 過去試合の訂正を台帳に渡す。選手の新規登録が必要な場合も、対戦の保存と同じ単位で扱う。
function saveHistoricalMatchReview(tid,event,id,data,actor) {
  return historicalReviewStore().saveMatchReview(tid,event,id,data,actor,recordOp,historicalPlayerRegistration());
}
function saveHistoricalIdentity(tid,event,data,actor) {
  const store = historicalReviewStore();
  const fields = [["create_first","first","name","team","player_id","number"],
    ["create_partner","partner","partner_name","partner_team","partner_player_id","partner_number"]];
  const requested = fields.filter(([flag])=>data[flag]===true);
  if (!requested.length) return store.setIdentity(tid,event,data,actor);
  const rollback = new Error("過去戦績の新規登録を確定しない");
  let outcome;
  try {
    return sqlite.transaction(()=>{
      const slot = store.getIdentitySlot(tid,event,data.slot);
      if (!slot) return {error:"出場枠が見つかりません"};
      const registration = historicalPlayerRegistration(), prepared = {...data};
      const names = new Set();
      const profiles=[], verifiedTeams={};
      for (const [,role,nameKey,teamKey,idKey,numberKey] of requested) {
        if (slot[idKey] || data[numberKey]) return {error:"既存の選手IDがある枠は新規登録できません"};
        const manual = historicalUnidentifiedName(slot[nameKey]);
        const entered = data[role+"_profile"];
        if (manual || entered !== undefined) {
          if (typeof entered?.name !== "string") {
            return {error:"原本で確認した氏名を入力してください",role};
          }
          if (entered.team !== undefined && (!manual || typeof entered.team !== "string" || entered.team.length > 80))
            return {error:"当時の所属の入力を確認してください",role};
          if (data.preview !== true && data.attested !== true) return {error:"新規登録する氏名を確認してください",role};
        }
        if (role === "partner" && !slot.partner_name) return {error:"相方の出場枠を確認してください",role};
        const profile=registration.validate(tid,event,[slot.slot,role,slot[nameKey],slot[teamKey]],entered?.name ?? slot[nameKey],
          manual ? (entered.team ?? slot[teamKey] ?? "").trim() : slot[teamKey],data[role+"_candidate_review"]);
        if (profile.error) return {...profile,role};
        if (names.has(profile.key)) return {error:"同じ氏名を複数の位置に新規登録できません"};
        if (manual && profile.team) verifiedTeams[role]=profile.team;
        names.add(profile.key);
        profiles.push([numberKey,profile]);
      }
      const created = profiles.map(([numberKey,profile])=>{
        const player=registration.create(profile,event);
        prepared[numberKey]=player.player_no;
        return {name:player.name,number:player.player_no};
      });
      outcome = store.setIdentity(tid,event,prepared,actor,verifiedTeams);
      if (data.preview===true || outcome.error) throw rollback;
      return {...outcome,created_players:created};
    }).immediate();
  } catch (err) {
    if (err===rollback) return outcome;
    throw err;
  }
}
// 選手IDがそろった対戦は、原本で勝ち上がりが決まっていれば同じ操作で勝敗まで登録する。
// 確認画面では保存を実際に試してから取り消し、登録される対戦を先に見せる。
function saveHistoricalIdentityAndResults(tid,data,actor,save) {
  const found = data.preview===true ? save(data) : null;
  if (found?.error) return found;
  const slots = sqlite.prepare("SELECT event,slot,player_id,partner_player_id FROM historical_review_slots WHERE tournament_id=? ORDER BY event,slot");
  const rollback = new Error("確認だけで終える");
  let outcome;
  try {
    return sqlite.transaction(()=>{
      const before = slots.all(tid);
      const saved = save(found ? {...data,preview:false,attested:true,identity_token:found.identity_token,token:found.token} : data);
      if (saved.error) { outcome = found ? {...found,results:[]} : saved; throw rollback; }
      // 今回IDを保存した枠だけを対象にする。以前から保留している対戦は運営が個別に判断する。
      const changed = new Map();
      slots.all(tid).forEach((row,i)=>{
        if (row.player_id===before[i].player_id && row.partner_player_id===before[i].partner_player_id) return;
        changed.set(row.event,[...(changed.get(row.event) || []),row.slot]);
      });
      const {rows,token} = historicalReviewStore().advanceDecided(tid,[...changed],actor,found ? null : recordOp);
      if (found) outcome = {...found,results:rows,results_token:token};
      else if (token!==data.results_token) outcome = {error:"続けて登録する試合が変わりました。もう一度確認してください"};
      else return {...saved,results:rows};
      throw rollback;
    }).immediate();
  } catch (err) {
    if (err===rollback) return outcome;
    throw err;
  }
}
function saveHistoricalSlotIdentity(tid,event,data,actor,{results=false}={}) {
  const save = input=>saveHistoricalIdentity(tid,event,input,actor);
  if (!results || (data.preview!==true && data.results_token===undefined)) return save(data);
  const out = saveHistoricalIdentityAndResults(tid,data,actor,save);
  return out.error || data.preview===true ? out : {...out,...historicalReviewStore().getLedger(tid,event)};
}
function linkHistoricalPeople(links,actor) {
  return historicalReviewStore().linkPeople(links,actor,recordOp);
}
// 運営が原本と申込書で確かめた一覧の人を、出場枠と照合する。選手DBにいない人には選手IDを発行する。
function listedHistoricalPeople(list) {
  return historicalReviewStore().listedPeople(list,name=>historicalRegistrationProfile(name,"").error);
}
function registerListedPeople(list,data,actor) {
  const { teamsByDay } = require("./lib/historical-people-list");
  const rollback = new Error("一覧の登録を確定しない"), off = new Set(data.except);
  let outcome;
  try {
    return sqlite.transaction(()=>{
      const plan = listedHistoricalPeople(list), chosen = plan.people.filter(p=>!off.has(p.key));
      if (data.token!==plan.token || !chosen.length) return {error:"登録する内容が変わりました。一覧を読み込み直してください"};
      const links = chosen.flatMap(p=>{
        let id = p.id;
        if (!id) {
          id = createPlayer({name:normalizeName(p.name),gender:p.gender},{historicalRosterPrivate:true,brief:true}).id;
          // 所属は原本で確かめた開催日の分だけを残し、現在の所属は推定しない。
          for (const {day,team} of teamsByDay(p.links)) {
            const next = new Date(Date.parse(day+"T00:00:00Z")+864e5).toISOString().slice(0,10);
            addAffiliation(id,{team,start_date:day,end_date:next,note:"大会原本で確認した当時の所属"});
          }
        }
        return p.links.map(l=>({...l,id}));
      });
      outcome = historicalReviewStore().linkPeople(links,actor,recordOp);
      if (outcome.error) throw rollback;
      return {...outcome,created:chosen.filter(p=>!p.id).length};
    }).immediate();
  } catch (err) {
    if (err===rollback) return outcome;
    throw err;
  }
}
function saveHistoricalBulkIdentity(tid,event,matchId,data,actor) {
  const store = historicalReviewStore();
  const save = input=>store.bulkIdentity(tid,event,matchId,input,actor,recordOp);
  if (data.preview!==true && data.results_token===undefined) return save(data);
  const out = saveHistoricalIdentityAndResults(tid,data,actor,save);
  return out.error || data.preview===true ? out : {...out,ledger:store.getLedger(tid,event)};
}
// IDがそろい、勝者が決まっている対戦を大会単位でまとめて登録する。確認では内容を返すだけで保存しない。
function registerHistoricalDecided(tid,data,actor) {
  const rollback = new Error("確認だけで終える");
  let outcome;
  try {
    return sqlite.transaction(()=>{
      const events = sqlite.prepare("SELECT DISTINCT event FROM historical_review_candidates WHERE tournament_id=? ORDER BY event").pluck().all(tid);
      const {rows,held,token} = historicalReviewStore().advanceDecided(tid,events.map(event=>[event,null]),actor,data.preview===true ? null : recordOp);
      if (data.preview===true) outcome = {results:rows,held,results_token:token};
      else if (data.attested!==true || token!==data.results_token) outcome = {error:"登録する試合が変わりました。もう一度確認してください"};
      else return {results:rows,held};
      throw rollback;
    }).immediate();
  } catch (err) {
    if (err===rollback) return outcome;
    throw err;
  }
}
function _readPlayerMatch(e) {
  try { const o = JSON.parse((e && e.player_match) || "{}"); return o && typeof o === "object" ? o : {}; }
  catch (_) { return {}; }
}
function _applyEntrantPlayerMatch(entrantId, persons, pool, requiresConfirmation = false, schoolMatch) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return null;
  const prev = _readPlayerMatch(e);
  const out = { at: new Date().toISOString() };
  if (requiresConfirmation || prev.requires_confirmation) out.requires_confirmation = true;
  ["p1", "p2"].forEach((slot, i) => {
    const p = persons[i];
    if (!p || !p.name) return;
    if (prev[slot] && PLAYER_MATCH_DONE.has(prev[slot].status)) { out[slot] = prev[slot]; return; }   // 人の判断は上書きしない
    const linked = i === 0 ? e.player_id : e.partner_player_id;
    const school = !linked && schoolMatch?.({ ...p, furigana: p.furi, team: i === 0 ? e.team : e.partner_team });
    if (school?.player_id) {
      const field = i === 0 ? "team" : "partner_team";
      sqlite.prepare(`UPDATE entrants SET ${field}=? WHERE id=?`).run(school.team, entrantId);
      linkEntrantToPlayer(entrantId, school.player_id, i === 1);
      out[slot] = { status: "linked", player_id: school.player_id, reason: "氏名・ふりがな・中学校が一致",
        name: normalizeName(p.name), furigana: String(p.furi || "").trim(), first_time: _firstTimeOf(p) };
      return;
    }
    const r = matchPersonToPlayers(p, pool);
    if (r.status === "none") return;
    if (out.requires_confirmation && r.status === "matched") {
      r.status = "review";
      r.reason = schoolMatch ? "中学校と選手を確認してください" : "氏名とふりがなが一致・本人確認待ち";
      delete r.player_id;
    }
    out[slot] = Object.assign({ name: normalizeName(p.name), furigana: String(p.furi || "").trim() }, r);
    if (r.status === "matched" && !linked) linkEntrantToPlayer(entrantId, r.player_id, i === 1);
  });
  sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(JSON.stringify(out), entrantId);
  return out;
}
// 既存の申込をもう一度照合する(選手DBを取り込んだ後など)。人が判断済みの枠は変えない。
function rematchTournamentPlayers(tournamentId) {
  const rows = sqlite.prepare(`SELECT * FROM entrants WHERE tournament_id=? AND status!='cancelled'
    AND (team_members IS NULL OR team_members='')`).all(tournamentId);
  const pool = _loadPlayerMatchPool();
  const tournament = stmts.getTournament.get(tournamentId);
  const schools = tournament && _entrySchoolResolver(tournament);
  let n = 0;
  for (const e of rows) {
    const pm = _readPlayerMatch(e);
    const persons = [
      { name: e.name, furi: (pm.p1 && pm.p1.furigana) || "", first_time: pm.p1 && pm.p1.first_time },
      e.is_doubles ? { name: e.partner_name, furi: (pm.p2 && pm.p2.furigana) || "", first_time: pm.p2 && pm.p2.first_time } : null,
    ];
    if (!e.player_match) continue;   // 申込時の読みが残っていない行(旧申込)は推定の読みで照合しない
    const middle = !!schools?.enabled(e.event);
    if (middle && e.status === "rejected") continue;
    _applyEntrantPlayerMatch(e.id, persons, pool, middle, middle ? schools.person : undefined);
    n++;
  }
  return { ok: true, rematched: n };
}
// 選手登録台帳(data/選手登録/tools/registry.json・git管理外)を選手DBへ取り込む。
// 台帳の6桁IDを player_no にし、統合した書き間違いを別名に入れる。既存の選手とは
// 「漢字(旧字・空白を畳む)一致が1人だけ、かつふりがなが食い違わない」ときだけ結び付け、
// 2人以上いる・読みが違うときは取り込まず報告する(誤統合しない。判断は人)。
// opts.apply=false(既定)は書き込まずに結果だけ返す。
function importPlayerRegistry(registry, opts) {
  opts = opts || {};
  const players = (registry && registry.players) || {};
  const G = { "男": "male", "女": "female" };
  const C = { "一般": "general", "中学": "middle", "中学生": "middle", "高校": "high", "高校生": "high", "小学": "elementary", "小学生": "elementary" };
  const out = { total: 0, linked: 0, created: 0, already: 0, aliases_added: 0, furigana_filled: 0, skipped: [] };
  const run = () => {
    const pool = _loadPlayerMatchPool();
    const byNo = new Map(pool.rows.filter(r => r.player_no).map(r => [r.player_no, r]));
    for (const no of Object.keys(players)) {
      const p = players[no];
      if (!/^\d{6}$/.test(no) || !p || !p.name) { out.skipped.push({ no, reason: "番号または氏名が不正" }); continue; }
      out.total++;
      const key = _playerNameKey(p.name);
      const aliasesOf = (row) => {
        const have = new Set([_playerNameKey(row ? row.name : p.name), ...(row ? _parseAliases(row.name_aliases).map(_playerNameKey) : [])]);
        const add = [];
        (Array.isArray(p.keys) ? p.keys : []).forEach(k => { const kk = _playerNameKey(k); if (kk && !have.has(kk)) { have.add(kk); add.push(String(k)); } });
        return add;
      };
      let row = byNo.get(no) || null;
      if (row) out.already++;
      else {
        const cands = (pool.byKey.get(key) || []).filter(r => !r.player_no);
        const furi = _normFuri(p.furigana);
        const fit = cands.filter(r => !furi || !r._furi || r._furi === furi);
        if (fit.length > 1) { out.skipped.push({ no, name: p.name, reason: "同じ漢字の選手が複数(人が判断)" }); continue; }
        if (cands.length && !fit.length) { out.skipped.push({ no, name: p.name, reason: "同じ漢字で読みが違う選手がいる(人が判断)" }); continue; }
        if (fit.length === 1) {
          row = fit[0];
          out.linked++;
          if (opts.apply) sqlite.prepare("UPDATE players SET player_no=? WHERE id=?").run(no, row.id);
        } else {
          out.created++;
          if (opts.apply) {
            const np = createPlayer({ name: p.name, furigana: p.furigana || "", team: p.main_team || "",
              gender: G[p.gender] || "male", category: C[p.category] || "general", _allowAnyName: true });
            sqlite.prepare("UPDATE players SET player_no=? WHERE id=?").run(no, np.id);
            row = sqlite.prepare("SELECT * FROM players WHERE id=?").get(np.id);
          }
        }
      }
      if (!row) continue;
      const add = aliasesOf(row);
      if (add.length) {
        out.aliases_added += add.length;
        if (opts.apply) sqlite.prepare("UPDATE players SET name_aliases=? WHERE id=?").run(JSON.stringify([..._parseAliases(row.name_aliases), ...add]), row.id);
      }
      if (p.furigana && !String(row.furigana || "").trim()) {
        out.furigana_filled++;
        if (opts.apply) sqlite.prepare("UPDATE players SET furigana=? WHERE id=?").run(p.furigana, row.id);
      }
    }
  };
  if (opts.apply) sqlite.transaction(run)(); else run();
  out.applied = !!opts.apply;
  return out;
}
// 選手登録台帳(registry.json)と本番の選手DBを統合する(2026-11-15 オーナー指示)。
// 台帳を優先: 同一人物は台帳の氏名・ふりがな・所属・性別・区分で更新し、本番側の旧表記は別名・所属履歴に残す。
// 氏名の主表記(旧字・空白を畳む)が一致しても、読みに相違がある、所属が異なる、
// 別の選手番号が付くなどの場合は変更せず、hold で運営者の確認に回す。
// 本番にしかいない選手は残して選手番号だけ振る。削除はしない。統合は mergePlayers(リダイレクト・取消可)。
// 既定は書き込まない(dry run)。opts.apply=true で1トランザクションで実行。
const _REG_GENDER = { "男子": "male", "男": "male", "女子": "female", "女": "female" };
const _REG_CATEGORY = { "一般": "general", "中学": "middle", "中学生": "middle", "高校": "high", "高校生": "high", "小学": "elementary", "小学生": "elementary" };
// 選手登録リスト(Excel)の「選手一覧」シートを registry.json と同じ形に直す。
// rows は1行目が見出しの2次元配列。別名は「 / 」区切り。見出しが無ければ error を返す。
function registryFromSheetRows(rows) {
  const head = (rows && rows[0] || []).map(v => String(v == null ? "" : v).trim());
  const col = (n) => head.indexOf(n);
  const c = { no: col("選手ID"), name: col("氏名"), furi: col("ふりがな"), team: col("メイン所属(記入)"),
    gender: col("性別"), cat: col("区分"), alias: col("別名(統合した表記)") };
  if (c.no < 0 || c.name < 0) return { error: "「選手一覧」シートに「選手ID」「氏名」の列が見つかりません" };
  const players = {};
  const v = (r, i) => i < 0 ? "" : String(r[i] == null ? "" : r[i]).trim();
  for (const r of rows.slice(1)) {
    const no = v(r, c.no).replace(/^(\d{1,5})$/, m => m.padStart(6, "0"));
    const name = v(r, c.name);
    if (!no && !name) continue;
    const alias = v(r, c.alias).split(/\s*[\/／]\s*/).map(x => x.trim()).filter(Boolean);
    players[no] = { name, keys: [name, ...alias], furigana: v(r, c.furi), main_team: v(r, c.team),
      gender: v(r, c.gender), category: v(r, c.cat) };
  }
  return { players };
}
function planPlayerRegistrySync(registry) {
  const players = (registry && registry.players) || {};
  const pool = _loadPlayerMatchPool();
  const meta = new Map(sqlite.prepare("SELECT id, created_at, gender, category FROM players WHERE merged_into IS NULL").all().map(r => [r.id, r]));
  const byNo = new Map(pool.rows.filter(r => r.player_no).map(r => [r.player_no, r]));
  const byMask = new Map();
  for (const row of pool.rows) for (const mask of _hanNameMasks(row.name)) {
    if (!byMask.has(mask)) byMask.set(mask, []);
    byMask.get(mask).push(row);
  }
  const plan = { merge: [], update: [], create: [], prod_only: [], hold: [], invalid: [] };
  const decided = [];
  for (const no of Object.keys(players)) {
    const p = players[no];
    if (!/^\d{6}$/.test(no) || !p || !String(p.name || "").trim()) { plan.invalid.push({ no, reason: "番号または氏名が不正" }); continue; }
    const hold = (candidates, fit = []) => plan.hold.push({ no, name: p.name, furigana: p.furigana || "", team: p.main_team || "",
      fit: fit.map(r => r.id), candidates: candidates.map(({ row, reason }) =>
        ({ id: row.id, name: row.name, furigana: row.furigana || "", team: row.team || "", branch: row.branch || "", reason })) });
    const masks = _hanNameMasks(p.name);
    const primary = _playerNameKey(p.name);
    if (byNo.has(no)) {
      const row = byNo.get(no);
      const differentName = primary !== _playerNameKey(row.name);
      if (differentName || _teamDiff(p.main_team, row.team)) {
        hold([{ row, reason: differentName ? "同じ選手番号で氏名が違う" : "所属クラブが違う" }]);
      } else decided.push({ no, p, rows: [row], bad: [] });
      continue;
    }
    const keys = new Set([p.name, ...(Array.isArray(p.keys) ? p.keys : [])].map(_playerNameKey).filter(Boolean));
    const cands = [];
    keys.forEach(k => (pool.byKey.get(k) || []).forEach(r => { if (!cands.includes(r)) cands.push(r); }));
    const furi = _normFuri(p.furigana);
    const fit = [], bad = [];
    for (const r of cands) {
      if (primary !== _playerNameKey(r.name)) { bad.push({ row: r, reason: "台帳の別名とは一致するが氏名が違う" }); continue; }
      if (r.player_no && r.player_no !== no) { bad.push({ row: r, reason: "別の選手番号が付いている" }); continue; }
      if (_teamDiff(p.main_team, r.team)) { bad.push({ row: r, reason: "所属クラブが違う" }); continue; }
      if (furi && r._furi && r._furi !== furi) { bad.push({ row: r, reason: "同じ漢字で読みが違う" }); continue; }
      fit.push(r);
    }
    if (!cands.length) for (const row of new Set(masks.flatMap(mask => byMask.get(mask) || []))) {
      if (primary !== _playerNameKey(row.name)) bad.push({ row, reason: "氏名の漢字が一字違う" });
    }
    if (bad.length) hold(bad, fit);
    else decided.push({ no, p, rows: fit, bad });
  }
  // 1人の本番選手を2つ以上の台帳番号が取り合ったら、その全員を保留
  const claim = new Map();
  decided.forEach(d => d.rows.forEach(r => claim.set(r.id, (claim.get(r.id) || 0) + 1)));
  const heldRows = new Set(plan.hold.flatMap(h => h.candidates.map(c => c.id).concat(h.fit)));
  for (const d of decided) {
    if (d.rows.some(r => claim.get(r.id) > 1 || heldRows.has(r.id))) {
      plan.hold.push({ no: d.no, name: d.p.name, furigana: d.p.furigana || "", team: d.p.main_team || "", fit: [],
        candidates: d.rows.map(r => ({ id: r.id, name: r.name, furigana: r.furigana || "", team: r.team || "", reason: "別の台帳行でも候補または保留になっている" })) });
      d.rows.forEach(r => heldRows.add(r.id));
      continue;
    }
    if (!d.rows.length) plan.create.push({ no: d.no, p: d.p });
    else {
      const rows = d.rows.slice().sort((a, b) => String(meta.get(a.id).created_at || "").localeCompare(String(meta.get(b.id).created_at || "")) || a.id.localeCompare(b.id));
      if (rows.length > 1) plan.merge.push({ no: d.no, survivor: rows[0].id, dups: rows.slice(1).map(r => r.id) });
      plan.update.push({ no: d.no, p: d.p, id: rows[0].id });
    }
  }
  const used = new Set(decided.flatMap(d => d.rows.map(r => r.id)));
  pool.rows.forEach(r => { if (!used.has(r.id) && !heldRows.has(r.id)) plan.prod_only.push({ id: r.id, has_no: !!r.player_no }); });
  // 保留の候補に挙がった本番選手は、他の台帳番号で確定していなければ番号を振らずに残す
  plan.held_rows = [...heldRows];
  return plan;
}
function syncPlayerRegistry(registry, opts) {
  opts = opts || {};
  const plan = planPlayerRegistrySync(registry);
  const out = { merged_pairs: plan.merge.reduce((n, m) => n + m.dups.length, 0), merge_groups: plan.merge.length,
    updated: plan.update.length, created: plan.create.length, prod_only: plan.prod_only.length,
    hold: plan.hold.length, held_prod_rows: plan.held_rows.length, invalid: plan.invalid.length,
    changes: { name: 0, furigana: 0, team: 0, gender: 0, category: 0, aliases: 0 }, applied: !!opts.apply };
  out.plan = plan;
  if (!opts.apply) return out;
  const today = new Date().toISOString().slice(0, 10);
  const run = () => {
    for (const m of plan.merge) for (const dup of m.dups) {
      const r = mergePlayers(m.survivor, dup, { operator: opts.operator || "registry" });
      if (r && r.error) throw new Error("統合に失敗: " + r.error);
    }
    for (const u of plan.update) {
      const row = sqlite.prepare("SELECT * FROM players WHERE id=?").get(u.id);
      const p = u.p;
      const aliases = _parseAliases(row.name_aliases);
      const have = new Set([_playerNameKey(p.name), ...aliases.map(_playerNameKey)]);
      const addAlias = (n) => { const k = _playerNameKey(n); if (k && !have.has(k)) { have.add(k); aliases.push(String(n)); out.changes.aliases++; } };
      addAlias(row.name);
      (Array.isArray(p.keys) ? p.keys : []).forEach(addAlias);
      const next = {
        name: p.name,
        furigana: String(p.furigana || "").trim() || row.furigana || "",
        team: String(p.main_team || "").trim() || row.team || "",
        gender: _REG_GENDER[p.gender] || row.gender,
        category: _REG_CATEGORY[p.category] || row.category,
      };
      ["name", "furigana", "team", "gender", "category"].forEach(k => { if (String(next[k] || "") !== String(row[k] || "")) out.changes[k]++; });
      updatePlayer(u.id, next);
      sqlite.prepare("UPDATE players SET player_no=?, name_aliases=? WHERE id=?").run(u.no, aliases.length ? JSON.stringify(aliases) : "", u.id);
      // 所属が変わったら旧所属を締めて新所属を積む(上書きしない #298)
      if (normalizeTeam(next.team) !== normalizeTeam(row.team) && String(next.team).trim()) {
        const ended = sqlite.prepare("UPDATE affiliations SET end_date=? WHERE player_id=? AND COALESCE(end_date,'')=''").run(today, u.id).changes;
        // 履歴が無い選手(#298以前の登録)は、旧所属を締めた1件として残す
        if (!ended && String(row.team || "").trim()) addAffiliation(u.id, { team: row.team, end_date: today, note: "台帳統合前の所属" });
        addAffiliation(u.id, { team: next.team, start_date: today, note: "選手登録台帳" });
      } else if (String(next.team).trim() && !sqlite.prepare("SELECT 1 FROM affiliations WHERE player_id=? LIMIT 1").get(u.id)) {
        addAffiliation(u.id, { team: next.team });
      }
    }
    for (const c of plan.create) {
      const p = c.p;
      const np = createPlayer({ name: p.name, furigana: p.furigana || "", team: p.main_team || "",
        gender: _REG_GENDER[p.gender] || "male", category: _REG_CATEGORY[p.category] || "", _allowAnyName: true });
      const al = (Array.isArray(p.keys) ? p.keys : []).filter(k => _playerNameKey(k) !== _playerNameKey(p.name));
      sqlite.prepare("UPDATE players SET player_no=?, name_aliases=? WHERE id=?").run(c.no, al.length ? JSON.stringify(al) : "", np.id);
    }
    for (const r of plan.prod_only) if (!r.has_no) sqlite.prepare("UPDATE players SET player_no=? WHERE id=?").run(_genPlayerNo(), r.id);
  };
  sqlite.transaction(run)();
  return out;
}
function _genPlayerNo() {
  const has = sqlite.prepare("SELECT 1 FROM players WHERE player_no=?");
  for (let i = 0; i < 200; i++) {
    const no = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    if (!has.get(no) && !sqlite.prepare("SELECT 1 FROM app_kv WHERE k=?").get("issued_player_no:"+no)) {
      sqlite.prepare("INSERT INTO app_kv(k,v) VALUES (?,'1')").run("issued_player_no:"+no);
      return no;
    }
  }
  throw new Error("選手番号を発番できませんでした");
}

function issuePlayerNumber(id) {
  // 現在の番号の確認、欠番の予約、割り当てを同じ書き込みロック内で行う。
  const result = sqlite.transaction(() => {
    const player = stmts.getPlayer.get(id);
    if (!player) return { error: "選手が見つかりません", code: "not_found" };
    if (player.merged_into) return { error: "統合済みの選手には発行できません", code: "merged" };
    if (player.player_no) return { player_no: player.player_no, issued: false };
    const number = _genPlayerNo();
    sqlite.prepare("UPDATE players SET player_no=? WHERE id=?").run(number, id);
    return { player_no: number, issued: true };
  }).immediate();
  if (result.issued) _suggestCache.at = 0;
  return result;
}

// 要確認・新規候補の一覧(管理画面)。summary は状態ごとの件数。
function getPlayerMatchReview(tournamentId) {
  const rows = sqlite.prepare(`SELECT id, event, name, team, partner_name, partner_team, region, partner_region,
      is_doubles, player_id, partner_player_id, player_match, submission_id
    FROM entrants WHERE tournament_id=? AND status!='cancelled' AND player_match<>''
    ORDER BY event, applied_at, id`).all(tournamentId);
  const summary = { matched: 0, review: 0, new: 0, linked: 0, created: 0, dismissed: 0 };
  const items = [];
  for (const e of rows) {
    const pm = _readPlayerMatch(e);
    ["p1", "p2"].forEach(slot => {
      const m = pm[slot];
      if (!m || !m.status) return;
      if (summary[m.status] != null) summary[m.status]++;
      items.push({ entrant_id: e.id, slot, event: e.event, status: m.status, reason: m.reason || "",
        name: m.name || (slot === "p1" ? e.name : e.partner_name), furigana: m.furigana || "",
        team: slot === "p1" ? e.team : e.partner_team, region: slot === "p1" ? e.region : e.partner_region,
        first_time: m.first_time || "", player_id: slot === "p1" ? e.player_id : e.partner_player_id,
        candidates: m.candidates || [] });
    });
  }
  return { summary, items };
}
// 人の判断を反映する。action: link(既存の選手に付ける) / create(新規登録) / dismiss(照合しない) / reopen。
function resolveEntrantPlayerMatch(entrantId, slot, action, opts) {
  opts = opts || {};
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "申込が見つかりません", status: 404 };
  if (slot !== "p1" && slot !== "p2") return { error: "slot が不正です" };
  const isPartner = slot === "p2";
  if (isPartner && !e.is_doubles) return { error: "ダブルスではありません" };
  const pm = _readPlayerMatch(e);
  const m = pm[slot] || { name: isPartner ? e.partner_name : e.name, furigana: "" };
  const name = m.name || (isPartner ? e.partner_name : e.name);
  const furi = String(m.furigana || (isPartner ? e.partner_furigana : e.furigana) || "").trim();
  let player = null;
  const tx = sqlite.transaction(() => {
    if (action === "link") {
      const pid = resolvePlayerId(String(opts.player_id || ""));
      player = pid ? sqlite.prepare("SELECT * FROM players WHERE id=? AND merged_into IS NULL").get(pid) : null;
      if (!player) throw Object.assign(new Error("選手が見つかりません"), { status: 404 });
      // 登録に読みが無ければ申込の読みで補う。違う表記で申し込まれたら別名として残し、次回から自動一致させる。
      if (!String(player.furigana || "").trim() && furi) {
        sqlite.prepare("UPDATE players SET furigana=?, updated_at=datetime('now','localtime') WHERE id=?").run(furi, player.id);
      }
      const key = _playerNameKey(name);
      const aliases = _parseAliases(player.name_aliases);
      if (key && key !== _playerNameKey(player.name) && !aliases.some(a => _playerNameKey(a) === key)) {
        aliases.push(normalizeName(name));
        sqlite.prepare("UPDATE players SET name_aliases=? WHERE id=?").run(JSON.stringify(aliases), player.id);
      }
      const tournament = stmts.getTournament.get(e.tournament_id);
      const schools = tournament && _entrySchoolResolver(tournament);
      if (schools?.enabled(e.event)) {
        const field = isPartner ? "partner_team" : "team";
        const school = schools.person({ name, team: e[field], player_id: player.id });
        if (school?.player_id === player.id) sqlite.prepare(`UPDATE entrants SET ${field}=? WHERE id=?`).run(school.team, entrantId);
      }
      linkEntrantToPlayer(entrantId, player.id, isPartner);
      pm[slot] = Object.assign({}, m, { status: "linked", player_id: player.id, by: String(opts.by || "").slice(0, 40) });
    } else if (action === "create") {
      const _eg = _eventGender(e.event);
      const g = (_eg === "male" || _eg === "female") ? _eg : (isPartner ? (e.partner_gender || e.gender || "male") : (e.gender || "male"));
      player = createPlayer({ name, team: isPartner ? e.partner_team : e.team, branch: isPartner ? e.partner_region : e.region,
        gender: g, category: e.category, furigana: furi });
      // 新規番号はcreatePlayerで確定済み。ここで振り直さない。
      linkEntrantToPlayer(entrantId, player.id, isPartner);
      pm[slot] = Object.assign({}, m, { status: "created", player_id: player.id, by: String(opts.by || "").slice(0, 40) });
    } else if (action === "dismiss") {
      pm[slot] = Object.assign({}, m, { status: "dismissed", by: String(opts.by || "").slice(0, 40) });
    } else if (action === "reopen") {
      linkEntrantToPlayer(entrantId, null, isPartner);
      pm[slot] = Object.assign({}, m, { status: "review", player_id: null });
    } else {
      throw Object.assign(new Error("action が不正です"), { status: 400 });
    }
    pm.at = new Date().toISOString();
    sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(JSON.stringify(pm), entrantId);
  });
  try { tx(); }
  catch (err) { return { error: err.message, status: err.status || 400 }; }
  return { ok: true, slot, match: pm[slot], player: player ? getPlayer(player.id) : null };
}

// ── 重複候補の「別人(統合しない)」判定 ──
function markPlayersNotSame(idA, idB, by) {
  const a = resolvePlayerId(String(idA || "")), b = resolvePlayerId(String(idB || ""));
  if (!a || !b || a === b) return { error: "選手を2人指定してください" };
  const have = id => sqlite.prepare("SELECT 1 FROM players WHERE id=?").get(id);
  if (!have(a) || !have(b)) return { error: "選手が見つかりません" };
  const [x, y] = [a, b].sort();
  sqlite.prepare("INSERT OR IGNORE INTO player_not_same (a, b, by) VALUES (?,?,?)").run(x, y, String(by || "").slice(0, 40));
  return { ok: true, a: x, b: y };
}
function unmarkPlayersNotSame(idA, idB) {
  const [x, y] = [String(idA || ""), String(idB || "")].sort();
  const r = sqlite.prepare("DELETE FROM player_not_same WHERE a=? AND b=?").run(x, y);
  return { ok: true, removed: r.changes };
}
function listPlayersNotSame() {
  const rows = sqlite.prepare(`SELECT n.a, n.b, n.by, n.created_at, pa.name AS a_name, pa.team AS a_team, pa.player_no AS a_no,
      pb.name AS b_name, pb.team AS b_team, pb.player_no AS b_no
    FROM player_not_same n LEFT JOIN players pa ON pa.id=n.a LEFT JOIN players pb ON pb.id=n.b
    ORDER BY n.created_at DESC LIMIT 500`).all();
  return { items: rows };
}

// ── 申込された選手の選手DBへの連携(プレビュー→適用) ──
// ・確定済みの申込(取消・却下・承認待ちを除く)の、個人戦・ダブルスの選手だけが対象(団体戦のメンバーは読みが無いので対象外)
// ・ふりがなが無い人は対象外(重複結合は「ふりがな+漢字の両方一致」だけという規則のため、読みの無い登録を増やさない)
// ・照合: 漢字+ふりがなが1人だけ一致=紐づけ / 登録が見つからず近い名前もない=新規登録 / 近い候補がある・出場歴ありと回答=人が判断
// ・統合(マージ)はしない。判断が要るものは既存の「選手照合」で人が決める
function planEntrantPlayerSync(tournamentId) {
  const rows = sqlite.prepare(`SELECT * FROM entrants WHERE tournament_id=? AND COALESCE(status,'confirmed')='confirmed'
    AND (team_members IS NULL OR team_members='')`).all(String(tournamentId || ""));
  const pool = _loadPlayerMatchPool();
  const t = stmts.getTournament.get(tournamentId);
  const schools = t && _entrySchoolResolver(t);
  const plan = { link: [], create: [], review: [], no_furigana: [], already: 0, team_skipped: 0 };
  const createGroups = new Map();
  for (const e of rows) {
    if (entrantMembers(e).length) { plan.team_skipped++; continue; }
    const pm = _readPlayerMatch(e);
    const slots = [{ slot: "p1", name: e.name, furi: (pm.p1 && pm.p1.furigana) || e.furigana || "", team: e.team, region: e.region, linked: e.player_id }];
    if (e.is_doubles && String(e.partner_name || "").trim()) {
      slots.push({ slot: "p2", name: e.partner_name, furi: (pm.p2 && pm.p2.furigana) || e.partner_furigana || "", team: e.partner_team, region: e.partner_region, linked: e.partner_player_id });
    }
    for (const s of slots) {
      if (s.linked) { plan.already++; continue; }
      if (pm[s.slot] && PLAYER_MATCH_DONE.has(pm[s.slot].status)) { plan.already++; continue; }   // 人が判断済み
      const item = { entrant_id: e.id, slot: s.slot, event: e.event, name: normalizeName(s.name), furigana: String(s.furi || "").trim(), team: s.team || "" };
      if (!_normFuri(s.furi)) { plan.no_furigana.push(item); continue; }
      const r = matchPersonToPlayers({ name: s.name, furi: s.furi, first_time: pm[s.slot] && pm[s.slot].first_time }, pool);
      const middle = !!schools?.enabled(e.event);
      const school = middle && schools.person({ ...s, furigana: pm[s.slot]?.furigana || "" });
      const id = middle ? school?.player_id : r.status === "matched" ? r.player_id : null;
      if (id) {
        const player = r.candidates.find(c => c.player_id === id) || stmts.getPlayer.get(id);
        plan.link.push({ ...item, team: school?.team || item.team, player_id: id, player_no: player?.player_no || "" });
        continue;
      }
      if (middle && r.status === "matched") {
        plan.review.push({ ...item, reason: "中学校と選手を確認してください", candidates: r.candidates });
        continue;
      }
      const fresh = (r.status === "new") || (r.status === "review" && !(r.candidates || []).length && (r.first_time !== "no"));
      if (fresh) {
        const key = _playerNameKey(s.name) + "|" + _normFuri(s.furi);
        if (!createGroups.has(key)) createGroups.set(key, { name: item.name, furigana: item.furigana, team: item.team, region: s.region || "", gender: "", category: e.category, slots: [] });
        createGroups.get(key).slots.push({ entrant_id: e.id, slot: s.slot, event: e.event });
        continue;
      }
      plan.review.push({ ...item, reason: r.reason || "", candidates: (r.candidates || []).slice(0, 3) });
    }
  }
  plan.create = [...createGroups.values()];
  return {
    ok: true,
    summary: { link: plan.link.length, create: plan.create.length, review: plan.review.length, no_furigana: plan.no_furigana.length,
      already: plan.already, team_skipped: plan.team_skipped },
    ...plan,
  };
}

// 適用: プレビューと同じ内容を作り直して、その場で反映する。expected が違えば(プレビュー後に変わった)中止。
// 呼び出し側(サーバー)が適用の直前にバックアップを取る。
function applyEntrantPlayerSync(tournamentId, opts) {
  opts = opts || {};
  const plan = planEntrantPlayerSync(tournamentId);
  const exp = opts.expected || {};
  if (exp.link != null && (exp.link !== plan.summary.link || exp.create !== plan.summary.create)) {
    return { error: "プレビューのあとで申込や選手DBが変わりました。もう一度プレビューしてから適用してください。", status: 409 };
  }
  let linked = 0, created = 0;
  const by = String(opts.by || "").slice(0, 40);
  const tx = sqlite.transaction(() => {
    for (const it of plan.link) {
      const r = resolveEntrantPlayerMatch(it.entrant_id, it.slot, "link", { player_id: it.player_id, by });
      if (r.error) throw Object.assign(new Error(r.error), { status: r.status || 400 });
      linked++;
    }
    for (const g of plan.create) {
      const first = g.slots[0];
      const r0 = resolveEntrantPlayerMatch(first.entrant_id, first.slot, "create", { by });
      if (r0.error) throw Object.assign(new Error(r0.error), { status: r0.status || 400 });
      created++;
      const pid = r0.player && r0.player.id;
      for (const s of g.slots.slice(1)) {
        const r = resolveEntrantPlayerMatch(s.entrant_id, s.slot, "link", { player_id: pid, by });
        if (r.error) throw Object.assign(new Error(r.error), { status: r.status || 400 });
      }
    }
  });
  try { tx(); } catch (e) { return { error: e.message, status: e.status || 400 }; }
  return { ok: true, linked, created, review_left: plan.summary.review, no_furigana: plan.summary.no_furigana };
}


function findCrossGroupDuplicates(tournamentId, prepared) {
  const rows = prepared ? prepared.rows.filter(e => !["cancelled", "rejected"].includes(e.status)) : sqlite.prepare(`SELECT e.*, s.team_name AS sub_team FROM entrants e
    LEFT JOIN entry_submissions s ON s.id = e.submission_id
    WHERE e.tournament_id = ? AND COALESCE(e.status,'confirmed') NOT IN ('cancelled','rejected')`).all(tournamentId);
  const nk = (n) => _foldNameVariants(_normName(n));
  const submittedTeam = e => prepared ? prepared.subTeam[e.submission_id] : e.sub_team;
  const groupOf = e => _foldNameVariants(_normName(e.submission_id ? (submittedTeam(e) || e.team) : e.team));
  // 1出場から人物を取り出す(団体戦はメンバー名だけ。ふりがなは無い)
  const persons = (e) => {
    if (e.is_doubles && e.partner_name) {
      return [{ name: e.name, furi: e.furigana }, { name: e.partner_name, furi: e.partner_furigana }];
    }
    const mem = entrantMembers(e);
    if (mem && mem.length) return mem.map(m => ({ name: m, furi: "" }));
    return [{ name: e.name, furi: e.furigana }];
  };
  const out = {};
  const add = (id, item) => {
    const list = out[id] = out[id] || [];
    if (!list.some(x => x.kind === item.kind && x.other_entrant_id === item.other_entrant_id && x.name === item.name)) list.push(item);
  };
  const byEvent = {};
  rows.forEach(e => { (byEvent[e.event] = byEvent[e.event] || []).push(e); });
  Object.keys(byEvent).forEach(ev => {
    const list = byEvent[ev];
    // 人物
    const byName = {};
    list.forEach(e => persons(e).forEach(p => {
      const k = nk(p.name);
      if (k.length < 2) return;
      (byName[k] = byName[k] || []).push({ e, name: normalizeName(p.name), furi: _normFuri(p.furi) });
    }));
    // 組(ダブルスの2人。順不同)
    const byPair = {};
    list.forEach(e => {
      if (!(e.is_doubles && e.partner_name)) return;
      const k = [nk(e.name), nk(e.partner_name)].sort().join("+");
      (byPair[k] = byPair[k] || []).push(e);
    });
    const pairHit = new Set();
    Object.keys(byPair).forEach(k => {
      const g = byPair[k];
      for (let i = 0; i < g.length; i++) for (let j = 0; j < g.length; j++) {
        if (i === j || groupOf(g[i]) === groupOf(g[j])) continue;
        const a = g[i], b = g[j];
        const furiOk = (x, y) => _normFuri(x) && _normFuri(y) ? _normFuri(x) === _normFuri(y) : null;
        // 組の2人それぞれのふりがなを、名前の対応で突き合わせる
        const am = { [nk(a.name)]: a.furigana, [nk(a.partner_name)]: a.partner_furigana };
        const bm = { [nk(b.name)]: b.furigana, [nk(b.partner_name)]: b.partner_furigana };
        const checks = Object.keys(am).map(n => furiOk(am[n], bm[n]));
        if (checks.some(c => c === false)) continue;     // 読みが違う=別人
        add(a.id, { kind: "pair", level: checks.every(c => c === true) ? "strong" : "name_only", event: ev,
          name: `${normalizeName(a.name)} / ${normalizeName(a.partner_name)}`,
          other_team: submittedTeam(b) || b.team || "", other_entrant_id: b.id });
        pairHit.add(a.id + "|" + b.id);
      }
    });
    Object.keys(byName).forEach(k => {
      const g = byName[k];
      for (let i = 0; i < g.length; i++) for (let j = 0; j < g.length; j++) {
        const a = g[i], b = g[j];
        if (a.e.id === b.e.id || groupOf(a.e) === groupOf(b.e)) continue;
        if (pairHit.has(a.e.id + "|" + b.e.id)) continue;   // 組として出したものは人物では重ねない
        let level = "name_only";
        if (a.furi && b.furi) { if (a.furi !== b.furi) continue; level = "strong"; }
        add(a.e.id, { kind: "person", level, event: ev, name: a.name,
          other_team: submittedTeam(b.e) || b.e.team || "", other_entrant_id: b.e.id });
      }
    });
  });
  return out;
}

// entrants の承認状態を遷移 (申込の正本は entrants / Phase1)。
function setEntrantStatus(entrantId, status) {
  if (!["pending", "confirmed", "rejected"].includes(status)) {
    return { error: "status は pending/confirmed/rejected" };
  }
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "申込が見つかりません" };
  entrantStmts.setStatus.run(status, entrantId);
  return { ok: true, id: entrantId, status };
}

function setEntrantSeed(entrantId, seed, opts) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "申込が見つかりません" };
  // 組番号は 0..9999 にクランプ(巨大値での bracketSize 爆発・打ち間違いを抑止。0=未設定)。
  const sd = Math.max(0, Math.min(9999, parseInt(seed) || 0));
  entrantStmts.setSeedById.run(sd, entrantId);
  // シード根拠を記録(説明責任)。opts 未指定なら 'manual' として最小限残す。
  if (opts) {
    sqlite.prepare(
      "UPDATE entrants SET seed_source=?, seed_reason=?, seed_set_by=?, seed_set_at=datetime('now','localtime') WHERE id=?"
    ).run(String(opts.source || "manual"), String(opts.reason || ""), String(opts.by || ""), entrantId);
  }
  return { ok: true, id: entrantId, seed: sd };
}

// 氏名が見つからない（新規登録可）場合と、同名だが本人が確定しない場合を区別する。
// 番号や申込で全員を確定できるときは、選手一覧を読まない。
function _seedPlayerLookup() {
  const byName = new Map();
  let loaded = false;
  function add(person) {
    const name = _normName(person.name);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(person);
  }
  function find(name, team) {
    if (!loaded) {
      stmts.getPlayersLite.all().forEach(add);
      loaded = true;
    }
    const same = byName.get(_normName(name));
    if (!same) return undefined;
    const exact = team ? same.filter(p => p.team === team) : [];
    return exact.length === 1 ? exact[0] : null;
  }
  return { find, add };
}

// シード自動提案: confirmed entrants を選手DB(Elo rating + 過去成績 achievements)に照合し、
// 客観スコア順にシード候補を提案する。自動確定はせず、運営が根拠を見て人手で採否を決める前提。
// by: 'elo' | 'achievements' | 'blend'(既定)。
function suggestSeeds(tournamentId, event, opts) {
  opts = opts || {};
  const by = opts.by === "elo" ? "elo" : opts.by === "achievements" ? "achievements" : "blend";
  const nowYear = new Date().getFullYear();
  const achStmt = sqlite.prepare("SELECT place, year FROM achievements WHERE player_id=?");
  const achScoreOf = (pid) => {
    let s = 0;
    for (const a of achStmt.all(pid)) {
      const w = a.place === 1 ? 150 : a.place === 2 ? 80 : a.place === 3 ? 40 : a.place <= 8 ? 15 : 0;
      const decay = Math.max(0, 1 - 0.25 * Math.max(0, nowYear - (parseInt(a.year) || nowYear)));
      s += w * decay;
    }
    return Math.round(s);
  };
  const entrants = entrantStmts.listByEvent.all(tournamentId, event)
    .filter(e => (e.status || "confirmed") === "confirmed");
  // 転校・改姓後も確認済みのIDを優先する。IDがない場合だけ氏名と所属で候補を絞る。
  // 全員の戦績を含む一覧を出場者ごとに作り直さない。
  const lookup = _seedPlayerLookup();
  const rows = entrants.map(e => {
    const p = e.player_id ? stmts.getPlayer.get(resolvePlayerId(e.player_id))
      : lookup.find(e.name || e.display_name, e.team);
    const rating = p ? (parseInt(p.rating) || 1500) : null;
    const ach = p ? achScoreOf(p.id) : 0;
    let score = null;
    if (p) {
      if (by === "elo") score = rating;
      else if (by === "achievements") score = ach;
      else score = rating + ach;          // blend
    }
    const basis = p
      ? [`R${rating}`, ach > 0 ? `成績${ach}pt` : ""].filter(Boolean).join("・")
      : "選手DB未照合";
    return { entrant_id: e.id, name: e.display_name || e.name, team: e.team || "", player_id: p ? p.id : null,
      rating, ach_score: ach, score, basis };
  });
  // 照合できた(score!=null)ものをスコア降順 → suggested_seed 1.. を付与。未照合は seed 0(末尾)。
  const matched = rows.filter(r => r.score != null).sort((a, b) => b.score - a.score);
  matched.forEach((r, i) => { r.suggested_seed = i + 1; });
  rows.filter(r => r.score == null).forEach(r => { r.suggested_seed = 0; });
  const ordered = matched.concat(rows.filter(r => r.score == null));
  return { by, event, count: rows.length, matched: matched.length, suggestions: ordered };
}

// スーパーシード: 登場ラウンド(entry_round)を設定。1=1回戦から(既定)、R=R回戦から登場。
// 標準配置生成時に 2^(entry_round-1) ラウンドぶん予選免除(BYE上がり)になる。
function setEntrantEntryRound(entrantId, entryRound) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "申込が見つかりません" };
  const r = Math.max(1, Math.min(10, parseInt(entryRound) || 1));
  sqlite.prepare("UPDATE entrants SET entry_round=? WHERE id=?").run(r, entrantId);
  return { ok: true, id: entrantId, entry_round: r };
}

// ── Phase4: データ品質 (種目名と gender/category の不整合・ふりがな欠落・氏名空 を検出) ──
// 自動推定や手入力のズレを本部が一覧で確認し、推定値で一括/個別修正できるようにする。
// 2026-07-16 追加検出4種(候補提示まで・確定は人=選手DBの掟):
//   duplicate_entry     同大会同種目に同一人物とみられる申込が複数(normalizeName+_normClub一致)
//   club_variant        同一所属とみられる表記ゆれ(_normClub同値グループに複数の生表記)
//   age_mismatch/birth_missing  年齢チェック種目(age_check.mode=birthdate)で区分の年齢範囲外/生年月日欠落
//   player_link_mismatch 連携先の選手DBの氏名と entrant 氏名が不一致(リンク先違いの疑い)
function findEntrantDataIssues(tournamentId, preparedRows) {
  const rows = preparedRows || sqlite.prepare(`SELECT * FROM entrants WHERE tournament_id=?`).all(tournamentId);
  const items = [];

  // 事前集計1: 重複申込(同種目内で 正規化氏名+正規化所属 が一致する組。rejected は除外)
  const dupKeyOf = (e) => String(e.event || "") + "\u0000" + normalizeName(e.name).replace(/\s/g, "") + "\u0000" + _normClub(e.team);
  const dupCount = {};
  for (const e of rows) {
    if (e.status === "rejected") continue;
    if (!e.name || !String(e.name).trim()) continue;
    dupCount[dupKeyOf(e)] = (dupCount[dupKeyOf(e)] || 0) + 1;
  }
  // 事前集計2: 所属表記ゆれ(大会全体で _normClub 同値グループに複数の生表記→多数派を提案)
  const clubForms = {};   // norm -> { 表記: 件数 }
  for (const e of rows) {
    const raw = String(e.team || "").trim();
    if (!raw) continue;
    const norm = _normClub(raw);
    if (!norm) continue;
    (clubForms[norm] = clubForms[norm] || {})[raw] = (clubForms[norm][raw] || 0) + 1;
  }
  const clubMajority = {};   // norm -> 多数派の生表記(複数表記がある場合のみ)
  for (const norm in clubForms) {
    const forms = Object.entries(clubForms[norm]);
    if (forms.length >= 2) clubMajority[norm] = forms.sort((a, b) => b[1] - a[1])[0][0];
  }
  // 事前集計3: 年齢チェック設定(種目名 → {asOf, cats})。age_check.mode==="birthdate" の種目のみ。
  const t = stmts.getTournament.get(tournamentId);
  const ageCfg = {};
  try {
    const evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []);
    (Array.isArray(evCfg) ? evCfg : []).forEach(c => {
      if (!c || !c.name || !c.age_check || c.age_check.mode !== "birthdate") return;
      const ac = c.age_check;
      const asOf = (ac.as_of && /^\d{4}-\d{2}-\d{2}/.test(String(ac.as_of))) ? String(ac.as_of).slice(0, 10) : fiscalAprilFirst(t.date);
      ageCfg[String(c.name)] = { asOf, cats: Array.isArray(c.entry_categories) ? c.entry_categories : [] };
    });
  } catch (_) {}

  const linkedPlayers = new Map();
  const linkedPlayer = id => {
    if (!linkedPlayers.has(id)) linkedPlayers.set(id, getPlayerRecord(id));
    return linkedPlayers.get(id);
  };
  for (const e of rows) {
    const evName = String(e.event || "");
    const inf = inferGenderCategory(evName, "", "");   // 種目名のみからの推定値
    const isTeam = isTeamEntrant(e);   // 種目名=団体 もしくはメンバー配列あり(唯一の判定に集約)
    const issues = [];

    // 性別: 種目名に明確な性別語があり entrant.gender と食い違う(mixed は対象外)
    const evHasGender = /男子|男性|女子|女性|混合|ミックス|mix/i.test(evName);
    if (evHasGender && inf.gender !== "mixed" && e.gender && e.gender !== "mixed" && e.gender !== inf.gender) {
      issues.push({ code: "gender_mismatch", field: "gender",
        label: `性別が種目(${inf.gender === "female" ? "女子" : "男子"})と不一致`, suggested: inf.gender });
    }
    // カテゴリ(区分): 種目名に学種があり entrant.category と食い違う
    const evHasCat = /高校|高等学校|中学|小学|大学|シニア|ジュニア|カデット|ホープス|カブ|バンビ|ユース|ラージ/.test(evName);
    if (evHasCat && inf.category !== "general" && e.category !== inf.category) {
      issues.push({ code: "category_mismatch", field: "category",
        label: `区分が種目(${inf.category})と不一致`, suggested: inf.category });
    }
    // ふりがな欠落(団体は対象外)。提案は「連携済み選手のふりがな」を最優先(選手DBで直したら伝播)、
    // 無ければ苗字辞書の推定。連携選手にふりがながあれば辞書に無い苗字でも一括修正で埋まる。
    if (!isTeam && (!e.furigana || !String(e.furigana).trim())) {
      let sug = "";
      if (e.player_id) { const pl = linkedPlayer(e.player_id); if (pl && pl.furigana) sug = pl.furigana; }
      if (!sug) sug = lookupFurigana(e.surname) || lookupFurigana(e.name) || "";
      issues.push({ code: "missing_furigana", field: "furigana",
        label: "ふりがな未設定(ふりがな順が崩れる)", suggested: sug });
    }
    // 氏名空
    if (!e.name || !String(e.name).trim()) {
      issues.push({ code: "missing_name", field: "name", label: "氏名が空", suggested: "" });
    }
    // 重複申込の疑い: 同種目に同一人物(正規化氏名+正規化所属が一致)が複数。該当全行に付与。
    // 一括修正は不可(どちらが正か機械では決められない=人が片方を削除/却下する)。
    if (e.status !== "rejected" && e.name && String(e.name).trim() && dupCount[dupKeyOf(e)] >= 2) {
      issues.push({ code: "duplicate_entry", field: "",
        label: `同一人物の重複申込の疑い(同種目に${dupCount[dupKeyOf(e)]}件)`, suggested: "" });
    }
    // 所属の表記ゆれ: 同一所属とみられるグループに複数の生表記→少数派の行に多数派表記を提案
    {
      const raw = String(e.team || "").trim();
      const norm = raw ? _normClub(raw) : "";
      if (norm && clubMajority[norm] && clubMajority[norm] !== raw) {
        issues.push({ code: "club_variant", field: "team",
          label: `所属の表記ゆれ(多数派は「${clubMajority[norm]}」)`, suggested: clubMajority[norm] });
      }
    }
    // 年齢チェック種目(生年月日基準)の再検証: 区分(division)の年齢範囲外/生年月日欠落。
    // 申込フォームは送信時に検証済みだが、Excel取込・申込後の種目/区分編集は素通りするため
    // ここで補足する。表示のみ(年齢制限は要項事項=一括修正しない)。団体・合計年齢区分は対象外。
    if (!isTeam && ageCfg[evName] && ageCfg[evName].asOf) {
      const { asOf, cats } = ageCfg[evName];
      const cat = cats.find(x => x && String(x.value || x.label) === String(e.division || ""));
      if (cat && !cat.combined && ((cat.min_age != null && cat.min_age !== "") || (cat.max_age != null && cat.max_age !== ""))) {
        let ex = null;
        try { ex = e.extra_json ? JSON.parse(e.extra_json) : null; } catch (_) {}
        const bd = ex && ex.birth_date;
        const age = bd ? ageAtDate(bd, asOf) : null;
        if (age == null) {
          issues.push({ code: "birth_missing", field: "",
            label: `年齢チェック種目なのに生年月日が未登録/不正(区分「${cat.short || cat.label || e.division}」)`, suggested: "" });
        } else {
          const tooYoung = cat.min_age != null && cat.min_age !== "" && age < parseInt(cat.min_age);
          const tooOld = cat.max_age != null && cat.max_age !== "" && age > parseInt(cat.max_age);
          if (tooYoung || tooOld) {
            issues.push({ code: "age_mismatch", field: "division",
              label: `区分「${cat.short || cat.label || e.division}」の年齢範囲外(基準日${asOf}時点 ${age}歳)`, suggested: "" });
          }
        }
      }
    }
    // 選手DB連携先の氏名不一致: player_id が指す選手と entrant の氏名が食い違う(リンク先違いの疑い)。
    // 修正は既存の連携UI(候補提示→人が確定)で行う。姓名の空白差は正規化して無視。
    if (!isTeam && e.player_id) {
      const pl = linkedPlayer(e.player_id);
      const eN = normalizeName(e.name).replace(/\s/g, "");
      const pN = pl ? normalizeName(pl.name).replace(/\s/g, "") : "";
      if (pl && eN && pN && eN !== pN) {
        issues.push({ code: "player_link_mismatch", field: "",
          label: `連携先の選手DB「${pl.name}」と氏名不一致(リンク先違いの疑い)`, suggested: "" });
      }
    }

    if (issues.length) {
      items.push({
        id: e.id, name: e.display_name || e.name || "", team: e.team || "",
        event: evName, gender: e.gender, category: e.category,
        furigana: e.furigana || "", division: e.division || "",
        status: e.status || "confirmed", issues,
      });
    }
  }
  const byEvent = {};
  const counts = {};
  for (const it of items) {
    byEvent[it.event] = byEvent[it.event] || { event: it.event, count: 0, codes: {} };
    byEvent[it.event].count++;
    for (const is of it.issues) {
      byEvent[it.event].codes[is.code] = (byEvent[it.event].codes[is.code] || 0) + 1;
      counts[is.code] = (counts[is.code] || 0) + 1;
    }
  }
  return { total: items.length, counts, by_event: Object.values(byEvent), items };
}

// 1件の entrant の特定フィールドだけを安全に修正(品質パネルの個別修正用)。
function fixEntrant(entrantId, fields) {
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "申込が見つかりません" };
  const allowed = ["gender", "category", "furigana", "team", "division", "name"];
  const patch = {};
  for (const k of allowed) if (fields && fields[k] !== undefined) patch[k] = fields[k];
  if (!Object.keys(patch).length) return { error: "更新項目がありません" };
  const updated = updateEntrant(entrantId, patch);
  if (!updated) return { error: "更新に失敗しました" };
  return { ok: true, id: entrantId,
    entrant: { gender: updated.gender, category: updated.category, furigana: updated.furigana, name: updated.name } };
}

// 検出された不整合を推定値で一括修正(チェックした種類のみ)。
// duplicate_entry/age_mismatch/birth_missing/player_link_mismatch は一括修正の対象外
// (機械では正解を決められない=人が個別に判断する。club_variant のみ opts.club でオプトイン)。
function bulkFixEntrantInference(tournamentId, opts) {
  opts = opts || {};
  const issues = findEntrantDataIssues(tournamentId);
  let fixed = 0;
  const changes = [];   // プレビュー用: 行ごとの 変更前 → 変更後
  const cur = sqlite.prepare("SELECT gender, category, furigana, team FROM entrants WHERE id=?");
  for (const it of issues.items) {
    if (opts.event && it.event !== opts.event) continue;   // 種目指定があればその種目だけ(表示件数とスコープを一致)
    const patch = {};
    for (const is of it.issues) {
      if (is.code === "gender_mismatch" && opts.gender !== false) patch.gender = is.suggested;
      if (is.code === "category_mismatch" && opts.category !== false) patch.category = is.suggested;
      if (is.code === "missing_furigana" && opts.furigana && is.suggested) patch.furigana = is.suggested;
      if (is.code === "club_variant" && opts.club && is.suggested) patch.team = is.suggested;
    }
    if (!Object.keys(patch).length) continue;
    if (opts.dry_run) {
      const before = cur.get(it.id) || {};
      changes.push({ id: it.id, name: it.name || "", event: it.event || "",
        fields: Object.keys(patch).map(f => ({ field: f, before: before[f] == null ? "" : String(before[f]), after: String(patch[f]) })) });
      continue;
    }
    updateEntrant(it.id, patch); fixed++;
  }
  if (opts.dry_run) return { ok: true, dry_run: true, count: changes.length, changes: changes.slice(0, 100) };
  return { ok: true, fixed };
}

// 申込フォームの必須項目設定の既定値。field_config 列が空('')の既存大会にこれを適用すると
// 現行フォームと完全一致する(後方互換の要)。連絡先(責任者名/メール/電話)は常に必須固定で載せない。
// 値は "required"|"optional"|"hidden" の3値。
// 項目キー → 既定の日本語ラベル(フォーム・スプレッドシート列の共通名)。主催者が field_meta.label で
// 上書きできる。ここが「項目名の単一の出どころ」= フォームの見出しとシート列名が必ず一致する。
const FIELD_LABELS = {
  team_name: "団体名", furigana: "ふりがな", player_team: "所属", grade: "学年",
  player_gender: "性別", birth_date: "生年月日", supervisor: "引率顧問", advisor: "顧問",
  coach: "コーチ", note: "備考", player_region: "支部", first_time: "出場経験", name_split: "氏名を姓・名に分ける",
  zendo_intent: "全道大会に出場する意思",
};
const DEFAULT_FIELD_CONFIG = {
  version: 2,
  fields: {
    team_name: "required",     // 団体名(責任者セクション)= 現行は必須
    furigana: "hidden",        // ふりがな(選手行)= 現行は未収集
    player_team: "optional",   // 選手ごとの所属 = 現行は任意入力
    grade: "hidden",           // 学年 = 現行は未収集
    player_gender: "hidden",   // 性別(選手申告)= 現行は未収集
    supervisor: "optional",    // 引率顧問 = 現行は任意(現行ラベル「引率顧問」を踏襲)
    advisor: "hidden",         // 顧問 = 新設。既定は非表示(現行フォームに無いため=後方互換)
    coach: "optional",         // コーチ = 現行は任意
    note: "optional",          // 通信欄 = 現行は任意
    name_split: "hidden",      // 氏名・ふりがなを姓/名に分けて聞く(選手登録つきの申込)。既定は従来の1欄
    player_region: "hidden",   // 選手ごとの支部 = 既定は非表示
    first_time: "hidden",      // 初めて出場する/出場したことがある = 既定は非表示(初出場=新規登録の候補)
    zendo_intent: "hidden",    // 全道大会に出場する意思(あり/なし)= 既定は非表示(全道の出場権が絡む大会だけONにする)
  },
  custom: [],                  // 主催者定義の自由項目
  event_overrides: {},         // 種目名 → {key:"required|optional|hidden"} の上書き
  // 項目ごとの付加設定(v2で新設)。fields は "required|optional|hidden" の文字列のまま据え置き、
  // 表示名・説明文・並び順などはここに分離する(既存の fst()/fstFor() を一切壊さないための構造)。
  // { key: { label?, help?, order? } }
  field_meta: {},
};

// 大会の field_config(JSON文字列 or object)を解決し DEFAULT_FIELD_CONFIG と浅くマージして返す。
// 空/壊れ/未指定は DEFAULT のディープコピーを返す(既存大会=現行挙動)。fields は既定に未指定キーを
// 補完しつつ大会側指定を優先する(未知キーも保持=将来の項目追加に耐える)。
function resolveFieldConfig(tournament) {
  const raw = tournament && tournament.field_config;
  let cfg = null;
  try { cfg = typeof raw === "string" ? (raw ? JSON.parse(raw) : null) : (raw || null); } catch { cfg = null; }
  if (!cfg || typeof cfg !== "object") {
    return { version: 2, fields: { ...DEFAULT_FIELD_CONFIG.fields }, custom: [], event_overrides: {}, field_meta: {} };
  }
  return {
    version: cfg.version || 1,
    fields: { ...DEFAULT_FIELD_CONFIG.fields, ...(cfg.fields || {}) },
    custom: Array.isArray(cfg.custom) ? cfg.custom : [],
    event_overrides: (cfg.event_overrides && typeof cfg.event_overrides === "object") ? cfg.event_overrides : {},
    field_meta: (cfg.field_meta && typeof cfg.field_meta === "object") ? cfg.field_meta : {},
  };
}

// 項目キーの表示名を解決する(field_meta.label > 既定の日本語ラベル > キー名)。
// フォームの見出しとスプレッドシートの列名は必ずこの関数を通す=両者がズレない。
function fieldLabelOf(cfg, key) {
  const meta = (cfg && cfg.field_meta && cfg.field_meta[key]) || null;
  const lbl = meta && typeof meta.label === "string" ? meta.label.trim() : "";
  return lbl || FIELD_LABELS[key] || String(key);
}

// field_config を保存前に検証・無害化する(クライアント/API から任意JSONが来る前提)。
// custom key を英数字_のみに制限し、属性インジェクション/querySelector 破綻/フォーム送信不能を防ぐ(F2/M2)。
// 不正キー・予約キー(構造フィールドと衝突)・重複・想定外 type/scope は捨てる。
function sanitizeFieldConfig(raw) {
  if (typeof raw === "string") { try { raw = raw ? JSON.parse(raw) : null; } catch { raw = null; } }
  if (!raw || typeof raw !== "object") return { version: 1, fields: {}, custom: [], event_overrides: {} };
  const KEY_RE = /^[A-Za-z0-9_]{1,40}$/;
  const STATE = new Set(["required", "optional", "hidden"]);
  // 選手行/相方/団体メンバー/区分の input 名と衝突しうるキーは予約(gather の取り違え防止)。
  const RESERVED = new Set(["name", "team", "furi", "furigana", "grade", "pgender", "gender",
    "n1", "n2", "t1", "t2", "m", "cust", "p", "pair", "ttdiv"]);
  const cleanStates = (obj) => {
    const o = {};
    if (obj && typeof obj === "object") for (const k of Object.keys(obj)) if (STATE.has(obj[k])) o[k] = obj[k];
    return o;
  };
  const seen = new Set();
  const custom = (Array.isArray(raw.custom) ? raw.custom : []).map(c => {
    if (!c || typeof c !== "object") return null;
    const key = String(c.key || "");
    if (!KEY_RE.test(key) || RESERVED.has(key) || seen.has(key)) return null;
    seen.add(key);
    const type = ["text", "select", "checkbox"].includes(c.type) ? c.type : "text";
    const scope = c.scope === "player" ? "player" : "submission";
    const out = { key, label: String(c.label || key).slice(0, 60), type, required: !!c.required, scope };
    if (type === "select") out.options = (Array.isArray(c.options) ? c.options : []).map(o => String(o).slice(0, 60)).slice(0, 30);
    // ── 項目の作り込み(v2) ──
    // help: 入力欄の下に出す説明文 / input: テキスト欄の入力制限(数字のみ・電話番号) /
    // maxlen: 文字数上限 / when: 表示条件(別の自由項目が入力/チェックされたとき、または特定の値のとき)
    if (typeof c.help === "string" && c.help.trim()) out.help = c.help.trim().slice(0, 200);
    if (type === "text" && ["number", "tel"].includes(c.input)) out.input = c.input;
    const ml = parseInt(c.maxlen);
    if (type === "text" && Number.isFinite(ml) && ml >= 1) out.maxlen = Math.min(ml, 300);
    if (c.when && typeof c.when === "object") {
      const wk = String(c.when.key || "");
      if (KEY_RE.test(wk) && wk !== key) {
        out.when = { key: wk };
        if (c.when.equals != null && String(c.when.equals) !== "") out.when.equals = String(c.when.equals).slice(0, 60);
      }
    }
    return out;
    // 自由項目の個数上限。1項目が集計シートの1列(ダブルスは2列)になるため、無制限に増やせると
    // 誤操作でシートが列だらけになる。実運用で足りる数として50に制限する。
  }).filter(Boolean).slice(0, 50);
  // 表示条件の参照先が実在しない(削除済み等)場合は条件を外す(=常に表示)。参照先の連鎖は
  // 1段のみ評価する仕様(A→B→Cの多段条件は作らない)なので循環の心配はない。
  {
    const keys = new Set(custom.map(c => c.key));
    custom.forEach(c => { if (c.when && !keys.has(c.when.key)) delete c.when; });
  }
  const overrides = {};
  if (raw.event_overrides && typeof raw.event_overrides === "object") {
    for (const ev of Object.keys(raw.event_overrides)) {
      const st = cleanStates(raw.event_overrides[ev]);
      if (Object.keys(st).length) overrides[String(ev).slice(0, 100)] = st;
    }
  }
  // 項目ごとの付加設定(v2)。既知キーのみ・長さ制限つきで受ける(任意JSON流入の遮断)。
  const meta = {};
  if (raw.field_meta && typeof raw.field_meta === "object") {
    for (const k of Object.keys(raw.field_meta)) {
      if (!KEY_RE.test(k)) continue;
      const m = raw.field_meta[k];
      if (!m || typeof m !== "object") continue;
      const o = {};
      if (typeof m.label === "string" && m.label.trim()) o.label = m.label.trim().slice(0, 60);
      if (typeof m.help === "string" && m.help.trim()) o.help = m.help.trim().slice(0, 200);
      if (m.order != null && Number.isFinite(parseInt(m.order))) o.order = Math.max(0, Math.min(999, parseInt(m.order)));
      if (Object.keys(o).length) meta[k] = o;
    }
  }
  return { version: 2, fields: cleanStates(raw.fields), custom, event_overrides: overrides, field_meta: meta };
}

// 生年月日(YYYY-MM-DD)から基準日(asOf, YYYY-MM-DD)時点の満年齢を返す。不正・範囲外は null。
// 純粋な文字列計算(Date を使わずタイムゾーン非依存)。
function ageAtDate(birth, asOf) {
  const bm = String(birth || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const am = String(asOf || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!bm || !am) return null;
  const by = +bm[1], bmo = +bm[2], bd = +bm[3];
  const ay = +am[1], amo = +am[2], ad = +am[3];
  // 暦として妥当か検証(2000-99-99 や 1977-02-29 のような不正日付を弾く=null)。
  const validDate = (y, mo, d) => {
    if (mo < 1 || mo > 12 || d < 1) return false;
    const dim = [31, ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return d <= dim[mo - 1];
  };
  if (!validDate(by, bmo, bd) || !validDate(ay, amo, ad)) return null;
  let age = ay - by;
  if (amo < bmo || (amo === bmo && ad < bd)) age--;
  return (age >= 0 && age < 150) ? age : null;
}
// 大会の「年度の4月1日」を大会日付から算出(学校年度: 4月開始)。年齢基準日として使う。
// 例: 2028-02-11 の大会 → 年度2027 → 基準日 2027-04-01。
function fiscalAprilFirst(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ""));
  if (!m) return "";
  const y = +m[1], mo = +m[2];
  return (mo >= 4 ? y : y - 1) + "-04-01";
}

// 年齢資格をサーバ側で再検証する(entry_categories の min_age/max_age・combined、consent_age)。
// age_check.mode==="birthdate" の種目のみ対象。満たさなければ日本語エラー、満たせば null。
// 自己申告の年齢で出場資格を見る(age_check.mode === "age")。
// 生年月日を聞かない大会向け。紙の申込用紙が「年齢」欄で運用されているとき、
// 用紙と違うものを聞くと転記のたびに食い違うので、用紙と同じ年齢を受け取って判定する。
// 記入済みの人だけを見る(空欄は人数チェック側の仕事)。
function _enforceSelfReportedAge(evName, ent, cfg) {
  const cats = Array.isArray(cfg.entry_categories) ? cfg.entry_categories : [];
  const cat = cats.find(x => x && String(x.value || x.label) === String(ent.division));
  if (!cat) return null;                       // 区分の指定が無い/未知 = 年齢の縛りが決まらない
  const lo = (cat.min_age != null && cat.min_age !== "") ? parseInt(cat.min_age) : null;
  const hi = (cat.max_age != null && cat.max_age !== "") ? parseInt(cat.max_age) : null;
  if (lo == null && hi == null) return null;
  const label = cat.short || cat.label || ent.division;
  const type = ent.type || "singles";
  const ex = (ent.extra_json && typeof ent.extra_json === "object") ? ent.extra_json : {};

  const check = (age, who) => {
    if (age == null || age === "" || isNaN(parseInt(age))) {
      return `${evName}: ${who}の年齢を入力してください`;
    }
    const a = parseInt(age);
    if (a < 0 || a > 120) return `${evName}: ${who}の年齢を正しく入力してください`;
    if (lo != null && a < lo) return `${evName}: ${who}は「${label}」の対象年齢(${lo}歳以上)ではありません(申告${a}歳)`;
    if (hi != null && a > hi) return `${evName}: ${who}は「${label}」の対象年齢(${hi}歳以下)ではありません(申告${a}歳)`;
    return null;
  };

  if (type === "doubles" || type === "mixed") {
    const players = Array.isArray(ex.players) ? ex.players : [];
    const n1 = String(ent.name1 || "").trim(), n2 = String(ent.name2 || "").trim();
    if (n1) { const e = check(ent.age1 != null ? ent.age1 : (players[0] || {}).age, "選手1"); if (e) return e; }
    if (n2) { const e = check(ent.age2 != null ? ent.age2 : (players[1] || {}).age, "選手2"); if (e) return e; }
    return null;
  }
  if (type === "team") {
    const md = Array.isArray(ent.members_detail) ? ent.members_detail : [];
    for (let i = 0; i < md.length; i++) {
      const m = md[i]; if (!m || !String(m.name || "").trim()) continue;
      const e = check(m.age, `メンバー${i + 1}(${m.name})`); if (e) return e;
    }
    return null;
  }
  if (!String(ent.name || "").trim()) return null;
  return check(ent.age != null ? ent.age : ex.age, String(ent.name).trim());
}

// 記入済みの行のみ検証(空行は弾かない)。asOf は大会年度の4/1。
function _enforceAgeEligibility(t, formData, entries) {
  let evCfg = [];
  try { evCfg = typeof t.event_config === "string" ? JSON.parse(t.event_config || "[]") : (t.event_config || []); }
  catch (_) { evCfg = []; }
  const cfgByName = {};
  (Array.isArray(evCfg) ? evCfg : []).forEach(c => { if (c && c.name) cfgByName[String(c.name)] = c; });
  for (const ent of entries) {
    const evName = String(ent.event || "").trim(); if (!evName) continue;
    const cfg = cfgByName[evName];
    const ac = cfg && cfg.age_check;
    if (!ac) continue;                               // 年齢チェック無効はスキップ
    if (ac.mode === "age") {
      // 紙の申込用紙が「年齢」欄で運用されている大会。生年月日ではなく自己申告の年齢で判定する。
      // 申告値なので厳密な確認はできないが、区分の取り違え(40歳未満がフォーティに入る等)は防げる。
      const err = _enforceSelfReportedAge(evName, ent, cfg);
      if (err) return err;
      continue;
    }
    if (ac.mode !== "birthdate") continue;
    // 基準日 = age_check.as_of(明示指定) → 大会年度の4/1(fiscalAprilFirst)。非ISO日付("未定"等)で
    // 解決できない場合は、記入済みの行を fail-closed で弾く(年齢制限種目に無審査で通さない)。
    const asOf = (ac.as_of && /^\d{4}-\d{2}-\d{2}/.test(String(ac.as_of))) ? String(ac.as_of).slice(0, 10) : fiscalAprilFirst(t.date);
    const cats = Array.isArray(cfg.entry_categories) ? cfg.entry_categories : [];
    const cat = cats.find(x => x && String(x.value || x.label) === String(ent.division));
    const type = ent.type || "singles";
    const ex = (ent.extra_json && typeof ent.extra_json === "object") ? ent.extra_json : {};
    const consentAge = (ac.consent_age != null && ac.consent_age !== "") ? parseInt(ac.consent_age) : null;

    const ageOf = (bd) => ageAtDate(bd, asOf);
    if (type === "doubles" || type === "mixed") {
      const n1 = String(ent.name1 || "").trim(), n2 = String(ent.name2 || "").trim();
      if (!n1 && !n2) continue;
      if (!asOf) return `${evName}: 年齢判定の基準日が未確定です。大会日付を設定するか大会本部にお問い合わせください`;
      const players = Array.isArray(ex.players) ? ex.players : [];
      const a1 = n1 ? ageOf(players[0] && players[0].birth_date) : null;
      const a2 = n2 ? ageOf(players[1] && players[1].birth_date) : null;
      if (n1 && a1 == null) return `${evName}: 選手1の生年月日を正しく入力してください`;
      if (n2 && a2 == null) return `${evName}: 選手2の生年月日を正しく入力してください`;
      if (cat && cat.combined) {
        // 合計年齢で判定(マスターズ混合等)。合計判定には2名の生年月日が必須(片名で下限を素通りさせない)。
        if (!(n1 && n2)) return `${evName}: 「${cat.short || cat.label}」は合計年齢で判定するため、2名の生年月日を入力してください`;
        const sum = a1 + a2;
        if (cat.min_age != null && cat.min_age !== "" && sum < parseInt(cat.min_age)) return `${evName}: 「${cat.short || cat.label}」は合計年齢${cat.min_age}歳以上が対象です(現在${sum}歳)`;
        if (cat.max_age != null && cat.max_age !== "" && sum > parseInt(cat.max_age)) return `${evName}: 「${cat.short || cat.label}」は合計年齢${cat.max_age}歳以下が対象です(現在${sum}歳)`;
      } else if (cat) {
        for (const [a, who] of [[a1, "選手1"], [a2, "選手2"]]) {
          if (a == null) continue;
          if (cat.min_age != null && cat.min_age !== "" && a < parseInt(cat.min_age)) return `${evName}: ${who}は「${cat.short || cat.label}」の対象年齢(${cat.min_age}歳以上)ではありません`;
          if (cat.max_age != null && cat.max_age !== "" && a > parseInt(cat.max_age)) return `${evName}: ${who}は「${cat.short || cat.label}」の対象年齢(${cat.max_age}歳以下)ではありません`;
        }
      }
      if (consentAge != null && ((a1 != null && a1 >= consentAge) || (a2 != null && a2 >= consentAge)) && !formData._consent) {
        return `${evName}: ${consentAge}歳以上の選手がいます。同意書提出の確認にチェックしてください`;
      }
    } else if (type !== "team") {
      const name = String(ent.name || "").trim(); if (!name) continue;
      if (!asOf) return `${evName}: 年齢判定の基準日が未確定です。大会日付を設定するか大会本部にお問い合わせください`;
      const age = ageOf(ex.birth_date);
      if (age == null) return `${evName}: 生年月日を正しく入力してください`;
      if (cat) {
        if (cat.min_age != null && cat.min_age !== "" && age < parseInt(cat.min_age)) return `${evName}: 「${cat.short || cat.label}」の対象年齢(${cat.min_age}歳以上)ではありません(現在${age}歳)`;
        if (cat.max_age != null && cat.max_age !== "" && age > parseInt(cat.max_age)) return `${evName}: 「${cat.short || cat.label}」の対象年齢(${cat.max_age}歳以下)ではありません(現在${age}歳)`;
      }
      if (consentAge != null && age >= consentAge && !formData._consent) {
        return `${evName}: ${consentAge}歳以上です。同意書提出の確認にチェックしてください`;
      }
    }
  }
  return null;
}

function updateEntrySettings(tournamentId, settings) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  // event_config を更新 (フォーム生成のフル種目データ)
  const evCfg = settings.event_config !== undefined
    ? settings.event_config
    : (t.event_config || "");
  // 受付ON でも「今回 event_config を明示的に渡していて有効種目ゼロ」なら受付ONにしない
  // (フォーム設定モーダルで種目0のまま受付ONにする穴を、作成経路と同じく編集経路でも塞ぐ)。
  // event_config 未指定(=受付フラグだけの切替。種目は別途管理済み)は既存挙動を維持し clamp しない。
  let _openFlag = settings.entries_open ? 1 : 0;
  if (_openFlag && settings.event_config !== undefined) {
    let _n = 0;
    try {
      const _p = typeof settings.event_config === "string"
        ? JSON.parse(settings.event_config || "[]") : (settings.event_config || []);
      if (Array.isArray(_p)) _n = _p.filter(e => {
        let x = e && e.name; while (x && typeof x === "object") x = x.name;
        return x != null && String(x).trim();
      }).length;
    } catch { _n = 0; }
    if (_n === 0) _openFlag = 0;
  }
  // field_config は event_config と同じ「明示指定時のみ更新」流儀。未指定なら既存値を維持
  // (受付フラグだけ切替のトグルパターンを壊さない)。保存前に sanitizeFieldConfig で無害化する。
  const fldCfg = settings.field_config !== undefined
    ? JSON.stringify(sanitizeFieldConfig(settings.field_config))
    : (t.field_config || "");
  sqlite.prepare(`
    UPDATE tournaments SET
      entries_open = ?,
      entry_deadline = ?,
      entry_deadline_time = ?,
      entry_capacity = ?,
      entry_options = ?,
      entry_max_events = ?,
      entry_payment_note = ?,
      entry_events = ?,
      event_config = ?,
      field_config = ?,
      category = ?,
      organizer = ?,
      entry_suggest_players = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    _openFlag,
    settings.entry_deadline || "",
    // 旧データの時刻は保持するが、新旧どちらも受付判定には使わない。
    settings.entry_deadline_time === undefined ? (t.entry_deadline_time || "") :
      (/^\d{1,2}:\d{2}$/.test(String(settings.entry_deadline_time || "").trim()) ? String(settings.entry_deadline_time).trim() : ""),
    settings.entry_capacity !== undefined
      ? Math.max(0, Math.min(99999, parseInt(settings.entry_capacity) || 0))
      : (t.entry_capacity || 0),
    // 有料オプションは field_config と同じ「明示指定時のみ更新」流儀(未指定なら既存値を維持)
    settings.entry_options !== undefined
      ? JSON.stringify(sanitizeEntryOptions(settings.entry_options))
      : (t.entry_options || ""),
    settings.entry_max_events !== undefined
      ? Math.max(0, Math.min(99, parseInt(settings.entry_max_events) || 0))
      : (t.entry_max_events || 0),
    // 参加料の案内文。明示指定時のみ更新(未指定なら既存値を維持)
    settings.entry_payment_note !== undefined
      ? String(settings.entry_payment_note || "").slice(0, 500)
      : (t.entry_payment_note || ""),
    JSON.stringify(settings.entry_events || []),
    typeof evCfg === "string" ? evCfg : JSON.stringify(evCfg || []),
    fldCfg,
    settings.category || t.category || "general",
    settings.organizer || t.organizer || "",
    settings.entry_suggest_players !== undefined ? (settings.entry_suggest_players ? 1 : 0) : (t.entry_suggest_players ? 1 : 0),
    tournamentId
  );
  return stmts.getTournament.get(tournamentId);
}

// 過去の全大会の event_config から種目を集約する (使用回数順)。
// 「これまで登録した大会の種目・カテゴリー」を新規作成の候補として再利用するための実績カタログ。
// date 降順で走査するので、同名種目は最新大会の料金・設定を採用する。
function getUsedEventsCatalog() {
  // 中止大会は「実績」から除外。料金は「開催済み(date<=今日)を優先し、その中で最新」を採用する。
  // これで料金打ち間違えの未来ドラフトが候補の表示料金を汚染しない(先に見た値=料金を保持するため)。
  const rows = sqlite.prepare(
    "SELECT event_config FROM tournaments " +
    "WHERE event_config IS NOT NULL AND event_config != '' AND status != 'cancelled' " +
    "ORDER BY (date != '' AND date <= date('now','localtime')) DESC, date DESC, created_at DESC"
  ).all();
  // 種目 name にオブジェクトが混入した壊れデータを文字列化する多重防御 (server.js _eventNameStr と同趣旨)
  const nameStr = (n) => { while (n && typeof n === "object") n = n.name; return n == null ? "" : String(n); };
  const map = new Map();   // 種目名(表記そのまま) → 集約データ
  for (const r of rows) {
    let cfg;
    try { cfg = JSON.parse(r.event_config); } catch { continue; }
    if (!Array.isArray(cfg)) continue;
    for (const e of cfg) {
      if (!e) continue;
      const name = nameStr(e.name).trim().slice(0, 100);   // createEntry と同じ100字上限で異常名を抑止
      if (!name) continue;
      const prev = map.get(name);
      if (prev) { prev.count++; continue; }   // 料金等は最新(先に見た)大会の値を保持
      map.set(name, {
        name,
        type: e.type || "singles",
        fee: parseInt(e.fee) || 0,
        fee_student: (e.fee_student != null && e.fee_student !== "") ? (parseInt(e.fee_student) || 0) : null,
        per_team: e.per_team || (e.type === "team" ? 6 : null),
        tie_format: e.tie_format || "",
        category: e.category || "",
        gender: e.gender || "",
        count: 1,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "ja"));
}

// 公開向け: 申込受付中の大会一覧
function getOpenTournaments() {
  return sqlite.prepare(`
    SELECT * FROM tournaments
    WHERE entries_open = 1
    ORDER BY date ASC, created_at DESC
  `).all().filter(t => !_entryClosedReason(t)).map(t => ({
    ...t,
    entry_events: t.entry_events ? safeJSON(t.entry_events, []) : [],
  }));
}

function safeJSON(s, def) {
  try { return JSON.parse(s); } catch { return def; }
}

// ═══════════════════════════════════════════════════════
// ブラケット JSON エクスポート / インポート
// ═══════════════════════════════════════════════════════
function exportBracket(tournamentId, event) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  const matches = opStmts.getBracketMatches.all(tournamentId, event);
  if (!matches.length) return null;

  // 途中登場のある表では1回戦の件数だけでは大きさを復元できない。
  const bracketSize = matches.reduce((n, m) => Math.max(n, 2 ** ((m.bracket_round || 1) +
    Math.ceil(Math.log2((m.bracket_pos || 0) + 1)))), 2);
  const entrants = new Map(sqlite.prepare(
    "SELECT id, entry_round, bracket_number, bracket_side FROM entrants WHERE tournament_id=? AND event=?"
  ).all(tournamentId, event).map(e => [e.id, e]));

  return {
    format: "tabletennis-bracket-v1",
    exported_at: new Date().toISOString(),
    tournament: {
      name: t.name, date: t.date, venue: t.venue,
      category: t.category || "", organizer: t.organizer || "",
      status: t.status || "",   // 進行中(ongoing)は編集不可の判定に使う
    },
    event,
    bracket_size: bracketSize,
    total_rounds: bracketSize ? Math.log2(bracketSize) : 0,
    matches: matches.map(m => ({
      id: m.id,
      bracket_round: m.bracket_round,
      bracket_pos: m.bracket_pos,
      round: m.round,
      match_no: m.match_no,
      status_raw: m.status,
      player1_name: m.player1_name || "",
      player1_team: m.player1_team || "",
      player2_name: m.player2_name || "",
      player2_team: m.player2_team || "",
      // 紙面ミラービュー用: 組換UI(シード設定)のentrant参照と「台N」注釈
      player1_entrant_id: m.player1_entrant_id || null,
      player2_entrant_id: m.player2_entrant_id || null,
      player1_bracket_number: entrants.get(m.player1_entrant_id)?.bracket_number || 0,
      player1_bracket_side: entrants.get(m.player1_entrant_id)?.bracket_side || "",
      player2_bracket_number: entrants.get(m.player2_entrant_id)?.bracket_number || 0,
      player2_bracket_side: entrants.get(m.player2_entrant_id)?.bracket_side || "",
      // 罫線ドラッグ用: 各選手の現在の登場回戦(1=通常/2=シード/3以上=スーパーシード)
      player1_entry_round: m.bracket_round === 1 ? (m.player1_entrant_id ? (entrants.get(m.player1_entrant_id)?.entry_round || 1) : 1) : 1,
      player2_entry_round: m.bracket_round === 1 ? (m.player2_entrant_id ? (entrants.get(m.player2_entrant_id)?.entry_round || 1) : 1) : 1,
      table_no: m.table_no || 0,
      status: m.status,
      // 罫線の自由配線編集(relinkBracketMatch)用: 進出先(次の試合・スロット)。
      // 描画側(renderPaperBracket)がこれを辿って罫線を組み立てる(位置演算ではなく実配線を描く)。
      next_match_id: m.next_match_id || null,
      next_slot: m.next_slot || 1,
      match_label: m.match_label || "",
      result: m.status === "completed" && m.winner_name ? {
        winner_name: m.winner_name,
        loser_name: m.loser_name,
        winner_team: m.winner_team,
        loser_team: m.loser_team,
        winner_sets: m.winner_sets,
        loser_sets: m.loser_sets,
        sets: JSON.parse(m.sets_json || "[]"),
        ...(m.is_walkover && m.winner_name !== "BYE" && m.loser_name !== "BYE" ? { walkover: true } : {}),   // 棄権(不戦勝)の印。往復で保つ
      } : null,
    })),
  };
}

// ── エクセル風 枠グリッド用データ(トーナメント管理タブ Phase2) ──────────────
// 1回戦の各スロット(枠)を、その entrant_id 経由で entrant の全フィールドに結合して返す。
// グリッドはこの rows をそのまま行(シングル=1行/ダブルス=選手1・選手2の2サブ行)に描画し、
// セル編集を entrant 正本(PUT /entrants/:id)・seed・登場回戦へ振り分ける。
// matches には player1_entrant_id/player2_entrant_id が保存済(generateBracket/setBracketSlot)。
function getBracketGrid(tournamentId, event) {
  if (!event) return null;
  const all = opStmts.getBracketMatches.all(tournamentId, event);
  if (!all.length) return null;
  const round1 = all.filter(m => m.bracket_round === 1).sort((a, b) => (a.bracket_pos || 0) - (b.bracket_pos || 0));
  const bracketSize = round1.length * 2;
  const byId = new Map();
  entrantStmts.listByEvent.all(tournamentId, event).forEach(e => byId.set(e.id, e));
  const rowFor = (m, slot) => {
    const eid = slot === 1 ? m.player1_entrant_id : m.player2_entrant_id;
    const slotName = (slot === 1 ? m.player1_name : m.player2_name) || "";
    const slotTeam = (slot === 1 ? m.player1_team : m.player2_team) || "";
    const oppName = (slot === 1 ? m.player2_name : m.player1_name) || "";
    const e = eid ? byId.get(eid) : null;
    return {
      pos: m.bracket_pos || 0, slot, match_id: m.id,
      entrant_id: eid || null,
      updated_at: e ? (e.updated_at || "") : "",
      is_bye: slotName === "BYE",
      slot_name: slotName, slot_team: slotTeam,
      opponent: oppName === "BYE" ? "BYE" : oppName,
      match_status: m.status,
      // 編集用 entrant フィールド(無ければ空)
      is_doubles: e ? !!e.is_doubles : false,
      name: e ? (e.name || "") : "",
      surname: e ? (e.surname || "") : "",
      given_name: e ? (e.given_name || "") : "",
      furigana: e ? (e.furigana || "") : "",
      team: e ? (e.team || "") : slotTeam,
      seed: e ? (e.seed || 0) : 0,
      entry_round: e ? (e.entry_round || 1) : 1,
      partner_name: e ? (e.partner_name || "") : "",
      partner_surname: e ? (e.partner_surname || "") : "",
      partner_given_name: e ? (e.partner_given_name || "") : "",
      partner_team: e ? (e.partner_team || "") : "",
      partner_furigana: e ? (e.partner_furigana || "") : "",
      gender: e ? (e.gender || "") : "",
      partner_gender: e ? (e.partner_gender || "") : "",
      display_name: e ? (e.display_name || "") : slotName,
    };
  };
  const rows = [];
  round1.forEach(m => { rows.push(rowFor(m, 1)); rows.push(rowFor(m, 2)); });
  return {
    event, bracket_size: bracketSize,
    total_rounds: bracketSize ? Math.log2(bracketSize) : 0,
    rows,
  };
}

// entrant の現在の display_name/team を、その entrant が居る全 matches スロットの
// 非正規化列(player*_name/team)へ反映する。割当(entrant_id)・結果・進行状態は一切変えず
// name/team のみ更新(BYE枠は除外)。氏名/所属の編集を表ツリーへ波及させるために使う。
function syncEntrantsToBracket(tournamentId, event) {
  if (!event) return { error: "event が必要です" };
  const ents = entrantStmts.listByEvent.all(tournamentId, event);
  // スロットの非正規化名(player*_name/team)に加え、完了済み試合の winner/loser 名・所属も追従させる。
  // SQLite は単一 UPDATE の SET 右辺で「更新前」の列値を参照する。勝者/敗者の判定は winner_entrant_id
  // (完了時に保存される勝者の entrant_id)で行う: この entrant が勝者(winner_entrant_id=@eid)なら winner_*、
  // この entrant が居る(WHERE player*_entrant_id=@eid)が勝者でない(winner_entrant_id<>@eid)なら loser_*。
  // 名前文字列ではなく entrant_id で判定するため、同姓同名対決(winner_name===loser_name)でも
  // 敗者の改名が勝者名を汚染しない。これで viewer/ツリーの勝敗判定・帳票が改名後も整合する。
  // 割当(entrant_id)・winner_id・結果・Elo は一切変えない。
  // winner_entrant_id が空の旧データ(列追加前に確定した完了試合)は entrant_id 判定できないため、
  // 従来どおり名前一致(winner_name=player*_name)へフォールバックする。新データは entrant_id 判定が優先。
  const up1 = sqlite.prepare(`UPDATE matches SET
    player1_name=@nm, player1_team=@tm,
    winner_name = CASE WHEN winner_entrant_id=@eid OR (winner_entrant_id='' AND winner_name<>'' AND winner_name=player1_name) THEN @nm ELSE winner_name END,
    winner_team = CASE WHEN winner_entrant_id=@eid OR (winner_entrant_id='' AND winner_name<>'' AND winner_name=player1_name) THEN @tm ELSE winner_team END,
    loser_name  = CASE WHEN loser_name<>'' AND ((winner_entrant_id<>'' AND winner_entrant_id<>@eid) OR (winner_entrant_id='' AND loser_name=player1_name)) THEN @nm ELSE loser_name  END,
    loser_team  = CASE WHEN loser_name<>'' AND ((winner_entrant_id<>'' AND winner_entrant_id<>@eid) OR (winner_entrant_id='' AND loser_name=player1_name)) THEN @tm ELSE loser_team  END
    WHERE tournament_id=@tid AND event=@ev AND player1_entrant_id=@eid AND player1_name<>'BYE'`);
  const up2 = sqlite.prepare(`UPDATE matches SET
    player2_name=@nm, player2_team=@tm,
    winner_name = CASE WHEN winner_entrant_id=@eid OR (winner_entrant_id='' AND winner_name<>'' AND winner_name=player2_name) THEN @nm ELSE winner_name END,
    winner_team = CASE WHEN winner_entrant_id=@eid OR (winner_entrant_id='' AND winner_name<>'' AND winner_name=player2_name) THEN @tm ELSE winner_team END,
    loser_name  = CASE WHEN loser_name<>'' AND ((winner_entrant_id<>'' AND winner_entrant_id<>@eid) OR (winner_entrant_id='' AND loser_name=player2_name)) THEN @nm ELSE loser_name  END,
    loser_team  = CASE WHEN loser_name<>'' AND ((winner_entrant_id<>'' AND winner_entrant_id<>@eid) OR (winner_entrant_id='' AND loser_name=player2_name)) THEN @tm ELSE loser_team  END
    WHERE tournament_id=@tid AND event=@ev AND player2_entrant_id=@eid AND player2_name<>'BYE'`);
  let changed = 0;
  const tx = sqlite.transaction(() => {
    for (const e of ents) {
      const nm = e.display_name || e.name || "";
      if (!nm || nm === "BYE") continue;   // 番兵語 'BYE' は実スロットに書かない(偽BYE化・誤自動進行の防止)
      const tm = e.team || "";
      const args = { nm, tm, tid: tournamentId, ev: event, eid: e.id };
      changed += up1.run(args).changes;
      changed += up2.run(args).changes;
    }
  });
  tx();
  return { ok: true, updated: changed };
}

// ダブルスのペア構成を組み替え: 2つのダブルス entrant の「相方(選手2=partner_*)」を交換する。
// 例: ペアA=(a1,a2) と ペアB=(b1,b2) → A=(a1,b2) / B=(b1,a2)。display_name を再計算し表へ再同期。
// 選手1(name/team)・seed・entry_round・1回戦の配置(枠/entrant_id)は不変=ペアの中身だけ入替。
// 取込でダブルスの相方が取り違えられた場合の手修正に使う(ペアではなく個人単位の再編)。
function swapEntrantPartners(tournamentId, event, aId, bId) {
  const a = entrantStmts.get.get(aId);
  const b = entrantStmts.get.get(bId);
  if (!a || !b) return { error: "対象のエントリーが見つかりません" };
  if (aId === bId) return { error: "同じペアは指定できません" };
  if (a.tournament_id !== tournamentId || b.tournament_id !== tournamentId) return { error: "大会が一致しません" };
  if (a.event !== event || b.event !== event) return { error: "種目が一致しません" };
  if (!a.is_doubles || !b.is_doubles) return { error: "ダブルスのペアのみ相方を入替できます" };
  const partnerOf = (e) => ({
    partner_surname: e.partner_surname || "", partner_given_name: e.partner_given_name || "",
    partner_furigana: e.partner_furigana || "", partner_team: e.partner_team || "",
    partner_gender: e.partner_gender || "", partner_player_id: e.partner_player_id || null,
    partner_name: e.partner_name || "",
  });
  const aPartner = partnerOf(a), bPartner = partnerOf(b);
  // undo 用スナップショット(変更前): entrant 行 + 参照先 matches(sync で非正規化名が変わる)。
  const beforeEntrants = [{ ...a }, { ...b }];
  const beforeMatches = _matchesReferencingEntrants(tournamentId, [aId, bId]);
  const tx = sqlite.transaction(() => {
    // partnerOf は partner_furigana を含むので、updateEntrant が空も含め忠実に交換する
    // (updateEntrant の `|| existing` 撤去後は明示指定がそのまま反映=旧相方の読みが残らない)。
    updateEntrant(aId, bPartner);   // A は B の相方を得る
    updateEntrant(bId, aPartner);   // B は A の相方を得る
  });
  tx();
  // 表示名(ペア構成)が変わったので非正規化名を表へ反映(割当/結果は不変)
  syncEntrantsToBracket(tournamentId, event);
  recordOp(tournamentId, "swap_partners", `ダブルスの相方を入替(${event})`,
    beforeMatches.map(m => m.id), beforeMatches, beforeEntrants);
  return { ok: true };
}

// 整合性チェック(ダブルス並び): 種目内の全ダブルス entrant で「選手1↔選手2」を一括入替する。
// 取込でペアの上下(選手1/選手2)が逆に解釈された場合の一括修正。配置(枠/entrant_id)・seed・
// 結果は不変=ペア内の表示順だけ入替。display_name を再計算し表へ再同期。
function swapDoublesOrder(tournamentId, event) {
  if (!event) return { error: "event が必要です" };
  // 実ペア(相方あり・団体でない)のみ対象(isRealDoublesPair)。団体種目は event 名により
  // buildEntrantNames が is_doubles=1 を立てる(相方は空)ため、また取込で片側欠落したダブルスも、
  // 入替えると実選手が空の相方枠へ押し込まれ氏名/所属が消える。これらを除外して構造化列の破壊を防ぐ。
  const all = entrantStmts.listByEvent.all(tournamentId, event).filter(e => e.is_doubles);
  const ents = all.filter(isRealDoublesPair);
  const skipped = all.length - ents.length;
  if (!ents.length) return { ok: true, swapped: 0, skipped };
  // undo 用スナップショット(変更前): entrant 行 + 参照先 matches(sync で非正規化名が変わる)。
  const beforeEntrants = ents.map(e => ({ ...e }));
  const beforeMatches = _matchesReferencingEntrants(tournamentId, ents.map(e => e.id));
  // furigana も含め updateEntrant に明示指定して交換する(空指定はクリアとして反映される)。
  let n = 0;
  const tx = sqlite.transaction(() => {
    for (const e of ents) {
      updateEntrant(e.id, {
        surname: e.partner_surname || "", given_name: e.partner_given_name || "",
        furigana: e.partner_furigana || "",
        team: e.partner_team || "", gender: e.partner_gender || "", player_id: e.partner_player_id || null,
        partner_surname: e.surname || "", partner_given_name: e.given_name || "",
        partner_furigana: e.furigana || "",
        partner_team: e.team || "", partner_gender: e.gender || "", partner_player_id: e.player_id || null,
      });
      n++;
    }
  });
  tx();
  syncEntrantsToBracket(tournamentId, event);
  recordOp(tournamentId, "swap_doubles_order", `ダブルス選手1↔2を一括入替(${event}・${n}件)`,
    beforeMatches.map(m => m.id), beforeMatches, beforeEntrants);
  return { ok: true, swapped: n, skipped };
}

// 全ブラケット書き出し（複数event対応）
function exportAllBrackets(tournamentId) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  // イベント一覧
  const events = sqlite.prepare(
    `SELECT DISTINCT event FROM matches WHERE tournament_id=? AND event!=''`
  ).all(tournamentId).map(r => r.event);
  return {
    format: "tabletennis-tournament-v1",
    exported_at: new Date().toISOString(),
    tournament: {
      name: t.name, date: t.date, venue: t.venue,
      category: t.category || "", organizer: t.organizer || "",
      court_rows: t.court_rows, court_cols: t.court_cols,
    },
    brackets: events.map(ev => exportBracket(tournamentId, ev)).filter(Boolean),
  };
}

// ドラッグ&ドロップ: 1回戦の2スロット(選手位置)を入れ替え
// a/b = { pos: bracket_pos(整数), slot: 1|2 }。進行中/終了済を含む場合は拒否。
function swapBracketSlots(tournamentId, event, a, b, opts) {
  const force = !!(opts && opts.force);
  if (_bracketLocked(tournamentId, event)) {
    return { error: "この種目の表は手動ロック中です。「ロック解除」してから編集してください。", locked: true };
  }
  if (!event) return { error: "event が必要です" };
  const posA = parseInt(a && a.pos), posB = parseInt(b && b.pos);
  const slotA = (parseInt(a && a.slot) === 2) ? 2 : 1;
  const slotB = (parseInt(b && b.slot) === 2) ? 2 : 1;
  if (!Number.isInteger(posA) || !Number.isInteger(posB)) return { error: "位置が不正です" };
  if (posA === posB && slotA === slotB) return { error: "同じ位置です" };

  const round1 = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1`
  ).all(tournamentId, event);
  const mA = round1.find(m => (m.bracket_pos || 0) === posA);
  const mB = round1.find(m => (m.bracket_pos || 0) === posB);
  if (!mA || !mB) return { error: "対象の試合が見つかりません" };

  for (const m of (mA.id === mB.id ? [mA] : [mA, mB])) {
    if (!force && (m.status === "completed" || m.status === "on_table" || m.winner_name)) {
      return { error: "進行中または終了した試合の入れ替えです。続行すると選手名のみ入れ替わり、記録済みの結果はそのまま残ります。", needs_force: true };
    }
  }

  const getSlot = (m, slot) => ({
    id: m[`player${slot}_id`], name: m[`player${slot}_name`] || "", team: m[`player${slot}_team`] || "",
    entrant_id: m[`player${slot}_entrant_id`] || null,
  });
  const sA = getSlot(mA, slotA), sB = getSlot(mB, slotB);
  // undo 用: 入替する両試合と前方チェーンを変更前にスナップショット。
  const chainIds = [...new Set([...collectForwardChain(mA.id), ...collectForwardChain(mB.id)])];
  const beforeRows = chainIds.map(id => stmts.getMatch.get(id)).filter(Boolean).map(r => ({ ...r }));
  const setSlot = sqlite.transaction(() => {
    const upd = (matchId, slot, s) => sqlite.prepare(
      `UPDATE matches SET player${slot}_id=@pid, player${slot}_name=@pname, player${slot}_team=@pteam, player${slot}_entrant_id=@peid WHERE id=@id`
    ).run({ pid: s.id || null, pname: s.name || "", pteam: s.team || "", peid: s.entrant_id || null, id: matchId });
    upd(mA.id, slotA, sB);
    upd(mB.id, slotB, sA);
    // 両スロット確定で pending、未確定で waiting に再計算
    [mA.id, mB.id].forEach(id => {
      const mm = sqlite.prepare(`SELECT player1_name, player2_name FROM matches WHERE id=?`).get(id);
      const ready = mm.player1_name && mm.player2_name && mm.player1_name !== "BYE" && mm.player2_name !== "BYE";
      sqlite.prepare(`UPDATE matches SET status=? WHERE id=?`).run(ready ? "pending" : "waiting", id);
    });
  });
  setSlot();
  // 入れ替えで「実選手 vs BYE」が生じた場合はシード繰り上がりを自動適用 (#57766方針)。
  // ただし抽選直後の「編集フェーズ」(まだ実戦の結果が無い=進行未開始)では不戦勝を自動進行させない。
  //   → 抽選で配置した1回戦を自由に入替できる(byeが完了扱いになって編集をブロックしない)。
  //   進行開始後(実戦の結果あり)は従来どおり、入替で生じたBYEを繰り上げる。
  if (eventResultCount(tournamentId, event) > 0) autoAdvanceByes(tournamentId, event);
  recordOp(tournamentId, "swap_slot", `選手の位置入替(${event})`, beforeRows.map(r => r.id), beforeRows);
  markSheetDirty(tournamentId, event);   // 旧経路の編集=確定シートとズレる(共存フック)
  return { success: true };
}

// 試合まるごと入替: 2つの1回戦試合(posA/posB)の両スロットを丸ごと入れ替える。
// 選手単位の swapBracketSlots を両スロットに適用したのと同じ結果。完了/試合中はガード。op_log記録。
function swapBracketMatches(tournamentId, event, posA, posB, opts) {
  const force = !!(opts && opts.force);
  if (_bracketLocked(tournamentId, event)) {
    return { error: "この種目の表は手動ロック中です。「ロック解除」してから編集してください。", locked: true };
  }
  if (!event) return { error: "event が必要です" };
  const pA = parseInt(posA), pB = parseInt(posB);
  if (!Number.isInteger(pA) || !Number.isInteger(pB)) return { error: "位置が不正です" };
  if (pA === pB) return { error: "同じ試合です" };
  const round1 = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1`
  ).all(tournamentId, event);
  const mA = round1.find(m => (m.bracket_pos || 0) === pA);
  const mB = round1.find(m => (m.bracket_pos || 0) === pB);
  if (!mA || !mB) return { error: "対象の試合が見つかりません" };
  for (const m of [mA, mB]) {
    if (!force && (m.status === "completed" || m.status === "on_table" || m.winner_name)) {
      return { error: "進行中または終了した試合の入れ替えです。続行すると選手名のみ入れ替わり、記録済みの結果はそのまま残ります。", needs_force: true };
    }
  }
  // undo 用: 両試合と前方チェーン(autoAdvanceByes が次戦へ波及しうる)を変更前にスナップショット。
  const chainIds = [...new Set([...collectForwardChain(mA.id), ...collectForwardChain(mB.id)])];
  const beforeRows = chainIds.map(id => stmts.getMatch.get(id)).filter(Boolean).map(m => ({ ...m }));
  const cols = ["player1_id", "player1_name", "player1_team", "player1_entrant_id",
    "player2_id", "player2_name", "player2_team", "player2_entrant_id", "status"];
  const tx = sqlite.transaction(() => {
    const set = cols.map(c => `${c}=@${c}`).join(", ");
    const upd = sqlite.prepare(`UPDATE matches SET ${set} WHERE id=@id`);
    const pick = (m) => { const o = {}; cols.forEach(c => o[c] = m[c]); return o; };
    upd.run({ ...pick(mB), id: mA.id });
    upd.run({ ...pick(mA), id: mB.id });
  });
  tx();
  // 入替で「実選手 vs BYE」が生じうるが、進行開始後のみ自動繰り上げ(編集フェーズは自由入替を優先)。
  if (eventResultCount(tournamentId, event) > 0) autoAdvanceByes(tournamentId, event);
  recordOp(tournamentId, "swap_match", `試合まるごと入替(${event})`, beforeRows.map(r => r.id), beforeRows);
  markSheetDirty(tournamentId, event);   // 旧経路の編集(共存フック)
  return { success: true };
}

// 罫線の自由配線編集: 試合(matchId)の進出先を、別の試合(targetMatchId)のtargetSlotへ組み替える。
// 「送り先の回戦は必ず送り元+1」のみ許可(回戦飛び越え・循環はスコープ外)。実行前後で必ず
// 有効な木(各スロットの送り元がちょうど1つ)を保つため、現在targetSlotを指している試合Bを
// 見つけてA⇄Bの送り先をswapする(片方だけの書き換えは不可=スロット競合をAPI層で構造的に防ぐ)。
// opts.force で確定済み/進行中の試合を巻き込む変更も許可(影響スロットの結果を連鎖リセット)。
function relinkBracketMatch(tournamentId, event, matchId, targetMatchId, targetSlot, opts) {
  const force = !!(opts && opts.force);
  if (_bracketLocked(tournamentId, event)) {
    return { error: "この種目の表は手動ロック中です。「ロック解除」してから編集してください。", locked: true };
  }
  if (!event) return { error: "event が必要です" };
  const slot = (parseInt(targetSlot) === 2) ? 2 : 1;
  const A = matchId ? stmts.getMatch.get(matchId) : null;
  const TB = targetMatchId ? stmts.getMatch.get(targetMatchId) : null;
  if (!A || !TB || A.tournament_id !== tournamentId || TB.tournament_id !== tournamentId ||
      A.event !== event || TB.event !== event) {
    return { error: "対象の試合が見つかりません" };
  }
  if ((TB.bracket_round || 1) !== (A.bracket_round || 1) + 1) {
    return { error: "進出先は直後の回戦の試合のみ指定できます", code: "round_skip" };
  }
  // B = 現在 (TB.id, slot) を送り先としている試合(標準の完全2^N木構造なら必ず1件存在するはず)
  const B = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? AND next_match_id=? AND next_slot=?`
  ).get(tournamentId, event, TB.id, slot);
  if (!B) {
    return { error: "表の構造が壊れています。先に「✓構造チェック」で修復してください" };
  }
  if (A.id === B.id) return { success: true, unchanged: true };   // 既にこの接続(ドロップ先=現在地)

  const taId = A.next_match_id, taSlot = A.next_slot || 1;   // Aの元の送り先

  // ロックガード: A・B・(Aの元の送り先)・TB のうち進行中/確定済みを含む変更は force 必須
  const guardTargets = [A, B, TB];
  if (taId) { const ta = stmts.getMatch.get(taId); if (ta) guardTargets.push(ta); }
  const affected = [];
  const seenGuard = new Set();
  for (const m of guardTargets) {
    if (seenGuard.has(m.id)) continue;
    seenGuard.add(m.id);
    if (m.status === "on_table" || m.status === "completed" || m.winner_name) affected.push(m.match_label || m.match_no || m.id);
  }
  if (!force && affected.length) {
    return {
      error: "進行中または確定済みの試合を巻き込む組み替えです。続行すると影響する試合の結果は取り消されます。",
      needs_force: true, affected,
    };
  }

  const chainIds = [...new Set([...collectForwardChain(A.id), ...collectForwardChain(B.id)])];
  const beforeRows = chainIds.map(id => stmts.getMatch.get(id)).filter(Boolean).map(r => ({ ...r }));

  const resetSql = `winner_id=NULL,loser_id=NULL,winner_name='',loser_name='',winner_team='',loser_team='',
    winner_entrant_id='',sets_json='[]',winner_sets=0,loser_sets=0,is_walkover=0,finished_at=''`;

  // 影響を受けるスロット(destMatchId の destSlot)を、送り元 sourceMatch の現状に合わせて再計算する。
  // sourceMatch が完了済みならその勝者を書き込み、未完了ならスロットを空にする。
  const relinkSlot = (destMatchId, destSlot, sourceMatch) => {
    if (!destMatchId) return;
    sqlite.prepare(
      `UPDATE matches SET player${destSlot}_id=NULL, player${destSlot}_name='', player${destSlot}_team='', player${destSlot}_entrant_id=NULL WHERE id=?`
    ).run(destMatchId);
    const dmBefore = stmts.getMatch.get(destMatchId);
    if (dmBefore.status === "completed" || dmBefore.status === "on_table") {
      sqlite.prepare(`UPDATE matches SET ${resetSql}, status='waiting' WHERE id=?`).run(destMatchId);
    }
    if (sourceMatch.status === "completed" && sourceMatch.winner_name && sourceMatch.winner_name !== "BYE") {
      advanceWinnerInline(destMatchId, destSlot, {
        id: sourceMatch.winner_id, name: sourceMatch.winner_name, team: sourceMatch.winner_team,
        entrant_id: sourceMatch.winner_entrant_id || null,
      });
    } else {
      const dm2 = stmts.getMatch.get(destMatchId);
      const ready = dm2.player1_name && dm2.player2_name && dm2.player1_name !== "BYE" && dm2.player2_name !== "BYE";
      sqlite.prepare(`UPDATE matches SET status=? WHERE id=?`).run(ready ? "pending" : "waiting", destMatchId);
    }
  };

  const tx = sqlite.transaction(() => {
    // 1) A/Bの送り先をswap(常に有効な木を保つ)
    sqlite.prepare(`UPDATE matches SET next_match_id=?, next_slot=? WHERE id=?`).run(TB.id, slot, A.id);
    sqlite.prepare(`UPDATE matches SET next_match_id=?, next_slot=? WHERE id=?`).run(taId, taSlot, B.id);
    // 2) 影響を受けた2つの送り先スロットを、新しい送り元の現状で再計算
    relinkSlot(taId, taSlot, B);
    relinkSlot(TB.id, slot, A);
  });
  tx();
  if (eventResultCount(tournamentId, event) > 0) autoAdvanceByes(tournamentId, event);
  recordOp(tournamentId, "relink_match",
    `進出先を組み替え(${event}): ${A.match_label || A.id} → ${TB.match_label || TB.id}のslot${slot}`,
    beforeRows.map(r => r.id), beforeRows);
  markSheetDirty(tournamentId, event);   // 旧経路の編集(共存フック)
  return { success: true };
}

// 1回戦の1スロットを設定 (BYE化/空き/別選手に置換)。取込ズレ・シードの手動修正用。
// data = { mode: "bye"|"clear"|"player", name, team, player_id, entrant_id }
function setBracketSlot(tournamentId, event, pos, slot, data) {
  if (_bracketLocked(tournamentId, event)) {
    return { error: "この種目の表は手動ロック中です。「ロック解除」してから編集してください。", locked: true };
  }
  if (!event) return { error: "event が必要です" };
  const p = parseInt(pos);
  const s = (parseInt(slot) === 2) ? 2 : 1;
  if (!Number.isInteger(p)) return { error: "位置が不正です" };
  data = data || {};
  const round1 = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1`
  ).all(tournamentId, event);
  const m = round1.find(x => (x.bracket_pos || 0) === p);
  if (!m) return { error: "対象の試合が見つかりません" };
  if (m.status === "on_table") return { error: "進行中の試合は編集できません" };
  let nm = null;
  if (m.next_match_id) {
    nm = stmts.getMatch.get(m.next_match_id);
    if (nm && (nm.status === "completed" || nm.status === "on_table")) {
      return { error: "次の試合が進行/確定済みのため編集できません。先にそちらを取り消してください" };
    }
  }
  const resetSql = `winner_id=NULL,loser_id=NULL,winner_name='',loser_name='',winner_team='',loser_team='',
    sets_json='[]',winner_sets=0,loser_sets=0,is_walkover=0,finished_at=''`;
  // undo 用: この試合と前方チェーン(次戦への波及)を変更前にスナップショット。
  const beforeRows = collectForwardChain(m.id).map(id => stmts.getMatch.get(id)).filter(Boolean).map(r => ({ ...r }));
  const tx = sqlite.transaction(() => {
    // 1) この試合が次戦へ送った勝者を取り消す
    if (nm) {
      const ns = m.next_slot || 1;
      sqlite.prepare(`UPDATE matches SET player${ns}_id=NULL, player${ns}_name='', player${ns}_team='', player${ns}_entrant_id=NULL WHERE id=?`).run(nm.id);
      const nm2 = stmts.getMatch.get(nm.id);
      const ready2 = nm2.player1_name && nm2.player2_name && nm2.player1_name !== "BYE" && nm2.player2_name !== "BYE";
      sqlite.prepare(`UPDATE matches SET ${resetSql}, status=? WHERE id=?`).run(ready2 ? "pending" : "waiting", nm.id);
    }
    // 2) この試合の結果リセット
    sqlite.prepare(`UPDATE matches SET ${resetSql} WHERE id=?`).run(m.id);
    // 3) スロット設定
    let pid = null, ent = null, name = "", team = "";
    if (data.mode === "bye") name = "BYE";
    else if (data.mode === "clear") { /* 空 */ }
    else { pid = data.player_id || null; ent = data.entrant_id || null; name = (data.name || "").trim(); team = (data.team || "").trim(); }
    sqlite.prepare(`UPDATE matches SET player${s}_id=?, player${s}_name=?, player${s}_team=?, player${s}_entrant_id=? WHERE id=?`)
      .run(pid, name, team, ent, m.id);
    // 4) 再計算
    const cur = stmts.getMatch.get(m.id);
    const real1 = cur.player1_name && cur.player1_name !== "BYE";
    const real2 = cur.player2_name && cur.player2_name !== "BYE";
    if (real1 && real2) {
      sqlite.prepare(`UPDATE matches SET status='pending' WHERE id=?`).run(m.id);
    } else if ((real1 && cur.player2_name === "BYE") || (real2 && cur.player1_name === "BYE")) {
      finishMatchInternal(m.id, { winner_slot: real1 ? 1 : 2, sets: [], walkover: true });
    } else {
      sqlite.prepare(`UPDATE matches SET status='waiting' WHERE id=?`).run(m.id);
    }
  });
  tx();
  recordOp(tournamentId, "set_slot", `枠の設定(${event})`, beforeRows.map(r => r.id), beforeRows);
  markSheetDirty(tournamentId, event);   // 旧経路の編集(共存フック。place/DB検索経由もここを通る)
  return { success: true };
}

// 選手マスタDBの選手をこの種目の枠へ。entrantを player_id で解決(無ければ master からコピーして
// 自動作成)し、当該1回戦スロットに設定する。氏名一致では解決せず player_id 一致のみ(取り違え防止)。
function setBracketSlotFromPlayer(tournamentId, event, pos, slot, playerId) {
  if (!event) return { error: "event が必要です" };
  if (!playerId) return { error: "選手が指定されていません" };
  const player = stmts.getPlayer.get(playerId);
  if (!player) return { error: "選手が見つかりません" };
  // 既存entrant(同 player_id・同 event)があれば再利用。無ければ master からコピーして作成。
  let ent = entrantStmts.listByEvent.all(tournamentId, event).find(e => e.player_id === playerId);
  if (!ent) {
    ent = createEntrant({ tournament_id: tournamentId, event,
      name: player.name, furigana: player.furigana || "", team: player.team || "",
      gender: player.gender || "male", player_id: playerId, status: "confirmed" });
  }
  // placeEntrantInSlot(移動セマンティクス・単一tx)に委譲する(2026-07-17修正)。
  // 従来は setBracketSlot 直呼びで、選手が既に別の枠にいても旧位置をクリアしなかったため
  // 同一選手の2枠重複配置が作れてしまっていた(構造チェックまで気づけない)。
  return placeEntrantInSlot(tournamentId, event, pos, slot, ent.id);
}

// 参加者一覧から選手を枠へ配置する(オーナー要望 2026-07-17 / 2026-07-17 原子化+交換対応)。
//  - mode:"move"(既定) 移動: 選んだ選手の元の枠は空欄・対象枠の元の占有者は「未配置」になる。
//  - mode:"exchange"  交換: 双方が配置済みなら2枠の占有者を入れ替える(誰も未配置にならない)。
// かつては(元位置クリア→対象枠へ設定)を2つの独立トランザクションで実行しており、後半が
// 「進行中の試合は編集できません」等で拒否されると選手がどの枠にも居ない状態で終わっていた
// (=「選手がどこかに行った」の直接原因)。全体を単一トランザクションで包み、途中失敗は
// 全て巻き戻す(better-sqlite3 はネストした transaction() を savepoint として扱う)。
function placeEntrantInSlot(tournamentId, event, pos, slot, entrantId, opts) {
  opts = opts || {};
  if (!event) return { error: "event が必要です" };
  if (_bracketLocked(tournamentId, event)) return { error: "この種目の表は手動ロック中です。解除してから編集してください。", locked: true };
  if (!entrantId) return { error: "選手が指定されていません" };
  const ent = entrantStmts.get.get(entrantId);
  if (!ent) return { error: "参加者が見つかりません" };
  const p = parseInt(pos), s = (parseInt(slot) === 2) ? 2 : 1;
  if (!Number.isInteger(p)) return { error: "位置が不正です" };
  // 選んだ選手の現在位置と、対象枠の現在の占有者(1回戦)を調べる
  const round1 = sqlite.prepare(
    "SELECT bracket_pos, player1_entrant_id, player2_entrant_id FROM matches WHERE tournament_id=? AND event=? AND bracket_round=1")
    .all(tournamentId, event);
  let oldPos = null, oldSlot = null, targetOccupied = false;
  for (const m of round1) {
    const mp = m.bracket_pos || 0;
    if (m.player1_entrant_id === entrantId) { oldPos = mp; oldSlot = 1; }
    if (m.player2_entrant_id === entrantId) { oldPos = mp; oldSlot = 2; }
    if (mp === p) {
      const occ = (s === 1) ? m.player1_entrant_id : m.player2_entrant_id;
      if (occ && occ !== entrantId) targetOccupied = true;
    }
  }
  if (oldPos === p && oldSlot === s) return { success: true, noop: true };   // 既にその枠
  // 交換: 双方が配置済みのときは既存の選手入替(swapBracketSlots)に委譲(ツリー不変・原子的)。
  if (opts.mode === "exchange" && oldPos != null && targetOccupied) {
    const rs = swapBracketSlots(tournamentId, event,
      { pos: oldPos, slot: oldSlot }, { pos: p, slot: s }, { force: !!opts.force });
    return (rs && !rs.error) ? { ...rs, applied: "exchange" } : rs;
  }
  // 移動: (元位置クリア→対象枠へ設定)を単一トランザクションで。内側の setBracketSlot の
  // transaction は savepoint になり、どちらかが error を返したら例外で全体を巻き戻す。
  const abort = (r) => { const e = new Error("place_abort"); e._result = r; throw e; };
  const tx = sqlite.transaction(() => {
    if (oldPos != null) {
      const r1 = setBracketSlot(tournamentId, event, oldPos, oldSlot, { mode: "clear" });
      if (r1 && r1.error) abort(r1);
    }
    const r2 = setBracketSlot(tournamentId, event, p, s,
      { mode: "player", name: ent.display_name || ent.name, team: ent.team || "",
        entrant_id: ent.id, player_id: ent.player_id || null });
    if (r2 && r2.error) abort(r2);
    return { ...r2, applied: "move" };
  });
  try { return tx(); }
  catch (e) {
    if (e && e._result) return e._result;   // ガードで拒否: 元位置クリアも巻き戻し済み
    throw e;
  }
}

// 既存 entrant のメンバー(本人 or 相方)を、選手マスタDBの選手にリンクして上書きする。
// 枠の編集グリッドのDB検索編集用。氏名・所属・ふりがなをマスタからコピーし player_id を紐付け、
// 表(matches)の表示名を再同期する。配置・seed は不変(誰がどこ、は変えず「誰か」を差し替え)。
function setEntrantMemberFromPlayer(entrantId, isPartner, playerId, opts) {
  opts = opts || {};
  const e = entrantStmts.get.get(entrantId);
  if (!e) return { error: "エントリーが見つかりません" };
  const player = stmts.getPlayer.get(playerId);
  if (!player) return { error: "選手が見つかりません" };
  const tournamentId = e.tournament_id;
  const pn = parsePersonName(player.name);
  // 1メンバー枠(本人/相方)を選手 player に統一(氏名/所属/ふりがな + player_id)。
  const applyTo = (id, asPartner) => {
    const patch = asPartner
      ? { partner_surname: pn.surname, partner_given_name: pn.given_name,
          partner_team: player.team || "", partner_furigana: player.furigana || "",
          partner_player_id: playerId, is_doubles: 1 }
      : { surname: pn.surname, given_name: pn.given_name,
          team: player.team || "", furigana: player.furigana || "", player_id: playerId };
    return updateEntrant(id, patch);
  };
  const eventsToSync = new Set();
  const updated = applyTo(entrantId, isPartner);
  if (!updated) return { error: "更新に失敗しました" };
  eventsToSync.add(e.event);

  // 同じ選手が出ている他のメンバー枠(同大会内)を探す。
  //  ・player_id 連携済み(同一確実) → 自動反映。
  //  ・未連携で氏名完全一致(同姓同名) → name_matches に返し、UIの確認後に apply_name_matches で反映。
  const tgtNorm = normalizeName(player.name);
  const memNorm = (sur, giv, full) => normalizeName(joinPersonName(sur || "", giv || "") || full || "");
  let propagated = 0;
  const nameMatches = [];
  for (const x of entrantStmts.listByTournament.all(tournamentId)) {
    // 本人スロット(target 自身は除く)
    if (!(x.id === entrantId && !isPartner)) {
      if (x.player_id && x.player_id === playerId) { applyTo(x.id, false); eventsToSync.add(x.event); propagated++; }
      else if (memNorm(x.surname, x.given_name, x.name) === tgtNorm && tgtNorm) {
        nameMatches.push({ entrant_id: x.id, is_partner: false, event: x.event, label: x.display_name || x.name || "" });
      }
    }
    // 相方スロット(target 自身は除く・ダブルスのみ)
    if (x.is_doubles && !(x.id === entrantId && isPartner)) {
      if (x.partner_player_id && x.partner_player_id === playerId) { applyTo(x.id, true); eventsToSync.add(x.event); propagated++; }
      else if (memNorm(x.partner_surname, x.partner_given_name, x.partner_name) === tgtNorm && tgtNorm) {
        nameMatches.push({ entrant_id: x.id, is_partner: true, event: x.event, label: x.display_name || x.partner_name || "" });
      }
    }
  }
  if (opts.applyNameMatches) {
    for (const nm of nameMatches) { applyTo(nm.entrant_id, nm.is_partner); eventsToSync.add(nm.event); propagated++; }
  }
  for (const ev of eventsToSync) syncEntrantsToBracket(tournamentId, ev);
  return { ok: true, entrant: updated, propagated, name_matches: opts.applyNameMatches ? [] : nameMatches };
}

// ── 組合せの取り込みと申込 ─────────────────────────────────
// 申込のある種目では、申込の出場者(submission_id あり)を消さずに使い回す。取り込みで変えるのは表の中の場所だけで、
// 氏名・所属・参加料・連絡先・状態は申込のまま。だれの申込か1つに決められない人は結びつけず、取り込む前に
// 一覧(planBracketImport)で見せて運営が選ぶ。申込のない出場者は、今までどおり消して作り直す。
// 照合の決まりは lib/bracket-entry-match.js。
const { matchEntries } = require("./lib/bracket-entry-match");
const _isTeamEventName = (event) => /団体|チーム.?カップ|団体戦/.test(event || "");
const _isLiveEntry = (e) => e.status !== "cancelled" && e.status !== "rejected";
const _bracketEntryStmts = {
  applicants: sqlite.prepare(`SELECT e.*, COALESCE(s.team_name,'') AS org_name, COALESCE(s.created_at, e.created_at) AS received_at
    FROM entrants e LEFT JOIN entry_submissions s ON s.id=e.submission_id
    WHERE e.tournament_id=? AND e.event=? AND COALESCE(e.submission_id,'')<>'' ORDER BY e.created_at, e.rowid`),
  events: sqlite.prepare(`SELECT DISTINCT event FROM entrants WHERE tournament_id=? AND COALESCE(submission_id,'')<>''
    AND COALESCE(status,'confirmed') NOT IN ('cancelled','rejected') ORDER BY event`),
  clearOthers: sqlite.prepare("DELETE FROM entrants WHERE tournament_id=? AND event=? AND COALESCE(submission_id,'')=''"),
  clearPlace: sqlite.prepare(`UPDATE entrants SET seed=0, block='', bracket_number=0, bracket_side='', entry_round=1, tiebreak_rank=0,
    seed_source='', seed_reason='', seed_set_by='', seed_set_at='', updated_at=datetime('now','localtime') WHERE id=?`),
  place: sqlite.prepare("UPDATE entrants SET seed=?, block=? WHERE id=?"),
  playerByNo: sqlite.prepare("SELECT id, name, name_aliases FROM players WHERE player_no=?"),
  playerNames: sqlite.prepare("SELECT id, name, name_aliases FROM players WHERE id=?"),
};

// 組合せに書かれた選手番号。JSONに数で書くと先頭の0が落ちるので、6桁に補って読む。
function _bracketPlayerNo(raw) {
  const s = String(raw == null ? "" : raw).normalize("NFKC").trim();
  return /^\d{1,6}$/.test(s) ? s.padStart(6, "0") : s;
}
// 番号の選手と、その人の登録名(別名を含む)。統合した選手の古い番号は、統合先の人として読む。
function _playerByNo(no) {
  const row = no && _bracketEntryStmts.playerByNo.get(no);
  if (!row) return null;
  const cur = _bracketEntryStmts.playerNames.get(resolvePlayerId(row.id)) || row;
  return { pid: cur.id, known: [row, cur].flatMap(r => [r.name, ..._parseAliases(r.name_aliases)]) };
}

// 表の1人(1組・1チーム)を照合できる形にする。pairs=ダブルスの種目。「A / B」と1つの欄に書かれた組は2人に分ける。
function _bracketUnit(o, pairs) {
  let people = [{ name: o.name, team: o.team }, { name: o.partner_name, team: o.partner_team }].filter(p => p.name);
  if (pairs && people.length === 1) {
    const one = String(people[0].name), two = one.split(/[\/／]/.test(one) ? /[\/／]/ : /[・&＆]/);
    if (two.length === 2) people = [{ name: two[0], team: o.team }, { name: two[1], team: "" }];
  }
  const teams = String(o.team || "").split(/[\/／]/);
  if (pairs && people.length === 2 && !people[1].team && teams.length === 2) people.forEach((p, i) => { p.team = teams[i]; });
  const notes = [];
  people = people.map((p, i) => {
    const no = _bracketPlayerNo(o.nos && o.nos[i]), hit = _playerByNo(no);
    if (no && !hit) notes.push(`選手番号 ${no} は選手DBにありません`);
    else if (hit && !hit.known.some(n => _playerNameKey(n) === _playerNameKey(p.name))) notes.push(`選手番号 ${no} は、選手DBでは別の氏名です`);
    return { ...p, ...hit };
  });
  return { label: o.label || o.name, team: _joinTeams(o.team, o.partner_team), title: o.name, entrant_id: o.entrant_id || "", people, notes };
}

// 1種目ぶんの「表の人 ↔ 申込」を決める。書き込まない。links は運営が一覧で選んだ対応({表の番号: 出場者ID})。
// 戻り値 { rows: 申込の出場者, entries: Map(表の番号 → 申込の出場者), review: 取り込む前に見せる一覧 }
function _planBracketEntries(tournamentId, event, toUnits, links) {
  const rows = _bracketEntryStmts.applicants.all(tournamentId, event);
  const isTeam = (e) => _isTeamEventName(event) || isTeamEntrant(e);
  const pairs = (!_isTeamEventName(event) && /ダブルス|混合|ミックス|doubles/i.test(event)) || rows.some(e => e.is_doubles && !isTeam(e));
  const units = toUnits(rows).map(o => _bracketUnit(o, pairs));
  const person = (name, surname, team, org, pid) => ({ name, surname, team, org, pid: pid ? resolvePlayerId(pid) : "" });
  const applicants = rows.map(e => ({
    id: e.id, active: _isLiveEntry(e), ...(isTeam(e) ? { title: e.display_name || e.name || e.team } : {}),
    people: [person(e.name, e.surname, e.team, e.org_name, e.player_id),
      ...(hasPartner(e) ? [person(e.partner_name, e.partner_surname, e.partner_team, e.org_name, e.partner_player_id)] : [])],
  }));
  const { linked, open } = matchEntries({ units, applicants, nameKey: _playerNameKey, near: _oneCharOff });

  const entries = new Map([...linked].map(([u, x]) => [u, rows[x.a]]));
  // 相方のいない申込(ペア希望)に組を結びつけると、表から相方の名前が消えるので選べない。
  const loses = (u, a) => !applicants[a].title && units[u].people.length > applicants[a].people.length;
  const taken = new Set([...linked.values()].map(x => x.a));
  for (const [u, id] of Object.entries(links || {})) {
    const a = rows.findIndex(e => e.id === id);
    if (!open.some(o => String(o.u) === u) || a < 0 || !applicants[a].active || taken.has(a) || loses(+u, a)) {
      return { error: "選んだ申込が使えません。もう一度選んでください。", bad_links: true };
    }
    taken.add(a);
    entries.set(+u, rows[a]);
  }

  // unset=選手DBとの照合がまだの人がいる(試合の結果が選手の戦績に入らない)。unit に番号があれば、取り込みで結びつく。
  const unset = (e, unit) => !isTeam(e) && [[e.name, e.player_id], [hasPartner(e) && e.partner_name, e.partner_player_id]]
    .some(([name, pid]) => name && !pid && !(unit && _numberFor(unit, name)));
  const brief = (e, unit) => ({ entrant_id: e.id, label: e.display_name || e.name, team: _joinTeams(e.team, e.partner_team), org: e.org_name,
    received_at: e.received_at, status: e.status || "confirmed", alone: pairs && !isTeam(e) && !hasPartner(e), unset: unset(e, unit) });
  const at = (u) => ({ u, label: units[u].label, team: units[u].team, notes: units[u].notes });
  const auto = new Set([...linked.values()].map(x => x.a));
  const review = {
    event, kind: applicants.some(a => a.title) || _isTeamEventName(event) ? "team" : pairs ? "pair" : "single",
    total: units.length, applicants: applicants.filter(a => a.active).length,
    linked: [...linked].sort((x, y) => x[0] - y[0]).map(([u, x]) => ({ ...at(u), by: x.by, entry: brief(rows[x.a], units[u]) })),
    open: rows.length ? open.map(o => ({ ...at(o.u), why: o.why, cancelled: o.cancelled.map(a => brief(rows[a])),
      candidates: o.candidates.map(c => ({ ...brief(rows[c.a], units[o.u]), why: c.why, blocked: loses(o.u, c.a), team_only: c.team_only })) })) : [],
    not_in_table: rows.filter((e, a) => applicants[a].active && !auto.has(a)).map(e => brief(e)),
  };
  review.needs_review = review.open.length > 0 || review.not_in_table.length > 0;
  // 一覧を見てから取り込むまでに、表か申込が変わっていないかを確かめる印
  review.key = crypto.createHash("sha256").update(JSON.stringify([event, units, applicants, [...linked]])).digest("hex");
  return { rows, units, entries, review };
}
const _joinTeams = (...teams) => [...new Set(teams.filter(Boolean))].join(" / ");
// その氏名の人に当たる、表の選手番号。番号の登録名(別名を含む)に氏名があるときだけ使う。
function _numberFor(unit, name) {
  const key = _playerNameKey(name);
  return unit.people.find(p => p.pid && p.known.some(n => _playerNameKey(n) === key));
}

// 取り込みの書き込みの前半: 申込のない出場者を消し、申込の出場者は場所だけを空に戻す。
// regenerate:false(今ある表に足す)では、今回の表にいる申込の出場者だけを置き直す。
function _clearForImport(tournamentId, event, plan, regenerate) {
  if (regenerate !== false) _bracketEntryStmts.clearOthers.run(tournamentId, event);
  (regenerate !== false ? plan.rows : [...plan.entries.values()]).forEach(e => _bracketEntryStmts.clearPlace.run(e.id));
}
// 表の人に結びついた申込の出場者。選手DBとの照合がまだの人は、組合せに番号があるときだけその選手に結びつける
// (氏名だけでは結びつけない。申込の選手照合は人が確かめる決まり)。
function _applicantForUnit(plan, u) {
  const e = plan.entries.get(u);
  if (!e || isTeamEntrant(e)) return e;
  const pm = _readPlayerMatch(e);
  [["p1", e.name, e.player_id], ["p2", e.partner_name, e.partner_player_id]].forEach(([slot, name, pid], i) => {
    const hit = !pid && name && !PLAYER_MATCH_DONE.has((pm[slot] || {}).status) && _numberFor(plan.units[u], name);
    if (!hit) return;
    linkEntrantToPlayer(e.id, hit.pid, i === 1);
    pm[slot] = { ...pm[slot], status: "linked", player_id: hit.pid, reason: "組合せの選手番号" };
    pm.at = new Date().toISOString();
    if (e.player_match) sqlite.prepare("UPDATE entrants SET player_match=? WHERE id=?").run(JSON.stringify(pm), e.id);
  });
  return entrantStmts.get.get(e.id);
}
// 途中で失敗したら、その種目を取り込む前の状態に戻す(出場者だけ消えて表がない、を残さない)。
function _allOrNothing(run) {
  const undo = new Error("取り込みの取り消し");
  let out;
  try { sqlite.transaction(() => { out = run(); if (out && out.error) throw undo; }).immediate(); }
  catch (e) { if (e !== undo) throw e; }
  return out;
}

// 取り込むデータを1種目ずつに分ける。全大会形式では、親の指定を子へ引き継ぐ。
function _bracketParts(data) {
  if (!(data.format === "tabletennis-tournament-v1" || Array.isArray(data.brackets))) return [data];
  return (data.brackets || []).flatMap(b => {
    const part = { ...b };
    for (const k of ["auto_link_to_players", "regenerate", "auto_create_players", "placement", "verify_draw"]) if (data[k] !== undefined) part[k] = data[k];
    return _bracketParts(part);
  });
}
// 種目単位の置換で先の表が消えないよう、全表を展開してから最初の書き込み前に止める。
function bracketImportConflict(data) {
  if (!Array.isArray(data?.brackets)) return null;
  const seen = new Set();
  for (const part of _bracketParts(data)) {
    const event = String(part.event || "").trim();
    const key = event.normalize("NFKC").replace(/\s/g, "");
    if (!key) continue;
    if (seen.has(key)) return { error: "「" + event + "」の種目名が重複しています。どの表も取り込んでいません。原本のブロック名を確認し、同じ種目は1つの表にまとめてください。" };
    seen.add(key);
  }
  return null;
}
// 取り込む前の確認。何も書き込まず、種目ごとに申込との結びつきを返す。
function planBracketImport(tournamentId, data) {
  const conflict = bracketImportConflict(data);
  if (conflict) return conflict;
  const parts = _bracketParts(data || {});
  const names = new Set(parts.map(p => p.event));
  const applied = _bracketEntryStmts.events.all(tournamentId).map(r => r.event);
  // 表の種目名が申込の種目名と違うと、申込とは別の種目になる。書き違いに気づけるよう、残りの種目名を添える。
  const others = applied.filter(ev => !names.has(ev));
  // 原本の内容と対象種目の現在の配置・結果・選手照合を一緒に比較する。
  // 申込がない大会でも、別端末が取り込んだ表を古い確認画面から上書きさせない。
  const revision = crypto.createHash("sha256").update(JSON.stringify([tournamentId, applied]));
  const matches = sqlite.prepare("SELECT * FROM matches WHERE tournament_id=? AND event=? ORDER BY id");
  const seats = sqlite.prepare(`SELECT id, name, team, player_id, partner_name, partner_team, partner_player_id,
    seed, entry_round, bracket_number, bracket_side, status FROM entrants WHERE tournament_id=? AND event=? ORDER BY id`);
  const events = parts.map(part => {
    const event = part.event || "";
    const current = matches.all(tournamentId, event);
    const r = { event, existing_matches: current.length, ..._importOneBracket(tournamentId, part, { dry_run: true }) };
    if (!r.error && !r.applicants && !r.open.length && others.length) Object.assign(r, { entry_events: others, needs_review: true });
    const { dry_run, entry_review, import_revision, excluded_events, ...source } = part;
    revision.update(JSON.stringify([source, current, seats.all(tournamentId, event), r.key, r.error]));
    return r;
  });
  return { success: true, import_revision: revision.digest("hex"), has_entries: applied.length > 0, needs_review: events.some(e => e.needs_review), events };
}

// 同じトランザクション内で版を確かめ、選択した全種目と新規選手を一緒に保存する。
function importBracket(tournamentId, data, opts = {}) {
  if (!data) return { error: "データが空です" };
  const conflict = bracketImportConflict(data);
  if (conflict) return conflict;
  const parts = _bracketParts(data);
  if (!parts.length) return { error: "取り込む種目がありません" };
  return _allOrNothing(() => {
    const answers = Array.isArray(data.entry_review) ? data.entry_review : [];
    const answerOf = i => answers[i]?.event === (parts[i].event || "") ? answers[i] : {};
    const excluded = new Set();
    const verify = parts.some(p => p.verify_draw === true);
    if (verify && parts.some(p => p.verify_draw !== true)) return {error:"全種目に原本照合表を付けてください"};
    if (opts.require_review || data.import_revision !== undefined || verify) {
      const review = planBracketImport(tournamentId, data);
      const stop = error => ({ error, needs_entry_review: true, review });
      if (data.import_revision !== undefined && data.import_revision !== review.import_revision) {
        return { ...stop("確認したあとに、組合せか申込の内容が変わりました。もう一度確かめてください。"), stale_import: true };
      }
      if (review.events.some((e, i) => e.needs_review && answerOf(i).key !== e.key)) {
        return stop(answers.length ? "確認したあとに、組合せか申込の内容が変わりました。もう一度確かめてください。"
          : "組合せと申込が合わないところがあります。取り込む前に確かめてください。");
      }
      if ((parts.length > 1 || verify) && !data.import_revision) {
        return { ...stop("取込の前に、対象種目と現在の組合せを確認してください。"), stale_import: true };
      }
      const failed = review.events.filter(e => e.error);
      if (failed.length) {
        if (verify || failed.length === parts.length || !data.import_revision ||
            JSON.stringify(data.excluded_events) !== JSON.stringify(failed.map(e => e.event))) {
          return { ...failed[0], error: (parts.length > 1 ? "「" + failed[0].event + "」" : "") + failed[0].error };
        }
        for (const e of failed) excluded.add(e.event);
      } else if (data.excluded_events?.length) {
        return stop("除外する種目が変わりました。もう一度確かめてください。");
      }
      for (const [i, part] of parts.entries()) {
        const links = answerOf(i).links;
        if (!links || excluded.has(part.event)) continue;
        const check = _importOneBracket(tournamentId, part, { dry_run: true, links });
        if (check.bad_links) return stop(check.error);
      }
    }
    const imported = [];
    for (const [i, part] of parts.entries()) {
      if (excluded.has(part.event || "")) {
        imported.push({ event: part.event, skipped: true, error: "確認時に取込対象から除外しました" });
        continue;
      }
      const r = _importOneBracket(tournamentId, part, { links: answerOf(i).links });
      if (r.error) return parts.length === 1 ? r : { ...r, error: "「" + part.event + "」" + r.error + " 全種目の変更を取り消しました。" };
      if (part.matches || part.placement==="as_drawn")
        sqlite.prepare("DELETE FROM draw_references WHERE tid=? AND event=? AND hashes IS NULL").run(tournamentId,part.event);
      if (part.event) markSheetDirty(tournamentId, part.event);
      imported.push(parts[0] === data ? r : { event: part.event, ...r });
    }
    if (verify) {
      // 実際に保存した枠を発券時と同じ判定で照合する。不一致なら全種目を戻す。
      // 解除した旧版は比較対象にしない。新版は保存後に再固定するまで開始できない。
      const checks = new Map(matchPapers.list(tournamentId,true).map(c => [c.event, c]));
      for (const part of parts.filter(p => p.verify_draw === true)) {
        const check = checks.get(part.event);
        if (check?.paperChecked && check.ready && check.rows.length === part.matches.length) continue;
        const row = check?.rows.find(m => m.issues.length);
        const reason = row ? row.code + " " + row.issues[0] : check?.problems[0] || "原本の試合数と一致しません";
        return {error: "「" + part.event + "」" + reason + "。どの種目も保存していません。"};
      }
    }
    return parts[0] === data ? imported[0] : { success: true, imported };
  });
}
function _importOneBracket(tournamentId, data, opts) {
  if (data.paper_draw!==undefined && data.verify_draw!==true) return {error:"原本照合を有効にしてください"};
  // 紙との照合後は初戦前でも保護する。結果の上書き許可は原本の固定解除を兼ねない。
  if (data.event && _bracketLocked(tournamentId, data.event)) {
    return { error: "「" + data.event + "」は固定中です。原本を確認し、固定を解除してから取り込んでください。", locked: true };
  }
  if (data.verify_draw === true) {
    const draw = require("./lib/original-draw")(data);
    if (draw.error) return draw;
    if (!draw.hashes) return {error:"別読取の原本照合表を付けてください"};
    // 大会前の原本照合で選手を増やしたり、既に行われた試合を置換したりしない。
    const r = importFromMatches(tournamentId, {...data, auto_create_players:false, force:false}, opts);
    if (!r.error && !opts.dry_run) matchPapers.saveReference(tournamentId,data.event,draw.hashes);
    if (!r.error) r.draw = { entries: draw.entries, later: draw.later, matches: draw.matches };
    return r;
  }
  // ── シード選手リスト形式 ──
  if (data.format === "tabletennis-seed-list-v1" ||
      (Array.isArray(data.players) && !data.matches)) return importFromSeedList(tournamentId, data, opts);
  // ── 完全ブラケット形式 ──
  if (data.format === "tabletennis-bracket-v1" || Array.isArray(data.matches)) return importFromMatches(tournamentId, data, opts);
  return { error: "不明な形式です。'format' フィールドが必要です（tabletennis-bracket-v1 / tabletennis-seed-list-v1）" };
}
// 共存フック(案B 2026-07-18): Excel/PDF取込は matches を直接書き換える旧経路。確定シートがある種目に
// 取り込んだら「要再確定(dirty)」に落とし、版スタンプが古い配置を「確定」と印字するのを防ぐ。ここ(db層)で
// 全取込経路を一元的に塞ぐ(server側の各呼び出しに markSheetDirty を撒く漏れを無くす)。マルチ形式は
// 再帰の各葉が data.event を持つので個別に dirty 化される。markSheetDirtyは確定シートが無ければ無害なno-op。

// シードリスト → entrant 生成 + standard seeding でブラケット
// マスタDBへのリンクは「auto_link_to_players: true」指定時のみ
function importFromSeedList(tournamentId, data, opts) {
  opts = opts || {};
  if (!data.event) return { error: "event が必要です" };
  if (!Array.isArray(data.players) || data.players.length < 2) {
    return { error: "players が2人以上必要です" };
  }
  // 追加取込でも登場回戦の指定があれば表を再構築するため、既存結果は常に保護する。
  const g = _destructiveGuard(tournamentId, data.event, data.force, "この種目に取り込み");
  if (g) return g;

  const rows = _seedListRows(tournamentId, data);
  // 氏名の読めない行しかないまま進めると、表にいない申込者も含めた種目の全員で表が作られてしまう
  if (rows.length < 2) return { error: "氏名の読める人が2人以上必要です。players の name を確かめてください" };
  const plan = _planBracketEntries(tournamentId, data.event, () => rows.map(({ p, entrantData, names }) => ({
    name: names.name, team: entrantData.team, partner_name: names.partner_name, partner_team: entrantData.partner_team,
    label: names.display_name, nos: [p.player_no, p.partner_player_no], entrant_id: p.entrant_id,
  })), opts.links);
  if (plan.error) return plan;
  if (opts.dry_run) return plan.review;
  return _allOrNothing(() => _writeSeedList(tournamentId, data, rows, plan));
}
// 取り込む行を出場者のデータにする。登録団体名が氏名欄に入った行は所属へ回し、氏名のない行は除く。
function _seedListRows(tournamentId, data) {
  return data.players.map(p => {
    // 入力データから名前構造を構築
    const entrantData = {
      tournament_id: tournamentId,
      event: data.event,
      seed: Math.max(0, Math.min(9999, parseInt(p.seed) || 0)),  // 取込seedをクランプ(DoS/誤入力対策)
      block: p.block || "",
      name: p.name,
      surname: p.surname,
      given_name: p.given_name,
      furigana: p.furigana,
      team: p.team,
      partner_name: p.partner_name,
      partner_surname: p.partner_surname,
      partner_given_name: p.partner_given_name,
      partner_furigana: p.partner_furigana,
      partner_team: p.partner_team,
      gender: p.gender || "male",
      category: p.category || "general",
      age_group: p.age_group || "",
      region: p.region || "",
      is_doubles: p.is_doubles,
    };
    // 登録団体マスタの関所: 氏名/相方名が登録団体なら所属へ回し、選手名としては取り込まない。
    // 団体戦は「チーム名=entrant名」。このガードを通すと、釧友会・武修館高校 等の登録団体チームが
    // entrant 名を剥がされブラケットから消えるので通さない(種目名で判定=parser の guessFormat と同基準)。
    if (!_isTeamEventName(data.event)) guardRegisteredTeams(entrantData);
    // 入力時点で名前未指定なら skip
    const names = buildEntrantNames(entrantData);
    return names.name || names.partner_name ? { p, entrantData, names } : null;
  }).filter(Boolean);
}
function _writeSeedList(tournamentId, data, rows, plan) {
  // 既存 entrants を空ける (同 event, regenerate デフォルト true)。申込の出場者は消さない。
  _clearForImport(tournamentId, data.event, plan, data.regenerate);

  const entrantIds = [];
  let anySeed = false;   // 取込プレビューで登場回戦(シード)が1件でも指定されたか
  const linkedPlayers = [];
  // 自動DB連携: デフォルト ON。「氏名+所属」の完全一致でリンク。
  // false 明示時のみ無効化。
  const autoLink = data.auto_link_to_players !== false;
  const isTeamEvt = _isTeamEventName(data.event);
  const lookup = _seedPlayerLookup();

  rows.forEach(({ p, entrantData, names }, u) => {
    // 申込に結びついた人は、申込の出場者をそのまま使う(変えるのは表の中の場所だけ)。
    let e = _applicantForUnit(plan, u);
    if (e) {
      _bracketEntryStmts.place.run(entrantData.seed, entrantData.block, e.id);
      linkedPlayers.push(...[e.player_id, e.partner_player_id].filter(Boolean));
    }
    // 氏名一致 → マスタDB 自動連携 (auto_link デフォルト ON)
    // ※ 取込時は妥当な選手のみマスタに登録/連携 (チーム名と判定された名前は弾く)
    // ※ 団体戦はチーム=entrantで選手ではないため連携/作成しない。
    if (!e && autoLink && !isTeamEvt) {
      const _eg = _eventGender(data.event);   // 女子/男子と明記された種目はマスタ性別の正本
      // 混合は性別不定(既定 male)で先に作られることがある。処理順で混合が女子選手を先に male で
      // 作り、後続の女子種目では更新されず誤性別が残っていた。性別明記種目で既存選手の性別を訂正する。
      const _fixGender = (pid) => {
        if (pid && (_eg === "male" || _eg === "female"))
          sqlite.prepare("UPDATE players SET gender=? WHERE id=? AND COALESCE(gender,'')<>?").run(_eg, pid, _eg);
      };
      const byNo = (name) => { const no = _numberFor(plan.units[u], name); return no ? stmts.getPlayer.get(no.pid) : null; };
      let linked = byNo(names.name) || lookup.find(names.name, entrantData.team);   // 選手番号があれば、氏名で探すより先
      // マスタに無ければ自動作成 (バリデーションで弾かれたらスキップ)
      if (linked === undefined && names.name && !names.is_doubles) {
        try {
          linked = createPlayer({
            name: names.name,
            team: entrantData.team || "",
            gender: (_eg === "male" || _eg === "female") ? _eg : entrantData.gender,
            category: entrantData.category,
            furigana: names.furigana || lookupFurigana(names.surname || names.name),
          });
          lookup.add(linked);
        } catch (e) {
          // INVALID_NAME: チーム名/ラベル等の場合はマスタ作成スキップ (entrant のみ作成)
          if (e.code !== "INVALID_NAME") throw e;
        }
      }
      if (linked) {
        entrantData.player_id = linked.id;
        _fixGender(linked.id);
        linkedPlayers.push(linked.id);
      }
      // ダブルスのパートナーも自動連携
      if (names.partner_name) {
        let linkedP = byNo(names.partner_name) || lookup.find(names.partner_name, entrantData.partner_team || entrantData.team);
        if (linkedP === undefined) {
          try {
            linkedP = createPlayer({
              name: names.partner_name,
              team: entrantData.partner_team || entrantData.team || "",
              gender: entrantData.gender,
              category: entrantData.category,
              furigana: names.partner_furigana || lookupFurigana(names.partner_surname || names.partner_name),
            });
            lookup.add(linkedP);
          } catch (e) {
            if (e.code !== "INVALID_NAME") throw e;
          }
        }
        if (linkedP) {
          entrantData.partner_player_id = linkedP.id;
          _fixGender(linkedP.id);
          linkedPlayers.push(linkedP.id);
        }
      }
    }

    if (!e) e = createEntrant(entrantData);
    // パーサが付けた左右(side)を entrant に保持 → as_drawn 配置で左右半分に分離するため
    if (e && (p.side === "L" || p.side === "R")) {
      entrantStmts.setBracketNumber.run(parseInt(p.seed) || 0, p.side, e.id);
    }
    // 取込プレビューで運営が入力した登場回戦(シード)を保存(1=通常/2=シード/3以上=スーパーシード)。
    const er = Math.max(1, Math.min(8, parseInt(p.entry_round) || 1));
    if (e && er > 1) { entrantStmts.setEntryRound.run(er, e.id); anySeed = true; }
    entrantIds.push(e.id);
  });

  // matches 生成は1回だけ。regenerate 時は generateBracket が「削除+生成」を同一
  // トランザクションで行う(上の修正)。旧コードは generate→bare DELETE→再generate の
  // 二重生成で、DELETE 後に2回目が throw すると matches が消えたまま復旧不能だった。
  // シード(登場回戦>1)が1件でもあれば、紙順を保ったまま各シードのBYE区画を展開する
  // rebuildSeededBracket を使う(シードは1回戦なしで登場回戦から。他者への巻き込みBYEなし)。
  // 並べるのは今回の人だけ。表にいない申込者と取り消した人は入れない(今ある表に足すときは、すでに表にいる人も残す)。
  const seated = new Set(entrantIds);
  if (data.regenerate === false) {
    sqlite.prepare("SELECT player1_entrant_id a, player2_entrant_id b FROM matches WHERE tournament_id=? AND event=?")
      .all(tournamentId, data.event).forEach(m => seated.add(m.a).add(m.b));
  }
  const r = anySeed
    ? rebuildSeededBracket(tournamentId, data.event, { force: true,
        entrant_ids: entrantStmts.listByEvent.all(tournamentId, data.event).filter(e => !e.submission_id || seated.has(e.id)).map(e => e.id) })
    : generateBracket(tournamentId, data.event, {
        entrant_ids: entrantIds,
        regenerate: data.regenerate !== false,
        force: true,   // 結果入力済みの確認は入口(_destructiveGuard)で済んでいる
        placement: data.placement,
      });
  if (r.error) return r;

  return { ...r, entrants_created: entrantIds.length, linked_to_players: linkedPlayers.length, ..._entryCounts(plan) };
}
// 取り込みの結果に添える、申込との結びつきの人数。申込のない種目では付けない。
function _entryCounts(plan) {
  if (!plan.review.applicants) return {};
  const linked = plan.entries.size;
  return { entry_counts: { applicants: plan.review.applicants, linked, not_in_table: plan.review.applicants - linked, no_entry: plan.units.length - linked } };
}

// 完全ブラケット形式 → 各試合を直接挿入＋next_match_id 自動リンク
function importFromMatches(tournamentId, data, opts) {
  opts = opts || {};
  if (!data.event) return { error: "event が必要です" };
  if (!Array.isArray(data.matches) || !data.matches.length) {
    return { error: "matches が必要です" };
  }
  // シードで1回戦が疎になる場合も、最も外側の枠と回戦から必要な大きさを確定する。
  const positions = new Map(), numbers = new Map(), matchIds = new Set();
  let size = 2;
  for (const m of data.matches) {
    const r = m.bracket_round ?? 1, pos = m.bracket_pos ?? 0;
    if (!Number.isSafeInteger(r) || r < 1 || r > 20 || !Number.isSafeInteger(pos) || pos < 0 || pos >= 2 ** (20 - r))
      return { error: "回戦または対戦位置が不正です" };
    const key = r + "-" + pos;
    if (positions.has(key)) return { error: "回戦と対戦位置が重複しています（" + key + "）" };
    positions.set(key, m);
    if (m.id != null) {
      if (matchIds.has(m.id)) return { error: "原本の試合IDが重複しています" };
      matchIds.add(m.id);
    }
    size = Math.max(size, 2 ** (r + Math.ceil(Math.log2(pos + 1))));
    for (const slot of ["player1", "player2"]) {
      const no = Number(m[slot + "_bracket_number"] || 0);
      if (!Number.isSafeInteger(no) || no < 0) return { error: "原本の枠番号が不正です" };
      if (!no) continue;
      const numberKey = (m[slot + "_bracket_side"] || "") + no;
      const name = _playerNameKey(m[slot + "_name"] || "");
      if (numbers.has(numberKey) && numbers.get(numberKey) !== name) return { error: "原本の枠番号が重複しています（" + no + "）" };
      numbers.set(numberKey, name);
    }
  }
  // 保存時は回戦と対戦位置から配線し直す。明記された進出先を黙って変えない。
  for (const m of data.matches) {
    const r = m.bracket_round ?? 1, pos = m.bracket_pos ?? 0;
    const target = positions.get((r + 1) + "-" + Math.floor(pos / 2));
    // 空欄から両者棄権を推定しない。進出先の対戦・勝者が書かれていれば原本確認に戻す。
    if (m.result?.both_absent === true) {
      const result=m.result, field="player"+(pos%2+1)+"_";
      if (m.needs_review || result.winner_name || result.winner_id || result.winner_slot || result.walkover ||
          result.winner_sets || result.loser_sets || result.sets?.length ||
          [m.player1_name,m.player2_name].some(n=>typeof n!=="string" || !n.trim() || n==="BYE"))
        return {error:"両者棄権には対戦者2名を指定し、勝者・ゲーム数は空欄にしてください"};
      if (target && (target.result || target.needs_review || target[field+"bracket_number"] ||
          target[field+"entrant_id"] || target[field+"player_no"] || target[field+"partner_player_no"] ||
          (target[field+"name"] && target[field+"name"]!=="BYE")))
        return {error:"両者棄権の進出先に選手や結果が指定されています"};
      // 次戦に相手の名前を先に書いた結果表でも、別の山の勝者と矛盾すれば自動進出させない。
      const other=positions.get(r+"-"+(pos^1)), opponent=target?.["player"+(2-pos%2)+"_name"];
      if (other && opponent && opponent!=="BYE" &&
          (other.needs_review || !other.result?.winner_name ||
           normalizeName(other.result.winner_name)!==normalizeName(opponent)))
        return {error:"両者棄権の次に進出する選手と、もう一方の試合の勝者を確認してください"};
    }
    if ((m.next_match_id !== undefined && (m.next_match_id !== (target?.id ?? null) || (target && !m.next_match_id))) ||
        (target && m.next_slot != null && m.next_slot !== pos % 2 + 1)) {
      return { error: "原本の進出先または進出枠が対戦位置と一致しません（" + r + "-" + pos + "）" };
    }
  }
  if (data.bracket_size && (data.bracket_size < size || !Number.isInteger(Math.log2(data.bracket_size))))
    return { error: "対戦位置とトーナメントの大きさが一致しません" };
  data = { ...data, bracket_size: data.bracket_size || size };
  // 破壊的取込ガード: 既存の event 試合を置換する。結果入力済みなら force 無しで上書きしない。
  const g = _destructiveGuard(tournamentId, data.event, data.force, "この種目に取り込み");
  if (g) return g;

  let unitAt;
  const plan = _planBracketEntries(tournamentId, data.event, (rows) => {
    const slots = _bracketSlotPeople(data.matches, new Set(rows.map(e => e.id)));
    unitAt = slots.at;
    return slots.people;
  }, opts.links);
  if (plan.error) return plan;
  if (data.verify_draw === true) {
    for (const [i, unit] of plan.units.entries()) {
      const e = plan.entries.get(i);
      if (unit.notes.length || unit.people.some((p,j) => {
        if (!e || !p.pid) return false;
        const partner = j ? e.partner_player_id : e.player_id;
        return partner && resolvePlayerId(partner) !== p.pid;
      })) return {error: "組合せの" + (i+1) + "件目の選手番号と氏名・申込を照合してください"};
    }
  }
  if (opts.dry_run) return plan.review;
  return _allOrNothing(() => _writeMatches(tournamentId, data, plan, unitAt));
}
// 各枠の人を「表の1人」にまとめる。今までどおり、氏名と所属が同じなら同じ人。1回戦で出場者ID(書き出したもの)か
// 選手番号が違えば、同姓同名の別の人とみなす。後の回戦の枠は、ID・番号・前の試合の順で、その中のだれかに決める。
// IDと番号は氏名も同じときだけ使う(写し間違いで、別の氏名の人とまとめないため)。
// 戻り値 { people: [{name, team, nos, entrant_id}], at: Map("回戦-位置-枠" → people の番号) }
function _bracketSlotPeople(matches, applicantIds) {
  const people = [], at = new Map();
  const slots = matches.flatMap(m => [1, 2].map(s => ({ m, s, r: m.bracket_round || 1, p: m.bracket_pos || 0 }))).sort((a, b) => a.r - b.r);
  for (const { m, s, r, p } of slots) {
    const get = (k) => m["player" + s + "_" + k] || "";
    const name = get("name"), team = get("team"), key = _playerNameKey(name);
    if (!name || name === "BYE") continue;
    const id = applicantIds.has(get("entrant_id")) ? get("entrant_id") : "";
    const printed = get("bracket_number") ? get("bracket_side") + String(get("bracket_number")) : "";
    const nos = [get("player_no"), get("partner_player_no")], no = nos.some(Boolean) ? nos.map(_bracketPlayerNo).join("/") : "";
    let who = (id && people.find(x => x.entrant_id === id && x.key === key)) || (no && people.find(x => x.no === no && x.key === key && !(id && x.entrant_id)));
    if (!who) {
      const same = people.filter(x => x.name === name && x.team === team && (!printed || !x.printed || x.printed === printed));
      const before = [1, 2].map(k => at.get(`${r - 1}-${p * 2 + s - 1}-${k}`));
      // 勝ち上がった枠は直前の枝で一意に確定する。決勝だけ所属の略称が違っても新しい選手を作らない。
      const upstream = before.filter(x => x && x.key === key && (!printed || !x.printed || printed === x.printed) &&
        (!no || !x.no || x.no === no) && (!id || !x.entrant_id || x.entrant_id === id));
      who = r === 1 ? same.find(x => !(id && x.entrant_id) && !(no && x.no)) :
        upstream.length === 1 ? upstream[0] : same.find(x => before.includes(x)) || same[0];
    }
    if (!who) people.push(who = { name, team, key, nos, no, printed, entrant_id: id });
    who.entrant_id = who.entrant_id || id;
    if (!who.no) Object.assign(who, { nos, no });
    at.set(`${r}-${p}-${s}`, who);
  }
  return { people, at: new Map([...at].map(([k, who]) => [k, people.indexOf(who)])) };
}
function _writeMatches(tournamentId, data, plan, unitAt) {
  // 既存削除（再生成）はトランザクション内(下記 txn 冒頭)で行う。
  // 外で先に消すと、挿入が throw した際に event が試合ゼロのまま残る(復旧不能)。

  // bracket_size / total_rounds 推定
  // ※ insert 側は (m.bracket_round || 1) で round1 扱いするため、ここも同じ既定値に揃える。
  //   (bracket_round 未指定の取込データで round1 のBYE自動繰り上げ・選手番号付与が漏れるのを防ぐ)
  const round1Matches = data.matches.filter(m => (m.bracket_round || 1) === 1);
  const bracketSize = data.bracket_size;
  const totalRounds = Math.log2(bracketSize);

  // (round, pos) → id マップ
  const idByPos = {};
  const orderByRound = new Map();
  data.matches.forEach(m => {
    idByPos[`${m.bracket_round || 1}-${m.bracket_pos || 0}`] = uid();
    if (/^[1-6]回戦$/.test(m.round)) orderByRound.set(m.bracket_round,getRoundOrder(m.round));
  });

  let newPlayers = 0;
  let withResult = 0;

  function importedWinnerSlot(m) {
    const name = normalizeName(m.result && m.result.winner_name);
    if (!name) return null;
    const p1 = name === normalizeName(m.player1_name);
    const p2 = name === normalizeName(m.player2_name);
    return p1 === p2 ? null : (p1 ? 1 : 2);
  }
  function needsResultReview(m) {
    return m.needs_review === true || !!(m.result && m.result.winner_name && importedWinnerSlot(m) === null);
  }

  // 既存 entrants の削除も下記 txn 内で実施(挿入失敗時に巻き戻すため)。

  // 表の1人につき出場者は1つ(後の回戦の枠も同じ出場者)。申込に結びついた人は申込の出場者を使い、
  // 表にも申込の氏名・所属で載せる。所属は、組合せに2人ぶん書かれているときだけ相方の所属もつなぐ。
  // 既存DBとの自動照合は氏名・所属の一意一致に限る。人数分のDB全走査を避ける。
  const lookupKey = (name, team) => [_playerNameKey(name), normalizeName(team)].join("|");
  const byIdentity = new Map();
  for (const person of sqlite.prepare("SELECT id, name, team FROM players").all()) {
    const k = lookupKey(person.name, person.team);
    byIdentity.set(k, byIdentity.has(k) ? null : person);
  }
  const seatOfUnit = new Map();
  const seatAt = (m, s) => {
    const u = unitAt.get(`${m.bracket_round || 1}-${m.bracket_pos || 0}-${s}`);
    if (u === undefined) return { entrantId: null, playerId: null, name: m["player" + s + "_name"] || "", team: m["player" + s + "_team"] || "" };
    if (!seatOfUnit.has(u)) seatOfUnit.set(u, seatFor(u, m["player" + s + "_name"], m["player" + s + "_team"] || "", m["player" + s + "_gender"]));
    return seatOfUnit.get(u);
  };
  const seatFor = (u, name, team, gender) => {
    const e = _applicantForUnit(plan, u);
    if (e) {
      const both = e.partner_team && /[\/／]/.test(team);
      return { entrantId: e.id, playerId: e.player_id || null, name: e.display_name || e.name, team: both ? `${e.team} / ${e.partner_team}` : e.team || "" };
    }
    const unit = plan.units[u];
    if (unit.people.length === 2) {
      // 1組を1人の選手として登録しない。相方の所属とIDも大会内の拘束判定に使う。
      const [a,b] = unit.people;
      const resolve = (x) => _numberFor(unit, x.name)?.pid || byIdentity.get(lookupKey(x.name, x.team || a.team || ""))?.id || null;
      const pair = createEntrant({ tournament_id: tournamentId, event: data.event, is_doubles: 1,
        name: a.name.trim(), team: (a.team || "").trim(), player_id: resolve(a),
        partner_name: b.name.trim(), partner_team: (b.team || a.team || "").trim(), partner_player_id: resolve(b) });
      if (!pair?.id) throw new Error(pair?.error || "ペアの登録に失敗しました");
      return { entrantId: pair.id, playerId: pair.player_id || null, name, team };
    }
    // 選手リンク（名前で検索、新規はDBに作る）
    // 混合(mixed)は性別が一意に決まらないのでマスタDBへ自動作成しない(手動)。性別明記の種目はその性別で登録。
    const _eg = _eventGender(data.event);
    const no = _numberFor(plan.units[u], name);   // 選手番号があれば、氏名で探すより先
    let pp = no ? stmts.getPlayer.get(no.pid) : byIdentity.get(lookupKey(name, team));
    if (!pp && !byIdentity.has(lookupKey(name, team)) && data.auto_create_players !== false && _eg !== "mixed") {
      try {
        pp = createPlayer({ name, team, gender: (_eg === "male" || _eg === "female") ? _eg : (gender || "male") });
        newPlayers++;
      } catch (err) {
        if (err.code !== "INVALID_NAME") throw err;
      }
    }
    const made = createEntrant({ tournament_id: tournamentId, event: data.event, name, team, player_id: pp ? pp.id : null });
    return { entrantId: made.id, playerId: pp ? pp.id : null, name, team };
  };

  const txn = sqlite.transaction(() => {
    // 再生成: 既存の試合と entrants の削除も同一トランザクション内で行う
    // (途中で throw した際に旧データごと巻き戻し、event が空になるのを防ぐ)。
    if (data.regenerate !== false) {
      opStmts.deleteEventMatches.run(tournamentId, data.event);
    }
    _clearForImport(tournamentId, data.event, plan, data.regenerate);   // 申込の出場者は消さない
    // 全試合 insert
    data.matches.forEach(m => {
      const r = m.bracket_round || 1;
      const p = m.bracket_pos || 0;
      const id = idByPos[`${r}-${p}`];
      // 次の試合
      const nextRound = r + 1;
      const nextPos = Math.floor(p / 2);
      const nextSlot = (p % 2) + 1;
      const nextId = idByPos[`${nextRound}-${nextPos}`] || null;

      const p1 = seatAt(m, 1), p2 = seatAt(m, 2);
      const bothReady = p1.name && p2.name && p1.name !== "BYE" && p2.name !== "BYE";
      const roundName = m.round || roundNameForBracket(r, totalRounds);
      const prior = orderByRound.get(r-1);

      const matchNoNum = m.match_no || (p + 1);
      opStmts.insertFullMatch.run({
        id, tournament_id: tournamentId,
        event: data.event,
        round: roundName,
        round_order: roundName==="スーパーシード戦" && prior ? prior-0.5 : getRoundOrder(roundName),
        match_no: matchNoNum,
        match_label: (m.bracket_round || r) + "-" + matchNoNum,
        winner_id: null, loser_id: null,
        winner_name: "", loser_name: "",
        winner_team: "", loser_team: "",
        sets_json: "[]", winner_sets: 0, loser_sets: 0,
        played_at: "", note: "",
        status: m.status === "completed" ? "pending" : (bothReady ? "pending" : "waiting"),
        table_no: 0,
        referee_id: null, referee_name: "",
        player1_id: p1.playerId, player2_id: p2.playerId,
        player1_name: p1.name, player2_name: p2.name,
        player1_team: p1.team, player2_team: p2.team,
        next_match_id: nextId, next_slot: nextSlot,
        called_at: "", started_at: "", finished_at: "",
        bracket_pos: p, bracket_round: r,
        // entrants も自動作成 (取込された全選手をマスタDB+entrants に登録)
        player1_entrant_id: p1.entrantId,
        player2_entrant_id: p2.entrantId,
      });
    });

    // round1 BYEを自動進行
    round1Matches.forEach(m => {
      const id = idByPos[`1-${m.bracket_pos || 0}`];
      const p1IsBye = !m.player1_name || m.player1_name === "BYE";
      const p2IsBye = !m.player2_name || m.player2_name === "BYE";
      if (p1IsBye && !p2IsBye) {
        finishMatchInternal(id, { winner_slot: 2, sets: [] });
      } else if (p2IsBye && !p1IsBye) {
        finishMatchInternal(id, { winner_slot: 1, sets: [] });
      }
    });

    // 疑義のある対戦(needs_review): 自動で確定せず「要確認(手動推奨)」の印だけ付ける。結果は入れない
    // (読み取りの候補は review_note に残す)。運営が画面で勝者を選んで確定するまで、勝敗・Eloに入れない。
    data.matches.forEach(m => {
      if (!needsResultReview(m)) return;
      const id = idByPos[`${m.bracket_round || 1}-${m.bracket_pos || 0}`];
      // BYEは対戦結果の推定とは別に進出が確定する。手動確定できない要確認を残さない。
      const saved = stmts.getMatch.get(id);
      if ((saved.player1_name === "BYE" && saved.player2_name && saved.player2_name !== "BYE") ||
          (saved.player2_name === "BYE" && saved.player1_name && saved.player1_name !== "BYE") ||
          (saved.status === "completed" && saved.is_walkover && (!saved.player1_name || !saved.player2_name))) return;
      const r = m.result || {};
      const note = JSON.stringify({
        note: String(m.review_note || r.review_note || (m.needs_review === true ? "" : "勝者名を対戦者のどちらかに特定できません")).slice(0, 300),
        guess_winner: String(r.winner_name || "").slice(0, 80),
        guess_winner_sets: Number.isFinite(+r.winner_sets) ? +r.winner_sets : null,
        guess_loser_sets: Number.isFinite(+r.loser_sets) ? +r.loser_sets : null,
        guess_walkover: !!r.walkover,
      });
      sqlite.prepare("UPDATE matches SET review_state='pending', review_note=? WHERE id=?").run(note, id);
    });
    // 行の順番に依存せず、両者棄権の次戦は通常の進出処理だけで一度だけ確定する。
    for (const m of [...data.matches].sort((a,b)=>(a.bracket_round||1)-(b.bracket_round||1))) {
      if (needsResultReview(m) || !m.result) continue;
      const id = idByPos[`${m.bracket_round || 1}-${m.bracket_pos || 0}`];
      const saved=stmts.getMatch.get(id);
      if (m.result.both_absent===true) {
        if (saved.status==="completed" || [1,2].some(s=>saved["player"+s+"_entrant_id"]!==seatAt(m,s).entrantId))
          return {error:"両者棄権の対戦者と前の試合の進出者が一致しません"};
        finishMatchInternal(id,{both_absent:true,sets:[]});
        withResult++;
        continue;
      }
      if (!m.result.winner_name || importedWinnerSlot(m)===null || saved.status==="completed") continue;
      // 勝者がどちらか判定 (名前で)
      finishMatchInternal(id, {
        winner_slot: importedWinnerSlot(m),
        sets: Array.isArray(m.result.sets) ? m.result.sets : [],
        winner_sets: m.result.winner_sets,
        loser_sets: m.result.loser_sets,
        walkover: !!m.result.walkover,   // 棄権(不戦勝): 戦績・Eloには入れず、出場にだけ数える
      });
      withResult++;
    }
  });
  const failure=txn();
  if (failure?.error) return failure;

  // BYE(シード)の取りこぼしを最終的に解消: 残った「実選手 vs BYE」を自動繰り上げ
  // (round1 ループで拾えない位置のBYEや、bracket_round未指定データでも確実に進める)
  autoAdvanceByes(tournamentId, data.event);

  // 各出場枠の初登場を左から並べる。進出済みの名前を重ねて採番しない。
  // 原本の通し番号があれば優先。通常の左右別番号と途中登場するスーパーシードに対応。
  const leaves = new Map();
  for (const m of data.matches) {
    const r = m.bracket_round || 1;
    for (const side of [1,2]) {
      const eid = seatAt(m, side).entrantId;
      if (!eid || (leaves.has(eid) && leaves.get(eid).r <= r)) continue;
      const offset = (2 * (m.bracket_pos || 0) + side - 1) * (2 ** (r - 1));
      const lr = m["player" + side + "_bracket_side"];
      leaves.set(eid, { eid, r, offset, side: ["L","R"].includes(lr) ? lr : offset < bracketSize / 2 ? "L" : "R",
        no: Number(m["player" + side + "_bracket_number"] || 0) });
    }
  }
  const ordered = [...leaves.values()].sort((a,b) => a.offset - b.offset);
  const compact = ordered.some(x => x.r > 1);
  const used = new Set(ordered.filter(x => x.no).map(x => x.no));
  const explicit = used.size > 0;
  let serial = 0;
  for (const leaf of ordered) {
    let no = leaf.no;
    if (!no && (compact || explicit)) {
      while (used.has(++serial)) {}
      no = serial;
    }
    entrantStmts.setBracketNumber.run(no || leaf.offset % (bracketSize / 2) + 1, leaf.side, leaf.eid);
  }

  return {
    success: true,
    event: data.event,
    bracket_size: bracketSize,
    total_rounds: totalRounds,
    total_matches: data.matches.length,
    new_players: newPlayers,
    matches_with_results: withResult,
    ..._entryCounts(plan),
  };
}

// ── 試合の手動編集 (任意のフィールドを書き換え) ──
// 進行管理データ含む全フィールドを編集可能
function editMatch(matchId, data) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return null;

  // 部分更新で undefined は触らない
  const set = (k, v) => v != null ? v : m[k];

  // 選手解決 (id/name/team)
  function resolve(prefix, dataKey) {
    let id = data[`${dataKey}_id`];
    let name = data[`${dataKey}_name`];
    let team = data[`${dataKey}_team`];
    if (id !== undefined) {
      // id が明示されたら lookup して name/team も更新 (上書き指定が無ければ)
      const p = id ? stmts.getPlayer.get(id) : null;
      if (p) {
        name = name !== undefined ? name : p.name;
        team = team !== undefined ? team : p.team;
      } else if (id === null || id === "") {
        id = null;
      }
    }
    return {
      id: id !== undefined ? id : m[`${prefix}_id`],
      name: name !== undefined ? name : m[`${prefix}_name`],
      team: team !== undefined ? team : m[`${prefix}_team`],
    };
  }
  const p1 = resolve("player1", "player1");
  const p2 = resolve("player2", "player2");
  const ref = data.referee_id !== undefined
    ? (data.referee_id ? stmts.getPlayer.get(data.referee_id) : null)
    : null;

  const round = set("round", data.round);
  const newStatus = data.status || m.status;
  const sets = data.sets !== undefined ? (Array.isArray(data.sets) ? data.sets : []) : null;

  const table=data.table_no!==undefined ? parseInt(data.table_no)||0 : m.table_no;
  if (m.referee_source_id && (table!==m.table_no || newStatus!==m.status ||
      (data.referee_id!==undefined && (data.referee_id||null)!==m.referee_id) || data.referee_required===false))
    return {error:"敗者審判の担当中です。結果登録または呼出取消から操作してください"};
  if (newStatus==="on_table" || newStatus==="pending") {
    const check={...m,player1_id:p1.id,player2_id:p2.id,player1_name:p1.name,player2_name:p2.name};
    const index=courtIndex(m.tournament_id);
    if (newStatus==="on_table" && index.nextRefs.has(table))
      return {error:"待機中の審判がいます。空台から呼び出してください"};
    if (newStatus==="on_table" && index.blocks(check,false).length)
      return {error:"試合または審判を担当中の選手は台に入れられません"};
    const duty=data.referee_id===undefined ? {id:m.referee_id,name:m.referee_name} : ref;
    if (data.referee_id && !duty) return {error:"審判の選手が見つかりません"};
    if (m.status==="on_table" && (m.referee_id || m.referee_name) && !duty?.name)
      return {error:"担当中の審判を外すには交代の選手を指定してください"};
    if (m.referee_partner_name) {
      const error=index.refereeError(check,{id:m.referee_partner_id,name:m.referee_partner_name});
      if (error) return {error};
    }
    if (duty?.name) {
      const error=index.refereeError(check,duty);
      if (error) return {error};
    }
  }
  // 直接SQL更新 (全フィールド対応)
  sqlite.prepare(`
    UPDATE matches SET
      event = ?, round = ?, round_order = ?, match_no = ?,
      player1_id = ?, player1_name = ?, player1_team = ?,
      player2_id = ?, player2_name = ?, player2_team = ?,
      referee_id = ?, referee_name = ?, referee_required = ?,
      table_no = ?, status = ?,
      note = ?
    WHERE id = ?
  `).run(
    set("event", data.event),
    round,
    data.round !== undefined ? getRoundOrder(round) : m.round_order,
    set("match_no", data.match_no),
    p1.id, p1.name || "", p1.team || "",
    p2.id, p2.name || "", p2.team || "",
    data.referee_id !== undefined ? (data.referee_id || null) : m.referee_id,
    data.referee_id !== undefined ? (ref ? ref.name : "") : m.referee_name,
    data.referee_required !== undefined ? (data.referee_required ? 1 : 0) : m.referee_required,
    data.table_no !== undefined ? parseInt(data.table_no) || 0 : m.table_no,
    newStatus,
    set("note", data.note),
    matchId,
  );

  // 結果情報も指定されていれば更新
  if (data.winner_slot || data.winner_id || sets !== null ||
      data.winner_sets !== undefined || data.loser_sets !== undefined) {
    const m2 = stmts.getMatch.get(matchId);
    let winner, loser, winnerIsP1 = null;
    // 注意: entrant ブラケットは player1_id/player2_id が両方 null になり得るため、
    //       id 比較(null===null=true)で side を判定すると誤る。side を明示的に確定する。
    if (data.winner_slot === 2 || (data.winner_id != null && data.winner_id === m2.player2_id)) {
      winner = { id: m2.player2_id, name: m2.player2_name, team: m2.player2_team };
      loser = { id: m2.player1_id, name: m2.player1_name, team: m2.player1_team };
      winnerIsP1 = false;
    } else if (data.winner_slot === 1 || (data.winner_id != null && data.winner_id === m2.player1_id)) {
      winner = { id: m2.player1_id, name: m2.player1_name, team: m2.player1_team };
      loser = { id: m2.player2_id, name: m2.player2_name, team: m2.player2_team };
      winnerIsP1 = true;
    }
    if (winner) {
      const useSets = sets !== null ? sets : JSON.parse(m2.sets_json || "[]");
      let ws = 0, ls = 0;
      useSets.forEach(s => {
        if (Array.isArray(s) && s.length === 2) {
          // winnerIsP1 は上で side 確定済み (id 比較しないこと: entrant=null同士で誤判定するため)
          if (winnerIsP1) {
            if (s[0] > s[1]) ws++; else if (s[1] > s[0]) ls++;
          } else {
            if (s[1] > s[0]) ws++; else if (s[0] > s[1]) ls++;
          }
        }
      });
      // is_walkover を再計算 (#11): 旧W.O./BYE フラグが残って実結果がW/Lに算入されない問題を防ぐ。
      const isWO = !!data.walkover || winner.name === "BYE" || loser.name === "BYE";
      // 完了済み結果を編集する場合は旧Eloを厳密に巻き戻してから新Eloを適用する (#4)。
      // m は編集前の行 = 旧結果の差分を保持。finishMatchInternal と同じ「保存差分」方式で整合させる。
      if (m.status === "completed") reverseEloForMatch(m);
      let wDelta = 0, lDelta = 0;
      if (!isWO && winner.id && loser.id) {
        const wp = stmts.getPlayer.get(winner.id);
        const lp = stmts.getPlayer.get(loser.id);
        if (wp && lp) {
          const { newWin, newLose } = calcElo(wp.rating, lp.rating);
          wDelta = newWin - wp.rating; lDelta = newLose - lp.rating;
          stmts.updateRating.run(newWin, wp.id);
          stmts.updateRating.run(newLose, lp.id);
        }
      }
      sqlite.prepare(`
        UPDATE matches SET
          winner_id = ?, loser_id = ?,
          winner_name = ?, loser_name = ?,
          winner_team = ?, loser_team = ?,
          sets_json = ?, winner_sets = ?, loser_sets = ?,
          is_walkover = ?, winner_rating_delta = ?, loser_rating_delta = ?, winner_entrant_id = ?,
          status = 'completed', finished_at = COALESCE(NULLIF(finished_at,''), datetime('now','localtime'))
        WHERE id = ?
      `).run(
        winner.id, loser.id,
        winner.name, loser.name,
        winner.team, loser.team,
        JSON.stringify(useSets),
        data.winner_sets !== undefined ? data.winner_sets : ws,
        data.loser_sets !== undefined ? data.loser_sets : ls,
        isWO ? 1 : 0, wDelta, lDelta,
        (winnerIsP1 ? m2.player1_entrant_id : m2.player2_entrant_id) || "",
        matchId,
      );
      // 団体戦(tie)の安全策: 汎用編集で勝者/スコアを変えると内訳(tie_results)が古いまま残り、
      // 順位表/星取表(tie_results を正とする)と winner_name が恒久矛盾する。内訳をクリアして
      // 集計を winner_name 基準に一本化する(個別試合のセット/得点は失われるが矛盾を断つ)。
      // ※正規の運用では団体結果の修正は専用フロー(openTeamResultInput correct)を使うこと。
      if (m2.tie_results && String(m2.tie_results).length > 2) {
        sqlite.prepare("UPDATE matches SET tie_results='' WHERE id=?").run(matchId);
      }
      // 勝者を次戦へ送り込む (#190: 手動編集で結果を入れてもブラケットが進まない不具合を修正)
      // ただし次戦が既に進行中/完了済みなら、スロット上書きで下流を壊すため自動進出はしない
      // (correctResult と同じ安全策。必要時は本部が個別に修正)。
      if (m2.next_match_id) {
        const nm = stmts.getMatch.get(m2.next_match_id);
        if (nm && (nm.status === "completed" || nm.status === "on_table")) {
          console.warn(`editMatch: 次戦 ${nm.id} が ${nm.status} のため自動進出をスキップ`);
        } else {
          try {
            advanceWinnerInline(m2.next_match_id, m2.next_slot === 2 ? 2 : 1,
              { id: winner.id, name: winner.name, team: winner.team });
          } catch (e) { console.error("editMatch advance error:", e); }
        }
      }
    }
  }

  return stmts.getMatch.get(matchId);
}

// 運営ルール設定を更新（敗者審判ルール等）
function setOperationSettings(tournamentId, settings) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  const enforce = settings.enforce_referee_rule == null
    ? t.enforce_referee_rule
    : (settings.enforce_referee_rule ? 1 : 0);
  sqlite.prepare(`
    UPDATE tournaments SET enforce_referee_rule = ?,
      updated_at = datetime('now','localtime') WHERE id = ?
  `).run(enforce, tournamentId);
  return stmts.getTournament.get(tournamentId);
}

// 既定の4行11列は大会ごとの実台数を優先する。観戦盤面、呼出、審判票で統一する。
function courtCapacity(t) {
  const rows = t.court_rows || 4, cols = t.court_cols || 11;
  const n = Number(t.court_count);
  if (rows === 4 && cols === 11 && Number.isSafeInteger(n) && n > 0) return Math.min(n, 20 * 30);
  return rows * cols;
}

function courtReductionError(t, count) {
  if (count >= courtCapacity(t)) return null;
  const active = sqlite.prepare("SELECT table_no, extra_tables FROM matches WHERE tournament_id=? AND status='on_table'").all(t.id);
  for (const m of active) {
    const busy = [m.table_no, ...(m.extra_tables || "").split(",").map(Number)].find(no => no > count);
    if (busy) return { error: busy + "番台は使用中です。試合を終了するか呼出を取り消してから台数を変更してください。" };
  }
  for (const no of courtIndex(t.id).nextRefs.keys()) {
    if (no > count) return { error: no + "番台は審判が待機中です。待機を解除してから台数を変更してください。" };
  }
  return null;
}

// 台レイアウトを更新
function setCourtLayout(tournamentId, layout) {
  const t = stmts.getTournament.get(tournamentId);
  if (!t) return null;
  const rows = parseInt(layout.court_rows) || t.court_rows || 4;
  const cols = parseInt(layout.court_cols) || t.court_cols || 11;
  if (rows < 1 || rows > 20 || cols < 1 || cols > 30) return { error: "行数は1〜20、列数は1〜30で指定してください。" };
  const blocked = courtReductionError(t, rows * cols);
  if (blocked) return blocked;
  const hq = layout.hq_position || t.hq_position || "bottom";
  const origin = layout.numbering_origin || t.numbering_origin || "bottom-right";
  // court_count もレイアウトに同期する。列既定値が 4×11 のため「明示的に44コートを保存」と
  // 「未設定」を rows/cols では区別できず、getOperationState の縮小推定(court_count からの
  // グリッド導出)が明示保存を上書きして4台になるバグの修正。レイアウト保存=正とする。
  sqlite.prepare(`
    UPDATE tournaments SET court_rows=?, court_cols=?, hq_position=?,
      numbering_origin=?, court_count=?, updated_at=datetime('now','localtime') WHERE id=?
  `).run(rows, cols, hq, origin, rows * cols, tournamentId);
  return stmts.getTournament.get(tournamentId);
}

// 既存DBのチーム名混入クリーンアップ
// players テーブルから looksLikeValidPlayerName で NG と判定される行を削除
function cleanupInvalidPlayers(opts = {}) {
  // 統合済み(merged_into あり)はリダイレクトとして残す決まりなので対象にしない
  const all = sqlite.prepare("SELECT id, name, team FROM players WHERE merged_into IS NULL").all();
  const ids = [];
  for (const p of all) {
    const v = looksLikeValidPlayerName(p.name);
    if (!v.ok) ids.push({ id: p.id, name: p.name, team: p.team || "", reason: v.reason });
  }
  // プレビュー: 件数と見本だけを返し、何も消さない
  if (opts.dry_run) return { dry_run: true, count: ids.length, samples: ids.slice(0, 50) };
  // entrants からのリンク解除のみ (削除はせず player_id=null)
  const delStmt = sqlite.prepare("DELETE FROM players WHERE id = ?");
  const unlinkE = sqlite.prepare(
    "UPDATE entrants SET player_id=NULL WHERE player_id = ?");
  const unlinkM1 = sqlite.prepare(
    "UPDATE matches SET player1_id=NULL WHERE player1_id = ?");
  const unlinkM2 = sqlite.prepare(
    "UPDATE matches SET player2_id=NULL WHERE player2_id = ?");
  const unlinkM3 = sqlite.prepare(
    "UPDATE matches SET referee_id=NULL WHERE referee_id = ?");
  const unlinkRefPartner = sqlite.prepare("UPDATE matches SET referee_partner_id=NULL WHERE referee_partner_id = ?");
  const unlinkM4 = sqlite.prepare(
    "UPDATE matches SET winner_id=NULL WHERE winner_id = ?");
  const unlinkM5 = sqlite.prepare(
    "UPDATE matches SET loser_id=NULL WHERE loser_id = ?");
  const txn = sqlite.transaction(() => {
    for (const { id } of ids) {
      unlinkE.run(id); unlinkM1.run(id); unlinkM2.run(id);
      unlinkM3.run(id); unlinkRefPartner.run(id); unlinkM4.run(id); unlinkM5.run(id);
      delStmt.run(id);
    }
  });
  txn();
  return { removed: ids.length, details: ids };
}

// ─── app_kv (VAPID鍵など) + Web Push 購読 ───────────────
const kvStmts = {
  get: sqlite.prepare(`SELECT v FROM app_kv WHERE k=?`),
  set: sqlite.prepare(`INSERT INTO app_kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`),
};
function kvGet(k) { const r = kvStmts.get.get(k); return r ? r.v : null; }
function kvSet(k, v) { kvStmts.set.run(k, String(v == null ? "" : v)); }

// 一括更新や別接続からの訂正も、元データの保存と同じトランザクションで名鑑へ知らせる。
const PUBLIC_PLAYER_DATA_REVISION = "public_player_data_revision";
for (const table of ["players", "matches", "entrants", "tournaments"]) {
  for (const action of ["INSERT", "UPDATE", "DELETE"]) {
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS pub_player_revision_${table}_${action.toLowerCase()}
      AFTER ${action} ON ${table}
      BEGIN
        INSERT INTO app_kv (k,v) VALUES ('${PUBLIC_PLAYER_DATA_REVISION}', lower(hex(randomblob(16))))
        ON CONFLICT(k) DO UPDATE SET v=excluded.v;
      END;`);
  }
}

for (const table of ["matches", "entrants", "tournaments"]) {
  const col = table === "tournaments" ? "id" : "tournament_id";
  const bump = (row, where = "1") => `
    INSERT INTO app_kv (k, v)
      SELECT '${OPS_REVISION_PREFIX}' || ${row}.${col}, lower(hex(randomblob(16)))
      WHERE ${where}
    ON CONFLICT(k) DO UPDATE SET v=excluded.v;`;
  for (const action of ["INSERT", "UPDATE", "DELETE"]) {
    const body = action === "DELETE" ? (table === "tournaments"
      ? `DELETE FROM app_kv WHERE k = '${OPS_REVISION_PREFIX}' || OLD.id;` : bump("OLD"))
      : bump("NEW") + (action === "UPDATE" ? bump("OLD", `OLD.${col} IS NOT NEW.${col}`) : "");
    sqlite.exec(`CREATE TRIGGER IF NOT EXISTS ops_revision_${table}_${action.toLowerCase()}
      AFTER ${action} ON ${table}
      BEGIN ${body} END;`);
  }
}

// ─── DB スナップショット (試合中の自動バックアップ + 手動保存/復元) ───────────
const SNAP_KEEP = parseInt(process.env.SNAPSHOT_KEEP) || 40;

function listSnapshots() {
  return snapshots.inspect()
    .map(({ name: f, st }) => {
      return { name: f, size: st.size, mtime: st.mtimeMs,
        created_at: new Date(st.mtimeMs).toISOString(),
        kind: f.startsWith("auto_") ? "auto" : f.startsWith("prerestore_") ? "prerestore" : "manual" }; })
    .sort((a, b) => b.mtime - a.mtime);
}
function rotateSnapshots(keep) {
  keep = keep || SNAP_KEEP;
  // prerestore_* は安全網なので別枠で少数だけ残す
  const files = snapshots.inspect().sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const pre = s => s.name.startsWith("prerestore_");
  for (const s of [...files.filter(s => !pre(s)).slice(keep), ...files.filter(pre).slice(5)]) fs.rmSync(s.file, { force: true });
}
// オンラインバックアップ (WAL/同時書込み下でも安全)。Promise を返す。
async function createSnapshot(reason) {
  const kind = reason === "auto" ? "auto" : "manual";
  const { name, pending, publish, discard } = snapshots.reserve(kind);
  try {
    await sqlite.backup(pending);
    const size = fs.statSync(pending).size;
    publish();
    rotateSnapshots();
    return { ok: true, name, size, created_at: new Date().toISOString(), reason: reason || "manual" };
  } finally { discard(); }
}
// 名前を安全化してフルパスを返す (パストラバーサル防止)。存在しなければ null。
function snapshotPath(name) {
  return snapshots.inspect().find(s => s.name === name)?.file || null;
}
function hasOngoingTournament() {
  return !!sqlite.prepare(`SELECT 1 FROM tournaments WHERE status='ongoing' LIMIT 1`).get();
}

// ─── オーナー監査ログ (上級権限での破壊的操作の証跡) ───────────────
// 氏名・IP・URL・データ本文を残さず、担当コードと操作種別だけを記録する。
sqlite.exec(`CREATE TABLE IF NOT EXISTS owner_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT DEFAULT (datetime('now','localtime')),
  action TEXT NOT NULL,
  detail TEXT DEFAULT '',
  operator TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  privacy_v2 INTEGER DEFAULT 0
)`);
try {
  const cols = sqlite.prepare("PRAGMA table_info(owner_audit)").all();
  if (!cols.some(c => c.name === "privacy_v2")) sqlite.exec("ALTER TABLE owner_audit ADD COLUMN privacy_v2 INTEGER DEFAULT 0");
  // 旧形式は詳細・氏名・IPを保持していたため、初回移行で不可逆に匿名化する。
  sqlite.prepare("UPDATE owner_audit SET detail='', operator='', ip='', privacy_v2=1 WHERE COALESCE(privacy_v2,0)=0").run();
  // 旧版では抽選・名寄せの担当欄に自由入力の氏名を許していた。新形式の担当コードと
  // 区別できない既存値は消去し、監査台帳から個人名が残らないようにする。
  sqlite.prepare("UPDATE draw_log SET drawn_by='' WHERE COALESCE(drawn_by,'')<>''").run();
  sqlite.prepare("UPDATE player_merges SET operator='', undo_operator='' WHERE COALESCE(operator,'')<>'' OR COALESCE(undo_operator,'')<>''").run();
} catch (e) {}
// ─── 大会ごとの申込バックアップ / 復元(2026-11-25 オーナー依頼) ─────────────────────────────
// 1つの大会の「申込」だけを、機械可読の1ファイル(JSON)に書き出し、後から読み込んで戻せる。
// 含める: 申込原本(entry_submissions)・申込由来の出場者(entrants。申込番号のあるもの)・申込番号の対応(submission_tokens。
//   ハッシュのまま)・変更履歴(entry_changes)・削除した申込の控え(deleted_submissions)・大会の申込設定(種目・参加費・項目など)。
// 含めない: 選手DBの成績・他の大会・組合せと試合・スプレッドシート控えの送信記録(sheet_backup_log)・メール送信待ち。
// 復元の決まり: ①ID(申込ID。申込IDが違っても同じ op_id なら同じ申込)で、すでにあるものは飛ばす=同じファイルを2回読んでも二重にならない
//   ②既存の行は上書きしない(内容が違うものは一覧に出し、既定は飛ばす) ③申込が新規のときだけ、その出場者・番号・履歴も入れる
//   ④1つのトランザクション ⑤別の大会のファイルは既定で止める(確認すれば、読み込み先の大会として入れる)
const ENTRY_BACKUP_FORMAT = "ktta-entry-backup-v1";
const ENTRY_BK_TABLES = [
  { name: "entry_submissions", key: "id" },
  { name: "entrants", key: "id" },
  { name: "submission_tokens", key: "token_hash" },
  { name: "entry_changes", key: "id" },
  { name: "deleted_submissions", key: "id" },
];
const ENTRY_BK_SETTING_COLS = ["entries_open", "entry_deadline", "entry_deadline_time", "entry_capacity", "entry_options", "entry_max_events",
  "entry_payment_note", "entry_events", "event_config", "field_config", "entry_suggest_players"];
const ENTRY_BK_VOLATILE = new Set(["gas_status", "gas_at", "gas_detail"]);   // スプレッドシート控えの状態は、比較に使わない
const _tableCols = (t) => sqlite.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
const _bkSha = (str) => require("crypto").createHash("sha256").update(str).digest("hex");

function exportEntryBackup(tournamentId) {
  const t = sqlite.prepare("SELECT * FROM tournaments WHERE id=?").get(String(tournamentId));
  if (!t) return null;
  const tables = {
    entry_submissions: sqlite.prepare("SELECT * FROM entry_submissions WHERE tournament_id=? ORDER BY created_at, id").all(t.id),
    entrants: sqlite.prepare("SELECT * FROM entrants WHERE tournament_id=? AND COALESCE(submission_id,'')<>'' ORDER BY created_at, id").all(t.id),
    submission_tokens: sqlite.prepare("SELECT * FROM submission_tokens WHERE submission_id IN (SELECT id FROM entry_submissions WHERE tournament_id=?) ORDER BY token_hash").all(t.id),
    entry_changes: sqlite.prepare("SELECT * FROM entry_changes WHERE tournament_id=? ORDER BY created_at, id").all(t.id),
    deleted_submissions: sqlite.prepare("SELECT * FROM deleted_submissions WHERE tournament_id=? ORDER BY deleted_at, id").all(t.id),
  };
  const settings = {}; ENTRY_BK_SETTING_COLS.forEach(c => { if (c in t) settings[c] = t[c]; });
  const tournament = { id: t.id, name: t.name, date: t.date, venue: t.venue, settings };
  const body = { tournament, tables };
  const counts = {}; ENTRY_BK_TABLES.forEach(x => { counts[x.name] = tables[x.name].length; });
  return { format: ENTRY_BACKUP_FORMAT, exported_at: new Date().toISOString(),
    note: "個人情報(連絡先・氏名)を含みます。共有やコミットをしないでください。申込番号は元々平文を持たないため、ハッシュのまま入っています。",
    ...body, counts, checksum: _bkSha(JSON.stringify(body)) };
}

// ファイルの検査(壊れている・形が違うものは、ここで断る)
function _validateEntryBackup(data) {
  const bad = (m) => ({ error: m });
  if (!data || typeof data !== "object" || Array.isArray(data)) return bad("ファイルの形式が違います(申込のバックアップではありません)");
  if (data.format !== ENTRY_BACKUP_FORMAT) return bad("このアプリの申込バックアップではありません(形式: " + String(data.format || "なし").slice(0, 40) + ")");
  if (!data.tournament || typeof data.tournament.id !== "string" || !data.tournament.id) return bad("バックアップに大会の情報がありません");
  if (!data.tables || typeof data.tables !== "object") return bad("バックアップに申込のデータがありません");
  for (const x of ENTRY_BK_TABLES) {
    const rows = data.tables[x.name];
    if (!Array.isArray(rows)) return bad("バックアップの「" + x.name + "」が読めません");
    if (rows.length > 100000) return bad("バックアップが大きすぎます");
    for (const r of rows) if (!r || typeof r !== "object" || typeof r[x.key] !== "string" || !r[x.key]) return bad("バックアップの「" + x.name + "」に、IDのない行があります");
  }
  if (typeof data.checksum !== "string" || data.checksum !== _bkSha(JSON.stringify({ tournament: data.tournament, tables: data.tables })))
    return bad("ファイルが壊れているか、書き換えられています(照合コードが一致しません)");
  const tid = data.tournament.id;
  for (const r of data.tables.entry_submissions.concat(data.tables.entrants, data.tables.entry_changes, data.tables.deleted_submissions))
    if (r.tournament_id !== tid) return bad("バックアップの中に、別の大会の行が混ざっています");
  return { ok: true };
}

const _eqv = (a, b) => String(a == null ? "" : a) === String(b == null ? "" : b);
// 復元の計画(何が新規で、何がすでにあり、何が違うか)。DBは変えない。applyEntryRestore も、同じ計画を作り直して使う
function planEntryRestore(targetId, data, opts) {
  opts = opts || {};
  const v = _validateEntryBackup(data);
  if (v.error) return v;
  const target = sqlite.prepare("SELECT id, name FROM tournaments WHERE id=?").get(String(targetId));
  if (!target) return { error: "読み込み先の大会が見つかりません" };
  const other = data.tournament.id !== target.id;
  const T = data.tables;
  const colsOf = {}; ENTRY_BK_TABLES.forEach(x => { colsOf[x.name] = _tableCols(x.name); });
  const plan = { other_tournament: other, backup_tournament: { id: data.tournament.id, name: data.tournament.name || "" }, target: { id: target.id, name: target.name },
    exported_at: data.exported_at || "", counts: {}, differs: [], new_submissions: [], warnings: [], settings_differ: [], inserts: [] };
  ENTRY_BK_TABLES.forEach(x => { plan.counts[x.name] = { total: T[x.name].length, new: 0, same: 0, differs: 0, skipped: 0 }; });
  const get = (t, key, val) => sqlite.prepare(`SELECT * FROM ${t} WHERE ${key}=?`).get(val);
  const diff = (t, row, cur) => colsOf[t].filter(c => c in row && c !== "tournament_id" && !ENTRY_BK_VOLATILE.has(c) && !_eqv(row[c], cur[c]));
  let elsewhere = 0;
  const subState = new Map();   // 申込ID → 'new' | 'same' | 'differs' | 'opid'
  T.entry_submissions.forEach(r => {
    const c = plan.counts.entry_submissions, cur = get("entry_submissions", "id", r.id);
    if (cur && cur.tournament_id !== target.id) {   // 同じ申込IDが、別の大会にある(別の大会として入れようとしたとき)
      subState.set(r.id, "elsewhere"); c.skipped++; elsewhere++; return;
    }
    if (cur) {
      const d = diff("entry_submissions", r, cur);
      if (!d.length) { subState.set(r.id, "same"); c.same++; }
      else { subState.set(r.id, "differs"); c.differs++; plan.differs.push({ table: "申込", id: r.id, label: r.team_name || r.contact_name || "", fields: d.slice(0, 8) }); }
      return;
    }
    if (r.op_id) {
      const dup = sqlite.prepare("SELECT id FROM entry_submissions WHERE op_id=? AND tournament_id=? AND id<>?").get(r.op_id, target.id, r.id);
      if (dup) { subState.set(r.id, "opid"); c.same++; return; }
    }
    subState.set(r.id, "new"); c.new++;
    plan.new_submissions.push({ id: r.id, team: r.team_name || "", created_at: r.created_at || "" });
    plan.inserts.push({ table: "entry_submissions", row: r });
  });
  const child = (t, subKey) => T[t].forEach(r => {
    const c = plan.counts[t], st = subKey && r[subKey] ? subState.get(r[subKey]) : undefined;
    if (st && st !== "new") { c.skipped++; return; }   // すでにある申込の出場者・番号・履歴は、触らない
    const keyCol = ENTRY_BK_TABLES.find(x => x.name === t).key, cur = get(t, keyCol, r[keyCol]);
    if (cur) {
      const d = diff(t, r, cur);
      if (!d.length) c.same++; else { c.differs++; plan.differs.push({ table: t === "entrants" ? "出場者" : t === "entry_changes" ? "変更履歴" : t === "deleted_submissions" ? "削除済みの申込" : "申込番号", id: r[keyCol], label: r.name || r.team_name || "", fields: d.slice(0, 8) }); }
      return;
    }
    c.new++; plan.inserts.push({ table: t, row: r });
  });
  child("entrants", "submission_id"); child("submission_tokens", "submission_id"); child("entry_changes", "submission_id"); child("deleted_submissions", "submission_id");
  if (elsewhere) plan.warnings.push("同じ申込IDの申込が、別の大会にすでにあるため、入れられない申込が " + elsewhere + " 件あります(同じ大会へ戻すときは、元の大会を選んでください)");
  // 取り込み先に選手DBの登録が無いとき、出場者の選手DBとの紐づけは外す(取込後に、選手DBと照合し直せる)
  let unlinked = 0;
  plan.inserts.forEach(i => { if (i.table !== "entrants") return; ["player_id", "partner_player_id"].forEach(k => { if (i.row[k] && !get("players", "id", i.row[k])) unlinked++; }); });
  if (unlinked) plan.warnings.push("選手DBに無い選手との紐づけ " + unlinked + " 件は、紐づけなしで入ります(あとで「選手DBと照合・連携」で付け直せます)");
  const unknown = new Set();
  ENTRY_BK_TABLES.forEach(x => T[x.name].forEach(r => Object.keys(r).forEach(k => { if (!colsOf[x.name].includes(k)) unknown.add(x.name + "." + k); })));
  if (unknown.size) plan.warnings.push("このアプリに無い項目は読み飛ばします: " + [...unknown].slice(0, 6).join("、"));
  const cur = sqlite.prepare("SELECT * FROM tournaments WHERE id=?").get(target.id), bs = (data.tournament.settings || {});
  plan.settings_differ = ENTRY_BK_SETTING_COLS.filter(c => c in bs && !_eqv(bs[c], cur[c]));
  plan.differs = plan.differs.slice(0, 200);
  return plan;
}
function _publicPlan(plan) { const { inserts, ...rest } = plan; return rest; }
function previewEntryRestore(targetId, data) { const p = planEntryRestore(targetId, data); return p.error ? p : { ok: true, ..._publicPlan(p) }; }
// 復元の実行。opts: { allow_other(別の大会のファイルを入れてよい), apply_settings(大会の申込設定も戻す) }
function applyEntryRestore(targetId, data, opts) {
  opts = opts || {};
  const result = { ok: true };
  const run = sqlite.transaction(() => {
    const plan = planEntryRestore(targetId, data);
    if (plan.error) throw Object.assign(new Error(plan.error), { _restore: true });
    if (plan.other_tournament && !opts.allow_other) throw Object.assign(new Error("別の大会(" + (plan.backup_tournament.name || plan.backup_tournament.id) + ")のバックアップです。この大会(" + plan.target.name + ")へ読み込むには、確認のチェックが必要です"), { _restore: true, code: "other_tournament" });
    const colsOf = {};
    const players = new Set(sqlite.prepare("SELECT id FROM players").all().map(r => r.id));
    let inserted = 0;
    plan.inserts.forEach(({ table, row }) => {
      colsOf[table] = colsOf[table] || _tableCols(table);
      const r = { ...row };
      if (colsOf[table].includes("tournament_id")) r.tournament_id = plan.target.id;
      if (table === "entrants") ["player_id", "partner_player_id"].forEach(k => { if (r[k] && !players.has(r[k])) r[k] = null; });
      const cols = colsOf[table].filter(c => c in r);
      sqlite.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(c => "@" + c).join(",")})`).run(Object.fromEntries(cols.map(c => [c, r[c] === undefined ? null : r[c]])));
      inserted++;
    });
    let settingsApplied = [];
    if (opts.apply_settings && plan.settings_differ.length) {
      const bs = data.tournament.settings || {};
      plan.settings_differ.forEach(c => sqlite.prepare(`UPDATE tournaments SET ${c}=?, updated_at=datetime('now','localtime') WHERE id=?`).run(bs[c], plan.target.id));
      settingsApplied = plan.settings_differ.slice();
    }
    Object.assign(result, { inserted, counts: plan.counts, differs: plan.differs, warnings: plan.warnings, settings_applied: settingsApplied, other_tournament: plan.other_tournament, target: plan.target });
  });
  try { run(); } catch (e) {
    if (e._restore) return { error: e.message, code: e.code || "" };
    return { error: "復元できませんでした(途中で失敗したので、何も入っていません): " + String(e.message || e).slice(0, 160), code: "rolled_back" };   // 1つのトランザクション=全部戻る
  }
  return result;
}

function logOwnerAction({ action, operator } = {}) {
  try {
    sqlite.prepare(`INSERT INTO owner_audit (action, detail, operator, ip, privacy_v2) VALUES (?,?,?,?,1)`)
      .run(String(action || ""), "", auditOperatorCode(operator), "");
  } catch (e) { /* 監査の失敗は本処理を止めない */ }
}
function getOwnerAudit(limit = 200) {
  return sqlite.prepare(`SELECT id, ts, action, operator FROM owner_audit ORDER BY id DESC LIMIT ?`)
    .all(Math.min(parseInt(limit) || 200, 1000));
}

// ─── 操作ログ + Undo (誤操作/抗議対応) ───────────────────────────
// 影響した試合行の「前状態」を before_json に保持し、LIFO で復元する。
function snapshotMatchRows(ids) {
  ids = (ids || []).filter(Boolean);
  if (!ids.length) return [];
  const ph = ids.map(() => "?").join(",");
  return sqlite.prepare(`SELECT * FROM matches WHERE id IN (${ph})`).all(...ids);
}
// 結果確定が前方(次戦)へ波及し得る試合id列を返す。BYE連鎖の自動進行は1回の finish で
// next_match_id を辿って複数試合(C, D...)を書き換えるため、undo 用スナップショットは
// 1ホップ([A, B])でなく前方チェーン全体を対象にする必要がある(#undo)。循環は seen で防止。
function collectForwardChain(matchId, maxHops = 64) {
  const ids = [];
  const seen = new Set();
  let cur = matchId;
  while (cur && !seen.has(cur) && ids.length < maxHops) {
    seen.add(cur);
    ids.push(cur);
    const m = stmts.getMatch.get(cur);
    cur = m && m.next_match_id;
  }
  return ids;
}
// entrant 群を参照する matches 行(全ラウンド)を取得。ペア入替/選手1↔2 入替は entrant 列を
// 書き換え→syncEntrantsToBracket が参照先 matches の非正規化名を更新するため、undo 用に
// 変更前の matches を丸ごとスナップショットしておく(restore で氏名表示も元へ戻る)。
function _matchesReferencingEntrants(tournamentId, entrantIds) {
  const ids = (entrantIds || []).filter(Boolean);
  if (!ids.length) return [];
  const ph = ids.map(() => "?").join(",");
  return sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND (player1_entrant_id IN (${ph}) OR player2_entrant_id IN (${ph}))`
  ).all(tournamentId, ...ids, ...ids);
}
const OP_LOG_KEEP = 500;   // 1大会あたり保持する操作ログ件数 (undoは最新のみ使用。履歴は十分すぎる量)
function recordOp(tournamentId, action, summary, matchIds, beforeRows, beforeEntrants) {
  try {
    const tid = tournamentId || "";
    sqlite.prepare(
      `INSERT INTO op_log (tournament_id, action, summary, match_ids, before_json, entrants_json)
       VALUES (?,?,?,?,?,?)`
    ).run(tid, action || "", summary || "",
      JSON.stringify(matchIds || []), JSON.stringify(beforeRows || []),
      JSON.stringify(beforeEntrants || []));
    // 保持上限 (#24): 最新 OP_LOG_KEEP 件だけ残して古い行を削除し、無制限肥大を防ぐ。
    // idx_oplog_t(tournament_id,id) があるため軽量 (大会あたりの行数は常に上限以下に保たれる)。
    sqlite.prepare(
      `DELETE FROM op_log WHERE tournament_id=? AND id NOT IN (
         SELECT id FROM op_log WHERE tournament_id=? ORDER BY id DESC LIMIT ?
       )`
    ).run(tid, tid, OP_LOG_KEEP);
  } catch (e) { /* ログ失敗は本処理に影響させない */ }
}
function getOpLog(tournamentId, limit) {
  limit = Math.min(parseInt(limit) || 30, 100);
  return sqlite.prepare(
    `SELECT id, ts, action, summary, undone FROM op_log
     WHERE tournament_id=? ORDER BY id DESC LIMIT ?`
  ).all(tournamentId, limit);
}
function _restoreMatchRow(r) {
  const cols = Object.keys(r).filter(k => k !== "id");
  if (!cols.length) return;
  const set = cols.map(c => `"${c}"=@${c}`).join(", ");
  sqlite.prepare(`UPDATE matches SET ${set} WHERE id=@id`).run(r);
}
function _restoreEntrantRow(r) {
  const cols = Object.keys(r).filter(k => k !== "id");
  if (!cols.length) return;
  const set = cols.map(c => `"${c}"=@${c}`).join(", ");
  sqlite.prepare(`UPDATE entrants SET ${set} WHERE id=@id`).run(r);
}
// 直前(最新の未取消)の操作を取り消す。影響行を before 状態へ復元 (トランザクション)。
function undoLastOp(tournamentId) {
  const row = sqlite.prepare(
    `SELECT * FROM op_log WHERE tournament_id=? AND undone=0 ORDER BY id DESC LIMIT 1`
  ).get(tournamentId);
  if (!row) return { error: "取り消せる操作がありません" };
  let before = [];
  let historicalSlots = [];
  try {
    const saved=JSON.parse(row.before_json || "[]");
    if (row.action==="historical_identity_bulk") {
      before=saved.matches;
      historicalSlots=saved.historicalSlots;
    } else before=saved;
  } catch (e) {}
  let matchIds = [];
  try { matchIds = JSON.parse(row.match_ids || "[]"); } catch (e) {}
  let beforeEntrants = [];
  try { beforeEntrants = JSON.parse(row.entrants_json || "[]"); } catch (e) {}
  const tx = sqlite.transaction(() => {
    // Elo の巻き戻し (#3/#6): finish/correct は players.rating を増減するが before_json には rating が
    // 含まれない。そこで (1)現在の完了試合に適用済みの差分を引き、(2)行を before へ復元し、
    // (3)復元後に完了状態へ戻った試合の差分を再適用する、という対称操作で正確に元へ戻す。
    //  ・finish の undo: 現在=完了(差分有)→引く / before=未完了(差分0)→再適用なし ⇒ 反映前へ
    //  ・correct の undo: 現在=新結果(新差分)→引く / before=旧結果(旧差分)→再適用 ⇒ 元の結果のEloへ
    for (const id of matchIds) { const cur = stmts.getMatch.get(id); if (cur) reverseEloForMatch(cur); }
    for (const r of before) _restoreMatchRow(r);
    for (const r of before) reapplyEloForMatch(r);
    // entrants 列を書き換えた操作(ペア入替/選手1↔2 入替)は entrant 行も before へ復元。
    // 非正規化名は matches スナップショット(before)で一緒に戻るため再 sync は不要。
    for (const r of beforeEntrants) _restoreEntrantRow(r);
    if (historicalSlots.length) {
      const restoreSlot=sqlite.prepare(`UPDATE historical_review_slots SET player_id=@player_id,partner_player_id=@partner_player_id,
        review_by=@review_by,reviewed_at=@reviewed_at WHERE tournament_id=@tournament_id AND event=@event AND slot=@slot`);
      for (const slot of historicalSlots) restoreSlot.run(slot);
    }
    sqlite.prepare(`UPDATE op_log SET undone=1 WHERE id=?`).run(row.id);
  });
  tx();
  return { ok: true, summary: row.summary, action: row.action, match_ids: matchIds };
}

// ─── ベスト8 (準々決勝進出者) ───────────────────────────
// 準々決勝 = ちょうど4試合のラウンド (8名)。その両選手=ベスト8。勝ち上がりで順次埋まる。
// 8名未満の小規模種目は最初のラウンドの全選手 (最大8名)。氏名+所属を返す。
function getEventBest8(tournamentId, event) {
  const ms = sqlite.prepare(
    `SELECT * FROM matches WHERE tournament_id=? AND event=? ORDER BY bracket_round ASC, bracket_pos ASC`
  ).all(tournamentId, event);
  if (!ms.length) return { event, players: [] };
  const clean = (n) => (n && n !== "BYE") ? n : "";
  const byRound = {};
  ms.forEach(m => { const r = m.bracket_round || 0; (byRound[r] = byRound[r] || []).push(m); });
  const rounds = Object.keys(byRound).map(Number).sort((a, b) => a - b);
  const qfRound = rounds.find(r => byRound[r].length === 4);
  const players = [];
  const seen = new Set();
  const push = (name, team) => {
    const n = clean(name); if (!n) return;
    const key = n + "|" + (team || ""); if (seen.has(key)) return; seen.add(key);
    players.push({ name: n, team: team || "" });
  };
  const src = qfRound != null ? byRound[qfRound] : (byRound[rounds[0]] || []);
  src.slice().sort((a, b) => (a.bracket_pos || 0) - (b.bracket_pos || 0)).forEach(m => {
    push(m.player1_name, m.player1_team); push(m.player2_name, m.player2_team);
  });
  return { event, players: players.slice(0, 8) };
}
function getAllBest8(tournamentId) {
  const events = sqlite.prepare(
    `SELECT DISTINCT event FROM matches WHERE tournament_id=? AND event<>'' ORDER BY event`
  ).all(tournamentId).map(r => r.event);
  return events.map(ev => getEventBest8(tournamentId, ev)).filter(x => x.players.length);
}
// スナップショットから復元 (破壊的)。現状の安全網スナップを取ってから DB を差し替える。
// 差し替え後は sqlite ハンドルを閉じるため、呼び出し側はプロセスを再起動すること。
// 現DBを安全網スナップショットへ退避してから src で上書きする(復元の共通部・破壊的)。
// 重要: 安全網の作成に失敗したら上書きへ進まず中止する。さもないと「復元を取り消す唯一の手段」が
// 無いまま本番DBを潰し得る(DR=最後の砦の完全性ハザード)。現DBが空/不在(初回起動)のときのみ退避をスキップ。
function _swapDbWithSafety(srcPath, restoredLabel) {
  let release;
  try { release = databaseRestore.acquireRestoreLock(DB_PATH); }
  catch (error) { return { error: "復元の排他ロックを取得できません。別の復元または未完了の復元を確認してください: " + error.message, restart_required: false }; }
  let result;
  const state = { checkpointStarted: false, installed: false };
  try { result = _swapLockedDbWithSafety(srcPath, restoredLabel, state); }
  catch (error) { result = { error: "復元に失敗しました: " + error.message, restart_required: state.installed || !sqlite.open, installed: state.installed }; }
  finally {
    if (state.checkpointStarted && !state.installed && sqlite.open) {
      try {
        // NORMAL指定だけでは排他は残るため、DB読取で解放してから通常のWAL運用へ戻す。
        sqlite.pragma("locking_mode = NORMAL");
        sqlite.prepare("SELECT count(*) FROM sqlite_master").get();
        if (sqlite.pragma("journal_mode = WAL", { simple: true }) !== "wal") throw new Error("WALモードに戻せませんでした");
        result = { ...result, restart_required: !!result?.restart_required };
      } catch (error) {
        result = { ...result, error: (result?.error || "復元を中止しました") + "。通常運用への排他解除に失敗しました: " + error.message,
          restart_required: true };
        try { sqlite.close(); } catch (closeError) { result.error += "。接続終了にも失敗しました: " + closeError.message; }
      }
    }
    try { release(); }
    catch (error) {
      result = { ...result, error: "復元の排他ロックを解除できません。保存状態を確認してください: " + error.message,
        restart_required: !!result?.restart_required || !sqlite.open };
    }
  }
  return result;
}
function _swapLockedDbWithSafety(srcPath, restoredLabel, state) {
  const incoming = DB_PATH + ".incoming-" + crypto.randomUUID();
  let sourceTime, warning;
  try {
    databaseRestore.prepareRestore(srcPath, incoming);
    const captured = _snapshotCaptureTime(restoredLabel);
    sourceTime = captured || fs.statSync(srcPath).mtime.toISOString();
    warning = `復元元の${captured ? "撮影日時" : "ファイル更新日時（撮影日時は不明）"}: ${sourceTime}。この保存後の変更は復元後に含まれません。`;
  } catch (e) {
    _discardRestoreCopy(incoming);
    return { error: "復元データの準備・SQLite/KTTA検証に失敗しました(現在のDBは変更していません): " + e.message };
  }
  try {
    // 安全網の作成前からrename完了まで、現接続で別接続の書込みを止める。
    state.checkpointStarted = true;
    databaseRestore.checkpointForReplace(sqlite);
  } catch (error) {
    _discardRestoreCopy(incoming);
    return { error: "DBの排他保持に失敗したため復元を中止しました: " + error.message, restart_required: false };
  }
  let safetyName = null;
  let dbHasData = false;
  try { dbHasData = fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0; } catch (e) {}
  if (dbHasData) {
    try {
      const safety = snapshots.reserve("prerestore");
      try {
        sqlite.prepare("VACUUM INTO ?").run(safety.pending);
        databaseRestore.validateDatabase(safety.pending);
        databaseRestore.syncFile(safety.pending);
        safety.publish();
        databaseRestore.syncDirectory(path.dirname(safety.pending));
        safetyName = safety.name;
      } finally { safety.discard(); }
    } catch (e) {
      _discardRestoreCopy(incoming);
      return { error: "安全網バックアップの作成に失敗したため復元を中止しました: " + e.message };
    }
  }
  let installed = false;
  let failure = null;
  try {
    databaseRestore.installPrepared(incoming, DB_PATH, { handle: sqlite });
    installed = true;
  } catch (e) {
    installed = !!e.installed;
    failure = e;
  } finally {
    state.installed = installed;
    if (installed) {
      try { sqlite.close(); } catch (error) { failure = failure || error; }
    }
    _discardRestoreCopy(incoming);
  }
  if (failure) return { error: (installed ? "DBの差し替え後の同期・接続終了に失敗しました。再起動前に保存状態を確認してください: "
    : "DBの差し替えを中止しました(現在のDBは旧状態のまま): ") + failure.message,
    safety_snapshot: safetyName, restart_required: installed, installed };
  console.warn("[restore] " + warning);
  return { ok: true, restored: restoredLabel, safety_snapshot: safetyName, restart_required: true, warning };
}

function restoreSnapshot(name) {
  const src = snapshotPath(name);
  if (!src) return { error: "スナップショットが見つかりません" };
  return _swapDbWithSafety(src, name);
}

// アップロードされたファイル(.db / .db.gz)から復元する(災害復旧=DR用)。
// ローカルスナップショットが無い新サーバでも、オフサイト退避(お名前ドットコム等)から落とした
// バックアップで復元できるようにする。検証: ① .gz は解凍 ② SQLite ヘッダ ③ KTTA らしいスキーマ。
// 通過したら現状を安全網スナップショットに退避してから差し替える(restoreSnapshot と同じ作法)。
function restoreFromUpload(srcPath, originalName) {
  try { snapshots.inspect(); } catch (e) { return { error: e.message }; }
  const zlib = require("zlib");
  if (!srcPath || !fs.existsSync(srcPath)) return { error: "アップロードファイルがありません" };
  const isGz = /\.gz$/i.test(originalName || "") || /\.gz$/i.test(srcPath);
  let candidate = srcPath;
  const tmps = [];
  try {
    if (isGz) {
      candidate = srcPath + ".decompressed-" + crypto.randomUUID() + ".db";
      tmps.push(candidate);
      // 解凍は上限付き(zip爆弾でDR中にOOMクラッシュしないように。現DBは数十MB級なので512MBで余裕)。
      try { fs.writeFileSync(candidate, zlib.gunzipSync(fs.readFileSync(srcPath), { maxOutputLength: 512 * 1024 * 1024 }), { mode: 0o600, flag: "wx" }); }
      catch (e) { return { error: "gzip の解凍に失敗しました（壊れているか、展開後が大きすぎます）" }; }
    }
    // SQLite/KTTA検証と準備は、スナップショット復元と同じ共通処理で行う。
    return _swapDbWithSafety(candidate, originalName || "upload");
  } catch (e) {
    return { error: "復元に失敗しました: " + e.message };
  } finally {
    for (const t of tmps) { try { fs.rmSync(t, { force: true }); } catch (e) {} }
  }
}

const pushStmts = {
  upsert: sqlite.prepare(`INSERT INTO push_subscriptions (endpoint, player_id, subscription_json)
    VALUES (@endpoint, @player_id, @subscription_json)
    ON CONFLICT(endpoint) DO UPDATE SET player_id=excluded.player_id, subscription_json=excluded.subscription_json`),
  byPlayer: sqlite.prepare(`SELECT * FROM push_subscriptions WHERE player_id=?`),
  delByEndpoint: sqlite.prepare(`DELETE FROM push_subscriptions WHERE endpoint=?`),
};
function savePushSubscription(playerId, subscription) {
  if (!playerId || !subscription || !subscription.endpoint) {
    return { error: "playerId と subscription が必要です" };
  }
  pushStmts.upsert.run({ endpoint: subscription.endpoint, player_id: String(playerId),
    subscription_json: JSON.stringify(subscription) });
  return { ok: true };
}
function getPushSubscriptionsForPlayer(playerId) {
  if (!playerId) return [];
  return pushStmts.byPlayer.all(String(playerId)).map(r => {
    try { return { endpoint: r.endpoint, sub: JSON.parse(r.subscription_json) }; }
    catch { return null; }
  }).filter(Boolean);
}
function deletePushSubscription(endpoint) { if (endpoint) pushStmts.delByEndpoint.run(endpoint); }
function deletePushSubscriptionForPlayer(playerId, endpoint) {
  if (!playerId || !endpoint) return { ok: true, removed: 0 };
  const r = sqlite.prepare("DELETE FROM push_subscriptions WHERE player_id=? AND endpoint=?").run(playerId, endpoint);
  return { ok: true, removed: r.changes || 0 };
}
// マイ番号(プッシュ)を登録済みの選手ID一覧 (#288 Admin可視化用)。端末数も返す。
function getPushPlayerIds() {
  return sqlite.prepare("SELECT player_id, COUNT(*) AS n FROM push_subscriptions GROUP BY player_id").all()
    .map(r => ({ id: r.player_id, devices: r.n }));
}
// プッシュ登録(=マイ選手登録)を選手名・所属付きで一覧。管理画面の把握/送信/削除用 (#7/#10)。
function getPushSubscribersDetailed() {
  return sqlite.prepare(`
    SELECT ps.player_id AS id, COUNT(*) AS devices, MAX(ps.created_at) AS last_at,
           p.name, p.team, p.furigana
    FROM push_subscriptions ps
    LEFT JOIN players p ON p.id = ps.player_id
    GROUP BY ps.player_id
    ORDER BY p.furigana, p.name
  `).all().map(r => ({
    id: r.id, devices: r.devices, last_at: r.last_at,
    name: r.name || ("選手#" + r.id), team: r.team || "", furigana: r.furigana || "",
  }));
}
// 選手のプッシュ登録(全端末)を管理側から強制削除 (#10)。削除端末数を返す。
function deletePushSubscriptionsForPlayer(playerId) {
  const r = sqlite.prepare("DELETE FROM push_subscriptions WHERE player_id=?").run(playerId);
  return { ok: true, removed: r.changes || 0 };
}

// ── セッション・本人確認コード・アクセス監査 ────────────────────────
// セッション値と本人確認コードは平文保存しない。DB流出時にそのままログインへ使えないよう、
// SHA-256ハッシュだけを保持する。Cookieの平文トークンは発行レスポンスで一度だけ使われる。
function _hashAuthSecret(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}
// 監査台帳では本人・申込・端末を直接識別できる値を保存しない。サーバーだけが持つ
// AUDIT_HASH_KEY を混ぜた安定擬似IDにし、同じ主体/対象へのアクセス相関だけを可能にする。
// 専用鍵が無い環境でも、サーバー専用の管理鍵から導いた安定鍵を使う。
// 平文の管理鍵・監査対象のIDはいずれもログへ書き出さない。
const _auditHashKey = process.env.AUDIT_HASH_KEY || crypto.createHash("sha256")
  .update("ktta-access-audit\0" + (process.env.ADMIN_KEY || "") + "\0" + (process.env.OWNER_KEY || ""))
  .digest("hex");
function _auditSubject(value) {
  const raw = String(value || "");
  if (!raw) return "";
  return "id_" + crypto.createHash("sha256").update(_auditHashKey + "\0" + raw).digest("hex").slice(0, 20);
}
function _randomAuthSecret() { return crypto.randomBytes(32).toString("base64url"); }
function createAuthSession({ principal_type, principal_id, scope, ttl_seconds } = {}) {
  const type = String(principal_type || "").trim();
  const id = String(principal_id || "").trim();
  if (!type || !id) return { error: "認証主体が不正です" };
  const ttl = Math.max(60, Math.min(60 * 60 * 24 * 30, parseInt(ttl_seconds) || 60 * 60 * 8));
  const token = _randomAuthSecret();
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  sqlite.prepare(`INSERT INTO auth_sessions
    (id, token_hash, principal_type, principal_id, scope_json, expires_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))`)
    .run(uid(), _hashAuthSecret(token), type, id, JSON.stringify(scope || {}), expiresAt);
  return { token, expires_at: expiresAt };
}
function redeemDemoSession({ id, actor, exp }) {
  sqlite.exec("CREATE TABLE IF NOT EXISTS demo_ticket_uses (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
  return sqlite.transaction(() => {
    const now = Date.now();
    if (exp <= now) return null;
    sqlite.prepare("DELETE FROM demo_ticket_uses WHERE expires<=?").run(now);
    const used = sqlite.prepare("INSERT OR IGNORE INTO demo_ticket_uses VALUES (?,?)").run(id, exp);
    if (!used.changes) return null;
    return createAuthSession({ principal_type: "admin", principal_id: actor, scope: { trial: true }, ttl_seconds: 3600 });
  }).immediate();
}
function getAuthSession(token) {
  if (!token) return null;
  const row = sqlite.prepare(`SELECT * FROM auth_sessions WHERE token_hash=?`).get(_hashAuthSecret(token));
  if (!row) return null;
  let scope = {}; try { scope = JSON.parse(row.scope_json || "{}") || {}; } catch (_) {}
  let coach;
  if (row.principal_type === "coach") {
    // 主監督は明示的な null。識別子のない旧セッションは共同監督と区別できないので再ログインを求める。
    const member = scope.member_id;
    if (member === null || typeof member === "string") {
      coach = sqlite.prepare(`SELECT c.id, c.name, c.team, c.player_cap, m.name AS member_name, m.role AS member_role
        FROM coach_accounts c LEFT JOIN coach_members m ON m.coach_id=c.id AND m.id=@member AND m.active=1
        WHERE c.id=@id AND c.active=1 AND (@member IS NULL OR m.id IS NOT NULL)`).get({ id: row.principal_id, member });
    }
  }
  if (Date.parse(row.expires_at) <= Date.now() || (row.principal_type === "coach" && !coach)) {
    sqlite.prepare("DELETE FROM auth_sessions WHERE id=?").run(row.id);
    return null;
  }
  sqlite.prepare("UPDATE auth_sessions SET last_seen_at=datetime('now','localtime') WHERE id=?").run(row.id);
  const session = { id: row.id, principal_type: row.principal_type, principal_id: row.principal_id, scope, expires_at: row.expires_at };
  if (coach) { session.coach = coach; scope.team = coach.team || ""; }
  return session;
}
function revokeOwnerKeySessions() {
  sqlite.prepare("DELETE FROM auth_sessions WHERE principal_type='owner'").run();
}
function revokeCommonKeySessions() {
  sqlite.prepare("DELETE FROM auth_sessions WHERE principal_type IN ('admin','owner')").run();
}
function destroyAuthSession(token) {
  if (!token) return { ok: true };
  const r = sqlite.prepare("DELETE FROM auth_sessions WHERE token_hash=?").run(_hashAuthSecret(token));
  return { ok: true, removed: r.changes || 0 };
}
function issuePlayerAccessCode(playerId, ttlSeconds) {
  const p = getPlayer(playerId);
  if (!p) return { error: "選手が見つかりません" };
  const code = crypto.randomBytes(9).toString("base64url");
  const ttl = Math.max(300, Math.min(60 * 60 * 24 * 365, parseInt(ttlSeconds) || 60 * 60 * 24 * 180));
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  sqlite.transaction(() => {
    sqlite.prepare(`INSERT INTO player_access_codes (player_id, code_hash, issued_at, expires_at)
    VALUES (?, ?, datetime('now','localtime'), ?)
    ON CONFLICT(player_id) DO UPDATE SET code_hash=excluded.code_hash, issued_at=excluded.issued_at, expires_at=excluded.expires_at`)
      .run(p.id, _hashAuthSecret(code), expiresAt);
    // 台帳統合前のIDで作られた端末も、同一選手の再発行で失効させる。
    sqlite.prepare(`WITH RECURSIVE ids(id) AS (SELECT ? UNION SELECT p.id FROM players p JOIN ids ON p.merged_into=ids.id)
      DELETE FROM auth_sessions WHERE principal_type='player' AND principal_id IN (SELECT id FROM ids)`).run(p.id);
  })();
  return { ok: true, player_id: p.id, code, expires_at: expiresAt };
}
function verifyPlayerAccessCode(playerId, code) {
  const p = getPlayer(playerId);
  if (!p || !code) return null;
  const row = sqlite.prepare("SELECT * FROM player_access_codes WHERE player_id=?").get(p.id);
  if (!row || (row.expires_at && Date.parse(row.expires_at) <= Date.now())) return null;
  const hash = _hashAuthSecret(code);
  if (hash.length !== String(row.code_hash || "").length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(String(row.code_hash)))) return null;
  return p;
}
function logAccessAudit({ principal_type, principal_id, action, resource_type, resource_id, method, route, status } = {}) {
  try {
    sqlite.prepare(`INSERT INTO access_audit
      (principal_type, principal_id, action, resource_type, resource_id, method, route, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(String(principal_type || "anonymous").slice(0, 32), _auditSubject(principal_id),
        String(action || "read").slice(0, 16), String(resource_type || "").slice(0, 48),
        _auditSubject(resource_id), String(method || "").slice(0, 12),
        String(route || "").slice(0, 200), Math.max(0, parseInt(status) || 0));
  } catch (e) { /* 監査失敗で本処理を止めない */ }
}
function listAccessAudit(limit) {
  const n = Math.max(1, Math.min(1000, parseInt(limit) || 200));
  return sqlite.prepare(`SELECT occurred_at, principal_type, principal_id, action, resource_type, resource_id, method, route, status
    FROM access_audit ORDER BY id DESC LIMIT ?`).all(n);
}

// ═══════════════════════════════════════════════════════
// 審判結果入力 (本部に来ずに審判が結果を報告できる仕組み)
//  - 管理キー(ADMIN_KEY)は渡さない。大会ごとの「結果報告だけ」可能な限定トークンを使う。
//  - referee_input_enabled=1 の大会でのみトークンが有効 (テスト→本番の段階解禁)。
//  - 審判が確定できるのは「現在台に入っている(on_table)その大会の試合」だけ (server.js 側で検証)。
// ═══════════════════════════════════════════════════════
function genRefereeToken() {
  // URLセーフな短いランダムトークン (推測困難・大会ごとに失効可能)
  return require("crypto").randomBytes(12).toString("base64url");
}
// トークン発行/再発行。enable 指定時は有効/無効も同時に設定。
function writeRefereeSettings(tournamentId, token, enabled, revoke) {
  sqlite.transaction(() => {
    sqlite.prepare("UPDATE tournaments SET referee_token=?, referee_input_enabled=? WHERE id=?")
      .run(token, enabled ? 1 : 0, tournamentId);
    if (revoke) sqlite.prepare("DELETE FROM auth_sessions WHERE principal_type='referee' AND json_extract(scope_json, '$.tournament_id')=?").run(tournamentId);
  })();
}
function setRefereeToken(tournamentId, opts) {
  const t = getTournament(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  const token = genRefereeToken();
  const enabled = (opts && opts.enable !== undefined)
    ? (opts.enable ? 1 : 0)
    : (t.referee_input_enabled || 0);
  writeRefereeSettings(tournamentId, token, enabled, true);
  return { token, enabled: !!enabled };
}
function setRefereeInputEnabled(tournamentId, enabled) {
  const t = getTournament(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  // 有効化するのにトークン未発行なら同時に発行する
  let token = t.referee_token || "";
  if (enabled && !token) token = genRefereeToken();
  writeRefereeSettings(tournamentId, token, enabled, !enabled);
  return { enabled: !!enabled, token };
}
function getRefereeConfig(tournamentId) {
  const t = getTournament(tournamentId);
  if (!t) return null;
  return {
    token: t.referee_token || "",
    enabled: !!t.referee_input_enabled,
    tournament_name: t.name || "",
    passcode: t.referee_passcode || "",
    passcode_required: !!t.referee_passcode_required,
  };
}
// 会場パスコード (#261): 4桁の暗証番号を生成 (口頭で伝えやすい数字)。
function genRefereePasscode() {
  const crypto = require("crypto");
  let s = "";
  for (let i = 0; i < 4; i++) s += String(crypto.randomInt(0, 10));
  return s;
}
// パスコードの設定: 要求ON/OFF・任意指定・再生成。
//   opts = { required?:bool, code?:string, regenerate?:bool }
//   要求ONなのにコード未設定なら自動生成（空欄で締め出さない）。
function setRefereePasscode(tournamentId, opts) {
  const t = getTournament(tournamentId);
  if (!t) return { error: "大会が見つかりません" };
  opts = opts || {};
  let code = t.referee_passcode || "";
  let required = t.referee_passcode_required ? 1 : 0;
  if (opts.required !== undefined) required = opts.required ? 1 : 0;
  if (typeof opts.code === "string" && opts.code.trim()) code = opts.code.trim().slice(0, 12);
  if (opts.regenerate) code = genRefereePasscode();
  if (required && !code) code = genRefereePasscode();
  sqlite.prepare("UPDATE tournaments SET referee_passcode=?, referee_passcode_required=? WHERE id=?")
    .run(code, required, tournamentId);
  return { passcode: code, passcode_required: !!required };
}
// パスコード照合。要求OFFなら常にtrue。要求ONだが未設定(異常系)も締め出さないようtrue。
function verifyRefereePasscode(tournamentId, code) {
  const t = getTournament(tournamentId);
  if (!t) return false;
  if (!t.referee_passcode_required) return true;
  const want = String(t.referee_passcode || "").trim();
  if (!want) return true;
  // 定数時間比較 (タイミング差からの推測を防ぐ)。長さ違いは即 false。
  const got = String(code == null ? "" : code).trim();
  if (got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)); } catch (e) { return false; }
}
// 有効なトークン→大会を解決 (referee_input_enabled=1 のみ)
function getTournamentByRefereeToken(token) {
  if (!token) return null;
  return sqlite.prepare(
    "SELECT * FROM tournaments WHERE referee_token=? AND referee_input_enabled=1"
  ).get(token) || null;
}
// 審判画面に返す最小情報 (現在台に入っている試合のみ・連絡先などPIIは含めない)
// 審判画面で今扱える対戦を返す。大会全体の一覧か、指定した台に絞った表示に使う。
function getRefereeView(tournamentId, courtNo) {
  const t = getTournament(tournamentId);
  if (!t) return null;
  const rows = sqlite.prepare(`
    SELECT m.id, m.table_no, m.event, m.round, m.match_label, m.match_no,
           m.player1_name, m.player2_name, m.player1_team, m.player2_team,
           m.started_at, m.called_at, m.status, m.pending_result, m.live_sets_json,
           e1.bracket_number AS player1_bracket_number,
           e2.bracket_number AS player2_bracket_number
    FROM matches m
    LEFT JOIN entrants e1 ON e1.id = m.player1_entrant_id
    LEFT JOIN entrants e2 ON e2.id = m.player2_entrant_id
    WHERE m.tournament_id=? AND m.status='on_table'
    ORDER BY m.table_no ASC, m.match_no ASC, m.id ASC
  `).all(tournamentId).map(r => {
    // 審判が報告済み(本部承認待ち)かどうかをフラグ化。生JSONは返さない。
    let pending = null;
    if (r.pending_result) { try { pending = JSON.parse(r.pending_result); } catch (e) {} }
    delete r.pending_result;
    r.awaiting_approval = !!pending;
    if (pending) r.reported = { winner_slot: pending.winner_slot, winner_name: pending.winner_name };
    // セットカウント速報の現在値(審判画面の +/- ボタンの初期表示用)。生JSONは返さない。
    r.live_sets = parseLiveScore(r.live_sets_json);
    delete r.live_sets_json;
    return r;
  });
  // コート番号順に整列 (コート未割当は末尾)。
  // 同コート/未割当が複数あっても順序が毎回一定になるよう match_no・id でタイブレーク。
  // (#241 ポーリングのたびに並びが入れ替わる/逆になる現象を防止)
  rows.sort((a, b) =>
    (a.table_no || 9999) - (b.table_no || 9999) ||
    (a.match_no || 0) - (b.match_no || 0) ||
    String(a.id).localeCompare(String(b.id)));
  // コート別トークンの場合は自分のコートの試合だけに限定 (#229)
  const onTableOut = courtNo ? rows.filter(r => Number(r.table_no) === Number(courtNo)) : rows;
  for (const row of onTableOut) {
    const match = getMatch(row.id);
    row.op_token = operationToken(match);
    row.fixed = matchPapers.isFixed(match);
    if (row.fixed) row.required = matchPapers.requiredFor(match);
  }
  return {
    tournament: { id: t.id, name: t.name, date: t.date, venue: t.venue, status: t.status },
    on_table: onTableOut,
    court: courtNo ? Number(courtNo) : null,
    passcode_required: !!t.referee_passcode_required,   // #261 会場パスコード要求中か
    server_time: new Date().toISOString(),
  };
}
// 結果の入力元を記録 (審判入力バッジ/確認運用に使用)
function markResultSource(matchId, source) {
  sqlite.prepare("UPDATE matches SET result_source=? WHERE id=?").run(source || "", matchId);
}
// 審判・選手が報告した暫定結果を保存。本部が確認するまで台を占有する。
function setPendingResult(matchId, data, paperReceipt) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return { error: "試合が見つかりません" };
  if (m.status !== "on_table") return { error: "この試合は現在コートに入っていません" };
  if (![1,2].includes(data.winner_slot)) return {error:"勝者を選んでください"};
  const clamp = (v) => Math.max(0, Math.min(99, parseInt(v) || 0));
  const payload = {
    winner_slot: data.winner_slot === 2 ? 2 : 1,
    // 審判入力をサニタイズ: 最大9セット・各[整数,整数]・0..99 にクランプ (不正入力/肥大化対策)
    sets: (Array.isArray(data.sets) ? data.sets : []).slice(0, 9)
      .filter(s => Array.isArray(s) && s.length === 2)
      .map(s => [clamp(s[0]), clamp(s[1])]),
    winner_sets: clamp(data.winner_sets),
    loser_sets: clamp(data.loser_sets),
    winner_name: data.winner_slot === 2 ? m.player2_name : m.player1_name,
    loser_name: data.winner_slot === 2 ? m.player1_name : m.player2_name,
    by: paperReceipt ? "paper" : "referee",
    ...(paperReceipt ? {receipt:paperReceipt} : {}),
    at: new Date().toISOString(),
  };
  const mismatch = matchPapers.validateResult(m,payload);
  if (mismatch) return mismatch;
  // 先着の報告を残す。別端末が本部の確認中に勝者やゲーム数を差し替えられないようにする。
  const saved = sqlite.prepare("UPDATE matches SET pending_result=? WHERE id=? AND status='on_table' AND COALESCE(pending_result,'')=''")
    .run(JSON.stringify(payload), matchId);
  if (!saved.changes) return {error:"別の報告が本部の確認待ちです。用紙を本部へお持ちください",conflict:true};
  return { ok: true, pending: payload };
}
// 確認した報告と、進行先・敗者審判・台の変更を一つの書込みとして確定する。
const resolvePendingResult = sqlite.transaction((id, token, approve) => {
  const m = getMatch(id);
  const p = getPendingResult(id);
  if (!p || m.status!=="on_table" || token!==operationToken(m))
    return {error:"報告または台が更新されました。最新の報告を開き直してください",conflict:true};
  if (!approve) {
    // 取り下げ前の送信が遅れて到着しても、同じ紙を再び承認待ちに戻さない。
    sqlite.prepare("UPDATE matches SET pending_result='', court_revision=court_revision+1 WHERE id=?").run(id);
    return {ok:true};
  }
  const mismatch = matchPapers.guard(m) || matchPapers.validateResult(m,p);
  if (mismatch) return mismatch;
  const r = finishMatchInternal(id,p);
  if (!r || r.error) return r || {error:"結果を確認できません"};
  markResultSource(id,p.by==="paper" ? "paper" : "referee");
  clearPendingResult(id);
  return r;
}).immediate;
function clearPendingResult(matchId) {
  sqlite.prepare("UPDATE matches SET pending_result='' WHERE id=?").run(matchId);
}
function getPendingResult(matchId) {
  const m = stmts.getMatch.get(matchId);
  if (!m || !m.pending_result) return null;
  try { return JSON.parse(m.pending_result); } catch (e) { return null; }
}

// ── 試合中のセットカウント速報 (表示専用の暫定値) ──
// pending_result(承認待ちの最終報告)とは役割が別: 速報は審判がセット終了ごとに更新し、観戦画面が
// 「2-1 第4セット」を出すためだけの値。進出処理・Elo・undo・承認フローに一切関与しない。
// 確定(finish)/呼出(call)/戻す(uncall)で消える。live_score_rev は消す時も +1 (SUM検知の単調性)。
function setLiveScore(matchId, data) {
  const m = stmts.getMatch.get(matchId);
  if (!m) return { error: "試合が見つかりません" };
  if (m.status !== "on_table") return { error: "この試合は現在コートに入っていません" };
  const clamp = (v) => Math.max(0, Math.min(9, parseInt(v) || 0));
  const payload = {
    s1: clamp(data.s1), s2: clamp(data.s2),
    by: data.by || "referee",
    at: new Date().toISOString(),
  };
  sqlite.prepare("UPDATE matches SET live_sets_json=?, live_score_rev=COALESCE(live_score_rev,0)+1 WHERE id=?")
    .run(JSON.stringify(payload), matchId);
  return { ok: true, live: { s1: payload.s1, s2: payload.s2 } };
}
function clearLiveScore(matchId) {
  // 速報が無ければ何もしない(revを無駄に進めない=fingerprint誤発火防止)
  sqlite.prepare("UPDATE matches SET live_sets_json='', live_score_rev=COALESCE(live_score_rev,0)+1 WHERE id=? AND live_sets_json != ''")
    .run(matchId);
}
// live_sets_json の安全なパース(表示用 {s1,s2} のみ返す。壊れていれば null)
function parseLiveScore(json) {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    if (v && Number.isFinite(+v.s1) && Number.isFinite(+v.s2)) return { s1: +v.s1, s2: +v.s2 };
  } catch (e) {}
  return null;
}

// ── コート別トークン (試験運用 #229) ──
// 1つのマスタ referee_token から各コートのキーを HMAC で自動導出。個別発行が不要。
// referee_token はサーバ内秘密として保持し、クライアントには各コートの key のみ渡る。
function refereeCourtKey(refereeToken, courtNo) {
  return require("crypto").createHmac("sha256", String(refereeToken || ""))
    .update("court:" + courtNo).digest("base64url").slice(0, 14);
}
// 全コート分のキー一覧 (管理画面でURL生成に使用)。referee_input_enabled の大会のみ。
function getRefereeCourtLinks(tournamentId) {
  const t = getTournament(tournamentId);
  if (!t || !t.referee_input_enabled || !t.referee_token) return null;
  const n = courtCapacity(t);
  const links = [];
  for (let c = 1; c <= n; c++) links.push({ court: c, key: refereeCourtKey(t.referee_token, c) });
  return { tournament_id: t.id, tournament_name: t.name, count: n, links };
}
// コート別トークンを検証 → 一致すれば {tournament, court}。別コートのキーでは通らない。
function resolveRefereeCourt(tournamentId, courtNo, key) {
  const t = getTournament(tournamentId);
  if (!t || !t.referee_input_enabled || !t.referee_token) return null;
  courtNo = parseInt(courtNo) || 0;
  if (courtNo < 1 || courtNo > courtCapacity(t) || !key) return null;
  if (refereeCourtKey(t.referee_token, courtNo) !== key) return null;
  return { tournament: t, court: courtNo };
}

// ── 一度きりの移行: 旧 tournament_players ベースの申込を entrants(新・正本)へ取り込む (Phase1) ──
// createEntry は今後 entrants にも書くため、移行対象は本デプロイ以前の既存行のみ。kv フラグで一度だけ実行。
// 全定義の後(createEntrant/kv/entrantStmts が初期化済み)に置く必要があるためここで実行する。
try {
  if (kvGet("entrants_migrated_from_tp_v1") !== "1") {
    const tpRows = sqlite.prepare(`
      SELECT tp.tournament_id, tp.player_id, tp.event, tp.seed, tp.status, tp.applied_at,
             p.name, p.team, p.furigana, p.gender, p.category
      FROM tournament_players tp JOIN players p ON p.id = tp.player_id
    `).all();
    const findEnt = sqlite.prepare(
      `SELECT id FROM entrants WHERE tournament_id=? AND event=? AND (player_id=? OR (name=? AND team=?)) LIMIT 1`
    );
    let migrated = 0;
    const tx = sqlite.transaction(() => {
      for (const r of tpRows) {
        if (findEnt.get(r.tournament_id, r.event || "", r.player_id, r.name || "", r.team || "")) continue;
        createEntrant({
          tournament_id: r.tournament_id, event: r.event || "",
          name: r.name || "", team: r.team || "", furigana: r.furigana || "",
          gender: r.gender || "male", category: r.category || "general",
          seed: r.seed || 0, status: r.status || "confirmed", player_id: r.player_id,
        });
        migrated++;
      }
      kvSet("entrants_migrated_from_tp_v1", "1");
    });
    tx();
    if (migrated) console.log(`[migration] tournament_players → entrants: ${migrated}件を移行しました`);
  }
} catch (e) { console.error("entrants migration error:", e.message); }

// ── 一度きりの移行: 既存の pending entrant を confirmed へ引き上げる (自動承認への切替時の互換) ──
// 旧コードはブラケットを status 無視で全件生成していた。新コードは confirmed のみ出場させるため、
// このデプロイ以前に作られた pending(旧フォーム申込) が突然ブラケットから消えるのを防ぐ。
// 以後の新規申込はそもそも自動 confirmed なので、本処理は移行時の一度きりで十分。kv フラグで保護。
try {
  if (kvGet("entrants_pending_to_confirmed_v1") !== "1") {
    const r = sqlite.prepare(
      `UPDATE entrants SET status='confirmed', updated_at=datetime('now','localtime')
       WHERE status='pending' OR status IS NULL OR status=''`
    ).run();
    kvSet("entrants_pending_to_confirmed_v1", "1");
    if (r.changes) console.log(`[migration] 既存 pending 申込を confirmed へ引き上げ: ${r.changes}件`);
  }
} catch (e) { console.error("pending→confirmed migration error:", e.message); }

// ── Phase4 一度きりの移行: 既存 entrant の note 内 "[団体] メンバー: …" を team_members(構造化列)へ、
//    created_at を applied_at へバックフィルする(新形式での名簿・監査を旧データでも成立させる)。kv で保護。
try {
  if (kvGet("entrants_phase4_backfill_v1") !== "1") {
    const rows = sqlite.prepare(
      `SELECT id, note, team_members, applied_at, created_at FROM entrants`).all();
    let mem = 0, app = 0;
    const setMembers = sqlite.prepare(`UPDATE entrants SET team_members=? WHERE id=?`);
    const setApplied = sqlite.prepare(`UPDATE entrants SET applied_at=? WHERE id=?`);
    const tx = sqlite.transaction(() => {
      for (const r of rows) {
        if ((!r.team_members || r.team_members === "") && r.note) {
          const members = parseTeamMembers(r.note);
          if (members.length) { setMembers.run(JSON.stringify(members), r.id); mem++; }
        }
        if ((!r.applied_at || r.applied_at === "") && r.created_at) {
          setApplied.run(r.created_at, r.id); app++;
        }
      }
    });
    tx();
    kvSet("entrants_phase4_backfill_v1", "1");
    if (mem || app) console.log(`[migration] Phase4 backfill: team_members ${mem}件 / applied_at ${app}件`);
  }
} catch (e) { console.error("phase4 backfill migration error:", e.message); }

// ── Phase4残: 既存 entry_submissions の token_hash を submission_tokens 対応表へバックフィル ──
// 既存の申込番号(旧トークン)も新しい submission_id 経由の閲覧で引けるようにする。kv で保護。
try {
  if (kvGet("submission_tokens_backfill_v1") !== "1") {
    const rows = sqlite.prepare(
      `SELECT id, token_hash FROM entry_submissions WHERE token_hash <> ''`).all();
    const ins = sqlite.prepare(
      `INSERT OR IGNORE INTO submission_tokens (token_hash, submission_id) VALUES (?, ?)`);
    let n = 0;
    const tx = sqlite.transaction(() => {
      for (const r of rows) { if (r.token_hash) { ins.run(r.token_hash, r.id); n++; } }
    });
    tx();
    kvSet("submission_tokens_backfill_v1", "1");
    if (n) console.log(`[migration] submission_tokens backfill: ${n}件`);
  }
} catch (e) { console.error("submission_tokens backfill error:", e.message); }

// ── 割当表正本(案B) P2: 起動時移行(冪等・毎起動) ──
// bracket_sheets の無い種目(準備中/進行中の大会のみ)にシートを合成する。NOT EXISTS ガードで
// 再実行しても増えない。旧経路で新規生成された表も次回起動で正本化される(共存期間の取りこぼし防止)。
try {
  const mig = migrateBracketSheets();
  if (mig.migrated || mig.legacy_review) {
    console.log(`[migration] 割当表: 確定${mig.migrated}件 / 要確認(旧配線)${mig.legacy_review}件`);
  }
} catch (e) { console.error("bracket_sheets migration error:", e.message); }

const getRecordHistory = require("./lib/record-history").installRecordHistory(sqlite);

const teamLedger = require("./lib/team-ledger").create(sqlite, {normalizeTeam, resolvePlayerId, getEntryStatisticsTournaments, getEntryStatisticsSource, drawSingleBracket, get kushiro(){ return module.exports.kushiro; }});
const matchPapers = require("./lib/match-papers")(sqlite, { getMatch, getTournament, operationToken, setBracketLock, parseTie:_parseTieResults, canonicalStructHash, setPendingResult, getPendingResult });

module.exports = {
  startResultAffiliations() {
    if (DB_PATH === ":memory:") return;
    historicalReviewStore();
    require("./lib/result-affiliation").start(sqlite);
  },
  teamLedger,
  spectatorPush: require("./lib/spectator-push").create(sqlite),
  // 試演専用DBの拡張は途中で止まっても台割と名簿が元に戻るよう一括で扱う。
  seedOperationDemo: () => _allOrNothing(() => require("./tools/seed-operation-demo")(module.exports)),
  matchPapers,
  kushiro: require("./lib/kushiro-league")({ sqlite, entrantMembers, isConfirmedEntry, generateTeamLeague,
    computeLeagueStandings, getLeagueMatchResults, finishMatchOp, correctResult, resolvePlayerId }),
  getRecordHistory,
  participation: _participation,
  previewEntryFurigana: _entryFurigana.preview, applyEntryFurigana: _entryFurigana.apply,
  bulkRenameTeams, tournamentLabel, setTournamentPlayersBranch, teamsMissingBranches, setBranchesByTeam,
  // 審判結果入力 (テスト環境付き)
  setRefereeToken, setRefereeInputEnabled, getRefereeConfig,
  getTournamentByRefereeToken, getRefereeView, markResultSource,
  setPendingResult, clearPendingResult, getPendingResult, resolvePendingResult,
  setLiveScore, clearLiveScore, parseLiveScore,   // セットカウント速報(表示専用の暫定値)
  getRefereeCourtLinks, resolveRefereeCourt,
  setRefereePasscode, verifyRefereePasscode,   // #261 会場パスコード
  kvGet, kvSet, savePushSubscription, getPushSubscriptionsForPlayer, deletePushSubscription, deletePushSubscriptionForPlayer, getPushPlayerIds,
  getPushSubscribersDetailed, deletePushSubscriptionsForPlayer,
  // 認証セッション・本人確認コード・個人情報を含まないアクセス監査
  createAuthSession, redeemDemoSession, getAuthSession, destroyAuthSession, revokeOwnerKeySessions, revokeCommonKeySessions,
  operatorAccounts: require("./lib/operator-accounts").createOperatorAccounts(DB_PATH),
  issuePlayerAccessCode, verifyPlayerAccessCode, logAccessAudit, listAccessAudit,
  // DB スナップショット (バックアップ/復元)
  createSnapshot, listSnapshots, snapshotPath, restoreSnapshot, restoreFromUpload, hasOngoingTournament,
  checkSnapshotStorage: snapshots.inspect,
  // オーナー監査ログ (上級権限)
  logOwnerAction, getOwnerAudit,
  getEntryExport, getEntryStatisticsTournaments, getEntryStatisticsSource, applyEntryStatisticsCorrections,
  // 操作ログ + Undo
  snapshotMatchRows, collectForwardChain, recordOp, getOpLog, undoLastOp,
  // ベスト8 (準々決勝進出者)
  getAllBest8,
  getPlayers, getPlayer, getPlayerRecord, createPlayer, issuePlayerNumber, updatePlayer, deletePlayer, deleteAllPlayers, completedPlayerIdsForTournaments, getDirectoryHistoricalMatches, getDirectoryPlayers, getDirectoryTournaments, getDirectoryMatchSides,
  mergePlayers, unmergePlayers, listPlayerMerges, resolvePlayerId, findDuplicatePlayerCandidates,
  // 所属履歴 (#298)
  listAffiliations, currentAffiliations, affiliationAt, addAffiliation, endAffiliation, deleteAffiliation, backfillAffiliations, savePlayerLedger,
  // 監督・顧問モード (#285)
  createCoachAccount, getCoachAccount, listCoachAccounts, updateCoachAccount,
  regenerateCoachCode, setCoachCode, deleteCoachAccount, coachByCode, coachByCodeAsync,
  listCoachMembers, getCoachMember, addCoachMember, updateCoachMember,
  regenerateCoachMemberCode, setCoachMemberCode, deleteCoachMember,
  getCoachRoster, searchCoachPlayers, addCoachPlayer, removeCoachPlayer,
  createPlayerRequest, getCoachRequests, listPlayerRequests, resolvePlayerRequest, cancelPlayerRequest, countPendingRequests,
  getCoachDashboard, saveCoachSubscription, deleteCoachSubscription, expireCoachSubscription, getCoachSubscriptionsForPlayer,
  getAllCoachSubscriptions, createCoachAnnouncement, listCoachAnnouncements, deleteCoachAnnouncement,
  getGlobalMatchAverages, getPublicBreakdowns, detectSchoolCategory, normalizePlayerCategories, normalizePlayerBranches,
  inferPlayerBranches, inferPlayerFurigana, applyInferredFill, renameTeam, getTeamRenameCandidates,
  findPlayerByName, looksLikeValidPlayerName, cleanupInvalidPlayers,
  addAchievement, deleteAchievement,
  getTournaments, getTournament, getTournamentMeta, createTournament, updateTournament, deleteTournament,
  createMatch, createScheduledMatch, updateMatch, deleteMatch, getMatch, operationToken, getMatchesByTournament,
  bulkImportMatches,
  addTournamentPlayer, removeTournamentPlayer, getTournamentPlayers,
  exportAllData, importPlayers, checkDatabase, getStats, getLastUpdated, getOpsFingerprint,
  lookupFurigana, calcElo, getRoundOrder,
  // 進行管理
  generateBracket, addBracketSeed, promoteToSeed, drawSingleBracket, computeDrawLeaves, bracketPositions,
  checkDrawReadiness, bracketRev, undoDraw, undoLast, getDrawLog, getBracketDrawDiff, importBracketRoundtrip, exportEntryBackup, previewEntryRestore, applyEntryRestore, getReviewMatches, resolveReviewMatch, undoReviewMatch,
  autoAdvanceByes, finishMatchOp, correctResult, callMatch, uncallMatch, assignReferee,
  generateTeamLeague, generateLeaguePlayoff, setLeagueTiebreak, computeLeagueStandings, getLeagueMatchResults, listLeagueEvents, summarizeTie, computePromotionSuggestion,
  updateStandby, releaseForCall, assignAnyReferee, setRefereeRequired, setOperationSettings, editMatch,
  setCallCount, bumpCallCount,
  getPlayerRefereeLock, getPlayerPlayingLock,
  getEventPriority, getPlayerSurvivalByEvent,
  getPriorityLockForPlayer, getMatchPriorityBlocks,
  getCallableMatches, getOnTableMatches, getRefereeQueue,
  getOperationState, getOpMatchList, getPlayerLiveStatus, getTeamRosters,
  setCompareTournament,
  _vsPrevCore, _minActivity, _parseTs,   // 対昨年レースの純ロジック(回帰テスト用)
  _normClub,   // 所属名の正規化(類似チーム名分散・回帰テスト用)
  parseRosterRows, rosterEventName, enrichRosterRegions, importRoster, normalizeShibuName,   // 名簿(エントリー表)取込
  parseEntryListSheets,   // エントリーリスト形式(タブ=種目)取込
  proximityFromLeaves, computeBracketProximity,   // トーナメント近接警告(作成プラン)
  getBracket, deleteEventMatches, deleteAllBrackets, deleteRoster, rosterStats, setCourtLayout, setBracketLock, validateBracketStructure,
  // 試合検索 / H2H / 選手統計
  searchMatches, countMatchesForSearch, getSearchFilters,
  getPlayerOpponents, getPlayerEventStats,
  // 個別戦績 (手動)
  createManualMatch, getPlayerMatchesForEdit,
  playerJtta,
  // 申込
  createEntry, createTeamEntry, getEntries,
  setEntrantStatus, setEntrantSeed, setEntrantEntryRound, suggestSeeds,
  // Phase4: 申込者本人の閲覧トークン + データ品質
  getSubmissionByToken, getSubmissionById, resolveSubmissionToken, _genApplicantToken, _normToken, _hashToken, deleteSubmissionPII, purgeOldSubmissionPII, deleteSubmission, markPlayersNotSame, unmarkPlayersNotSame, listPlayersNotSame, planEntrantPlayerSync, applyEntrantPlayerSync, divisionLabelFor, eventFeeText, findSameApplicantSubmission, isNameEnteredInEvent, getReceiptTeams, listDeletedSubmissions, restoreDeletedSubmission,
  issueApplicantRecoveryNumbers, revokeApplicantRecoveryNumbers,
  importPlayerRegistry, getEntryDeskList, getEntryDesk, getReceptionReviews, reviewEntryPair, syncPlayerRegistry, planPlayerRegistrySync, registryFromSheetRows,
  matchPersonToPlayers, historicalIdentityCandidates, historicalReviewStore, saveHistoricalIdentity, saveHistoricalSlotIdentity, saveHistoricalBulkIdentity, linkHistoricalPeople, listedHistoricalPeople, registerListedPeople, registerHistoricalDecided,
  historicalPlayerRegistration, historicalSlotRegistrationOptions, correctHistoricalSlotNumbers, saveHistoricalMatchReview, getTournamentAffiliations,
  getPlayerMatchReview, resolveEntrantPlayerMatch, rematchTournamentPlayers,
  resolveFieldConfig, DEFAULT_FIELD_CONFIG, fieldLabelOf, sanitizeFieldConfig,
  getEntryCapacityState, entryDeadlineAt, entryDeadlineLabel, entryDeadlineExclusiveMs, entryClosedReason: _entryClosedReason,
  getManualSubmissionView, createManualSubmission, publicEntryOperationId, entryReceiptDigest, getPublicEntryReceipt, pruneEntryReceipts,
  applicantReplaceEntrant, applicantCancelEntrant, applicantReplaceEntrantBySubmission, applicantCancelEntrantBySubmission, listEntryChanges,
  findCrossGroupDuplicates, getSubmissionEditView, editSubmission, recordAdminEntrantChange, getSubmissionList, resolveEntryNameDifference, listAdminNotifications, suggestTeams, suggestPlayers, __resetSuggestCache, buildBackupRows, recordBackupAttempt, finishBackup, getBackupState, listBackupToResend,
  copyEntrySettings, listEntrySettingSources,
  configureEntryDelivery, withEntryChangeTransaction, queueSubmissionBackup, claimSheetBackups, finishSheetBackup, retrySheetBackups, queueMissingBackups,
  reserveBulkMailQuota, finishBulkMailQuota, deferEntryMail, deferEntryChangeMail,
  entryMailJournal, entryMailDeliveryRule, recordEntryMailRecoveryAttempt, reviewRestoredEntryMail,
  claimEntryMail, finishEntryMail, retryEntryMail, getEntryMailContent, holdEntryChangeMail,
  claimEntryChangeMail, getEntryChangeMailContent, finishEntryChangeMail, finishEntryChangeRecipient, entryChangeMailStatus, retryEntryChangeMail,
  resolveEntryOptions, sanitizeEntryOptions, priceEntryOptions,
  findEntrantDataIssues, fixEntrant, bulkFixEntrantInference,
  updateEntrySettings, getOpenTournaments, getUsedEventsCatalog,
  // ブラケット JSON I/O
  exportBracket, exportAllBrackets, importBracket, planBracketImport, bracketImportConflict, swapBracketSlots, setBracketSlot,
  swapBracketMatches, relinkBracketMatch, setBracketSlotFromPlayer, placeEntrantInSlot, setEntrantMemberFromPlayer,
  // 割当表正本(案B) P1: シート⇔木の変換層 / P2: 移行 / P3: 下書き・編集・確定・共存フック
  sheetHashOf, synthesizeSheetFromMatches, canonicalStructHash, materializeSheet,
  migrateBracketSheets,
  getSheetState, ensureDraftSheet, applySheetOps, undoSheetOp, confirmSheet, markSheetDirty,
  recordPrintLog, importSheetRows, patchSheet, getSheetDiffBetween, previewSheetBracket,
  setEntrantSeedRound, rebuildSeededBracket,
  getBracketGrid, syncEntrantsToBracket, swapEntrantPartners, swapDoublesOrder,
  // Entrants (大会参加選手) - マスタDBと分離
  createEntrant, updateEntrant, deleteEntrant, getEntrant, getEntrants,
  setEntrantBracketNumber, autoAssignDrawNumbers, buildRosterData,
  linkEntrantToPlayer, suggestPlayerForEntrant, createPlayerFromEntrant,
  validateEntrants, getEntrantStats, resolveBranchChange,
  // 登録団体マスタ(取込で団体を選手にしない)
  listRegisteredTeams, addRegisteredTeam, deleteRegisteredTeam,
  normalizeTeam, isRegisteredTeam, splitTrailingTeam, guardRegisteredTeams,
  registeredTeamNormalizedList,
  // 名前ユーティリティ
  normalizeName, parsePersonName, joinPersonName, buildEntrantNames,
};
