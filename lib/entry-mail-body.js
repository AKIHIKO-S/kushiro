const { summarizeEntryMail, ORGANIZER, FOOTER, PAYMENT, REFUND, yen } = require("./entry-mail-summary");

const NAVY = "#14294a";
const MUTED = "#49596b";
const HAIR = "#c3ccd5";
const PALE = "#e9eff5";
const WEEKDAY = "日月火水木金土";

function esc(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function dateLabel(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(value || ""));
  if (!match) return value || "";
  const [, year, month, day, hour, minute] = match;
  const weekday = WEEKDAY[new Date(Date.UTC(+year, +month - 1, +day)).getUTCDay()];
  const time = hour == null ? "" : ` ${Number(hour)}時${minute === "00" ? "" : Number(minute) + "分"}`;
  return `${year}年${+month}月${+day}日（${weekday}）${time}`;
}

const table = (rows, label = "") => `<table ${label ? 'aria-label="' + label + '"' : 'role="presentation"'} width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;">${rows}</table>`;
const heading = title => `<h2 style="font-size:18px;color:${NAVY};line-height:1.45;margin:24px 0 0;padding-bottom:8px;border-bottom:2px solid ${NAVY};">${title}</h2>`;
const note = value => `<p style="margin:7px 0;font-size:14px;color:${MUTED};line-height:1.65;">${esc(value)}</p>`;
function moneyRow(label, amount, affiliation = "", highlight = false) {
  return `<tr${highlight ? ' style="background:' + PALE + ';"' : ""}>
    <th scope="row" align="left" style="font-weight:700;text-align:left;padding:8px 4px;border-bottom:1px solid ${HAIR};">
      ${esc(label)}${affiliation ? `<br><span style="font-size:13px;color:${MUTED};font-weight:400;">${esc(affiliation)}</span>` : ""}
    </th>
    <td align="right" style="text-align:right;white-space:nowrap;padding:8px 6px;color:${NAVY};font-weight:700;border-bottom:1px solid ${HAIR};">${yen(amount)}</td>
  </tr>`;
}

function entryMailBody(opts, { title, detail, contact, site, subscriptions }) {
  const { tournament, formData, result } = opts;
  const summary = summarizeEntryMail(result);
  const number = result.applicant_token;
  const statusUrl = opts.appOrigin ? `${opts.appOrigin}/entry/status?tournament=${encodeURIComponent(tournament.id)}` : "";
  const when = [dateLabel(tournament.date), tournament.venue].filter(Boolean);
  const peopleLabel = `参加者 ${summary.participants.length}名`;
  const totalLabel = opts.kind ? "変更後の申込合計" : "申込合計";
  const rows = summary.participants.map(p => [p.name, p.amount, p.team]);
  // 大人数の申込でも本文が途中で切れないように全件の参照先を示す。
  const shown = rows.slice(0, 80);
  const remaining = rows.length > shown.length ? `残り${rows.length - shown.length}名分は添付の個人別参加費明細をご確認ください。` : "";
  const payment = summary.total > 0 ? PAYMENT : "";
  const amountLines = [["参加費", summary.entryTotal], ...summary.options.map(o => [`${o.label}（${o.qty}${o.unit || ""}）`, o.amount])];
  if (summary.difference) amountLines.push(["その他の差額", summary.difference]);
  const moneySummary = amountLines.map(([label, value]) => `${label} ${yen(value)}`).join(" ＋ ");
  const feeNote = [
    summary.entries.some(e => e.type === "doubles" || e.type === "mixed") ? "ダブルスは1人分の金額です。" : "",
    summary.options.length ? "オプション料金は個人別の金額に含みません。" : "",
    summary.unallocated ? `名簿未定などによる未配分額 ${yen(summary.unallocated)}` : "",
  ].filter(Boolean);
  const deadline = number && tournament.entry_deadline ? `変更期限　${dateLabel(tournament.entry_deadline)}` : "";
  const help = number ? "申込内容の確認・修正に使う番号です。ほかの方には知らせないでください。" : "確認・修正には、受付時にお知らせした申込番号をお使いください。";
  const attachments = [
    "申込控え　出場種目とペアの確認",
    "個人別参加費明細　1人分の内訳（参考）",
    "修正後は最新の控えをご確認ください。",
  ];
  const person = formData.contact_name ? formData.contact_name + " 様" : "—";
  const team = formData.team_name || "—";
  const text = [
    ORGANIZER, title, tournament.name, ...when, "",
    `申込者　${person}`, `申込団体　${team}`, "",
    `${totalLabel}　${yen(summary.total)}`, peopleLabel, moneySummary, summary.countLine, payment,
    ...(detail ? ["", detail] : []),
    ...(number || statusUrl ? ["", ...[
      number && `申込番号　${number}`, deadline, help, statusUrl && `申込内容を確認・修正　${statusUrl}`,
    ].filter(Boolean)] : []),
    "", "個人別参加費（参考）",
    ...shown.map(([name, amount, affiliation]) => `${name}${affiliation ? "（" + affiliation + "）" : ""}　${yen(amount)}`),
    remaining, `個人別参加費の合計　${yen(summary.participantTotal)}`, ...feeNote, "", ...attachments,
    ...(payment ? ["", REFUND] : []), "", `協会へのお問い合わせ　${contact}`,
    `メール配信先の変更　${subscriptions}`, `協会サイト　${site}`, FOOTER,
  ].filter(line => line || line === "").join("\n").replace(/\n{3,}/g, "\n\n");
  const action = statusUrl ? `<a href="${esc(statusUrl)}" style="display:block;padding:12px 4px;margin-top:12px;border-radius:4px;background:${NAVY};color:#fff;text-align:center;text-decoration:none;font-weight:700;">申込内容を確認・修正</a>` : "";
  const html = `<div lang="ja" style="max-width:560px;margin:0 auto;padding:22px 24px 28px;font-family:'Hiragino Sans','Yu Gothic',Meiryo,sans-serif;color:#1b1d22;line-height:1.65;font-size:16px;overflow-wrap:anywhere;">
    <div style="font-size:18px;color:${NAVY};font-weight:700;border-bottom:3px solid ${NAVY};padding-bottom:9px;">${ORGANIZER}</div>
    <h1 style="margin:18px 0 7px;font-size:23px;color:${NAVY};line-height:1.45;">${esc(title)}</h1>
    <div style="font-size:18px;font-weight:700;color:${NAVY};">${esc(tournament.name)}</div>
    ${when.length ? `<div style="font-size:15px;color:${MUTED};">${when.map(esc).join("<br>")}</div>` : ""}
    <div style="margin:12px 0 16px;">
      ${table([["申込者", person], ["申込団体", team]].map(([label, value]) => `<tr>
        <td style="width:75px;color:${MUTED};font-size:14px;padding:2px 0;">${label}</td>
        <td style="padding:2px 0;">${esc(value)}</td></tr>`).join(""))}
    </div>
    <div style="background:${PALE};color:${NAVY};padding:13px 14px;">
      ${table(`<tr><td><strong>${totalLabel}</strong><br><span style="font-size:14px;">${peopleLabel}</span></td>
        <td align="right" style="text-align:right;font-weight:700;white-space:nowrap;font-size:28px;">${yen(summary.total)}</td></tr>`)}
      <div style="border-top:1px solid ${HAIR};padding-top:7px;margin-top:8px;font-size:14px;">${esc(moneySummary)}</div>
    </div>
    ${summary.countLine ? note(summary.countLine) : ""}
    ${payment ? `<p style="margin:8px 0;font-size:15px;">${payment}</p>` : ""}
    ${detail ? note(detail) : ""}
    ${number || statusUrl ? `<div style="margin:20px 0 16px;padding:11px 0 15px;border-top:2px solid ${NAVY};border-bottom:1px solid ${HAIR};">
      ${number ? table(`<tr><td style="font-size:14px;color:${MUTED};">申込番号</td><td align="right" style="font-weight:700;font-family:monospace;font-size:19px;text-align:right;color:${NAVY};">${esc(number)}</td></tr>`) : ""}
      ${deadline ? note(deadline) : ""}${note(help)}${action}</div>` : ""}
    ${heading("個人別参加費（参考）")}
    ${table(shown.map(r => moneyRow(...r)).join("") + moneyRow("参加費の合計", summary.participantTotal, "", true), "個人別参加費")}
    ${remaining ? note(remaining) : ""}
    ${feeNote.map(note).join("")}
    ${heading("添付のPDF（2点）")}${attachments.map(note).join("")}
    ${payment ? note(REFUND) : ""}
    <div style="margin:16px 0 11px;font-size:14px;line-height:2;">
      <a href="mailto:${esc(contact)}" style="color:${NAVY};white-space:nowrap;display:inline-block;">協会へのお問い合わせ</a>　
      <a href="${esc(subscriptions)}" style="color:${NAVY};white-space:nowrap;display:inline-block;">配信先の変更</a>　
      <a href="${esc(site)}" style="color:${NAVY};white-space:nowrap;display:inline-block;">協会サイト</a>
    </div>
    <div style="border-top:1px solid ${NAVY};padding-top:10px;color:${MUTED};font-size:13px;">${FOOTER}</div>
  </div>`;
  return { text, html };
}

module.exports = { entryMailBody };
