// ═══════════════════════════════════════════════════════
// 卓球大会運営アプリ - Express サーバー
//   /viewer  → 閲覧画面（公開・読み取り専用）
//   /admin   → 管理画面
//   /api/*   → REST API
// ═══════════════════════════════════════════════════════
// HTTPの入口を担当する。公開・申込者・審判・管理者の権限に応じて受付を分け、保存と集計は db.js に委ねる。
// サービスを調べるときは、まず動詞とURLでルートを探し、呼び出しているDB処理までたどる。
const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const { contentSecurityPolicy, isProtectedShell, shellCsp } = require("./lib/shell-csp");
const { isConfirmedEntry, savedEntryFee, summarizeEntries } = require("./lib/entry-summary");
const { spawn } = require("child_process");
// 子プロセス実行に上限を課す (#20): タイムアウトで SIGKILL し、stdout 肥大も打ち切る。
// 不正/巨大な xlsx・pdf でパーサがハング/暴走しても、リクエストとサーバ全体を巻き込まない。
function runChild(cmd, args, { env, timeoutMs = 30000, maxOut = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false, proc = null;
    let timer = null;
    const finish = (r) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      try { if (proc && proc.exitCode == null) proc.kill("SIGKILL"); } catch {}
      resolve(r);
    };
    try { proc = spawn(cmd, args, { env }); }
    catch (e) { return resolve({ code: -1, out: "", err: e.message }); }
    timer = setTimeout(() => finish({ code: -1, out: "", err: "timeout" }), timeoutMs);
    if (timer.unref) timer.unref();
    proc.stdout.on("data", (d) => {
      out += d.toString();
      if (out.length > maxOut) finish({ code: -1, out: "", err: "output too large" });
    });
    proc.stderr.on("data", (d) => { if (err.length < 65536) err += d.toString(); });
    proc.on("close", (code) => finish({ code, out, err }));
    proc.on("error", (e) => finish({ code: -1, out: "", err: e.message }));
  });
}
const compression = require("compression");
const multer = require("multer");
const appMode = require("./app-mode");
const QRCode = require("qrcode");     // ローカルQR生成(会場オフラインで外部QRサービスに依存しないLAN接続案内用)
const db = require("./db");
const { recordRequest } = require("./lib/record-history");
const { historicalReviewStore } = db;
const { MAX_OWNER_ACCOUNTS, PASSWORD_MIN, normalizeName, validName, normalizeEmail, validEmail, validPassword, boundedPassword } = require("./lib/operator-accounts");
const reports = require("./reports");
const files = require("./public/shared/download-names");
const entryWorkbook = require("./lib/entry-workbook");
const importQuality = require("./tools/import_quality");   // 取込プレビューの品質警告(notices)を全経路へ後付け
const rosterReader = require("./tools/roster_reader");       // ブック内の名簿と突合し取りこぼし/過大/表記揺れを検出
const entryForm = require("./entry_form");
const { releaseVersionLabel } = require("./lib/release-version");
const { readHealth: readEntryMailR2Health } = require("./lib/entry-mail-r2-health");
const { ENTRY_ANALYTICS_RELAY, ENTRY_ANALYTICS_ORIGIN } = require("./lib/entry-analytics");
const mailer = require("./mailer");
const { pinnedEmail } = require("./lib/owner-recovery-pin");
mailer.configureBulkQuota({ reserve: db.reserveBulkMailQuota, finish: db.finishBulkMailQuota });
mailer.configureEntryMailJournal(db.entryMailJournal);
const { conditional } = require("./lib/http-cache");          // 条件付きGET(ETag/304)で未変化ポーリングを軽量化
const { installServerHardening } = require("./lib/lifecycle"); // HTTPタイムアウト調整 + graceful shutdown

// ─── Web Push (任意機能) ────────────────────────────────
// web-push 未インストールでもサーバーは動作する (プッシュのみ無効化)。
// VAPID 鍵は初回に自動生成して DB(app_kv) に保存する。
let webpush = null;
let PUSH_ENABLED = false;
let VAPID_PUBLIC = "";
try {
  webpush = require("./lib/push-client");
  // 秘密鍵は env 注入を優先(本番は /etc/ktta.env 600 に置きDBへ平文保存しない / #17)。
  // env 未設定時のみ従来どおり DB(app_kv) に自動生成・保存(開発/standalone の利便性維持)。
  // env は all-or-nothing: 片方だけだと env公開鍵 × DB秘密鍵の不一致ペアで push が無言で署名失敗するため、
  // 両方そろった時のみ env を採用し、片方のみなら警告して DB/自動生成にフォールバックする。
  const envPub = process.env.VAPID_PUBLIC_KEY, envPriv = process.env.VAPID_PRIVATE_KEY;
  const useEnv = !!(envPub && envPriv);
  if ((envPub || envPriv) && !useEnv)
    console.warn("[push] VAPID_PUBLIC_KEY と VAPID_PRIVATE_KEY は両方設定が必要です。片方のみのため env を無視し DB/自動生成にフォールバックします (#17)。");
  let pub = useEnv ? envPub : db.kvGet("vapid_public");
  let priv = useEnv ? envPriv : db.kvGet("vapid_private");
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey; priv = keys.privateKey;
    db.kvSet("vapid_public", pub);
    db.kvSet("vapid_private", priv);
    console.log("[push] VAPID 鍵を新規生成しました");
  }
  const subject = process.env.PUSH_CONTACT || "mailto:admin@example.com";
  webpush.setVapidDetails(subject, pub, priv);
  VAPID_PUBLIC = pub;
  PUSH_ENABLED = true;
  console.log("[push] Web Push 有効");
} catch (e) {
  console.warn("[push] Web Push 無効 (web-push 未インストール等):", e.message);
}

// 購読 endpoint の宛先検証 (#8 SSRF対策): web-push はサーバから endpoint へ POST するため、
// 内部ホスト/生IP/非HTTPS を弾き、既知のプッシュプロバイダ host のみ許可する。
const PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com", "android.googleapis.com",          // Chrome / FCM
  "push.services.mozilla.com",                              // Firefox
  "notify.windows.com", "wns.windows.com",                  // Edge / Windows
  "push.apple.com",                                         // Safari (web.push.apple.com 等)
];
function isAllowedPushEndpoint(ep) {
  let u; try { u = new URL(String(ep || "")); } catch { return false; }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local")) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;   // 生IP(プッシュは常にFQDN)=内部宛SSRF拒否
  return PUSH_HOST_SUFFIXES.some(s => host === s || host.endsWith("." + s));
}

// 指定選手の全購読端末へ通知を送信 (失効した購読は削除)
async function sendPushToPlayer(playerId, payload) {
  if (!PUSH_ENABLED || !playerId) return 0;
  const subs = db.getPushSubscriptionsForPlayer(playerId);
  if (!subs.length) return 0;
  const body = JSON.stringify(payload);
  let sent = 0;
  // timeout 付き(プッシュサービス無応答で一括送信が固着しないように)。実際に成功した端末数のみ数える。
  await Promise.all(subs.map(async ({ endpoint, sub }) => {
    try {
      await webpush.sendNotification(sub, body, { timeout: 8000 });
      sent++;
    } catch (err) {
      // 410 Gone / 404 → 購読失効。DBから削除。
      if (err && (err.statusCode === 410 || err.statusCode === 404)) {
        db.deletePushSubscription(endpoint);
      }
    }
  }));
  return sent;   // 試行数ではなく成功数(管理UIの「N台へ送信」が実態と一致)
}

// この選手を名簿に持つ監督の端末へまとめて呼出通知 (#287)
async function sendPushToCoachesForPlayer(playerId, payload) {
  if (!PUSH_ENABLED || !playerId) return;
  const subs = db.getCoachSubscriptionsForPlayer(playerId);
  return deliverCoachPush(subs, payload);
}

// 有効な全監督端末へ一斉配信 (本部お知らせ #290)。送信できた件数を返す。
async function sendPushToAllCoaches(payload) {
  if (!PUSH_ENABLED) return 0;
  return deliverCoachPush(db.getAllCoachSubscriptions(), payload);
}
async function deliverCoachPush(subs, payload) {
  const body = JSON.stringify(payload);
  let sent = 0;
  await Promise.all(subs.map(async ({ endpoint, registrationId, sub }) => {
    try { await webpush.sendNotification(sub, body); sent++; }
    catch (err) {
      if (err && (err.statusCode === 410 || err.statusCode === 404)) db.expireCoachSubscription(endpoint, registrationId);
    }
  }));
  return sent;
}

// xlsx 一時アップロード保存先 (拡張子保持)
const uploadDir = path.join(os.tmpdir(), "tt-uploads");
fs.mkdirSync(uploadDir, { recursive: true });
// 許可する拡張子 (Excel / PDF / ラスタ画像) — それ以外は拒否 (Y4 対策)
// SVG は内部にスクリプトを含み得る (同一オリジン配信で保存型XSSの恐れ) ため除外。
const ALLOWED_UPLOAD_EXT = new Set([".xlsx", ".xls", ".xlsm", ".csv", ".pdf",
  ".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || ".xlsx").toLowerCase() || ".xlsx";
      const safe = Date.now() + "_" + Math.random().toString(36).slice(2, 8) + ext;
      cb(null, safe);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (ALLOWED_UPLOAD_EXT.has(ext)) return cb(null, true);
    cb(new Error("対応していないファイル形式です (" + (ext || "不明") + ")。Excel/PDF/画像のみ許可"));
  },
});

// DBファイル(.db / .db.gz)アップロード復元 専用 (オーナー権限・DR用)。通常アップロードとは別枠で、
// SQLite/gzip のみ許可・容量を大きめに。検証は db.restoreFromUpload が厳格に行う。
const uploadDb = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => fs.mkdtemp(path.join(os.tmpdir(), "ktta-restore-"), (err, dir) => {
      if (!err) req.restoreUploadDir = dir; // 復元中の全件DBを帳票用の一時置場に残さない。
      cb(err, dir);
    }),
    filename: (req, file, cb) => {
      const gz = /\.gz$/i.test(file.originalname || "");
      cb(null, "restore_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8) + (gz ? ".db.gz" : ".db"));
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const n = (file.originalname || "").toLowerCase();
    if (/\.(db|sqlite)(\.gz)?$/.test(n)) return cb(null, true);
    cb(new Error(".db または .db.gz をアップロードしてください"));
  },
});

const app = express();
// エラー応答も含めて実装名を出さず、カメラは本部の対戦票読取を行う自サイトに限る。
app.disable("x-powered-by");
// リバースプロキシ(Caddy/nginx)・Cloudflare・Cloudflare Tunnel の背後で動作するため
// X-Forwarded-* を信頼し、req.ip 等が実クライアントを指すようにする (#236)。
// TRUST_PROXY 未設定の本番は loopback のみを信頼し、開発では互換のため true を維持する。
// 別ホストのプロキシを使う場合は、信頼するIP/サブネットを TRUST_PROXY に明示する。
// 信頼範囲を絞り、X-Forwarded-For 偽装によるレート制限/SSE上限の回避を防ぐ。
function parseTrustProxy(v) {
  // 本番nginxは同一ホストから、実接続元をXFF末尾に付ける。先頭の自己申告値は信用しない。
  if (v === undefined || v === "") return process.env.NODE_ENV === "production" ? "loopback" : true;
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return parseInt(v, 10);    // ホップ数
  return v;                                        // 'loopback' / IP / サブネットのCSV
}
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
// 実クライアントIP判定の唯一の出所 (#7/#25)。
// 生の cf-connecting-ip / x-forwarded-for[0] を無検証で信頼しない: それらは攻撃者が毎リクエスト偽装でき、
// レート制限・監督コード/審判パスコードの総当たりロックアウト・SSE上限を丸ごと回避できてしまう。
// Express の req.ip は上の `trust proxy` 設定に従って算出される。公開エッジの nginx が X-Forwarded-For を
// $remote_addr で上書きする (deploy/nginx.conf) 前提なら、クライアント偽装のXFFは破棄され req.ip=実クライアントになる。
// Cloudflare 配下で実クライアントIPの粒度が必要なら nginx 側で `X-Forwarded-For $http_cf_connecting_ip;` を設定する。
function clientIp(req) {
  return (req.ip || (req.socket && req.socket.remoteAddress) || "unknown").toString().trim();
}
// メール等に埋め込む正規オリジン。クライアント供給の X-Forwarded-Host は信用しない
// (ホストヘッダ注入で確認URL/トークンを攻撃者サーバへ誘導されるのを防ぐ)。
// 優先: 環境変数 PUBLIC_BASE_URL → nginx が設定する Host(=$host) + X-Forwarded-Proto。
function appOriginOf(req) {
  const env = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (env) return env;
  const proto = req.headers["x-forwarded-proto"] || req.protocol || "https";
  const host = req.headers.host || "";   // X-Forwarded-Host(クライアント制御)は使わない
  return `${proto}://${host}`;
}
const PORT = process.env.PORT || 3000;
const BIND_HOST = process.env.BIND_HOST || undefined;
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const IS_PROD = process.env.NODE_ENV === "production";
// 本文の解析失敗や事前確認で終了した応答にも同じ保護を適用する。
app.use((req, res, next) => {
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=()");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (/^\/api(?:\/|$)/i.test(req.path)) res.setHeader("Cache-Control", "private, no-store");
  // 検索エンジン索引を全面禁止 (#271): 参加者(未成年含む)の氏名・所属が
  // 検索結果から「思わぬところ」で閲覧される事故を防ぐ。robots.txt と二重で抑止。
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // 配布HTMLと申込フォームは各配信処理で専用のポリシーに置き換える。
  res.setHeader("Content-Security-Policy", contentSecurityPolicy());
  // 旧ブラウザ向けクリックジャッキング対策フォールバック
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "0");
  // HTTPS 配信時のみ HSTS (nginx/Caddy 経由の x-forwarded-proto を信頼)
  if (IS_PROD && req.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
  }
  next();
});

// 公開本番だけを切り替え、会場のオフライン版・独立の観戦デモは今までの入り方を維持する。
const PASSKEY_REQUIRED = IS_PROD
  ? process.env.KTTA_ADMIN_PROFILE !== "standalone" && process.env.KTTA_APP_MODE !== "spectator"
  : process.env.NODE_ENV === "test" && process.env.KTTA_TEST_PASSKEY_REQUIRED === "1";
const TRIAL_HANDOFF = process.env.KTTA_APP_MODE === "spectator" &&
  (IS_PROD || process.env.NODE_ENV === "test" && process.env.KTTA_TEST_TRIAL_HANDOFF === "1");
const ALLOW_LEGACY_KEY_HEADERS = !PASSKEY_REQUIRED && (!IS_PROD || process.env.ALLOW_LEGACY_KEY_HEADERS === "1");
const emergencyAdmin = require("./lib/emergency-admin");
function emergencyGrant(req) {
  if (!PASSKEY_REQUIRED) return null;
  const test = !IS_PROD && process.env.KTTA_TEST_EMERGENCY_FILE;
  return emergencyAdmin.readEmergencyAdmin(test || emergencyAdmin.path, clientIp(req), test ? process.getuid() : 0);
}

// HTML エラー応答 (本番では内部詳細を隠す — Y3 対策)
function errHtml(title, e) {
  const safe = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const detail = IS_PROD
    ? "<p>時間をおいて再度お試しください。解決しない場合は管理者にご連絡ください。</p>"
    : "<pre>" + safe(e && e.message || e) + "</pre>";
  return "<!doctype html><meta charset='utf-8'><style>body{font-family:system-ui;padding:40px;color:#1c1917}" +
    "h1{font-size:20px;color:#b91c1c}pre{background:#f5f5f4;padding:12px;border-radius:6px;overflow:auto}</style>" +
    "<h1>" + safe(title) + "</h1>" + detail;
}

// gzip 圧縮 (190KB JSON → 約 30KB)
// xlsx/zip 等の既に圧縮済みバイナリは再圧縮しない (ファイル破損防止)
app.use(compression({
  filter: (req, res) => {
    const ct = res.getHeader && res.getHeader("Content-Type");
    if (typeof ct === "string") {
      if (ct.includes("spreadsheet") || ct.includes("excel") ||
          ct.includes("zip") || ct.includes("octet-stream") ||
          ct.includes("image/") || ct.includes("pdf") ||
          ct.includes("event-stream")) {   // SSE はバッファ厳禁 (#264 リアルタイムpush)
        return false;
      }
    }
    return compression.filter(req, res);
  },
}));
const securityDb = process.env.DB_PATH || path.join(__dirname, "data", "tournament.db");
const securityMonitor = require("./lib/security-monitor").createSecurityMonitor(
  securityDb === ":memory:" ? securityDb : securityDb + ".security.db",
  notice => mailer.sendSecurityAlert(notice, () => pinnedEmail(db.operatorAccounts.list())));
app.use((req, res, next) => {
  if (/^\/api\//i.test(req.path) && req.path !== "/api/health") {
    res.once("finish", () => {
      try { securityMonitor.observe(req, res.statusCode, clientIp(req)); }
      catch { console.error("[security] 監査記録を保存できませんでした"); }
    });
  }
  next();
});
const jsonBody = express.json({ limit: "10mb" });
app.use((req, res, next) => {
  // 公開受付は独自の小さい上限とIP防御を通してから本文を読む。
  if (req.method === "POST" && /^\/api\/public\/tournaments\/[^/]+\/submit-team-entry\/?$/i.test(req.path)) return next();
  return jsonBody(req, res, err => {
    // 解析例外には入力本文が含まれる。利用者にも診断ログにも転記しない。
    if (err?.type === "entity.too.large") return res.status(413).json({ error: "送信データが大きすぎます。" });
    if (err?.type === "encoding.unsupported" || err?.type === "charset.unsupported") {
      return res.status(415).json({ error: "送信データの形式に対応していません。" });
    }
    if (err?.type === "entity.parse.failed" || err?.type === "request.size.invalid") {
      return res.status(400).json({ error: "送信データの形式を確認してください。" });
    }
    // Express 5 で本文がない場合も既存の入力検査には空のオブジェクトを渡す。
    if (!err && req.body === undefined) req.body = {};
    next(err);
  });
});

// ── 国外アクセス遮断 (任意・env で有効化。サイト全体に適用) ──
// Cloudflare が付与する CF-IPCountry を見て、許可国(GEO_ALLOW_COUNTRIES)以外を 403 で拒否する。
// 本来の主防御は「Cloudflareで国ブロック + オリジンをCloudflare限定」。本ミドルウェアは保険(直叩き/設定漏れ対策)。
//   GEO_ALLOW_COUNTRIES=JP            許可国(カンマ区切り。未設定なら本機能は無効=従来どおり)
//   GEO_ALLOW_IPS=1.2.3.4,...         国に関わらず常に許可するIP(運営PC・会場の固定IP等)
//   GEO_REQUIRE_COUNTRY_HEADER=1      CF-IPCountry が無いリクエストも拒否(完全にCF配下の本番向け。既定は通す)
// 既定で通すもの: /api/health(監視)。
// 本部のローカル/standalone は Cloudflare 非経由=CF-IPCountry 無し→既定で通る(GEO_STRICT を立てない限り)。
const GEO_ALLOW_COUNTRIES = (process.env.GEO_ALLOW_COUNTRIES || "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
const GEO_ALLOW_IPS = (process.env.GEO_ALLOW_IPS || "").split(",").map(s => s.trim()).filter(Boolean);
const GEO_STRICT = process.env.GEO_REQUIRE_COUNTRY_HEADER === "1";
function geoDeny(res) {
  return res.status(403).type("text/html; charset=utf-8").send(
    '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>アクセスできません</title></head><body style="font-family:-apple-system,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#334155;line-height:1.7">' +
    '<h1 style="font-size:20px;color:#0f172a">このサイトは日本国内からのみご利用いただけます</h1>' +
    '<p>釧路卓球協会の大会運営システムは、日本国内からのアクセスに限定しています。</p>' +
    '<p style="color:#64748b;font-size:14px">This site is available from within Japan only.</p></body></html>');
}
if (GEO_ALLOW_COUNTRIES.length) {
  app.use((req, res, next) => {
    if (req.path === "/api/health") return next();
    if (GEO_ALLOW_IPS.length && GEO_ALLOW_IPS.includes(clientIp(req))) return next();
    const cc = (req.get("cf-ipcountry") || "").toUpperCase();
    if (!cc) return GEO_STRICT ? geoDeny(res) : next();   // 判定ヘッダ無し: 既定は通す(オリジン限定が本来の対策)
    if (GEO_ALLOW_COUNTRIES.includes(cc)) return next();
    return geoDeny(res);
  });
  console.log("[geo] 国外アクセス遮断 有効: 許可国=" + GEO_ALLOW_COUNTRIES.join(",") +
    (GEO_ALLOW_IPS.length ? " 許可IP=" + GEO_ALLOW_IPS.length + "件" : "") + (GEO_STRICT ? " (ヘッダ無しも拒否)" : ""));
}

// ── 冪等性ガード: op_id 付き書込みの二重適用を防ぐ (オフライン再送対策) ──
// クライアントが op_id (body または X-Op-Id ヘッダ) を付けて再送した場合、
// 既に成功済みなら処理を再実行せず前回のレスポンスを返す。
// op_id 無しのリクエストは素通り (従来通り)。成功(2xx)のみキャッシュ。
const _idempCache = new Map(); // op_id -> { status, body, t }
// 有効期限ベースで保持する。数量(FIFO)evictだと、オフライン端末が1000件超の後に
// 復帰して再送した場合に op_id が押し出されて二重適用(/finish・/correct=二重Elo/枠再反映)
// が起きるため、再送猶予(大会1日分)を確保しつつ古いものは時間で破棄する。
const IDEMP_TTL_MS = 12 * 60 * 60 * 1000;  // 12時間 (大会1日をカバー)
const IDEMP_MAX = 20000;                    // メモリ上限の保険 (主役はTTL掃引)
let _idempLastSweep = 0;
function _idempSweep(now) {
  for (const [k, v] of _idempCache) { if (now - v.t > IDEMP_TTL_MS) _idempCache.delete(k); }
  // 掃引後もなお上限超過(異常な大量書込み)なら古い順に間引く保険
  while (_idempCache.size > IDEMP_MAX) {
    const k = _idempCache.keys().next().value;
    if (k === undefined) break;
    _idempCache.delete(k);
  }
  _idempLastSweep = now;
}
// 試合操作だけが、現在の権限と操作対象を確認した後にこの処理を呼ぶ。
function replayMatchWrite(req, res, next) {
  const opId = (req.body && req.body.op_id) || req.get("X-Op-Id");
  if (req.body?.if_match == null && /\/(call|uncall|finish|correct)\/?$/i.test(req.path) &&
      db.matchPapers.isFixed(db.getMatch(req.params.id))) {
    return res.status(409).json({ conflict:true,error:"最新の対戦票または原本照合を開いてください。" });
  }
  if (!opId && req.body?.if_match == null) return next();
  if (opId && (typeof opId !== "string" || opId.length > 256)) return res.status(400).json({ error: "操作番号が不正です" });
  const cacheKey = JSON.stringify([req.auth?.principal_type, req.auth?.principal_id,
    req.refTournament?.id, req.refCourt, req.method, req.path, opId]);
  const hit = opId && _idempCache.get(cacheKey);
  // 本人確認用の会場コードはリクエストごとに検証済み。操作の同一性に使わない。
  const fingerprint = opId && crypto.createHash("sha256").update(JSON.stringify({...req.body,passcode:undefined})).digest("hex");
  if (hit) {
    if (hit.fingerprint !== fingerprint) return res.status(409).json({conflict:true,error:"送信済みの操作と内容が異なります。最新の結果を確認してください。"});
    if (Date.now() - hit.t <= IDEMP_TTL_MS) { res.set("X-Idempotent-Replay", "1"); return res.status(hit.status).json(hit.body); }
    _idempCache.delete(cacheKey);  // 期限切れ(再送猶予を過ぎた)→破棄して通常処理
  }
  // 同一操作の応答が消えた場合は上の再送判定を先に通す。
  if (req.body?.if_match != null && req.body.if_match !== db.operationToken(db.getMatch(req.params.id))) {
    return res.status(409).json({ conflict: true, error: "他の端末で対戦が変更されました。最新の台配置・結果を確認してください。" });
  }
  if (!opId) return next();
  const origJson = res.json.bind(res);
  res.json = (body) => {
    const sc = res.statusCode || 200;
    if (sc >= 200 && sc < 300) {
      const now = Date.now();
      _idempCache.set(cacheKey, { status: sc, body, fingerprint, t: now });
      if (now - _idempLastSweep > 60000 || _idempCache.size > IDEMP_MAX) _idempSweep(now);
    }
    return origJson(body);
  };
  next();
}

// CORS: 認証Cookieを使うAPIを任意オリジンへ開放しない。外部埋込は画面だけを使い、
// データ要求は同一オリジンのサーバー経由に限定する。
const CORS_ALLOW_ORIGINS = new Set(
  (process.env.CORS_ALLOW_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  if (currentAppMode() === "spectator") {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    if (/^\/api\//i.test(req.path)) {
      if (!appMode.isApiAllowedInSpectatorMode(req.method, req.path)) {
        return res.status(404).json({ error: "観戦のトライアルではこの機能は使えません", app_mode: "spectator" });
      }
      if (req.method === "PUT" && /^\/api\/tournaments\/[^/]+\/?$/i.test(req.path) &&
        (Object.keys(req.body || {}).some(k => k !== "status") || !["ongoing", "completed"].includes(req.body?.status))) {
        return res.status(400).json({ error: "観戦のトライアルでは大会の終了・再開だけを変更できます" });
      }
      return next();
    }
    if (/^\/(viewer\/?(index\.html)?)?$/i.test(req.path)) return res.redirect(302, "/viewer/live/");
    if (!/^\/admin\/?(index\.html)?$/i.test(req.path) && !/^\/viewer\/live\/?(index\.html)?$/i.test(req.path) &&
      !/\.(js|css|webmanifest|json|svg|png|jpe?g|webp|ico|woff2?)$/i.test(req.path)) {
      return res.status(404).send("このトライアルでは観戦画面と観戦の運営画面だけを利用できます。");
    }
    return next();
  }
  const origin = req.get("Origin") || "";
  if (origin && CORS_ALLOW_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Op-Id");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  if (req.method === "OPTIONS") return origin && CORS_ALLOW_ORIGINS.has(origin) ? res.sendStatus(204) : res.sendStatus(403);
  next();
});

// ═══ 診断モジュール (本番デバッグ用) ═══
// メモリ上にエラー・リクエスト履歴を保持し /api/diagnostics で確認可能に
const DIAG = {
  startedAt: new Date().toISOString(),
  errors: [],         // { time, method, url, status, message, stack }
  recentRequests: [], // { time, method, url, status, ms }
  maxErrors: 100,
  maxRequests: 200,
  totalRequests: 0,
  errorCount: 0,
};
function auditResource(req) {
  const p = String(req.path || "");
  const m = p.match(/^\/api\/(?:public\/)?(tournaments|players|matches|entrants|applicant|coach|submissions)(?:\/([^/]+))?/);
  return m ? { type: m[1], id: String(m[2] || "").slice(0, 128) } : { type: "api", id: "" };
}
function auditRoute(req) {
  const route = req.route && req.route.path;
  return typeof route === "string" ? route.slice(0, 200) : "(未判定)";
}
function recordError(err, req, res, statusCode) {
  // 例外文やスタックには入力値・外部応答が含まれ得るため保存しない。診断には経路、
  // HTTP状態、例外種別だけで十分であり、個人情報を運用ログへ二次保存しない。
  const errorType = String((err && (err.code || err.name)) || "Error")
    .replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80) || "Error";
  const entry = {
    time: new Date().toISOString(),
    method: (req && req.method) || "",
    url: req ? auditRoute(req) : "",
    status: statusCode || 500,
    error_type: errorType,
  };
  DIAG.errors.unshift(entry);
  if (DIAG.errors.length > DIAG.maxErrors) DIAG.errors.length = DIAG.maxErrors;
  DIAG.errorCount++;
  console.error("[ERR]", entry.method, entry.url, entry.status, entry.error_type);
}

// リクエスト統計ミドルウェア
app.use((req, res, next) => {
  const t0 = Date.now();
  DIAG.totalRequests++;
  res.on("finish", () => {
    const ms = Date.now() - t0;
    // ヘルスチェック等は履歴に含めない (ノイズ削減)
    if (req.url === "/api/health" || req.url === "/api/diagnostics") return;
    DIAG.recentRequests.unshift({
      time: new Date().toISOString(),
      method: req.method,
      url: auditRoute(req),
      status: res.statusCode,
      ms,
    });
    if (DIAG.recentRequests.length > DIAG.maxRequests) {
      DIAG.recentRequests.length = DIAG.maxRequests;
    }
    // 5xx は errors にも記録
    if (res.statusCode >= 500) {
      recordError(new Error("HTTP " + res.statusCode), req, res, res.statusCode);
    }
    // 監査は正規化済みpathとIDだけを記録する。クエリ・本文・Cookie・認証情報は絶対に残さない。
    if ((req.path || "").startsWith("/api/") && !["/api/health", "/api/diagnostics"].includes(req.path || "")) {
      const actor = req.auth || { principal_type: "anonymous", principal_id: "" };
      const resource = auditResource(req);
      db.logAccessAudit({
        principal_type: actor.principal_type,
        principal_id: actor.principal_id,
        action: ["GET", "HEAD"].includes(req.method) ? "read" : "write",
        resource_type: resource.type,
        resource_id: resource.id,
        method: req.method,
        route: auditRoute(req),
        status: res.statusCode,
      });
    }
  });
  next();
});

// 定数時間比較 (タイミング攻撃でキー長/内容を推測されないように)。
function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a == null ? "" : a));
  const bb = Buffer.from(String(b == null ? "" : b));
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

// ── サーバー側セッション ───────────────────────────────────────────
// ブラウザへは HttpOnly / Secure / SameSite Cookie だけを渡す。管理鍵・監督コード・
// 申込番号・本人確認コードそのものを localStorage / sessionStorage / URL に残さない。
const SESSION_COOKIE = "ktta_session";
function cookieValue(req, key) {
  const raw = String(req.get("cookie") || "");
  for (const item of raw.split(";")) {
    const i = item.indexOf("=");
    if (i < 0) continue;
    if (item.slice(0, i).trim() === key) {
      try { return decodeURIComponent(item.slice(i + 1).trim()); } catch (_) { return ""; }
    }
  }
  return "";
}
function effectiveBrowserSession(s, ownerConfigured) {
  if (!s || s.principal_type !== "owner" || ownerConfigured) return s;
  // 運営アカウントは通常業務を続けられる。鍵だけで入ったセッションには代替の本人確認がない。
  return s.kind === "account" ? { ...s, principal_type: "admin" } : null;
}
function sessionOf(req) {
  if (req.kttaSession !== undefined) return req.kttaSession;
  const token = cookieValue(req, SESSION_COOKIE);
  let s = db.getAuthSession(token) || db.operatorAccounts.session(token);
  if (TRIAL_HANDOFF && (s?.principal_type !== "admin" || s.scope?.trial !== true)) s = null;
  if (PASSKEY_REQUIRED && s && ["admin", "owner"].includes(s.principal_type)) {
    if (s.kind === "account") {
      if (s.auth_method === "enroll") s = { ...s, principal_type: "operator_setup" };
      else if (!["passkey", "email_otp", "email_operator"].includes(s.auth_method)) s = null;
    } else if (!s.scope?.emergency || emergencyGrant(req)?.id !== s.scope.emergency) {
      s = null;
    }
  }
  req.kttaSession = effectiveBrowserSession(s, PASSKEY_REQUIRED || !!OWNER_KEY);
  return req.kttaSession;
}
function setSessionCookie(res, token, expiresAt) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: "strict",
    path: "/",
    ...(expiresAt ? { expires: new Date(expiresAt) } : {}),
  });
}
function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: IS_PROD, sameSite: "strict", path: "/" });
}
function setPrincipal(req, type, id, scope) {
  req.auth = { principal_type: type, principal_id: String(id || ""), scope: scope || {} };
  return req.auth;
}
function sessionHas(req, ...types) {
  const s = sessionOf(req);
  if (!s || !types.includes(s.principal_type)) return false;
  setPrincipal(req, s.principal_type, s.principal_id, s.scope);
  return true;
}
// 別のサイトに置いたフォームなどから、このアプリの操作を実行されないよう送信元を確かめる。
function requireSameOrigin(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.get("Origin");
  // 通常の同一オリジンfetchはOriginを送る。非ブラウザ内部連携はCookieを持たないためここを通らない。
  if (!origin || origin !== appOriginOf(req)) return res.status(403).json({ error: "この操作は同一サイトからのみ実行できます" });
  next();
}
function requireSession(types) {
  return (req, res, next) => {
    if (!sessionHas(req, ...types)) return res.status(401).json({ error: "ログインが必要です" });
    return requireSameOrigin(req, res, next);
  };
}
// 管理APIはサーバー側Cookieセッションだけで保護する。旧ヘッダ鍵は開発・自動テスト以外では閉じる。
function requireAdmin(req, res, next) {
  if (sessionHas(req, "admin", "owner")) return requireSameOrigin(req, res, next);
  if (PASSKEY_REQUIRED || TRIAL_HANDOFF) return res.status(401).json({ error: "運営アカウントでログインしてください" });
  if (!ADMIN_KEY) {
    // 本番で管理キー未設定なら「フェイルクローズ」: 無保護で通さず拒否する。
    // (キー流出やメール悪用による想定外コストを防ぐ — 開発時のみバイパス)
    if (IS_PROD) {
      if (!requireAdmin._warned) {
        requireAdmin._warned = true;
        console.error("[SECURITY] ADMIN_KEY 未設定 — 管理APIを全て 503 で停止します。/etc/ktta.env に ADMIN_KEY を設定してください。");
      }
      return res.status(503).json({ error: "管理機能は未設定です。サーバーに ADMIN_KEY を設定してください。" });
    }
    return next(); // 開発環境のみ無保護を許可
  }
  const key = ALLOW_LEGACY_KEY_HEADERS ? req.get("X-Admin-Key") : "";
  if (key && safeEqualStr(key, ADMIN_KEY)) { setPrincipal(req, "admin", "server-key"); return next(); }
  res.status(401).json({ error: "管理キーが必要です" });
}

// requireAdmin と同じ判定の真偽値版。リクエストは拒否せず「秘密フィールドを返すか」の出し分けに使う。
function isAdminAuthed(req) {
  if (sessionHas(req, "admin", "owner")) return true;
  if (PASSKEY_REQUIRED || TRIAL_HANDOFF) return false;
  if (!ADMIN_KEY) return !IS_PROD;            // 開発時のみ許可 / 本番でキー未設定はフェイルクローズ
  const key = ALLOW_LEGACY_KEY_HEADERS ? req.get("X-Admin-Key") : "";
  if (key && safeEqualStr(key, ADMIN_KEY)) { setPrincipal(req, "admin", "server-key"); return true; }
  return false;
}

// ── オーナー権限 ──
// 本番の操作主体は個人アカウント。オーナー用の共通キーは通常管理用と分離し、緊急時だけ使う。
const configuredOwnerKey = process.env.OWNER_KEY || "";
// 同じ鍵では管理者を区別できない。ログイン・既存セッション・権限付与でも未設定として扱う。
const OWNER_KEY = configuredOwnerKey.trim() && !safeEqualStr(configuredOwnerKey, ADMIN_KEY) ? configuredOwnerKey : "";
// 未設定の期間にアクセスしなかった端末も、鍵の再設定後に古いセッションを使えないようにする。
if (PASSKEY_REQUIRED) db.revokeCommonKeySessions();
else if (!OWNER_KEY) db.revokeOwnerKeySessions();
// オーナー鍵は最重要(漏れると全PII持ち出し/全削除が可能)。per-IP の連続失敗で一時ブロック。
const _ownerFail = new Map(); // ip -> { count, resetAt }
const OWNER_FAIL_MAX = 8, OWNER_FAIL_WINDOW = 10 * 60000;
setInterval(() => { const now = Date.now(); for (const [ip, e] of _ownerFail) if (now > e.resetAt) _ownerFail.delete(ip); }, OWNER_FAIL_WINDOW).unref();
function ownerBlocked(ip) { const e = _ownerFail.get(ip); return !!(e && Date.now() <= e.resetAt && e.count >= OWNER_FAIL_MAX); }
function ownerFailMark(ip) { const now = Date.now(), e = _ownerFail.get(ip); if (!e || now > e.resetAt) _ownerFail.set(ip, { count: 1, resetAt: now + OWNER_FAIL_WINDOW }); else e.count++; }
function ownerOk(ip) { _ownerFail.delete(ip); }
// 会場版でも、全件操作を一般の管理キーへ委ねない。
function requireOwnerStrict(req, res, next) {
  if (!PASSKEY_REQUIRED && !OWNER_KEY) {
    return res.status(403).json({ error: "この操作にはオーナーキー(OWNER_KEY)の設定が必要です。サーバ環境変数 OWNER_KEY を設定し、「システム管理（オーナー）」ページから実行してください。" });
  }
  return requireOwner(req, res, next);
}
// 全件ファイルは開発環境でも管理者へ委ねない。同じ鍵では権限を区別できない。
function requireArchiveOwner(req, res, next) {
  if (!PASSKEY_REQUIRED && !OWNER_KEY) return res.status(503).json({ error: "重要ファイルを扱うには、管理キーとは別のオーナーキーの設定が必要です。" });
  return requireOwner(req, res, next);
}
function requireSnapshotOwner(req, res, next) {
  return requireArchiveOwner(req, res, () => {
    try { db.checkSnapshotStorage(); }
    catch (e) { return res.status(503).json({ error: e.message }); }
    next();
  });
}
function requireOwner(req, res, next) {
  if (sessionHas(req, "owner")) return requireSameOrigin(req, res, next);
  if (PASSKEY_REQUIRED) return res.status(403).json({ error: "オーナー権限が必要です" });
  const ip = clientIp(req);
  if (ownerBlocked(ip)) return res.status(429).json({ error: "試行回数が多すぎます。しばらく待ってから再試行してください。" });
  if (OWNER_KEY) {
    // 分離が有効: オーナーキー必須(管理キーだけでは通らない)。
    const key = ALLOW_LEGACY_KEY_HEADERS ? (req.get("X-Owner-Key") || (req.body && req.body.owner_key) || "") : "";
    if (key && safeEqualStr(key, OWNER_KEY)) { ownerOk(ip); setPrincipal(req, "owner", "server-key"); return next(); }
    if (key) ownerFailMark(ip); // 通常の権限不足は、オーナー鍵の入力失敗に数えない。
    return res.status(401).json({ error: "オーナーキーが必要です" });
  }
  // 本番はOWNER_KEY無しでの管理キー代替を禁止する。全件データや復元機能を通常管理者へ落とさない。
  if (IS_PROD) return res.status(503).json({ error: "上級管理機能にはサーバー環境変数 OWNER_KEY が必要です" });
  // 開発環境だけ既存テストのために管理キーへフォールバックする。
  return requireAdmin(req, res, next);
}
function requireLedgerOwner(req, res, next) {
  if ((PASSKEY_REQUIRED || OWNER_KEY) && sessionOf(req)?.principal_type === "admin") {
    return res.status(403).json({ error: "削除・台帳の一括整備はオーナーのみ操作できます" });
  }
  return requireOwner(req, res, next);
}
const PASSWORD_RULE_MESSAGE = "パスワードは" + PASSWORD_MIN + "文字以上で、英字・数字・記号(! # $ % など)をそれぞれ1つ以上入れてください(128文字以内)";
app.use((req, res, next) => {
  if (!/^\/api\//i.test(req.path) || !["POST","PUT","PATCH","DELETE"].includes(req.method)) return next();
  const publicEntry = /^\/api\/public\/tournaments\/[^/]+\/submit-team-entry\/?$/i.test(req.path);
  return recordRequest(() => {
    const a = req.auth;
    if (!a) return publicEntry ? { role: "applicant" } : null;
    if (["admin","owner"].includes(a.principal_type)) {
      const s = sessionOf(req);
      if (s?.kind === "account" && s.principal_id === a.principal_id)
        return { role: a.principal_type + "_account", id: a.principal_id };
      return { role: a.principal_type + "_key", id: validOperatorCode(a.principal_id === "server-key" ? "" : a.principal_id) };
    }
    return ["applicant","coach","referee"].includes(a.principal_type) ? { role: a.principal_type } : null;
  }, next);
});
// 招待・再設定メールに載せる管理画面のURL。本番は PUBLIC_BASE_URL(HTTPS・パスなし)だけを使う(Hostヘッダを信用しない)。
function configuredLinkBase() {
  try {
    const url = new URL((process.env.PUBLIC_BASE_URL || "").trim());
    if (!(url.protocol === "https:" || (!IS_PROD && url.protocol === "http:")) ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}
function operatorLinkBase(req) {
  if (IS_PROD || process.env.PUBLIC_BASE_URL) return configuredLinkBase();
  try { return new URL(appOriginOf(req)); } catch { return null; }
}
function entryOfficeLink(view, id) {
  const base = configuredLinkBase();
  return base ? base.origin + "/admin#" + view + "/" + encodeURIComponent(id) : "";
}
// オーナーキーを入力した本人か(オーナー権限を付けた運営アカウントではないか)。
// 権限の付与・剥奪はキー保持者だけにする。付与されたアカウントが別アカウントへ権限を広げられないようにするため。
function isOwnerKeyHolder(req) {
  const s = sessionOf(req);
  if (s) return s.principal_type === "owner" && s.kind !== "account";
  return !!(req.auth && req.auth.principal_type === "owner" && req.auth.principal_id === "server-key");
}
function requireOwnerKeyHolder(req, res, next) {
  if (!isOwnerKeyHolder(req)) return res.status(403).json({ error: "この操作はオーナーキーで入った画面からだけ行えます" });
  next();
}
function requireOwnerProof(req, res, next) {
  if (!PASSKEY_REQUIRED) return requireOwnerKeyHolder(req, res, next);
  const s = sessionOf(req);
  if (s?.principal_type !== "owner") return res.status(403).json({ error: "オーナー権限が必要です" });
  if (isOwnerKeyHolder(req)) return next();
  return requireRecentLogin(req, res, next);
}
function confirmRecentOwnerPasskey(req, res, session) {
  if (session.kind !== "account" || session.auth_method !== "passkey") {
    res.status(403).json({ error: "オーナーの個人アカウントでパスキーを使ってログインしてください" });
    return false;
  }
  if (!session.signed_in_at || Date.now() - session.signed_in_at > RECENT_LOGIN_MS) {
    req.ownerChallenge = true;
    res.set("X-KTTA-Confirm", "passkey").status(403).json({ relogin: true, error: "パスキーで再確認してください" });
    return false;
  }
  return true;
}
function recordCriticalApproval(req, res, next) {
  try {
    securityMonitor.record("approved", { ip: clientIp(req), subject: sessionOf(req).principal_id,
      method: req.method, route: req.route.path });
  } catch {
    return res.status(503).json({ error: "監査記録を保存できないため、重要操作を中止しました。" });
  }
  req.criticalAction = true;
  next();
}
// 認可は実行経路で行う。個人のログインを共通キーで置き換えず、操作後に確認状態も残さない。
function requireCriticalOwner(req, res, next) {
  if (!PASSKEY_REQUIRED) return IS_PROD ? requireOwnerKeyHolder(req, res, next) : next();
  const s = sessionOf(req);
  if (s?.principal_type !== "owner") return res.status(403).json({ error: "オーナー権限が必要です" });
  if (!OWNER_KEY) return res.status(503).json({ error: "専用のオーナーキーが設定されていないため実行できません" });
  if (s.kind === "account" && !confirmRecentOwnerPasskey(req, res, s)) return;
  const keys = [clientIp(req), "operator:" + s.principal_id];
  if (keys.some(ownerBlocked)) {
    req.ownerProofFailed = true;
    return res.status(429).json({ error: "オーナーキーの確認を一時停止しました。10分後に再度お試しください。" });
  }
  const supplied = req.get("X-KTTA-Owner-Confirm");
  if (!supplied) {
    req.ownerChallenge = true;
    return res.set("X-KTTA-Confirm", "owner").status(403).json({ error: "実行を中止しました。オーナーキーの確認が必要です。" });
  }
  const digest = value => crypto.createHash("sha256").update(value).digest();
  if (!crypto.timingSafeEqual(digest(supplied), digest(encodeURIComponent(OWNER_KEY)))) {
    keys.forEach(ownerFailMark);
    req.ownerProofFailed = true;
    return res.status(403).json({ error: "オーナーキーが一致しません。実行していません。" });
  }
  keys.forEach(ownerOk);
  return recordCriticalApproval(req, res, next);
}
// バックアップを待っている間の権限剥奪・ログアウト・緊急許可終了も反映する。
function stillAuthorized(req, res) {
  if (!req.criticalAction) return true;
  delete req.kttaSession;
  if (sessionOf(req)?.principal_type === "owner") return true;
  res.status(403).json({ error: "オーナー権限が失効したため、処理を中止しました。" });
  return false;
}
function requireCredentialChange(req, res, next) {
  if (sessionOf(req)?.auth_method === "email_operator") {
    return res.status(403).json({ error: "認証設定の変更には、パスキーでのログインが必要です" });
  }
  // 本人の初回登録と予備コードでの再登録は、登録専用セッションを維持する。
  return PASSKEY_REQUIRED && sessionOf(req)?.principal_type === "owner"
    ? requireCriticalOwner(req, res, next) : requireRecentLogin(req, res, next);
}
function requireForcedChange(req, res, next) {
  return req.body?.force ? requireCriticalOwner(req, res, next) : next();
}
function requireBulkChange(req, res, next) {
  return req.body?.dry_run === true ? next() : requireCriticalOwner(req, res, next);
}
// 明示した操作だけを本人のパスキーで承認する。削除・復元などは従来の認可を維持する。
function approveOwnerPasskey(req, res, next, preview) {
  if (!PASSKEY_REQUIRED) return preview ? next() : requireCriticalOwner(req, res, next);
  const s = sessionOf(req);
  if (s?.principal_type !== "owner" || s.kind !== "account" || s.auth_method !== "passkey") {
    return res.status(403).json({ error: "オーナーの個人アカウントでパスキーを使ってログインしてください" });
  }
  if (preview) return next();
  if (!confirmRecentOwnerPasskey(req, res, s)) return;
  return recordCriticalApproval(req, res, next);
}
function requireRecentOwnerPasskey(req, res, next) {
  return approveOwnerPasskey(req, res, next, false);
}
function requirePlayerMaintenanceWithPreview(req, res, next) {
  return approveOwnerPasskey(req, res, next, req.body?.dry_run === true);
}
function requireUploadChange(req, res, next) {
  if (req.body?.dry_run === "1" || req.body?.dry_run === "true") return next();
  // multipart のプレビュー判定は読込後のため、拒否時にも一時ファイルを残さない。
  let accepted = false;
  requireCriticalOwner(req, res, () => { accepted = true; });
  if (accepted) return next();
  if (req.file?.path) fs.unlink(req.file.path, () => {});
}
// オーナー操作の実行者名(自由記入・日本語可)を取り出す。監査ログ用。
// HTTPヘッダは latin1 のみ(日本語不可)なので、ヘッダは encodeURIComponent 済みとして decode する。
// JSONボディ(operator)は UTF-8 をそのまま運べるため、POST はボディを優先。
function ownerOperator(req) {
  if (req.auth && req.auth.principal_type === "owner" && req.auth.principal_id) return String(req.auth.principal_id).slice(0, 80);
  if (req.body && req.body.operator) return String(req.body.operator).slice(0, 80);
  let op = req.get("X-Owner-Operator") || "";
  try { op = decodeURIComponent(op); } catch (e) { /* 不正な%列はそのまま */ }
  return String(op).slice(0, 80);
}
// オーナー操作を監査ログに記録するヘルパ。
function auditOwner(req, action, detail) {
  try { db.logOwnerAction({ action, operator: ownerAuditCode(req) }); } catch (e) {}
}
function validOperatorCode(value) {
  const code = String(value || "").trim();
  return /^[A-Za-z0-9_-]{3,32}$/.test(code) ? code : "";
}
// 監査の「誰」は氏名ではなく担当コードだけを保存する。旧ヘッダ鍵の server-key は実施者ではない。
function ownerAuditCode(req) {
  // メールのアカウントで入った人は、本文の担当コードで別人を名乗れないようアカウントのコードに固定する
  const s = sessionOf(req);
  if (s && s.kind === "account") return validOperatorCode(accountAuditCode(s.principal_id));
  const bodyCode = validOperatorCode(req.body && req.body.operator);
  if (bodyCode) return bodyCode;
  if (req.auth && req.auth.principal_type === "owner" && req.auth.principal_id !== "server-key") {
    return validOperatorCode(accountAuditCode(req.auth.principal_id));
  }
  return "";
}
// メールのアカウントは内部ID(UUID)の先頭8文字を担当コードにする(メールアドレスは監査に残さない)
function accountAuditCode(id) {
  id = String(id || "");
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? "acct-" + id.slice(0, 8) : id;
}

// 未認証レスポンスから漏らしてはならない大会の秘密フィールド。
//  referee_token / referee_passcode(_required): 審判認証の鍵 (#1)。漏洩すると会場限定・パスコード制が遠隔から無効化される。
//  entry_gas_url: 申込POST先の GAS URL (#14)。漏洩すると集計シートへの直接スパムを許す。
// 管理UIはこれらを referee-config 系 (requireAdmin) と認証済みの大会GET経由で取得するため、未認証側で落としても壊れない。
const TOURNAMENT_SECRET_FIELDS = ["referee_token", "referee_passcode", "referee_passcode_required", "entry_gas_url", "paper_report_revision"];
function sanitizeTournamentPublic(t) {
  if (!t || typeof t !== "object") return t;
  const c = { ...t };
  for (const f of TOURNAMENT_SECRET_FIELDS) delete c[f];
  return c;
}
// 開発・合成テストだけは環境変数で明示的に公開を許可できる。本番既定は常に非公開。
const PUBLIC_VIEW_DEFAULT = !IS_PROD && process.env.PUBLIC_VIEW_DEFAULT === "1";
function isPublicTournament(tournament) {
  return !!tournament && (Number(tournament.public_view_enabled) === 1 || PUBLIC_VIEW_DEFAULT);
}
function requirePublicTournament(req, res, next) {
  const tournament = db.getTournamentMeta(req.params.id);
  if (!isPublicTournament(tournament)) {
    // 非公開大会と存在しない大会を同じ応答にしてID列挙を防ぐ。
    return res.status(404).json({ error: "公開されている大会が見つかりません" });
  }
  req.publicTournament = tournament;
  return next();
}

// 受付を明示的に開始した大会だけ申込フォームを公開する。管理者は受付前のプレビューを
// 継続できるが、第三者が大会IDを推測して受付設定・種目・会場を読むことは許可しない。
function requireOpenEntryOrAdmin(req, res, next) {
  const tournament = db.getTournament(req.params.id);
  if (!tournament || (!tournament.entries_open && !isAdminAuthed(req))) {
    return res.status(404).json({ error: "公開されている申込フォームが見つかりません" });
  }
  req.entryTournament = tournament;
  return next();
}

// 審判結果入力 用ミドルウェア (管理キーとは別の限定トークン)。
// X-Referee-Token ヘッダ or ?t= or body.t で受け取り、有効な大会に解決できれば通す。
// 解決できない=トークン無効/審判入力OFF/失効 → 403。req.refTournament に大会を載せる。
function requireReferee(req, res, next) {
  // URL能力トークンは初回の /api/ref/session 交換だけに使う。以後はHttpOnly Cookieの
  // スコープ(大会・コート)を優先し、ブラウザ履歴やオフラインキューへトークンを残さない。
  const session = sessionOf(req);
  if (req.path !== "/api/ref/session" && session && session.principal_type === "referee" && session.scope && session.scope.tournament_id) {
    const t = db.getTournament(session.scope.tournament_id);
    if (t && t.referee_input_enabled) {
      setPrincipal(req, "referee", session.principal_id, session.scope);
      req.refTournament = t;
      req.refCourt = session.scope.court == null ? null : Number(session.scope.court);
      return next();
    }
  }
  // 本番で能力トークンを受け付けるのはCookie交換の一度だけ。結果入力APIへ
  // ?t=... を直接付けても通さず、履歴・Referer・オフラインキューへの漏えいを防ぐ。
  if (IS_PROD && req.path !== "/api/ref/session") {
    return res.status(401).json({ error: "審判セッションが必要です。審判用リンクを開き直してください。" });
  }
  // (a) 共有トークン (大会全コート共通)
  const token = req.get("X-Referee-Token")
    || (req.query && req.query.t)
    || (req.body && req.body.t);
  if (token) {
    const t = db.getTournamentByRefereeToken(token);
    if (t) { req.refTournament = t; req.refCourt = null; return next(); }
  }
  // (b) コート別トークン (試験運用 #229): tid + court + ct。自分のコートのみ。
  const q = req.query || {}, b = req.body || {};
  const tid = q.tid || b.tid, court = q.court || b.court, ct = q.ct || b.ct;
  if (tid && court && ct) {
    const r = db.resolveRefereeCourt(tid, court, ct);
    if (r) { req.refTournament = r.tournament; req.refCourt = r.court; return next(); }
  }
  return res.status(403).json({
    error: "この審判用リンクは無効です（審判入力がOFF、またはリンクが失効しています）。本部にご確認ください。",
  });
}

// ── 軽量レート制限 (公開申込のスパム/DoS 対策, 依存追加なし) ──
// IP ごとに windowMs 内 max 回まで。メモリ上の簡易実装。
function rateLimit({ windowMs = 60000, max = 20, message = "リクエストが多すぎます。しばらく待って再試行してください。", keyFor = clientIp } = {}) {
  const hits = new Map();
  // 定期的に古いエントリを掃除 (メモリリーク防止)
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, arr] of hits) {
      const fresh = arr.filter(t => t > cutoff);
      if (fresh.length) hits.set(ip, fresh); else hits.delete(ip);
    }
  }, windowMs).unref();
  return (req, res, next) => {
    const key = keyFor(req);
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = (hits.get(key) || []).filter(t => t > cutoff);
    if (arr.length >= max) {
      res.setHeader("Retry-After", Math.ceil(windowMs / 1000));
      return res.status(429).json({ error: message });
    }
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}
const entryLimits = require("./lib/entry-rate-limit").createEntryRateLimit({ clientIp, deadlineAt: db.entryDeadlineExclusiveMs });
// 申込番号の照会(閲覧)は送信(entryRateLimit)とは別カウンタにする。共有すると
// 同一IP/NATからの照会が申込送信の枠を食い潰し合う(相互DoS)。照会はUI再読込分も見込み緩め。
const applicantLookupRateLimit = rateLimit({ windowMs: 60000, max: 40 });
// 検索/全件系(選手検索・横断検索・全試合検索・対戦比較)の per-IP 上限。全観客が常時叩く大会ビュー
// (matches/standings/live)には掛けず(会場NATで同一IPに多数の観客が居るため)、濫用向きの occasional な
// 検索系のみを緩く制限する。真の volumetric/分散DDoS はインフラ層(nginx limit_req / Cloudflare)が一次防御。
const publicSearchRateLimit = rateLimit({ windowMs: 60000, max: parseInt(process.env.PUBLIC_SEARCH_MAX) || 120,
  message: "検索リクエストが多すぎます。少し待って再試行してください。" });

// ── 認証情報のCookie交換 ──────────────────────────────────────────
// 入力された鍵/コードは照合だけに使い、レスポンス・DB・監査ログ・ブラウザストレージへ残さない。
function createBrowserSession(req, res, principalType, principalId, scope, ttlSeconds) {
  const made = db.createAuthSession({ principal_type: principalType, principal_id: principalId, scope, ttl_seconds: ttlSeconds });
  if (made.error) return null;
  setSessionCookie(res, made.token, principalType === "applicant" ? null : made.expires_at);
  setPrincipal(req, principalType, principalId, scope);
  return made;
}
function plainActor(value, fallback) {
  // 監査主体は氏名ではなく運営が発行する担当コードだけを許可する。
  // これにより「誰の操作か」を追える一方、監査DBに個人情報を蓄積しない。
  const s = String(value || "").trim().slice(0, 32);
  return /^[A-Za-z0-9_-]{3,32}$/.test(s) ? s : fallback;
}
// 申込集計モード: 残す入口以外を閉じる。認証より前で判定し、誰が来ても同じ応答にする。
function currentAppMode() { return appMode.resolveMode(process.env.KTTA_APP_MODE, db.kvGet(appMode.KV_KEY)); }
const ENTRY_LANDING = "/entry";
app.use(["/api/applicant", "/api/auth/applicant", "/entry/status"], (req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" });
  next();
});
app.use((req, res, next) => {
  // 大会運営モードでは、組合せの配置・自動生成・画面編集の入口を閉じる(組合せはJSON取り込みで入れる)。
  // 既存の回帰テストは旧経路を検査するので、KTTA_FULL_LEGACY=1(test/_setup.js)のときだけ素通しにする。
  if (currentAppMode() === "full" && process.env.KTTA_FULL_LEGACY !== "1" && /^\/api\//i.test(req.path)
    && appMode.isApiClosedInFullMode(req.method, req.path)) {
    return res.status(404).json({ error: "この機能は大会運営モードでは使えません。組合せはJSONの取り込みで入れてください", app_mode: "full" });
  }
  if (currentAppMode() !== "entry") return next();
  // Express の経路は大文字小文字を区別しないので、ゲート側も区別しない(/API/... のすり抜け防止)
  if (/^\/api\//i.test(req.path)) {
    if (appMode.isApiAllowedInEntryMode(req.method, req.path)) return next();
    return res.status(404).json({ error: "この機能は、申込集計モードの間は使えません", app_mode: "entry" });
  }
  if ((req.method === "GET" || req.method === "HEAD") && appMode.isHiddenPageInEntryMode(req.path)) {
    // 申込集計モードで閲覧画面を開くのは、選手名鑑を確認する運営だけ。
    if (/^\/viewer\/?(index\.html)?$/i.test(req.path)) {
      if (sessionHas(req, "admin", "owner")) return next();
      res.setHeader("Cache-Control", "no-store");
    }
    return res.redirect(302, ENTRY_LANDING);
  }
  next();
});

app.get("/api/app-mode", (req, res) => {
  res.json({ mode: currentAppMode(), locked: process.env.KTTA_APP_MODE === "spectator" || appMode.MODES.includes(process.env.KTTA_APP_MODE) });
});

const demoAuth = require("./lib/demo-auth");
const demoLoginLimit = rateLimit({ windowMs: 60_000, max: 20 });
app.post("/api/auth/demo-launch", requireSession(["admin", "owner"]), demoLoginLimit, (req, res) => {
  const s = sessionOf(req);
  if (!PASSKEY_REQUIRED || s.kind !== "account") return res.status(403).send("運営アカウントで本番にログインしてください。");
  let ticket;
  try { ticket = demoAuth.issue(s.principal_id); }
  catch { return res.status(503).send("デモの認証を準備できませんでした。"); }
  const nonce = crypto.randomBytes(16).toString("base64");
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "strict-origin",
    "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action " +
      demoAuth.trial + "; script-src 'nonce-" + nonce + "'" });
  res.type("html").send(`<!doctype html><html lang="ja"><meta charset="utf-8"><title>運営デモ</title>
    <form method="post" action="${demoAuth.trial}/api/auth/demo-session"><input type="hidden" name="ticket" value="${ticket}">
    <button>運営デモを開く</button></form><script nonce="${nonce}">document.forms[0].submit()</script></html>`);
});
app.post("/api/auth/demo-session", demoLoginLimit, express.urlencoded({ extended: false, limit: "2kb", parameterLimit: 1 }), (req, res) => {
  if (!TRIAL_HANDOFF || req.get("Origin") !== demoAuth.production) return res.status(403).send("本番の管理画面から運営デモを開いてください。");
  let verified;
  try { verified = demoAuth.verify(req.body?.ticket); }
  catch { return res.status(503).send("デモの認証を準備できませんでした。"); }
  const made = verified && db.redeemDemoSession(verified);
  if (!made) return res.status(403).send("本番の管理画面から運営デモを開き直してください。");
  const previous = cookieValue(req, SESSION_COOKIE);
  if (previous) db.destroyAuthSession(previous);
  setSessionCookie(res, made.token, made.expires_at);
  res.redirect(303, "/admin/#operations");
});

app.get("/api/auth/session", (req, res) => {
  res.set("Cache-Control", "no-store");
  const s = sessionOf(req);
  const windowOpen = PASSKEY_REQUIRED && !!emergencyGrant(req);
  const flags = PASSKEY_REQUIRED ? { passkey_required: true, emergency_admin: windowOpen && !!ADMIN_KEY,
    emergency_owner: windowOpen && !!OWNER_KEY } : TRIAL_HANDOFF ? { trial_handoff: true } : {};
  if (s?.principal_type === "operator_setup") return res.json({ authenticated: false, enrollment_required: true, ...flags });
  // 認証コードのメールを送れないサーバー(会場のオフライン版など)では、他の端末が専用アドレスなしでも
  // 入れるように、管理キーの画面を最初に出させる(出し分けは画面だけ。認証の条件は変わらない)
  if (!s) return res.json({ authenticated: false, ...flags, ...(!PASSKEY_REQUIRED && !TRIAL_HANDOFF && !mailer.isEnabled() ? { key_login_first: true } : {}) });
  // kind: account=メールで入った運営アカウント / key=管理キー・オーナーの鍵で入ったセッション
  // label: 画面右上に出す名前(アカウントは氏名、未登録ならメールアドレス。鍵は操作担当コード)
  const kind = s.kind === "account" ? "account" : "key";
  const label = kind === "account" ? String(s.name || s.email || "") : String(s.principal_id || "");
  res.json({ authenticated: true, principal_type: s.principal_type, principal_id: s.principal_id, expires_at: s.expires_at, kind, label: label.slice(0, 120), ...flags,
    ...(s.auth_method === "email_otp" ? { passkey_prompt: s.passkey_prompt } : {}) });
});
app.delete("/api/auth/session", requireSession(["admin", "owner", "coach", "applicant", "player", "referee", "operator_setup"]), (req, res) => {
  const target = req.get("X-Applicant-Submission");
  if (target && (req.auth.principal_type !== "applicant" || req.auth.principal_id !== target))
    return res.status(409).json({ error: "確認中の申込が切り替わりました。" });
  const token = cookieValue(req, SESSION_COOKIE);
  if (sessionOf(req).id) db.destroyAuthSession(token);
  else db.operatorAccounts.logout(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});
function requireSharedKeyWindow(req, res, next) {
  if (TRIAL_HANDOFF) return res.status(403).json({ error: "本番の管理画面から運営デモを開いてください" });
  if (!PASSKEY_REQUIRED) return next();
  res.set("Cache-Control", "no-store");
  req.emergencyGrant = emergencyGrant(req);
  if (!req.emergencyGrant) return res.status(403).json({ error: "共通キーは緊急時のみ使用できます。普段はパスキーでログインしてください。" });
  return requireSameOrigin(req, res, next);
}
function startSharedKeySession(req, res, type, actor, ttl) {
  const grant = req.emergencyGrant;
  const made = createBrowserSession(req, res, type, actor, grant ? { emergency: grant.id } : {}, grant ? grant.remaining : ttl);
  if (!made) return res.status(500).json({ error: "ログインを開始できませんでした" });
  if (grant) {
    auditOwner(req, "緊急共通キーでログイン (" + type + ")");
    console.warn("[owner-audit] 緊急共通キーでログイン (" + type + ")");
  }
  return res.json({ ok: true, principal_type: type, principal_id: actor });
}
app.post("/api/auth/admin/session", requireSharedKeyWindow,
  rateLimit({ windowMs: 60000, max: 8, message: "試行回数が多すぎます。しばらく待ってください。" }), (req, res) => {
  const key = String((req.body || {}).key || "");
  if (!ADMIN_KEY || !safeEqualStr(key, ADMIN_KEY)) return res.status(401).json({ error: "管理キーが正しくありません" });
  const actor = plainActor((req.body || {}).operator, "admin");
  return startSharedKeySession(req, res, "admin", actor, 60 * 60 * 8);
});

// ── 運営アカウントのログイン(2段階認証とパスキー) ──
// パスワードだけではログインできない。メールの認証コード(届かないときは予備コード)で確認するか、
// 「30日間コードを聞かない」端末であること。パスキーは端末の指紋・顔認証などで本人確認まで済む。
const TRUSTED_COOKIE = "ktta_trusted";
const trustedCookieOptions = () => ({ httpOnly: true, secure: IS_PROD, sameSite: "strict", path: "/api/auth/admin" });
const RECENT_LOGIN_MS = 15 * 60_000;   // パスキーの登録と予備コードの作成は、ログインして15分以内だけ
// パスキーが結び付くドメイン。本番は PUBLIC_BASE_URL(HTTPS)だけを使う。
function passkeySite(req) {
  const url = operatorLinkBase(req);
  return url ? { rpID: url.hostname, origin: url.origin } : null;
}
function maskEmail(address) {
  const [local, domain] = String(address).split("@");
  return local.slice(0, 2) + "****@" + domain;
}
function passkeyDeviceName(ua) {
  const s = String(ua || "");
  return /iPhone/.test(s) ? "iPhone" : /iPad/.test(s) ? "iPad" : /Android/.test(s) ? "Android"
    : /Macintosh/.test(s) ? "Mac" : /Windows/.test(s) ? "Windows" : "端末";
}
function finishOperatorLogin(req, res, accountId, passwordHash, method, loginMethod) {
  const login = db.operatorAccounts.createSession(accountId, passwordHash, method, loginMethod);
  if (!login) return null;
  const previous = cookieValue(req, SESSION_COOKIE);
  if (previous) {
    if (sessionOf(req)?.id) db.destroyAuthSession(previous);
    else db.operatorAccounts.logout(previous);
  }
  setSessionCookie(res, login.token, login.expires_at);
  if (method === "enroll") return { ok: true, enrollment_required: true };
  setPrincipal(req, "admin", login.id);
  return { ok: true, principal_type: "admin", principal_id: login.id };
}
async function sendLoginCode(address, code) {
  if (!mailer.isEnabled()) return false;
  try { await mailer.sendOperatorLoginCode(address, code); return true; }
  // 送信先を含みうるエラー文はログに出さない
  catch (error) { console.error("[login-code] 認証コードのメールを送れませんでした:", error.code || "", error.responseCode || ""); return false; }
}

const operatorLoginLimit = rateLimit({ windowMs: 60_000, max: 8 });
const operatorEmailLimit = rateLimit({ windowMs: 5 * 60_000, max: 15, keyFor: req =>
  crypto.createHash("sha256").update(normalizeEmail(req.body?.email).slice(0, 254)).digest("hex") });
app.post("/api/auth/admin/password", requireSameOrigin, operatorLoginLimit, operatorEmailLimit, async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const { email, password } = req.body || {};
  const address = normalizeEmail(email);
  const denied = () => res.status(401).json({ error: "メールアドレスまたはパスワードを確認してください" });
  if (!validEmail(address) || !boundedPassword(password) || !password) return denied();
  try {
    const checked = await db.operatorAccounts.checkPassword(address, password);
    if (checked.busy) return res.status(429).json({ error: "時間をおいて、もう一度お試しください" });
    if (checked.pending) return res.status(403).json({ error: "登録は承認待ちです。オーナーが承認すると、ログインできるようになります", pending: true });
    if (!checked.id) return denied();
    const security = db.operatorAccounts.security;
    if (!PASSKEY_REQUIRED && security.isTrusted(checked.id, cookieValue(req, TRUSTED_COOKIE))) {
      const done = finishOperatorLogin(req, res, checked.id, checked.passwordHash, "", "trusted_device");
      return done ? res.json(done) : denied();
    }
    const started = security.begin(checked.id, checked.passwordHash);
    // メールを送れなくても認証は省かない(予備コードは使える)
    const sent = started.code ? await sendLoginCode(address, started.code) : false;
    if (started.code && !sent) security.sendFailed(started.challenge);
    res.json({ need_code: true, challenge: started.challenge, to: maskEmail(address), sent, limited: !!started.limited,
      ...(PASSKEY_REQUIRED ? { require_code: true, has_passkey: security.hasPasskey(checked.id) } : {}) });
  } catch (error) { next(error); }
});

const operatorCodeLimit = rateLimit({ windowMs: 60_000, max: 20 });
const CODE_ERRORS = {
  expired: [401, "時間が切れました。もう一度、メールアドレスとパスワードからログインしてください"],
  locked: [429, "間違いが続いたため、受け付けを止めました。15分ほどおいて、はじめからログインしてください"],
  code_expired: [401, "認証コードの有効期限が切れています。コードを送り直してください"],
  backup_required: [403, "登録済みのパスキーがあるため、再登録には予備コードが必要です。ない場合はオーナーにご連絡ください"],
};
function codeLogin(backup) {
  return (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const { challenge, code, remember } = req.body || {};
      const security = db.operatorAccounts.security;
      const result = security.verify(challenge, code, { backup });
      if (result.error === "format") return res.status(400).json({ error: backup ? "予備コードは8桁の数字です" : "認証コードは6桁の数字です" });
      if (result.error === "invalid") return res.status(401).json({ error: (backup ? "予備コード" : "認証コード") + "が違います。あと" + result.left + "回まで入力できます" });
      if (result.error) {
        const [status, message] = CODE_ERRORS[result.error];
        return res.status(status).json({ error: message, restart: result.error !== "code_expired" });
      }
      // 登録済みでもメール確認で通常業務に入れる。認証設定とオーナー権限は追加で付与しない。
      const method = !PASSKEY_REQUIRED ? "" : backup ? "enroll"
        : security.hasPasskey(result.accountId) ? "email_operator" : "email_otp";
      const done = finishOperatorLogin(req, res, result.accountId, result.passwordHash, method, backup ? "backup_code" : "email_code");
      if (!done) return res.status(401).json({ error: CODE_ERRORS.expired[1], restart: true });
      if (backup) db.logOwnerAction({ action: "運営アカウント:予備コードでログイン " + accountAuditCode(result.accountId) });
      else if (!PASSKEY_REQUIRED && remember === true) {
        const trusted = security.trust(result.accountId);
        res.cookie(TRUSTED_COOKIE, trusted.token, { ...trustedCookieOptions(), expires: new Date(trusted.expires) });
      }
      res.json(done);
    } catch (error) { next(error); }
  };
}
app.post("/api/auth/admin/code", requireSameOrigin, operatorCodeLimit, codeLogin(false));
app.post("/api/auth/admin/backup-code", requireSameOrigin, operatorCodeLimit, codeLogin(true));
app.post("/api/auth/admin/code/resend", requireSameOrigin, operatorCodeLimit, async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const security = db.operatorAccounts.security;
    const result = security.resend(req.body?.challenge);
    if (result.error === "backup_required") return res.status(403).json({ error: CODE_ERRORS.backup_required[1] });
    if (result.error === "wait") return res.status(429).json({ error: "あと" + result.wait + "秒で送り直せます", wait: result.wait });
    if (result.error === "limited") return res.status(429).json({ error: "認証コードを送れる回数の上限です。予備コードを使うか、しばらくしてからお試しください" });
    if (result.error) return res.status(401).json({ error: CODE_ERRORS.expired[1], restart: true });
    if (!(await sendLoginCode(result.email, result.code))) {
      security.sendFailed(req.body.challenge);
      return res.status(502).json({ error: "メールを送れませんでした。時間をおくか、予備コードを使ってください" });
    }
    res.json({ ok: true });
  } catch (error) { next(error); }
});

const passkeyLimit = rateLimit({ windowMs: 60_000, max: 20 });
const PASSKEY_UNAVAILABLE = "このサーバーではパスキーを使えません";
function currentPasskeyAccount(req) {
  const s = sessionOf(req);
  return s?.kind === "account" && ["admin", "owner"].includes(s.principal_type) ? s.principal_id : null;
}
app.post("/api/auth/admin/passkey/options", requireSameOrigin, passkeyLimit, async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const site = passkeySite(req);
    if (!site) return res.status(503).json({ error: PASSKEY_UNAVAILABLE });
    const account = req.body?.reauth === true ? currentPasskeyAccount(req) : null;
    if (req.body?.reauth === true && !account) return res.status(401).json({ error: "パスキーでログインし直してください" });
    res.json({ ok: true, ...(await db.operatorAccounts.security.authenticationOptions(site, account)) });
  } catch (error) { next(error); }
});
app.post("/api/auth/admin/passkey/verify", requireSameOrigin, passkeyLimit, async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try {
    const site = passkeySite(req);
    if (!site) return res.status(503).json({ error: PASSKEY_UNAVAILABLE });
    const account = req.body?.reauth === true ? currentPasskeyAccount(req) : null;
    if (req.body?.reauth === true && !account) return res.status(401).json({ error: "パスキーでログインし直してください" });
    const result = await db.operatorAccounts.security.authenticate(req.body?.flow, req.body?.response, site, account);
    const done = result.accountId && finishOperatorLogin(req, res, result.accountId, null, "passkey",
      req.body?.reauth === true ? "passkey_reauth" : "passkey");
    if (!done) return res.status(401).json({ error: PASSKEY_REQUIRED ? "このパスキーでは認証できません。登録済みのパスキーを選んでください"
      : "このパスキーではログインできません。メールアドレスとパスワードでログインしてください" });
    db.logOwnerAction({ action: "運営アカウント:パスキーでログイン " + accountAuditCode(result.accountId) });
    res.json(done);
  } catch (error) { next(error); }
});

// 本人の「ログインの設定」。メールのアカウントで入った本人だけ(管理キーで入った画面には無い)。
function requireAccount(req, res, next) {
  res.set("Cache-Control", "no-store");
  const s = sessionOf(req);
  if (!s || !["admin", "owner"].includes(s.principal_type)) return res.status(401).json({ error: "ログインが必要です" });
  if (s.kind !== "account") return res.status(403).json({ error: "メールアドレスでログインしたときに使える設定です" });
  setPrincipal(req, s.principal_type, s.principal_id, s.scope);
  return requireSameOrigin(req, res, next);
}
function requireRecentLogin(req, res, next) {
  if (Date.now() - sessionOf(req).signed_in_at > RECENT_LOGIN_MS) {
    if (sessionOf(req).auth_method === "email_otp") {
      return res.status(403).json({ error: "安全のため、もう一度ログインしてからパスキーを登録してください。" });
    }
    return res.status(403).json({ error: PASSKEY_REQUIRED ? "安全のため、パスキーで本人確認をやり直してください"
      : "安全のため、一度ログアウトして、ログインし直してから操作してください", relogin: true });
  }
  next();
}
const accountAction = (req, action) => db.logOwnerAction({ action: "運営アカウント:" + action + " " + accountAuditCode(sessionOf(req).principal_id) });
function requirePasskeyEnrollment(req, res, next) {
  if (sessionOf(req)?.auth_method === "email_operator") {
    return res.status(403).json({ error: "登録済みの認証を変更するには、パスキーまたは予備コードを使ってください" });
  }
  if (sessionOf(req)?.principal_type === "operator_setup") {
    res.set("Cache-Control", "no-store");
    return requireSameOrigin(req, res, next);
  }
  return requireAccount(req, res, next);
}
app.get("/api/auth/admin/security", requireAccount, (req, res) => {
  res.json({ ...db.operatorAccounts.security.status(sessionOf(req).principal_id), passkey_available: !!passkeySite(req), passkey_required: PASSKEY_REQUIRED });
});
app.post("/api/auth/admin/passkey-reminder/defer", requireAccount, (req, res) => {
  const s = sessionOf(req);
  if (s.auth_method !== "email_otp") return res.status(403).json({ error: "パスキーの登録案内の対象ではありません" });
  db.operatorAccounts.deferPasskeyReminder(s.principal_id);
  res.json({ ok: true });
});
app.post("/api/auth/admin/passkeys/options", requirePasskeyEnrollment, requireRecentLogin, passkeyLimit, async (req, res, next) => {
  try {
    const site = passkeySite(req);
    if (!site) return res.status(503).json({ error: PASSKEY_UNAVAILABLE });
    const account = db.operatorAccounts.profile(sessionOf(req).principal_id);
    const made = await db.operatorAccounts.security.registrationOptions(account, site);
    if (made.error) return res.status(409).json({ error: "パスキーは10個までです。使わないものを削除してください" });
    res.json({ ok: true, ...made });
  } catch (error) { next(error); }
});
app.post("/api/auth/admin/passkeys", requirePasskeyEnrollment, requireCredentialChange, passkeyLimit, async (req, res, next) => {
  try {
    const site = passkeySite(req);
    if (!site) return res.status(503).json({ error: PASSKEY_UNAVAILABLE });
    const s = sessionOf(req);
    const token = cookieValue(req, SESSION_COOKIE);
    const result = await db.operatorAccounts.security.register(s.principal_id, req.body?.flow, req.body?.response,
      site, passkeyDeviceName(req.get("user-agent")), () => db.operatorAccounts.session(token)?.auth_method === s.auth_method);
    if (!result.ok) {
      return res.status(400).json({ error: result.error === "duplicate" ? "この端末は、すでに登録されています" : "パスキーを登録できませんでした。もう一度お試しください" });
    }
    accountAction(req, "パスキーを登録");
    if (s.principal_type === "operator_setup" || s.auth_method === "email_otp") {
      db.operatorAccounts.logout(token);
      clearSessionCookie(res);
    }
    res.status(201).json({ ok: true, ...(s.auth_method === "email_otp" ? { passkey_login_required: true } : {}) });
  } catch (error) { next(error); }
});
app.delete("/api/auth/admin/passkeys/:id", requireAccount, requireCredentialChange, (req, res) => {
  const id = sessionOf(req).principal_id;
  if (PASSKEY_REQUIRED && db.operatorAccounts.security.status(id).passkeys.length <= 1) {
    return res.status(409).json({ error: "最後のパスキーは削除できません。別のパスキーを登録してから削除してください" });
  }
  if (!db.operatorAccounts.security.removePasskey(id, req.params.id)) {
    return res.status(404).json({ error: "パスキーが見つかりません" });
  }
  accountAction(req, "パスキーを削除");
  res.json({ ok: true });
});
app.post("/api/auth/admin/backup-codes", requireAccount, requireCredentialChange, rateLimit({ windowMs: 60_000, max: 6 }), (req, res) => {
  if (sessionOf(req).auth_method === "email_otp") return res.status(403).json({ error: "パスキーでログインしてから予備コードを作成してください" });
  const codes = db.operatorAccounts.security.regenerateBackupCodes(sessionOf(req).principal_id);
  accountAction(req, "予備コードを作成");
  res.json({ ok: true, codes });
});
app.delete("/api/auth/admin/trusted-devices", requireAccount, (req, res) => {
  db.operatorAccounts.security.forgetTrusted(sessionOf(req).principal_id);
  res.clearCookie(TRUSTED_COOKIE, trustedCookieOptions());
  accountAction(req, "コードを聞かない端末を解除");
  res.json({ ok: true });
});
// 役員の自己登録。メールアドレス・氏名・パスワードを送ると「承認待ち」で作られ、オーナーが承認するまでログインできない。
// 既に登録のあるアドレスは、はっきり断る(オーナー指示 2026-11-20)。
// 共用回線で複数人が申し込めるよう回線全体の枠を確保し、同じ回線・メールの連続試行は別に抑える。
// 隠し欄(website)に値があればボットとみなし、受け付けたふりをして捨てる。
const operatorRegisterIpLimit = rateLimit({ windowMs: 60 * 60_000, max: 60, message: "同じ回線からの登録申込が多すぎます。時間をおいて再度お試しください。" });
const operatorRegisterEmailLimit = rateLimit({
  windowMs: 60 * 60_000,
  max: 5,
  message: "このメールアドレスでの登録申込が多すぎます。時間をおいて再度お試しください。",
  keyFor: req => clientIp(req) + ":" + crypto.createHash("sha256").update(normalizeEmail(req.body.email)).digest("hex"),
});
app.post("/api/auth/admin/register", requireSameOrigin, operatorRegisterIpLimit, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const b = req.body || {};
  const email = normalizeEmail(b.email), name = normalizeName(b.name);
  if (!validEmail(email)) return res.status(400).json({ error: "メールアドレスを確認してください" });
  if (!name || !validName(name)) return res.status(400).json({ error: "氏名を40文字以内で入力してください" });
  if (!validPassword(b.password)) return res.status(400).json({ error: PASSWORD_RULE_MESSAGE });
  if (b.password !== b.password2) return res.status(400).json({ error: "パスワードと確認用のパスワードが一致しません" });
  const accepted = { ok: true, message: "登録を受け付けました。オーナーが承認すると、ログインできるようになります。" };
  if (b.website) return res.status(202).json(accepted);
  operatorRegisterEmailLimit(req, res, async () => {
    try {
      const r = await db.operatorAccounts.register(email, name, b.password);
      if (r.busy) return res.status(429).json({ error: "時間をおいて、もう一度お試しください" });
      if (r.full) return res.status(503).json({ error: "いまは登録を受け付けられません。オーナーにご連絡ください" });
      if (!r.created) return res.status(409).json({ error: "このメールアドレスは既に登録されています。ログインするか、パスワードを忘れた場合は「パスワードを忘れた場合」からお手続きください。" });
      res.status(202).json(accepted);
      db.logOwnerAction({ action: "運営アカウント:登録申請 " + accountAuditCode(db.operatorAccounts.list().find(a => a.email === email)?.id || "") });
      if (mailer.isEnabled()) mailer.sendOperatorRegistrationNotice({ name, email }).catch(() => {});
    } catch (error) { next(error); }
  });
});
// パスワードを忘れた本人が、登録メールアドレス宛てに再設定リンクを受け取る。オーナーの操作は要らない。
// 登録の有無を推測させないため、形式が正しいアドレスには常に同じ応答をすぐ返し、送信は応答の後に行う。
const operatorResetIpLimit = rateLimit({ windowMs: 15 * 60_000, max: 5 });
const operatorResetEmailLimit = rateLimit({ windowMs: 60 * 60_000, max: 3, keyFor: req =>
  "reset:" + crypto.createHash("sha256").update(normalizeEmail(req.body?.email).slice(0, 254)).digest("hex") });
app.post("/api/auth/admin/password-reset", requireSameOrigin, operatorResetIpLimit, operatorResetEmailLimit, (req, res) => {
  res.set("Cache-Control", "no-store");
  const email = normalizeEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: "メールアドレスを確認してください" });
  const base = operatorLinkBase(req);
  if (!base || !mailer.isEnabled()) return res.status(503).json({ error: "いまは再設定メールを送れません。オーナーにご連絡ください" });
  res.json({ ok: true, message: "登録されているアドレスであれば、再設定のメールを送りました。届かない場合はオーナーにご連絡ください。" });
  const reset = db.operatorAccounts.issueReset(email);
  if (!reset) return;
  const link = new URL("/admin/", base);
  link.hash = "operator-reset=" + reset.token;
  mailer.sendOperatorReset(email, link.href).then(
    () => db.logOwnerAction({ action: "運営アカウント:パスワード再設定メール " + accountAuditCode(reset.id) }),
    () => db.operatorAccounts.cancelInvite(reset.token));
});
app.post("/api/auth/admin/activate", requireSameOrigin, rateLimit({ max: 8 }), async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const { token, password } = req.body || {};
  const name = normalizeName((req.body || {}).name);
  if (name && !validName(name)) return res.status(400).json({ error: "氏名は40文字以内で入力してください" });
  if (!validPassword(password)) return res.status(400).json({ error: PASSWORD_RULE_MESSAGE });
  try {
    const result = await db.operatorAccounts.accept(token, password, name, { keepAuthenticators: PASSKEY_REQUIRED });
    if (result.needName) return res.status(400).json({ error: "氏名を入力してください" });
    if (result.busy) return res.status(429).json({ error: "時間をおいて、もう一度お試しください" });
    if (!result.id) return res.status(400).json({ error: "設定リンクが無効です。オーナーに再発行を依頼してください" });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

app.get("/api/owner/operators", requireOwnerStrict, (req, res) => {
  const s = sessionOf(req);
  res.set("Cache-Control", "no-store").json({ accounts: db.operatorAccounts.list({ withPasskeys: PASSKEY_REQUIRED }),
    can_grant: PASSKEY_REQUIRED || isOwnerKeyHolder(req),
    ...(PASSKEY_REQUIRED ? { passkey_required: true, account_id: s?.kind === "account" ? s.principal_id : null } : {}) });
});
const operatorBroadcasts = db.operatorAccounts.broadcasts;
app.get("/api/owner/operator-broadcasts", requireOwnerStrict, (_req, res) => {
  res.set("Cache-Control", "no-store").json({ ...operatorBroadcasts.overview(), enabled: mailer.canSendOperatorBroadcast() });
});
app.post("/api/owner/operator-broadcasts/preview", requireSameOrigin, requireOwnerStrict, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!mailer.canSendOperatorBroadcast()) return res.status(503).json({ error: "一斉メールの送信設定が有効になっていません。" });
  const result = operatorBroadcasts.preview(req.body || {}, ownerAuditCode(req));
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json(result);
});
app.post("/api/owner/operator-broadcasts", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!mailer.canSendOperatorBroadcast()) return res.status(503).json({ error: "一斉メールの送信設定が有効になっていません。" });
  const result = operatorBroadcasts.enqueue(req.body || {}, ownerAuditCode(req));
  if (result.error) return res.status(result.status).json({ error: result.error });
  if (!result.repeated) auditOwner(req, `運営アカウントへの一斉メールを予約（${result.count}件、${result.id}）`);
  res.status(result.repeated ? 200 : 202).json({ id: result.id, count: result.count });
});
app.post("/api/owner/operators/invite", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, rateLimit({ max: 6 }), async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const email = normalizeEmail(req.body?.email);
  if (!validEmail(email)) return res.status(400).json({ error: "有効なメールアドレスを入力してください" });
  const url = operatorLinkBase(req);
  if (!url) return res.status(503).json({ error: "招待に使う管理画面のHTTPS URLが未設定です" });
  if (!mailer.isEnabled()) return res.status(503).json({ error: "招待メールの送信設定が必要です" });
  try {
    const invite = db.operatorAccounts.issue(email);
    try {
      const link = new URL("/admin/", url);
      link.hash = "operator-invite=" + invite.token;
      await mailer.sendOperatorInvite(email, link.href);
    } catch {
      db.operatorAccounts.cancelInvite(invite.token);
      return res.status(502).json({ error: "メールを送信できませんでした。送信設定を確認して再発行してください" });
    }
    auditOwner(req, "運営アカウント:招待メール");
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});
app.post("/api/owner/operators/:id/disable", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, (req, res) => {
  res.set("Cache-Control", "no-store");
  const disable = () => {
    if (PASSKEY_REQUIRED && db.operatorAccounts.isLastPasskeyOwner(req.params.id)) {
      return res.status(409).json({ error: "パスキー登録済みのオーナーが他にいないため停止できません" });
    }
    if (!db.operatorAccounts.disable(req.params.id)) return res.status(404).json({ error: "アカウントが見つかりません" });
    auditOwner(req, "運営アカウント:停止 " + accountAuditCode(req.params.id));
    res.json({ ok: true });
  };
  return db.operatorAccounts.isOwner(req.params.id) ? requireOwnerProof(req, res, disable) : disable();
});
app.post("/api/owner/operators/:id/passkey-recovery", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, requireOwnerProof, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!PASSKEY_REQUIRED) return res.status(404).json({ error: "パスキー復旧の対象外です" });
  if (sessionOf(req)?.kind === "account" && sessionOf(req).principal_id === req.params.id) {
    return res.status(409).json({ error: "ご自身のパスキーを初期化する場合は、別のオーナーに依頼してください" });
  }
  if (!db.operatorAccounts.resetPasskeys(req.params.id)) return res.status(404).json({ error: "利用中のアカウントが見つかりません" });
  auditOwner(req, "運営アカウント:パスキー再登録を許可 " + accountAuditCode(req.params.id));
  res.json({ ok: true });
});
// 役員の自己登録の承認・却下(オーナー)。承認でログインできるようになる。却下は申請を消す(同じアドレスで申し込み直せる)。
app.post("/api/owner/operators/:id/approve", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!db.operatorAccounts.approve(req.params.id)) return res.status(404).json({ error: "承認待ちの登録が見つかりません" });
  auditOwner(req, "運営アカウント:登録を承認 " + accountAuditCode(req.params.id));
  res.json({ ok: true });
});
app.post("/api/owner/operators/:id/reject", requireSameOrigin, requireOwnerStrict, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!db.operatorAccounts.reject(req.params.id)) return res.status(404).json({ error: "承認待ちの登録が見つかりません" });
  auditOwner(req, "運営アカウント:登録を却下 " + accountAuditCode(req.params.id));
  res.json({ ok: true });
});
// ナビの鈴(通知)。申込・申込者による変更(未読と、一覧用の最新分)と、直るまで出す要対応(メール送信失敗・控えの未送信)を返す。
// 役員の登録申請(承認待ち)の件数は、オーナーにだけ返す。個人情報は載せない。
app.get("/api/admin/notifications", requireAdmin, (req, res) => {
  res.set("Cache-Control", "no-store");
  const r = db.listAdminNotifications(req.query.since);
  const owner = sessionHas(req, "owner");
  res.json({ ...r, pending_accounts: owner ? db.operatorAccounts.list().filter(a => a.status === "awaiting").length : 0, owner });
});
// 運営アカウントの氏名の登録・修正(右上の「ログイン中」表示に使う)。空欄で未登録に戻す。
app.post("/api/owner/operators/:id/name", requireSameOrigin, requireOwnerStrict, (req, res) => {
  res.set("Cache-Control", "no-store");
  const name = String((req.body || {}).name == null ? "" : (req.body || {}).name).trim();
  const r = db.operatorAccounts.setName(req.params.id, name);
  if (r.error === "not_found") return res.status(404).json({ error: "アカウントが見つかりません" });
  if (r.error) return res.status(400).json({ error: "氏名は40文字までで入力してください" });
  auditOwner(req, "運営アカウント:氏名を" + (r.name ? "登録 " : "未登録に戻す ") + accountAuditCode(req.params.id));
  res.json({ ok: true, name: r.name });
});
// 本番の権限変更はパスキーで本人確認したオーナーに限る。実施者と対象を監査ログへ記録する。
app.post("/api/owner/operators/:id/owner", requireSameOrigin, requireOwnerStrict, requireCriticalOwner, requireOwnerProof, (req, res) => {
  res.set("Cache-Control", "no-store");
  const granted = (req.body || {}).granted;
  if (typeof granted !== "boolean") return res.status(400).json({ error: "付与するか外すかを指定してください" });
  if (PASSKEY_REQUIRED && granted && !db.operatorAccounts.security.hasPasskey(req.params.id)) {
    return res.status(409).json({ error: "対象者がパスキーを登録してから権限を付与してください" });
  }
  if (PASSKEY_REQUIRED && !granted && db.operatorAccounts.isLastPasskeyOwner(req.params.id)) {
    return res.status(409).json({ error: "パスキー登録済みのオーナーが他にいないため権限を外せません" });
  }
  const result = db.operatorAccounts.setOwner(req.params.id, granted);
  if (result.error === "not_found") return res.status(404).json({ error: "アカウントが見つかりません" });
  if (result.error === "not_active") return res.status(409).json({ error: "パスワード設定済みで利用中のアカウントにだけ付けられます" });
  if (result.error === "limit") return res.status(409).json({ error: "オーナー権限を付けられるのは " + MAX_OWNER_ACCOUNTS + " アカウントまでです。先にほかのアカウントから外してください" });
  if (result.changed) auditOwner(req, (granted ? "運営アカウント:オーナー権限を付与 " : "運営アカウント:オーナー権限を解除 ") + accountAuditCode(req.params.id));
  res.json({ ok: true, owner: granted });
});

app.post("/api/auth/owner/session", requireSharedKeyWindow,
  rateLimit({ windowMs: 60000, max: 8, message: "試行回数が多すぎます。しばらく待ってください。" }), (req, res) => {
  const key = String((req.body || {}).key || "");
  if (!OWNER_KEY || !safeEqualStr(key, OWNER_KEY)) return res.status(401).json({ error: "オーナーキーが正しくありません" });
  const actor = plainActor((req.body || {}).operator, "owner");
  return startSharedKeySession(req, res, "owner", actor, 60 * 60);
});
let pendingCoachChecks = 0;
async function loginCoach(req, res, next) {
  const ip = _coachIp(req);
  if (coachBlocked(ip)) return res.status(429).json({ error: COACH_BLOCK_MSG });
  if (pendingCoachChecks >= 2) return res.status(503).json({ error: "ただいま照合中です。少し待ってからお試しください。" });
  try {
    pendingCoachChecks++;
    const coach = await db.coachByCodeAsync((req.body || {}).code);
    if (!coach) { coachFail(ip); return res.status(401).json({ error: "コードが無効です。本部にご確認ください。" }); }
    coachOk(ip);
    createBrowserSession(req, res, "coach", coach.id, { team: coach.team || "", member_id: coach.member_id ?? null }, 60 * 60 * 8);
    const count = db.getCoachRoster(coach.id).length;
    res.json({ ok: true, coach: { id: coach.id, name: coach.name, team: coach.team || "", player_cap: coach.player_cap, player_count: count,
      member_name: coach.member_name || "", member_role: coach.member_role || "" } });
  } catch (error) { return next(error); }
  finally { pendingCoachChecks--; }
}
app.post("/api/auth/coach/session", loginCoach);
app.post("/api/auth/applicant/session", applicantLookupRateLimit, (req, res) => {
  if (req.get("Origin") && req.get("Origin") !== appOriginOf(req)) return res.status(403).json({ error: "申込確認ページからお手続きください。" });
  const body = req.body || {};
  const sub = db.getSubmissionByToken(String(body.token || ""));
  if (sub.error || !sub.ok || !sub.tournament || (body.tournament_id && body.tournament_id !== sub.tournament.id)) {
    return res.status(404).json({ error: "申込が見つかりません。大会と申込番号をご確認ください。" });
  }
  // getSubmissionByTokenは表示用へ投影済みなので、申込IDだけを改めてトークンから取得する専用関数を使わない。
  // entry_idからは所有性を復元できないため、DB側でトークン照合したIDを返す小さな経路を利用する。
  const source = db.resolveSubmissionToken(String((req.body || {}).token || ""));
  if (!source) return res.status(404).json({ error: "申込が見つかりません" });
  const session = createBrowserSession(req, res, "applicant", source.id, { tournament_id: source.tournament_id }, 60 * 60 * 2);
  if (!session) return res.status(503).json({ error: "確認を開始できませんでした。時間をおいて再度お試しください。" });
  res.json({ ok: true, tournament: sub.tournament, submission_id: source.id });
});

const applicantRecoveryIpLimit = rateLimit({ windowMs: 15 * 60_000, max: 8 });
const applicantRecoveryEmailLimit = rateLimit({ windowMs: 60 * 60_000, max: 3, keyFor: req =>
  crypto.createHash("sha256").update(normalizeEmail(req.body?.email).slice(0, 200)).digest("hex") });
app.post("/api/auth/applicant/recover", requireSameOrigin, applicantRecoveryIpLimit, (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const { tournament_id: id, team_name: team, email: address } = req.body || {};
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    return res.status(400).json({ error: "大会をご確認ください。" });
  }
  if (typeof team !== "string" || !team.trim() || team.length > 200 ||
      typeof address !== "string" || !mailer.validRecipient(address)) {
    return res.status(400).json({ error: "登録した団体名とメールアドレスをご確認ください。" });
  }
  next();
}, applicantRecoveryEmailLimit, (req, res) => {
  if (!mailer.isEnabled()) return res.status(503).json({ error: "現在、再発行メールを送信できません。控えメールを確認するか、時間をおいて再度お試しください。" });
  const { tournament_id: id, team_name: team, email } = req.body;
  // 照合前に同じ応答を返し、申込の有無・件数・再発行番号を画面に出さない。
  res.status(202).json({ ok: true, message: "登録情報と一致した場合、申込番号をメールでお送りします。届かない場合は、迷惑メールフォルダーと、申込時の大会・メールアドレス・団体名をご確認ください。" });
  setImmediate(async () => {
    try {
      const deliveries = db.issueApplicantRecoveryNumbers(id, team, normalizeEmail(email));
      const base = configuredLinkBase();
      const link = base ? new URL("/entry/status?tournament=" + encodeURIComponent(id), base).href : "";
      for (const delivery of deliveries) {
        let sent = false;
        try { sent = (await mailer.sendApplicantRecovery({ ...delivery, link })) === true; }
        catch (_) { /* SMTPエラーに含まれ得るメールアドレスを記録しない。 */ }
        if (!sent) db.revokeApplicantRecoveryNumbers(delivery.numbers);
      }
    } catch (_) {
      console.error("[entry recovery] 申込番号の再発行処理を完了できませんでした");
    }
  });
});
app.post("/api/auth/player/session", rateLimit({ windowMs: 60000, max: 10, message: "試行回数が多すぎます。しばらく待ってください。" }), (req, res) => {
  const player = db.verifyPlayerAccessCode((req.body || {}).player_id, (req.body || {}).code);
  if (!player) return res.status(401).json({ error: "選手番号または本人確認コードが正しくありません" });
  createBrowserSession(req, res, "player", player.id, {}, 60 * 60 * 24 * 30);
  res.json({ ok: true, player: { id: player.id, name: player.name } });
});
// 審判QRの能力トークンを短期Cookieへ交換する。トークンはこの一度のPOST以外では受け取らない。
app.post("/api/ref/session", rateLimit({ windowMs: 60000, max: 20, message: "リクエストが多すぎます。しばらく待って再試行してください。" }), requireReferee, (req, res) => {
  const tid = req.refTournament.id;
  const court = req.refCourt == null ? null : Number(req.refCourt);
  createBrowserSession(req, res, "referee", tid + ":" + (court || "all"), { tournament_id: tid, court }, 60 * 60 * 12);
  res.json({ ok: true, tournament_id: tid, court });
});

// robots.txt: 全クローラに索引禁止を明示 (#271 参加者PII保護。X-Robots-Tag と二重)
app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send("User-agent: *\nDisallow: /\n");
});

// ═══ 選手名鑑の運営プレビュー ═══
// 出す項目は lib/public-players.js が決める(氏名・所属・支部・区分・年度別成績・勝敗履歴だけ)。
// 検索エンジンには出さない(X-Robots-Tag・メタタグ・robots.txt)。回数制限つき・1回の要求で全員は返さない(1ページ固定人数)。
const playerDirectory = require("./lib/public-players");
const publicPlayers = playerDirectory.create(db, { isPublicTournament });
const pubRateLimit = rateLimit({ windowMs: 60000, max: parseInt(process.env.PUBLIC_PLAYERS_MAX) || 180,
  message: "アクセスが多すぎます。少し待ってからもう一度お試しください。" });
// 過去の公開設定と履歴は app_kv に保持する。公開判定には旧フラグを使わない。
const PUB_PLAYERS_KEY = "public_players_enabled", PUB_PLAYERS_LOG_KEY = "public_players_log";
function pubPlayersLog() { try { const v = JSON.parse(db.kvGet(PUB_PLAYERS_LOG_KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
function pubPlayersStatus() {
  const log = pubPlayersLog(), last = log[0] || null;
  return { enabled: false, changed_at: last ? last.at : null, changed_by: last ? last.by : null, history: log.slice(0, 10) };
}
function pubGate(req, res, next) {
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  if (sessionHas(req, "admin", "owner")) return next();
  res.setHeader("Cache-Control", "no-store");
  return res.status(404).json({ error: "見つかりません" });
}
function pubHeaders(req, res, next) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Pub-Preview", "1");
  next();
}
app.get("/api/owner/public-players", requireOwner, (req, res) => res.json(pubPlayersStatus()));
app.post("/api/owner/public-players", requireSameOrigin, requireOwner, requireCriticalOwner, (req, res) => {
  const want = req.body && req.body.enabled;
  if (want !== true && want !== false) return res.status(400).json({ error: "enabled に true か false を指定してください" });
  if (want) return res.status(403).json({ error: "選手名鑑の一般公開は停止しています" });
  const by = ownerAuditCode(req) || "(担当コード未設定)";
  const log = pubPlayersLog();
  log.unshift({ enabled: false, by, at: new Date().toISOString() });
  db.kvSet(PUB_PLAYERS_LOG_KEY, JSON.stringify(log.slice(0, 20)));
  db.kvSet(PUB_PLAYERS_KEY, "0");
  auditOwner(req, "選手DBの一般公開をやめる");
  res.json(pubPlayersStatus());
});
app.get("/api/pub/players", pubGate, pubRateLimit, pubHeaders, (req, res) => res.json(publicPlayers.listPlayers(req.query)));
app.get("/api/pub/schools", pubGate, pubRateLimit, pubHeaders, (req, res) => res.json(publicPlayers.listSchools(req.query)));
app.get("/api/pub/tournaments", pubGate, pubRateLimit, pubHeaders, (req, res) => res.json(publicPlayers.listTournaments()));
app.get("/api/pub/players/:pid", pubGate, pubRateLimit, pubHeaders, (req, res) => {
  const r = publicPlayers.playerPage(req.params.pid);
  if (!r) return res.status(404).json({ error: "選手が見つかりません" });
  res.json(r);
});
// 運営が保存した旧URLは名鑑プレビューに引き継ぐ。
app.get(["/players", "/players/", "/players/index.html", "/players/*path"], (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Cache-Control", "no-store");
  if (sessionHas(req, "admin", "owner")) return res.redirect(302, "/viewer#search");
  return res.status(404).type("text/plain").send("Not Found");
});

// ═══ 公開API（閲覧画面用・認証なし） ═══════════════════
// 選手名簿・対戦履歴の横断検索は本人以外の行を列挙できるため公開しない。
app.all("/api/public/players", (req, res) => res.status(404).json({ error: "公開選手名簿は提供していません" }));
app.all("/api/public/players/:id", (req, res) => res.status(404).json({ error: "公開選手名簿は提供していません" }));
app.get("/api/public/tournaments", (req, res) => {
  const list=db.getTournaments().filter(isPublicTournament).map(sanitizeTournamentPublic);
  // 共有用の印刷物は大会を作り直しても使えるようにし、似た名前の一般大会を除外する。
  if (currentAppMode()==="spectator") {
    const demoIds=new Set([db.kvGet("operation_demo_tid"),db.kvGet("spectator_trial_tournament")]);
    for (const t of list) t.watch_demo=demoIds.has(t.id);
  }
  res.json(list);
});
app.get("/api/public/tournaments/:id", requirePublicTournament, (req, res) => {
  // 軽量版: 全試合の埋込みを省く (閲覧はメタ+選手数のみ使用し、試合は /matches を別途取得)。大規模大会で~1MBの無駄を削減。
  res.json(sanitizeTournamentPublic(req.publicTournament));
});
// 公開 /matches から落とす内部列(進行内部・Elo差分・原文sets_json重複・承認待ち暫定結果)。
// 軽量化が主目的(数百試合で生320KB級→約▲59%)。表示に要る referee_name(「審判: X」を viewer が表示)・
// note・整形済 sets・tie_results・相方/bracket_number は残す(viewer未使用列のみ除去=描画を壊さない)。
const PUBLIC_MATCH_OMIT = new Set([
  "referee_id", "referee_partner_id", "referee_partner_name", "referee_source_id", "referee_turn", "next_referee", "pending_result", "pending", "op_token",
  "winner_rating_delta", "loser_rating_delta",
  // next_match_id/next_slot は公開する(#10 観戦のSVG罫線化)。マッチUUID間の参照のみで
  // PIIなし。観戦画面が運営・印刷と同じ共有レイアウト(bracket-layout)で実配線
  // (自由配線の組み替え後を含む)どおりの山を描くために必要。
  "call_count", "call_count_p1", "call_count_p2", "recall_count", "called_at",
  "sets_json", "tournament_id", "created_at", "updated_at",
  "review_note", "review_by", "review_at",   // 取込の「要確認」の候補と確定者は運営だけ
  "live_sets_json", "live_score_rev",   // 速報は /live 専用(下のLIVE射影でsets側を残す)。revは常に内部
]);
function publicMatch(m) { const o = {}; for (const k in m) if (!PUBLIC_MATCH_OMIT.has(k)) o[k] = m[k]; return o; }
// /live(on_table/recent_finished)専用の射影。/matches より残す列が多い: 再コール系
// (call_count*/recall_count/called_at)は PII でなく /viewer/live が「再コール」バッジ・呼出時刻として
// 観戦者に表示する意図的機能(コート盤面 tables[].match も表示)。これを落とすと盤面と進行中リストで
// バッジが不一致になるため、/live では残し、真に内部の列(Elo差分/承認待ち/次戦リンク/原文sets_json等)のみ落とす。
const LIVE_MATCH_OMIT = new Set([
  "pending", "op_token",
  "referee_id", "referee_partner_id", "referee_partner_name", "referee_source_id", "referee_turn", "next_referee", "pending_result",
  "winner_rating_delta", "loser_rating_delta",
  "next_match_id", "next_slot",
  "sets_json", "tournament_id", "created_at", "updated_at",
  "review_note", "review_by", "review_at",
  // セットカウント速報は getOperationState がパース済み `live`({s1,s2}) を付与するため、
  // 生JSONと改訂カウンタは落とす(観戦フロントは m.live だけを見る規約)。
  "live_sets_json", "live_score_rev",
]);
function liveMatch(m) { const o = {}; for (const k in m) if (!LIVE_MATCH_OMIT.has(k)) o[k] = m[k]; return o; }
// 公開の選手オブジェクトから内部列を落とす(PII保護)。note=運営の内部メモ(連絡事項・怪我情報等が
// 書かれうる)・rating=Elo(閲覧画面は非公開方針)・merged_into/created_at/updated_at=内部管理列。
// redirected_from(旧IDで開いた印)は残す(リクエスト者自身が使ったIDで非機密)。
const PUBLIC_PLAYER_OMIT = new Set(["note", "rating", "merged_into", "created_at", "updated_at"]);
// 選手詳細の埋込戦績・公開試合検索用の射影: PUBLIC_MATCH_OMIT から tournament_id だけ残す
// (選手詳細は出場大会数の集計・大会別グループ化に tournament_id を使う)。パース済み sets は残る。
const PUBLIC_HISTORY_OMIT = new Set([...PUBLIC_MATCH_OMIT].filter(k => k !== "tournament_id"));
function publicHistoryMatch(m) { const o = {}; for (const k in m) if (!PUBLIC_HISTORY_OMIT.has(k)) o[k] = m[k]; return o; }
function publicPlayer(p) {
  const o = {};
  for (const k in p) if (!PUBLIC_PLAYER_OMIT.has(k)) o[k] = p[k];
  if (Array.isArray(o.matches)) o.matches = o.matches.map(publicHistoryMatch);
  return o;
}
app.get("/api/public/tournaments/:id/matches", requirePublicTournament, (req, res) => {
  // 進行フィンガープリントを ETag 化(未変化の再取得は304で本体0=ポーリング軽量化)。
  // fingerprint は live_score_rev を含むため、速報の更新でもポーラーが新データを取れる。
  const fp = db.getOpsFingerprint(req.params.id);
  const tag = (fp && fp.v != null ? fp.v : "0") + "|" + (fp && fp.status || "") + "|pm";
  if (conditional(req, res, tag, currentAppMode() === "spectator" ? "no-store" : "public, max-age=2")) return;
  // セットカウント速報は進行中(on_table)の試合にだけパース済み `live`({s1,s2}) を添付する。
  // 生JSON(live_sets_json)と改訂カウンタは PUBLIC_MATCH_OMIT で引き続き落とす
  // (観戦フロントは m.live だけを見る規約=観戦ボード・カード面が「● 台N 2-1」を出す)。
  res.json(db.getMatchesByTournament(req.params.id).map(m => {
    const o = publicMatch(m);
    if (m.status === "on_table") {
      const lv = db.parseLiveScore(m.live_sets_json);
      if (lv) o.live = lv;
    }
    return o;
  }));
});
// 件数は誰にでも返す。選手名・所属・選手IDを含む上位一覧はログイン中の運営にだけ返す。
function sendStats(req, res) {
  const stats = db.getStats({ includeRankings: sessionHas(req, "admin", "owner") });
  res.setHeader("Cache-Control", "no-store");
  res.json(stats);
}
app.get("/api/public/stats", sendStats);
// 全試合の平均値 (選手プロフィールの相対比較用 #243)。60秒キャッシュ。
app.get("/api/public/stats/match-averages", (req, res) => {
  try { res.set("Cache-Control", "public, max-age=60").json(db.getGlobalMatchAverages()); }
  catch (e) { res.status(500).json({ error: "averages failed" }); }
});
// 全体統計ダッシュボード用の横断集計 (種目別/カテゴリ別/年度別/ゲーム統計 等)。60秒キャッシュ。
app.get("/api/public/stats/breakdowns", (req, res) => {
  try { res.set("Cache-Control", "public, max-age=60").json(db.getPublicBreakdowns()); }
  catch (e) { res.status(500).json({ error: "breakdowns failed" }); }
});
app.get("/api/public/last-updated", (req, res) => { res.json({ t: db.getLastUpdated() }); });

// ── 試合検索 () ───────────────────────────────
app.all("/api/public/matches", (req, res) => res.status(404).json({ error: "公開横断検索は提供していません" }));
app.all("/api/public/matches/filters", (req, res) => res.status(404).json({ error: "公開横断検索は提供していません" }));
app.all("/api/public/players/:id/opponents", (req, res) => res.status(404).json({ error: "公開選手名簿は提供していません" }));
app.all("/api/public/players/:id/event-stats", (req, res) => res.status(404).json({ error: "公開選手名簿は提供していません" }));
// ── 公開申込 (大会への申込) ─────────────────────────
app.get("/api/public/open-tournaments", (req, res) => {
  res.json(db.getOpenTournaments().map(sanitizeTournamentPublic));
});
// 新方式: 申込フォーム (entry_form.js) からの team-style POST 受け口
// ── スパム対策: Cloudflare Turnstile 検証 + ハニーポット (無償・無人運用) ──
// TURNSTILE_SECRET を設定した瞬間に有効化。未設定なら素通り(他の対策=スクリーニング/レート制限/承認は機能)。
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || "";
async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_SECRET) return { ok: true, skipped: true };     // 未設定=無効化
  if (!token) return { ok: false, error: "captcha-missing" };
  try {
    const body = new URLSearchParams({ secret: TURNSTILE_SECRET, response: String(token) });
    if (ip) body.set("remoteip", ip);
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body,
        signal: AbortSignal.timeout(5000) });   // #32 ハング防止(到達不能時は下のcatchでフェイルオープン)
    const data = await resp.json();
    return { ok: !!data.success, errors: data["error-codes"] };
  } catch (e) {
    // 検証サーバーへ到達できない時は「申込漏れ防止」を最優先しフェイルオープン(通す)。ログのみ。
    console.warn("[turnstile] verify失敗(フェイルオープン):", e && e.message);
    return { ok: true, degraded: true };
  }
}
// ハニーポット: 人間に見えない隠しフィールドに値が入っていればボット。
function isHoneypotTripped(payload) {
  return !!(payload && (payload.hp_url || payload.website || payload.hp_email));
}

// GAS 経由でも、同一サーバー直接でも受けられる (text/plain or application/json)。
// 任意オリジンからの書込みを許すと、第三者サイトが利用者のブラウザを踏み台にして申込を量産できる。
// 外部連携のサーバー間POSTは Origin を持たないため許可し、ブラウザCORSは許可済みオリジンだけに限定する。
app.options("/api/public/tournaments/:id/submit-team-entry", (req, res) => {
  const origin = req.get("Origin");
  if (!origin || !CORS_ALLOW_ORIGINS.has(origin)) return res.sendStatus(403);
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.sendStatus(204);
});
// 新規受付の控えと運営通知を、保存済みの送信予約から配送する。申込の保存結果とは別に扱う。
async function deliverEntryMail(submissionId = null) {
  if (!mailer.isEnabled()) return;
  await Promise.all(db.claimEntryMail(submissionId).map(async job => {
    const rule = db.entryMailDeliveryRule("entry", job.submission_id, job.recipient);
    if (rule && rule !== "queued") return;
    let ok = false;
    let hold = false;
    let skipped = false;
    let sentAt;
    try {
      const data = db.getEntryMailContent(job.submission_id, job.recipient);
      if (!data) skipped = true;
      else {
        const origin = configuredLinkBase()?.origin || "";
        const send = job.recipient === "applicant" ? mailer.sendConfirmationEmail : mailer.sendAdminNotification;
        const result = await send({ ...data, appOrigin: origin,
          deliveryId: "entry:" + job.submission_id + ":" + job.recipient,
          recoveryApproved: rule === "queued",
          adminUrl: origin ? `${origin}/admin#tournament/${encodeURIComponent(data.tournament.id)}` : "" });
        if (result?.deferred) { db.deferEntryMail(job, result.retry_at); return; }
        hold = !!result?.recoveryHold;
        ok = !!result?.ok;
        sentAt = result?.recordedAt;
      }
    } catch (_) { /* SMTPエラーには宛先が含まれ得るためログに残さない。 */ }
    db.finishEntryMail(job, ok, Date.now(), skipped, sentAt, rule === "queued", hold);
  }));
}
async function deliverEntryChangeMail() {
  if (!mailer.isEnabled()) return;
  await Promise.all(db.claimEntryChangeMail().map(async job => {
    let ok=false, retryAt=0;
    try {
      const data=db.getEntryChangeMailContent(job);
      if (data?.formData) {
        for (const recipient of ["applicant", "admin"]) {
          if (job[recipient+"_sent"]) continue;
          const rule = db.entryMailDeliveryRule("change", job.id, recipient);
          if (rule && rule !== "queued") continue;
          let result;
          try {
            result=await mailer.sendEntryChangeNotification({...data, recipient,
              deliveryId:"change:" + job.id + ":" + recipient,
              recoveryApproved: rule === "queued",
              adminUrl:recipient === "admin" ? entryOfficeLink("desk", data.tournament.id) : "",
              appOrigin:configuredLinkBase()?.origin || ""});
            if (result?.ok === true) {
              job[recipient+"_sent"] = db.finishEntryChangeRecipient(job, recipient, Date.now(), result.recordedAt, rule === "queued") ? 1 : 0;
            }
            if (result?.recoveryHold) db.holdEntryChangeMail(job, recipient);
            if (result?.deferred) retryAt=Math.max(retryAt,Number(result.retry_at) || Date.now()+60000);
          } catch (_) { /* 成功済みの宛先は再送せず、失敗した宛先だけを残す。 */ }
          if (rule === "queued" && !result?.deferred && !job[recipient+"_sent"]) {
            db.recordEntryMailRecoveryAttempt("change", job.id, recipient, false);
          }
        }
        ok=!!(job.applicant_sent && job.admin_sent);
      }
    } catch (_) { /* SMTPのエラー本文に含まれる宛先は記録しない。 */ }
    if (!ok && retryAt) db.deferEntryChangeMail(job,retryAt);
    else db.finishEntryChangeMail(job,ok);
  }));
}
let entryChangeMailRunning=false;
function scheduleEntryChangeMail() {
  if (entryChangeMailRunning) return;
  entryChangeMailRunning=true;
  setImmediate(() => {
    deliverEntryChangeMail().catch(()=>console.error("[entry mail] 修正通知の送信処理を完了できませんでした"))
      .finally(()=>{entryChangeMailRunning=false;});
  });
}
let entryMailRunning = false;
// ── Google スプレッドシートへの控え(未設定なら何もしない) ──
// アプリのDBが正本で、ここは控え。失敗しても申込の受付・修正は止めず、応答も待たせない
// (切り離して送り、結果は sheet_backup_log に残す。件数は管理画面に出る)。
const sheetBackup = require("./lib/sheets-backup").create();
db.configureEntryDelivery({ sheet_enabled: sheetBackup.enabled });
let sheetBackupRunning=false, sheetBackupTimer=null, sheetBackupNextAt=0;
async function deliverSheetBackups(tournamentId=null, limit=4) {
  if (!sheetBackup.enabled || sheetBackupRunning) return {sent:0,succeeded:0,failed:0,busy:sheetBackupRunning};
  sheetBackupRunning=true;
  const summary={sent:0,succeeded:0,failed:0};
  try {
    for (let i=0;i<Math.min(4,Math.max(1,limit));i++) {
      // 一件ずつ確保し、先の通信待ちで後続のlease期限を使い切らない。
      const job=db.claimSheetBackups(tournamentId,Date.now(),1)[0];
      if (!job) break;
      let result;
      try { result=await sheetBackup.append(job.rows,{deliveryId:job.delivery_id}); }
      catch (_) { result={ok:false,error:"スプレッドシートへの接続を完了できませんでした",code:"network",retryable:true}; }
      db.finishSheetBackup(job,result);
      summary.sent++; summary[result?.ok ? "succeeded" : "failed"]++;
    }
    return summary;
  } finally { sheetBackupRunning=false; }
}
function scheduleSheetBackups() {
  if (!sheetBackup.enabled || sheetBackupRunning || sheetBackupTimer) return;
  const delay=Math.max(0,sheetBackupNextAt-Date.now());
  sheetBackupTimer=setTimeout(()=>{
    sheetBackupTimer=null;
    // 1分16件の控えを上限にし、同一GoogleアカウントのAPI枠を受付集中で使い切らない。
    sheetBackupNextAt=Date.now()+15000;
    deliverSheetBackups().catch(()=>console.error("[sheet-backup] 控えの送信処理を完了できませんでした"));
  },delay);
  sheetBackupTimer.unref();
}
function backupSubmission(submissionId) {
  // 送信待ちは保存transactionで確定済み。ここは配送の起動だけを行う。
  if (submissionId) scheduleSheetBackups();
}
function backupFromChange(rec) {
  if (!rec?.submission_id) return;
  if (rec.group && mailer.isEnabled()) scheduleEntryChangeMail();
  backupSubmission(rec.submission_id, "修正");
}

function scheduleEntryMail(submissionId = null) {
  if (entryMailRunning) return;
  entryMailRunning = true;
  // 日本語PDFの組版より先に受付の応答を返す。配送待ちはDBに保存済み。
  setImmediate(() => {
    deliverEntryMail(submissionId)
      .catch(() => console.error("[entry mail] 送信処理を完了できませんでした"))
      .finally(() => { entryMailRunning = false; });
  });
}

const ENTRY_DUPLICATE_CONFIRMATION_KEY = crypto.randomBytes(32);
function signEntryDuplicateConfirmation(opId, digest, review, expires = Date.now() + 15 * 60 * 1000) {
  const mac = crypto.createHmac("sha256", ENTRY_DUPLICATE_CONFIRMATION_KEY)
    .update(JSON.stringify([opId, digest, review, expires])).digest("hex");
  return expires + "." + mac;
}
function verifyEntryDuplicateConfirmation(token, opId, digest, review) {
  if (typeof token !== "string" || !/^\d{13}\.[\da-f]{64}$/.test(token)) return false;
  const expires = Number(token.slice(0, 13));
  return expires >= Date.now() && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(signEntryDuplicateConfirmation(opId, digest, review, expires)));
}

app.post("/api/public/tournaments/:id/submit-team-entry",
  (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const origin = req.get("Origin");
    if (origin) {
      if (origin !== appOriginOf(req) && !CORS_ALLOW_ORIGINS.has(origin)) {
        return res.status(403).json({ error: "許可されていない送信元です" });
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Expose-Headers", "Retry-After");
      res.setHeader("Vary", "Origin");
    }
    next();
  },
  (req, res, next) => entryLimits.ipGuard(req, res, next),
  (req, res, next) => express.text({ limit: "1mb", type: ["text/plain", "application/json"] })(req, res, error => {
    if (error?.type === "entity.too.large") return res.status(413).json({ error: "申込データが大きすぎます。入力は残っています。件数や自由記入の長さを確認してください。" });
    next(error);
  }),
  (req, res, next) => {
    let payload = req.body;
    if (typeof payload === "string") {
      try { payload = JSON.parse(payload); }
      catch { return res.status(400).json({ error: "申込データの形式が正しくありません" }); }
    }
    if (!payload || typeof payload !== "object") {
      return res.status(400).json({ error: "ペイロードが空です" });
    }
    req.body = payload;
    return (req.query.review === "receipt" ? entryLimits.receipt
      : req.query.review === "duplicates" ? entryLimits.review : entryLimits.submit)(req, res, next);
  },
  async (req, res) => {
    const payload = req.body;
    const reviewOnly = req.query.review === "duplicates";
    res.setHeader("Cache-Control", "no-store");
    try {
      // 受付済みの再送はDBで判定し、平文の申込番号を応答キャッシュに残さない。
      const requestId = req.get("X-Op-Id") || payload.op_id;
      const opId = db.publicEntryOperationId(req.params.id, requestId);
      const receiptKey = payload.receipt_key;
      const receiptDigest = db.entryReceiptDigest(payload);
      const lookupReceipt = () => db.getPublicEntryReceipt(req.params.id, opId, receiptKey, receiptDigest);
      const sendReceipt = receipt => res.status(receipt.error ? receipt.status : req.query.review === "receipt" ? 200 : 201)
        .json(receipt.error ? { error: receipt.error } : receipt);
      if (receiptKey !== undefined || req.query.review === "receipt") {
        if (!requestId || !/^[a-f0-9]{64}$/.test(String(receiptKey || ""))) {
          return res.status(400).json({ error: "受付結果の確認情報が正しくありません。" });
        }
        const receipt = lookupReceipt();
        if (receipt) return sendReceipt(receipt);
        if (req.query.review === "receipt") return res.json({ receipt_state: "not_found" });
      }
      // 受付結果の確認は本人用キーで検証済みなので、使用済みの認証を再消費しない。
      if (isHoneypotTripped(payload)) return res.status(400).json({ error: "自動入力された項目を確認してください。申込はまだ受け付けていません。" });
      if (!reviewOnly) {
        const ts = await verifyTurnstile(payload.cf_turnstile_token, clientIp(req));
        if (receiptKey) {
          // 認証の待ち時間中に、同じ内容を先に保存したリクエストがある場合は受付番号を返す。
          const receipt = lookupReceipt();
          if (receipt) return sendReceipt(receipt);
        }
        if (!ts.ok) return res.status(403).json({ error: "認証に失敗しました。認証をやり直してから送信してください。", captcha: true });
      }
      const { duplicate_confirmation: confirmation, cf_turnstile_token: _captcha, submitted_at: _time, receipt_key: _receiptKey, ...reviewBody } = payload;
      const reviewDigest = crypto.createHash("sha256").update(JSON.stringify(reviewBody)).digest("hex");
      // enforce:true = 公開フォーム経路は field_config の必須項目をサーバ側で強制(クライアント不信)。
      if (!mailer.validRecipient(payload.contact_email)) {
        return res.status(400).json({ error: "連絡先メールアドレスを正しく入力してください。" });
      }
      const r = db.createTeamEntry(req.params.id, { ...payload, source: "form" }, opId,
        { enforce: true, explicit_additions: true, queue_mail: true, reject_registered: true, reject_same_applicant: true,
          review_only: reviewOnly,
          receipt: receiptKey && !reviewOnly ? { key: receiptKey, digest: receiptDigest } : null,
          confirm_duplicates: review => !!requestId && verifyEntryDuplicateConfirmation(confirmation, opId, reviewDigest, review) });

      // Platformで成立していない受付はシートへ送らない。
      if (r.error) {
        const review = r.duplicate_review;
        return res.status(400).json({ error: r.error, code: review ? "duplicate_entry" : undefined,
          duplicate_review: review,
          duplicate_confirmation: review && requestId ? signEntryDuplicateConfirmation(opId, reviewDigest, review) : undefined });
      }
      if (reviewOnly) {
        return res.json({ review_ok: true });
      }
      const created = r.entrant_ids && r.entrant_ids.length > 0;
      if (created) { scheduleEntryMail(r.submission_id); backupSubmission(r.submission_id, "新規"); }

      const { contact: _contact, ...base } = r;
      if (receiptKey && created) {
        const receipt = lookupReceipt();
        if (!receipt || receipt.error) return res.status(503).json({ error: "保存後の受付結果を確認できませんでした。受付結果を確認してください。" });
        return res.status(201).json({ ...base, ...receipt, recovered: false, mail: { queued: true } });
      }
      res.status(201).json({ ...base, mail: created ? { queued: true } : null });
    } catch (e) {
      recordError(e, req, res, 500);
      res.status(500).json({ error: "申込処理に失敗しました。受付状況を確認してください" });
    }
  }
);

// ── 申込者本人の閲覧・変更 ─────────────────────────────────────────
// 申込番号は /api/auth/applicant/session でHttpOnly Cookieへ一度だけ交換する。
// URLに能力トークンを置かないため、履歴・プロキシログ・共有リンクからの漏えいを防ぐ。
app.get("/api/applicant/me", requireSession(["applicant"]), (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  const r = db.getSubmissionById(req.auth.principal_id);
  if (r.error) return res.status(404).json(r);
  res.json({ ...r, submission_id: req.auth.principal_id });
});

app.post("/api/applicant/entrants/:id/replace", requireSession(["applicant"]), async (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const b = req.body || {};
  const r = db.applicantReplaceEntrantBySubmission(req.auth.principal_id, String(req.params.id || ""), {
    slot: b.slot, name: b.name, furigana: b.furigana, team: b.team, player_id: b.player_id,
    grade: b.grade, birth_date: b.birth_date, answers: b.answers, reason: b.reason,
    notifyOffice: mailer.isEnabled() ? "enabled" : "disabled",
  });
  if (r.error) return res.status(400).json({ error: r.error });
  if (r.group && mailer.isEnabled()) scheduleEntryChangeMail();
  backupSubmission(req.auth.principal_id, "修正");
  res.json({ ...db.getSubmissionById(req.auth.principal_id), submission_id: req.auth.principal_id });
});

app.post("/api/applicant/entrants/:id/cancel", requireSession(["applicant"]), async (req, res) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  const reason = String((req.body || {}).reason || "");
  const r = db.applicantCancelEntrantBySubmission(req.auth.principal_id, String(req.params.id || ""), reason,
    { notifyOffice: mailer.isEnabled() ? "enabled" : "disabled" });
  if (r.error) return res.status(400).json({ error: r.error });
  if (r.group && mailer.isEnabled()) scheduleEntryChangeMail();
  backupSubmission(req.auth.principal_id, "取消");
  res.json({ ...db.getSubmissionById(req.auth.principal_id), submission_id: req.auth.principal_id });
});

// ── 申込後の修正(申込者・本部共通) ─────────────────────────────
// 申込者の修正画面用。連絡先は伏せ字で返し、生年月日は返さない(申込番号が漏れた場合の被害を抑える)。
app.get("/api/applicant/edit-view", requireSession(["applicant"]), (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  const r = db.getSubmissionEditView(req.auth.principal_id, { admin: false });
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

function respondToSubmissionEdit(req, res, submissionId, actor, lookupOnly = false) {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  const b = req.body || {};
  // 別タブで別の申込番号を開くと本人用のCookieが切り替わる。元の画面から別の申込を変更させない。
  if (b.request_id !== undefined && b.submission_id !== submissionId) {
    return res.status(409).json({ edit_state: "rejected", request_id: b.request_id,
      error: "開いている申込が切り替わりました。元の申込番号を入力し直してから修正してください。" });
  }
  const r = db.editSubmission(submissionId,
    { contact: b.contact, options: b.options, entries: b.entries, add: b.add, reason: b.reason },
    { actor, requestId: b.request_id, revision: b.revision, lookupOnly,
      notifyOffice: mailer.isEnabled() ? "enabled" : "disabled" });
  if (r.error) return res.status(r.status || 400).json({ edit_state: "rejected", request_id: b.request_id, error: r.error });
  if (r.not_found) return res.json({ edit_state: "not_found", request_id: b.request_id });
  const notification = r.group ? db.entryChangeMailStatus(r.submission_id, r.group) : null;
  if (!r.unchanged && !r.recovered) {
    if (notification?.state === "pending") scheduleEntryChangeMail();
    backupSubmission(r.submission_id, "修正");
  }
  const admin = actor === "admin";
  res.json({ ok: true, unchanged: !!r.unchanged, changes: r.changes || [],
    edit_state: r.unchanged ? "unchanged" : "saved", request_id: b.request_id, recovered: !!r.recovered, notification,
    ...(admin ? {} : { submission: { ...db.getSubmissionById(submissionId), submission_id: submissionId } }),
    view: db.getSubmissionEditView(submissionId, { admin }) });
}

app.post("/api/applicant/submission", requireSession(["applicant"]), (req, res) => {
  respondToSubmissionEdit(req, res, req.auth.principal_id, "applicant");
});
app.post("/api/applicant/submission/receipt", requireSession(["applicant"]), (req, res) => {
  respondToSubmissionEdit(req, res, req.auth.principal_id, "applicant", true);
});
app.get("/api/applicant/submission/notification/:id",requireSession(["applicant"]),(req,res)=>{
  res.set({"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow"});
  const result=db.entryChangeMailStatus(req.auth.principal_id,req.params.id);
  res.status(result ? 200 : 404).json(result || {error:"通知が見つかりません"});
});

// 本部による修正
app.get("/api/submissions/:sid/edit-view", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const r = db.getSubmissionEditView(req.params.sid, { admin: true });
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

app.put("/api/submissions/:sid", requireAdmin, (req, res) => {
  respondToSubmissionEdit(req, res, req.params.sid, "admin");
});
app.post("/api/submissions/:sid/receipt", requireAdmin, (req, res) => {
  respondToSubmissionEdit(req, res, req.params.sid, "admin", true);
});

// 取消は運営担当でも扱えるが、台帳からの削除・復元はオーナーに限る。
function _opCode(req) { try { return ownerAuditCode(req) || String((req.auth && req.auth.principal_id) || "").slice(0, 40); } catch (_) { return ""; } }
app.post("/api/submissions/:sid/delete", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  const reason = String((req.body && req.body.reason) || "").trim();
  if (!reason) return res.status(400).json({ error: "削除する理由を書いてください。" });
  const r = db.deleteSubmission(req.params.sid, { reason, operator: _opCode(req) });
  if (r.error) return res.status(r.error.includes("見つかりません") ? 404 : 409).json(r);
  res.json(r);
});
app.get("/api/tournaments/:id/deleted-submissions", requireLedgerOwner, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ items: db.listDeletedSubmissions(req.params.id) });
});
app.post("/api/deleted-submissions/:bid/restore", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  const r = db.restoreDeletedSubmission(req.params.bid);
  if (r.error) return res.status(409).json(r);
  res.json(r);
});

app.post("/api/submissions/:sid/mail-resend", requireAdmin, (req, res) => {
  const recipient = req.body?.recipient;
  if (!["applicant","admin","change"].includes(recipient)) return res.status(400).json({ error: "再送先を確認してください。" });
  if (!mailer.isEnabled()) return res.status(503).json({ error: "メール送信が設定されていません。" });
  const changed = recipient==="change"
    ? db.retryEntryChangeMail(req.params.sid,String(req.body?.notice_id || ""))
    : db.retryEntryMail(req.params.sid,recipient);
  if (!changed) return res.status(409).json({ error: "再送できるメールがありません。" });
  if (recipient==="change") scheduleEntryChangeMail();
  else scheduleEntryMail(req.params.sid);
  res.status(202).json({ ok: true });
});

app.post("/api/owner/entry-mail-recovery/:sid", requireArchiveOwner, requireCriticalOwner, (req, res) => {
  const input = req.body || {};
  const operator = ownerAuditCode(req);
  if (!operator) return res.status(400).json({ error: "担当コードを指定してください。" });
  if (input.decision === "resend" && !mailer.isEnabled())
    return res.status(503).json({ error: "メール送信が設定されていません。" });
  let result;
  try { result = db.reviewRestoredEntryMail(req.params.sid, input, operator); }
  catch (_) { return res.status(503).json({ error: "送信記録を照合できませんでした。保留のままです。" }); }
  if (result.error) return res.status(result.status).json({ error: result.error });
  if (result.queued) {
    if (input.kind === "change") scheduleEntryChangeMail();
    else scheduleEntryMail(req.params.sid);
  }
  res.status(result.queued ? 202 : 200).json(result);
});

// 申込の一覧(件数・修正・シート反映・別団体との重複)。金銭の収受は扱わない。
app.get("/api/tournaments/:id/submissions", requireAdmin, (req, res) => {
  const r = db.getSubmissionList(req.params.id);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

// 受付台帳(申込集計モードの受付画面)。電話・メールは返さない
app.get("/api/entry-desk/tournaments", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(db.getEntryDeskList(req.query.view === "home", typeof req.query.tid === "string" ? req.query.tid : ""));
});
// 団体名を含む横断リストは運営専用。確認後は再取得し、クライアントの件数を信用しない。
app.get("/api/entry-desk/reviews", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(db.getReceptionReviews(typeof req.query.tid === "string" ? req.query.tid : ""));
});
app.post("/api/tournaments/:id/desk/pair-review", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const result = db.reviewEntryPair(req.params.id, req.body || {});
  res.status(result.status || 200).json(result);
});
app.get("/api/tournaments/:id/desk", requireAdmin, (req, res) => {
  const submissionId = typeof req.query.submission_id === "string" ? req.query.submission_id : "";
  const r = db.getEntryDesk(req.params.id, { summary: !submissionId && req.query.view === "summary", submissionId });
  res.setHeader("Cache-Control", "no-store");
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

app.post("/api/tournaments/:id/desk/name-review", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const result = db.resolveEntryNameDifference(req.params.id, req.body || {}, {
    notifyOffice: mailer.isEnabled() ? "enabled" : "disabled",
  });
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  if (!result.unchanged) {
    if (db.entryChangeMailStatus(result.submission_id, result.group)?.state === "pending") scheduleEntryChangeMail();
    backupSubmission(result.submission_id, "修正");
  }
  res.json({ ok: true });
});

app.get("/api/tournaments/:id/desk/manual", requireAdmin, (req, res) => {
  const view = db.getManualSubmissionView(req.params.id);
  res.setHeader("Cache-Control", "no-store");
  res.status(view.error ? 404 : 200).json(view);
});

app.post("/api/tournaments/:id/desk/manual", requireAdmin, (req, res) => {
  const body = req.body || {};
  const opId = String(body.request_id || "");
  if (!/^[a-z0-9-]{16,64}$/i.test(opId)) return res.status(400).json({ error: "登録操作を識別できません。画面を開き直してください。" });
  const r = db.createManualSubmission(req.params.id, body, opId);
  if (r.error) return res.status(400).json({ error: r.error });
  if (!r.submission_id) return res.status(409).json({ error: r.already_registered ? "すでに登録済みの出場です" : "登録できる出場がありません" });
  if (!r.replayed) backupSubmission(r.submission_id, "本部登録");
  res.status(r.replayed ? 200 : 201).json({ ok: true, submission_id: r.submission_id, replayed: !!r.replayed });
});

// スプレッドシートへの控えの状況と、失敗分の再送(設定が無ければ enabled=false を返すだけ)。
app.get("/api/tournaments/:id/sheet-backup", requireAdmin, (req, res) => {
  if (!db.getTournament(req.params.id)) return res.status(404).json({ error: "大会が見つかりません" });
  res.setHeader("Cache-Control", "no-store");
  res.json({ enabled: sheetBackup.enabled, tab: sheetBackup.enabled ? sheetBackup.tab : "", ...db.getBackupState(req.params.id) });
});
app.post("/api/tournaments/:id/sheet-backup/resend", requireAdmin, (req, res) => {
  if (!db.getTournament(req.params.id)) return res.status(404).json({ error: "大会が見つかりません" });
  if (!sheetBackup.enabled) return res.status(400).json({ error: "スプレッドシートの控えは設定されていません" });
  const recovered=db.queueMissingBackups(req.params.id);
  const queued=db.retrySheetBackups(req.params.id,30);
  scheduleSheetBackups();
  res.status(202).json({ok:true,queued:true,queued_count:queued,recovered,...db.getBackupState(req.params.id)});
});

// 本部の一括登録(締切後も可): Excelテンプレの書き出しと、記入済みファイルの読み取り(登録はしない)。
// 読み取り結果は画面で確認させ、登録は上の desk/manual(同じ受付規則・冪等)で行う=書き込み経路を増やさない。
app.get("/api/tournaments/:id/desk/manual-template.xlsx", requireAdmin, (req, res) => {
  const t = db.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: "大会が見つかりません" });
  try {
    const buf = entryTemplate.buildEntryTemplate({ tournament: t, admin: true,
      events: entryTemplate.adminTemplateEvents(_resolveEvents(t)),
      fieldConfig: entryTemplate.adminTemplateConfig(db.resolveFieldConfig(t)) });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("本部登録テンプレート", t, "xlsx"), "desk-template.xlsx"));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch (e) {
    console.error("[desk-template] 作成に失敗:", e && e.message);
    res.status(500).json({ error: "テンプレートを作成できませんでした" });
  }
});
app.post("/api/tournaments/:id/desk/manual-template/read", requireAdmin,
  express.text({ limit: "2mb", type: ["text/plain", "application/json"] }), (req, res) => {
    const t = db.getTournament(req.params.id);
    if (!t) return res.status(404).json({ error: "大会が見つかりません" });
    let body = req.body;
    try { if (typeof body === "string") body = JSON.parse(body); } catch (_) { body = null; }
    const b64 = body && typeof body.file === "string" ? body.file.replace(/^data:[^,]*,/, "") : "";
    const buf = Buffer.from(b64, "base64");
    if (!buf.length || buf.length > 1024 * 1024) return res.status(400).json({ error: "ファイルが空か、大きすぎます(1MBまで)" });
    const sig = buf.slice(0, 4).toString("hex");
    if (sig !== "504b0304" && sig !== "d0cf11e0") return res.status(400).json({ error: "Excelファイル(.xlsx)を選んでください" });
    try {
      const events = entryTemplate.adminTemplateEvents(_resolveEvents(t));
      const out = entryTemplate.readEntryTemplate(buf, { events, admin: true,
        fieldConfig: entryTemplate.adminTemplateConfig(db.resolveFieldConfig(t)) });
      if (out.error) return res.status(400).json({ error: out.error });
      const patch = entryTemplate.toManualPatch(out, events);
      res.setHeader("Cache-Control", "no-store");
      res.json({ ...patch, warnings: out.warnings || [],
        summary: (out.events || []).map(e => ({ event: e.name, count: e.rows.length })) });
    } catch (e) {
      console.error("[desk-template] 読み取りに失敗:", e && e.message);
      res.status(400).json({ error: "Excelファイルを読み取れませんでした" });
    }
  });

// 変更履歴(管理画面の申込管理で表示)
app.get("/api/tournaments/:id/entry-changes", requireAdmin, (req, res) => {
  res.json({ items: db.listEntryChanges(req.params.id, req.query.limit) });
});

// 申込設定のコピー元候補(去年の同じ大会などを選ぶ)
app.get("/api/tournaments/:id/entry-settings/sources", requireAdmin, (req, res) => {
  res.json({ items: db.listEntrySettingSources(req.params.id, req.query.limit) });
});
// 申込設定を他の大会からコピー(締切日・受付フラグ・申込データは引き継がない)
app.post("/api/tournaments/:id/entry-settings/copy", requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!b.from) return res.status(400).json({ error: "コピー元の大会(from)が必要です" });
  const r = db.copyEntrySettings(req.params.id, String(b.from), { with_events: !!b.with_events });
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// SMTP 設定状態を返す + テスト送信エンドポイント (admin専用)
// 送信サーバー名・アカウント・宛先などの値は画面へ出さない(運営の端末に内部情報を残さないため)。
// 返すのは「使えるか」と「通知先が決まっているか」だけ。値の確認・変更はサーバー側で行う。
app.get("/api/mail/status", requireOwner, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ enabled: mailer.isEnabled(), notify_configured: !!(mailer.config && mailer.config.ADMIN_EMAIL) });
});
app.post("/api/mail/test", requireOwner, async (req, res) => {
  const to = req.body?.to || mailer.config.ADMIN_EMAIL;
  if (!to) return res.status(400).json({ error: "送信先メールアドレスが指定されていません" });
  try {
    const info = await mailer.sendTestEmail(to);
    res.json({ ok: true, message_id: info.messageId, to });
  } catch (e) {
    res.status(500).json({ error: "送信失敗: " + e.message });
  }
});
// 個人情報を含む書き出しの記録。氏名などは残さず、日時・種類・担当コードだけをオーナーの監査ログへ。
// 担当コード: 管理キーは入力された操作担当コード、メールのアカウントは内部IDの先頭8文字(acct-xxxxxxxx)
const EXPORT_LOG_KINDS = { players_csv: "書き出し:選手CSV", matches_csv: "書き出し:試合CSV", entrants_csv: "書き出し:出場者CSV" };
app.post("/api/admin/export-log", requireAdmin, (req, res) => {
  const kind = req.body?.kind;
  if (typeof kind !== "string" || !Object.hasOwn(EXPORT_LOG_KINDS, kind)) return res.status(400).json({ error: "書き出しの種類が正しくありません" });
  const action = EXPORT_LOG_KINDS[kind];
  const id = String((req.auth && req.auth.principal_id) || "");
  const code = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? "acct-" + id.slice(0, 8) : id;
  db.logOwnerAction({ action, operator: code });
  res.json({ ok: true });
});
app.all("/api/public/search", (req, res) => res.status(404).json({ error: "公開選手検索は提供していません" }));

app.get("/api/admin/record-history/:kind/:id", requireAdmin, (req, res) => {
  const history = db.getRecordHistory(req.params.kind, req.params.id);
  if (!history) return res.sendStatus(404);
  const labels = { admin_key:"一般・管理キー",owner_key:"オーナーキー",applicant:"申込者",coach:"監督",referee:"審判" };
  const people = new Map();
  const row = entry => {
    if (!entry) return null;
    const { actor_role, actor_id, ...event } = entry;
    if (actor_role.endsWith("_account")) {
      if (!people.has(actor_id)) people.set(actor_id, db.operatorAccounts.profile(actor_id)?.name || accountAuditCode(actor_id));
      return { ...event, actor: people.get(actor_id), role: actor_role === "owner_account" ? "オーナー" : "一般" };
    }
    return { ...event, actor: actor_id || labels[actor_role] || "記録なし", role: actor_id ? labels[actor_role] || "" : "" };
  };
  res.json({ recorded: row(history.recorded), edited: row(history.edited), rows: history.rows.map(row) });
});

// ═══ 管理API（選手CRUD） ══════════════════════════════
// GET も requireAdmin(note=内部メモ・rating 等の生データを返すため。利用元は admin UI のみ。
// 公開閲覧は /api/public/players 系=サニタイズ済み を使う)。
app.get("/api/players", requireAdmin, (req, res) => {
  const { search, gender, category, team, sort } = req.query;
  res.json(db.getPlayers({ search, gender, category, team, sort, showTournamentTeam: true }));
});
app.get("/api/players/teams-without-branch", requireAdmin, (req, res) => {
  res.json(db.teamsMissingBranches());
});
// ═══ JTTA Park登録の紐づけ(管理画面のみ。公開側へは一切出さない) ═══
// 確認者は、メールのアカウントなら運営が設定した表示名、無ければ担当コード。
function jttaVerifier(req) {
  const s = sessionOf(req);
  if (s && s.kind === "account") {
    const name = db.operatorAccounts.profile(s.principal_id)?.name;
    return String(name || accountAuditCode(s.principal_id) || "運営").slice(0, 40);
  }
  return validOperatorCode(req.auth && req.auth.principal_id !== "server-key" ? req.auth.principal_id : "") || "運営";
}
app.get("/api/players/jtta-summary", requireAdmin, (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  res.json(db.playerJtta.summary());
});
app.get("/api/players/:id/jtta", requireAdmin, (req, res) => {
  const id = db.resolvePlayerId ? db.resolvePlayerId(req.params.id) : req.params.id;
  if (!db.getPlayerRecord(id)) return res.status(404).json({ error: "選手が見つかりません" });
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  res.json({ jtta: db.playerJtta.get(id) });
});
app.put("/api/players/:id/jtta", requireAdmin, (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const r = db.playerJtta.set(req.params.id, {
    jtta_id: body.jtta_id, verified: body.verified,
  }, jttaVerifier(req));
  if (r.error) return res.status(r.status || 400).json({ error: r.error });
  res.json({ ok: true, jtta: r.jtta, warnings: r.warnings, changed: r.changed });
});
// 一括紐づけ: 氏名+ふりがな+JTTA IDの表。プレビュー(dry_run)→適用。氏名とふりがなの両方が一致した選手だけを対象にする。
app.post("/api/players/jtta/import", requireOwner, requireBulkChange, backupBeforeBulk, (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  if (!Array.isArray(body.rows) || !body.rows.length) return res.status(400).json({ error: "取り込む表が空です" });
  if (body.rows.length > 5000) return res.status(400).json({ error: "一度に取り込めるのは5,000行までです" });
  if (body.dry_run) {
    const rows = db.playerJtta.previewRows(body.rows);
    const count = status => rows.filter(r => r.status === status).length;
    return res.json({ ok: true, dry_run: true, rows,
      counts: { match: count("match"), multiple: count("multiple"), none: count("none"), invalid: count("invalid") } });
  }
  const choices = body.choices && typeof body.choices === "object" ? body.choices : {};
  const result = db.playerJtta.importApply(body.rows, { choices, markVerified: body.mark_verified === true, actor: jttaVerifier(req) });
  db.logOwnerAction({ action: "JTTA一括紐づけ", operator: ownerAuditCode(req) });
  res.json(withBackup(req, { ok: true, ...result }));
});
app.get("/api/players/:id", requireAdmin, (req, res) => {
  const player = db.getPlayer(req.params.id, { includeAppearanceBreakdown: true });
  if (!player) return res.status(404).json({ error: "選手が見つかりません" });
  res.json(player);
});
app.post("/api/players/:id/issue-number", requireAdmin, (req, res) => {
  res.set("Cache-Control", "no-store");
  const result = db.issuePlayerNumber(req.params.id);
  if (result.error) return res.status(result.code === "not_found" ? 404 : 409).json(result);
  if (result.issued) {
    publicPlayers._reset();
    auditOwner(req, "選手ID発行");
  }
  res.json(result);
});
// 選手本人ポータル用の確認コードは管理者だけが発行/再発行できる。
// 平文はこのレスポンスで一度だけ返し、DBにはハッシュのみを残す。
app.post("/api/players/:id/access-code", requireAdmin, (req, res) => {
  const r = db.issuePlayerAccessCode(req.params.id, (req.body || {}).ttl_seconds);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});
// ─── 登録団体マスタ(取込で団体を選手にしない正本リスト) ───────────────
app.get("/api/registered-teams", requireAdmin, (req, res) => {
  res.json(db.listRegisteredTeams());
});
app.post("/api/registered-teams", requireAdmin, (req, res) => {
  const r = db.addRegisteredTeam(req.body && req.body.name);
  if (r && r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
app.delete("/api/registered-teams/:id", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  res.json(db.deleteRegisteredTeam(req.params.id));
});
// ─── 楽観ロック(同時編集の衝突検知) ──────────────────────────────
// 保存時に「他の端末が先に編集したか」を判定し、競合なら 409 を返して後勝ち(変更の黙殺)を防ぐ。
// 既定=内容ベース: クライアントが base_fields(編集対象フィールドの“編集開始時の値”)を送り、現在値と突き合わせる。
//   → Elo レーティング等の機械的更新(updated_at だけ動く)を競合と誤検知しない(これが重要)。
// base_fields が無い時のみ版ベース(base_updated_at)へフォールバック(機械churnの無い記録向け・後方互換)。
// いずれも未指定なら従来どおり通す。
function occStale(current, body) {
  if (!current || !body) return false;
  if (body.base_fields && typeof body.base_fields === "object") {
    for (const k of Object.keys(body.base_fields)) {
      if (String(current[k] == null ? "" : current[k]) !== String(body.base_fields[k] == null ? "" : body.base_fields[k])) return true;
    }
    return false;
  }
  const base = body.base_updated_at != null ? body.base_updated_at : body.expected_updated_at;
  if (base == null || base === "") return false;
  return String(current.updated_at == null ? "" : current.updated_at) !== String(base);
}
function stripOcc(body) { if (body) { delete body.base_fields; delete body.base_updated_at; delete body.expected_updated_at; } return body; }
function sendConflict(res, current) {
  return res.status(409).json({
    conflict: true,
    error: "他の端末で先に更新されました。画面を一度閉じて最新を確認してから、もう一度お試しください。",
    current,
  });
}
// ─── 組合せ(ブラケット)の楽観ロック ──────────────────────────────
// 抽選/生成/手修正(swap/set-slot)/取込 の同時作業対策。クライアントが base_rev(操作開始時の
// ブラケット版)を送り、現在の版(db.bracketRev)と食い違えば「他の端末が抽選/組合せを変更済み」= 409。
// base_rev 未指定は従来どおり通す(後方互換)。各書込の応答に最新 bracket_rev を返し、続けて操作する
// 端末がローカルの版を更新できるようにする。
function bracketRevStale(tid, event, body) {
  const base = body && body.base_rev;
  if (base == null || base === "") return false;
  return String(db.bracketRev(tid, event)) !== String(base);
}
function sendBracketConflict(res, tid, event) {
  return res.status(409).json({
    conflict: true,
    error: "組合せ(抽選)が他の端末で変更されています。最新を読み込んでから操作してください。",
    bracket_rev: db.bracketRev(tid, event),
  });
}

app.post("/api/players", requireAdmin, (req, res) => {
  try {
    res.status(201).json(db.createPlayer(req.body));
  } catch (e) {
    if (e.code === "INVALID_NAME") {
      return res.status(400).json({ error: e.message, invalid_name: e.invalidName });
    }
    res.status(500).json({ error: e.message });
  }
});
app.put("/api/players/:id", requireAdmin, (req, res) => {
  if (req.query.view === "ledger") {
    res.set("Cache-Control", "no-store");
    const cur = db.getPlayerRecord(req.params.id);
    if (!cur || cur.id !== req.params.id) return res.status(404).json({ error: "選手一覧を更新してください" });
    if (occStale(cur, req.body)) return res.status(409).json({ error: "選手情報が更新されました。一覧を再読み込みしてください" });
    const r = db.savePlayerLedger(cur.id, req.body || {}, jttaVerifier(req));
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    return res.json(r);
  }
  const cur = db.getPlayer(req.params.id);
  if (!cur) return res.status(404).json({ error: "選手が見つかりません" });
  if (occStale(cur, req.body)) return sendConflict(res, cur);
  const player = db.updatePlayer(req.params.id, stripOcc(req.body));
  if (!player) return res.status(404).json({ error: "選手が見つかりません" });
  res.json(player);
});
// 既存DBから「チーム名と判定される」選手レコードを削除 (admin 専用)
// 一括処理の実行前に自動バックアップを取る(プレビュー=dry_run のときは取らない)。
// 取れなかったら実行しない。取れたら応答に backup(名前)を付け、画面で「戻し方」を案内する。
async function backupBeforeBulk(req, res, next) {
  if (!req.criticalAction && req.body && req.body.dry_run) return next();
  try { const snap = await db.createSnapshot("manual"); req.bulkBackup = snap && snap.name; }
  catch (e) { return res.status(500).json({ error: "実行前のバックアップに失敗したため、中止しました。" }); }
  if (stillAuthorized(req, res)) next();
}
const withBackup = (req, r) => (req.bulkBackup ? { ...r, backup: req.bulkBackup } : r);
app.post("/api/players/cleanup-invalid", requireOwner, requireBulkChange, backupBeforeBulk, (req, res) => {
  const dry = !!(req.body && req.body.dry_run);
  if (!dry) auditOwner(req, "players_cleanup_invalid", "");
  res.json(withBackup(req, db.cleanupInvalidPlayers({ dry_run: dry })));
});
// 所属(校名)から小/中/高/大カテゴリを一括自動振り分け (#247)
app.post("/api/players/normalize-categories", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  res.json(withBackup(req, db.normalizePlayerCategories({ dry_run: !!(req.body && req.body.dry_run) })));
});
// 支部名の一括整形(取込と同じ normalizeShibuName ルール)。dry_run でプレビュー。
app.post("/api/players/normalize-branches", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  res.json(withBackup(req, db.normalizePlayerBranches({ dry_run: !!(req.body && req.body.dry_run) })));
});
// この大会の出場者の支部を1つにそろえる(オーナー限定)。dry_run でプレビュー、適用の直前に自動バックアップ。
// overwrite=false は空欄の人だけ、true は別の支部の人も書き換える。所属(学校名)は変えない。
app.post("/api/tournaments/:id/players-branch", requireOwner, requireBulkChange, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const dry = !!b.dry_run;
  const r = db.setTournamentPlayersBranch(req.params.id, b.branch, { dry_run: dry, overwrite: !!b.overwrite });
  if (r.error) return res.status(r.error.includes("見つかりません") ? 404 : 400).json(r);
  if (!dry) auditOwner(req, "tournament_players_branch", `${req.params.id}→${String(b.branch || "").slice(0, 20)} ${r.updated}件${b.overwrite ? "(上書きあり)" : ""}`);
  res.json(withBackup(req, r));
});
// 空欄の支部を入力済みの選手(所属→支部の多数決)から推測補完。dry_run でプレビュー。
app.post("/api/players/infer-branches", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  res.json(db.inferPlayerBranches({ dry_run: !!(req.body && req.body.dry_run) }));
});
app.post("/api/players/branches-by-team", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const r = db.setBranchesByTeam(b.changes, { dry_run: !!b.dry_run });
  if (r.error) return res.status(400).json(r);
  res.json(withBackup(req, r));
});
// 申込フォームのふりがなを選手DBへ登録(運営): 照合プレビュー → 適用。補完は空欄だけ、上書きは食い違い行の個別指定だけ。
// 適用の直前に自動バックアップ。監査には件数と担当コードだけ(氏名・ふりがなは残さない)。
app.post("/api/players/entry-furigana/preview", requireLedgerOwner, (req, res) => {
  res.json(db.previewEntryFurigana());
});
app.post("/api/players/entry-furigana/apply", requireLedgerOwner, requireRecentOwnerPasskey, backupBeforeBulk, (req, res) => {
  const r = db.applyEntryFurigana((req.body || {}).changes);
  auditOwner(req, "players_furigana_from_entries " + r.updated + "件(上書き" + r.overwritten + "件)", "");
  res.json(withBackup(req, r));
});
// 年度の参加記録(運営・管理画面): 取込ファイルの確認 → 取り込み(大会ごとに置き換え=冪等) → 大会ごとの取り消し・集計。
// 試合・Elo・公開ページには影響しない。取り込み・取り消しの直前に自動バックアップ。監査は件数と担当コードだけ。
app.post("/api/participation/preview", requireAdmin, (req, res) => {
  const r = db.participation.preview(req.body || {});
  res.status(r.error ? 400 : 200).json(r);
});
app.post("/api/participation/apply", requireLedgerOwner, requireRecentOwnerPasskey, backupBeforeBulk, (req, res) => {
  const r = db.participation.apply(req.body || {});
  if (r.error) return res.status(400).json(r);
  auditOwner(req, "participation_import " + r.tournaments.length + "大会 " + r.inserted + "件", "");
  res.json(withBackup(req, r));
});
app.post("/api/participation/remove", requireLedgerOwner, requireCriticalOwner, backupBeforeBulk, (req, res) => {
  const r = db.participation.remove((req.body || {}).ext_id);
  if (r.error) return res.status(404).json(r);
  auditOwner(req, "participation_remove " + r.removed + "件", "");
  res.json(withBackup(req, r));
});
app.get("/api/participation/list", requireAdmin, (req, res) => res.json({ records: db.participation.list(),
  tournaments: db.getTournaments().map((t) => ({ id: t.id, name: t.name, date: t.date || "" })) }));
// 参加記録の大会とアプリの大会の対応づけ(画面で運営が選ぶ。tournament_id が空なら外す)
app.post("/api/participation/link", requireAdmin, (req, res) => {
  const r = db.participation.link((req.body || {}).ext_id, (req.body || {}).tournament_id);
  if (r.error) return res.status(400).json(r);
  auditOwner(req, "participation_link " + (r.tournament_id ? "対応づけ" : "解除"), "");
  res.json(r);
});
app.get("/api/participation/seasons", requireAdmin, (req, res) => res.json({ seasons: db.participation.seasons() }));
app.get("/api/participation/stats", requireAdmin, (req, res) => res.json(db.participation.stats(req.query.season)));
// 空欄のふりがなを名字辞書から姓の読みで推測補完。dry_run でプレビュー。
app.post("/api/players/infer-furigana", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  res.json(db.inferPlayerFurigana({ dry_run: !!(req.body && req.body.dry_run) }));
});
// 推測補完のうち人が選んだ行だけを確定書き込み(field=branch|furigana, changes=[{id,to}])。
app.post("/api/players/apply-fill", requireLedgerOwner, requireRecentOwnerPasskey, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const r = db.applyInferredFill(b.field, b.changes);
  if (r.error) return res.status(400).json(r);
  res.json(withBackup(req, r));
});
// 所属名の一括統一(オーナー限定): 一覧(CSV/Excel)の読み取り → プレビュー(dry_run) → 適用。
// 適用の直前に自動バックアップ(取れなければ実行しない)。全体を1つの取引で行う。所属履歴は表記だけを直す。
const teamRenameSheet = require("./lib/team-rename-sheet");
app.post("/api/players/rename-teams/read", requireOwner, express.raw({ type: () => true, limit: "3mb" }), (req, res) => {
  const name = (() => { try { return decodeURIComponent(String(req.get("X-Filename") || "")); } catch (_) { return ""; } })();
  const r = teamRenameSheet.parse(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.post("/api/players/rename-teams", requireOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const dry = !!b.dry_run;
  const r = db.bulkRenameTeams(b.pairs, { dry_run: dry });
  if (r.error) return res.status(400).json(r);
  if (!dry) auditOwner(req, "players_rename_teams", `${r.applied}組・${r.summary.total}件`);
  res.json(withBackup(req, r));
});
// 所属名の統一(表記ゆれの一括変更 例:鳥取中学→鳥取中学校)。dry_run で件数プレビュー。
app.get("/api/players/rename-team/candidates", requireLedgerOwner, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(db.getTeamRenameCandidates());
});
app.post("/api/players/rename-team", requireLedgerOwner, requirePlayerMaintenanceWithPreview, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const r = db.renameTeam(b.from, b.to, { dry_run: !!b.dry_run, exact: b.exact === true });
  if (r.error) return res.status(400).json(r);
  res.json(withBackup(req, r));
});

app.delete("/api/players/:id", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  const r = db.deletePlayer(req.params.id);
  if (r && r.error) return res.status(409).json(r);   // 統合済み/リダイレクト先は削除不可
  res.json({ ok: true });
});
// 選手の重複候補 + 結合 (マージ) #275
app.get("/api/player-merge/candidates", requireAdmin, (req, res) => {
  res.json(db.findDuplicatePlayerCandidates());
});
// 重複候補の「別人(統合しない)」判定: 押した組は以後候補に出さない。取り消しで戻る。
app.get("/api/player-merge/not-same", requireAdmin, (req, res) => { res.setHeader("Cache-Control", "no-store"); res.json(db.listPlayersNotSame()); });
app.post("/api/player-merge/not-same", requireLedgerOwner, (req, res) => {
  const b = req.body || {};
  const r = db.markPlayersNotSame(b.a, b.b, _opCode(req));
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.post("/api/player-merge/not-same/remove", requireLedgerOwner, (req, res) => {
  const b = req.body || {};
  res.json(db.unmarkPlayersNotSame(b.a, b.b));
});
app.post("/api/players/:id/merge", requireOwner, requirePlayerMaintenanceWithPreview, (req, res) => {
  const operator = ownerAuditCode(req);
  if (!operator) return res.status(400).json({ error: "操作担当コードを入力してください" });
  const b = req.body || {};
  const r = db.mergePlayers(req.params.id, b.duplicate_id, { operator,
    identity_change: b.identity_change, dry_run: b.dry_run === true,
    preview_signature: b.preview_signature, same_person_confirmed: b.same_person_confirmed });
  if (r.error) return res.status(400).json(r);
  if (r.dry_run) return res.json(r);
  auditOwner(req, "players_merge", "survivor=" + req.params.id + " dup=" + ((req.body || {}).duplicate_id || "") +
    " merge_id=" + (r.merge_id || ""));
  res.json(r);
});
// マージ履歴 + 取り消し (リダイレクト方式: 統合元IDは merged_into で残るため正確に分離できる)
app.get("/api/player-merges", requireOwner, (req, res) => {
  res.json({ merges: db.listPlayerMerges(req.query.limit) });
});
app.post("/api/player-merges/:id/undo", requireOwner, requireRecentOwnerPasskey, (req, res) => {
  const operator = ownerAuditCode(req);
  if (!operator) return res.status(400).json({ error: "操作担当コードを入力してください" });
  const r = db.unmergePlayers(req.params.id, { operator });
  if (r.error) return res.status(400).json(r);
  auditOwner(req, "players_merge_undo", "merge_id=" + req.params.id +
    " survivor=" + (r.survivor_id || "") + " dup=" + (r.dup_id || ""));
  res.json(r);
});

// ═══ 監督・顧問モード (#285) ════════════════════════════
// 監督コードの総当たり対策: 認証失敗を per-IP で計数し、閾値超で一時ブロック。
// 正しいコードでの認証は計数をクリアするため、正規の監督は制限されない。
const _coachFail = new Map(); // ip -> { count, resetAt }
const COACH_FAIL_MAX = 15, COACH_FAIL_WINDOW = 5 * 60000; // 5分で15回失敗まで
setInterval(() => { const now = Date.now(); for (const [ip, e] of _coachFail) if (now > e.resetAt) _coachFail.delete(ip); }, COACH_FAIL_WINDOW).unref();
function _coachIp(req) { return clientIp(req); }   // #7: trust proxy 準拠の単一ヘルパに統一
function coachBlocked(ip) { const e = _coachFail.get(ip); return !!(e && Date.now() <= e.resetAt && e.count >= COACH_FAIL_MAX); }
function coachFail(ip) { const now = Date.now(); const e = _coachFail.get(ip);
  if (!e || now > e.resetAt) _coachFail.set(ip, { count: 1, resetAt: now + COACH_FAIL_WINDOW }); else e.count++; }
function coachOk(ip) { _coachFail.delete(ip); }
const COACH_BLOCK_MSG = "試行回数が多すぎます。しばらく待ってから再度お試しください。";
// 監督コードは本番ではログイン時の一度だけ受け取り、以後はCookieセッションに限定する。
function requireCoach(req, res, next) {
  if (sessionHas(req, "coach")) {
    req.coach = sessionOf(req).coach;
    return requireSameOrigin(req, res, next);
  }
  if (IS_PROD) return res.status(401).json({ error: "監督ログインが必要です" });
  const ip = _coachIp(req);
  if (coachBlocked(ip)) return res.status(429).json({ error: COACH_BLOCK_MSG });
  const code = req.get("X-Coach-Code") || (req.body && req.body.coach_code) || req.query.coach_code;
  const coach = db.coachByCode(code);
  if (!coach) { coachFail(ip); return res.status(401).json({ error: "監督ログインが必要です（コードが無効か無効化されています）" }); }
  coachOk(ip);
  req.coach = coach;
  setPrincipal(req, "coach", coach.id, { team: coach.team || "" });
  next();
}
// 監督ログイン (コード→アカウント情報。コード自体は返さない)
app.post("/api/coach/login", loginCoach);
app.get("/api/coach/me", requireCoach, (req, res) => {
  res.json({ id: req.coach.id, name: req.coach.name, team: req.coach.team || "", player_cap: req.coach.player_cap,
    player_count: db.getCoachRoster(req.coach.id).length,
    member_name: req.coach.member_name || "", member_role: req.coach.member_role || "" });
});
app.get("/api/coach/roster", requireCoach, (req, res) => {
  res.json({ players: db.getCoachRoster(req.coach.id), cap: req.coach.player_cap });
});
app.get("/api/coach/players/search", requireCoach, (req, res) => {
  res.json(db.searchCoachPlayers(req.coach.id, req.query.q));
});
app.post("/api/coach/roster", requireCoach, (req, res) => {
  const r = db.addCoachPlayer(req.coach.id, (req.body || {}).player_id);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.delete("/api/coach/roster/:playerId", requireCoach, (req, res) => {
  res.json(db.removeCoachPlayer(req.coach.id, req.params.playerId));
});
app.post("/api/coach/requests", requireCoach, (req, res) => {
  const r = db.createPlayerRequest(req.coach.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
app.get("/api/coach/requests", requireCoach, (req, res) => {
  res.json({ requests: db.getCoachRequests(req.coach.id) });
});
// 監督が承認待ちの申請を取り消す (#289)
app.delete("/api/coach/requests/:id", requireCoach, (req, res) => {
  const r = db.cancelPlayerRequest(req.coach.id, req.params.id);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
// 本部からのお知らせ一覧 (監督向け #290)
app.get("/api/coach/announcements", requireCoach, (req, res) => {
  res.json({ announcements: db.listCoachAnnouncements(req.query.limit) });
});
// チーム結果まとめ (A4 印刷用 HTML) #291。ヘッダ認証なのでコードはURLに出さない。
app.get("/api/coach/results", requireCoach, (req, res) => {
  const tid = req.query.tournament_id;
  const t = db.getTournament(tid);
  if (!t) return res.status(404).send("大会が見つかりません");
  const roster = db.getCoachRoster(req.coach.id);
  const matches = db.getMatchesByTournament(tid);
  const html = reports.buildCoachResultsHTML(req.coach, t, roster, matches, {});
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});
// マイ選手の進行ダッシュボード (#286)
app.get("/api/coach/dashboard", requireCoach, (req, res) => {
  const r = db.getCoachDashboard(req.coach.id, req.query.tournament_id);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});
// 監督端末のプッシュ購読 (#287)
function coachPushMemberId(req) {
  // セッションでは検証済みのスコープ、開発用コード認証ではDBの照合結果を使う。
  return sessionOf(req)?.principal_type === "coach" ? req.auth.scope.member_id : (req.coach.member_id ?? null);
}
app.post("/api/coach/push/subscribe", requireCoach, (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: "プッシュ通知は無効です" });
  const sub = (req.body || {}).subscription;
  if (!sub) return res.status(400).json({ error: "subscription が必要です" });
  if (!isAllowedPushEndpoint(sub.endpoint))
    return res.status(400).json({ error: "購読エンドポイントが不正です" });   // #8 SSRF対策
  const r = db.saveCoachSubscription(req.coach.id, coachPushMemberId(req), sub);
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true });
});
app.post("/api/coach/push/unsubscribe", requireCoach, (req, res) => {
  const ep = (req.body || {}).endpoint;
  if (typeof ep === "string" && ep) db.deleteCoachSubscription(req.coach.id, coachPushMemberId(req), ep);
  res.json({ ok: true });
});
// ── Admin: 監督アカウント発行・管理 ──
app.get("/api/admin/coaches", requireAdmin, (req, res) => { res.json({ coaches: db.listCoachAccounts() }); });
function issuedCoachCode(res, record, status = 200) {
  return res.set("Cache-Control", "no-store").status(status).json(record);
}
app.post("/api/admin/coaches", requireAdmin, (req, res) => { issuedCoachCode(res, db.createCoachAccount(req.body || {}), 201); });
app.put("/api/admin/coaches/:id", requireAdmin, (req, res) => {
  const c = db.updateCoachAccount(req.params.id, req.body || {});
  if (!c) return res.status(404).json({ error: "アカウントが見つかりません" });
  res.json(c);
});
app.post("/api/admin/coaches/:id/regenerate", requireAdmin, (req, res) => {
  const c = db.regenerateCoachCode(req.params.id);
  if (!c) return res.status(404).json({ error: "アカウントが見つかりません" });
  issuedCoachCode(res, c);
});
// コードを任意の値に変更
app.post("/api/admin/coaches/:id/set-code", requireAdmin, (req, res) => {
  const r = db.setCoachCode(req.params.id, (req.body || {}).code);
  if (r.error) return res.status(400).json(r);
  issuedCoachCode(res, r.coach);
});
app.delete("/api/admin/coaches/:id", requireLedgerOwner, requireCriticalOwner, (req, res) => { db.deleteCoachAccount(req.params.id); res.json({ ok: true }); });
// ── 共同監督メンバー (複数顧問で共有 / 年度引き継ぎ) #292 ──
app.get("/api/admin/coaches/:id/members", requireAdmin, (req, res) => {
  res.json({ members: db.listCoachMembers(req.params.id) });
});
app.post("/api/admin/coaches/:id/members", requireAdmin, (req, res) => {
  const r = db.addCoachMember(req.params.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  issuedCoachCode(res, r.member, 201);
});
app.put("/api/admin/coach-members/:mid", requireAdmin, (req, res) => {
  const r = db.updateCoachMember(req.params.mid, req.body || {});
  if (r.error) return res.status(400).json(r);
  res.json(r.member);
});
app.post("/api/admin/coach-members/:mid/regenerate", requireAdmin, (req, res) => {
  const r = db.regenerateCoachMemberCode(req.params.mid);
  if (r.error) return res.status(400).json(r);
  issuedCoachCode(res, r.member);
});
app.post("/api/admin/coach-members/:mid/set-code", requireAdmin, (req, res) => {
  const r = db.setCoachMemberCode(req.params.mid, (req.body || {}).code);
  if (r.error) return res.status(400).json(r);
  issuedCoachCode(res, r.member);
});
app.delete("/api/admin/coach-members/:mid", requireLedgerOwner, (req, res) => {
  res.json(db.deleteCoachMember(req.params.mid));
});
// マイ番号(プッシュ)登録済みの選手一覧 (#288 Admin可視化)
app.get("/api/admin/push/players", requireAdmin, (req, res) => {
  // 選手名・所属付きの一覧(#7/#10)。従来の {id, devices} も含むので既存の通知ONバッジ用途とも互換。
  const rows = db.getPushSubscribersDetailed();
  res.json({ players: rows, count: rows.length });
});
// 個別送信(#7): 指定選手のマイ番号端末へ任意メッセージを送る。
app.post("/api/admin/push/players/:playerId/send", requireAdmin, async (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: "プッシュ通知は無効です" });
  const b = req.body || {};
  const title = String(b.title || "釧路卓球協会").slice(0, 80);
  const body = String(b.body || "").slice(0, 300);
  if (!body) return res.status(400).json({ error: "本文を入力してください" });
  try {
    const devices = await sendPushToPlayer(req.params.playerId, { title, body, url: b.url || "/viewer/", tag: "ktta-admin" });
    res.json({ ok: true, devices });
  } catch (e) { res.status(500).json({ error: "送信に失敗しました: " + (e && e.message || e) }); }
});
// 一括送信(#7): プッシュ登録している全選手の端末へ送る。
app.post("/api/admin/push/broadcast", requireAdmin, async (req, res) => {
  if (!PUSH_ENABLED) return res.status(503).json({ error: "プッシュ通知は無効です" });
  const b = req.body || {};
  const title = String(b.title || "釧路卓球協会").slice(0, 80);
  const body = String(b.body || "").slice(0, 300);
  if (!body) return res.status(400).json({ error: "本文を入力してください" });
  const players = db.getPushPlayerIds();
  let devices = 0, failed = 0;
  for (const p of players) {
    try { devices += (await sendPushToPlayer(p.id, { title, body, url: b.url || "/viewer/", tag: "ktta-admin" })) || 0; }
    catch (e) { failed++; }   // 1人分の失敗で全体を止めない(必ず res で応答)
  }
  res.json({ ok: true, players: players.length, devices, failed });
});
// 強制削除(#10): 指定選手のプッシュ登録(全端末)を本部側から解除する。
app.delete("/api/admin/push/players/:playerId", requireAdmin, (req, res) => {
  res.json(db.deletePushSubscriptionsForPlayer(req.params.playerId));
});
// ── Admin: 本部→監督への一斉お知らせ (#290) ──
app.get("/api/admin/coach-announcements", requireAdmin, (req, res) => {
  res.json({ announcements: db.listCoachAnnouncements(req.query.limit) });
});
app.post("/api/admin/coach-announcements", requireAdmin, async (req, res) => {
  const b = req.body || {};
  const wantPush = !!b.push && PUSH_ENABLED;
  const r = db.createCoachAnnouncement({ body: b.body, pushed: wantPush });
  if (r.error) return res.status(400).json(r);
  let pushed = 0;
  if (wantPush) {
    try { pushed = await sendPushToAllCoaches({ title: "本部からのお知らせ", body: String(b.body || "").slice(0, 120), url: "/viewer/#coach", tag: "ktta-coach-announce" }); }
    catch (e) { pushed = 0; }
  }
  res.status(201).json({ announcement: r, pushed });
});
app.delete("/api/admin/coach-announcements/:id", requireLedgerOwner, (req, res) => {
  res.json(db.deleteCoachAnnouncement(req.params.id));
});
// ── Admin: 選手DB 修正/削除 申請の審査 ──
app.get("/api/admin/player-requests", requireAdmin, (req, res) => {
  res.json({ requests: db.listPlayerRequests(req.query.status || "pending"), pending: db.countPendingRequests() });
});
app.post("/api/admin/player-requests/:id/resolve", requireAdmin, (req, res) => {
  const b = req.body || {};
  const decide = canDelete => db.resolvePlayerRequest(req.params.id, b.action, b.note, { canDelete });
  const send = r => res.status(r.error ? 400 : 200).json(r);
  const result = decide(false);
  if (!result.owner_required) return send(result);
  return requireLedgerOwner(req, res, () => requireCriticalOwner(req, res, () => send(decide(true))));
});

// ── 戦績 ──
app.post("/api/players/:id/achievements", requireAdmin, (req, res) => {
  res.status(201).json(db.addAchievement(req.params.id, req.body));
});
app.delete("/api/achievements/:id", requireLedgerOwner, (req, res) => {
  db.deleteAchievement(req.params.id); res.json({ ok: true });
});

// ── 所属履歴 (#298): players.team は現所属キャッシュ、正本はこの履歴 ──
app.get("/api/players/:id/affiliations", requireAdmin, (req, res) => {
  res.json({ affiliations: db.listAffiliations(req.params.id) });
});
app.post("/api/players/:id/affiliations", requireAdmin, (req, res) => {
  const r = db.addAffiliation(req.params.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
// 所属を締める(クラブ変更・卒業)。body: { end_date } (空=本日)
app.post("/api/affiliations/:id/end", requireAdmin, (req, res) => {
  const r = db.endAffiliation(req.params.id, (req.body || {}).end_date);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.delete("/api/affiliations/:id", requireLedgerOwner, (req, res) => {
  const r = db.deleteAffiliation(req.params.id);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});
// 既存選手の team から所属履歴を一括生成(冪等・初回移行用)。
app.post("/api/affiliations/backfill", requireOwner, (req, res) => {
  res.json(db.backfillAffiliations());
});

// ── 個別戦績 (試合) の手動入力・削除 ──
// 選手の試合一覧 (編集用・手動フラグ付き)
app.get("/api/players/:id/match-records", requireAdmin, (req, res) => {
  res.set("Cache-Control", "no-store");
  // 台帳では選手情報と戦績を一度に読む。通常の編集用の応答形式は変えない。
  if (req.query.view === "ledger") {
    const p = db.getPlayer(req.params.id);
    if (!p || p.id !== req.params.id) return res.status(404).json({ error: "選手一覧を更新してください" });
    const { id, player_no, name, furigana, team, branch, gender, category, affiliations } = p;
    // ID照合済みの過去結果は表示用の氏名・所属を優先し、取込原文や照合メモは送らない。
    const matches = db.getPlayerMatchesForEdit(id, p).map(m => ({
      id: m.id, tournament_id: m.tournament_id, tournament_date: m.tournament_date, tournament_label: m.tournament_label,
      event: m.event, round: m.round, status: m.status, is_manual: m.is_manual, is_walkover: m.is_walkover, opp_team: m.opp_team,
      winner_id: m.winner_id, winner_partner_id: m.winner_partner_id, winner_sets: m.winner_sets,
      winner_name: m.winner_display_name ?? m.winner_name, winner_team: m.winner_display_team ?? m.winner_team,
      winner_main_name: m.winner_display_main_name ?? m.winner_main_name,
      winner_partner_name: m.winner_display_partner_name ?? m.winner_partner_name,
      winner_former_name: m.winner_former_name, winner_partner_former_name: m.winner_partner_former_name,
      loser_id: m.loser_id, loser_partner_id: m.loser_partner_id, loser_sets: m.loser_sets,
      loser_name: m.loser_display_name ?? m.loser_name, loser_team: m.loser_display_team ?? m.loser_team,
      loser_main_name: m.loser_display_main_name ?? m.loser_main_name,
      loser_partner_name: m.loser_display_partner_name ?? m.loser_partner_name,
      loser_former_name: m.loser_former_name, loser_partner_former_name: m.loser_partner_former_name,
    }));
    const {tournament_affiliations, ...teamDisplay}=db.getTournamentAffiliations(id,team);
    return res.json({ player: { id, player_no, name, furigana, team, branch, gender, category, ...teamDisplay },
      affiliations, tournament_affiliations, matches });
  }
  res.json(db.getPlayerMatchesForEdit(req.params.id));
});
app.get("/api/players/:id/match-report", requireAdmin, async (req, res, next) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" });
  const report = require("./lib/player-match-report");
  const { output, fields, q = "" } = req.query;
  const selected = typeof fields === "string" ? fields.split(",") : fields === undefined ? report.fields : [];
  if ((output !== "pdf" && output !== "print") || typeof q !== "string" || q.length > 160) {
    return res.status(400).json({ error: "出力形式と検索条件を確認してください" });
  }
  if (!selected.length || selected.some(field => !report.fields.includes(field) && !report.optionalFields.includes(field))) {
    return res.status(400).json({ error: "出力する項目を選んでください" });
  }
  try {
    const player = db.getPlayer(req.params.id);
    if (!player) return res.status(404).json({ error: "選手が見つかりません" });
    const teams = selected.includes("team") ? [...new Set(db.currentAffiliations(player.id).map(a => a.team).filter(Boolean))] : [];
    const matches = selected.includes("summary") || selected.includes("matches") ? db.getPlayerMatchesForEdit(player.id, player) : [];
    const document = report.makeReport(player, teams, matches, new Set(selected), q.trim(), selected.includes("jtta") ? db.playerJtta.get(player.id) : null);
    if (output === "pdf") {
      const buffer = await report.renderPdf(document);
      return res.type("pdf").attachment(document.fileTitle + ".pdf").send(buffer);
    }
    const nonce = crypto.randomBytes(18).toString("base64");
    res.set("Content-Security-Policy", `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'`);
    return res.type("html").send(report.renderHtml(document, nonce));
  } catch (error) { next(error); }
});
// 手動で試合戦績を追加
// body: { won, opponent_name, opponent_team, my_score, opp_score, event, date }
app.post("/api/players/:id/match-records", requireAdmin, (req, res) => {
  const r = db.createManualMatch(req.params.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
// 試合戦績を削除 (手動・通常どちらも。通常はブラケット整合に注意)
app.delete("/api/match-records/:id", requireLedgerOwner, (req, res) => {
  if (db.matchPapers.isFixed(db.getMatch(req.params.id))) return res.status(409).json({error:"原本照合で固定中の試合は削除できません"});
  db.deleteMatch(req.params.id); res.json({ ok: true });
});

// 過去大会の結果照合。公開サイトからは到達させず、追加した対戦も別途確認するまで非公開。
// 過去結果の管理API。全体の進捗、種目ごとの原本枠、ID照合と試合訂正を扱う入口。
app.get("/api/admin/historical-ledgers", requireAdmin, async (req, res) => {
  res.set("Cache-Control","no-store");
  try {
    res.json(await historicalReviewStore().readIdentityOverview());
  } catch (_) {
    res.status(503).json({error:"集計を読み込めませんでした。もう一度お試しください。"});
  }
});
// 多くの枠をまとめて書き換える前に、自動でバックアップを取る。確認だけの呼び出しでは取らない。
const backupWhenAttested = (req,res,next)=>
  [true,"true"].includes(req.body?.attested) ? backupBeforeBulk(req,res,next) : next();
// 選手DBの本人と決められる人を全大会からまとめて照合する。氏名を含むので、確認も上級管理者に限る。
app.post("/api/admin/historical-ledgers/people", requireSameOrigin, requireOwner, backupWhenAttested, async (req, res) => {
  res.set("Cache-Control","no-store");
  const data = req.body || {};
  let plan;
  try {
    plan = await historicalReviewStore().readPeoplePlan();
  } catch (_) {
    return res.status(503).json({error:"照合できる人を集計できませんでした。もう一度お試しください。"});
  }
  if (data.attested !== true) return res.json(plan);
  // 進学とみられる枠(step)は、選んだ人だけ。同じ人の確かな枠を外したら、それを頼りにした枠も外す。
  const except = new Set(Array.isArray(data.except) ? data.except : []), step = new Set(Array.isArray(data.step) ? data.step : []);
  const links = plan.links.filter(l=>!except.has(l.id) && (!l.step || step.has(l.id)));
  if (data.token !== plan.token || !links.length) return res.status(400).json({error:"照合できる人が変わりました。もう一度確認してください"});
  const result = db.linkHistoricalPeople(links,ownerAuditCode(req));
  if (!result.error) {
    publicPlayers._reset();
    auditOwner(req,"historical_identity_bulk");
  }
  res.status(result.error ? 400 : 200).json(result);
});
// 運営が原本と申込書で確かめた一覧（Excel）の人を、新規登録して出場枠と照合する。一覧はメモリ上だけで扱い、残さない。
const peopleListUpload = multer({storage:multer.memoryStorage(),limits:{fileSize:5*1024*1024,files:1}}).single("file");
app.post("/api/admin/historical-ledgers/people-list", requireSameOrigin, requireOwner, peopleListUpload, backupWhenAttested, (req, res) => {
  res.set("Cache-Control","no-store");
  const data = req.body || {};
  let people, except;
  try {
    people = require("./lib/historical-people-list").readPeopleList(req.file?.buffer);
    except = JSON.parse(data.except || "[]");
  } catch (err) {
    return res.status(400).json({error:err.message});
  }
  if (data.attested !== "true") return res.json(db.listedHistoricalPeople(people));
  const result = db.registerListedPeople(people,{token:data.token,except},ownerAuditCode(req));
  if (!result.error) {
    publicPlayers._reset();
    auditOwner(req,"historical_people_list");
  }
  res.status(result.error ? 400 : 200).json(result);
});
app.get("/api/admin/historical-ledgers/:id", requireAdmin, (req, res) => {
  res.set("Cache-Control", "no-store");
  const event = String(req.query.event || "");
  const store = historicalReviewStore();
  const result = event ? store.getLedger(req.params.id, event) : store.overview(req.params.id);
  res.status(result.error ? 400 : 200).json(result);
});
app.post("/api/admin/historical-ledgers/:id/roster", requireSameOrigin, requireOwner, (req, res) => {
  const result = historicalReviewStore().seedRoster(req.params.id, String(req.body?.event || ""), req.body?.roster, req.body?.candidates, req.body?.super_seed_after);
  if (!result.error) auditOwner(req, "historical_roster_seed", req.params.id);
  res.status(result.error ? 400 : 201).json(result);
});
app.post("/api/admin/historical-ledgers/:id/decisions", requireSameOrigin, requireOwner, (req, res) => {
  const result = historicalReviewStore().setDisposition(req.params.id, String(req.body?.event || ""),
    Number(req.body?.slot), req.body || {}, ownerAuditCode(req));
  if (!result.error) auditOwner(req, "historical_slot_decision", req.params.id);
  res.status(result.error ? 400 : 200).json(result);
});
app.post("/api/admin/historical-ledgers/:id/identity", requireSameOrigin, requireOwner, (req, res) => {
  res.set("Cache-Control","no-store");
  const data = req.body || {};
  if (data.slot_numbers === true) {
    if (isPublicTournament(db.getTournamentMeta(req.params.id))) return res.status(400).json({error:"公開中の大会は非公開にしてから枠番号を訂正してください"});
    const result = db.correctHistoricalSlotNumbers(req.params.id,String(data.event || ""),data);
    if (!result.error && data.preview!==true) auditOwner(req,"historical_slot_number_correct");
    return res.status(result.error ? 400 : 200).json(result);
  }
  if (data.bulk_identity) return saveHistoricalBulkIdentity(req,res,data,null);
  const isPublic = isPublicTournament(db.getTournamentMeta(req.params.id));
  if (data.replace_identity===true && isPublic)
    return res.status(400).json({error:"公開中の大会は非公開にしてから照合IDを訂正してください"});
  const result = db.saveHistoricalSlotIdentity(req.params.id, String(data.event || ""), data, ownerAuditCode(req), {results:!isPublic});
  if (!result.error && data.preview !== true) {
    publicPlayers._reset();
    auditOwner(req,data.replace_identity===true ? "historical_identity_correct" :
      data.create_first === true || data.create_partner === true ? "historical_identity_create" : "historical_identity",req.params.id);
    if (result.results?.length) auditOwner(req,"historical_match_advance",req.params.id);
  }
  res.status(result.error ? 400 : 200).json(result);
});
function saveHistoricalBulkIdentity(req,res,data,matchId) {
  res.set("Cache-Control","no-store");
  if (isPublicTournament(db.getTournament(req.params.id))) return res.status(400).json({error:"公開中の大会は非公開にしてから照合してください"});
  const result=db.saveHistoricalBulkIdentity(req.params.id,String(data.event || ""),matchId,data,ownerAuditCode(req));
  if (!result.error && data.preview!==true) {
    publicPlayers._reset();
    auditOwner(req,"historical_identity_bulk",req.params.id);
    if (result.results?.length) auditOwner(req,"historical_match_advance",req.params.id);
  }
  res.status(result.error?400:200).json(result);
}
app.get("/api/admin/historical-ledgers/:id/identity-candidates", requireOwner, (req,res) => {
  res.set("Cache-Control", "no-store");
  const event = String(req.query.event || "");
  const slot = event.length <= 100 && historicalReviewStore().getIdentitySlot(req.params.id,event,req.query.slot);
  if (!slot) return res.status(404).json({error:"出場枠が見つかりません"});
  res.json({...db.historicalSlotRegistrationOptions(slot),first_number:slot.number,partner_number:slot.partner_number});
});
// 氏名をURLに残さず、候補の参照も出場枠の照合と同じ権限に限定する。
app.post("/api/admin/historical-ledgers/:id/identity-candidates", requireSameOrigin, requireOwner, (req,res) => {
  res.set("Cache-Control", "no-store");
  const {event, slot: number, role, query, match_id, side, index} = req.body || {};
  if (typeof event === "string" && event && event.length<=100 && typeof query === "string" && query.length<=60 &&
      typeof match_id === "string" && match_id.length<=120 && ["winner","loser"].includes(side) && [0,1].includes(index)) {
    const info=historicalReviewStore().getMatchReview(req.params.id,event,match_id);
    const person=info.sides?.[side]?.[index];
    if (!person) return res.status(404).json({error:"対戦者が見つかりません"});
    const items=db.suggestPlayers(query,person.source_team ?? person.team,5,{requireNumber:true,historical:{tid:req.params.id,event}});
    return res.json({items:items.map(({player_no,name,furigana,team,team_label})=>({number:player_no,name,furigana,team,team_label}))});
  }
  if (typeof event !== "string" || !event || event.length > 100 ||
      !Number.isInteger(number) || !["first","partner"].includes(role) || typeof query !== "string" || query.length > 60) {
    return res.status(400).json({error:"種目・選手の検索条件を確認してください"});
  }
  const slot = historicalReviewStore().getIdentitySlot(req.params.id,event,number);
  if (!slot || (role === "partner" && !slot.partner_name)) return res.status(404).json({error:"出場枠が見つかりません"});
  const team = role === "partner" ? slot.partner_team : slot.team;
  const items = db.suggestPlayers(query,team,5,{requireNumber:true,historical:{tid:req.params.id,event}});
  res.json({items:items.map(({player_no,name,furigana,team,team_label})=>({number:player_no,name,furigana,team,team_label}))});
});
// 全大会を続けて登録するときは、最初の1大会だけ backup を付けて呼ぶ。毎回取ると古いバックアップを押し出してしまう。
app.post("/api/admin/historical-ledgers/:id/matches", requireSameOrigin, requireOwner,
  (req,res,next)=>req.body?.backup===true ? backupWhenAttested(req,res,next) : next(), (req, res) => {
  if (isPublicTournament(db.getTournament(req.params.id))) return res.status(400).json({error:"公開中の大会には過去結果を追加できません"});
  const store = historicalReviewStore(), data = req.body || {};
  if (data.decided === true) {
    res.set("Cache-Control","no-store");
    const result = db.registerHistoricalDecided(req.params.id,data,ownerAuditCode(req));
    if (!result.error && data.preview !== true && result.results.length) auditOwner(req,"historical_match_advance",req.params.id);
    return res.status(result.error ? 400 : 200).json(result);
  }
  const batch = Object.hasOwn(data,"batch");
  const result = (batch ? store.addMatchBatch : store.addMatch)(req.params.id, String(data.event || ""), data, ownerAuditCode(req));
  const preview = req.body?.preview === true;
  if (!result.error && !preview && (!batch || result.added)) auditOwner(req, batch ? "historical_match_batch" : "historical_match_add", req.params.id);
  res.status(result.error ? 400 : preview ? 200 : 201).json(result);
});
app.get("/api/admin/historical-ledgers/:id/matches/:matchId/review",requireOwner,(req,res)=>{
  res.set("Cache-Control","no-store");
  const event=String(req.query.event || "");
  const result=historicalReviewStore().getMatchReview(req.params.id,event,req.params.matchId);
  if (!result.error) {
    const registration=db.historicalPlayerRegistration();
    for (const [side,[p,partner]] of Object.entries(result.sides)) if (p) {
      const candidates=db.historicalIdentityCandidates({tournament_id:req.params.id,event,name:p.name,
        team:p.source_team ?? p.team,partner_name:partner?.name,partner_team:partner?.source_team ?? partner?.team});
      p.candidates=candidates.first;
      if (partner) partner.candidates=candidates.partner;
      for(const [index,person] of [p,partner].entries()) if (person) {
        person.guidance=candidates.guidance[index?"partner":"first"];
        const option=registration.matchOption(req.params.id,event,req.params.matchId,side,index,person,person.candidates);
        person.can_create=!result.bulk_only && result.review_state!=="recheck" && option.allowed;
        person.candidate_review=person.can_create ? option.review : "";
      }
    }
    // 同じ選手を両側に自動選択しない。手動照合は従来どおり可能。
    const people=Object.values(result.sides).flat();
    const numbers=people.map(p=>p.number || p.candidates.find(c=>c.preferred)?.number);
    for(const p of people) for(const c of p.candidates) {
      if(c.preferred && numbers.filter(n=>n===c.number).length>1) {
        delete c.preferred;
        p.guidance.hold="同じIDが対戦内で重複しています。選手を確認してください。";
      }
    }
  }
  res.status(result.error?404:200).json(result);
});
app.post("/api/admin/historical-ledgers/:id/matches/:matchId/review",requireSameOrigin,requireOwner,(req,res)=>{
  res.set("Cache-Control","no-store");
  if (isPublicTournament(db.getTournament(req.params.id))) return res.status(400).json({error:"公開中の大会は非公開にしてから訂正してください"});
  const data=req.body || {};
  if (Object.hasOwn(data,"bracket_outcome")) {
    const result=historicalReviewStore().saveBracketReentry(req.params.id,String(data.event || ""),req.params.matchId,data,ownerAuditCode(req));
    if (!result.error && data.preview!==true) auditOwner(req,"historical_bracket_reentry",req.params.id);
    return res.status(result.error?400:200).json(result);
  }
  if (data.bulk_identity) return saveHistoricalBulkIdentity(req,res,data,req.params.matchId);
  if (Object.hasOwn(data,"match_identity")) {
    const result=historicalReviewStore().saveMatchIdentity(req.params.id,String(data.event || ""),
      req.params.matchId,data,ownerAuditCode(req),db.recordOp);
    if (!result.error && data.preview!==true) {
      publicPlayers._reset();
      auditOwner(req,"historical_match_identity",req.params.id);
    }
    return res.status(result.error?400:200).json(result);
  }
  const result=db.saveHistoricalMatchReview(req.params.id,String(data.event || ""),req.params.matchId,data,ownerAuditCode(req));
  if (!result.error && data.preview!==true) {
    publicPlayers._reset();
    auditOwner(req,result.created_players.length ? "historical_match_review_create" : "historical_match_review",req.params.id);
  }
  res.status(result.error?400:200).json(result);
});
app.post("/api/admin/historical-ledgers/:id/matches/:matchId/void", requireSameOrigin, requireOwner, (req, res) => {
  const result = historicalReviewStore().voidMatch(req.params.id, String(req.body?.event || ""), req.params.matchId, ownerAuditCode(req));
  if (!result.error) auditOwner(req, "historical_match_void", req.params.id);
  res.status(result.error ? 400 : 200).json(result);
});

// ═══ 管理API（大会CRUD） ══════════════════════════════
app.get("/api/tournaments", requireAdmin, (req, res) => {
  // 認証なしでも到達可能な経路。管理キーがあれば完全データ、なければ秘密フィールドを除去 (#1/#14)。
  const list = db.getTournaments();
  if (currentAppMode() === "entry") {
    for (const t of list) t.entry_closed_reason = db.entryClosedReason(t) || "";
  }
  res.json(isAdminAuthed(req) ? list : list.map(sanitizeTournamentPublic));
});
app.get("/api/tournaments/:id", requireAdmin, (req, res) => {
  const t = db.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: "大会が見つかりません" });
  if (currentAppMode() === "entry") {
    t.entry_summary = summarizeEntries(db.getEntrants(t.id));
    t.entry_closed_reason = db.entryClosedReason(t) || "";
  }
  res.json(isAdminAuthed(req) ? t : sanitizeTournamentPublic(t));
});
app.post("/api/tournaments", requireAdmin, (req, res) => {
  const body = req.body || {};
  // entry-settings と同じ防御: 作成時に event_config を渡せるので、種目 name を必ず
  // 文字列化する (壊れた name=オブジェクトが「[object Object]」になる不具合の予防)。
  if (Array.isArray(body.event_config)) {
    body.event_config = body.event_config.map(e => (e && typeof e === "object") ? { ...e, name: _eventNameStr(e.name) } : e);
  }
  res.status(201).json(db.createTournament(body));
});
app.put("/api/tournaments/:id", requireAdmin, (req, res) => {
  const cur = db.getTournament(req.params.id);
  if (!cur) return res.status(404).json({ error: "大会が見つかりません" });
  if (occStale(cur, req.body)) return sendConflict(res, cur);
  const t = db.updateTournament(req.params.id, stripOcc(req.body));
  if (t?.error) return res.status(409).json(t);
  if (!t) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(t);
});
app.delete("/api/tournaments/:id", requireOwner, requireCriticalOwner, backupBeforeBulk, (req, res) => {
  db.deleteTournament(req.params.id);
  auditOwner(req, "tournament_delete");
  res.json({ ok: true });
});

// ═══ 管理API（試合CRUD・セット記録） ═════════════
app.get("/api/tournaments/:id/matches", requireAdmin, (req, res) => {
  res.json(db.getMatchesByTournament(req.params.id));
});
app.post("/api/tournaments/:id/matches", requireAdmin, (req, res) => {
  const match = db.createMatch({ ...req.body, tournament_id: req.params.id });
  res.status(201).json(match);
});
// 進行管理から「予定試合」を追加 (player1/player2・status・台を保存)
app.post("/api/tournaments/:id/scheduled-match", requireAdmin, (req, res) => {
  const r = db.createScheduledMatch(req.params.id, req.body || {});
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
app.get("/api/matches/:id", requireAdmin, (req, res) => {
  const m = db.getMatch(req.params.id);
  if (!m) return res.status(404).json({ error: "試合が見つかりません" });
  res.json(m);
});
app.put("/api/matches/:id", requireAdmin, (req, res) => {
  if (db.matchPapers.isFixed(db.getMatch(req.params.id))) return res.status(409).json({error:"固定中の試合は原本照合から訂正してください"});
  const match = db.updateMatch(req.params.id, req.body);
  if (!match) return res.status(404).json({ error: "試合が見つかりません" });
  res.json(match);
});
app.delete("/api/matches/:id", requireLedgerOwner, (req, res) => {
  if (db.matchPapers.isFixed(db.getMatch(req.params.id))) return res.status(409).json({error:"原本照合で固定中の試合は削除できません"});
  db.deleteMatch(req.params.id); res.json({ ok: true });
});

// ═══ 出場選手（エントリー管理） ═══════════════════════
app.get("/api/tournaments/:id/players", requireAdmin, (req, res) => {
  res.json(db.getTournamentPlayers(req.params.id));
});
app.post("/api/tournaments/:id/players", requireAdmin, (req, res) => {
  const { player_id, event, seed } = req.body;
  db.addTournamentPlayer(req.params.id, player_id, event || "", seed || 0);
  res.json({ ok: true });
});
app.delete("/api/tournaments/:id/players/:pid", requireLedgerOwner, (req, res) => {
  db.removeTournamentPlayer(req.params.id, req.params.pid);
  res.json({ ok: true });
});

// ═══ Entrants (大会参加選手) API ═══════════════════════
// マスタDB players とは完全独立。任意にリンク可能。
// entrant.note / Phase4 の contact_* 列には申込者の連絡先(氏名/メール/電話)が含まれるため、
// 一覧APIからは常に除外する (C1: PII漏洩対策)。連絡先は申込管理(entries, admin限定)側で扱う。
// submission_id は申込原本(トークン束)への参照なので公開しない。
function stripEntrantPII(rows) {
  return (rows || []).map(r => {
    const { note, contact_name, contact_email, contact_tel, submission_id, ...rest } = r;
    return rest;
  });
}
app.get("/api/tournaments/:id/entrants", requireAdmin, (req, res) => {
  res.json(stripEntrantPII(db.getEntrants(req.params.id, req.query.event)));
});
app.get("/api/public/tournaments/:id/entrants", requirePublicTournament, (req, res) => {
  res.json(stripEntrantPII(db.getEntrants(req.params.id, req.query.event)));
});
// 単一エントリーは note(申込者の連絡先PII)を含む生データを返すため要管理キー
// (利用元は admin の編集/連携フローのみ。一覧APIは stripEntrantPII 済み)。
app.get("/api/entrants/:id", requireAdmin, (req, res) => {
  const e = db.getEntrant(req.params.id);
  if (!e) return res.status(404).json({ error: "エントリーが見つかりません" });
  res.json(e);
});
app.post("/api/tournaments/:id/entrants", requireAdmin, (req, res) => {
  const e = db.createEntrant({ ...req.body, tournament_id: req.params.id });
  res.status(201).json(e);
});
// 名簿(出場者)の一括削除(取込やり直し用)。?event=種目 で種目単位 / 省略で大会まるごと。
// 結果入力済みがあれば force 必須。削除前に必ずバックアップを取り、失敗時は中止(復旧点を保証)。
app.delete("/api/tournaments/:id/entrants", requireLedgerOwner, requireCriticalOwner, async (req, res) => {
  const event = req.query.event || "";
  const force = req.query.force === "1" || (req.body && req.body.force);
  const st = db.rosterStats(req.params.id, event);
  if (st.entrants === 0) return res.status(400).json({ error: "削除対象の出場者がいません" });
  if (st.completed > 0 && !force) {
    return res.status(409).json({ needs_force: true, completed: st.completed,
      error: "結果入力済みの試合が " + st.completed + " 件あります。削除すると結果も失われます。" });
  }
  try { await db.createSnapshot("manual"); }
  catch (e) { return res.status(500).json({ error: "事前バックアップに失敗したため中止しました: " + e.message }); }
  if (!stillAuthorized(req, res)) return;
  const current = db.rosterStats(req.params.id, event);
  if (current.entrants !== st.entrants || current.completed !== st.completed) {
    return res.status(409).json({ error: "出場者または試合結果が更新されました。内容を再確認してください。" });
  }
  const r = db.deleteRoster(req.params.id, event);
  res.json(r);
});
// ── 抽選番号 (No.) 一括自動付与 ──
// POST body: { event?, mode?, force? }
//   event=指定なし → 全種目
//   mode: 'shuffle' (default) | 'submitted' | 'surname'
//   force: true なら既存番号も上書き
app.post("/api/tournaments/:id/entrants/auto-number", requireAdmin, (req, res) => {
  try {
    const r = db.autoAssignDrawNumbers(req.params.id, req.body || {});
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── 名簿データ JSON ── (運営者限定: 全参加者の氏名/ふりがな/所属/連絡先を含む内部帳票)
app.get("/api/tournaments/:id/roster.json", requireAdmin, (req, res) => {
  const data = db.buildRosterData(req.params.id);
  if (!data) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(data);
});

// ── 名簿 HTML (印刷可・ニッタク杯形式) ── (運営者限定。admin UI は管理キー付き fetch+Blob で開く)
app.get("/api/tournaments/:id/roster.html", requireAdmin, (req, res) => {
  const data = db.buildRosterData(req.params.id);
  if (!data) return res.status(404).type("html").send("<h1>大会が見つかりません</h1>");
  const html = buildRosterHTML(data);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(html);
});

// ── 受付名簿 HTML (紙の当日受付用・所属別 + 参加料/領収印欄・印刷可) ── (運営者限定)
// Platform は「名簿 + 受付時に保存した金額」を出力するのみ。実際の入金・領収の管理は
// スプレッドシート(GAS)/紙が正 → 会計と二重管理にならず競合しない。
app.get("/api/tournaments/:id/reception.html", requireAdmin, (req, res) => {
  const t = db.getTournament(req.params.id);
  if (!t) return res.status(404).type("html").send("<h1>大会が見つかりません</h1>");
  const entrants = db.getEntrants(req.params.id) || [];
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const entryOnly = currentAppMode() === "entry";
  const confirmed = entrants.filter(isConfirmedEntry);
  // 申込集計は選手×種目・番号記入欄・参加費の表。旧マトリクスと大会運営用の表も明示指定で残す。
  // ?layout=table / matrix / old はモードに関わらず選べる。
  const layout = String(req.query.layout || "");
  if (layout === "table" || (entryOnly && !layout)) {
    return res.send(require("./lib/reception-roster").buildReceptionRosterHTML(t, confirmed, { pack: req.query.break !== "team" }).html);
  }
  if (layout === "matrix" || (entryOnly && layout !== "old")) {
    return res.send(require("./lib/reception-print").buildReceptionPrintHTML(t, confirmed, { pack: req.query.break !== "team" }).html);
  }
  res.send(buildReceptionHTML(t, confirmed, entryOnly));
});

app.get("/api/tournaments/:id/reception.xlsx", requireAdmin, (req, res) => {
  const t = db.getTournament(req.params.id);
  if (!t) return res.status(404).json({ error: "大会が見つかりません" });
  const buffer = require("./lib/reception-roster").buildReceptionRosterWorkbook(t, db.getEntrants(t.id));
  res.set({ "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "Content-Disposition": files.attachment(files.file("受付名簿", t, "xlsx"), "reception-roster.xlsx"), "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow" }).end(buffer);
});

// ── 領収書の印刷(申込集計モード) ── 印刷物を作るだけ。入金記録・発行履歴は保存しない。
// 印影の画像は、設置されていれば(SEAL_DIR/seal.png 等。通常のリポジトリには入れない)ページに埋め込む。
function _sealUrl() {
  // 大会運営モードの電子印鑑(管理設定からオーナーが登録)と同じ場所・同じURLを参照する。画像はリポジトリに入れない。
  const cands = [];
  if (process.env.SEAL_DIR) cands.push([process.env.SEAL_DIR, "/uploads/seal"]);
  cands.push([path.join(__dirname, "public", "shared", "assets"), "/shared/assets/seal"]);
  for (const [dir, url] of cands) for (const ext of [".png", ".jpg", ".jpeg"]) {
    try { const st = fs.statSync(path.join(dir, "seal" + ext)); if (st.isFile() && st.size > 0) return url + ext; } catch (_) { /* なければ次へ */ }
  }
  // 登録済みの電子印鑑が無いときの代わり: 環境変数 RECEIPT_SEAL_FILE が指す画像ファイル(リポジトリの外に置く)をページへ埋め込む
  const f = String(process.env.RECEIPT_SEAL_FILE || "").trim();
  if (f) {
    try {
      const st = fs.statSync(f);
      const ext = path.extname(f).toLowerCase();
      const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[ext];
      if (mime && st.isFile() && st.size > 0 && st.size < 3 * 1024 * 1024) return "data:" + mime + ";base64," + fs.readFileSync(f).toString("base64");
    } catch (_) { /* 読めなければ印影なし */ }
  }
  return "";
}
app.get("/api/tournaments/:id/receipt-print.html", requireAdmin, (req, res) => {
  const t = db.getTournament(req.params.id);
  if (!t) return res.status(404).type("html").send("<h1>大会が見つかりません</h1>");
  const rp = require("./lib/receipt-print");
  const { teams, excluded } = db.getReceiptTeams(t.id);
  const pick = String(req.query.team || "");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.send(rp.buildReceiptPrintHTML(t, { teams, excluded, defaults: rp.defaultsFor(t), sealUrl: _sealUrl(), origin: (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "") || (req.protocol + "://" + req.get("host")), pick: teams.some(x => x.name === pick) ? pick : "" }));
});

function buildReceptionHTML(t, entrants, entryOnly = false) {
  const yen = (n) => "¥" + (parseInt(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const byTeam = Object.create(null);
  entrants.forEach(e => {
    const team = (e.team || "").trim() || "(所属未記入)";
    (byTeam[team] = byTeam[team] || []).push(e);
  });
  const teamNames = Object.keys(byTeam).sort((a, b) => a.localeCompare(b, "ja"));
  let grand = 0, grandCount = 0, grandUnknown = 0;
  const sections = teamNames.map(team => {
    const list = byTeam[team];
    let sub = 0, subUnknown = 0;
    const rows = list.map(e => {
      const fee = savedEntryFee(e);
      if (fee === null) { subUnknown++; grandUnknown++; }
      else { sub += fee; grand += fee; }
      grandCount++;
      const nm = (e.is_doubles && e.partner_name)
        ? (_escHtml(e.name) + " ・ " + _escHtml(e.partner_name)) : _escHtml(e.name);
      const furi = e.furigana ? `<span class="furi">${_escHtml(e.furigana)}</span>` : "";
      return `<tr><td class="chk"></td><td class="no">${e.bracket_number || ""}</td>` +
        `<td class="nm">${nm}${furi}</td><td class="ev${_gxClass(e.event)}">${_escHtml(e.event || "")}</td>` +
        (entryOnly ? "" : `<td class="fee">${fee === null ? "未確認" : yen(fee)}</td><td class="seal"></td>`) + "</tr>";
    }).join("");
    return `<section class="team-sec"><h3>${_escHtml(team)} <span class="tc">${list.length}件</span></h3>` +
      `<table class="rcp-table"><thead><tr><th class="chk">受付</th><th class="no">No</th>` +
      `<th>氏名（ふりがな）</th><th>種目</th>` +
      (entryOnly ? "" : '<th class="fee">参加料</th><th class="seal">領収印</th>') + "</tr></thead>" +
      `<tbody>${rows}</tbody><tfoot><tr><td colspan="4" class="sub-l">小計（${list.length}件）</td>` +
      (entryOnly ? "" : `<td class="fee">${subUnknown === list.length ? "未確認" : yen(sub) + (subUnknown ? "<br>一部未確認" : "")}</td><td></td>`) + "</tr></tfoot></table></section>";
  }).join("");
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="robots" content="noindex">
<title>${_escHtml(files.title("受付名簿", t))}</title><style>
*{box-sizing:border-box} body{font-family:system-ui,"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif;color:#1c1917;margin:0;padding:18px}
h1{font-size:20px;margin:0 0 2px} .meta{color:#57534e;font-size:13px;margin-bottom:6px}
.grand{font-size:15px;font-weight:800;margin:8px 0 10px;padding:8px 12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;display:inline-block}
.note{font-size:11px;color:#78716c;margin-bottom:14px;line-height:1.6}
.team-sec{margin-bottom:16px;page-break-inside:avoid}
h3{font-size:15px;margin:0 0 4px;border-bottom:2px solid #1c1917;padding-bottom:2px} h3 .tc{font-size:11px;color:#78716c;font-weight:500;margin-left:6px}
.rcp-table{width:100%;border-collapse:collapse;font-size:13px}
.rcp-table th,.rcp-table td{border:1px solid #d6d3d1;padding:5px 6px;text-align:left}
.rcp-table th{background:#f5f5f4;font-size:12px} .rcp-table .chk{width:40px;text-align:center}
.rcp-table .no{width:40px;text-align:center;color:#78716c} .rcp-table .ev{width:22%}
.rcp-table .fee{width:86px;text-align:right} .rcp-table .seal{width:64px} .furi{display:block;font-size:10px;color:#78716c}
.sub-l{text-align:right;font-weight:700} tfoot td{background:#fafaf9}
.print-btn{position:fixed;top:12px;right:12px;padding:8px 16px;background:#15803d;color:#fff;border:none;border-radius:8px;font-weight:700;cursor:pointer}
@media print{.print-btn{display:none} body{padding:8px}}
${_gxCss()}
</style></head><body>
<button class="print-btn" onclick="window.print()">印刷 / PDF保存</button>
<h1>${_escHtml(t.name)} 受付名簿</h1>
<div class="meta">${_escHtml(t.date || "")}　${_escHtml(t.venue || "")}</div>
<div class="grand">確定出場 ${grandCount}件 / ${teamNames.length}所属${entryOnly ? "" : `　｜　保存済み参加費 ${grandCount && grandUnknown === grandCount ? "未確認" : yen(grand)}${grandUnknown ? `（未確認 ${grandUnknown}件）` : ""}`}</div>
${entryOnly ? "" : '<div class="note">参加費は受付時の保存額です。未確認は合計に含めません。入金・領収は別途確認してください。</div>'}
${sections || "<p>確定した出場はまだありません。</p>"}
</body></html>`;
}

// 種目の性別の色(判定と値は public/shared/event-gender.js)。印刷物では単体のHTMLなので色の値を直接書く。
const _EG = require("./public/shared/event-gender.js");
function _gxClass(name) { const g = _EG.of(name); return g ? " gx-" + g : ""; }
function _gxCss() {
  return Object.keys(_EG.COLORS).map(k => {
    const c = _EG.COLORS[k];
    return `.gx-${k}{background:#${c.tint} !important;color:#${c.ink};box-shadow:inset 0 3px 0 #${c.ink};-webkit-print-color-adjust:exact;print-color-adjust:exact}`;
  }).join("\n");
}

function _escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// 名簿用 支部ヘルパ (common.js と同一ロジックをサーバ側に複製し、印刷HTMLを自己完結に保つ) #273
const _HOKKAIDO_BRANCHES = ["札幌","函館","旭川","釧路","十勝","千歳","苫小牧","江別","室蘭","名寄","根室","後志","滝川","北見","岩見沢","留萌","日高","稚内","紋別","小樽","深川","網走","富良野","斜里"];
function _branchBase(raw) {
  let s = String(raw == null ? "" : raw).trim();
  if (!s) return null;
  s = s.replace(/[\s　]+/g, "");
  const base = s.replace(/管内/g, "").replace(/(卓球)?(協会|連盟|クラブ|協議会)$/g, "").replace(/支部$/g, "").trim();
  if (_HOKKAIDO_BRANCHES.includes(base)) return base;
  for (const b of _HOKKAIDO_BRANCHES) { if (s.indexOf(b) === 0) return b; }
  return null;
}
function _officialBranch(raw) { const b = _branchBase(raw); return b ? b + "支部" : ""; }
function _branchColor(raw) {
  const base = _branchBase(raw);
  if (base == null) return { bg: "#f1f5f9", fg: "#64748b" };
  const idx = _HOKKAIDO_BRANCHES.indexOf(base);
  const hue = Math.round(idx * 137.508) % 360;
  const sat = 64 + (idx % 3) * 6;
  const light = 90 + (idx % 2) * 3;
  return { bg: `hsl(${hue}, ${sat}%, ${light}%)`, fg: `hsl(${hue}, ${Math.min(sat + 10, 88)}%, 30%)` };
}

function buildRosterHTML(data) {
  const t = data.tournament;
  const dateStr = t.date || "";
  const venue = t.venue || "";
  // 支部の集計 (凡例 + 各行の色)
  const branchSet = new Map();
  let totalEntrants = 0;
  data.events.forEach(ev => {
    totalEntrants += ev.entrants.length;
    ev.entrants.forEach(e => {
      const label = _officialBranch(e.region) || _officialBranch(e.team);
      if (label && !branchSet.has(label)) branchSet.set(label, _branchColor(e.region || e.team));
    });
  });
  const legend = Array.from(branchSet.entries())
    .sort((a, b) => a[0].localeCompare(b[0], "ja"))
    .map(([name, c]) => `<span class="lg" style="background:${c.bg};color:${c.fg}">${_escHtml(name)}</span>`).join("");

  // 重複セクション (複数種目にエントリーしている選手)
  const dupSection = data.duplicates.length
    ? `<section class="dup-section">
      <h2>重複出場チェック <span class="dc">${data.duplicates.length}名</span></h2>
      <p class="dup-note">複数種目にエントリーしている選手 (要確認):</p>
      <table class="dup-table">
        <thead><tr><th>選手名</th><th>所属</th><th>出場種目</th></tr></thead>
        <tbody>${data.duplicates.map(d => `<tr><td>${_escHtml(d.name)}</td><td>${_escHtml(d.team)}</td><td>${d.events.map(e => `<span class="ev-tag">${_escHtml(e)}</span>`).join("")}</td></tr>`).join("")}</tbody>
      </table>
    </section>`
    : `<section class="dup-section ok"><h2>重複出場チェック</h2><p>複数種目への重複申込はありません。</p></section>`;

  // 種目タブ
  const eventTabs = data.events.map((ev, i) =>
    `<button class="tab${_gxClass(ev.name)}" data-ev="${i}" onclick="pickEv(this.dataset.ev,this)">${_escHtml(ev.name)} <b>${ev.count}</b></button>`).join("");

  // 種目別 名簿 (支部色分け・ふりがな・男女属性つき)
  const eventSections = data.events.map((ev, i) => {
    const rows = ev.entrants.map(e => {
      const dup = (e.dup_self || e.dup_partner) ? "1" : "0";
      const brLabel = _officialBranch(e.region) || _officialBranch(e.team);
      const brColor = _branchColor(e.region || e.team);
      const brBadge = brLabel ? `<span class="br" style="background:${brColor.bg};color:${brColor.fg}">${_escHtml(brLabel)}</span>` : "";
      const bar = `border-left:4px solid ${brColor.bg};`;
      const attrs = `data-gender="${e.gender}" data-dup="${dup}" data-furi="${_escHtml(e.furigana || "")}" data-no="${e.no}"`;
      if (e.is_doubles) {
        return `<tr ${attrs} style="${bar}">
          <td class="no">${e.no}</td>
          <td class="nm"><div class="${e.dup_self ? "d" : ""}">${_escHtml(e.name)}${e.furigana ? `<span class="fr">${_escHtml(e.furigana)}</span>` : ""}</div><div class="${e.dup_partner ? "d" : ""}">${_escHtml(e.partner_name)}${e.partner_furigana ? `<span class="fr">${_escHtml(e.partner_furigana)}</span>` : ""}</div></td>
          <td class="tm"><div>${_escHtml(e.team)}</div><div>${_escHtml(e.partner_team)}</div></td>
          <td class="brc">${brBadge}</td>
        </tr>`;
      }
      return `<tr ${attrs} style="${bar}">
        <td class="no">${e.no}</td>
        <td class="nm"><div class="${e.dup_self ? "d" : ""}">${_escHtml(e.name)}${e.furigana ? `<span class="fr">${_escHtml(e.furigana)}</span>` : ""}</div></td>
        <td class="tm">${_escHtml(e.team)}</td>
        <td class="brc">${brBadge}</td>
      </tr>`;
    }).join("");
    return `<section class="event-section" data-ev="${i}">
      <h3 class="${_gxClass(ev.name).trim()}">${_escHtml(ev.name)} <span class="count">${ev.count}${ev.type === "double" ? "組" : "名"}</span></h3>
      <table class="roster-table"><thead><tr><th class="no">No</th><th>氏名（ふりがな）</th><th>所属</th><th class="brc">支部</th></tr></thead><tbody>${rows}</tbody></table>
    </section>`;
  }).join("");

  const outDate = new Date().toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric" });
  return `<!doctype html>
<html lang="ja"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${_escHtml(files.title("選手名簿", t))}</title>
<style>
  /* 外部フォント@import撤去: BIZ UDPGothic はシステム同梱/Hiragino等で代替(オフライン整合) */
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: "BIZ UDPGothic", "Hiragino Sans", "Yu Gothic UI", system-ui, sans-serif;
    color: #1c1917; background: #f1f5f9; padding: 16px 16px 60px;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .topbar { position: fixed; top: 10px; right: 12px; display: flex; gap: 8px; z-index: 30; }
  .topbar button { padding: 8px 16px; border: none; border-radius: 8px; cursor: pointer; font-family: inherit; font-size: 13px; font-weight: 700; }
  .topbar .pr { background: #0f766e; color: #fff; }
  .topbar .cl { background: #fff; color: #334155; border: 1px solid #cbd5e1; }
  header.hd {
    background: linear-gradient(135deg, #1e293b 0%, #0f766e 100%);
    color: #fff; border-radius: 12px; padding: 16px 20px; margin-bottom: 14px;
    box-shadow: 0 2px 8px rgba(0,0,0,.12);
  }
  header.hd .assoc { font-size: 12px; letter-spacing: .14em; opacity: .85; }
  header.hd h1 { font-size: 22px; font-weight: 700; margin: 2px 0 4px; }
  header.hd .meta { font-size: 12.5px; opacity: .9; }
  header.hd .chips { margin-top: 8px; display: flex; gap: 8px; flex-wrap: wrap; }
  header.hd .chip { background: rgba(255,255,255,.16); border-radius: 999px; padding: 3px 12px; font-size: 12px; font-weight: 700; }

  .controls {
    position: sticky; top: 0; z-index: 20; background: #fff; border-radius: 10px;
    padding: 10px 12px; margin-bottom: 12px; box-shadow: 0 1px 4px rgba(0,0,0,.08);
    display: flex; flex-direction: column; gap: 8px;
  }
  .ctl-row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .ctl-label { font-size: 11px; font-weight: 700; color: #64748b; margin-right: 2px; }
  .tab, .gtab, .stab {
    padding: 5px 11px; border: 1px solid #cbd5e1; background: #fff; color: #334155;
    border-radius: 999px; cursor: pointer; font-family: inherit; font-size: 12px;
  }
  .tab b { color: #0f766e; margin-left: 3px; }
  .tab.on, .gtab.on, .stab.on { background: #0f766e; color: #fff; border-color: #0f766e; }
  .tab.on b { color: #d1fae5; }
  .dup-toggle { font-size: 12px; color: #334155; display: inline-flex; align-items: center; gap: 4px; margin-left: 4px; cursor: pointer; }
  .legend { display: flex; flex-wrap: wrap; gap: 4px; }
  .legend .lg { font-size: 10.5px; padding: 2px 8px; border-radius: 999px; font-weight: 700; }

  .dup-section { margin-bottom: 14px; padding: 12px 14px; background: #fffbeb; border: 1px solid #fde68a; border-left: 5px solid #d97706; border-radius: 8px; }
  .dup-section.ok { background: #f0fdf4; border-color: #bbf7d0; border-left-color: #15803d; }
  .dup-section h2 { font-size: 14px; margin-bottom: 6px; color: #78350f; }
  .dup-section .dc { background: #d97706; color: #fff; border-radius: 999px; font-size: 11px; padding: 1px 9px; margin-left: 4px; }
  .dup-section.ok h2 { color: #14532d; }
  .dup-note { font-size: 12px; margin-bottom: 8px; color: #78716c; }
  .dup-table { width: 100%; border-collapse: collapse; font-size: 12px; background: #fff; }
  .dup-table th, .dup-table td { padding: 6px 8px; border: 1px solid #e7e5e4; text-align: left; }
  .dup-table th { background: #f5f5f4; font-weight: 700; }
  .ev-tag { display: inline-block; padding: 1px 7px; margin: 1px 3px 1px 0; background: #fee2e2; border-radius: 999px; font-size: 11px; color: #7c2d12; }

  .events { }
  .event-section { margin-bottom: 14px; background: #fff; border-radius: 8px; padding: 8px 10px 4px; box-shadow: 0 1px 3px rgba(0,0,0,.06); break-inside: avoid; }
  .event-section h3 { font-size: 14px; padding: 4px 4px 6px; border-bottom: 2px solid #0f766e; margin-bottom: 4px; display: flex; justify-content: space-between; align-items: baseline; }
  .event-section h3 .count { font-size: 11px; color: #fff; background: #0f766e; border-radius: 999px; padding: 1px 9px; font-weight: 700; }
  .roster-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .roster-table thead th { font-size: 10.5px; color: #64748b; text-align: left; padding: 2px 6px; border-bottom: 1px solid #e2e8f0; font-weight: 700; }
  .roster-table tbody tr { border-bottom: 1px solid #f1f5f9; }
  .roster-table tbody tr[data-dup="1"] { background: #fffbeb; }
  .roster-table td { padding: 4px 6px; vertical-align: middle; }
  .roster-table .no { width: 34px; text-align: center; font-weight: 700; color: #0f766e; }
  .roster-table .nm { font-weight: 700; }
  .roster-table .nm .fr { font-weight: 400; font-size: 10px; color: #94a3b8; margin-left: 5px; }
  .roster-table .nm .d { color: #b91c1c; }
  .roster-table .nm .d::before { content: "● "; font-size: 8px; vertical-align: 2px; }
  .roster-table .tm { color: #64748b; font-size: 11px; }
  .roster-table .brc { width: 76px; text-align: right; }
  .roster-table .br { font-size: 10px; padding: 1px 7px; border-radius: 999px; font-weight: 700; white-space: nowrap; }
  .empty { text-align: center; padding: 40px; color: #a8a29e; }

  @media print {
    body { background: #fff; padding: 0; }
    .topbar, .controls { display: none !important; }
    header.hd { box-shadow: none; border-radius: 0; }
    .events { column-count: 2; column-gap: 9mm; }
    .event-section { box-shadow: none; border: 1px solid #e2e8f0; margin-bottom: 8px; }
    .roster-table tr { break-inside: avoid; }
    @page { size: A4; margin: 11mm; }
  }
${_gxCss()}
</style></head><body>
<div class="topbar">
  <button class="pr" onclick="window.print()">印刷 / PDF</button>
  <button class="cl" onclick="window.close()">閉じる</button>
</div>
<header class="hd">
  <div class="assoc">KUSHIRO TABLE TENNIS ASSOCIATION</div>
  <h1>${_escHtml(t.name)} 名簿</h1>
  <div class="meta">${dateStr ? _escHtml(dateStr) : ""}${venue ? "　/　" + _escHtml(venue) : ""}　/　出力: ${outDate}</div>
  <div class="chips"><span class="chip">${data.events.length} 種目</span><span class="chip">${totalEntrants} 件</span>${data.duplicates.length ? `<span class="chip">重複 ${data.duplicates.length} 名</span>` : ""}</div>
</header>
<div class="controls">
  <div class="ctl-row"><span class="ctl-label">種目</span><button class="tab on" data-ev="all" onclick="pickEv(this.dataset.ev,this)">全種目</button>${eventTabs}</div>
  <div class="ctl-row">
    <span class="ctl-label">性別</span>
    <button class="gtab on" onclick="pickGender('all',this)">全</button>
    <button class="gtab" onclick="pickGender('male',this)">男子</button>
    <button class="gtab" onclick="pickGender('female',this)">女子</button>
    <span class="ctl-label" style="margin-left:8px">並び</span>
    <button class="stab on" onclick="setSort('no',this)">番号順</button>
    <button class="stab" onclick="setSort('furi',this)">ふりがな順</button>
    <label class="dup-toggle"><input type="checkbox" onchange="toggleDup(this)"> 重複のみ</label>
  </div>
  ${legend ? `<div class="ctl-row"><span class="ctl-label">支部</span><div class="legend">${legend}</div></div>` : ""}
</div>
${dupSection}
<div class="events">
${eventSections || '<p class="empty">エントリーがまだありません</p>'}
</div>
<script>
(function(){
  var st = { ev: "all", gender: "all", dupOnly: false, sort: "no" };
  function secs(){ return Array.prototype.slice.call(document.querySelectorAll(".event-section")); }
  function apply(){
    secs().forEach(function(sec){
      var evOk = (st.ev === "all") || (sec.getAttribute("data-ev") === st.ev);
      if (!evOk) { sec.style.display = "none"; return; }
      var vis = 0;
      Array.prototype.slice.call(sec.querySelectorAll("tbody tr")).forEach(function(tr){
        var gOk = (st.gender === "all") || (tr.getAttribute("data-gender") === st.gender);
        var dOk = (!st.dupOnly) || (tr.getAttribute("data-dup") === "1");
        var show = gOk && dOk;
        tr.style.display = show ? "" : "none";
        if (show) vis++;
      });
      sec.style.display = vis > 0 ? "" : "none";
    });
  }
  window.pickEv = function(v, btn){
    st.ev = String(v);
    document.querySelectorAll(".tab").forEach(function(b){ b.classList.toggle("on", b.getAttribute("data-ev") === st.ev); });
    apply();
  };
  window.pickGender = function(g, btn){
    st.gender = g;
    document.querySelectorAll(".gtab").forEach(function(b){ b.classList.remove("on"); });
    if (btn) btn.classList.add("on");
    apply();
  };
  window.toggleDup = function(cb){ st.dupOnly = cb.checked; apply(); };
  window.setSort = function(mode, btn){
    st.sort = mode;
    document.querySelectorAll(".stab").forEach(function(b){ b.classList.remove("on"); });
    if (btn) btn.classList.add("on");
    secs().forEach(function(sec){
      var tb = sec.querySelector("tbody"); if (!tb) return;
      var rows = Array.prototype.slice.call(tb.querySelectorAll("tr"));
      rows.sort(function(a, b){
        if (mode === "furi") return (a.getAttribute("data-furi") || "").localeCompare(b.getAttribute("data-furi") || "", "ja");
        return (parseInt(a.getAttribute("data-no")) || 9999) - (parseInt(b.getAttribute("data-no")) || 9999);
      });
      rows.forEach(function(r){ tb.appendChild(r); });
    });
  };
})();
</script>
</body></html>`;
}

// 進行中(ongoing)の大会はトーナメント表の構造を変更できない(2026-07-17)。
// 従来は管理画面の紙面ビュー(renderPaperBracket)だけのUIガードで、別端末・古いタブ・
// API直叩き・トーナメント管理グリッドからは進行中でも書き換えられた。サーバ側で一律遮断する。
// 対象=構造を変えるルート(生成/抽選/取込/入替/枠設定/配線/シード/削除)。進行そのもの
// (呼出・結果入力・BYE進行)と保護操作(ロック)・氏名同期は対象外。
function blockOngoingBracketEdit(req, res, next) {
  try {
    const t = db.getTournamentMeta(req.params.id);
    if (t && t.status === "ongoing") {
      return res.status(403).json({
        error: "進行中の大会はトーナメント表の構造を変更できません。変更が必要な場合は、大会一覧から進行を一時停止(状態を「予定」へ戻す)してから編集してください。",
        ongoing: true,
      });
    }
  } catch (e) {}
  next();
}

// ═══ 旧・木の直接編集API(案B P8で撤去): 410 Gone ═══════════════════════
// 組合せの正本は割当表(bracket_sheets)に一本化された。木(matches)を直接編集する旧APIは
// 全て「表を編集」(シートops/confirm/patch)に置換済みのため、ここで一律410を返して封鎖する。
// Expressは先に登録したルートが勝つ=下方の旧ハンドラ実装には到達しない(実装の完全削除は次の大掃除で)。
// これにより「matchesの構造書込=シート経由のみ」が経路の数え上げではなく登録順で保証される。
[
  "/api/tournaments/:id/bracket/swap",                 // 選手入替 → シートops(place/モーダル)
  "/api/tournaments/:id/bracket/relink",               // 自由配線 → 廃止(木=割当表の純関数と両立しない)
  "/api/tournaments/:id/bracket/place-entrant",        // 枠へ配置 → シートops(place)
  "/api/tournaments/:id/bracket/set-slot",             // 枠の設定 → シートops(place/clear)
  "/api/tournaments/:id/bracket/set-slot-from-player", // 選手DBから配置 → モーダル(出場追加+place)
  "/api/tournaments/:id/bracket/set-seed-round",       // 登場回戦 → シートops(set_entry_round)
  "/api/tournaments/:id/bracket/swap-match",           // 試合まるごと入替 → シートops(swap×2)
  "/api/tournaments/:id/bracket/add-seed",             // シード追加 → シート(set_size+place+entry_round)
  "/api/tournaments/:id/bracket/promote-seed",         // シード繰り上げ → 同上
].forEach(pth => app.post(pth, requireAdmin, (req, res) => res.status(410).json({
  error: "この操作は「表を編集」(割当表)に統合されました。申込一覧 → 種目タブ → 表を編集 から行ってください。",
  gone: true,
})));

// シード配置でトーナメント生成
// body: { event, regenerate?, entrant_ids? }
app.post("/api/tournaments/:id/bracket/generate", requireAdmin, requireForcedChange, blockOngoingBracketEdit, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  if (bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  const r = db.generateBracket(req.params.id, event, {
    regenerate: req.body?.regenerate !== false,
    entrant_ids: req.body?.entrant_ids || null,
    force: !!req.body?.force,   // 結果入力済み試合がある種目の再生成ガードを越える(運営が確認の上)
  });
  if (r?.error) return res.status(400).json(r);
  db.markSheetDirty(req.params.id, event);   // 旧経路の再生成(共存フック)
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});
// 抽選ドロー: シードを標準位置に固定 + 非シードをランダム抽選(同一所属/地区を分散) → ブラケット凍結。
// body: { event, draw_seed?, separate_by?('team'|'region'|'none'), force?, preview?, drawn_by? }
//   preview=1(query/body): DBを書かず組合せだけ返す(確定前dry_run)。
//   確定(preview無し)は操作担当コード drawn_by 必須(氏名を監査へ残さない)。
// 同じ draw_seed を指定すれば同一結果を再現できる(検証・引き直し用)。結果入力済みは force ガード。
app.post("/api/tournaments/:id/bracket/draw", requireAdmin, requireForcedChange, blockOngoingBracketEdit, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const preview = req.query.preview === "1" || req.body?.preview === true || req.body?.preview === 1;
  const drawnBy = validOperatorCode(req.body?.drawn_by);
  if (!preview && !drawnBy) {
    return res.status(400).json({ error: "操作担当コード(drawn_by)が必要です(英数字・ハイフン・アンダースコア3〜32文字)", needs_drawn_by: true });
  }
  // 確定(非preview)のみ同時作業ガード。preview(dry_run)はDBを書かないので素通し。
  if (!preview && bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  const r = db.drawSingleBracket(req.params.id, event, {
    draw_seed: req.body?.draw_seed,
    separate_by: req.body?.separate_by,
    block_sizes: req.body?.block_sizes,
    force: !!req.body?.force,
    preview,
    drawn_by: drawnBy,
  });
  if (r?.error) return res.status(400).json(r);
  if (!preview) db.markSheetDirty(req.params.id, event);   // 旧経路の抽選確定(共存フック)
  res.json(preview ? r : { ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});
// 進行開始(不戦勝を確定): 抽選で配置・編集した1回戦を確定し、不戦勝(vs BYE)を繰り上げて進行を開始する。
// 抽選ドローは1回戦を「配置するだけ」で自動進行させないため、編集後に運営がこれで進める。
app.post("/api/tournaments/:id/bracket/advance-byes", requireAdmin, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const advanced = db.autoAdvanceByes(req.params.id, event);
  res.json({ ok: true, advanced });
});
// 抽選の事前検査(プリフライト・ポカヨケ)。?event=種目名
app.get("/api/tournaments/:id/bracket/draw-readiness", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.checkDrawReadiness(req.params.id, event));
});
// 組合せ(ブラケット)の現在版。編集UIを開く時に取得し、書込時に base_rev として送る(同時作業の競合検知用)。
app.get("/api/tournaments/:id/bracket/rev", requireAdmin, (req, res) => {
  res.json({ bracket_rev: db.bracketRev(req.params.id, req.query.event || "") });
});
// 書込なしプレビュー: 標準配置(seed+登場回戦)の結果ブラケットを「生成せず」に返す(スーパーシード確認用)。
// DB/Elo/トランザクションに一切触れない。結果入力済みでも現ブラケットを壊さない(non-destructive)。
app.get("/api/tournaments/:id/bracket/preview", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.generateBracket(req.params.id, event, { preview: true });
  if (r && r.error) return res.status(400).json(r);
  res.json(r);   // { preview:true, event, bracket_size, total_rounds, matches:[...] }
});
// 直前の抽選を取り消し、抽選直前のブラケットへ戻す。body: { event }
app.post("/api/tournaments/:id/bracket/undo-draw", requireAdmin, requireForcedChange, blockOngoingBracketEdit, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  if (bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  const r = db.undoDraw(req.params.id, event, { force: !!req.body?.force });
  if (r?.error) return res.status(400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});
// 抽選履歴(監査用・件数とメタのみ)。?event=種目名(省略可)
app.get("/api/tournaments/:id/bracket/draw-log", requireAdmin, (req, res) => {
  res.json(db.getDrawLog(req.params.id, req.query.event || ""));
});
// 確定封印の差分: 抽選確定時の配置から手修正された枠を返す(原配置との突合・可視化)。?event=種目名
app.get("/api/tournaments/:id/bracket/draw-diff", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.getBracketDrawDiff(req.params.id, event));
});
// シード自動提案(Elo rating + 過去成績 achievements → 客観スコア順の候補)。?event=&by=blend|elo|achievements
app.get("/api/tournaments/:id/seed-suggestions", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.suggestSeeds(req.params.id, event, { by: req.query.by }));
});
// 提案を人手確認のうえ一括適用(自動確定はしない)。body: { assignments:[{entrant_id,seed,reason}], by, set_by }
app.post("/api/tournaments/:id/seed-suggestions/apply", requireAdmin, (req, res) => {
  const assignments = req.body?.assignments;
  if (!Array.isArray(assignments)) return res.status(400).json({ error: "assignments が必要です" });
  const source = "auto:" + (req.body?.by || "blend");
  const setBy = validOperatorCode(req.body?.set_by);
  if (!setBy) return res.status(400).json({ error: "操作担当コード(set_by)が必要です" });
  let applied = 0;
  for (const a of assignments) {
    if (!a || !a.entrant_id) continue;
    db.setEntrantSeed(a.entrant_id, a.seed, { source, reason: a.reason || "", by: setBy });
    applied++;
  }
  res.json({ ok: true, applied });
});
// 団体リーグ(総当たり)を生成。body: { event, num_blocks?, assignments?, regenerate?, force? }
const leaguePath = "/api/tournaments/:id/kushiro";
function leagueRequest(req, res) {
  try {
    const result = req.method === "POST" ? db.kushiro.save(req.params.id, req.body) : db.kushiro.read(req.params.id);
    res.set("Cache-Control", "no-store").json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : "リーグの処理に失敗しました" });
  }
}
app.get(leaguePath, requireAdmin, leagueRequest);
app.post(leaguePath, requireAdmin, leagueRequest);

app.post("/api/tournaments/:id/league/generate", requireAdmin, requireForcedChange, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.generateTeamLeague(req.params.id, event, {
    num_blocks: req.body?.num_blocks,
    assignments: req.body?.assignments || null,
    regenerate: req.body?.regenerate !== false,
    force: !!req.body?.force,
  });
  if (r?.error) return res.status(400).json(r);
  res.json(r);
});
// リーグ同率の抽選結果(手動確定順位)の保存(運営限定)。ranks={entrantId: 1..k}。0で解除。
app.post("/api/tournaments/:id/league/tiebreak", requireAdmin, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.setLeagueTiebreak(req.params.id, event, req.body?.ranks);
  if (r?.error) return res.status(400).json(r);
  res.json(r);
});
// トーナメント近接警告の再チェック(手修正後): 同チーム/同支部が番号10以内(釧路支部同士は除外)
app.get("/api/tournaments/:id/bracket/proximity", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.computeBracketProximity(req.params.id, event);
  if (r?.error) return res.status(400).json(r);
  res.json(r);
});
// 名簿(エントリー表)Excel取込: プレビュー(解析のみ・DB非書込)。「男女シングルス」「男女ダブルス」
// シートを行配列に落とし、純関数パーサ(db.parseRosterRows)+支部DB照合(enrichRosterRegions)の結果を返す。
app.post("/api/tournaments/:id/roster/preview", requireAdmin, upload.single("file"), (req, res) => {
  const filePath = req.file && req.file.path;
  try {
    if (!req.file) return res.status(400).json({ error: "ファイルが添付されていません" });
    const XLSX = require("xlsx");
    const wb = XLSX.readFile(filePath);
    // 形式: meibo=大会申込集計(「男女シングルス/男女ダブルス」シート・区分列で種目分け) /
    //       entrylist=タブ=種目のエントリーリスト(区分列なし)。
    // 明示指定を最優先。未指定は「区分」列を持つシートがあれば meibo(=meibo は必ず区分列を持つ・
    // entrylist は持たない=決定的に区別できる。シート名が『シングルス』変種の meibo も正しく判定)。
    let format = req.body && req.body.format;
    if (format !== "meibo" && format !== "entrylist") {
      const hasKubun = wb.SheetNames.some(s => {
        const hdr = (XLSX.utils.sheet_to_json(wb.Sheets[s], { header: 1, defval: "" })[0] || []).map(v => String(v).trim());
        return hdr.includes("区分") && (hdr.includes("氏名") || hdr.includes("氏名1"));
      });
      format = hasKubun ? "meibo" : "entrylist";
    }
    let parsed;
    if (format === "meibo") {
      const sheetRows = (kw) => {
        const n = wb.SheetNames.find(s => s.includes(kw));
        return n ? XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: "" }) : [];
      };
      const singles = sheetRows("シングルス");
      const doubles = sheetRows("ダブルス");
      if (!singles.length && !doubles.length) {
        return res.status(400).json({ error: "「男女シングルス」「男女ダブルス」シートが見つかりません(シート名を確認してください)" });
      }
      parsed = db.parseRosterRows({ singles, doubles });
    } else {
      const sheets = wb.SheetNames.map(n => ({ name: n, rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: "" }) }));
      parsed = db.parseEntryListSheets(sheets);
      if (!parsed.entries.length) {
        return res.status(400).json({ error: "種目シートが見つかりません(タブ名=種目・1行目に「氏名」と「チーム名」のヘッダが必要)" });
      }
    }
    const dbIssues = db.enrichRosterRegions(parsed.entries);
    res.json({ ok: true, format, entries: parsed.entries, issues: parsed.issues.concat(dbIssues), stats: parsed.stats });
  } catch (e) {
    res.status(400).json({ error: "名簿の解析に失敗しました: " + e.message });
  } finally {
    if (filePath) { try { fs.unlinkSync(filePath); } catch (e) {} }
  }
});
// 名簿取込の確定(プレビューで修正済みの entries を受けて entrants を冪等作成)
app.post("/api/tournaments/:id/roster/commit", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  const r = db.importRoster(req.params.id, {
    mode: req.body?.mode, open: req.body?.open === true,
    split_gender: req.body?.split_gender === true,   // direct: 種目名を男子/女子(/混合)に分割
    register_players: req.body?.register_players !== false,   // 既定=初参加を選手DBに登録
    entries: req.body?.entries,
  });
  if (r?.error) return res.status(400).json(r);
  res.json(r);
});
// 予選リーグ→決勝トーナメント通過処理(運営限定)。mode=top(上位N進出)|byrank(順位別T)。
app.post("/api/tournaments/:id/league/playoff", requireAdmin, requireForcedChange, (req, res) => {
  const event = req.body?.event;
  if (!event) return res.status(400).json({ error: "event(予選リーグの種目)が必要です" });
  const r = db.generateLeaguePlayoff(req.params.id, event, {
    mode: req.body?.mode,
    advance_n: req.body?.advance_n,
    force: !!req.body?.force,
  });
  if (r?.error) return res.status(400).json(r);
  // 生成した決勝T/順位別T(新種目)を割当表の正本に載せる(案B P7)。migrateBracketSheets は
  // シート未作成の種目だけを冪等に拾い、標準配線なので「第1版(移行)」として即confirmedになる
  // =進行中の大会でも決勝Tに版スタンプ付き印刷がそのまま使える。
  try { db.migrateBracketSheets(req.params.id); } catch (e) {}   // この大会だけ移行(全大会スキャンを避ける・案B 2-5)
  res.json(r);
});
// 釧路リーグ: 前回大会の各部順位から今回の部を提案(運営限定)。
// ?prev=<前回大会id>&prev_event=<前回の団体種目名>&event=<今回の団体種目名>&promote_top=&relegate_from=
app.get("/api/tournaments/:id/league/promotion-suggest", requireAdmin, (req, res) => {
  const event = req.query.event;
  const prev = req.query.prev;
  const prevEvent = req.query.prev_event || event;
  if (!event) return res.status(400).json({ error: "event(今回の団体種目)が必要です" });
  if (!prev) return res.status(400).json({ error: "prev(前回大会id)が必要です" });
  const currentEntrants = db.getEntrants(req.params.id, event) || [];
  const r = db.computePromotionSuggestion(prev, prevEvent, currentEntrants,
    { promote_top: req.query.promote_top, relegate_from: req.query.relegate_from });
  res.json({ event, prev, prev_event: prevEvent, ...r });
});
// 過去の団体リーグ大会一覧(前回大会の選択用・運営限定)。当大会自身は除外。
app.get("/api/tournaments/:id/league/previous-candidates", requireAdmin, (req, res) => {
  const cur = req.params.id;
  const list = (db.getTournaments() || [])
    .filter(t => t.id !== cur)
    .map(t => ({ id: t.id, name: t.name, date: t.date }))
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  res.json(list);
});
// 団体リーグの順位表+対戦結果(公開・PIIなし)。?event=&block= 。block 省略で全ブロック。
function sendStandings(req, res) {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const block = req.query.block || undefined;
  res.json({ event, block: block || null,
    standings: db.computeLeagueStandings(req.params.id, event, block),
    matches: db.getLeagueMatchResults(req.params.id, event, block) });
}
app.get("/api/public/tournaments/:id/standings", requirePublicTournament, sendStandings);
app.put("/api/entrants/:id", requireAdmin, (req, res) => {
  const saved = db.withEntryChangeTransaction(() => {
    const cur = db.getEntrant(req.params.id);
    if (cur && occStale(cur, req.body)) return { conflict: cur };
    const entrant = db.updateEntrant(req.params.id, stripOcc(req.body) || {});
    const change = entrant && db.recordAdminEntrantChange(cur, entrant, {notifyOffice:mailer.isEnabled() ? "enabled" : "disabled"});
    return { entrant, change };
  });
  if (saved.conflict) return sendConflict(res, saved.conflict);
  if (!saved.entrant) return res.status(404).json({ error: "エントリーが見つかりません" });
  backupFromChange(saved.change);
  res.json(saved.entrant);
});
// 枠の編集グリッドのDB検索編集: 既存 entrant のメンバー(本人/相方)を選手マスタにリンク上書き。
app.post("/api/entrants/:id/member-from-player", requireAdmin, (req, res) => {
  const b = req.body || {};
  const r = db.setEntrantMemberFromPlayer(req.params.id, !!b.is_partner, b.player_id, { applyNameMatches: !!b.apply_name_matches });
  if (r && r.error) return res.status(400).json(r);
  const e = db.getEntrant(req.params.id);
  res.json({ ...r, bracket_rev: e ? db.bracketRev(e.tournament_id, e.event) : null });
});
app.delete("/api/entrants/:id", requireLedgerOwner, (req, res) => {
  // 組合せ画面からの削除は base_rev(クエリ)で楽観ロック。entrant 削除は配置枠も書き換えるため、
  // 他端末が抽選/組合せを変更済みなら 409 で弾く。base_rev 未指定(従来の一覧からの削除)は通す。
  const saved = db.withEntryChangeTransaction(() => {
    const entrant = db.getEntrant(req.params.id);
    if (entrant && req.query && req.query.base_rev && bracketRevStale(entrant.tournament_id, entrant.event, req.query)) {
      return { entrant, conflict: true };
    }
    db.deleteEntrant(req.params.id);
    const change = entrant && db.recordAdminEntrantChange(entrant, null, {notifyOffice:mailer.isEnabled() ? "enabled" : "disabled"});
    return { entrant, change };
  });
  const e = saved.entrant;
  if (saved.conflict) return sendBracketConflict(res, e.tournament_id, e.event);
  backupFromChange(saved.change);
  res.json({ ok: true, bracket_rev: e ? db.bracketRev(e.tournament_id, e.event) : null });
});
// マスタDBへのリンク
app.put("/api/entrants/:id/link", requireAdmin, (req, res) => {
  const { player_id, is_partner } = req.body || {};
  const e = db.linkEntrantToPlayer(req.params.id, player_id || null, !!is_partner);
  res.json(e);
});
// 選手番号 (大会固有・左右別) を手動設定
app.put("/api/entrants/:id/bracket-number", requireAdmin, (req, res) => {
  const e = db.setEntrantBracketNumber(
    req.params.id,
    parseInt(req.body?.number) || 0,
    (req.body?.side === "R" ? "R" : (req.body?.side === "L" ? "L" : ""))
  );
  if (!e) return res.status(404).json({ error: "エントリーが見つかりません" });
  res.json(e);
});
// マスタDBにリンクすべき選手の提案
app.get("/api/entrants/:id/suggest-player", requireAdmin, (req, res) => {
  const e = db.getEntrant(req.params.id);
  if (!e) return res.status(404).json({ error: "エントリーが見つかりません" });
  const target = req.query.partner === "1"
    ? db.suggestPlayerForEntrant(e.partner_name, e.partner_team)
    : db.suggestPlayerForEntrant(e.name, e.team);
  res.json({ suggested: target || null });
});
// マスタDBに新規作成してリンク
app.post("/api/entrants/:id/create-player", requireAdmin, (req, res) => {
  const player = db.createPlayerFromEntrant(req.params.id, !!req.body?.is_partner);
  if (!player) return res.status(400).json({ error: "選手作成に失敗" });
  res.json(player);
});
// 組合せ表 Excel アップロード → Node.js パーサー (旧 Python 版から移行)
// /entrants/upload-excel と同等のロジックを kumiawase エンドポイントでも提供
app.post("/api/tournaments/:id/kumiawase/upload",
  requireLedgerOwner, upload.single("file"), requireUploadChange, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ファイルが添付されていません" });
  const filePath = req.file.path;
  const event = req.body.event || "";
  const mode = req.body.mode || "";  // 互換性保持 (未使用)
  const sheet = req.body.sheet || "";
  const dryRun = req.body.dry_run === "1" || req.body.dry_run === "true";
  const format = req.body.format;
  const originalName = (req.file.originalname || "").toLowerCase();
  const isPdf = originalName.endsWith(".pdf") || req.file.mimetype === "application/pdf";
  // 登録団体マスタ(正規化済み)を各パーサへ渡し、団体名を氏名に誤判定しない(発生源で抑止)。
  let regTeams = [];
  try { regTeams = db.registeredTeamNormalizedList() || []; } catch (e) { regTeams = []; }

  // PDF 経由
  if (isPdf) {
    if (!pdfParser || !pdfParser.parseWorkbook) {
      try { fs.unlinkSync(filePath); } catch {}
      return res.status(500).json({ error: "PDF パーサーが利用できません" });
    }
    try {
      const data = await pdfParser.parseWorkbook(filePath, {
        formatHint: format && ["singles", "doubles", "team"].includes(format) ? format : null,
        eventHint: event || null,
        registeredTeams: regTeams,
      });
      try { fs.unlinkSync(filePath); } catch {}
      if (data.error) return res.status(400).json(data);
      const conflict = db.bracketImportConflict(data);
      if (conflict) return res.status(400).json(conflict);
      // PDF も単一ブラケット/{brackets:[...]} 形状を返し legacy 描画になるため notices は付けない(#268 と同じ判断)。
      if (dryRun) return res.json({ preview: data, message: "解析プレビュー (まだ取込されていません)" });
      data.regenerate = true;
      data.auto_link_to_players = true;
      data.placement = "as_drawn"; // 取り込んだ表通りに対戦を固定配置 (再シードしない)
      const r = db.importBracket(req.params.id, data, { require_review: true });
      return res.json({ ...r, source: "kumiawase_chart", used_parser: "parse_pdf_bracket.js" });
    } catch (e) {
      try { fs.unlinkSync(filePath); } catch {}
      return res.status(500).json({
        error: "PDF 解析失敗: " + e.message,
        hint: "画像PDF (スキャン) は読み取れません。Excel またはテキストPDFをご利用ください。",
      });
    }
  }

  // Excel 経由: 主系統=Python 罫線パーサー(openpyxl) / 副系統=JS seed-list / 最終=旧 parse_ktta_bracket。
  // チェーンは parseExcelChain に集約(申込Excel取込 upload-excel と共用)。source は組合せ表取込の識別用。
  try {
    const chain = await parseExcelChain(filePath, { sheet, event, format, regTeams });
    applyRosterCrossCheck(filePath, chain);   // 名簿突合(取りこぼし/過大/表記揺れ)を警告に追加
    const source = chain.kind === "data" ? "kumiawase_chart" : "kumiawase_seedlist";
    return sendChainResult(res, req.params.id, filePath, chain, {
      dryRun,
      importOpts: { regenerate: true, auto_link_to_players: true, auto_create_players: true, placement: "as_drawn" },
      source,
    });
  } catch (e) {
    try { fs.unlinkSync(filePath); } catch {}
    return res.status(500).json({ error: "Excel 解析失敗: " + e.message });
  }
});

// Excel/PDF 直接アップロード → 解析 → 出場選手取込 (ワンステップ)
// 新版: Node.js 製パーサー (Python 依存ゼロ)
let kttaParser = null;
let pdfParser = null;
let templateParser = null;
let templateBuilder = null;
let seedListParser = null;
try {
  kttaParser = require("./tools/parse_ktta_bracket.js");
} catch (e) {
  console.warn("[startup] parse_ktta_bracket.js のロード失敗:", e.message);
}
try {
  // 実データ駆動の新パーサー (#268): シングルス/ダブルス 4種目で実測100%。Excel取込の主系統。
  seedListParser = require("./tools/parse_bracket_seedlist.js");
} catch (e) {
  console.warn("[startup] parse_bracket_seedlist.js のロード失敗:", e.message);
}
try {
  pdfParser = require("./tools/parse_pdf_bracket.js");
} catch (e) {
  console.warn("[startup] parse_pdf_bracket.js のロード失敗:", e.message);
}
try {
  templateParser = require("./tools/parse_template_bracket.js");
  templateBuilder = require("./tools/build_bracket_template.js");
} catch (e) {
  console.warn("[startup] テンプレ パーサーのロード失敗:", e.message);
}

// ── Python 罫線パーサー(tools/bracket_parser, openpyxl) の可用性プローブ ──
// 組合せ表取込の主系統(#268 昇格)。本番に python3/openpyxl が無くても JS 主系統で
// 無停止運用するため、プロセス内で一度だけ可用性を検査して結果をキャッシュする。
// テスト/運用で強制 off にしたいときは KTTA_DISABLE_PYTHON_PARSER=1。
let _pyParserAvail = null; // null=未検査 / true|false=検査済み
function pythonParserEnv() {
  const env = Object.assign({}, process.env);
  const paths = [path.join(__dirname, "tools"), path.join(__dirname, ".python-packages")];
  env.PYTHONPATH = paths.join(path.delimiter) + (env.PYTHONPATH ? path.delimiter + env.PYTHONPATH : "");
  return env;
}
async function pythonParserAvailable() {
  if (process.env.KTTA_DISABLE_PYTHON_PARSER === "1") return false;
  if (_pyParserAvail !== null) return _pyParserAvail;
  try {
    const r = await runChild("python3", ["-c", "import openpyxl, bracket_parser"], { env: pythonParserEnv(), timeoutMs: 8000 });
    _pyParserAvail = r.code === 0;
  } catch { _pyParserAvail = false; }
  console.log(`[startup] Python 罫線パーサー(bracket_parser): ${_pyParserAvail ? "利用可能 → 組合せ表取込の主系統" : "利用不可 → JS 主系統にフォールバック"}`);
  return _pyParserAvail;
}

// Excel を主系統(Python 罫線)→副系統(JS seed-list)→最終FB(旧 parse_ktta_bracket)の順で解析し、
// 正規化した結果を返す共通チェーン。res/DB/unlink は一切触らない(組合せ表取込と申込Excel取込で共用)。
// 返り値 kind:
//   'events' : { events:[{event,format,players,notices}], used_parser }  — Python/JS 主系統(events[] 形状)
//   'data'   : { data, used_parser }                                     — 旧ktta(単一/{brackets:[]} 形状・legacy描画)
//   'none'   : どのパーサも種目を取れなかった(呼び元でエラー応答)
async function parseExcelChain(filePath, { sheet, event, format, regTeams } = {}) {
  const fmtHint = ["singles", "doubles", "team"].includes(format) ? format : null;
  const rt = regTeams || [];

  // JS seed-list パーサーで解析(複数種目シートを sheetSections で分割)。events[] を返す。
  const jsParse = () => {
    if (!(seedListParser && seedListParser.parseSeedList)) return [];
    try {
      const parsed = seedListParser.parseSeedList(filePath, {
        sheet: sheet || null,
        eventHint: (sheet && event) ? event : null,
        formatHint: (sheet && fmtHint) ? fmtHint : null,
        registeredTeams: rt,
      });
      return (parsed.events || []).filter((ev) => (ev.players || []).length >= 2);
    } catch (e) {
      console.warn("[parseExcelChain] seed-list parse failed:", e.message);
      return [];
    }
  };

  // ── 主系統: Python 罫線パーサー ──
  // openpyxl はセル罫線を読めるため組合せ表(両山トーナメント)の構造復元に最も強い。
  if (await pythonParserAvailable()) {
    try {
      const pyEnv = pythonParserEnv();
      try { const j = JSON.stringify(rt); if (j.length < 60000) pyEnv.KTTA_REGISTERED_TEAMS = j; } catch (e) {}
      const pyArgs = ["-m", "bracket_parser", filePath];
      if (sheet) {
        pyArgs.push("--sheet", sheet);
        if (event) pyArgs.push("--event", event);
        if (fmtHint) pyArgs.push("--format", fmtHint);
      }
      const pyRes = await runChild("python3", pyArgs, { env: pyEnv });   // #20: タイムアウト/出力上限つき
      let parsed = null;
      if (pyRes.code === 0 && pyRes.out) { try { parsed = JSON.parse(pyRes.out); } catch { parsed = null; } }
      const pyEvents = (parsed && !parsed.error ? (parsed.events || []) : [])
        .filter((ev) => (ev.players || []).length >= 2);
      if (pyEvents.length) {
        // Python が複数種目シートを1種目に潰していないか検査。潰していて(種目名が2種目を結合)、
        // かつ JS がそのシートを複数種目に分割できるなら JS を採用(ペア/所属/件数の崩れを回避)。
        if (pyEvents.some((e) => importQuality.isMergedEventName(e.event))) {
          const jsEvents = jsParse();
          if (jsEvents.length > pyEvents.length) {
            importQuality.annotateEvents(jsEvents);
            return { kind: "events", events: jsEvents, used_parser: "parse_bracket_seedlist.js (複数種目シート分割)" };
          }
        }
        importQuality.annotateEvents(pyEvents);   // 主系統にも品質警告を後付け(#268 逆転解消)
        return { kind: "events", events: pyEvents, used_parser: "bracket_parser (python)" };
      }
    } catch (e) {
      console.warn("[parseExcelChain] python bracket_parser failed, JS へフォールバック:", e.message);
    }
  }

  // ── 副系統: JS seed-list パーサー ──
  {
    const events = jsParse();
    if (events.length) {
      importQuality.annotateEvents(events);   // seed-list 側は buildEvent で既に付与済み(type単位で重複回避)
      return { kind: "events", events, used_parser: "parse_bracket_seedlist.js" };
    }
  }

  // ── 最終FB: 旧 parse_ktta_bracket (テンプレ/特殊形式向け) ──
  // events[] ではなく単一ブラケット {players,type}/{brackets:[]} 形状。admin では legacy 描画(notices非対応)。
  if (kttaParser && kttaParser.parseWorkbook) {
    const data = kttaParser.parseWorkbook(filePath, {
      formatHint: fmtHint,
      eventHint: event || null,
      sheet: sheet || null,
      allSheets: !sheet,
      verbose: false,
    });
    return { kind: "data", data, used_parser: "parse_ktta_bracket.js" };
  }

  return { kind: "none" };
}

// chain(events 形状)に対し、同じブック内の名簿と突合した警告を後付けする。
// 名簿読取・突合の失敗は握りつぶす(取込・プレビューは絶対に止めない)。events 以外は素通し。
function applyRosterCrossCheck(filePath, chain) {
  if (!chain || chain.kind !== "events") return chain;
  try {
    const roster = rosterReader.extractRoster(filePath, {});
    if (roster && !roster.error && roster.entries && roster.entries.length) {
      importQuality.crossCheck(chain.events, roster.entries);
    }
  } catch (e) {
    console.warn("[roster] 名簿突合に失敗(取込は継続):", e.message);
  }
  return chain;
}

// parseExcelChain の結果を HTTP 応答へ変換する共通処理(組合せ表取込/申込Excel取込で共用)。
// dryRun 時はプレビューを返し(取込まない)、そうでなければ取込む。filePath の unlink はここで行う。
//   opts.dryRun     : プレビューのみ
//   opts.importOpts : db.importBracket へ渡す取込オプション(regenerate/auto_link 等)
//   opts.source     : 応答の source ラベル(任意)
function sendChainResult(res, tid, filePath, chain, { dryRun, importOpts, source } = {}) {
  const done = () => { try { fs.unlinkSync(filePath); } catch {} };
  if (chain.kind === "events") {
    const events = chain.events;
    // この経路は種目ごとに保存するため、分割する前に重複を調べる。
    const conflict = db.bracketImportConflict({ brackets: events });
    if (conflict) { done(); return res.status(400).json(conflict); }
    if (dryRun) {
      done();
      return res.json({
        preview: { events: events.map((e) => ({ event: e.event, format: e.format, count: e.players.length, players: e.players, notices: e.notices || [] })) },
        message: `解析プレビュー: ${events.length}種目 / 計${events.reduce((s, e) => s + e.players.length, 0)}人 (まだ取込されていません)`,
        used_parser: chain.used_parser,
      });
    }
    const imported = [];
    for (const ev of events) {
      const r = db.importBracket(tid, Object.assign({
        format: "tabletennis-seed-list-v1", event: ev.event, players: ev.players,
      }, importOpts), { require_review: true });
      imported.push({ event: ev.event, format: ev.format, count: ev.players.length, notices: ev.notices || [], result: r });
    }
    done();
    const out = { ok: true, used_parser: chain.used_parser, imported };
    if (source) out.source = source;
    return res.json(out);
  }
  if (chain.kind === "data") {
    const data = chain.data;
    done();
    if (data.error) return res.status(400).json({ ...data, used_parser: chain.used_parser });
    const conflict = db.bracketImportConflict(data);
    if (conflict) return res.status(400).json(conflict);
    if (dryRun) return res.json({ preview: data, message: "解析プレビュー (まだ取込されていません)", used_parser: chain.used_parser });
    Object.assign(data, importOpts);
    const r = db.importBracket(tid, data, { require_review: true });
    const out = { ...r, used_parser: chain.used_parser };
    if (source) out.source = source;
    return res.json(out);
  }
  // どのパーサも利用できなかった
  done();
  return res.status(500).json({ error: "Excel パーサーが利用できません" });
}

// テンプレ Excel ダウンロード
app.get("/api/templates/bracket-import.xlsx", (req, res) => {
  if (!templateBuilder || !templateBuilder.buildTemplateBuffer) {
    return res.status(500).json({ error: "テンプレ生成モジュール未ロード" });
  }
  try {
    const buf = templateBuilder.buildTemplateBuffer({
      tournament_name: req.query.name || "釧路選手権大会 (記入例)",
      event: req.query.event || "一般男子シングルス",
      bracket_size: parseInt(req.query.size) || 64,
    });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("トーナメント取込テンプレート", null, "xlsx"), "bracket-import.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.end(buf);
  } catch (e) {
    res.status(500).json({ error: "テンプレ生成失敗: " + e.message });
  }
});

app.post("/api/tournaments/:id/entrants/upload-excel",
  requireLedgerOwner, upload.single("file"), requireUploadChange, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ファイルが添付されていません" });
  const xlsxPath = req.file.path;
  const regenerate = req.body.regenerate === "1" || req.body.regenerate === "true";
  const autoLink = req.body.auto_link !== "0" && req.body.auto_link !== "false";
  const dryRun = req.body.dry_run === "1" || req.body.dry_run === "true";
  const format = req.body.format;
  const eventHint = req.body.event || "";
  const originalName = (req.file.originalname || "").toLowerCase();
  const isPdf = originalName.endsWith(".pdf") || req.file.mimetype === "application/pdf";
  // 登録団体マスタ(正規化済み)を各パーサへ渡し、団体名を氏名に誤判定しない(組合せ表取込と同じ扱い)。
  let regTeams = [];
  try { regTeams = db.registeredTeamNormalizedList() || []; } catch (e) { regTeams = []; }

  // ── 1a. PDF パーサー (テキストPDFのみ) ──
  if (isPdf) {
    if (!pdfParser || !pdfParser.parseWorkbook) {
      try { fs.unlinkSync(xlsxPath); } catch {}
      return res.status(500).json({ error: "PDF パーサーが利用できません" });
    }
    try {
      const data = await pdfParser.parseWorkbook(xlsxPath, {
        formatHint: format && ["singles", "doubles", "team"].includes(format) ? format : null,
        eventHint: eventHint || null,
        registeredTeams: regTeams,
      });
      try { fs.unlinkSync(xlsxPath); } catch {}
      if (data.error) {
        return res.status(400).json({ ...data, used_parser: "parse_pdf_bracket.js" });
      }
      const conflict = db.bracketImportConflict(data);
      if (conflict) return res.status(400).json(conflict);
      // PDF は {brackets,type} 形状で legacy 描画のため notices 非対象(#268 と同判断)。
      if (dryRun) return res.json({ preview: data, message: "解析プレビュー (まだ取込されていません)", used_parser: "parse_pdf_bracket.js" });
      data.regenerate = regenerate;
      data.auto_link_to_players = autoLink;
      const r = db.importBracket(req.params.id, data, { require_review: true });
      return res.json({ ...r, used_parser: "parse_pdf_bracket.js" });
    } catch (e) {
      console.error("[parser] PDF parser failed:", e);
      try { fs.unlinkSync(xlsxPath); } catch {}
      return res.status(500).json({
        error: "PDF パーサー失敗: " + e.message,
        hint: "画像PDF (スキャンしたもの) は読み取れません。Excel または テキスト形式のPDF をお試しください。",
        used_parser: "parse_pdf_bracket.js",
      });
    }
  }

  // ── 1b-pre. テンプレ判定 (「設定」+「組合せ」シートあり) ──
  // 取込テンプレを優先試行 → 位置情報を正確に反映
  if (templateParser && templateParser.parseTemplate) {
    try {
      const XLSX = require("xlsx");
      const wb = XLSX.readFile(xlsxPath, { cellStyles: false });
      const hasTemplate = wb.SheetNames.includes("設定") && wb.SheetNames.includes("組合せ");
      if (hasTemplate) {
        const data = templateParser.parseTemplate(xlsxPath);
        try { fs.unlinkSync(xlsxPath); } catch {}
        if (data.error) {
          return res.status(400).json({ ...data, used_parser: "parse_template_bracket.js" });
        }
        const conflict = db.bracketImportConflict(data);
        if (conflict) return res.status(400).json(conflict);
        // テンプレは位置情報を正確に持つため最優先。legacy 描画のため notices 非対象。
        if (dryRun) return res.json({ preview: data, message: "解析プレビュー (まだ取込されていません)", used_parser: "parse_template_bracket.js" });
        data.regenerate = regenerate;
        data.auto_link_to_players = autoLink;
        const r = db.importBracket(req.params.id, data, { require_review: true });
        return res.json({ ...r, used_parser: "parse_template_bracket.js" });
      }
    } catch (e) {
      console.warn("[parser] テンプレ判定失敗、汎用パーサーへフォールバック:", e.message);
    }
  }

  // ── 汎用 Excel: 組合せ表取込と同一チェーン(Python 主系統 → JS seed-list → 旧ktta)に統一。──
  // 以前はこの経路だけ 旧ktta→旧jtta.py で、同じファイルでも入口により読取精度が変わっていた(#268 後始末)。
  try {
    const chain = await parseExcelChain(xlsxPath, { sheet: null, event: eventHint, format, regTeams });
    applyRosterCrossCheck(xlsxPath, chain);   // 名簿突合(取りこぼし/過大/表記揺れ)を警告に追加
    return sendChainResult(res, req.params.id, xlsxPath, chain, {
      dryRun,
      // 直接取込(非dryRun)時は申込フォーム側のチェックボックス(置換/自動連携)を尊重しつつ、
      // 紙の並び固定・未登録選手の自動作成は組合せ表取込と揃える。
      importOpts: { regenerate, auto_link_to_players: autoLink, auto_create_players: true, placement: "as_drawn" },
    });
  } catch (e) {
    try { fs.unlinkSync(xlsxPath); } catch {}
    return res.status(500).json({ error: "Excel 解析失敗: " + e.message });
  }
});

// バリデーション (重複/欠落検出)
app.get("/api/tournaments/:id/entrants/validate", requireAdmin, (req, res) => {
  res.json(db.validateEntrants(req.params.id, req.query.event || ""));
});
// 所属相違の解決: 同一人物としてマスタDBの所属を更新 (#192)
app.post("/api/entrants/:id/resolve-branch", requireAdmin, (req, res) => {
  const { player_id, new_team } = req.body || {};
  if (!player_id) return res.status(400).json({ error: "player_id が必要です" });
  const r = db.resolveBranchChange(req.params.id, player_id, new_team);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// 申込統計は管理者専用。フォームの連絡先を統計レスポンスへ含めない。
// チームDBの管理API。出場時点の所属と選手の所属歴を使ったチーム戦力を返し、帳票にも利用する。
app.get("/api/admin/team-ledger", requireAdmin, async (req,res,next)=>{
  res.set("Cache-Control","private, no-store");
  try {
    const report = await db.teamLedger(req.query);
    if (report.error) return res.status(400).json(report);
    if (req.query.format && (report.summary || report.candidates)) {
      const { exportTeam } = require("./lib/team-report");
      return await exportTeam(res, report, req.query.format);
    }
    res.json(report);
  } catch (error) { next(error); }
});
const entryStatistics = require("./lib/entry-statistics");
// 申込実績・参加費・前年比を管理者に返す。帳票の取得と原資料に基づく修正は下の専用ルートで扱う。
app.get("/api/admin/entry-statistics", requireAdmin, (req,res)=>{
  res.set("Cache-Control","no-store");
  const r = req.query.scope === "annual"
    ? entryStatistics.buildAnnualStatistics(db, req.query.year, { part: req.query.part })
    : entryStatistics.buildStatistics(db, String(req.query.tournament_id || ""), { part: req.query.part });
  res.status(r.error ? r.status || 400 : 200).json(r);
});
app.put("/api/admin/entry-statistics/:id/settings",requireAdmin,(req,res)=>{
  const r=entryStatistics.saveSettings(db,req.params.id,req.body||{});res.status(r.error?r.status||400:200).json(r);
});
app.get("/api/admin/entry-statistics/:id/export.xlsx",requireAdmin,(req,res)=>{
  try {
    const statistics=entryStatistics.buildStatistics(db,req.params.id);if(statistics.error)return res.status(statistics.status||400).json(statistics);
    const data=db.getEntryExport(req.params.id);data.statistics=statistics;data.normalized_entries=statistics.normalized_entries;data.people=statistics.people;
    const byId=new Map(data.normalized_entries.map(e=>[e.id,e]));for(const row of [...data.groups.flatMap(g=>g.entries),...data.review])row.people=byId.get(row.id)?.people||[];
    res.set({"Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","Content-Disposition":files.attachment(files.file("申込統計", statistics.tournament, "xlsx"), "entry-statistics.xlsx"),"Cache-Control":"no-store"}).end(entryWorkbook.buildEntryWorkbook(data));
  }catch(e){res.status(500).json({error:"申込統計Excelを生成できませんでした"});}
});
app.get("/api/admin/entry-statistics/:id/group/:groupId/export.xlsx",requireAdmin,(req,res)=>{
  try {
    const statistics=entryStatistics.buildStatistics(db,req.params.id);
    if(statistics.error)return res.status(statistics.status||400).json(statistics);
    const workbook=entryWorkbook.buildGroupStatisticsWorkbook(statistics,req.params.groupId);
    if(!workbook)return res.status(404).json({error:"申込団体が見つかりません"});
    const group = statistics.groups.find(g => g.id === req.params.groupId);
    res.set({"Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","Content-Disposition":files.attachment(files.file("団体別申込統計", statistics.tournament, "xlsx", group.name), "entry-statistics-group.xlsx"),"Cache-Control":"no-store"}).end(workbook);
  }catch(e){res.status(500).json({error:"団体別統計Excelを生成できませんでした"});}
});
app.get("/api/admin/entry-statistics/:id/corrections.xlsx",requireAdmin,(req,res)=>{
  const source=db.getEntryStatisticsSource(req.params.id);if(source.error)return res.status(404).json(source);
  source.normalized_entries=source.entries;
  const {buildCorrectionWorkbook}=require("./lib/entry-correction-workbook");
  res.set({"Content-Type":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","Content-Disposition":files.attachment(files.file("申込統計修正用", source.tournament, "xlsx"), "entry-corrections.xlsx"),"Cache-Control":"no-store"}).end(buildCorrectionWorkbook(source));
});
const entryCorrectionsUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024}}).single("file");
app.post("/api/admin/entry-statistics/:id/corrections/read",requireLedgerOwner,entryCorrectionsUpload,(req,res)=>{
  if(!req.file)return res.status(400).json({error:"修正Excelを選んでください"});
  try{
    const {parseCorrectionWorkbook}=require("./lib/entry-correction-workbook");
    const parsed=parseCorrectionWorkbook(req.file.buffer);if(parsed.error)return res.status(400).json(parsed);
    if(parsed.tournament_id!==req.params.id)return res.status(400).json({error:"別の大会の修正Excelです"});
    const changes=parsed.changes||[];if(!changes.length)return res.json({ok:true,preview:true,count:0,changes:[]});const result=db.applyEntryStatisticsCorrections(req.params.id,changes,{preview:true});
    res.status(result.error?result.status||400:200).json(result);
  }catch(e){res.status(400).json({error:"修正Excelを読み取れませんでした。最新のテンプレートを使ってください"});}
});
app.post("/api/admin/entry-statistics/:id/corrections",(req,res,next)=>{
  const single = Array.isArray(req.body?.changes) && req.body.changes.length === 1;
  return (single ? requireAdmin : requireLedgerOwner)(req,res,next);
},(req,res,next)=>{
  if (req.body?.preview === true || req.body?.dry_run) return next();
  if (req.body?.changes?.length === 1) return backupBeforeBulk(req,res,next);
  return requireCriticalOwner(req, res, () => backupBeforeBulk(req,res,next));
},(req,res)=>{
  const r=db.applyEntryStatisticsCorrections(req.params.id,req.body?.changes,{preview:req.body?.preview===true||!!req.body?.dry_run});
  res.set("Cache-Control","no-store");res.status(r.error?r.status||400:200).json(r);
});

// ─── 集計表 Excel 出力 ───
app.get("/api/tournaments/:id/aggregation.xlsx", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    // 確定出場のみを集計し、承認待ちは確認用シートへ分ける。
    const data = db.getEntryExport(req.params.id);
    if (data.error) return res.status(404).json(data);
    if (!data.groups.length && !data.review.length) return res.status(400).json({ error: "申込がまだありません" });
    const statistics = entryStatistics.buildStatistics(db,req.params.id);
    data.statistics=statistics;data.normalized_entries=statistics.normalized_entries;data.people=statistics.people;
    const byId=new Map((data.normalized_entries||[]).map(e=>[e.id,e]));
    for(const row of [...data.groups.flatMap(g=>g.entries),...data.review])row.people=byId.get(row.id)?.people||[];
    const buf = entryWorkbook.buildEntryWorkbook(data);
    // バイナリ転送用に厳格な設定 (圧縮無効・キャッシュ無効・正確な長さ)
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("申込集計", tournament, "xlsx"), "aggregation.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);  // send() でなく end() で確実にバイナリ送信
  } catch (e) {
    console.error("aggregation.xlsx error:", e);
    res.status(500).json({ error: "集計表生成失敗: " + e.message });
  }
});

// ─── 領収書 一括 Excel 出力 (1団体=1シート) ───
app.get("/api/tournaments/:id/receipts.xlsx", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const entrants = db.getEntrants(req.params.id);
    if (!entrants.length) return res.status(400).json({ error: "出場選手が未登録です" });
    const fees = {};
    ["team_male","team_female","doubles_male","doubles_female",
     "mixed_male","mixed_female","singles_male","singles_female",
     "bento","party"].forEach(k => {
      if (req.query[k] !== undefined) fees[k] = parseInt(req.query[k]) || 0;
    });
    const buf = reports.buildReceiptsXlsx(tournament, entrants, {
      fees,
      issuer: req.query.issuer || "釧路卓球協会",
      president: req.query.president || "会長  山本 満",
    });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("領収書", tournament, "xlsx"), "receipts.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);
  } catch (e) {
    console.error("receipts.xlsx error:", e);
    res.status(500).json({ error: "領収書生成失敗: " + e.message });
  }
});

// ─── リーグ順位表 (星取マトリクス) Excel 出力 ───
// 画面の順位表(TT.leagueTableEl)と同一定義。?event= で1種目に絞れる(未指定=全リーグ種目)。
app.get(["/api/tournaments/:id/standings.xlsx", leaguePath+"/standings.xlsx"], requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    // リーグ(league_block あり)の種目を列挙(公開 standings API と同じ判定)
    const events = /\/kushiro\/standings/i.test(req.path) ? ["くしろリーグ 団体戦"]
      : req.query.event ? [String(req.query.event)] : db.listLeagueEvents(req.params.id);
    if (!events.length) return res.status(400).json({ error: "リーグ戦(総当たり)の種目がありません" });
    const standingsByEvent = {}, matchesByEvent = {};
    for (const ev of events) {
      const st = db.computeLeagueStandings(req.params.id, ev);   // 全ブロック形 {A:[...]}
      if (!st || !Object.keys(st).length) continue;
      standingsByEvent[ev] = st;
      matchesByEvent[ev] = db.getLeagueMatchResults(req.params.id, ev);
    }
    if (!Object.keys(standingsByEvent).length) return res.status(400).json({ error: "リーグ戦の対戦がまだありません" });
    const buf = reports.buildStandingsXlsx(tournament, standingsByEvent, matchesByEvent);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("リーグ順位表", tournament, "xlsx", req.query.event), "standings.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);
  } catch (e) {
    console.error("standings.xlsx error:", e);
    res.status(500).json({ error: "順位表生成失敗: " + e.message });
  }
});

// ─── 対戦票 (審判用記録票) 一括 Excel 出力 ───
app.get("/api/tournaments/:id/match-cards.xlsx", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const matches = db.getMatchesByTournament(req.params.id) || [];
    if (!matches.length) {
      return res.status(400).json({
        error: "試合データがありません。先にトーナメント表を取込んでください。",
      });
    }
    const entrants = db.getEntrants(req.params.id) || [];
    const buf = reports.buildMatchCardsXlsx(tournament, matches, entrants, {
      only_playable: req.query.include_bye !== "1",
    });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("対戦票", tournament, "xlsx"), "match-cards.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);
  } catch (e) {
    console.error("match-cards.xlsx error:", e);
    res.status(500).json({ error: "対戦票生成失敗: " + e.message });
  }
});

// ─── トーナメント表(両山)Excel 出力 — 抽選結果を手修正・印刷できる形で書き出す ───
// ?event=種目名 で1種目に絞れる(未指定=全ブラケット種目を別シートで)。
// ブラケットは公開閲覧データ(選手名/所属/シード)なので、運営版と公開読取版の両方を用意。
function _sendBracketXlsx(req, res) {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const matches = (db.getMatchesByTournament(req.params.id) || []).filter(m => m.bracket_round != null);
    if (!matches.length) {
      return res.status(400).json({ error: "トーナメント表がありません。先に抽選/生成してください。" });
    }
    const entrants = db.getEntrants(req.params.id) || [];
    let drawMeta = null;
    if (req.query.event) {
      const committed = (db.getDrawLog(req.params.id, req.query.event) || []).find(x => x.status === "committed");
      if (committed) drawMeta = { draw_seed: committed.draw_seed, drawn_by: committed.drawn_by, drawn_at: committed.created_at };
    }
    // 割当表(編集用)シートと版情報は管理DLのみ(公開DLは印刷用シートだけ)。案B P6。
    const isAdminDL = !String(req.path || "").includes("/api/public/");
    let sheetStates = null;
    if (isAdminDL) {
      sheetStates = {};
      const evs = req.query.event ? [req.query.event]
        : [...new Set(matches.map(m => m.event).filter(Boolean))];
      evs.forEach(ev => {
        try {
          const st = db.getSheetState(req.params.id, ev);
          if (st.confirmed && !st.dirty) sheetStates[ev] = { rev_no: st.confirmed.rev_no };
          db.recordPrintLog(req.params.id, ev, "xlsx");   // 管理者の明示DL=出力履歴に記録
        } catch (e) {}
      });
    }
    const buf = reports.buildBracketXlsx(tournament, matches, entrants,
      { event: req.query.event || "", draw_meta: drawMeta, include_edit_sheet: isAdminDL, sheetStates });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("トーナメント表", tournament, "xlsx", req.query.event), "bracket.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);
  } catch (e) {
    console.error("bracket.xlsx error:", e);
    res.status(500).json({ error: "トーナメント表生成失敗: " + e.message });
  }
}
app.get("/api/tournaments/:id/bracket/export.xlsx", requireAdmin, _sendBracketXlsx);
app.get("/api/public/tournaments/:id/bracket/export.xlsx", requirePublicTournament, _sendBracketXlsx);

// Excelラウンドトリップ取込: export.xlsx を手修正→再取込して『位置だけ』正本化する(往復ループを閉じる)。
// _import シート(機械可読)を読み、entrantを消さず差分でブラケットを再構成。dry_run=1でプレビュー・force=1で結果上書き。
app.post("/api/tournaments/:id/bracket/import-xlsx", requireAdmin, blockOngoingBracketEdit,
  (req, res, next) => req.query.dry_run === "1" ? next() : requireCriticalOwner(req, res, next),
  upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ファイルが添付されていません" });
  const filePath = req.file.path;
  try {
    const XLSX = require("xlsx");
    const wb = XLSX.readFile(filePath);
    // 新形式(案B P6): 「割当表(編集用)」シートがあれば優先。編集する面=読む面(視覚シートを直しても
    // 反映されない従来の自己矛盾を解消)。適用先は下書き=座席表で確認して確定する検収フロー。
    const editSheet = wb.Sheets["割当表(編集用)"];
    if (editSheet) {
      const aoa2 = XLSX.utils.sheet_to_json(editSheet, { header: 1, blankrows: false });
      if (String((aoa2[0] || [])[0]) === "__KTTA_SHEET__") {
        const fileTid = String((aoa2[0] || [])[2] || "");
        if (fileTid && fileTid !== req.params.id) {
          return res.status(400).json({ error: "このExcelは別の大会のファイルです。この大会から出力し直してください。" });
        }
        const hi = aoa2.findIndex(r => (r || [])[0] === "種目");
        if (hi < 0) return res.status(400).json({ error: "割当表(編集用)シートの見出し行が見つかりません。出力し直してください。" });
        // ヘッダ名ベースで列を引く(通常出力とテンプレ=ふりがな/選手2/支部つき の両形式に対応)
        const hd = aoa2[hi].map(x => String(x || "").trim());
        const col = (n) => hd.indexOf(n);
        const gv = (r, n) => { const i = col(n); return i >= 0 ? r[i] : ""; };
        // テンプレ形式=名簿に居ない選手を自動出場登録。判定はメタ行5列目のtype(3種テンプレ共通)
        // またはふりがな列(将来の互換)。通常出力の割当表シートはどちらも無い=従来動作。
        const isTemplate = !!String((aoa2[0] || [])[4] || "") || col("ふりがな") >= 0;
        const rows2 = aoa2.slice(hi + 1).filter(r => r && r.length).map(r => ({
          event: gv(r, "種目"), pos: gv(r, "枠番号"),
          name: gv(r, "選手名") || gv(r, "チーム名"), furigana: gv(r, "ふりがな"),
          team: gv(r, "所属"), region: gv(r, "支部"),
          partner_name: gv(r, "選手2氏名"), partner_furigana: gv(r, "選手2ふりがな"), partner_team: gv(r, "選手2所属"),
          entrant_id: gv(r, "選手ID"), entry_round: gv(r, "登場回戦"), rev: gv(r, "版"),
        }));
        const preview2 = req.query.dry_run === "1" || req.body?.dry_run === "1" || req.body?.dry_run === "true";
        const r2 = db.importSheetRows(req.params.id, rows2, { preview: preview2, create_missing: isTemplate });
        if (r2.error) return res.status(400).json(r2);
        return res.json(r2);   // 下書きへの反映のみ(matches不変)=dirtyフック不要
      }
    }
    const sheet = wb.Sheets["_import"];
    if (!sheet) return res.status(400).json({ error: "このExcelには取込用データ(_importシート)がありません。システムが出力したトーナメント表Excelをそのまま使ってください。" });
    const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false });
    if (String((aoa[0] || [])[0]) !== "__KTTA_BRACKET_IMPORT__") return res.status(400).json({ error: "_importシートの形式が不正です。" });
    const header = aoa[1] || [];
    const ci = (n) => header.indexOf(n);
    const cEvent = ci("event"), cPos = ci("bracket_pos"), cSlot = ci("slot"), cEid = ci("entrant_id"), cName = ci("name"), cTeam = ci("team"), cBye = ci("bye");
    const rows = aoa.slice(2).filter(r => r && r.length).map(r => ({
      event: r[cEvent], bracket_pos: r[cPos], slot: r[cSlot], entrant_id: r[cEid], name: r[cName], team: r[cTeam], bye: r[cBye],
    }));
    const preview = req.query.dry_run === "1" || req.body?.dry_run === "1" || req.body?.dry_run === "true";
    const force = req.body?.force === "1" || req.body?.force === "true" || req.body?.force === true;
    // 同時作業ガード(本取込のみ): 編集UIで握った base_rev と、対象種目(ev)の現在版が食い違えば 409。
    // (Excel往復取込は当該種目のR1配置を破壊的に再構築するため swap/draw と同じ競合面を持つ。)
    if (!preview && req.body && req.body.base_rev && req.body.ev &&
        bracketRevStale(req.params.id, req.body.ev, { base_rev: req.body.base_rev })) {
      return sendBracketConflict(res, req.params.id, req.body.ev);
    }
    const r = db.importBracketRoundtrip(req.params.id, rows, { force, preview });
    if (r.error) return res.status(400).json(r);
    // 旧経路の往復取込(共存フック): 取り込んだ種目ごとに確定シートをdirtyへ
    if (!preview && Array.isArray(r.results)) {
      r.results.forEach(x => { if (x && x.event && x.success) db.markSheetDirty(req.params.id, x.event); });
    }
    return res.json(r);
  } catch (e) {
    console.error("bracket import-xlsx error:", e);
    return res.status(500).json({ error: "取込失敗: " + e.message });
  } finally {
    try { fs.unlinkSync(filePath); } catch (x) {}
  }
});

// ─── 領収書 一括 HTML 出力 (印刷で PDF 化、モーダル表示用) ───
app.get("/api/tournaments/:id/receipts.html", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).send("<h1>大会が見つかりません</h1>");
    const entrants = db.getEntrants(req.params.id);
    if (!entrants.length) return res.status(400).send("<h1>出場選手が未登録です</h1>");
    const fees = {};
    ["team_male","team_female","doubles_male","doubles_female",
     "mixed_male","mixed_female","singles_male","singles_female",
     "bento","party"].forEach(k => {
      if (req.query[k] !== undefined) fees[k] = parseInt(req.query[k]) || 0;
    });
    // 印鑑URL: SEAL_DIR が設定されていれば /uploads/seal.png 優先
    let sealUrl = req.query.seal_url;
    if (!sealUrl) {
      if (SEAL_DIR_PERSISTENT) {
        // /uploads/seal.png または seal.jpg
        for (const e of [".png", ".jpg", ".jpeg"]) {
          if (fs.existsSync(path.join(SEAL_DIR_PERSISTENT, "seal" + e))) {
            sealUrl = "/uploads/seal" + e;
            break;
          }
        }
      }
      // 実アップロードが無ければ印影は空(領収書は「印」枠を直接描く)。存在しない seal.png への404を出さない。
      if (!sealUrl) sealUrl = "";
    }
    // 協会ロゴURL: アップロード済み logo.* があれば優先、なければ既定アイコン (#272)
    let logoUrl = req.query.logo_url;
    if (!logoUrl) {
      if (SEAL_DIR_PERSISTENT) {
        for (const e of [".png", ".jpg", ".jpeg"]) {
          if (fs.existsSync(path.join(SEAL_DIR_PERSISTENT, "logo" + e))) {
            logoUrl = "/uploads/logo" + e;
            break;
          }
        }
      }
      if (!logoUrl) {
        // 永続ディスク未設定(ローカル/単純デプロイ)では public/shared/assets を確認
        for (const e of [".png", ".jpg", ".jpeg"]) {
          if (fs.existsSync(path.join(SEAL_DIR_DEFAULT, "logo" + e))) {
            logoUrl = "/shared/assets/logo" + e;
            break;
          }
        }
      }
      if (!logoUrl) logoUrl = "/shared/assets/icon-192.png";
    }
    const html = reports.buildReceiptsHTML(tournament, entrants, {
      fees,
      seal_url: sealUrl,
      logo_url: logoUrl,
      only_team: req.query.team || undefined,   // 個別発行: 指定団体のみ (#272)
      start_no: req.query.start_no,             // 連番の開始番号 (#272)
      issuer: req.query.issuer || "釧路卓球協会",
      president: req.query.president || "会長  山本 満",
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(html);
  } catch (e) {
    res.status(500).send(errHtml("領収書生成に失敗しました", e));
  }
});

// ─── 領収書 一覧 JSON (モーダル内表示用) ───
app.get("/api/tournaments/:id/receipts.json", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const entrants = db.getEntrants(req.params.id);
    if (!entrants.length) return res.json({ items: [], grand_total: 0, message: "出場選手が未登録です" });
    const fees = {};
    ["team_male","team_female","doubles_male","doubles_female",
     "mixed_male","mixed_female","singles_male","singles_female",
     "bento","party"].forEach(k => {
      if (req.query[k] !== undefined) fees[k] = parseInt(req.query[k]) || 0;
    });
    const r = reports.buildReceiptsList(tournament, entrants, {
      fees,
      issuer: req.query.issuer || "釧路卓球協会",
      president: req.query.president || "会長  山本 満",
    });
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: "領収書一覧生成失敗: " + e.message });
  }
});

// ─── 印鑑画像アップロード ───
// SEAL_DIR が設定されていればそこに保存 (Render 等の永続ディスク用)
// 未設定なら public/shared/assets に保存 (ローカル開発用)
const SEAL_DIR_PERSISTENT = process.env.SEAL_DIR || "";
const SEAL_DIR_DEFAULT = path.join(__dirname, "public", "shared", "assets");

const { receiptImageUpload } = require("./lib/receipt-image-upload");
const imageUpload = name => receiptImageUpload(name, SEAL_DIR_PERSISTENT || SEAL_DIR_DEFAULT,
  SEAL_DIR_PERSISTENT ? "/uploads" : "/shared/assets");
app.post("/api/settings/seal", requireOwner, imageUpload("seal"));
app.post("/api/settings/logo", requireOwner, imageUpload("logo"));

// 永続ディスク用 印鑑/ロゴ画像 配信
if (SEAL_DIR_PERSISTENT) {
  app.get(/^\/uploads\/(seal|logo)\.(png|jpg|jpeg)$/, (req, res) => {
    const file = path.resolve(SEAL_DIR_PERSISTENT, req.params[0] + "." + req.params[1]);
    fs.lstat(file, (err, stat) => {
      if (err || !stat.isFile()) return res.sendStatus(404);
      res.sendFile(path.basename(file), { root: SEAL_DIR_PERSISTENT });
    });
  });
  app.use("/uploads", (_req, res) => res.sendStatus(404));
}

// ─── 申込フォーム HTML 生成 ───
// テンプレID があれば templates から events を取得、なければ matches から推定
// よく使われる申込種目のデフォルトカタログ (admin で追加・編集可能)
const DEFAULT_EVENTS_CATALOG = [
  // 団体戦
  { name: "一般男子 団体戦", type: "team", fee: 4000, per_team: 6 },
  { name: "一般女子 団体戦", type: "team", fee: 4000, per_team: 6 },
  { name: "高校男子 団体戦", type: "team", fee: 3000, per_team: 6 },
  { name: "高校女子 団体戦", type: "team", fee: 3000, per_team: 6 },
  { name: "中学男子 団体戦", type: "team", fee: 3000, per_team: 6 },
  { name: "中学女子 団体戦", type: "team", fee: 3000, per_team: 6 },
  { name: "小学生 団体戦", type: "team", fee: 2500, per_team: 6 },
  // 混合ダブルス
  { name: "混合ダブルス 一般", type: "doubles", fee: 1200 },
  { name: "混合ダブルス 高校", type: "doubles", fee: 1000 },
  { name: "混合ダブルス 中学", type: "doubles", fee: 800 },
  // ダブルス
  { name: "男子ダブルス 一般", type: "doubles", fee: 1000 },
  { name: "女子ダブルス 一般", type: "doubles", fee: 1000 },
  { name: "男子ダブルス 高校", type: "doubles", fee: 800 },
  { name: "女子ダブルス 高校", type: "doubles", fee: 800 },
  { name: "男子ダブルス 中学", type: "doubles", fee: 600 },
  { name: "女子ダブルス 中学", type: "doubles", fee: 600 },
  // シングルス
  { name: "男子シングルス 一般", type: "singles", fee: 700 },
  { name: "女子シングルス 一般", type: "singles", fee: 700 },
  { name: "男子シングルス 高校", type: "singles", fee: 500 },
  { name: "女子シングルス 高校", type: "singles", fee: 500 },
  { name: "男子シングルス 中学", type: "singles", fee: 500 },
  { name: "女子シングルス 中学", type: "singles", fee: 500 },
  { name: "男子シングルス 小学", type: "singles", fee: 500 },
  { name: "女子シングルス 小学", type: "singles", fee: 500 },
  // 年齢別
  { name: "シニア男子 (50歳以上)", type: "singles", fee: 700 },
  { name: "シニア女子 (50歳以上)", type: "singles", fee: 700 },
  { name: "壮年男子 (40歳以上)", type: "singles", fee: 700 },
  { name: "壮年女子 (40歳以上)", type: "singles", fee: 700 },
  // その他
  { name: "オープン男子", type: "singles", fee: 1000 },
  { name: "オープン女子", type: "singles", fee: 1000 },
];

// 壊れた event_config 救済: 種目 name にイベントオブジェクトが入っている場合、内側の name 文字列を取り出す
// (申込フォームの種目名が「[object Object]」になる不具合の多重防御。保存時と読取時の両方で使う)
function _eventNameStr(n) {
  while (n && typeof n === "object") n = n.name;
  return n == null ? "" : String(n);
}

function _resolveEvents(tournament) {
  // ★ 最優先: tournament.event_config (フォーム生成で保存された full データ)
  try {
    if (tournament.event_config) {
      const cfg = typeof tournament.event_config === "string"
        ? JSON.parse(tournament.event_config)
        : tournament.event_config;
      if (Array.isArray(cfg) && cfg.length) {
        // 全キーを保持したうえで既知キーだけ正規化する。
        // fee_student / gender / category / tie_format / grades / division_part /
        // entry_categories / age_check / field_overrides など種目レベルの設定は
        // ここを唯一のチョークポイントとして本番フォーム(/entry/:id)まで通す。
        return cfg.map(e => ({
          ...e,
          name: _eventNameStr(e.name),
          type: e.type || "singles",
          fee: parseInt(e.fee) || 0,
          fee_student: (e.fee_student != null && e.fee_student !== "")
            ? (parseInt(e.fee_student) || 0) : null,
          per_team: e.per_team || (e.type === "team" ? 6 : null),
          note: e.note || "",
        }));
      }
    }
  } catch {}

  // フォールバック: entry_events + matches + entrants から再構築
  const eventSet = new Set();
  try {
    const ee = tournament.entry_events
      ? (typeof tournament.entry_events === "string"
          ? JSON.parse(tournament.entry_events)
          : tournament.entry_events)
      : [];
    if (Array.isArray(ee)) ee.forEach(n => { if (n) eventSet.add(n); });
  } catch {}
  const matches = db.getMatchesByTournament(tournament.id);
  matches.forEach(m => { if (m.event) eventSet.add(m.event); });
  const entrants = db.getEntrants(tournament.id);
  entrants.forEach(e => { if (e.event) eventSet.add(e.event); });
  const inferType = (n) => {
    if (/団体|チーム/.test(n)) return "team";
    if (/ダブルス|混合|ミックス/.test(n)) return "doubles";
    return "singles";
  };
  const defaultFee = (type, name) => {
    if (type === "team") return /一般/.test(name) ? 4000 : 3000;
    if (type === "doubles") return /混合/.test(name) ? 1200 : (/一般/.test(name) ? 1000 : 800);
    return /一般/.test(name) ? 700 : 500;
  };
  return Array.from(eventSet).map(name => {
    const type = inferType(name);
    return { name, type, fee: defaultFee(type, name), per_team: type === "team" ? 6 : null };
  });
}

// 既定種目カタログ取得 (admin の「追加」ボタンで使用)
app.get("/api/events-catalog", (req, res) => {
  res.json({ events: DEFAULT_EVENTS_CATALOG });
});

// 過去大会で実際に使われた種目カタログ (使用回数順)。新規作成の「よく使う種目」で使用。
// 運営内部情報のため requireAdmin。
app.get("/api/used-events", requireAdmin, (req, res) => {
  res.json({ events: db.getUsedEventsCatalog() });
});

// 申込フォームの events 情報を JSON で取得 (admin UI 用)
app.get("/api/tournaments/:id/entry-form-config", requireOpenEntryOrAdmin, (req, res) => {
  const tournament = req.entryTournament;
  const events = _resolveEvents(tournament);
  res.json({
    tournament: { id: tournament.id, name: tournament.name, date: tournament.date,
                  venue: tournament.venue, status: tournament.status },
    events,
    field_config: db.resolveFieldConfig(tournament),   // 必須項目設定(空なら既定=現行フォーム相当)
    // 受付の制御(P3): 締切日時・定員の現在値と、種目ごとの受付済み枠数
    entry_deadline: tournament.entry_deadline || "",
    entry_deadline_time: "",
    entry_capacity: tournament.entry_capacity || 0,
    capacity: db.getEntryCapacityState(tournament.id),
    entry_options: db.resolveEntryOptions(tournament),
    entry_payment_note: tournament.entry_payment_note || "",   // 参加料の案内文(大会に保存された値)
  });
});

// 申込団体別 (内訳付き) JSON 出力
app.get("/api/tournaments/:id/applicants", requireAdmin, (req, res) => {
  const tournament = db.getTournament(req.params.id);
  if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
  const entrants = db.getEntrants(req.params.id);
  const fees = {};
  ["team_male","team_female","doubles_male","doubles_female",
   "mixed_male","mixed_female","singles_male","singles_female",
   "bento","party"].forEach(k => {
    if (req.query[k] !== undefined) fees[k] = parseInt(req.query[k]) || 0;
  });
  // reports.js の内部関数を再利用するため簡易処理
  const byTeam = new Map();
  entrants.forEach(e => {
    const key = e.team || "(無所属)";
    if (!byTeam.has(key)) byTeam.set(key, []);
    byTeam.get(key).push(e);
  });
  const result = [];
  Array.from(byTeam.entries())
    .sort((a, b) => a[0].localeCompare(b[0], "ja"))
    .forEach(([team, members]) => {
      result.push({
        team, count: members.length,
        members: members.map(m => ({
          event: m.event, name: m.display_name,
          gender: m.gender, is_doubles: m.is_doubles,
        })),
      });
    });
  res.json({ tournament_id: req.params.id, applicants: result });
});
// 申込台帳 (フラット一覧) Excel 出力。Googleフォーム→スプレッドシートの代替。
// note 列(=氏名/メール/電話の連絡先PII)を「備考(連絡先等)」として出力するため要管理キー。
app.get("/api/tournaments/:id/applicants.xlsx", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const entrants = db.getEntrants(req.params.id);
    if (!entrants.length) return res.status(400).json({ error: "申込がまだありません" });
    const buf = reports.buildApplicantsXlsx(tournament, entrants, {});
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("申込一覧", tournament, "xlsx"), "applicants.xlsx"));
    res.setHeader("Content-Length", Buffer.byteLength(buf));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.end(buf);
  } catch (e) {
    console.error("applicants.xlsx error:", e);
    res.status(500).json({ error: "申込一覧生成失敗: " + e.message });
  }
});
// ── 大会ごとの申込バックアップ(オーナー限定・2026-11-25 オーナー依頼) ──
// 復元に使う機械可読のJSONと、人が開いて見る申込一覧のExcel(復元には使わない控え)。ブラウザのダウンロードとして返し、サーバには残さない。
// 個人情報(連絡先・氏名)を含む。書き出しは監査ログに残す。
function entryBackupFilename(t, ext) {
  return files.file("申込バックアップ", t, ext, ext === "xlsx" ? "一覧" : "", files.stamp());
}
function sendDownload(res, name, type, buf) {
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", files.attachment(name, name.endsWith(".xlsx") ? "entry-backup.xlsx" : "entry-backup.json"));
  res.setHeader("Content-Length", Buffer.byteLength(buf));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.end(buf);
}
app.get("/api/tournaments/:id/entry-backup.json", requireArchiveOwner, requireCriticalOwner, (req, res) => {
  const t = db.getTournamentMeta(req.params.id);
  if (!t) return res.status(404).json({ error: "大会が見つかりません" });
  const b = db.exportEntryBackup(t.id);
  auditOwner(req, "entry_backup_export:" + String(t.id).slice(0, 8));
  sendDownload(res, entryBackupFilename(t, "json"), "application/json; charset=utf-8", JSON.stringify(b));
});
app.get("/api/tournaments/:id/entry-backup.xlsx", requireArchiveOwner, requireCriticalOwner, (req, res) => {
  try {
    const t = db.getTournament(req.params.id);
    if (!t) return res.status(404).json({ error: "大会が見つかりません" });
    const entrants = db.getEntrants(t.id);
    if (!entrants.length) return res.status(400).json({ error: "申込がまだありません" });
    sendDownload(res, entryBackupFilename(t, "xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", reports.buildApplicantsXlsx(t, entrants, {}));
  } catch (e) { console.error("entry-backup.xlsx error:", e); res.status(500).json({ error: "申込一覧の生成に失敗しました" }); }
});
// 復元: ファイルを本文(テキスト)で受け取る。先にプレビュー(何も変えない)、確定は別の呼び出し(直前に自動バックアップ・オーナーのみ・監査ログ)
const entryRestoreBody = express.text({ type: () => true, limit: "40mb" });
function readRestoreFile(req, res, next) {
  const raw = typeof req.body === "string" ? req.body : "";
  req.restoreOperator = validOperatorCode(req.query.operator);
  req.body = { operator: req.restoreOperator };   // 監査ログの担当コード(ownerAuditCode が本文を読む)
  try { req.restoreData = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: "ファイルを読めませんでした(申込バックアップのJSONではありません)" }); }
  next();
}
app.post("/api/tournaments/:id/entry-restore/preview", requireArchiveOwner, entryRestoreBody, readRestoreFile, (req, res) => {
  const r = db.previewEntryRestore(req.params.id, req.restoreData);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
app.post("/api/tournaments/:id/entry-restore", requireArchiveOwner, requireCriticalOwner, entryRestoreBody, readRestoreFile, backupBeforeBulk, (req, res) => {
  const r = db.applyEntryRestore(req.params.id, req.restoreData, { allow_other: req.query.allow_other === "1", apply_settings: req.query.apply_settings === "1" });
  if (r.error) return res.status(r.code === "other_tournament" ? 409 : 400).json(withBackup(req, r));
  auditOwner(req, "entry_restore:" + String(req.params.id).slice(0, 8) + ":+" + r.inserted);
  res.json(withBackup(req, r));
});
// 統計 (種目×ブロック分布)
app.get("/api/tournaments/:id/entrants/stats", requireAdmin, (req, res) => {
  res.json(db.getEntrantStats(req.params.id));
});

// ═══ 進行管理 (Operations) API ═══════════════════════
app.post("/api/tournaments/:id/bracket", requireAdmin, requireForcedChange, blockOngoingBracketEdit, (req, res) => {
  const { event, regenerate, player_ids, entrant_ids, force } = req.body || {};
  if (!event) return res.status(400).json({ error: "event が必要です" });
  // 旧・生成口も同時作業ガード対象(regenerate でR1総入替する破壊的操作=draw/swap と同じ競合面)
  if (bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  // entrant_ids(新・出場者ID)指定時はその選択を尊重。未指定は種目の全出場者(entrants)で生成。
  const r = db.generateBracket(req.params.id, event, { regenerate, player_ids, entrant_ids, force: !!force });
  if (r.error) return res.status(400).json(r);
  db.markSheetDirty(req.params.id, event);   // 旧経路の生成(共存フック): 確定シートとズレたら要再確定
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});

app.get("/api/tournaments/:id/bracket", requireAdmin, (req, res) => {
  res.json(db.getBracket(req.params.id, req.query.event || ""));
});

app.delete("/api/tournaments/:id/bracket", requireLedgerOwner, requireCriticalOwner, blockOngoingBracketEdit, (req, res) => {
  const event = req.query.event || req.body?.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  if (bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  const r = db.deleteEventMatches(req.params.id, event, { force: !!(req.body?.force || req.query.force) });
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});

// トーナメント表の構造チェック(生成/抽選/手修正後の整合を機械検証)
app.get("/api/tournaments/:id/bracket/validate", requireAdmin, (req, res) => {
  const event = req.query.event || "";
  if (!event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.validateBracketStructure(req.params.id, event));
});

// 作成済みトーナメント表の全削除(全種目一括・名簿は残す)。結果入力済みがあれば needs_force。
app.delete("/api/tournaments/:id/brackets", requireLedgerOwner, requireCriticalOwner, blockOngoingBracketEdit, (req, res) => {
  const force = !!(req.body && req.body.force) || req.query.force === "1";
  const r = db.deleteAllBrackets(req.params.id, { force });
  if (r.error) return res.status(r.needs_force ? 409 : 400).json(r);
  res.json(r);
});

// ── 進行状態(getOperationState)のフィンガープリント・キャッシュ ──
// 多数の観戦者が同時にポーリングしても、進行に変化が無ければ1回の計算結果を共有。
// キーは軽量フィンガープリント(呼出/結果/再コールで変化)なので、
// 変化が無い間は重い計算を一切行わず、変化直後は1回だけ再計算して全員で共有する。
// (TTLではなくフィンガープリント方式なので、運営の操作結果は即時反映され古い表示が出ない)
// 公開ビュー用にペイロードを軽量化 (#233 負荷対策)。
// callable は試合行(全列)が重いので閲覧に必要な項目だけに絞る(件数は維持)。
// recent は12件に、referee_queue(閲覧未使用)は省略。
// 表示名が似ている一般大会にテスト通知を出さない。試演用DBで作成した大会IDを使う。
function watchDemo(id) {
  return !!id && currentAppMode()==="spectator" &&
    (db.kvGet("operation_demo_tid")===id || db.kvGet("spectator_trial_tournament")===id);
}
function slimPublicState(st) {
  const slimCall = (st.callable || []).map(m => ({
    id: m.id, event: m.event, round: m.round, round_order: m.round_order,
    player1_name: m.player1_name, player2_name: m.player2_name,
    player1_team: m.player1_team, player2_team: m.player2_team,
    player1_furigana: m.player1_furigana, player2_furigana: m.player2_furigana,
    player1_bracket_number: m.player1_bracket_number, player2_bracket_number: m.player2_bracket_number,
    entrant1_bracket_number: m.entrant1_bracket_number, entrant2_bracket_number: m.entrant2_bracket_number,
    // 選手DBリンク用 (ダブルスは2名を別々にリンクするため id/相方情報も渡す #266)
    player1_id: m.player1_id, player2_id: m.player2_id,
    player1_main_name: m.player1_main_name, player2_main_name: m.player2_main_name,
    player1_partner_id: m.player1_partner_id, player2_partner_id: m.player2_partner_id,
    player1_partner_name: m.player1_partner_name, player2_partner_name: m.player2_partner_name,
    // 待機理由(観戦live/viewerで表示)。内部の locked_by_match(試合UUID) は観戦に不要なので落とす。
    blocks: (m.blocks || []).map(({ locked_by_match, ...b }) => b), is_blocked: m.is_blocked,
  }));
  return {
    // on_table / recent_finished は callable と違いフル row が素通しだった(内部の
    // next_match_id/referee_id/rating_delta/sets_json 等を全観客へ毎回配布)。liveMatch で内部列のみ落とす。
    // 1得点変化×200観客の差が大きい。再コール系(call_count*/recall_count/called_at)・elapsed_min は
    // /viewer/live がバッジ/呼出時刻として表示するため liveMatch が保持(/matches とは別射影=盤面と整合)。
    watch_demo: watchDemo(st.tournament.id),
    tournament: sanitizeTournamentPublic(st.tournament),
    tables: st.tables.map(t => ({ ...t, match: t.match ? liveMatch(t.match) : null })),
    revision: st.revision,
    on_table: (st.on_table || []).map(liveMatch),
    callable: slimCall, waiting: st.waiting,
    recent_finished: (st.recent_finished || []).slice(0, 12).map(liveMatch),
    finished_count: st.finished_count,
    event_stats: st.event_stats, total_matches: st.total_matches, progress: st.progress,
    vs_prev: st.vs_prev,   // 対昨年 進捗レース(未指定/データ無しは null=フロントはグレースフル)
  };
}
// /live は直列化済みJSON文字列をフィンガープリント単位でキャッシュ。
// 多数同時アクセスでも再シリアライズせず文字列を send → CPU/帯域を大幅節約。
const _liveCache = new Map(); // tid -> { key, json }
function getCachedLiveJSON(tid) {
  const fp = db.getOpsFingerprint(tid);
  if (!fp || fp.error) {
    const st = db.getOperationState(tid);
    return st ? { json: JSON.stringify(slimPublicState(st)) } : null; // 大会なし→null(404)
  }
  const key = fp.v + "|" + (fp.status || "");
  const c = _liveCache.get(tid);
  if (c && c.key === key) return c;
  const st = db.getOperationState(tid);
  if (!st) return null;
  const entry = { key, json: JSON.stringify(slimPublicState(st)) };
  _liveCache.set(tid, entry);
  if (_liveCache.size > 300) {
    const it = _liveCache.keys();
    while (_liveCache.size > 200) { const k = it.next().value; if (k === undefined) break; _liveCache.delete(k); }
  }
  return entry;
}

const operationChanges=require("./lib/operation-changes");
app.get("/api/tournaments/:id/operations", requireAdmin, (req, res) => {
  res.set("X-KTTA-Time", String(Date.now()));
  res.set("Cache-Control", "private, no-store");
  const id = req.params.id;
  if (req.query.view === "version" || req.query.view === "matches" || req.query.view === "standings") {
    res.set("Cache-Control", "private, no-store");
    const fp = db.getOpsFingerprint(id);
    if (fp.error) return res.status(404).json({ error: "大会が見つかりません" });
    if (req.query.view === "version") return res.json(fp);
    if (req.query.view === "standings") return sendStandings(req, res);
    return res.json(db.getOpMatchList(id));
  }
  // 管理(進行管理)は常にフレッシュ取得 (キャッシュ非経由)。
  // 審判の報告→承認待ちが本部に即座に届くように。公開 /live はキャッシュ維持で負荷を抑える。
  const state = db.getOperationState(req.params.id, true);
  if (!state) return res.status(404).json({ error: "大会が見つかりません" });
  if (req.query.view==="desk") {
    const delta=operationChanges(state,req.query.since);
    if (!req.query.after) return res.json(delta);
    // 呼出候補と台配置は同じ時点のデータから作り、試合直後の全件再集計を1回にする。
    const last=typeof req.query.after==="string" && db.getMatch(req.query.after);
    if (!last || last.tournament_id!==id || last.status!=="completed")
      return res.json({...delta,handoff:{error:"直前の試合を確認してください"}});
    const next=last.next_match_id ? db.matchPapers.nextRow(id,last.next_match_id) : null;
    const plan=state.call_plan;
    const picked=plan?.table && state.callable.find(m=>m.id===plan.match && !m.is_blocked);
    const candidate=picked && db.matchPapers.callOptions(id,[picked])[0];
    const duty=state.referee_standby.find(d=>d.table===plan?.table);
    const call=candidate ? {match:candidate,table:plan.table,duty:duty?.key||"",
      referees:duty?.candidates.map(x=>x.name) || [],printer:db.matchPapers.hasPrinter(id)} : null;
    return res.json({...delta,handoff:{next,call,release:!!plan?.release}});
  }
  if (req.query.view === "call") {
    const candidates = req.query.ready === "1" ? state.callable.filter(m=>!m.is_blocked) : state.callable;
    const callable = db.matchPapers.callOptions(id, candidates);
    return res.json({ id, status:state.tournament.status, printer:db.matchPapers.hasPrinter(id), callable, excluded:state.callable.length-callable.length,
      tables:state.tables.map(({table_no,display_row,display_col,match})=>({table_no,display_row,display_col,match:!!match})),
      referee_queue:state.referee_queue, referee_standby:state.referee_standby, call_plan:state.call_plan });
  }
  // この経路も認証必須ではないため、未認証時は埋め込み大会の秘密フィールドを除去 (#1/#14)。
  if (!isAdminAuthed(req)) state.tournament = sanitizeTournamentPublic(state.tournament);
  res.json(state);
});

// 団体戦の所属選手 (名簿) — 進行管理で「どの選手が出場するか」を表示するため。
// メンバー名のみ返却 (連絡先などの PII は含めない)。
app.get("/api/tournaments/:id/team-rosters", requireAdmin, (req, res) => {
  res.json({ rosters: db.getTeamRosters(req.params.id) });
});

// 各種目のベスト8 (準々決勝進出者・氏名+所属) — 進行管理で常時表示 #208
app.get("/api/tournaments/:id/best8", requireAdmin, (req, res) => {
  res.json({ events: db.getAllBest8(req.params.id) });
});

// ─── DB スナップショット (試合中の自動バックアップ + 手動保存/復元) ───────────
// バックアップ/復元/DB全体ダウンロードは「全件PIIを動かす/上書きする」最重要操作のため、
// 本番はオーナーの個人アカウント、会場版はオーナーキーで操作する。
// 一覧 (名前/サイズ/日時のみ・中身は返さない)
app.get("/api/admin/snapshots", requireSnapshotOwner, (req, res) => {
  res.json({ snapshots: db.listSnapshots(), auto_enabled: true,
    ongoing: db.hasOngoingTournament() });
});
app.get("/api/owner/entry-mail-r2-status", requireArchiveOwner, (_req, res) => {
  const dbPath = process.env.DB_PATH || path.join(__dirname, "data", "tournament.db");
  res.set("Cache-Control", "no-store").json(readEntryMailR2Health(dbPath));
});
// 今すぐ保存 (オーナー)
app.post("/api/admin/snapshots", requireSnapshotOwner, async (req, res) => {
  try { const r = await db.createSnapshot("manual"); auditOwner(req, "backup_create", r && r.name); res.json(r); }
  catch (e) { res.status(500).json({ error: "保存に失敗しました: " + e.message }); }
});
// 機密の .db ファイル送出の共通ヘルパ: 全PIIを含むため共有キャッシュ禁止(no-store)+noindex を硬化。
// send 既定の 'public, max-age=0'+ETag を上書きし、機密DBが中間キャッシュに残らないようにする。
function sendDbFile(res, p, filename) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  res.download(path.basename(p), files.snapshot(filename), { root: path.dirname(p) });
}
// ダウンロードはオーナーのPOSTに限定する。ファイル全体を返すため、公開ルートには置かない。
app.post("/api/admin/snapshots/download", requireSnapshotOwner, requireCriticalOwner, (req, res) => {
  const name = (req.body && req.body.name) || "";
  const p = db.snapshotPath(name);
  if (!p) return res.status(404).json({ error: "スナップショットが見つかりません" });
  auditOwner(req, "backup_download", name);
  sendDbFile(res, p, name);
});
// 復元成功時:応答を確実に送り切ってからプロセスを再起動する(systemd が復元後DBで再オープン)。
// 固定msの当て推量ではなく res 'finish'(本体送出完了)を契機にし、復元レスポンス自体の誤502を減らす。
function _restartAfterResponse(res, label) {
  let done = false;
  const go = () => {
    if (done) return; done = true;
    console.log("[restore] " + label + " → プロセスを再起動します");
    setTimeout(() => process.exit(0), 50);
  };
  res.on("finish", go);   // 本体がOSソケットへ送出完了(=nginxが受け取り済)
  res.on("close", go);    // 途中切断でも再起動は必要(冪等)
  setTimeout(go, 3000).unref();   // 保険: finish が来なくても3秒で再起動
}
// 復元 (オーナー・破壊的)。安全網スナップを取ってから差し替え、プロセス再起動。
app.post("/api/admin/snapshots/restore", requireSnapshotOwner, requireCriticalOwner, (req, res) => {
  const name = (req.body && req.body.name) || "";
  // 復元はDB全体(=owner_audit表ごと)を差し替えるため、復元後DBには監査が載らない。
  // ① 名前を先に検証 → ② DBクローズ前に監査を書く(prerestore安全網に残る) →
  // ③ systemd journal にも残す(外部の durable トレイル) → ④ 実行。最も破壊的な操作の証跡を確保。
  if (!db.snapshotPath(name)) return res.status(404).json({ error: "スナップショットが見つかりません" });
  auditOwner(req, "db_restore", name);
  console.log("[owner-audit] db_restore");
  let r;
  try { r = db.restoreSnapshot(name); }
  catch (e) { return res.status(500).json({ error: "復元に失敗しました: " + e.message }); }
  if (r.error) {
    res.status(400).json(r);
    if (r.restart_required) _restartAfterResponse(res, "snapshot:" + name + " (差替失敗)");
    return;
  }
  res.json(r);
  if (r.restart_required) _restartAfterResponse(res, "snapshot:" + name);
});

// モードの切替は日常の進行業務。運営のログインと同一サイトからの操作を確認する。
function requireModeOperator(req, res, next) {
  // 旧ヘッダーが有効な会場端末では、従来の上級キーだけでも引き続き切り替えられる。
  const session = sessionOf(req);
  if (!session && ALLOW_LEGACY_KEY_HEADERS && OWNER_KEY && req.get("X-Owner-Key")) {
    return requireOwner(req, res, next);
  }
  if (!ADMIN_KEY && !["admin", "owner"].includes(session?.principal_type)) return res.status(401).json({ error: "運営担当者のログインが必要です" });
  return requireAdmin(req, res, next);
}
app.put("/api/app-mode", requireModeOperator, (req, res) => {
  const mode = String((req.body && req.body.mode) || "");
  if (!appMode.MODES.includes(mode)) return res.status(400).json({ error: "mode は full / entry のどちらかです" });
  if (appMode.MODES.includes(process.env.KTTA_APP_MODE)) {
    return res.status(409).json({ error: "サーバーの環境変数 KTTA_APP_MODE で固定されているため、ここでは切り替えられません" });
  }
  db.kvSet(appMode.KV_KEY, mode);
  auditOwner(req, "app_mode:" + mode, mode);
  res.json({ mode });
});
// ─── オーナー (上級管理者) 専用ルート ───────────────────────────
// 鍵検証だけを行う(UIのロック解除に使用)。成功で操作可能を示す。
app.get("/api/owner/verify", requireArchiveOwner, (req, res) => res.json({ ok: true }));
// オーナー機能が構成されているか(鍵不要・真偽のみ)。UIが入口を出すかの判定用。鍵自体は漏らさない。
app.get("/api/owner/configured", (req, res) => res.json({ configured: PASSKEY_REQUIRED || !!OWNER_KEY }));
// オーナー監査ログ。
app.get("/api/owner/audit", requireArchiveOwner, (req, res) => {
  let security = null;
  try { security = securityMonitor.report(); } catch { console.error("[security] 監査記録を取得できませんでした"); }
  // 個人を表示する記録は、緊急共通キーではなく本人確認済みの個人オーナーだけに返す。
  const s = sessionOf(req);
  let loginLog;
  if (s?.kind === "account" && s.principal_type === "owner") {
    try {
      loginLog = db.operatorAccounts.listLoginAudit().map(({ account_id, ...row }) => ({
        ...row, operator: accountAuditCode(account_id),
      }));
    } catch { loginLog = null; console.error("[security] ログイン履歴を取得できませんでした"); }
  }
  res.set("Cache-Control", "no-store").json({ log: db.getOwnerAudit(req.query.limit), security, login_log: loginLog });
});
app.get("/api/owner/access-audit", requireArchiveOwner, (req, res) => res.json({ log: db.listAccessAudit(req.query.limit) }));
// DB全体の保存(.dbダウンロード)。一貫スナップショットを生成してそのまま返す=全PIIを含む最重要操作。
app.get("/api/owner/db-download", requireSnapshotOwner, requireCriticalOwner, async (req, res) => {
  try {
    const snap = await db.createSnapshot("manual");   // WAL下でも一貫スナップショット(=バックアップも兼ねる)
    if (!stillAuthorized(req, res)) return;
    const p = db.snapshotPath(snap.name);
    if (!p) return res.status(500).json({ error: "スナップショット生成に失敗しました" });
    auditOwner(req, "db_download", snap.name);
    sendDbFile(res, p, snap.name);
  } catch (e) { res.status(500).json({ error: "DB保存に失敗しました: " + e.message }); }
});
// 全選手の削除 (取り返しのつかない操作)。実行前に自動バックアップ + 件数の打鍵確認 + 担当コードを要求。
app.post("/api/owner/players/delete-all", requireOwnerStrict, requireCriticalOwner, async (req, res) => {
  const b = req.body || {};
  const operator = ownerAuditCode(req);
  if (!operator) return res.status(400).json({ error: "操作担当コードを入力してください（監査ログに記録します）。" });
  const total = (db.getPlayers() || []).length;
  if (Number(b.confirm) !== Number(total))
    return res.status(400).json({ error: "確認のため、現在の選手数（" + total + "）を正確に入力してください。", expected: total });
  let backup = null;
  try { backup = await db.createSnapshot("manual"); }   // 実行前に自動バックアップ(復元可能に)
  catch (e) { return res.status(500).json({ error: "事前バックアップに失敗したため中止しました: " + e.message }); }
  try {
    if (!stillAuthorized(req, res)) return;
    if (!backup?.name || db.getPlayers().length !== total) {
      return res.status(409).json({ error: "バックアップと現在の選手数を確認できないため、削除しませんでした。" });
    }
    db.deleteAllPlayers();
    auditOwner(req, "players_delete_all", "deleted=" + total + " backup=" + (backup && backup.name));
    res.json({ ok: true, deleted: total, backup: backup && backup.name });
  } catch (e) { res.status(500).json({ error: "削除に失敗しました: " + e.message }); }
});
// 選手登録台帳(registry.json)と選手DBの統合(2026-11-15・オーナー)。台帳を優先し、削除はしない。
// apply なし=件数と保留の一覧だけ返す(書き込まない)。apply=true は事前バックアップ+担当コード必須。
app.post("/api/owner/player-registry/sync", requireOwner,
  (req, res, next) => req.body?.apply ? requireCriticalOwner(req, res, next) : next(), async (req, res) => {
  const b = req.body || {};
  let reg = b.registry;
  // 選手登録リスト(.xlsx)をそのまま受け付ける(画面から base64 で送る)。読むのは「選手一覧」シートだけ。
  if (!reg && b.xlsx_base64) {
    try {
      const XLSX = require("xlsx");
      const wb = XLSX.read(Buffer.from(String(b.xlsx_base64), "base64"), { type: "buffer" });
      const ws = wb.Sheets["選手一覧"];
      if (!ws) return res.status(400).json({ error: "「選手一覧」シートが見つかりません。選手登録リストのExcelを選んでください" });
      reg = db.registryFromSheetRows(XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" }));
      if (reg.error) return res.status(400).json({ error: reg.error });
    } catch (e) { return res.status(400).json({ error: "Excelを読めませんでした: " + e.message }); }
  }
  if (!reg || typeof reg !== "object" || !reg.players || typeof reg.players !== "object")
    return res.status(400).json({ error: "選手登録リスト(.xlsx)か registry.json を選んでください" });
  const brief = (r) => {
    const { plan, ...counts } = r;
    return { ...counts, hold_list: plan.hold.map(h => ({ no: h.no, name: h.name, furigana: h.furigana, team: h.team,
      candidates: h.candidates.map(c => ({ name: c.name, furigana: c.furigana, team: c.team, branch: c.branch, reason: c.reason })) })) };
  };
  if (!b.apply) {
    try { return res.json(brief(db.syncPlayerRegistry(reg))); }
    catch (e) { return res.status(500).json({ error: "照合に失敗しました: " + e.message }); }
  }
  const operator = ownerAuditCode(req);
  if (!operator) return res.status(400).json({ error: "操作担当コードを入力してください（監査ログに記録します）。" });
  let backup = null;
  try { backup = await db.createSnapshot("manual"); }
  catch (e) { return res.status(500).json({ error: "事前バックアップに失敗したため中止しました: " + e.message }); }
  try {
    const r = brief(db.syncPlayerRegistry(reg, { apply: true, operator }));
    auditOwner(req, "player_registry_sync", `merged=${r.merged_pairs} updated=${r.updated} created=${r.created} prod_only=${r.prod_only} hold=${r.hold} backup=${backup && backup.name}`);
    res.json({ ...r, backup: backup && backup.name, players_now: (db.getPlayers() || []).length });
  } catch (e) { res.status(500).json({ error: "統合に失敗しました(変更は取り消されています): " + e.message, backup: backup && backup.name }); }
});
// アップロードした .db / .db.gz から復元 (DR用・オーナー)。オフサイト退避(お名前ドットコム等)から
// 落としたバックアップを、ローカルスナップショットが無い新サーバでも取り込めるようにする。
// multer のファイル種別エラーは下の (err,req,res,next) で 400 整形。
function cleanupRestoreUpload(req) {
  if (!req.restoreUploadDir) return;
  try { fs.rmSync(req.restoreUploadDir, { recursive: true, force: true }); }
  catch (_) { console.error("[restore] 専用の一時ディレクトリを削除できませんでした"); }
}
app.post("/api/owner/restore-upload", requireSnapshotOwner, requireCriticalOwner,
  (req, res, next) => uploadDb.single("file")(req, res, (err) => {
    if (!err) return next();
    cleanupRestoreUpload(req);
    res.status(400).json({ error: err.message || "アップロードに失敗しました" });
  }),
  (req, res) => {
  if (!req.file) return res.status(400).json({ error: "ファイルがありません（.db または .db.gz）" });
  const name = req.file.originalname || "upload";
  // 復元はDB全体(=owner_audit表ごと)を差し替えるため、close 前に監査 + journal に残す。
  auditOwner(req, "db_restore_upload", name);
  console.log("[owner-audit] db_restore_upload");
  let r;
  try { r = db.restoreFromUpload(req.file.path, name); }
  catch (e) { r = { error: "復元に失敗しました: " + e.message }; }
  cleanupRestoreUpload(req);
  if (r.error) {
    res.status(400).json(r);
    if (r.restart_required) _restartAfterResponse(res, "upload:" + name + " (差替失敗)");
    return;
  }
  res.json(r);
  if (r.restart_required) _restartAfterResponse(res, "upload:" + name);
});

// 観戦ページ用の台割と対戦状況。公開設定を確認してから配信する。
app.get("/api/public/tournaments/:id/live", requirePublicTournament, (req, res) => {
  res.set("X-KTTA-Time", String(Date.now()));
  const entry = getCachedLiveJSON(req.params.id);
  if (!entry) return res.status(404).json({ error: "大会が見つかりません" });
  // 進行fingerprint(entry.key)を ETag 化。未変化のポーリングは 304(本体なし)で返し帯域/再シリアライズを節約。
  // 直列化済み文字列をそのまま返す。SSE通知の直後にもブラウザ/CDNは更新版を再検証する。
  if (conditional(req, res, entry.key, currentAppMode() === "spectator" ? "no-store" : "public, no-cache")) return;
  return res.type("application/json").send(entry.json);
});

// 進行の変化検知用 軽量エンドポイント (クライアントは変化時のみ重い /live を取得)
app.get("/api/public/tournaments/:id/ops-version", requirePublicTournament, (req, res) => {
  res.set("X-KTTA-Time", String(Date.now()));
  const fp = db.getOpsFingerprint(req.params.id);
  // fp 自体を ETag 化。未変化のポーリング(大半)は 304 で返し、Cloudflare/ブラウザが安価に再検証できる。
  const tag = (fp && fp.v != null ? fp.v : "0") + "|" + (fp && fp.status || "");
  if (conditional(req, res, tag, currentAppMode() === "spectator" ? "no-store" : "public, max-age=2")) return;
  res.json(fp);
});

// 大会進行「タブ」用 全試合リスト (待機中/終了/総試合タブを開いた時だけ遅延取得)。
// /live と同様に進行フィンガープリント単位で直列化JSONをキャッシュ → 多数同時でもCPU/帯域節約。
// 公開 /live のペイロードは軽量に保ったまま、参照タブを開いた人だけが全試合を取得する。
const _matchListCache = new Map(); // tid -> { key, json }
function getCachedMatchListJSON(tid) {
  const fp = db.getOpsFingerprint(tid);
  if (!fp || fp.error) {
    const ml = db.getOpMatchList(tid);
    return ml ? { json: JSON.stringify(ml) } : null;
  }
  const key = fp.v + "|" + (fp.status || "");
  const c = _matchListCache.get(tid);
  if (c && c.key === key) return c;
  const ml = db.getOpMatchList(tid);
  if (!ml) return null;
  const entry = { key, json: JSON.stringify(ml) };
  _matchListCache.set(tid, entry);
  if (_matchListCache.size > 300) {
    const it = _matchListCache.keys();
    while (_matchListCache.size > 200) { const k = it.next().value; if (k === undefined) break; _matchListCache.delete(k); }
  }
  return entry;
}
app.get("/api/public/tournaments/:id/match-list", requirePublicTournament, (req, res) => {
  const entry = getCachedMatchListJSON(req.params.id);
  if (!entry) return res.status(404).json({ error: "大会が見つかりません" });
  // 進行fingerprint(entry.key)を ETag 化。参照タブの再取得が未変化なら 304 で軽量化。
  if (conditional(req, res, entry.key, "public, max-age=2")) return;
  return res.type("application/json").send(entry.json);
});

// ─── 進行リアルタイム通知 (SSE: Server-Sent Events) #264 ───
// 変化したら各クライアントへ即push。送るのは「reload合図」のみでデータ本体やPIIは載せない
// (公開可)。実データ取得は従来どおり認証付きエンドポイントで行う。
// nginx 等のバッファリングは X-Accel-Buffering:no で無効化、~5秒ハートビートで切断を防ぐ。
const sseClients = new Map();    // tid -> Set<res>
const sseLastFp = new Map();     // tid -> fingerprint
const sseLastEmit = new Map();   // tid -> ms
let sseTotal = 0;
// 同時SSE接続の上限。会場の共有WiFi/Cloudflare 経由では多数の視聴者が「1つの IP」に集約されるため、
// per-IP 上限が低いと正規の観戦者が締め出される(#271の方針=閲覧ページはIP制限しない)。
// グローバル上限(SSE_MAX)を資源枯渇/DoSの主防御とし、per-IP は会場規模を通すため大きめ。env で運用調整可。
// 拒否されても CLIENT は自動でポーリングに退避するため致命ではないが、100人規模の会場では受理されるべき。
const SSE_MAX = parseInt(process.env.SSE_MAX) || 600;
const sseByIp = new Map();       // IP -> 接続数
const SSE_PER_IP = parseInt(process.env.SSE_PER_IP) || 200;
function sseClientIp(req) {
  return clientIp(req);   // #25: trust proxy 準拠の単一ヘルパに統一 (生 cf-connecting-ip 偽装での上限回避を防止)
}
function sseSend(res, obj) { try { res.write("data: " + JSON.stringify(obj) + "\n\n"); } catch (e) {} }
function sseBroadcast(tid, obj) {
  const set = sseClients.get(tid); if (!set) return;
  for (const r of set) sseSend(r, obj);
  sseLastEmit.set(tid, Date.now());
}
// 変化検知 + ハートビート (in-process。SQLite fingerprint は軽量)。クライアントがいる大会のみ。
setInterval(() => {
  if (sseClients.size === 0) return;
  const now = Date.now();
  for (const [tid, set] of sseClients) {
    if (!set || set.size === 0) { sseClients.delete(tid); sseLastFp.delete(tid); sseLastEmit.delete(tid); continue; }
    let fp; try { fp = JSON.stringify(db.getOpsFingerprint(tid)); } catch (e) { continue; }
    if (fp !== sseLastFp.get(tid)) { sseLastFp.set(tid, fp); sseBroadcast(tid, { type: "ops" }); }
    else if (now - (sseLastEmit.get(tid) || 0) > 5000) { sseBroadcast(tid, { type: "ping" }); }
  }
}, 800).unref();  // プロセスのクリーン終了を妨げない (他の定期掃引と同じ方針)

app.get("/api/public/tournaments/:id/ops-stream", requirePublicTournament, (req, res) => {
  if (sseTotal >= SSE_MAX) return res.status(503).end();
  const ip = sseClientIp(req);
  if ((sseByIp.get(ip) || 0) >= SSE_PER_IP) return res.status(429).end();  // 同一IPの過剰接続を拒否
  const tid = String(req.params.id);
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",   // nginx/Cloudflare: この応答はバッファせず即流す (SSE 必須)
  });
  if (res.flushHeaders) res.flushHeaders();
  // 再接続間隔を接続ごとにジッタ化(2.5〜5.5秒)。systemctl restart で200台が一斉切断されても
  // 固定3秒だと3秒境界に再接続が殺到しスパイクするため、各クライアントの retry をばらして平準化する。
  res.write("retry: " + (2500 + Math.floor(Math.random() * 3000)) + "\n\n");
  sseSend(res, { type: "hello" });
  let set = sseClients.get(tid); if (!set) { set = new Set(); sseClients.set(tid, set); }
  set.add(res); sseTotal++;
  sseByIp.set(ip, (sseByIp.get(ip) || 0) + 1);
  // 基準fingerprintは「その大会に既存の基準が無いとき(=最初の購読者)」だけ設定する。
  // 既存購読者がいるのに基準を現在値へ上書きすると、直前のadmin操作など未配信の変化を全員が
  // 取りこぼす (#15)。新規接続クライアントは初期データを別途取得済みなので誤pushにはならない。
  if (!sseLastFp.has(tid)) {
    try { sseLastFp.set(tid, JSON.stringify(db.getOpsFingerprint(tid))); } catch (e) {}
  }
  sseLastEmit.set(tid, Date.now());
  let closed = false;
  const cleanup = () => {
    if (closed) return; closed = true;
    const s = sseClients.get(tid); if (s) s.delete(res);
    sseTotal = Math.max(0, sseTotal - 1);
    const n = (sseByIp.get(ip) || 1) - 1;
    if (n <= 0) sseByIp.delete(ip); else sseByIp.set(ip, n);
  };
  req.on("close", cleanup);
  res.on("error", cleanup);
});

// 選手個人の試合状況は、本人セッションだけが読める。選手IDの推測では到達できない。
app.get("/api/player/me/live-status", requireSession(["player"]), (req, res) => {
  const status = db.getPlayerLiveStatus(req.auth.principal_id, req.query.tournament_id);
  if (!status) return res.status(404).json({ error: "選手が見つかりません" });
  res.json(status);
});
// 旧URLは選手IDだけで本人の試合状況を取得できたため、明示的に廃止する。
app.all("/api/public/players/:id/live-status", (req, res) => {
  res.status(410).json({ error: "このURLは廃止されました。本人確認後のマイページをご利用ください。" });
});

app.post("/api/matches/:id/call", requireAdmin, replayMatchWrite, (req, res) => {
  const pre = db.getMatch(req.params.id);
  const before = db.snapshotMatchRows(pre ? [pre.id] : [req.params.id]);
  const r = db.callMatch(
    req.params.id,
    Number(req.body?.table_no),
    req.body?.referee_id || null,
    {
      force: !!req.body?.force,
      print_paper: req.body?.print_paper === true,
      desk_print: req.body?.desk_print === true,
      expected_duty: req.body?.expected_duty,
      referee_name: req.body?.referee_name || "",
      auto_assign_referee: req.body?.auto_assign_referee !== false,
      extra_tables: Array.isArray(req.body?.extra_tables)
        ? req.body.extra_tables
        : (req.body?.extra_tables
            ? String(req.body.extra_tables).split(",").map(s => Number(s.trim()))
            : []),
    }
  );
  if (r?.error) return res.status(400).json(r);
  if (pre) db.recordOp(pre.tournament_id, "call",
    `呼出: 台${parseInt(req.body?.table_no) || pre.table_no || "?"}（${pre.player1_name || ""} vs ${pre.player2_name || ""}）`,
    [pre.id], before);
  res.json(r);
  // 呼出成功 → 当該試合の選手にプッシュ通知 (対戦が入った段階での通知) #188
  try {
    const m = db.getMatch(req.params.id);
    if (m && PUSH_ENABLED) {
      // 競技者への案内と観客の応援通知は購読先も本文も分ける。
      if (currentAppMode() !== "entry" && isPublicTournament(db.getTournamentMeta(m.tournament_id))) {
        require("./lib/spectator-push").notify(db,m,spectatorSender()).catch(()=>console.warn("[観戦通知] 呼出の処理に失敗しました"));
      }
      const tableNo = m.table_no || (parseInt(req.body?.table_no) || 0);
      const mk = (meId, oppName) => ({
        title: "あなたの試合です！",
        body: `${m.event || ""} ${m.round || ""}\nvs ${oppName || "?"}` + (tableNo ? `\n台 ${tableNo} へお越しください` : ""),
        url: "/viewer/#mynumber",
        tag: "ktta-call",
      });
      if (m.player1_id) sendPushToPlayer(m.player1_id, mk(m.player1_id, m.player2_name)).catch(() => {});
      if (m.player2_id) sendPushToPlayer(m.player2_id, mk(m.player2_id, m.player1_name)).catch(() => {});
      // 監督・顧問へまとめて呼出通知 (#287): マイ選手に該当があれば監督端末へ
      const coachNote = (playerName, oppName) => ({
        title: "マイ選手の呼出", body: `${playerName || "選手"} → ${tableNo ? "台" + tableNo : "コール"}` + (oppName ? `\n（対 ${oppName}）` : ""),
        url: "/viewer/#coach", tag: "ktta-coach-call",
      });
      if (m.player1_id) sendPushToCoachesForPlayer(m.player1_id, coachNote(m.player1_name, m.player2_name)).catch(() => {});
      if (m.player2_id) sendPushToCoachesForPlayer(m.player2_id, coachNote(m.player2_name, m.player1_name)).catch(() => {});
    }
  } catch (e) { /* 通知失敗は無視 (呼出本体は成功済み) */ }
});

app.post("/api/matches/:id/uncall", requireAdmin, replayMatchWrite, (req, res) => {
  const pre = db.getMatch(req.params.id);
  const before = db.snapshotMatchRows(pre ? [pre.id] : [req.params.id]);
  const r = db.uncallMatch(req.params.id);
  if (r.error) return res.status(409).json(r);
  db.recordOp(pre.tournament_id, "uncall",
    `台から戻す: 台${pre.table_no || "?"}（${pre.player1_name || ""} vs ${pre.player2_name || ""}）`,
    [pre.id], before);
  res.json(r);
});

// ─── Web Push 購読 API ──────────────────────────────────
app.get("/api/push/vapid-public-key", (req, res) => {
  res.json({ enabled: PUSH_ENABLED, key: VAPID_PUBLIC });
});
function spectatorSender() {
  return IS_PROD && currentAppMode()==="spectator" ? require("./lib/trial-push").send : webpush.sendNotification;
}
// 公開大会だけに限定し、通知先と端末の鍵を同じ条件で検査する。
function watchDevice(req,res,next) {
  res.set("Cache-Control","no-store");
  if (!req.is("application/json") || req.get("Origin")!==appOriginOf(req))
    return res.status(403).json({error:"観戦画面から設定してください。"});
  const {endpoint,keys}=req.body?.subscription || {};
  if (typeof endpoint!=="string" || endpoint.length>2048 || !isAllowedPushEndpoint(endpoint) ||
      !require("./lib/trial-push").allowed(endpoint) ||
      typeof keys?.auth!=="string" || !/^[A-Za-z0-9_-]{22}$/.test(keys.auth) ||
      typeof keys?.p256dh!=="string" || !/^[A-Za-z0-9_-]{87}$/.test(keys.p256dh))
    return res.status(400).json({error:"端末の通知設定を確認してください。"});
  res.locals.watchSub={endpoint,keys:{p256dh:keys.p256dh,auth:keys.auth}};
  next();
}
app.post("/api/public/tournaments/:id/watch",rateLimit({windowMs:60000,max:30}),requirePublicTournament,watchDevice,(req,res)=>{
  const {players}=req.body;
  if (!Array.isArray(players) || players.length>20 || players.some(p=>typeof p!=="string" || !p || p.length>100))
    return res.status(400).json({error:"通知先と選手を確認してください。"});
  if (players.length && !PUSH_ENABLED) return res.status(503).json({error:"通知が利用できません。"});
  const result = db.spectatorPush.update(req.params.id,res.locals.watchSub,[...new Set(players)]);
  res.status(result.error ? 400 : 200).json(result);
});
// 照会は登録・解除・有効期間の延長を行わず、購読情報をURLやレスポンスに含めない。
app.post("/api/public/tournaments/:id/watch/status",
  rateLimit({windowMs:60000,max:120}),requirePublicTournament,watchDevice,(req,res)=>{
    const players=req.body.players;
    if (!Array.isArray(players) || players.length>20 || players.some(p=>typeof p!=="string" || p.length>100))
      return res.status(400).json({error:"応援する選手を確認してください。"});
    res.json({enabled:PUSH_ENABLED,...db.spectatorPush.status(req.params.id,res.locals.watchSub,players)});
  });
const watchTestGuards=[
  rateLimit({windowMs:60000,max:30}),requirePublicTournament,watchDevice,
  rateLimit({windowMs:60000,max:3,message:"テスト通知は1分間に3回までです。少し待ってからお試しください。",
    keyFor:req=>crypto.createHash("sha256").update(req.body.subscription.endpoint).digest("hex")}),
];
app.post("/api/public/tournaments/:id/watch/test",...watchTestGuards,watchTestHandler(false));
app.post("/api/public/tournaments/:id/watch/call",...watchTestGuards,watchTestHandler(true));
function watchTestHandler(replay) {
  return async(req,res)=>{
    if (!watchDemo(req.params.id)) return res.status(404).json({error:"デモ大会だけで利用できます。"});
    if (!PUSH_ENABLED) return res.status(503).json({error:"通知が利用できません。"});
    const {match_id,table_no,player_id,test_id}=req.body;
    if ((replay || test_id!==undefined) && (typeof test_id!=="string" || !/^[a-f0-9]{32}$/.test(test_id)))
      return res.status(400).json({error:"テスト通知をやり直してください。"});
    const m=typeof match_id==="string" && db.getMatch(match_id);
    if (!m || m.tournament_id!==req.params.id || m.status!=="on_table" || !m.table_no || m.table_no!==table_no)
      return res.status(409).json({error:"台の状況が変わりました。更新後に再度お試しください。"});
    try {
      const push=require("./lib/spectator-push");
      const deliver=replay?push.replayCall:push.sendTest;
      const opponent=await deliver(db,m,res.locals.watchSub,
        typeof player_id==="string"?player_id:null,spectatorSender(),test_id);
      if (!opponent) return res.status(409).json({error:"この試合の応援登録を確認できません。選手を確認して再登録してください。",registration:true});
      res.json({ok:true,table_no:m.table_no,opponent});
    } catch(e) {
      if ([404,410].includes(e.statusCode))
        return res.status(410).json({error:"通知先が失効しました。「通知の状態を確認」から再登録してください。"});
      res.status(502).json({error:"配信サービスに送信できませんでした。時間をおいてお試しください。"});
    }
  };
}
app.post("/api/push/subscribe", rateLimit({ windowMs: 60000, max: 30 }), (req, res) => {
  if (!sessionHas(req, "player")) return res.status(401).json({ error: "選手本人のログインが必要です" });
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const origin = req.get("Origin");
    if (!origin || origin !== appOriginOf(req)) return res.status(403).json({ error: "この操作は同一サイトからのみ実行できます" });
  }
  if (!PUSH_ENABLED) return res.status(503).json({ error: "プッシュ通知は無効です" });
  const { subscription } = req.body || {};
  const player_id = req.auth.principal_id;
  if (!subscription) return res.status(400).json({ error: "subscription が必要です" });
  if (!isAllowedPushEndpoint(subscription.endpoint))
    return res.status(400).json({ error: "購読エンドポイントが不正です" });   // #8 SSRF対策
  const r = db.savePushSubscription(player_id, subscription);
  if (r.error) return res.status(400).json(r);
  res.json({ ok: true });
});
app.post("/api/push/unsubscribe", requireSession(["player"]), (req, res) => {
  const ep = (req.body || {}).endpoint;
  res.json(db.deletePushSubscriptionForPlayer(req.auth.principal_id, ep));
});

app.post("/api/matches/:id/referee", requireAdmin, replayMatchWrite, (req, res) => {
  if (req.body?.release_for_call !== undefined) {
    const r = db.releaseForCall(req.params.id, req.body.release_for_call);
    return res.status(r.error ? 409 : 200).json(r);
  }
  if (req.body?.standby_member!==undefined) {
    const r=db.updateStandby(req.params.id,req.body.standby_member,req.body.expected_duty);
    return res.status(r.error ? 409 : 200).json(r);
  }
  // 任意の選手を審判に指定可能 (敗者プール外、DB外名も可)
  const r = db.assignAnyReferee(
    req.params.id,
    req.body?.referee_id || null,
    { referee_name: req.body?.referee_name || "" }
  );
  if (r?.error) return res.status(400).json(r);
  res.json(r);
});

app.put("/api/matches/:id/referee-required", requireAdmin, (req, res) => {
  const r=db.setRefereeRequired(req.params.id, !!req.body?.required);
  res.status(r?.error ? 400 : 200).json(r);
});

// 再コール回数 設定 (admin)
// body: { count: N, slot?: 1|2 } - slot 未指定/0 で両方同時設定
app.put("/api/matches/:id/call-count", requireAdmin, (req, res) => {
  const count = req.body && req.body.count !== undefined ? req.body.count : null;
  if (count === null) return res.status(400).json({ error: "count が必要" });
  const slot = parseInt(req.body.slot);
  res.json(db.setCallCount(req.params.id, count, slot === 1 || slot === 2 ? slot : null));
});

// 再コール +1 (admin)
// body: { slot?: 1|2 } - slot 未指定で両方+1 (互換性)
app.post("/api/matches/:id/recall", requireAdmin, replayMatchWrite, (req, res) => {
  const slot = parseInt(req.body?.slot);
  res.json(db.bumpCallCount(req.params.id, slot === 1 || slot === 2 ? slot : null));
});

// 試合の手動編集 (任意のフィールド)
app.put("/api/matches/:id/edit", requireAdmin, (req, res) => {
  if (db.matchPapers.isFixed(db.getMatch(req.params.id))) return res.status(409).json({error:"固定中の試合は原本照合から訂正してください"});
  const r = db.editMatch(req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: "試合が見つかりません" });
  res.json(r);
});

// 大会全体のルール設定 (敗者審判ルール on/off など)
app.put("/api/tournaments/:id/op-settings", requireAdmin, (req, res) => {
  const r = db.setOperationSettings(req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(r);
});

// 発行・詳細照会・確定は本部専用。用紙の所持者には左右の番号と仮報告だけを許す。
function paperResponse(res, result) {
  res.set("Cache-Control","private, no-store");
  return res.status(result.error ? 409 : 200).json(result);
}
app.get("/api/tournaments/:id/papers", requireAdmin, (req,res) => {
  if (req.query.rules==="1") return paperResponse(res,db.matchPapers.rules(req.params.id));
  if (req.query.match !== undefined) return paperResponse(res,db.matchPapers.nextRow(req.params.id,req.query.match));
  paperResponse(res,db.matchPapers.list(req.params.id));
});
app.post("/api/tournaments/:id/papers/:action", requireAdmin, async (req,res) => {
  const {id,action}=req.params;
  if (!db.getTournament(id)) return res.status(404).json({error:"大会が見つかりません"});
  const body=req.body || {};
  if (action==="approve") return paperResponse(res,db.matchPapers.approve(id,body));
  if (action==="reporting") return paperResponse(res,db.matchPapers.setReporting(id,body.revision,body.enabled));
  if (action==="format") return paperResponse(res,db.matchPapers.setRule(id,body));
  if (action==="checked") return paperResponse(res,db.matchPapers.checkOutput(id,body));
  if (action==="pdf") {
    const row=db.matchPapers.issued(id,body);
    if (row.error) return paperResponse(res,row);
    try {
      const qr=await paperQR(req,row.ticket);
      const pdf=await require("./lib/match-paper-pdf")(row,qr);
      if (db.matchPapers.issued(id,body).error) return paperResponse(res,{error:"対戦票を再度照合してください"});
      res.set("Cache-Control","private, no-store");
      return res.attachment("KTTA-"+row.code+"-"+row.serial+".pdf").send(pdf);
    } catch { return paperResponse(res,{error:"PDFを作成できません。原本と用紙の内容を確認してください。"}); }
  }
  if (action==="printer" || (action==="issue" && typeof body.id==="string")) {
    const r=action==="printer" ? db.matchPapers.claim(id,body) : db.matchPapers.issue(body.id,{...body,tid:id});
    return withPaperQR(req,res,r);
  }
  res.status(400).json({error:"操作を指定してください"});
});
async function withPaperQR(req,res,r) {
  if (r.ticket) {
    // フラグメントはリクエスト・アクセスログに送信されない。用紙には権限や個人情報を埋め込まない。
    try {
      r.qr=await paperQR(req,r.ticket);
    } catch (_) { return paperResponse(res,{error:"QRコードを作成できません。対戦票を再発行してください"}); }
  }
  return paperResponse(res,r);
}
app.post("/api/match-paper/scan", requireAdmin, (req,res) => {
  const r=db.matchPapers.scan(req.body?.code,null,false,req.body?.print!==true);
  if (req.body?.print === true) return withPaperQR(req,res,r);
  paperResponse(res,r);
});
function paperQR(req,code) {
  return QRCode.toDataURL(appOriginOf(req)+"/admin/#operations/paper/"+code,{margin:4,scale:8,errorCorrectionLevel:"M"});
}
const paperLimit=rateLimit({windowMs:60000,max:180});
app.post("/api/public/match-paper/open",requireSameOrigin,paperLimit,(req,res)=>{
  paperResponse(res,db.matchPapers.openReport(req.body || {}));
});
app.post("/api/public/match-paper/report",requireSameOrigin,paperLimit,(req,res)=>{
  const result=db.matchPapers.submitReport(req.body || {});
  paperResponse(res,result.error ? {...result,recheck:true} : result);
});
// 起動用のZIPだけを配布する。専用窓でもログインと本部端末の選択が必要。
function sendPrintLauncher(os, res) {
  const site = process.env.KTTA_ADMIN_PROFILE === "standalone" ? "local" : currentAppMode() === "spectator" ? "trial" : "live";
  const bytes = require("./lib/print-launcher")(os, site, Number(PORT));
  res.set("Cache-Control", "no-store").attachment("KTTA-Print-" + site + "-" + os + ".zip").send(bytes);
}
app.get("/api/public/match-paper/mac.zip", (req, res) => sendPrintLauncher("mac", res));
app.get("/api/public/match-paper/windows.zip", (req, res) => sendPrintLauncher("windows", res));

// 実機確認の用紙は本物の発券番号を持たず、受信確認までデータベースを使わない。
app.post("/api/public/match-paper/test",requireSameOrigin,paperLimit,async(req,res)=>{
  if (req.body?.submit===true) {
    const result=db.matchPapers.scoreOf(req.body);
    return paperResponse(res,result.error ? result : {ok:true,test:true});
  }
  try {
    paperResponse(res,{table:12,numbers:[17,24],test:true,qr:await paperQR(req,"test")});
  } catch { paperResponse(res,{error:"テスト票を作成できませんでした。"}); }
});

app.post("/api/matches/:id/finish", requireAdmin, replayMatchWrite, (req, res) => {
  const pre = db.getMatch(req.params.id);
  // 前方チェーン全体を snapshot/undo 対象に。BYE連鎖の自動進行は1回の確定で次戦より先
  // (C,D..)まで書き換えるため、1ホップ[A,B]だと undo が下流の進出を戻せない(#undo)。
  const ids = pre ? db.collectForwardChain(pre.id) : [req.params.id];
  const before = db.snapshotMatchRows(ids);
  const r = db.finishMatchOp(req.params.id, req.body || {});
  if (!r) return res.status(404).json({ error: "試合が見つかりません" });
  if (r.conflict) return res.status(409).json(r);   // 同時編集の衝突: 別端末が先に別結果で確定済み
  if (r.error) return res.status(400).json(r);      // 入力不整合(団体戦 星取×勝者指定の矛盾 等)
  if (!r.error && pre) db.recordOp(pre.tournament_id, "finish",
    `結果入力: ${r.winner_name || ""} ${r.winner_sets || 0}-${r.loser_sets || 0} ${r.loser_name || ""}（${pre.event || ""} ${pre.round || ""}）`,
    ids, before);
  res.json(r);
});

// 結果修正 (完了済み試合の再編集)
// body: { winner_slot: 1|2, sets: [[w,l]...], winner_sets?, loser_sets? }
// 次の試合に既に進出済みなら自動で取消 → 新勝者で再進出
app.post("/api/matches/:id/correct", requireAdmin, replayMatchWrite, (req, res) => {
  const pre = db.getMatch(req.params.id);
  // 前方チェーン全体を snapshot/undo 対象に。BYE連鎖の自動進行は1回の確定で次戦より先
  // (C,D..)まで書き換えるため、1ホップ[A,B]だと undo が下流の進出を戻せない(#undo)。
  const ids = pre ? db.collectForwardChain(pre.id) : [req.params.id];
  const before = db.snapshotMatchRows(ids);
  const r = db.correctResult(req.params.id, req.body || {});
  if (r?.error) return res.status(400).json(r);
  try { db.markResultSource(req.params.id, "hq"); } catch (e) { /* 本部が修正=確認済扱い */ }
  if (pre) db.recordOp(pre.tournament_id, "correct",
    `結果修正: ${r.winner_name || ""} ${r.winner_sets || 0}-${r.loser_sets || 0} ${r.loser_name || ""}（${pre.event || ""} ${pre.round || ""}）`,
    ids, before);
  res.json(r);
});

// 審判入力された結果を本部が「確認」(承認)して確定 (#215)。result_source を 'hq' に。
app.post("/api/matches/:id/confirm-result", requireAdmin, (req, res) => {
  const m = db.getMatch(req.params.id);
  if (!m) return res.status(404).json({ error: "試合が見つかりません" });
  db.markResultSource(m.id, "hq");
  try {
    db.recordOp(m.tournament_id, "confirm",
      `結果確認: ${m.winner_name || ""} ${m.winner_sets || 0}-${m.loser_sets || 0} ${m.loser_name || ""}` +
      `（${m.event || ""} ${m.round || ""}）`,
      [m.id], db.snapshotMatchRows([m.id]));
  } catch (e) { /* ログ失敗は本処理に影響させない */ }
  res.json({ ok: true, result_source: "hq" });
});

// ─── 操作ログ + Undo (誤操作/抗議対応) ──────────────────────────
app.get("/api/tournaments/:id/op-log", requireAdmin, (req, res) => {
  res.json({ log: db.getOpLog(req.params.id, req.query.limit) });
});
app.post("/api/tournaments/:id/undo-last", requireAdmin, (req, res) => {
  const r = db.undoLastOp(req.params.id);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});
// 統合Undo(元に戻す): 編集操作(op_log)があればそれを、無ければ種目の抽選(draw_log)を取り消す。
app.post("/api/tournaments/:id/undo", requireAdmin, (req, res) => {
  const r = db.undoLast(req.params.id, req.body?.event || "");
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// ─── 審判結果入力 (本部に来ずに審判が結果報告) ──────────────────
// 管理側: トークン発行/再発行・ON/OFF・現在の設定取得。
// 審判側 (/api/ref/*): 管理キー不要、限定トークンで「結果報告のみ」。
//   テスト大会で先に有効化 → 裏側検証 → 本番大会で解禁、という段階運用を想定。

// 現在の設定 (トークン・有効/無効) を取得
app.get("/api/admin/tournaments/:id/referee-config", requireAdmin, (req, res) => {
  const cfg = db.getRefereeConfig(req.params.id);
  if (!cfg) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(cfg);
});
// トークン発行/再発行 (body.enable で有効化も同時指定可)。再発行で旧リンクは失効。
app.post("/api/admin/tournaments/:id/referee-token", requireAdmin, (req, res) => {
  const r = db.setRefereeToken(req.params.id, { enable: req.body ? req.body.enable : undefined });
  if (r && r.error) return res.status(404).json(r);
  res.json(r);
});
// 審判入力の ON/OFF 切替 (有効化時にトークン未発行なら自動発行)
app.put("/api/admin/tournaments/:id/referee-input", requireAdmin, (req, res) => {
  const r = db.setRefereeInputEnabled(req.params.id, !!(req.body && req.body.enabled));
  if (r && r.error) return res.status(404).json(r);
  res.json(r);
});
// 対昨年 進捗レース: 「昨年の同大会」への手動リンク設定/解除。body: { compare_id?:string(空で解除) }
app.put("/api/admin/tournaments/:id/compare", requireAdmin, (req, res) => {
  const r = db.setCompareTournament(req.params.id, (req.body && req.body.compare_id) || "");
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});
// 会場パスコード (#261): 要求ON/OFF・再生成・任意指定。会場で審判に伝える暗証番号。
// body: { required?:bool, code?:string, regenerate?:bool }
app.put("/api/admin/tournaments/:id/referee-passcode", requireAdmin, (req, res) => {
  const b = req.body || {};
  const r = db.setRefereePasscode(req.params.id, {
    required: b.required, code: b.code, regenerate: b.regenerate,
  });
  if (r && r.error) return res.status(404).json(r);
  res.json(r);
});
// コート別リンク (試験運用 #229): 全コート分のキーを返す。マスタトークンから自動導出。
app.get("/api/admin/tournaments/:id/referee-court-links", requireAdmin, (req, res) => {
  const r = db.getRefereeCourtLinks(req.params.id);
  if (!r) return res.status(400).json({ error: "審判入力が有効ではありません（先に「有効にする」を押してください）" });
  res.json(r);
});

// 審判が会場の他端末から到達できる base URL を決める。localhost/127.0.0.1 でアクセスしている
// (本部PCで開いた)場合は、QRに埋めても他端末から繋がらないため LAN IP に自動置換する。?base= で明示も可。
function refBaseUrl(req) {
  const explicit = String((req.query && req.query.base) || "").trim().replace(/\/$/, "");
  if (explicit) return explicit;
  const host = req.get("host") || ("localhost:" + PORT);
  if (/^(localhost|127\.0\.0\.1|\[?::1\]?)/.test(host)) {
    const lan = lanIPv4s()[0];
    if (lan) return "http://" + lan + ":" + PORT;
  }
  return (req.protocol || "http") + "://" + host;
}

// コート別 審判QR: 認証情報はURLフラグメントへ置く。#以降はHTTPリクエスト・プロキシログ・
// Refererに送られず、審判ページが初回だけCookieへ交換した直後に履歴からも消す。
// ローカル生成QR(qrcode 同梱)付きで返す。審判は担当コートのQRをスキャンするだけで入力に入れる
// (長いトークン付きURLの手入力=伝達難易度 を回避)。?courts=N で枚数、?base= で接続先を指定可。
app.get("/api/admin/tournaments/:id/referee-court-qr", requireAdmin, async (req, res) => {
  const links = db.getRefereeCourtLinks(req.params.id);
  if (!links) return res.status(400).json({ error: "審判入力が有効ではありません（先に「有効にする」を押してください）" });
  const t = db.getTournament(req.params.id);
  const base = refBaseUrl(req);
  // 標準の44台会場では41〜44番台の審判票も発行する。
  const want = parseInt(req.query.courts) || links.count;
  const n = Math.max(1, Math.min(want, links.count, 44));
  const courts = [];
  for (const l of links.links.slice(0, n)) {
    const url = base + "/ref#tid=" + encodeURIComponent(links.tournament_id) + "&court=" + l.court + "&ct=" + l.key;
    let qr = "";
    try { qr = await QRCode.toString(url, { type: "svg", margin: 1, width: 150 }); } catch (e) {}
    courts.push({ court: l.court, url, qr });
  }
  res.json({
    tournament_id: links.tournament_id, tournament_name: links.tournament_name, tournament_date: t?.date, base, count: n,
    passcode_required: !!(t && t.referee_passcode_required),
    courts,
  });
});

// 管理用 ローカルQR (機密URL向け: 審判トークン等を公開エンドポイントのアクセスログに残さない)。
// 返り値はインラインSVG文字列。<img> ではなくDOMへ直接挿入して使う。
app.get("/api/admin/qr", requireAdmin, async (req, res) => {
  const text = String((req.query && req.query.text) || "");
  if (!text || text.length > 1024) return res.status(400).json({ error: "textが不正です" });
  const size = Math.max(120, Math.min(parseInt(req.query.size) || 240, 480));
  try {
    const svg = await QRCode.toString(text, { type: "svg", margin: 1, width: size });
    res.json({ svg });
  } catch (e) { res.status(500).json({ error: "QR生成に失敗しました" }); }
});

// 公開 ローカルQR (非機密URL向け: 観戦ビュー共有など)。会場オフラインで外部QRサービスに依存しない。
// 濫用対策: 認証なしのため長さ上限+レート制限。出力は純粋な<path>のSVG(スクリプト無)で安全。
app.get("/api/qr.svg",
  rateLimit({ windowMs: 60000, max: 120, message: "リクエストが多すぎます。少し待って再試行してください。" }),
  async (req, res) => {
  const text = String((req.query && req.query.text) || "");
  if (!text || text.length > 512) return res.status(400).type("text/plain").send("bad text");
  const size = Math.max(120, Math.min(parseInt(req.query.size) || 260, 480));
  try {
    const svg = await QRCode.toString(text, { type: "svg", margin: 1, width: size });
    res.set("Content-Type", "image/svg+xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(svg);
  } catch (e) { res.status(500).type("text/plain").send("qr error"); }
});

// 審判ビュー: 現在台に入っている試合 (PII除外・管理キー不要・トークンのみ)
// トークン漏洩時のスクレイピング/DoS 対策にレート制限 (正規の審判は12秒間隔ポーリング)。
app.get("/api/ref/state",
  rateLimit({ windowMs: 60000, max: 120, message: "リクエストが多すぎます。少し待って再試行してください。" }),
  requireReferee, (req, res) => {
  const v = db.getRefereeView(req.refTournament.id, req.refCourt);
  if (!v) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(v);
});
// 会場パスコードの総当たり対策 (#261強化): パスコードは短い数字のため、
// per-IP の「連続失敗」計数で一時ブロックする。正解でクリアするので正規の審判は影響なし。
// (報告自体は本部承認制で守られているが、総当たりによる承認待ちスパムを防ぐ)
const _refPassFail = new Map(); // ip -> { count, resetAt }
const REF_PASS_MAX = 10, REF_PASS_WINDOW = 5 * 60000; // 5分で10回失敗まででブロック
setInterval(() => { const now = Date.now(); for (const [ip, e] of _refPassFail) if (now > e.resetAt) _refPassFail.delete(ip); }, REF_PASS_WINDOW).unref();
function refPassBlocked(ip) { const e = _refPassFail.get(ip); return !!(e && Date.now() <= e.resetAt && e.count >= REF_PASS_MAX); }
function refPassFail(ip) { const now = Date.now(), e = _refPassFail.get(ip); if (!e || now > e.resetAt) _refPassFail.set(ip, { count: 1, resetAt: now + REF_PASS_WINDOW }); else e.count++; }
function refPassOk(ip) { _refPassFail.delete(ip); }
const REF_PASS_BLOCK_MSG = "試行回数が多すぎます。しばらく待ってから再度お試しください。";
// 会場パスコード照合 (#261): 審判ページが入力前に正誤を確認するための軽量エンドポイント。
// 要求OFFなら常に ok:true。最終的な担保は finish 側でも再検証する。
app.post("/api/ref/verify-passcode",
  rateLimit({ windowMs: 60000, max: 60, message: "リクエストが多すぎます。少し待って再試行してください。" }),
  requireReferee, (req, res) => {
  const ip = _coachIp(req);
  if (refPassBlocked(ip)) return res.status(429).json({ error: REF_PASS_BLOCK_MSG });
  const ok = db.verifyRefereePasscode(req.refTournament.id, req.body && req.body.passcode);
  if (ok) refPassOk(ip); else refPassFail(ip);
  res.json({ ok: !!ok });
});
// 審判による結果送信。winner-only 可 (sets 空でOK / セット数も任意で送れる)。
// セキュリティ: そのトークンの大会の「台に入っている」試合だけ確定可能。
function requireRefMatchWrite(req, res, next) {
  // 会場パスコード (#261): 要求ONの大会は、正しいパスコードが無いと報告不可。
  // 総当たり対策: verify-passcode と同じ per-IP 失敗ゲートで保護。
  const _refIp = _coachIp(req);
  if (refPassBlocked(_refIp)) return res.status(429).json({ error: REF_PASS_BLOCK_MSG, passcode_error: true });
  if (!db.verifyRefereePasscode(req.refTournament.id, req.body && req.body.passcode)) {
    refPassFail(_refIp);
    return res.status(403).json({
      error: "会場パスコードが正しくありません。本部にご確認ください。",
      passcode_error: true,
    });
  }
  refPassOk(_refIp);
  const m = db.getMatch(req.params.id);
  if (!m) return res.status(404).json({ error: "試合が見つかりません" });
  if (m.tournament_id !== req.refTournament.id)
    return res.status(403).json({ error: "この試合はこのリンクの対象外です" });
  // コート別トークンは自分のコートの試合のみ報告可 (#229)
  if (req.refCourt && Number(m.table_no) !== Number(req.refCourt))
    return res.status(403).json({ error: "このリンクはコート" + req.refCourt + "専用です。担当コートの試合のみ報告できます。" });
  if (m.status !== "on_table")
    return res.status(409).json({ error: "この試合は現在コートに入っていません。本部にご確認ください。" });
  req.refMatch = m;
  next();
}
app.post("/api/ref/matches/:id/finish",
  rateLimit({ windowMs: 60000, max: 120, message: "送信が多すぎます。少し待って再試行してください。" }),
  requireReferee, requireRefMatchWrite, replayMatchWrite, (req, res) => {
  const m = req.refMatch;
  // 確定せず「本部承認待ち」の暫定結果として保存 (承認されるまでコートに残す #223)
  const r = db.setPendingResult(req.params.id, req.body || {});
  if (r && r.error) return res.status(r.conflict?409:400).json(r);
  db.recordOp(m.tournament_id, "report",
    `審判報告(承認待ち): ${r.pending.winner_name || ""} の勝ち` +
    `（${m.event || ""} ${m.round || ""} コート${m.table_no || "?"}）`,
    [m.id], db.snapshotMatchRows([m.id]));
  res.json({
    ok: true, awaiting_approval: true,
    winner_name: r.pending.winner_name, loser_name: r.pending.loser_name,
    winner_sets: r.pending.winner_sets, loser_sets: r.pending.loser_sets,
  });
});

// 審判のセットカウント速報 (表示専用の暫定値・観戦画面の「2-1 第4セット」用)。
// finish(最終報告・承認制)とは別経路: 進出処理も承認も無く、確定/呼出/戻すで消える。
// ガード列は finish と同一(パスコード/大会一致/コート一致/on_table)。op_id は冪等ミドルウェアが拾う。
// recordOp は呼ばない(undo対象の結果操作ではない・セット毎の更新でop_logを埋めない)。
app.post("/api/ref/matches/:id/live-score",
  rateLimit({ windowMs: 60000, max: 240, message: "送信が多すぎます。少し待って再試行してください。" }),
  requireReferee, requireRefMatchWrite, replayMatchWrite, (req, res) => {
  const r = db.setLiveScore(req.params.id, { s1: req.body && req.body.s1, s2: req.body && req.body.s2, by: "referee" });
  if (r && r.error) return res.status(400).json(r);
  res.json({ ok: true, live: r.live });
});

// 審判の暫定結果を本部が承認 → 確定 (勝者を進出させコートから外す) #223
app.post("/api/matches/:id/approve-result", requireAdmin, replayMatchWrite, (req, res) => {
  const m = db.getMatch(req.params.id);
  if (!m) return res.status(404).json({ error: "試合が見つかりません" });
  const pend = db.getPendingResult(req.params.id);
  if (!pend) return res.status(400).json({ error: "承認待ちの結果がありません" });
  // 前方チェーン全体を undo 対象に (BYE連鎖で次戦より先まで波及するため。#undo)
  const ids = db.collectForwardChain(m.id);
  const before = db.snapshotMatchRows(ids);
  const r = db.resolvePendingResult(m.id,req.body?.if_match,true);
  if (!r) return res.status(404).json({ error: "試合が見つかりません" });
  if (r.conflict) return res.status(409).json(r);   // 同時編集の衝突: 別端末が先に別結果で確定済み
  if (r.error) return res.status(400).json(r);
  db.recordOp(m.tournament_id, "approve",
    `結果承認: ${r.winner_name || ""} ${r.winner_sets || 0}-${r.loser_sets || 0} ${r.loser_name || ""}` +
    `（${m.event || ""} ${m.round || ""}）`,
    ids, before);
  res.json({ ok: true, winner_name: r.winner_name, loser_name: r.loser_name,
    winner_sets: r.winner_sets, loser_sets: r.loser_sets });
});
// 審判の暫定結果を却下 (コートに戻す・結果は確定しない) #223
app.post("/api/matches/:id/reject-result", requireAdmin, replayMatchWrite, (req, res) => {
  const m = db.getMatch(req.params.id);
  if (!m) return res.status(404).json({ error: "試合が見つかりません" });
  const result = db.resolvePendingResult(m.id,req.body?.if_match,false);
  if (result.error) return res.status(409).json(result);
  try {
    db.recordOp(m.tournament_id, "reject",
      `結果報告を却下（${m.event || ""} ${m.round || ""} コート${m.table_no || "?"}）`,
      [m.id], db.snapshotMatchRows([m.id]));
  } catch (e) { /* ログ失敗は無視 */ }
  res.json({ ok: true });
});

// ── ブラケット JSON エクスポート/インポート ─────────
app.get("/api/tournaments/:id/bracket/export", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (event) {
    const data = db.exportBracket(req.params.id, event);
    if (!data) {
      // 大会が無い=404。大会はあるが表が未生成=200(error文言で呼出元が「未作成」表示)。
      // 「未生成」を404にすると正常運用でもブラウザのコンソールが404で汚れるため200で返す。
      if (!db.getTournament(req.params.id)) return res.status(404).json({ error: "大会が見つかりません" });
      return res.json({ error: "この種目のトーナメント表はまだありません", no_bracket: true });
    }
    if (data && typeof data === "object" && !Array.isArray(data)) data.bracket_rev = db.bracketRev(req.params.id, event);
    res.json(data);
  } else {
    const data = db.exportAllBrackets(req.params.id);
    if (!data) return res.status(404).json({ error: "大会が見つかりません" });
    res.json(data);
  }
});
// 同じデータを公開API側でも取得可能（読み取り専用）
app.get("/api/public/tournaments/:id/bracket/export", requirePublicTournament, (req, res) => {
  const event = req.query.event;
  if (event) {
    const data = db.exportBracket(req.params.id, event);
    if (!data) {
      // 大会が無い=404。大会はあるが表が未生成=200(error文言で呼出元が「未作成」表示)。
      // 「未生成」を404にすると正常運用でもブラウザのコンソールが404で汚れるため200で返す。
      if (!db.getTournament(req.params.id)) return res.status(404).json({ error: "大会が見つかりません" });
      return res.json({ error: "この種目のトーナメント表はまだありません", no_bracket: true });
    }
    if (data && typeof data === "object" && !Array.isArray(data)) data.bracket_rev = db.bracketRev(req.params.id, event);
    res.json(data);
  } else {
    const data = db.exportAllBrackets(req.params.id);
    if (!data) return res.status(404).json({ error: "大会が見つかりません" });
    res.json(data);
  }
});

// 申込との照合・通常取込は進行担当が行う。複数種目の中にある強制上書きも、書き込む前に一括して保護する。
function requireBracketOverwrite(req, res, next) {
  const forced = part => !!part?.force || (Array.isArray(part?.brackets) && part.brackets.some(forced));
  if (req.body?.dry_run || !forced(req.body)) return next();
  return requireCriticalOwner(req, res, next);
}
app.post("/api/tournaments/:id/bracket/import", requireAdmin, blockOngoingBracketEdit, requireBracketOverwrite, (req, res) => {
  const _ev = req.body && req.body.event;
  if (_ev && bracketRevStale(req.params.id, _ev, req.body)) return sendBracketConflict(res, req.params.id, _ev);
  // dry_run: 何も書き込まず、申込との結びつき(表にいない申込者・申込のない人・1人に決められない人)を返す。
  // 本番の取り込みは、確かめることが残っていれば何も書かずに 400 と一覧を返す(entry_review で確かめた内容を受け取る)。
  if (req.body && req.body.dry_run) {
    const plan = db.planBracketImport(req.params.id, req.body);
    return res.status(plan.error ? 400 : 200).json(plan);
  }
  const r = db.importBracket(req.params.id, req.body || {}, { require_review: true });
  if (r.error) return res.status(r.stale_import ? 409 : 400).json(r);
  res.json(_ev ? { ...r, bracket_rev: db.bracketRev(req.params.id, _ev) } : r);
});

// ── 取込の「要確認(手動推奨)」対戦: 一覧と、運営が勝者を選んで確定・取り消し ──
// 確定するまで勝敗に入れない。確定した人(担当コード)と日時を試合に残す。
function reviewActor(req) {
  const s = sessionOf(req);
  if (s && s.kind === "account") return validOperatorCode(accountAuditCode(s.principal_id)) || "(アカウント)";
  return validOperatorCode(req.body && req.body.operator) || "(担当コード未設定)";
}
app.get("/api/tournaments/:id/review-matches", requireAdmin, (req, res) => {
  if (!db.getTournamentMeta(req.params.id)) return res.status(404).json({ error: "大会が見つかりません" });
  res.json({ items: db.getReviewMatches(req.params.id) });
});
app.post("/api/tournaments/:id/review-matches/:mid/resolve", requireAdmin, requireSameOrigin, (req, res) => {
  const b = req.body || {};
  const r = db.resolveReviewMatch(req.params.id, req.params.mid, { winner_slot: b.winner_slot, winner_sets: b.winner_sets, loser_sets: b.loser_sets, walkover: b.walkover === true, by: reviewActor(req) });
  if (r.error) return res.status(r.conflict_next ? 409 : 400).json(r);
  res.json(r);
});
app.post("/api/tournaments/:id/review-matches/:mid/undo", requireAdmin, requireSameOrigin, (req, res) => {
  const r = db.undoReviewMatch(req.params.id, req.params.mid, reviewActor(req));
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// ドラッグ&ドロップ: 1回戦の選手位置を入れ替え
// トーナメント表の手動ロック(種目単位)。ロック中は入替・スロット編集を拒否。
app.post("/api/tournaments/:id/bracket/lock", requireAdmin, (req, res) => {
  const { event, locked } = req.body || {};
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.setBracketLock(req.params.id, event, locked === true);
  if (r.error) return res.status(400).json(r);
  res.json(r);
});

// エクセル風 枠グリッド用データ(トーナメント管理タブ): 1回戦スロット×entrant 結合
app.get("/api/tournaments/:id/bracket/grid", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const data = db.getBracketGrid(req.params.id, event);
  if (!data) return res.status(404).json({ error: "ブラケットが見つかりません" });
  data.bracket_rev = db.bracketRev(req.params.id, event);
  res.json(data);
});
// 氏名/所属の編集を表(matches の非正規化名)へ波及。割当・結果は変えず name/team のみ再同期。
// 冪等(現entrantの表示名を該当スロットへ反映するだけ)で、スロット移動とは直交するため base_rev ガードは付けない
// (名前編集の本来の楽観ロックは entrant 側 occStale が担う)。同時にスロット入替があっても安全に共存する。
app.post("/api/tournaments/:id/bracket/resync-names", requireAdmin, (req, res) => {
  const event = req.body && req.body.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.syncEntrantsToBracket(req.params.id, event);
  if (r && r.error) return res.status(400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});
// ダブルスのペア構成を組み替え(2ペアの相方を交換)。body: { event, a_entrant_id, b_entrant_id, base_rev }
app.post("/api/tournaments/:id/bracket/swap-partner", requireAdmin, blockOngoingBracketEdit, (req, res) => {
  const b = req.body || {};
  if (!b.event) return res.status(400).json({ error: "event が必要です" });
  if (bracketRevStale(req.params.id, b.event, b)) return sendBracketConflict(res, req.params.id, b.event);
  const r = db.swapEntrantPartners(req.params.id, b.event, b.a_entrant_id, b.b_entrant_id);
  if (r && r.error) return res.status(400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, b.event) });
});
// 整合性チェック(ダブルス並び): 種目内の全ダブルスの選手1↔選手2を一括入替。body: { event, base_rev }
app.post("/api/tournaments/:id/bracket/swap-doubles-order", requireAdmin, blockOngoingBracketEdit, (req, res) => {
  const event = req.body && req.body.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  if (bracketRevStale(req.params.id, event, req.body)) return sendBracketConflict(res, req.params.id, event);
  const r = db.swapDoublesOrder(req.params.id, event);
  if (r && r.error) return res.status(400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, event) });
});

// ═══ 割当表(案B P3-2): 座席表エディタの読み書きAPI ═══════════════════════
// 注意: これらは blockOngoingBracketEdit を通さない(下書き編集はmatchesに触れず、確定の可否は
// confirmSheet が「進行中は新種目の初回確定のみ可」というより正確なルールで判定するため)。
app.get("/api/tournaments/:id/bracket/sheet", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.getSheetState(req.params.id, event));
});
app.post("/api/tournaments/:id/bracket/sheet/draft", requireAdmin, (req, res) => {
  const event = req.body && req.body.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.ensureDraftSheet(req.params.id, event);
  if (r && r.error) return res.status(400).json(r);
  res.json({ ok: true, draft: { ...r, seats: r.seats } });
});
app.post("/api/tournaments/:id/bracket/sheet/ops", requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!b.event) return res.status(400).json({ error: "event が必要です" });
  const r = db.applySheetOps(req.params.id, b.event, b.base_hash || "", b.ops || []);
  if (r && r.conflict) return res.status(409).json(r);
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});
app.post("/api/tournaments/:id/bracket/sheet/undo", requireAdmin, (req, res) => {
  const event = req.body && req.body.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.undoSheetOp(req.params.id, event);
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});
// 取込用テンプレExcel(種目タイプ別・番号一致保証)。type未指定は event_config から自動判定。
app.get("/api/tournaments/:id/bracket/roster-template.xlsx", requireAdmin, (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    if (!tournament) return res.status(404).json({ error: "大会が見つかりません" });
    const event = req.query.event || "";
    let type = req.query.type || "";
    if (!type) {
      try {
        const cfg = JSON.parse(tournament.event_config || "[]").find(c => c && c.name === event) || {};
        type = cfg.type === "team" ? "team" : (/ダブルス/.test(event) || cfg.type === "doubles") ? "doubles" : "singles";
      } catch (e) { type = "singles"; }
    }
    const buf = reports.buildRosterTemplateXlsx(tournament, event, type);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("取込テンプレート", tournament, "xlsx", event || type), "roster-template.xlsx"));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch (e) { res.status(500).json({ error: "テンプレ生成に失敗: " + e.message }); }
});
// 白紙トーナメント表(罫線のみ・大会非依存)。人数を入れるだけで手書き記入用の空ブラケットを出す。
app.get("/api/blank-bracket.xlsx", requireAdmin, (req, res) => {
  try {
    const size = Number(req.query.size);   // parseInt だと 16.5 が黙って 16 になるため Number で厳格化
    if (!Number.isInteger(size) || size < 2 || size > 1024) {
      return res.status(400).json({ error: "size は 2〜1024 の整数で指定してください" });
    }
    const buf = reports.buildBlankBracketXlsx({
      size,
      title: String(req.query.title || "").slice(0, 100),
      event: String(req.query.event || "").slice(0, 50),
      date: String(req.query.date || "").slice(0, 20),
      venue: String(req.query.venue || "").slice(0, 100),
      positionsFn: db.bracketPositions,
    });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("白紙トーナメント表", { name: req.query.title, date: req.query.date }, "xlsx", req.query.event, size + "名"), "blank-bracket.xlsx"));
    res.setHeader("Cache-Control", "no-store");
    res.send(buf);
  } catch (e) { res.status(500).json({ error: "白紙トーナメント表の生成に失敗: " + e.message }); }
});
// 下書きシートの表プレビュー(統合エディタ用): 「確定するとこうなる」木を書込なしで返す
app.get("/api/tournaments/:id/bracket/sheet/bracket-preview", requireAdmin, (req, res) => {
  const event = req.query.event;
  if (!event) return res.status(400).json({ error: "event が必要です" });
  const r = db.previewSheetBracket(req.params.id, event);
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});
// 版間差分(A4差分掲示票の材料): 第from版→第to版の変更一覧
app.get("/api/tournaments/:id/bracket/sheet/diff", requireAdmin, (req, res) => {
  const event = req.query.event;
  const from = parseInt(req.query.from), to = parseInt(req.query.to);
  if (!event || !Number.isInteger(from) || !Number.isInteger(to)) {
    return res.status(400).json({ error: "event, from, to が必要です" });
  }
  const r = db.getSheetDiffBetween(req.params.id, event, from, to);
  if (r && r.error) return res.status(400).json(r);
  res.json(r);
});
// 出力履歴の記録(管理画面の明示的な印刷・出力操作のみが呼ぶ。公開GETは記録しない)
app.post("/api/tournaments/:id/bracket/print-log", requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!b.event) return res.status(400).json({ error: "event が必要です" });
  res.json(db.recordPrintLog(req.params.id, b.event, b.kind || ""));
});
app.post("/api/tournaments/:id/bracket/sheet/confirm", requireAdmin, requireForcedChange, (req, res) => {
  const b = req.body || {};
  if (!b.event) return res.status(400).json({ error: "event が必要です" });
  const r = db.confirmSheet(req.params.id, b.event, { by: b.by || "", reason: b.reason || "", force: !!b.force });
  if (r && r.needs_force) return res.status(400).json(r);
  if (r && r.error) return res.status(r.ongoing ? 403 : 400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, b.event) });
});
// 当日の変更(進行中でも可): 2枠入替(両者未開始)/補欠差替(未配置→枠)。理由必須・必ず新版採番。
app.post("/api/tournaments/:id/bracket/sheet/patch", requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!b.event) return res.status(400).json({ error: "event が必要です" });
  const r = db.patchSheet(req.params.id, b.event, b);
  if (r && r.error) return res.status(400).json(r);
  res.json({ ...r, bracket_rev: db.bracketRev(req.params.id, b.event) });
});

app.put("/api/tournaments/:id/court-layout", requireAdmin, (req, res) => {
  const r = db.setCourtLayout(req.params.id, req.body || {});
  if (r?.error) return res.status(409).json(r);
  if (!r) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(r);
});

// ── 申込管理 (admin) ─────────────────────────────
// 申込台帳(entry_note=連絡先PIIを含む)。利用元は admin の申込管理のみ → 要管理キー。
app.get("/api/tournaments/:id/entries", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(db.getEntries(req.params.id, req.query.status));
});
app.post("/api/tournaments/:id/entries", requireAdmin, (req, res) => {
  // 管理者直接追加（auto_confirm: true）
  const r = db.createEntry(req.params.id, { ...req.body, auto_confirm: true });
  if (r.error) return res.status(400).json(r);
  res.status(201).json(r);
});
// 申込の承認状態/シード操作は entrants(申込の正本)に対して行う。:pid は entrant.id (Phase1)。
app.put("/api/tournaments/:id/entries/:pid/status", requireAdmin, (req, res) => {
  const { status } = req.body || {};
  if (!["pending", "confirmed", "rejected"].includes(status)) {
    return res.status(400).json({ error: "status は pending/confirmed/rejected" });
  }
  const saved = db.withEntryChangeTransaction(() => {
    const before = db.getEntrant(req.params.pid);
    const result = db.setEntrantStatus(req.params.pid, status);
    const change = !result.error && before && db.recordAdminEntrantChange(before, db.getEntrant(req.params.pid), {notifyOffice:mailer.isEnabled() ? "enabled" : "disabled"});
    return { result, change };
  });
  const r = saved.result;
  if (r.error) return res.status(404).json(r);
  backupFromChange(saved.change);
  res.json(r);
});
app.put("/api/tournaments/:id/entries/:pid/seed", requireAdmin, (req, res) => {
  const { seed } = req.body || {};
  const r = db.setEntrantSeed(req.params.pid, seed);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

// スーパーシード: 登場ラウンド(予選免除)を設定。1=1回戦から(既定), R=R回戦から登場。
// 標準配置の生成時に 2^(entry_round-1) ラウンドぶん BYE 上がりになる。
app.put("/api/tournaments/:id/entries/:pid/entry-round", requireAdmin, (req, res) => {
  const { entry_round } = req.body || {};
  const r = db.setEntrantEntryRound(req.params.pid, entry_round);
  if (r.error) return res.status(404).json(r);
  res.json(r);
});

// ── Phase4: データ品質(種目名と gender/category の不整合・ふりがな欠落 を検出/修正) ──
app.get("/api/tournaments/:id/entry-issues", requireAdmin, (req, res) => {
  res.json(db.findEntrantDataIssues(req.params.id));
});
// PII 削除依頼対応: 申込原本と紐づく entrants の連絡先を匿名化(構造は残す)。閲覧トークンも失効。
app.delete("/api/submissions/:id/pii", requireOwner, requireCriticalOwner, (req, res) => {
  const r = db.deleteSubmissionPII(req.params.id, { revoke_tokens: true });
  if (r.error) return res.status(404).json(r);
  auditOwner(req, "pii_delete_one", "submission=" + req.params.id);
  res.json(r);
});
// 保持期間超過の申込原本PIIを手動で一括匿名化(?days=N)。env PII_RETENTION_DAYS 既定。
app.post("/api/admin/purge-submission-pii", requireOwner, requireCriticalOwner, (req, res) => {
  const days = req.query.days || req.body?.days || process.env.PII_RETENTION_DAYS;
  const r = db.purgeOldSubmissionPII(days);
  auditOwner(req, "pii_purge_old", "days=" + (days || ""));
  res.json(r);
});
app.post("/api/tournaments/:id/entries/:pid/fix", requireAdmin, (req, res) => {
  const saved = db.withEntryChangeTransaction(() => {
    const before = db.getEntrant(req.params.pid);
    const result = db.fixEntrant(req.params.pid, req.body || {});
    const change = !result.error && before && db.recordAdminEntrantChange(before, db.getEntrant(req.params.pid), {notifyOffice:mailer.isEnabled() ? "enabled" : "disabled"});
    return { result, change };
  });
  const r = saved.result;
  if (r.error) return res.status(400).json(r);
  backupFromChange(saved.change);
  res.json(r);
});
// 申込の選手照合(案A): 自動一致・要確認・新規候補の一覧と、人による確定。
app.get("/api/tournaments/:id/player-matches", requireAdmin, (req, res) => {
  res.json(db.getPlayerMatchReview(req.params.id));
});
app.post("/api/tournaments/:id/player-matches/rematch", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  res.json(db.rematchTournamentPlayers(req.params.id));
});
// 申込された選手の選手DB連携(プレビュー→適用)。適用の直前にバックアップを取る。統合(マージ)はしない。
app.get("/api/tournaments/:id/player-sync/plan", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(db.planEntrantPlayerSync(req.params.id));
});
app.post("/api/tournaments/:id/player-sync/apply", requireLedgerOwner, requireCriticalOwner, backupBeforeBulk, (req, res) => {
  const b = req.body || {};
  const r = db.applyEntrantPlayerSync(req.params.id, { expected: b.expected, by: _opCode(req) });
  if (r.error) return res.status(r.status || 400).json(r);
  res.json(withBackup(req, r));
});
app.post("/api/entrants/:id/player-match", requireAdmin, (req, res) => {
  const b = req.body || {};
  const r = db.resolveEntrantPlayerMatch(req.params.id, String(b.slot || ""), String(b.action || ""),
    { player_id: b.player_id, by: b.by });
  if (r.error) return res.status(r.status || 400).json(r);
  res.json(r);
});
app.post("/api/tournaments/:id/entry-issues/bulk-fix", requireLedgerOwner, requireBulkChange, backupBeforeBulk, (req, res) => {
  res.json(withBackup(req, db.bulkFixEntrantInference(req.params.id, req.body || {})));
});
app.put("/api/tournaments/:id/entry-settings", requireAdmin, (req, res) => {
  const body = req.body || {};
  // 源を断つ: 保存時に event_config の種目 name を必ず文字列化する(壊れた name=オブジェクトを弾く)
  if (Array.isArray(body.event_config)) {
    body.event_config = body.event_config.map(e => (e && typeof e === "object") ? { ...e, name: _eventNameStr(e.name) } : e);
  }
  const r = db.updateEntrySettings(req.params.id, body);
  if (!r) return res.status(404).json({ error: "大会が見つかりません" });
  res.json(r);
});

// ═══ インポート/エクスポート ══════════════════════════
app.get("/api/export/all", (req, res, next) => {
  if (["players_csv", "matches_csv"].includes(req.query.report)) return requireAdmin(req, res, next);
  return requireArchiveOwner(req, res, () => requireCriticalOwner(req, res, next));
}, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const report = req.query.report;
  if (report === undefined) {
    auditOwner(req, "export_all");
    return res.json(db.exportAllData());
  }
  // CSVには帳票の列だけを返す。全DBや申込原本をブラウザに渡さない。
  if (report === "players_csv") {
    const rows = db.getPlayers().map(p => [p.name, p.furigana, p.team, p.gender === "female" ? "女子" : "男子",
      p.appearances || 0, p.match_wins || 0, p.match_losses || 0]);
    auditOwner(req, EXPORT_LOG_KINDS.players_csv);
    return res.json({ rows });
  }
  if (report === "matches_csv") {
    if (currentAppMode() === "entry") return res.sendStatus(404);
    const rows = db.getTournaments().flatMap(t => db.getMatchesByTournament(t.id).map(m => [
      t.name, t.date, m.event, m.round, m.winner_name, m.winner_team, m.loser_name, m.loser_team,
      m.winner_sets, m.loser_sets, (m.sets || []).map(s => s[0] + "-" + s[1]).join(" | ")]));
    auditOwner(req, EXPORT_LOG_KINDS.matches_csv);
    return res.json({ rows });
  }
  res.status(400).json({ error: "書き出しの種類が正しくありません" });
});
app.post("/api/import/players", requireLedgerOwner, requireCriticalOwner, (req, res) => {
  res.json(db.importPlayers(req.body.players || []));
});

// ═══ 統計 ═══════════════════════════════════════════════
app.get("/api/stats", sendStats);
app.get("/api/last-updated", (req, res) => { res.json({ t: db.getLastUpdated() }); });
app.get("/api/health", (req, res) => {
  // 公開ヘルスチェックは最小限のみ (M1: バージョン/メモリ/環境などの内部情報は出さない)。
  // 詳細は admin 専用の /api/diagnostics で確認する。
  let dbOk = false;
  try { dbOk = db.checkDatabase(); } catch (e) { dbOk = false; }
  res.setHeader("Cache-Control", "no-store");
  res.status(dbOk ? 200 : 503).json({ ok: dbOk, time: new Date().toISOString() });
});

// 端末接続案内(LAN URL + ローカル生成QR)。会場オフラインでも外部QRサービスに依存しない(qrcode 同梱)。
// 本部ホストで開いた管理画面が、他の運営端末/大画面/観客端末の接続先を提示するのに使う。
app.get("/api/lan-info", requireAdmin, async (req, res) => {
  const ips = lanIPv4s();
  const targets = [
    { path: "admin", label: "運営(他端末)" },
    { path: "viewer/live", label: "大画面(コート)" },
    { path: "viewer", label: "観戦(選手・観客)" },
  ];
  const urls = [];
  for (const ip of ips) {
    for (const t of targets) {
      const url = `http://${ip}:${PORT}/${t.path}`;
      let qr = "";
      try { qr = await QRCode.toString(url, { type: "svg", margin: 1, width: 150 }); } catch (e) {}
      urls.push({ ip, label: t.label, path: t.path, url, qr });
    }
  }
  res.json({ port: Number(PORT) || PORT, ips, urls });
});

// ═══ 診断 API (admin 専用) ═══
// 直近のエラー・リクエスト・サーバー状態を返す
// 動作状況(メモリ・ディスク・エラー履歴)は内部情報なのでオーナーだけが見る
app.get("/api/diagnostics", requireArchiveOwner, (req, res) => {
  const mem = process.memoryUsage();
  let dbStats = null, dbSize = null;
  try { dbStats = db.getStats(); } catch (e) { dbStats = { error: String(e.message || e) }; }
  try {
    const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "tournament.db");
    if (fs.existsSync(DB_PATH)) {
      dbSize = fs.statSync(DB_PATH).size;
    }
  } catch {}

  res.json({
    server: {
      started_at: DIAG.startedAt,
      uptime_sec: Math.round(process.uptime()),
      node_version: process.version,
      platform: process.platform,
      env: process.env.NODE_ENV || "development",
      pid: process.pid,
      memory_mb: {
        rss: Math.round(mem.rss / 1024 / 1024),
        heap_used: Math.round(mem.heapUsed / 1024 / 1024),
        heap_total: Math.round(mem.heapTotal / 1024 / 1024),
      },
    },
    db: {
      ...dbStats,
      file_size_mb: dbSize ? Math.round(dbSize / 1024 / 1024 * 100) / 100 : null,
    },
    // ディスク残量 (DB/スナップショットが置かれるボリューム)。満杯になると書込失敗→運用停止のため監視用。
    disk: (() => {
      try {
        if (typeof fs.statfsSync !== "function") return null;  // Node 18.15+/19.6+
        const dbp = process.env.DB_PATH || path.join(__dirname, "data", "tournament.db");
        const s = fs.statfsSync(path.dirname(dbp));
        const free = s.bavail * s.bsize, total = s.blocks * s.bsize;
        return {
          free_gb: Math.round(free / 1e9 * 100) / 100,
          total_gb: Math.round(total / 1e9 * 100) / 100,
          used_pct: total ? Math.round((1 - free / total) * 1000) / 10 : null,
        };
      } catch (e) { return { error: String(e.message || e) }; }
    })(),
    traffic: {
      total_requests: DIAG.totalRequests,
      error_count: DIAG.errorCount,
      error_rate: DIAG.totalRequests > 0
        ? Math.round(DIAG.errorCount / DIAG.totalRequests * 10000) / 100 + "%"
        : "0%",
    },
    recent_errors: DIAG.errors.slice(0, 50),
    recent_requests: DIAG.recentRequests.slice(0, 50),
  });
});

// 診断ログクリア (admin)
app.post("/api/diagnostics/clear", requireArchiveOwner, requireCriticalOwner, (req, res) => {
  DIAG.errors = [];
  DIAG.recentRequests = [];
  DIAG.errorCount = 0;
  DIAG.totalRequests = 0;
  res.json({ ok: true });
});

// ═══ 静的ファイル ═══════════════════════════════════════
const publicDir = path.join(__dirname, "public");
// 運用ファイルには静的マウントも画面のフォールバックも設けない。
app.use(["/data", "/snapshots", "/backups", "/etc"], (_req, res) => res.sendStatus(404));
app.get(/^\/(?:\.env(?:\..*)?|[^/]+\.env)$/i, (_req, res) => res.sendStatus(404));
const shellName = file => path.relative(publicDir, file).split(path.sep).join("/").toLowerCase();
// 更新したJS/CSS/HTMLが必ず反映されるよう「都度再検証」(no-cache=ETagで304判定・キャッシュ自体は許可)。
// これを付けないとブラウザのヒューリスティックキャッシュで古い common.js 等が使われ、
// 進行管理の確定ボタンが無反応になる等の事故が起きるため。
// 版付与(?v=)されたリクエストは内容が確定しているので長期 immutable キャッシュ可。版が無い直アクセスは
// 従来どおり no-cache(毎回再検証)で安全側。これで「?v= 版busting × no-cache」の相殺を解消し、会場200台が
// common.js/css/アイコンを毎回再検証する往復を消す(ASSET_VER はデプロイ毎に変わるので古コード固着なし)。
function publicAssets(dir) {
  const serve = express.static(path.join(publicDir, dir), staticOpts);
  return (req, res, next) => {
    let p;
    try { p = decodeURIComponent(req.path); } catch (_) { return res.sendStatus(404); }
    if (p.split("/").some(s => s.startsWith("."))) return res.sendStatus(404);
    if (!path.extname(p)) return next(); // 画面URLは既存のHTMLルートへ渡す。
    if (!/\.(?:js|css|html|svg|png|jpe?g|webp|woff2|webmanifest)$/i.test(p) &&
        !(dir === "shared" && ["/fonts/LICENSE-roboto-condensed.txt", "/assets/README_通知アイコン.txt"].includes(p))) return res.sendStatus(404);
    res._ktVersioned = req.query.v != null;
    return serve(req, res, next);
  };
}
const staticOpts = {
  index: false, dotfiles: "ignore",
  setHeaders(res, file) {
    const shell = shellName(file);
    if (isProtectedShell(shell)) {
      // 静的配信は版を注入しない。URLではなく実際に選ばれた配布ファイルで判定する。
      // 配備中にファイルが入れ替わっても、読み取り失敗を共通の緩い許可に戻さない。
      let policy = contentSecurityPolicy("script-src 'none'");
      try { policy = shellCsp(shell, fs.readFileSync(file, "utf8")); }
      catch (err) { console.error("[CSP] 配布HTMLの読み取りに失敗:", shell, err.code || err.name); }
      res.setHeader("Content-Security-Policy", policy);
      res.setHeader("Cache-Control", "no-cache");
    } else {
      res.setHeader("Cache-Control", res._ktVersioned ? "public, max-age=31536000, immutable" : "no-cache");
    }
  },
};

// ── アセットのキャッシュ破棄 ───────────────────────────────────────
// デプロイ(サーバ再起動)ごとに変わるバージョンを、index HTML 内の /shared/ と受付台帳のアセット
// 参照に注入する。これにより古い common.js 等がブラウザに残り続ける事故を根絶
// (例: TT.playerStatsSection is not a function)。
const ASSET_VER = Date.now().toString(36);
function _serveVersionedHtml(file, cacheControl = "no-cache") {
  const shell = shellName(file);
  return (req, res) => {
    const release = releaseVersionLabel();
    fs.readFile(file, "utf8", (err, html) => {
      if (err) return res.status(404).type("html").send("<h1>not found</h1>");
      // js/css に加え、ほぼ不変のアイコン(svg/png/webp)・サブディレクトリ(/shared/assets/...)も版付与し
      // immutable 化に乗せる(毎回再検証の往復を消す)。href/src の ?v= 既存分は付け替える。
      const out = html.replaceAll("__KTTA_RELEASE_VERSION__", release)
        .replace(/(\/shared\/[A-Za-z0-9_.\-/]+\.(?:js|css|svg|png|webp)|\/admin\/(?:admin-app|admin-core|admin-login|operation-desk|match-paper|bracket-import|entry-desk|entry-statistics|session-guard|login-security|participation|player-ledger|team-ledger|kushiro)\.(?:js|css))(\?v=[^"']*)?/g, `$1?v=${ASSET_VER}`);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (isProtectedShell(shell)) res.setHeader("Content-Security-Policy", shellCsp(shell, out));
      // no-referrer ではデモ起動フォームの Origin まで null になる。管理画面から外部への参照元は引き続き送らない。
      if (shell === "admin/index.html") res.setHeader("Referrer-Policy", "same-origin");
      res.setHeader("Cache-Control", cacheControl);
      res.send(out);
    });
  };
}
app.get(["/admin", "/admin/", "/admin/index.html"], _serveVersionedHtml(path.join(publicDir, "admin", "index.html")));
app.get("/admin/kushiro.html", _serveVersionedHtml(path.join(publicDir, "admin", "kushiro.html"), "private, no-store"));
app.get("/admin/historical-results.html", _serveVersionedHtml(path.join(publicDir, "admin", "historical-results.html")));
app.get(["/viewer", "/viewer/", "/viewer/index.html"], _serveVersionedHtml(path.join(publicDir, "viewer", "index.html")));
app.get(["/viewer/live", "/viewer/live/", "/viewer/live/index.html"], _serveVersionedHtml(path.join(publicDir, "viewer", "live", "index.html")));
app.get(["/ref", "/ref/", "/ref/index.html"], _serveVersionedHtml(path.join(publicDir, "ref", "index.html"))); // 審判結果入力 (限定トークン)

// ルートスコープ Service Worker(アプリ本体のオフラインキャッシュ・network-first)。
// scope "/" を効かせるため root から配信。SW自身は no-cache で更新を確実に伝播させる。
app.get("/sw.js", (req, res) => {
  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Service-Worker-Allowed", "/");
  res.sendFile("sw.js", { root: publicDir });
});

for (const dir of ["shared", "admin", "viewer", "ref"]) app.use("/" + dir, publicAssets(dir));

// 閲覧と保存で同じ原本と保存名を使い、閲覧用URLはそのまま残す。
for (const [docName, title] of Object.entries({
  "OPERATIONS.md": "運用マニュアル",
  "UPDATE_WORKFLOW.md": "更新手順",
  "ORACLE_CLOUD_DEPLOY.md": "Oracle Cloud配備手順",
  "ORACLE_BEGINNER.md": "Oracle Cloud初心者向け手順",
  "CLOUDFLARE_SETUP.md": "Cloudflare設定手順",
})) {
  app.get("/" + docName, (req, res) => {
    const f = path.join(__dirname, docName);
    if (!fs.existsSync(f)) return res.status(404).send("Not Found");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const mode = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Disposition", files.disposition(mode, files.file("KTTA Platform_", { name: title }, "md"), docName));
    // 親の作業ディレクトリ名に左右されず、列挙したファイルだけを配信する。
    res.sendFile(docName, { root: __dirname });
  });
}

// ── Phase4: 申込者本人の閲覧ページ /entry/status?token=… ───
// 申込番号(トークン)で自分の申込内容を確認する(閲覧のみ)。:id ルートより前に置く。
// 申込集計モードの公開の入口。受付中の大会だけを案内する。大会運営モードでは閲覧画面があるのでそちらへ。
app.get("/entry", (req, res) => {
  if (currentAppMode() !== "entry") return res.redirect(302, "/viewer");
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(entryForm.buildEntryLandingHTML(db.getOpenTournaments()));
});

app.get("/entry/status", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // PII を表示するため第三者埋込を許さない(X-Frame-Options:SAMEORIGIN はミドルウェアが付与)。
  const id = String(req.query.tournament || "");
  const tournamentId = /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "";
  res.send(entryForm.buildApplicantStatusHTML(tournamentId, tournamentId ? [] : db.getOpenTournaments(), {
    recoveryOpen: req.query.recover === "1",
  }));
});

// ── 公開申込フォーム /entry/:id ───────────────────────
// 申込者へはこのURLを案内する(WordPress等への埋込は廃止。リンクで申込フォームへ案内する)。
// 申込フォームの「Excelで一括入力」。テンプレの配布と、記入済みファイルの読み取りだけを行う。
// 読み取り結果はフォームの入力欄へ流し込むだけで、登録は通常の送信(submit-team-entry)に任せる
// =必須チェック・同じ種目の重複・申込番号の発行を二重に持たない。
const entryTemplate = require("./lib/entry-template");
function _templateEvents(tournament) {
  const cap = db.getEntryCapacityState(tournament.id);
  const full = new Set(((cap && cap.events) || []).filter(c => c.full).map(c => c.event));
  return _resolveEvents(tournament).map(e => ({ ...e, full: full.has(e.name) }));
}
app.get("/api/public/tournaments/:id/entry-template.xlsx", entryLimits.template, requireOpenEntryOrAdmin, (req, res) => {
  try {
    const tournament = req.entryTournament;
    const buf = entryTemplate.buildEntryTemplate({ tournament, events: _templateEvents(tournament),
      fieldConfig: db.resolveFieldConfig(tournament) });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", files.attachment(files.file("申込テンプレート", tournament, "xlsx"), "entry-template.xlsx"));
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex");
    res.send(buf);
  } catch (e) {
    console.error("[entry-template] 作成に失敗:", e && e.message);
    res.status(500).json({ error: "テンプレートを作成できませんでした" });
  }
});
const { readPublicEntry, INPUT_BYTES } = require("./lib/entry-upload");
app.post("/api/public/tournaments/:id/entry-template/read",
  entryLimits.upload,
  express.text({ limit: "2mb", type: ["text/plain", "application/json"] }),
  requireOpenEntryOrAdmin,
  async (req, res) => {
    const origin = req.get("Origin");
    if (origin && origin !== appOriginOf(req) && !CORS_ALLOW_ORIGINS.has(origin)) {
      return res.status(403).json({ error: "許可されていない送信元です" });
    }
    let body = req.body;
    try { if (typeof body === "string") body = JSON.parse(body); } catch (_) { body = null; }
    const b64 = body && typeof body.file === "string" ? body.file.replace(/^data:[^,]*,/, "") : "";
    if (!b64) return res.status(400).json({ error: "ファイルが空です" });
    if (b64.length > 4 * Math.ceil(INPUT_BYTES / 3)) {
      return res.status(400).json({ error: "Excelファイルは1 MiBまでです。" });
    }
    const buf = Buffer.from(b64, "base64");
    // .xlsx は zip(PK)。古い .xls(OLE)も SheetJS で読めるので許す。それ以外は読まない。
    const sig = buf.slice(0, 4).toString("hex");
    if (sig !== "504b0304" && sig !== "d0cf11e0") {
      return res.status(400).json({ error: "Excelファイル(.xlsx)を選んでください。" });
    }
    try {
      const tournament = req.entryTournament;
      const out = await readPublicEntry(buf, { events: _templateEvents(tournament),
        fieldConfig: db.resolveFieldConfig(tournament) });
      if (out.error) return res.status(out.busy ? 503 : 400).json({ error: out.error });
      if (tournament.entry_suggest_players) addWorkbookPlayerCandidates(req, out, tournament);
      res.setHeader("Cache-Control", "no-store");
      res.json(out);
    } catch (e) {
      console.error("[entry-template] 読み取りに失敗:", e && e.message);
      res.status(400).json({ error: "Excelファイルを読み取れませんでした。" });
    }
  });

// ── 申込フォームの入力補助(チーム名・選手名の候補) ────────────────────
// 選手候補の氏名・ふりがな・所属・選手IDは、大会ごとのスイッチがONのときだけ出す。連絡先は返さない。
// 公開フォームから誰でも呼べるため、悪用(名簿の総当たり)を難しくする:
//   ・受付中の大会のフォームからだけ(受付していない大会は404)
//   ・フォームを開いたときに発行する短命チケット(30分・200回まで)が要る。チケットは再起動で無効になる
//   ・1分あたり・1日あたりのIP別の回数制限。1文字以上の入力・最大5件
//   ・送信元オリジンの確認(自分のオリジンと許可済みオリジンだけ)
const SUGGEST_KEY = crypto.randomBytes(32);   // プロセスごとに作り直す(再起動で古いチケットは使えなくなる)
const SUGGEST_TICKET_TTL_MS = 30 * 60 * 1000;
const SUGGEST_TICKET_MAX_USE = 200;
const SUGGEST_DAILY_MAX = 1500;
const _suggestUse = new Map();      // nonce → 使った回数
const _suggestDaily = new Map();    // "日付|IP" → 回数
function _suggestSign(body) { return crypto.createHmac("sha256", SUGGEST_KEY).update(body).digest("hex").slice(0, 32); }
function makeSuggestTicket(tournamentId) {
  const body = [tournamentId, Date.now() + SUGGEST_TICKET_TTL_MS, crypto.randomBytes(8).toString("hex")].join(".");
  return Buffer.from(body + "." + _suggestSign(body)).toString("base64url");
}
function useSuggestTicket(ticket, tournamentId) {
  let raw = "";
  try { raw = Buffer.from(String(ticket || ""), "base64url").toString(); } catch (_) { return false; }
  const i = raw.lastIndexOf(".");
  if (i < 0) return false;
  const body = raw.slice(0, i), sig = raw.slice(i + 1);
  const want = _suggestSign(body);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return false;
  const [tid, exp, nonce] = body.split(".");
  if (tid !== String(tournamentId) || Number(exp) < Date.now()) return false;
  const n = (_suggestUse.get(nonce) || 0) + 1;
  if (n > SUGGEST_TICKET_MAX_USE) return false;
  _suggestUse.set(nonce, n);
  return true;
}
setInterval(() => {   // 古い記録を掃除(メモリを増やし続けない)
  if (_suggestUse.size > 5000) _suggestUse.clear();
  const today = new Date().toISOString().slice(0, 10);
  for (const k of _suggestDaily.keys()) if (!k.startsWith(today)) _suggestDaily.delete(k);
}, 10 * 60 * 1000).unref();
const suggestTicketRateLimit = rateLimit({ windowMs: 60000, max: 10 });
const suggestRateLimit = rateLimit({ windowMs: 60000, max: 60 });
function takeSuggestBudget(req, count = 1) {
  const day = new Date().toISOString().slice(0, 10) + "|" + clientIp(req);
  const used = (_suggestDaily.get(day) || 0) + count;
  if (used > SUGGEST_DAILY_MAX) return false;
  _suggestDaily.set(day, used);
  return true;
}
function addWorkbookPlayerCandidates(req, workbook, tournament) {
  if (!useSuggestTicket(req.get("X-Suggest-Ticket"), tournament.id)) {
    workbook.warnings.push("氏名の候補を確認できませんでした。入力欄の「候補を確認」をお使いください。");
    return;
  }
  const cache = new Map();
  let limited = false;
  const lookup = (person, fallbackTeam) => {
    const name = String(person.name || "").slice(0, 40).replace(/\s+/g, "");
    if ([...name].length < 1) return [];
    const team = String(person.team || fallbackTeam || "").slice(0, 60);
    const key = JSON.stringify([name, team]);
    if (!cache.has(key)) {
      if (cache.size >= SUGGEST_TICKET_MAX_USE || !takeSuggestBudget(req)) { limited = true; return []; }
      cache.set(key, db.suggestPlayers(name, team, 5, { exactName: true, entryDate: tournament.date || "" }));
    }
    return cache.get(key);
  };
  for (const event of workbook.events) {
    for (const row of event.rows) {
      if (event.type === "team") {
        row.memberCandidates = row.members.map(name => lookup({ name }, row.team_name || workbook.contact.team_name));
      } else {
        const people = event.type === "doubles" ? [row.p1, row.p2] : [row];
        for (const person of people) person.candidates = lookup(person, "");
      }
    }
  }
  if (limited) workbook.warnings.push("一部の氏名は候補の確認上限に達しました。入力欄で個別にご確認ください。");
}
function suggestGuard(req, res, next) {
  const origin = req.get("Origin");
  if (origin && origin !== appOriginOf(req) && !CORS_ALLOW_ORIGINS.has(origin)) {
    return res.status(403).json({ error: "許可されていない送信元です" });
  }
  if (!takeSuggestBudget(req)) return res.status(429).json({ error: "候補の取得が多すぎます。明日またお試しください。" });
  if (!useSuggestTicket(req.get("X-Suggest-Ticket"), req.params.id)) {
    return res.status(401).json({ error: "候補を使うには、フォームを開き直してください。" });
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  next();
}
app.post("/api/public/tournaments/:id/suggest-ticket", suggestTicketRateLimit, requireOpenEntryOrAdmin, (req, res) => {
  const origin = req.get("Origin");
  if (origin && origin !== appOriginOf(req) && !CORS_ALLOW_ORIGINS.has(origin)) {
    return res.status(403).json({ error: "許可されていない送信元です" });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ ticket: makeSuggestTicket(req.entryTournament.id), players: !!req.entryTournament.entry_suggest_players });
});
// 二重申込の事前警告(申込フォームの入力中)。「その名前が、この種目に既に申込されているか」の有無だけを返す。
// 名簿の探り出しを難しくする: フォームを開いたときのチケット・1分あたり/1日あたりのIP別の回数制限・名前1件ずつの照会。
// 団体名・人数・申込番号は返さない。
const dupCheckRateLimit = rateLimit({ windowMs: 60000, max: 30 });
const _dupDaily = new Map();
const DUP_DAILY_MAX = 600;
function _dupBudget(req, res) {
  const day = new Date().toISOString().slice(0, 10) + "|" + clientIp(req);
  const used = (_dupDaily.get(day) || 0) + 1;
  _dupDaily.set(day, used);
  if (_dupDaily.size > 5000) { const today = day.slice(0, 10); for (const k of _dupDaily.keys()) if (!k.startsWith(today)) _dupDaily.delete(k); }
  if (used > DUP_DAILY_MAX) { res.status(429).json({ error: "確認が多すぎます。明日またお試しください。" }); return false; }
  return true;
}
function _dupInput(req) {
  const b = req.body || {};
  return { event: String(b.event || "").slice(0, 100), name: String(b.name || "").slice(0, 100) };
}
app.post("/api/public/tournaments/:id/check-duplicate", dupCheckRateLimit, requireOpenEntryOrAdmin, (req, res, next) => {
  const origin = req.get("Origin");
  if (origin && origin !== appOriginOf(req) && !CORS_ALLOW_ORIGINS.has(origin)) return res.status(403).json({ error: "許可されていない送信元です" });
  if (!useSuggestTicket(req.get("X-Suggest-Ticket"), req.params.id)) return res.status(401).json({ error: "フォームを開き直してください。" });
  if (!_dupBudget(req, res)) return;
  next();
}, (req, res) => {
  const { event, name } = _dupInput(req);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.json({ duplicate: !!(event && name) && db.isNameEnteredInEvent(req.params.id, event, name, "") });
});
// 申込番号で入った本人が自分の申込を直している最中の確認。自分の申込の出場は数えない。
app.post("/api/applicant/check-duplicate", dupCheckRateLimit, requireSession(["applicant"]), (req, res) => {
  if (!_dupBudget(req, res)) return;
  const sub = db.getSubmissionById(req.auth.principal_id);
  if (!sub || sub.error) return res.status(404).json({ error: "申込が見つかりません" });
  const { event, name } = _dupInput(req);
  res.setHeader("Cache-Control", "no-store");
  res.json({ duplicate: !!(event && name) && db.isNameEnteredInEvent(sub.tournament_id || (sub.tournament && sub.tournament.id), event, name, req.auth.principal_id) });
});

app.get("/api/public/tournaments/:id/suggest/teams", suggestRateLimit, requireOpenEntryOrAdmin, suggestGuard, (req, res) => {
  res.json({ items: db.suggestTeams(String(req.query.q || "").slice(0, 40)) });
});
app.get("/api/public/tournaments/:id/suggest/players", suggestRateLimit, requireOpenEntryOrAdmin, suggestGuard, (req, res) => {
  if (!req.entryTournament.entry_suggest_players) return res.status(404).json({ error: "この大会では選手名の候補を出していません" });
  res.json({ items: db.suggestPlayers(String(req.query.q || "").slice(0, 40), String(req.query.team || "").slice(0, 60)) });
});

app.get("/entry/:id", (req, res) => {
  try {
    const tournament = db.getTournament(req.params.id);
    const nonce = crypto.randomBytes(18).toString("base64");
    if (!tournament || (!tournament.entries_open && !isAdminAuthed(req))) {
      // 新規申込の設定は公開せず、同じタブに残っている送信の照合だけを可能にする。
      res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow",
        "Content-Security-Policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'self'; script-src 'nonce-" +
          nonce + "'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'" });
      return res.status(404).type("html").send(entryForm.buildEntryUnavailableHTML(req.params.id, nonce));
    }
    const events = _resolveEvents(tournament);
    // 設定がない会場サーバーは相対URLを使う。Hostヘッダから送信先を生成しない。
    const origin = configuredLinkBase()?.origin || "";
    const postUrl = origin + "/api/public/tournaments/" + encodeURIComponent(tournament.id) + "/submit-team-entry";
    const challenge = process.env.TURNSTILE_SITEKEY ? " https://challenges.cloudflare.com" : "";
    const capacity = db.getEntryCapacityState(tournament.id);
    const analytics = IS_PROD && origin === ENTRY_ANALYTICS_ORIGIN &&
      req.get("Host") === new URL(ENTRY_ANALYTICS_ORIGIN).host &&
      !capacity?.closed && !capacity?.total_full && !isAdminAuthed(req);
    const frameSources = [challenge.trim(), analytics ? new URL(ENTRY_ANALYTICS_RELAY).origin : ""].filter(Boolean);

    const html = entryForm.buildEntryFormHTML(tournament, events, {
      submit_url: postUrl,
      script_nonce: nonce,
      // 締切・参加料の案内は大会の設定だけから作る(URLの引数で書き換えさせない)
      deadline: db.entryDeadlineLabel(tournament) || "",
      payment_note: tournament.entry_payment_note || "",
      turnstile_sitekey: process.env.TURNSTILE_SITEKEY || "",
      field_config: db.resolveFieldConfig(tournament),   // 必須項目設定(空なら既定=現行フォーム相当)
      capacity, // 定員・残り枠(満員種目は選べなくする)
      analytics_relay: analytics ? ENTRY_ANALYTICS_RELAY : "",
      entry_options: db.resolveEntryOptions(tournament),  // 有料オプション(弁当・懇親会など)
    });
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", [
      "default-src 'none'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'self'",
      "script-src 'nonce-" + nonce + "'" + challenge, "script-src-attr 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'", "font-src 'self' data: " + origin, "img-src 'self' data: blob: " + origin,
      "connect-src 'self' " + origin, "form-action 'self' " + origin,
      frameSources.length ? "frame-src " + frameSources.join(" ") : "frame-src 'none'",
    ].join("; "));
    res.send(html);
  } catch (e) {
    recordError(e, req, res, 500);
    res.status(500).send(errHtml("フォーム生成に失敗しました", e));
  }
});

app.get(["/admin", "/admin/*path"], _serveVersionedHtml(path.join(publicDir, "admin", "index.html")));
app.get(["/viewer", "/viewer/*path"], _serveVersionedHtml(path.join(publicDir, "viewer", "index.html")));
app.get("/", (req, res) => { res.redirect("/viewer"); });
app.get("/{*path}", (req, res, next) => {   // 未知のURLは閲覧画面に落とす。申込集計モードでは閲覧画面が無いので申込案内へ
  if (currentAppMode() === "entry") return res.redirect(302, ENTRY_LANDING);
  next();
}, _serveVersionedHtml(path.join(publicDir, "viewer", "index.html")));

// ═══ グローバル エラーハンドラ ═══
// 未捕捉のエラーを DIAG に記録 + 500 を返す
app.use((err, req, res, next) => {
  recordError(err, req, res, 500);
  if (res.headersSent) return next(err);
  res.status(500).json({
    error: "サーバーエラー",
    message: process.env.NODE_ENV === "production"
      ? undefined  // 本番では内部詳細を返さない
      : String(err.message || err),
  });
});

// 未捕捉の Promise 例外 / 同期例外
process.on("uncaughtException", (err) => {
  recordError(err, null, null, 500);
  console.error("[FATAL] uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  recordError(err, null, null, 500);
  console.error("[FATAL] unhandledRejection");
});

// LAN内の他端末(運営2〜3台/大画面/観客)が本部ホストに接続するための IPv4 を列挙。
function lanIPv4s() {
  const out = [];
  const ns = os.networkInterfaces();
  for (const k in ns) for (const n of (ns[k] || [])) {
    if (n.family === "IPv4" && !n.internal) out.push(n.address);
  }
  return out;
}
// テスト時(require('../server'))はサーバを起動せず app と内部関数だけ公開する。
// 本番(node server.js)は require.main===module が真になり従来どおり起動・常駐する。
module.exports = { app, _resolveEvents, __test__: { deliverEntryMail, deliverEntryChangeMail, deliverSheetBackups, makeSuggestTicket, useSuggestTicket, effectiveBrowserSession } };

if (require.main === module) {
if (PASSKEY_REQUIRED && IS_PROD) {
  const alert = () => securityMonitor.flush().catch(() => console.error("[security] 監査通知を処理できませんでした"));
  alert();
  setInterval(alert, 30_000).unref();
}
setInterval(() => { scheduleEntryMail(); scheduleEntryChangeMail(); scheduleSheetBackups(); }, 15000).unref();
if (OWNER_KEY && mailer.canSendOperatorBroadcast()) {
  setInterval(() => {
    // 申込・変更メールが動いている間は運営への一斉配信を待たせる。
    if (entryMailRunning || entryChangeMailRunning) return;
    operatorBroadcasts.deliverNext(mailer.sendOperatorBroadcast)
      .catch(() => console.error("[operator broadcast] 一斉メールの処理を完了できませんでした"));
  }, 5000).unref();
}
db.pruneEntryReceipts();
setInterval(() => {
  try { db.pruneEntryReceipts(); } catch (_) { console.error("[entry receipt] 期限切れの確認控えを削除できませんでした"); }
}, 60000).unref();
// 会場運用ではホスト未指定のまま LAN 接続を許可する。本番は nginx と同じサーバー内に限定する。
const server = app.listen(PORT, BIND_HOST, () => {
  db.startResultAffiliations();
  scheduleEntryMail(); scheduleEntryChangeMail(); scheduleSheetBackups();
  console.log(`\n卓球大会運営アプリ 起動中`);
  console.log(`   閲覧画面:  http://localhost:${PORT}/viewer`);
  console.log(`   管理画面:  http://localhost:${PORT}/admin`);
  console.log(`   API:       http://localhost:${PORT}/api/health`);
  const lan = BIND_HOST ? [] : lanIPv4s();
  if (lan.length) {
    console.log(`\n   ── 会場内の他端末(運営2〜3台/大画面)はこのPCのIPで接続 ──`);
    lan.forEach(ip => {
      console.log(`   本部運営: http://${ip}:${PORT}/admin   大画面: http://${ip}:${PORT}/viewer/live`);
    });
    console.log(`   ※ 同じローカルネットワーク(本PCのテザリング/モバイルルータ)に繋げば会場WiFi断でも動作します`);
  }
  if (ADMIN_KEY) console.log(`   ADMIN_KEY: 設定あり（管理API保護）`);
  // PII 保持期間: env PII_RETENTION_DAYS 指定時のみ、大会終了からN日超過の申込原本連絡先を起動時に匿名化。
  // 既定(未設定)は無効=既存挙動を変えない(自動データ破壊を避けるオプトイン)。
  if (process.env.PII_RETENTION_DAYS) {
    try {
      const r = db.purgeOldSubmissionPII(process.env.PII_RETENTION_DAYS);
      if (r && r.ok) console.log(`   PII purge: ${r.purged}件匿名化(${r.retention_days}日超過 / 〜${r.cutoff})`);
    } catch (e) { console.error("[PII purge] 失敗:", e.message); }
  }
  console.log("");
});
// 耐性: HTTPタイムアウト(keep-alive延長/slow-loris遮断) + graceful shutdown。
// SIGTERM(デプロイ時の systemctl restart 等)で新規受付を停止し在席を畳み、SSEを明示クローズして
// クライアントの自動再接続を促す。取りこぼし/中断を最小化する。
installServerHardening(server, {
  closeExtras: () => {
    for (const set of sseClients.values()) {
      for (const r of set) { try { r.end(); } catch (e) {} }
    }
  },
});

// 試合中の自動スナップショット: 進行中の大会がある時だけ定期バックアップ (既定7分)。
// データ消失リスクを「最大7分」に抑える。進行中でなければ何もしない (ノイズ防止)。
const SNAPSHOT_INTERVAL_MS = parseInt(process.env.SNAPSHOT_INTERVAL_MS) || 7 * 60 * 1000;
setInterval(() => {
  try {
    if (!db.hasOngoingTournament()) return;
    db.createSnapshot("auto").catch((e) =>
      console.error("[snapshot] 自動バックアップ失敗:", e.message));
  } catch (e) { /* 進行中判定の失敗は無視 */ }
}, SNAPSHOT_INTERVAL_MS).unref();

} // end if (require.main === module)
