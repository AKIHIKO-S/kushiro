// 申込受付・変更・再発行などのメールを組み立てる。送信の予約と再試行の管理は server.js とDB側が担当する。
// ═══════════════════════════════════════════════════════
// メール送信 (申込控え / 管理者通知)
// ───────────────────────────────────────────────────────
// 環境変数で SMTP 設定:
//   SMTP_HOST     (default: smtp.gmail.com)
//   SMTP_PORT     (default: 465)
//   SMTP_SECURE   (default: true if port 465)
//   SMTP_USER     (Gmail アドレス)
//   SMTP_PASS     (Gmail App Password)
//   SMTP_FROM     (差出人表示, e.g. "釧路卓球協会 <kushiro@example.com>")
//   ADMIN_EMAIL   (管理者宛通知メールアドレス)
//
// 未設定の場合は、関数は { ok: false, skipped: true } を返すだけで例外を投げない。
// ═══════════════════════════════════════════════════════
const nodemailer = require("nodemailer");
const { entryMailBody } = require("./lib/entry-mail-body");
const entryPdf = require("./lib/entry-mail-pdf");
const { createBulkQuota, mailFailure, definitelyUnsent, recipientOutcome } = require("./lib/mail-quota");
const { messageId } = require("./lib/entry-mail-recovery");

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = parseInt(process.env.SMTP_PORT || "465", 10);
const SMTP_SECURE = process.env.SMTP_SECURE
  ? (process.env.SMTP_SECURE === "true" || process.env.SMTP_SECURE === "1")
  : (SMTP_PORT === 465);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const SMTP_FROM = process.env.SMTP_FROM || (SMTP_USER ? `釧路卓球協会 <${SMTP_USER}>` : "");
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "";

let _transporter = null;
function getTransporter() {
  if (_transporter) return _transporter;
  if (!SMTP_USER || !SMTP_PASS) return null;
  _transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    requireTLS: !SMTP_SECURE,
    disableFileAccess: true,
    disableUrlAccess: true,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  });
  return _transporter;
}

function isEnabled() {
  return !!(SMTP_USER && SMTP_PASS);
}

// 公開フォームの通知で契約上の送信枠を使い切らないよう、通知には独自の上限を設ける。
// 認証コードはこの枠から除外するが、送信元サービス自体の上限は別途適用される。
// 本番は起動時に同一DBの永続storeを設定する。未設定なら送信せず待機する。
const BULK_DAILY_MAX = Math.max(0, parseInt(process.env.MAIL_BULK_DAILY_MAX || "150", 10) || 0);
const bulkQuota = createBulkQuota(BULK_DAILY_MAX);
let entryMailJournal;
function configureBulkQuota(store) {
  bulkQuota.configure(store);
}
function configureEntryMailJournal(journal) { entryMailJournal = journal; }
function canSendOperatorBroadcast() {
  return isEnabled() && BULK_DAILY_MAX > 0;
}
function deliveryStop(state, noSmtpAttempt, recordedAt) {
  return Object.assign(new Error("配送を照合してください"), { entryDeliveryState: state, noSmtpAttempt, recordedAt });
}

function bulkTransporter(key, verifiedOnly) {
  const transporter = getTransporter();
  const journal = key && entryMailJournal;
  const transport = !journal && !verifiedOnly ? transporter : { async sendMail(message) {
    let reservation;
    try { reservation = journal.begin(key, verifiedOnly); }
    catch (_) { throw deliveryStop("held", true); }
    if (reservation.stopped) throw deliveryStop(reservation.state === "sent" ? "sent" : "held", true, reservation.at);
    let info;
    try { info = await transporter.sendMail(message); }
    catch (error) {
      const unsent = definitelyUnsent(error);
      try { journal.finish(key, reservation, unsent ? "unsent" : "unknown"); }
      catch (_) { /* 記録できなければ不明のまま。 */ }
      if (!unsent) throw deliveryStop("held", false);
      throw error;
    }
    const outcome = recipientOutcome(message.to, info);
    try { journal.finish(key, reservation, outcome); }
    catch (_) { /* 受理応答は申込DBにも残し、別台帳は結果不明のままにする。 */ }
    if (outcome === "unknown") throw deliveryStop("held", false);
    return info;
  } };
  return {
    sendMail: message => bulkQuota.sendMail(transport, message),
  };
}

function deliveryMessageId(deliveryId) {
  // 同一配送の再試行を識別するだけで、SMTPの物理的な重複配送は防げない。
  return deliveryId ? { messageId: messageId(String(deliveryId)) } : {};
}

function validRecipient(value) {
  return typeof value === "string" && value.trim().length <= 200 &&
    /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+$/i.test(value.trim());
}

function answerLines(answers, fields = []) {
  return fields.flatMap(({ key, label }) => {
    const value = answers && Object.hasOwn(answers, key) ? answers[key] : null;
    if (value == null || value === "" || !["string", "number", "boolean"].includes(typeof value)) return [];
    return [`${label}: ${typeof value === "boolean" ? (value ? "はい" : "いいえ") : value}`];
  });
}

function entryPersonLines(e, fields) {
  const ex = e.extra_json || {};
  const slot = (name, team, extra = {}) => {
    if (!name) return "";
    const values = [team, extra.grade && `学年: ${extra.grade}`, extra.age && `年齢: ${extra.age}`,
      ...answerLines(extra.answers, fields)].filter(Boolean);
    return `${name}${values.length ? `（${values.join("、")}）` : ""}`;
  };
  if (e.type === "team") return [e.team_name, ...(e.members || []).map((name, i) => slot(name, "", (e.members_detail || [])[i]))].filter(Boolean);
  if (e.type === "doubles" || e.type === "mixed") {
    const players = ex.players || [];
    return [slot(e.name1, e.team1, players[0]), slot(e.name2, e.team2, players[1])].filter(Boolean);
  }
  return [slot(e.name, e.team, ex)].filter(Boolean);
}

function entryText(e, fields) {
  const division = e.division_label ? `（${e.division_label}）` : "";
  return `・${e.event}${division}: ${entryPersonLines(e, fields).join(" / ")} - ${formatYen(e.fee)}`;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const signatureGuide = "大会等のメール配信に関するアドレスの追加・変更・削除は下記からお願いいたします。";
const signatureForm = "https://forms.gle/CSP5RwciRL7GFALM6";
const signatureMail = "kushirotta@gmail.com";
const signatureSite = "https://www.kushirotta.jp/";
const signatureRule = '"'.repeat(62);
const signatureText = [signatureGuide, signatureForm, signatureRule, "釧路卓球協会",
  `Mail：${signatureMail}`, `URL：${signatureSite}`, signatureRule].join("\n");
const signatureHtml = `<div style="margin-top:28px;font-size:13px;line-height:1.65;color:#57534e;">
  ${signatureGuide}<br><a href="${signatureForm}">${signatureForm}</a>
  <div style="margin-top:10px;padding:8px 0;border-block:1px solid #a8a29e;">
    釧路卓球協会<br>Mail：<a href="mailto:${signatureMail}">${signatureMail}</a><br>
    URL：<a href="${signatureSite}">${signatureSite}</a>
  </div>
</div>`;

function formatYen(n) {
  const v = parseInt(n) || 0;
  return `¥${v.toLocaleString("ja-JP")}`;
}

// 大会設定 (event_config) の種目別参加料マップ。
function eventFeeMap(tournament) {
  let cfg = [];
  try {
    cfg = typeof tournament.event_config === "string"
      ? JSON.parse(tournament.event_config || "[]")
      : (tournament.event_config || []);
  } catch (e) { cfg = []; }
  const map = {};
  (Array.isArray(cfg) ? cfg : []).forEach(c => {
    if (!c || !c.name) return;
    const f = parseInt(c.fee, 10);
    if (!(f >= 0)) return;
    const fs = parseInt(c.fee_student, 10);   // 中高校生料金 (未設定なら null=一般と同額)
    map[String(c.name).trim()] = {
      fee: f, fee_student: (fs >= 0 ? fs : null),
      categories: Array.isArray(c.entry_categories) && c.entry_categories.length ? c.entry_categories : null,
      // 料金の単位("person"=1人あたり。団体戦で人数分を請求する大会がある)
      fee_unit: c.fee_unit === "person" ? "person" : "entry",
    };
  });
  return map;
}

// 各申込の参加料と合計をサーバ側で確定する (#26)。
// クライアント供給の fee / total_amount は信用せず、設定済み(event_config)の料金を最優先。
// 参加区分(division: general/student)が中高校生なら fee_student を使う。
// 設定に無い種目(お弁当/懇親会等の任意項目)のみ、申込側の fee をフォールバックとして使う。
function authoritativeFees(tournament, entries) {
  const map = eventFeeMap(tournament);
  let total = 0;
  // 「1人あたり料金」の種目では申込の人数を掛ける(db.js の feeQtyOf と同じ規則)
  const qtyOf = (e) => {
    const t = e.type || "singles";
    if (t === "team") {
      const ms = Array.isArray(e.members) ? e.members.filter(m => String(m || "").trim()) : [];
      return Math.max(1, ms.length);
    }
    if (t === "doubles" || t === "mixed") return 2;
    return 1;
  };
  const list = (entries || []).map(e => {
    const cfg = map[String(e.event || "").trim()];
    let fee;
    if (cfg) {
      let unit;
      if (cfg.categories) {
        // entry_categories がある種目は選択区分の fee_override を優先(無ければ一般料金)。
        const cat = cfg.categories.find(x => x && String(x.value || x.label) === String(e.division));
        unit = (cat && cat.fee_override != null && cat.fee_override !== "") ? (parseInt(cat.fee_override, 10) || 0) : cfg.fee;
      } else {
        const isStudent = e.division && e.division !== "general";   // 中学生/高校生(旧 student 含む)
        unit = (isStudent && cfg.fee_student != null) ? cfg.fee_student : cfg.fee;
      }
      fee = cfg.fee_unit === "person" ? unit * qtyOf(e) : unit;
    } else {
      fee = parseInt(e.fee, 10) || 0;
    }
    total += fee;
    return Object.assign({}, e, { fee });
  });
  return { entries: list, total };
}

function applicantMail(opts, title, detail) {
  return entryMailBody(opts, { title, detail, site: signatureSite, subscriptions: signatureForm });
}

// ── 本人控えメール ─────────────────────────────────────
async function sendConfirmationEmail(opts) {
  if (!isEnabled()) return { ok: false, skipped: true, reason: "SMTP未設定" };
  const transporter = bulkTransporter(opts.deliveryId, opts.recoveryApproved);
  const { tournament, formData, result } = opts;
  const toEmail = String(formData.contact_email || "").trim();
  if (!toEmail) return { ok: false, skipped: true, reason: "宛先メールなし" };
  // 形式が不正なら送信を試みず明確にスキップ (sendMail の分かりにくい reject を避ける)。
  // 申込自体は成立済みなので控えメールのみ見送る。
  if (!validRecipient(toEmail)) {
    return { ok: false, skipped: true, reason: "宛先メール形式が不正" };
  }

  // 古い呼び出しでも、本文とPDFに同じ確定額を渡す。
  let payload = result;
  if (!Array.isArray(result?.created_entries)) {
    const { entries, total } = authoritativeFees(tournament, formData.entries);
    payload = { ...result, created_entries: entries, total_amount: total };
  }
  const entry = { ...opts, result: payload };
  const title = "申込を受け付けました";

  try {
    const message = applicantMail(entry, title);
    const info = await transporter.sendMail({
      ...deliveryMessageId(opts.deliveryId),
      from: SMTP_FROM,
      to: { address: toEmail, name: "" },
      subject: `【${tournament.name || "大会"}】${title}`,
      ...message,
      attachments: await entryPdf.buildEntryMailAttachments(entry),
    });
    if (!info.ok) return { ok: false };
    return { ok: true, message_id: info.messageId };
  } catch (err) {
    return mailFailure(err);
  }
}

// ── 管理者通知メール ─────────────────────────────────
async function sendAdminNotification(opts) {
  if (!isEnabled()) return { ok: false, skipped: true, reason: "SMTP未設定" };
  if (!ADMIN_EMAIL) return { ok: false, skipped: true, reason: "ADMIN_EMAIL未設定" };
  const transporter = bulkTransporter(opts.deliveryId, opts.recoveryApproved);
  const { tournament, formData, result, adminUrl } = opts;
  // #26/Phase4: 合計は実際に作成された申込(result.total_amount)を正とする。無ければ event_config 再計算。
  const total = (result && result.total_amount != null)
    ? result.total_amount
    : authoritativeFees(tournament, formData.entries).total;
  const subject = `【新規申込】${tournament.name} - ${formData.team_name || formData.contact_name || ""}`;
  const entries = result.created_entries || [];
  const text = [
    `新規申込が届きました。`,
    ``,
    `大会: ${tournament.name}`,
    `所属: ${formData.team_name || ""}`,
    `担当: ${formData.contact_name || ""}`,
    `連絡先: ${formData.contact_email || ""} / ${formData.contact_tel || ""}`,
    formData.supervisor ? `引率顧問: ${formData.supervisor}` : "",
    formData.advisor ? `顧問: ${formData.advisor}` : "",
    formData.coach ? `コーチ: ${formData.coach}` : "",
    `申込件数: ${result.entry_count}件`,
    result.submission_id ? `受付台帳ID: ${result.submission_id}` : "",
    ...answerLines(formData.extra, opts.fields?.submission),
    ...entries.map(e => entryText(e, opts.fields?.player)),
    ...(result.options || []).map(o => `・${o.label}: ${o.qty}${o.unit || ""}`),
    formData.note ? `通信欄: ${formData.note}` : "",
    `合計: ${formatYen(total)}`,
    `申込控えと個人別参加費明細（参考）をPDFで添付しています。発行日時が最新のものをご確認ください。`,
    ``,
    adminUrl ? `管理画面: ${adminUrl}` : "",
  ].filter(Boolean).join("\n") + "\n\n" + signatureText;
  try {
    const info = await transporter.sendMail({
      ...deliveryMessageId(opts.deliveryId),
      from: SMTP_FROM,
      to: ADMIN_EMAIL,
      subject,
      text,
      attachments: await entryPdf.buildEntryMailAttachments(opts),
    });
    if (!info.ok) return { ok: false };
    return { ok: true, message_id: info.messageId };
  } catch (err) {
    return mailFailure(err);
  }
}

// ── 設定検証 (テスト送信用) ─────────────────────────
async function sendTestEmail(to) {
  if (!isEnabled()) throw new Error("SMTP_USER と SMTP_PASS が設定されていません");
  const transporter = getTransporter();
  return await transporter.sendMail({
    from: SMTP_FROM,
    to,
    subject: "【KTTA Platform】メール送信テスト",
    text: "このメールは KTTA Platform からのテスト送信です。受信できていれば正常に動作しています。",
  });
}

// 修正後の保存済み内容を、宛先ごとの再送履歴とともに届ける。
async function sendEntryChangeNotification(opts) {
  opts = opts || {};
  if (!isEnabled()) return { skipped: "smtp_not_configured" };
  const applicant = opts.recipient === "applicant";
  const to = applicant ? opts.formData?.contact_email : ADMIN_EMAIL;
  if (!validRecipient(to)) return { skipped: "invalid_recipient" };
  if (!to) return { skipped: "no_admin_email" };
  const t = opts.tournament || {};
  const b = opts.before || {};
  const a = opts.after || null;
  const isCancel = opts.kind === "cancel";
  const isEdit = opts.kind === "edit";
  const title = isCancel ? "出場の取消" : isEdit ? "申込内容の修正" : "出場選手の変更";
  // 修正は複数項目をまとめて直せるので、変更点を1行ずつ並べる(連絡先は項目名だけで値は載せない)
  const detail = isEdit
    ? (Array.isArray(opts.lines) ? opts.lines : []).slice(0, 30).join(" / ")
    : isCancel
    ? `${b.event || ""}: ${b.name || ""}${b.team ? "（" + b.team + "）" : ""} が取り消されました`
    : `${b.event || ""}: ${b.target || b.name || ""} → ${(a && (a.target || a.name)) || ""}`;
  const subject = `【${t.name || "大会"}】${title}がありました`;
  const text = applicant ? "" : [
    `${opts.actor === "admin" ? "本部" : "申込者"}による${title}がありました。`,
    ``,
    `■ 大会: ${t.name || ""}${t.date ? "（" + t.date + "）" : ""}`,
    `■ 内容: ${detail}`,
    opts.reason ? `■ 理由: ${opts.reason}` : "",
    ``,
    `修正後の申込控えと個人別参加費明細（参考）をPDFで添付しています。最新の発行日時の控えをご確認ください。`,
    opts.adminUrl ? `管理画面: ${opts.adminUrl}` : "",
    ``,
    signatureText,
  ].filter(s => s !== undefined && s !== null).join("\n");
  const html = applicant ? "" : `
<div style="font-family:'Hiragino Sans','Yu Gothic UI',system-ui,sans-serif;max-width:600px;margin:0 auto;padding:20px;color:#1c1917;">
  <div style="border-top:4px solid ${isCancel ? "#b45309" : "#b91c1c"};padding-top:14px;">
    <h1 style="font-size:18px;margin:4px 0 14px;">${esc(title)}がありました</h1>
  </div>
  <table style="width:100%;border-collapse:collapse;font-size:14px;">
    <tr><td style="padding:8px;background:#faf9f7;width:90px;">大会</td><td style="padding:8px;">${esc(t.name || "")}${t.date ? "（" + esc(t.date) + "）" : ""}</td></tr>
    <tr><td style="padding:8px;background:#faf9f7;">内容</td><td style="padding:8px;font-weight:bold;">${esc(detail)}</td></tr>
    ${opts.reason ? `<tr><td style="padding:8px;background:#faf9f7;">理由</td><td style="padding:8px;">${esc(opts.reason)}</td></tr>` : ""}
  </table>
  <p style="font-size:14px;color:#57534e;margin-top:14px;">修正後の申込控えと個人別参加費明細（参考）をPDFで添付しています。最新の発行日時の控えをご確認ください。</p>
  ${opts.adminUrl ? `<p style="margin-top:12px;"><a href="${esc(opts.adminUrl)}" style="display:inline-block;padding:9px 16px;background:#211d18;color:#fff;border-radius:4px;text-decoration:none;font-size:13px;">管理画面で確認する</a></p>` : ""}
  ${signatureHtml}
</div>`;
  try {
    const message = applicant
      ? applicantMail(opts, isCancel ? "出場を取り消しました" : "申込内容を変更しました", [detail, opts.reason].filter(Boolean).join("　"))
      : { text, html };
    const info = await bulkTransporter(opts.deliveryId, opts.recoveryApproved).sendMail({ ...deliveryMessageId(opts.deliveryId), from: SMTP_FROM || SMTP_USER,
      to: applicant ? {address: to, name: ""} : to, subject, ...message,
      attachments: await entryPdf.buildEntryMailAttachments(opts) });
    return info;
  } catch (err) {
    return mailFailure(err);
  }
}

async function sendOperatorBroadcast({ to, subject, text, deliveryId }) {
  try {
    const info = await bulkTransporter().sendMail({ from: SMTP_FROM, to: { address: to },
      subject, text, ...deliveryMessageId(deliveryId) });
    return { ok: info.ok, rejected: !!info.rejected?.length };
  } catch (error) {
    const result = mailFailure(error);
    return result.deferred ? result : { ok: false, rejected: error.command === "RCPT TO" && !!error.rejected?.length };
  }
}

async function sendOperatorInvite(to, link) {
  const info = await getTransporter().sendMail({
    from: SMTP_FROM || SMTP_USER, to,
    subject: "KTTA Platform | 運営アカウントの設定",
    text: "次のリンクから、氏名と運営アカウントのパスワードを設定してください。リンクは発行後24時間、1回だけ有効です。\n\n"
      + link + "\n\n心当たりがない場合は、このメールを破棄してください。",
  });
  if (!info.accepted?.length) throw new Error("招待メールを受け付けませんでした");
}

// 役員の自己登録があったとき、管理者宛てに知らせる(承認はオーナーが管理画面で行う)。パスワードは載せない。
async function sendOperatorRegistrationNotice({ name, email }) {
  if (!isEnabled()) return { ok: false, skipped: true, reason: "SMTP未設定" };
  if (!ADMIN_EMAIL) return { skipped: true };
  try {
    const info = await bulkTransporter().sendMail({
      from: SMTP_FROM || SMTP_USER, to: ADMIN_EMAIL,
      subject: "KTTA Platform | 役員の登録申請があります",
      text: "運営アカウントの登録申請がありました。\n\n氏名: " + name + "\nメールアドレス: " + email
        + "\n\n管理画面の「管理設定」→「システム管理（オーナー）」→「運営アカウントを管理」で、承認または却下してください。"
        + "\n心当たりのない申請は、却下してください。",
    });
    return { ok: info.ok };
  } catch (err) {
    return mailFailure(err);
  }
}

// ログインの2段階目の認証コード。件名にはコードを入れない(通知画面に出るため)。
async function sendOperatorLoginCode(to, code) {
  const info = await getTransporter().sendMail({
    from: SMTP_FROM || SMTP_USER, to,
    subject: "KTTA Platform | ログインの認証コード",
    text: "認証コード: " + code + "\n\n10分以内に、ログインの画面へ入力してください。コードは1回だけ使えます。\n\n"
      + "心当たりがない場合は、パスワードがほかの人に知られているおそれがあります。ログイン画面の「パスワードを忘れた場合」から設定し直してください。",
  });
  if (!info.accepted?.length) throw new Error("認証コードのメールを受け付けませんでした");
}

async function sendSecurityAlert({ reason, at, recipient, testId }, ownerEmail) {
  if (recipient !== "office" && recipient !== "owner") return false;
  const office = ADMIN_EMAIL.trim();
  const to = recipient === "owner" ? ownerEmail() : office;
  if (!isEnabled() || !validRecipient(to)) return false;
  if (recipient === "owner" && to.toLowerCase() === office.toLowerCase()) return false;
  const test = typeof testId === "string" && /^[A-Z0-9]{10,24}$/.test(testId);
  const info = await getTransporter().sendMail({
    from: SMTP_FROM || SMTP_USER, to: { address: to },
    subject: "KTTA Platform | セキュリティ通知" + (test ? "【到達確認・対応不要】" + testId : ""),
    text: test ? "これはセキュリティ通知の到達確認です。実際の警報ではありません。返信は不要です。\n確認番号：" + testId
      : [reason, "検知日時（日本時間）: " + new Date(at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }),
      "管理画面の「システム管理（オーナー）」で監査ログを確認してください。",
      "検知だけでは不正アクセスの成立を意味しません。心当たりのない権限変更はサーバー管理者へ連絡してください。",
      "このメールへの返信でパスワードやキーを知らせないでください。"].join("\n"),
  });
  return recipientOutcome(to, info) === "sent";
}

async function sendEntryMailR2Alert({ state, checkedAt, lastSuccessAt }) {
  const reasons = {
    failed: "送信記録のR2退避処理が失敗しました。",
    stopped: "送信記録のR2定期退避が停止しています。",
    stale: "送信記録のR2退避が15分以上、正常に完了していません。",
    check_failed: "送信記録のR2退避が動作しているか確認できません。",
  };
  const to = ADMIN_EMAIL.trim();
  if (!isEnabled() || !validRecipient(to) || !Object.hasOwn(reasons, state)) return false;
  const format = value => value ? new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "記録なし";
  // 障害通知は、申込メールのアプリ内一括送信枠や送信記録に依存させない。
  try {
    const info = await getTransporter().sendMail({
      from: SMTP_FROM || SMTP_USER, to: { address: to },
      subject: "KTTA Platform | 送信記録のR2退避に異常があります",
      text: [reasons[state], "", "確認日時（日本時間）: " + format(checkedAt),
        "最終成功日時（日本時間）: " + format(lastSuccessAt), "",
        "管理画面の「システム管理（オーナー）」→「バックアップ / 復元」で状況を確認してください。",
        "この通知は申込の受付や送信済みメールを変更するものではありません。"].join("\n"),
    });
    return recipientOutcome(to, info) === "sent";
  } catch {
    return false;
  }
}

async function sendOperatorReset(to, link) {
  const info = await getTransporter().sendMail({
    from: SMTP_FROM || SMTP_USER, to,
    subject: "KTTA Platform | パスワードの再設定",
    text: "運営アカウントのパスワード再設定を受け付けました。次のリンクから新しいパスワードを設定してください。リンクは発行後1時間、1回だけ有効です。\n\n"
      + link + "\n\n設定し直すまでは今のパスワードのまま使えます。心当たりがない場合は、このメールを破棄してください。",
  });
  if (!info.accepted?.length) throw new Error("再設定メールを受け付けませんでした");
}

async function sendApplicantRecovery({ to, tournament, numbers, link }) {
  if (!isEnabled() || !validRecipient(to)) return false;
  const lines = numbers.map(({ token, created_at }) =>
    "申込番号 " + token + (numbers.length > 1 && created_at ? "（受付日時 " + created_at + "）" : ""));
  try {
    const info = await bulkTransporter().sendMail({
      from: SMTP_FROM || SMTP_USER, to,
      subject: "KTTA Platform | 申込番号の再発行",
      text: [tournament.name, "", ...lines, "",
        "大会の「申込内容の確認」で、この申込番号を入力してください。",
        link, "", "心当たりがない場合は、このメールを破棄してください。"].join("\n"),
    });
    return info.ok;
  } catch (err) {
    const result = mailFailure(err);
    return result.deferred ? result : false;
  }
}

module.exports = {
  configureBulkQuota,
  configureEntryMailJournal,
  isEnabled,
  canSendOperatorBroadcast,
  validRecipient,
  sendOperatorInvite,
  sendOperatorReset,
  sendOperatorLoginCode,
  sendOperatorRegistrationNotice,
  sendEntryMailR2Alert,
  sendSecurityAlert,
  sendOperatorBroadcast,
  sendApplicantRecovery,
  sendConfirmationEmail,
  sendAdminNotification,
  sendEntryChangeNotification,
  sendTestEmail,
  authoritativeFees,   // テスト用に公開 (#26)
  eventFeeMap,
  config: { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_FROM, ADMIN_EMAIL },
};
