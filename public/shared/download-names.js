// サーバー発行の添付名と、画面内で作るCSV・印刷タイトルを同じ規則で組み立てる。
(function (root) {
  "use strict";
  function clean(value) {
    return String(value ?? "").normalize("NFC").replaceAll("/", "／").replaceAll("\\", "＼")
      .replace(/[<>:"|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|\p{Cs}/gu, "_")
      .trim().replace(/[. ]+$/, "");
  }

  // UTF-8で測り、長い大会名でも種目・団体と拡張子を残す。
  const encoder = new TextEncoder();
  function fit(text, limit) {
    let result = "";
    for (const ch of text) {
      limit -= encoder.encode(ch).length;
      if (limit < 0) break;
      result += ch;
    }
    return result.trimEnd().replace(/[. ]+$/, "");
  }

  function jst(time) {
    return new Date(time.getTime() + 9 * 3600000).toISOString();
  }
  function dateLabel(value) {
    const raw = String(value ?? "");
    const match = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?!\d)/.exec(raw);
    if (!match) return "";
    let day = match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0");
    const dt = new Date(day + "T00:00:00Z");
    if (!Number.isFinite(dt.getTime()) || dt.toISOString().slice(0, 10) !== day) return "";
    if (/T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(raw)) {
      const time = new Date(raw);
      if (!Number.isFinite(time.getTime())) return "";
      day = jst(time).slice(0, 10);
    }
    return day.replace("-", "年").replace("-", "月") + "日";
  }

  function title(kind, tournament, ...details) {
    const prefix = clean(kind) + dateLabel(tournament?.date);
    const parts = details.map(clean).filter(Boolean);
    const suffix = parts.map(part => "_" + fit(part, Math.floor(96 / parts.length))).join("");
    const label = clean(tournament?.name ?? tournament?.title);
    return prefix + fit(label, 220 - encoder.encode(prefix + suffix).length) + suffix;
  }
  function file(kind, tournament, ext, ...details) {
    return title(kind, tournament, ...details) + "." + ext;
  }
  function stamp(time = new Date()) {
    const iso = jst(time);
    return iso.slice(0, 10).replaceAll("-", "") + "_" + iso.slice(11, 19).replaceAll(":", "");
  }
  function exportName(kind, ext, time = new Date()) {
    return file(kind, { date: jst(time).slice(0, 10) }, ext, stamp(time).slice(9));
  }
  function snapshot(name) {
    // バックアップの保管キーはUTC。再ダウンロードしても採取時刻と識別子を変えない。
    const m = /^(auto|manual|prerestore)_(\d{4}-\d\d-\d\d)_(\d\d-\d\d-\d\d)(_[a-f0-9]{16})?\.db$/.exec(name);
    if (!m) return clean(name);
    const time = new Date(m[2] + "T" + m[3].replaceAll("-", ":") + "Z");
    if (!Number.isFinite(time.getTime())) return clean(name);
    const mode = { auto: "自動", manual: "手動", prerestore: "復元前" }[m[1]];
    return file("DBバックアップ", { date: jst(time).slice(0, 10) }, "db", stamp(time).slice(9), mode + (m[4] || ""));
  }
  function disposition(mode, name, ascii) {
    const encoded = encodeURIComponent(name).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
  }
  function attachment(name, ascii) {
    return disposition("attachment", name, ascii);
  }
  function fromResponse(res, fallback) {
    // Blob URL を作るとブラウザに元の Content-Disposition が渡らない。
    const cd = res.headers?.get("Content-Disposition") || "";
    const utf = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(cd);
    const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(cd);
    try {
      const name = clean(utf ? decodeURIComponent(utf[1]) : plain?.[1] || plain?.[2]);
      const ext = /\.[a-z0-9]+$/i.exec(fallback)?.[0];
      if (name && ext && name.toLowerCase().endsWith(ext.toLowerCase())) return name;
    } catch { /* 古い応答の不正なエンコードは、画面の保存名で代替する。 */ }
    return clean(fallback);
  }
  const names = { title, file, stamp, exportName, snapshot, disposition, attachment, fromResponse };
  if (typeof module !== "undefined" && module.exports) module.exports = names;
  else root.KTTAFiles = names;
})(globalThis);
