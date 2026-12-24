// 大会・選手・申込などの記録履歴を閲覧する共通部品。誰がいつ記録・訂正したかを表示する。
(function (root) {
  "use strict";
  const doc = root.document;
  const date = new Intl.DateTimeFormat("ja-JP", { timeZone:"Asia/Tokyo", dateStyle:"medium", timeStyle:"short" });
  const labels = { record:"登録", edit:"編集", delete:"削除" };
  function node(tag, text) {
    const el = doc.createElement(tag);
    el.textContent = text || "";
    return el;
  }
  function description(row) {
    return row ? [row.actor, row.role ? "（" + row.role + "）" : "", "・", date.format(new Date(row.at))].join("") : "記録なし";
  }
  function create(kind, id) {
    if (!id) return null;
    const box = node("div");
    box.className = "record-history";
    const summary = node("p","編集履歴を取得中…");
    box.append(summary);
    const show = async () => {
      const url = "/api/admin/record-history/" + encodeURIComponent(kind) + "/" + encodeURIComponent(id);
      try {
        const r = await root.fetch(url, {credentials:"same-origin",cache:"no-store"});
        if (!r.ok) throw new Error("記録を取得できませんでした");
        const out = await r.json();
        box.replaceChildren();
        const definitions = node("dl");
        for (const [label,row] of [["記録者",out.recorded],["最終編集者",out.edited]]) {
          definitions.append(node("dt",label),node("dd",description(row)));
        }
        box.append(definitions);
        if (out.rows.length) {
          const recent = node("details"), rows = node("ol");
          recent.append(node("summary","変更履歴（直近" + out.rows.length + "件）"));
          for (const row of out.rows) rows.append(node("li",labels[row.action] + "：" + description(row)));
          recent.append(rows);
          box.append(recent);
        }
      } catch (_) { summary.textContent = "編集履歴を取得できませんでした"; }
    };
    show();
    return box;
  }
  root.KTTARecordHistory = { create };
})(window);
