// 選手戦績の種目分類と表示順。混合ダブルス、ダブルス、シングルスを大会内でまとめる基準にする。
const KINDS = ["mixed", "doubles", "singles", "other"];

function eventTypes(raw) {
  let events;
  try { events = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { events = []; }
  return new Map(Array.isArray(events) ? events.filter(Boolean).map(e => [e.name, e.type]) : []);
}

function eventKind(event, configured, matches) {
  const label = event.normalize("NFKC");
  if (configured === "mixed" || /混合|ミックス|mixed/i.test(label)) return "mixed";
  if (configured === "team" || /団体|チーム戦/.test(label)) return "other";
  if (configured === "doubles" || /ダブルス|doubles|複(?=の部|\s|\(|$)/i.test(label)) return "doubles";
  if (configured === "singles" || /シングルス|singles|単(?=の部|\s|\(|$)/i.test(label)) return "singles";
  if (matches.some(m => m.winner_partner_id || m.loser_partner_id || m.winner_partner_name || m.loser_partner_name)) return "doubles";
  return "other";
}

function compareEventGroups(a, b) {
  return b.date.localeCompare(a.date) || a.label.localeCompare(b.label, "ja")
    || String(a.tid).localeCompare(String(b.tid)) || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)
    || a.event.localeCompare(b.event, "ja", { numeric: true });
}

module.exports = { eventKind, eventTypes, compareEventGroups };
