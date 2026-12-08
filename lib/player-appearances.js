const { seriesName, seriesKey, readSettings } = require("./entry-statistics");

function appearanceLabel(name) {
  const label = seriesName(name);
  // 年度により大会名の表記や併催大会の併記が異なる。同一と確認した大会名だけを寄せる。
  if (/^なごやか亭杯(?:\s*くしろオープン(?:選手権)?|\s*\/\s*PMシニア(?:オープン)?)?$/u.test(label)) return "なごやか亭杯";
  if (/^(?:湿原の風オープン選手権\s*\(VICTAS杯\)|VICTAS杯\s*湿原の風オープン選手権)$/iu.test(label)) return "VICTAS杯 湿原の風オープン選手権";
  return label;
}

function summarizeAppearances(db, editions) {
  const unique = new Map(editions.filter(t => t.id).map(t => [t.id, t]));
  const series = new Map();
  // 同じ開催回の種目や試合は一度だけ数え、最新の対象大会名を見出しにする。
  for (const t of [...unique.values()].sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))) {
    const name = appearanceLabel(t.name);
    const label = name || "大会名不明";
    const settings = readSettings(db, t.id);
    const key = seriesKey({ name, settings }) || t.id;
    const group = series.get(key) || { label, count: 0 };
    group.count++;
    series.set(key, group);
  }
  // 運営が設定したシリーズキーや内部の大会IDは画面に渡さない。
  return {
    total: unique.size,
    by_tournament: [...series.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ja")),
  };
}

module.exports = { summarizeAppearances };
