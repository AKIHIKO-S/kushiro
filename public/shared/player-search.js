// 表示名や同一人物判定には使わず、検索時だけ表記をそろえる。
function normalizePlayerSearch(value) {
  return String(value || "").normalize("NFKC").toLowerCase()
    .replace(/[ァ-ヶ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/\s/g, "");
}
if (typeof module !== "undefined") module.exports = normalizePlayerSearch;
