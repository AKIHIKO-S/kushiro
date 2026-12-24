// 申込者向けの本文と添付PDFで使う集計。確定枠、オプション、個人別の参考参加費を同じ受付結果から計算する。
const { participantFees } = require("./participant-fees");

const ORGANIZER = "釧路卓球協会";
const FOOTER = "Powered by KTTA Platform";
const PAY_PLACE = "本部席裏";
const PAYMENT = `当日、${PAY_PLACE}でお支払いください。`;
const REFUND = "当日のキャンセル・欠席による参加料の返金はできかねますのでご了承ください。";
const TYPES = { singles: "シングルス", doubles: "ダブルス", mixed: "混合ダブルス", team: "団体" };
const yen = amount => (Number(amount) || 0).toLocaleString("ja-JP") + "円";

function summarizeEntryMail(result) {
  const entries = (result.created_entries || []).filter(e => !e.cancelled && (!e.status || e.status === "confirmed"));
  const entryTotal = entries.reduce((sum, e) => sum + (Number(e.fee) || 0), 0);
  const options = result.options || [];
  const optionTotal = options.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
  const total = Number(result.total_amount ?? (entryTotal + optionTotal)) || 0;
  const { rows, other } = participantFees(entries, total, { byType: true });
  const participantTotal = total - other;
  const unallocated = entryTotal - participantTotal;
  const difference = other - optionTotal - unallocated;
  const counts = { singles: 0, doubles: 0, mixed: 0, team: 0 };
  for (const e of entries) {
    const type = Object.hasOwn(TYPES, e.type) ? e.type : "singles";
    counts[type]++;
  }
  const countLine = Object.keys(counts).filter(type => counts[type]).map(type =>
    `${type === "mixed" ? "混合" : TYPES[type]} ${counts[type]}${{ singles: "名", doubles: "組", mixed: "組", team: "チーム" }[type]}`).join("・");
  return { entries, entryTotal, options, optionTotal, total, participants: rows, participantTotal, unallocated, difference, countLine };
}

module.exports = { summarizeEntryMail, ORGANIZER, FOOTER, PAYMENT, REFUND, TYPES, yen };
