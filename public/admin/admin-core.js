const { esc, fmtDate, fmtDateShort, clear, parsePaste, downloadCSV, downloadJSON, EV_TYPES, ROUNDS, CATS } = TT;

// ─── 互換シム: 古い common.js がキャッシュされていても呼出/結果入力が動くように ───
// (opSend 未定義だと進行管理の確定ボタンが無反応になる事故を防止)
if (typeof api.opSend !== "function") {
  api.opSend = async function (method, url, data) {
    const m = String(method || "POST").toUpperCase();
    if (m === "PUT") return api.put(url, data);
    if (m === "DELETE") return api.del(url);
    return api.post(url, data);
  };
}
if (typeof api.pendingCount !== "function") api.pendingCount = () => 0;
if (typeof api.hasPending !== "function") api.hasPending = () => false;
if (typeof api.onPending !== "function") api.onPending = () => {};

// ─── 全エラーを画面に出す (無言の失敗を防ぐ・現場での切り分け用) ───
// 実JSエラーのみ (画像等のリソース読込失敗は e.error 無し → 無視)
window.addEventListener("error", (e) => {
  if (!e || !e.error) return;
  // 生のエラー文は利用者に意味が通じないので画面には出さない。詳細は開発者ツールのコンソールへ
  try { console.error(e.error); toast("問題が起きました。画面を再読み込みしてください。", "err"); } catch (_) {}
});
window.addEventListener("unhandledrejection", (e) => {
  try {
    console.error(e && e.reason);
    toast("問題が起きました。画面を再読み込みしてください。", "err");
  } catch (_) {}
});

Object.assign(A, {
 async startAuthenticated(session) {
 document.documentElement.classList.remove("auth-pending");
 A.renderWho(session);
 document.getElementById("playerReportCsv")?.addEventListener("click", () => A.fromList("exportReportCSV", true));
 if (initialOperatorInvite) A.openLogin(initialOperatorInvite);
 else window.LoginSecurity?.prompt(session);

 document.querySelectorAll(".tab").forEach(t => {
 t.addEventListener("click", () => {
   if (A.entryOnly && location.hash !== "#" + t.dataset.tab) location.hash = t.dataset.tab;
   else A.showTab(t.dataset.tab);
 });
 });
 const refreshHistory = () => {
   const playerId = document.getElementById("matchRecList")?.dataset.playerId;
   if (playerId) A._loadMatchRecords(playerId);
   document.getElementById("playerLedger")?.firstElementChild?.dispatchEvent(new Event("ktta-history-changed"));
 };
 window.addEventListener("focus", refreshHistory);
 if (typeof BroadcastChannel === "function") {
   const changes = new BroadcastChannel("ktta-player-history");
   changes.addEventListener("message", refreshHistory);
   window.addEventListener("pagehide", e => { if (!e.persisted) changes.close(); });
 }

 // ハッシュ履歴ルーティング (戻るで直前のページへ)
 window.addEventListener("hashchange", () => {
   const token = takeOperatorInvite();
   if (token) {
     document.querySelector(".modal-bg")?.remove();
     A.openLogin(token);
   } else A.handleHash();
 });

 // 開いた画面の取得を先に始めてから通知を読む。
 const route = A.handleHash();
 if (!A.spectatorOnly) A.startBell();
 await route;
 },

 // 外部埋込・共有用の本番 origin (HTTPS 必須)
 // 優先順位: 1) 手動設定 localStorage  2) location.origin (https のみ)  3) 空 (要設定)
 publicOrigin() {
   const manual = (localStorage.getItem("ktta_public_origin") || "").trim();
   if (manual) {
     return manual.replace(/\/+$/, "").replace(/^http:\/\//, "https://");
   }
   const o = location.origin;
   if (o.startsWith("https://")) return o;
   // localhost / http の場合は警告用に http:// のまま返す (埋込コード生成時に警告表示)
   return o;
 },


 // 公開 URL 設定ダイアログ
 openPublicOriginConfig() {
   const current = localStorage.getItem("ktta_public_origin") || "";
   const body = h("div", {},
     h("div", { className: "text-sm mb-3",
       style: { padding: "10px 14px", background: "#fef3c7",
         borderLeft: "3px solid #d97706", borderRadius: "0 4px 4px 0" } },
       "申込フォームのURLやメールのリンクに使う、本番の公開アドレス (HTTPS) です。" +
       "本サーバーをデプロイしている公開 URL を入力してください。"),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "本番公開URL"),
       h("input", { className: "input", id: "ktPubUrl",
         placeholder: "例: https://kushiro-ttc.example.com",
         value: current }),
       h("div", { className: "text-xs text-sub mt-1" },
         "末尾スラッシュ不要。https:// 必須。"),
     ),
     h("div", { className: "text-xs", style: { padding: "8px", background: "var(--ink-100)", borderRadius: "4px", fontFamily: "monospace" } },
       "現在の検出値: ", h("code", {}, location.origin)),
   );
   const foot = h("div", { className: "flex gap-2" },
     h("button", { className: "btn", onClick: () => {
       let v = document.getElementById("ktPubUrl").value.trim().replace(/\/+$/, "");
       if (v && !/^https?:\/\//.test(v)) v = "https://" + v;
       if (v && !v.startsWith("https://")) {
         return toast("https:// で始まる URL を入力してください", "err");
       }
       localStorage.setItem("ktta_public_origin", v);
       toast(v ? "公開URLを設定しました" : "公開URL設定をクリアしました", "ok");
       document.querySelector(".modal-bg")?.remove();
     } }, "保存"),
     h("button", { className: "btn btn-ghost", onClick: () => {
       localStorage.removeItem("ktta_public_origin");
       toast("公開URL設定をクリア (自動検出に戻ります)", "ok");
       document.querySelector(".modal-bg")?.remove();
     } }, "クリア"),
   );
   openModal("本番公開URL 設定", body, foot);
 },

 // ── 通知の鈴 ──
 // 前に見た時刻より後の申込・申込者による変更の数と、直るまで出す要対応・承認待ちの役員登録を数字で出す。
 // 一覧は既読を含む最新5件を常に出し(未読が多ければ全部)、未読には「新着」を付ける。
 // 「前に見た時刻」はこの端末に保存し(端末ごと)、鈴を開くと既読になる。時刻はサーバーの時計で比べる。
 notif: { since: "", data: null, timer: null },
 bellCount() {
   const d = A.notif.data;
   if (!d) return 0;
   return (d.items || []).length + (d.pending_accounts || 0) + ((d.alerts || {}).mail_failed || 0) + ((d.alerts || {}).sheet_failed || 0);
 },
 paintBells() {
   const n = A.bellCount();
   document.querySelectorAll(".admin-bell__badge").forEach(b => { b.textContent = n > 99 ? "99+" : String(n); b.hidden = n === 0; });
   document.querySelectorAll(".admin-bell").forEach(b => b.setAttribute("aria-label", n ? "通知 " + n + "件" : "通知"));
 },
 buildBell() {
   const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
   svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true");
   svg.innerHTML = '<path d="M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7"/><path d="M10 20a2 2 0 0 0 4 0"/>';
   const b = h("button", { type: "button", className: "admin-bell", title: "通知", "aria-label": "通知", onClick: () => A.openNotifications() },
     svg, h("span", { className: "admin-bell__badge", hidden: "" }, "0"));
   queueMicrotask(() => A.paintBells());
   return b;
 },
 async refreshBell() {
   try {
     const q = A.notif.since ? "?since=" + encodeURIComponent(A.notif.since) : "";
     const d = await api.get("/api/admin/notifications" + q);
     if (!d || d.error || !d.now) return;
     if (!A.notif.since) {   // この端末で初めて: 今から数え始める(過去の分で数字を膨らませない)
       A.notif.since = d.now;
       try { localStorage.setItem("ktta.notif.since", d.now); } catch (_) {}
     }
     A.notif.data = d;
     A.paintBells();
   } catch (_) {}
 },
 startBell() {
   const slot = document.getElementById("adminBell");
   if (slot) { slot.replaceChildren(A.buildBell()); slot.hidden = false; }
   try { A.notif.since = localStorage.getItem("ktta.notif.since") || ""; } catch (_) {}
   A.refreshBell();
   clearInterval(A.notif.timer);
   A.notif.timer = setInterval(() => { if (!document.hidden) A.refreshBell(); }, 60000);
   document.addEventListener("visibilitychange", () => { if (!document.hidden) A.refreshBell(); });
 },
 async openNotifications() {
   await A.refreshBell();
   const d = A.notif.data;
   const body = h("div", {});
   const sec = (title) => h("h3", { className: "text-sm", style: { margin: "14px 0 6px" } }, title);
   if (!d) { body.append(h("p", { className: "text-sm" }, "通知を読み込めませんでした。")); }
   else {
     const alerts = [];
     if (d.pending_accounts) alerts.push(h("li", {}, `役員の登録申請が ${d.pending_accounts} 件、承認待ちです。 `,
       h("button", { className: "btn btn-sm", onClick: () => { document.querySelector(".modal-bg")?.remove(); A.fromList("openOperatorAccounts"); } }, "運営アカウントを開く")));
     if ((d.alerts || {}).mail_failed) alerts.push(h("li", {}, `メールを送れていない申込が ${d.alerts.mail_failed} 件あります（受付台帳の申込から、メールを再送できます）。`));
     if ((d.alerts || {}).sheet_failed) alerts.push(h("li", {}, `スプレッドシートの控えが未送信のものが ${d.alerts.sheet_failed} 件あります（申込の一覧の上から再送できます）。`));
     if (alerts.length) body.append(sec("対応が必要なもの"), h("ul", { style: { margin: 0, paddingLeft: "18px", lineHeight: 1.9 } }, ...alerts));
     const list = d.recent || [];
     if (alerts.length && list.length) body.append(sec("お知らせ"));
     if (!list.length) body.append(h("p", { className: "text-sm text-sub" }, "お知らせはまだありません。"));
     else body.append(h("ul", { className: "admin-notices", style: { listStyle: "none", margin: 0, padding: 0 } }, ...list.map(it => h("li", { style: { padding: "8px 0", borderBottom: "1px solid var(--border)" } },
       h("div", { className: "text-xs text-sub", style: { display: "flex", alignItems: "center", gap: "8px" } },
         it.unread ? h("span", { className: "admin-notices__new" }, "新着") : null,
         String(it.at || "").slice(5, 16).replace("-", "/")),
       h("div", { style: { fontWeight: it.unread ? 700 : 500 } }, it.title),
       h("div", { className: "text-sm", style: { overflowWrap: "anywhere" } }, it.detail),
       it.tournament_id ? h("button", { className: "btn btn-sm btn-ghost", style: { minHeight: "40px", marginTop: "4px" }, onClick: () => {
         document.querySelector(".modal-bg")?.remove();
         if (A.entryOnly) location.hash = "#desk/" + it.tournament_id; else A.openTournament(it.tournament_id);
       } }, "その大会を開く") : null))));
     // 開いたら既読にする(要対応と承認待ちは、直るまで数字に残る)
     A.notif.since = d.now;
     try { localStorage.setItem("ktta.notif.since", d.now); } catch (_) {}
     A.notif.data = { ...d, items: [], recent: list.map(it => ({ ...it, unread: false })) };
     A.paintBells();
   }
   openModal("通知", body, null, { trapFocus: true });
 },
 // モード切替の2つのボタン。ヘッダーと、申込の受付画面(受付台帳)の上部の両方に置く(受付画面ではヘッダーが隠れるため)
 buildModeSwitch() {
   const box = h("span", { className: "admin-mode", role: "group", "aria-label": "運営アプリのモード" });
   // 観戦専用サーバーには切替先がない。通常の運営担当者は申込集計にも戻れる。
   if (A.spectatorOnly || !A.session) { box.hidden = true; return box; }
   const mk = (mode, label, beta) => {
     const on = (A.entryOnly ? "entry" : "full") === mode;
     const b = h("button", { type: "button", "aria-pressed": on ? "true" : "false",
       title: A.appModeLocked ? "サーバーの設定で固定されているため、切り替えられません" : (on ? "いまのモードです" : label + "モード" + (beta ? "（" + beta + "）" : "") + "に切り替えます"),
       disabled: (A.appModeLocked && !on) ? "" : null,
       onClick: async () => {
         if (on || A.appModeLocked) return;
         const msg = mode === "entry"
           ? "申込集計モードに切り替えます。組合せ・試合・観戦などの画面を閉じ、申込の受付と集計だけにします。データは消えません。公開画面にもすぐ反映されます。"
           : "大会運営モード（ベータ版）に切り替えます。組合せ・試合・観戦などの全機能が使えるようになります。公開画面にもすぐ反映されます。";
         if (!window.confirm(msg + "\nよろしいですか？")) return;
         const r = await api.put("/api/app-mode", { mode });
         if (r && r.error) return toast(r.error, "err");
         location.href = "/admin";   // 開いている画面ごと新しいモードで組み直す
       } }, label, beta ? h("small", { className: "admin-mode__beta" }, beta) : null);
     return b;
   };
   box.append(mk("entry", "申込集計"), mk("full", "大会運営", "ベータ版"));
   return box;
 },
 renderModeSwitch() {
   const box = document.getElementById("adminMode");
   if (!box) return;
   const sw = A.buildModeSwitch();
   box.replaceChildren(...sw.childNodes);
   box.hidden = !!sw.hidden;
 },
 renderWho(session) {
   const box = document.getElementById("adminWho");
   const out = document.getElementById("adminLogout");
   if (!box || !session || !session.authenticated) return;
   document.documentElement.dataset.operatorRole = session.principal_type === "owner" ? "owner" : "general";
   const role = session.principal_type === "owner" ? "オーナー" : "一般";
   const name = session.label || (session.kind === "account" ? "運営アカウント" : "管理キー");
   box.textContent = "";
   const parts = [h("span", { className: "admin-who__name", title: name }, name), h("span", { className: "admin-who__role" }, role)];
   // 管理キーで入った画面は、期限切れのあとも管理キーの入口を出す
   A.keyEntry = session.kind !== "account";
   if (session.kind === "account" && window.LoginSecurity) {
     box.append(h("button", { type: "button", className: "admin-who__btn", title: "ログインの設定", "aria-label": "ログインの設定（" + name + "）",
       onClick: () => window.LoginSecurity.openSettings() }, ...parts, h("span", { className: "admin-who__cfg" }, "設定")));
   } else box.append(...parts);
   box.hidden = false;
   out.hidden = false;
   A.session = { kind: session.kind, label: name, role, owner: session.principal_type === "owner" };
   A.renderModeSwitch();   // 権限が分かったので、切替の表示を作り直す
   if (window.EntryDesk && window.EntryDesk.refresh) { try { window.EntryDesk.refresh(); } catch (_) {} }
 },
 // メールのアカウントでも管理キーでも、同じ DELETE でセッションを閉じる
 async logout() {
   try {
     const r = await fetch("/api/auth/session", { method: "DELETE", credentials: "same-origin" });
     if (r.ok || r.status === 401) { location.replace(location.pathname); return; }
   } catch {}
   toast("ログアウトできませんでした。通信状況を確認してください。", "err");
 },

 // URLハッシュから画面を復元 (ブラウザ戻る/進む対応)
 async handleHash() {
 const code=A.paperCode?.();
 if (code) {
   if (code==="test" || A.entryOnly || !TT.matchPaper) return location.reload();
   A.pageRequest=(A.pageRequest||0)+1;
   window.EntryStatistics?.stop();
   document.getElementById("pageLoadRetry")?.remove();
   window.EntryDesk?.route("#operations");
   return TT.matchPaper.read(code, true);
 }
 if (A.spectatorOnly) return A.showTab("operations", true, /^#operations\/([\w-]+)$/.exec(location.hash)?.[1]);
 const target = location.hash;
 const request = A.pageRequest = (A.pageRequest || 0) + 1;
 // 次の画面の取得中に、遅れて届いた統計が遷移先のURLを書き戻すのを防ぐ。
 window.EntryStatistics?.stop();
 document.getElementById("pageLoadRetry")?.remove();
 if (A.loadPage) {
   try { await A.loadPage(target); }
   catch (_) {
     if (request !== A.pageRequest || target !== location.hash) return;
     const retry = h("button", { id: "pageLoadRetry", className: "btn", type: "button",
       onClick: () => A.handleHash() }, "通信エラー　もう一度読み込む");
     document.body.prepend(retry);
     retry.focus();
     return;
   }
   if (request !== A.pageRequest || target !== location.hash) return;
 }
 // 申込集計モードは受付台帳(entry-desk.js)が画面を持つ。既存のタブへ移るときだけ下へ進む
 if (window.EntryDesk && window.EntryDesk.route(location.hash)) {
   if (A.activeTab === "operations") O.stop();
   A.activeTab = null;
   return;
 }
 const hash = location.hash.slice(1);
 if (!hash) { A.showTab("tournaments", true); return; }
 const [type, id, historyTournamentId] = hash.split("/");
 if (type === "teams") {
   A.setPlayerMode("teams");
   return A.showTab("players", true);
 } else if (type === "operations") {
   let tournamentId = id;
   try { if (id) tournamentId = decodeURIComponent(id); } catch (_) {}
   return A.showTab("operations", true, tournamentId);
 } else if (type === "t" && id) {
   // 一覧を経由しないハッシュでも大会の存在を確認する。
   await A.loadList("tournaments");
   if (location.hash.slice(1) !== hash) return;
   if (A.state.tournaments.some(x => x.id === id)) {
     A.openTournament(id, true);
   } else {
     A.showTab("tournaments", true);
   }
 } else {
   if (type === "players" && A.playerMode === "teams") A.setPlayerMode("ledger");
   const tab = A.showTab(["tournaments","entries","players","operations","entrants","bracket-mgmt","import","coaches"].includes(type) ? type : "tournaments", true);
   if (type==="players" && window.EntryDesk?.fromDesk?.()) {
     await tab;
     const source=window.EntryDesk.fromDesk();
     if (source && location.hash===target) await A.ledger?.select(source.player);
   }
   if (type === "players" && id) {
     await Promise.all([tab, historyTournamentId ? A.loadList("tournaments") : null]);
     if (location.hash.slice(1) !== hash) return;
     const player = A.state.players.find(p => p.id === id);
     const tournament = A.state.tournaments.find(t => encodeURIComponent(t.id) === historyTournamentId);
     if (player) A.editPlayer(player, tournament?.name);
   }
 }
 },

 // 大会一覧から直接開く操作だけ、押されたときに本体を用意する。
 async fromList(name, ...args) {
   if (A.loadingAction) return;
   const page = location.hash;
   A.loadingAction = true;
   try {
     if (A.entryOnly || !A[name]) await A.loadPage("#desk");
   } catch (_) {
     toast("読み込めませんでした。もう一度押してください。", "err");
     return;
   } finally { A.loadingAction = false; }
   if (page === location.hash) return A[name](...args);
 },
});
