// 年度の参加記録の取り込み・取り消し・集計(管理画面。2026-12-03)。
// 「参加した」記録だけを扱う。試合・勝敗・Elo・公開ページの戦績には影響しない。氏名は管理画面の中だけ。
(function () {
  "use strict";
  const T = window.TT;
  const h = T.h, api = T.api, toast = T.toast, clear = T.clear;

  // 狭い画面では文字を縦に割らず、表ごと横にスクロールする
  const table = (heads, rows) => h("div", { style: { overflowX: "auto", maxWidth: "100%", marginBottom: "6px" } },
    h("table", { className: "tbl", style: { fontSize: "12.5px", width: "100%", whiteSpace: "nowrap" } },
      h("thead", {}, h("tr", {}, ...heads.map((x) => h("th", {}, x)))),
      h("tbody", {}, ...rows.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, c)))))));
  const head = (title, extra) => h("div", { style: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap",
    borderBottom: "2px solid #1c1917", paddingBottom: "3px", margin: "16px 0 8px" } }, h("span", { style: { fontWeight: 800, fontSize: "13.5px" } }, title), extra || null);

  async function open(options) {
    // 表が広がってもモーダルを押し広げない(幅は親に合わせ、表の中だけ横スクロール)
    const box = () => h("div", { style: { minWidth: "0", maxWidth: "100%", width: "100%" } });
    const body = h("div", { style: { display: "block", minWidth: "0", maxWidth: "100%", overflow: "hidden" } });
    const importBox = box(), listBox = box(), linkBox = box(), statsBox = box();
    body.append(
      h("p", { className: "text-sm text-sub", style: { lineHeight: 1.7 } },
        "大会に参加した記録だけを取り込みます。試合結果・勝敗・レーティング・公開ページの戦績は変わりません。同じ大会をもう一度取り込むと、その大会の記録を置き換えます(増えません)。"),
      head("1. 取り込む"), importBox, head("2. 取り込み済みの大会"), listBox, head("3. アプリの大会との対応づけ"), linkBox, head("4. 年度の参加状況(管理画面だけ)"), statsBox);
    const bg = T.openModal("年度の参加記録", body, h("button", { type: "button", className: "btn btn-ghost", onClick: () => bg.remove() }, "閉じる"));
    // 閉じ方(ボタン・背景・Esc)を問わず、呼び出し元の画面に読み直させる
    if (options && options.onClose) {
      const watch = new MutationObserver(() => { if (!bg.isConnected) { watch.disconnect(); options.onClose(); } });
      watch.observe(document.body, { childList: true, subtree: true });
    }

    let payload = null;
    const file = h("input", { type: "file", accept: ".json,application/json", "aria-label": "参加記録の取り込みファイル" });
    const result = h("div", {});
    importBox.append(h("div", { className: "text-sm", style: { marginBottom: "6px" } }, "取り込みファイル(participation_import.json)を選んでください。"), file, result);

    file.addEventListener("change", async () => {
      clear(result);
      const f = file.files && file.files[0];
      if (!f) return;
      try { payload = JSON.parse(await f.text()); }
      catch (_) { payload = null; return result.append(h("div", { style: { color: "#b8202a" } }, "ファイルを読めません(JSONではありません)")); }
      let pv;
      try { pv = await api.post("/api/participation/preview", payload); }
      catch (e) { return result.append(h("div", { style: { color: "#b8202a" } }, "確認に失敗: " + e.message)); }
      if (pv.error) return result.append(h("div", { style: { color: "#b8202a" } }, pv.error));
      result.append(table(["大会", "開催日", "実人数", "延べ", "番号一致", "氏名一致", "同姓同名", "選手DBに無し", "取込済み"],
        pv.tournaments.map((t) => [t.name, t.date, String(t.people), String(t.entries), String(t.match.by_no), String(t.match.by_name),
          String(t.match.ambiguous), String(t.match.not_found), t.existing ? "あり(" + t.existing + "件を置き換え)" : "なし"])));
      const names = [];
      pv.tournaments.forEach((t) => { t.ambiguous.forEach((n) => names.push([t.name, "同姓同名(自動で決めない)", n])); t.not_found.forEach((n) => names.push([t.name, "選手DBに無し(登録しない)", n])); });
      if (names.length) result.append(h("details", {}, h("summary", { className: "text-sm" }, "確認が必要な氏名(" + names.length + "件)を見る"), table(["大会", "区分", "氏名"], names)));
      if (pv.skipped) result.append(h("div", { className: "text-sm text-sub" }, "氏名か種目が無い記載・同じ記載の重複 " + pv.skipped + "件は取り込みません。"));
      const confirmBox = h("div", { style: { display: "none", marginTop: "8px", padding: "10px", background: "#faf7f2", border: "1px solid #e2e0db" } });
      const go = h("button", { type: "button", className: "btn", onClick: () => { confirmBox.style.display = "block"; } }, "この内容で取り込む");
      confirmBox.append(h("div", { style: { fontWeight: 700, marginBottom: "8px" } }, pv.tournaments.length + "大会の参加記録を取り込みます。実行前に自動でバックアップを取ります。よろしいですか?"),
        h("div", { className: "flex gap-2" },
          h("button", { type: "button", className: "btn", onClick: async (ev) => {
            ev.target.disabled = true;
            try {
              const r = await api.post("/api/participation/apply", payload);
              if (r.error) { toast(r.error, "err"); ev.target.disabled = false; return; }
              toast("取り込みました(" + r.inserted + "件)", "ok");
              clear(result); file.value = ""; await refresh();
              result.append(h("div", { className: "text-sm" }, "取り込み: " + r.inserted + "件(置き換え " + r.replaced + "件)。" + (r.backup ? "元に戻すには、下の一覧の「取り消す」か、バックアップ「" + r.backup + "」を使います。" : "")));
            } catch (e) { toast("取り込みに失敗: " + e.message, "err"); ev.target.disabled = false; }
          } }, "はい、取り込む"),
          h("button", { type: "button", className: "btn btn-ghost", onClick: () => { confirmBox.style.display = "none"; } }, "戻る")));
      result.append(h("div", { style: { marginTop: "8px" } }, go), confirmBox);
    });

    // 対応づけは運営が選ぶ(大会名からは決めない)。選んだ内容はその場で保存する
    async function refreshLinks() {
      clear(linkBox);
      let data;
      try { data = await api.get("/api/participation/list"); }
      catch (e) { return linkBox.append(h("div", { className: "text-sm" }, "対応づけを読めません: " + e.message)); }
      if (!data.records.length) return linkBox.append(h("div", { className: "text-sm text-sub" }, "まだ取り込まれていません。"));
      linkBox.append(h("div", { className: "text-sm text-sub", style: { marginBottom: "8px", lineHeight: 1.7 } },
        "同じ大会がアプリの大会一覧にあるときは、選んでください。申込の統計では、その大会に確定申込があれば申込だけを数え、無ければ参加記録を数えます(二重には数えません)。選ばない大会は「(集計表)」の大会として統計に出ます。"));
      data.records.forEach((r) => {
        const sel = h("select", { className: "input", "aria-label": r.name + " の対応先", style: { width: "100%", minWidth: "0" } },
          h("option", { value: "" }, "対応づけない"),
          ...data.tournaments.map((t) => h("option", { value: t.id }, (t.date ? t.date + " " : "") + t.name)));
        sel.value = r.tournament_id || "";
        sel.addEventListener("change", async () => {
          sel.disabled = true;
          try {
            const res = await api.post("/api/participation/link", { ext_id: r.ext_id, tournament_id: sel.value });
            if (res.error) toast(res.error, "err"); else toast(sel.value ? "対応づけを保存しました" : "対応づけを外しました", "ok");
          } catch (e) { toast("保存に失敗: " + e.message, "err"); }
          await refreshLinks();
        });
        linkBox.append(h("div", { style: { padding: "8px 0", borderBottom: "1px solid #e2e0db", minWidth: "0" } },
          h("div", { style: { fontWeight: 700, fontSize: "13px" } }, r.name),
          h("div", { className: "text-sm text-sub", style: { marginBottom: "4px", wordBreak: "break-all" } }, r.date + " / 実人数 " + r.people + "人・延べ " + r.entries + "件 / 固定ID " + r.ext_id),
          sel));
      });
    }

    async function refresh() {
      clear(listBox); clear(statsBox);
      await refreshLinks();
      let seasons;
      try { seasons = (await api.get("/api/participation/seasons")).seasons || []; }
      catch (e) { return listBox.append(h("div", { className: "text-sm" }, "一覧を読めません: " + e.message)); }
      if (!seasons.length) {
        listBox.append(h("div", { className: "text-sm text-sub" }, "まだ取り込まれていません。"));
        return statsBox.append(h("div", { className: "text-sm text-sub" }, "取り込むと、年度の参加状況が出ます。"));
      }
      const sel = h("select", { className: "input", "aria-label": "年度", style: { width: "140px" } },
        ...seasons.map((s) => h("option", { value: s.season }, s.season + "年度")));
      statsBox.append(sel);
      const out = box();
      statsBox.append(out);
      const show = async () => {
        clear(out); clear(listBox);
        const s = await api.get("/api/participation/stats?season=" + encodeURIComponent(sel.value));
        listBox.append(table(["大会", "開催日", "実人数", "延べ", ""], s.tournaments.map((t) => {
          const cell = h("div", {});
          const btn = h("button", { type: "button", className: "btn btn-sm btn-ghost", onClick: () => {
            clear(cell);
            cell.append(h("span", { className: "text-sm" }, "取り消しますか? "),
              h("button", { type: "button", className: "btn btn-sm btn-danger", onClick: async () => {
                try { const r = await api.post("/api/participation/remove", { ext_id: t.ext_id }); toast(r.error || ("取り消しました(" + r.removed + "件)"), r.error ? "err" : "ok"); await refresh(); }
                catch (e) { toast("取り消しに失敗: " + e.message, "err"); }
              } }, "はい"), h("button", { type: "button", className: "btn btn-sm btn-ghost", onClick: () => { clear(cell); cell.append(btn); } }, "戻る"));
          } }, "取り消す");
          cell.append(btn);
          return [t.name, t.date, String(t.people), String(t.entries), cell];
        })));
        out.append(h("div", { style: { fontWeight: 800, margin: "8px 0" } }, "実人数 " + s.total_people + "人 / 延べ " + s.total_entries + "件"),
          h("div", { className: "text-sm text-sub", style: { marginBottom: "6px" } }, "実人数は漢字の氏名が同じ記載を1人と数えます。延べは人×種目。団体戦は名簿に書かれた全員です(実際の出場は分かりません)。"),
          h("div", { style: { fontWeight: 700 } }, "区分"), table(["区分", "実人数", "延べ", "うち推定"], s.by_category.map((c) => [c.label, String(c.people), String(c.entries), String(c.inferred)])),
          h("div", { style: { fontWeight: 700 } }, "性別"), table(["性別", "実人数", "延べ", "うち推定"], s.by_gender.map((c) => [c.label, String(c.people), String(c.entries), String(c.inferred)])),
          h("div", { style: { fontWeight: 700 } }, "参加した大会の数"), table(["大会数", "人数"], s.participation_count.map((c) => [String(c.n), String(c.people)])),
          h("details", {}, h("summary", {}, "所属ごと(" + s.by_team.length + ")"), table(["所属", "実人数", "延べ", "大会数"], s.by_team.map((t) => [t.team, String(t.people), String(t.entries), String(t.tournaments)]))),
          h("details", {}, h("summary", {}, "種目ごと(" + s.by_event.length + ")"), table(["大会", "種目", "実人数", "延べ"], s.by_event.map((e) => [e.tournament, e.event, String(e.people), String(e.entries)]))));
      };
      sel.addEventListener("change", show);
      await show();
    }
    await refresh();
  }

  window.ParticipationUI = { open };
})();
