// 申込の控えを Google スプレッドシートへ追記する(バックアップ用)。
//
// 方針:
//   ・アプリのDBが正本。ここは「もう一つの控え」で、失敗しても申込の受付は止めない(呼び出し側で握る)。
//   ・認証はサービスアカウント。キー(JSON)は中身をここで読むだけで、ログにも応答にも出さない。
//     環境変数には「キーのファイルパス」と「シートID」だけを置く(キーそのものを環境変数へ入れない)。
//   ・値は RAW で書く。氏名などが「=」で始まっても数式として解釈されない(式の注入を防ぐ)。
//   ・未設定(環境変数が無い)なら enabled=false で、何も起きない。
//
// 環境変数:
//   GOOGLE_SA_KEY_FILE  サービスアカウントのキー(JSON)のファイルパス(権限600推奨)
//   GOOGLE_SHEET_ID     追記先スプレッドシートのID
//   GOOGLE_SHEET_TAB    追記先のシート(タブ)名。省略時は「申込控え」。無ければ作る
const crypto = require("crypto");
const fs = require("fs");

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://sheets.googleapis.com/v4/spreadsheets";
const DEFAULT_TAB = "申込控え";

// シートの1行目(見出し)。列の並びは buildBackupRows(db.js)と一致させる。
const HEADER = ["種別", "受付日時", "申込番号", "大会名", "団体名", "種目", "選手氏名", "所属", "区分", "金額", "状態", "連絡先メール"];
const HEADER_WITH_ID = [...HEADER, "控えID"];

const ERRORS = {
  connection: "Googleに接続できませんでした",
  auth: "Googleの認証に失敗しました",
  permission: "Google Sheetsへの権限がありません(403)",
  rate_limit: "Googleの利用上限に達しました(429)",
  upstream: "Googleで一時的な障害が発生しました",
  configuration: "Google Sheetsの控え設定を確認してください",
  unknown: "Google Sheetsの処理に失敗しました",
};

// このクラスで作った固定文言だけを外へ返す。外部のmessage/code/causeは引き継がない。
class BackupError extends Error {
  constructor(code, status = 0, retry = {}) {
    super(ERRORS[code]);
    this.result = { ok: false, error: ERRORS[code], code, status, ...retry };
  }
}

function retryAfter(value, nowMs) {
  if (typeof value !== "string") return {};
  value = value.trim();
  let seconds;
  if (/^\d+$/.test(value)) seconds = Number(value);
  // HTTP-dateの3形式だけを許容する。Date.parseが受理する任意の文字列は使わない。
  else if (/^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(value)) {
    const date = value.endsWith(" GMT") ? value : value + " GMT";
    seconds = Math.max(0, Math.ceil((Date.parse(date) - nowMs) / 1000));
  }
  const at = nowMs + seconds * 1000;
  if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isFinite(at) || at > 8.64e15) return {};
  return { retry_after_seconds: seconds, retry_at: new Date(at).toISOString() };
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

function buildJwt(key, nowSec) {
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600,
  }));
  const sig = crypto.createSign("RSA-SHA256").update(head + "." + claim).sign(key.private_key);
  return head + "." + claim + "." + b64url(sig);
}

function readKey(file, readFile) {
  let raw;
  try { raw = readFile(file, "utf8"); } catch (_) { throw new Error("サービスアカウントのキーファイルを読めません"); }
  let key;
  try { key = JSON.parse(raw); } catch (_) { throw new Error("サービスアカウントのキーが JSON ではありません"); }
  if (!key || typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("サービスアカウントのキーに client_email / private_key がありません");
  }
  return key;
}

// opts: { env, fetchFn, readFile, now }  ※テストでは偽の fetch / readFile / 時計を渡す
function create(opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const fetchFn = opts.fetchFn || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const readFile = opts.readFile || fs.readFileSync;
  const now = opts.now || (() => Date.now());
  const keyFile = String(env.GOOGLE_SA_KEY_FILE || "").trim();
  const sheetId = String(env.GOOGLE_SHEET_ID || "").trim();
  const tab = String(env.GOOGLE_SHEET_TAB || "").trim() || DEFAULT_TAB;
  const enabled = !!(keyFile && sheetId && fetchFn);

  let key = null;
  let token = null;      // { value, exp(ms) }
  let tokenFlight = null;
  let tabReady = false;
  let tabFlight = null;
  const baseUrl = `${API}/${encodeURIComponent(sheetId)}`;
  const valueUrl = (range) => `${baseUrl}/values/${encodeURIComponent("'" + tab.replace(/'/g, "''") + "'!" + range)}`;

  async function call(url, init) {
    let res;
    try { res = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20000) }); }
    catch (_) { throw new BackupError("connection"); }
    const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : 0;
    if (!res.ok) {
      const code = status === 429 ? "rate_limit" : status >= 500 ? "upstream" : status === 403 ? "permission"
        : status === 401 || (url === TOKEN_URL && status === 400) ? "auth" : "unknown";
      const retry = code === "rate_limit" || code === "upstream" ? retryAfter(res.headers?.get("retry-after"), now()) : {};
      // エラー本文は読むこと自体を避け、ログ・DBへ渡る経路を作らない。
      throw new BackupError(code, status, retry);
    }
    let text;
    try { text = await res.text(); } catch (_) { throw new BackupError("connection", status); }
    let body;
    try { body = JSON.parse(text); } catch (_) { throw new BackupError("unknown", status); }
    if (!body || typeof body !== "object" || Array.isArray(body) || body.error) throw new BackupError("unknown", status);
    return body;
  }

  async function accessToken() {
    if (token && token.exp - 60000 > now()) return token.value;
    if (!tokenFlight) {
      tokenFlight = (async () => {
        let assertion;
        try {
          if (!key) key = readKey(keyFile, readFile);
          assertion = buildJwt(key, Math.floor(now() / 1000));
        } catch (_) { throw new BackupError("configuration"); }
        const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion });
        const r = await call(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
        if (typeof r.access_token !== "string" || !r.access_token) throw new BackupError("auth", 200);
        const seconds = Number(r.expires_in);
        token = { value: r.access_token, exp: now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000 };
        return token.value;
      })();
    }
    try { return await tokenFlight; } finally { tokenFlight = null; }
  }

  const auth = async () => ({ Authorization: "Bearer " + (await accessToken()), "Content-Type": "application/json" });

  // 追記先のタブが無ければ作り、見出し行を入れる(プロセスにつき最初の1回だけ確かめる)
  async function ensureTab(withId) {
    if (tabReady) return;
    if (!tabFlight) {
      tabFlight = (async () => {
        const headers = await auth();
        const meta = await call(`${baseUrl}?fields=sheets.properties.title`, { headers });
        if (!Array.isArray(meta.sheets)) throw new BackupError("unknown", 200);
        const has = meta.sheets.some(s => s.properties && s.properties.title === tab);
        if (!has) {
          await call(`${baseUrl}:batchUpdate`, {
            method: "POST", headers, body: JSON.stringify({ requests: [{ addSheet: { properties: { title: tab } } }] }),
          });
          const url = withId ? valueUrl("A1:M1") + "?valueInputOption=RAW"
            : valueUrl("A1") + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS";
          await call(url, { method: withId ? "PUT" : "POST", headers, body: JSON.stringify({ values: [withId ? HEADER_WITH_ID : HEADER] }) });
        }
        tabReady = true;
      })();
    }
    try { await tabFlight; } finally { tabFlight = null; }
  }

  // IDありは12列の不変payload + DBに永続化済みのdeliveryIdを渡す。indexは0始まり。
  // 成功: {ok,count(今回追記),deduplicated(既存行)}、失敗: {ok:false,error,code,status,
  // retry_at?,retry_after_seconds?}。retry_atはUTCのISO文字列。内部では再送しない。
  // GET→appendは非原子的。DB leaseと単一workerで同一配送を直列化することが前提であり、
  // Google側の物理的exactly-onceは保証しない。既存行のID削除・変更も重複を招く。
  async function append(rows, options = {}) {
    try {
      const withId = options != null && Object.prototype.hasOwnProperty.call(options, "deliveryId");
      if (!enabled) return withId ? new BackupError("configuration").result : { ok: false, error: "未設定" };
      const deliveryId = options?.deliveryId;
      if (withId && (typeof deliveryId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(deliveryId))) throw new BackupError("configuration");
      if (withId && (!Array.isArray(rows) || rows.some(r => !Array.isArray(r) || r.length !== HEADER.length))) throw new BackupError("configuration");
      if (!Array.isArray(rows) || !rows.length) return withId ? { ok: true, count: 0, deduplicated: 0 } : { ok: true, count: 0 };
      let values = rows.map(r => Array.from(r, v => v == null ? "" : v));
      if (withId && values.some(r => r.some(v => typeof v !== "string" && typeof v !== "boolean" && !(typeof v === "number" && Number.isFinite(v))))) throw new BackupError("configuration");
      await ensureTab(withId);
      const headers = await auth();
      let deduplicated = 0;
      if (withId) {
        // 作成とヘッダ書込の間で停止するとM列だけの表になり、appendの開始列がずれる。
        // 既存A:Lは自動修復せず、毎回の完全一致をM列検査・書込より先に要求する。
        const headingRow = await call(valueUrl("A1:L1") + "?valueRenderOption=FORMULA", { headers });
        if (!Array.isArray(headingRow.values) || headingRow.values.length !== 1 || !Array.isArray(headingRow.values[0])
          || headingRow.values[0].length !== HEADER.length || HEADER.some((value, i) => headingRow.values[0][i] !== value)) {
          throw new BackupError("configuration");
        }
        // 読み取り先は設定されたprivate控えタブのヘッダとM列のみ。再送ごとに取得する。
        const column = await call(valueUrl("M1:M") + "?valueRenderOption=FORMULA", { headers });
        if (column.values !== undefined && (!Array.isArray(column.values) || column.values.some(r => !Array.isArray(r)))) throw new BackupError("unknown", 200);
        const cells = column.values || [];
        const heading = cells[0]?.[0];
        if (heading != null && heading !== "" && heading !== HEADER_WITH_ID[12]) throw new BackupError("configuration");
        if (heading == null || heading === "") {
          await call(valueUrl("M1") + "?valueInputOption=RAW", { method: "PUT", headers, body: JSON.stringify({ values: [[HEADER_WITH_ID[12]]] }) });
        }
        const seen = new Set(cells.slice(1).map(r => r[0]));
        values = values.map((r, i) => [...r, `控えID=${deliveryId}:${i}:${crypto.createHash("sha256").update(JSON.stringify(r)).digest("hex")}`])
          .filter(r => !seen.has(r[12]));
        deduplicated = rows.length - values.length;
      }
      if (values.length) {
        await call(valueUrl(withId ? "A1:M" : "A1") + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS", {
          method: "POST", headers, body: JSON.stringify({ values }),
        });
      }
      return withId ? { ok: true, count: values.length, deduplicated } : { ok: true, count: values.length };
    } catch (e) {
      const result = e instanceof BackupError ? e.result : new BackupError("unknown").result;
      if (result.code === "auth") token = null;
      return result;
    }
  }

  return { enabled, append, tab };
}

module.exports = { create, HEADER, HEADER_WITH_ID, DEFAULT_TAB, buildJwt };
