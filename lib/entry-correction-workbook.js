// このモジュールはExcelの往復だけを扱う。大会・元値・versionの現DB照合と更新は呼出元の責務。
const XLSX = require("xlsx-js-style");
const { makeSheet, writeWorkbook, entryPeople } = require("./entry-workbook");

const SHEET = "疑義修正", META = "_correction_meta", FORMAT = "ktta-entry-corrections-v1";
const FIELDS = [
  ["name", "氏名"], ["furigana", "ふりがな"], ["team", "所属"], ["region", "支部"],
  ["gender", "性別"], ["division", "申込区分"], ["player_id", "選手ID"], ["fee", "保存額"],
];
const HEADERS = ["申込ID", "選手位置", "version", "申込団体", "種目", "状態", "確認事項", ...FIELDS.flatMap(([, label]) => [label + "（元値）", label + "（編集値）"])];
const text = v => v == null ? "" : String(v);
const GENDER_LABEL = { male: "男子", female: "女子", mixed: "混合" };
const GENDER_VALUE = { 男子: "male", 女子: "female", 混合: "mixed" };

function buildCorrectionWorkbook(source) {
  const tournamentId = source.tournament?.id ?? source.selected_id ?? source.tournament_id;
  if (tournamentId == null || tournamentId === "") throw new Error("修正Excelの対象大会IDが必要です");
  const normalized = source.normalized_entries || [];
  const issueBy = new Map((source.issues || source.review || []).map(e => [text(e.entrant_id ?? e.id), e]));
  const entries = normalized.length ? normalized : [...issueBy.values()];
  const snapshots = [], rows = [], seen = new Set();
  for (const e of entries) {
    if (e.tournament_id != null && text(e.tournament_id) !== text(tournamentId)) throw new Error("対象大会以外の申込が含まれています");
    const id = text(e.entrant_id ?? e.id), issue = issueBy.get(id);
    // 空のpeopleも隠さず、チームのメンバー未記入として申込元情報を残す。
    const people = entryPeople(e);
    if (!people.length) people.push({ slot: e.kind === "team" ? "member:0" : "player", name: "" });
    people.forEach((p, i) => {
      const slot = p.slot || (e.kind === "team" ? `member:${i}` : i ? "partner" : "player");
      const key = JSON.stringify([id, slot]);
      if (!id || !/^(player|partner|member:\d+)$/.test(slot) || seen.has(key)) throw new Error("申込IDと選手位置が不正または重複しています");
      seen.add(key);
      const version = e.version ?? e.row_version ?? issue?.version;
      if (version == null || version === "") throw new Error("修正Excelには申込のversionが必要です");
      const original = {};
      for (const [field] of FIELDS) {
        original[field] = field === "fee" ? (e.saved_fee ?? e.fee ?? null) : field === "division" ? (e.division ?? "") : field === "player_id" ? (p.player_no || p.player_id || "") : (p[field] ?? "");
        if (field === "gender") original[field] = GENDER_LABEL[original[field]] || original[field];
      }
      // 参加費と申込区分は申込枠単位。先頭選手以外は編集対象にしない。
      const entryFields = i === 0;
      const snap = { entrant_id: id, slot, version, original, entry_fields: entryFields };
      snapshots.push([id, slot, JSON.stringify(snap)]);
      rows.push({ cells: [
        { v: id }, { v: slot }, { v: text(version) }, { v: e.group_name || issue?.group_name || "" },
        { v: e.event || "" }, { v: e.status || "" }, { v: (e.checks || issue?.checks || []).join("\n") },
        ...FIELDS.flatMap(([field]) => {
          const value = !entryFields && ["fee", "division"].includes(field) ? "" : original[field];
          const style = { font: { name: "BIZ UDPGothic", sz: field === "name" ? 13 : 11 },
            alignment: { vertical: "center", wrapText: true } };
          return [{ v: value, s: style, z: field === "player_id" ? "@" : undefined }, { v: value, z: field === "player_id" ? "@" : undefined,
            s: { ...style, fill: { fgColor: { rgb: !entryFields && ["fee", "division"].includes(field) ? "F2F3F1" : "FFF1D5" } } } }];
        }),
      ] });
    });
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: (source.tournament?.name || "大会") + "　疑義修正",
    subtitle: "黄色の編集値列を修正して取り込みます。選手IDが紐づく氏名・ふりがなは選手DBで修正してください。保存額と申込区分は先頭行で編集。Excelだけでは確定されません",
    header: HEADERS, rows, maxWidth: 70, minWidths: [14, 12, 24, 20, 18, 10, 28, ...FIELDS.flatMap(([field]) => field === "name" ? [22, 22] : [18, 18])] }), SHEET);
  const meta = XLSX.utils.aoa_to_sheet([
    ["format", FORMAT], ["tournament_id", text(tournamentId)], ["generated_at", source.generated_at || new Date().toISOString()],
    ["entrant_id", "slot", "snapshot"], ...snapshots,
  ]);
  XLSX.utils.book_append_sheet(wb, meta, META);
  wb.Workbook = { Sheets: [{ name: SHEET, Hidden: 0 }, { name: META, Hidden: 1 }] };
  return writeWorkbook(wb);
}

function parseCorrectionWorkbook(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer", cellFormula: true, cellDates: false });
  const ws = wb.Sheets[SHEET], meta = wb.Sheets[META];
  if (!ws || !meta) throw new Error("疑義修正用Excelではありません");
  const range = XLSX.utils.decode_range(ws["!ref"] || "A1");
  if (range.e.r > 100000 || range.e.c !== HEADERS.length - 1) throw new Error("修正Excelの行数または列数が不正です");
  for (const sheet of [ws, meta]) {
    if ((sheet["!merges"] || []).length) throw new Error("修正Excelではセルを結合できません");
    for (const [address, cell] of Object.entries(sheet)) {
      if (address[0] !== "!" && cell.f != null) throw new Error("修正Excelに数式は使用できません");
    }
  }
  const cell = (row, col) => ws[XLSX.utils.encode_cell({ r: row, c: col })]?.v;
  HEADERS.forEach((header, c) => { if (cell(3, c) !== header) throw new Error("修正Excelの列見出しを変更しないでください"); });
  const metadata = XLSX.utils.sheet_to_json(meta, { header: 1, defval: "" });
  if (metadata[0]?.[0] !== "format" || metadata[0]?.[1] !== FORMAT || metadata[1]?.[0] !== "tournament_id" || !metadata[1]?.[1]) throw new Error("修正Excelの管理情報が不正です");
  const snapshots = new Map();
  for (const row of metadata.slice(4)) {
    let snap;
    try { snap = JSON.parse(row[2]); } catch (_) { throw new Error("修正Excelの元値情報が不正です"); }
    const key = JSON.stringify([text(row[0]), text(row[1])]);
    if (!snap || text(snap.entrant_id) !== text(row[0]) || snap.slot !== row[1] || !snap.original || snap.version == null || snapshots.has(key)) throw new Error("修正Excelの元値情報が不正または重複しています");
    snapshots.set(key, snap);
  }
  const seen = new Set(), rows = [], changes = [];
  for (let r = 4; r <= range.e.r; r++) {
    if (HEADERS.every((_, c) => text(cell(r, c)) === "")) continue;
    const id = text(cell(r, 0)), slot = text(cell(r, 1)), key = JSON.stringify([id, slot]);
    const snap = snapshots.get(key);
    if (!snap || seen.has(key) || text(cell(r, 2)) !== text(snap.version)) throw new Error(`行${r + 1}: 申込ID・選手位置・versionが不正または重複しています`);
    seen.add(key);
    const fields = {}, edited = {};
    FIELDS.forEach(([field], i) => {
      const original = snap.original[field], col = 7 + i * 2;
      const disabled = !snap.entry_fields && ["fee", "division"].includes(field);
      if (text(cell(r, col)) !== (disabled ? "" : text(original))) throw new Error(`行${r + 1}: 元値列を変更しないでください`);
      const v = cell(r, col + 1);
      if (disabled) {
        if (text(v) !== "") throw new Error(`行${r + 1}: 保存額と申込区分は先頭選手の行で編集してください`);
        return;
      }
      if (text(v) === text(original)) { edited[field] = original; return; }
      let value = text(v);
      if (field === "gender") {
        value = GENDER_VALUE[value] || value;
        if (value === (GENDER_VALUE[original] || original)) { edited[field] = original; return; }
      }
      if (field === "fee") {
        if (value.trim() === "") value = null;
        else if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`行${r + 1}: 保存額は0以上の整数または空欄で入力してください`);
        else value = Number(value);
      }
      if (field === "player_id" && !value) value = null;
      fields[field] = value;
      edited[field] = value;
    });
    const result = { entrant_id: snap.entrant_id, slot, version: snap.version, fields };
    rows.push({ ...result, original: snap.original, edited });
    if (Object.keys(fields).length) changes.push(result);
  }
  return { tournament_id: text(metadata[1][1]), generated_at: text(metadata[2]?.[1]), version: FORMAT, rows, changes };
}

module.exports = { buildCorrectionWorkbook, parseCorrectionWorkbook,
  buildEntryCorrectionWorkbook: buildCorrectionWorkbook, parseEntryCorrectionWorkbook: parseCorrectionWorkbook };
