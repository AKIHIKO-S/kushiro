function isConfirmedEntry(entry) {
  return (entry.status || "confirmed") === "confirmed";
}

function savedEntryFee(entry) {
  if (entry.fee == null || String(entry.fee).trim() === "") return null;
  const fee = Number(entry.fee);
  // 申込を通らない旧データでは、列の既定値0は金額が未設定である場合と区別できない。
  let confirmedZero = false;
  try { const ex = typeof entry.extra_json === "object" ? entry.extra_json : JSON.parse(entry.extra_json || "{}"); confirmedZero = ex.entry_fee_confirmed === true; } catch (_) {}
  if (!Number.isSafeInteger(fee) || fee < 0 || (fee === 0 && !entry.submission_id && !confirmedZero)) return null;
  return fee;
}

function summarizeEntries(entries) {
  const confirmed = entries.filter(isConfirmedEntry);
  return {
    confirmed: confirmed.length,
    pending: entries.filter(entry => entry.status === "pending").length,
    teams: new Set(confirmed.map(entry => String(entry.team || "").trim() || "(無所属)")).size,
  };
}

module.exports = { isConfirmedEntry, savedEntryFee, summarizeEntries };
