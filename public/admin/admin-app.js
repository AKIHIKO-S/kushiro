// admin-core.js が用意した管理画面に大会設定・受付・選手DBを追加する。
// 大会当日の呼出・結果入力は後半の O、出場名簿は EnT、組合せ表の枠編集は TMgmt が受け持つ。
Object.assign(A, {
 openOperations(id) {
   history.pushState(null, "", "#operations/" + encodeURIComponent(id));
   return A.handleHash();
 },

 showTab(name, skipHash, operationTournamentId) {
 if (A.spectatorOnly) name = "operations";
 // 申込集計モードで閉じた画面へURL直打ち・履歴で来たら、エラーにせず申込一覧へ案内する
 if (A.entryOnly && ["entrants", "bracket-mgmt", "coaches"].includes(name)) {
   toast("この画面は申込集計モードの間はお休みです。申込一覧を表示しました", "ok");
   name = "entries"; skipHash = false;
 }
 // 大会運営モード(ベータ版)で閉じた画面へ来たら、大会の一覧へ案内する
 if (!A.entryOnly && ["tournaments", "entries", "entrants", "bracket-mgmt", "import"].includes(name)) { location.hash = "#list"; return; }
 A.activeTab = name;
 // 進行管理タブから離れる時はポーリング停止＋SSEも閉じる
 // (#190 ポーリング残り / SSEを閉じないと裏で ops 受信→hiddenな #opMain へ再描画し続ける #264)
 // 復帰時は O.init()→selectTournament() がSSE/ポーリングを張り直すため安全。
 if (name !== "operations" && typeof O !== "undefined") O.stop();
 document.querySelectorAll(".tab").forEach(t =>
 t.classList.toggle("active", t.dataset.tab === name));
 // 案A: オーバーフロー(設定・連携)内のタブがactiveのとき summary もactive表示にし、選択でポップオーバーを閉じる
 const NAV_OVERFLOW = ["bracket-mgmt", "import", "coaches"];
 document.getElementById("navMoreSummary")?.classList.toggle("active", NAV_OVERFLOW.includes(name));
 document.getElementById("navMore")?.removeAttribute("open");
 document.querySelectorAll(".tab-panel").forEach(p => p.classList.add("hidden"));
 document.getElementById("tab-" + name)?.classList.remove("hidden");
 // 進行管理(LIVE)はPC画面いっぱいに広げる (#222 レスポンシブ幅)
 document.body.classList.toggle("ops-wide", name === "operations");
 // タブ切替もブラウザ履歴に積む
 if (!skipHash && location.hash.slice(1) !== name) location.hash = name;
 if (name === "tournaments") return A.loadList("tournaments").then(() => {
   if (A.activeTab === name) A.renderTournaments();
 });
 else if (name === "entries") A.initEntriesPage();
 else if (name === "players") return A.showPlayers();
 else if (name === "operations") {
   if (!A.spectatorOnly && !A.entryOnly && !A.state.pushPlayers) A.loadPushPlayers();
   return O.init(operationTournamentId);
 }
 else if (name === "entrants") EnT.init();
 else if (name === "coaches") A.renderCoaches();
 else if (name === "bracket-mgmt") TMgmt.init();
 else if (name === "import") A.loadRegisteredTeams();
 },

 // 直前のページに戻る (履歴がなければ大会一覧へ)
 goBack() {
 if (history.length > 1) history.back();
 else A.showTab("tournaments");
 },

 loadedLists: new Set(),
 listRequests: new Map(),
 async loadList(name, refresh = false) {
   const pending = A.listRequests.get(name);
   if (pending && !refresh) return pending;
   if (!refresh && A.loadedLists.has(name)) return true;
   const request = Promise.resolve(pending).then(async () => {
     try {
       const rows = await api.get("/api/" + name);
       if (!Array.isArray(rows)) return false;
       A.state[name] = rows;
       A.loadedLists.add(name);
       return true;
     } catch (_) {
       return false;
     }
   }).finally(() => {
     if (A.listRequests.get(name) === request) A.listRequests.delete(name);
   });
   A.listRequests.set(name, request);
   return request;
 },
 async showPlayers() {
   const firstLoad = !A.loadedLists.has("players");
   // 台帳が既定。非表示の従来一覧に再読込ボタンを入れると直接リンクから復帰できない。
   const list = document.getElementById(A.playerMode === "legacy" ? "playerList" : A.playerMode === "teams" ? "teamLedger" : "playerLedger");
   if (firstLoad) list.replaceChildren(h("div", { className: "empty-state", role: "status" }, "選手を読み込んでいます…"));
   const loaded = await A.loadList("players");
   if (A.activeTab !== "players") return;
   if (loaded) {
     A.renderPlayers();
     if (firstLoad && !A.entryOnly && !A.state.pushPlayers) A.loadPushPlayers();
   } else {
     list.replaceChildren(h("div", { className: "empty-state", role: "alert" },
       "選手を読み込めませんでした。",
       h("button", { className: "btn btn-sm", type: "button", onClick: () => A.handleHash() }, "もう一度読み込む")));
   }
 },
 async reload() {
   const refreshPlayers = A.activeTab === "players" || A.loadedLists.has("players") || A.listRequests.has("players");
   await Promise.all([A.loadList("tournaments", true), refreshPlayers ? A.loadList("players", true) : null]);
   if (A.activeTab === "tournaments") A.renderTournaments();
   if (A.activeTab === "players") {
     await A.showPlayers();
     if (!A.entryOnly) A.loadPushPlayers();
   }
   if (A.entryOnly && window.EntryDesk) window.EntryDesk.refresh();
 },
 // マイ番号(プッシュ)を登録済みの選手ID集合を取得 (#288)。バッジ表示に使用。
 loadPushPlayers() {
   if (!A.pushPlayersRequest) {
     A.pushPlayersRequest = (async () => {
       try {
         const data = await api.get("/api/admin/push/players");
         if (!Array.isArray(data?.players)) return;
         A.state.pushPlayers = new Map(data.players.map(p => [p.id, p.devices || 1]));
         if (A.activeTab === "players") A.renderPlayers();
       } catch (_) { /* 接続が戻ったときに再取得できるようにする。 */ }
     })().finally(() => { A.pushPlayersRequest = null; });
   }
   return A.pushPlayersRequest;
 },
 // プッシュ通知 / マイ選手 管理 (#7/#10): 登録者の把握・個別/一括送信・強制削除。
 async openPushManager() {
 const listWrap = h("div", {});
 const bcTitle = h("input", { className: "input", value: "釧路卓球協会", placeholder: "件名" });
 const bcBody = h("textarea", { className: "input", rows: 2, placeholder: "本文（プッシュ登録した全選手へ）" });
 const bcBtn = h("button", { className: "btn btn-sm btn-ok", onClick: async () => {
   const b = (bcBody.value || "").trim();
   if (!b) return toast("本文を入力してください", "err");
   if (!confirm("プッシュ登録している全選手の端末へ一括送信します。よろしいですか？")) return;
   bcBtn.disabled = true; bcBtn.textContent = "送信中…";
   let r; try { r = await api.post("/api/admin/push/broadcast", { title: bcTitle.value, body: b }); }
   catch (e) { bcBtn.disabled = false; bcBtn.textContent = "全員へ一括送信"; return toast("通信エラー", "err"); }
   bcBtn.disabled = false; bcBtn.textContent = "全員へ一括送信";
   if (r && r.error) return toast(r.error, "err");
   toast(`一括送信（対象${r.players || 0}人 / 成功${r.devices || 0}台${r.failed ? " / 失敗" + r.failed + "人" : ""}）`, r.failed ? "err" : "ok");
 } }, "全員へ一括送信");
 const load = async () => {
   listWrap.innerHTML = "読み込み中…";
   let data; try { data = await api.get("/api/admin/push/players"); } catch (e) { listWrap.textContent = "取得に失敗しました"; return; }
   const players = (data && data.players) || [];
   listWrap.innerHTML = "";
   listWrap.appendChild(h("div", { className: "text-sm text-sub", style: { marginBottom: "8px" } }, `登録: ${players.length} 名`));
   if (!players.length) { listWrap.appendChild(h("div", { className: "empty-state", style: { padding: "14px" } }, "プッシュ通知（マイ選手）の登録者はまだいません。")); return; }
   players.forEach(p => listWrap.appendChild(h("div", { style: { display: "flex", gap: "8px", alignItems: "center", padding: "6px 0", borderBottom: "1px solid var(--border)" } },
     h("div", { style: { flex: 1, minWidth: 0 } },
       h("div", { className: "font-bold" }, p.name + (p.team ? " (" + p.team + ")" : "")),
       h("div", { className: "text-xs text-sub" }, (p.furigana ? p.furigana + " ・ " : "") + p.devices + "台")),
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => A._issuePlayerAccessCode(p) }, "本人コード"),
     h("button", { className: "btn btn-sm", onClick: () => A._pushSendOne(p) }, "通知"),
     h("button", { className: "btn btn-sm btn-ghost", style: { color: "#b91c1c" }, onClick: async () => {
       if (!confirm(p.name + " のプッシュ登録（全" + p.devices + "台）を解除します。よろしいですか？")) return;
       let r; try { r = await api.del("/api/admin/push/players/" + p.id); } catch (e) { return toast("通信エラー", "err"); }
       toast("解除しました（" + (r.removed || 0) + "台）", "ok"); load(); A.loadPushPlayers();
     } }, "強制削除"))));
 };
 const body = h("div", {},
   h("div", { className: "card", style: { marginBottom: "12px", padding: "12px" } },
     h("div", { className: "font-bold", style: { marginBottom: "6px" } }, "全員へ一括送信"),
     bcTitle, h("div", { style: { height: "6px" } }), bcBody, h("div", { style: { height: "6px" } }), bcBtn),
   h("div", { className: "font-bold", style: { marginBottom: "6px" } }, "登録者一覧（個別に通知・解除）"),
   listWrap);
 openModal("プッシュ通知 / マイ選手 管理", body, null);
 load();
 },
 // 本人確認コードは発行時だけ表示する。DBにはハッシュだけを保存し、監査ログにも残さない。
 async _issuePlayerAccessCode(p) {
   if (!confirm(p.name + " の本人確認コードを再発行しますか？\n既存コードは直ちに無効になります。")) return;
   let r;
   try { r = await api.post("/api/players/" + encodeURIComponent(p.id) + "/access-code", {}); }
   catch (_) { return toast("本人確認コードの発行に失敗しました。", "err"); }
   if (r?.error || !r?.code) return toast(r?.error || "本人確認コードの発行に失敗しました。", "err");
   const body = h("div", {},
     h("div", { className: "text-sm text-sub", style: { marginBottom: "10px" } },
       "選手本人へ安全な方法で渡してください。この画面を閉じるとコードは再表示できません。"),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "選手番号"),
       h("input", { className: "input", readOnly: true, value: p.id })),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "本人確認コード"),
       h("input", { className: "input", readOnly: true, value: r.code })),
     h("div", { className: "text-xs text-sub" }, "有効期限: " + (r.expires_at || "未設定")));
   openModal("本人確認コードを発行", body, null);
 },
 _pushSendOne(p) {
 const tIn = h("input", { className: "input", value: "釧路卓球協会", placeholder: "件名" });
 const bIn = h("textarea", { className: "input", rows: 3, placeholder: "本文" });
 const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
   h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "キャンセル"),
   h("button", { className: "btn btn-ok", onClick: async () => {
     const b = (bIn.value || "").trim(); if (!b) return toast("本文を入力してください", "err");
     let r; try { r = await api.post("/api/admin/push/players/" + p.id + "/send", { title: tIn.value, body: b }); }
     catch (e) { return toast("通信エラー", "err"); }
     if (r && r.error) return toast(r.error, "err");
     toast(p.name + " へ送信しました（" + (r.devices || 0) + "台）", "ok"); bg.remove();
   } }, "送信"));
 const bg = openModal(p.name + " へ通知", h("div", {},
   h("div", { className: "text-sm text-sub mb-2" }, p.name + (p.team ? " (" + p.team + ")" : "") + " の登録端末（" + p.devices + "台）へ送信します。"),
   tIn, h("div", { style: { height: "6px" } }), bIn), foot);
 },

 async openSettings() {
 if (!api.adminKey) return A.openLogin();
 // 管理設定(公開URL・ロゴ・印鑑・メール・システム管理)はオーナーだけ。オーナー権限の確認が済んでいなければ、ここで確認する
 if (!(await A.ensureOwner())) return;
 await Promise.all([A.loadList("tournaments"), A.loadList("players")]);
 // ─── 本番運用準備チェック ───
 const checks = A.runReadinessChecks();
 const checkSection = h("div", { className: "card",
 style: { padding: "14px", marginBottom: "16px",
 background: checks.allOk ? "#f0fdf4" : "#fffbeb",
 border: "1px solid " + (checks.allOk ? "#15803d" : "#d97706") } });
 checkSection.appendChild(h("div", { className: "card-title",
 style: { color: checks.allOk ? "#14532d" : "#78350f", marginBottom: "10px" } },
 checks.allOk ? "本番運用 準備完了" : "本番運用 セットアップ チェック"));
 checks.items.forEach(c => {
 const icon = c.ok ? "OK" : "△";
 checkSection.appendChild(h("div", {
 style: { display: "flex", alignItems: "flex-start", gap: "10px",
 padding: "6px 0", borderBottom: "1px dashed #e7e5e4" } },
 h("div", { style: { width: "22px", textAlign: "center",
 color: c.ok ? "#15803d" : "#d97706",
 fontWeight: 700, fontSize: "16px" } }, icon),
 h("div", { style: { flex: 1 } },
 h("div", { className: "font-bold", style: { fontSize: "13px" } }, c.label),
 c.detail ? h("div", { className: "text-xs text-sub" }, c.detail) : null),
 ));
 });

 const body = h("div", {},
 checkSection,
 h("div", { className: "card", style: { padding: "14px", marginBottom: "14px" } },
 h("div", { className: "card-title", style: { marginBottom: "10px" } }, "本番公開URL"),
 h("div", { className: "text-sm mb-2",
 style: { background: "var(--ink-100)", padding: "6px 10px", borderRadius: "4px",
 fontFamily: "monospace", fontSize: "12px", wordBreak: "break-all" } },
 A.publicOrigin() || "(未設定)"),
 h("button", { className: "btn btn-sm",
 onClick: () => { document.querySelector(".modal-bg")?.remove();
   A.openPublicOriginConfig(); } },
 "公開URLを設定"),
 ),
 A.entryOnly ? null : h("div", { className: "card", style: { padding: "14px", marginBottom: "14px" } },
 h("div", { className: "card-title", style: { marginBottom: "10px" } }, "電子印鑑 (領収書用)"),
 h("img", { id: "sealPreview", src: "/shared/assets/seal.png",
 style: { maxHeight: "80px", display: "block", marginBottom: "8px",
 background: "#f8f8f8", padding: "4px", border: "1px solid var(--border)" },
 onError: function() { this.style.display = "none"; }
 }),
 h("input", { type: "file", id: "sealFile", accept: "image/*", className: "input" }),
 h("button", { className: "btn btn-sm mt-2", onClick: async () => {
 const f = document.getElementById("sealFile").files[0];
 if (!f) return toast("ファイルを選択してください", "err");
 const fd = new FormData();
 fd.append("seal", f);
 const resp = await fetch("/api/settings/seal", {
 method: "POST",
 credentials: "same-origin",
 body: fd,
 });
 const r = await resp.json();
 if (r.error) return toast("失敗: " + r.error, "err");
 toast("印鑑画像を保存しました", "ok");
 document.getElementById("sealPreview").src = r.path + "?t=" + Date.now();
 document.getElementById("sealPreview").style.display = "block";
 } }, "印鑑をアップロード"),
 h("div", { className: "text-xs text-sub mt-2" },
 "領収書出力時に右下に押印画像として印字されます。背景透過 PNG を推奨。"),
 ),
 A.entryOnly ? null : h("div", { className: "card", style: { padding: "14px", marginBottom: "14px" } },
 h("div", { className: "card-title", style: { marginBottom: "10px" } }, "協会ロゴ (領収書ヘッダ用)"),
 h("img", { id: "logoPreview", src: "/shared/assets/icon-192.png",
 style: { maxHeight: "80px", display: "block", marginBottom: "8px",
 background: "#f8f8f8", padding: "4px", border: "1px solid var(--border)" },
 onError: function() { this.style.display = "none"; }
 }),
 h("input", { type: "file", id: "logoFile", accept: "image/*", className: "input" }),
 h("button", { className: "btn btn-sm mt-2", onClick: async () => {
 const f = document.getElementById("logoFile").files[0];
 if (!f) return toast("ファイルを選択してください", "err");
 const fd = new FormData();
 fd.append("logo", f);
 const resp = await fetch("/api/settings/logo", {
 method: "POST",
 credentials: "same-origin",
 body: fd,
 });
 const r = await resp.json();
 if (r.error) return toast("失敗: " + r.error, "err");
 toast("協会ロゴを保存しました", "ok");
 document.getElementById("logoPreview").src = r.path + "?t=" + Date.now();
 document.getElementById("logoPreview").style.display = "block";
 } }, "ロゴをアップロード"),
 h("div", { className: "text-xs text-sub mt-2" },
 "領収書の左上に印字されます。未設定なら既定のタンチョウロゴが入ります。背景透過 PNG を推奨。"),
 ),
 // ── メール送信 (申込控え) ──
 h("div", { className: "card", style: { padding: "14px", marginBottom: "14px" } },
 h("div", { className: "card-title", style: { marginBottom: "10px" } }, "メール送信 (申込控え)"),
 h("div", { id: "mailStatus", style: { fontSize: "12px", fontFamily: "monospace",
 padding: "8px 10px", background: "var(--ink-100)", borderRadius: "4px",
 marginBottom: "10px", lineHeight: "1.7" } }, "状態を取得中..."),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "テスト送信先メールアドレス"),
 h("input", { className: "input", id: "mailTestTo", type: "email",
 placeholder: "your-email@example.com", value: "" }),
 ),
 h("button", { className: "btn btn-sm mt-2",
 onClick: async () => {
   const to = document.getElementById("mailTestTo").value.trim();
   if (!to) return toast("送信先を入力してください", "err");
   try {
     const r = await api.post("/api/mail/test", { to });
     if (r.error) return toast("失敗: " + r.error, "err");
     toast("テストメールを送信しました: " + r.to, "ok");
   } catch (e) { toast("失敗: " + e.message, "err"); }
 } }, "テスト送信"),
 h("div", { className: "text-xs text-sub mt-2", style: { lineHeight: "1.6" } },
 "メール送信の設定はサーバー側で行います（設定は担当者にお問い合わせください）。", h("br"),
 "Gmailを使う場合はアプリ用パスワードが必要です (2段階認証をオンにして ",
 h("a", { href: "https://myaccount.google.com/apppasswords", target: "_blank",
 style: { color: "#b91c1c" } }, "アプリ用パスワードを取得"), ")。"),
 ),
 // メール状態取得
 (() => {
   setTimeout(async () => {
     try {
       const s = await api.get("/api/mail/status");
       const div = document.getElementById("mailStatus");
       if (!div) return;
       if (s.enabled) {
         // 設定の値(送信サーバー・アカウント等)は画面に出さない。使えるかどうかだけを示す
         div.innerHTML = `<span style="color:#15803d;font-weight:bold;">● 送信できます</span><br>` +
           `運営への通知先: ${s.notify_configured ? "設定済み" : "未設定"}`;
       } else {
         div.innerHTML = `<span style="color:#dc2626;font-weight:bold;">○ 未設定</span><br>` +
           `メール送信が未設定です。設定は担当者にお問い合わせください。`;
       }
     } catch (e) {
       const div = document.getElementById("mailStatus");
       if (div) div.textContent = "メールの状態を確認できませんでした。";
     }
   }, 100);
   return null;
 })(),

 h("div", { className: "card", style: { padding: "14px" } },
 h("div", { className: "card-title", style: { marginBottom: "10px" } }, "システム情報 / 診断"),
 h("div", { style: { fontSize: "12px", fontFamily: "monospace", lineHeight: "1.8" } },
 "URL: " + location.origin, h("br", {}),
 "大会数: " + (A.state.tournaments.length) + " 件", h("br", {}),
 "選手数: " + (A.state.players.length) + " 名"),
 h("div", { className: "flex gap-2 mt-3", style: { flexWrap: "wrap" } },
 h("button", { className: "btn btn-sm",
 onClick: async () => { document.querySelector(".modal-bg")?.remove();
   if (await A.ensureOwner()) A.openDiagnostics(); } }, "動作状況・エラー履歴を見る（オーナー）"),
 h("button", { className: "btn btn-sm",
 style: { background: "#fef2f2", color: "#7f1d1d", borderColor: "#fca5a5" },
 onClick: () => { document.querySelector(".modal-bg")?.remove();
   A.openOwnerPanel(); } }, "システム管理（オーナー）"),
 A.entryOnly ? null : h("button", { className: "btn btn-sm",
 style: { background: "#eff6ff", color: "#1e40af", borderColor: "#93c5fd" },
 onClick: () => { document.querySelector(".modal-bg")?.remove();
   A.openLanConnect(); } }, "会場の他の端末をつなぐ"),
 A.entryOnly ? null : h("button", { className: "btn btn-sm",
 style: { background: "#f0fdf4", color: "#15803d", borderColor: "#86efac" },
 onClick: () => { document.querySelector(".modal-bg")?.remove();
   A.openPushManager(); } }, "プッシュ通知 / マイ選手"),
 h("a", { className: "btn btn-sm btn-ghost",
 href: "/OPERATIONS.md", target: "_blank" }, "運用マニュアル"),
 h("a", { className: "btn btn-sm btn-ghost",
 href: "/OPERATIONS.md?download=1" }, "運用マニュアルを保存（Markdown）"),
 h("a", { className: "btn btn-sm btn-ghost",
 href: "https://github.com/AKIHIKO-S/kushiro", target: "_blank" }, "GitHub"),
 ),
 ),
 );
 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn", onClick: () => A.logout() }, "ログアウト"),
 h("button", { className: "btn btn-ghost",
 onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"),
 );
 openModal("管理設定 / 本番運用チェック", body, foot);
 },

 // ── 端末接続(会場LAN): 本部ホストのURL/ローカルQRを提示し、他の運営端末/大画面/観客を接続させる ──
 async openLanConnect() {
 let info = null;
 try { info = await api.get("/api/lan-info"); } catch (e) {}
 const body = h("div", {});
 body.appendChild(h("div", { className: "text-sm", style: { marginBottom: "10px" } },
   "会場の他の端末(運営2〜3台・大画面・観客)を、このPC(本部)に下のURL/QRで接続してください。" +
   "同じネットワーク(このパソコンのテザリングやモバイルルータ)につなげば、会場のWi-Fiが切れても使い続けられます。"));
 if (!info || !info.ips || !info.ips.length) {
   body.appendChild(h("div", { style: { color: "#c01526" } },
     "会場内の接続先アドレスを取得できませんでした。Wi-Fiまたは有線でネットにつながっているか確認してください（インターネット経由で使っている場合この機能は不要です）。"));
 } else {
   const primary = info.ips[0];
   const byPath = {};
   (info.urls || []).forEach(u => { (byPath[u.path] = byPath[u.path] || []).push(u); });
   [["admin", "運営(他の運営端末)"], ["viewer/live", "大画面(コート表示)"], ["viewer", "観戦(選手・観客)"]].forEach(([p, label]) => {
     const u = (byPath[p] || []).find(x => x.ip === primary) || (byPath[p] || [])[0];
     if (!u) return;
     const card = h("div", { className: "card", style: { padding: "12px", marginBottom: "10px", display: "flex", gap: "14px", alignItems: "center", flexWrap: "wrap" } });
     const qrWrap = h("div", { style: { flex: "0 0 auto", width: "118px", height: "118px", lineHeight: "0", overflow: "hidden" } });
     qrWrap.innerHTML = u.qr || "";   // 本部サーバがローカル生成した信頼SVG(外部QRサービス不使用=オフライン可)
     // サーバ生成SVGは150px固定のため、枠(118px)に収まるようサイズを上書き(隣の文字への被り防止)。
     const _qsvg = qrWrap.querySelector("svg");
     if (_qsvg) { _qsvg.setAttribute("width", "118"); _qsvg.setAttribute("height", "118"); _qsvg.style.display = "block"; _qsvg.style.maxWidth = "100%"; }
     card.appendChild(qrWrap);
     card.appendChild(h("div", { style: { flex: "1 1 200px" } },
       h("div", { style: { fontWeight: 700, marginBottom: "4px" } }, label),
       h("div", { className: "mono", style: { fontSize: "15px", wordBreak: "break-all" } }, u.url),
       info.ips.length > 1 ? h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
         "他のIP: " + info.ips.slice(1).map(ip => "http://" + ip + ":" + info.port + "/" + p).join(" / ")) : null,
       h("button", { className: "btn btn-sm btn-ghost mt-2", onClick: () => { try { navigator.clipboard.writeText(u.url); toast("URLをコピーしました", "ok"); } catch (e) { toast("URLを長押しでコピーしてください", "err"); } } }, "URLをコピー")));
     body.appendChild(card);
   });
   body.appendChild(h("div", { className: "text-xs text-sub" },
     "※ 運営端末は『運営』URLでログイン。大画面はコート表示、観戦は選手・観客向け。"));
 }
 openModal("会場の他の端末をつなぐ", body, null);
 },

 // ── データ保護: DBスナップショット (バックアップ/復元) #201 ── ※オーナー権限へ隔離
 async openBackups() {
 if (!(await A.ensureOwner())) return;
 const fmtSize = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + " MB"
   : Math.max(1, Math.round(n / 1024)) + " KB";
 const fmtTime = (iso) => { try { return new Date(iso).toLocaleString("ja-JP"); } catch (e) { return iso; } };
 const listWrap = h("div", {});
 const r2Wrap = h("div", { role: "status", className: "text-sm" }, "確認中…");
 const r2Time = (iso) => h("time", { datetime: iso },
   new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }));
 const loadR2 = async () => {
   const { ok, json: status } = await A.ownerFetch("/api/owner/entry-mail-r2-status").catch(() => ({}));
   if (!ok || !status) {
     r2Wrap.textContent = "退避状況を取得できませんでした。";
     return;
   }
   const labels = {
     healthy: "正常", waiting: "初回の確認待ち", unconfirmed: "監視の記録なし",
     failed: "退避に失敗", stopped: "定期退避が停止",
     stale: "15分以上、成功の記録なし", check_failed: "定期退避の状態を確認できません",
     monitor_stale: "監視の記録が更新されていません",
   };
   const warning = !["healthy", "waiting", "unconfirmed"].includes(status.state);
   r2Wrap.replaceChildren(h("div", {},
     h("div", {}, "状態：", h("strong", { style: warning ? { color: "#991b1b" } : null },
       labels[status.state] || "確認できません")),
     h("div", {}, "最終成功日時（日本時間）：", status.last_success_at ? r2Time(status.last_success_at) : "未確認"),
     status.record_count == null ? null : h("div", {}, "退避済み記録：", String(status.record_count), "件"),
     status.last_alert_at ? h("div", {}, "事務局への通知（日本時間）：", r2Time(status.last_alert_at)) : null,
   ));
 };

 const downloadSnap = async (name) => {
   try {
     const res = await api.request("/api/admin/snapshots/download", {
       method: "POST",
       headers: A._ownerHeaders(),
       body: JSON.stringify({ name }),
     });
     if (!res.ok) return toast("ダウンロード失敗 (" + res.status + ")", "err");
     const blob = await res.blob();
     const url = URL.createObjectURL(blob);
     const a = document.createElement("a");
     a.href = url; a.download = KTTAFiles.fromResponse(res, KTTAFiles.snapshot(name)); document.body.appendChild(a); a.click();
     a.remove(); URL.revokeObjectURL(url);
     toast("ダウンロードしました", "ok");
   } catch (e) { toast("通信エラー: " + e.message, "err"); }
 };
 const restoreSnap = async (name) => {
   if (!confirm("「" + name + "」で現在のデータを上書き復元します。\n直前の状態は自動で安全網バックアップに保存されます。\n復元後サーバーが再起動します。続行しますか？")) return;
   const rr = await A.ownerFetch("/api/admin/snapshots/restore", { method: "POST", body: { name } });
   const r = rr.json || {};
   if (r && r.ok) {
     toast("復元しました。サーバー再起動を待っています…", "ok");
     setTimeout(() => location.reload(), 4500);
   } else { toast("復元失敗: " + ((r && r.error) || ""), "err"); }
 };
 const load = async () => {
   clear(listWrap);
   listWrap.appendChild(h("div", { className: "text-sm text-sub" }, "読み込み中…"));
   const data = (await A.ownerFetch("/api/admin/snapshots")).json || {};
   clear(listWrap);
   const snaps = (data && data.snapshots) || [];
   listWrap.appendChild(h("div", { className: "text-xs", style: { marginBottom: "8px",
     color: (data && data.ongoing) ? "#15803d" : "var(--sub)" } },
     (data && data.ongoing) ? "● 進行中の大会あり。自動バックアップ作動中（約7分ごと）"
       : "○ 進行中の大会なし。自動バックアップは待機中"));
   if (!snaps.length) {
     listWrap.appendChild(h("div", { className: "empty-state", style: { padding: "16px" } },
       "まだバックアップがありません。「今すぐ保存」で作成できます。"));
     return;
   }
   snaps.forEach(s => {
     listWrap.appendChild(h("div", { className: "bk-row" },
       h("div", { style: { flex: 1, minWidth: 0 } },
         h("div", { className: "bk-name" }, fmtTime(s.created_at),
           h("span", { className: "bk-kind bk-" + s.kind },
             s.kind === "auto" ? "自動" : s.kind === "prerestore" ? "復元前" : "手動")),
         h("div", { className: "text-xs text-sub" }, s.name + " ・ " + fmtSize(s.size))),
       h("div", { className: "flex gap-1" },
         h("button", { className: "btn btn-sm btn-ghost", onClick: () => downloadSnap(s.name) }, "ダウンロード"),
         h("button", { className: "btn btn-sm", style: { background: "#fee2e2", color: "#7c2d12", borderColor: "#fca5a5" },
           onClick: () => restoreSnap(s.name) }, "復元"))));
   });
 };
 const saveBtn = h("button", { className: "btn btn-sm", onClick: async () => {
   saveBtn.disabled = true; saveBtn.textContent = "保存中…";
   const r = (await A.ownerFetch("/api/admin/snapshots", { method: "POST", body: {} })).json || {};
   saveBtn.disabled = false; saveBtn.textContent = "今すぐ保存";
   if (r && r.ok) toast("保存しました", "ok"); else toast("保存失敗: " + ((r && r.error) || ""), "err");
   load();
 } }, "今すぐ保存");
 // ── ファイルから復元 (DR用): オフサイト退避(お名前ドットコム等)やPCに保存した .db/.db.gz を取り込む ──
 const fileInput = h("input", { type: "file", accept: ".db,.db.gz,.sqlite,.sqlite.gz",
   style: { fontSize: "12px", maxWidth: "100%" } });
 const upBtn = h("button", { className: "btn btn-sm", style: { background: "#fee2e2", color: "#7c2d12", borderColor: "#fca5a5" },
   onClick: async () => {
     const f = fileInput.files && fileInput.files[0];
     if (!f) return toast("復元するファイル(.db / .db.gz)を選んでください", "err");
     if (!confirm("アップロードした「" + f.name + "」で現在のデータを上書き復元します。\n直前の状態は自動で安全網バックアップに保存されます。\n復元後サーバーが再起動します。続行しますか？")) return;
     upBtn.disabled = true; upBtn.textContent = "復元中…";
     const fd = new FormData(); fd.append("file", f);
     const hd = A._ownerHeaders(); delete hd["Content-Type"];   // multipart は境界をブラウザに任せる
     try {
       const res = await api.request("/api/owner/restore-upload", { method: "POST", headers: hd, body: fd });
       const result = { status: res.status, ok: res.ok, json: await res.json().catch(() => ({})) };
       if (result.ok && result.json.ok) { toast("アップロードから復元しました。サーバー再起動を待っています…", "ok"); setTimeout(() => location.reload(), 5000); }
       else { upBtn.disabled = false; upBtn.textContent = "アップロードして復元"; toast("復元失敗: " + (result.json.error || result.status), "err"); }
     } catch (e) { upBtn.disabled = false; upBtn.textContent = "アップロードして復元"; toast("通信エラー: " + e.message, "err"); }
   } }, "アップロードして復元");
 const upRestore = h("div", { style: { marginTop: "14px", padding: "12px", border: "1px dashed var(--border)", borderRadius: "10px" } },
   h("div", { className: "font-bold", style: { fontSize: "13px", marginBottom: "4px" } }, "ファイルから復元（災害復旧）"),
   h("div", { className: "text-xs text-sub", style: { lineHeight: 1.6, marginBottom: "8px" } },
     "外部サーバ（お名前ドットコム等）やPCに保存した ", h("b", {}, ".db / .db.gz"),
     " を取り込んで復元します。サーバを作り直した直後（バックアップ一覧が空）でもここから戻せます。"),
   h("div", { className: "flex gap-2 flex-wrap", style: { alignItems: "center" } }, fileInput, upBtn));
 const body = h("div", {},
   h("div", { className: "text-sm text-sub", style: { lineHeight: "1.7", marginBottom: "12px" } },
     "進行中の大会があると約7分ごとに自動でバックアップします。ここでは手動保存・PCへの保存・復元ができます。",
     h("br"), h("strong", { style: { color: "#b45309" } }, "「復元」は現在のデータを上書きします"),
     "（直前の状態は自動で安全網バックアップに残します）。"),
   h("section", { style: { borderBottom: "1px solid var(--border)", marginBottom: "12px", paddingBottom: "12px" } },
     h("h3", { className: "text-sm font-bold", style: { margin: "0 0 4px" } }, "メール送信記録の遠隔退避（R2）"),
     r2Wrap),
   h("div", { className: "flex gap-2 flex-wrap", style: { marginBottom: "12px" } },
     saveBtn,
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => { load(); loadR2(); } }, "一覧と退避状況を更新")),
   listWrap,
   upRestore);
 openModal("データ保護 (バックアップ / 復元)", body, null);
 load();
 loadR2();
 },

 // ── 本番診断パネル (リアルタイムサーバー状態+エラーログ) ──
 async openDiagnostics() {
 const body = h("div", {
   style: { maxHeight: "75vh", overflow: "auto" } },
   h("div", { id: "diagLoading",
     style: { textAlign: "center", padding: "30px", color: "#71717a" } },
     "診断データ取得中..."));
 const foot = h("div", { className: "flex gap-2" },
   h("button", { className: "btn btn-sm",
     onClick: () => A.refreshDiagnostics() }, "更新"),
   h("button", { className: "btn btn-sm btn-danger",
     onClick: async () => {
       if (!confirm("診断ログをクリアしますか?")) return;
       await A.ownerFetch("/api/diagnostics/clear", { method: "POST", body: {} });
       A.refreshDiagnostics();
     } }, "ログクリア"),
   h("button", { className: "btn btn-sm btn-ghost",
     onClick: () => { A._diagTimer && clearInterval(A._diagTimer);
       document.querySelector(".modal-bg")?.remove(); } }, "閉じる"),
 );
 openModal("本番診断パネル (リアルタイム)", body, foot);
 await A.refreshDiagnostics();
 // 10秒ごと自動更新
 if (A._diagTimer) clearInterval(A._diagTimer);
 A._diagTimer = setInterval(() => A.refreshDiagnostics(), 10000);
 },

 async refreshDiagnostics() {
 const r = (await A.ownerFetch("/api/diagnostics")).json || { error: "動作状況を取得できませんでした" };
 if (r.error) {
   toast("診断データ取得失敗: " + r.error, "err");
   return;
 }
 const wrap = document.querySelector(".modal-box .modal-body") ||
              document.querySelector(".modal-box > div");
 if (!wrap) return;

 // セクション: サーバー
 const fmtMin = (sec) => {
   const h = Math.floor(sec / 3600);
   const m = Math.floor((sec % 3600) / 60);
   const s = sec % 60;
   return h + "h " + m + "m " + s + "s";
 };
 const serverCard = h("div", { className: "card",
   style: { padding: "12px", marginBottom: "10px",
     background: r.server.env === "production" ? "#f0fdf4" : "#fffbeb",
     border: "1.5px solid " + (r.server.env === "production" ? "#15803d" : "#d97706") } },
   h("div", { className: "card-title", style: { marginBottom: "8px" } },
     "サーバー状態：" + (r.server.env === "production" ? "本番" : "開発")),
   h("div", { style: { fontFamily: "monospace", fontSize: "12px", lineHeight: "1.7" } },
     "稼働時間: " + fmtMin(r.server.uptime_sec) +
       " (起動: " + new Date(r.server.started_at).toLocaleString("ja-JP") + ")", h("br", {}),
     "Node: " + r.server.node_version + " on " + r.server.platform, h("br", {}),
     "メモリ: RSS " + r.server.memory_mb.rss + "MB / Heap " +
       r.server.memory_mb.heap_used + "/" + r.server.memory_mb.heap_total + "MB", h("br", {}),
     "PID: " + r.server.pid));

 // DB
 const dbCard = h("div", { className: "card", style: { padding: "12px", marginBottom: "10px" } },
   h("div", { className: "card-title", style: { marginBottom: "8px" } }, "データベース"),
   h("div", { style: { fontFamily: "monospace", fontSize: "12px", lineHeight: "1.7" } },
     "サイズ: " + (r.db.file_size_mb ? r.db.file_size_mb + " MB" : "不明"), h("br", {}),
     "大会数: " + (r.db.tournaments || 0), h("br", {}),
     "選手数: " + (r.db.players || 0), h("br", {}),
     "試合数: " + (r.db.matches || 0),
     (r.disk && !r.disk.error) ? h("br", {}) : null,
     (r.disk && !r.disk.error)
       ? h("span", { style: { color: (r.disk.used_pct >= 90 ? "#b91c1c" : "inherit"), fontWeight: (r.disk.used_pct >= 90 ? 700 : 400) } },
           "ディスク: " + r.disk.free_gb + " GB 空き / " + r.disk.total_gb + " GB (" + r.disk.used_pct + "% 使用)"
           + (r.disk.used_pct >= 90 ? "  ※残量わずか・要確認" : ""))
       : null));

 // トラフィック
 const trafCard = h("div", { className: "card", style: { padding: "12px", marginBottom: "10px" } },
   h("div", { className: "card-title", style: { marginBottom: "8px" } }, "トラフィック"),
   h("div", { className: "es-stats" },
     h("div", { className: "es-stat" },
       h("div", { className: "es-stat-num" }, String(r.traffic.total_requests)),
       h("div", { className: "es-stat-lbl" }, "総リクエスト")),
     h("div", { className: "es-stat" },
       h("div", { className: "es-stat-num",
         style: { color: r.traffic.error_count > 0 ? "#b91c1c" : "" } },
         String(r.traffic.error_count)),
       h("div", { className: "es-stat-lbl" }, "エラー数")),
     h("div", { className: "es-stat" },
       h("div", { className: "es-stat-num" }, r.traffic.error_rate),
       h("div", { className: "es-stat-lbl" }, "エラー率")),
   ));

 // 直近エラー
 const errCard = h("div", { className: "card",
   style: { padding: "12px", marginBottom: "10px",
     background: r.recent_errors.length > 0 ? "#fef2f2" : "#fff",
     border: "1px solid " + (r.recent_errors.length > 0 ? "#fca5a5" : "var(--border)") } },
   h("div", { className: "card-title",
     style: { marginBottom: "8px",
       color: r.recent_errors.length > 0 ? "#991b1b" : "" } },
     "直近のエラー (" + r.recent_errors.length + " 件)"));
 if (!r.recent_errors.length) {
   errCard.appendChild(h("div", { className: "text-sub text-sm",
     style: { textAlign: "center", padding: "10px" } },
     "エラーはありません"));
 } else {
   r.recent_errors.slice(0, 10).forEach(e => {
     errCard.appendChild(h("div", {
       style: { padding: "8px 10px", background: "#fff",
         borderRadius: "4px", marginBottom: "6px",
         border: "1px solid var(--border)",
         fontFamily: "monospace", fontSize: "11px" } },
       h("div", {
         style: { color: "#991b1b", fontWeight: 700, marginBottom: "4px" } },
         e.status + " " + e.method + " " + e.url),
       h("div", { style: { marginBottom: "4px" } }, e.message),
       h("div", { style: { color: "#71717a", fontSize: "10px" } },
         new Date(e.time).toLocaleString("ja-JP")),
       e.stack ? h("details", { style: { marginTop: "4px" } },
         h("summary", { style: { cursor: "pointer", fontSize: "10px" } }, "stack trace"),
         h("pre", { style: { fontSize: "10px", whiteSpace: "pre-wrap",
           background: "#0f172a", color: "#e2e8f0", padding: "8px",
           borderRadius: "3px", marginTop: "4px",
           maxHeight: "150px", overflow: "auto" } }, e.stack)) : null,
     ));
   });
 }

 // 直近リクエスト
 const reqCard = h("div", { className: "card", style: { padding: "12px" } },
   h("div", { className: "card-title", style: { marginBottom: "8px" } },
     "直近のリクエスト (" + r.recent_requests.length + " 件)"));
 const reqTbl = h("table", { style: { width: "100%", fontSize: "11px",
   fontFamily: "monospace", borderCollapse: "collapse" } });
 reqTbl.appendChild(h("thead", {}, h("tr", {
   style: { background: "#f4f4f5" } },
   h("th", { style: { textAlign: "left", padding: "4px 6px" } }, "時刻"),
   h("th", { style: { textAlign: "left", padding: "4px 6px" } }, "Method"),
   h("th", { style: { textAlign: "left", padding: "4px 6px" } }, "URL"),
   h("th", { style: { textAlign: "right", padding: "4px 6px" } }, "Status"),
   h("th", { style: { textAlign: "right", padding: "4px 6px" } }, "ms"),
 )));
 const tbody = h("tbody", {});
 r.recent_requests.slice(0, 30).forEach(rq => {
   const statusColor = rq.status >= 500 ? "#b91c1c" :
                       rq.status >= 400 ? "#d97706" :
                       rq.status >= 300 ? "#71717a" : "#15803d";
   tbody.appendChild(h("tr", {
     style: { borderBottom: "1px solid var(--border)" } },
     h("td", { style: { padding: "3px 6px", color: "#71717a" } },
       new Date(rq.time).toLocaleTimeString("ja-JP", { hour12: false })),
     h("td", { style: { padding: "3px 6px" } }, rq.method),
     h("td", { style: { padding: "3px 6px",
       maxWidth: "300px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, rq.url),
     h("td", { style: { padding: "3px 6px", textAlign: "right",
       color: statusColor, fontWeight: 700 } }, String(rq.status)),
     h("td", { style: { padding: "3px 6px", textAlign: "right",
       color: rq.ms > 500 ? "#d97706" : "" } }, rq.ms),
   ));
 });
 reqTbl.appendChild(tbody);
 reqCard.appendChild(reqTbl);

 // 描画
 wrap.innerHTML = "";
 wrap.appendChild(serverCard);
 wrap.appendChild(dbCard);
 wrap.appendChild(trafCard);
 wrap.appendChild(errCard);
 wrap.appendChild(reqCard);
 // 末尾に「自動更新中」表示
 wrap.appendChild(h("div", {
   style: { textAlign: "center", padding: "10px",
     fontSize: "11px", color: "#71717a" } },
   "10秒ごと自動更新・最終: " + new Date().toLocaleTimeString("ja-JP")));
 },

 // 本番運用準備チェック (settings ダイアログ上部に表示)
 runReadinessChecks() {
 const items = [];

 // 1. 管理キー設定
 items.push({
 ok: !!api.adminKey,
 label: "ログインしている",
 detail: api.adminKey ? "OK" : "ログインし直してください",
 });

 // 2. 公開URL (HTTPS)
 const pubOrig = A.publicOrigin();
 const isHttps = pubOrig.startsWith("https://");
 items.push({
 ok: isHttps,
 label: "公開URL が HTTPS",
 detail: isHttps ? pubOrig
   : "「本番URL設定」から https:// で始まる公開ドメインを設定してください (申込URLやメールのリンクに必要)",
 });

 // 3. 印鑑画像 (確認は難しいので存在チェックは別途)
 if (!A.entryOnly) items.push({
 ok: true,  // 領収書発行時に検証されるので、ここでは notice のみ
 label: "電子印鑑画像 (任意・領収書用)",
 detail: "領収書を発行する場合は下記「電子印鑑」でアップロードしてください",
 });

 // 4. 大会が登録されている
 items.push({
 ok: (A.state.tournaments || []).length > 0,
 label: "大会が登録されている",
 detail: (A.state.tournaments || []).length > 0
   ? `${A.state.tournaments.length} 件の大会が登録済`
   : "「+ 新規大会」から作成してください (テンプレ利用可)",
 });

 const allOk = items.every(c => c.ok);
 return { allOk, items };
 },

 // ─── 大会管理 ────────────────────────────────────
 renderTournaments() {
 const el = document.getElementById("tournamentList");
 clear(el);
 if (!A.state.tournaments.length) {
 el.appendChild(h("div", { className: "empty-state" },
 "大会がまだ登録されていません。「+ 新規大会」から追加してください。"));
 return;
 }
 const statusLabel = {
 scheduled: "予定", preparation: "準備中",
 ongoing: "進行中", completed: "終了", cancelled: "中止"
 };
 A.state.tournaments.forEach(t => {
 const st = t.status || "scheduled";
 const mc = t.match_count || 0;
 const pc = t.player_count || 0;
 const done = t.completed_count != null ? t.completed_count : 0;
 const progress = mc > 0 ? Math.round((done / mc) * 100) : 0;
 // メタ情報チップ
 const meta = [];
 // 大会レベルバッジ (全道/全国を強調)
 const lv = A._levelInfo(t.level);
 if (lv) meta.push(h("span", { className: "t-chip",
   style: { background: lv.bg, color: lv.color, borderColor: lv.border, fontWeight: "700" } }, lv.label));
 meta.push(
   h("span", { className: "t-chip" }, fmtDate(t.date) || "日程未定"),
   h("span", { className: "t-chip" }, t.venue || "会場未定"),
 );
 if (pc > 0) meta.push(h("span", { className: "t-chip" }, pc + "名"));
 if (mc > 0) meta.push(h("span", { className: "t-chip t-chip-mc" }, mc + "試合"));
 if (t.entries_open && !t.entry_closed_reason) meta.push(h("span", { className: "t-chip hot" }, "申込受付中"));

 el.appendChild(h("div", { className: "t-card st-" + st,
   onClick: () => A.openTournament(t.id) },
   h("div", { className: "t-card-body" },
     h("div", { className: "t-card-top" },
       h("div", { className: "t-card-name" }, t.name),
       h("span", { className: "t-status st-" + st }, statusLabel[st] || "予定"),
     ),
     h("div", { className: "t-card-meta" }, ...meta),
     // 進行中なら進捗バー
     (st === "ongoing" && mc > 0) ? h("div", { className: "t-progress",
       title: `${done}/${mc} 試合完了 (${progress}%)` },
       h("span", { style: { width: progress + "%" } })) : null,
   ),
   h("div", { className: "t-card-actions",
     onClick: (e) => e.stopPropagation() },
     h("button", { className: "btn btn-sm", onClick: () => A.openTournament(t.id) }, "管理"),
     A.session?.owner ? h("button", { className: "btn btn-sm btn-danger", onClick: () => A.deleteTournament(t.id) }, "削除") : null,
   ),
 ));
 });
 },

 // 白紙トーナメント表: 人数を入れるだけで罫線だけの空ブラケット(Excel)を出力(大会非依存)。
 // 抽選会場での手書き記入・掲示のたたき台用。描画は実大会の表と同じ紙面(buildBracketXlsx)。
 blankBracketModal() {
 const fld = (label, el) => h("div", { className: "field" },
   h("label", { className: "field-label" }, label), el);
 const inSize = h("input", { className: "input", type: "number", min: "2", max: "1024", value: "16" });
 const inEvent = h("input", { className: "input", placeholder: "例: 男子シングルス (空欄可)" });
 const inTitle = h("input", { className: "input", placeholder: "例: 第30回釧路オープン (空欄可)" });
 const inDate = h("input", { className: "input", type: "date" });
 const inVenue = h("input", { className: "input", placeholder: "例: 湿原の風アリーナ (空欄可)" });
 let bg = null;
 const body = h("div", {},
   h("div", { className: "text-xs text-sub", style: { marginBottom: "8px" } },
     "人数(BYEを除いた実出場数)を入れると、標準配置のBYE(長い罫線)込みの空トーナメント表をExcelで出力します。氏名・所属は空欄=手書き記入用です。"),
   fld("人数 (2〜1024) 必須", inSize),
   fld("種目名", inEvent),
   fld("大会名", inTitle),
   fld("開催日", inDate),
   fld("会場", inVenue));
 const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
   h("button", { className: "btn btn-ghost", onClick: () => { if (bg) bg.remove(); } }, "閉じる"),
   h("button", { className: "btn", onClick: () => {
     const n = Number(inSize.value);
     if (!Number.isInteger(n) || n < 2 || n > 1024) { toast("人数は 2〜1024 の整数で指定してください", "err"); return; }
     const q = new URLSearchParams({ size: String(n) });
     if (inEvent.value.trim()) q.set("event", inEvent.value.trim());
     if (inTitle.value.trim()) q.set("title", inTitle.value.trim());
     if (inDate.value) q.set("date", inDate.value);
     if (inVenue.value.trim()) q.set("venue", inVenue.value.trim());
     A.downloadAuthedFile(`/api/blank-bracket.xlsx?${q.toString()}`, KTTAFiles.file("白紙トーナメント表", {name:inTitle.value, date:inDate.value}, "xlsx", inEvent.value, n + "名"));
   } }, "Excelを出力"));
 bg = openModal("白紙トーナメント表(罫線のみ)", body, foot);
 },

 async newTournament() {
 // テンプレート一覧 (定義は shared/tournament-templates.js)
 const templates = window.TT_TEMPLATES || [];

 const tplSelect = h("select", { className: "input", id: "tTpl" },
 h("option", { value: "" }, "— テンプレートから選択 (任意・後から手動修正可) —"),
 ...templates.map(t => h("option", { value: t.id }, t.short || t.name)),
 );

 // メタ情報表示エリア (テンプレ選択時にルール・後援などを表示)
 const metaEl = h("div", { id: "tTplMeta", className: "text-sm text-sub",
 style: { padding: "8px 12px", background: "var(--bg)", borderRadius: "6px",
 marginTop: "6px", display: "none" } });

 // ★ 種目リスト: 新規作成と同時に種目を確定する。以前はテンプレの種目が破棄され、
 //   作成後に「フォーム設定」モーダルを毎回開いて種目を入れ直していた(= 毎回スクラッチ)。
 let events = [];
 const eventsWrap = h("div", { id: "ntEvents" });
 const renderEvents = () => {
 clear(eventsWrap);
 if (!events.length) {
 eventsWrap.appendChild(h("div", { className: "text-xs text-sub",
 style: { padding: "10px 12px", background: "var(--bg)", borderRadius: "6px", textAlign: "center" } },
 "種目が未選択です。テンプレートを選ぶと自動で入ります。下のボタンでも追加できます。"));
 return;
 }
 events.forEach((ev, idx) => {
 eventsWrap.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", marginBottom: "5px" } },
 h("input", { className: "input", value: ev.name || "", placeholder: "種目名",
 style: { flex: "1", minWidth: "0", padding: "6px 8px" },
 onInput: (e) => { ev.name = e.target.value; } }),
 h("select", { className: "input", style: { width: "86px", padding: "6px 4px" },
 onChange: (e) => { ev.type = e.target.value; } },
 h("option", { value: "singles", selected: ev.type === "singles" ? "" : null }, "個人"),
 h("option", { value: "doubles", selected: ev.type === "doubles" ? "" : null }, "ダブルス"),
 h("option", { value: "team", selected: ev.type === "team" ? "" : null }, "団体"),
 ),
 h("input", { className: "input", type: "number", inputmode: "numeric",
 style: { width: "88px", padding: "6px 8px", textAlign: "right" },
 value: ev.fee || 0, title: "参加料 (円)",
 onInput: (e) => { ev.fee = parseInt(e.target.value) || 0; } }),
 h("button", { className: "btn btn-sm btn-danger", type: "button", style: { padding: "5px 9px" },
 onClick: () => { events.splice(idx, 1); renderEvents(); } }, "削除"),
 ));
 });
 eventsWrap.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
 events.length + "種目"));
 };

 const fillFromTemplate = () => {
 const id = tplSelect.value;
 metaEl.style.display = "none";
 clear(metaEl);
 if (!id || !window.TT_buildTournamentFromTemplate) return;
 const data = window.TT_buildTournamentFromTemplate(id, { date: document.getElementById("tDate").value });
 if (!data) return;
 document.getElementById("tName").value = data.name;
 if (data.date) document.getElementById("tDate").value = data.date;
 document.getElementById("tVenue").value = data.venue || "";
 document.getElementById("tDesc").value = data.description || "";
 // テンプレが締切を持っていれば入れる(空欄のときだけ。手入力を上書きしない)
 const dlIn = document.getElementById("ntDeadline");
 if (dlIn && data.entry_deadline && !dlIn.value) dlIn.value = data.entry_deadline;
 // ★ テンプレの種目を種目リストへ実体化 (以前は破棄され、毎回手入力していた)。
 //   既に種目を組んでいたら全置換の確認を取る (手入力の消失防止)。
 if (!events.length || confirm("テンプレートの種目で現在の種目リストを置き換えます。よろしいですか?")) {
 events = (data._events || []).map(e => JSON.parse(JSON.stringify(e)));
 renderEvents();
 }
 // メタ (ルール・後援) を表示 (安全な DOM 構築。innerHTML は使わない)
 metaEl.style.display = "block";
 const r = data._rules || {};
 metaEl.appendChild(h("div", { className: "text-xs" },
 h("b", {}, "ルール: "), `${r.points || 11}本${r.games || 5}G、球: ${r.ball || "-"}`));
 if (data._sponsors && data._sponsors.length) {
 metaEl.appendChild(h("div", { className: "text-xs" },
 h("b", {}, "後援: "), data._sponsors.join(", ")));
 }
 if (data._deadline_note) {
 metaEl.appendChild(h("div", { className: "text-xs" },
 h("b", {}, "締切: "), (data.entry_deadline || "-") + "  " + data._deadline_note));
 }
 metaEl.appendChild(h("div", { className: "text-xs mt-1", style: { color: "var(--accent)" } },
 "種目・料金は下で追加・修正できます。読込後もすべて手動で変更可。"));
 };
 tplSelect.addEventListener("change", fillFromTemplate);
 renderEvents();

 const body = h("div", {},
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "テンプレート (16大会から選択)"),
 tplSelect,
 metaEl,
 ),
 h("hr", { style: { margin: "10px 0", border: "none", borderTop: "1px solid var(--border)" } }),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "大会名（必須）"),
 h("input", { className: "input", id: "tName", placeholder: "第◯回卓球大会" })),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "開催日"),
 h("input", { className: "input", id: "tDate", type: "date",
 value: new Date().toISOString().split("T")[0] })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ステータス"),
 h("select", { className: "input", id: "tStatus" },
 h("option", { value: "scheduled" }, "予定"),
 h("option", { value: "preparation" }, "準備中"),
 h("option", { value: "ongoing" }, "進行中"),
 h("option", { value: "completed" }, "終了"),
 )),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "会場"),
 h("input", { className: "input", id: "tVenue", placeholder: "体育館" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "概要"),
 h("textarea", { id: "tDesc", rows: 3, placeholder: "大会の概要（任意）" })),
 h("div", { className: "text-xs text-sub mt-2" },
 "テンプレ選択後も、大会名・日付・会場・概要すべて手動で書き換えられます。"),
 h("hr", { style: { margin: "12px 0", border: "none", borderTop: "1px solid var(--border)" } }),
 // ★ 種目・参加料 (作成と同時に確定 → 作成直後に申込フォームが完成)
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "種目・参加料"),
 eventsWrap,
 h("div", { className: "flex gap-2 mt-2", style: { flexWrap: "wrap" } },
 h("button", { className: "btn btn-sm btn-ghost", type: "button",
 onClick: () => A.openEventCatalogPicker(events, renderEvents) }, "+ カタログから選ぶ"),
 h("button", { className: "btn btn-sm btn-ghost", type: "button",
 onClick: () => A.openUsedEventsPicker(events, renderEvents) }, "+ よく使う種目"),
 h("button", { className: "btn btn-sm btn-ghost", type: "button",
 onClick: () => { events.push({ name: "新種目", type: "singles", fee: 700 }); renderEvents(); } }, "+ 空の種目"),
 ),
 ),
 // ★ 申込受付 (作成と同時に公開URLを有効化できる)
 h("div", { className: "field", style: { padding: "12px 14px", background: "#fefce8", border: "1px solid #fbbf24", borderRadius: "8px" } },
 h("label", { className: "field-label", style: { color: "#78350f" } }, "申込受付"),
 h("div", { style: { display: "flex", gap: "16px", alignItems: "center", flexWrap: "wrap" } },
 h("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontWeight: "bold" } },
 h("input", { type: "checkbox", id: "ntOpen", style: { width: "17px", height: "17px" } }),
 "作成後すぐに申込受付を開始する"),
 h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
 h("label", { style: { fontSize: "13px", color: "#78350f" } }, "締切:"),
 h("input", { type: "date", className: "input", id: "ntDeadline", style: { padding: "6px 10px" } }),
 ),
 ),
 h("div", { className: "text-xs", style: { color: "#78350f", marginTop: "6px", lineHeight: "1.6" } },
 "受付を開始すると、作成直後から公開URL (.../entry/大会ID) で申込を受け付けます。後から大会詳細の「フォーム設定」で切替も可能です。"),
 ),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 const name = document.getElementById("tName").value.trim();
 if (!name) return toast("大会名は必須です", "err");
 const tplId = tplSelect.value;
 const tpl = tplId && window.TT_buildTournamentFromTemplate
 ? window.TT_buildTournamentFromTemplate(tplId, { date: document.getElementById("tDate").value })
 : null;
 // 種目: 空名を除去 + 同名の重複除去して確定
 const seen = new Set();
 const cleanEvents = events
 .filter(e => e && String(e.name || "").trim())
 .map(e => ({ ...e, name: String(e.name).trim() }))
 .filter(e => { if (seen.has(e.name)) return false; seen.add(e.name); return true; });
 const openEl = document.getElementById("ntOpen");
 const dlEl = document.getElementById("ntDeadline");
 const wantOpen = !!(openEl && openEl.checked);
 if (wantOpen && !cleanEvents.length) {
 return toast("受付を開始するには種目を1つ以上追加してください", "err");
 }
 // 締切が過去日のまま受付ONは申込が即拒否される事故になるため確認する。
 // 日本の大会なので判定は JST 基準(UTC だと JST 早朝に当日締切を誤判定する)。
 const _today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
 if (wantOpen && dlEl && dlEl.value && dlEl.value < _today) {
 if (!confirm("申込締切が過去の日付です。このまま受付を開始すると申込は締切超過で拒否されます。続けますか?")) return;
 }
 // 大会本体 + 申込設定 (種目・受付・締切) を一括作成
 const created = await api.post("/api/tournaments", {
 name,
 date: document.getElementById("tDate").value,
 venue: document.getElementById("tVenue").value.trim(),
 status: document.getElementById("tStatus").value,
 description: document.getElementById("tDesc").value.trim(),
 organizer: "釧路卓球協会",   // 主催は釧路卓球協会で固定
 template_id: tplId || null,
 court_rows: tpl?.court_rows,
 court_cols: tpl?.court_cols,
 hq_position: tpl?.hq_position,
 numbering_origin: tpl?.numbering_origin,
 enforce_referee_rule: tpl?.enforce_referee_rule,
 event_config: cleanEvents,
 entry_events: cleanEvents.map(e => e.name),
 entries_open: wantOpen,
 entry_deadline: dlEl ? dlEl.value : "",
 // テンプレートの申込プリセット(この大会で何を聞くか)。作成と同時にフォームが整う。
 entry_preset: tpl?._entry_preset || null,
 entry_max_events: tpl?.entry_max_events || 0,
 });
 if (created && created.error) return toast("作成失敗: " + created.error, "err");
 document.querySelector(".modal-bg")?.remove();
 const evMsg = cleanEvents.length ? `${cleanEvents.length}種目` : "種目なし";
 const presetMsg = tpl?._entry_preset ? ", 申込項目も設定済み" : "";
 toast(`大会を作成しました (${evMsg}, ${wantOpen ? "受付中" : "受付前"}${presetMsg})`, "ok");
 // 作成後は詳細画面を開く → 「公開申込フォーム」カードで発行済みURLを確認・コピーできる
 if (created && created.id) await A.openTournament(created.id);
 else await A.reload();
 } }, "作成");
 openModal("新規大会 (テンプレート対応)", body, foot);
 },

 async deleteTournament(id) {
 if (!confirm("この大会を削除します。よろしいですか？（試合データも削除されます）")) return;
 if (!(await A.ensureOwner())) return;   // 大会削除はオーナー権限
 const r = await A.ownerFetch("/api/tournaments/" + id, { method: "DELETE" });
 if (!r.ok) return toast("削除失敗: " + ((r.json && r.json.error) || r.status), "err");
 toast("削除しました", "ok");
 await A.reload();
 },

 // ─── 大会詳細（試合入力画面） ───────────────────
 async openTournament(id, skipHash) {
 const t = await api.get("/api/tournaments/" + id);
 if (t.error) return toast(t.error, "err");
 A.state.currentTournament = t;
 A.renderTournamentDetail(t);
 document.querySelectorAll(".tab-panel").forEach(p => p.classList.add("hidden"));
 document.getElementById("tab-tournament-detail").classList.remove("hidden");
 document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
 document.querySelector('.tab[data-tab="tournaments"]')?.classList.add("active");
 // ブラウザ履歴に積む (戻るで一覧へ)
 if (!skipHash && location.hash.slice(1) !== ("t/" + id)) location.hash = "t/" + id;
 },

 // 大会の管理画面。申込設定から名簿、組合せ、試合進行へ進む入口をまとめる。
 renderTournamentDetail(t) {
 const panel = document.getElementById("tab-tournament-detail");
 clear(panel);

 // 戻るリンク (直前のページへ)
 panel.appendChild(h("div", { className: "breadcrumb", style: { padding: "10px 0" } },
 h("a", { href: "#", onClick: (e) => { e.preventDefault(); A.goBack(); } },
 "← 戻る"),
 ));

 // ─── 大会情報カード ───
 const stLabel = {
 scheduled: "予定", preparation: "準備中",
 ongoing: "進行中", completed: "終了", cancelled: "中止"
 };
 const curSt = t.status || "scheduled";
 const players = t.players || [];
 const teams = new Set(players.map(p => p.team).filter(Boolean)).size;
 const intake = t.entry_summary;
 panel.appendChild(h("div", { className: "card" },
 h("div", { className: "flex gap-3 mb-2", style: { alignItems: "flex-start", flexWrap: "wrap" } },
 h("div", { className: "flex-1" },
 h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
 h("div", { className: "font-bold", style: { fontSize: "20px" } }, t.name),
 h("span", { className: "status-block status-" + curSt }, stLabel[curSt] || "予定"),
 ),
 h("div", { className: "text-sm text-sub mt-1" },
 `${fmtDate(t.date) || "日付未定"} ・ ${t.venue || "会場未定"}`),
 window.KTTARecordHistory?.create("tournament", t.id),
 ),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.editTournament(t) },
 "大会情報を編集"),
 ),
 h("div", { className: "flex gap-4", style: { flexWrap: "wrap" } },
 h("span", { className: "text-sm" }, intake ? "確定出場: " : "出場選手: ",
   h("strong", {}, String(intake ? intake.confirmed : players.length)), intake ? " 件" : " 名"),
 intake ? h("span", { className: "text-sm" }, "承認待ち: ", h("strong", {}, String(intake.pending)), " 件") : null,
 h("span", { className: "text-sm" }, "団体: ",
   h("strong", {}, String(intake ? intake.teams : teams))),
 A.entryOnly ? null : h("span", { className: "text-sm" }, "試合: ",
   h("strong", {}, String((t.matches || []).length))),
 ),
 ));

 if (t.date && t.date < new Date().toLocaleDateString("sv-SE", {timeZone:"Asia/Tokyo"}) && !t.public_view_enabled) panel.appendChild(h("div", { className: "card" },
   h("div", { className: "card-head" }, h("div", { className: "card-title" }, "過去結果の確認")),
   h("a", { className: "btn btn-sm", href: "/admin/historical-results.html?tournament=" + encodeURIComponent(t.id) },
     "種目別の確認・入力")));

 // 申込集計モード: 申込の確認と集計だけを前に出し、組合せ・進行の導線は作らない
 if (A.entryOnly) panel.appendChild(h("div", { className: "card" },
 h("div", { className: "card-head" }, h("div", { className: "card-title" }, "申込の確認と集計")),
 h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn btn-sm", onClick: () => { A._entriesTid = t.id; A.showTab("entries"); } }, "出場者の一覧"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openSubmissionList(t) }, "申込の一覧"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openPlayerMatch(t) }, "選手の照合"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openManualSubmission(t, () => A.openTournament(t.id)) }, "本部で申込を登録"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openEntryChanges(t) }, "変更履歴"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.downloadApplicantsXlsx(t) }, "申込一覧をExcel"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.downloadAggregation(t) }, "集計表をExcel"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openAuthedHtmlWindow(`/api/tournaments/${t.id}/reception.html`, KTTAFiles.title("受付名簿", t)) }, "受付名簿を印刷"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.downloadAuthedFile(`/api/tournaments/${t.id}/reception.xlsx`, KTTAFiles.file("受付名簿", t, "xlsx")) }, "受付名簿をExcel"),
 )));

 // ─── 大会運営ガイド (5ステップの導線) #195 ───
 if (!A.entryOnly) panel.appendChild(A.renderFlowGuide(t));

 // ─── トーナメント表 (Excel/PDF 取込) ───
 if (!A.entryOnly) panel.appendChild(h("div", { className: "card" },
 h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "トーナメント表 (取込)"),
 h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn btn-sm",
   onClick: () => O.openImportChooser(t.id) }, "Excelから取り込む"),
 h("button", { className: "btn btn-sm btn-ghost",
   onClick: () => A.openManualMatchCreate(t) }, "試合追加"),
 ),
 ),
 h("div", { className: "text-sm text-sub" },
 (t.matches || []).length + " 試合 ・ 取込テンプレ / 標準Excel / PDF に対応"),
 ));

 // ─── 進行管理 ───
 if (!A.entryOnly) panel.appendChild(h("div", { className: "card" },
 h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "進行管理 (LIVE)"),
 h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn btn-sm",
 onClick: () => A.openOperations(t.id) }, "進行管理を開く"),
 h("a", { className: "btn btn-sm btn-ghost",
 href: "/viewer/live/?t=" + encodeURIComponent(t.id), target: "_blank" },
 "観戦ビュー"),
 h("button", { className: "btn btn-sm btn-ghost",
   onClick: () => A.downloadMatchCards(t) }, "対戦票 (審判用)"),
 ),
 ),
 h("div", { className: "text-sm text-sub" },
 t.status === "ongoing" ? "進行中" : "未開始" +
 " ・ 試合呼出 / コート割当 / 審判アサイン / 結果入力"),
 ));

 // ─── ★ Step 1-3 統合: 申込フォーム / 抽選番号 / 名簿 ───
 if (!A.entryOnly) panel.appendChild(A.renderEntrantsSection(t));

 // ─── 申込フォーム (公開URL + 設定) ───
 panel.appendChild(h("div", { className: "card",
   style: { background: "linear-gradient(135deg,#fef3c7 0%,#fef9c3 100%)",
            borderLeft: "4px solid #fbbf24" } },
 h("div", { className: "card-head", style: { flexWrap: "wrap", gap: "8px" } },
 h("div", { className: "card-title", style: { color: "#78350f", whiteSpace: "nowrap" } },
   "公開申込フォーム"),
 h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn btn-sm",
   onClick: () => A.openEntryFormGenerator(t) }, "フォーム設定 / 埋込コード"),
 h("button", { className: "btn btn-sm btn-ghost",
   onClick: () => window.open(`/entry/${t.id}`, "_blank") }, "プレビュー"),
 h("button", { className: "btn btn-sm btn-ghost",
   onClick: async () => {
     try {
       await navigator.clipboard.writeText(
         `${A.publicOrigin()}/entry/${t.id}`);
       toast("URLをコピーしました", "ok");
     } catch { toast("コピー失敗", "err"); }
   } }, "URLコピー"),
 ),
 ),
 h("div", { className: "text-sm", style: { color: "#78350f", lineHeight: "1.7" } },
   "公開URL: ",
   h("code", { style: { background: "#fff", padding: "2px 6px",
     borderRadius: "3px", fontSize: "11px", border: "1px solid #fbbf24" } },
     `${A.publicOrigin() || location.origin}/entry/${t.id}`),
   h("br", {}),
   "状態: ",
   t.entries_open && !t.entry_closed_reason
     ? h("strong", { style: { color: "#15803d" } }, "● 受付中")
     : h("strong", { style: { color: "#dc2626" } }, t.entry_closed_reason || "○ 停止中"),
   t.entry_deadline ? ` / 締切: ${t.entry_deadline}` : "",
 ),
 ));

 // ─── 試合一覧 (折りたたみ・補助) ───
 if (!A.entryOnly && t.matches && t.matches.length) {
   panel.appendChild(A.renderMatchListSection(t));
 }
 },

 // ─── 大会運営ガイド: 申込→集計→名簿→トーナメント→運営 の5ステップ導線 (#195) ───
 renderFlowGuide(t) {
 const matches = (t.matches || []).length;
 const card = h("div", { className: "card flow-guide" });
 card.appendChild(h("div", { className: "flow-guide-head" },
   h("div", { className: "flow-guide-title" }, "大会の進め方ガイド"),
   h("div", { className: "flow-guide-sub" }, "① 申込フォーム → ② 申込確認 → ③ 名簿 → ④ トーナメント → ⑤ 運営")));
 const steps = h("div", { className: "flow-steps" });
 card.appendChild(steps);

 const chip = (txt, cls) => h("span", { className: "flow-chip " + (cls || "todo") }, txt);
 const mk = (n, title, hint, statusEl, actions) => {
   const el = h("div", { className: "flow-step", dataset: { step: String(n) } },
     h("div", { className: "flow-step-num" }, String(n)),
     h("div", { className: "flow-step-main" },
       h("div", { className: "flow-step-title" }, title),
       h("div", { className: "flow-step-hint" }, hint),
       h("div", { className: "flow-step-status" }, statusEl),
       h("div", { className: "flow-step-actions" }, ...actions.filter(Boolean))));
   steps.appendChild(el);
   return el;
 };
 const openOps = () => A.openOperations(t.id);
 if (/^kushiro_league_/.test(t.template_id) || /(?:くしろ|釧路)リーグ/.test(t.name)) {
   steps.appendChild(h("button", { className:"btn", onClick:()=>window.openKushiro(t.id) }, "くしろリーグ　編成・結果"));
 }
 // 取込は精度100%を保証できない(番号アンカー方式)ため、取込直後にすぐ手直しできる導線を
 // 常設する。進行管理へ切替→大会選択→データ読込を待って罫線編集モーダルを開く(#機能B)。
 const openBracketEdit = async () => {
   await openOps();
   if (A.activeTab === "operations" && O.state?.tournament.id === t.id) O.openVisualBracket();
 };

 const s1 = t.entries_open && !t.entry_closed_reason ? chip("● 受付中", "ok") : chip("受付停止 / 未設定", "warn");
 mk(1, "申込フォームを作る・公開",
   "申込の公開URLを確認し、受付ON/OFFと締切を設定。", s1, [
   h("button", { className: "btn btn-sm", onClick: () => A.openEntryFormGenerator(t) }, "フォーム設定"),
   h("button", { className: "btn btn-sm btn-ghost", onClick: () => window.open(`/entry/${t.id}`, "_blank") }, "プレビュー"),
 ]);

 const s2 = chip("確認中…", "");
 mk(2, "申込を確認する",
   "届いた申込を一覧で確認・承認します。", s2, [
   h("button", { className: "btn btn-sm", onClick: () => { A._entriesTid = t.id; A.showTab("entries"); } }, "申込一覧を見る"),
 ]);

 const s3 = chip("確認中…", "");
 mk(3, "名簿を作る（抽選番号・確認）",
   "申込Excelを取込み、抽選番号を付与。重複・所属相違をチェックして名簿確定。", s3, [
   h("button", { className: "btn btn-sm", onClick: () => O.openImportChooser(t.id) }, "Excelから取り込む"),
   h("button", { className: "btn btn-sm",
     style: { background: "#fef3c7", color: "#78350f", borderColor: "#fbbf24" },
     onClick: () => A.openDrawNumberDialog(t) }, "抽選番号 付与"),
   h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openEntrantsTab(t.id) }, "名簿を編集"),
 ]);

 const s4 = matches > 0 ? chip(matches + "試合 作成済", "ok") : chip("未作成", "todo");
 mk(4, "トーナメント表を作る",
   "取り込んだ名簿からトーナメント表を自動で作成します。組合せが決まっているExcel/PDFの取込も可。", s4, [
   h("button", { className: "btn btn-sm", onClick: () => { O.tournamentId = t.id; O.autoCreateAllBrackets(); } }, "名簿から一括作成"),
   matches > 0 ? h("button", { className: "btn btn-sm",
     style: { background: "#fef3c7", color: "#78350f", borderColor: "#fbbf24" },
     title: "Excel取込やシード配置は読み取り誤りが起きうるため、表を見ながら罫線をドラッグ/タップで直せます",
     onClick: () => openBracketEdit() }, "表を確認・修正") : null,
   h("button", { className: "btn btn-sm btn-ghost", onClick: () => openOps() }, "進行管理で作る/編集"),
   h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openImportChooser(t.id) }, "組合せ表を取込(稀)"),
 ]);

 const s5 = t.status === "ongoing" ? chip("● 進行中", "ok")
   : (t.status === "completed" ? chip("終了", "done")
   : (matches > 0 ? chip("準備OK", "warn") : chip("未開始", "todo")));
 mk(5, "大会を運営（LIVE）",
   "試合呼出・コート割当・審判・結果入力。トーナメント表もここで補正。観戦ビューを共有。", s5, [
   h("button", { className: "btn btn-sm", onClick: openOps }, "進行管理を開く"),
   h("a", { className: "btn btn-sm btn-ghost",
     href: `/viewer/live/?t=${encodeURIComponent(t.id)}`, target: "_blank" }, "観戦ビュー"),
 ]);

 // 完了判定・現在地ハイライト (件数は非同期取得)
 const mark = (n, klass) => steps.querySelector(`.flow-step[data-step="${n}"]`)?.classList.add(klass);
 (async () => {
   let entries = [], entrantTotal = 0;
   try { entries = await api.get(`/api/tournaments/${t.id}/entries`) || []; } catch (e) {}
   try {
     const st = await api.get(`/api/tournaments/${t.id}/entrants/stats`) || {};
     entrantTotal = Object.values(st).reduce((a, e) => a + (e.total || 0), 0);
   } catch (e) {}
   s2.textContent = entries.length ? (entries.length + "件 申込") : "申込なし";
   s2.className = "flow-chip " + (entries.length ? "ok" : "todo");
   s3.textContent = entrantTotal ? (entrantTotal + "名 登録") : "名簿なし";
   s3.className = "flow-chip " + (entrantTotal ? "ok" : "todo");
   const done = { 1: !!t.entries_open, 2: entries.length > 0, 3: entrantTotal > 0,
     4: matches > 0, 5: t.status === "completed" };
   [1, 2, 3, 4, 5].forEach(n => { if (done[n]) mark(n, "done"); });
   const cur = [1, 2, 3, 4, 5].find(n => !done[n]) || 5;
   mark(cur, "active");
 })();

 return card;
 },

 // ─── 試合一覧 (折りたたみ・補助) ───
 renderMatchListSection(t) {
 const listCard = h("details", { className: "card",
   style: { padding: "0", marginTop: "12px" } });
 listCard.appendChild(h("summary", {
   style: { padding: "10px 14px", cursor: "pointer", fontWeight: 700,
     fontSize: "13px", listStyle: "none" } },
   "試合一覧 (" + t.matches.length + " 試合)・クリックで開閉"));
 const matchList = h("div", { style: { padding: "0 14px 10px" } });
 listCard.appendChild(matchList);
 // 遅延描画: 既定で折りたたみ。初めて開かれた時だけ全試合行を構築する
 // (大規模大会で大会詳細を開いた瞬間に数百行のDOMを作る無駄を回避)。
 let built = false;
 listCard.addEventListener("toggle", () => {
 if (built || !listCard.open) return;
 built = true;
 const groups = {};
 t.matches.forEach(m => {
 const key = (m.event || "その他") + "|" + (m.round || "その他");
 (groups[key] = groups[key] || []).push(m);
 });
 Object.entries(groups)
 .sort((a, b) => (a[1][0].round_order || 99) - (b[1][0].round_order || 99))
 .forEach(([key, ms]) => {
 const [ev, rd] = key.split("|");
 matchList.appendChild(h("div", { className: "round-header mt-3",
   style: { borderRadius: "6px" } },
   h("span", {}, `${ev} / ${rd}`),
   h("span", { className: "round-header-date" }, `${ms.length}試合`)));
 ms.forEach(m => matchList.appendChild(A.renderMatchRow(m)));
 });
 });
 return listCard;
 },

 // ─── 観戦ビュー共有 (QR等) ───

 // ─── 申込管理セクション ───────────────────────────
 // ── 出場選手セクション (大会内に内包) ──
 // ── 申込フォーム セクション (scheduled / preparation 大会用) ──

 // ─── 領収書発行マネージャー ───
 // 任意入力 (空フォーム) で個別発行
 async openReceiptManager(t) {
   const body = h("div", {},
     h("div", { className: "text-sm mb-3",
       style: { padding: "10px 14px", background: "#eff6ff",
         borderLeft: "3px solid #2563eb", borderRadius: "0 4px 4px 0" } },
       "領収書をブラウザ上で発行・印刷できます。"),

     // ─── B. フリー入力 ───
     h("h3", { className: "text-sm font-bold mt-4 mb-2" },
       "任意入力で個別発行"),
     h("div", { className: "two-col" },
       h("div", { className: "field" },
         h("label", { className: "field-label" }, "宛名 (必須)"),
         h("input", { className: "input", id: "rcvName",
           placeholder: "例: ○○卓球クラブ" })),
       h("div", { className: "field" },
         h("label", { className: "field-label" }, "金額 (円・必須)"),
         h("input", { className: "input", id: "rcvAmount", type: "number",
           placeholder: "例: 10500" })),
     ),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "但し書き"),
       h("input", { className: "input", id: "rcvNote",
         value: t.name ? (t.name + " 参加料として") : "卓球大会 参加料として" })),
     h("div", { className: "two-col" },
       h("div", { className: "field" },
         h("label", { className: "field-label" }, "発行日"),
         h("input", { className: "input", id: "rcvDate", type: "date",
           value: new Date().toISOString().slice(0, 10) })),
       h("div", { className: "field" },
         h("label", { className: "field-label" }, "発行者"),
         h("input", { className: "input", id: "rcvIssuer",
           value: "釧路卓球協会 会長 山本 満" })),
     ),
     h("button", { className: "btn btn-sm",
       onClick: () => A.issueManualReceipt(t) }, "この内容で領収書を発行"),
   );
   const foot = h("button", { className: "btn btn-ghost",
     onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる");
   openModal("領収書 発行 / 管理", body, foot);
 },

 // フリー入力で個別領収書発行
 async issueManualReceipt(t) {
   const name = (document.getElementById("rcvName") || {}).value?.trim();
   const amount = parseInt((document.getElementById("rcvAmount") || {}).value) || 0;
   const note = (document.getElementById("rcvNote") || {}).value?.trim() || "";
   const date = (document.getElementById("rcvDate") || {}).value || new Date().toISOString().slice(0, 10);
   const issuer = (document.getElementById("rcvIssuer") || {}).value?.trim() || "釧路卓球協会 会長 山本 満";

   if (!name) return toast("宛名を入力してください", "err");
   if (amount <= 0) return toast("金額を入力してください", "err");

   const win = window.open("", "_blank");
   const dateStr = new Date(date).toLocaleDateString("ja-JP",
     { year: "numeric", month: "long", day: "numeric" });
   const no = String(Math.floor(Math.random() * 9999) + 1).padStart(4, "0");
   const html = `<!DOCTYPE html><html><head>
<meta charset="UTF-8"><title>${esc(KTTAFiles.title("領収書", t, no))}</title>
<style>
  body { font-family: "Hiragino Mincho ProN", "Yu Mincho", serif;
    padding: 40px; background: #f9f9f9; }
  .receipt { background: #fff; border: 2px solid #1c1917; padding: 40px 50px;
    max-width: 600px; margin: 0 auto; }
  h1 { text-align: center; font-size: 36px; margin-bottom: 30px;
    border-bottom: 3px double #1c1917; padding-bottom: 15px;
    letter-spacing: 0.4em; }
  .row { display: flex; justify-content: space-between; align-items: center;
    padding: 12px 0; border-bottom: 1px dashed #999; margin-bottom: 8px; }
  .row .lbl { font-size: 14px; color: #555; min-width: 100px; }
  .row .val { font-size: 20px; flex: 1; text-align: right; }
  .amt { font-size: 32px !important; font-weight: 700; color: #b91c1c; }
  .issuer { text-align: right; margin-top: 40px; font-size: 16px;
    padding-top: 20px; border-top: 1px solid #ccc; }
  .footer-text { text-align: center; margin-top: 20px; color: #666;
    font-size: 13px; letter-spacing: 0.2em; }
  @media print { body { padding: 0; background: #fff; } .no-print { display: none; } }
</style></head><body>
<div class="no-print" style="text-align:center;margin-bottom:20px">
  <button onclick="window.print()" style="padding:12px 28px;background:#1e2a4a;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-weight:700">印刷</button>
  <button onclick="window.close()" style="padding:12px 28px;margin-left:8px">閉じる</button>
</div>
<div class="receipt">
  <h1>領収書</h1>
  <div class="row"><span class="lbl">No.</span><span class="val">#${no}</span></div>
  <div class="row"><span class="lbl">発行日</span><span class="val">${esc(dateStr)}</span></div>
  <div class="row"><span class="lbl">宛名</span><span class="val" style="font-weight:700">${esc(name)} 様</span></div>
  <div class="row"><span class="lbl">金額</span><span class="val amt">¥ ${amount.toLocaleString("ja-JP")} -</span></div>
  <div class="row"><span class="lbl">但し</span><span class="val">${esc(note)}</span></div>
  <div class="issuer">${esc(issuer)} 　(印)</div>
  <p class="footer-text">上 記 の 通 り 領 収 い た し ま し た</p>
</div>
</body></html>`;
   win.document.write(html);
   win.document.close();
   toast("領収書を新しいタブで開きました", "ok");
 },

 // ── 観戦ビュー共有セクション (参加者・保護者向けライブ) ──
 renderLiveViewerSection(t) {
 const card = h("div", { className: "card",
 style: { borderLeft: "4px solid #ef4444", background: "#fef2f2" } });
 const liveUrl = A.publicOrigin() + "/viewer/live/?t=" + encodeURIComponent(t.id);
 card.appendChild(h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "観戦ビュー / リアルタイム共有"),
 h("div", { className: "flex gap-2" },
 h("button", { className: "btn btn-sm",
 onClick: () => A.openLiveShareDialog(t) }, "QR / URL 共有"),
 h("a", { className: "btn btn-sm btn-ghost",
 href: liveUrl, target: "_blank" }, "観戦ビューを開く"),
 ),
 ));
 card.appendChild(h("div", { className: "text-sm text-sub mb-2" },
 "会場外からも参加者・保護者がコート配置と進行状況をリアルタイムで確認できます。" +
 "下記URLまたはQRコードを共有してください (誰でも閲覧可能、編集はできません)。"));
 card.appendChild(h("div", {
 style: { padding: "8px 12px", background: "#0f172a", color: "#e2e8f0",
 borderRadius: "4px", fontFamily: "monospace", fontSize: "12px",
 wordBreak: "break-all" }
 }, liveUrl));
 return card;
 },

 // ── 観戦ビュー共有ダイアログ (QRコード付き) ──
 openLiveShareDialog(t) {
 const url = A.publicOrigin() + "/viewer/live/?t=" + encodeURIComponent(t.id);
 const qrUrl = "/api/qr.svg?size=280&text=" + encodeURIComponent(url);

 const body = h("div", { style: { textAlign: "center" } },
 h("div", { className: "text-sm mb-3",
 style: { padding: "10px 14px", background: "#fef2f2",
 borderLeft: "3px solid #ef4444", borderRadius: "0 4px 4px 0",
 textAlign: "left" } },
 "このQRコードまたはURLを参加者・保護者にお知らせください。" +
 "スマートフォンからコート配置・進行中試合・直近結果がリアルタイムで確認できます。"),
 h("img", { src: qrUrl, width: 280, height: 280,
 alt: "QRコード", style: { display: "block", margin: "10px auto" } }),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "観戦ビュー URL"),
 h("input", { className: "input", value: url, readOnly: "",
 id: "liveShareUrlInput",
 onClick: (e) => e.target.select(),
 style: { fontFamily: "monospace", fontSize: "12px" } }),
 ),
 h("div", { className: "text-sm text-sub mt-2",
 style: { textAlign: "left" } },
 "■ 観戦ビューで表示される内容:",
 h("ul", { style: { margin: "6px 0 0 18px", padding: 0,
 fontSize: "12px", lineHeight: "1.7" } },
 h("li", {}, "コート配置 (進行中のコートはアニメーション表示)"),
 h("li", {}, "進行中の試合 (選手名・所属・審判)"),
 h("li", {}, "コート待ちの試合一覧"),
 h("li", {}, "進行統計 (進行中/次/待機/終了)"),
 h("li", {}, "選手名・所属での検索"),
 h("li", {}, "大画面モード (本部での表示用)"),
 )),
 );

 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn",
 onClick: () => {
 navigator.clipboard?.writeText(url).then(() => {
 toast("URLをコピーしました", "ok");
 }).catch(() => {
 const inp = document.getElementById("liveShareUrlInput");
 if (inp) { inp.select(); document.execCommand("copy"); }
 toast("URLをコピーしました", "ok");
 });
 } }, "URLをコピー"),
 h("a", { className: "btn btn-ghost",
 href: qrUrl, target: "_blank", download: KTTAFiles.file("観戦QR", t, "svg") },
 "QR画像を保存"),
 h("button", { className: "btn btn-ghost",
 onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"),
 );
 openModal(`観戦ビュー共有: ${t.name}`, body, foot);
 },

 // ── 申込フォーム生成ダイアログ ──
 // 種目ごとの参加区分(年代別など・区分ごと料金)を編集する子モーダル。
 // openModal はスタック式なので、閉じるときは closest(".modal-bg") で自分だけを消す(親を消さない)。
 openEntryCategoriesEditor(ev, tourn, onDone) {
   const cats = Array.isArray(ev.entry_categories) ? ev.entry_categories.map(c => ({ ...c })) : [];
   const isDoubles = ev.type === "doubles";
   // 年齢自動判定の基準日は大会年度の4/1(大会日付=YYYY-MM-DD から算出)。日付が未確定だと年齢判定できない。
   const dateOk = /^\d{4}-\d{2}-\d{2}/.test(String((tourn && tourn.date) || ""));
   const age = { on: !!(ev.age_check && ev.age_check.mode === "birthdate"),
                 consent: (ev.age_check && ev.age_check.consent_age != null) ? ev.age_check.consent_age : "" };
   const listBox = h("div", {});
   const numInput = (get, set, ph, w) => h("input", { className: "input", type: "number", inputmode: "numeric",
     style: { width: (w || 66) + "px", padding: "6px 8px", fontSize: "13px", textAlign: "right" },
     value: get(), placeholder: ph, onInput: (e) => set(e.target.value === "" ? "" : (parseInt(e.target.value) || 0)) });
   const render = () => {
     clear(listBox);
     if (!cats.length) {
       listBox.appendChild(h("div", { className: "text-xs text-sub", style: { padding: "8px 0" } },
         "区分は未設定です。中高生別料金がある種目は自動で 一般/中学生/高校生 が表示されます。年代別など独自の区分はここで定義してください。"));
     }
     cats.forEach((c, i) => {
       const row = [
         h("input", { className: "input", style: { flex: "1 1 130px", padding: "6px 8px", fontSize: "13px" }, value: c.label || "", placeholder: "区分名 (例: フィフティ)",
           onInput: (e) => { c.label = e.target.value; } }),
         h("input", { className: "input", style: { width: "94px", padding: "6px 8px", fontSize: "13px" }, value: c.short || "", placeholder: "短縮",
           onInput: (e) => { c.short = e.target.value; } }),
         numInput(() => (c.fee_override != null && c.fee_override !== "") ? c.fee_override : "", v => c.fee_override = v, "料金", 76),
       ];
       if (age.on) {
         row.push(numInput(() => (c.min_age != null && c.min_age !== "") ? c.min_age : "", v => c.min_age = v, (isDoubles && c.combined) ? "計≧" : "≧歳"));
         row.push(numInput(() => (c.max_age != null && c.max_age !== "") ? c.max_age : "", v => c.max_age = v, (isDoubles && c.combined) ? "計≦" : "≦歳"));
         if (isDoubles) row.push(h("label", { style: { fontSize: "12px", display: "flex", alignItems: "center", gap: "3px" } },
           h("input", { type: "checkbox", checked: c.combined ? "" : null, onChange: (e) => { c.combined = e.target.checked; render(); } }), "合計"));
       }
       row.push(h("button", { className: "btn btn-sm btn-danger", style: { padding: "4px 8px" }, onClick: () => { cats.splice(i, 1); render(); } }, "削除"));
       listBox.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginBottom: "6px" } }, ...row));
     });
   };
   render();
   const addCat = (label, short, min) => { cats.push({ label: label || "新区分", short: short || "", fee_override: "", min_age: (min != null ? min : ""), max_age: "" }); render(); };
   const ageBox = h("div", { style: { padding: "10px 12px", background: "var(--bg)", borderRadius: "8px", marginBottom: "10px" } },
     h("label", { style: { display: "flex", alignItems: "center", gap: "8px", fontSize: "13px", fontWeight: "bold", cursor: "pointer" } },
       h("input", { type: "checkbox", checked: age.on ? "" : null, onChange: (e) => { age.on = e.target.checked; render(); } }),
       "生年月日で年齢を自動判定する(基準日 = 大会年度の4月1日)"),
     h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
       "ONにすると申込フォームに生年月日入力が出て、各区分の対象年齢(≧歳/≦歳)で出場資格を自動チェックします。" + (isDoubles ? "「合計」で2人の合計年齢判定。" : "")),
     (age.on && !dateOk) ? h("div", { style: { marginTop: "6px", padding: "6px 8px", background: "#fef2f2", border: "1px solid #dc2626", borderRadius: "5px", fontSize: "12px", color: "#991b1b" } },
       "注意: 大会日付が未設定/YYYY-MM-DD形式でないため、年齢判定の基準日を算出できません。大会日付を設定してください(この状態では年齢制限種目の申込がエラーになります)。") : "",
     h("div", { style: { display: "flex", alignItems: "center", gap: "8px", marginTop: "6px", fontSize: "13px" } },
       "同意書が必要な年齢:", numInput(() => age.consent, v => age.consent = v, "例90", 66), "歳以上(空欄=不要)"));
   const body = h("div", {},
     h("div", { className: "text-xs text-sub mb-2" },
       "「" + (ev.name || "種目") + "」の参加区分。申込者はこの中から1つ選びます。料金は区分ごとに変えられます(空欄=種目の一般料金)。"),
     ageBox, listBox,
     h("div", { className: "flex gap-2 mt-2", style: { flexWrap: "wrap" } },
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => addCat("", "") }, "+ 区分を追加"),
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => { cats.length = 0; addCat("ホープス", "ホープス"); addCat("カブ", "カブ"); addCat("バンビ", "バンビ"); } }, "小学(ホープス/カブ/バンビ)"),
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => { cats.length = 0; addCat("一般", "一般"); addCat("中学生", "中学"); addCat("高校生", "高校"); addCat("小学生", "小学"); } }, "学種(一般/中/高/小)"),
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => { age.on = true; cats.length = 0; addCat("フィフティ", "50代", 50); addCat("シックスティ", "60代", 60); addCat("セブンティ", "70代", 70); render(); } }, "マスターズ(50/60/70)")));
   const foot = h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
     h("button", { className: "btn", style: { background: "#15803d", color: "#fff" },
       onClick: (e) => {
         const clean = cats.filter(c => (c.label || "").trim()).map(c => {
           const o = { label: String(c.label).trim().slice(0, 60), short: String(c.short || "").trim().slice(0, 30),
             fee_override: (c.fee_override === "" || c.fee_override == null) ? "" : Math.max(0, parseInt(c.fee_override) || 0) };
           if (age.on) {
             if (c.min_age !== "" && c.min_age != null) o.min_age = Math.max(0, Math.min(150, parseInt(c.min_age) || 0));
             if (c.max_age !== "" && c.max_age != null) o.max_age = Math.max(0, Math.min(200, parseInt(c.max_age) || 0));
             if (isDoubles && c.combined) o.combined = true;
           }
           return o;
         });
         if (clean.length) ev.entry_categories = clean; else delete ev.entry_categories;
         if (age.on) { ev.age_check = { mode: "birthdate" }; if (age.consent !== "" && age.consent != null) ev.age_check.consent_age = parseInt(age.consent) || 0; }
         else delete ev.age_check;
         if (onDone) onDone();
         toast("参加区分を反映しました(「サーバーに保存」で確定)", "ok");
         e.target.closest(".modal-bg")?.remove();
       } }, "この種目に適用"),
     h("button", { className: "btn btn-ghost", onClick: (e) => e.target.closest(".modal-bg")?.remove() }, "キャンセル"));
   openModal("参加区分の設定: " + (ev.name || ""), body, foot);
 },

 // 申込後の変更履歴(申込者・本部による修正、取消、種目追加。入金・料金改定は過去の記録のみ表示)。
 // 「言った/言わない」を避けるため、誰が・いつ・何を・なぜ を残している。連絡先は項目名だけ。
 async openEntryChanges(t) {
   const r = await api.get(`/api/tournaments/${t.id}/entry-changes`);
   const items = (r && r.items) || [];
   const KIND = { cancel: ["取消", "#fef3c7", "#92400e"], replace: ["差替", "#e0e7ff", "#3730a3"],
     edit: ["修正", "#e0e7ff", "#3730a3"], restore: ["取消戻し", "#dcfce7", "#166534"],
     contact: ["連絡先", "#f1f5f9", "#334155"], options: ["数量", "#f1f5f9", "#334155"],
     payment: ["入金", "#dcfce7", "#166534"], reprice: ["料金改定", "#fee2e2", "#991b1b"],
     add: ["種目追加", "#dcfce7", "#166534"], delete: ["削除", "#fee2e2", "#991b1b"] };
   const body = h("div", {});
   if (!items.length) {
     body.appendChild(h("div", { className: "text-sm text-sub", style: { padding: "18px 4px", lineHeight: "1.8" } },
       "まだ変更はありません。",
       h("br"),
       "申込者は控えメールの申込番号から、締切前に限り申込内容を修正できます。本部は「申込の一覧」から締切後も修正できます。"));
   } else {
     const tbl = h("table", { className: "tbl", style: { minWidth: "720px" } });
     tbl.appendChild(h("thead", {}, h("tr", {},
       h("th", { style: { width: "140px" } }, "日時"),
       h("th", { style: { width: "80px" } }, "種別"),
       h("th", { style: { minWidth: "120px" } }, "団体"),
       h("th", { style: { minWidth: "130px" } }, "種目"),
       h("th", { style: { minWidth: "220px" } }, "内容"),
       h("th", { style: { minWidth: "110px" } }, "理由"),
       h("th", { style: { width: "64px" } }, "実施者"))));
     const tb = h("tbody", {});
     items.forEach(it => {
       const k = KIND[it.kind] || [it.kind, "#f1f5f9", "#334155"];
       tb.appendChild(h("tr", {},
         h("td", { className: "text-xs" }, it.created_at || ""),
         h("td", {}, h("span", { className: "badge",
           style: { background: k[1], color: k[2], padding: "2px 8px", borderRadius: "10px", fontSize: "11px", fontWeight: "700", whiteSpace: "nowrap" } }, k[0])),
         h("td", { className: "text-sm" }, it.sub_team_name || "—"),
         h("td", { className: "text-sm" }, it.event || "—"),
         h("td", { className: "text-sm" }, it.summary || ""),
         h("td", { className: "text-xs text-sub" }, it.reason || "—"),
         h("td", { className: "text-xs text-sub" }, it.actor === "admin" ? "本部" : "申込者")));
     });
     tbl.appendChild(tb);
     body.appendChild(h("div", { style: { overflowX: "auto" } }, tbl));
     body.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "10px", lineHeight: "1.7" } },
       "組合せ作成後の選手の入替は、ここではなく「表を編集」(当日修正)で行ってください。"));
   }
   openModal(`変更履歴 — ${t.name}`, body,
     h("button", { className: "btn btn-ghost", onClick: (e) => e.target.closest(".modal-bg")?.remove() }, "閉じる"), { size: "lg" });
 },

 // 申込の一覧: 申込ごとの出場件数・別団体との重複を一覧し、修正をここから行う。
 // 金銭の収受(参加料・入金)は協会が別で管理するので扱わない(オーナー方針 2026-11-03)。
 async openSubmissionList(t) {
   const body = h("div", {});
   let bg = null;
   // 絞り込み(再読込しても保つ)。当日受付では「団体名で探す」が最も使われる
   let q = "", filt = "all";
   const FILTERS = [["all", "すべて"], ["cross", "別団体と重複"]];
   const match = (r) => {
     if (q && !((r.team_name || "") + " " + (r.contact_name || "")).includes(q)) return false;
     if (filt === "cross") return r.cross_dup > 0;
     return true;
   };
   // 受付用のCSV(Excelで開けるようBOM付き)。電話・メールは含めない
   const saveCSV = (d) => {
     const head = ["団体名", "申込責任者", "確定出場", "承認待ち", "取消・却下", "別団体と重複", "受付", "最終修正"];
     const rows = [head].concat(d.rows.map(r => [r.team_name, r.contact_name, r.entries, r.pending || 0, r.cancelled || 0, r.cross_dup || 0,
       r.created_at || "", r.updated_at || ""]));
     downloadCSV(KTTAFiles.file("申込一覧", t, "csv"), rows);
   };
   const load = async () => {
     body.replaceChildren(h("div", { className: "text-sub", style: { padding: "12px" } }, "読み込み中…"));
     const d = await api.get(`/api/tournaments/${t.id}/submissions`);
     if (!d || d.error) { body.replaceChildren(h("div", { className: "text-sm", style: { color: "#b91c1c" } }, (d && d.error) || "読み込めませんでした")); return; }
     const parts = [];
     const crossRows = d.rows.filter(r => r.cross_dup > 0);
     const live = d.rows.reduce((s, r) => s + (r.entries || 0), 0);
     parts.push(h("div", { className: "text-sm", style: { marginBottom: "10px" } },
       `申込原本 ${d.rows.length}件・確定出場 ${d.totals?.confirmed ?? live}件・承認待ち ${d.totals?.pending ?? 0}件`,
       crossRows.length ? h("span", { style: { color: "#991b1b", fontWeight: "700", marginLeft: "10px" } }, `別団体と重複の疑い ${crossRows.length}団体`) : null));
     if (d.unlinked) {
       parts.push(h("div", { className: "text-xs text-sub", style: { marginBottom: "10px" } },
         `申込フォームを通らずに登録された出場が ${d.unlinked}件あります（この一覧には出ません）。`));
     }
     // Google スプレッドシートへの控え(設定されているときだけ出す)。失敗しても申込は受け付けている。
     const bk = await api.get(`/api/tournaments/${t.id}/sheet-backup`).catch(() => null);
     if (bk && bk.enabled) {
       const bad = (bk.failed || 0) + (bk.pending || 0) + (bk.sending || 0) + (bk.missing || 0);
       parts.push(h("div", { className: "text-xs", style: { marginBottom: "10px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center",
         color: bad ? "#92400e" : "#166534" } },
         h("span", { style: { fontWeight: "700" } }, bad ? `スプレッドシートの控え: 未送信 ${bad}件` : `スプレッドシートの控え: すべて送信済み(${bk.ok || 0}件)`),
         bad ? h("span", { className: "text-sub" }, "申込は本部に保存されています。" +
           (bk.sending ? `送信中 ${bk.sending}件。` : "") + (bk.deferred ? `自動再試行待ち ${bk.deferred}件。` : "") +
           (bk.missing ? `控え未作成 ${bk.missing}件。` : "") +
           (bk.legacy ? "以前の送信結果が未確認の控えは、内容を確認してから再送してください。" : "") +
           (bk.last_error ? "(" + bk.last_error + ")" : "")) : null,
         bad ? h("button", { className: "btn btn-sm", onClick: async (e) => {
           e.target.disabled = true;
           const r = await api.post(`/api/tournaments/${t.id}/sheet-backup/resend`, {});
           if (r && r.error) toast(r.error, "err");
           else if (r.queued) toast("控えの送信を予約しました。送信結果はこの欄で確認してください。", "ok");
           else toast(`控えを再送: 成功 ${r.succeeded}件` + (r.failed ? `・失敗 ${r.failed}件` : ""), r.failed ? "err" : "ok");
           load();
         } }, "未送信を再送する") : null));
     }
     const search = h("input", { className: "input", type: "search", placeholder: "団体名・責任者で探す", value: q,
       style: { flex: "1 1 180px", minWidth: "0" } });
     const tbWrap = h("div", {});
     search.addEventListener("input", () => { q = search.value.trim(); drawRows(); });
     const chips = h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
       ...FILTERS.map(([v, l]) => h("button", { className: "btn btn-sm" + (filt === v ? "" : " btn-ghost"), onClick: () => { filt = v; load(); } },
         l + (v === "cross" && crossRows.length ? `（${crossRows.length}）` : ""))));
     parts.push(h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "8px" } },
       search, chips,
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => saveCSV(d) }, "CSVで保存")));
     parts.push(tbWrap);
     const rowsTable = () => {
       const tbl = h("table", { className: "tbl", style: { minWidth: "600px" } });
       tbl.appendChild(h("thead", {}, h("tr", {},
         h("th", {}, "団体"), h("th", { style: { textAlign: "right" } }, "確定出場"), h("th", {}, "注意"),
         h("th", {}, ""))));
       const tb = h("tbody", {});
       const shownRows = d.rows.filter(match);
       shownRows.forEach(r => {
         tb.appendChild(h("tr", {},
           h("td", { className: "text-sm" }, h("b", {}, r.team_name || "(団体名なし)"), h("div", { className: "text-xs text-sub" }, (r.contact_name || "") + (r.updated_at ? "・修正 " + r.updated_at : ""))),
           h("td", { className: "text-sm", style: { textAlign: "right" } }, r.entries + "件" + (r.pending ? `（承認待ち${r.pending}）` : "") + (r.cancelled ? `（取消・却下${r.cancelled}）` : "")),
           h("td", { className: "text-xs" }, r.cross_dup
             ? h("span", { style: { color: "#991b1b", fontWeight: "700" }, title: "出場一覧の赤い印で相手の団体と種目を確認できます" }, `別団体と重複 ${r.cross_dup}件`)
             : "—"),
           h("td", { style: { whiteSpace: "nowrap" } },
             h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openSubmissionEdit(t, r.submission_id, load) }, "修正"))));
       });
       if (!d.rows.length) tb.appendChild(h("tr", {}, h("td", { colSpan: 4, className: "text-sub text-sm" }, "申込フォームからの申込はまだありません")));
       else if (!shownRows.length) tb.appendChild(h("tr", {}, h("td", { colSpan: 4, className: "text-sub text-sm" }, "条件に合う申込はありません")));
       tbl.appendChild(tb);
       return h("div", { style: { overflowX: "auto" } }, tbl);
     };
     const drawRows = () => tbWrap.replaceChildren(rowsTable());
     drawRows();
     body.replaceChildren(...parts);
   };

   bg = openModal(`申込の一覧 — ${t.name}`, body, h("div", { className: "flex gap-2" },
     h("button", { className: "btn btn-ghost", onClick: () => A.openEntryChanges(t) }, "変更履歴"),
     h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "閉じる")), { size: "lg" });
   load();
 },

 // 選手の照合(案A): 申込の氏名・ふりがなを選手DBと突き合わせた結果。漢字とふりがなの両方が
 // 一致した人は自動で付いている。要確認・新規候補だけを人が判断する(統合・確定は人の承認)。
 async openPlayerMatch(t) {
   const body = h("div", {});
   let bg = null, filt = "todo";
   const ST = { matched: ["自動で一致", "#166534"], review: ["要確認", "#92400e"], new: ["新規候補", "#1e40af"],
     linked: ["確認済み", "#166534"], created: ["新規登録済み", "#166534"], dismissed: ["照合しない", "#57534e"] };
   const act = async (it, action, playerId, btn) => {
     if (btn) btn.disabled = true;
     const r = await api.post(`/api/entrants/${it.entrant_id}/player-match`, { slot: it.slot, action, player_id: playerId || "" });
     if (!r || r.error) { toast((r && r.error) || "保存できませんでした", "err"); if (btn) btn.disabled = false; return; }
     toast(action === "create" ? `新規登録しました（選手番号 ${r.player?.player_no || ""}）`
       : action === "link" ? "選手に付けました" : action === "dismiss" ? "照合しない扱いにしました" : "やり直せる状態に戻しました", "ok");
     load();
   };
   const personCell = (it) => h("td", { className: "text-sm" },
     h("b", {}, it.name || "(氏名なし)"),
     h("div", { className: "text-xs text-sub" }, [it.furigana || "ふりがな未記入", it.team, it.region].filter(Boolean).join("・")
       + (it.first_time === "yes" ? "・初めて出場" : it.first_time === "no" ? "・出場したことがある" : "")));
   const opsCell = (it) => {
     const td = h("td", { className: "text-xs" });
     if (it.status === "review" || it.status === "new") {
       const list = h("div", { style: { display: "grid", gap: "4px", marginBottom: "6px" } });
       (it.candidates || []).forEach(c => {
         const b = h("button", { className: "btn btn-sm btn-ghost", style: { justifyContent: "flex-start", textAlign: "left" },
           title: "この選手と同じ人として付けます。違う表記は別名として残り、次から自動で一致します" },
           `${c.name}（${c.furigana || "読み未登録"}）${c.team ? "・" + TT.playerTeamLabel(c) : ""}${c.player_no ? "・No." + c.player_no : ""}　${c.reason}`);
         b.addEventListener("click", () => act(it, "link", c.player_id, b));
         list.appendChild(b);
       });
       if (!(it.candidates || []).length) list.appendChild(h("div", { className: "text-sub" }, "似た登録はありません"));
       const nb = h("button", { className: "btn btn-sm" }, "新しい選手として登録");
       nb.addEventListener("click", () => act(it, "create", "", nb));
       const db_ = h("button", { className: "btn btn-sm btn-ghost" }, "照合しない");
       db_.addEventListener("click", () => act(it, "dismiss", "", db_));
       td.append(list, h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, nb, db_));
     } else if (it.status !== "matched") {
       const rb = h("button", { className: "btn btn-sm btn-ghost" }, "やり直す");
       rb.addEventListener("click", () => act(it, "reopen", "", rb));
       td.appendChild(rb);
     } else {
       const rb = h("button", { className: "btn btn-sm btn-ghost", title: "自動の一致を外して、人が選び直します" }, "付け直す");
       rb.addEventListener("click", () => act(it, "reopen", "", rb));
       td.appendChild(rb);
     }
     return td;
   };
   const load = async () => {
     body.replaceChildren(h("div", { className: "text-sub", style: { padding: "12px" } }, "読み込み中…"));
     const d = await api.get(`/api/tournaments/${t.id}/player-matches`);
     if (!d || d.error) { body.replaceChildren(h("div", { className: "text-sm", style: { color: "#b91c1c" } }, (d && d.error) || "読み込めませんでした")); return; }
     const s = d.summary || {};
     const todo = (s.review || 0) + (s.new || 0);
     const items = (d.items || []).filter(it => filt === "all" || it.status === "review" || it.status === "new");
     const tb = h("tbody", {});
     items.forEach(it => {
       const st = ST[it.status] || [it.status, "#57534e"];
       tb.appendChild(h("tr", {},
         h("td", { className: "text-xs" }, it.event, it.slot === "p2" ? h("div", { className: "text-sub" }, "ペアの2人目") : null),
         personCell(it),
         h("td", { className: "text-xs" }, h("span", { style: { color: st[1], fontWeight: "700" } }, st[0]),
           it.reason ? h("div", { className: "text-sub" }, it.reason) : null),
         opsCell(it)));
     });
     if (!items.length) tb.appendChild(h("tr", {}, h("td", { colSpan: 4, className: "text-sub text-sm" },
       filt === "all" ? "照合した申込はまだありません" : "確認が必要な申込はありません")));
     const tbl = h("table", { className: "tbl", style: { minWidth: "640px" } },
       h("thead", {}, h("tr", {}, h("th", {}, "種目"), h("th", {}, "申込の氏名"), h("th", {}, "状態"), h("th", {}, "判断"))), tb);
     body.replaceChildren(
       h("p", { className: "text-sm", style: { margin: "0 0 6px" } },
         `自動で一致 ${s.matched || 0}人・要確認 ${s.review || 0}人・新規候補 ${s.new || 0}人・確認済み ${(s.linked || 0) + (s.created || 0) + (s.dismissed || 0)}人`),
       h("p", { className: "text-xs text-sub", style: { margin: "0 0 10px", lineHeight: "1.6" } },
         "漢字とふりがなの両方が登録と一致した人は自動で付いています。似た登録がある人・初めて出場する人は、ここで同じ人か新しい人かを決めてください。"),
       h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" } },
         ...[["todo", `確認が必要（${todo}）`], ["all", "すべて"]].map(([v, l]) =>
           h("button", { className: "btn btn-sm" + (filt === v ? "" : " btn-ghost"), onClick: () => { filt = v; load(); } }, l))),
       h("div", { style: { overflowX: "auto" } }, tbl));
   };
   const again = h("button", { className: "btn btn-ghost", title: "選手の登録を直した後などに、未判断の申込をもう一度照らし合わせます" }, "もう一度照合");
   again.addEventListener("click", async () => {
     again.disabled = true;
     const r = await api.post(`/api/tournaments/${t.id}/player-matches/rematch`, {});
     again.disabled = false;
     if (!r || r.error) return toast((r && r.error) || "照合できませんでした", "err");
     toast(`${r.rematched}件を照合し直しました`, "ok");
     load();
   });
   // 申込された選手を選手DBへ連携する(プレビュー→適用)。統合はしない。適用の直前に自動でバックアップを取る。
   const syncBtn = h("button", { className: "btn", title: "漢字+ふりがなが一致する人は紐づけ、登録が無い人は新しく登録します。先に内容を確認できます" }, "選手DBへ連携(プレビュー)");
   syncBtn.addEventListener("click", async () => {
     syncBtn.disabled = true;
     const p = await api.get(`/api/tournaments/${t.id}/player-sync/plan`);
     syncBtn.disabled = false;
     if (!p || p.error) return toast((p && p.error) || "プレビューを作れませんでした", "err");
     const sm = p.summary || {};
     const list = (title, items, fmt) => items.length ? h("div", { style: { margin: "10px 0" } },
       h("div", { style: { fontWeight: "700", fontSize: "13px", marginBottom: "4px" } }, `${title}（${items.length}人）`),
       h("ul", { style: { margin: 0, paddingLeft: "18px", fontSize: "12.5px", lineHeight: 1.7, maxHeight: "150px", overflow: "auto" } }, ...items.slice(0, 60).map(it => h("li", {}, fmt(it)))),
       items.length > 60 ? h("div", { className: "text-xs text-sub" }, `ほか ${items.length - 60} 人`) : null) : null;
     const pb = h("div", {},
       h("p", { className: "text-sm", style: { lineHeight: 1.7 } },
         `紐づけ ${sm.link}人・新規登録 ${sm.create}人・人の判断が必要 ${sm.review}人・ふりがななしで対象外 ${sm.no_furigana}人（連携済み ${sm.already}人${sm.team_skipped ? `・団体戦 ${sm.team_skipped}件は対象外` : ""}）`),
       h("p", { className: "text-xs text-sub", style: { lineHeight: 1.6 } }, "適用すると、紐づけと新規登録だけを行います。似た名前の人・ふりがなのない人・統合(マージ)は行いません。適用の直前に、選手DBのバックアップを自動で取ります。"),
       list("紐づける", p.link || [], it => `${it.name}（${it.team || "所属なし"}）→ 登録済みの選手 ${it.player_no || ""}`),
       list("新規登録する", p.create || [], g => `${g.name}（${g.furigana}・${g.team || "所属なし"}）${g.slots.length > 1 ? ` ※${g.slots.length}件の申込を1人にまとめます` : ""}`),
       list("人の判断が必要(自動では触りません)", p.review || [], it => `${it.name}：${it.reason}`));
     const go = h("button", { className: "btn", disabled: (sm.link || sm.create) ? null : "" }, "この内容で適用する");
     const pbg = openModal("選手DBへの連携 — プレビュー", pb, h("div", { className: "flex gap-2" }, go,
       h("button", { className: "btn btn-ghost", onClick: () => pbg.remove() }, "やめる")), { size: "lg" });
     go.addEventListener("click", async () => {
       go.disabled = true;
       const r = await api.post(`/api/tournaments/${t.id}/player-sync/apply`, { expected: { link: sm.link, create: sm.create } });
       if (!r || r.error) { go.disabled = false; return toast((r && r.error) || "適用できませんでした", "err"); }
       toast(`紐づけ ${r.linked}人・新規登録 ${r.created}人を反映しました（バックアップ済み）`, "ok");
       pbg.remove(); load();
     });
   });
   bg = openModal(`選手の照合 — ${t.name}`, body, h("div", { className: "flex gap-2" },
     syncBtn, again, h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "閉じる")), { size: "lg" });
   load();
 },

 // 電話・紙などで受けた申込を受付台帳へ入れる。選手の入力は申込修正と共通の部品を使う。
 async openManualSubmission(t, onDone) {
   const path = `/api/tournaments/${t.id}/desk/manual`;
   const view = await api.get(path);
   if (!view || view.error) return toast(view?.error || "登録画面を開けませんでした", "err");
   const editor = window.KTTASubEditor;
   editor.injectCss();
   const form = h("div", {});
   editor.render(form, view, { admin: true, manual: true });
   const notice = h("p", { className: "text-sm text-sub" }, "締切後も本部で登録できます。");
   const feedback = h("div", { role: "alert", className: "text-sm" });
   // Excelで一括登録: 読み取った内容を画面で確認してから、下の「申込を登録する」と同じ口で登録する
   let bulk = null;   // 読み取り済みの { contact, add }
   const bulkBox = h("div", { style: { border: "1px solid var(--border)", borderRadius: "10px", padding: "12px", margin: "10px 0" } });
   const bulkMsg = h("div", { className: "text-sm", role: "status", style: { whiteSpace: "pre-line", marginTop: "8px", lineHeight: "1.7" } });
   const bulkRegister = h("button", { type: "button", className: "btn", hidden: true }, "この内容で登録する");
   const fileIn = h("input", { type: "file", accept: ".xlsx,.xls", style: { display: "none" }, onChange: () => {
     const f = fileIn.files && fileIn.files[0];
     if (!f) return;
     bulk = null; bulkRegister.hidden = true;
     if (f.size > 1024 * 1024) { bulkMsg.textContent = "ファイルが大きすぎます(1MBまで)。"; fileIn.value = ""; return; }
     bulkMsg.textContent = "読み込んでいます…";
     const rd = new FileReader();
     rd.onload = async () => {
       try {
         const r = await api.post(path + "-template/read", { file: String(rd.result || "") });
         fileIn.value = "";
         if (!r || r.error) { bulkMsg.textContent = (r && r.error) || "読み取れませんでした。"; return; }
         if (!r.add.length) { bulkMsg.textContent = "登録できる記入がありませんでした。テンプレートに記入してから読み込んでください。"; return; }
         if (!r.contact.team_name) { bulkMsg.textContent = "「申込者」シートの団体名が空です。団体名を書いてから読み込んでください。"; return; }
         bulk = { contact: r.contact, add: r.add };
         bulkMsg.textContent = "団体名: " + r.contact.team_name + "\n" + r.summary.map(x => x.event + " " + x.count + "件").join(" / ") +
           "\n合計 " + r.add.length + "件を登録します。" + (r.warnings.length ? "\n" + r.warnings.join("\n") : "");
         bulkRegister.hidden = false;
       } catch { bulkMsg.textContent = "通信できませんでした。"; }
     };
     rd.readAsDataURL(f);
   } });
   bulkRegister.onclick = async () => {
     if (!bulk) return;
     if (!window.confirm(bulk.contact.team_name + " の " + bulk.add.length + "件を登録します。よろしいですか？")) return;
     bulkRegister.disabled = true;
     try {
       const result = await api.post(path, { ...bulk, request_id: requestId });
       if (!result?.ok) { bulkMsg.textContent = result?.error || "登録を確認できませんでした。"; return; }
       modal.remove();
       toast("本部で " + bulk.add.length + "件を一括登録しました", "ok");
       if (onDone) onDone();
     } catch { bulkMsg.textContent = "通信を確認できませんでした。同じ内容でもう一度押してください(二重登録にはなりません)。"; }
     finally { bulkRegister.disabled = false; }
   };
   bulkBox.append(
     h("div", { style: { fontWeight: 700, marginBottom: "6px" } }, "Excelで一括登録"),
     h("div", { className: "text-sm text-sub", style: { lineHeight: "1.7" } }, "1つの団体の選手を、テンプレートに記入してまとめて登録します(氏名・ふりがな・所属・参加区分)。締切後も登録できます。"),
     h("div", { className: "flex gap-2 flex-wrap", style: { marginTop: "8px" } },
       h("button", { type: "button", className: "btn btn-sm btn-ghost", style: { minHeight: "44px" },
         onClick: () => A.downloadAuthedFile(path + "-template.xlsx", KTTAFiles.file("本部登録テンプレート", t, "xlsx")) }, "テンプレートをダウンロード"),
       h("button", { type: "button", className: "btn btn-sm", style: { minHeight: "44px" }, onClick: () => fileIn.click() }, "記入したExcelを読み込む"),
       fileIn, bulkRegister),
     bulkMsg);
   const requestId = crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
   let modal;
   const save = h("button", { type: "button", className: "btn", onClick: async () => {
     const data = editor.collect(form);
     if (!data?.contact?.team_name || !data?.add?.length) {
       feedback.textContent = "団体名を入力し、出場種目を1件以上追加してください。";
       return;
     }
     save.disabled = true;
     feedback.textContent = "";
     try {
       const result = await api.post(path, { ...data, request_id: requestId });
       if (!result?.ok) { feedback.textContent = result?.error || "登録を確認できませんでした。"; return; }
       modal.remove();
       toast("本部で申込を登録しました", "ok");
       if (onDone) onDone();
     } catch {
       feedback.textContent = "通信を確認できませんでした。画面を閉じず、同じ内容で再試行してください。";
     } finally {
       save.disabled = false;
     }
   } }, "申込を登録する");
   modal = openModal(`本部で申込を登録 — ${t.name}`, h("div", {}, notice, bulkBox, form, feedback),
     h("div", { className: "flex gap-2" }, h("button", { type: "button", className: "btn btn-ghost", onClick: () => modal.remove() }, "閉じる"), save), { size: "lg" });
 },

 // 1件の申込を本部が修正する(締切後も可。組合せ作成後の選手入替は「表を編集」側)。
 async openSubmissionEdit(t, sid, onDone) {
   const url = `/api/submissions/${encodeURIComponent(sid)}`;
   let v;
   try { v = await api.get(url + "/edit-view"); } catch (_) {}
   if (!v?.ok || v.submission?.id !== sid) return toast(v?.error || "申込を読み込めませんでした", "err");
   window.KTTASubEditor.injectCss();
   const saver = window.KTTASubEditor.createSaver(url, "PUT", sid, v.revision);
   const box = h("div", {});
   const info = h("div", { className: "text-sm", style: { marginBottom: "12px", lineHeight: "1.7" } },
     `受付 ${v.submission.created_at || ""}`, v.submission.updated_at ? `・最終修正 ${v.submission.updated_at}` : "",
     h("br"), `出場 ${v.counts.live}件・のべ${v.counts.people}人${v.counts.cancelled ? "・取消 " + v.counts.cancelled + "件" : ""}`);
   const form = h("div", {});
   box.append(info);
   const history = window.KTTARecordHistory?.create("submission", sid);
   if (history) box.append(history);
   box.append(form);
   window.KTTASubEditor.render(form, v, { admin: true });
   const feedback = h("p", { className: "text-sm", role: "status", "aria-live": "polite" });
   box.append(feedback);
   let m = null;
   const save = h("button", { className: "btn", type: "button", onClick: async () => {
     if (save.disabled) return;
     const payload = saver.pending ? null : window.KTTASubEditor.collect(form);
     save.disabled = true;
     form.inert = true;
     feedback.textContent = saver.pending ? "保存結果を確認しています…" : "保存を確認しています…";
     let x;
     try { x = await saver.save(payload); }
     finally {
       form.inert = saver.pending;
       save.textContent = saver.pending ? "保存を確認・再試行" : "保存する";
       save.disabled = false;
     }
     if (x.ok !== true) {
       feedback.textContent = x.error;
       save.focus({ preventScroll: true });
       return;
     }
     toast(x.unchanged ? "保存済みの内容と同じです" : "修正を保存しました", "ok");
     m.remove();
     if (onDone) Promise.resolve().then(onDone).catch(() => toast("保存しましたが、一覧を読み直せませんでした", "err"));
   } }, "保存する");
   const canDismiss = () => !save.disabled
     && (!saver.pending || window.confirm("保存結果はまだ確認できません。入力を残すには画面を閉じず、保存結果を確認してください。閉じますか？"));
   m = openModal(`申込の修正 — ${v.submission.team_name || ""}`, box,
     h("div", { className: "flex gap-2" }, h("button", { className: "btn btn-ghost", type: "button", onClick: () => { if (canDismiss()) m.remove(); } }, "やめる"), save),
     { size: "lg", trapFocus: true, canDismiss });
 },

 async openEntryFormGenerator(t) {
 const config = await api.get(`/api/tournaments/${t.id}/entry-form-config`);
 if (config.error) return toast(config.error, "err");

 let events = config.events || [];
 // 必須項目設定(field_config)。サーバが解決済みオブジェクトを返す(空大会も既定で埋まっている)。
 let fieldCfg = (config.field_config && config.field_config.fields)
   ? config.field_config : { fields: {}, custom: [], event_overrides: {}, field_meta: {} };
 if (!fieldCfg.fields) fieldCfg.fields = {};
 if (!Array.isArray(fieldCfg.custom)) fieldCfg.custom = [];
 if (!fieldCfg.field_meta || typeof fieldCfg.field_meta !== "object") fieldCfg.field_meta = {};
 // 参加料の案内文。大会に保存された値を正本にする(上部団体の大会など、当日払いでない場合がある)。
 let paymentNote = (config.entry_payment_note || t.entry_payment_note
   || "参加料は、大会当日の開会式前に受付でお支払いください。");

 // 種目編集テーブル
 const eventsTable = h("table", { className: "tbl", style: { minWidth: "720px" } });
 const renderEventsTable = () => {
 clear(eventsTable);
 eventsTable.appendChild(h("thead", {}, h("tr", {},
 h("th", { style: { minWidth: "220px" } }, "種目名"),
 h("th", { style: { width: "92px" } }, "形式"),
 h("th", { style: { width: "120px" } }, "一般(¥)"),
 h("th", { style: { width: "120px" } }, "中高生(¥)"),
 h("th", { style: { width: "108px" }, title: "料金を1申込あたりで取るか、1人あたり(人数分)で取るか" }, "料金の単位"),
 h("th", { style: { width: "96px" }, title: "この種目の申込上限。空欄・0で上限なし" }, "定員"),
 h("th", { style: { width: "150px" } }, "団体設定 / 参加区分"),
 h("th", { style: { width: "52px" } }, ""),
 )));
 const tbody = h("tbody", {});
 events.forEach((ev, idx) => {
 const gxOf = (n) => { const g = window.KTTAEventGender ? window.KTTAEventGender.of(n) : ""; return g ? "gx-row gx-" + g : ""; };
 const row = h("tr", { className: gxOf(ev.name) },
 h("td", {}, h("input", { className: "input", value: ev.name,
 style: { width: "100%", boxSizing: "border-box", padding: "7px 8px" },
 onInput: (e) => { ev.name = e.target.value; row.className = gxOf(ev.name); } })),
 h("td", {},
 h("select", { className: "input",
 style: { width: "100%", boxSizing: "border-box", padding: "7px 6px" },
 onChange: (e) => { ev.type = e.target.value; renderEventsTable(); } },
 h("option", { value: "singles", selected: ev.type === "singles" ? "" : null }, "個人戦"),
 h("option", { value: "doubles", selected: ev.type === "doubles" ? "" : null }, "ダブルス"),
 h("option", { value: "team", selected: ev.type === "team" ? "" : null }, "団体戦"),
 )),
 h("td", {}, h("input", { className: "input", type: "number", inputmode: "numeric",
 style: { width: "100%", boxSizing: "border-box", padding: "7px 8px", textAlign: "right" },
 value: ev.fee || 0,
 onInput: (e) => { ev.fee = parseInt(e.target.value) || 0; } })),
 h("td", {}, h("input", { className: "input", type: "number", inputmode: "numeric",
 style: { width: "100%", boxSizing: "border-box", padding: "7px 8px", textAlign: "right" },
 value: ev.fee_student != null && ev.fee_student !== "" ? ev.fee_student : "",
 placeholder: "同額",
 title: "中高校生の料金。空欄なら一般と同額",
 onInput: (e) => { ev.fee_student = e.target.value === "" ? "" : (parseInt(e.target.value) || 0); } })),
 h("td", {}, h("select", { className: "input",
 style: { width: "100%", boxSizing: "border-box", padding: "7px 4px", fontSize: "12px" },
 title: "1申込あたり=1チーム/1ペアでこの金額。1人あたり=人数分を掛ける(例: まりもオープンの団体戦は1人1,000円)",
 onChange: (e) => { ev.fee_unit = e.target.value || undefined; } },
 h("option", { value: "", selected: ev.fee_unit !== "person" ? "" : null }, "1申込あたり"),
 h("option", { value: "person", selected: ev.fee_unit === "person" ? "" : null }, "1人あたり"))),
 h("td", {}, h("input", { className: "input", type: "number", inputmode: "numeric", min: "0",
 style: { width: "100%", boxSizing: "border-box", padding: "7px 8px", textAlign: "right" },
 value: ev.capacity != null && ev.capacity !== "" && ev.capacity !== 0 ? ev.capacity : "",
 placeholder: "上限なし",
 title: "この種目の申込上限(枠数)。満員になると申込フォームで受付終了と表示され、選べなくなります",
 onInput: (e) => { ev.capacity = parseInt(e.target.value) || 0; } })),
 h("td", {},
 ev.type === "team"
 ? h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
 h("input", { className: "input", type: "number", inputmode: "numeric",
 style: { width: "100%", boxSizing: "border-box", padding: "6px 8px", textAlign: "right" },
 value: ev.per_team || 6, title: "団体メンバーの人数(入力欄の数=最大)",
 onInput: (e) => { ev.per_team = parseInt(e.target.value) || 6; } }),
 h("input", { className: "input", type: "number", inputmode: "numeric", min: "0",
 style: { width: "100%", boxSizing: "border-box", padding: "6px 8px", textAlign: "right", fontSize: "12px" },
 value: ev.per_team_min || "", placeholder: "最少人数",
 title: "成立に必要な最少人数。要項の「4人以上」「3〜4人」「6〜8人」の下限。空欄なら下限なし",
 onInput: (e) => { ev.per_team_min = parseInt(e.target.value) || 0; } }),
 h("input", { className: "input", type: "text",
 style: { width: "100%", boxSizing: "border-box", padding: "6px 8px", fontSize: "12px" },
 value: ev.tie_format || "", placeholder: "例 S,S,D,S,S",
 title: "団体戦の対戦形式。S=シングルス D=ダブルス をカンマ区切り(例 S,S,D,S,S=5試合)。数字だけなら試合数。空欄なら結果はチームスコア直接入力。",
 onInput: (e) => { ev.tie_format = e.target.value; } }))
 : h("button", { className: "btn btn-sm btn-ghost", style: { fontSize: "12px", padding: "5px 8px" },
     title: "年代別など、申込者が選ぶ参加区分を定義(区分ごとに料金も設定可)",
     onClick: () => A.openEntryCategoriesEditor(ev, t, () => { renderEventsTable(); }) },
     "参加区分 " + (Array.isArray(ev.entry_categories) && ev.entry_categories.length ? "(" + ev.entry_categories.length + ")" : "設定"))),
 h("td", {}, h("button", { className: "btn btn-sm btn-danger",
 onClick: () => { events.splice(idx, 1); renderEventsTable(); } },
 "削除")),
 );
 tbody.appendChild(row);
 });
 eventsTable.appendChild(tbody);
 };
 renderEventsTable();

 // ── 必須項目・自由項目エディタ ──
 // 各標準項目を 必須/任意/非表示 で切替。責任者名・電話・メールは常に必須で編集対象外。
 const STD_FIELDS = [
   ["team_name", "団体名"], ["furigana", "選手のふりがな"], ["player_team", "選手の所属"],
   ["grade", "選手の学年"], ["player_gender", "選手の性別"], ["supervisor", "引率顧問"],
   ["advisor", "顧問"], ["coach", "コーチ"], ["note", "通信欄"],
   ["name_split", "氏名を姓・名に分ける"], ["player_region", "選手の支部"], ["first_time", "選手の出場経験"],
 ];
 const fieldCfgBox = h("div", {});
 const renderFieldCfg = () => {
   clear(fieldCfgBox);
   // 選手登録つきの申込(2026-11 オーナー決定)に必要な項目を一度に必須へ。申込後に選手DBと
   // 自動照合し(漢字+ふりがな一致)、初めて出場する人は新規登録の候補になる。
   fieldCfgBox.appendChild(h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "8px" } },
     h("button", { type: "button", className: "btn btn-sm btn-ghost", onClick: () => {
       ["name_split", "furigana", "player_team", "grade", "player_gender", "player_region", "first_time"]
         .forEach(k => { fieldCfg.fields[k] = "required"; });
       renderFieldCfg();
       toast("選手登録用の項目を必須にしました（保存で反映）", "ok");
     } }, "選手登録用の項目をまとめて必須にする"),
     h("span", { className: "text-xs text-sub" }, "姓・名、せい・めい、所属、学年、性別、支部、出場経験")));
   // 全道大会に出場する意思の確認。全道の出場権が絡む大会だけONにする(選手ごとに「あり/なし」を必須で聞く)。
   // 種目によって要否が違うときは、下の「種目ごとに変える」で種目別に切り替えられる。
   fieldCfgBox.appendChild(h("label", { style: { display: "flex", alignItems: "flex-start", gap: "8px", margin: "2px 0 10px", fontSize: "13px", cursor: "pointer" } },
     h("input", { type: "checkbox", checked: (fieldCfg.fields.zendo_intent && fieldCfg.fields.zendo_intent !== "hidden") ? "" : null,
       style: { width: "20px", height: "20px", marginTop: "1px" },
       onChange: (e) => { fieldCfg.fields.zendo_intent = e.target.checked ? "required" : "hidden"; } }),
     h("span", {}, h("b", {}, "全道出場意思の確認"), h("br"),
       h("span", { className: "text-xs text-sub" }, "ONにすると、申込フォームの選手ごとに「全道大会に出場する意思: あり / なし」(必須)を出します。全道大会の出場権が絡む大会だけONにしてください。受付台帳の詳細と集計Excelにも列が出ます。"))));
   const grid = h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 14px", marginBottom: "10px" } });
   STD_FIELDS.forEach(([key, label]) => {
     const cur = fieldCfg.fields[key] || "hidden";
     // 2026-12-02 オーナー承認: 学年・年齢は「オン/オフ」だけ。オンなら学年別の種目で学年、年齢別の種目で生年月日を必須にし、
     // ふつうの種目では聞かない。所属は団体戦ではない種目で必須(聞かない設定だけ選べる)。
     if (key === "grade" || key === "player_team") {
       const on = cur !== "hidden";
       const lbl = key === "grade" ? "学年・年齢を聞く" : "選手の所属(団体戦以外は必須)";
       const hint = key === "grade" ? "オン: 学年別の種目は学年、年齢別の種目は生年月日を必須で聞きます。ふつうの種目では聞きません。" : "";
       grid.appendChild(h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }, title: hint },
         h("span", { style: { fontSize: "12.5px" } }, lbl),
         h("select", { className: "input", style: { width: "108px", padding: "5px 6px", fontSize: "12px" },
           "aria-label": lbl,
           onChange: (e) => { fieldCfg.fields[key] = e.target.value === "on" ? "required" : "hidden"; } },
           h("option", { value: "on", selected: on ? "" : null }, "オン"),
           h("option", { value: "off", selected: on ? null : "" }, "オフ"))));
       return;
     }
     grid.appendChild(h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
       h("span", { style: { fontSize: "12.5px" } }, label),
       h("select", { className: "input", style: { width: "108px", padding: "5px 6px", fontSize: "12px" },
         onChange: (e) => { fieldCfg.fields[key] = e.target.value; } },
         h("option", { value: "required", selected: cur === "required" ? "" : null }, "必須"),
         h("option", { value: "optional", selected: cur === "optional" ? "" : null }, "任意"),
         h("option", { value: "hidden", selected: cur === "hidden" ? "" : null }, "非表示"))));
   });
   fieldCfgBox.appendChild(grid);
   // 標準項目の表示名・説明文の変更(任意)。フォームの見出しが変わる。
   const metaOf = (key) => (fieldCfg.field_meta[key] = fieldCfg.field_meta[key] || {});
   const metaDetails = h("details", { style: { margin: "4px 0 8px" } },
     h("summary", { style: { fontSize: "12px", cursor: "pointer", color: "var(--muted)" } },
       "項目の表示名・説明文を変える(任意)"));
   STD_FIELDS.forEach(([key, label]) => {
     const m = fieldCfg.field_meta[key] || {};
     metaDetails.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", margin: "4px 0" } },
       h("span", { style: { fontSize: "12px", width: "110px", flexShrink: "0" } }, label),
       h("input", { className: "input", style: { flex: "1", padding: "4px 7px", fontSize: "12px" },
         value: m.label || "", placeholder: "表示名(空欄=標準)",
         onInput: (e) => { metaOf(key).label = e.target.value; } }),
       h("input", { className: "input", style: { flex: "1.4", padding: "4px 7px", fontSize: "12px" },
         value: m.help || "", placeholder: "説明文(入力欄の下に表示)",
         onInput: (e) => { metaOf(key).help = e.target.value; } })));
   });
   fieldCfgBox.appendChild(metaDetails);

   // 種目ごとの上書き。選手行に関わる項目だけを対象にする(連絡先は大会に1つなので対象外)。
   // 「既定」を選ぶと上書きを消し、上の大会レベル設定に従う。
   const PER_EVENT_FIELDS = [
     ["furigana", "ふりがな"], ["player_team", "所属"],
     ["grade", "学年"], ["player_gender", "性別"],
     ["player_region", "支部"], ["first_time", "出場経験"], ["zendo_intent", "全道出場意思"],
   ];
   const evNames = events.map(e => e && e.name).filter(Boolean);
   const ovDetails = h("details", { style: { margin: "4px 0 10px" } },
     h("summary", { style: { fontSize: "12px", cursor: "pointer", color: "var(--muted)" } },
       "種目ごとに変える（中学生の種目だけ学年を必須にする、など）"));
   if (!evNames.length) {
     ovDetails.appendChild(h("div", { className: "text-xs text-sub", style: { padding: "6px 0" } },
       "先に種目を追加してください"));
   } else {
     const ovTable = h("table", { className: "tbl", style: { fontSize: "12px", marginTop: "6px" } });
     ovTable.appendChild(h("thead", {}, h("tr", {},
       h("th", { style: { minWidth: "150px" } }, "種目"),
       ...PER_EVENT_FIELDS.map(([, label]) => h("th", { style: { width: "104px" } }, label)))));
     const ovBody = h("tbody", {});
     evNames.forEach((evName) => {
       const ov = fieldCfg.event_overrides[evName] || {};
       ovBody.appendChild(h("tr", {},
         h("td", { style: { fontSize: "12px" } }, evName),
         ...PER_EVENT_FIELDS.map(([key]) => {
           const cur = ov[key] || "";
           return h("td", {}, h("select", { className: "input",
             style: { width: "100%", padding: "4px", fontSize: "11.5px" },
             onChange: (e) => {
               const v = e.target.value;
               const bag = fieldCfg.event_overrides[evName] || (fieldCfg.event_overrides[evName] = {});
               if (v) bag[key] = v; else delete bag[key];
               if (!Object.keys(bag).length) delete fieldCfg.event_overrides[evName];
             } },
             h("option", { value: "", selected: !cur ? "" : null }, "既定"),
             h("option", { value: "required", selected: cur === "required" ? "" : null }, "必須"),
             h("option", { value: "optional", selected: cur === "optional" ? "" : null }, "任意"),
             h("option", { value: "hidden", selected: cur === "hidden" ? "" : null }, "非表示")));
         })));
     });
     ovTable.appendChild(ovBody);
     ovDetails.appendChild(ovTable);
     ovDetails.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "6px" } },
       "「既定」は上の設定に従います"));
   }
   fieldCfgBox.appendChild(ovDetails);

   fieldCfgBox.appendChild(h("div", { className: "text-sm font-bold", style: { margin: "8px 0 4px" } }, "自由項目 (主催者定義)"));
   fieldCfg.custom.forEach((c, ci) => {
     const box = h("div", { style: { marginBottom: "6px", padding: "6px", background: "var(--bg)", borderRadius: "6px" } });
     // 1段目: 並替・項目名・型・単位・必須・選択肢・削除
     box.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
       h("div", { style: { display: "flex", flexDirection: "column", gap: "1px" } },
         h("button", { className: "btn btn-sm btn-ghost", style: { padding: "0 6px", fontSize: "10px", lineHeight: "1.5" },
           title: "上へ", disabled: ci === 0 ? "" : null,
           onClick: () => { const t2 = fieldCfg.custom[ci - 1]; fieldCfg.custom[ci - 1] = c; fieldCfg.custom[ci] = t2; renderFieldCfg(); } }, "▲"),
         h("button", { className: "btn btn-sm btn-ghost", style: { padding: "0 6px", fontSize: "10px", lineHeight: "1.5" },
           title: "下へ", disabled: ci === fieldCfg.custom.length - 1 ? "" : null,
           onClick: () => { const t2 = fieldCfg.custom[ci + 1]; fieldCfg.custom[ci + 1] = c; fieldCfg.custom[ci] = t2; renderFieldCfg(); } }, "▼")),
       h("input", { className: "input", style: { flex: "1 1 130px", padding: "5px 7px", fontSize: "12px" }, value: c.label || "", placeholder: "項目名",
         onInput: (e) => { c.label = e.target.value; } }),
       h("select", { className: "input", style: { width: "94px", padding: "5px", fontSize: "12px" },
         onChange: (e) => { c.type = e.target.value; renderFieldCfg(); } },
         h("option", { value: "text", selected: c.type === "text" ? "" : null }, "テキスト"),
         h("option", { value: "select", selected: c.type === "select" ? "" : null }, "選択式"),
         h("option", { value: "checkbox", selected: c.type === "checkbox" ? "" : null }, "チェック")),
       h("select", { className: "input", style: { width: "100px", padding: "5px", fontSize: "12px" },
         onChange: (e) => { c.scope = e.target.value; renderFieldCfg(); } },
         h("option", { value: "submission", selected: c.scope !== "player" ? "" : null }, "申込単位"),
         h("option", { value: "player", selected: c.scope === "player" ? "" : null }, "選手ごと")),
       h("label", { style: { fontSize: "12px", display: "flex", alignItems: "center", gap: "4px" } },
         h("input", { type: "checkbox", checked: c.required ? "" : null,
           onChange: (e) => { c.required = e.target.checked; } }), "必須"),
       (c.type === "select"
         ? h("input", { className: "input", style: { flex: "1 1 130px", padding: "5px 7px", fontSize: "12px" },
             value: (c.options || []).join(", "), placeholder: "選択肢をカンマ区切り",
             onInput: (e) => { c.options = e.target.value.split(",").map(s => s.trim()).filter(Boolean); } })
         : h("span", { style: { flex: "1 1 130px" } })),
       h("button", { className: "btn btn-sm btn-danger", style: { padding: "4px 8px" },
         onClick: () => { fieldCfg.custom.splice(ci, 1); renderFieldCfg(); } }, "削除")));
     // 2段目: 説明文・入力制限(テキストのみ)・表示条件
     const others = fieldCfg.custom.filter((o) => o !== c && o.key);
     box.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "4px", paddingLeft: "24px" } },
       h("input", { className: "input", style: { flex: "1.5 1 150px", padding: "4px 7px", fontSize: "11.5px" },
         value: c.help || "", placeholder: "説明文(入力欄の下に表示)",
         onInput: (e) => { c.help = e.target.value; } }),
       (c.type === "text"
         ? h("select", { className: "input", style: { width: "96px", padding: "4px", fontSize: "11.5px" },
             title: "入力できる文字の種類",
             onChange: (e) => { c.input = e.target.value || undefined; } },
             h("option", { value: "", selected: !c.input ? "" : null }, "自由入力"),
             h("option", { value: "number", selected: c.input === "number" ? "" : null }, "数字のみ"),
             h("option", { value: "tel", selected: c.input === "tel" ? "" : null }, "電話番号"))
         : null),
       (c.type === "text"
         ? h("input", { className: "input", type: "number", style: { width: "78px", padding: "4px 6px", fontSize: "11.5px" },
             value: c.maxlen || "", placeholder: "字数上限", title: "文字数の上限(空欄=制限なし)",
             onInput: (e) => { c.maxlen = parseInt(e.target.value) || undefined; } })
         : null),
       h("select", { className: "input", style: { flex: "1 1 140px", padding: "4px", fontSize: "11.5px" },
         title: "この項目を表示する条件(別の自由項目が入力・チェックされたときだけ出す)",
         onChange: (e) => {
           if (e.target.value) c.when = { key: e.target.value, equals: (c.when && c.when.equals) || undefined };
           else c.when = undefined;
           renderFieldCfg();
         } },
         h("option", { value: "" }, "いつも表示"),
         ...others.map((o) => h("option", { value: o.key, selected: c.when && c.when.key === o.key ? "" : null },
           "「" + (o.label || o.key) + "」に入力があるとき"))),
       (c.when && c.when.key
         ? h("input", { className: "input", style: { width: "110px", padding: "4px 6px", fontSize: "11.5px" },
             value: c.when.equals || "", placeholder: "特定の値(任意)",
             title: "空欄=何か入力があれば表示。値を入れるとその値のときだけ表示(選択式の条件に)",
             onInput: (e) => { c.when.equals = e.target.value || undefined; } })
         : null)));
     fieldCfgBox.appendChild(box);
   });
   fieldCfgBox.appendChild(h("button", { className: "btn btn-sm btn-ghost", style: { marginTop: "4px" },
     onClick: () => {
       fieldCfg.custom.push({ key: "opt" + Math.random().toString(36).slice(2, 7), label: "新しい項目", type: "text", required: false, scope: "submission" });
       renderFieldCfg();
     } }, "+ 自由項目を追加"));
 };
 renderFieldCfg();

 // ── 有料オプション(弁当・懇親会など)エディタ ──
 // 申込者は数量を入れ、参加料と合わせて合計に加算される。請求額はサーバが定義から計算する。
 let entryOptions = Array.isArray(config.entry_options) ? config.entry_options.slice() : [];
 const optBox = h("div", {});
 const renderOptions = () => {
   clear(optBox);
   if (!entryOptions.length) {
     optBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "6px", lineHeight: "1.7" } },
       "通常は設定不要です（未設定ならフォームに何も出ません）。",
       h("br"),
       "弁当や懇親会など、参加料とは別に数量で申し込むものがある大会だけ追加してください。"));
   }
   entryOptions.forEach((o, oi) => {
     optBox.appendChild(h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginBottom: "5px", padding: "6px", background: "var(--bg)", borderRadius: "6px" } },
       h("input", { className: "input", style: { flex: "1 1 140px", padding: "5px 7px", fontSize: "12px" },
         value: o.label || "", placeholder: "項目名（例: お弁当）",
         onInput: (e) => { o.label = e.target.value; } }),
       h("input", { className: "input", type: "number", min: "0", style: { width: "96px", padding: "5px 7px", fontSize: "12px", textAlign: "right" },
         value: o.price || 0, title: "単価(円)",
         onInput: (e) => { o.price = parseInt(e.target.value) || 0; } }),
       h("span", { className: "text-xs text-sub" }, "円 /"),
       h("input", { className: "input", style: { width: "62px", padding: "5px 7px", fontSize: "12px" },
         value: o.unit || "個", title: "単位(個・名など)",
         onInput: (e) => { o.unit = e.target.value; } }),
       h("input", { className: "input", type: "number", min: "0", style: { width: "86px", padding: "5px 7px", fontSize: "12px", textAlign: "right" },
         value: o.max || "", placeholder: "上限なし", title: "1申込あたりの上限数(空欄=上限なし)",
         onInput: (e) => { o.max = parseInt(e.target.value) || 0; } }),
       h("input", { className: "input", style: { flex: "1 1 150px", padding: "5px 7px", fontSize: "12px" },
         value: o.note || "", placeholder: "補足（フォームに表示）",
         onInput: (e) => { o.note = e.target.value; } }),
       h("button", { className: "btn btn-sm btn-danger", style: { padding: "4px 8px" },
         onClick: () => { entryOptions.splice(oi, 1); renderOptions(); } }, "削除")));
   });
   optBox.appendChild(h("button", { className: "btn btn-sm btn-ghost", style: { marginTop: "4px" },
     onClick: () => {
       // 既定は空欄。特定の品目を初期値にすると「毎回それが要る」と誤解されるため。
       entryOptions.push({ key: "opt" + Math.random().toString(36).slice(2, 7), label: "", price: 0, unit: "個", max: 0, note: "" });
       renderOptions();
     } }, "+ オプションを追加"));
 };
 renderOptions();

 // ── 他の大会から設定をコピー(毎年の大会は申込の決まりもほぼ同じ) ──
 const copyBox = h("div", { style: { padding: "12px 14px", background: "#f8fafc",
   border: "1px solid #cbd5e1", borderRadius: "8px", marginBottom: "14px" } });
 const buildCopyBox = async () => {
   clear(copyBox);
   copyBox.appendChild(h("div", { className: "font-bold", style: { fontSize: "12px", marginBottom: "6px" } },
     "同じような大会が過去にあれば、その申込設定をそのまま引き写せます"));
   const sel = h("select", { className: "input", style: { flex: "1 1 260px", padding: "6px 8px", fontSize: "12px" } },
     h("option", { value: "" }, "コピー元の大会を選ぶ…"));
   const withEv = h("input", { type: "checkbox", id: "efgCopyEvents" });
   const res = await api.get(`/api/tournaments/${t.id}/entry-settings/sources`).catch(() => ({ items: [] }));
   (res.items || []).forEach(s => {
     const marks = [];
     if (s.has_field_config) marks.push("項目設定あり");
     if (s.events) marks.push(s.events + "種目");
     if (s.options) marks.push("オプション" + s.options + "件");
     sel.appendChild(h("option", { value: s.id },
       `${s.date || "日付未定"}  ${s.name}` + (marks.length ? "  (" + marks.join("・") + ")" : "")));
   });
   copyBox.appendChild(h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
     sel,
     h("label", { className: "text-xs", style: { display: "flex", alignItems: "center", gap: "4px", cursor: "pointer" },
       title: "種目名・参加料・定員も丸ごと引き写します。既に申込が入っている大会では種目名が変わると申込が宙に浮くので注意してください" },
       withEv, "種目も一緒に"),
     h("button", { className: "btn btn-sm", onClick: async (e) => {
       const from = sel.value;
       if (!from) return toast("コピー元の大会を選んでください", "err");
       const label = sel.options[sel.selectedIndex].textContent;
       if (!confirm(`「${label}」の申込設定を、この大会に引き写します。\n\n現在の項目設定・オプション・定員などは上書きされます。\n(締切日・受付の開閉・申込データは引き継ぎません)\n\nよろしいですか？`)) return;
       e.target.disabled = true;
       const r = await api.post(`/api/tournaments/${t.id}/entry-settings/copy`, { from, with_events: withEv.checked });
       e.target.disabled = false;
       if (r.error) return toast(r.error, "err");
       toast("申込設定をコピーしました。画面を開き直します", "ok");
       document.querySelector(".modal-bg")?.remove();
       const fresh = await api.get(`/api/tournaments/${t.id}`);
       A.openEntryFormGenerator(fresh && !fresh.error ? fresh : t);
     } }, "この設定をコピー")));
   copyBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "6px", lineHeight: "1.6" } },
     "引き写すもの: 入力してもらう項目・有料オプション・定員・1人あたりの種目数上限",
     h("br"),
     "引き写さないもの: 締切日・受付の開閉・申込データ(取り違えを防ぐため)"));
 };
 buildCopyBox();

 // このモーダルの設定をすべてサーバーへ保存する。
 // 以前は「保存して閉じる」が localStorage への書込だけで、項目設定・自由項目・オプションを
 // サーバーへ送っていなかった。それなのに「設定を保存しました」と出して閉じるため、
 // 自由項目を削除しても反映されない(消したつもりが残る)状態だった。
 // 保存の入口を1つにして、どちらのボタンからも同じ処理を通す。
 const saveAll = async () => {
   const eventNames = events.map(e => e.name);
   const openEl = document.getElementById("efgOpen");
   const dlEl = document.getElementById("efgDeadline");
   const orgEl = document.getElementById("efgOrganizer");
   const r = await api.put(`/api/tournaments/${t.id}/entry-settings`, {
     entries_open: openEl ? openEl.checked : !!t.entries_open,
     entry_deadline: dlEl ? dlEl.value : (t.entry_deadline || ""),
     entry_events: eventNames,
     event_config: events,
     field_config: fieldCfg,       // 必須項目設定 + 自由項目(サーバ側で sanitize される)
     entry_options: entryOptions,  // 有料オプション(サーバ側で sanitize される)
     entry_payment_note: paymentNote,   // 参加料の案内文(埋込URLではなく大会に持たせる)
     organizer: orgEl ? orgEl.value.trim() : (t.organizer || "釧路卓球協会"),
     entry_suggest_players: (document.getElementById("efgSuggest") || {}).checked != null
       ? document.getElementById("efgSuggest").checked : !!t.entry_suggest_players,
   });
   if (r && r.error) throw new Error(r.error);
   // localStorage にも保存 (将来 admin で参照しやすいよう)
   // 画面が持っている大会データも更新しておく
   t.entries_open = openEl ? openEl.checked : t.entries_open;
   t.entry_deadline = dlEl ? dlEl.value : t.entry_deadline;
   t.organizer = orgEl ? orgEl.value.trim() : t.organizer;
   const sgEl = document.getElementById("efgSuggest");
   if (sgEl) t.entry_suggest_players = sgEl.checked ? 1 : 0;
   const statusMsg = (openEl && openEl.checked) ? "受付中" : "停止中";
   const cN = (fieldCfg.custom || []).length, oN = (entryOptions || []).length;
   return `${events.length}種目 / ${statusMsg}`
     + (cN ? ` / 自由項目${cN}` : "") + (oN ? ` / オプション${oN}` : "");
 };

 const body = h("div", {},
 copyBox,
 // ★ 受付ステータス + 締切日 (最重要設定を先頭に)
 h("div", { style: { padding: "16px 18px", background: "#fefce8",
   border: "2px solid #fbbf24", borderRadius: "8px", marginBottom: "16px" } },
 h("div", { className: "font-bold mb-2",
   style: { fontSize: "13px", color: "#78350f", letterSpacing: "1px" } },
   "■ 申込受付の基本設定"),
 h("div", { style: { display: "flex", gap: "20px", alignItems: "center",
   flexWrap: "wrap" } },
   // 受付 ON/OFF (大きめチェック)
   h("label", { style: { display: "flex", alignItems: "center", gap: "8px",
     cursor: "pointer", padding: "8px 14px",
     background: t.entries_open ? "#dcfce7" : "#fef2f2",
     border: "2px solid " + (t.entries_open ? "#15803d" : "#dc2626"),
     borderRadius: "6px", fontWeight: "bold" } },
     h("input", { type: "checkbox", id: "efgOpen",
       checked: t.entries_open ? "" : null,
       style: { width: "18px", height: "18px" },
       onChange: (e) => {
         const lbl = e.target.closest("label");
         lbl.style.background = e.target.checked ? "#dcfce7" : "#fef2f2";
         lbl.style.borderColor = e.target.checked ? "#15803d" : "#dc2626";
         const statusEl = document.getElementById("efgStatusText");
         if (statusEl) {
           statusEl.textContent = e.target.checked ? "● 受付中" : "○ 停止中";
           statusEl.style.color = e.target.checked ? "#15803d" : "#dc2626";
         }
       } }),
     h("span", { id: "efgStatusText",
       style: { color: t.entries_open ? "#15803d" : "#dc2626", fontSize: "14px" } },
       t.entries_open ? "● 受付中" : "○ 停止中"),
   ),
   // 申込締切 (カレンダー型)
   h("div", { style: { display: "flex", alignItems: "center", gap: "6px" } },
     h("label", { style: { fontSize: "13px", color: "#78350f", fontWeight: "bold" } },
       "申込締切:"),
     h("input", { type: "date", className: "input", id: "efgDeadline",
       value: t.entry_deadline || "",
       style: { padding: "6px 10px", fontSize: "14px" } }),
   ),
   // 主催 (デフォルト 釧路卓球協会)
   h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flex: 1, minWidth: "200px" } },
     h("label", { style: { fontSize: "13px", color: "#78350f", fontWeight: "bold" } },
       "主催:"),
     h("input", { className: "input", id: "efgOrganizer",
       value: t.organizer || "釧路卓球協会",
       placeholder: "釧路卓球協会",
       style: { padding: "6px 10px", fontSize: "14px", flex: 1 } }),
   ),
 ),
 h("label", { style: { display: "flex", alignItems: "flex-start", gap: "8px", marginTop: "12px", cursor: "pointer", fontSize: "13px", color: "#78350f" } },
   h("input", { type: "checkbox", id: "efgSuggest", checked: t.entry_suggest_players ? "" : null, style: { width: "18px", height: "18px", marginTop: "2px" } }),
   h("span", {}, h("b", {}, "申込フォームで選手名の候補を出す"),
     h("br"), "所属を自由に決められる大会向け。氏名・ふりがな・所属を候補に出し、選ぶと所属も入ります（学年・生年月日などは出しません。所属は後から直せます）。標準はOFFです。チーム名の候補は、この設定にかかわらず出ます。")),
 h("div", { style: { fontSize: "11px", color: "#78350f", marginTop: "8px", lineHeight: "1.6" } },
   "「受付中」になっていないと、公開URLにアクセスしても申込できません。",
   "この画面の設定（種目・料金・入力項目・自由項目・オプション・締切）は、"
   + "下の「保存して閉じる」か「この画面の設定をすべてサーバーに保存」を押すまで反映されません。"),
 ),

 h("h3", { className: "text-sm font-bold mt-3 mb-2" }, "① 種目・料金設定"),
 h("div", { style: { overflowX: "auto", marginBottom: "2px", paddingBottom: "2px" } }, eventsTable),
 h("div", { className: "flex gap-2 mt-2", style: { flexWrap: "wrap" } },
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => {
 events.push({ name: "新種目", type: "singles", fee: 700 });
 renderEventsTable();
 } }, "+ 空の種目を追加"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.openEventCatalogPicker(events, () => { renderEventsTable(); }) },
 "+ カタログから追加"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.openUserEventTemplates(events, () => { renderEventsTable(); }) },
 "テンプレ管理 / 読込"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => {
 const name = prompt("テンプレート名を入力 (例: 釧路リーグ用):");
 if (!name) return;
 const tpls = (() => { try { return JSON.parse(localStorage.getItem("ktta_event_templates") || "[]"); } catch (e) { return []; } })();
 tpls.push({ name, events: JSON.parse(JSON.stringify(events)),
   saved_at: new Date().toISOString() });
 localStorage.setItem("ktta_event_templates", JSON.stringify(tpls));
 toast("テンプレート「" + name + "」を保存しました", "ok");
 } }, "テンプレ保存"),
 ),

 h("h3", { className: "text-sm font-bold mt-4 mb-2" }, "② 必須項目・自由項目"),
 h("div", { className: "text-xs text-sub mb-2" },
   "各入力項目を 必須 / 任意 / 非表示 で切替。申込責任者名・電話番号・メールアドレスは常に必須です。" +
   "「選手ごと」の自由項目は選手1名ごとに、「申込単位」は申込1件につき1つ表示されます。"),
 fieldCfgBox,

 h("h3", { className: "text-sm font-bold mt-4 mb-2" }, "③ お知らせ"),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "支払い方法の案内"),
 h("input", { className: "input", value: paymentNote,
 onInput: (e) => { paymentNote = e.target.value; } })),

 h("h3", { className: "text-sm font-bold mt-4 mb-2" }, "④ オプション (弁当・懇親会など)"),
 optBox,

 h("h3", { className: "text-sm font-bold mt-4 mb-2" }, "⑤ 保存と申込フォームのURL"),
 h("div", { className: "text-xs text-sub mb-2",
   style: { padding: "8px 10px", background: "#fffbeb",
            borderLeft: "3px solid #f59e0b", borderRadius: "0 4px 4px 0" } },
   "申込は、下の「公開申込 URL」を案内して行います。設定を変えたら、先に保存してください。" +
   "保存しないと、申込フォームに反映されない場合があります。"),
 h("div", { className: "flex gap-2 mt-2 flex-wrap" },
 h("button", { className: "btn btn-sm",
   style: { background: "#15803d", color: "#fff" },
 onClick: async (e) => {
   const btn = e.target; btn.disabled = true;
   try { toast("保存しました (" + (await saveAll()) + ")", "ok"); }
   catch (err) { toast("保存失敗: " + err.message, "err"); }
   finally { btn.disabled = false; }
 } }, "▼ この画面の設定をすべてサーバーに保存"),
 ),

 // ★公開申込URL を目立つカードで表示
 h("div", { className: "mt-4",
 style: { padding: "14px 16px", background: "linear-gradient(135deg,#fef3c7 0%,#fef9c3 100%)",
 borderRadius: "8px", border: "1px solid #fbbf24" } },
 h("div", { style: { fontSize: "11px", color: "#92400e", fontWeight: "bold",
 letterSpacing: "1px", marginBottom: "6px" } }, "公開申込 URL (このまま共有可)"),
 h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } },
 h("input", { type: "text", readOnly: "", value: `${A.publicOrigin()}/entry/${t.id}`,
 id: "publicEntryUrl",
 style: { flex: "1", padding: "8px 10px", fontSize: "13px", fontFamily: "monospace",
 background: "#fff", border: "1px solid #fbbf24", borderRadius: "4px" } }),
 h("button", { className: "btn", style: { padding: "8px 14px" },
 onClick: async () => {
   try {
     await navigator.clipboard.writeText(`${A.publicOrigin()}/entry/${t.id}`);
     toast("URL をコピーしました", "ok");
   } catch { toast("コピー失敗", "err"); }
 } }, "コピー"),
 h("button", { className: "btn btn-ghost", style: { padding: "8px 14px" },
 onClick: () => window.open(`/entry/${t.id}`, "_blank") }, "プレビュー"),
 ),
 h("div", { style: { fontSize: "11px", color: "#78350f", marginTop: "6px",
 lineHeight: "1.6" } },
 "申込は本サーバーに直接保存されます。このURLをそのまま案内してください。"),
 ),

 );


 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn btn-ghost",
   onClick: () => {
     document.querySelector(".modal-bg")?.remove();
     A.openPublicOriginConfig();
   } }, "本番URL設定"),
 h("button", { className: "btn", onClick: async (e) => {
 // 名前どおり「保存して」閉じる。以前はlocalStorageに書くだけで、
 // 項目設定・自由項目・オプションがサーバーへ届いていなかった。
 const btn = e.target; btn.disabled = true; btn.textContent = "保存中…";
 try {
   toast("保存しました (" + (await saveAll()) + ")", "ok");
   document.querySelector(".modal-bg")?.remove();
 } catch (err) {
   toast("保存失敗: " + err.message + "（画面は閉じていません）", "err");
   btn.disabled = false; btn.textContent = "保存して閉じる";
 }
 } }, "保存して閉じる"),
 );
 openModal("申込フォームの設定", body, foot, { size: "lg" });
 },

 // ── 種目カタログ ピッカー (デフォルト種目から複数選択) ──
 async openEventCatalogPicker(currentEvents, onApply) {
 let catalog = [];
 try {
   const r = await api.get("/api/events-catalog");
   catalog = r.events || [];
 } catch (e) {
   return toast("カタログ取得失敗: " + e.message, "err");
 }
 // 既に追加されている種目は除外表示用にマーク
 const existingNames = new Set(currentEvents.map(e => e.name));

 const list = h("div", { style: { maxHeight: "60vh", overflow: "auto" } });
 const grouped = {
   "団体戦": catalog.filter(c => c.type === "team"),
   "混合ダブルス": catalog.filter(c => c.type === "doubles" && /混合/.test(c.name)),
   "ダブルス": catalog.filter(c => c.type === "doubles" && !/混合/.test(c.name)),
   "シングルス": catalog.filter(c => c.type === "singles"),
 };
 Object.entries(grouped).forEach(([groupName, items]) => {
   if (!items.length) return;
   list.appendChild(h("div", { style: { fontWeight: 700, fontSize: "12px",
     padding: "12px 4px 6px", color: "var(--ink-700)",
     fontFamily: "var(--font-display)", letterSpacing: "0.06em" } }, groupName));
   items.forEach(it => {
     const exists = existingNames.has(it.name);
     const row = h("label", {
       style: { display: "flex", alignItems: "center", gap: "10px",
         padding: "8px 12px", borderRadius: "5px",
         border: "1px solid var(--border)", marginBottom: "4px",
         background: exists ? "#f0fdf4" : "#fff",
         cursor: exists ? "default" : "pointer",
         opacity: exists ? 0.6 : 1 } });
     const cb = h("input", { type: "checkbox", "data-event": JSON.stringify(it),
       disabled: exists ? "" : null,
       checked: exists ? "" : null });
     row.appendChild(cb);
     row.appendChild(h("div", { style: { flex: 1 } },
       h("div", { style: { fontWeight: 600 } }, it.name),
       h("div", { className: "text-xs text-sub" },
         it.type === "team" ? `団体戦 / ${it.per_team || 4}人` : (it.type === "doubles" ? "ダブルス" : "個人戦"),
         "　¥", (it.fee || 0).toLocaleString("ja-JP"))));
     if (exists) row.appendChild(h("span", { style: { color: "#15803d", fontSize: "11px" } }, "追加済"));
     list.appendChild(row);
   });
 });

 const body = h("div", {},
   h("div", { className: "text-sm mb-3" },
     "追加したい種目にチェックを入れて「選択した種目を追加」を押してください。"),
   list,
 );
 const foot = h("div", { className: "flex gap-2" },
   h("button", { className: "btn", onClick: (e) => {
     const cbs = list.querySelectorAll("input[type='checkbox']:checked:not([disabled])");
     let added = 0;
     cbs.forEach(cb => {
       try {
         const ev = JSON.parse(cb.dataset.event);
         if (!existingNames.has(ev.name)) {
           currentEvents.push(ev);
           added++;
         }
       } catch {}
     });
     toast(added + " 種目を追加しました", "ok");
     // ★自分(ピッカー)のモーダルだけ閉じる。querySelector だと DOM 先頭=親の新規大会モーダルを消してしまう
     e.target.closest(".modal-bg")?.remove();
     if (onApply) onApply();
   } }, "選択した種目を追加"),
   h("button", { className: "btn btn-ghost",
     onClick: (e) => e.target.closest(".modal-bg")?.remove() }, "閉じる"),
 );
 openModal("種目カタログから追加", body, foot);
 },

 // ── よく使う種目 ピッカー (過去大会の実績から選択・使用回数順) ──
 async openUsedEventsPicker(currentEvents, onApply) {
 let catalog = [];
 try {
   const r = await api.get("/api/used-events");
   // api.get は HTTP 401 でも例外を投げず {error} を返す。実績ゼロと誤報しないよう明示分岐する
   if (r && r.error) return toast("実績取得失敗: " + r.error + "", "err");
   catalog = r.events || [];
 } catch (e) {
   return toast("実績取得失敗: " + e.message, "err");
 }
 if (!catalog.length) {
   return toast("過去大会の種目実績がまだありません。「カタログから選ぶ」をご利用ください。", "err");
 }
 const existingNames = new Set(currentEvents.map(e => e.name));
 const list = h("div", { style: { maxHeight: "60vh", overflow: "auto" } });
 catalog.forEach(it => {
   const exists = existingNames.has(it.name);
   const row = h("label", {
     style: { display: "flex", alignItems: "center", gap: "10px",
       padding: "8px 12px", borderRadius: "5px",
       border: "1px solid var(--border)", marginBottom: "4px",
       background: exists ? "#f0fdf4" : "#fff",
       cursor: exists ? "default" : "pointer",
       opacity: exists ? 0.6 : 1 } });
   const cb = h("input", { type: "checkbox", "data-event": JSON.stringify(it),
     disabled: exists ? "" : null, checked: exists ? "" : null });
   row.appendChild(cb);
   row.appendChild(h("div", { style: { flex: 1 } },
     h("div", { style: { fontWeight: 600 } }, it.name),
     h("div", { className: "text-xs text-sub" },
       it.type === "team" ? `団体戦 / ${it.per_team || 6}人` : (it.type === "doubles" ? "ダブルス" : "個人戦"),
       "　¥", (it.fee || 0).toLocaleString("ja-JP"),
       "　· ", (it.count || 1) + "大会で使用")));
   if (exists) row.appendChild(h("span", { style: { color: "#15803d", fontSize: "11px" } }, "追加済"));
   list.appendChild(row);
 });
 const body = h("div", {},
   h("div", { className: "text-sm mb-3" },
     "過去の大会で使った種目です (使用回数が多い順)。追加したい種目にチェックを入れて「選択した種目を追加」を押してください。"),
   list,
 );
 const foot = h("div", { className: "flex gap-2" },
   h("button", { className: "btn", onClick: (e) => {
     const cbs = list.querySelectorAll("input[type='checkbox']:checked:not([disabled])");
     let added = 0;
     cbs.forEach(cb => {
       try {
         const ev = JSON.parse(cb.dataset.event);
         delete ev.count;   // count は表示用メタ。保存データからは落とす
         if (!existingNames.has(ev.name)) { currentEvents.push(ev); added++; }
       } catch {}
     });
     toast(added + " 種目を追加しました", "ok");
     // ★自分(ピッカー)のモーダルだけ閉じる。querySelector だと親の新規大会モーダルを消してしまう
     e.target.closest(".modal-bg")?.remove();
     if (onApply) onApply();
   } }, "選択した種目を追加"),
   h("button", { className: "btn btn-ghost",
     onClick: (e) => e.target.closest(".modal-bg")?.remove() }, "閉じる"),
 );
 openModal("よく使う種目から追加", body, foot);
 },

 // ── ユーザー保存テンプレート 管理 ──
 openUserEventTemplates(currentEvents, onApply) {
 const tpls = (() => { try { return JSON.parse(localStorage.getItem("ktta_event_templates") || "[]"); } catch (e) { return []; } })();
 const body = h("div", {});
 if (!tpls.length) {
   body.appendChild(h("div", { className: "empty-state",
     style: { padding: "30px 20px" } },
     "保存されたテンプレートがありません。" ,
     h("div", { className: "text-sm mt-2 text-sub" },
       "種目を編集後、「テンプレ保存」ボタンから現在の種目セットを保存できます。")));
 } else {
   body.appendChild(h("div", { className: "text-sm mb-3" },
     "保存済みテンプレートを読み込むと、現在の種目リストが置き換わります。"));
   tpls.forEach((tpl, idx) => {
     const card = h("div", { style: { padding: "12px",
       background: "#fff", border: "1px solid var(--border)",
       borderRadius: "6px", marginBottom: "6px",
       display: "flex", gap: "10px", alignItems: "center" } });
     card.appendChild(h("div", { style: { flex: 1 } },
       h("div", { style: { fontWeight: 700 } }, tpl.name),
       h("div", { className: "text-xs text-sub" },
         (tpl.events || []).length + "種目  ·  保存: " +
         new Date(tpl.saved_at || Date.now()).toLocaleString("ja-JP"))));
     card.appendChild(h("button", { className: "btn btn-sm",
       onClick: () => {
         if (!confirm("テンプレート「" + tpl.name + "」を読み込みます。現在の種目は置き換わります。")) return;
         currentEvents.length = 0;
         (tpl.events || []).forEach(e => currentEvents.push(JSON.parse(JSON.stringify(e))));
         toast("テンプレートを読み込みました", "ok");
         document.querySelector(".modal-bg")?.remove();
         if (onApply) onApply();
       } }, "読込"));
     card.appendChild(h("button", { className: "btn btn-sm btn-danger",
       onClick: () => {
         if (!confirm("テンプレート「" + tpl.name + "」を削除しますか?")) return;
         const t2 = tpls.filter((_, i) => i !== idx);
         localStorage.setItem("ktta_event_templates", JSON.stringify(t2));
         toast("削除しました", "ok");
         document.querySelector(".modal-bg")?.remove();
       } }, "削除"));
     body.appendChild(card);
   });
 }
 const foot = h("button", { className: "btn btn-ghost",
   onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる");
 openModal("ユーザーテンプレート 管理", body, foot);
 },

 // ── 準備モードセクション (組合せ表アップロード) ──

 async changeStatus(t, newStatus) {
 if (!confirm(`大会ステータスを「${newStatus}」に変更しますか？`)) return;
 await api.put(`/api/tournaments/${t.id}`, { status: newStatus });
 toast("ステータス変更しました", "ok");
 await A.openTournament(t.id);
 },

 // ── 取込結果ファクトチェック モーダル ──
 // parse_kumiawase_chart.py / parse_jtta_excel.py の preview 結果を視覚化
 // ── seed-list(主経路)複数種目プレビュー: 種目ごとに解析結果＋品質警告を出し、確認後に取込 ──
 // 取込前のファクトチェック。各種目の出場者(氏名/所属/相方)を一覧し、相方欠落・氏名重複・
 // 組番号欠番などを目立つバナーで提示する。読み取り違いに operator が気づける状態で取り込む。
 showSeedListPreview(preview, tournamentId, usedParser) {
   const events = Array.isArray(preview.events) ? preview.events : [];
   // 良性寄り(黄・ℹ): 欠番/名簿の過大・表記揺れ・同名。要確認(赤・⚠): 相方欠落/氏名重複/名簿取りこぼし。
   const yellow = new Set(["seed_gap", "roster_extra", "roster_variant", "roster_dup"]);
   const noticeStyle = (type) => yellow.has(type)
     ? { bg: "#fffbeb", border: "#f59e0b", color: "#92400e", icon: "ℹ" }
     : { bg: "#fef2f2", border: "#dc2626", color: "#991b1b", icon: "" };
   const totalCount = events.reduce((s, e) => s + (e.count || (e.players || []).length), 0);
   const totalNotices = events.reduce((s, e) => s + (e.notices || []).length, 0);
   // どの読取エンジンが使われたか(#機能B・低コスト改善)。罫線精読(Python)以外は取りこぼしが
   // 相対的に出やすいため、種目カードの内容を念入りに確認するよう一言添える。
   const parserLabel = (up) => {
     if (!up) return null;
     if (up.startsWith("bracket_parser")) return { text: "罫線読取(主系統)", warn: false };
     if (up.includes("複数種目シート分割")) return { text: "簡易読取(副系統・複数種目分割)", warn: true };
     if (up.startsWith("parse_bracket_seedlist")) return { text: "簡易読取(副系統)", warn: true };
     if (up.startsWith("parse_ktta_bracket")) return { text: "簡易読取(旧版)", warn: true };
     return { text: up, warn: false };
   };
   const pl = parserLabel(usedParser);

   const head = h("div", { style: { padding: "10px 14px", background: "#eff6ff",
     borderLeft: "4px solid #3b82f6", borderRadius: "0 4px 4px 0", marginBottom: "12px" } },
     h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
       h("div", { className: "font-bold", style: { fontSize: "16px" } }, "組合せ表 取込プレビュー（ファクトチェック）"),
       pl ? h("span", { style: { fontSize: "11px", fontWeight: 700, padding: "2px 8px", borderRadius: "999px",
         background: pl.warn ? "#fef3c7" : "#d1fae5", color: pl.warn ? "#78350f" : "#065f46" } }, pl.text) : null),
     h("div", { className: "text-sm text-sub mt-1" },
       `${events.length}種目 ・ 計${totalCount}名/組` + (totalNotices ? ` ・ 要確認 ${totalNotices}件` : " ・ 警告なし")),
     h("div", { className: "text-xs text-sub mt-1" },
       "下の内容で取り込みます（表の並び順そのまま）。読み取り違いがあれば取込後にトーナメント管理で修正できます。"));

   // 編集セル(氏名/所属/相方/相方所属)。値は players 配列を直接書き換える(確定時にそのまま送信)。
   const cellInput = (obj, key, ph) => h("input", {
     className: "input", value: obj[key] || "", placeholder: ph || "",
     style: { fontSize: "12px", padding: "3px 6px", width: "100%", minWidth: "80px" },
     onInput: (e) => { obj[key] = e.target.value; },
   });

   // 1種目カードを描画。編集(削除/欠落選手の追加)後は renderPreview() で再描画する。
   const buildCard = (ev) => {
     const isD = ev.format === "doubles" || (ev.players || []).some(p => p.is_doubles || p.partner_name);
     const card = h("div", { className: "card", style: { padding: "10px 14px", marginBottom: "10px" } });
     card.appendChild(h("div", { className: "font-bold mb-1", style: { fontSize: "14px",
       borderBottom: "2px solid #1e2a4a", paddingBottom: "4px", display: "inline-block" } },
       `${ev.event}（${isD ? "ダブルス" : "シングルス"} ・ ${(ev.players || []).length}${isD ? "組" : "名"}）`));
     // 品質警告バナー(roster_missing は欠落選手を1名ずつ追加できるボタン付き)
     (ev.notices || []).forEach(n => {
       const st = noticeStyle(n.type);
       const banner = h("div", { style: { margin: "6px 0", padding: "8px 12px", background: st.bg,
         border: "1px solid " + st.border, borderRadius: "6px", fontSize: "12px", color: st.color, fontWeight: 600 } },
         `${st.icon} ${n.detail || n.type}`);
       if (n.type === "roster_missing") {
         banner.appendChild(h("button", { className: "btn btn-sm", style: { marginLeft: "8px" },
           onClick: () => {
             // 末尾に空の1名を追加(as_drawn では末尾配置=位置調整はトーナメント管理で)。
             ev.players.push({ name: "", team: "", seed: (ev.players.length + 1) });
             renderPreview();
           } }, "この種目に選手を1名追加"));
       }
       card.appendChild(banner);
     });
     if (!(ev.notices || []).length) {
       card.appendChild(h("div", { style: { margin: "6px 0", padding: "6px 12px", background: "#d1fae5",
         border: "1px solid #10b981", borderRadius: "6px", fontSize: "12px", color: "#065f46", fontWeight: 600 } },
         "警告なし"));
     }
     // 読み取り違いはこの場で直せる(氏名/所属/相方をその場編集・行削除)。位置調整のみトーナメント管理へ。
     card.appendChild(h("div", { className: "text-xs text-sub", style: { margin: "4px 0" } },
       "読み取り違いはこの表で直接修正できます(氏名・所属・相方)。誤読の行は「削除」、欠落は上のボタンで追加。 ",
       h("strong", {}, "シード"), "は紙のトーナメント表で1回戦がない(罫線が長い)選手の「登場回戦」を2以上にすると、1回戦不戦勝(BYE)で登場回戦から始まります。"));
     const tblWrap = h("div", { style: { overflow: "auto", maxHeight: "300px", marginTop: "6px" } });
     const tbl = h("table", { className: "tbl", style: { fontSize: "12px" } });
     tbl.appendChild(h("thead", {}, h("tr", {},
       h("th", { style: { width: "32px" } }, "#"),
       h("th", {}, "氏名"), h("th", { style: { width: "22%" } }, "所属"),
       isD ? h("th", {}, "パートナー") : null,
       isD ? h("th", { style: { width: "22%" } }, "パートナー所属") : null,
       h("th", { style: { width: "78px" }, title: "1=1回戦から / 2=シード(2回戦から) / 3以上=スーパーシード" }, "登場回戦"),
       h("th", { style: { width: "44px" } }, ""))));
     const tb = h("tbody", {});
     (ev.players || []).forEach((p, i) => {
       const noPartner = isD && !(p.partner_name || "").trim();
       // 登場回戦(シード): 1=通常, 2=シード(1回戦BYE), 3以上=スーパーシード。既定1。
       const roundSel = h("select", { className: "input",
         style: { fontSize: "12px", padding: "3px 4px", width: "100%" },
         title: "紙の罫線で1回戦がない(シード)選手は2以上に。1=1回戦から",
         onChange: (e) => { p.entry_round = parseInt(e.target.value) || 1; } },
         [1, 2, 3, 4, 5, 6].map(v => h("option", { value: v, selected: (parseInt(p.entry_round) || 1) === v ? "" : null },
           v === 1 ? "1回戦" : v + "回戦")));
       tb.appendChild(h("tr", { style: noPartner ? { background: "#fef2f2" } : {} },
         h("td", { style: { textAlign: "center", color: "#64748b" } }, String(i + 1)),
         h("td", {}, cellInput(p, "name", "氏名")),
         h("td", {}, cellInput(p, "team", "所属")),
         isD ? h("td", {}, cellInput(p, "partner_name", "相方")) : null,
         isD ? h("td", {}, cellInput(p, "partner_team", "相方所属")) : null,
         h("td", {}, roundSel),
         h("td", { style: { textAlign: "center" } },
           h("button", { className: "btn btn-sm btn-ghost", title: "この行を削除",
             style: { color: "#dc2626", padding: "2px 6px" },
             onClick: () => { ev.players.splice(i, 1); renderPreview(); } }, "×"))));
     });
     tbl.appendChild(tb); tblWrap.appendChild(tbl); card.appendChild(tblWrap);
     return card;
   };

   const renderPreview = () => {
     document.querySelector(".modal-bg")?.remove();
     const body = h("div", { style: { maxHeight: "70vh", overflow: "auto", padding: "0 4px" } },
       head, ...events.map(buildCard));
     const foot = h("div", { className: "flex gap-2" },
       h("button", { className: "btn", onClick: async () => {
         // 全種目をまとめて渡し、申込との対応を1つの一覧で確かめる
         const r = await BracketImport.run(tournamentId, { format: "tabletennis-tournament-v1", brackets: events.map(ev => ({
           format: "tabletennis-seed-list-v1", event: ev.event,
           players: (ev.players || []).filter(p => (p.name || "").trim()),   // 空氏名の行(未入力の追加枠)は送らない
           regenerate: true, auto_link_to_players: true, auto_create_players: true, placement: "as_drawn",
         })) }, `${events.length}種目を取り込みますか？`);
         if (!r) return;
         if (r.error) return toast(r.error, "err");
         const fails = BracketImport.failedText(r);
         document.querySelector(".modal-bg")?.remove();
         if (fails) toast("一部失敗: " + fails, "err");
         else toast(`${events.length}種目を取込 - 出場選手DBに自動連携しました(読み取り違いは「表を確認・修正」から直せます)`, "ok");
         await A.openTournament(tournamentId);
       } }, "この内容で取込"),
       h("button", { className: "btn btn-ghost",
         onClick: () => document.querySelector(".modal-bg")?.remove() }, "キャンセル"));
     openModal("組合せ表 取込プレビュー（ファクトチェック）", body, foot);
   };
   renderPreview();
 },

 // ── 取込後の品質警告提示(直接取込でプレビューを省いた場合の安全網) ──
 showImportQualityNotices(noticeList, total) {
   const yellow = new Set(["seed_gap", "roster_extra", "roster_variant", "roster_dup"]);
   const st = (type) => yellow.has(type)
     ? { bg: "#fffbeb", border: "#f59e0b", color: "#92400e", icon: "ℹ" }
     : { bg: "#fef2f2", border: "#dc2626", color: "#991b1b", icon: "" };
   const body = h("div", { style: { maxHeight: "60vh", overflow: "auto", padding: "0 4px" } },
     h("div", { style: { padding: "10px 14px", background: "#eff6ff", borderLeft: "4px solid #3b82f6",
       borderRadius: "0 4px 4px 0", marginBottom: "12px" } },
       h("div", { className: "font-bold", style: { fontSize: "15px" } }, `取込完了（${total}試合生成）・確認推奨`),
       h("div", { className: "text-xs text-sub mt-1" },
         "取り込みは完了しています。下記は読み取り精度の確認ポイントです。必要ならトーナメント管理で修正してください。")),
     ...noticeList.map(n => {
       const s = st(n.type);
       return h("div", { style: { margin: "6px 0", padding: "8px 12px", background: s.bg,
         border: "1px solid " + s.border, borderRadius: "6px", fontSize: "12px", color: s.color } },
         h("span", { style: { fontWeight: 700 } }, `[${n.event}] `), `${s.icon} ${n.detail || n.type}`);
     }));
   const foot = h("div", { className: "flex gap-2" },
     h("button", { className: "btn", onClick: () => document.querySelector(".modal-bg")?.remove() }, "確認しました"));
   openModal("取込の品質確認", body, foot);
 },

 // Excelの読取結果を確かめる画面。氏名・回戦・対戦の組を確認した後に本登録する。
 showImportPreview(preview, tournamentId, usedParser) {
 const matches = preview.matches || [];
 const players = preview.players || [];
 const warnings = preview.warnings || [];
 const autoFixed = preview.auto_fixed || [];
 const meta = preview._meta || {};

 // ラウンドごとに matches をグループ化
 const byRound = {};
 matches.forEach(m => {
 const r = m.bracket_round || 1;
 (byRound[r] = byRound[r] || []).push(m);
 });
 const rounds = Object.keys(byRound).map(Number).sort((a, b) => a - b);

 // どの読取エンジンが使われたか(#機能B・低コスト改善)。showSeedListPreviewと同じ規則。
 const parserLabel = (up) => {
   if (!up) return null;
   if (up.startsWith("bracket_parser")) return { text: "罫線読取(主系統)", warn: false };
   if (up.startsWith("parse_pdf_bracket")) return { text: "PDF読取", warn: false };
   if (up.startsWith("parse_template_bracket")) return { text: "取込テンプレ", warn: false };
   if (up.includes("複数種目シート分割")) return { text: "簡易読取(副系統・複数種目分割)", warn: true };
   if (up.startsWith("parse_bracket_seedlist")) return { text: "簡易読取(副系統)", warn: true };
   if (up.startsWith("parse_ktta_bracket")) return { text: "簡易読取(旧版)", warn: true };
   return { text: up, warn: false };
 };
 const pl = parserLabel(usedParser);

 // ヘッダーサマリー
 const head = h("div", { style: { padding: "10px 14px", background: "#eff6ff",
 borderLeft: "4px solid #3b82f6", borderRadius: "0 4px 4px 0",
 marginBottom: "12px" } },
 h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
 h("div", { className: "font-bold", style: { fontSize: "16px" } },
 `${preview.event || "(種目未指定)"} - 取込プレビュー`),
 pl ? h("span", { style: { fontSize: "11px", fontWeight: 700, padding: "2px 8px", borderRadius: "999px",
   background: pl.warn ? "#fef3c7" : "#d1fae5", color: pl.warn ? "#78350f" : "#065f46" } }, pl.text) : null),
 h("div", { className: "text-sm text-sub mt-1" },
 `形式: ${meta.is_doubles ? "ダブルス" : "シングルス"} ・ ` +
 `${matches.length ? `${matches.length} 試合 / ${rounds.length} ラウンド` :
 players.length ? `${players.length} 選手 (シードリスト)` : "データなし"}`),
 );

 // 自動修正セクション (parser が自動的に直した項目)
 const autoFixSection = h("div", {});
 if (autoFixed.length) {
 autoFixSection.appendChild(h("div", {
 style: { padding: "10px 14px", background: "#dbeafe",
 borderLeft: "4px solid #2563eb", borderRadius: "0 4px 4px 0",
 marginBottom: "12px" } },
 h("div", { className: "font-bold mb-1",
 style: { color: "#1e40af" } },
 `[自動修正] ${autoFixed.length} 件の項目を補正しました`),
 h("ul", { style: { margin: 0, paddingLeft: "20px", fontSize: "13px",
 lineHeight: "1.6", color: "#1e3a8a" } },
 ...autoFixed.map(a => h("li", {}, a.message || JSON.stringify(a)))),
 ));
 }

 // 警告セクション (重大エラーを目立たせる)
 const warningSection = h("div", {});
 if (warnings.length) {
 const warnColor = warnings.length > 5 ? "#dc2626" : "#d97706";
 warningSection.appendChild(h("div", {
 style: { padding: "12px 16px", background: "#fef3c7",
 border: "2px solid " + warnColor, borderRadius: "6px",
 marginBottom: "12px" } },
 h("div", { className: "font-bold mb-2",
 style: { color: warnColor, fontSize: "14px" } },
 `[警告] ${warnings.length} 件の問題を検出`),
 h("ul", { style: { margin: 0, paddingLeft: "20px", fontSize: "13px" } },
 ...warnings.slice(0, 15).map(w =>
 h("li", { style: { marginBottom: "4px" } }, w.message || JSON.stringify(w))),
 warnings.length > 15
 ? h("li", { className: "text-sub" },
 `他 ${warnings.length - 15} 件 ...`)
 : null,
 ),
 ));
 } else if (matches.length || players.length) {
 warningSection.appendChild(h("div", {
 style: { padding: "10px 14px", background: "#d1fae5",
 border: "1px solid #10b981", borderRadius: "6px",
 marginBottom: "12px" } },
 h("div", { className: "font-bold", style: { color: "#065f46" } },
 "[OK] 警告なし - データチェック合格")));
 }

 // ラウンド表示 (試合がある場合)
 const roundsSection = h("div", {});
 if (matches.length) {
 rounds.forEach(r => {
 const ms = byRound[r];
 const roundName = ms[0].round || `${r}回戦`;
 const card = h("div", { className: "card",
 style: { padding: "10px 14px", marginBottom: "8px",
 background: r === 1 ? "#fff" : "#f9fafb" } });
 card.appendChild(h("div", { className: "font-bold mb-2",
 style: { fontSize: "13px", color: "#1e2a4a",
 borderBottom: "2px solid #1e2a4a", paddingBottom: "4px",
 display: "inline-block" } },
 `${roundName} (${ms.length} 試合)`));
 const tbl = h("table", { className: "tbl",
 style: { fontSize: "12px", marginTop: "4px" } });
 const tbody = h("tbody", {});
 ms.forEach((m, i) => {
 const rawP1 = m.player1_name || (i === 0 ? "(空)" : "");
 const rawP2 = m.player2_name || "";
 const isBye = (rawP1 === "BYE" || rawP2 === "BYE");
 const hasMissing = !rawP1 || !rawP2;
 // BYE は表示しない(#8): 名前を薄いダッシュに置換(シードの繰上進出として見せる)
 const byeCell = h("span", { style: { color: "#cbd5e1", fontStyle: "italic" } }, "ー（不戦）");
 const cellOf = (nm) => nm === "BYE" ? byeCell.cloneNode(true) : (nm || h("span", { className: "text-sub" }, "(未定)"));
 tbody.appendChild(h("tr", {
 style: hasMissing && !isBye ? { background: "#fef2f2" } : {} },
 h("td", { style: { width: "60px", color: "#64748b" } },
 `#${m.match_no || (m.bracket_pos != null ? m.bracket_pos + 1 : i + 1)}`),
 h("td", { style: { width: "40%" } }, cellOf(rawP1)),
 h("td", { style: { width: "40px", textAlign: "center", color: "#64748b" } }, "vs"),
 h("td", {}, cellOf(rawP2)),
 ));
 });
 tbl.appendChild(tbody);
 card.appendChild(tbl);
 roundsSection.appendChild(card);
 });
 }

 // 選手リスト表示 (seed-list / bracket-tree どちらでも) — 手動修正対応
 const editablePlayers = JSON.parse(JSON.stringify(players)); // ディープコピー
 // bracket-tree モードの matches から player 列を再構築する場合
 if (!editablePlayers.length && matches.length) {
   const seen = new Set();
   matches.forEach(m => {
     [["player1_name","player1_team"],["player2_name","player2_team"]].forEach(([nk,tk]) => {
       const nm = m[nk]; if (!nm || nm === "BYE") return;
       const key = nm + "|" + (m[tk] || "");
       if (seen.has(key)) return;
       seen.add(key);
       editablePlayers.push({ name: nm, team: m[tk] || "" });
     });
   });
 }

 const playerCard = h("div", { className: "card", style: { padding: "12px 14px" } });
 const playerHead = h("div", { className: "flex gap-2 mb-2",
   style: { alignItems: "center", flexWrap: "wrap" } },
   h("div", { className: "font-bold", style: { flex: 1 } },
     `選手リスト (${editablePlayers.length} 名)`),
   h("button", { className: "btn btn-sm btn-ghost", title: "全行で氏名と所属チームを一括入れ替え",
     onClick: () => {
       editablePlayers.forEach(p => {
         const tmp = p.name; p.name = p.team || ""; p.team = tmp || "";
       });
       LV_redrawPlayers();
     } }, "氏名 ⇄ 所属 一括入替"),
 );
 playerCard.appendChild(playerHead);
 playerCard.appendChild(h("div", { className: "text-xs text-sub mb-2" },
   "左=氏名 / 右=所属チーム の前提で取り込まれます。逆転している場合は ⇄ ボタンか各行右側の入替ボタンで修正してください。"));
 // 氏名/所属の振り分け確認パネル(例を示し、逆なら全員入替=芋づる式)。中身は LV_redrawPlayers 定義後に描画。
 const patternBox = h("div", { style: { margin: "0 0 10px", padding: "10px 12px", background: "#eff6ff", border: "1px solid #93c5fd", borderRadius: "8px" } });
 playerCard.appendChild(patternBox);

 const tblWrap = h("div", { style: { overflow: "auto", maxHeight: "320px" } });
 const tbl = h("table", { className: "tbl", style: { fontSize: "12px" } });
 tbl.appendChild(h("thead", {}, h("tr", {},
   h("th", { style: { width: "40px" } }, "#"),
   h("th", {}, "氏名"),
   h("th", { style: { width: "32%" } }, "所属チーム"),
   meta.is_doubles ? h("th", {}, "パートナー氏名") : null,
   meta.is_doubles ? h("th", { style: { width: "26%" } }, "パートナー所属") : null,
   h("th", { style: { width: "32px" } }, ""),
 )));
 const tbody = h("tbody", {});
 tbl.appendChild(tbody);
 tblWrap.appendChild(tbl);
 playerCard.appendChild(tblWrap);
 roundsSection.appendChild(playerCard);

 // 再描画関数 (一括入替/個別入替/編集 で呼ばれる)
 const LV_redrawPlayers = () => {
   clear(tbody);
   editablePlayers.forEach((p, idx) => {
     const isSurnameOnly = !meta.is_doubles && p.name && !p.name.includes(" ");
     tbody.appendChild(h("tr", {
       style: isSurnameOnly ? { background: "#fff7ed" } : {} },
       h("td", { style: { textAlign: "center", color: "#64748b" } }, String(idx + 1)),
       h("td", {},
         h("input", { className: "input input-sm",
           style: { fontWeight: 700 },
           value: p.name || "",
           onInput: (e) => { p.name = e.target.value; },
         }),
         isSurnameOnly ? h("div", {
           style: { fontSize: "11px", color: "#d97706", marginTop: "2px" } },
           "苗字のみの可能性") : null),
       h("td", {},
         h("input", { className: "input input-sm",
           value: p.team || "",
           onInput: (e) => { p.team = e.target.value; } })),
       meta.is_doubles ? h("td", {},
         h("input", { className: "input input-sm",
           value: p.partner_name || "",
           onInput: (e) => { p.partner_name = e.target.value; } })) : null,
       meta.is_doubles ? h("td", {},
         h("input", { className: "input input-sm",
           placeholder: "相方の所属(別チームなら)",
           value: p.partner_team || "",
           onInput: (e) => { p.partner_team = e.target.value; } })) : null,
       h("td", {},
         h("button", { className: "btn btn-sm btn-ghost", title: "この行の氏名と所属を入替",
           style: { padding: "4px 8px", minWidth: 0 },
           onClick: () => {
             const tmp = p.name; p.name = p.team || ""; p.team = tmp || "";
             LV_redrawPlayers();
           } }, "⇄")),
     ));
   });
 };
 LV_redrawPlayers();

 // 氏名/所属の振り分け確認: 先頭数名を例に出し、逆なら全員入替(芋づる式)をワンクリックで。
 const renderPatternBox = () => {
   clear(patternBox);
   patternBox.appendChild(h("div", { style: { fontWeight: 700, fontSize: "13px", marginBottom: "6px", color: "#1e3a8a" } },
     "氏名／所属チームの振り分けを確認してください"));
   if (meta.is_doubles) patternBox.appendChild(h("div", { className: "text-xs", style: { color: "#1e3a8a", marginBottom: "6px", lineHeight: "1.6" } },
     "ダブルスは「選手2名を上下に並べ、右に所属（2人同じなら所属1つ／別チームなら各自の所属）」として読み取ります。ペアの相手や所属が違う場合は、下の表の『パートナー氏名／パートナー所属』で修正してください。"));
   const samples = editablePlayers.slice(0, 3).filter(p => p && (p.name || p.team));
   if (samples.length) {
     patternBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "3px" } }, "例（先頭の選手）：この振り分けで正しいですか？"));
     const tb = h("table", { style: { fontSize: "12px", marginBottom: "6px" } });
     tb.appendChild(h("thead", {}, h("tr", {},
       h("th", { style: { textAlign: "left", padding: "2px 16px 2px 0", color: "#1d4ed8" } }, "氏名"),
       h("th", { style: { textAlign: "left", padding: "2px 8px", color: "#1d4ed8" } }, "所属チーム"))));
     const tbb = h("tbody", {});
     samples.forEach(p => tbb.appendChild(h("tr", {},
       h("td", { style: { fontWeight: 700, padding: "2px 16px 2px 0" } }, p.name || "(空)"),
       h("td", { style: { padding: "2px 8px", color: "#475569" } }, p.team || "(空)"))));
     tb.appendChild(tbb);
     patternBox.appendChild(tb);
   }
   patternBox.appendChild(h("div", { className: "flex gap-2", style: { flexWrap: "wrap", alignItems: "center" } },
     h("button", { className: "btn btn-sm", style: { background: "#dc2626", color: "#fff", borderColor: "#b91c1c" },
       onClick: () => { editablePlayers.forEach(p => { const tmp = p.name; p.name = p.team || ""; p.team = tmp || ""; }); LV_redrawPlayers(); renderPatternBox(); } },
       "⇄ 逆です：全員『氏名↔所属』を入れ替え"),
     h("span", { className: "text-xs text-sub" }, "1か所直すのと同じパターンで全員に反映。個別は各行の ⇄ / 下の表で修正できます。")));
 };
 renderPatternBox();

 // 取込時に editablePlayers を反映するため preview を上書き
 preview._editablePlayers = editablePlayers;

 // モーダル本体
 const body = h("div", { style: { maxHeight: "70vh", overflow: "auto", padding: "0 4px" } },
 head, autoFixSection, warningSection, roundsSection);

 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn",
 onClick: async () => {
 // 編集された editablePlayers を反映
 // placement: as_drawn = 取り込んだ表通りに対戦を固定配置 (再シードしない)
 const payload = { ...preview, regenerate: true, auto_link_to_players: true, placement: "as_drawn" };
 if (preview._editablePlayers && preview._editablePlayers.length) {
   payload.players = preview._editablePlayers;
   // bracket-tree 形式の matches にも反映 (氏名・所属を更新)
   if (Array.isArray(payload.matches) && payload.matches.length) {
     const byName = {};
     // 元の対応から新しい name/team へのマッピングを作成
     (preview.players || []).forEach((orig, i) => {
       const updated = preview._editablePlayers[i];
       if (orig && updated) {
         byName[orig.name + "|" + (orig.team || "")] = updated;
       }
     });
     payload.matches = payload.matches.map(m0 => {
       const m = { ...m0 };   // 取り込みをやめて直し直せるよう、元の表は書き換えない
       const swap = (nk, tk) => {
         const k = (m[nk] || "") + "|" + (m[tk] || "");
         const upd = byName[k];
         if (upd) { m[nk] = upd.name; m[tk] = upd.team; }
       };
       swap("player1_name", "player1_team");
       swap("player2_name", "player2_team");
       return m;
     });
   }
 }
 delete payload._editablePlayers;
 const r = await BracketImport.run(tournamentId, payload, "この内容でトーナメントへ取り込みますか？");
 if (!r) return;
 if (r.error) return toast(r.error, "err");
 toast("取込完了 - 出場選手DBに自動連携しました(読み取り違いは「表を確認・修正」から直せます)", "ok");
 document.querySelector(".modal-bg")?.remove();
 await A.openTournament(tournamentId);
 } }, "この内容で取込"),
 h("button", { className: "btn btn-ghost",
 onClick: () => document.querySelector(".modal-bg")?.remove() }, "キャンセル"),
 );
 openModal(`取込プレビュー: ${preview.event || ""} (ファクトチェック)`, body, foot);
 },

 // ── 初心者向けエラーモーダル + 自動修正提案 ──
 showFriendlyError(error, stderr) {
 // エラーキーワードからユーザー向け説明を生成
 const errStr = String(error || "");
 const stderrStr = String(stderr || "");
 const lower = (errStr + " " + stderrStr).toLowerCase();
 let userMsg = "";
 let suggestions = [];

 if (errStr.includes("シート") && errStr.includes("見つかり")) {
 userMsg = "指定されたシート名が Excel ファイルに見つかりません。";
 suggestions = [
 "シート名欄を空欄にして再試行 (最初のシートが使われます)",
 "Excelを開き、画面下部のタブ名を確認してください (大文字小文字も区別)",
 ];
 } else if (errStr.includes("ファイル") && errStr.includes("見つかり")) {
 userMsg = "ファイルが処理中に失われました。";
 suggestions = ["もう一度ファイルを選択して再アップロードしてください"];
 } else if (errStr.includes("認識") || errStr.includes("解析失敗") || lower.includes("parse")) {
 userMsg = "Excel ファイルの形式が認識できませんでした。";
 suggestions = [
 "卓球協会 標準のトーナメント表形式 (罫線で対戦が描かれているもの) を使用してください",
 "セルの結合が多いと、うまく読み取れない場合があります",
 "別シートに記載例/サンプルがある場合、それらは無視されます",
 ];
 } else if (errStr.includes("出場選手が2人未満") || errStr.includes("2人以上")) {
 userMsg = "選手が 2 名未満なので、トーナメントを生成できません。";
 suggestions = [
 "シート名を確認してください (空シート/サンプルシートの可能性)",
 "Excel ファイル内の選手名欄が予想と異なる列にある可能性があります",
 "「シングルス」「ダブルス」「団体」など、シート名にイベント種別を含めると判定精度が向上します",
 ];
 } else if (errStr.includes("python")) {
 userMsg = "ファイルの読み取り処理を開始できませんでした。";
 suggestions = [
 "システムの管理担当にご連絡ください（読み取り機能の不具合の可能性）",
 ];
 } else {
 userMsg = errStr || "原因不明のエラーが発生しました。";
 suggestions = [
 "別の Excel ファイルで試して問題が再現するか確認してください",
 "ファイルが破損していないか確認 (Excel で正常に開けるか)",
 ];
 }

 const body = h("div", {},
 h("div", { style: { padding: "14px 18px", background: "#fef2f2",
 border: "2px solid #dc2626", borderRadius: "6px",
 marginBottom: "14px" } },
 h("div", { className: "font-bold", style: { fontSize: "16px", color: "#991b1b", marginBottom: "8px" } },
 "[エラー] " + userMsg),
 h("div", { className: "text-xs",
 style: { color: "#7f1d1d", fontFamily: "monospace",
 background: "#fee2e2", padding: "6px 10px",
 borderRadius: "3px", marginTop: "8px",
 wordBreak: "break-all" } },
 errStr.slice(0, 200)),
 ),
 suggestions.length ? h("div", { style: { padding: "12px 14px",
 background: "#eff6ff", borderLeft: "4px solid #3b82f6",
 borderRadius: "0 4px 4px 0" } },
 h("div", { className: "font-bold", style: { color: "#1e40af", marginBottom: "6px" } },
 "考えられる対処方法:"),
 h("ul", { style: { margin: 0, paddingLeft: "20px", fontSize: "13px",
 lineHeight: "1.8", color: "#1e3a8a" } },
 ...suggestions.map(s => h("li", {}, s))),
 ) : null,
 stderrStr ? h("details", { style: { marginTop: "14px" } },
 h("summary", { style: { cursor: "pointer", fontSize: "12px",
 color: "#64748b" } }, "開発者向け詳細 (技術情報)"),
 h("pre", { style: { fontSize: "11px", background: "#0f172a",
 color: "#e2e8f0", padding: "10px", borderRadius: "4px",
 marginTop: "6px", maxHeight: "200px", overflow: "auto",
 whiteSpace: "pre-wrap" } }, stderrStr.slice(0, 800))
 ) : null,
 );
 const foot = h("button", { className: "btn",
 onClick: () => document.querySelector(".modal-bg")?.remove() },
 "閉じる");
 openModal("Excel取込エラー", body, foot);
 },

 renderEntrantsSection(t) {
 const card = h("div", { className: "card" });
 const inner = h("div", {});
 card.appendChild(h("div", { className: "card-head" },
 h("div", {},
   h("div", { className: "card-title" }, "出場選手 (名簿)"),
   h("div", { className: "card-title-sub" }, "トーナメント作成・進行に使う選手名簿")),
 h("div", { className: "flex gap-2 flex-wrap" },
 // 運営に必須の名簿操作 (主役)
 h("button", { className: "btn btn-sm",
 onClick: () => O.openImportChooser(t.id) }, "Excelから取り込む"),
 h("button", { className: "btn btn-sm",
 style: { background: "#fef3c7", color: "#78350f", borderColor: "#fbbf24" },
 onClick: () => A.openDrawNumberDialog(t) }, "抽選番号 自動付与"),
 h("button", { className: "btn btn-sm",
 style: { background: "#ccfbf1", color: "#0f766e", borderColor: "#5eead4" },
 title: "支部色分け・男女/種目タブ・ふりがな順・重複ハイライト・A4見開き印刷",
 onClick: () => A.openAuthedHtmlWindow(`/api/tournaments/${t.id}/roster.html`, KTTAFiles.title("選手名簿", t)) },
 "名簿 (印刷・支部色分け)"),
 h("button", { className: "btn btn-sm",
 style: { background: "#dcfce7", color: "#14532d", borderColor: "#86efac" },
 title: "当日受付用。所属別の確定名簿・保存済み参加費・受付欄を印刷",
 onClick: () => A.openAuthedHtmlWindow(`/api/tournaments/${t.id}/reception.html`, KTTAFiles.title("受付名簿", t)) },
 "受付名簿 (参加費付き)"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.downloadAuthedFile(`/api/tournaments/${t.id}/reception.xlsx`, KTTAFiles.file("受付名簿", t, "xlsx")) }, "受付名簿をExcel"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.openEntrantsTab(t.id) }, "詳細編集"),
 ),
 ));
 card.appendChild(inner);
 // 申込集計・領収書は補助機能として折りたたみに降格 (#151)
 card.appendChild(h("details", { className: "subtools" },
 h("summary", {}, "申込集計・帳票 (補助)"),
 h("div", { className: "subtools-body" },
 h("div", { className: "subtools-note" },
 "手元での確認・予備用の補助機能です。"),
 h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.downloadAggregation(t) }, "集計表ダウンロード"),
 h("button", { className: "btn btn-sm btn-ghost", style: { background: "#ecfdf5", color: "#065f46", borderColor: "#a7f3d0" },
 onClick: () => A.downloadApplicantsXlsx(t), title: "申込一覧をExcel(.xlsx)で出力" }, "申込一覧をExcel"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.openReceiptsDialog(t) }, "領収書一括出力"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.downloadMatchCards(t) }, "対戦票ダウンロード"),
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => A.openJsonImport(t.id) }, "JSON取込"),
 ))));
 // 非同期で出場選手数を取得して表示
 (async () => {
 try {
 const [stats, validation] = await Promise.all([
 api.get(`/api/tournaments/${t.id}/entrants/stats`),
 api.get(`/api/tournaments/${t.id}/entrants/validate`),
 ]);
 clear(inner);
 if (!Object.keys(stats).length) {
 inner.appendChild(h("div", { className: "empty-state",
 style: { padding: "20px" } },
 h("div", { className: "text-sm mb-2" }, "出場選手が未登録です。"),
 h("div", { className: "text-xs text-sub" },
 "「Excel取込」ボタンから Excel ファイルを直接アップロードできます。"),
 ));
 return;
 }
 const totalEntrants = Object.values(stats).reduce((a, st) => a + (st.total || 0), 0);
 const totalMale = Object.values(stats).reduce((a, st) => a + (st.male || 0), 0);
 const totalFemale = Object.values(stats).reduce((a, st) => a + (st.female || 0), 0);
 inner.appendChild(h("div", { className: "roster-total" },
 h("span", { className: "roster-total-n" }, String(totalEntrants)),
 h("span", { className: "roster-total-l" }, "名 登録"),
 h("span", { className: "roster-total-sub" },
   Object.keys(stats).length + " 種目　",
   h("span", { style: { color: "#2563eb", fontWeight: 700 } }, "男子 " + totalMale),
   " / ",
   h("span", { style: { color: "#db2777", fontWeight: 700 } }, "女子 " + totalFemale))));
 const grid = h("div", { className: "grid grid-auto" });
 Object.entries(stats).forEach(([ev, st]) => {
 const blocks_str = Object.keys(st.blocks).length > 1
 ? Object.entries(st.blocks).map(([b, n]) => `${b}: ${n}`).join(" / ")
 : "";
 grid.appendChild(h("div", { className: "stat-box",
 style: { cursor: "pointer" },
 onClick: () => A.openEntrantsTab(t.id, ev) },
 h("div", { className: "stat-num" }, String(st.total)),
 h("div", { className: "stat-label" }, ev),
 h("div", { className: "text-xs text-sub" },
 `DB連携 ${st.linked}/${st.total}`),
 blocks_str ? h("div", { className: "text-xs text-sub",
 style: { marginTop: "2px" } }, blocks_str) : null,
 ));
 });
 inner.appendChild(grid);
 if (validation.warning_count + validation.error_count > 0) {
 inner.appendChild(h("div", { className: "text-sm mt-2",
 style: { padding: "8px 12px", background: "#fef2f2",
 borderRadius: "6px", color: "var(--accent)" } },
 `データチェック: エラー ${validation.error_count} 件, 警告 ${validation.warning_count} 件 (詳細編集タブで確認)`));
 }
 } catch (e) { console.error(e); }
 })();
 return card;
 },

 // ── 抽選番号 (No.) 自動付与ダイアログ ──
 openDrawNumberDialog(t) {
 const body = h("div", {},
 h("div", { style: { padding: "12px 14px", background: "#fef3c7",
   borderLeft: "4px solid #d97706", borderRadius: "4px", marginBottom: "14px",
   fontSize: "13px", lineHeight: "1.7", color: "#78350f" } },
   h("div", { className: "font-bold mb-1" }, "抽選番号 (No.) を一括で割り当てます"),
   "申込締切後、種目別に No.1, 2, 3, ... を自動で振り直します。",
   h("br"),
   "シード設定済みの選手は seed 順を尊重して上位番号に配置されます。"),

 h("div", { className: "field" },
   h("label", { className: "field-label" }, "対象種目"),
   h("select", { className: "input", id: "dnEvent" },
     h("option", { value: "" }, "すべての種目"),
     // 種目一覧を非同期で埋める
   ),
 ),
 h("div", { className: "field" },
   h("label", { className: "field-label" }, "並び順"),
   h("select", { className: "input", id: "dnMode" },
     h("option", { value: "shuffle" }, "シャッフル (ランダム)・推奨"),
     h("option", { value: "surname" }, "苗字50音順"),
     h("option", { value: "submitted" }, "申込順 (受付日時)"),
   ),
 ),
 h("div", { className: "field" },
   h("label", { style: { display: "flex", alignItems: "center", gap: "6px",
     fontSize: "13px", cursor: "pointer" } },
     h("input", { type: "checkbox", id: "dnForce" }),
     h("span", {}, "既に番号が振られている選手も再割当する (force)")),
   h("div", { className: "text-xs text-sub",
     style: { paddingLeft: "22px", marginTop: "4px" } },
     "OFF: 未割当の選手にだけ番号を振る (差分追加に便利)"),
 ),
 );

 // 種目一覧を取得して select に追加
 setTimeout(async () => {
   try {
     const data = await api.get(`/api/tournaments/${t.id}/roster.json`);
     const sel = document.getElementById("dnEvent");
     if (sel) {
       data.events.forEach(ev => {
         sel.appendChild(h("option", { value: ev.name },
           `${ev.name} (${ev.count}件)`));
       });
     }
   } catch (e) { console.warn(e); }
 }, 100);

 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn", onClick: async () => {
   const event = document.getElementById("dnEvent").value;
   const mode = document.getElementById("dnMode").value;
   const force = document.getElementById("dnForce").checked;
   try {
     const r = await api.post(`/api/tournaments/${t.id}/entrants/auto-number`,
       { event: event || undefined, mode, force });
     const summary = (r.events || []).map(e =>
       `${e.event}: ${e.assigned}/${e.total}件`).join("\n");
     toast(`抽選番号を割当てました\n${summary}`, "ok");
     document.querySelector(".modal-bg")?.remove();
   } catch (e) { toast("失敗: " + e.message, "err"); }
 } }, "実行 (番号を割当)"),
 h("button", { className: "btn btn-ghost",
 onClick: () => A.openAuthedHtmlWindow(`/api/tournaments/${t.id}/roster.html`, KTTAFiles.title("選手名簿", t)) },
 "重複管理表を表示"),
 h("button", { className: "btn btn-ghost",
 onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"),
 );
 openModal("抽選番号 自動付与：" + t.name, body, foot);
 },

 // ── Excel/PDF 直接アップロード ──
 openExcelUpload(tournamentId) {
 const body = h("div", {},
 // ─── この取込で何ができるか(取り違え防止の明確化) ───
 h("div", { style: { marginBottom: "12px" } },
   h("div", { className: "font-bold", style: { fontSize: "14px", marginBottom: "3px" } },
     "トーナメント組合せ表・申込名簿の取込"),
   h("div", { className: "text-sm text-sub" },
     "組合せ表(会長杯/VICTAS杯など)でも、申込名簿のExcelでも、同じ手順で取り込めます。" +
     "アップロードすると読み取り結果のプレビューが出るので、内容を確認してから取り込みます。"),
 ),
 // ─── テンプレダウンロード (推奨) ───
 h("div", {
   style: { padding: "12px 14px", background: "#eff6ff",
            border: "2px solid #2563eb", borderRadius: "6px", marginBottom: "12px" } },
   h("div", { className: "font-bold mb-1", style: { color: "#1e40af" } },
     "正確に取込む方法 (推奨): 取込テンプレを利用"),
   h("div", { className: "text-sm", style: { color: "#1e3a8a", marginBottom: "8px" } },
     "下のテンプレ Excel をダウンロードし、対戦組合せを記入してアップロードすると、" +
     "1回戦から決勝までの全ペアリングが Excel に書いた通り正確に取込まれます。" +
     "シード選手が後半ラウンドから登場する形式 (スーパーシード) にも対応。"),
   h("a", { className: "btn btn-sm",
     style: { background: "#2563eb", color: "#fff" },
     href: "/api/templates/bracket-import.xlsx", download: "" },
     "取込テンプレをダウンロード"),
 ),

 h("div", { className: "text-sm mb-3" },
 "上記テンプレ以外の組合せ表 (会長杯/VICTAS杯など) も取込めます。"),
 h("div", { className: "text-xs text-sub mb-3",
   style: { padding: "8px 10px", background: "#f0fdf4",
            border: "1px solid #cde9d5", borderRadius: "4px" } },
   "対応形式: ",
   h("strong", {}, ".xlsx / .xls (Excel) "),
   "または ",
   h("strong", {}, ".pdf (テキストPDF)"),
   h("div", { className: "text-xs", style: { marginTop: "4px", color: "var(--sub)" } },
     "※ テンプレ以外の Excel は自動解析。組合せが正確に反映されない場合は上のテンプレをご利用ください。" +
     "PDF はテキストPDF (Excel→PDF / Word→PDF など) のみ対応。"),
 ),

 // ─── 種目形式の必須選択 ───
 h("div", { className: "field",
   style: { padding: "12px 14px", background: "#fffbeb",
            border: "2px solid #f59e0b", borderRadius: "6px" } },
 h("label", { className: "field-label",
   style: { fontWeight: 700, fontSize: "13px", color: "#92400e" } },
   "種目形式 (必須)"),
 h("div", { className: "flex gap-2 flex-wrap", style: { marginTop: "6px" } },
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "xlsxFormat", value: "singles", checked: "" }),
     h("span", {}, "シングルス")),
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "xlsxFormat", value: "doubles" }),
     h("span", {}, "ダブルス")),
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "xlsxFormat", value: "team" }),
     h("span", {}, "団体戦")),
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "xlsxFormat", value: "auto" }),
     h("span", {}, "自動判定 (○種目名 から)")),
 ),
 h("div", { className: "text-xs",
   style: { color: "#92400e", marginTop: "6px" } },
   "選んだ形式に合わせて、ファイルの読み取り方が切り替わります。" +
   "1シートに「○一般男子団体」「○一般男子シングルス」のような複数セクションがある場合は「自動判定」を選択してください。"),
 ),

 h("div", { className: "field" },
 h("label", { className: "field-label" }, "Excel または PDF ファイル"),
 h("input", { type: "file", id: "xlsxFile",
   accept: ".xlsx,.xls,.pdf,application/pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
   className: "input" })),

 h("div", { className: "field" },
 h("label", { className: "field-label" }, "種目名ヒント (任意)"),
 h("input", { className: "input", id: "xlsxEventHint",
   placeholder: "例: 高校男子シングルス (○ヘッダーが無いExcel用)" }),
 h("div", { className: "text-xs text-sub mt-1" },
   "Excel に『○種目名』のヘッダー行が無い場合は、ここに種目名を入力すると保存先が確定します。")),

 h("div", { className: "field mt-2" },
 h("label", { className: "flex gap-2", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "xlsxReplace", checked: "" }),
 h("span", {}, "今ある同じ種目の表と入れ替える（今の試合は消えます。申込は消えません）"),
 )),
 h("div", { className: "field" },
 h("label", { className: "flex gap-2", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "xlsxAutoLink", checked: "" }),
 h("span", {}, "氏名+所属の一致でマスタDB と自動連携 (推奨)"),
 )),
 h("div", { className: "text-xs text-sub mt-2" },
 "アップロードすると、まず読み取り結果のプレビュー(ファクトチェック)が出ます。内容を確認してから取込みます。"),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 const file = document.getElementById("xlsxFile").files[0];
 if (!file) return toast("Excel ファイルを選択してください", "err");
 const replace = document.getElementById("xlsxReplace").checked;
 const autoLink = document.getElementById("xlsxAutoLink").checked;
 const fmtRadio = document.querySelector('input[name="xlsxFormat"]:checked');
 const format = fmtRadio ? fmtRadio.value : "auto";
 const eventHint = document.getElementById("xlsxEventHint").value.trim();
 const fd = new FormData();
 fd.append("file", file);
 fd.append("regenerate", replace ? "1" : "0");
 fd.append("auto_link", autoLink ? "1" : "0");
 // 常にプレビュー(dry_run)で受け、内容確認 → 確定は各プレビューの取込ボタン(/bracket/import)で行う。
 fd.append("dry_run", "1");
 if (format && format !== "auto") fd.append("format", format);
 if (eventHint) fd.append("event", eventHint);
 try {
 const resp = await api.request(`/api/tournaments/${tournamentId}/entrants/upload-excel`, {
 method: "POST",
 credentials: "same-origin",
 body: fd,
 });
 const r = await resp.json();
 if (r.error) {
   // 詳細エラー (stderr 含む) を見られるようにモーダル表示
   const eb = h("div", {},
     h("div", { className: "text-sm mb-2", style: { color: "var(--accent)", fontWeight: 700 } },
       r.error),
     r.stderr ? h("div", {},
       h("div", { className: "text-xs text-sub mb-1" }, "サーバー側エラー詳細:"),
       h("pre", { style: { background: "#0f172a", color: "#fecaca",
         padding: "10px", borderRadius: "4px", fontSize: "11px",
         overflow: "auto", maxHeight: "260px", whiteSpace: "pre-wrap" } },
         r.stderr)) : null,
     h("div", { className: "text-xs text-sub mt-2" },
       "この取込は「組合せ表(トーナメント形式)」用です。組合せがもう決まっている表(罫線ありの表)を読み取ります。"),
     h("div", { className: "text-xs mt-1", style: { color: "#b45309", fontWeight: 700 } },
       "出場者の名簿(申込一覧・エントリーリスト)を取り込む場合は、こちらではなく "),
     h("button", { className: "btn btn-sm mt-1",
       onClick: () => { document.querySelectorAll(".modal-bg").forEach(m => m.remove()); O.openImportChooser(tournamentId); } },
       "→ 名簿方式で取り込む")
   );
   const ef = h("button", { className: "btn",
     onClick: () => document.querySelectorAll(".modal-bg").forEach(m => m.remove()) },
     "閉じる");
   document.querySelectorAll(".modal-bg").forEach(m => m.remove());
   openModal("Excel取込失敗", eb, ef);
   return;
 }
 // 取込前プレビューへ振分け(組合せ表取込と同一の規則)。
 // seed-list パーサ(events[])は showSeedListPreview(品質警告つき)、legacy 形状は showImportPreview。
 document.querySelector(".modal-bg")?.remove();
 if (r.preview && Array.isArray(r.preview.events)) A.showSeedListPreview(r.preview, tournamentId, r.used_parser);
 else if (r.preview) A.showImportPreview(r.preview, tournamentId, r.used_parser);
 else toast("プレビューを取得できませんでした", "err");
 } catch (e) {
 toast("アップロード失敗: " + e.message, "err");
 }
 } }, "アップロードして確認");
 openModal("Excel ファイル直接取込", body, foot);
 },

 openJsonImport(tournamentId) {
 // 既存の EnT.openExcelImport (実は JSON imp) を再利用
 EnT.tournamentId = tournamentId;
 EnT.openExcelImport();
 },

 openEntrantsTab(tournamentId, event) {
 EnT.tournamentId = tournamentId;
 if (event) EnT.filterEvent = event;
 A.showTab("entrants");
 },

 // ── 対戦票 (審判用記録票) ダウンロード ──
 async downloadMatchCards(t) {
 try {
 // 試合データの確認
 const tour = await api.get(`/api/tournaments/${t.id}`);
 if (!tour || !tour.matches || !tour.matches.length) {
   return toast("試合データがありません。先にトーナメント表を取込んでください。", "err");
 }
 // 管理キー付き fetch → Blob DL(requireAdmin のためヘッダ必須)
 return A.downloadAuthedFile(`/api/tournaments/${t.id}/match-cards.xlsx`, KTTAFiles.file("対戦票", t, "xlsx"));
 } catch (e) {
 toast("ダウンロード失敗: " + e.message, "err");
 }
 },

 // ── 集計表ダウンロード ──
 async downloadAggregation(t) {
 return A.downloadAuthedFile(`/api/tournaments/${t.id}/aggregation.xlsx`, KTTAFiles.file("申込集計", t, "xlsx"));
 },
 // ── 申込一覧 Excel ダウンロード (申込台帳・Googleスプレッドシート代替) ──
 async downloadApplicantsXlsx(t) {
 // 管理キー付き fetch → Blob DL(requireAdmin のためヘッダ必須)
 return A.downloadAuthedFile(`/api/tournaments/${t.id}/applicants.xlsx`, KTTAFiles.file("申込一覧", t, "xlsx"));
 },

 // ── 領収書 一括出力ダイアログ ──
 // Excelダウンロード(推奨) / モーダル内HTMLプレビュー / 印刷 を一括提供
 async openReceiptsDialog(t) {
 // まず一覧JSON を取得して表示
 let list;
 try {
 list = await api.get(`/api/tournaments/${t.id}/receipts.json`);
 } catch (e) {
 return toast("領収書一覧の取得失敗: " + e.message, "err");
 }
 if (list.error) return toast(list.error, "err");
 if (!list.items || !list.items.length) {
 return toast("出場選手が未登録です。先に取込を行ってください。", "err");
 }

 const previewArea = h("div", { id: "rcptPreview",
 style: { maxHeight: "320px", overflowY: "auto",
 border: "1px solid var(--border)", borderRadius: "6px",
 background: "#fafafa", padding: "8px", display: "none" } });

 // 一覧テーブル
 const tbl = h("table", { className: "tbl" });
 tbl.appendChild(h("thead", {}, h("tr", {},
 h("th", { style: { width: "50px" } }, "No."),
 h("th", {}, "申込団体"),
 h("th", { className: "text-right" }, "合計金額"),
 h("th", {}, "内訳"),
 h("th", { style: { width: "76px" } }, "個別発行"),
 )));
 const tbody = h("tbody", {});
 list.items.forEach(item => {
 tbody.appendChild(h("tr", {},
 h("td", { className: "mono" }, "#" + String(item.no).padStart(3, "0")),
 h("td", { className: "font-bold" }, item.team),
 h("td", { className: "text-right mono",
 style: { fontWeight: 700, color: "var(--pri)" } },
 "¥" + item.total.toLocaleString("ja-JP")),
 h("td", { className: "text-xs text-sub" },
 item.breakdown.map(b => `${b.label} ${b.n}件`).join(" / ")),
 h("td", {},
 h("button", { className: "btn btn-sm btn-ghost",
 title: item.team + " 1団体のみの領収書を開く",
 onClick: () => A.openReceiptsHtmlWindow(t, item.team) }, "発行"))));
 });
 tbl.appendChild(tbody);
 // 合計行
 tbl.appendChild(h("tfoot", {},
 h("tr", {},
 h("td", { colSpan: 2, className: "text-right font-bold" }, "合計"),
 h("td", { className: "text-right mono font-bold",
 style: { color: "var(--accent)" } },
 "¥" + list.grand_total.toLocaleString("ja-JP")),
 h("td", {}, ""))));

 const body = h("div", {},
 h("div", { className: "flex gap-2 items-center mb-3", style: { flexWrap: "wrap" } },
 h("span", { className: "text-sm" }, `発行者: ${list.issuer} ${list.president}`),
 h("span", { style: { flex: "1" } }),
 h("label", { className: "text-xs text-sub" }, "連番の開始番号"),
 h("input", { type: "number", id: "rcptStartNo", className: "input", min: "1",
 placeholder: "1", style: { width: "84px" } })),
 h("div", { className: "mb-3" }, tbl),
 previewArea,
 h("div", { className: "text-xs text-sub mt-2" },
 "各領収書には No.0001 から連番が入ります (開始番号を変えると続き番号で発行可)。"
 + " 一覧右端の「発行」で1団体のみの個別領収書を開けます。"
 + " HTMLプレビューは印刷からPDF化できます。"),
 );

 const foot = h("div", { className: "flex gap-2 flex-wrap" },
 h("button", { className: "btn", onClick: () => A.downloadReceiptsXlsx(t) },
 "Excel一括ダウンロード (推奨)"),
 h("button", { className: "btn btn-ghost", onClick: () => A.previewReceiptsHtml(t) },
 "モーダル内プレビュー"),
 h("button", { className: "btn btn-ghost",
 onClick: () => A.openReceiptsHtmlWindow(t) }, "別ウィンドウで開く"),
 );

 openModal(`領収書一括出力 (${list.items.length} 団体)`, body, foot);
 },

 // Excel 領収書 ダウンロード (堅牢: バイナリを JS で触らない直接DL)
 async downloadReceiptsXlsx(t) {
 // 管理キー付き fetch → Blob DL(requireAdmin のためヘッダ必須)
 return A.downloadAuthedFile(`/api/tournaments/${t.id}/receipts.xlsx`, KTTAFiles.file("領収書", t, "xlsx"));
 },

 // 領収書HTMLのURLを組み立て (個別発行=team / 連番開始=start_no) #272
 _receiptsUrl(t, team) {
 const params = new URLSearchParams();
 if (team) params.set("team", team);
 const sn = document.getElementById("rcptStartNo");
 if (sn && parseInt(sn.value) > 0) params.set("start_no", sn.value);
 const qs = params.toString();
 return `/api/tournaments/${t.id}/receipts.html${qs ? "?" + qs : ""}`;
 },

 // モーダル内に iframe で領収書を表示
 async previewReceiptsHtml(t) {
 const area = document.getElementById("rcptPreview");
 if (!area) return;
 area.style.display = "block";
 area.innerHTML = '<div style="padding:20px;text-align:center;color:var(--sub)">読込中...</div>';
 try {
 const resp = await fetch(A._receiptsUrl(t));
 if (!resp.ok) {
 const txt = await resp.text();
 area.innerHTML = '<div style="padding:20px;color:var(--accent)">取得失敗 ('
 + resp.status + ')<br><pre style="font-size:11px">'
 + txt.slice(0, 300).replace(/</g, "&lt;") + '</pre></div>';
 return;
 }
 const html = await resp.text();
 if (!html || html.length < 100) {
 area.innerHTML = '<div style="padding:20px;color:var(--accent)">データを受け取れませんでした</div>';
 return;
 }
 // iframe で隔離表示
 area.innerHTML = '';
 const iframe = h("iframe", {
 style: { width: "100%", minHeight: "600px", border: "none", background: "#fff" }
 });
 area.appendChild(iframe);
 // srcdoc で直接埋め込み (ブラウザ navigation問題を完全回避)
 iframe.srcdoc = html;
 toast("プレビュー表示中。印刷ボタンで PDF 化できます。", "ok");
 } catch (e) {
 area.innerHTML = '<div style="padding:20px;color:var(--accent)">エラー: ' + e.message + '</div>';
 }
 },

 // 管理者限定のファイル帳票は、HttpOnlyログインCookie付きfetchで取得する。
 async downloadAuthedFile(url, filename) {
 if (!api.adminKey) return toast("ログインが必要です（右上の「管理設定」からログインしてください）", "err");
 try {
 const resp = await fetch(url, { credentials: "same-origin" });
 if (!resp.ok) {
 let msg = "HTTP " + resp.status + (resp.status === 401 || resp.status === 503 ? " (ログインし直してください)" : "");
 try { const j = await resp.json(); if (j && j.error) msg = j.error; } catch (e) {}
 return toast("生成失敗: " + msg, "err");
 }
 const blob = await resp.blob();
 const u = URL.createObjectURL(blob);
 const a = document.createElement("a"); a.href = u; a.download = KTTAFiles.fromResponse(resp, filename); a.rel = "noopener";
 document.body.appendChild(a); a.click();
 setTimeout(() => { a.remove(); URL.revokeObjectURL(u); }, 1000);
 toast("ダウンロードしました", "ok");
 } catch (e) { toast("失敗: " + e.message, "err"); }
 },

 // 管理者限定のHTML帳票は、HttpOnlyログインCookie付きfetchで別ウィンドウに開く。
 async openAuthedHtmlWindow(url, filename) {
 if (!api.adminKey) return toast("ログインが必要です（右上の「管理設定」からログインしてください）", "err");
 try {
 const resp = await fetch(url, { credentials: "same-origin" });
 if (!resp.ok) return toast("取得失敗: HTTP " + resp.status + (resp.status === 401 || resp.status === 503 ? " (ログインし直してください)" : ""), "err");
 const html = await resp.text();
 if (!html || html.length < 50) return toast("データを受け取れませんでした", "err");
 const blob = new Blob([html], { type: "text/html; charset=utf-8" });
 const u = URL.createObjectURL(blob);
 const win = window.open(u, "_blank");
 if (!win) {
 const a = document.createElement("a"); a.href = u; a.download = (filename || "report") + ".html";
 document.body.appendChild(a); a.click(); setTimeout(() => { a.remove(); URL.revokeObjectURL(u); }, 1000);
 toast("ポップアップがブロックされたためダウンロードしました", "warn");
 } else { setTimeout(() => URL.revokeObjectURL(u), 30000); }
 } catch (e) { toast("失敗: " + e.message, "err"); }
 },

 // 別ウィンドウで HTML 領収書を開く (確実な方法)。team 指定で1団体のみ #272
 async openReceiptsHtmlWindow(t, team) {
 // window.open + fetch + Blob URL で確実に開く (navigation 介入を回避)。requireAdmin のため管理キー必須。
 if (!api.adminKey) return toast("ログインが必要です（右上の「管理設定」からログインしてください）", "err");
 try {
 const resp = await fetch(A._receiptsUrl(t, team), { credentials: "same-origin" });
 if (!resp.ok) return toast("取得失敗: HTTP " + resp.status + (resp.status === 401 || resp.status === 503 ? " (ログインし直してください)" : ""), "err");
 const html = await resp.text();
 if (!html || html.length < 100) return toast("データを受け取れませんでした", "err");
 const blob = new Blob([html], { type: "text/html; charset=utf-8" });
 const url = URL.createObjectURL(blob);
 const win = window.open(url, "_blank");
 if (!win) {
 toast("ポップアップがブロックされました。ブラウザの設定をご確認ください。", "err");
 // フォールバック: 強制ダウンロード
 const a = document.createElement("a");
 a.href = url;
 a.download = KTTAFiles.file("領収書", t, "html", team);
 document.body.appendChild(a);
 a.click();
 setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
 } else {
 // 後でクリーンアップ
 setTimeout(() => URL.revokeObjectURL(url), 30000);
 toast("別ウィンドウで開きました", "ok");
 }
 } catch (e) {
 toast("失敗: " + e.message, "err");
 }
 },


 // ── 申込一覧 (大きいモーダル + 種目タブ + データ品質パネル / Phase4) ──
 // 申込一覧: 専用タブ(#tab-entries)にも同じ画面を描く(opts.panel指定時はモーダルを開かない)。
 async openEntriesFullView(t, opts) {
 const catLabel = { general: "一般", high: "高校", middle: "中学", elementary: "小学",
   university: "大学", senior: "シニア", junior: "ジュニア", youth: "ユース", large: "ラージ" };
 const divLabel = (e) => {
   if (e.division === "general") return "一般";
   if (e.division === "middle") return "中学生";
   if (e.division === "high") return "高校生";
   if (e.division === "student") return "中高生";
   return catLabel[e.category] || e.category || "一般";
 };
 const stBadge = (s) => h("span", { className: "badge " + (
   s === "pending" ? "badge-warn" : s === "rejected" ? "badge-err" : "badge-ok") },
   s === "pending" ? "申込中" : s === "rejected" ? "却下" : "承認");
 let entries = [];
 let issueMap = {};   // entrant id -> 不整合item
 let issueTotal = 0;
 let activeTab = "all";
 // ソート/フィルタ状態と、生成済みトーナメント表との突合(種目→配置済みentrant idの集合)
 let sortKey = null, sortDir = 1;
 let fltText = "", fltStatus = "all", fltGender = "all", fltShibu = "all", fltUnplaced = false, fltCross = false;
 let placedByEvent = {};   // event → Set(entrant_id) (bracket_round=1のリーフ)
 const compareBar = h("div", { style: { marginBottom: "10px" } });
 const qualityBar = h("div", { style: { marginBottom: "12px" } });
 const tabStrip = h("div", { className: "flex", style: { gap: "6px", flexWrap: "wrap", marginBottom: "12px" } });
 const tableWrap = h("div", { style: { overflow: "auto", maxHeight: "calc(86vh - 210px)" } });
 const summary = h("div", { className: "text-sub", style: { fontSize: "13px", marginBottom: "10px" } });
 const eventsList = () => [...new Set(entries.map(e => e.entry_event).filter(Boolean))].sort();
 const filtered = () => {
   let rows = activeTab === "all" ? entries.slice() : entries.filter(e => e.entry_event === activeTab);
   const q = fltText.trim();
   if (q) rows = rows.filter(e => [e.name, e.furigana, e.team, e.partner_name].some(v => String(v || "").includes(q)));
   if (fltStatus !== "all") rows = rows.filter(e => (e.entry_status || "confirmed") === fltStatus);
   if (fltGender !== "all") rows = rows.filter(e => (e.gender || "male") === fltGender);
   if (fltShibu !== "all") rows = rows.filter(e => (e.region || "") === fltShibu);
   if (fltUnplaced) rows = rows.filter(e => placedByEvent[e.entry_event] && !placedByEvent[e.entry_event].has(e.id));
   if (fltCross) rows = rows.filter(e => e.cross_dup && e.cross_dup.length);
   if (sortKey) {
     const val = (e) => sortKey === "name" ? (e.furigana || e.name || "")
       : sortKey === "team" ? (e.team || "")
       : sortKey === "region" ? (e.region || "")
       : sortKey === "event" ? (e.entry_event || "")
       : sortKey === "seed" ? ((parseInt(e.seed) || 0) >= 1 ? parseInt(e.seed) : 9999)
       : sortKey === "er" ? (parseInt(e.entry_round) || 1)
       : sortKey === "applied" ? String(e.applied_at || "")
       : sortKey === "status" ? (e.entry_status || "confirmed")
       : sortKey === "placed" ? (placedByEvent[e.entry_event] ? (placedByEvent[e.entry_event].has(e.id) ? 0 : 1) : 2)
       : "";
     rows.sort((a, b) => { const x = val(a), y = val(b);
       return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "ja")) * sortDir; });
   }
   return rows;
 };
 const cntOf = (ev) => entries.filter(e => e.entry_event === ev).length;
 const renderTabs = () => {
   clear(tabStrip);
   const tabs = [["all", "すべて", entries.length]].concat(eventsList().map(ev => [ev, ev, cntOf(ev)]));
   tabs.forEach(([key, label, cnt]) => {
     tabStrip.appendChild(h("button", {
       className: "btn btn-sm " + (activeTab === key ? "" : "btn-ghost"),
       onClick: () => { activeTab = key; renderTabs(); renderTable(); updatePreview(); } },
       label + " (" + cnt + ")"));
   });
 };
 const setStatus = async (e, status) => {
   try { await api.put(`/api/tournaments/${t.id}/entries/${e.id}/status`, { status });
     toast(status === "confirmed" ? "承認しました" : "却下しました", "ok"); await load(); }
   catch (err) { toast("失敗: " + err.message, "err"); }
 };
 const fixOne = async (item) => {
   const patch = {};
   (item.issues || []).forEach(is => { if (is.suggested) patch[is.field] = is.suggested; });
   if (!Object.keys(patch).length) { toast("自動修正できる項目がありません(手動で修正してください)", "err"); return; }
   try { await api.post(`/api/tournaments/${t.id}/entries/${item.id}/fix`, patch);
     toast("推定値で修正しました", "ok"); await load(); }
   catch (err) { toast("失敗: " + err.message, "err"); }
 };
 const bulkFix = async () => {
   const opts = { gender: true, category: true, furigana: true, club: true };
   let pre;
   try { pre = await api.post(`/api/tournaments/${t.id}/entry-issues/bulk-fix`, { ...opts, dry_run: true }); }
   catch (err) { return toast("確認の一覧を作れませんでした。", "err"); }
   if (!pre || pre.error) return toast((pre && pre.error) || "確認の一覧を作れませんでした。", "err");
   A.previewBulk({
     title: "推定値で一括修正（確認）",
     intro: "種目名などから推定した値で、性別・区分・ふりがな・所属の表記ゆれを直します。重複申込・年齢範囲外・選手データベースとの不一致は自動では直しません（個別に確かめてください）。",
     count: pre.count || 0, headers: ["氏名", "種目", "変更前 → 変更後"], rows: A._bulkFixRows(pre.changes),
     applyLabel: "この内容で直す",
     onApply: async () => {
       const r = await api.post(`/api/tournaments/${t.id}/entry-issues/bulk-fix`, opts);
       if (!r || r.error) throw new Error((r && r.error) || "修正できませんでした。");
       await load();
       A.showBulkResult({ title: "一括修正しました", summary: `${r.fixed || 0}件を直しました。`,
         check: "申込一覧の上の「データ不整合」の件数が減ったこと、直した人の行を確かめてください。", backup: r.backup });
     } });
 };
 const renderQuality = () => {
   clear(qualityBar);
   if (!issueTotal) return;
   const c = (issueMap.__counts) || {};
   const parts = [];
   if (c.gender_mismatch) parts.push(`性別不一致 ${c.gender_mismatch}`);
   if (c.category_mismatch) parts.push(`区分不一致 ${c.category_mismatch}`);
   if (c.missing_furigana) parts.push(`ふりがな欠落 ${c.missing_furigana}`);
   if (c.missing_name) parts.push(`氏名空 ${c.missing_name}`);
   if (c.club_variant) parts.push(`所属表記ゆれ ${c.club_variant}`);
   // 要人判断(自動修正されない)系: 別トーンで明示
   const manual = [];
   if (c.duplicate_entry) manual.push(`重複申込疑い ${c.duplicate_entry}`);
   if (c.age_mismatch) manual.push(`年齢範囲外 ${c.age_mismatch}`);
   if (c.birth_missing) manual.push(`生年月日欠落 ${c.birth_missing}`);
   if (c.player_link_mismatch) manual.push(`選手DB連携の不一致 ${c.player_link_mismatch}`);
   qualityBar.appendChild(h("div", {
     style: { display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap",
       padding: "10px 14px", borderRadius: "8px", background: "#fef3c7", border: "1px solid #fbbf24" } },
     h("span", { style: { fontWeight: 700, color: "#78350f" } }, `データ不整合 ${issueTotal} 件`),
     h("span", { className: "text-xs", style: { color: "#92400e" } }, parts.join(" ・ ")),
     manual.length ? h("span", { className: "text-xs", style: { fontWeight: 700, color: "#b91c1c",
       background: "#fee2e2", borderRadius: "6px", padding: "2px 8px" } },
       manual.join(" ・ ") + "（要確認・自動修正なし）") : null,
     h("button", { className: "btn btn-sm", style: { marginLeft: "auto", background: "#d97706", color: "#fff", borderColor: "#b45309" },
       onClick: bulkFix }, "推定値で一括修正")));
 };
 const renderTable = () => {
   clear(tableWrap);
   const rows = filtered();
   if (!rows.length) { tableWrap.appendChild(h("div", { className: "text-sub", style: { padding: "18px" } },
     "この種目の申込はまだありません。")); return; }
   const tbl = h("table", { className: "tbl" });
   // 列見出しクリックで並び替え(再クリックで昇降反転)
   const sth = (key, label, titleTxt) => h("th", {
     style: { cursor: "pointer", whiteSpace: "nowrap", userSelect: "none" },
     title: titleTxt || "クリックで並び替え",
     onClick: () => { if (sortKey === key) sortDir = -sortDir; else { sortKey = key; sortDir = 1; } renderTable(); } },
     label + (sortKey === key ? (sortDir === 1 ? " ▲" : " ▼") : ""));
   tbl.appendChild(h("thead", {}, h("tr", {},
     sth("status", "状態"), sth("name", "氏名", "ふりがな順で並び替え"), sth("team", "所属"), sth("region", "支部"),
     h("th", {}, "連絡先"),
     h("th", {}, "区分"), sth("event", "種目"), A.entryOnly ? null : sth("seed", "シード"),
     A.entryOnly ? null : sth("er", "登場R", "登場ラウンド(スーパーシード): 1=1回戦から / R=R回戦から登場(予選免除)"),
     sth("applied", "申込日"), A.entryOnly ? null : sth("placed", "表", "生成済みトーナメント表に配置されているか"),
     h("th", {}, "操作"))));
   const tbody = h("tbody", {});
   rows.forEach(e => {
     const status = e.entry_status || "confirmed";
     const item = issueMap[e.id];
     const mark = i => window.EntryDesk?.jttaConfirmedMark?.(e.jtta_verified?.[i]);
     const members = (e.team_members && e.team_members.length)
       ? h("span", { className: "text-xs text-sub", style: { display: "block", fontWeight: 400 } },
           e.team_members.map((name,i) => [i ? "、" : "", name, mark(i)]).flat()) : null;
     // 氏名: ダブルスは選手1/選手2を別の行にし、各自のふりがなを添える(相方名の二重表示・
     // ふりがな取り違えを解消。オーナー要望 2026-07-17)。連携済みは緑●、未連携は「連携」ボタン。
     const isTeamEntry = (e.team_members && e.team_members.length) || /団体|チーム/.test(e.entry_event || "");
     const nameLine = (nm, furi, linked, isPartner) => h("div", {},
       linked ? h("span", { title: "選手DB連携済み", style: { color: "#16a34a", marginRight: "3px", fontSize: "11px" } }, "●") : null,
       nm || "?",
       e.team_members?.length ? null : mark(isPartner ? 1 : 0),
       furi ? h("span", { className: "text-xs text-sub", style: { fontWeight: 400, marginLeft: "4px" } }, `(${furi})`) : null,
       (!linked && !isTeamEntry && (nm && nm !== "?"))
         ? h("button", { className: "btn btn-sm btn-ghost", style: { marginLeft: "6px", padding: "1px 7px", fontSize: "10.5px" },
             title: "選手データベースを検索して連携、または新規登録", onClick: () => A.openEntrantLinkDialog(e, !!isPartner, load) }, "連携")
         : null);
     const nameCell = (e.is_doubles && e.partner_name)
       ? h("td", { className: "font-bold" },
           nameLine(e.p1_name || e.name, e.furigana, !!e.player_id, false),
           nameLine(e.partner_name, e.partner_furigana, !!e.partner_player_id, true),
           members)
       : h("td", { className: "font-bold" }, nameLine(e.p1_name || e.name, e.furigana, !!e.player_id, false), members);
     // 別の団体から同じ人物・同じ組が同じ種目に申し込まれている(二重申込の疑い)。
     // ふりがなまで一致=赤、片方にふりがなが無く漢字だけ一致=橙(同姓同名の別人かもしれない)。
     if (e.cross_dup && e.cross_dup.length) {
       const strong = e.cross_dup.some(c => c.level === "strong");
       nameCell.appendChild(h("div", {
         title: e.cross_dup.map(c => `${c.kind === "pair" ? "同じ組" : c.name}: ${c.other_team || "(所属なし)"} からも申込あり（${c.event}）`).join("\n"),
         style: { marginTop: "3px" } },
         h("span", { style: { display: "inline-block", fontSize: "10.5px", fontWeight: 700, padding: "1px 7px", borderRadius: "9px",
           background: strong ? "#fee2e2" : "#ffedd5", color: strong ? "#991b1b" : "#9a3412" } },
           strong ? "別団体と重複" : "別団体に同名（要確認）"),
         h("span", { className: "text-xs text-sub", style: { fontWeight: 400, marginLeft: "5px" } },
           [...new Set(e.cross_dup.map(c => c.other_team || "(所属なし)"))].join("・"))));
     }
     // 所属: ダブルスは選手1/選手2の所属を別々に必ず表記
     const teamCell = (e.is_doubles && e.partner_name)
       ? h("td", { className: "text-xs" },
           h("div", {}, e.team || h("span", { className: "text-sub" }, "未登録")),
           h("div", {}, e.partner_team || h("span", { className: "text-sub" }, "未登録")))
       : h("td", {}, e.team || "未登録");
     // 支部: DB通りに表記(ダブルスは両者)。entrant.region優先・空なら連携選手DBのbranch
     const brCell = (e.is_doubles && e.partner_name)
       ? h("td", { className: "text-xs" },
           h("div", {}, e.region || h("span", { className: "text-sub" }, "-")),
           h("div", {}, e.partner_region || h("span", { className: "text-sub" }, "-")))
       : h("td", { className: "text-xs" }, e.region || h("span", { className: "text-sub" }, "-"));
     tbody.appendChild(h("tr", {},
       h("td", {}, stBadge(status)),
       nameCell,
       teamCell,
       brCell,
       h("td", { className: "text-xs text-sub", title: [e.contact_email, e.contact_tel].filter(Boolean).join(" / ") },
         e.contact_name || "未登録"),
       h("td", {}, h("span", { className: "badge badge-ghost" }, divLabel(e)),
         item ? h("button", { className: "badge badge-warn", style: { marginLeft: "5px", cursor: "pointer", border: "none" },
           title: (item.issues || []).map(is => is.label).join(" / ") + "  (クリックで推定値修正)",
           onClick: () => fixOne(item) }, "要確認") : null),
       h("td", {}, e.entry_event || "未定"),
       A.entryOnly ? null : h("td", {}, h("input", { type: "number", className: "input-sm", style: { width: "62px" },
         value: e.seed || 0,
         onChange: async (ev) => { try {
           await api.put(`/api/tournaments/${t.id}/entries/${e.id}/seed`, { seed: parseInt(ev.target.value) || 0 });
           toast("シード更新", "ok"); updatePreview(); } catch (err) { toast("失敗", "err"); } } })),
       A.entryOnly ? null : h("td", {}, h("select", { className: "input-sm", style: { width: "118px" },
         title: "登場回戦(スーパーシード): 罫線が大きいほど後の回戦から登場。1=1回戦から(通常)。R≧3 はスーパーシード相当。標準配置の生成に反映。",
         onChange: async (ev) => { try {
           const r = parseInt(ev.target.value) || 1;
           await api.put(`/api/tournaments/${t.id}/entries/${e.id}/entry-round`, { entry_round: r });
           e.entry_round = r; toast("登場回戦を更新", "ok"); updatePreview(); } catch (err) { toast("失敗", "err"); } } },
         ...[1, 2, 3, 4, 5, 6].map(r => h("option",
           { value: String(r), selected: (parseInt(e.entry_round) || 1) === r ? "" : null },
           r === 1 ? "1回戦から(通常)" : r + "回戦から" + (r >= 3 ? "（SS）" : ""))))),
       h("td", { className: "text-xs text-sub" }, e.applied_at ? String(e.applied_at).split(" ")[0] : "未登録"),
       A.entryOnly ? null : h("td", {}, (() => {   // 生成済みトーナメント表との対比
         const set = placedByEvent[e.entry_event];
         if (!set) return h("span", { className: "text-xs text-sub" }, "表なし");
         return set.has(e.id)
           ? h("span", { className: "badge badge-ok", title: "トーナメント表に配置済み" }, "配置済")
           : h("span", { className: "badge badge-warn", title: "表は生成済みですがこの選手は入っていません(後から追加された申込等)。再生成か手動追加を検討" }, "未配置");
       })()),
       h("td", { className: "flex gap-1" },
         h("button", { className: "btn btn-sm btn-ghost", title: "氏名・所属・ダブルスのペア(相方)などを編集",
           onClick: async () => {
             EnT.tournamentId = t.id; EnT.reload = load;
             let full = null;
             try { const fr = await api.get(`/api/entrants/${e.id}`); if (fr && !fr.error) full = fr; } catch (err) {}
             EnT.openEdit(full || e);   // 完全な entrant(surname/相方/event を含む)で開く
           } }, "編集"),
         status !== "confirmed" ? h("button", { className: "btn btn-sm btn-ok", onClick: () => setStatus(e, "confirmed") }, "承認") : null,
         status !== "rejected" ? h("button", { className: "btn btn-sm btn-danger", onClick: () => setStatus(e, "rejected") }, "却下") : null)));
   });
   tbl.appendChild(tbody);
   tableWrap.appendChild(tbl);
 };
 const renderCompare = () => {
   clear(compareBar);
   const evs = Object.keys(placedByEvent);
   if (!evs.length) return;
   const chips = [];
   evs.sort().forEach(ev => {
     const set = placedByEvent[ev];
     const roster = entries.filter(e => e.entry_event === ev && (e.entry_status || "confirmed") === "confirmed");
     const placed = roster.filter(e => set.has(e.id)).length;
     const unplaced = roster.length - placed;
     const rosterIds = new Set(entries.filter(e => e.entry_event === ev).map(e => e.id));
     const extraCnt = [...set].filter(id => !rosterIds.has(id)).length;   // 表のみ(名簿に無い)
     chips.push(h("span", { className: "badge " + (unplaced || extraCnt ? "badge-warn" : "badge-ok"),
       style: { fontWeight: 700 },
       title: ev + ": 承認済み名簿" + roster.length + "名 / 表に配置" + placed + " / 未配置" + unplaced + (extraCnt ? " / 表のみ(名簿外)" + extraCnt : "") },
       ev + " " + placed + "/" + roster.length + (unplaced ? "（未配置" + unplaced + "）" : "") + (extraCnt ? "（表のみ" + extraCnt + "）" : "")));
   });
   compareBar.appendChild(h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center",
     padding: "8px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" } },
     h("span", { className: "text-xs", style: { fontWeight: 700 } }, "表との対比:"), ...chips,
     h("label", { className: "text-xs", style: { marginLeft: "auto", display: "inline-flex", gap: "4px", alignItems: "center", cursor: "pointer" } },
       (() => { const c = h("input", { type: "checkbox" }); c.checked = fltUnplaced;
         c.addEventListener("change", () => { fltUnplaced = c.checked; renderTable(); }); return c; })(),
       "未配置のみ表示")));
 };
 const load = async () => {
   try { entries = await api.get(`/api/tournaments/${t.id}/entries`) || []; } catch (e) { entries = []; }
   // 生成済みトーナメント表との突合: 1回戦リーフの entrant_id を種目別に集合化
   placedByEvent = {};
   if (!A.entryOnly) try {
     // fingerprint ETagはスロット編集では変わらないため、常に最新を引くようキャッシュバスターを付ける
     const ms = await api.get(`/api/public/tournaments/${t.id}/matches?ts=` + Date.now()) || [];
     (Array.isArray(ms) ? ms : []).forEach(m => {
       if ((m.bracket_round || 0) !== 1) return;
       const s = placedByEvent[m.event] = placedByEvent[m.event] || new Set();
       if (m.player1_entrant_id) s.add(m.player1_entrant_id);
       if (m.player2_entrant_id) s.add(m.player2_entrant_id);
     });
   } catch (e) { placedByEvent = {}; }
   issueMap = {}; issueTotal = 0;
   try {
     const iss = await api.get(`/api/tournaments/${t.id}/entry-issues`);
     if (iss && Array.isArray(iss.items)) {
       iss.items.forEach(it => { issueMap[it.id] = it; });
       issueMap.__counts = iss.counts || {};
       issueTotal = iss.total || 0;
     }
   } catch (e) { /* 品質チェックは任意。失敗しても一覧は表示する */ }
   const pend = entries.filter(e => (e.entry_status || "confirmed") === "pending").length;
   const crossN = entries.filter(e => e.cross_dup && e.cross_dup.length).length;
   const confirmed = entries.filter(e => (e.entry_status || "confirmed") === "confirmed").length;
   // replaceChildren は null を「null」という文字にしてしまうので、無い部品は配列から外して渡す
   summary.replaceChildren(...[`確定出場 ${confirmed}件 ・ 種目 ${eventsList().length} ・ 承認待ち ${pend}件`
     + (issueTotal ? ` ・ 要確認 ${issueTotal}件` : ""),
     crossN ? h("label", { style: { marginLeft: "10px", color: "#991b1b", fontWeight: 700, cursor: "pointer", display: "inline-flex", gap: "4px", alignItems: "center" },
       title: "別の団体から同じ人物・同じ組が申し込まれているもの" },
       (() => { const c = h("input", { type: "checkbox" }); c.checked = fltCross;
         c.addEventListener("change", () => { fltCross = c.checked; renderTable(); }); return c; })(),
       `別団体と重複の疑い ${crossN}件だけ表示`) : null].filter(Boolean));
   refreshShibu();
   if (activeTab !== "all" && !eventsList().includes(activeTab)) activeTab = "all";
   renderQuality(); renderTabs(); renderCompare(); renderTable();
 };
 // ── フィルタバー(検索/状態/性別/支部) ──
 const mkSel = (defs, onCh) => { const s = h("select", { className: "input input-sm", style: { width: "auto" } },
   ...defs.map(([v, l]) => h("option", { value: v }, l)));
   s.addEventListener("change", () => onCh(s.value)); return s; };
 const searchIn = h("input", { className: "input input-sm", placeholder: "氏名・ふりがな・所属で検索", style: { width: "220px" } });
 searchIn.addEventListener("input", () => { clearTimeout(searchIn._t); searchIn._t = setTimeout(() => { fltText = searchIn.value; renderTable(); }, 250); });
 const shibuSel = mkSel([["all", "支部: 全て"]], (v) => { fltShibu = v; renderTable(); });
 const refreshShibu = () => {
   const cur = shibuSel.value;
   shibuSel.replaceChildren(h("option", { value: "all" }, "支部: 全て"),
     ...[...new Set(entries.map(e => e.region).filter(Boolean))].sort().map(r => h("option", { value: r, selected: r === cur ? "" : null }, r)));
 };
 const filterBar = h("div", { className: "flex gap-2", style: { flexWrap: "wrap", alignItems: "center", margin: "0 0 10px" } },
   searchIn,
   mkSel([["all", "状態: 全て"], ["confirmed", "承認済み"], ["pending", "申込中"], ["rejected", "却下"]], (v) => { fltStatus = v; renderTable(); }),
   mkSel([["all", "性別: 全て"], ["male", "男子"], ["female", "女子"], ["mixed", "混合"]], (v) => { fltGender = v; renderTable(); }),
   shibuSel,
   h("button", { className: "btn btn-sm btn-ghost",
     title: "申込ごとの出場件数・別団体との重複・シート反映。申込内容の修正もここから",
     onClick: () => A.openSubmissionList(t) }, "申込の一覧"),
   h("button", { className: "btn btn-sm btn-ghost",
     title: "申込の氏名・ふりがなを選手データベースと照らし合わせた結果。要確認・新規候補をここで決める",
     onClick: () => A.openPlayerMatch(t) }, "選手の照合"),
   h("button", { className: "btn btn-sm btn-ghost",
     title: "申込後の修正・取消・種目追加の記録",
     onClick: () => A.openEntryChanges(t) }, "変更履歴"),
   h("span", { className: "text-xs text-sub" }, "列見出しクリックで並び替え"));
 const ssNote = h("div", { className: "text-xs text-sub", style: { margin: "0 0 8px", padding: "7px 10px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "7px", lineHeight: "1.6" } },
   h("b", {}, "登場回戦（スーパーシード）"), "：紙の組合せ表で「罫線が大きい＝後の回戦から登場」。",
   "取込後はこの表の「登場R」で各選手を ", h("b", {}, "1回戦から（通常）/ 2回戦から / 3回戦から（SS）…"),
   " に設定できます（標準配置の生成に反映）。スーパーシードは年2回（なごやか亭杯・VICTAS杯）などで使用。");
 // ── 登場回戦の配置プレビュー(書込なし) ──
 let previewOpen = false;
 const previewBox = h("div", { style: { display: "none", marginTop: "10px", overflow: "auto", maxHeight: "62vh", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "8px", background: "#fff" } });
 const updatePreview = async () => {
   if (!previewOpen) return;
   if (activeTab === "all") { previewBox.innerHTML = '<div class="text-sub" style="padding:10px">種目タブを選ぶと、その種目の配置（スーパーシード反映）をプレビューします。</div>'; return; }
   previewBox.innerHTML = '<div class="text-sub" style="padding:10px">プレビュー生成中…</div>';
   try {
     const bdata = await api.get(`/api/tournaments/${t.id}/bracket/preview?event=` + encodeURIComponent(activeTab));
     if (!bdata || bdata.error) { previewBox.innerHTML = '<div style="color:#dc2626;padding:10px">' + ((bdata && bdata.error) || "プレビューできません") + '</div>'; return; }
     previewBox.innerHTML = "";
     previewBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "6px" } },
       `※「標準配置で生成したら」のプレビューです（まだ生成していません）。 枠${bdata.bracket_size} / ${bdata.total_rounds}回戦 / 出場${bdata.player_count}名 / 1回戦免除${bdata.bye_count}名`));
     previewBox.appendChild(O.renderPaperBracket(bdata, { readOnly: true }));
   } catch (e) { previewBox.innerHTML = '<div style="color:#dc2626;padding:10px">' + (e.message || e) + '</div>'; }
 };
 const previewBtn = h("button", { className: "btn btn-sm btn-ghost",
   onClick: () => { previewOpen = !previewOpen; previewBox.style.display = previewOpen ? "block" : "none";
     previewBtn.textContent = previewOpen ? "▲ 配置プレビューを閉じる" : "登場回戦の配置をプレビュー"; updatePreview(); } },
   "登場回戦の配置をプレビュー");
 // ① 取込後にシードを直してから、この種目でトーナメント表を生成/再生成
 const genBtn = h("button", { className: "btn btn-sm",
   onClick: async () => {
     if (activeTab === "all") return toast("種目タブを選んでください", "err");
     const evEnts = entries.filter(e => e.entry_event === activeTab && (e.entry_status || "confirmed") === "confirmed");
     if (evEnts.length < 2) return toast("承認済みの出場者が2人未満です", "err");
     if (!confirm(`「${activeTab}」(${evEnts.length}名) でトーナメント表を生成/再生成します。\n既存の対戦は削除されます。よろしいですか？`)) return;
     const base = { event: activeTab, entrant_ids: evEnts.map(e => e.id), regenerate: true, base_rev: O._bracketRev && O._bracketRev[activeTab] };
     let r = await api.post(`/api/tournaments/${t.id}/bracket`, base);
     if (r && r.needs_force) { if (!confirm(r.error + "\n\n結果入力済みも消して作り直しますか？")) return; r = await api.post(`/api/tournaments/${t.id}/bracket`, { ...base, force: true }); }
     if (r && r.error) return toast(r.error, "err");
     if (r.bracket_rev) { O._bracketRev = O._bracketRev || {}; O._bracketRev[activeTab] = r.bracket_rev; }
     toast(`生成しました: ${r.total_matches || 0}試合 / ${r.total_rounds || 0}ラウンド`, "ok");
     O._structCheck(activeTab, t.id);
     updatePreview();
   } }, "▶ この種目で生成/再生成");
 // ② 名簿(出場者)とトーナメント表の一括削除(取込やり直し用)。種目タブ=その種目 / 「すべて」=大会まるごと。
 const bulkDelBtn = h("button", { className: "btn btn-sm btn-danger",
   onClick: async () => {
     const ev = activeTab === "all" ? "" : activeTab;
     const label = ev ? `「${ev}」` : "この大会の全種目";
     const qs = ev ? `?event=${encodeURIComponent(ev)}` : "";
     if (!confirm(`${label} の出場者(名簿)とトーナメント表を削除します。\n取込のやり直し用です。削除前に自動バックアップを取りますが、元の名簿は消えます。\nよろしいですか？`)) return;
     let r = await api.del(`/api/tournaments/${t.id}/entrants${qs}`);
     if (r && r.needs_force) {
       if (!confirm(`${r.error}\n\nそれでも削除しますか？`)) return;
       r = await api.del(`/api/tournaments/${t.id}/entrants${qs}${ev ? "&" : "?"}force=1`);
     }
     if (r && r.error) return toast(r.error, "err");
     toast(`削除しました: 出場者${r.entrants || 0}名 / 試合${r.matches || 0}件`, "ok");
     await load();
   } }, "出場者を一括削除");
 // (旧「生成済みの表を編集」はP8で撤去=「表を編集」に統合済み 2026-07-18)

 // ── 座席表エディタ(案B「割当表正本」P4)。組合せ=「枠番号1..Nに誰を置くか」の一枚の割当表として
 // 編集し、「確定」した瞬間にトーナメントの木を導出する。外した選手は必ず右の「未配置」に現れる
 // =選手が消える先が構造上存在しない。旧編集UIと併設(P8で一本化予定)。
 const renderSheetEditor = async () => {
   if (activeTab === "all") return toast("種目タブを選んでください", "err");
   const event = activeTab;
   previewOpen = true; previewBox.style.display = "block";
   previewBtn.textContent = "▲ 配置プレビューを閉じる";
   previewBox.innerHTML = '<div class="text-sub" style="padding:10px">読込中…</div>';
   // 進行中(ongoing)は下書きを作らず「当日修正モード」(入替・補欠差替のみ・理由必須・必ず新版)。
   // 下書きは必要になった時だけ作る(編集opsが自動生成)=開いただけで無意味な版が増えない。
   // 表も確定版も無い新規種目だけ、名簿から初期下書きを用意する。
   const isOngoing = (t.status === "ongoing");
   if (!isOngoing) {
     try {
       const st0 = await api.get(`/api/tournaments/${t.id}/bracket/sheet?event=` + encodeURIComponent(event));
       if (st0 && !st0.draft && !st0.confirmed) {
         const mk = await api.post(`/api/tournaments/${t.id}/bracket/sheet/draft`, { event });
         if (mk && mk.error) { previewBox.innerHTML = '<div style="color:#dc2626;padding:10px">' + esc(mk.error) + '</div>'; return; }
       }
     } catch (e) {}
   }
   let sel = null;   // {kind:'seat', pos} | {kind:'unplaced', entrant_id, name}
   let pendingPatch = null;   // 当日修正の確定待ち {type, a_pos,b_pos | pos,entrant_id, label}
   const render = async () => {
     let st;
     try { st = await api.get(`/api/tournaments/${t.id}/bracket/sheet?event=` + encodeURIComponent(event)); }
     catch (e) { previewBox.innerHTML = '<div style="color:#dc2626;padding:10px">' + esc(e.message || String(e)) + '</div>'; return; }
     // 当日修正モード(進行中): 確定版の枠リストを表示し、2枠選択→理由→当日入替 / 未配置→枠→補欠差替。
     if (isOngoing) { renderPatchMode(st); return; }
     const draft = st.draft;
     // 表示の元=下書き(あれば)or 最新確定版。編集opsは下書きを自動生成するので、確定状態から
     // 氏名をタップして直し始めるとその場で下書きに切り替わる(統合エディタ 2026-07-18)。
     const curSheet = st.draft || st.confirmed;
     if (!curSheet) { previewBox.innerHTML = '<div style="color:#dc2626;padding:10px">割当表がありません(出場者を登録してから開き直してください)</div>'; return; }
     const entName = new Map();
     try {
       (await api.get(`/api/tournaments/${t.id}/entrants?event=` + encodeURIComponent(event)))
         .forEach(e => entName.set(e.id, { name: e.display_name || e.name || "", team: e.team || "" }));
     } catch (e) {}
     const send = async (ops) => {
       const r = await api.post(`/api/tournaments/${t.id}/bracket/sheet/ops`,
         { event, base_hash: st.draft ? st.draft.sheet_hash : "", ops });
       if (r && r.conflict) { toast(r.error || "他の端末が先に編集しました。読み込み直します", "err"); sel = null; await render(); return false; }
       if (r && r.error) { toast(r.error, "err"); return false; }
       sel = null; await render(); return true;
     };
     clear(previewBox);
     // 状態バッジ+操作列
     const badge = st.dirty
       ? h("span", { style: { background: "#fef3c7", color: "#92400e", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "要再確定(旧方式の編集とズレあり)")
       : st.confirmed
         ? h("span", { style: { background: "#dcfce7", color: "#166534", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "確定 第" + st.confirmed.rev_no + "版")
         : st.legacy_review
           ? h("span", { style: { background: "#fee2e2", color: "#b91c1c", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "旧配線(要確認)")
           : h("span", { style: { background: "#e0e7ff", color: "#3730a3", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "下書き(未確定)");
     const undoB = h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
       const r = await api.post(`/api/tournaments/${t.id}/bracket/sheet/undo`, { event });
       if (r && r.error) return toast(r.error, "err");
       toast("取り消しました: " + (r.undone || ""), "ok"); sel = null; await render();
     } }, "↶ 取り消す");
     const confirmB = h("button", { className: "btn btn-sm", style: { background: "#166534", color: "#fff", fontWeight: 700 },
       onClick: async () => {
         let r = await api.post(`/api/tournaments/${t.id}/bracket/sheet/confirm`, { event, by: "" });
         if (r && r.needs_force) {
           if (!confirm(r.error + "\n\n本当に作り直しますか？")) return;
           r = await api.post(`/api/tournaments/${t.id}/bracket/sheet/confirm`, { event, by: "", force: true });
         }
         if (r && r.error) return toast(r.error, "err");
         toast("第" + r.rev_no + "版として確定し、トーナメント表を作りました", "ok");
         sel = null;
         try { await load(); } catch (e) {}
         // 進行LIVE・観戦の対戦カードにも確実に反映(オーナー要望 2026-07-18)
         if (O._vbReload) O._vbReload(); if (O.reload) O.reload();
         await render();
       } }, "この組合せで確定して表を作る");
     // Excel導線(P4): 出力=管理DL(先頭タブが割当表シート)。取込=下書きへ反映(差分パネルで検収)。
     const xlOutB = h("button", { className: "btn btn-sm btn-ghost",
       title: "先頭タブ「割当表(編集用)」を直して、そのまま取込できます",
       onClick: () => A.downloadAuthedFile(`/api/tournaments/${t.id}/bracket/export.xlsx?event=${encodeURIComponent(event)}`, KTTAFiles.file("トーナメント表", t, "xlsx", event)) }, "Excelへ出力");
     const xlInB = h("button", { className: "btn btn-sm btn-ghost", onClick: () => sheetImportXlsx() }, "Excelから取込");
     // 取込テンプレ(オーナー要望 2026-07-18): 種目タイプ(シングルス/ダブルス/団体)に合った空の
     // 記入用Excelを配布。記入した枠番号=トーナメンの枠・組番号(番号一致保証)。
     const tplB = h("button", { className: "btn btn-sm btn-ghost",
       title: "枠番号・選手名を書いて「Excelから取込」で読み込むと、その番号どおりに表が作れます(名簿に居ない選手は自動で出場登録)",
       onClick: () => A.downloadAuthedFile(`/api/tournaments/${t.id}/bracket/roster-template.xlsx?event=${encodeURIComponent(event)}`, KTTAFiles.file("取込テンプレート", t, "xlsx", event)) }, "取込テンプレ");
     previewBox.appendChild(h("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "6px" } },
       h("b", { style: { fontSize: "13.5px" } }, "表の編集"), badge,
       st.unplaced.length ? h("span", { style: { background: "#fee2e2", color: "#b91c1c", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "未配置 " + st.unplaced.length + "名") : null,
       h("span", { style: { flex: "1 0 auto" } }), tplB, xlOutB, xlInB,
       st.draft ? undoB : null, st.draft ? confirmB : null));
     // 確定前の差分バー: 「確定するとこう変わる」を最新確定版との比較で見せる(空なら出さない)。
     const df = st.diff;
     if (df && (df.moves.length + df.added.length + df.removed.length) > 0) {
       const lines = [].concat(
         df.moves.map(s => "移動: " + s),
         df.added.map(s => "入る: " + s),
         df.removed.map(s => "外れる: " + s));
       previewBox.appendChild(h("div", { style: { marginBottom: "8px", padding: "8px 12px", background: "#eef6ee",
         border: "1px solid #bbdcbb", borderRadius: "8px", fontSize: "12.5px", lineHeight: "1.7" } },
         h("b", { style: { color: "#166534" } }, "確定すると第" + (st.confirmed.rev_no + 1) + "版でこう変わります(" + lines.length + "件): "),
         h("div", {}, ...lines.slice(0, 12).map(s => h("div", {}, s)),
           lines.length > 12 ? h("div", { className: "text-xs text-sub" }, "ほか" + (lines.length - 12) + "件") : null)));
     }
     // 再印刷の案内(print_log=出力履歴にすぎない。掲示中の紙が何版かは目視確認が前提)。
     // 大判の貼り直しが難しい会場向けに「差分掲示票(A4)」=変更のお知らせを横に貼る運用も出せる。
     if (st.confirmed && !st.dirty) {
       const lp = st.last_print;
       if (lp && lp.sheet_rev > 0 && lp.sheet_rev < st.confirmed.rev_no) {
         previewBox.appendChild(h("div", { style: { marginBottom: "8px", padding: "8px 12px", background: "#fef3c7",
           border: "1px solid #fbbf24", borderRadius: "8px", fontSize: "12.5px", color: "#92400e", lineHeight: "1.6" } },
           h("b", {}, "最後に印刷したのは第" + lp.sheet_rev + "版です(現在は第" + st.confirmed.rev_no + "版)。"),
           " 大判を刷り直すか、下のボタンで「変更のお知らせ(A4)」を出して掲示中の紙の横に貼ってください。",
           h("div", { style: { marginTop: "6px" } },
             h("button", { className: "btn btn-sm", style: { background: "#92400e", color: "#fff", fontWeight: 700 },
               onClick: () => printDiffNotice(lp.sheet_rev, st.confirmed.rev_no) }, "変更のお知らせ(A4)を印刷"))));
       } else if (!lp || !lp.sheet_rev) {
         previewBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "8px" } },
           "第" + st.confirmed.rev_no + "版はまだ印刷されていません(進行LIVEタブの「印刷・大判」から版スタンプ入りで印刷できます)。"));
       }
     }
     previewBox.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "8px", lineHeight: "1.6" } },
       st.draft
         ? "下書きを表示中です。表の氏名(または空き枠)を押すと、その枠に入れる選手を名簿・選手DBから選べます。よければ「確定して表を作る」で反映されます。"
         : "表の氏名(または空き枠)を押すと、その枠に入れる選手を名簿・選手DBから選べます(直した時点で下書きになり、確定で反映)。シードの大罫線は氏名を押して「登場回戦」で設定します。"));
     // 本体: トーナメント表ビューに統合(オーナー要望 2026-07-18: 旧「生成済みの表を編集」と一本化)。
     //  - 下書きあり: 「確定するとこうなる」木を書込なしで導出して表示(氏名タップ=選手選択モーダル)
     //  - 下書きなし: 現物の表を編集モードで表示(罫線編集・シードドラッグも可+氏名タップ=モーダル)
     const onLeafTap = (lf) => {
       const pos = 2 * (lf.pos || 0) + ((lf.slot || 1) - 1);
       const seatObj = (curSheet.seats || []).find(x => x.pos === pos) || { pos, entrant_id: lf.eid || null, entry_round: 1 };
       openSeatPicker(seatObj);
     };
     // 「線を引っ張ってシードに上げる」ドラッグを表を編集にも載せる(オーナー要望 2026-07-18)。
     // sheetDraft=true で _applySeedRound は下書きにopを積むだけ(確定はユーザーが明示)。押し出された
     // 選手はこの画面の「未配置」トレイに現れる=消える先が見える一番安全な置き場所。reload=render で
     // 未配置トレイとプレビューが即更新される。
     const seedDragCtx = {
       tournamentId: t.id, event, sheetDraft: true,
       getRev: () => (O._bracketRev && O._bracketRev[event]),
       setRev: (rev) => { O._bracketRev = O._bracketRev || {}; if (rev) O._bracketRev[event] = rev; },
       reload: () => render(),
     };
     let bdata = null;
     if (st.draft) {
       try { bdata = await api.get(`/api/tournaments/${t.id}/bracket/sheet/bracket-preview?event=` + encodeURIComponent(event)); }
       catch (e) {}
       if (!bdata || bdata.error) {
         previewBox.appendChild(h("div", { style: { color: "#dc2626", padding: "8px" } }, (bdata && bdata.error) || "プレビューを取得できません"));
       } else {
         previewBox.appendChild(O.renderPaperBracket(bdata, { readOnly: true, onLeafTap, seedDrag: true, ctx: seedDragCtx }));
       }
     } else {
       try { bdata = await api.get(`/api/tournaments/${t.id}/bracket/export?event=` + encodeURIComponent(event) + "&ts=" + Date.now()); }
       catch (e) {}
       if (!bdata || bdata.error) {
         previewBox.appendChild(h("div", { style: { color: "#dc2626", padding: "8px" } }, (bdata && bdata.error) || "トーナメント表を読み込めません"));
       } else {
         if (bdata.event) { O._bracketRev = O._bracketRev || {}; O._bracketRev[bdata.event] = bdata.bracket_rev; }
         // 氏名タップ=選手選択モーダル / 罫線の茶丸ドラッグ=シード昇格(下書きへ・未配置トレイに押し出し表示)。
         previewBox.appendChild(O.renderPaperBracket(bdata, { readOnly: true, onLeafTap, seedDrag: true, ctx: seedDragCtx }));
       }
     }

     // 枠の選手選択モーダル(オーナー要望 2026-07-18): 枠クリック→名簿(未配置/配置済み)+選手DBから選ぶ。
     // 配置は place op=選んだ選手の旧枠は空き・この枠の元の選手は未配置へ(すべて割当表上で見える)。
     const openSeatPicker = (s) => {
       const cur = s.entrant_id ? entName.get(s.entrant_id) : null;
       const searchIn = h("input", { className: "input", placeholder: "氏名・所属・ふりがなで検索" });
       const listBox = h("div", { style: { maxHeight: "300px", overflow: "auto", border: "1px solid #e2e8f0", borderRadius: "6px", marginTop: "6px", background: "#fff" } });
       let allEnts = [], dbPlayers = null;
       const doPlace = async (entrantId, nm) => {
         const ok = await send([{ op: "place", pos: s.pos, entrant_id: entrantId }]);
         if (ok !== false) { toast("枠" + (s.pos + 1) + " に「" + nm + "」を入れました", "ok"); modal.remove(); }
       };
       const renderList = () => {
         const q = (searchIn.value || "").trim().toLowerCase();
         clear(listBox);
         const hit = (e) => !q || [(e.display_name || e.name || ""), (e.team || ""), (e.furigana || ""), (e.partner_furigana || "")]
           .join(" ").toLowerCase().includes(q);
         const placedPos = new Map();
         (curSheet.seats || []).forEach(x => { if (x.entrant_id) placedPos.set(x.entrant_id, x.pos); });
         const mkRow = (label, sub, onClick) => {
           const row = h("div", { style: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 10px",
             borderBottom: "1px solid #f1f5f9", cursor: "pointer" }, onClick },
             h("span", { style: { fontWeight: 600, flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, label),
             sub ? h("span", { className: "text-xs text-sub", style: { flex: "0 0 auto" } }, sub) : null);
           row.addEventListener("mouseenter", () => row.style.background = "#f1f5f9");
           row.addEventListener("mouseleave", () => row.style.background = "");
           return row;
         };
         const secTitle = (txt) => h("div", { style: { padding: "6px 10px", fontSize: "11px", fontWeight: 700,
           color: "#78716c", background: "#faf9f7", borderBottom: "1px solid #f1f5f9" } }, txt);
         // ① 未配置(この種目の名簿)
         const un = allEnts.filter(e => !e.is_bye && !placedPos.has(e.id) && hit(e));
         if (un.length) {
           listBox.appendChild(secTitle("未配置(この種目の名簿)"));
           un.forEach(e => listBox.appendChild(mkRow(e.display_name || e.name || "(無名)", e.team || "",
             () => doPlace(e.id, e.display_name || e.name || ""))));
         }
         // ② 配置済み(選ぶと移動=元の枠は空きになる)
         const pl = allEnts.filter(e => placedPos.has(e.id) && e.id !== s.entrant_id && hit(e));
         if (pl.length) {
           listBox.appendChild(secTitle("配置済み(選ぶと枠を移動・元の枠は空きに)"));
           pl.forEach(e => listBox.appendChild(mkRow(e.display_name || e.name || "(無名)",
             "枠" + (placedPos.get(e.id) + 1) + "から移動" + (e.team ? "・" + e.team : ""),
             () => doPlace(e.id, e.display_name || e.name || ""))));
         }
         // ③ 選手DB(この種目に未エントリー): 選ぶと出場追加してから配置
         if (q && dbPlayers) {
           const entPids = new Set(allEnts.map(e => e.player_id).filter(Boolean));
           const cands = dbPlayers.filter(p => !entPids.has(p.id) &&
             [(p.name || ""), (p.team || ""), (p.furigana || "")].join(" ").toLowerCase().includes(q)).slice(0, 30);
           if (cands.length) {
             listBox.appendChild(secTitle("選手DBから(出場追加してこの枠へ)"));
             cands.forEach(p => listBox.appendChild(mkRow(p.name || "(無名)", (p.furigana ? p.furigana + "・" : "") + TT.playerTeamLabel(p),
               async () => {
                 try {
                   const ent = await api.post(`/api/tournaments/${t.id}/entrants`,
                     { event, name: p.name, team: p.team || "", furigana: p.furigana || "",
                       gender: p.gender || "male", player_id: p.id, status: "confirmed" });
                   if (!ent || !ent.id) return toast("出場追加に失敗しました", "err");
                   allEnts.push(ent);
                   await doPlace(ent.id, p.name || "");
                   try { await load(); } catch (e) {}
                 } catch (e) { toast("出場追加に失敗: " + (e.message || e), "err"); }
               })));
           }
         }
         if (!listBox.children.length) {
           listBox.appendChild(h("div", { style: { padding: "12px", color: "#94a3b8", fontSize: "13px" } },
             q ? "該当する選手がいません" + (dbPlayers ? "" : "(選手DBを読込中…)") : "下の一覧から選ぶか、検索してください"));
         }
       };
       searchIn.addEventListener("input", renderList);
       // 現在の選手の操作(外す・登場回戦)もこのモーダルに集約(旧: 下部の選択バー)
       const erSel = h("select", { className: "input input-sm", style: { width: "130px" } },
         ...[1, 2, 3, 4, 5, 6].map(rr => h("option", { value: String(rr), selected: rr === (s.entry_round || 1) ? "" : null },
           rr === 1 ? "1回戦(通常)" : rr + "回戦から")));
       erSel.addEventListener("change", async () => {
         const ok = await send([{ op: "set_entry_round", pos: s.pos, entry_round: parseInt(erSel.value) }]);
         if (ok !== false) { toast("登場回戦を変更しました", "ok"); modal.remove(); }
       });
       const body = h("div", {},
         h("div", { className: "field" },
           h("label", { className: "field-label" }, "現在の選手"),
           cur ? h("div", { style: { fontWeight: 700, fontSize: "15px" } }, cur.name + (cur.team ? "　" + cur.team : ""))
               : h("div", { className: "text-sub", style: { fontSize: "15px" } }, "(空き)")),
         s.entrant_id ? h("div", { className: "flex gap-2", style: { flexWrap: "wrap", marginBottom: "8px", alignItems: "center" } },
           h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
             const ok = await send([{ op: "clear", pos: s.pos }]);
             if (ok !== false) { toast("枠" + (s.pos + 1) + " を空きにしました(選手は未配置へ)", "ok"); modal.remove(); }
           } }, "外す(未配置へ)"),
           h("span", { className: "text-xs text-sub" }, "登場回戦:"), erSel) : null,
         h("div", { className: "modal-section-title" }, "この枠に入れる選手を選ぶ"),
         h("div", { className: "text-xs text-sub", style: { marginBottom: "6px", lineHeight: "1.6" } },
           "名簿(未配置・配置済み)と選手DBから選べます。" +
           (cur ? "選ぶと、いまの「" + cur.name + "」は未配置になります。" : "")),
         searchIn, listBox);
       const modal = openModal("枠" + (s.pos + 1) + " の選手", body,
         h("button", { className: "btn btn-ghost", onClick: () => modal.remove() }, "閉じる"));
       // 名簿は即時・選手DBは遅延で読込
       (async () => {
         try { allEnts = await api.get(`/api/tournaments/${t.id}/entrants?event=` + encodeURIComponent(event)) || []; } catch (e) {}
         renderList();
         try { dbPlayers = await api.get("/api/players?sort=furigana") || []; } catch (e) { dbPlayers = []; }
         renderList();
       })();
     };
   };
   // 差分掲示票(A4・P5): 「大判は貼り直さず、変更のお知らせを横に貼る」体育館の掲示運用を紙で支援。
   // 第from版→第to版の変更を大きめの文字で1枚に。印刷はblob窓(printBracketと同方式・全文字esc済)。
   const printDiffNotice = async (fromRev, toRev) => {
     let d;
     try { d = await api.get(`/api/tournaments/${t.id}/bracket/sheet/diff?event=${encodeURIComponent(event)}&from=${fromRev}&to=${toRev}`); }
     catch (e) { return toast("通信できません", "err"); }
     if (!d || d.error) return toast((d && d.error) || "差分を取得できません", "err");
     const lines = [].concat(
       d.diff.moves.map(s => "・移動: " + s),
       d.diff.added.map(s => "・入る: " + s),
       d.diff.removed.map(s => "・外れる: " + s));
     if (!lines.length) return toast("この2版に違いはありません", "err");
     const tName = (O.state && O.state.tournament && O.state.tournament.name) || "";
     const now = new Date().toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
     const html = '<!doctype html><html lang="ja"><head><meta charset="utf-8">'
       + '<title>' + esc(KTTAFiles.title("組合せ変更のお知らせ", O.state?.tournament, event, "第" + toRev + "版")) + '</title>'
       + '<style>@page{size:A4 portrait;margin:14mm}'
       + 'body{font-family:"Hiragino Sans","Yu Gothic",system-ui,sans-serif;color:#1c1917;margin:0}'
       + 'h1{font-size:9mm;margin:0 0 2mm;border-bottom:1mm solid #1c1917;padding-bottom:2mm}'
       + '.sub{font-size:4.5mm;color:#444;margin-bottom:6mm}'
       + '.chg{font-size:5.5mm;line-height:2.0}'
       + '.meta{margin-top:8mm;font-size:3.2mm;color:#666;border-top:0.3mm solid #999;padding-top:2mm}'
       + '.toolbar{margin-bottom:8px}@media print{.toolbar{display:none}}'
       + 'button{padding:8px 16px;font-size:14px;cursor:pointer;border:1px solid #ccc;border-radius:6px;background:#fff}'
       + '</style></head><body>'
       + '<div class="toolbar"><button onclick="window.print()">印刷する</button></div>'
       + '<h1>組合せ変更のお知らせ</h1>'
       + '<div class="sub">' + esc(tName) + '　' + esc(event) + '（第' + fromRev + '版 → 第' + toRev + '版）</div>'
       + '<div class="chg">' + lines.map(s => esc(s)).join("<br>") + '</div>'
       + (d.reason ? '<div class="chg" style="margin-top:4mm">理由: ' + esc(d.reason) + '</div>' : "")
       + '<div class="meta">第' + toRev + '版・照合 ' + esc(d.sheet_hash6 || "") + '｜発行 ' + esc(now)
       + '｜この紙は掲示中のトーナメント表(第' + fromRev + '版)の横に貼ってください</div>'
       + '</body></html>';
     const blobUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
     const w = window.open(blobUrl, "_blank");
     if (!w) { URL.revokeObjectURL(blobUrl); return toast("ポップアップがブロックされました。許可してください。", "err"); }
     setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
     api.post(`/api/tournaments/${t.id}/bracket/print-log`, { event, kind: "diff_notice" }).catch(() => {});
   };

   // Excel取込(P4): dry_runの差分・警告をエディタ内の検収パネルで見せてから下書きへ反映する
   // (ネイティブconfirmは使わない)。反映後の確定は通常フロー(差分バー→確定ボタン)。
   const sheetImportXlsx = () => {
     if (!api.adminKey && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
       return toast("ログインが必要です（右上の「管理設定」からログインしてください）", "err");
     }
     const inp = document.createElement("input");
     inp.type = "file"; inp.accept = ".xlsx";
     inp.onchange = async () => {
       const f = inp.files && inp.files[0]; if (!f) return;
       const post = async (qs) => {
         const fd = new FormData(); fd.append("file", f);
         const resp = await api.request(`/api/tournaments/${t.id}/bracket/import-xlsx${qs || ""}`,
           { method: "POST", credentials: "same-origin", body: fd });
         return resp.json().catch(() => ({ error: "サーバーからの返事を読み取れませんでした" }));
       };
       const pv = await post("?dry_run=1");
       if (pv.error) return toast(pv.error, "err");
       const rs = (pv.results || []).find(x => x.event === event) || (pv.results || [])[0];
       if (!rs) return toast("このファイルに取込対象がありません", "err");
       if (rs.error) return toast(rs.error, "err");
       // 検収パネル(エディタ最下部): 差分+警告+[下書きに反映する]
       const old = previewBox.querySelector("[data-xl-panel]"); if (old) old.remove();
       const d = rs.diff || { moves: [], added: [], removed: [] };
       const lines = [].concat(
         (rs.warnings || []).map(w => "注意: " + w),
         (rs.new_players || []).map(w => "新規: " + w),
         d.moves.map(s => "移動: " + s), d.added.map(s => "入る: " + s), d.removed.map(s => "外れる: " + s));
       const panel = h("div", { dataset: { xlPanel: "1" }, style: { marginTop: "10px", padding: "10px 14px",
         background: "#fff", border: "1.5px solid #166534", borderRadius: "10px" } },
         h("b", { style: { fontSize: "13px" } }, "Excelの内容(" + (rs.event || event) + "・" + rs.placed + "名配置)"),
         h("div", { style: { fontSize: "12.5px", lineHeight: "1.7", margin: "6px 0" } },
           ...(lines.length ? lines.slice(0, 15).map(s => h("div", {}, s)) : [h("div", { className: "text-sub" }, "いまの割当表と同じ内容です(差分なし)")]),
           lines.length > 15 ? h("div", { className: "text-xs text-sub" }, "ほか" + (lines.length - 15) + "件") : null),
         h("div", { className: "flex gap-2" },
           h("button", { className: "btn btn-sm", style: { background: "#166534", color: "#fff", fontWeight: 700 },
             onClick: async () => {
               const r = await post("");
               const rr = (r.results || []).find(x => x.event === (rs.event || event)) || {};
               if (r.error || rr.error) return toast(r.error || rr.error, "err");
               toast("下書きに反映しました。内容を確認して「確定」してください", "ok");
               panel.remove(); sel = null; await render();
             } }, "下書きに反映する"),
           h("button", { className: "btn btn-sm btn-ghost", onClick: () => panel.remove() }, "やめる")));
       previewBox.appendChild(panel);
       panel.scrollIntoView({ block: "nearest" });
     };
     inp.click();
   };

   // 当日修正モード(進行中専用): 表示は確定版。操作は「2枠入替」「補欠差替」の2種だけで、
   // どちらも理由必須・実行すると必ず新版(第N+1版)になり再印刷案内が出る。
   const renderPatchMode = async (st) => {
     clear(previewBox);
     if (!st.confirmed) {
       previewBox.appendChild(h("div", { style: { padding: "10px", color: "#b91c1c", fontSize: "13px" } },
         "確定済みの組合せがありません。進行中の大会では新しい組合せ作成(確定)は種目の初回のみ可能です。"));
       return;
     }
     const conf = st.confirmed;
     const entName = new Map();
     try {
       (await api.get(`/api/tournaments/${t.id}/entrants?event=` + encodeURIComponent(event)))
         .forEach(e => entName.set(e.id, { name: e.display_name || e.name || "", team: e.team || "" }));
     } catch (e) {}
     previewBox.appendChild(h("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "6px" } },
       h("b", { style: { fontSize: "13.5px" } }, "割当表(当日修正)"),
       h("span", { style: { background: "#dcfce7", color: "#166534", fontWeight: 700, fontSize: "12px", padding: "3px 10px", borderRadius: "999px" } }, "確定 第" + conf.rev_no + "版")));
     previewBox.appendChild(h("div", { style: { marginBottom: "8px", padding: "8px 12px", background: "#fff7ed",
       border: "1px solid #fdba74", borderRadius: "8px", fontSize: "12.5px", color: "#9a3412", lineHeight: "1.6" } },
       h("b", {}, "進行中のため当日修正のみできます。"),
       " 2つの枠を続けて押すと入替、右の未配置の選手を選んでから枠を押すと補欠差替。実行には理由が必要で、組合せは新しい版になります(紙の差し替えが必要)。欠場は表を変えず、進行画面の不戦勝処理で対応してください。"));
     const seatRow = (s) => {
       const info = s.entrant_id ? entName.get(s.entrant_id) : null;
       const isSel = sel && sel.kind === "seat" && sel.pos === s.pos;
       return h("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", padding: "6px 10px",
         borderBottom: "1px solid #f1efec", cursor: "pointer", borderRadius: "6px",
         background: isSel ? "#fff7e6" : "transparent", outline: isSel ? "2px solid #d97706" : "none" },
         onClick: async () => {
           if (pendingPatch) return;   // 確定待ち中は選択変更しない(下部バーで実行/やめる)
           if (sel && sel.kind === "unplaced") {
             pendingPatch = { type: "substitute", pos: s.pos, entrant_id: sel.entrant_id,
               label: "枠" + (s.pos + 1) + " に「" + (sel.name || "") + "」を補欠として入れる" };
             sel = null; await renderPatchMode(st); return;
           }
           if (sel && sel.kind === "seat") {
             if (sel.pos === s.pos) { sel = null; await renderPatchMode(st); return; }
             pendingPatch = { type: "swap", a_pos: sel.pos, b_pos: s.pos,
               label: "枠" + (sel.pos + 1) + " と 枠" + (s.pos + 1) + " を入れ替える" };
             sel = null; await renderPatchMode(st); return;
           }
           sel = { kind: "seat", pos: s.pos }; await renderPatchMode(st);
         } },
         h("span", { style: { color: "#9ca3af", fontSize: "11.5px", minWidth: "34px", fontVariantNumeric: "tabular-nums" } }, String(s.pos + 1)),
         info
           ? h("span", { style: { fontWeight: 600, fontSize: "13.5px" } }, info.name,
               info.team ? h("span", { style: { fontWeight: 400, color: "#78716c", fontSize: "11.5px", marginLeft: "6px" } }, info.team) : null)
           : h("span", { style: { color: "#c8c3ba", fontSize: "13px" } }, "(空き)"),
         s.entry_round > 1 ? h("span", { style: { marginLeft: "auto", background: "#fef3c7", color: "#92400e", fontSize: "11px", fontWeight: 700, padding: "1px 8px", borderRadius: "999px" } }, s.entry_round + "回戦から") : null);
     };
     const seatCol = h("div", { style: { flex: "1 1 340px", minWidth: "300px", border: "1px solid #e7e5e4", borderRadius: "10px", padding: "6px", maxHeight: "420px", overflow: "auto", background: "#fff" } },
       ...conf.seats.map(seatRow));
     const unplacedCol = h("div", { style: { flex: "0 1 240px", minWidth: "200px" } },
       h("div", { style: { fontSize: "12px", fontWeight: 700, color: "#78716c", margin: "2px 0 6px" } },
         "未配置(" + st.unplaced.length + "名)——補欠差替の候補"),
       ...(st.unplaced.length ? st.unplaced.map(u => {
         const isSel = sel && sel.kind === "unplaced" && sel.entrant_id === u.id;
         return h("div", { style: { padding: "6px 10px", border: "1px dashed #d6d3ce", borderRadius: "8px", marginBottom: "6px", cursor: "pointer", fontSize: "13px", background: isSel ? "#fff7e6" : "#faf9f7", outline: isSel ? "2px solid #166534" : "none" },
           onClick: async () => {
             if (pendingPatch) return;
             sel = isSel ? null : { kind: "unplaced", entrant_id: u.id, name: u.name };
             await renderPatchMode(st);
           } }, h("b", {}, u.name), u.team ? h("span", { className: "text-xs text-sub", style: { marginLeft: "6px" } }, u.team) : null);
       }) : [h("div", { className: "text-xs text-sub" }, "未配置の選手はいません")]));
     previewBox.appendChild(h("div", { style: { display: "flex", gap: "14px", flexWrap: "wrap", alignItems: "flex-start" } }, seatCol, unplacedCol));
     if (pendingPatch) {
       const reasonSel = h("select", { className: "input input-sm", style: { width: "130px" } },
         ...["体調不良", "無断欠席", "遅刻", "その他"].map(rr => h("option", { value: rr }, rr)));
       const noteIn = h("input", { className: "input input-sm", placeholder: "補足(任意)", style: { width: "160px" } });
       previewBox.appendChild(h("div", { style: { position: "sticky", bottom: "8px", marginTop: "10px", background: "#fff",
         border: "1.5px solid #9a3412", borderRadius: "10px", padding: "10px 14px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", zIndex: 5 } },
         h("b", { style: { fontSize: "13px" } }, pendingPatch.label),
         h("span", { className: "text-xs" }, "理由:"), reasonSel, noteIn,
         h("span", { style: { flex: "1 0 auto" } }),
         h("button", { className: "btn btn-sm", style: { background: "#9a3412", color: "#fff", fontWeight: 700 },
           onClick: async () => {
             const reason = reasonSel.value + (noteIn.value.trim() ? "(" + noteIn.value.trim() + ")" : "");
             const r = await api.post(`/api/tournaments/${t.id}/bracket/sheet/patch`,
               { event, ...pendingPatch, reason });
             if (r && r.error) return toast(r.error, "err");
             toast(r.reprint || ("当日修正を実行しました(第" + r.rev_no + "版)"), "ok");
             pendingPatch = null; sel = null;
             try { await load(); } catch (e) {}
             await render();
           } }, "実行して新版にする"),
         h("button", { className: "btn btn-sm btn-ghost", onClick: async () => { pendingPatch = null; await renderPatchMode(st); } }, "やめる")));
     } else if (sel) {
       previewBox.appendChild(h("div", { style: { position: "sticky", bottom: "8px", marginTop: "10px", background: "#fff",
         border: "1.5px solid #d97706", borderRadius: "10px", padding: "8px 12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", zIndex: 5 } },
         h("b", { style: { fontSize: "13px" } }, sel.kind === "seat" ? "枠" + (sel.pos + 1) + "を選択中" : "「" + (sel.name || "") + "」を選択中"),
         h("span", { className: "text-xs text-sub" }, sel.kind === "seat" ? "入れ替える相手の枠を押してください" : "補欠として入れる枠を押してください"),
         h("span", { style: { flex: "1 0 auto" } }),
         h("button", { className: "btn btn-sm btn-ghost", onClick: async () => { sel = null; await renderPatchMode(st); } }, "やめる")));
     }
   };
   await render();
 };
 const sheetBtn = h("button", { className: "btn btn-sm",
   style: { background: "#1c3a2e", color: "#fff" },
   title: "組合せを「枠番号に誰を置くか」の割当表として編集し、確定した瞬間に表を作ります。外した選手は必ず未配置に残るので消えません",
   onClick: () => renderSheetEditor() }, "表を編集");
 // トーナメント表だけ全種目一括削除(名簿=出場者は残す)。オーナー要望 2026-07-17。
 // 既存の「出場者を一括削除」(名簿ごと消す)とは逆=表だけ消して名簿は生かす。
 const clearBracketsBtn = h("button", { className: "btn btn-sm btn-ghost",
   style: { color: "#b91c1c", borderColor: "#fca5a5" },
   title: "この大会の全種目のトーナメント表・リーグを削除します。出場選手名簿(申込)は残るので、すぐ作り直せます",
   onClick: async () => {
     if (!confirm("この大会の全種目のトーナメント表・リーグを削除します。\n出場選手名簿(申込)は残るので、最初から作り直せます。\nよろしいですか？")) return;
     let r;
     try { r = await api.del(`/api/tournaments/${t.id}/brackets`); }
     catch (e) { return toast("削除に失敗: " + e.message, "err"); }
     if (r && r.needs_force) {
       if (!confirm((r.error || "結果入力済みの試合があります") + "\n\n結果も消して全削除しますか？")) return;
       try { r = await api.del(`/api/tournaments/${t.id}/brackets?force=1`); } catch (e) { return toast("削除に失敗: " + e.message, "err"); }
     }
     if (r && r.error) return toast(r.error, "err");
     O._bracketRev = {};
     previewBox.innerHTML = ""; previewBox.style.display = "none"; previewOpen = false;
     previewBtn.textContent = "登場回戦の配置をプレビュー";
     toast(`トーナメント表を全削除しました(${((r && r.events) || []).length}種目・名簿は保持)`, "ok");
     await load();
   } }, "表を全削除（名簿は残す）");
 // メニュー(生成/編集/プレビュー/表削除/出場者削除)は最上部に置く(オーナー要望 2026-07-17)。
 // 旧「生成済みの表を編集」は統合エディタ(sheetBtn)に一本化(オーナー要望 2026-07-18)。
 const btnBar = h("div", { className: "flex gap-2", style: { flexWrap: "wrap", alignItems: "center", margin: "0 0 10px" } }, sheetBtn, genBtn, previewBtn, clearBracketsBtn, bulkDelBtn);
 const body = A.entryOnly
   ? h("div", {}, summary, qualityBar, tabStrip, filterBar, tableWrap)
   : h("div", {}, summary, compareBar, qualityBar, tabStrip, btnBar, previewBox, filterBar, ssNote, tableWrap);
 if (opts && opts.panel) {
   // 専用ページ(タブ)描画: モーダルを開かず、高さ制限も外して画面全体で見せる
   tableWrap.style.maxHeight = "";
   opts.panel.replaceChildren(body);
 } else {
   const modalBg = openModal(`申込一覧：${t.name}`, body,
     h("button", { className: "btn btn-ghost", onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"));
   const box = modalBg && modalBg.querySelector ? modalBg.querySelector(".modal-box") : null;
   if (box) { box.style.width = "94vw"; box.style.maxWidth = "1120px"; box.style.height = "86vh"; }
 }
 await load();
 },

 // ── 申込一覧タブ(#tab-entries): 大会セレクタ+openEntriesFullView(panel描画) ──
 _entriesTid: null,
 async initEntriesPage() {
   const sel = document.getElementById("entTournamentSel");
   const main = document.getElementById("entriesMain");
   if (!sel || !main) return;
   await A.loadList("tournaments");
   const ts = A.state.tournaments || [];
   sel.replaceChildren(h("option", { value: "" }, "— 大会を選択 —"),
     ...ts.map(x => h("option", { value: x.id, selected: A._entriesTid === x.id ? "" : null },
       x.name + (x.date ? "（" + x.date + "）" : ""))));
   sel.onchange = () => { A._entriesTid = sel.value || null; A.renderEntriesInto(); };
   if (!A._entriesTid && ts.length) { A._entriesTid = ts[0].id; }
   sel.value = A._entriesTid || "";
   A.renderEntriesInto();
 },
 renderEntriesInto() {
   const main = document.getElementById("entriesMain");
   if (!main) return;
   const t = (A.state.tournaments || []).find(x => x.id === A._entriesTid);
   if (!t) { main.replaceChildren(h("div", { className: "text-sub", style: { padding: "16px" } }, "大会を選択してください")); return; }
   main.replaceChildren(h("div", { className: "text-sub", style: { padding: "16px" } }, "読込中…"));
   A.openEntriesFullView(t, { panel: main });
 },

  editEntrySettings(t) {
 // 既定種目リスト (カテゴリ別) — 釧路卓球協会の網羅的なリスト
 const evGroups = {
 "一般 個人": ["男子シングルス", "女子シングルス",
              "男子ダブルス", "女子ダブルス", "混合ダブルス"],
 "高校 個人": ["高校男子シングルス", "高校女子シングルス",
              "高校男子ダブルス", "高校女子ダブルス"],
 "中学 個人": ["中学男子シングルス", "中学女子シングルス",
              "中学男子ダブルス", "中学女子ダブルス"],
 "小学 個人": ["小学男子シングルス", "小学女子シングルス"],
 "団体戦": ["男子団体戦", "女子団体戦",
            "高校男子団体戦", "高校女子団体戦",
            "中学男子団体戦", "中学女子団体戦",
            "小学男子団体戦", "小学女子団体戦"],
 "年代別選手権 男子": [
   "サーティ男子", "フォーティ男子", "フィフティ男子",
   "ローシックスティ男子", "ハイシックスティ男子",
   "ローセブンティ男子", "ハイセブンティ男子",
   "ローエイティ男子", "ハイエイティ男子", "ナインティ男子",
 ],
 "年代別選手権 女子": [
   "サーティ女子", "フォーティ女子", "フィフティ女子",
   "ローシックスティ女子", "ハイシックスティ女子",
   "ローセブンティ女子", "ハイセブンティ女子",
   "ローエイティ女子", "ハイエイティ女子", "ナインティ女子",
 ],
 };
 let currentEvents = [];
 try { currentEvents = JSON.parse(t.entry_events || "[]"); } catch {}
 if (!Array.isArray(currentEvents)) currentEvents = [];

 const buildChip = (ev) => {
 const chip = h("button", {
 type: "button",
 className: "es-chip" + (currentEvents.includes(ev) ? " on" : ""),
 onClick: () => {
 if (chip.classList.contains("on")) {
 chip.classList.remove("on");
 currentEvents = currentEvents.filter(x => x !== ev);
 } else {
 chip.classList.add("on");
 currentEvents.push(ev);
 }
 },
 }, ev);
 return chip;
 };

 const body = h("div", { style: { maxHeight: "70vh", overflow: "auto" } },
 // ─── ヘッダー: ON/OFF 大型トグル ───
 h("div", { className: "es-hero" },
 h("div", { className: "es-hero-icon" },
 h("div", { className: "es-toggle" + (t.entries_open ? " on" : ""),
   id: "esToggleVisual",
   onClick: () => {
     const el = document.getElementById("esToggleVisual");
     const cb = document.getElementById("esOpen");
     cb.checked = !cb.checked;
     el.classList.toggle("on", cb.checked);
     document.getElementById("esStatusText").textContent =
       cb.checked ? "受付中" : "停止中";
     document.getElementById("esStatusText").style.color =
       cb.checked ? "#15803d" : "#b91c1c";
   } }),
 h("input", { type: "checkbox", id: "esOpen",
   checked: t.entries_open ? "" : null,
   style: { display: "none" } }),
 ),
 h("div", { className: "es-hero-text" },
 h("div", { className: "es-hero-title" }, "申込受付ステータス"),
 h("div", { id: "esStatusText",
   style: { fontSize: "20px", fontWeight: 700,
     color: t.entries_open ? "#15803d" : "#b91c1c" } },
 t.entries_open ? "受付中" : "停止中"),
 h("div", { className: "text-xs text-sub mt-1" },
 "ON にすると、公開の申込URLから申込を受け付けます"),
 ),
 ),

 // ─── セクション1: 受付期間・主催 ───
 h("div", { className: "es-sec" },
 h("div", { className: "es-sec-title" }, "1. 受付期間・主催"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label", htmlFor: "esDeadline" }, "申込締切日"),
 h("input", { type: "date", className: "input", id: "esDeadline",
   value: t.entry_deadline || "" }),
 h("div", { className: "text-xs text-sub" }, "締切日の翌日0時（日本時間）に公開受付を停止します。")),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "定員（大会全体）"),
 h("input", { type: "number", className: "input", id: "esCapacity", min: "0",
   placeholder: "0 = 上限なし", value: t.entry_capacity || "" }),
 h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "申込の枠数で数えます（ダブルスは1ペア、団体は1チームで1枠）。種目ごとの定員は「申込フォーム作成」から設定します")),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "1人が出られる種目数"),
 h("input", { type: "number", className: "input", id: "esMaxEvents", min: "0",
   placeholder: "0 = 制限なし", value: t.entry_max_events || "" }),
 h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "要項の「一人最大3種目にエントリーできます」のような制限。同じ氏名の選手が上限を超えて申し込まれたら受け付けません")),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "主催"),
 h("input", { className: "input", id: "esOrganizer",
   value: t.organizer || "釧路卓球協会",
   placeholder: "釧路卓球協会" })),
 ),
 ),

 // ─── セクション2: 申込可能種目 (チップ選択) ───
 h("div", { className: "es-sec" },
 h("div", { className: "es-sec-title" }, "2. 申込可能種目 " +
   "(チップをクリックで ON/OFF)"),
 h("div", { className: "text-xs text-sub mb-2" },
   "ここで ON にした種目が、申込フォームの「出場種目」欄に表示されます。"),
 ...Object.entries(evGroups).map(([gn, items]) =>
 h("div", { className: "es-chip-group" },
 h("div", { className: "es-chip-group-label" }, gn),
 h("div", { className: "es-chip-row" },
 ...items.map(ev => buildChip(ev))),
 )),
 h("div", { className: "text-xs text-sub mt-2" },
   "※ より詳細な種目編集 (料金・カスタム種目) は「申込フォーム生成」ダイアログで設定してください。"),
 ),

 // ─── セクション3: 集計 (リアルタイム) ───
 (t.players && t.players.length) ? h("div", { className: "es-sec" },
 h("div", { className: "es-sec-title" }, "3. 現在の申込状況"),
 h("div", { className: "es-stats" },
 h("div", { className: "es-stat" },
 h("div", { className: "es-stat-num" },
 String(new Set((t.players || []).map(p => p.team).filter(Boolean)).size)),
 h("div", { className: "es-stat-lbl" }, "団体")),
 h("div", { className: "es-stat" },
 h("div", { className: "es-stat-num" }, String((t.players || []).length)),
 h("div", { className: "es-stat-lbl" }, "申込人数")),
 h("div", { className: "es-stat" },
 h("div", { className: "es-stat-num" }, String(currentEvents.length)),
 h("div", { className: "es-stat-lbl" }, "受付種目数")),
 ),
 ) : null,
 );

 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn", onClick: async () => {
 const data = {
 entries_open: document.getElementById("esOpen").checked,
 entry_deadline: document.getElementById("esDeadline").value,
 entry_capacity: parseInt(document.getElementById("esCapacity").value) || 0,
 entry_max_events: parseInt(document.getElementById("esMaxEvents").value) || 0,
 entry_events: currentEvents,
 organizer: document.getElementById("esOrganizer").value.trim(),
 };
 const r = await api.put(`/api/tournaments/${t.id}/entry-settings`, data);
 if (r.error) return toast(r.error, "err");
 toast("申込受付の設定を更新しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 A.openTournament(t.id);
 } }, "保存"),
 h("button", { className: "btn btn-ghost",
 onClick: () => document.querySelector(".modal-bg")?.remove() }, "キャンセル"),
 );
 openModal("申込受付 設定", body, foot);
 },

 addEntryManually(t) {
 // 管理者が直接追加（承認済として）
 const events = (() => { try { return JSON.parse(t.entry_events || "[]"); } catch { return []; } })();
 const evList = events.length ? events : ["男子シングルス","女子シングルス","男子ダブルス","女子ダブルス","混合ダブルス","団体戦"];
 let selected = new Set();
 const evChips = h("div", { className: "entry-events-list" });
 evList.forEach(ev => {
 const chip = h("div", { className: "entry-event-chip", onClick: () => {
 if (selected.has(ev)) { selected.delete(ev); chip.classList.remove("selected"); }
 else { selected.add(ev); chip.classList.add("selected"); }
 } }, ev);
 evChips.appendChild(chip);
 });

 const body = h("div", {},
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "氏名 *"),
 h("input", { className: "input", id: "aeName" })),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ふりがな"),
 h("input", { className: "input", id: "aeFuri" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "所属"),
 h("input", { className: "input", id: "aeTeam" })),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "性別"),
 h("select", { className: "input", id: "aeGender" },
 h("option", { value: "male" }, "男子"),
 h("option", { value: "female" }, "女子"))),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "出場種目 *"),
 evChips),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 const name = document.getElementById("aeName").value.trim();
 if (!name) return toast("氏名を入力", "err");
 if (!selected.size) return toast("種目を選択", "err");
 const r = await api.post(`/api/tournaments/${t.id}/entries`, {
 name,
 furigana: document.getElementById("aeFuri").value.trim(),
 team: document.getElementById("aeTeam").value.trim(),
 gender: document.getElementById("aeGender").value,
 events: [...selected],
 });
 if (r.error) return toast(r.error, "err");
 toast("追加しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 A.openTournament(t.id);
 } }, "追加");
 openModal("+ 出場選手を直接追加", body, foot);
 },

 async editTournament(t) {
 // 楽観ロック用に最新を取得(フォームの基準値=base_fields を正確にする)
 if (t && t.id) { try { const fresh = await api.get("/api/tournaments/" + t.id); if (fresh && !fresh.error) t = fresh; } catch (e) {} }
 const statusOpts = [["scheduled","予定"],["preparation","準備中"],["ongoing","進行中"],["completed","終了"]];
 const levelOpts = [["district","地区・市民大会"],["hokkaido","全道大会"],["national","全国大会"],["other","その他・オープン"]];
 const body = h("div", {},
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "大会名"),
 h("input", { className: "input", id: "etName", value: t.name })),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "開催日"),
 h("input", { className: "input", id: "etDate", type: "date", value: t.date || "" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ステータス"),
 h("select", { className: "input", id: "etStatus" },
 ...statusOpts.map(([v, l]) =>
 h("option", { value: v, selected: t.status === v ? "" : null }, l))),
 ),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "大会レベル"),
 h("select", { className: "input", id: "etLevel" },
 ...levelOpts.map(([v, l]) =>
 h("option", { value: v, selected: (t.level || "district") === v ? "" : null }, l))),
 h("div", { className: "text-xs text-sub em-hide", style: { marginTop: "3px" } },
 "全道/全国は選手DBの戦績に反映されません（独立運用・大会内では通常どおり進行）")),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "会場"),
 h("input", { className: "input", id: "etVenue", value: t.venue || "" })),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "概要"),
 h("textarea", { id: "etDesc", rows: 2 }, t.description || "")),
 h("label", { className: "check-row em-hide", style: { marginTop: "12px" } },
 h("input", { id: "etPublicView", type: "checkbox", checked: Number(t.public_view_enabled) === 1 ? "" : null }),
 h("span", {}, "この大会の進行・組合せを公開する")),
 h("div", { className: "text-xs text-sub em-hide", style: { marginTop: "4px" } },
 "公開しない限り、閲覧URLを直接開いても名簿・試合・組合せは表示されません。"),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 const r = await api.put("/api/tournaments/" + t.id, {
 // 楽観ロック(内容ベース): 編集開始時の各値。他端末が先に変更していれば409(機械更新は無視)
 base_fields: { name: t.name || "", date: t.date || "", venue: t.venue || "", status: t.status || "", level: t.level || "", description: t.description || "" },
 name: document.getElementById("etName").value.trim(),
 date: document.getElementById("etDate").value,
 venue: document.getElementById("etVenue").value.trim(),
 status: document.getElementById("etStatus").value,
 level: document.getElementById("etLevel").value,
 description: document.getElementById("etDesc").value.trim(),
 public_view_enabled: document.getElementById("etPublicView").checked,
 });
 if (r && r.error) return toast(r.error, "err");
 toast("更新しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 await A.reload();
 A.openTournament(t.id);
 } }, "保存");
 openModal("大会編集", body, foot);
 },

 // ─── 試合入力フォーム ────────────────────────────

 // ─── 選手ピッカー（autocomplete） ─────────────────
 playerPicker(id) {
 const wrap = h("div", { className: "autoc-wrap" });
 const input = h("input", {
 className: "input", id: id, placeholder: "選手名を入力…",
 autocomplete: "off",
 });
 const list = h("div", { className: "autoc-list hidden", id: id + "List" });
 // 隠しフィールド
 const hiddenId = h("input", { type: "hidden", id: id + "Id" });
 const hiddenTeam = h("input", { type: "hidden", id: id + "Team" });

 const updateList = async () => {
 const q = input.value.trim().toLowerCase();
 clear(list);
 if (!q) { list.classList.add("hidden"); return; }
 const loaded = await A.loadList("players");
 if (!input.isConnected || input !== document.activeElement || q !== input.value.trim().toLowerCase()) return;
 if (!loaded) {
   list.replaceChildren(h("div", { className: "autoc-item" }, "選手を読み込めませんでした"));
   list.classList.remove("hidden");
   return;
 }
 clear(list);
 const matches = A.state.players.filter(p =>
 (p.name || "").toLowerCase().includes(q) ||
 (p.furigana || "").includes(q) ||
 (p.team || "").toLowerCase().includes(q)
 ).slice(0, 8);
 matches.forEach(p => {
 list.appendChild(h("div", {
 className: "autoc-item",
 onClick: () => {
 input.value = p.name;
 hiddenId.value = p.id;
 hiddenTeam.value = p.team || "";
 list.classList.add("hidden");
 }
 },
 h("div", { className: "autoc-item-name" }, p.name),
 h("div", { className: "autoc-item-team" },
 `${p.team || "未登録"}　${p.gender === "female" ? "女子" : "男子"}`)
 ));
 });
 // 新規追加オプション
 if (!matches.some(p => p.name === input.value.trim())) {
 list.appendChild(h("div", {
 className: "autoc-item",
 onClick: async () => {
 const newP = await api.post("/api/players", {
 name: input.value.trim(), gender: "male", category: "general",
 });
 if (newP && newP.id) {
 input.value = newP.name;
 hiddenId.value = newP.id;
 hiddenTeam.value = "";
 A.state.players.push(newP);
 toast("選手を新規作成しました", "ok");
 }
 list.classList.add("hidden");
 }
 },
 h("div", { className: "autoc-item-new" }, `+「${input.value.trim()}」を新規登録`),
 ));
 }
 list.classList.remove("hidden");
 };
 input.addEventListener("input", () => { hiddenId.value = ""; updateList(); });
 input.addEventListener("focus", updateList);
 input.addEventListener("blur", () => setTimeout(() => list.classList.add("hidden"), 200));

 wrap.append(input, list, hiddenId, hiddenTeam);
 return wrap;
 },

 async saveMatch(tournamentId) {
 const winnerId = document.getElementById("mWinnerId").value;
 const winnerName = document.getElementById("mWinner").value.trim();
 const loserId = document.getElementById("mLoserId").value;
 const loserName = document.getElementById("mLoser").value.trim();
 const winnerTeam = document.getElementById("mWinnerTeam").value;
 const loserTeam = document.getElementById("mLoserTeam").value;
 if (!winnerName || !loserName) return toast("勝者/敗者は必須です", "err");

 const sets = [];
 for (let i = 1; i <= 7; i++) {
 const w = document.getElementById(`set${i}W`).value;
 const l = document.getElementById(`set${i}L`).value;
 if (w !== "" && l !== "") sets.push([parseInt(w), parseInt(l)]);
 }

 const data = {
 event: document.getElementById("mEvent").value,
 round: document.getElementById("mRound").value,
 winner_id: winnerId || null,
 loser_id: loserId || null,
 winner_name: winnerName,
 winner_team: winnerTeam,
 loser_name: loserName,
 loser_team: loserTeam,
 sets,
 played_at: new Date().toISOString(),
 };

 const r = await api.post(`/api/tournaments/${tournamentId}/matches`, data);
 if (r.error) return toast(r.error, "err");
 toast("試合を保存しました", "ok");
 A.clearMatchForm();
 await A.reload();
 A.openTournament(tournamentId);
 },

 clearMatchForm() {
 ["mWinner", "mLoser"].forEach(id => {
 document.getElementById(id).value = "";
 document.getElementById(id + "Id").value = "";
 document.getElementById(id + "Team").value = "";
 });
 for (let i = 1; i <= 7; i++) {
 document.getElementById(`set${i}W`).value = "";
 document.getElementById(`set${i}L`).value = "";
 }
 },

 // ─── 試合行（既存試合） ────────────────────────
 // 大会詳細で登録済みの対戦を読む行。訂正は試合の種別に応じた別の入力画面に渡す。
 renderMatchRow(m) {
 const setsStr = (m.sets || []).map(s => Array.isArray(s) ? `${s[0]}-${s[1]}` : "-").join(" / ");
 return h("div", { className: "match-list-item" },
 h("div", {},
 h("div", { className: "flex gap-2", style: { alignItems: "center" } },
 h("span", { className: "font-bold", style: { color: "var(--warn)" } },
 `${m.winner_name} ${m.winner_team ? "(" + m.winner_team + ")" : ""}`),
 h("span", { className: "font-bold" }, TT.fmtScore(m.winner_sets, m.loser_sets)),
 h("span", { className: "text-sub" },
 `${m.loser_name} ${m.loser_team ? "(" + m.loser_team + ")" : ""}`),
 ),
 setsStr ? h("div", { className: "text-xs text-sub mt-1",
 style: { fontFamily: "monospace" } }, setsStr) : null,
 ),
 h("div", { className: "row-actions" },
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openEditMatch(m) }, "編集"),
 A.session?.owner ? h("button", { className: "btn btn-sm btn-danger", onClick: () => A.deleteMatch(m.id) }, "削除") : null,
 ),
 );
 },

 // ── 試合手動編集モーダル (任意フィールドを書き換え) ──
 async openEditMatch(m) {
 // 団体戦(tie)は汎用編集で勝者を変えると内訳(tie_results)が更新されず、順位表/星取表と恒久矛盾する。
 // ゲーム得点も保持する専用の結果修正フローへ誘導(swapWinner/openCorrectResult と統一)。
 const teamEv = (typeof O !== "undefined" && (O._teamEventCfg(m) || (m && m.league_block ? { name: m.event, type: "team", tie_format: "" } : null)));
 if (teamEv) return O.openTeamResultInput(m, teamEv, { correct: true });
 const allPlayers = await api.get("/api/players?sort=furigana");

 function autocompletePicker(idPrefix, currentId, currentName, currentTeam) {
 const input = h("input", { className: "input", id: idPrefix + "Name",
 placeholder: "選手名を入力…", autocomplete: "off",
 value: currentName || "" });
 const hiddenId = h("input", { type: "hidden", id: idPrefix + "Id", value: currentId || "" });
 const hiddenTeam = h("input", { type: "hidden", id: idPrefix + "Team", value: currentTeam || "" });
 const list = h("div", { className: "autoc-list hidden",
 style: { position: "absolute", left: 0, right: 0, top: "100%",
 maxHeight: "200px", overflowY: "auto", zIndex: 10 } });
 const wrap = h("div", { style: { position: "relative" } }, input, list, hiddenId, hiddenTeam);
 input.addEventListener("input", () => {
 const q = input.value.trim().toLowerCase();
 list.innerHTML = "";
 hiddenId.value = "";
 if (!q) { list.classList.add("hidden"); return; }
 const hits = allPlayers.filter(p =>
 p.name.toLowerCase().includes(q) || (p.furigana || "").includes(q)
 ).slice(0, 8);
 hits.forEach(p => {
 list.appendChild(h("div", { className: "autoc-item",
 onClick: () => {
 input.value = p.name;
 hiddenId.value = p.id;
 hiddenTeam.value = p.team || "";
 list.classList.add("hidden");
 }
 },
 h("div", { className: "autoc-item-name" }, p.name),
 h("div", { className: "autoc-item-team" }, TT.playerTeamLabel(p) || "未登録")));
 });
 // 「BYE」を選択肢に
 list.appendChild(h("div", { className: "autoc-item",
 onClick: () => {
 input.value = "BYE";
 hiddenId.value = "";
 hiddenTeam.value = "";
 list.classList.add("hidden");
 }}, "BYE (不戦)"));
 list.classList.remove("hidden");
 });
 input.addEventListener("blur", () => setTimeout(() => list.classList.add("hidden"), 200));
 return wrap;
 }

 const isCompleted = m.status === "completed";

 const body = h("div", {},
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "種目"),
 h("input", { className: "input", id: "emEvent", value: m.event || "" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ラウンド"),
 h("input", { className: "input", id: "emRound", value: m.round || "" })),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "試合番号"),
 h("input", { className: "input", id: "emMatchNo", type: "number",
 value: m.match_no || 0 })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ステータス"),
 h("select", { className: "input", id: "emStatus" },
 h("option", { value: "waiting", selected: m.status === "waiting" ? "" : null }, "待機"),
 h("option", { value: "pending", selected: m.status === "pending" ? "" : null }, "呼出可能"),
 h("option", { value: "on_table", selected: m.status === "on_table" ? "" : null }, "進行中"),
 h("option", { value: "completed", selected: m.status === "completed" ? "" : null }, "終了"),
 )),
 ),
 // ダブルス判定: 種目名に「ダブルス」or 「団体」、もしくは player1_name に " / " 含む
 (function() {
   const isDoubles = /ダブルス|団体|ダブル|ペア/.test(m.event || "")
     || (m.player1_name || "").includes(" / ")
     || (m.player2_name || "").includes(" / ");
   // 既存 player1_name を 2 名に分解 (ダブルス用)
   const splitPair = (s) => {
     if (!s) return ["", ""];
     const parts = s.split(/\s*\/\s*/);
     return [parts[0] || "", parts[1] || ""];
   };
   const [p1a, p1b] = splitPair(m.player1_name);
   const [p2a, p2b] = splitPair(m.player2_name);
   return h("div", {},
     h("div", { className: "flex gap-2 mb-2", style: { alignItems: "center" } },
       h("label", { className: "field-label", style: { margin: 0 } }, "ダブルス入力"),
       h("input", { type: "checkbox", id: "emIsDoubles",
         checked: isDoubles ? "" : null,
         onChange: () => {
           document.querySelectorAll(".dbl-only").forEach(el => {
             el.style.display = document.getElementById("emIsDoubles").checked ? "" : "none";
           });
         } })),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "選手1 (player1)"),
       autocompletePicker("emP1", m.player1_id, p1a, m.player1_team),
     ),
     h("div", { className: "field dbl-only",
       style: { display: isDoubles ? "" : "none" } },
       h("label", { className: "field-label" }, "選手1 - パートナー (player1b)"),
       h("input", { className: "input", id: "emP1Partner",
         placeholder: "パートナー氏名 (ダブルス時)",
         value: p1b })),
     h("div", { className: "field" },
       h("label", { className: "field-label" }, "選手2 (player2)"),
       autocompletePicker("emP2", m.player2_id, p2a, m.player2_team),
     ),
     h("div", { className: "field dbl-only",
       style: { display: isDoubles ? "" : "none" } },
       h("label", { className: "field-label" }, "選手2 - パートナー (player2b)"),
       h("input", { className: "input", id: "emP2Partner",
         placeholder: "パートナー氏名 (ダブルス時)",
         value: p2b })),
   );
 })(),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "コート番号 (0=未割当)"),
 h("input", { className: "input", id: "emTableNo", type: "number",
 min: 0, value: m.table_no || 0 })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "審判 (任意の選手)"),
 autocompletePicker("emRef", m.referee_id, m.referee_name, ""),
 ),
 ),
 // 結果セクション (completed 用)
 h("details", { open: isCompleted ? "" : null, style: { marginTop: "8px" } },
 h("summary", { style: { cursor: "pointer", fontWeight: 600 } }, "結果（任意で書き換え）"),
 h("div", { className: "field mt-2" },
 h("label", { className: "field-label" }, "勝者"),
 h("select", { className: "input", id: "emWinner" },
 h("option", { value: "" }, "（未確定）"),
 h("option", { value: "1",
 selected: m.winner_id && m.winner_id === m.player1_id ? "" : null },
 "選手1"),
 h("option", { value: "2",
 selected: m.winner_id && m.winner_id === m.player2_id ? "" : null },
 "選手2"),
 )),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "セットスコア (左=選手1 / 右=選手2)"),
 h("div", { className: "result-input-grid" },
 ...[1,2,3,4,5,6,7].flatMap(i => {
 const s = (m.sets || [])[i-1];
 return [
 h("span", { className: "text-xs text-sub" }, `S${i}`),
 h("input", { type: "number", id: `emS${i}P1`,
 value: s && s[0] !== undefined ? s[0] : "" }),
 h("span", {}, "-"),
 h("input", { type: "number", id: `emS${i}P2`,
 value: s && s[1] !== undefined ? s[1] : "" }),
 ];
 })
 )),
 ),
 h("div", { className: "field mt-2" },
 h("label", { className: "field-label" }, "備考"),
 h("input", { className: "input", id: "emNote", value: m.note || "" })),
 );
 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn btn-danger",
 onClick: async () => {
 if (!confirm("この試合を削除しますか？")) return;
 await api.del("/api/matches/" + m.id);
 toast("削除しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 if (A.state.currentTournament) A.openTournament(A.state.currentTournament.id);
 if (typeof O !== "undefined" && O.tournamentId) O.reload();
 } }, "削除"),
 h("button", { className: "btn", onClick: async () => {
 const sets = [];
 for (let i = 1; i <= 7; i++) {
 const v1 = document.getElementById(`emS${i}P1`).value;
 const v2 = document.getElementById(`emS${i}P2`).value;
 if (v1 !== "" && v2 !== "") sets.push([parseInt(v1), parseInt(v2)]);
 }
 const winnerSlotStr = document.getElementById("emWinner").value;
 // ダブルス時はパートナー名を結合
 const isDoublesNow = (document.getElementById("emIsDoubles") || {}).checked;
 const p1a = document.getElementById("emP1Name").value.trim();
 const p1b = isDoublesNow ? ((document.getElementById("emP1Partner") || {}).value || "").trim() : "";
 const p2a = document.getElementById("emP2Name").value.trim();
 const p2b = isDoublesNow ? ((document.getElementById("emP2Partner") || {}).value || "").trim() : "";
 const data = {
 event: document.getElementById("emEvent").value.trim(),
 round: document.getElementById("emRound").value.trim(),
 match_no: parseInt(document.getElementById("emMatchNo").value) || 0,
 status: document.getElementById("emStatus").value,
 player1_id: document.getElementById("emP1Id").value || null,
 player1_name: p1b ? (p1a + " / " + p1b) : p1a,
 player1_team: document.getElementById("emP1Team").value,
 player2_id: document.getElementById("emP2Id").value || null,
 player2_name: p2b ? (p2a + " / " + p2b) : p2a,
 player2_team: document.getElementById("emP2Team").value,
 table_no: parseInt(document.getElementById("emTableNo").value) || 0,
 referee_id: document.getElementById("emRefId").value || null,
 note: document.getElementById("emNote").value.trim(),
 sets,
 winner_slot: winnerSlotStr ? parseInt(winnerSlotStr) : undefined,
 };
 const r = await api.put(`/api/matches/${m.id}/edit`, data);
 if (r.error) return toast(r.error, "err");
 toast("試合を更新しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 if (A.state.currentTournament) A.openTournament(A.state.currentTournament.id);
 if (typeof O !== "undefined" && O.tournamentId) O.reload();
 } }, "保存"),
 );
 const history = window.KTTARecordHistory?.create("match", m.id);
 if (history) body.prepend(history);
 openModal("試合を編集", body, foot);
 },

 async deleteMatch(id) {
 if (!confirm("この試合を削除しますか？")) return;
 await api.del("/api/matches/" + id);
 toast("削除しました", "ok");
 if (A.state.currentTournament) A.openTournament(A.state.currentTournament.id);
 },

 // ── 大会別 進行管理を開く (グローバルタブ不使用) ──

 // (廃止) シード自動配置でトーナメント生成は機能廃止

 // ── 選手DBサジェスト (手動試合追加で選手を選びやすく) #274 ──
 async _loadPlayerSuggest() {
 if (A._playerSuggestCache) return A._playerSuggestCache;
 try { A._playerSuggestCache = await api.get("/api/players?sort=furigana") || []; }
 catch { A._playerSuggestCache = []; }
 return A._playerSuggestCache;
 },
 // name入力に選手DBの候補ドロップダウンを付与。候補選択で氏名+所属を補完。
 // DBに無い名前はそのまま入力可 (保存時にサーバ側でDB自動追加)。
 attachPlayerSuggest(nameEl, teamEl) {
 if (!nameEl || nameEl._suggestOn) return;
 nameEl._suggestOn = true;
 nameEl.setAttribute("autocomplete", "off");
 let box = null;
 const close = () => { if (box) { box.remove(); box = null; } };
 const pick = (p) => { nameEl.value = p.name; if (teamEl && p.team) teamEl.value = p.team; close(); };
 const render = (list) => {
 close();
 if (!list.length) return;
 box = document.createElement("div");
 Object.assign(box.style, { position: "fixed", background: "#fff", border: "1px solid #cbd5e1",
 borderRadius: "8px", boxShadow: "0 6px 20px rgba(0,0,0,.16)", maxHeight: "240px", overflowY: "auto",
 zIndex: "100000", fontSize: "13px", minWidth: "200px" });
 const r = nameEl.getBoundingClientRect();
 box.style.left = r.left + "px"; box.style.top = (r.bottom + 2) + "px"; box.style.width = r.width + "px";
 list.forEach(p => {
 const it = document.createElement("div");
 Object.assign(it.style, { padding: "7px 11px", cursor: "pointer", display: "flex",
 justifyContent: "space-between", gap: "10px", borderBottom: "1px solid #f1f5f9" });
 const nm = document.createElement("span"); nm.textContent = p.name; nm.style.fontWeight = "700";
 const tm = document.createElement("span"); tm.textContent = TT.playerTeamLabel(p); tm.style.color = "#64748b"; tm.style.fontSize = "11px";
 it.appendChild(nm); it.appendChild(tm);
 it.addEventListener("mouseenter", () => { it.style.background = "#ecfeff"; });
 it.addEventListener("mouseleave", () => { it.style.background = "#fff"; });
 it.addEventListener("mousedown", (e) => { e.preventDefault(); pick(p); });
 box.appendChild(it);
 });
 document.body.appendChild(box);
 };
 const onInput = () => {
 const q = (nameEl.value || "").trim().toLowerCase();
 if (!q) return close();
 const all = A._playerSuggestCache || [];
 const list = all.filter(p => (p.name || "").toLowerCase().includes(q) || (p.furigana || "").includes(q)).slice(0, 8);
 render(list);
 };
 nameEl.addEventListener("input", onInput);
 nameEl.addEventListener("focus", onInput);
 nameEl.addEventListener("blur", () => setTimeout(close, 150));
 A._loadPlayerSuggest();
 },

 // ── 手動で試合を作成 (表示されていない対戦の追加) ──
 openManualMatchCreate(t) {
 const existingEvents = [...new Set((t.matches || []).map(m => m.event).filter(Boolean))];
 const existingRounds = [...new Set((t.matches || []).map(m => m.round).filter(Boolean))];

 const body = h("div", {},
 h("div", { className: "text-sm mb-3",
 style: { padding: "10px 14px", background: "var(--ink-100)",
 borderLeft: "3px solid var(--ink-900)", borderRadius: "0 4px 4px 0" } },
 "通常のトーナメント外で発生する試合 (リーグ追試・特別対戦など) を手動で追加します。"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "種目"),
 h("input", { className: "input", id: "mmEvent", list: "mmEventList",
 placeholder: "例: 一般男子シングルス" }),
 h("datalist", { id: "mmEventList" },
 ...existingEvents.map(e => h("option", { value: e })))),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ラウンド"),
 h("input", { className: "input", id: "mmRound", list: "mmRoundList",
 placeholder: "例: 決勝 / 1回戦", value: "追加対戦" }),
 h("datalist", { id: "mmRoundList" },
 ...existingRounds.map(r => h("option", { value: r })))),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ステータス"),
 h("select", { className: "input", id: "mmStatus" },
 h("option", { value: "pending", selected: "" }, "呼出可能"),
 h("option", { value: "waiting" }, "待機"),
 h("option", { value: "on_table" }, "進行中"),
 )),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "コート番号 (0=未割当)"),
 h("input", { className: "input", id: "mmTableNo", type: "number",
 min: 0, value: 0 })),
 ),
 h("div", { className: "flex gap-2", style: { alignItems: "center", marginBottom: "8px" } },
 h("input", { type: "checkbox", id: "mmIsDoubles" }),
 h("label", { for: "mmIsDoubles", style: { fontSize: "13px", fontWeight: 600 } },
 "ダブルス/団体戦"),
 ),
 // 選手1
 h("div", { className: "card", style: { padding: "10px", margin: "8px 0",
   background: "var(--bg)", border: "1px solid var(--border)" } },
 h("div", { className: "text-sm font-bold mb-2" }, "選手1"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "選手1 氏名"),
 h("input", { className: "input", id: "mmP1Name", placeholder: "選手名" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "選手1 所属"),
 h("input", { className: "input", id: "mmP1Team" })),
 ),
 h("div", { className: "two-col", id: "mmP1PairBlock",
   style: { display: "none" } },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "パートナー 氏名"),
 h("input", { className: "input", id: "mmP1Partner",
 placeholder: "ダブルス時のパートナー" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "パートナー 所属"),
 h("input", { className: "input", id: "mmP1PartnerTeam",
 placeholder: "未入力なら選手1と同じ" })),
 ),
 ),
 // 選手2
 h("div", { className: "card", style: { padding: "10px", margin: "8px 0",
   background: "var(--bg)", border: "1px solid var(--border)" } },
 h("div", { className: "text-sm font-bold mb-2" }, "選手2"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "選手2 氏名"),
 h("input", { className: "input", id: "mmP2Name", placeholder: "選手名" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "選手2 所属"),
 h("input", { className: "input", id: "mmP2Team" })),
 ),
 h("div", { className: "two-col", id: "mmP2PairBlock",
   style: { display: "none" } },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "パートナー 氏名"),
 h("input", { className: "input", id: "mmP2Partner",
 placeholder: "ダブルス時のパートナー" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "パートナー 所属"),
 h("input", { className: "input", id: "mmP2PartnerTeam",
 placeholder: "未入力なら選手2と同じ" })),
 ),
 ),
 );

 // ダブルス チェックで パートナー行を表示/非表示
 setTimeout(() => {
   const dblCb = document.getElementById("mmIsDoubles");
   const upd = () => {
     const on = dblCb && dblCb.checked;
     ["mmP1PairBlock", "mmP2PairBlock"].forEach(id => {
       const el = document.getElementById(id);
       if (el) el.style.display = on ? "" : "none";
     });
   };
   if (dblCb) { dblCb.addEventListener("change", upd); upd(); }
   // 選手DBサジェストを4つの氏名欄に付与 (#274)
   A.attachPlayerSuggest(document.getElementById("mmP1Name"), document.getElementById("mmP1Team"));
   A.attachPlayerSuggest(document.getElementById("mmP2Name"), document.getElementById("mmP2Team"));
   A.attachPlayerSuggest(document.getElementById("mmP1Partner"), document.getElementById("mmP1PartnerTeam"));
   A.attachPlayerSuggest(document.getElementById("mmP2Partner"), document.getElementById("mmP2PartnerTeam"));
 }, 0);

 const foot = h("button", { className: "btn", onClick: async () => {
 const isDouble = document.getElementById("mmIsDoubles").checked;
 const p1a = document.getElementById("mmP1Name").value.trim();
 const p1b = isDouble ? document.getElementById("mmP1Partner").value.trim() : "";
 const p2a = document.getElementById("mmP2Name").value.trim();
 const p2b = isDouble ? document.getElementById("mmP2Partner").value.trim() : "";
 if (!p1a || !p2a) return toast("選手1・選手2 の氏名を入力してください", "err");
 // 所属表記: ダブルスでパートナーが異所属なら "選手所属 / パートナー所属"
 const t1Main = document.getElementById("mmP1Team").value.trim();
 const t1Pair = isDouble
   ? (document.getElementById("mmP1PartnerTeam").value.trim() || t1Main) : "";
 const t2Main = document.getElementById("mmP2Team").value.trim();
 const t2Pair = isDouble
   ? (document.getElementById("mmP2PartnerTeam").value.trim() || t2Main) : "";
 const teamCombo = (a, b) => (b && b !== a) ? (a + " / " + b) : a;
 const data = {
 event: document.getElementById("mmEvent").value.trim() || "(手動追加)",
 round: document.getElementById("mmRound").value.trim() || "追加対戦",
 status: document.getElementById("mmStatus").value,
 table_no: parseInt(document.getElementById("mmTableNo").value) || 0,
 player1_name: p1b ? (p1a + " / " + p1b) : p1a,
 player1_team: isDouble ? teamCombo(t1Main, t1Pair) : t1Main,
 player2_name: p2b ? (p2a + " / " + p2b) : p2a,
 player2_team: isDouble ? teamCombo(t2Main, t2Pair) : t2Main,
 sets: [],
 add_to_db: true,   // DBに無い選手は自動追加 (#274)
 };
 const r = await api.post(`/api/tournaments/${t.id}/matches`, data);
 if (r.error) return toast(r.error, "err");
 A._playerSuggestCache = null;   // DBが変わったのでキャッシュ破棄
 const addedN = (r.added_players || []).length;
 toast(addedN ? `試合を追加しました（選手DBに ${addedN}名 を新規登録）` : "試合を追加しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 await A.openTournament(t.id);
 } }, "追加");
 openModal("試合を手動追加", body, foot);
 },

 // ─── 監督・顧問アカウント + 申請審査 (#285) ──────────
 _updateCoachBadge(n) {
 // 監督タブは「設定・連携▾」に格納されたので、申請ありをsummaryの赤ドットにもバブルアップ
 document.getElementById("navMoreDot")?.style.setProperty("display", n > 0 ? "inline-block" : "none");
 const b = document.getElementById("coachReqBadge");
 if (!b) return;
 if (n > 0) { b.textContent = n; b.style.cssText = "display:inline-block;background:#dc2626;color:#fff;border-radius:999px;font-size:10px;font-weight:800;padding:1px 7px;margin-left:4px;"; }
 else b.style.display = "none";
 },
 async renderCoaches() {
 const panel = document.getElementById("coachesPanel");
 if (!panel) return;
 panel.innerHTML = "";
 let coaches = [], reqData = { requests: [], pending: 0 };
 try { coaches = (await api.get("/api/admin/coaches")).coaches || []; } catch (e) {}
 try { reqData = await api.get("/api/admin/player-requests?status=pending"); } catch (e) {}
 A._updateCoachBadge(reqData.pending || 0);
 // 申請審査 (本部が最優先で確認)
 const reqCard = h("div", { className: "card", style: { borderLeft: "4px solid #d97706" } });
 reqCard.appendChild(h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "選手DB 修正・削除 申請の審査"),
 h("div", { className: "flex gap-2" },
 h("select", { className: "input input-sm", id: "reqStatusSel", style: { width: "130px" }, onChange: () => A._loadRequests() },
 h("option", { value: "pending" }, "承認待ち"),
 h("option", { value: "approved" }, "承認済み"),
 h("option", { value: "rejected" }, "却下"),
 h("option", { value: "all" }, "すべて")),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A._loadRequests() }, "更新"))));
 const reqBody = h("div", { id: "reqBody" });
 reqCard.appendChild(reqBody);
 panel.appendChild(reqCard);
 A._renderRequestList(reqBody, reqData.requests || []);
 // 本部→監督 お知らせ配信 (#290)
 const annCard = h("div", { className: "card", style: { borderLeft: "4px solid #2563eb" } });
 annCard.appendChild(h("div", { className: "card-head" },
 h("div", {}, h("div", { className: "card-title" }, "監督へのお知らせ配信"),
 h("div", { className: "card-title-sub" }, "「◯番コートに集合」「昼食は12時」等を全監督アプリに表示します"))));
 const annInput = h("textarea", { className: "input", rows: 2, placeholder: "お知らせ本文 (例: 開会式を9時30分から第1コートで行います)" });
 const annPush = h("input", { type: "checkbox" });
 annCard.appendChild(h("div", { className: "field", style: { marginBottom: "8px" } }, annInput));
 annCard.appendChild(h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", marginBottom: "10px" } },
 h("label", { className: "flex gap-1", style: { alignItems: "center", fontSize: "13px", cursor: "pointer" } }, annPush, "プッシュ通知も送る（登録済みの監督端末へ）"),
 h("button", { className: "btn", onClick: async () => {
 const body = annInput.value.trim(); if (!body) return toast("本文を入力してください", "err");
 const r = await api.post("/api/admin/coach-announcements", { body, push: annPush.checked });
 if (r && r.error) return toast(r.error, "err");
 toast("お知らせを配信しました" + (r.pushed ? `（プッシュ ${r.pushed}件）` : ""), "ok");
 annInput.value = ""; annPush.checked = false; A._loadAnnouncements();
 } }, "配信")));
 annCard.appendChild(h("div", { id: "annList" }));
 panel.appendChild(annCard);
 A._loadAnnouncements();
 // アカウント発行
 const accCard = h("div", { className: "card" });
 accCard.appendChild(h("div", { className: "card-head" },
 h("div", {}, h("div", { className: "card-title" }, "監督・顧問アカウント発行"),
 h("div", { className: "card-title-sub" }, "コードを各監督に伝えると、閲覧ページの「監督・顧問ログイン」から利用できます"))));
 const nameI = h("input", { className: "input", placeholder: "監督・顧問名 (例: 山本 太郎)" });
 const teamI = h("input", { className: "input", placeholder: "所属チーム (例: ◯◯中学校)" });
 const capI = h("input", { className: "input", type: "number", min: 1, max: 50, value: 50, style: { width: "90px" } });
 accCard.appendChild(h("div", { className: "flex gap-2 mb-3", style: { flexWrap: "wrap", alignItems: "flex-end" } },
 h("div", { className: "field", style: { flex: "1", minWidth: "160px", marginBottom: 0 } },
 h("label", { className: "field-label" }, "監督・顧問名"), nameI),
 h("div", { className: "field", style: { flex: "1", minWidth: "160px", marginBottom: 0 } },
 h("label", { className: "field-label" }, "所属チーム"), teamI),
 h("div", { className: "field", style: { marginBottom: 0 } },
 h("label", { className: "field-label" }, "マイ選手 上限(最大50)"), capI),
 h("button", { className: "btn", onClick: async () => {
 const name = nameI.value.trim(); if (!name) return toast("名前を入力してください", "err");
 const r = await api.post("/api/admin/coaches", { name, team: teamI.value.trim(), player_cap: parseInt(capI.value) || 50 });
 if (r && r.error) return toast(r.error, "err");
 A._showCoachCode(r);
 nameI.value = ""; teamI.value = ""; A.renderCoaches();
 } }, "+ 発行")));
 accCard.appendChild(h("div", { className: "text-sm", style: { fontWeight: 700, margin: "12px 0 6px", paddingTop: "10px", borderTop: "1px solid var(--border)", color: "#334155" } },
 "発行済みアカウント（" + coaches.length + "件）"));
 const accList = h("div", {});
 if (!coaches.length) accList.appendChild(h("div", { className: "empty-state", style: { padding: "16px" } }, "発行済みのアカウントはありません。"));
 coaches.forEach(c => accList.appendChild(A._coachRow(c)));
 accCard.appendChild(accList);
 panel.appendChild(accCard);
 },
 async _loadRequests() {
 const sel = document.getElementById("reqStatusSel");
 const body = document.getElementById("reqBody");
 if (!body) return;
 const st = sel ? sel.value : "pending";
 let d = { requests: [], pending: 0 };
 try { d = await api.get("/api/admin/player-requests?status=" + st); } catch (e) {}
 A._updateCoachBadge(d.pending || 0);
 A._renderRequestList(body, d.requests || []);
 },
 // 本部お知らせの一覧描画 (#290)
 async _loadAnnouncements() {
 const el = document.getElementById("annList"); if (!el) return;
 let list = [];
 try { list = (await api.get("/api/admin/coach-announcements")).announcements || []; } catch (e) {}
 el.innerHTML = "";
 if (!list.length) { el.appendChild(h("div", { className: "empty-state", style: { padding: "12px" } }, "まだお知らせはありません。")); return; }
 list.forEach(a => el.appendChild(h("div", { className: "card", style: { padding: "8px 10px", marginBottom: "6px", background: "#f8fafc" } },
 h("div", { className: "flex", style: { justifyContent: "space-between", gap: "8px", alignItems: "baseline" } },
 h("div", { style: { whiteSpace: "pre-wrap", fontSize: "13px", flex: "1" } }, a.body),
 h("div", { className: "flex gap-2", style: { alignItems: "center", flexShrink: 0 } },
 a.pushed ? h("span", { className: "text-xs", style: { color: "#2563eb", fontWeight: 700 } }, "プッシュ済") : null,
 h("button", { className: "btn btn-sm btn-ghost", style: { color: "#b91c1c" }, onClick: async () => {
 if (!confirm("このお知らせを削除しますか?")) return;
 await api.del("/api/admin/coach-announcements/" + a.id); A._loadAnnouncements();
 } }, "削除"))),
 h("div", { className: "text-xs text-sub", style: { marginTop: "3px" } }, a.created_at || ""))));
 },
 _renderRequestList(body, requests) {
 body.innerHTML = "";
 if (!requests.length) { body.appendChild(h("div", { className: "empty-state", style: { padding: "14px" } }, "申請はありません。")); return; }
 const labelMap = { name: "氏名", furigana: "ふりがな", team: "所属", branch: "支部", gender: "性別", category: "区分", note: "メモ" };
 requests.forEach(r => {
 const isEdit = r.type === "edit";
 const pj = r.payload || {};
 const changes = Object.keys(pj).filter(k => labelMap[k] && pj[k] !== "" && pj[k] != null)
 .map(k => labelMap[k] + "→「" + pj[k] + "」").join(" / ");
 const row = h("div", { className: "card", style: { padding: "10px 12px", marginBottom: "8px",
 background: r.status === "pending" ? "#fffbeb" : "#f8fafc" } },
 h("div", { className: "flex", style: { justifyContent: "space-between", gap: "8px", flexWrap: "wrap", alignItems: "baseline" } },
 h("div", {},
 h("span", { style: { fontWeight: 800, color: r.type === "delete" ? "#b91c1c" : "#78350f" } }, r.type === "delete" ? "削除申請" : "修正申請"),
 h("span", { style: { marginLeft: "8px", fontWeight: 700 } }, r.player_name || "(不明)"),
 r.player_team ? h("span", { className: "text-xs text-sub" }, " " + r.player_team) : null),
 h("span", { className: "text-xs text-sub" }, "申請: " + (r.coach_name || "") + " ・ " + (r.created_at || ""))),
 isEdit ? h("div", { className: "text-sm", style: { margin: "5px 0", color: "#334155" } }, "修正案: " + (changes || "(内容なし)")) : null,
 r.reason ? h("div", { className: "text-xs text-sub", style: { marginBottom: "5px" } }, "理由: " + r.reason) : null);
 if (r.status === "pending") {
 row.appendChild(h("div", { className: "flex gap-2" },
 h("button", { className: "btn btn-sm", style: { background: "#15803d", color: "#fff", borderColor: "#15803d" },
 onClick: () => A._resolveReq(r.id, "approve", r) }, isEdit ? "承認して反映" : "承認して削除"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A._resolveReq(r.id, "reject", r) }, "却下")));
 } else {
 row.appendChild(h("div", { className: "text-xs", style: { fontWeight: 700, color: r.status === "approved" ? "#15803d" : "#64748b" } },
 r.status === "approved" ? "承認済み" : (r.status === "cancelled" ? "監督が取消" : "却下済み")));
 if (r.resolution_note) row.appendChild(h("div", { className: "text-xs", style: { marginTop: "3px", color: "#7f1d1d", whiteSpace: "pre-wrap" } }, "本部コメント: " + r.resolution_note));
 }
 body.appendChild(row);
 });
 },
 async _resolveReq(id, action, r) {
 if (action === "approve" && r.type === "delete" && !confirm("「" + (r.player_name || "") + "」を選手DBから削除します。元に戻せません。よろしいですか?")) return;
 let note = "";
 if (action === "reject") {
 const inp = prompt("却下の理由・コメントを入力してください（監督の画面に表示されます。任意・空欄でも却下できます）", "");
 if (inp === null) return;   // キャンセル
 note = inp.trim();
 }
 const res = await api.post("/api/admin/player-requests/" + id + "/resolve", { action, note });
 if (res && res.error) return toast(res.error, "err");
 toast(action === "approve" ? "承認しました" : "却下しました", "ok");
 A._loadRequests();
 },
 _showCoachCode(result) {
 if (!result?.login_code) return toast("コードを受け取れませんでした。必要なら再発行してください。", "err");
 openModal("ログインコード", h("div", {},
 h("p", {}, "この画面を閉じると再表示できません。担当者にお伝えください。"),
 h("code", { style: { fontSize: "20px", userSelect: "all" } }, result.login_code)), null, { trapFocus: true });
 },
 _coachRow(c) {
 const mainRow = h("div", { className: "flex", style: { justifyContent: "space-between", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
 h("div", {},
 h("span", { style: { fontWeight: 800, fontSize: "15px" } }, c.name),
 c.team ? h("span", { className: "text-xs", style: { marginLeft: "8px", color: "#475569", fontWeight: 600 } }, c.team) : null,
 h("span", { className: "text-xs text-sub", style: { marginLeft: "8px" } }, "マイ選手 " + (c.player_count || 0) + " / " + c.player_cap + " 人"),
 c.active ? null : h("span", { className: "badge badge-sub", style: { marginLeft: "6px" } }, "無効")),
 h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
 c.code_needs_reissue ? h("span", { className: "text-xs" }, "コードの再発行が必要です") : null,
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 if (!confirm("新しいコードを再発行します。古いコードは使えなくなります。")) return;
 const r = await api.post("/api/admin/coaches/" + c.id + "/regenerate", {});
 if (r && r.error) return toast(r.error, "err"); A._showCoachCode(r); A.renderCoaches();
 } }, "コード再発行"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 const next = prompt("新しいコードを入力してください (英小文字・数字 8〜12文字)", "");
 if (next == null) return;
 const code = next.trim().toLowerCase();
 if (!code) return;
 const r = await api.post("/api/admin/coaches/" + c.id + "/set-code", { code });
 if (r && r.error) return toast(r.error, "err"); A._showCoachCode(r); A.renderCoaches();
 } }, "コード変更"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 await api.put("/api/admin/coaches/" + c.id, { active: c.active ? 0 : 1 }); A.renderCoaches();
 } }, c.active ? "無効化" : "有効化"),
 h("button", { className: "btn btn-sm btn-ghost", style: { color: "#b91c1c" }, onClick: async () => {
 if (!confirm("このアカウントを削除します。よろしいですか?")) return;
 await api.del("/api/admin/coaches/" + c.id); A.renderCoaches();
 } }, "削除")));
 return h("div", { className: "card", style: { padding: "10px 12px", marginBottom: "8px", opacity: c.active ? 1 : 0.55 } },
 mainRow, A._coachMembersSection(c));
 },
 // 共同監督・顧問メンバー (複数で共有 / 年度引き継ぎ) #292
 _coachMembersSection(c) {
 const members = c.members || [];
 const wrap = h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px dashed #cbd5e1" } });
 wrap.appendChild(h("div", { className: "flex", style: { justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px", marginBottom: "4px" } },
 h("span", { className: "text-xs", style: { fontWeight: 700, color: "#475569" } }, "共同監督・顧問メンバー（複数で共有 / 年度引き継ぎ）"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 const name = prompt("追加する顧問・監督の名前（例: 田中 太郎）", "");
 if (name == null) return;
 const role = prompt("役割（例: 顧問 / 監督 / コーチ / 後任監督）", "顧問");
 if (role == null) return;
 const r = await api.post("/api/admin/coaches/" + c.id + "/members", { name: name.trim(), role: role.trim() || "顧問" });
 if (r && r.error) return toast(r.error, "err");
 A._showCoachCode(r); A.renderCoaches();
 } }, "+ メンバー追加")));
 if (!members.length) {
 wrap.appendChild(h("div", { className: "text-xs text-sub", style: { padding: "2px 0", lineHeight: "1.6" } },
 "追加メンバーなし（主監督コードのみ）。複数の顧問で1チームを共有する場合や、来年度の担当へ引き継ぐ場合にメンバーを追加してください。"));
 return wrap;
 }
 members.forEach(m => wrap.appendChild(A._coachMemberRow(c, m)));
 return wrap;
 },
 _coachMemberRow(c, m) {
 return h("div", { className: "flex", style: { justifyContent: "space-between", gap: "6px", flexWrap: "wrap", alignItems: "center", padding: "5px 0", borderBottom: "1px solid #f1f5f9", opacity: m.active ? 1 : 0.5 } },
 h("div", {},
 h("span", { style: { fontWeight: 700 } }, m.name || "(名称未設定)"),
 h("span", { className: "badge badge-sub", style: { marginLeft: "6px" } }, m.role || "顧問"),
 m.active ? null : h("span", { className: "text-xs", style: { marginLeft: "6px", color: "#b91c1c", fontWeight: 700 } }, "無効")),
 h("div", { className: "flex gap-1", style: { alignItems: "center", flexWrap: "wrap" } },
 m.code_needs_reissue ? h("span", { className: "text-xs" }, "コードの再発行が必要です") : null,
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 if (!confirm("このメンバーのコードを再発行します。古いコードは使えなくなります。")) return;
 const r = await api.post("/api/admin/coach-members/" + m.id + "/regenerate", {});
 if (r && r.error) return toast(r.error, "err"); A._showCoachCode(r); A.renderCoaches();
 } }, "コード再発行"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 const next = prompt("新しいコード (英小文字・数字 8〜12文字)", "");
 if (next == null) return; const code = next.trim().toLowerCase(); if (!code) return;
 const r = await api.post("/api/admin/coach-members/" + m.id + "/set-code", { code });
 if (r && r.error) return toast(r.error, "err"); A._showCoachCode(r); A.renderCoaches();
 } }, "コード変更"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: async () => {
 const r = await api.put("/api/admin/coach-members/" + m.id, { active: m.active ? 0 : 1 });
 if (r && r.error) return toast(r.error, "err"); A.renderCoaches();
 } }, m.active ? "無効化" : "有効化"),
 h("button", { className: "btn btn-sm btn-ghost", style: { color: "#b91c1c" }, onClick: async () => {
 if (!confirm("このメンバーを削除します。コードは使えなくなります。よろしいですか?")) return;
 await api.del("/api/admin/coach-members/" + m.id); A.renderCoaches();
 } }, "削除")));
 },

 // ─── 選手の重複結合 (マージ) #275 ──────────
 async openManualMerge(initial) {
   if (!(await A.ensureOwner())) return;
   const previous = document.querySelector(".modal-bg");
   if (previous && initial && !confirm("選手編集の未保存の内容は保存されません。統合する登録の選択へ進みますか？")) return;
   previous?.remove();
   const picked = [initial || null, null];
   const kind = h("select", { className: "input", id: "manualMergeKind" },
     h("option", { value: "" }, "選択してください"), h("option", { value: "surname_change" }, "改姓"),
     h("option", { value: "name_completion" }, "名字のみ・氏名の補完"), h("option", { value: "duplicate" }, "重複・表記違い"));
   const name = h("select", { className: "input", id: "manualMergeName" });
   const date = h("input", { className: "input", type: "date", id: "manualMergeDate" });
   const message = h("p", { role: "alert", className: "text-sm" });
   const info = h("div", { "aria-live": "polite" });
   const ack = h("input", { type: "checkbox", id: "manualMergeAck" });
   const save = h("button", { type: "button", className: "btn btn-danger", disabled: true }, "同一選手として統合する");
   let plan = null, data = null, busy = false, revision = 0;
   const invalidate = () => { revision++; plan = null; data = null; ack.checked = false; save.disabled = true; info.replaceChildren(); message.textContent = ""; };
   const describe = p => `${p.name} ／ ${TT.playerTeamLabel(p) || "所属なし"} ／ 選手番号 ${p.player_no || "未付与"}`;
   const updateNames = () => {
     invalidate();
     const value = name.value;
     name.replaceChildren(h("option", { value: "" }, "現在の氏名として採用する登録を選択"),
       ...picked.filter(Boolean).map(p => h("option", { value: p.id }, describe(p))));
     if (picked.some(p => p && p.id === value)) name.value = value;
   };
   const picker = i => {
     let version = 0, timer;
     const search = h("input", { className: "input", type: "search", id: "manualMergeSearch" + i,
       placeholder: "氏名・旧姓・ふりがな・選手番号", autocomplete: "off" });
     const choices = h("select", { className: "input", id: "manualMergeSelect" + i,
       "aria-label": `登録${i + 1}の候補`, style: { marginTop: "8px" } });
     const status = h("p", { className: "text-sm text-sub", role: "status" });
     let rows = picked[i] ? [picked[i]] : [];
     const render = () => {
       choices.replaceChildren(h("option", { value: "" }, "候補から選択してください"),
         ...rows.map(p => h("option", { value: p.id }, describe(p))));
       choices.value = picked[i]?.id || "";
     };
     render();
     choices.addEventListener("change", () => { picked[i] = rows.find(p => p.id === choices.value) || null; updateNames(); });
     search.addEventListener("input", () => {
       clearTimeout(timer); const current = ++version;
       picked[i] = null; rows = []; render(); updateNames(); status.textContent = "";
       if (!search.value.trim()) return;
       timer = setTimeout(async () => {
         status.textContent = "候補を検索しています。";
         try {
           const result = await api.get("/api/players?search=" + encodeURIComponent(search.value.trim()));
           if (current !== version || !search.isConnected) return;
           if (!Array.isArray(result)) throw new Error("候補を取得できませんでした");
           rows = result.slice(0, 40); render();
           status.textContent = rows.length ? `${result.length}件。氏名・所属・番号を確認して選択してください。` : "候補がありません。検索語を変更してください。";
         } catch (e) { if (current === version && search.isConnected) status.textContent = "検索に失敗しました。入力し直してください。"; }
       }, 300);
     });
     return h("div", { className: "field" }, h("label", { className: "field-label", for: search.id }, `登録${i + 1}を検索`), search, choices, status);
   };
   [kind, name, date].forEach(el => el.addEventListener("change", invalidate));
   ack.addEventListener("change", () => { save.disabled = busy || !plan || !ack.checked; });
   const check = h("button", { type: "button", className: "btn" }, "変更内容を確認");
   check.addEventListener("click", async () => {
     invalidate();
     if (!picked[0] || !picked[1] || picked[0].id === picked[1].id) { message.textContent = "異なる2件の登録を選択してください。"; return; }
     const pair = [...picked].sort((a, b) => (a.created_at || "9999").localeCompare(b.created_at || "9999"));
     const request = { duplicate_id: pair[1].id,
       identity_change: { kind: kind.value, name_source_id: name.value, changed_on: date.value } };
     const current = revision;
     check.disabled = true;
     try {
       const r = await A.ownerFetch(`/api/players/${pair[0].id}/merge`, { method: "POST", body: { ...request, dry_run: true } });
       if (current !== revision || !info.isConnected) return;
       if (!r.ok || r.json?.error) throw new Error(r.json?.error || "変更内容を取得できませんでした");
       plan = r.json; data = { id: pair[0].id, ...request };
       info.replaceChildren(h("h4", {}, "統合後の登録"), h("p", {}, `氏名：${plan.identity_change.new_name}`),
         h("p", {}, `残す登録：${describe(plan.survivor)}（先に登録されたID）`),
         h("p", {}, `統合元：${describe(plan.duplicate)}`),
         h("p", {}, `${plan.identity_change.old_name} → ${plan.identity_change.new_name} ／ 変更日：${plan.identity_change.changed_on || "不明"}`),
         h("p", {}, `付け替える記録：試合${plan.counts.matches}件・出場枠${plan.counts.entrants}件・入賞${plan.counts.achievements}件・所属履歴${plan.counts.affiliations}件`),
         h("p", { className: "text-sm text-sub" }, "元のIDと氏名、区分、変更日、記録日時、担当コードを管理用の履歴に保存します。公開設定と試合の勝敗・得点は変更しません。"));
     } catch (e) { if (current === revision) message.textContent = e.message; }
     finally { check.disabled = false; }
   });
   save.addEventListener("click", async () => {
     if (!plan || !data || !ack.checked || busy) return;
     busy = true; save.disabled = true; check.disabled = true;
     try {
       const { id, ...request } = data;
       const r = await A.ownerFetch(`/api/players/${id}/merge`, { method: "POST", body: { ...request,
         preview_signature: plan.preview_signature, same_person_confirmed: true } });
       if (!r.ok || r.json?.error) throw new Error(r.json?.error || "統合できませんでした");
       bg.remove(); A._playerSuggestCache = null;
       toast("統合しました。改姓・氏名補完の記録は選手詳細で確認できます。", "ok");
       try { await A.reload(); await A.editPlayer({ id }); }
       catch (_) { toast("統合は完了しています。一覧を再読み込みして履歴を確認してください。", "err"); }
     } catch (e) { invalidate(); message.textContent = e.message; }
     finally { busy = false; check.disabled = false; }
   });
   const body = h("div", {}, h("p", { className: "text-sm text-sub" }, "同一人物の別登録だけを統合します。名前が一致しない登録も検索できます。"),
     h("div", { className: "two-col" }, picker(0), picker(1)),
     h("div", { className: "field" }, h("label", { className: "field-label", for: kind.id }, "統合の区分"), kind),
     h("div", { className: "field" }, h("label", { className: "field-label", for: name.id }, "現在の氏名"), name),
     h("div", { className: "field" }, h("label", { className: "field-label", for: date.id }, "改姓・変更日（不明の場合は空欄）"), date),
     check, message, info, h("label", { className: "flex gap-2", style: { alignItems: "center", marginTop: "16px", minHeight: "44px" } }, ack, "両方の登録が同一人物であることを確認しました"));
   updateNames();
   const bg = openModal("選手を指定して統合", body, save, { size: "lg", trapFocus: true });
 },
 async openMergeDialog() {
 let data;
 try { data = await api.get("/api/player-merge/candidates"); }
 catch (e) { return toast("重複候補の取得に失敗: " + e.message, "err"); }
 const groups = (data && data.groups) || [];
 const body = h("div", {});
 body.appendChild(h("button", { className: "btn btn-ghost mb-3", onClick: () => A.openManualMerge() }, "選手を指定して統合（改姓・名字のみ）"));
 body.appendChild(h("div", { className: "text-sm text-sub mb-3", style: { lineHeight: "1.6" } },
 groups.length
 ? `確認待ちの候補が ${groups.length} 組あります。一字違い・所属違いは別人の場合があります。同じ選手だと確認できた組だけオーナーが統合してください。統合元のIDは残り、オーナーの「選手マージ履歴」から取り消せます。`
 : "確認待ちの候補は見つかりませんでした。"));
 groups.forEach((g, gi) => body.appendChild(A._renderMergeGroup(g, gi)));
 // 「別人(統合しない)」と判断した組。取り消すと重複候補に戻る
 const nsBox = h("div", { style: { marginTop: "16px", borderTop: "1px solid var(--border)", paddingTop: "10px" } });
 const loadNs = async () => {
   const ns = await api.get("/api/player-merge/not-same");
   const items = (ns && ns.items) || [];
   nsBox.replaceChildren(h("div", { style: { fontWeight: "700", fontSize: "13px", marginBottom: "6px" } }, `別人と判断済みの組（${items.length}組）`),
     items.length ? h("div", {}, ...items.map(it => h("div", { className: "flex", style: { alignItems: "center", gap: "8px", padding: "5px 0", fontSize: "12.5px" } },
       h("span", { style: { flex: "1", minWidth: "0" } }, `${it.a_name || "(削除済み)"}（${it.a_team || "所属なし"}）と ${it.b_name || "(削除済み)"}（${it.b_team || "所属なし"}）`),
       h("button", { className: "btn btn-sm btn-ghost", title: "別人の判断を取り消し、重複候補に戻します", onClick: async () => {
         await api.post("/api/player-merge/not-same/remove", { a: it.a, b: it.b });
         toast("取り消しました。重複候補に戻ります", "ok"); loadNs();
       } }, "別人の判断を取り消す"))))
       : h("div", { className: "text-xs text-sub" }, "まだありません"));
 };
 body.appendChild(nsBox); loadNs();
 openModal("重複選手の結合", body,
 h("button", { className: "btn btn-ghost", onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"));
 },
 // ── 申込品質チェック (集約パネル): /entrants/validate + クライアント側 氏名ゆれ/種目整合 ──
 async openQualityCheck() {
  const tid = EnT.tournamentId;
  if (!tid) return toast("先に大会を選択してください", "err");
  let ents = (EnT.entrants && EnT.entrants.length) ? EnT.entrants : [];
  if (!ents.length) { try { ents = (await api.get(`/api/tournaments/${tid}/entrants`)) || []; } catch (e) {} }
  let v = { errors: [], warnings: [], error_count: 0, warning_count: 0, total: ents.length };
  try { const r = await api.get(`/api/tournaments/${tid}/entrants/validate`); if (r && !r.error) v = r; } catch (e) {}
  A._renderQualityModal(v, A._qualityClientChecks(ents), ents.length);
 },
 _qualityClientChecks(ents) {
  const norm = s => String(s == null ? "" : s).replace(/[\s　]/g, "");
  const evGender = ev => { const s = String(ev || ""); if (/女子|女性/.test(s)) return "female"; if (/男子|男性/.test(s)) return "male"; return ""; };
  // (1) 氏名の表記ゆれ: 正規化名が同じだが 生表記/所属/ふりがな が複数 = 同一人物の入力ゆれの可能性
  const byNorm = new Map();
  ents.forEach(e => { const k = norm(e.name); if (!k) return; if (!byNorm.has(k)) byNorm.set(k, []); byNorm.get(k).push(e); });
  const nameVariants = [];
  byNorm.forEach(g => {
   const raws = [...new Set(g.map(e => (e.name || "").trim()))];
   const teams = [...new Set(g.map(e => (e.team || "").trim()).filter(Boolean))];
   const furis = [...new Set(g.map(e => (e.furigana || "").trim()).filter(Boolean))];
   if (raws.length > 1 || teams.length > 1 || furis.length > 1) nameVariants.push({ name: g[0].name, raws, teams, furis });
  });
  // (2) 種目整合: 性別×種目の不一致 / 同一人物が男女種目を掛け持ち
  const genderConflicts = [];
  const cross = new Map();
  ents.forEach(e => {
   const eg = evGender(e.event);
   const pg = e.gender === "female" ? "female" : (e.gender === "male" ? "male" : "");
   if (eg && pg && eg !== pg) genderConflicts.push({ name: e.name, team: e.team || "", event: e.event, pg, eg });
   if (eg) { const k = norm(e.name) + "::" + (e.team || "").trim(); if (!cross.has(k)) cross.set(k, { name: e.name, team: e.team || "", g: new Set(), evs: [] }); const o = cross.get(k); o.g.add(eg); o.evs.push(e.event); }
  });
  const crossList = [];
  cross.forEach(o => { if (o.g.size > 1) crossList.push({ name: o.name, team: o.team, evs: o.evs }); });
  return { nameVariants, genderConflicts, crossList };
 },
 _renderQualityModal(v, ex, total) {
  const errs = v.errors || [], warns = v.warnings || [];
  const cnt = errs.length + warns.length + ex.nameVariants.length + ex.genderConflicts.length + ex.crossList.length;
  const body = h("div", {});
  body.appendChild(h("div", { className: "text-sm text-sub mb-3", style: { lineHeight: "1.6" } },
   cnt ? `申込 ${total} 件をチェック。要確認 ${cnt} 件 (エラー${errs.length}/警告${warns.length}/表記ゆれ${ex.nameVariants.length}/種目整合${ex.genderConflicts.length + ex.crossList.length})。各項目は名簿で修正できます。`
       : `申込 ${total} 件をチェック。問題は見つかりませんでした。`));
  const sec = (title, items, color) => {
   if (!items.length) return;
   body.appendChild(h("div", { style: { fontWeight: "700", fontSize: "13px", margin: "12px 0 6px", color } }, `${title} (${items.length})`));
   items.forEach(t => body.appendChild(h("div", { className: "card", style: { padding: "8px 10px", marginBottom: "6px", fontSize: "12.5px", borderTop: `3px solid ${color}` } }, t)));
  };
  sec("エラー: 重複・氏名未入力", errs.map(e => e.message), "#dc2626");
  sec("警告: seed重複・相方未入力・所属相違", warns.map(w => w.message), "#d97706");
  sec("氏名の表記ゆれ (同一人物の可能性)", ex.nameVariants.map(n => `「${n.name}」: 表記[${n.raws.join(" / ")}]` + (n.teams.length > 1 ? ` 所属[${n.teams.join(" / ")}]` : "") + (n.furis.length > 1 ? ` ふりがな[${n.furis.join(" / ")}]` : "")), "#0e8fa3");
  sec("性別と種目の不一致", ex.genderConflicts.map(g => `${g.name}${g.team ? `(${g.team})` : ""}: 選手は${g.pg === "female" ? "女子" : "男子"}だが種目「${g.event}」は${g.eg === "female" ? "女子" : "男子"}`), "#be185d");
  sec("男女種目の掛け持ち (要確認)", ex.crossList.map(c => `${c.name}${c.team ? `(${c.team})` : ""}: ${c.evs.join(" / ")}`), "#be185d");
  if (!cnt) body.appendChild(h("div", { className: "card", style: { padding: "14px", textAlign: "center", color: "#15803d", fontWeight: "700" } }, "問題なし。申込データは良好です"));
  openModal("申込品質チェック", body, h("button", { className: "btn btn-ghost", onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる"));
 },
 _renderMergeGroup(g, gi) {
 const card = h("div", { className: "card", style: { padding: "12px", marginBottom: "10px", border: "1px solid var(--border)" } });
 card.appendChild(h("div", { style: { marginBottom: "8px" } },
 h("span", { style: { fontSize: "11px", fontWeight: "700", background: "#fef3c7", color: "#78350f", borderRadius: "999px", padding: "2px 10px" } }, g.reason)));
 // 既定の残存者は「古いID(先に登録された方)」(KTTAルール)。created_at 不明な行は最後に回す。
 const ts = p => p.created_at || "9999";
 let bestIdx = 0; g.players.forEach((p, i) => { if (ts(p) < ts(g.players[bestIdx])) bestIdx = i; });
 g.players.forEach((p, i) => {
 const rid = `mg_${gi}_${i}`;
 const radio = h("input", { type: "radio", name: `mgsurv_${gi}`, value: p.id, id: rid, style: { marginRight: "8px" } });
 if (i === bestIdx) radio.checked = true;
 const row = h("label", { htmlFor: rid, className: "flex",
 style: { alignItems: "center", gap: "6px", padding: "7px 8px", cursor: "pointer", borderRadius: "6px", background: "var(--bg)", marginBottom: "4px" } },
 radio,
 h("div", { style: { flex: "1", minWidth: "0" } },
 h("div", {}, h("b", {}, p.name), p.furigana ? h("span", { className: "text-xs text-sub" }, ` ${p.furigana}`) : ""),
 h("div", { className: "text-xs text-sub" },
 `選手番号 ${p.player_no || "未付与"} ・ ${p.team || "所属未設定"} ・ ${p.wins}勝${p.losses}敗 ・ 入賞${p.achievements} ・ 出場${p.appearances}回`)));
 card.appendChild(row);
 });
 card.appendChild(h("div", { className: "text-xs text-sub", style: { margin: "4px 0 8px" } }, "↑ 残す選手 (先に登録された方=古いIDを既定選択)"));
 card.appendChild(h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
 h("button", { className: "btn btn-sm", onClick: async event => {
   const button = event.currentTarget;
   button.disabled = true;
   try { await A.doMergeGroup(gi, g); }
   finally { button.disabled = false; }
 } }, "同一選手として承認・統合"),
 h("button", { className: "btn btn-sm btn-ghost", title: "この2人は別人として記録し、以後この組は重複候補に出しません。取り消しは下の一覧から行えます",
   onClick: async () => {
     const ids = g.players.map(p => p.id);
     if (ids.length !== 2) return toast("2人の組だけ判定できます", "err");
     const r = await api.post("/api/player-merge/not-same", { a: ids[0], b: ids[1] });
     if (r && r.error) return toast(r.error, "err");
     toast("別人として記録しました(統合しません)", "ok");
     card.remove();
   } }, "別人(統合しない)")));
 return card;
 },
 async doMergeGroup(gi, g) {
 const sel = document.querySelector(`input[name=mgsurv_${gi}]:checked`);
 if (!sel) return toast("残す選手を選んでください", "err");
 const survivorId = sel.value;
 const survName = (g.players.find(p => p.id === survivorId) || {}).name || "";
 const others = g.players.filter(p => p.id !== survivorId);
 if (!others.length) return toast("結合する相手がいません", "err");
 // 既定(古いID)以外を残そうとしたら確認 (通常は先に登録された方を残すのがKTTAルール)
 const oldest = g.players.reduce((a, b) => ((a.created_at || "9999") <= (b.created_at || "9999") ? a : b));
 if (oldest && oldest.id !== survivorId &&
     !confirm(`通常は先に登録された「${oldest.name}」(古いID)を残します。\n新しい方の「${survName}」を残してよろしいですか?`)) return;
 if (!confirm(`「${others.map(p => p.name).join("」「")}」を「${survName}」に統合します。\n戦績・入賞・出場記録は「${survName}」に引き継がれ、統合元IDは「統合済み」として残ります。\n間違えた場合はオーナーの「選手マージ履歴」から取り消せます。よろしいですか?`)) return;
 if (!(await A.ensureOwner())) return;   // 選手マージはオーナー権限
 let ok = 0;
 for (const o of others) {
 const rr = await A.ownerFetch(`/api/players/${survivorId}/merge`, { method: "POST", body: { duplicate_id: o.id } }).catch(() => null);
 if (!rr) {
   toast("通信が切れました。重複候補を開き直して、結合の結果を確認してください。", "err");
   break;
 }
 const r = rr.json || {};
 if (!rr.ok || r.error) {
   toast(`結合を中止しました (${o.name}): ${r.error || rr.status}`, "err");
   break;
 }
 ok++;
 }
 if (!ok) return;
 A._playerSuggestCache = null;
 toast(`${ok}名を「${survName}」に結合しました`, "ok");
 await A.loadList("players", true);
 A.renderPlayers();
 document.querySelector(".modal-bg")?.remove();
 A.openMergeDialog();
 },

 // ─── 選手データベース (アコーディオン+カード) ──────────
 // ふりがな先頭から行(あ行/か行/さ行...)に分類
 _kanaRow(furi) {
   if (!furi) return "他";
   const c = furi.charAt(0);
   const code = c.charCodeAt(0);
   // ひらがな範囲 (3040-309F) / カタカナ (30A0-30FF)
   // 「ぁ-お/ァ-オ」→あ行, 「か-ご/カ-ゴ」→か行 ...
   const groups = [
     { row: "あ行", h: ["あ","い","う","え","お","ぁ","ぃ","ぅ","ぇ","ぉ"],
       k: ["ア","イ","ウ","エ","オ","ァ","ィ","ゥ","ェ","ォ"] },
     { row: "か行", h: ["か","き","く","け","こ","が","ぎ","ぐ","げ","ご"],
       k: ["カ","キ","ク","ケ","コ","ガ","ギ","グ","ゲ","ゴ"] },
     { row: "さ行", h: ["さ","し","す","せ","そ","ざ","じ","ず","ぜ","ぞ"],
       k: ["サ","シ","ス","セ","ソ","ザ","ジ","ズ","ゼ","ゾ"] },
     { row: "た行", h: ["た","ち","つ","て","と","だ","ぢ","づ","で","ど","っ"],
       k: ["タ","チ","ツ","テ","ト","ダ","ヂ","ヅ","デ","ド","ッ"] },
     { row: "な行", h: ["な","に","ぬ","ね","の"], k: ["ナ","ニ","ヌ","ネ","ノ"] },
     { row: "は行", h: ["は","ひ","ふ","へ","ほ","ば","び","ぶ","べ","ぼ","ぱ","ぴ","ぷ","ぺ","ぽ"],
       k: ["ハ","ヒ","フ","ヘ","ホ","バ","ビ","ブ","ベ","ボ","パ","ピ","プ","ペ","ポ"] },
     { row: "ま行", h: ["ま","み","む","め","も"], k: ["マ","ミ","ム","メ","モ"] },
     { row: "や行", h: ["や","ゆ","よ","ゃ","ゅ","ょ"], k: ["ヤ","ユ","ヨ","ャ","ュ","ョ"] },
     { row: "ら行", h: ["ら","り","る","れ","ろ"], k: ["ラ","リ","ル","レ","ロ"] },
     { row: "わ行", h: ["わ","を","ん","ゎ"], k: ["ワ","ヲ","ン","ヮ"] },
   ];
   for (const g of groups) {
     if (g.h.includes(c) || g.k.includes(c)) return g.row;
   }
   return "他";
 },

 _initials(name) {
   const s = (name || "").trim();
   if (!s) return "?";
   // 漢字の場合は最初の1文字
   return s.charAt(0);
 },

 async issuePlayerNumber(p, button, label, editButton) {
 const cardIsFocused = () => button === document.activeElement || document.activeElement === document.body;
 if (button.disabled || !confirm(`「${p.name}」に6桁の選手IDを発行しますか？`)) return;
 const status = document.getElementById("pIdStatus");
 status.textContent = "";
 button.disabled = true;
 try {
   const result = await api.post("/api/players/" + encodeURIComponent(p.id) + "/issue-number", {});
   if (!result?.player_no) throw new Error(result?.error || "選手IDを発行できませんでした");
   p.player_no = result.player_no;
   const currentPlayer = A.state.players.find(player => player.id === p.id);
   if (currentPlayer) currentPlayer.player_no = result.player_no;
   A._playerSuggestCache = null;
   const noIdFilter = document.getElementById("pNoId");
   const restoreFocus = button.isConnected && cardIsFocused();
   if (A.activeTab === "players" && (noIdFilter.checked || !button.isConnected)) {
     A.renderPlayers();
     if (restoreFocus) noIdFilter.focus();
   } else {
     label.textContent = "選手ID " + result.player_no;
     if (restoreFocus) editButton.focus();
     button.remove();
   }
   status.textContent = (result.issued ? "選手IDを発行しました " : "発行済みの選手ID ") + result.player_no;
   toast(status.textContent, "ok");
 } catch (error) {
   button.disabled = false;
   if (button.isConnected && cardIsFocused()) button.focus();
   status.textContent = error.message || "選手IDを発行できませんでした";
   toast(status.textContent, "err");
 }
 },

 // 選手タブの表示切替: 台帳表示(既定)/従来の一覧(整備ツール・ID発行など)
 setPlayerMode(mode) {
   A.playerMode = ["legacy","teams"].includes(mode) ? mode : "ledger";
   const ledger = A.playerMode === "ledger";
   document.getElementById("playerLedger").hidden = !ledger;
   document.getElementById("playerLegacy").hidden = A.playerMode !== "legacy";
   document.getElementById("teamLedger").hidden = A.playerMode !== "teams";
   document.getElementById("plModeTeams").setAttribute("aria-pressed",String(A.playerMode==="teams"));
   document.getElementById("plModeLedger").setAttribute("aria-pressed", String(ledger));
   document.getElementById("plModeLegacy").setAttribute("aria-pressed", String(A.playerMode==="legacy"));
   A.renderPlayers();
 },
 // 選手DBタブ。個人台帳、チームDB、選手の追加・整備へ進めるようにする。
 renderPlayers() {
 if (!A.loadedLists.has("players")) return;
 // 表示切替ボタン: 配布HTMLにイベント属性を置かず、ここで一度だけ結ぶ(CSPの許可範囲を広げない)
 if (!A._playerModeBound) {
   A._playerModeBound = true;
   const lg = document.getElementById("plModeLedger"), lc = document.getElementById("plModeLegacy");
   document.getElementById("plModeTeams")?.addEventListener("click",()=>A.setPlayerMode("teams"));
   if (lg) lg.addEventListener("click", () => A.setPlayerMode("ledger"));
   if (lc) lc.addEventListener("click", () => A.setPlayerMode("legacy"));
 }
 if (A.playerMode==="teams") {
   const root=document.getElementById("teamLedger");
   if (A.teamLedger) return A.teamLedger.refresh();
   if (!A.loadingTeams) {
     root.textContent="チームを読み込んでいます…";
     A.loadingTeams=import(document.getElementById("plModeTeams").dataset.module).then(()=>{
       A.teamLedger=window.KTTATeamLedger(root);
       return A.teamLedger.refresh();
     }).catch(()=>{root.textContent="チームDBを開けませんでした。もう一度チームDBを押してください。";})
       .finally(()=>{A.loadingTeams=null;});
   }
   return;
 }
 if ((A.playerMode || "ledger") === "ledger" && window.KTTAPlayerLedger && document.getElementById("playerLedger")) {
   const host = document.getElementById("playerLedger");
   if (!A.ledger || !host.firstChild) A.ledger = window.KTTAPlayerLedger.mount(host, A);
   else A.ledger.refresh();
   return;
 }
 const el = document.getElementById("playerList");
 clear(el);
 const q = normalizePlayerSearch(document.getElementById("pSearch")?.value);
 const g = document.getElementById("pGender")?.value || "all";
 const view = document.getElementById("pView")?.value || "accordion";
 const noId = document.getElementById("pNoId").checked;

 let list = [...A.state.players];
 if (q) list = list.filter(p =>
 String(p.player_no || "") === q ||
 [p.name, p.furigana, p.team, p.branch, p.name_aliases].some(v => normalizePlayerSearch(v).includes(q)));
 if (g !== "all") list = list.filter(p => p.gender === g);
 if (noId) list = list.filter(p => !p.player_no);

 // 既定はふりがな順で安定ソート。レート順ビューはレート降順(同点・未算出はふりがな順)。
 if (view === "rating") {
 list.sort((a, b) => ((parseInt(b.rating) || 0) - (parseInt(a.rating) || 0)) ||
   (a.furigana || a.name || "").localeCompare(b.furigana || b.name || "", "ja"));
 } else {
 list.sort((a, b) => (a.furigana || a.name || "").localeCompare(b.furigana || b.name || "", "ja"));
 }

 if (!list.length) {
 el.appendChild(h("div", { className: "empty-state", style: { padding: "40px 20px" } },
 noId ? "該当するID未付与の選手がいません。" : (q || g !== "all") ? "該当する選手がいません。" : "選手がまだ登録されていません。"));
 return;
 }

 // ヒーロー件数バナー (閲覧ビューと統一)
 const males = list.filter(p => p.gender === "male").length;
 const females = list.filter(p => p.gender === "female").length;
 const unknown = list.length - males - females;
 // 数え上げの動きはやめ、最初から最終の人数を出す(内訳と同時に読めるように)
 const heroNum = h("span", { className: "pdb-total-num" }, String(list.length));
 el.appendChild(h("div", { className: "pdb-total pdb-hero" },
   h("div", { className: "pdb-total-main" }, heroNum, h("span", { className: "pdb-total-unit" }, "名")),
   (function(){
     const pushN = A.state.pushPlayers ? list.filter(p => A.state.pushPlayers.has(p.id)).length : 0;
     return h("div", { className: "pdb-total-side" },
       h("div", { className: "pdb-total-lbl" }, (q || g !== "all" || noId) ? "絞込み結果" : "登録選手数"),
       h("div", { className: "pdb-total-sub" }, `男子 ${males} ・ 女子 ${females}` + (unknown ? ` ・ 未設定 ${unknown}` : "")),
       pushN ? h("div", { className: "pdb-total-sub", style: { color: "#166534", fontWeight: 700 } }, `通知ON ${pushN}名（呼出が届く）`) : null);
   })()));

 const renderPlayerCard = (p) => {
 const gClass = p.gender === "female" || p.gender === "male" ? p.gender : "";
 const wins = p.match_wins || 0;
 const losses = p.match_losses || 0;
 const total = wins + losses;
 const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
 const app = p.appearances || 0;
 // 戦績バッジ群
 const stats = [];
 // レート(Elo): 対戦成績から自動算出。既定1500から動いた選手(=公式戦の実績あり)だけ表示する
 // (全員が1500と出ると意味の無いノイズになるため)。バックエンドは ?sort=rating 対応済み。
 const rating = parseInt(p.rating);
 if (rating && rating !== 1500) stats.push(h("span", { className: "pdb-stat rating",
   title: "レーティング(Elo・対戦成績から自動算出)" },
   h("span", { className: "pdb-stat-lbl" }, "レート"), String(rating)));
 if (app > 0) stats.push(h("span", { className: "pdb-stat app" },
   h("span", { className: "pdb-stat-lbl" }, "出場"), String(app) + "回"));
 if (total > 0) {
   stats.push(h("span", { className: "pdb-stat win" },
     h("span", { className: "pdb-stat-lbl" }, "勝"), String(wins)));
   stats.push(h("span", { className: "pdb-stat loss" },
     h("span", { className: "pdb-stat-lbl" }, "敗"), String(losses)));
 }
 const golds = p.wins_ach || 0;
 const medalCount = p.total_achievements || (p.achievements ? p.achievements.length : 0) || 0;
 if (golds > 0) stats.push(h("span", { className: "pdb-stat medal" }, "優勝" + golds));
 else if (medalCount > 0) stats.push(h("span", { className: "pdb-stat medal" }, "入賞" + medalCount));
 const _bAccent = TT.branchColor(p.branch);   // 支部色は上端帯に(左縁アクセント線=AI-tell最頻禁止則を回避・大会カードと統一)
 const idLabel = h("span", { className: "pdb-cat", style: { fontWeight: 800, fontVariantNumeric: "tabular-nums" } }, "選手ID " + (p.player_no || "未付与"));
 const editButton = h("button", { type: "button", onClick: () => A.editPlayer(p), title: "編集" }, "編集");
 return h("div", { className: "pdb-card " + gClass,
 style: { borderTop: "3px solid " + _bAccent.fg },
 onClick: () => A.editPlayer(p) },
 h("div", { className: "pdb-avatar" }, A._initials(p.name)),
 h("div", { className: "pdb-info" },
 h("div", { className: "pdb-name", style: { color: TT.officialBranch(p.branch)
   ? "color-mix(in srgb, " + _bAccent.fg + " 65%, #0e1e37)" : "" } }, p.name || "(無名)"),
 p.furigana ? h("div", { className: "pdb-furi" }, p.furigana) : null,
 h("div", { className: "pdb-meta" },
 idLabel,
 h("span", { className: "pdb-cat" }, TT.catLabel(p.category)),
 (p.gender === "female" || p.gender === "male")
   ? h("span", { className: "pdb-sex" }, p.gender === "female" ? "女" : "男") : null,
 p.branch ? h("span", { className: "pdb-branch", style: { background: _bAccent.bg, color: _bAccent.fg } }, TT.normalizeBranch(p.branch)) : null,
 p.team || "未登録",
 (A.state.pushPlayers && A.state.pushPlayers.has(p.id)) ? h("span", { className: "pdb-push",
   title: "この選手はマイ番号(プッシュ通知)を登録済み。呼出時に通知が届きます。" }, "通知ON") : null,
 ),
 !p.player_no ? h("button", {
   type: "button", className: "btn btn-sm btn-ghost pdb-issue-number",
   "aria-label": (p.name || "この選手") + "の選手IDを発行",
   onClick: (e) => {
     e.stopPropagation();
     A.issuePlayerNumber(p, e.currentTarget, idLabel, editButton);
   },
 }, "選手IDを発行") : null,
 (stats.length && !A.entryOnly) ? h("div", { className: "pdb-stats" }, ...stats) : null,
 (total > 0 && !A.entryOnly) ? h("div", { className: "pdb-winrate-bar", title: "勝率 " + winRate + "%" },
   h("span", { style: { width: winRate + "%" } })) : null,
 ),
 h("div", { className: "pdb-actions",
 onClick: (e) => e.stopPropagation() },
 editButton,
 ),
 );
 };

 // アコーディオン1ブロックを生成 (team/category/branch/gender/かな行 で共用)
 const pdbAcc = (openCls, numEl, label, players, headStyle) => {
 const acc = h("div", { className: "pdb-acc" + openCls });
 const head = h("button", { type: "button", className: "pdb-acc-head", style: headStyle, "aria-expanded": String(!!openCls),
 onClick: e => e.currentTarget.setAttribute("aria-expanded", String(acc.classList.toggle("open"))) },
 numEl, h("div", { className: "pdb-row-label" }, label),
 h("div", { className: "pdb-row-count" }, players.length + "名"));
 const body = h("div", { className: "pdb-acc-body" });
 players.forEach(p => body.appendChild(renderPlayerCard(p)));
 acc.appendChild(head); acc.appendChild(body); el.appendChild(acc);
 };

 if (view === "flat" || view === "rating") {
   // フラット一覧(レート順ビューも同じカードグリッドを、上のソートでレート降順に並べて表示)
   const grid = h("div", { style: {
     display: "grid",
     gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))",
     gap: "8px" } });
   list.forEach(p => grid.appendChild(renderPlayerCard(p)));
   el.appendChild(grid);
   return;
 }

 if (view === "team") {
   // 所属チーム別
   const byTeam = {};
   list.forEach(p => {
     const t = p.team || "(無所属)";
     (byTeam[t] = byTeam[t] || []).push(p);
   });
   const tKeys = Object.keys(byTeam).sort((a, b) =>
     a === "(無所属)" ? 1 : b === "(無所属)" ? -1 : a.localeCompare(b, "ja"));
   tKeys.forEach((tn, idx) => {
     // チーム内は出場回数の多い選手を上に (#194)
     const players = byTeam[tn].sort((a, b) => (b.appearances || 0) - (a.appearances || 0)
       || (a.furigana || "").localeCompare(b.furigana || "", "ja"));
     // アコーディオンの色は【そのチームの所属支部】で分ける(支部別ビューと同じ配色。オーナー要望)。
     // 支部は所属選手の多数決(道内24+道外46に対応。支部不明のチームは無色)。
     const bc = (() => {
       const tally = {};
       players.forEach(p => { const b = TT.officialBranch(p.branch || p.team); if (b) tally[b] = (tally[b] || 0) + 1; });
       let best = null, bcnt = 0;
       Object.keys(tally).forEach(b => { if (tally[b] > bcnt) { best = b; bcnt = tally[b]; } });
       return best ? TT.branchColor(best) : null;
     })();
     const numEl = h("div", { className: "pdb-row-num",
       style: bc ? { fontSize: "16px", background: bc.bg, color: bc.fg } : { fontSize: "16px" } }, "団");
     pdbAcc(idx === 0 ? " open" : "", numEl, tn, players, bc ? { borderLeft: "6px solid " + bc.fg } : undefined);
   });
   return;
 }

 if (view === "category") {
   // カテゴリ別 (小学生/中学生/.../個人) — 各カテゴリ内は出場回数の多い順
   const order = (CATS || []).map(x => x.v).concat(["senior", "general"]);
   const byCat = {};
   list.forEach(p => { const k = p.category || "general"; (byCat[k] = byCat[k] || []).push(p); });
   const cKeys = Object.keys(byCat).sort((a, b) => {
     const ia = order.indexOf(a), ib = order.indexOf(b);
     return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
   });
   cKeys.forEach((ck, idx) => {
     const players = byCat[ck].sort((a, b) => (b.appearances || 0) - (a.appearances || 0)
       || (a.furigana || "").localeCompare(b.furigana || "", "ja"));
     pdbAcc(idx === 0 ? " open" : "", h("div", { className: "pdb-row-num", style: { fontSize: "14px" } }, "◆"), TT.catLabel(ck), players);
   });
   return;
 }

 if (view === "branch") {
   // 支部別: 公式24支部のみで集計 (#267: 所属チーム名が支部扱いになる誤りを修正)
   const byBr = {};
   list.forEach(p => { const b = TT.officialBranch(p.branch || p.team) || "(支部なし)"; (byBr[b] = byBr[b] || []).push(p); });
   const bKeys = Object.keys(byBr).sort((a, b) =>
     a === "(支部なし)" ? 1 : b === "(支部なし)" ? -1 : a.localeCompare(b, "ja"));
   bKeys.forEach((bn, idx) => {
     const players = byBr[bn].sort((a, b) => (b.appearances || 0) - (a.appearances || 0)
       || (a.furigana || "").localeCompare(b.furigana || "", "ja"));
     const bc = TT.branchColor(bn);
     pdbAcc(idx === 0 ? " open" : "", h("div", { className: "pdb-row-num", style: { background: bc.bg, color: bc.fg, fontSize: "12px" } }, "支"), bn, players, { borderLeft: "6px solid " + bc.fg });
   });
   return;
 }

 if (view === "gender") {
   // 男女別
   const byG = { male: [], female: [], unknown: [] };
   list.forEach(p => byG[p.gender === "male" || p.gender === "female" ? p.gender : "unknown"].push(p));
   [["male", "男子"], ["female", "女子"], ["unknown", "未設定"]].filter(([k]) => byG[k].length).forEach(([k, label], idx) => {
     const players = byG[k]; if (!players.length) return;
     players.sort((a, b) => (b.appearances || 0) - (a.appearances || 0)
       || (a.furigana || "").localeCompare(b.furigana || "", "ja"));
     pdbAcc(idx === 0 ? " open" : "", h("div", { className: "pdb-row-num", style: { fontSize: "15px",
       background: k === "unknown" ? "#eee" : k === "female" ? "#fce7f3" : "#dbeafe", color: k === "unknown" ? "#444" : k === "female" ? "#9d174d" : "#174899" } }, label.charAt(0)), label, players);
   });
   return;
 }

 // デフォルト: あ行/か行/さ行 アコーディオン
 const rows = ["あ行","か行","さ行","た行","な行","は行","ま行","や行","ら行","わ行","他"];
 const grouped = {};
 list.forEach(p => {
   const r = A._kanaRow(p.furigana || A._initials(p.name));
   (grouped[r] = grouped[r] || []).push(p);
 });
 rows.filter(r => grouped[r]?.length).forEach((r, idx) => {
   const players = grouped[r];
   if (!players || !players.length) return;
   pdbAcc(idx === 0 || q ? " open" : "", h("div", { className: "pdb-row-num" }, r.charAt(0)), r, players);
 });
 },

 // チーム名混入を一括削除
 // ── 一括処理の2段階(プレビュー→承認→実行)の共通部品 ──
 // rows は [[列1, 列2, …], …]。先頭50行だけ見せ、残りは件数で示す。
 previewBulk({ title, intro, count, headers, rows, applyLabel, onApply }) {
   const table = h("table", { className: "bulk-preview" },
     h("thead", {}, h("tr", {}, ...headers.map(x => h("th", {}, x)))),
     h("tbody", {}, ...rows.slice(0, 50).map(r => h("tr", {}, ...r.map(c => h("td", {}, c == null || c === "" ? "（空欄）" : String(c)))))));
   const body = h("div", {},
     h("p", { className: "text-sm", style: { margin: "0 0 10px", lineHeight: 1.7 } }, intro),
     h("p", { style: { margin: "0 0 8px", fontWeight: 700 } }, count ? `対象 ${count}件` : "対象はありません"),
     count ? h("div", { style: { maxHeight: "50vh", overflow: "auto", border: "1px solid var(--st-line, #ddd)" } }, table) : null,
     count > 50 ? h("p", { className: "text-xs text-sub", style: { margin: "6px 0 0" } }, `ほか ${count - 50}件（先頭50件を表示）`) : null,
     count ? h("p", { className: "text-xs text-sub", style: { margin: "10px 0 0", lineHeight: 1.7 } },
       "実行の直前に自動でバックアップを取ります。取れなかったときは実行しません。") : null);
   let bg;
   const go = h("button", { type: "button", className: "btn", disabled: count ? null : "", onClick: async () => {
     go.disabled = ""; go.textContent = "実行しています…";
     try { await onApply(); bg.remove(); }
     catch (e) { toast((e && e.message) || "実行できませんでした。", "err"); go.disabled = null; go.textContent = applyLabel; }
   } }, count ? applyLabel : "実行するものはありません");
   bg = openModal(title, body, h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
     h("button", { type: "button", className: "btn btn-ghost", onClick: () => bg.remove() }, "やめる"), go), { size: "lg" });
 },
 // 実行後の案内: 何が変わったか・どこで確かめるか・どう戻すか
 showBulkResult({ title, summary, check, backup }) {
   const body = h("div", { style: { lineHeight: 1.8 } },
     h("p", { style: { margin: "0 0 10px", fontWeight: 700 } }, summary),
     h("p", { className: "text-sm", style: { margin: "0 0 6px" } }, h("b", {}, "確かめ方: "), check),
     h("p", { className: "text-sm", style: { margin: 0 } }, h("b", {}, "元に戻すには: "),
       backup ? `「管理設定」→「システム管理（オーナー）」→ バックアップの一覧から「${backup}」を復元します（このバックアップより後の変更もすべて戻ります）。`
         : "実行前のバックアップがありません。個別に直してください。"));
   const bg = openModal(title, body, h("button", { type: "button", className: "btn", onClick: () => bg.remove() }, "閉じる"));
 },
 _bulkFieldLabel(f, v) {
   if (f === "gender") return v === "female" ? "女子" : v === "male" ? "男子" : v === "mixed" ? "混合" : v;
   if (f === "category") return (TT.catLabel ? TT.catLabel(v) : v) || v;
   return v;
 },
 _bulkFixRows(changes) {
   const names = { gender: "性別", category: "区分", furigana: "ふりがな", team: "所属" };
   return (changes || []).map(c => [c.name, c.event,
     c.fields.map(f => `${names[f.field] || f.field}: ${A._bulkFieldLabel(f.field, f.before) || "（空欄）"} → ${A._bulkFieldLabel(f.field, f.after)}`).join(" / ")]);
 },

 async cleanupInvalidPlayers() {
   if (!(await A.ensureOwner())) return;   // 一括クリーンアップはオーナー権限
   const pre = (await A.ownerFetch("/api/players/cleanup-invalid", { method: "POST", body: { dry_run: true } })).json || {};
   if (pre.error) return toast(pre.error, "err");
   A.previewBulk({
     title: "チーム名混入を削除（確認）",
     intro: "選手データベースのうち、氏名ではなくチーム名・学校名と判定された登録を削除します。申込や試合からのつながりは外し、試合結果そのものは残します。統合済みの登録は対象にしません。",
     count: pre.count || 0, headers: ["登録名", "所属", "判定の理由"],
     rows: (pre.samples || []).map(x => [x.name, x.team, x.reason]),
     applyLabel: "削除を実行する",
     onApply: async () => {
       const r = (await A.ownerFetch("/api/players/cleanup-invalid", { method: "POST", body: {} })).json || {};
       if (r.error) throw new Error(r.error);
       await A.reload();
       A.showBulkResult({ title: "チーム名混入を削除しました", summary: `${r.removed || 0}件を削除しました。`,
         check: "「選手」の一覧で、チーム名・学校名の登録が消えたことを確かめてください。", backup: r.backup });
     } });
 },

 // 所属(校名)からカテゴリ(小/中/高/大)を一括自動振り分け (#247)
 // 支部名の正規化 + 所属からカテゴリ判定 を、変更プレビュー付きで一括適用する。
 // KTTAの掟(候補提示→人が確定)に従い、まず dry_run で変更一覧を見せてから適用する。
 async openTidyDialog() {
   let cats, brs;
   try {
     [cats, brs] = await Promise.all([
       api.post("/api/players/normalize-categories", { dry_run: true }),
       api.post("/api/players/normalize-branches", { dry_run: true }),
     ]);
   } catch (e) { return toast("プレビューの取得に失敗: " + e.message, "err"); }
   const catCh = (cats && cats.changes) || [], brCh = (brs && brs.changes) || [];
   const catL = (c) => (TT.catLabel ? TT.catLabel(c) : c) || c;
   const body = h("div", {});
   body.appendChild(h("div", { className: "text-sm text-sub mb-3", style: { lineHeight: "1.6" } },
     "所属(学校名)からカテゴリを判定し、支部名を取込と同じルールで正規化します。下の変更内容を確認して「適用する」を押してください。所属が空・判定できない選手は変更しません。"));
   const section = (title, changes, render) => {
     const sec = h("div", { style: { marginBottom: "14px" } });
     sec.appendChild(h("div", { style: { fontWeight: 800, fontSize: "13px", borderBottom: "2px solid #1c1917",
       paddingBottom: "3px", marginBottom: "6px" } }, title + "（" + changes.length + "件）"));
     if (!changes.length) { sec.appendChild(h("div", { className: "text-sm text-sub" }, "変更はありません")); return sec; }
     const list = h("div", { style: { maxHeight: "240px", overflowY: "auto", fontSize: "12.5px" } });
     changes.slice(0, 300).forEach(c => list.appendChild(render(c)));
     if (changes.length > 300) list.appendChild(h("div", { className: "text-xs text-sub", style: { padding: "4px 2px" } },
       "ほか " + (changes.length - 300) + " 件（適用時はすべて反映されます）"));
     sec.appendChild(list);
     return sec;
   };
   body.appendChild(section("カテゴリの自動振分", catCh, (c) => h("div", { style: { display: "flex", gap: "8px",
     alignItems: "baseline", padding: "2px 2px", borderBottom: "1px dashed #e2e0db" } },
     h("span", { style: { fontWeight: 700, minWidth: "110px" } }, c.name),
     h("span", { className: "text-sub", style: { flex: "1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, c.team || "(所属なし)"),
     h("span", {}, catL(c.from) + " → "), h("span", { style: { fontWeight: 700, color: "#c01526" } }, catL(c.to)))));
   body.appendChild(section("支部名の正規化", brCh, (c) => h("div", { style: { display: "flex", gap: "8px",
     alignItems: "baseline", padding: "2px 2px", borderBottom: "1px dashed #e2e0db" } },
     h("span", { style: { fontWeight: 700, minWidth: "110px" } }, c.name),
     h("span", {}, c.from + " → "), h("span", { style: { fontWeight: 700, color: "#c01526" } }, c.to))));
   const total = catCh.length + brCh.length;
   const applyBtn = h("button", { className: "btn", disabled: total ? null : "" ,
     onClick: async () => {
       applyBtn.disabled = "";
       try {
         const rc = catCh.length ? await api.post("/api/players/normalize-categories", {}) : { updated: 0 };
         if (rc.error) throw new Error(rc.error);
         const rb = brCh.length ? await api.post("/api/players/normalize-branches", {}) : { updated: 0 };
         if (rb.error) {
           if (rc.updated) await A.reload();
           throw new Error((rc.updated ? "カテゴリのみ反映済みです。支部名：" : "") + rb.error);
         }
         document.querySelector(".modal-bg")?.remove();
         await A.reload();
         A.showBulkResult({ title: "支部・カテゴリを整えました", summary: `カテゴリ${(rc && rc.updated) || 0}件・支部名${(rb && rb.updated) || 0}件を変更しました。`,
           check: "「選手」の一覧で、支部・カテゴリの表示を確かめてください。", backup: (rc && rc.backup) || (rb && rb.backup) });
       } catch (e) { toast("適用に失敗: " + e.message, "err"); applyBtn.disabled = null; }
     } }, total ? `適用する（計${total}件）` : "変更なし");
   openModal("支部・カテゴリを整える", body,
     h("div", { className: "flex gap-2", style: { alignItems: "center" } }, applyBtn,
       h("button", { className: "btn btn-ghost", style: { marginLeft: "auto" },
         onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる")));
 },

 // 空欄の支部・ふりがなを推測で補完する(プレビュー→行ごとに確認して適用)。
 // 支部=入力済みの選手の「所属→支部」多数決 / ふりがな=一般的な名字辞書の姓読み。
 // 推測は外れることがある(例: 小山内→こやま は誤り)ため、行ごとにチェックを外して除外できる。
 async openInferDialog() {
   let brs, furis;
   try {
     [brs, furis] = await Promise.all([
       api.post("/api/players/infer-branches", { dry_run: true }),
       api.post("/api/players/infer-furigana", { dry_run: true }),
     ]);
   } catch (e) { return toast("プレビューの取得に失敗: " + e.message, "err"); }
   const brCh = (brs && brs.changes) || [], fuCh = (furis && furis.changes) || [];
   const body = h("div", {});
   body.appendChild(h("div", { className: "text-sm text-sub mb-3", style: { lineHeight: "1.6" } },
     "空欄の項目だけを推測で埋めます(入力済みは変更しません)。支部は同じ所属の選手の支部から、ふりがなは一般的な名字の読みから推測します。推測なので誤りがあることがあります。チェックの付いた行だけを適用します（間違っている行はチェックを外してください／ふりがなは名字の読みのみ入ります）。"));
   // 各行にチェックボックスを付け、選択されたものだけ返す。行データに checkbox を保持。
   const buildSection = (title, changes, cols, emptyNote) => {
     const sec = h("div", { style: { marginBottom: "14px" } });
     const head = h("div", { style: { display: "flex", alignItems: "baseline", gap: "10px",
       borderBottom: "2px solid #1c1917", paddingBottom: "3px", marginBottom: "6px" } },
       h("span", { style: { fontWeight: 800, fontSize: "13px" } }, title + "（" + changes.length + "件）"));
     sec.appendChild(head);
     const rows = [];
     if (!changes.length) { sec.appendChild(h("div", { className: "text-sm text-sub" }, emptyNote || "推測できる項目はありませんでした")); return { sec, rows }; }
     const allCb = h("input", { type: "checkbox", checked: "" });
     head.appendChild(h("label", { style: { fontSize: "11.5px", color: "var(--sub)", marginLeft: "auto", cursor: "pointer" } },
       allCb, " すべて"));
     const list = h("div", { style: { maxHeight: "240px", overflowY: "auto", fontSize: "12.5px" } });
     changes.forEach(c => {
       const cb = h("input", { type: "checkbox", checked: "" });
       rows.push({ change: c, cb });
       list.appendChild(h("label", { style: { display: "flex", gap: "8px", alignItems: "baseline",
         padding: "2px 2px", borderBottom: "1px dashed #e2e0db", cursor: "pointer" } }, cb, ...cols(c)));
     });
     allCb.addEventListener("change", () => rows.forEach(r => { r.cb.checked = allCb.checked; }));
     sec.appendChild(list);
     return { sec, rows };
   };
   const brSec = buildSection("支部の推測補完（所属から）", brCh, (c) => [
     h("span", { style: { fontWeight: 700, minWidth: "104px" } }, c.name),
     h("span", { className: "text-sub", style: { flex: "1", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, c.team || "(所属なし)"),
     h("span", {}, "支部→ "), h("span", { style: { fontWeight: 700, color: "#c01526" } }, c.to)],
     "支部が入力済みの選手が少ないため、推測の元になる情報がありません（本番で支部を数名入力すると、同じ所属の選手へ広がります）。");
   const fuSec = buildSection("ふりがなの推測補完（名字辞書から）", fuCh, (c) => [
     h("span", { style: { fontWeight: 700, minWidth: "104px" } }, c.name),
     h("span", {}, "ふりがな→ "), h("span", { style: { fontWeight: 700, color: "#c01526" } }, c.to)]);
   body.appendChild(brSec.sec);
   body.appendChild(fuSec.sec);
   const total = brCh.length + fuCh.length;
   const applyBtn = h("button", { className: "btn", disabled: total ? null : "",
     onClick: async () => {
       const brSel = brSec.rows.filter(r => r.cb.checked).map(r => ({ id: r.change.id, to: r.change.to }));
       const fuSel = fuSec.rows.filter(r => r.cb.checked).map(r => ({ id: r.change.id, to: r.change.to }));
       if (!brSel.length && !fuSel.length) return toast("適用する行がありません（チェックを付けてください）", "err");
       applyBtn.disabled = "";
       try {
         const [rb, rf] = await Promise.all([
           brSel.length ? api.post("/api/players/apply-fill", { field: "branch", changes: brSel }) : Promise.resolve({ updated: 0 }),
           fuSel.length ? api.post("/api/players/apply-fill", { field: "furigana", changes: fuSel }) : Promise.resolve({ updated: 0 }),
         ]);
         document.querySelector(".modal-bg")?.remove();
         await A.reload();
         A.showBulkResult({ title: "空欄を補完しました", summary: `支部${(rb && rb.updated) || 0}件・ふりがな${(rf && rf.updated) || 0}件を補完しました。`,
           check: "「選手」の一覧で、補完した人の支部・ふりがなを確かめてください。", backup: (rb && rb.backup) || (rf && rf.backup) });
       } catch (e) { toast("補完に失敗: " + e.message, "err"); applyBtn.disabled = null; }
     } }, total ? "チェックした行を適用" : "補完できる項目なし");
   openModal("空欄を推測で補完", body,
     h("div", { className: "flex gap-2", style: { alignItems: "center" } }, applyBtn,
       h("button", { className: "btn btn-ghost", style: { marginLeft: "auto" },
         onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる")));
 },

 // 申込フォームに入力されたふりがなを、選手DBへ登録する(2026-12-02 オーナー指示)。
 // 照合は氏名(漢字)が一致する選手だけ。補完は選手DBのふりがなが空の人だけで、すでにある人は上書きしない
 // (食い違いは別に出して、行ごとに上書きを選ぶ)。同姓同名・読みが複数のものは一括から外し、個別に選ぶ。
 // 一括は「プレビュー → 確認 → 適用」。適用の直前に自動バックアップ。
 async openEntryFuriganaDialog() {
   let pv;
   try { pv = await api.post("/api/players/entry-furigana/preview", {}); }
   catch (e) { return toast("照合に失敗: " + e.message, "err"); }
   if (!pv || pv.error) return toast((pv && pv.error) || "照合に失敗しました", "err");
   const c = pv.counts || {};
   const fills = pv.fill || [], conflicts = pv.conflict || [], multis = pv.multi_reading || [], ambs = pv.ambiguous || [];
   const body = h("div", {});
   const close = () => document.querySelector(".modal-bg")?.remove();
   const sum = (txt, strong) => h("span", { style: { fontWeight: strong ? 800 : 500, marginRight: "14px", whiteSpace: "nowrap" } }, txt);
   body.appendChild(h("div", { className: "text-sm", style: { lineHeight: "1.9", marginBottom: "10px" } },
     h("div", { className: "text-sub", style: { marginBottom: "4px" } },
       "申込フォームのふりがなを、氏名(漢字)が同じ選手のふりがなとして登録します。選手DBにふりがながある人は変えません。"),
     sum("登録される " + (c.fill || 0) + "件", true), sum("食い違い " + (c.conflict || 0) + "件"),
     sum("対象外(同姓同名・読みが複数) " + ((c.ambiguous || 0) + (c.multi_reading || 0)) + "件"),
     sum("すでに一致 " + (c.match || 0) + "件"), sum("選手DBに該当なし " + (c.no_player || 0) + "件"),
     c.invalid ? sum("ひらがなにできない読み " + c.invalid + "件") : null));
   const head = (title, n, extra) => h("div", { style: { display: "flex", alignItems: "baseline", gap: "10px",
     borderBottom: "2px solid #1c1917", paddingBottom: "3px", margin: "14px 0 6px" } },
     h("span", { style: { fontWeight: 800, fontSize: "13px" } }, title + "(" + n + "件)"), extra || null);
   const rowStyle = { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap", padding: "5px 2px", borderBottom: "1px dashed #e2e0db", fontSize: "12.5px" };
   const nameSpan = (r) => h("span", { style: { fontWeight: 700, minWidth: "96px" } }, r.name);
   const teamSpan = (r) => h("span", { className: "text-sub", style: { minWidth: "80px" } }, r.team || "(所属なし)");
   const done = async (r, title) => {
     close(); await A.reload();
     A.showBulkResult({ title, summary: `登録${(r && r.updated) || 0}件・上書き${(r && r.overwritten) || 0}件・見送り${(r && r.skipped) || 0}件。`,
       check: "「選手」の一覧で、ふりがなを登録した人を確かめてください。", backup: r && r.backup });
   };
   const send = async (changes, title) => {
     try { await done(await api.post("/api/players/entry-furigana/apply", { changes }), title); }
     catch (e) { toast("登録に失敗: " + e.message, "err"); }
   };
   // 1) 一括で補完できる
   const fillRows = [];
   const applyAll = h("button", { type: "button", className: "btn", disabled: fills.length ? null : "" }, fills.length ? "チェックした行をまとめて登録" : "登録できる行なし");
   body.appendChild(head("補完できる(選手DBのふりがなが空)", fills.length));
   if (!fills.length) body.appendChild(h("div", { className: "text-sm text-sub" }, "まとめて登録できる行はありません。"));
   else {
     const allCb = h("input", { type: "checkbox", checked: "" });
     body.lastChild.appendChild(h("label", { style: { fontSize: "11.5px", color: "var(--sub)", marginLeft: "auto", cursor: "pointer" } }, allCb, " すべて"));
     const list = h("div", { style: { maxHeight: "240px", overflowY: "auto" } });
     fills.forEach(r => {
       const cb = h("input", { type: "checkbox", checked: "" }); fillRows.push({ r, cb });
       list.appendChild(h("label", { style: { ...rowStyle, cursor: "pointer" } }, cb, nameSpan(r), teamSpan(r),
         h("span", {}, "ふりがな→ "), h("span", { style: { fontWeight: 700, color: "#c01526" } }, r.to)));
     });
     allCb.addEventListener("change", () => fillRows.forEach(x => { x.cb.checked = allCb.checked; }));
     body.appendChild(list);
   }
   // 2) 読みが複数ある(個別)
   if (multis.length) {
     body.appendChild(head("申込どうしで読みが違う・個別に選ぶ", multis.length));
     multis.forEach(r => {
       const grp = "mr_" + r.player_id; let pick = r.variants[0].to;
       const radios = r.variants.map((v, i) => h("label", { style: { cursor: "pointer", marginRight: "8px" } },
         h("input", { type: "radio", name: grp, checked: i === 0 ? "" : null, onChange: () => { pick = v.to; } }), " " + v.to + "(" + v.n + "件)"));
       body.appendChild(h("div", { style: rowStyle }, nameSpan(r), teamSpan(r), ...radios,
         h("button", { type: "button", className: "btn btn-sm", style: { marginLeft: "auto" }, onClick: () => send([{ player_id: r.player_id, to: pick }], "ふりがなを登録しました") }, "この読みで登録")));
     });
   }
   // 3) 同姓同名(個別)
   if (ambs.length) {
     body.appendChild(head("同姓同名・個別に選ぶ(まとめては登録しません)", ambs.length));
     ambs.forEach((a, ai) => {
       let pid = "", to = a.variants[0].to;
       const pr = a.players.map(p => h("label", { style: { cursor: "pointer", marginRight: "10px" } },
         h("input", { type: "radio", name: "ap_" + ai, onChange: () => { pid = p.player_id; } }),
         " " + (p.team || "所属なし") + (p.current ? "(登録済み: " + p.current + ")" : "(ふりがな未登録)")));
       const vr = a.variants.map((v, i) => h("label", { style: { cursor: "pointer", marginRight: "8px" } },
         h("input", { type: "radio", name: "av_" + ai, checked: i === 0 ? "" : null, onChange: () => { to = v.to; } }), " " + v.to));
       body.appendChild(h("div", { style: rowStyle }, h("span", { style: { fontWeight: 700, minWidth: "96px" } }, a.name),
         h("span", {}, "どの選手: "), ...pr, h("span", {}, " 読み: "), ...vr,
         h("button", { type: "button", className: "btn btn-sm", style: { marginLeft: "auto" }, onClick: () => {
           if (!pid) return toast("どの選手かを選んでください", "err");
           send([{ player_id: pid, to }], "ふりがなを登録しました"); } }, "登録")));
     });
   }
   // 4) 食い違い(個別・上書きは明示)
   if (conflicts.length) {
     body.appendChild(head("食い違い・自動では上書きしません", conflicts.length));
     conflicts.forEach(r => {
       body.appendChild(h("div", { style: rowStyle }, nameSpan(r), teamSpan(r),
         h("span", {}, "選手DB: "), h("b", {}, r.current),
         ...r.variants.map(v => h("span", { style: { whiteSpace: "nowrap" } }, h("span", { className: "text-sub" }, " / 申込: "), h("b", {}, v.to),
           h("button", { type: "button", className: "btn btn-sm btn-ghost", style: { marginLeft: "6px" },
             onClick: () => send([{ player_id: r.player_id, to: v.to, overwrite: true }], "ふりがなを上書きしました") }, "この読みに上書き")))));
     });
   }
   // 一括適用: 確認のひと手間(同じ画面で「はい」を押すまで実行しない)
   const confirmBox = h("div", { style: { display: "none", marginTop: "12px", padding: "10px", background: "#faf7f2", border: "1px solid #e2e0db" } });
   applyAll.addEventListener("click", () => {
     const sel = fillRows.filter(x => x.cb.checked);
     if (!sel.length) return toast("登録する行がありません(チェックを付けてください)", "err");
     confirmBox.style.display = "block"; clear(confirmBox);
     confirmBox.appendChild(h("div", { style: { fontWeight: 700, marginBottom: "8px" } },
       `${sel.length}件のふりがなを選手DBへ登録します。実行前に自動でバックアップを取ります。よろしいですか?`));
     confirmBox.appendChild(h("div", { className: "flex gap-2" },
       h("button", { type: "button", className: "btn", onClick: (ev) => { ev.target.disabled = true;
         send(sel.map(x => ({ player_id: x.r.player_id, to: x.r.to })), "ふりがなを登録しました"); } }, "はい、登録する"),
       h("button", { type: "button", className: "btn btn-ghost", onClick: () => { confirmBox.style.display = "none"; } }, "戻る")));
   });
   body.appendChild(confirmBox);
   openModal("申込のふりがなを選手DBへ登録", body,
     h("div", { className: "flex gap-2", style: { alignItems: "center" } }, applyAll,
       h("button", { className: "btn btn-ghost", style: { marginLeft: "auto" }, onClick: close }, "閉じる")));
 },

 async openTeamBranchDialog() {
   let data;
   try { data = await api.get("/api/players/teams-without-branch"); }
   catch (e) { return toast("未設定チームを取得できません: " + e.message, "err"); }
   if (data.error || !Array.isArray(data.teams)) return toast(data.error || "未設定チームを取得できません", "err");
   const teams = data.teams || [];
   const body = h("div", {});
   body.appendChild(h("p", { className: "text-sm text-sub mb-3" },
     `支部が空欄の選手がいるチーム ${teams.length}件。支部を入力したチームだけ登録します。登録済みの支部は変更しません。`));
   if (!teams.length) return openModal("チームごとに支部を登録", body, null, { trapFocus: true });
   const search = h("input", { className: "input", type: "search", placeholder: "チーム名で絞り込む",
     "aria-label": "チーム名で絞り込む", style: { width: "100%", marginBottom: "10px" } });
   const common = h("input", { className: "input", type: "text", placeholder: "選んだチームの支部名",
     "aria-label": "選んだチームに入力する支部名", list: "teamBranchNames", style: { flex: "1", minWidth: "150px" } });
   const options = h("datalist", { id: "teamBranchNames" },
     (data.branch_options || []).map(name => h("option", { value: name })));
   const list = h("div", { style: { maxHeight: "48vh", overflowY: "auto", borderTop: "1px solid var(--border)",
     borderBottom: "1px solid var(--border)", background: "#fff" } });
   const previewNote = h("div", { role: "status", "aria-live": "polite", className: "text-sm text-sub",
     style: { marginTop: "10px", lineHeight: "1.6" } }, "支部名を入力し、変更内容を確認してください。");
   const previewList = h("div", { "aria-label": "登録する支部名の確認", style: { display: "none", maxHeight: "150px",
     overflowY: "auto", marginTop: "8px", padding: "8px", background: "var(--surface, #f5f6f7)", fontSize: "13px" } });
   let preview = null, previewInput = "";
   const save = h("button", { className: "btn", disabled: "" }, "一括登録");
   const invalidate = () => { preview = null; previewInput = ""; save.disabled = true; previewList.style.display = "none";
     previewNote.textContent = "入力内容を変更しました。もう一度確認してください。"; };
   const entries = teams.map(t => {
     const check = h("input", { type: "checkbox", "aria-label": `${t.team}を一括入力の対象にする` });
     const branch = h("input", { className: "input input-sm", type: "text", list: "teamBranchNames",
       "aria-label": `${t.team}の支部名`, placeholder: "支部名", style: { width: "min(100%, 170px)" }, onInput: invalidate });
     const row = h("div", { style: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center",
       padding: "9px 4px", borderBottom: "1px solid var(--border)" } },
       h("label", { style: { display: "flex", gap: "8px", alignItems: "center", flex: "1 1 180px", minWidth: "0" } },
         check, h("span", { style: { overflowWrap: "anywhere" } }, t.team,
           h("small", { className: "text-sub", style: { marginLeft: "6px" } }, `${t.missing}人`))),
       branch);
     if (t.existing_branches.length) row.appendChild(h("small", { className: "text-sub", style: { width: "100%", paddingLeft: "28px" } },
       "登録済み: " + t.existing_branches.join("・")));
     list.appendChild(row);
     return { team: t.team, missing: t.missing, row, check, branch };
   });
   search.addEventListener("input", () => {
     const q = search.value.trim().toLowerCase();
     entries.forEach(e => { e.row.style.display = q && !e.team.toLowerCase().includes(q) ? "none" : "flex"; });
   });
   const selectVisible = h("button", { className: "btn btn-sm btn-ghost", type: "button", onClick: () => {
     entries.filter(e => e.row.style.display !== "none").forEach(e => { e.check.checked = true; });
   } }, "表示中を選択");
   const applyCommon = h("button", { className: "btn btn-sm btn-ghost", type: "button", onClick: () => {
     if (!common.value.trim()) return toast("支部名を入力してください", "err");
     const selected = entries.filter(e => e.check.checked);
     if (!selected.length) return toast("チームを選択してください", "err");
     selected.forEach(e => { e.branch.value = common.value.trim(); });
     invalidate();
   } }, "選択チームへ入力");
   const collect = () => entries.filter(e => e.branch.value.trim())
     .map(e => ({ team: e.team, branch: e.branch.value.trim(), expected_missing: e.missing }));
   const check = h("button", { className: "btn btn-ghost", type: "button", onClick: async () => {
     const changes = collect();
     if (!changes.length) return toast("支部名を入力したチームがありません", "err");
     check.disabled = true;
     try {
       const result = await api.post("/api/players/branches-by-team", { dry_run: true, changes });
       if (result.error) throw new Error(result.error);
       preview = result;
       previewInput = JSON.stringify(changes);
       previewNote.textContent = `${result.teams.length}チーム・${result.affected}人の空欄に支部を登録します。入力済みの支部は保持します。`;
       previewList.replaceChildren(...result.teams.map(t => h("div", {}, `${t.team}: ${t.branch}（${t.affected}人）`)));
       previewList.style.display = "block";
       save.disabled = false;
     } catch (e) { toast("確認できません: " + e.message, "err"); }
     finally { check.disabled = false; }
   } }, "変更内容を確認");
   save.addEventListener("click", async () => {
     const changes = collect();
     if (!preview || previewInput !== JSON.stringify(changes)) return invalidate();
     save.disabled = true;
     try {
       const result = await api.post("/api/players/branches-by-team", { changes });
       if (result.error) throw new Error(result.error);
       bg.remove();
       await A.reload();
       A.showBulkResult({ title: "支部を登録しました", summary: `${result.teams.length}チーム・${result.updated}人を更新しました。`,
         check: "選手一覧の支部表示を確認してください。", backup: result.backup });
     } catch (e) { toast("登録できません: " + e.message, "err"); invalidate(); }
   });
   body.append(search, h("div", { className: "flex gap-2 mb-3", style: { flexWrap: "wrap", alignItems: "center" } },
     selectVisible, common, applyCommon), options, list, previewNote, previewList);
   const foot = h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } }, check, save);
   const bg = openModal("チームごとに支部を登録", body, foot, { size: "lg", trapFocus: true });
 },

 newPlayer() { A.editPlayer(null); },

 // 申込一覧から、未連携の選手を選手DBに連携する(検索して選ぶ or 新規登録して連携)。
 // entrant=対象の申込, isPartner=ダブルスの相方側か, reload=一覧再描画関数。
 async openEntrantLinkDialog(entrant, isPartner, reload) {
   const name = isPartner ? (entrant.partner_name || "") : (entrant.p1_name || entrant.name || "");
   const team = isPartner ? (entrant.partner_team || "") : (entrant.team || "");
   const furi = isPartner ? (entrant.partner_furigana || "") : (entrant.furigana || "");
   const link = async (playerId) => {
     try {
       const r = await api.put(`/api/entrants/${entrant.id}/link`, { player_id: playerId, is_partner: isPartner });
       if (r && r.error) return toast(r.error, "err");
       toast("選手DBに連携しました", "ok");
       document.querySelector(".modal-bg")?.remove();
       if (typeof reload === "function") await reload();
     } catch (e) { toast("連携に失敗: " + e.message, "err"); }
   };
   // 選手DB一覧を取得(氏名/所属/ふりがなで絞り込み)
   let players = [];
   try {
     const list = await api.get("/api/players");
     players = Array.isArray(list) ? list : (list && list.players) || [];
   } catch (e) {}
   const listBox = h("div", { style: { maxHeight: "300px", overflow: "auto", border: "1px solid var(--border)",
     borderRadius: "6px", marginTop: "6px", background: "#fff" } });
   const searchInput = h("input", { className: "input", placeholder: "氏名・所属・ふりがなで絞り込み…", value: name });
   const renderList = () => {
     const q = (searchInput.value || "").trim().toLowerCase();
     clear(listBox);
     const items = (q ? players.filter(p => [(p.name || ""), (p.team || ""), (p.furigana || "")].join(" ").toLowerCase().includes(q)) : players).slice(0, 60);
     if (!items.length) { listBox.appendChild(h("div", { style: { padding: "12px", color: "var(--sub)" } }, "該当する選手がいません。下の「新規登録して連携」で追加できます。")); return; }
     items.forEach(p => {
       const row = h("div", { style: { display: "flex", alignItems: "center", gap: "8px", padding: "8px 10px",
         borderBottom: "1px solid #f1f5f9", cursor: "pointer" }, onClick: () => link(p.id) },
         h("span", { style: { fontWeight: 600, flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, p.name || "（無名）"),
         p.furigana ? h("span", { className: "text-xs text-sub" }, p.furigana) : null,
         p.team ? h("span", { className: "text-xs text-sub" }, TT.playerTeamLabel(p)) : null);
       row.addEventListener("mouseenter", () => row.style.background = "#f3f4f6");
       row.addEventListener("mouseleave", () => row.style.background = "");
       listBox.appendChild(row);
     });
   };
   searchInput.addEventListener("input", renderList);
   renderList();
   const newBtn = h("button", { className: "btn",
     title: "この申込の氏名・所属で選手DBに新規登録し、そのまま連携します",
     onClick: async () => {
       if (!name) return toast("氏名がありません", "err");
       let np;
       try { np = await api.post("/api/players", { name, team, furigana: furi, gender: entrant.gender || "male", branch: (isPartner ? entrant.partner_region : entrant.region) || "" }); }
       catch (e) { return toast("新規登録に失敗: " + e.message, "err"); }
       if (!np || np.error || !np.id) return toast((np && np.error) || "新規登録に失敗しました", "err");
       await link(np.id);
     } }, "新規登録して連携");
   const body = h("div", {},
     h("div", { className: "text-sm text-sub", style: { marginBottom: "8px", lineHeight: "1.6" } },
       "「", h("b", {}, name || "(氏名なし)"), "」", team ? "（" + team + "）" : "", " を選手データベースに連携します。既存の選手を選ぶか、いなければ新規登録してください。"),
     window.KTTARecordHistory?.create("entrant", entrant.id),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手を検索"), searchInput),
     listBox);
   openModal("選手DBに連携" + (isPartner ? "（相方）" : ""), body,
     h("div", { className: "flex gap-2", style: { alignItems: "center" } }, newBtn,
       h("button", { className: "btn btn-ghost", style: { marginLeft: "auto" },
         onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる")));
 },

 // 所属名の候補を探し、元の表記と統一先を確認してから変更する。
 async openRenameTeamDialog() {
   const trigger = document.activeElement;
   if (!(await A.ensureOwner())) return;
   const fromIn = h("input", { className: "input", id: "rtFrom", list: "rtTeamList", "aria-describedby": "rtPreview" });
   const toIn = h("input", { className: "input", id: "rtTo", list: "rtTeamList", "aria-describedby": "rtPreview" });
   const teams = h("datalist", { id: "rtTeamList" });
   const suggestions = h("div", { "aria-busy": "true" });
   const preview = h("div", { id: "rtPreview", className: "rt-preview text-sm", role: "status" }, "変更前と統一先を入力してください。");
   const applyBtn = h("button", { type: "button", className: "btn", disabled: "" }, "統一する");
   let selectedFrom = null, selectedTo = null;
   let timer, request = 0, confirmed = null, applying = false;

   const updatePreview = (delay = 0, reveal = false) => {
     clearTimeout(timer);
     const current = ++request;
     confirmed = null;
     applyBtn.disabled = true;
     const from = selectedFrom ?? fromIn.value.trim(), to = selectedTo ?? toIn.value.trim();
     if (!from || !to || from === to) {
       preview.textContent = from && to ? "変更前と統一先が同じです。" : "変更前と統一先を入力してください。";
       return;
     }
     const names = { from, to, exact: true };
     preview.textContent = "対象件数を確認しています。";
     timer = setTimeout(async () => {
       const r = await api.post("/api/players/rename-team", { ...names, dry_run: true }).catch(() => null);
       if (!preview.isConnected || current !== request) return;
       if (!r?.ok || !r.total) {
         preview.textContent = r?.error || (r?.ok ? "変更前の所属名に該当する登録がありません。" : "対象件数を確認できませんでした。");
         if (reveal) preview.scrollIntoView({ block: "nearest" });
         return;
       }
       confirmed = names;
       preview.replaceChildren(h("b", {}, "「", from, "」から「", to, "」に統一"),
         h("div", {}, "選手 " + r.counts.players + "名、参加記録 " + (r.counts.entrants + r.counts.partners) +
           "件、所属履歴 " + r.counts.affiliations + "件（計 " + r.total + "件）"));
       applyBtn.disabled = false;
       if (reveal) preview.scrollIntoView({ block: "nearest" });
     }, delay);
   };
   fromIn.addEventListener("input", () => { selectedFrom = null; updatePreview(250); });
   toIn.addEventListener("input", () => { selectedTo = null; updatePreview(250); });
   const close = () => {
     bg.remove();
     if (trigger?.isConnected) trigger.focus({ preventScroll: true });
   };
   const closeBtn = h("button", { type: "button", className: "btn btn-ghost", style: { marginLeft: "auto" }, onClick: close }, "閉じる");
   applyBtn.addEventListener("click", async () => {
     if (!confirmed || applying) return;
     applying = true;
     applyBtn.disabled = closeBtn.disabled = fromIn.disabled = toIn.disabled = true;
     suggestions.inert = true;
     preview.textContent = "所属名を統一しています。";
     const r = await api.post("/api/players/rename-team", confirmed).catch(() => null);
     if (!r?.ok) {
       applying = false;
       applyBtn.disabled = closeBtn.disabled = fromIn.disabled = toIn.disabled = false;
       suggestions.inert = false;
       preview.textContent = r?.error || "統一できませんでした。";
       return;
     }
     close();
     await A.reload();
     A.showBulkResult({ title: "所属名を統一しました", summary: "選手 " + r.counts.players + "名を含む計 " + r.total + "件を統一しました。",
       check: "選手一覧で統一後の所属名を確認できます。", backup: r.backup });
   });
   const body = h("div", {},
     h("h3", { id: "rtCandidatesTitle", className: "rt-candidate-title" }, "統合候補"),
     h("p", { className: "text-sm text-sub" }, "全角・半角や空白、学校名の略記などの表記ゆれを、登録選手数が多い順に表示します。"),
     h("p", { className: "text-sm text-sub", id: "rtCandidatesStatus", role: "status" }, "候補を読み込んでいます。"),
     suggestions,
     h("div", { className: "field" }, h("label", { className: "field-label", for: "rtFrom" }, "変更前の所属名"), fromIn),
     h("div", { className: "field" }, h("label", { className: "field-label", for: "rtTo" }, "統一先の所属名"), toIn),
     teams, preview);
   const bg = openModal("所属名を統一", body, h("div", { className: "flex gap-2" }, applyBtn, closeBtn),
     { trapFocus: true, canDismiss: () => !applying });
   bg.classList.add("rt-dialog");
   const result = await api.get("/api/players/rename-team/candidates").catch(() => null);
   if (!bg.isConnected) return;
   suggestions.setAttribute("aria-busy", "false");
   const status = body.querySelector("#rtCandidatesStatus");
   if (!Array.isArray(result?.groups)) {
     status.textContent = result?.error || "候補を取得できませんでした。";
     return;
   }
   teams.replaceChildren(...result.teams.map(name => h("option", { value: name })));
   status.textContent = result.groups.length ? result.groups.length + "組の候補" : "統合候補はありません。";
   if (!result.groups.length) return;
   const count = item => h("span", { className: "rt-candidate-count text-sm" }, item.players + "名");
   const groups = h("ul", { className: "rt-candidate-groups", "aria-labelledby": "rtCandidatesTitle" });
   for (const [first, ...other] of result.groups) {
     const target = h("div", { className: "rt-candidate-row" },
       h("strong", { className: "rt-candidate-name" }, first.name), count(first),
       h("span", { className: "text-sm text-sub" }, "統一先候補"));
     const variants = other.map(item => {
       const select = h("button", { type: "button", className: "btn btn-ghost btn-sm",
         "aria-label": "「" + item.name + "」を「" + first.name + "」に統一する内容を確認",
         onClick: () => {
           fromIn.value = selectedFrom = item.name;
           toIn.value = selectedTo = first.name;
           updatePreview(0, true);
         } }, "内容を確認");
       return h("li", { className: "rt-candidate-row" }, h("span", { className: "rt-candidate-name" }, item.name), count(item), select);
     });
     groups.append(h("li", {}, target, h("ul", { className: "rt-candidate-variants" }, variants)));
   }
   suggestions.append(groups);
 },

 // 所属名の一括統一(オーナーのみ): 一覧(CSV/Excel)を読み込む → 内容を確認(何も変わらない) → 適用。
 // 適用の直前に自動でバックアップ。全体が1つの取引(途中で失敗したら全体を戻す)。所属履歴は表記だけを直す。
 async openBulkRenameTeamsDialog() {
   if (!(await A.ensureOwner())) return;
   const file = h("input", { type: "file", accept: ".csv,.xlsx,.xls,text/csv", id: "brtFile", style: { maxWidth: "100%" } });
   const out = h("div", { style: { marginTop: "12px" } });
   const applyBtn = h("button", { className: "btn", disabled: "" }, "適用する");
   let pairs = null, bg = null;
   const ST = { rename: ["変更する", "#16a34a"], merge: ["統合になる", "#b45309"], same: ["同じ(変更なし)", "#78716c"], missing: ["見つからない", "#dc2626"], chain: ["連鎖(実行しない)", "#dc2626"], dup: ["重複(実行しない)", "#dc2626"], invalid: ["空欄(実行しない)", "#dc2626"] };
   const render = (r) => {
     const sm = r.summary;
     out.replaceChildren(
       h("p", { style: { margin: "0 0 8px", fontWeight: 700, lineHeight: 1.7 } }, `読み込み ${sm.rows} 行 → 適用する ${sm.apply} 組・選手 ${sm.players} 名・計 ${sm.total} 件`),
       h("p", { className: "text-sm text-sub", style: { margin: "0 0 8px", lineHeight: 1.7 } },
         `変更する ${sm.rename} 組 / 統合になる ${sm.merge} 組 / 変更なし ${sm.same} 組 / 見つからない ${sm.missing} 組 / 連鎖 ${sm.chain} 組 / 重複 ${sm.dup} 組 / 空欄 ${sm.invalid} 組。「統合になる」は、変更後の所属名がすでにあるものです(実行はされます)。`),
       h("div", { style: { maxHeight: "45vh", overflow: "auto", border: "1px solid var(--st-line, #ddd)" } },
         h("table", { className: "bulk-preview" },
           h("thead", {}, h("tr", {}, ...["変更前", "変更後", "判定", "選手", "計"].map(x => h("th", {}, x)))),
           h("tbody", {}, ...r.rows.map(x => h("tr", {},
             h("td", {}, x.from), h("td", {}, x.to),
             h("td", { style: { color: (ST[x.status] || ["", "#000"])[1], fontWeight: 700 }, title: x.note || "" }, (ST[x.status] || [x.status])[0]),
             h("td", {}, String(x.counts.players)), h("td", {}, String(x.total))))))),
       h("p", { className: "text-xs text-sub", style: { margin: "10px 0 0", lineHeight: 1.7 } },
         "ここでは何も変わりません。「適用する」を押すと、直前に自動でバックアップを取り(取れなければ実行しません)、全体を1回の処理で変更します。所属の履歴は表記だけが直り、所属の追加・削除・期間は変わりません。"));
     applyBtn.disabled = sm.apply ? null : "";
     applyBtn.textContent = sm.apply ? `適用する(${sm.apply}組)` : "適用するものがありません";
   };
   file.addEventListener("change", async () => {
     const f = file.files && file.files[0];
     if (!f) return;
     out.replaceChildren(h("p", { className: "text-sm text-sub" }, "読み込んでいます…")); applyBtn.disabled = ""; pairs = null;
     try {
       const hd = A._ownerHeaders({ "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(f.name) });
       const rd = await fetch("/api/players/rename-teams/read", { method: "POST", headers: hd, body: await f.arrayBuffer() });
       const j = await rd.json().catch(() => ({}));
       if (!rd.ok || j.error) { out.replaceChildren(h("p", { style: { color: "#dc2626" } }, j.error || "読み込めませんでした")); return; }
       pairs = j.pairs.map(x => ({ from: x.from, to: x.to }));
       const pv = (await A.ownerFetch("/api/players/rename-teams", { method: "POST", body: { pairs, dry_run: true } })).json || {};
       if (pv.error) { out.replaceChildren(h("p", { style: { color: "#dc2626" } }, pv.error)); return; }
       render(pv);
     } catch (e) { out.replaceChildren(h("p", { style: { color: "#dc2626" } }, "確認に失敗: " + e.message)); }
   });
   applyBtn.addEventListener("click", async () => {
     if (!pairs) return;
     applyBtn.disabled = ""; applyBtn.textContent = "実行しています…";
     try {
       const rr = await A.ownerFetch("/api/players/rename-teams", { method: "POST", body: { pairs } });
       const r = rr.json || {};
       if (!rr.ok || r.error) { toast(r.error || "適用できませんでした(何も変更していません)", "err"); applyBtn.disabled = null; applyBtn.textContent = "適用する"; return; }
       bg && bg.remove();
       await A.reload();
       A.showBulkResult({ title: "所属名を一括で統一しました", summary: `${r.applied}組・選手${r.summary.players}名(計${r.summary.total}件)を統一しました。`,
         check: "「選手」の一覧と公開ページ(/players)で、統一後の所属名になっていることを確かめてください。", backup: r.backup });
     } catch (e) { toast("適用に失敗: " + e.message, "err"); applyBtn.disabled = null; applyBtn.textContent = "適用する"; }
   });
   const body = h("div", {},
     h("div", { className: "text-sm text-sub", style: { marginBottom: "10px", lineHeight: 1.7 } },
       "「変更前」「変更後」の2列がある一覧(CSVまたはExcel)を選びます。他の列(順・人数など)があっても構いません。先に内容を確認でき、確認の間は何も変わりません。"),
     file, out);
   bg = openModal("所属名を一覧で一括統一", body,
     h("div", { className: "flex gap-2", style: { alignItems: "center" } }, applyBtn,
       h("button", { className: "btn btn-ghost", style: { marginLeft: "auto" }, onClick: () => bg.remove() }, "閉じる")), { size: "lg" });
 },

 // 支部のドロップダウン(道内/道外のグループ)。素の地名(釧路・秋田)で統一=normalizeShibuNameと整合。
 // 一覧に無い既存値は保持し、「その他(直接入力)」で新しい支部も入れられる(値の取得は A._branchValue)。
 _branchSelectEl(current) {
   current = (current || "").trim();
   const hok = TT.HOKKAIDO_BRANCHES || [];
   const dgai = TT.DOUKAI_BRANCHES || [];
   const known = new Set([...hok, ...dgai]);
   const sel = h("select", { className: "input", id: "plBranch" },
     h("option", { value: "", selected: current ? null : "" }, "（未設定）"),
     h("optgroup", { label: "北海道の支部" },
       ...hok.map(b => h("option", { value: b, selected: current === b ? "" : null }, b))),
     h("optgroup", { label: "道外の支部" },
       ...dgai.map(b => h("option", { value: b, selected: current === b ? "" : null }, b))),
     // 一覧に無い既存値(旧「○○支部」表記など)はそのまま選べるよう退避オプションに残す
     (current && !known.has(current))
       ? h("optgroup", { label: "現在の値" }, h("option", { value: current, selected: "" }, current)) : null,
     h("option", { value: "__other__" }, "その他（直接入力）…"));
   // 「その他」を選ぶと自由入力欄を表示する(支部が一覧に無い特殊ケース用)
   const other = h("input", { className: "input", id: "plBranchOther", placeholder: "支部名を直接入力",
     style: { marginTop: "6px", display: "none" } });
   sel.addEventListener("change", () => {
     const on = sel.value === "__other__";
     other.style.display = on ? "block" : "none";
     if (on) other.focus();
   });
   return h("div", {}, sel, other);
 },
 // 支部欄の確定値: 「その他」選択時は自由入力欄、それ以外は select の値。
 _branchValue() {
   const sel = document.getElementById("plBranch");
   if (sel && sel.value === "__other__") return (document.getElementById("plBranchOther") || {}).value?.trim() || "";
   return sel ? sel.value.trim() : "";
 },

 async editPlayer(p, historySearch="") {
 const isNew = !p;
 const roster = A.loadList("players");
 // 既存選手は入賞歴・戦績込みのフルデータを取得
 let opponents = [];
 if (!isNew && p.id) {
   try {
     const full = await api.get("/api/players/" + p.id);
     if (full && !full.error) p = full;
   } catch (e) { /* フォールバック: 一覧データのまま */ }
   // 対戦相手別の成績(H2H)。運営照会用に選手詳細へ(閲覧の公開版と同じ集計)。
   try { opponents = (await api.get("/api/public/players/" + p.id + "/opponents")) || []; } catch (e) { opponents = []; }
 }
 if (!isNew && !p.name) {
   p = A.state.players.find(row => row.id === p.id) || p;
   if (!p.name) return toast("選手の詳細を読み込めませんでした。もう一度開いてください", "err");
 }
 p = p || { name: "", team: "", branch: "", gender: "male", note: "" };
 const teamList = h("datalist", { id: "plTeamList" });
 const updateTeams = () => {
   const teams = [...new Set(A.state.players.map(row => (row.team || "").trim()).filter(Boolean))];
   teamList.replaceChildren(...teams.sort((a, b) => a.localeCompare(b, "ja")).map(team => h("option", { value: team })));
 };
 updateTeams();
 const achievements = p.achievements || [];
 const wins = p.match_wins || 0;
 const losses = p.match_losses || 0;
 const totalM = wins + losses;
 const winRate = totalM > 0 ? Math.round((wins / totalM) * 100) : 0;
 const body = h("div", {},
 !isNew ? h("div", { className: "field" },
 h("label", { className: "field-label", for: "plPlayerNo" }, "選手ID（6桁）"),
 h("input", { className: "input", id: "plPlayerNo", value: p.player_no || "未付与", readonly: true })) : null,
 !isNew ? window.KTTARecordHistory?.create("player", p.id) : null,
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "氏名 *"),
 h("input", { className: "input", id: "plName", value: p.name })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ふりがな"),
 h("input", { className: "input", id: "plFuri", value: p.furigana || "",
   placeholder: "例: やまだ たろう" })),
 ),
 !isNew ? h("div", { className: "field" },
   h("button", { type: "button", className: "btn btn-ghost", onClick: () => A.openManualMerge(p) }, "この選手と別の登録を統合")) : null,
 !isNew ? h("section", {className:"field", "aria-labelledby":"playerAppearancesTitle"},
   h("h3", {className:"field-label", id:"playerAppearancesTitle"}, "通算の大会出場回数"),
   h("p", {}, h("strong", {className:"num"}, String(p.appearances || 0)), " 回"),
   p.tournament_appearances?.by_tournament.length ? h("details", {className:"player-appearances"},
     h("summary", {}, "大会別の出場回数"),
     h("dl", {}, p.tournament_appearances.by_tournament.map(t => h("div", {},
       h("dt", {}, t.label), h("dd", {className:"num"}, t.count + " 回"))))) : null) : null,
 A.entryOnly && !isNew ? A._matchHistoryField(p.id,historySearch,p.name) : null,
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "所属チーム"),
 h("input", { className: "input", id: "plTeam", value: p.team || "",
   placeholder: "例: ○○高校 / □□クラブ", list: "plTeamList" }),
 teamList,
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "支部 (任意)"),
 A._branchSelectEl(p.branch || ""),
 ),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "性別"),
 h("select", { className: "input", id: "plGender" },
 h("option", { value: "", selected: !["male","female"].includes(p.gender) ? "" : null }, "未設定"),
 h("option", { value: "male", selected: p.gender === "male" ? "" : null }, "男子"),
 h("option", { value: "female", selected: p.gender === "female" ? "" : null }, "女子"),
 )),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "カテゴリ"),
 h("select", { className: "input", id: "plCategory" },
 ...CATS.map(c => h("option", { value: c.v,
   selected: (p.category || "general") === c.v ? "" : null }, c.l)),
 )),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "備考"),
 h("textarea", { id: "plNote", rows: 2 }, p.note || "")),

 // ─── 所属履歴 (#298): players.team は現所属キャッシュ、正本はこの履歴 ───
 !isNew ? h("div", { className: "field" },
 h("label", { className: "field-label" }, "所属履歴 (現所属＝緑・複数可。クラブ変更/卒業は「締める」で履歴化)"),
 h("div", { className: "ach-list", id: "affList" },
   h("div", { style: { fontSize: "12px", color: "#a8a29e", padding: "6px" } }, "読込中...")),
 h("div", { style: { display: "grid",
   gridTemplateColumns: "1fr 96px 140px auto", gap: "5px", marginTop: "6px", alignItems: "center" } },
 h("input", { className: "input", id: "affTeam", placeholder: "所属(団体名)", list: "plTeamList",
   style: { padding: "6px", fontSize: "12px" } }),
 h("select", { className: "input", id: "affKind", style: { padding: "6px", fontSize: "12px" } },
   h("option", { value: "" }, "種別 未指定"),
   h("option", { value: "elementary" }, "小学"),
   h("option", { value: "middle" }, "中学"),
   h("option", { value: "high" }, "高校"),
   h("option", { value: "university" }, "大学"),
   h("option", { value: "general" }, "一般"),
   h("option", { value: "club" }, "クラブ")),
 h("input", { className: "input", id: "affStart", type: "date", title: "開始日(任意)",
   style: { padding: "6px", fontSize: "12px" } }),
 h("button", { className: "btn btn-sm", type: "button",
   style: { padding: "6px 10px", fontSize: "12px" },
   onClick: () => A._addAffiliation(p.id) }, "追加")),
 h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "※「追加」で即保存。種別は未指定なら所属名から自動推定。過去大会は当時の所属で表示されます")) :
 h("div", { className: "text-xs text-sub",
   style: { padding: "8px", background: "#f8fafc", borderRadius: "6px" } },
   "所属履歴は、選手を保存してから登録できます"),

 // ─── 通算戦績 (読み取り専用・自動集計) ───
 !A.entryOnly && !isNew && totalM > 0 ? h("div", { className: "field" },
 h("label", { className: "field-label" }, "通算戦績 (試合データから自動集計)"),
 h("div", { style: { display: "flex", gap: "10px", alignItems: "center",
   padding: "10px 12px", background: "#f8fafc", borderRadius: "6px" } },
 h("span", { style: { color: "#15803d", fontWeight: "700", fontSize: "15px" } }, wins + "勝"),
 h("span", { style: { color: "#b91c1c", fontWeight: "700", fontSize: "15px" } }, losses + "敗"),
 h("span", { style: { color: "#475569", fontSize: "13px" } }, "勝率 " + winRate + "%"),
 h("div", { style: { flex: 1, height: "8px", background: "#fee2e2",
   borderRadius: "4px", overflow: "hidden" } },
   h("div", { style: { width: winRate + "%", height: "100%",
     background: "var(--state-done)" } })),
 )) : null,

 A.entryOnly ? null :
 // ─── 大会レベル別 戦績 (地区・市民/オープンのみ) ───
 // 全道/全国は選手DBの戦績に出さない(オーナー方針・地区のみ)。データ層 getPlayerLevelStats も
 // NOT IN ('hokkaido','national') で除外済みのため、national/hokkaido は常に空=描画され得ないデッド
 // だった。表示側の levels からも撤去してデータ層と一致させる(2026-07-18)。
 (() => {
   const ls = p.level_stats || {};
   const levels = [["district","地区・市民","#2563eb"],["other","オープン","#15803d"]];
   const rows = levels.filter(([k]) => ls[k] && (ls[k].wins + ls[k].losses) > 0);
   if (!rows.length) return null;
   return h("div", { className: "field" },
     h("label", { className: "field-label" }, "大会レベル別 戦績"),
     h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
       ...rows.map(([k, label, color]) => h("div", { style: { display: "flex",
         alignItems: "center", gap: "8px", fontSize: "13px" } },
         h("span", { style: { minWidth: "84px", fontWeight: "700", color } }, label),
         h("span", { className: "win-badge" }, ls[k].wins + "勝"),
         h("span", { className: "loss-badge" }, ls[k].losses + "敗")))),
   );
 })(),

 // ─── 統合された旧登録名 (former_names) ───
 // この選手に統合された旧登録の氏名(再帰CTE)。過去大会の紙面・旧表記との照合用。運営が確認できるよう
 // 選手詳細に表示する(統合の取り消しはオーナーの「選手マージ履歴」から)。
 (p.former_names && p.former_names.length) ? h("div", { className: "field" },
   h("label", { className: "field-label" }, "統合された旧登録名"),
   h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } },
     ...p.former_names.map(nm => h("span", { style: { fontSize: "12px", padding: "3px 9px",
       background: "#f1f5f9", color: "#475569", borderRadius: "10px", fontWeight: 600 } }, nm))),
   h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
     "この選手に統合された旧登録の氏名です（過去大会・旧表記との照合用）。統合の取り消しはオーナーの「選手マージ履歴」から。")) : null,
 !isNew ? h("section", { className: "field" }, h("h3", { className: "field-label" }, "改姓・氏名補完の記録（管理用）"),
   ...(p.identity_history || []).map(item => h("p", { className: "text-sm" },
     `${item.kind === "surname_change" ? "改姓" : item.kind === "name_completion" ? "氏名補完" : "重複・表記違い"}：${item.old_name} → ${item.new_name}`,
     h("br"), `変更日：${item.changed_on || "不明"} ／ 記録：${item.recorded_at} ／ 担当：${item.operator || "未記録"}${item.undone_at ? " ／ 取消済：" + item.undone_at : ""}`))) : null,

 // ─── 対戦相手別の成績 (H2H・運営照会用) ───
 (!A.entryOnly && opponents && opponents.length) ? h("div", { className: "field" },
   h("label", { className: "field-label" }, "対戦相手別の成績 (" + opponents.length + "名)"),
   h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", maxHeight: "220px", overflow: "auto" } },
     ...opponents.map(o => h("div", { style: { display: "flex", justifyContent: "space-between",
       alignItems: "center", fontSize: "13px", padding: "4px 8px", background: "#f8fafc", borderRadius: "6px" } },
       h("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
         o.name, o.team ? h("span", { style: { color: "#94a3b8", fontSize: "11px", marginLeft: "4px" } }, "(" + o.team + ")") : null),
       h("span", { style: { fontWeight: 700, whiteSpace: "nowrap", marginLeft: "8px" } },
         h("span", { style: { color: "#15803d" } }, o.wins + "勝"),
         h("span", { style: { color: "#94a3b8", margin: "0 2px" } }, "-"),
         h("span", { style: { color: "#b91c1c" } }, o.losses + "敗"))))) ) : null,

 // ─── 入賞歴 (achievements) ───
 A.entryOnly ? null : !isNew ? h("div", { className: "field" },
 h("label", { className: "field-label" }, "入賞歴 / 戦績"),
 h("div", { className: "ach-list", id: "achList" },
   ...(achievements.length
     ? achievements.map(a => A._renderAchItem(p.id, a))
     : [h("div", { style: { fontSize: "12px", color: "#a8a29e", padding: "6px" } },
         "入賞歴がまだ登録されていません")])),
 // 追加フォーム
 h("div", { style: { display: "grid",
   gridTemplateColumns: "70px 1fr 1fr 90px auto", gap: "5px", marginTop: "6px",
   alignItems: "center" } },
 h("input", { className: "input", id: "achYear", type: "number",
   placeholder: "年", style: { padding: "6px", fontSize: "12px" },
   value: new Date().getFullYear() }),
 h("input", { className: "input", id: "achTourn",
   placeholder: "大会名", style: { padding: "6px", fontSize: "12px" } }),
 h("input", { className: "input", id: "achEvent",
   placeholder: "種目 (例:男子S)", style: { padding: "6px", fontSize: "12px" } }),
 h("select", { className: "input", id: "achPlace",
   style: { padding: "6px", fontSize: "12px" } },
   h("option", { value: "1" }, "優勝"),
   h("option", { value: "2" }, "準優勝"),
   h("option", { value: "3" }, "3位"),
   h("option", { value: "4" }, "ベスト4"),
   h("option", { value: "8" }, "ベスト8"),
   h("option", { value: "16" }, "ベスト16"),
   h("option", { value: "0" }, "出場")),
 h("button", { className: "btn btn-sm", type: "button",
   style: { padding: "6px 10px", fontSize: "12px" },
   onClick: () => A._addAchievement(p.id) }, "追加"),
 ),
 h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "※「追加」で即保存されます")) :
 h("div", { className: "text-xs text-sub",
   style: { padding: "8px", background: "#f8fafc", borderRadius: "6px" } },
   "入賞歴は、選手を保存してから登録できます"),

 // ── 数値で見る成績 (閲覧と同一の拡充スタッツ #210) ──
 !A.entryOnly && !isNew ? TT.playerStatsSection(p) : null,

 // ─── 個別戦績 (試合) の手動入力・削除 ───
 A.entryOnly ? null : !isNew ? h("div", { className: "field" },
 A._matchHistoryField(p.id,historySearch,p.name),
 // 追加フォーム
 h("div", { style: { display: "grid",
   gridTemplateColumns: "auto 1fr 1fr 70px auto", gap: "5px", marginTop: "6px",
   alignItems: "center" } },
 h("select", { className: "input", id: "mrWon", style: { padding: "6px", fontSize: "12px" } },
   h("option", { value: "1" }, "○勝ち"), h("option", { value: "0" }, "×負け")),
 h("input", { className: "input", id: "mrOpp", placeholder: "対戦相手 氏名",
   style: { padding: "6px", fontSize: "12px" } }),
 h("input", { className: "input", id: "mrOppTeam", placeholder: "相手所属",
   style: { padding: "6px", fontSize: "12px" } }),
 h("input", { className: "input", id: "mrScore", placeholder: "3-1",
   title: "セットカウント 自分-相手", style: { padding: "6px", fontSize: "12px", textAlign: "center" } }),
 h("button", { className: "btn btn-sm", type: "button",
   style: { padding: "6px 10px", fontSize: "12px" },
   onClick: () => A._addMatchRecord(p.id) }, "追加")),
 h("div", { style: { display: "grid",
   gridTemplateColumns: "1fr 110px", gap: "5px", marginTop: "5px" } },
 h("input", { className: "input", id: "mrEvent", placeholder: "大会名・種目 (例: 2024全道 男子S)",
   style: { padding: "6px", fontSize: "12px" } }),
 h("input", { className: "input", id: "mrDate", type: "date",
   style: { padding: "6px", fontSize: "12px" } })),
 h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "※ スコアは「自分のセット数-相手のセット数」(例 3-1)。「追加」で即保存")) :
 h("div", { className: "text-xs text-sub",
   style: { padding: "8px", background: "#f8fafc", borderRadius: "6px" } },
   "個別戦績は、選手を保存してから登録できます"),
 );
 // 既存選手なら試合一覧を非同期ロード
 if (!isNew && p.id) {
   setTimeout(() => { A._loadAffiliations(p.id); A._loadMatchRecords(p.id); }, 120);
 }
 const foot = h("button", { className: "btn", onClick: async () => {
 const data = {
 name: document.getElementById("plName").value.trim(),
 furigana: document.getElementById("plFuri").value.trim(),
 team: document.getElementById("plTeam").value.trim(),
 branch: A._branchValue(),
 gender: document.getElementById("plGender").value,
 category: (document.getElementById("plCategory") || {}).value || "general",
 // 出場回数は試合データから自動集計(手動入力は廃止・2026-07-18)=保存では送らない。
 note: document.getElementById("plNote").value.trim(),
 };
 if (!data.name) return toast("氏名は必須です", "err");
 try {
   if (isNew) {
     const r = await api.post("/api/players", data);
     if (r.error) return toast(r.error, "err");
   } else {
     // 楽観ロック(内容ベース): 編集開始時のプロフィール各値を送る。他端末が先に編集していれば409。
     // updated_at ではなく中身で照合するので、Eloレーティングの機械更新では誤検知しない。
     data.base_fields = {
       name: p.name || "", furigana: p.furigana || "", team: p.team || "", branch: p.branch || "",
       gender: p.gender || "", category: p.category || "", note: p.note || "", appearances: p.appearances || 0,
     };
     const r = await api.put("/api/players/" + p.id, data);
     if (r.error) return toast(r.error, "err");
   }
 } catch (e) {
   return toast("保存失敗: " + (e.message || e), "err");
 }
 toast("保存しました", "ok");
 document.querySelector(".modal-bg")?.remove();
 await A.reload();
 } }, "保存");
 if (!isNew && A.session?.owner) {
   const message = h("p", { role: "alert" });
   body.appendChild(h("details", { className: "player-tools" }, h("summary", {}, "選手の削除"),
     h("button", { type: "button", className: "btn btn-ghost", onClick: e => A.deletePlayer(p, e.currentTarget, message) }, "この選手を削除"), message));
 }
 openModal(isNew ? "+ 新規選手" : "選手編集", body, foot, { size: "lg" });
 roster.then(loaded => { if (loaded && teamList.isConnected) updateTeams(); });

 },

 async deletePlayer(p, button, message) {
 if (!confirm(p.name + (p.player_no ? "（選手番号 " + p.player_no + "）" : "") + "を削除しますか？")) return;
 button.disabled = true;
 message.textContent = "";
 try {
   const result = await api.del("/api/players/" + encodeURIComponent(p.id));
   if (result?.ok !== true || result.error) {
     message.textContent = result?.error || "削除を確認できませんでした。一覧を再読み込みして確認してください。";
     return;
   }
 } catch {
   message.textContent = "通信できず、削除結果を確認できませんでした。一覧を再読み込みして確認してください。";
   return;
 } finally { button.disabled = false; }
 button.closest(".modal-bg")?.remove();
 toast("削除しました", "ok");
 await A.reload();
 },

 // ─── 大会レベル ヘルパー ───
 // district はデフォルトなので null (バッジ非表示)、それ以外は色付きバッジ情報
 _levelInfo(level) {
   switch (level) {
     case "hokkaido": return { label: "全道大会", bg: "#fef2f2", color: "#b91c1c", border: "#fca5a5" };
     case "national": return { label: "全国大会", bg: "#fefce8", color: "#a16207", border: "#fde68a" };
     case "other": return { label: "オープン", bg: "#f0fdf4", color: "#15803d", border: "#86efac" };
     default: return null; // district = バッジなし
   }
 },

 // ─── 入賞歴 (achievements) ヘルパー ───
 _placeLabel(place) {
   const p = parseInt(place) || 0;
   if (p === 1) return { label: "優勝", cls: "gold" };
   if (p === 2) return { label: "準優勝", cls: "silver" };
   if (p === 3) return { label: "3位", cls: "bronze" };
   if (p === 4) return { label: "ベスト4", cls: "" };
   if (p === 8) return { label: "ベスト8", cls: "" };
   if (p === 16) return { label: "ベスト16", cls: "" };
   return { label: "出場", cls: "" };
 },
 _renderAchItem(playerId, a) {
   const pl = A._placeLabel(a.place);
   return h("div", { className: "ach-item", "data-ach-id": a.id },
     h("span", { className: "ach-place " + pl.cls }, pl.label),
     h("span", { style: { fontWeight: "600" } }, String(a.year || "")),
     h("span", {}, a.tournament || ""),
     h("span", { style: { color: "#78716c" } }, a.event || ""),
     h("button", { className: "ach-del", type: "button", title: "削除",
       onClick: async (e) => {
         e.stopPropagation();
         if (!confirm("この入賞歴を削除しますか?")) return;
         try {
           await api.del("/api/achievements/" + a.id);
           e.target.closest(".ach-item").remove();
           toast("削除しました", "ok");
         } catch (err) { toast("削除失敗: " + err.message, "err"); }
       } }, "×"),
   );
 },
 // ─── 所属履歴 (#298) ヘルパー ───
 _affKindLabel(k) {
   return ({ elementary: "小", middle: "中", high: "高", university: "大", general: "一般", club: "クラブ" })[k] || "";
 },
 async _loadAffiliations(playerId) {
   const box = document.getElementById("affList");
   if (!box) return;
   try {
     const r = await api.get("/api/players/" + playerId + "/affiliations");
     const affs = (r && r.affiliations) || [];
     box.replaceChildren();
     if (!affs.length) {
       box.appendChild(h("div", { style: { fontSize: "12px", color: "#a8a29e", padding: "6px" } },
         "所属履歴がまだありません"));
       return;
     }
     affs.forEach(a => box.appendChild(A._renderAffItem(playerId, a)));
   } catch (e) {
     box.replaceChildren(h("div", { style: { fontSize: "12px", color: "#dc2626" } },
       "読込失敗: " + e.message));
   }
 },
 _renderAffItem(playerId, a) {
   const current = !a.end_date;
   const kindL = A._affKindLabel(a.kind);
   const period = (a.start_date || "?") + " 〜 " + (a.end_date || "現在");
   return h("div", { className: "ach-item",
     style: { background: current ? "#f0fdf4" : "#f8fafc",
       borderColor: current ? "#86efac" : "#e7e5e4" } },
     h("span", { className: "ach-place",
       style: { background: current ? "#16a34a" : "#a8a29e", color: "#fff" } }, current ? "現所属" : "履歴"),
     h("span", { style: { fontWeight: "600" } }, a.team || ""),
     kindL ? h("span", { style: { color: "#78716c", fontSize: "11px" } }, kindL) : null,
     h("span", { style: { color: "#78716c", fontSize: "11px" } }, period),
     current ? h("button", { className: "btn btn-sm btn-ghost", type: "button",
       title: "この所属を締める(クラブ変更・卒業)。当時所属の表示に使われます",
       style: { marginLeft: "auto", padding: "2px 8px", fontSize: "11px" },
       onClick: async () => {
         const d = prompt("締める日 (YYYY-MM-DD)。空欄で本日。", "");
         if (d === null) return;
         try {
           const r = await api.post("/api/affiliations/" + a.id + "/end", { end_date: d.trim() });
           if (r.error) return toast(r.error, "err");
           toast("締めました", "ok"); A._loadAffiliations(playerId);
         } catch (e) { toast("失敗: " + e.message, "err"); }
       } }, "締める") : null,
     h("button", { className: "ach-del", type: "button", title: "削除(誤登録の訂正)",
       onClick: async (e) => {
         e.stopPropagation();
         if (!confirm("この所属履歴を削除しますか?")) return;
         try {
           await api.del("/api/affiliations/" + a.id);
           A._loadAffiliations(playerId); toast("削除しました", "ok");
         } catch (err) { toast("削除失敗: " + err.message, "err"); }
       } }, "×"),
   );
 },
 async _addAffiliation(playerId) {
   const team = document.getElementById("affTeam").value.trim();
   const kind = document.getElementById("affKind").value;
   const start_date = document.getElementById("affStart").value;
   if (!team) return toast("所属(団体名)を入力してください", "err");
   try {
     const r = await api.post("/api/players/" + playerId + "/affiliations", { team, kind, start_date });
     if (r.error) return toast(r.error, "err");
     A._loadAffiliations(playerId);
     document.getElementById("affTeam").value = "";
     document.getElementById("affStart").value = "";
     toast("所属を追加しました", "ok");
   } catch (e) { toast("追加失敗: " + e.message, "err"); }
 },
 // ─── 個別戦績 (試合) ヘルパー ───
 _matchHistoryField(playerId, term, name) {
   const search = h("input", {className:"input", id:"matchRecSearch", type:"search", value:term, placeholder:"大会名・種目・相手・ペア",
     maxlength:160, "aria-label":"過去の戦績を検索", "aria-controls":"matchRecList"});
   const options = [["name","氏名"], ["team","現在の所属"], ["summary","勝敗集計"], ["matches","対戦明細"]];
   const checks = options.map(([key]) => h("input", {type:"checkbox", value:key, checked:true}));
   const output = format => {
     const selected = checks.filter(input => input.checked).map(input => input.value);
     if (!selected.length) {
       toast("出力する項目を選んでください", "err");
       checks[0].focus();
       return;
     }
     const params = new URLSearchParams({ output:format, fields:selected.join(",") });
     if (search.value.trim()) params.set("q", search.value.trim());
     const url = "/api/players/" + encodeURIComponent(playerId) + "/match-report?" + params;
     if (format === "pdf") return A.downloadAuthedFile(url, playerMatchReportTitle(name) + ".pdf");
     window.open(url, "_blank", "noopener");
   };
   return h("section", {className:"field match-rec", "aria-labelledby":"matchRecTitle"},
     h("h3", {className:"field-label", id:"matchRecTitle"}, "過去の戦績"),
     h("div", {className:"match-rec-tools"},
       search,
       h("p", {className:"match-rec-count", id:"matchRecCount", role:"status"}, "読込中…")),
     h("details", {className:"match-rec-export"},
       h("summary", {}, "戦績をPDF・印刷"),
       h("fieldset", {}, h("legend", {}, "掲載する項目"),
         h("div", {className:"match-rec-export-options"}, options.map(([, label], i) => h("label", {}, checks[i], label)))),
       h("div", {className:"match-rec-export-actions"},
         h("button", {type:"button", className:"btn btn-sm", onClick:()=>output("pdf")}, "PDFをダウンロード"),
         h("button", {type:"button", className:"btn btn-sm btn-ghost", onClick:()=>output("print")}, "印刷プレビュー")),
       h("p", {className:"text-xs text-sub"}, "検索欄に入力すると、該当する戦績だけが出力されます。")),
     h("div", {id:"matchRecList", dataset:{playerId}}));
 },
 async _loadMatchRecords(playerId) {
   const box = document.getElementById("matchRecList");
   if (!box || box.dataset.playerId !== playerId) return;
   const search = document.getElementById("matchRecSearch");
   const count = document.getElementById("matchRecCount");
   const load = String(Number(box.dataset.load || 0) + 1);
   box.dataset.load = load;
   try {
     const matches = await api.get("/api/players/" + playerId + "/match-records");
     if (!box.isConnected || box.dataset.load !== load) return;
     if (!Array.isArray(matches)) throw new Error(matches?.error || "試合記録を取得できません");
     let limit = 40;
     const render = () => {
       const term = normalizePlayerSearch(search.value);
       const filtered = filterPlayerMatchRecords(matches, search.value);
       const groups = new Map();
       const visible = filtered.slice(0,limit);
       visible.forEach(m => {
         const key = m.is_manual ? "manual" : m.tournament_id || m.tournament_label;
         if (!groups.has(key)) groups.set(key, []);
         groups.get(key).push(m);
       });
       count.textContent = filtered.length ? filtered.length + "件" + (filtered.length > limit ? "（" + visible.length + "件を表示）" : "")
         : term ? "該当する試合はありません" : "試合記録はありません";
       box.replaceChildren(...[...groups.values()].map((rows, i) => {
         const first = rows[0], id = "matchRecGroup" + i;
         const manual = first.is_manual && !A.entryOnly;
         const date = first.is_manual ? "" : first.tournament_date;
         return h("section", {className:"match-rec-group", "aria-labelledby":id},
           h("h4", {className:"match-rec-heading", id},
             date ? h("time", {datetime:date}, date.replaceAll("-", "/")) : null,
             first.is_manual ? "個別登録の戦績" : first.tournament_label || first.tournament_name || "大会名不明",
             ...new Set(rows.map(m => describePlayerMatch(playerId, m).formerName).filter(Boolean).map(name => "　" + name))),
           h("table", {role:"table", "aria-labelledby":id},
             h("thead", {role:"rowgroup"}, h("tr", {role:"row"}, ["勝敗", "ゲーム", "対戦相手", "種目・回戦", "ペア", ...(manual ? ["操作"] : [])]
               .map(label => h("th", {scope:"col", role:"columnheader"}, label)))),
             h("tbody", {role:"rowgroup"}, rows.map(m=>A._renderMatchRecItem(playerId,m)))));
       }));
       if (filtered.length > limit) box.append(more);
     };
     const more = h("button", {type:"button",className:"btn btn-sm btn-ghost", onClick:()=>{
       const offset = limit;
       limit += 40;
       render();
       box.querySelectorAll("tbody tr")[offset]?.focus();
     }}, "さらに表示");
     search.oninput = () => {limit=40;render();};
     render();
   } catch (e) {
     if (!box.isConnected || box.dataset.load !== load) return;
     count.textContent = "読込失敗: " + e.message;
     box.replaceChildren(h("button", {type:"button", className:"btn btn-sm btn-ghost",
       onClick:()=>A._loadMatchRecords(playerId)}, "再読み込み"));
   }
 },
 _renderMatchRecItem(playerId, m) {
   const {won, walkover, result, score, opponent:oppName, opponentTeam:oppTeam, partner:mateName} = describePlayerMatch(playerId, m);
   return h("tr", {role:"row", tabindex:"-1"},
     h("td", {role:"cell"}, h("span", {className:"match-rec-flag" + (walkover ? "" : won ? " win" : " loss")}, result)),
     h("td", {role:"cell", "aria-label":score ? score.join("対") : "ゲーム数の記録なし"},
       h("span", {className:"match-rec-score"}, score ? score.join("–") : "―")),
     h("td", {role:"cell"}, h("strong", {}, oppName), h("span", {className:"match-rec-sub"}, oppTeam)),
     h("td", {role:"cell"}, m.event || "種目不明", m.round ? h("span", {className:"match-rec-sub"}, m.round) : null,
       m.is_manual && m.played_at ? h("span", {className:"match-rec-sub"}, m.played_at) : null),
     h("td", {role:"cell", className:mateName ? "" : "match-rec-no-pair"},
       mateName ? h("span", {className:"match-rec-label", "aria-hidden":"true"}, "ペア：") : null, mateName || "―"),
     m.is_manual && !A.entryOnly
       ? h("td", {role:"cell"}, h("button", {className:"btn btn-sm btn-ghost", type:"button",
           "aria-label":oppName + "との戦績を削除",
           onClick: async (e) => {
             e.stopPropagation();
             if (!confirm("この戦績を削除しますか?")) return;
             try {
               const r = await api.del("/api/match-records/" + m.id);
               if (r.error) return toast(r.error, "err");
               toast("削除しました", "ok");
               await A._loadMatchRecords(playerId);
               document.getElementById("matchRecSearch")?.focus();
             } catch (err) { toast("削除失敗: " + err.message, "err"); }
           } }, "削除")) : null,
   );
 },
 async _addMatchRecord(playerId) {
   const won = document.getElementById("mrWon").value === "1";
   const opp = document.getElementById("mrOpp").value.trim();
   const oppTeam = document.getElementById("mrOppTeam").value.trim();
   const scoreStr = document.getElementById("mrScore").value.trim();
   const event = document.getElementById("mrEvent").value.trim();
   const date = document.getElementById("mrDate").value;
   if (!opp) return toast("対戦相手の氏名を入力してください", "err");
   let myScore, oppScore;
   const mm = scoreStr.match(/^(\d+)\s*[-－:]\s*(\d+)$/);
   if (mm) { myScore = parseInt(mm[1]); oppScore = parseInt(mm[2]); }
   try {
     const r = await api.post("/api/players/" + playerId + "/match-records",
       { won, opponent_name: opp, opponent_team: oppTeam,
         my_score: myScore, opp_score: oppScore, event, date });
     if (r.error) return toast(r.error, "err");
     // リスト再読込
     A._loadMatchRecords(playerId);
     document.getElementById("mrOpp").value = "";
     document.getElementById("mrOppTeam").value = "";
     document.getElementById("mrScore").value = "";
     toast("戦績を追加しました", "ok");
   } catch (e) { toast("追加失敗: " + e.message, "err"); }
 },

 async _addAchievement(playerId) {
   const year = parseInt(document.getElementById("achYear").value) || new Date().getFullYear();
   const tournament = document.getElementById("achTourn").value.trim();
   const event = document.getElementById("achEvent").value.trim();
   const place = parseInt(document.getElementById("achPlace").value) || 0;
   if (!tournament && !event) return toast("大会名または種目を入力してください", "err");
   try {
     const a = await api.post("/api/players/" + playerId + "/achievements",
       { year, tournament, event, place, type: event });
     if (a.error) return toast(a.error, "err");
     // リストに追加表示
     const list = document.getElementById("achList");
     // 「まだありません」プレースホルダを除去
     if (list.children.length === 1 && !list.children[0].dataset.achId) {
       list.innerHTML = "";
     }
     list.appendChild(A._renderAchItem(playerId, a));
     // 入力欄クリア
     document.getElementById("achTourn").value = "";
     document.getElementById("achEvent").value = "";
     toast("入賞歴を追加しました", "ok");
   } catch (err) { toast("追加失敗: " + err.message, "err"); }
 },

 // ─── 登録団体マスタ ────────────────────
 async loadRegisteredTeams() {
   const list = document.getElementById("regTeamList");
   if (!list) return;
   let teams = [];
   try { teams = (await api.get("/api/registered-teams")) || []; } catch (e) { teams = []; }
   const cnt = document.getElementById("regTeamCount");
   if (cnt) cnt.textContent = teams.length ? ("登録 " + teams.length + " 団体") : "";
   list.innerHTML = "";
   if (!Array.isArray(teams) || !teams.length) {
     list.appendChild(h("div", { className: "text-sm text-sub" }, "（未登録）")); return;
   }
   teams.forEach(t => {
     list.appendChild(h("span", { style: { display: "inline-flex", alignItems: "center", gap: "4px",
       background: "#f1f5f9", border: "1px solid #e2e8f0", borderRadius: "999px", padding: "3px 6px 3px 12px", fontSize: "13px" } },
       t.name,
       h("button", { title: "削除", style: { border: "none", background: "none", cursor: "pointer", color: "#94a3b8", fontWeight: 700, lineHeight: 1, padding: "0 2px" },
         onClick: () => A.deleteRegisteredTeam(t.id, t.name) }, "×")));
   });
 },
 async addRegisteredTeam() {
   const inp = document.getElementById("regTeamInput");
   const name = (inp && inp.value || "").trim();
   if (!name) return toast("団体名を入力してください", "err");
   try {
     const r = await api.post("/api/registered-teams", { name });
     if (r && r.error) return toast(r.error, "err");
     if (inp) inp.value = "";
     toast("登録しました", "ok");
     await A.loadRegisteredTeams();
   } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
 },
 async deleteRegisteredTeam(id, name) {
   if (!confirm("「" + (name || "") + "」を登録団体から削除します。よろしいですか？")) return;
   try {
     await api.del("/api/registered-teams/" + id);
     toast("削除しました", "ok");
     await A.loadRegisteredTeams();
   } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
 },

 // ─── インポート・エクスポート ────────────────────
 async importPaste() {
 const txt = document.getElementById("pasteArea").value.trim();
 if (!txt) return toast("テキストを貼り付けてください", "err");
 const parsed = parsePaste(txt);
 if (!parsed.length) return toast("解析できませんでした", "err");
 const r = await api.post("/api/import/players", { players: parsed });
 toast(`追加${r.added || 0}件 / 更新${r.merged || 0}件`, "ok");
 document.getElementById("pasteArea").value = "";
 await A.reload();
 },

 async importJSON() {
 const f = document.getElementById("jsonFile").files[0];
 if (!f) return toast("ファイルを選択してください", "err");
 const text = await f.text();
 let data;
 try { data = JSON.parse(text); }
 catch (e) { return toast("ファイルを読み取れませんでした（形式が正しくない可能性があります）: " + e.message, "err"); }
 const players = data.players || data;
 if (!Array.isArray(players)) return toast("ファイルの形式が正しくありません", "err");
 const r = await api.post("/api/import/players", { players });
 toast(`追加${r.added || 0}件 / 更新${r.merged || 0}件`, "ok");
 await A.reload();
 },

 async exportJSON() {
 if (!(await A.ensureOwner())) return;   // 全データ書き出しはオーナー権限
 const r = await A.ownerFetch("/api/export/all");
 if (!r.ok) return toast("エクスポート失敗: " + ((r.json && r.json.error) || r.status), "err");
 downloadJSON(KTTAFiles.exportName("全データ", "json"), r.json);
 },

 // 個人情報を含む書き出しの前の確認(ブラウザ標準の confirm ではなく画面内のダイアログ)
 confirmPersonalExport(what) {
   return new Promise(resolve => {
     let done = false;
     const finish = (v) => { if (done) return; done = true; bg.remove(); resolve(v); };
     const body = h("div", { style: { lineHeight: 1.8 } },
       h("p", { style: { margin: "0 0 8px", fontWeight: 700, textWrap: "balance" } }, "個人情報を含むため取り扱いに注意してください。"),
       h("p", { className: "text-sm", style: { margin: 0 } },
         what + "には、氏名・ふりがな・所属が入ります。共有のパソコンに残さない、メールで送らない、使い終わったら消す、を守ってください。",
         h("br"), "書き出した日時と担当コードは記録されます（氏名などは記録しません）。"));
     const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
       h("button", { type: "button", className: "btn btn-ghost", onClick: () => finish(false) }, "やめる"),
       h("button", { type: "button", className: "btn", onClick: () => finish(true) }, "注意して書き出す"));
     const bg = openModal("書き出しの確認", body, foot, { trapFocus: true });
     // ×・背景クリックで閉じたときも「やめる」として扱う
     new MutationObserver((_, ob) => { if (!bg.isConnected) { ob.disconnect(); finish(false); } }).observe(document.body, { childList: true });
   });
 },

 async exportReportCSV(players) {
   if (!(await A.confirmPersonalExport(players ? "全選手CSV" : "全試合CSV"))) return;
   const name = players ? "players" : "matches";
   const r = await A.ownerFetch("/api/export/all?report=" + name + "_csv").catch(() => null);
   if (!r?.ok || !Array.isArray(r.json?.rows)) return toast("書き出せませんでした。ログイン状態を確認してください。", "err");
   const columns = players ? ["名前", "ふりがな", "所属", "性別", "出場", "試合勝", "試合負"]
     : ["大会", "日付", "種目", "ラウンド", "勝者", "勝者所属", "敗者", "敗者所属", "勝セット", "敗セット", "セット詳細"];
   downloadCSV(KTTAFiles.exportName(players ? "全選手" : "全試合", "csv"), [columns, ...r.json.rows]);
 },

 async resetAll() { return A.ownerDeleteAllPlayers(); },   // 全選手削除はオーナー権限の安全フローへ集約

 // ═══ オーナー (上級管理者) 権限 ════════════════════════════
 // 全件の書き出しや復元など、取り返しのつかない操作は通常の運営権限から分離する。
 // オーナー鍵はブラウザストレージへ保存しない。認可はHttpOnly Cookieだけで保持する。
 ownerKey() { return ""; },
 ownerOperator() { return ""; },
 _ownerHeaders(extra) {
   const hd = Object.assign({ "Content-Type": "application/json" }, (api._headers ? api._headers() : {}), extra || {});
   return hd;
 },
 async ownerFetch(path, opts) {
   opts = opts || {};
   const init = { method: opts.method || "GET", headers: A._ownerHeaders(opts.headers) };
   if (opts.body !== undefined) init.body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
   const res = await api.request(path, init);
   let json = null; try { json = await res.clone().json(); } catch (e) {}
   return { res, status: res.status, ok: res.ok, json };
 },
 async ensureOwner(requireKey = false) {
   try {
     const result = !requireKey && await A.ownerFetch("/api/owner/verify");
     if (result?.ok) return true;
     if (result?.status === 503) {
       toast("オーナー機能は未設定です。サーバー管理者に設定をご依頼ください。", "err");
       return false;
     }
   } catch (e) {}
   if (!api.adminKey) return false;   // ログイン切れのときは、鍵の入力ではなくログイン画面が先
   if (A.authPolicy?.passkey_required) {
     const current = await api.refreshSession().catch(() => null);
     if (!current?.emergency_owner) {
       toast("この操作はオーナーだけが行えます。オーナーの個人アカウントでログインしてください。", "err");
       return false;
     }
   }
   return await new Promise((resolve) => {
     const keyInput = h("input", { className: "input", type: "password", placeholder: "オーナーキー", autocomplete: "off" });
     const opInput = h("input", { className: "input", placeholder: "操作担当コード（氏名は入力しない）" });
     const msg = h("div", { className: "text-xs", style: { color: "#b91c1c", minHeight: "16px", marginTop: "4px" } });
     const submit = async () => {
       const key = (keyInput.value || "").trim();
       if (!key) { msg.textContent = "オーナーキーを入力してください"; return; }
       const raw = await fetch("/api/auth/owner/session", { method:"POST", headers:{"Content-Type":"application/json"}, credentials:"same-origin", body:JSON.stringify({key:key,operator:(opInput.value||"").trim()}) });
       const j = await raw.json().catch(() => ({}));
       if (raw.ok && j.ok) {
         try { A.renderWho(await api.refreshSession()); } catch {}
         bg.remove(); resolve(true); return;
       }
       msg.textContent = j.error || "オーナー権限を確認できませんでした。";
     };
     keyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
     const body = h("div", {},
       h("div", { className: "text-sm text-sub", style: { lineHeight: 1.7, marginBottom: "10px" } },
         "この操作には上級管理者（オーナー）権限が必要です。", h("br"),
         "全データの保存・全削除・バックアップ/復元など、取り返しのつかない操作を保護しています。"),
       h("div", { className: "field" }, h("label", { className: "field-label" }, "オーナーキー"), keyInput),
       h("div", { className: "field" }, h("label", { className: "field-label" }, "操作担当コード"), opInput),
       msg);
     const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
       h("button", { className: "btn btn-ghost", onClick: () => { bg.remove(); resolve(false); } }, "キャンセル"),
       h("button", { className: "btn btn-ok", onClick: submit }, "ロック解除"));
     const bg = openModal("オーナー権限の確認", body, foot);
     const observer = new MutationObserver(() => {
       if (!bg.isConnected) { observer.disconnect(); resolve(false); }
     });
     observer.observe(document.body, { childList: true });
   });
 },
 // 上級管理者ホーム(普段は隠す)。危険操作の集約先。
 async openOperatorAccounts({ permissions = false } = {}) {
   const list = h("ul", { className: "stack", style: { listStyle: "none", padding: "0", margin: "0" } });
   const unlock = h("button", { className: "btn btn-sm btn-ghost hidden", type: "button",
     onClick: async e => {
       e.currentTarget.closest(".modal-bg")?.remove();
       await A.ensureOwner(true);
       A.openOperatorAccounts({ permissions: true });
     } }, "オーナーキーで権限変更を解除");
   const feedback = h("p", { className: "text-sm", role: "status" }, "読み込み中…");
   const email = h("input", { id: "operatorInviteEmail", className: "input", type: "email", maxlength: 254, required: true, autocomplete: "off" });
   const send = h("button", { type: "submit", className: "btn", style: { minHeight: "44px" } }, "招待メールを送る");
   const labels = { active: "利用中", invited: "招待済み", pending: "設定待ち", awaiting: "承認待ち", disabled: "停止中" };
   let busy = false;
   const change = async (path, data, success) => {
     if (busy) return;
     busy = send.disabled = true;
     feedback.textContent = "処理中…";
     try {
       const r = await A.ownerFetch(path, { method: "POST", body: data });
       if (!r.ok) { feedback.textContent = r.json?.error || "操作できませんでした。"; return; }
       feedback.textContent = success;
       if (data.email === email.value.trim()) email.value = "";
       await load();
     } catch { feedback.textContent = "通信できませんでした。"; }
     finally { busy = send.disabled = false; }
   };
   const load = async () => {
     try {
       const r = await A.ownerFetch("/api/owner/operators");
       if (!r.ok) { feedback.textContent = r.json?.error || "アカウントを取得できませんでした。"; return; }
       list.replaceChildren();
       const canGrant = r.json.can_grant === true;
       const passkeyRequired = r.json.passkey_required;
       unlock.classList.toggle("hidden", passkeyRequired || canGrant || !permissions);
       const accounts = permissions ? r.json.accounts.filter(a => a.status === "active") : r.json.accounts;
       for (const account of accounts) {
         const disabled = account.status === "disabled";
         // 確認の文面は氏名を先に(未登録ならメール)。操作の取り違えを防ぐためメールも併記する
         const who = account.name ? account.name + "（" + account.email + "）" : account.email;
         const awaiting = account.status === "awaiting";
         const label = disabled ? "再招待" : account.status === "active" ? "再設定メール" : "招待を再送";
         const retry = h("button", { className: "btn btn-sm btn-ghost", style: { minHeight: "44px" },
           "aria-label": account.email + " の" + label, onClick: () => {
             if (!window.confirm(who + " に設定メールを送りますか？")) return;
             change("/api/owner/operators/invite", { email: account.email }, "設定メールを送りました。");
           } }, label);
         const stop = h("button", { className: "btn btn-sm btn-ghost", style: { minHeight: "44px" },
           "aria-label": account.email + " を停止", onClick: () => {
             if (!window.confirm(who + " の利用を停止しますか？ ログイン中の端末もログアウトします。")) return;
             change("/api/owner/operators/" + encodeURIComponent(account.id) + "/disable", {}, "アカウントを停止しました。");
           } }, "停止");
         const ownerBtn = canGrant && (account.owner || account.status === "active")
           ? h("button", { className: "btn btn-sm btn-ghost", style: { minHeight: "44px" },
             disabled: passkeyRequired && !account.owner && !account.has_passkey ? true : undefined,
             "aria-label": account.email + (account.owner ? " のオーナー権限を外す" : " にオーナー権限を付ける"), onClick: () => {
               const ask = account.owner
                 ? who + " のオーナー権限を外しますか？ ログイン中の端末でも、次の操作から運営権限に戻ります。"
                 : who + " にオーナー権限を付けますか？ システム管理・運営アカウント管理・個人情報の書き出しなどを行えるようになります。";
               if (!window.confirm(ask)) return;
               change("/api/owner/operators/" + encodeURIComponent(account.id) + "/owner", { granted: !account.owner },
                 account.owner ? "オーナー権限を外しました。" : "オーナー権限を付けました。");
             } }, account.owner ? "オーナー権限を外す" : "オーナー権限を付ける")
           : null;
         const recover = passkeyRequired && account.has_passkey && account.status === "active" && account.id !== r.json.account_id
           ? h("button", { className: "btn btn-sm btn-ghost", type: "button", "aria-label": who + " のパスキー再登録を許可", onClick: () => {
               if (!window.confirm(who + " のパスキーと予備コードを無効にし、ログイン中の端末もログアウトします。本人確認済みの場合だけ続けてください。")) return;
               change("/api/owner/operators/" + encodeURIComponent(account.id) + "/passkey-recovery", {}, "再登録を許可しました。ご本人にメールアドレスとパスワードで初回設定を行うようご案内ください。");
             } }, "パスキー再登録を許可") : null;
         const nameBtn = h("button", { className: "btn btn-sm btn-ghost", style: { minHeight: "44px" },
           "aria-label": who + " の氏名を" + (account.name ? "直す" : "登録する"), onClick: () => {
             const v = window.prompt("右上の「ログイン中」に表示する氏名(40文字まで・空欄で未登録に戻す)", account.name || "");
             if (v === null) return;
             change("/api/owner/operators/" + encodeURIComponent(account.id) + "/name", { name: v.trim() }, "氏名を保存しました。");
           } }, account.name ? "氏名を直す" : "氏名を登録");
         // 役員の自己登録(承認待ち): 承認すると、本人が決めたパスワードでログインできる。心当たりがなければ却下する
         const approveBtn = awaiting ? h("button", { className: "btn btn-sm btn-ok", style: { minHeight: "44px" },
           "aria-label": account.email + " の登録を承認", onClick: () => {
             if (!window.confirm(who + " の登録を承認しますか？ 承認すると、本人が決めたパスワードで運営ログインできるようになります。")) return;
             change("/api/owner/operators/" + encodeURIComponent(account.id) + "/approve", {}, "登録を承認しました。");
           } }, "承認する") : null;
         const rejectBtn = awaiting ? h("button", { className: "btn btn-sm btn-danger", style: { minHeight: "44px" },
           "aria-label": account.email + " の登録を却下", onClick: () => {
             if (!window.confirm(who + " の登録を却下しますか？ 申請は消えます（同じアドレスで申し込み直せます）。")) return;
             change("/api/owner/operators/" + encodeURIComponent(account.id) + "/reject", {}, "登録を却下しました。");
           } }, "却下する") : null;
         const item = h("li", { style: { padding: "10px 0", borderBottom: "1px solid var(--border)", ...(awaiting ? { background: "#fffbeb" } : {}) } },
           h("div", { style: { fontWeight: 700, overflowWrap: "anywhere" } }, account.name || "（氏名未登録）"),
           h("div", { className: "text-sm", style: { overflowWrap: "anywhere" } }, account.email),
           h("div", { className: "text-xs", style: { color: awaiting ? "#92400e" : "var(--sub)", fontWeight: awaiting ? 700 : 400 } },
             labels[account.status] + (account.owner ? "・オーナー" : "・一般") +
             (passkeyRequired && account.status === "active" ? account.has_passkey ? "・パスキー登録済み" : "・パスキー未登録" : "")),
           permissions ? ownerBtn : awaiting
             ? h("div", { className: "flex gap-2 flex-wrap" }, approveBtn, rejectBtn)
             : h("div", { className: "flex gap-2 flex-wrap" }, nameBtn, retry, recover, disabled ? null : stop, ownerBtn));
         if (awaiting) list.prepend(item); else list.append(item);   // 承認待ちは一覧の先頭に出す
       }
       if (!accounts.length) list.append(h("li", { className: "text-sm text-sub" }, permissions ? "利用中の個別アカウントはありません。" : "まだ個別アカウントはありません。"));
       if (feedback.textContent === "読み込み中…") feedback.textContent = "";
     } catch { feedback.textContent = "アカウントを取得できませんでした。"; }
   };
   const form = h("form", { onSubmit: e => {
     e.preventDefault();
     const address = email.value.trim();
     if (!window.confirm(address + " に設定メールを送りますか？")) return;
     change("/api/owner/operators/invite", { email: address }, "招待メールを送りました。");
   } }, h("div", { className: "operator-auth-field" }, h("label", { for: email.id, className: "field-label" }, "招待するメールアドレス"), email), send);
   const roles = h("dl", { className: "text-sm" },
     h("dt", {}, h("strong", {}, "一般")), h("dd", {}, "個別の選手・申込明細の編集、CSV・Excel・PDFなどの帳票出力"),
     h("dt", {}, h("strong", {}, "オーナー")), h("dd", {}, "一般の操作に加え、大会・選手・申込の削除、選手DBの統合、名簿の一括編集、システム管理"));
   openModal(permissions ? "権限付与設定" : "運営アカウント", h("div", {}, permissions ? roles : form, permissions ? unlock : null, feedback,
     h("h3", { className: "text-sm", style: { margin: "16px 0 0" } }, "アカウント一覧"), list), null, { trapFocus: true });
   await load();
 },
 async openOperatorBroadcast() {
   if (!(await A.ensureOwner())) return;
   const path = "/api/owner/operator-broadcasts";
   const audience = h("p", { className: "text-sm", id: "broadcastAudience" }, "送信対象を確認中…");
   const feedback = h("p", { className: "text-sm", role: "status" });
   const subject = h("input", { className: "input", id: "broadcastSubject", required: true, maxlength: 120 });
   const body = h("textarea", { className: "input", id: "broadcastBody", rows: 7, required: true, maxlength: 6000 });
   const review = h("div", { hidden: true });
   const history = h("ul", { className: "text-sm", style: { paddingInlineStart: "18px" } });
   const previewButton = h("button", { className: "btn", type: "submit", "aria-describedby": audience.id }, "送信内容を確認");
   previewButton.disabled = true;
   const form = h("form", {},
     h("div", { className: "operator-auth-field" }, h("label", { for: subject.id, className: "field-label" }, "件名"), subject),
     h("div", { className: "operator-auth-field" }, h("label", { for: body.id, className: "field-label" }, "本文"), body),
     previewButton);
   let enabled = false;
   let busy = false;
   function edit() {
     review.hidden = true;
     audience.hidden = false;
     form.hidden = false;
     subject.focus();
   }
   async function load() {
     try {
       const r = await A.ownerFetch(path);
       if (!r.ok) throw new Error(r.json?.error || "送信状況を取得できませんでした。");
       const { count, enabled: available, recent } = r.json;
       enabled = available && count > 0;
       previewButton.disabled = !enabled || busy;
       audience.textContent = `対象は利用中の運営アカウント ${count}件です。${available ? "" : " 送信設定が無効です。"}`;
       const states = { pending: "送信待ち", sending: "送信中", accepted: "メールサーバー受付済み", failed: "送信失敗",
         uncertain: "送信結果不明", skipped: "対象外" };
       history.replaceChildren(...recent.map(item => h("li", { style: { marginBottom: "8px", overflowWrap: "anywhere" } },
         h("strong", {}, item.subject), h("div", { className: "text-sub" }, new Date(item.created_at).toLocaleString("ja-JP")),
         h("div", {}, Object.entries(states).filter(([state]) => item.counts[state])
           .map(([state, label]) => `${label} ${item.counts[state]}件`).join(" ／ ")))));
       if (!recent.length) history.append(h("li", {}, "送信履歴はありません。"));
     } catch (error) {
       feedback.textContent = error.message || "送信状況を取得できませんでした。";
     }
   }
   form.addEventListener("submit", async event => {
     event.preventDefault();
     if (busy || !enabled) return;
     busy = previewButton.disabled = true;
     feedback.textContent = "送信対象を確認中…";
     try {
       const r = await A.ownerFetch(path + "/preview", { method: "POST", body: { subject: subject.value, text: body.value } });
       if (!r.ok) throw new Error(r.json?.error || "送信内容を確認できませんでした。");
       const { subject: checkedSubject, text, token, count } = r.json;
       const heading = h("h3", { className: "text-sm", tabindex: "-1" }, `利用中の運営アカウント ${count}件に送信`);
       const back = h("button", { className: "btn btn-ghost", type: "button", onClick: edit }, "編集に戻る");
       const send = h("button", { className: "btn", type: "button", onClick: async () => {
         if (busy) return;
         busy = send.disabled = back.disabled = true;
         feedback.textContent = "送信を予約中…";
         try {
           const result = await A.ownerFetch(path, { method: "POST", body: { subject: checkedSubject, text, token, confirmed: true } });
           if (result.status === 409) edit();
           if (!result.ok) throw new Error(result.json?.error || "送信を予約できませんでした。");
           form.reset();
           edit();
           feedback.textContent = `${result.json.count}件の送信を予約しました。送信状況は履歴で確認できます。`;
           await load();
         } catch (error) {
           feedback.textContent = error.message || "通信できませんでした。";
         } finally {
           busy = send.disabled = back.disabled = false;
           previewButton.disabled = !enabled;
         }
       } }, "一斉メールを送る");
       review.replaceChildren(heading, h("p", {}, h("strong", {}, checkedSubject)),
         h("p", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, text),
         h("div", { className: "flex flex-wrap gap-2" }, send, back));
       feedback.textContent = "";
       form.hidden = true;
       audience.hidden = true;
       review.hidden = false;
       heading.focus();
     } catch (error) {
       feedback.textContent = error.message || "通信できませんでした。";
     } finally {
       busy = false;
       previewButton.disabled = !enabled;
     }
   });
   openModal("運営アカウントへの一斉メール", h("div", {}, audience, form, review, feedback,
     h("section", { className: "mt-3", "aria-labelledby": "broadcastHistoryTitle" },
       h("h3", { className: "text-sm", id: "broadcastHistoryTitle" }, "送信履歴"), history,
       h("button", { className: "btn btn-sm btn-ghost", type: "button", onClick: load }, "送信状況を更新"))), null, { trapFocus: true });
   await load();
 },
 // 運営プレビューと過去の公開履歴をオーナーに案内する。
 async openPublicPlayersPanel() {
   if (!(await A.ensureOwner())) return;
   const box = h("div", {}, h("p", { className: "text-sm text-sub" }, "読み込み中…"));
   const draw = async () => {
     const r = await A.ownerFetch("/api/owner/public-players");
     const st = r.ok && r.json ? r.json : null;
     box.replaceChildren();
     if (!st) { box.append(h("p", { className: "text-sm", style: { color: "#b91c1c" } }, "公開の状態を取得できませんでした。")); return; }
     const when = (iso) => { try { return new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }); } catch (e) { return iso; } };
     box.append(
       h("div", { style: { border: "1px solid var(--border)", borderRadius: "10px", padding: "12px", marginBottom: "12px", background: "#f8fafc" } },
         h("div", { style: { fontWeight: 700, fontSize: "16px" } }, "一般公開は停止中です"),
         h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } }, "ログインした運営は選手名鑑を確認できます。")),
       h("div", { className: "flex gap-2 flex-wrap", style: { margin: "10px 0" } },
         h("button", { className: "btn btn-sm", style: { minHeight: "44px" }, onClick: () => window.open("/viewer#search", "_blank", "noopener") }, "運営プレビューを開く")),
       st.history && st.history.length ? h("div", { className: "text-xs text-sub", style: { lineHeight: 1.7 } }, h("div", { style: { fontWeight: 700 } }, "過去の公開設定"),
         ...st.history.map(x => h("div", {}, when(x.at) + "  " + (x.enabled ? "公開" : "非公開") + "  " + (x.by || "")))) : null);
   };
   openModal("選手名鑑の公開状況", box, null);
   draw();
 },
 async openOwnerPanel() {
   if (!(await A.ensureOwner())) return;
   const card = (title, desc, btns) => h("div", { style: { border: "1px solid var(--border)", borderRadius: "10px", padding: "12px", marginBottom: "10px" } },
     h("div", { style: { fontWeight: 700, marginBottom: "4px" } }, title),
     h("div", { className: "text-xs text-sub", style: { lineHeight: 1.6, marginBottom: "8px" } }, desc),
     h("div", { className: "flex gap-2 flex-wrap" }, ...btns));
   const body = h("div", {},
     h("div", { className: "text-xs", style: { background: "#fef2f2", border: "1px solid #fca5a5", borderRadius: "8px", padding: "8px 10px", color: "#7f1d1d", lineHeight: 1.6, marginBottom: "12px" } },
       "上級管理者専用。全データのPIIを動かす/取り返しのつかない操作を含みます。操作は監査ログに記録されます。"),
     A.session?.owner && A.session.kind === "account" ? card("ログイン履歴", "運営アカウントのログイン日時・氏名・認証方法。", [
       h("button", { type: "button", className: "btn btn-sm", onClick: () => A.ownerAudit({ loginsOnly: true }) }, "ログイン履歴を見る")]) : null,
     card("運営アカウント", "個別アカウントの招待・パスワード再設定・利用停止", [
       h("button", { className: "btn btn-sm", onClick: () => {
         document.querySelector(".modal-bg")?.remove(); A.openOperatorAccounts();
       } }, "運営アカウントを管理"),
       h("button", { className: "btn btn-sm", onClick: () => {
         document.querySelector(".modal-bg")?.remove(); A.openOperatorBroadcast();
       } }, "一斉メール")]),
     card("権限付与設定", "利用中のアカウントの権限を確認・変更します。", [
       h("button", { className: "btn btn-sm", onClick: () => {
         document.querySelector(".modal-bg")?.remove(); A.openOperatorAccounts({ permissions: true });
       } }, "権限付与設定を開く")]),
     card("選手名鑑の公開状況", "運営プレビューと過去の公開設定を確認できます。", [
       h("button", { className: "btn btn-sm", onClick: () => { document.querySelector(".modal-bg")?.remove(); A.openPublicPlayersPanel(); } }, "公開状況を見る")]),
     card("バックアップ / 復元", "今のデータをまるごと控え(バックアップ)として保存・PCへ保存・元に戻す。", [
       h("button", { className: "btn btn-sm", onClick: () => { document.querySelector(".modal-bg")?.remove(); A.openBackups(); } }, "開く")]),
     card("データをまるごとPCに保存（バックアップ用）", "今のデータをまるごと1つのファイルにしてPCに保存します（連絡先などの個人情報も含む手元の控えです）。", [
       h("button", { className: "btn btn-sm btn-ok", onClick: () => A.ownerDownloadDB() }, "ダウンロード")]),
     card("全データ書き出し（データ用ファイル）", "全選手・大会・試合のデータをファイルに書き出します。", [
       h("button", { className: "btn btn-sm", onClick: () => A.exportJSON() }, "全データ JSON"),
       h("button", { className: "btn btn-sm", onClick: () => A.exportReportCSV(true) }, "全選手 CSV"),
       A.entryOnly ? null : h("button", { className: "btn btn-sm", onClick: () => A.exportReportCSV(false) }, "全試合 CSV")]),
     card("選手登録台帳と統合", "選手登録リスト(Excel)と今の選手DBを照らし合わせ、台帳の内容で更新・統合・新規登録します。選手は削除しません。まず件数だけ確かめ、実行時は自動でバックアップを取ります。", [
       h("button", { className: "btn btn-sm", onClick: () => A.ownerRegistrySync() }, "台帳を選んで照合する")]),
     card("全選手の削除", "全選手レコードを削除（実行前に自動バックアップ＋件数の打鍵確認）。", [
       h("button", { className: "btn btn-sm btn-danger", onClick: () => A.ownerDeleteAllPlayers() }, "全選手を削除")]),
     card("申込者の連絡先を一括で消す", "保存期間を過ぎた申込の連絡先(氏名・メール・電話)をまとめて消します(件数や集計は残ります)。", [
       h("button", { className: "btn btn-sm btn-danger", onClick: () => A.ownerPurgePII() }, "連絡先を消す")]),
     card("選手マージ履歴 / 取り消し", "選手の重複統合の履歴。統合元IDは「統合済み」として残るため、誤統合をここから分離(取り消し)できます。", [
       h("button", { className: "btn btn-sm", onClick: () => A.ownerMergeHistory() }, "履歴を見る")]),
     card("監査ログ", "運営アカウントのログイン履歴と管理操作の記録。", [
       h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.ownerAudit() }, "監査ログを見る")]),
     h("div", { className: "text-xs text-sub", style: { marginTop: "8px", display: "flex", gap: "8px", alignItems: "center" } },
       "実施者: ", h("b", {}, A.ownerOperator() || "(未設定)"),
       h("button", { className: "btn btn-sm btn-ghost", style: { marginLeft: "auto" },
         onClick: async () => { await fetch("/api/auth/session", { method:"DELETE", credentials:"same-origin" }); document.querySelector(".modal-bg")?.remove(); A.sessionGuard.expire("オーナー権限をロックしました。続けるには、ログインし直してください"); } }, "ロックする")));
   openModal("システム管理（オーナー）", body, null);
 },
 // DB全体を .db でダウンロード(=全PII)。サーバ側で一貫スナップショットを生成して返す。
 async ownerDownloadDB() {
   if (!(await A.ensureOwner())) return;
   toast("保存ファイルを準備中…", "ok");
   try {
     const res = await api.request("/api/owner/db-download", { headers: A._ownerHeaders() });
     if (!res.ok) { const j = await res.json().catch(() => ({})); return toast("失敗: " + (j.error || res.status), "err"); }
     const blob = await res.blob();
     const name = KTTAFiles.fromResponse(res, KTTAFiles.exportName("DBバックアップ", "db"));
     const url = URL.createObjectURL(blob);
     const a = document.createElement("a"); a.href = url; a.download = name;
     document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
     toast("DBを保存しました（" + name + "）", "ok");
   } catch (e) { toast("通信エラー: " + e.message, "err"); }
 },
// 全選手削除(オーナー)。件数の打鍵確認 + 担当コード + 実行前自動バックアップ。
 async ownerDeleteAllPlayers() {
   if (!(await A.ensureOwner())) return;
   const players = await api.get("/api/players");
   const total = (players || []).length;
   if (!total) return toast("削除する選手がいません", "ok");
   const cntInput = h("input", { className: "input", inputmode: "numeric", placeholder: "現在の選手数を入力" });
   const opInput = h("input", { className: "input", placeholder: "操作担当コード（氏名は入力しない）", value: A.ownerOperator() });
   const msg = h("div", { className: "text-xs", style: { color: "#b91c1c", minHeight: "16px", marginTop: "4px" } });
   const body = h("div", {},
     h("div", { className: "text-sm", style: { lineHeight: 1.7, marginBottom: "10px" } },
       "全 ", h("b", {}, String(total)), " 名の選手を削除します。",
       h("b", { style: { color: "#b91c1c" } }, "取り消せません"), "（実行前に自動でバックアップを取得します）。", h("br"),
       "確認のため、現在の選手数 ", h("b", {}, String(total)), " を入力してください。"),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手数の確認"), cntInput),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "操作担当コード"), opInput), msg);
   const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
     h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "キャンセル"),
     h("button", { className: "btn btn-danger", onClick: async () => {
       const operator = (opInput.value || "").trim();
       if (!/^[A-Za-z0-9_-]{3,32}$/.test(operator)) { msg.textContent = "3〜32文字の英数字・ハイフン・アンダースコアで入力してください"; return; }
       const r = await A.ownerFetch("/api/owner/players/delete-all", { method: "POST", body: { confirm: Number(cntInput.value), operator } });
       if (r.ok && r.json && r.json.ok) { bg.remove(); toast("全選手を削除しました（バックアップ: " + (r.json.backup || "") + "）", "ok"); A.reload(); }
       else { msg.textContent = (r.json && r.json.error) || ("失敗 (" + r.status + ")"); }
     } }, "全選手を削除する"));
   const bg = openModal("全選手の削除（オーナー）", body, foot);
 },
 // 選手登録台帳との統合(オーナー)。①ファイルを選ぶ→②件数と保留の一覧(書き込まない)→③担当コードを入れて実行。
 async ownerRegistrySync() {
   if (!(await A.ensureOwner())) return;
   let reg = null;
   const file = h("input", { type: "file", accept: ".xlsx,.json", className: "input" });
   const opInput = h("input", { className: "input", placeholder: "操作担当コード（氏名は入力しない）", value: A.ownerOperator() });
   const out = h("div", { className: "text-sm", style: { lineHeight: 1.7, marginTop: "8px" } });
   const msg = h("div", { className: "text-xs", style: { color: "#b91c1c", minHeight: "16px", marginTop: "4px" } });
   const runBtn = h("button", { className: "btn btn-danger", disabled: true }, "この内容で統合する");
   const line = (r) => "統合 " + r.merged_pairs + "件・更新 " + r.updated + "件・新規 " + r.created + "件・本番にのみ " + r.prod_only + "件・保留 " + r.hold + "件";
   const show = (r) => {
     out.textContent = "";
     out.appendChild(h("div", { className: "font-bold" }, line(r)));
     out.appendChild(h("div", { className: "text-xs text-sub" }, "保留は統合も更新もしません。同じ漢字で読みが違う組です。本人かどうかを確かめてから、選手の統合で手作業で合わせてください。"));
     (r.hold_list || []).forEach(x => out.appendChild(h("div", { style: { borderTop: "1px solid var(--border)", padding: "6px 0", fontSize: "13px" } },
       h("div", {}, "台帳 ", h("b", {}, x.name), "（" + (x.furigana || "読みなし") + "）", x.team || ""),
       x.candidates.map(c => h("div", { className: "text-sub" }, "今のDB ", c.name, "（" + (c.furigana || "読みなし") + "）", TT.playerTeamLabel(c), "：", c.reason)))));
   };
   file.addEventListener("change", async () => {
     msg.textContent = ""; out.textContent = "照合しています…"; runBtn.disabled = true; reg = null;
     const f = file.files[0];
     try {
       if (/\.json$/i.test(f.name)) reg = { registry: JSON.parse(await f.text()) };
       else {
         const bytes = new Uint8Array(await f.arrayBuffer());
         let bin = ""; for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
         reg = { xlsx_base64: btoa(bin) };
       }
     } catch (e) { out.textContent = ""; msg.textContent = "ファイルを読めませんでした"; return; }
     const r = await A.ownerFetch("/api/owner/player-registry/sync", { method: "POST", body: reg });
     if (!r.ok) { out.textContent = ""; msg.textContent = (r.json && r.json.error) || ("失敗 (" + r.status + ")"); return; }
     show(r.json); runBtn.disabled = false;
   });
   runBtn.addEventListener("click", async () => {
     const operator = (opInput.value || "").trim();
     if (!/^[A-Za-z0-9_-]{3,32}$/.test(operator)) { msg.textContent = "3〜32文字の英数字・ハイフン・アンダースコアで入力してください"; return; }
     runBtn.disabled = true; msg.textContent = "";
     const r = await A.ownerFetch("/api/owner/player-registry/sync", { method: "POST", body: Object.assign({}, reg, { apply: true, operator }) });
     if (r.ok && r.json) {
       out.textContent = "";
       out.appendChild(h("div", { className: "font-bold" }, "統合しました。" + line(r.json)));
       out.appendChild(h("div", {}, "今の選手数: " + r.json.players_now + "人"));
       out.appendChild(h("div", {}, "実行前のバックアップ: " + (r.json.backup || "")));
       toast("選手台帳を統合しました", "ok");
     } else { msg.textContent = (r.json && r.json.error) || ("失敗 (" + r.status + ")"); runBtn.disabled = false; }
   });
   const body = h("div", {},
     h("div", { className: "text-sm", style: { lineHeight: 1.7, marginBottom: "10px" } },
       "選手登録リストのExcel(.xlsx)を選ぶと、書き込まずに件数を出します。内容を確かめてから実行してください。実行前に自動でバックアップを取ります。"),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手登録リスト（.xlsx）"), file),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "操作担当コード"), opInput), out, msg);
   const foot = h("div", { className: "flex gap-2", style: { justifyContent: "flex-end" } },
     h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "閉じる"), runBtn);
   const bg = openModal("選手登録台帳と統合（オーナー）", body, foot);
 },
 async ownerPurgePII() {
   if (!(await A.ensureOwner())) return;
   if (!confirm("保持期間を過ぎた申込の連絡先(PII)を一括で匿名化します。\n（申込の件数・集計は残り、連絡先のみ消えます。取り消せません）\n実行しますか？")) return;
   const r = await A.ownerFetch("/api/admin/purge-submission-pii", { method: "POST", body: {} });
   if (r.ok) toast("連絡先を消しました", "ok");
   else toast("失敗: " + ((r.json && r.json.error) || r.status), "err");
 },
 async ownerAudit({ loginsOnly = false } = {}) {
   if (!(await A.ensureOwner())) return;
   const [r, access] = await Promise.all([
     A.ownerFetch("/api/owner/audit?limit=200"),
     loginsOnly ? null : A.ownerFetch("/api/owner/access-audit?limit=200"),
   ]);
   const body = h("div", {});
   const stamp = value => new Date(value).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
   const loginLog = r.json?.login_log;
   const loginLabels = { email_code: "メール認証", passkey: "パスキー", passkey_reauth: "パスキーで再確認",
     backup_code: "予備コード", trusted_device: "登録済み端末" };
   const logins = h(loginsOnly ? "section" : "details", {
     open: !loginsOnly, style: { marginBottom: "16px", overflowWrap: "anywhere" },
   }, loginsOnly ? h("p", { className: "text-sm text-sub" }, "日本時間・最新200件")
     : h("summary", { className: "font-bold" }, "ログイン履歴（日本時間・最新200件）"));
   if (!r.ok || loginLog === null) logins.append("ログイン履歴を取得できませんでした。");
   else if (!Array.isArray(loginLog)) logins.append("ログイン履歴は、個人アカウントでログインしたオーナーのみ確認できます。");
   else if (!loginLog.length) logins.append("ログイン履歴はまだありません。");
   else for (const e of loginLog) logins.append(h("div", { style: { borderBottom: "1px solid var(--border)", padding: "6px 0" } },
     h("time", { dateTime: new Date(e.occurred_at).toISOString(), className: "text-sub" }, stamp(e.occurred_at)), "　",
     h("b", {}, e.name || "氏名未登録"), "　", e.operator, "　", loginLabels[e.method] || "認証"));
   body.append(logins);
   if (loginsOnly) {
     openModal("ログイン履歴", body, null, { trapFocus: true });
     return;
   }
   const log = r.json?.log || [];
   const accessLog = access?.json?.log || [];
   const security = r.json?.security;
   const section = h("details", { style: { marginBottom: "16px", overflowWrap: "anywhere" } },
     h("summary", { className: "font-bold" }, "セキュリティ記録・通知状況（日本時間）"));
   if (!security) section.append("記録を取得できませんでした。");
   else {
     for (const a of security.alerts) {
       const pending = !a.sent || a.sent < a.detected;
       const recipient = a.recipient === "owner" ? "復旧対象者" : "事務局";
       section.append(h("p", {}, a.label + "（" + recipient + "）：" + (pending
         ? "通知待ち（検知 " + stamp(a.detected) + "）" : "メールサーバー受付 " + stamp(a.sent))));
     }
     if (!security.events.length) section.append("セキュリティ記録はありません。");
     for (const e of security.events) section.append(h("div", { style: { borderBottom: "1px solid var(--border)", padding: "6px 0" } },
       stamp(e.at) + "　", h("b", {}, e.label), "　" + [e.method, e.route || "未判定"].filter(Boolean).join(" ") + (e.status ? "　HTTP " + e.status : ""),
       h("div", { className: "text-xs text-sub" }, [e.source && "接続元 " + e.source, e.subject && "対象 " + e.subject].filter(Boolean).join("　"))));
   }
   body.append(section);
   body.appendChild(h("div", { className: "font-bold", style: { marginBottom: "6px" } }, "管理操作"));
   if (!log.length) body.appendChild(h("div", { className: "empty-state", style: { padding: "10px" } }, "まだ管理操作の記録がありません。"));
   else log.forEach(e => body.appendChild(h("div", { style: { borderBottom: "1px solid var(--border)", padding: "6px 2px", fontSize: "12px", lineHeight: 1.6 } },
     h("span", { style: { color: "var(--sub)" } }, (e.ts || "")), " ",
     h("b", {}, e.action), e.detail ? (" " + e.detail) : "",
     e.operator ? h("span", { style: { color: "#0369a1" } }, "　／" + e.operator) : null,
     e.ip ? h("span", { style: { color: "var(--sub)" } }, "　(" + e.ip + ")") : null)));
   body.appendChild(h("div", { className: "font-bold", style: { margin: "18px 0 6px" } }, "データアクセス"));
   body.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "6px" } }, "氏名・連絡先・パスワード・認証コードは記録しません。主体と対象は復元不能な監査ID、時刻、操作だけを記録します。"));
   if (!accessLog.length) body.appendChild(h("div", { className: "empty-state", style: { padding: "10px" } }, "まだアクセス記録がありません。"));
   else accessLog.forEach(e => body.appendChild(h("div", { style: { borderBottom: "1px solid var(--border)", padding: "6px 2px", fontSize: "12px", lineHeight: 1.6 } },
     h("span", { style: { color: "var(--sub)" } }, e.occurred_at || ""), " ",
     h("b", {}, (e.principal_type || "anonymous") + (e.principal_id ? " / " + e.principal_id : "")), " ",
     (e.action || ""), " ", (e.resource_type || "") + (e.resource_id ? " / " + e.resource_id : ""),
     h("span", { style: { color: "var(--sub)" } }, "　" + (e.method || "") + " " + (e.status || "")))));
   openModal("オーナー監査ログ", body, null);
 },
 // 選手マージ履歴 + 取り消し(unmerge)。LIFO制約(新しいマージから順に取り消す)はサーバが守る。
 async ownerMergeHistory() {
   if (!(await A.ensureOwner())) return;
   const r = await A.ownerFetch("/api/player-merges?limit=100");
   const merges = (r.json && r.json.merges) || [];
   const body = h("div", {});
   if (!merges.length) body.appendChild(h("div", { className: "empty-state", style: { padding: "14px" } }, "まだマージ記録がありません。"));
   else merges.forEach(m => {
     const undone = !!m.undone_at;
     body.appendChild(h("div", { style: { borderBottom: "1px solid var(--border)", padding: "8px 2px",
       fontSize: "12.5px", lineHeight: 1.6, opacity: undone ? 0.6 : 1 } },
       h("div", { className: "flex", style: { alignItems: "center", gap: "8px" } },
         h("div", { style: { flex: 1, minWidth: 0 } },
           h("b", {}, m.dup_name || m.dup_id), h("span", { className: "text-sub" }, m.dup_team ? `(${m.dup_team})` : ""),
           " → ", h("b", {}, m.survivor_name || m.survivor_id), h("span", { className: "text-sub" }, m.survivor_team ? `(${m.survivor_team})` : ""),
           undone ? h("span", { style: { marginLeft: "6px", fontSize: "11px", fontWeight: 700, background: "#f1f5f9", color: "#475569", borderRadius: "999px", padding: "1px 8px" } }, "取消済") : null),
         undone ? null : h("button", { className: "btn btn-sm btn-danger", onClick: async () => {
           if (!confirm(`「${m.dup_name || m.dup_id}」→「${m.survivor_name || m.survivor_id}」のマージを取り消し、2人に分離します。\nマージで移した戦績・記録だけが元に戻ります。よろしいですか?`)) return;
           const rr = await A.ownerFetch(`/api/player-merges/${m.id}/undo`, { method: "POST", body: {} });
           const j = rr.json || {};
           if (!rr.ok || j.error) return toast("取り消し失敗: " + (j.error || rr.status), "err");
           toast("マージを取り消しました" + (j.skipped ? `（手修正済みの${j.skipped.length}行は温存）` : ""), "ok");
           A._playerSuggestCache = null;
           if (await A.loadList("players", true)) A.renderPlayers();
           document.querySelector(".modal-bg")?.remove(); A.ownerMergeHistory();
         } }, "取り消す")),
       h("div", { className: "text-xs text-sub" },
         (m.merged_at || ""), m.operator ? `　実施: ${m.operator}` : "",
         undone ? `　取消: ${m.undone_at}${m.undo_operator ? " / " + m.undo_operator : ""}` : ""),
       m.identity_change?.kind ? h("p", {}, `${m.identity_change.kind === "surname_change" ? "改姓" : m.identity_change.kind === "name_completion" ? "氏名補完" : "重複・表記違い"}：${m.identity_change.old_name} → ${m.identity_change.new_name}（変更日：${m.identity_change.changed_on || "不明"}）`) : null));
   });
   openModal("選手マージ履歴", body, null);
 },
});

// ═══════════════════════════════════════════════════════
// 進行管理 (Operations) モジュール
// ═══════════════════════════════════════════════════════
// 大会当日の進行管理。サーバーの台割と進行状態から、呼出、審判、結果入力、印刷を操作する。
const O = {
 tournamentId: null,
 state: null,
 poller: null,
 _es: null,            // SSE (EventSource) 接続 (#264)
 _sseLastMsg: 0,       // 直近にSSEメッセージを受けた時刻 (健全性判定用)
 selectedEvent: "",
 _refreshId: 0,

 stop() {
   if (O.poller) clearInterval(O.poller);
   O.poller = null;
   TT.matchPaper?.stop();
   O._closeOpsStream();
   O._selection = null;
   O._request = null;
 },

 async init(requestedId) {
 const previousId = O.tournamentId;
 const selection = O._resetSelection(requestedId || "");
 const main = document.getElementById("opMain");
 main.replaceChildren(O._opEmpty("大会を読み込んでいます…"));
 const sel = document.getElementById("opTournamentSel");
 if (!A.spectatorOnly && !A.entryOnly && !document.getElementById("opDemoLink")) {
   sel.parentNode.append(h("form",{id:"opDemoLink",action:"/api/auth/demo-launch",method:"post",target:"_blank",rel:"noopener"},
     h("button",{type:"submit",className:"btn btn-sm btn-ghost",title:"別環境の架空大会を開きます"},"運営デモ（100人）")));
 }
 sel.replaceChildren(h("option", { value: "" }, "大会を読み込んでいます…"));
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
 try {
 // 大会セレクタ: 進行中 → 準備中 → 予定 → 終了 の順で並べる
 const ts = await api.get("/api/tournaments");
 if (selection !== O._selection) return;
 if (!Array.isArray(ts)) throw new Error(ts?.error || "大会一覧を読み込めませんでした。");
 clear(sel);
 sel.appendChild(h("option", { value: "" }, "— 大会を選択 —"));
 const order = { ongoing: 0, preparation: 1, scheduled: 2, completed: 3, cancelled: 4 };
 // 進行管理(LIVE)は「進行中」の大会のみ表示。
 // ただし管理中(選択中)の大会は、状態が変わっても消えないよう残す。
 const sorted = [...ts]
   .filter(t => t.status === "ongoing" || t.id === requestedId || (!requestedId && t.id === previousId))
   .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
 const statusLabel = {
   ongoing: "進行中", preparation: "準備中",
   scheduled: "予定", completed: "終了", cancelled: "中止"
 };
 sorted.forEach(t => {
   const sl = statusLabel[t.status] || "予定";
   sel.appendChild(h("option", { value: t.id, dataset: { status: t.status || "", date: t.date || "", name: t.name || "" } },
     `[${sl}] ${t.name} (${t.date || ""})`));
 });
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
 // 対昨年比較セレクタ用に全大会を保持し、比較対象プルダウンを構築
 O._allTournaments = ts;
 O._populateCompare();

 // 指定大会が見つからなくても、別の大会へ自動で切り替えない。
 if (requestedId && !sorted.some(t => t.id === requestedId)) {
   O.selectTournament("", { keepHash: true });
   main.replaceChildren(O._opEmpty("指定された大会を開けません。大会一覧を確認してください。"));
   return;
 }
 const ongoing = sorted.filter(t => t.status === "ongoing");
 const id = requestedId || sorted.find(t => t.id === previousId)?.id ||
   (A.spectatorOnly && ongoing.find(t => t.name.startsWith("大会運営デモ"))?.id) || (ongoing.length === 1 ? ongoing[0].id : "");
 // QRの照合完了までは、別の用紙に切り替わっていないか判定するため元のURLを保つ。
 await O.selectTournament(id,{keepHash:!!A.paperCode?.()});
 } catch (e) {
   if (selection !== O._selection) return;
   console.error("[Operations init error]", e);
   const main = document.getElementById("opMain");
   if (main) {
     clear(main);
     main.appendChild(h("div", { className: "empty-state",
       style: { color: "var(--accent)", padding: "20px" } },
       "進行管理初期化エラー: " + (e.message || e)));
   }
 }
 },

 // 対昨年比較プルダウンを構築(選択中の大会に対する「昨年の同大会」を運営が指定)。
 _populateCompare() {
   const csel = document.getElementById("opCompareSel");
   if (!csel) return;
   const ts = O._allTournaments || [];
   const cur = ts.find(t => t.id === O.tournamentId);
   clear(csel);
   csel.appendChild(h("option", { value: "" }, "なし（表示しない）"));
   ts.filter(t => t.id !== O.tournamentId)
     .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
     .forEach(t => csel.appendChild(h("option", { value: t.id }, `${t.name}（${t.date || "日付未定"}）`)));
   csel.value = (cur && cur.compare_tournament_id) || "";
   csel.disabled = !O.tournamentId;
 },
 async setCompare(compareId) {
   if (!O.tournamentId) return;
   const r = await api.put(`/api/admin/tournaments/${O.tournamentId}/compare`, { compare_id: compareId || "" });
   if (r && r.error) { toast(r.error, "err"); return; }
   const cur = (O._allTournaments || []).find(t => t.id === O.tournamentId);
   if (cur) cur.compare_tournament_id = compareId || "";
   toast(compareId ? "対昨年の比較対象を設定しました" : "対昨年の比較を解除しました", "ok");
   O.reload();
 },

 _resetSelection(id) {
   O.stop();
   O._selection = Symbol();
   O.tournamentId = id;
   O.state = null;
   O.selectedEvent = "";
   O._renderPending = false;
   O._opMatchList = null;
   O._opMatchRequest = null;
   O._opMatchSig = null;
   O._opMatchErr = false;
   O._opBracketPanelEl = null;
   O._bracketRev = {};
   O._vbReload = O._vbEvent = null;
   O.best8 = null;
   O.teamRosterTid = null;
   O.teamRosterMap = O.teamRosterByEid = null;
   return O._selection;
 },

 selectTournament(id, { keepHash = false } = {}) {
 O._resetSelection(id);
 if (!A.spectatorOnly && !keepHash) {
   history.replaceState(null, "", "#operations" + (id ? "/" + encodeURIComponent(id) : ""));
 }
 const sel = document.getElementById("opTournamentSel");
 sel.value = id;
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
 const main = document.getElementById("opMain");
 main.replaceChildren(O._opEmpty(id ? "進行状況を読み込んでいます…" :
   sel.options.length > 1 ? "大会を選択してください。" : "進行中の大会がありません。大会一覧から対象の大会を開いてください。"));
 O._populateCompare();
 const liveLink = document.getElementById("opLiveLink");
 if (liveLink) {
   liveLink.href = id ? ("/viewer/live/?t=" + encodeURIComponent(id)) : "#";
   liveLink.style.opacity = id ? "1" : "0.4";
   liveLink.style.pointerEvents = id ? "auto" : "none";
 }
 if (!id) return;
 const ready = O.reload();
 O.initPullToRefresh();   // スワイプ更新を有効化 (#238)
 O.initRenderGuard();     // 操作中の再描画保留(#11: 押そうとした行が動く問題への対策)
 O._initNet();            // オフライン/送信待ち監視を有効化 (#線断対策)
 // 自動更新 (1.5秒): SSE が生きている間は省略。SSE 断時のフォールバックとして ops-version をポーリング。
 O.poller = setInterval(() => O.tick(), 1500);
 return ready;
 },

 // ── SSE リアルタイム push (#264) ──
 // サーバが変化を即push。EventSource は自動再接続。SSE 不可/断の環境では tick がポーリング代替。
 _initOpsStream() {
   O._closeOpsStream();
   if (typeof EventSource === "undefined" || !O.tournamentId) return;
   try {
     const es = new EventSource("/api/public/tournaments/" + encodeURIComponent(O.tournamentId) + "/ops-stream");
     O._es = es;
     es.onmessage = (e) => {
       if (O._es !== es) return;
       O._sseLastMsg = Date.now();   // ping/hello/ops いずれでも健全性を更新
       let d = null; try { d = JSON.parse(e.data || "{}"); } catch (_) {}
       if (d && (d.type === "ops" || (d.type === "hello" && O.state))) O.reload(true);
     };
     es.onerror = () => { /* 自動再接続。復帰までは tick(ポーリング)が代替 */ };
   } catch (e) { /* SSE 不可環境 → tick が代替 */ }
 },
 _closeOpsStream() {
   if (O._es) { try { O._es.close(); } catch (e) {} O._es = null; }
   O._sseLastMsg = 0;
 },

 // 変化検知ティック (重い /operations 取得・再描画は変化時のみ)。
 // SSE が生きている間 (直近メッセージ < 7秒) はポーリングを省略 (SSE が変化を即push)。
 async tick() {
 if (!O.tournamentId || !O._selection || O._request) return;
 if (O.state && !O._netDown && O._sseLastMsg && (Date.now() - O._sseLastMsg) < 7000) return;
 const selection = O._selection;
 try {
   const v = await api.get(O._operationsUrl("?view=version"));
   if (selection !== O._selection || O._request) return;
   if (v?.v === undefined) throw new Error("同期できません");
   if (v.v !== O.state?.revision || O._netDown || !api.online) O.reload(true);
 } catch (e) {
   if (selection === O._selection && !O._request) { O._netDown = true; O._updateNetBar(); }
 }
 },

 // #opMain のスクロール親 (オーバーレイの win or window) を返す
 _opScrollEl() {
   let el = document.getElementById("opMain");
   while (el && el !== document.body) {
     const oy = getComputedStyle(el).overflowY;
     if (oy === "auto" || oy === "scroll") return el;
     el = el.parentElement;
   }
   return window;
 },

 // 手動更新ボタン (#238): 自動更新を待たず即座に最新化
 async manualRefresh() {
   const b = document.getElementById("opRefreshBtn");
   const orig = b ? b.textContent : "";
   if (b) { b.disabled = true; b.textContent = "更新中…"; }
   // 手動更新は全データを取り直す (団体名簿も含め最新化)
   try { O._refreshId++; O.teamRosterTid = null; await O.reload(); }
   finally { if (b) { b.disabled = false; b.textContent = orig; } }
 },

 // プル/スワイプ更新 (#238): #opMain の先頭で下方向に引くと更新。touch端末のみ作動。
 initPullToRefresh() {
   const main = document.getElementById("opMain");
   if (!main || main._ptrBound) return;
   main._ptrBound = true;
   let ind = document.getElementById("opPtrInd");
   if (!ind) {
     ind = h("div", { id: "opPtrInd", style: {
       position: "fixed", top: "0", left: "0", right: "0", height: "0", lineHeight: "38px",
       overflow: "hidden", background: "#0ea5e9", color: "#fff", textAlign: "center",
       fontWeight: "800", fontSize: "14px", opacity: "0", transition: "opacity .15s",
       zIndex: "99999", pointerEvents: "none" } });
     document.body.appendChild(ind);
   }
   const TH = 70;
   let startY = 0, pulling = false;
   main.addEventListener("touchstart", (e) => {
     const sc = O._opScrollEl();
     const top = sc === window ? window.scrollY : sc.scrollTop;
     pulling = (top <= 0 && e.touches.length === 1);
     startY = pulling ? e.touches[0].clientY : 0;
   }, { passive: true });
   main.addEventListener("touchmove", (e) => {
     if (!pulling) return;
     const dy = e.touches[0].clientY - startY;
     if (dy > 0) {
       ind.style.opacity = "1";
       ind.style.height = Math.min(dy, TH + 24) + "px";
       ind.textContent = dy >= TH ? "離して更新" : "↓ 引いて更新";
     } else { ind.style.opacity = "0"; ind.style.height = "0"; }
   }, { passive: true });
   const end = (e) => {
     if (!pulling) return;
     pulling = false;
     const y = (e.changedTouches && e.changedTouches[0]) ? e.changedTouches[0].clientY : startY;
     ind.style.opacity = "0"; ind.style.height = "0";
     if (y - startY >= TH) O.manualRefresh();
   };
   main.addEventListener("touchend", end);
   main.addEventListener("touchcancel", end);
 },

 // 操作中の再描画保留 (#11): 他端末の操作でSSE/ポーリングが再描画を起こすたびに
 // #opMain を丸ごと差し替えていたため、タップした瞬間に押そうとした行が動いて誤タップになる
 // ことがあった。指(ポインタ)が触れている間は再描画をせず、離した直後にまとめて反映する。
 // render() 自体の出力ロジックは変更しない(表示は今まで通り、タイミングだけ安全にする)。
 initRenderGuard() {
   const main = document.getElementById("opMain");
   if (!main || main._rgBound) return;
   main._rgBound = true;
   const start = () => { O._touchBusy = true; O._touchBusySince = Date.now(); };
   const end = () => {
     // タップのクリック処理が確実に終わってから解除(着地直後にDOMが動くのを防ぐ)
     setTimeout(() => {
       O._touchBusy = false;
       if (O._renderPending) { O._renderPending = false; O._doRender(); }
     }, 220);
   };
   main.addEventListener("pointerdown", start, { passive: true });
   main.addEventListener("pointerup", end, { passive: true });
   main.addEventListener("pointercancel", end, { passive: true });
 },

 // 通信状態バー (#線断対策): オフライン/送信待ちを画面上部に常時表示
 _updateNetBar() {
   const pend = (typeof api !== "undefined" && api.pendingCount) ? api.pendingCount() : 0;
   const down = (typeof api !== "undefined" && api.online === false) || O._netDown === true;
   const status = document.querySelector("#opMain .od-link");
   if (status && down) status.textContent = "最終取得時の台配置・再接続中";
   let bar = document.getElementById("opNetBar");
   if (!down && pend === 0) { if (bar) bar.style.display = "none"; return; }
   if (!bar) {
     bar = h("div", { id: "opNetBar", style: { position: "fixed", top: "0", left: "0", right: "0",
       zIndex: "99998", textAlign: "center", fontWeight: "800", fontSize: "13px",
       padding: "7px 12px", color: "#fff", boxShadow: "0 2px 8px rgba(0,0,0,.25)",
       display: "flex", justifyContent: "center", alignItems: "center", gap: "10px", flexWrap: "wrap" } });
     document.body.appendChild(bar);
   }
   bar.style.display = "flex";
   clear(bar);
   bar.style.background = down ? "#b91c1c" : "#0ea5e9";
   const msg = down
     ? "通信が切れています。送信待ちは復帰後に送ります。印刷・QR報告・承認は再接続後に確認してください" + (pend > 0 ? "（送信待ち " + pend + "件）" : "")
     : "↑ 送信待ち " + pend + "件 を送信中…";
   bar.appendChild(h("span", {}, msg));
   const miniBtn = (label, onClick) => h("button", {
     onClick,
     style: { background: "rgba(255,255,255,.22)", color: "#fff", border: "1px solid rgba(255,255,255,.6)",
       borderRadius: "6px", padding: "3px 10px", fontWeight: "700", fontSize: "12px", cursor: "pointer" } }, label);
   if (pend > 0) {
     bar.appendChild(miniBtn("今すぐ送信", () => {
       try { TT.toast("送信を試みます…", "ok"); } catch (e) {}
       if (api.flushQueue) api.flushQueue();
       if (O.reload) O.reload(true);
     }));
   }
   if (down) {
     bar.appendChild(miniBtn("再接続を確認", () => { if (O.reload) O.reload(); }));
   }
 },
 // 送信待ちキュー/オンライン状態の監視を一度だけ仕込む
 _initNet() {
   if (O._netInit) return; O._netInit = true;
   const resume = () => { if (O._selection && !document.hidden) O.reload(true); };
   window.addEventListener("online", resume);
   document.addEventListener("visibilitychange", resume);
   api.onQueueDrop = () => { toast("送信できない操作があります。大会の未反映一覧を確認してください。","warn"); resume(); };
   api.onConflict = () => { resume(); };
   if (typeof api !== "undefined" && api.onPending) api.onPending(() => O._updateNetBar());
   if (typeof api !== "undefined") api.onQueueFlushed = (n) => {
     try { TT.toast((n || "") + "件の保存操作を送信しました", "ok"); } catch (e) {}
     O._netDown = false; O.reload();
   };
 },

 // render() 本体の呼び出し(スクロール位置保持+描画エラーの受け皿)。reload() と
 // initRenderGuard() の両方から呼ばれる(操作中は保留され、指を離した直後にここへ合流する)。
 _doRender() {
 const main = document.getElementById("opMain");
 try {
   // 再描画でスクロール位置が先頭に戻らないよう保持 (4秒ポーリング/対戦操作後も維持)
   const sc = O._opScrollEl();
   const sy = sc ? (sc === window ? window.scrollY : sc.scrollTop) : 0;
   O.render();
   if (sc && sy) requestAnimationFrame(() => {
     try { if (sc === window) window.scrollTo(0, sy); else sc.scrollTop = sy; } catch (e) {}
   });
 } catch (renderErr) {
   console.error("[Operations render error]", renderErr);
   if (main) {
     clear(main);
     main.appendChild(h("div", { className: "empty-state",
       style: { color: "var(--accent)", padding: "20px" } },
       h("div", { className: "font-bold mb-2" }, "進行管理の描画でエラーが発生しました"),
       h("div", { className: "text-sm" }, String(renderErr.message || renderErr)),
       h("div", { className: "text-xs text-sub mt-2" },
         "同じエラーが続く場合は、画面の写真を撮ってシステムの管理担当にお知らせください。"),
       h("button", { className: "btn btn-sm mt-2",
         onClick: () => O.reload() }, "再読込")));
   }
 }
 },

 _operationsUrl(query = "") {
   return "/api/tournaments/" + encodeURIComponent(O.tournamentId) + "/operations" + query;
 },

 // 進行画面の再読込。取得中に大会や台管理の表示先が切り替わった場合に、古い応答で表示を戻さない。
 async reload(silent,deskRequest) {
 if (!O.tournamentId || !O._selection) return;
 const request = O._request = Symbol();
 const id = O.tournamentId;
 const main = document.getElementById("opMain");
 try {
 // 「操作しているPCをリアルタイムに」近づけるため、必要な取得を並列化 (#263)。
 //  operations/best8=結果訂正にも追随 / team-rosters=大会切替・手動更新時のみ。
 // 旧: 3本を逐次awaitしていたため操作のたびに往復が積み上がっていた → Promise.allで1往復に短縮。
 const needRosters = !A.entryOnly && O.teamRosterTid !== id;
 const [state, tr, b] = await Promise.all([
   deskRequest || (!A.entryOnly && TT.matchPaper?.loadDesk ? TT.matchPaper.loadDesk(id) : api.get(O._operationsUrl())),
   needRosters ? api.get("/api/tournaments/" + encodeURIComponent(id) + "/team-rosters").catch(() => null) : Promise.resolve(null),
   A.entryOnly ? null : api.get("/api/tournaments/" + encodeURIComponent(id) + "/best8").catch(() => null),
 ]);
 if (request !== O._request) return;
 if (state.tournament?.id !== id || state.error) {
   O._netDown = true;
   if (main) {
     clear(main);
     main.appendChild(h("div", { className: "empty-state",
       style: { color: "var(--accent)", padding: "20px" } },
       "進行管理データの取得に失敗しました: " + (state.error || "不明")));
   }
   return;
 }
 O.state = state;
 if (!A.entryOnly && state.tournament.public_view_enabled) {
   if (!O._es) O._initOpsStream();
 } else if (O._es) O._closeOpsStream();
 api.online = true; O._netDown = false; O._updateNetBar();   // 取得成功 → オンライン表示 (#線断対策)
 if (needRosters && tr) {   // 団体名簿は静的: 大会切替/手動更新時のみ反映 (操作のたびの再取得を廃止)
   O.teamRosterTid = O.tournamentId;
   const map = {}, byEid = {};
   (tr.rosters || []).forEach(r => {
     if (r.entrant_id) byEid[r.entrant_id] = r.members;
     const k = O._normTeam(r.team_name);
     if (k && !map[k]) map[k] = r.members;
   });
   O.teamRosterMap = map; O.teamRosterByEid = byEid;
 }
 if (b?.events) O.best8 = b.events;
 // 操作中(指/ポインタが#opMainに触れている間)は再描画を保留し、離した直後にまとめて反映する
 // (#11: 他端末の更新のたびにDOMが差し替わり、押そうとした行が動いて誤タップになる問題への対策)。
 const stale = O._touchBusy && (Date.now() - (O._touchBusySince || 0) > 4000);
 if (O._touchBusy && !stale) { O._renderPending = true; } else { O._doRender(); }
 } catch (e) {
   if (request !== O._request) return;
   if (!silent) console.error("[Operations fetch error]", e);
   // オフライン/回線断: すでに表示済みなら画面を消さず維持 (#線断対策で運用継続)。
   // 呼出/結果入力/修正は opSend が端末に保存し、回線復旧で自動送信される。
   O._netDown = true; O._updateNetBar();
   if (main && !O.state) {
     clear(main);
     main.appendChild(h("div", { className: "empty-state", style: { color: "var(--sub)", padding: "20px" } },
       h("div", { className: "font-bold mb-2" }, "接続を確認しています…"),
       h("div", { className: "text-sm" }, "オフラインの可能性があります。操作は端末に保存され、復旧時に自動送信されます。"),
       h("button", { className: "btn btn-sm mt-2", onClick: () => O.reload() }, "再試行")));
   }
 } finally {
   if (request === O._request) O._request = null;
 }
 },

 // 対昨年 進捗レースの本部版(観戦viewerのrenderVsPrevHeroの縮約)。
 // getOperationState が vs_prev({name,pct,done,delta})を既に返しているのに本部画面には
 // 出ていなかった(観戦側のみ)。進捗カード内に昨年ゴーストバー+差分1行で常時可視化する。
 // vs_prev 無し(比較対象未設定/初年)は何も出さない(グレースフル)。
 renderVsPrevRow(state) {
 const prev = state && state.vs_prev;
 if (!prev) return null;
 const ppct = Math.round((prev.pct || 0) * 100);
 const d = prev.delta || 0;
 const dNode = d > 0 ? h("span", { className: "vp-up" }, "+" + d + "試合 先行")
   : d < 0 ? h("span", { className: "vp-down" }, Math.abs(d) + "試合 遅れ")
   : h("span", { className: "vp-even" }, "ほぼ同ペース");
 return h("div", {},
   h("div", { className: "op-vsprev-bar", title: "昨年(" + (prev.name || "比較大会") + ")の同時刻の消化率" },
     h("div", { className: "op-vsprev-fill", style: { width: ppct + "%" } })),
   h("div", { className: "op-vsprev-line" },
     h("span", {}, "昨年同時刻 " + ppct + "% (" + (prev.done || 0) + "試合)"),
     dNode,
     h("span", { className: "text-xs", style: { color: "var(--ink-500)" } }, prev.name || "")));
 },

 render() {
 const main = document.getElementById("opMain");
 if (!main) { console.error("[Operations] opMain element not found"); return; }
 if (!O.state) return;
 const progressOpen = main.querySelector(".op-event-details")?.open;
 const priorBoard = TT.courtBoard.capture(main);
 clear(main);
 if (A.entryOnly) {
   O._renderAssignOnly(main);
   TT.courtBoard.restore(main, priorBoard);
   return;
 }

 // ── サマリ (色付きステータスカード) ──
 const events = Object.keys(O.state.event_stats);
 const totalCompleted = Object.values(O.state.event_stats).reduce((a, e) => a + (e.completed || 0), 0);

 // ── 全体進捗バー + 種目別進捗 (同一カード) ──
 const totalM = O.state.total_matches || 0;
 const pct = totalM > 0 ? Math.round((totalCompleted / totalM) * 100) : 0;
 const progTop = h("div", { className: "op-progress-top" },
   h("div", { className: "op-progress-head" },
     h("span", { className: "op-progress-title" }, "大会全体の進捗"),
     h("span", { className: "op-progress-figure" },
       h("strong", {}, totalCompleted + " / " + totalM), " 試合　",
       h("strong", { style: { color: pct >= 100 ? "#15803d" : "#b45309", fontSize: "18px" } }, pct + "%")),
   ),
   (O.state.progress && O.state.progress.eta_text)
     ? h("div", { className: "op-eta", title: "終了済み試合の平均時間からの推定 (目安)" },
         "推定終了 " + O.state.progress.eta_text + " ごろ　",
         h("strong", { style: { color: "#b45309" } },
           "あと約 " + (O.state.progress.eta_minutes_left >= 60
             ? Math.floor(O.state.progress.eta_minutes_left / 60) + "時間" + (O.state.progress.eta_minutes_left % 60) + "分"
             : (O.state.progress.eta_minutes_left || 0) + "分")),
         "（目安・平均 " + O.state.progress.avg_match_min + "分/試合・残り " + O.state.progress.remaining + "試合）")
     : null,
   h("div", { className: "op-progress-bar" },
     h("div", { className: "op-progress-fill" + (pct >= 100 ? " done" : ""),
       style: { width: pct + "%" } },
       pct >= 12 ? h("span", { className: "op-progress-pct" }, pct + "%") : null)),
   O.renderVsPrevRow(O.state),
 );
 // 種目別進捗を同じカード内・バーの直下に
 if (events.length) {
   const progList = h("div", { className: "ev-progress-list", style: { marginTop: "12px" } });
   events.forEach(ev => {
     const st = O.state.event_stats[ev] || {};
     const total = st.total || 0, done = st.completed || 0;
     const epct = total > 0 ? Math.round((done / total) * 100) : 0;
     const isDone = total > 0 && done >= total;
     progList.appendChild(h("div", { className: "ev-progress" + (isDone ? " done" : "") },
       h("span", { className: "ev-name" },
         h("span", { className: "ev-priority", style: { background: TT.eventColor(ev).bg } }), ev),
       h("span", { className: "ev-count" },
         isDone ? h("span", { className: "ev-done-tag" }, "完了") : `${done} / ${total}`),
       h("span", { className: "ev-bar" }, h("span", { style: { width: epct + "%" } }))));
   });
   progTop.appendChild(h("details", { className: "op-event-details", open: progressOpen || null },
     h("summary", {}, "種目別進捗 (" + events.length + ")"), progList));
 }
 main.appendChild(progTop);

 // サマリをタブ化 (クリックで該当状態の試合に振り分け)。バッジ件数は従来どおり。
 const opTabDefs = [
   { key: "ongoing", scls: "s-ongoing", numCls: "st-ongoing", label: "進行中", num: O.state.on_table.length },
   { key: "callable", scls: "s-callable", numCls: "st-callable", label: "呼べる", num: O.state.callable.length },
   { key: "waiting", scls: "s-waiting", numCls: "st-waiting", label: "待機", num: O.state.waiting },
   { key: "done", scls: "s-done", numCls: "st-done", label: "終了", num: totalCompleted },
   { key: "all", scls: "s-total", numCls: "", label: "総試合", num: O.state.total_matches },
 ];
 if (!O.activeOpTab) { const fn = opTabDefs.find(t => t.num > 0); O.activeOpTab = fn ? fn.key : "ongoing"; }
 const opSummary = h("div", { className: "op-summary tabs", role: "group", "aria-label": "試合の状態" });
 opTabDefs.forEach(t => opSummary.appendChild(h("button", {
   className: "op-stat " + t.scls + (O.activeOpTab === t.key ? " active" : ""),
   type: "button", "aria-pressed": String(O.activeOpTab === t.key), "data-status": t.key,
   onClick: () => O.setOpTab(t.key),
 },
   h("div", { className: "op-stat-num " + t.numCls }, String(t.num)),
   h("div", { className: "op-stat-label" }, t.label))));

 // ── 運用バー (常時表示: 種目フィルタ + 敗者審判ルール) ──
 main.appendChild(h("div", { className: "flex gap-2 mb-2 flex-wrap op-actions",
   style: { alignItems: "center" } },
 events.length ? h("select", {
 className: "input input-sm", "aria-label": "種目", style: { width: "180px" },
 onChange: (e) => { O.selectedEvent = e.target.value; O.render(); }
 },
 h("option", { value: "" }, "全種目を表示"),
 ...events.map(ev => h("option", {
 value: ev, selected: ev === O.selectedEvent ? "" : null
 }, ev))
 ) : null,
 h("button", {
 className: "btn btn-sm " + (O.state.tournament.enforce_referee_rule !== 0 ? "btn-ok" : "btn-ghost"),
 onClick: () => O.toggleRefereeRule(),
 title: "敗者は次の試合まで審判担当になります。OFFにするとこの呼出制限をなくします"
 },
 (O.state.tournament.enforce_referee_rule !== 0 ? "● " : "○ ") + "敗者審判ルール"),
 // 直前の操作を取り消す (誤操作/抗議対応 #203)
 h("button", { className: "btn btn-sm btn-ghost",
   title: "結果入力・呼出・修正などの直前の操作を1つ取り消します",
   onClick: () => O.undoLast() }, "↶ 取り消し"),
 // 大会終了 / 再開 (#6 全試合終了で閲覧側からクローズ・結果編集はいつでも可)
 (O.state.tournament.status === "completed")
   ? h("button", { className: "btn btn-sm btn-ghost",
       title: "閲覧側で『終了』表示中。クリックで再開(進行中に戻す)",
       onClick: () => O.reopenTournament() }, "● 終了済（再開）")
   : ((O.state.total_matches > 0 && totalCompleted >= O.state.total_matches)
       ? h("button", { className: "btn btn-sm btn-ok",
           title: "全試合終了。閲覧側で『終了した大会』として表示します(結果編集は引き続き可能)",
           onClick: () => O.closeTournament() }, "大会を終了する")
       : null),
 // 審判結果入力 (本部に来ず審判が報告。テスト→本番の段階運用 #211)
 A.spectatorOnly ? null : h("button", {
   className: "btn btn-sm",
   style: { background: O.state.tournament.referee_input_enabled ? "var(--accent)" : "var(--surface)",
            color: O.state.tournament.referee_input_enabled ? "#fff" : "var(--sub)",
            borderColor: "var(--accent)" },
   title: "審判が結果報告できる専用リンクを発行/管理（テスト→本番）",
   onClick: () => O.openRefereeInput() },
   (O.state.tournament.referee_input_enabled ? "● " : "○ ") + "審判入力"),
 // ツール (折りたたみ)
 A.spectatorOnly ? h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openLayoutSettings() }, "コートの表示設定") : h("details", { className: "op-tools" },
 h("summary", { className: "btn btn-sm btn-ghost", style: { display: "inline-block" } }, "ツール・設定 ▾"),
 h("div", { className: "op-tools-body" },
 // 見出しでグルーピングし、散らばりを解消(#12)。
 h("div", { className: "op-tools-adv", style: { marginTop: 0, paddingTop: 0, borderTop: "none" } }, "表示・編集"),
 h("button", { className: "btn btn-sm", onClick: () => O.openVisualBracket() }, "トーナメント表"),
 h("button", { className: "btn btn-sm", onClick: () => O.openBracketGen() }, "トーナメント生成"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openLayoutSettings() },
 `コートレイアウト (${O.state.tables.length}コート)`),
 h("div", { className: "op-tools-adv" }, "記録・公開"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openOpLog() }, "操作ログ"),
 h("a", { href: `/viewer/#tournament/${O.tournamentId}`, target: "_blank",
 className: "btn btn-sm btn-ghost" }, "公開ページ"),
 // 散在していた端末接続/同期への導線を進行管理にも集約(#12)。A.openLanConnect を再利用。
 h("div", { className: "op-tools-adv" }, "接続・同期"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => A.openLanConnect() }, "会場の他の端末をつなぐ / データ共有"),
 // 高度な操作: JSON入出力は目立たないように最下部へ #279
 h("div", { className: "op-tools-adv" }, "高度な操作"),
 h("button", { className: "btn btn-sm btn-ghost", style: { opacity: ".7", fontSize: "12px" },
   onClick: () => O.openImportBracket() }, "ファイルから読込"),
 h("button", { className: "btn btn-sm btn-ghost", style: { opacity: ".7", fontSize: "12px" },
   onClick: () => O.exportBracket() }, "ファイルに書出"),
 )),
 ));

 // ── コート配置図 (運用の中心) ──
 const { board, list } = O.renderCourtGrid();
 main.prepend(board);
 main.appendChild(list);
 list.appendChild(opSummary);

 // ── 進行状態タブの内容 (サマリのタブで選択した状態の試合のみ表示) ──
 // 進行中/呼べる/終了 は従来どおり操作可。待機/総試合 は一覧(遅延取得)。審判プール・ベスト8は常時表示。
 // 破壊的レビュー案3: 「今やること」をコート配置の直後に置き、トーナメント表(準備・確認用)は
 // その後段に回して主導線を明確にする。
 const opContent = h("div", { id: "opTabContent" });
 list.appendChild(opContent);

 // ── トーナメント表 (対戦の追加/削除・準備確認用) #194: 「今やること」の後段に配置 ──
 try { main.appendChild(O._getOpBracketPanel()); }
 catch (e) { console.warn("[opBracket]", e); }

 const _opTab = O.activeOpTab;
 if (_opTab === "waiting" || _opTab === "all") O._fillOpBrowse(opContent, _opTab);

 // ── 呼べる対戦 (次に呼ぶ — 最頻アクションを上に) ──
 if (_opTab === "callable") {
 const prioDot = (c, label) => h("span", { style: { display: "inline-flex", alignItems: "center",
   gap: "3px", fontSize: "11px", color: "var(--ink-600)" } },
   h("span", { className: "ev-priority", style: { background: c, marginRight: "0" } }), label);
 const callCard = h("div", { className: "card" },
 h("div", { className: "card-head", style: { flexWrap: "wrap", gap: "8px" } },
 h("div", { className: "flex gap-2", style: { alignItems: "center" } },
 h("div", { className: "card-title" }, "コールOKの対戦"),
 h("div", { className: "card-title-sub" }, `${O.state.callable.length}試合`),
 ),
 h("div", { className: "flex gap-2", style: { flexWrap: "wrap", alignItems: "center" } },
 h("span", { style: { fontSize: "11px", color: "var(--sub)" } }, "優先:"),
 /* 凡例の色は TT.eventColor() から動的取得(破壊的レビュー#2: 以前はここだけ独自のハードコード値
    を持ち、コート表示側の色と食い違っていた=同じ「団体」が画面内で2色になるバグ) */
 prioDot(TT.eventColor("団体戦").bg, "団体"), prioDot(TT.eventColor("混合ダブルス").bg, "混合D"),
 prioDot(TT.eventColor("男子ダブルス").bg, "男D"), prioDot(TT.eventColor("女子ダブルス").bg, "女D"),
 prioDot("var(--sub)", "シングルス")),
 ),
 );
 // 氏名で絞り込み (再描画せずDOM表示/非表示でフォーカス維持) #220
 callCard.appendChild(h("input", {
   id: "callSearch", className: "input", type: "search",
   placeholder: "氏名で絞り込み（選手名を入力）", value: O.callableSearch || "",
   style: { width: "100%", margin: "2px 0 10px", fontSize: "15px" },
   onInput: (e) => { O.callableSearch = e.target.value; O._applyCallFilter(); },
 }));
 let callList = O.selectedEvent
 ? O.state.callable.filter(m => m.event === O.selectedEvent)
 : O.state.callable;
 // 1回戦を優先表示(2回戦以降も呼べる=ソフト優先)。同一種目内でラウンドの浅い順(予選→1回戦→2回戦→…)。
 // 種目間は元の優先順(団体>混合D>ダブルス>シングルス)を保つ=stable sortで異種目は順序維持。
 const roundDepth = (name) => {
   const s = String(name || "");
   if (s.includes("予選")) return 0;
   const mm = s.match(/(\d+)回戦/); if (mm) return parseInt(mm[1]);
   const bb = s.match(/ベスト(\d+)/); if (bb) return 100 - Math.log2(Math.max(2, parseInt(bb[1])));
   return ({ "準々決勝": 200, "準決勝": 201, "決勝": 202 })[s] ?? 150;
 };
 const _blk = (m) => (m.blocks || []).length > 0;
 callList = [...callList].sort((a, b) => {
   if (_blk(a) !== _blk(b)) return _blk(a) ? 1 : -1;          // 呼出制限は末尾
   if ((a.event || "") !== (b.event || "")) return 0;         // 異種目は元順を維持(stable)
   return roundDepth(a.round) - roundDepth(b.round);          // 1回戦を先に
 });
 if (!callList.length) {
 callCard.appendChild(h("div", { className: "empty-state" }, "現在コールOKの対戦はありません。"));
 } else {
 // 拘束なしの先頭を「次に呼ぶ」として強調
 const firstFreeIdx = callList.findIndex(m => !(m.blocks || []).length);
 callList.forEach((m, idx) => callCard.appendChild(O.renderCallableRow(m, idx, idx === firstFreeIdx)));
 }
 opContent.appendChild(callCard);
 O._applyCallFilter();
 }

 // ── 進行中 (結果入力) ──
 if (_opTab === "ongoing" && O.state.on_table.length) {
 const onCard = h("div", { className: "card" },
 h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "進行中 (結果入力)"),
 h("div", { className: "card-title-sub" }, `${O.state.on_table.length}試合`),
 ),
 );
 O.state.on_table.forEach(m => onCard.appendChild(O.renderOnTableRow(m)));
 opContent.appendChild(onCard);
 } else if (_opTab === "ongoing") opContent.appendChild(O._opEmpty("進行中の試合はありません。"));

 // ── 審判プール (敗者プール・常時表示) ──
 if (O.state.referee_queue.length) {
 // 種目別にグループ化
 const byEv = {};
 O.state.referee_queue.forEach(r => { (byEv[r.event || "その他"] = byEv[r.event || "その他"] || []).push(r); });
 const refCard = h("div", { className: "card" },
 h("div", { className: "card-head" },
 h("div", { className: "flex gap-2", style: { alignItems: "center" } },
 h("div", { className: "card-title" }, "審判候補"),
 h("div", { className: "card-title-sub" }, `${O.state.referee_queue.length}名`),
 ),
 h("div", { className: "text-xs text-sub" }, "次の試合の審判をここから割当"),
 ),
 );
 Object.entries(byEv).forEach(([ev, rs]) => {
   refCard.appendChild(h("div", { style: { marginBottom: "8px" } },
   h("div", { className: "flex gap-1", style: { alignItems: "center", marginBottom: "4px" } },
     h("span", { className: "ev-priority", style: { background: TT.eventColor(ev).bg } }),
     h("span", { style: { fontSize: "11px", fontWeight: "700", color: "var(--ink-700)" } }, ev),
     h("span", { className: "text-xs text-sub" }, `(${rs.length}名)`)),
   h("div", { className: "flex gap-2 flex-wrap" },
     ...rs.slice(0, 20).map(r =>
       h("span", { style: { display: "inline-flex", flexDirection: "column",
         padding: "5px 10px", background: "#faf5ff", border: "1px solid #e9d5ff",
         borderRadius: "8px", fontSize: "12px", lineHeight: "1.3" } },
         h("span", { style: { fontWeight: "700" } }, O._surname(r.loser_name)),
         r.loser_team ? h("span", { style: { fontSize: "11px", color: "var(--sub)" } }, r.loser_team) : null))),
   ));
 });
 main.appendChild(refCard);
 }

 // ── 直近結果 (修正機能つき・終了タブ) ──
 if (_opTab === "done" && O.state.recent_finished.length) {
 const recentCard = h("div", { className: "card" },
 h("div", { className: "card-head" },
 h("div", { className: "card-title" }, "直近の結果"),
 h("div", { className: "card-title-sub" }, `${O.state.recent_finished.length}件`),
 ),
 );
 O.state.recent_finished.slice(0, 50).forEach(m => {
 recentCard.appendChild(h("div", { className: "match-list-item" },
   h("div", { className: "cb-result-head" },
     h("span", { className: "round-badge" }, [m.event, m.round].filter(Boolean).join(" ")),
     m.match_label ? h("span", { className: "text-xs text-sub mono" }, m.match_label) : null,
     m.result_source === "referee" ? h("span", { title: "審判が報告し本部が承認した結果です" }, "審判報告") : null,
     TT.courtBoard.duration(m)),
   h("div", { className: "cb-row-player" }, h("strong", {}, m.winner_name || "要確認"),
     h("span", {}, m.is_walkover ? "不戦勝" : m.winner_slot ? TT.fmtScore(m.winner_sets, m.loser_sets, { winSymbol: "勝者のみ" }) : "結果要確認")),
   h("div", { className: "text-sub" }, m.loser_name || "BYE"),
   h("div", { className: "cb-result-action" },
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openCorrectResult(m) }, "結果修正"),
     h("button", { className: "btn btn-sm btn-ghost cb-swap", title: "勝者と敗者を反転",
       onClick: () => O.swapWinner(m) }, "勝敗反転"))));
 });
 opContent.appendChild(recentCard);
 } else if (_opTab === "done") opContent.appendChild(O._opEmpty("終了した試合はまだありません。"));

 // ── 各種目 ベスト8 (準々決勝進出者・常時表示) #208 ──
 const best8 = O.best8 || [];
 if (best8.length) {
   const b8card = h("div", { className: "card" });
   b8card.appendChild(h("div", { className: "card-head" },
     h("div", { className: "card-title" }, "種目別 ベスト8"),
     h("div", { className: "card-title-sub" }, "準々決勝進出者 (勝ち上がりで順次確定)")));
   const grid = h("div", { className: "b8-grid" });
   best8.forEach(ev => {
     grid.appendChild(h("div", { className: "b8-event" },
       h("div", { className: "b8-event-name" }, ev.event,
         h("span", { className: "b8-count" }, ev.players.length + "/8")),
       h("div", { className: "b8-players" },
         ...ev.players.map(p => h("div", { className: "b8-player" },
           h("span", { className: "b8-pname" }, p.name),
           p.team ? h("span", { className: "b8-pteam" }, p.team) : null)))));
   });
   b8card.appendChild(grid);
   main.appendChild(b8card);
 }
 TT.courtBoard.restore(main, priorBoard);
 },

 // 進行状態タブ切替 (再取得せず O.state から再描画。待機/総試合は _fillOpBrowse 内で遅延取得)
 setOpTab(key) { if (O.activeOpTab === key) return; O.activeOpTab = key; O.render(); },

 _opEmpty(msg) { return h("div", { className: "op-browse-empty" }, msg); },

 // 件数が同じでも、大会・進行版・手動更新が変われば一覧を取り直す。
 _opSig() { return JSON.stringify([O.tournamentId, O.state?.revision, O._refreshId]); },

 // 全試合リストを遅延取得 (待機/総試合タブを開いた時だけ。状態変化時のみ再取得)
 async ensureOpMatchList() {
 if (!O.tournamentId || !O._selection) return;
 const sig = O._opSig();
 if (O._opMatchSig === sig || O._opMatchRequest?.sig === sig) return;
 const request = O._opMatchRequest = { sig };
 let matches = null;
 try {
   const r = await api.get(O._operationsUrl("?view=matches"));
   if (Array.isArray(r?.matches)) matches = r.matches;
 } catch (e) {}
 if (O._opMatchRequest !== request || !O._selection) return;
 O._opMatchRequest = null;
 if (sig !== O._opSig()) return;
 O._opMatchSig = sig;
 O._opMatchList = matches;
 O._opMatchErr = matches === null;
 if (O.activeOpTab === "waiting" || O.activeOpTab === "all") {
   const c = document.getElementById("opTabContent");
   if (c) O._fillOpBrowse(c, O.activeOpTab);
 }
 },

 // 待機/総試合タブのコンパクト一覧を描画 (種目フィルタ反映)
 _fillOpBrowse(container, tab) {
 clear(container);
 if (O._opMatchSig !== O._opSig()) {
   container.appendChild(O._opEmpty("試合一覧を読み込んでいます…"));
   O.ensureOpMatchList();
   return;
 }
 if (O._opMatchErr) {
   container.appendChild(O._opEmpty("試合一覧を読み込めませんでした。「更新」で再取得してください。"));
   return;
 }
 let rows = (tab === "waiting") ? O._opMatchList.filter(m => m.status === "waiting") : O._opMatchList.slice();
 if (O.selectedEvent) rows = rows.filter(m => m.event === O.selectedEvent);
 if (!rows.length) { container.appendChild(O._opEmpty(tab === "waiting" ? "待機中の試合はありません。" : "試合がありません。")); return; }
 const card = h("div", { className: "card" },
   h("div", { className: "card-head" },
     h("div", { className: "card-title" }, tab === "waiting" ? "待機中の対戦" : "総試合 (全対戦)"),
     h("div", { className: "card-title-sub" }, rows.length + "試合")));
 const CAP = 800;
 rows.slice(0, CAP).forEach(m => card.appendChild(O.renderOpListRow(m)));
 if (rows.length > CAP) card.appendChild(h("div", { className: "text-xs text-sub", style: { padding: "6px 4px" } },
   "他 " + (rows.length - CAP) + "件は省略しています（種目で絞り込み可）"));
 container.appendChild(card);
 },

 // 状態チップ (待機/総試合タブのコンパクト行)
 _opStatusChip(m) {
 const base = { fontWeight: 700, borderRadius: "6px", padding: "1px 7px", fontSize: "11px" };
 if (m.status === "completed" && (m.is_walkover || m.winner_name === "BYE" || m.loser_name === "BYE"))
   return h("span", { style: { ...base, color: "#64748b", background: "#f1f5f9" } }, "不戦");
 const map = { on_table: ["進行中", "#dc2626", "#fef2f2"], pending: ["呼出可", "#b45309", "#fffbeb"],
   waiting: ["待機", "#1d4ed8", "#eff6ff"], completed: ["終了", "#15803d", "#f0fdf4"] };
 const c = map[m.status] || ["未定", "#64748b", "#f1f5f9"];
 return h("span", { style: { ...base, color: c[1], background: c[2] } }, c[0]);
 },

 // コンパクト試合行 (待機/総試合タブ・読み取り専用)
 renderOpListRow(m) {
 const numTxt = (n) => n ? ("#" + n + " ") : "";
 const isBye = m.is_walkover || m.winner_name === "BYE" || m.loser_name === "BYE";
 let mid;
 if (m.status === "completed" && m.winner_name && !isBye) {
   mid = h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
     h("span", { className: "font-bold", style: { color: "var(--warn)" } }, m.winner_name),
     h("span", { className: "font-bold" }, TT.fmtScore(m.winner_sets, m.loser_sets)),
     h("span", { className: "text-sub" }, m.loser_name || "?"));
 } else if (isBye) {
   mid = h("div", { className: "text-sub", style: { fontSize: "12px" } },
     (m.winner_name && m.winner_name !== "BYE" ? m.winner_name : (m.player1_name || "?")) + " 不戦勝 / BYE");
 } else {
   mid = h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
     h("span", {}, numTxt(m.player1_bracket_number) + (m.player1_name || "?"),
       m.player1_team ? h("span", { className: "text-xs text-sub" }, " (" + m.player1_team + ")") : null),
     h("span", { className: "text-xs text-sub" }, "vs"),
     h("span", {}, numTxt(m.player2_bracket_number) + (m.player2_name || "?"),
       m.player2_team ? h("span", { className: "text-xs text-sub" }, " (" + m.player2_team + ")") : null),
     m.status === "on_table" && m.table_no ? h("span", { style: { fontSize: "11px", fontWeight: 700, color: "#dc2626" } }, "コート" + m.table_no) : null);
 }
 return h("div", { className: "match-list-item", style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
   h("span", { className: "round-badge" }, [m.event, m.round].filter(Boolean).join(" ")),
   m.match_label ? h("span", { className: "text-xs text-sub mono" }, m.match_label) : null,
   O._opStatusChip(m), mid, TT.courtBoard.elapsed(m), TT.courtBoard.duration(m));
 },

 // 埋め込みトーナメント表パネルを取得 (4秒ポーリングでのちらつき防止のためキャッシュ)
 // 種目構成が変わった時のみ再構築。それ以外は変化検知で対戦表エリアのみ差分更新。
 _getOpBracketPanel() {
 const events = Object.keys(O.state.event_stats || {}).filter(e => e && e !== "(未分類)");
 const evKey = events.join("|");
 if (!O._opBracketPanelEl || O._opBracketEvKey !== evKey) {
   O._opBracketEvKey = evKey;
   O._opBracketPanelEl = O._buildOpBracketPanel(events);
 } else if (typeof O._opBracketPanelEl._refresh === "function") {
   O._opBracketPanelEl._refresh(); // 開いている時だけ変化検知で再描画
 }
 return O._opBracketPanelEl;
 },

 // 埋め込みトーナメント表パネルの構築
 _buildOpBracketPanel(events) {
 const card = h("details", { className: "card op-bracket" });
 card.open = (O._bracketOpen !== false); // デフォルト開 (常時表示)。ユーザーの開閉は記憶
 card.appendChild(h("summary", { className: "op-bracket-summary" },
   h("span", { className: "card-title" }, "トーナメント表"),
   h("span", { className: "text-xs text-sub" }, A.spectatorOnly ? "対戦の確認 (タップで開閉)" : "対戦の確認・追加・削除 (タップで開閉)")));

 if (!events.length) {
   // 表がまだ無い=「名簿を取り込む→表を作る」の手順ガイドを出す(行き止まりの旧メッセージを置換)。
   card.appendChild(O._buildFlowGuide());
   return card;
 }

 let sel = (O.selectedEvent && events.includes(O.selectedEvent)) ? O.selectedEvent : events[0];
 let zoom = O._opBracketZoom || 0.85;
 let lastSig = "";

 // 縦リサイズ可能なパネル(#6/見やすさ): 既定を高めにし、下の「見えるグリップ」(_attachResizeGrip)で
 // ドラッグ縦調整・ダブルクリックで最大。高さは論理px(zoom割戻し)で localStorage 保持し再描画後も維持。
 const _clampH = (px) => Math.min(Math.max(180, Math.round(px) || 0), Math.round((window.innerHeight || 800) * 2.5));
 const _savedHraw = parseInt(localStorage.getItem("ktta_op_bracket_h")) || 0;
 const _savedH = _savedHraw ? _clampH(_savedHraw) : 0;
 const area = h("div", { style: { overflow: "auto", padding: "8px",
   background: "#f9fafb", borderRadius: "6px",
   height: (_savedH ? _savedH + "px" : "72vh"), minHeight: "180px" } });
 const zlbl = h("span", { className: "text-xs", style: { minWidth: "40px", textAlign: "center", fontWeight: 700 } }, "85%");
 const applyZoom = () => { area.style.zoom = String(zoom); zlbl.textContent = Math.round(zoom * 100) + "%"; O._opBracketZoom = zoom; };
 // 横スクロール無しで全体が見えるよう、表の幅をパネル幅に合わせる zoom を計算(見やすさ)。
 const fitWidth = () => { try { const natural = area.scrollWidth / (zoom || 1);
   if (natural > 20) { let f = (area.clientWidth - 14) / natural; f = Math.max(0.4, Math.min(1.3, Math.round(f * 20) / 20)); zoom = f; applyZoom(); } } catch (e) {} };

 const selection = O._selection;
 const sigOf = () => JSON.stringify([O._opSig(), sel]);
 let requestedSig = "";
 let sequence = 0;

 const load = async () => {
   if (O._selection !== selection) return;
   const seq = ++sequence;
   const sig = requestedSig = sigOf();
   const event = sel;
   const tid = encodeURIComponent(O.tournamentId);
   const isCurrent = () => seq === sequence && selection === O._selection && sig === sigOf();
   area.innerHTML = "読込中…";
   // 団体リーグ(総当たり)なら星取表(順位＋交差表)を描画
   const evCfg = (O._eventConfig() || []).find(c => c && c.name === event);
   if (evCfg && evCfg.type === "team") {
     try {
       const sd = await api.get(O._operationsUrl("?view=standings&event=" + encodeURIComponent(event)));
       if (!isCurrent()) return;
       const blocks = sd && sd.standings;
       const has = blocks && (Array.isArray(blocks) ? blocks.length : Object.keys(blocks).length);
       if (has) {
         area.innerHTML = "";
         // 順位表のExcel出力(画面と同一定義の星取マトリクス)
         area.appendChild(h("div", { style: { textAlign: "right", marginBottom: "6px" } },
           h("button", { className: "btn btn-sm btn-ghost", title: "この種目のリーグ順位表(星取)をExcelで出力",
             onClick: () => A.downloadAuthedFile(
               `/api/tournaments/${tid}/standings.xlsx?event=` + encodeURIComponent(event),
               KTTAFiles.file("リーグ順位表", O.state?.tournament, "xlsx", event)) }, "順位表をExcelに出力")));
         const byBlock = Array.isArray(blocks) ? { "": blocks } : blocks;
         Object.keys(byBlock).sort().forEach(bk => {
           area.appendChild(TT.leagueTableEl(bk, byBlock[bk], (sd.matches || []).filter(m => m.block === bk)));
         });
         applyZoom(); lastSig = sig; return;
       }
     } catch (e) { /* リーグ未生成ならブラケット描画にフォールバック */ }
   }
   try {
     if (!isCurrent()) return;
     const bdata = await api.get(`/api/tournaments/${tid}/bracket/export?event=` + encodeURIComponent(event));
     if (!isCurrent()) return;
     if (!bdata || bdata.error) {
       area.replaceChildren(O._opEmpty(bdata?.error || "この種目のトーナメント表はありません"));
       lastSig = sig; return;
     }
     area.innerHTML = "";
     if (bdata && bdata.event) { O._bracketRev = O._bracketRev || {}; O._bracketRev[bdata.event] = bdata.bracket_rev; }   // 同時作業ガード用に組合せの版を種目別に保持
     area.appendChild(O.renderPaperBracket(bdata, { readOnly: A.spectatorOnly }));   // 紙面ミラー(承認案1): タップ2回で組換
     applyZoom();
     lastSig = sig;
   } catch (e) {
     if (isCurrent()) area.replaceChildren(O._opEmpty("組合せ表を読み込めませんでした。「更新」で再取得してください。"));
   } finally {
     if (seq === sequence) requestedSig = "";
   }
 };
 // D&D入替・スロット編集・削除後の再描画フックを共有
 O._vbReload = load;
 O._vbEvent = () => sel;

 // 種目/ブロック タブ
 const tabStrip = h("div", { className: "vb-tabs" });
 const renderTabs = () => {
   tabStrip.innerHTML = "";
   events.forEach(ev => tabStrip.appendChild(h("button", {
     className: "vb-tab" + (ev === sel ? " active" : ""),
     onClick: () => { sel = ev; O.selectedEvent = ev; renderTabs(); load(); } }, ev)));
 };
 renderTabs();

 // 案A(フェーズ集約): 進行管理ツールバーを「準備→進行→記録」の3フェーズに再編。
 // 核心フロー(名簿を取り込む→表を作る→Excelに出力)を主役(緑・大)にし、ほかの道具はドロップダウンへ。
 // 既存の .op-tools ポップオーバー(summary+op-tools-body 絶対配置)を流用。sel/zoom/applyZoom/fitWidth/zlbl は同一クロージャ。
 const ddItem = (label, title, fn) => h("button", { className: "btn btn-sm", title: title || "",
   onClick: (e) => { const d = e.target.closest("details.op-tools"); if (d) d.removeAttribute("open"); fn(); } }, label);
 const dropdown = (label, items) => h("details", { className: "op-tools" },
   h("summary", { className: "btn btn-sm btn-ghost" }, label + " ▾"),
   h("div", { className: "op-tools-body" }, ...items));
 const hero = (label, title, fn) => h("button", { className: "btn btn-ok btn-lg", title, onClick: fn }, label);

 const toolbar = h("div", { style: { margin: "8px 0" } },
   h("div", { className: "op-phases" },
     h("div", { className: "op-phase" },
       h("span", { className: "op-phase-label" }, "準備"),
       h("div", { className: "op-phase-row" },
         hero("名簿を取り込む", "出場者名簿(申込集計 / エントリーリスト)のExcelを取り込みます。このあと『トーナメント表を作る』で組合せを作成。", () => O.openRosterMethodChooser()),
         hero("トーナメント表を作る", "出場選手名簿から標準シード配置でトーナメント表を作成/作り直します。ランダムにしたい場合は『ほかの準備 → 抽選ドロー』。不整合があっても作成できます。", () => O.openBracketGen()),
         dropdown("ほかの準備", [
           ddItem("抽選ドロー(シャッフル)", "個人戦をシード固定＋ランダム抽選で作成。何度でも引き直せます。編集後に『進行開始』で進めます。", () => O.openDrawBracket(sel)),
           ddItem("＋ シードを追加", "既存の対戦を保持したままシード選手を上/下端に登場回戦から合流(BYE上がり)。", () => O.openAddSeed(sel)),
           ddItem("シード / スーパーシード設定", "シード番号と登場回戦(4回戦から等)を一覧で一括設定。抽選・表作成の前に。", () => O.openSeedSetup(sel)),
           ddItem("シード提案", "選手DB(Elo+過去成績)から客観スコア順にシード候補を提案。人手で採否・順位を決めて一括設定。", () => O.openSeedSuggest(sel)),
           ddItem("リーグ生成", "種目を総当たり(リーグ)で生成。勝敗→セット得失差→総得点で順位。", () => O.openLeagueGen(sel)),
           // リーグ後段の3機能は、リーグ運用の種目(団体 or 種目名にリーグ)のときだけ表示。
           // ノックアウト個人戦では出さない(ＡＢＣＤブロックの決勝は木構造で固定=これらの機能は不要)。
           ...(((() => { const c = (O._eventConfig() || []).find(x => x && x.name === sel) || {};
             return c.type === "team" || /リーグ/.test(sel || ""); })()) ? [
           ddItem("決勝T生成", "予選リーグの順位から決勝トーナメントを生成(上位N名 or 順位別T)。", () => O.openLeaguePlayoff(sel)),
           ddItem("同率抽選の入力", "リーグで同率になった順位を現地の抽選結果で確定。", () => O.openLeagueTiebreak(sel)),
           ddItem("釧路リーグ振り分け", "前回大会の各部順位から今回の部を昇降格ルールで提案→手動調整して生成。", () => O.openKushiroLeagueAssign(sel)),
           ] : []),
           ddItem("＋ 対戦を追加", "空きスロットに手動で対戦を追加。", () => O.openAddMatch(sel)),
           ddItem("表を削除(名簿は残す)", "この種目のトーナメント表(対戦)だけを一括削除。名簿は残るのですぐ作り直せます。", () => O.clearBracket(sel)),
           ddItem("全種目の表を削除(名簿は残す)", "この大会で作成した全種目のトーナメント表・リーグを一括削除。名簿は残るので最初から作り直せます。", () => O.clearAllBrackets()),
           ddItem("組合せ表をそのまま取込(稀)", "既に組合せが決まっている表を、抽選せずその並びのまま取り込みます。ふだんは『名簿を取り込む』を使います。", () => A.openExcelUpload(O.tournamentId)),
         ]),
       )),
     h("div", { className: "op-phase" },
       h("span", { className: "op-phase-label" }, "進行"),
       h("div", { className: "op-phase-row" },
         h("button", { className: "btn btn-lg",
           title: "抽選で配置・編集した1回戦を確定し、不戦勝(vs BYE)を繰り上げて進行を開始します。抽選直後は自動進行しないので、編集が済んだらこれを押してください。",
           onClick: () => O.advanceByes(sel) }, "進行開始"),
       )),
     h("div", { className: "op-phase" },
       h("span", { className: "op-phase-label" }, "記録・出力"),
       h("div", { className: "op-phase-row" },
         hero("Excelに出力", "両山トーナメント表(パーサーデータ付き=あとで直して取り込める)をExcelで出力。手修正・印刷用。", () => A.downloadAuthedFile(`/api/tournaments/${O.tournamentId}/bracket/export.xlsx?event=${encodeURIComponent(sel)}`, KTTAFiles.file("トーナメント表", O.state?.tournament, "xlsx", sel))),
         dropdown("印刷など", [
           ddItem("全画面・印刷", "トーナメント表を全画面表示して印刷します。", () => O.openVisualBracket()),
           ddItem("Excelを直して反映", "出力したExcelを直して取り込み、その並びを正しい組合せとして反映(選手・結果はそのまま、位置だけ更新)。", () => O.importBracketXlsx(sel)),
         ]),
       )),
     h("div", { className: "op-view" },
       h("button", { className: "btn btn-sm btn-ghost", title: "縮小",
         onClick: () => { zoom = Math.max(0.4, Math.round((zoom - 0.1) * 10) / 10); applyZoom(); } }, "−"),
       zlbl,
       h("button", { className: "btn btn-sm btn-ghost", title: "拡大",
         onClick: () => { zoom = Math.min(2, Math.round((zoom + 0.1) * 10) / 10); applyZoom(); } }, "＋"),
       h("button", { className: "btn btn-sm btn-ghost", title: "横スクロール無しで全体が入るよう倍率を自動調整",
         onClick: fitWidth }, "画面に合わせる")),
   ),
   A.spectatorOnly ? null : h("div", { className: "text-xs text-sub", style: { marginTop: "6px" } },
     "選手を2人タップすると入れ替え ・ 1人選んで「この枠を変更」で置換/BYE/シード"),
 );

 const inner = h("div", {});
 if (events.length > 1) inner.appendChild(tabStrip);
 inner.appendChild(toolbar);
 inner.appendChild(area);
 inner.appendChild(O._attachResizeGrip(area, { key: "ktta_op_bracket_h", zoom: () => zoom }));   // 見えるドラッグ用グリップ
 card.appendChild(inner);

 // 開閉状態の記憶 + 開いた時の遅延ロード
 card.addEventListener("toggle", () => {
   O._bracketOpen = card.open;
   if (card.open) card._refresh();
 });
 if (card.open) { area.dataset.loaded = "1"; load(); }

 // ポーリング再描画用: 変化があり、かつ開いている時だけ対戦表を更新
 card._refresh = () => {
   if (!card.open) return;
   if (!area.dataset.loaded) { area.dataset.loaded = "1"; load(); return; }
   const sig = sigOf();
   if (sig !== lastSig && sig !== requestedSig) load();
 };
 return card;
 },

 // 埋め込みトーナメント表の各カードに削除ボタンを付与 (編集モード時のみ)
 _decorateBracketCard(card, m) {
 if (!O._bracketEditMode || !m || !m.id) return;
 const del = h("button", { className: "vb-del", title: "この対戦を削除",
   onClick: (e) => { e.stopPropagation(); O._deleteMatchFromBracket(m); } }, "×");
 card.appendChild(del);
 },

 // 埋め込みトーナメント表からの対戦削除
 async _deleteMatchFromBracket(m) {
 const raw = m.status_raw || m.status;
 if (raw === "on_table") return toast("進行中の試合は削除できません。先に「戻す」で取消してください。", "err");
 const label = (m.player1_name || "?") + " vs " + (m.player2_name || "?");
 if (!confirm(`「${label}」(${m.round || ""}) を削除します。\n` +
   `※ トーナメントの勝ち上がりに影響する場合があります。削除後は表を確認してください。\n\nよろしいですか？`)) return;
 const r = await api.del("/api/matches/" + m.id);
 if (r && r.error) return toast(r.error, "err");
 toast("対戦を削除しました", "ok");
 if (typeof O._vbReload === "function") O._vbReload();
 O.reload(true);
 },

 // 進行管理から対戦を追加 (種目を事前選択)。標準トーナメント外の追加対戦・3位決定戦など
 // ⑤ トーナメント表にシード選手を追加(既存の対戦は保持・上/下に登場回戦から合流)
 async openAddSeed(presetEvent) {
   const ev = presetEvent || "";
   if (!ev) return toast("種目を選んでください", "err");
   const nameI = h("input", { className: "input", placeholder: "追加するシード選手 氏名" });
   const teamI = h("input", { className: "input", placeholder: "所属(任意)" });
   let side = "top";
   const sideBtns = h("div", { className: "flex gap-1" });
   const renderSide = () => { clear(sideBtns); [["top", "表の上に追加"], ["bottom", "表の下に追加"]].forEach(([v, l]) =>
     sideBtns.appendChild(h("button", { className: "btn btn-sm" + (side === v ? "" : " btn-ghost"), onClick: () => { side = v; renderSide(); } }, l))); };
   renderSide();
   const roundSel = h("select", { className: "input", style: { maxWidth: "200px" } },
     ...[1, 2, 3, 4, 5, 6].map(r => h("option", { value: String(r), selected: r === 2 ? "" : null },
       r === 1 ? "1回戦から(通常)" : r + "回戦から" + (r >= 3 ? "（SS）" : ""))));
   const body = h("div", {},
     h("div", { className: "text-xs text-sub", style: { marginBottom: "8px", lineHeight: "1.6" } },
       `「${ev}」のトーナメント表にシード選手を追加します。既存の対戦はそのまま保持し、表の上/下に「登場回戦」からBYE上がりで合流します（枠は自動で広がります）。`),
     h("div", { className: "two-col" },
       h("div", { className: "field" }, h("label", { className: "field-label" }, "氏名"), nameI),
       h("div", { className: "field" }, h("label", { className: "field-label" }, "所属"), teamI)),
     h("div", { className: "two-col" },
       h("div", { className: "field" }, h("label", { className: "field-label" }, "位置"), sideBtns),
       h("div", { className: "field" }, h("label", { className: "field-label" }, "登場回戦"), roundSel)));
   const foot = h("button", { className: "btn", onClick: async () => {
     const name = nameI.value.trim();
     if (!name) { nameI.focus(); return toast("氏名を入力してください", "err"); }
     const payload = { event: ev, name, team: teamI.value.trim(), side, entry_round: parseInt(roundSel.value) || 1,
       base_rev: O._bracketRev && O._bracketRev[ev] };
     let r = await api.post(`/api/tournaments/${O.tournamentId}/bracket/add-seed`, payload);
     if (r && r.needs_force) { if (!confirm(r.error + "\n\n結果入力済みも消して作り直しますか？")) return; r = await api.post(`/api/tournaments/${O.tournamentId}/bracket/add-seed`, { ...payload, force: true }); }
     if (r && r.error) return toast(r.error, "err");
     if (r.bracket_rev) { O._bracketRev = O._bracketRev || {}; O._bracketRev[ev] = r.bracket_rev; }
     toast(`「${name}」をシードとして追加しました（枠${r.bracket_size || ""}）`, "ok");
     document.querySelector(".modal-bg")?.remove();
     if (O._vbReload) O._vbReload();
   } }, "追加");
   openModal(`シード選手を追加：${ev}`, body, foot);
 },

 async openAddMatch(presetEvent) {
 const events = Object.keys(O.state.event_stats || {}).filter(e => e && e !== "(未分類)");
 const evInput = h("input", { className: "input", id: "amEvent", list: "amEvents",
   value: presetEvent || "", placeholder: "例: 男子シングルス" });
 const dbl = h("input", { type: "checkbox", id: "amDbl" });
 const p1 = h("input", { className: "input", placeholder: "選手1 氏名" });
 const p1t = h("input", { className: "input", placeholder: "選手1 所属" });
 const p2 = h("input", { className: "input", placeholder: "選手2 氏名" });
 const p2t = h("input", { className: "input", placeholder: "選手2 所属" });
 const p1p = h("input", { className: "input", placeholder: "選手1 パートナー氏名" });
 const p2p = h("input", { className: "input", placeholder: "選手2 パートナー氏名" });
 const roundInput = h("input", { className: "input", value: "追加対戦", placeholder: "例: 3位決定戦 / 決勝" });
 const statusSel = h("select", { className: "input" },
   h("option", { value: "pending" }, "呼出可能"),
   h("option", { value: "waiting" }, "待機"));
 const pairRow = h("div", { className: "two-col", style: { display: "none" } },
   h("div", { className: "field" }, h("label", { className: "field-label" }, "選手1 パートナー"), p1p),
   h("div", { className: "field" }, h("label", { className: "field-label" }, "選手2 パートナー"), p2p));
 dbl.addEventListener("change", () => { pairRow.style.display = dbl.checked ? "" : "none"; });

 const body = h("div", {},
   h("div", { className: "text-xs text-sub", style: { marginBottom: "8px" } },
     "トーナメント外の追加対戦 (3位決定戦・特別試合など) を作成します。呼べる対戦として進行管理に表示されます。"),
   h("div", { className: "two-col" },
     h("div", { className: "field" }, h("label", { className: "field-label" }, "種目"), evInput,
       h("datalist", { id: "amEvents" }, ...events.map(e => h("option", { value: e })))),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "ラウンド名"), roundInput)),
   h("div", { className: "field" },
     h("label", { className: "flex gap-2", style: { alignItems: "center", fontSize: "13px", fontWeight: 600 } },
       dbl, "ダブルス / 団体戦")),
   h("div", { className: "two-col" },
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手1 氏名"), p1),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手1 所属"), p1t)),
   h("div", { className: "two-col" },
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手2 氏名"), p2),
     h("div", { className: "field" }, h("label", { className: "field-label" }, "選手2 所属"), p2t)),
   pairRow,
   h("div", { className: "field" }, h("label", { className: "field-label" }, "初期ステータス"), statusSel),
 );
 const callBtn = h("button", { className: "btn", onClick: async () => {
   const isD = dbl.checked;
   const n1 = (p1.value || "").trim(), n2 = (p2.value || "").trim();
   if (!n1 || !n2) return toast("選手1・選手2 の氏名を入力してください", "err");
   const ev = (evInput.value || "").trim();
   if (!ev) return toast("種目を入力してください", "err");
   const pp1 = isD ? (p1p.value || "").trim() : "";
   const pp2 = isD ? (p2p.value || "").trim() : "";
   const data = {
     event: ev, round: (roundInput.value || "").trim() || "追加対戦",
     status: statusSel.value, table_no: 0,
     player1_name: pp1 ? (n1 + " / " + pp1) : n1, player1_team: (p1t.value || "").trim(),
     player2_name: pp2 ? (n2 + " / " + pp2) : n2, player2_team: (p2t.value || "").trim(),
     sets: [],
     add_to_db: true,   // DBに無い選手は自動追加 (#274)
   };
   const r = await api.post(`/api/tournaments/${O.tournamentId}/scheduled-match`, data);
   if (r && r.error) return toast(r.error, "err");
   A._playerSuggestCache = null;   // DBが変わったのでキャッシュ破棄
   const addedN = (r.added_players || []).length;
   toast(addedN ? `対戦を追加しました（選手DBに ${addedN}名 を新規登録）` : "対戦を追加しました", "ok");
   addModal.remove();
   // 種目が増えた可能性 → パネルを作り直す
   O._opBracketPanelEl = null; O._opBracketEvKey = null;
   O.reload(true);
 } }, "追加する");
 const addModal = openModal("対戦を追加", body, callBtn);
 // 選手DBサジェスト (#274): 氏名欄に候補。パートナーは氏名のみ補完。
 A.attachPlayerSuggest(p1, p1t);
 A.attachPlayerSuggest(p2, p2t);
 A.attachPlayerSuggest(p1p, null);
 A.attachPlayerSuggest(p2p, null);
 },

 // ── 勝敗反転 (ワンクリック) ──
 async swapWinner(m) {
 // 団体戦(tie)は勝敗反転だけだと内訳(ゲーム得点)が失われセット率/得点率が壊れる。専用修正へ誘導。
 const teamEvSw = O._teamEventCfg(m);
 if (teamEvSw) return O.openTeamResultInput(m, teamEvSw, { correct: true });
 if (m.winner_slot !== 1 && m.winner_slot !== 2) return O.openCorrectResult(m);
 if (m.loser_name === "BYE") return toast("空き枠を勝者にすることはできません。", "err");
 if (!confirm(`勝者を「${m.loser_name || "BYE"}」に反転します。\n` +
              `現在の勝者「${m.winner_name}」は敗者になり、` +
              `次の試合への進出も切り替わります。\n` +
              `よろしいですか?`)) return;
 // 各ゲームの左右は交換するが、勝者・敗者それぞれの取得数は変えない。
 const sets = (m.sets || []).map(s => Array.isArray(s) && s.length === 2 ? [s[1], s[0]] : s);
 // 新しい勝者は元 loser (= player1 か player2 のどちらか)
 const newWinnerSlot = m.winner_slot === 1 ? 2 : 1;
 const r = await api.opSend("POST", `/api/matches/${m.id}/correct`, {
   winner_slot: newWinnerSlot,
   sets,
   winner_sets: m.winner_sets,
   loser_sets: m.loser_sets,
   walkover: !!m.is_walkover,
 }, { tag: m.id, token:m.op_token, tid:m.tournament_id });
 if (r.queued) return toast("オフライン: 勝敗反転を保存しました（接続復帰後に自動送信）", "warn");
 if (r.error) return toast(r.error, "err");
 toast("勝敗を反転しました", "ok");
 O.reload();
 },

 // ── 結果修正 (セットスコア・勝者選択) ──
 async openCorrectResult(m) {
 // 団体戦(tie)の訂正は専用モーダル(個別試合のゲーム得点を保持して /correct へ)。
 const teamEv = O._teamEventCfg(m);
 if (teamEv) return O.openTeamResultInput(m, teamEv, { correct: true });
 // DBの各ゲームは対戦枠の順番で保存されている。
 const setsP1 = (m.sets || []).map(s => {
   if (!Array.isArray(s)) return [0, 0];
   return [s[0], s[1]];
 });
 // 5セット分 (足りない部分は空)
 while (setsP1.length < 5) setsP1.push([0, 0]);

 let winnerSlot = m.winner_slot || 0;
 const setInputs = [];

 const buildSetRow = (i) => {
   const row = h("div", { className: "flex gap-2",
     style: { alignItems: "center", marginBottom: "4px" } });
   row.appendChild(h("span", { style: { width: "60px", fontSize: "12px" } },
     "第" + (i + 1) + "セット"));
   const i1 = h("input", { type: "number", className: "input",
     min: 0, max: 99, value: setsP1[i][0],
     style: { width: "70px", padding: "4px", textAlign: "center" } });
   const i2 = h("input", { type: "number", className: "input",
     min: 0, max: 99, value: setsP1[i][1],
     style: { width: "70px", padding: "4px", textAlign: "center" } });
   row.appendChild(i1);
   row.appendChild(h("span", { style: { fontSize: "12px" } }, "-"));
   row.appendChild(i2);
   setInputs.push({ p1: i1, p2: i2 });
   return row;
 };

 const setsBox = h("div", {});
 for (let i = 0; i < 5; i++) setsBox.appendChild(buildSetRow(i));

 const winnerRadios = h("div", { className: "flex gap-3", style: { marginBottom: "10px" } },
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "winSlot", value: "1",
       checked: winnerSlot === 1 ? "" : null,
       onChange: () => { winnerSlot = 1; } }),
     h("span", { style: { fontWeight: 700 } }, [m.player1_name || "選手1", m.player1_team].filter(Boolean).join(" ／ "))),
   h("label", { className: "flex gap-1", style: { alignItems: "center", cursor: "pointer" } },
     h("input", { type: "radio", name: "winSlot", value: "2",
       checked: winnerSlot === 2 ? "" : null,
       onChange: () => { winnerSlot = 2; } }),
     h("span", { style: { fontWeight: 700 } }, [m.player2_name || "選手2", m.player2_team].filter(Boolean).join(" ／ "))),
 );

 const body = h("div", {},
   h("div", { className: "text-sm mb-3",
     style: { padding: "10px 14px", background: "#fef3c7",
       borderLeft: "3px solid #f59e0b", borderRadius: "0 4px 4px 0" } },
     h("div", { className: "font-bold mb-1" }, "結果を修正"),
     h("div", { style: { fontSize: "12px" } },
       "次の試合に既に進出済みの場合、自動で取り消し → 新勝者で再進出します。" +
       "次の試合が既に完了している場合は先にそちらを修正してください。"),
   ),
   h("div", { className: "text-sm font-bold mb-2" }, "勝者:"),
   winnerRadios,
   h("div", { className: "text-sm font-bold mb-2" }, "セットスコア (選手1 - 選手2):"),
   setsBox,
 );
 const foot = h("div", { className: "flex gap-2" },
   h("button", { className: "btn",
     onClick: async () => {
       if (!winnerSlot) return toast("原本を確認して、勝者を選んでください。", "err");
       const sets = setInputs
         .map(({ p1, p2 }) => [parseInt(p1.value) || 0, parseInt(p2.value) || 0])
         .filter(s => s[0] > 0 || s[1] > 0);
       const payload = { winner_slot: winnerSlot, sets, walkover: !!m.is_walkover };
       // セット別点数が無い修正(「セット数だけ」「勝者のみ」由来=m.sets が空)で sets=[] を送ると
       // サーバが 0-0 と計算し、記録済みの 3-1 等が消える。記録済みスコアを勝者基準(高い方=勝者)で保持。
       if (!sets.length) {
         const hi = Math.max(m.winner_sets || 0, m.loser_sets || 0);
         const lo = Math.min(m.winner_sets || 0, m.loser_sets || 0);
         payload.winner_sets = hi; payload.loser_sets = lo;
       }
       const r = await api.opSend("POST", `/api/matches/${m.id}/correct`, payload, { tag: m.id, token:m.op_token, tid:m.tournament_id });
       if (r.queued) { document.querySelector(".modal-bg")?.remove();
         return toast("オフライン: 修正を保存しました（接続復帰後に自動送信）", "warn"); }
       if (r.error) {
         alert("修正失敗:\n" + r.error +
           (r.next_match_label ? "\n\n次の試合: " + r.next_match_label : ""));
         return;
       }
       toast("結果を修正しました", "ok");
       document.querySelector(".modal-bg")?.remove();
       O.reload();
     } }, "修正を保存"),
   h("button", { className: "btn btn-ghost",
     onClick: () => document.querySelector(".modal-bg")?.remove() }, "キャンセル"),
 );
 const history = window.KTTARecordHistory?.create("match", m.id);
 if (history) body.prepend(history);
 openModal(`結果修正: ${m.event} ${m.round} (${m.match_label || m.match_no})`, body, foot);
 },

 // 配置図と一覧で承認待ち・団体戦・台割専用の分岐を揃える。
 // 台の配置と対戦中・空台を並べる。空台から対戦を選ぶ操作は呼出候補の選択に引き渡す。
 renderCourtGrid() {
   const enter = m => m.pending ? O.openApproveResult(m) : TT.matchPaper?.quickResult ? TT.matchPaper.quickResult(m) : O.openResultInput(m);
   const base = TT.courtBoard.render(O.state, {
     assign: t => O.openCallFlow({ table: t.table_no }),
     open: t => A.entryOnly ? O.openAssignedActions(t.match) : enter(t.match),
     actions: ({ match: m }) => A.entryOnly
       ? h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openAssignedActions(m) }, "台から戻す")
       : [
         h("button", { className: "btn btn-sm", onClick: () => enter(m) }, m.pending ? (m.pending.by==="paper" ? "選手報告を確認" : "審判報告を確認") : "結果入力"),
         m.referee_source_id ? null : h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openChangeReferee(m) }, m.referee_name ? "審判を交代" : "審判を指定"),
         m.pending ? null : h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openMatchActions(m) }, "コートの操作"),
       ],
   });
   const desk = TT.operationDesk.build(O.state, base, {
     referee: A.entryOnly ? null : m => O.openChangeReferee(m),
     standby: A.entryOnly ? null : d => O.updateStandby(d),
     resume: (m, duties, key) => O.resumeCall(m, duties, key),
     call: (match, table) => O.openCallFlow({ match, table }),
     open: m => A.entryOnly ? O.openAssignedActions(m) : enter(m),
     connect: () => O.shareVenue(),
     refresh: () => O.reload(),
     connection: () => O.syncLabel(),
   });
   try {
     const key = "tt_op_review_v2";
     const missed = () => JSON.parse(localStorage.getItem(key) || "[]");
     for (const x of missed().filter(x => x.tid === O.tournamentId)) {
       const m = [...O.state.on_table,...O.state.callable,...O.state.recent_finished].find(m => m.id === x.id);
       const row = h("div", { className:"od-review", role:"alert" },
         h("strong", {}, "未反映　" + new Date(x.ts).toLocaleTimeString("ja-JP")),
         h("span", {}, m ? m.event + " " + m.round + "　"+m.player1_name+" 対 "+m.player2_name : "大会の試合履歴を確認してください"),
         h("span", {}, x.table ? x.table+"番台へ呼出" : x.winner ? "選択した勝者は枠"+x.winner+"　"+(x.walkover ? "不戦勝" : x.win+"−"+x.loss) : "台・結果の変更"),
         h("button", { className:"btn btn-sm btn-ghost", onClick:() => {
           localStorage.setItem(key, JSON.stringify(missed().filter(y => y.ts!==x.ts || y.id!==x.id))); row.remove();
         }}, "最新の内容を確認済み"));
       desk.board.prepend(row);
     }
   } catch {}
   return desk;
 },
 syncLabel() {
   if (O._netDown) return "通信が途切れています。最終取得時の台配置";
   const time = new Date(TT.serverNow()).toLocaleTimeString("ja-JP", { timeZone:"Asia/Tokyo", hour12:false });
   return (api.pendingCount?.() ? "未送信 " + api.pendingCount() + "件　" : "サーバーと同期　") + time + " 取得";
 },
 shareVenue() {
   const id = encodeURIComponent(O.tournamentId);
   const links = [["運営端末", "/admin/#operations/"+id]];
   if (!A.entryOnly && O.state.tournament.public_view_enabled) links.push(["スマホ観戦", "/viewer/live/?t="+id]);
   const pane = h("div", { className:"od-share" },
     h("p", {}, "ほかの端末でも同じ大会を開くと、本部の台配置が反映されます。運営端末は各自ログインしてください。"));
   for (const [label,path] of links) {
     const url = location.origin + path;
     const code = h("img", { width:130, height:130, alt:label + "のQRコード",
       src:A.entryOnly ? null : "/api/qr.svg?text=" + encodeURIComponent(url) + "&size=180" });
     if (A.entryOnly) api.get("/api/admin/qr?text=" + encodeURIComponent(url)).then(r => {
       if (r.svg) code.src = "data:image/svg+xml," + encodeURIComponent(r.svg);
     }).catch(() => code.hidden = true);
     pane.appendChild(h("div", {}, code,
       h("div", {}, h("strong", {}, label), h("a", { href:url, target:"_blank", rel:"noopener" }, url),
         h("button", { className:"btn btn-sm btn-ghost", onClick:async () => {
           try { await navigator.clipboard.writeText(url); toast("コピーしました","ok"); }
           catch { toast("リンクを長押ししてコピーしてください","warn"); }
         }}, "リンクをコピー"))));
   }
   pane.append(h("h3", {}, "インターネットを使わない会場"),
     h("p", {}, "事前に本部PCで会場版を起動し、組合せを取り込みます。全端末を同じ会場内ネットワークにつなぎ、本部PCのアドレスを開きます。クラウド版と会場版は別の大会データです。"),
     h("p", {}, "接続が切れると最後の台配置を表示します。復帰後に未送信の操作を照合し、他の端末で変更された試合は上書きしません。"));
   if (["localhost","127.0.0.1"].includes(location.hostname) && !A.entryOnly && !A.spectatorOnly) {
     pane.replaceChildren(h("p", {}, "このPC専用のアドレスです。ほかの端末からは会場内のQRコードを使ってください。"),
       h("button", { className:"btn", onClick:() => { modal.remove(); A.openLanConnect(); } }, "会場内のQRコードを表示"));
   }
   const modal = openModal("端末を接続",pane);
 },

 // 経過時間バッジ (長時間のコートを色で警告 #204 / 1分ごとにカウントアップ #218)
 _elapsedBadge(m) {
 const e = m.elapsed_min;
 if (e == null) return null;
 const cls = e >= 45 ? "elapsed-red" : (e >= 30 ? "elapsed-amber" : "elapsed-ok");
 const badge = TT.courtBoard.elapsed(m);
 badge?.classList.add("elapsed-badge", cls);
 return badge;
 },

 // ── 進行中の試合行 ──
 renderOnTableRow(m) {
   const hasScore = m.live && (m.live.s1 || m.live.s2);
   const side = n => {
     const num = m["player" + n + "_bracket_number"] || m["entrant" + n + "_bracket_number"];
     const calls = Number(m["call_count_p" + n]) || 0;
     return h("div", { className: "cb-row-player" },
       h("div", {}, num ? h("span", { className: "cb-seed" }, "#" + num) : null,
         h("strong", {}, m["player" + n + "_name"]),
         h("span", {}, m["player" + n + "_team"]),
         calls ? O.renderCallBadge(calls) : null),
       hasScore ? h("b", { title: "セットカウント速報（暫定）" }, m.live["s" + n]) : null);
   };
   return h("div", { className: "on-table-row" },
     h("div", { className: "cb-row-head" },
       h("b", {}, "コート" + m.table_no),
       h("span", {}, TT.courtBoard.eventText(m.event), " ", m.round), O._elapsedBadge(m)),
     side(1), side(2), O.renderTeamMembers(m),
     h("div", { className: "cb-row-foot" },
       h("span", {}, "審判: " + (m.referee_name || "未指定")),
       m.pending ? null : h("button", { className: "btn btn-sm btn-ghost",
         onClick: () => O.openMatchActions(m) }, "コートの操作"),
       h("button", { className: "btn btn-sm btn-ok", onClick: () => m.pending ? O.openApproveResult(m) : O.openResultInput(m) },
         m.pending ? (m.pending.by==="paper" ? "選手報告を確認" : "審判報告を確認") : "結果入力")));
 },

 // 再コール バッジ (注意/警告マーク・選手別 cc 入力)
 // count = 個別選手の再コール回数 (0=表示なし, 1=注意, 2=警告, 3+=重大)
 renderCallBadge(count) {
 if (count <= 0) return null;
 if (count === 1) {
 return h("span", { className: "call-badge call-caution",
   title: "再コール1回目 (注意)" }, "再コール 1");
 }
 if (count === 2) {
 return h("span", { className: "call-badge call-warning",
   title: "再コール2回目 (警告 - 不戦敗候補)" }, "再コール 2");
 }
 return h("span", { className: "call-badge call-critical",
   title: "再コール超過" }, "再コール " + count);
 },

 async recallMatch(m, slot) {
 // 連打防止: op_id は「同一opの再送」の重複適用を防ぐが、連打は別opになるため
 // 送信中の重複タップはこの Set で弾く(役割が別。両方必要)。
 const key = m.id + ":" + (slot || 0);
 if (!O._recallInFlight) O._recallInFlight = new Set();
 if (O._recallInFlight.has(key)) return;
 O._recallInFlight.add(key);
 try {
   // opSend = op_id 冪等 + オフラインキュー。ネット断中の再コールも復帰後に自動送信され、
   // 再送されても call_count は +1 のまま(サーバの冪等ガードが前回応答をリプレイ)。
   const r = await api.opSend("POST", `/api/matches/${m.id}/recall`, slot ? { slot } : {}, { tag: m.id, token:m.op_token, tid:m.tournament_id });
   if (r && r.queued) { toast("オフライン: 再コールを保存しました（接続復帰後に自動送信）", "warn"); return r; }
   if (r.error) { toast(r.error, "err"); return r; }
   const next = slot === 2 ? (parseInt(r.call_count_p2) || 0)
              : slot === 1 ? (parseInt(r.call_count_p1) || 0)
              : (parseInt(r.call_count) || 0);
   const pname = slot === 2 ? r.player2_name : slot === 1 ? r.player1_name : "";
   const lbl = next === 1 ? "再コール 1回目 (注意)"
             : next === 2 ? "再コール 2回目 (警告・最終)"
             : next > 2 ? "再コール " + next + " 回目"
             : "呼出";
   toast((pname ? pname + ": " : "") + lbl, "ok");
   O.reload();
   return r;
 } finally {
   O._recallInFlight.delete(key);
 }
 },

 async setCallCount(m, count, slot) {
 const body = { count };
 if (slot) body.slot = slot;
 const r = await api.put(`/api/matches/${m.id}/call-count`, body);
 if (r.error) return toast(r.error, "err");
 toast("呼出回数を " + count + " に設定", "ok");
 O.reload();
 },

 async resumeCall(match, duties, key) {
 const tid = O.tournamentId;
 if (tid !== match.tournament_id) return;
 const names = duties.map(d => d.table+"番台　"+d.candidates.map(p=>p.name).join("・")).join("\n");
 if (!confirm("本部操作　以下の台を閉じ、審判待機を解除しますか？\n"+names+"\n\n"+
     match.event+"　"+match.round+"\n"+match.player1_name+" 対 "+match.player2_name+
     "\n解除後に呼出先を確認します。")) return;
 try {
   const r = await api.post("/api/matches/"+match.id+"/referee",{release_for_call:key});
   if (tid !== O.tournamentId) return;
   if (r.error) toast(r.error,"err");
   await O.reload();
   if (r.ok && tid === O.tournamentId) O.openCallFlow({match});
 } catch (_) { toast("接続と最新の審判待機状況を確認してください","err"); O.reload(); }
 },
 async updateStandby(duty) {
 const names=duty.candidates.map(p=>p.name).join("・");
 if (!confirm(duty.table+"番台を閉じて、"+names+" の審判待機を解除しますか？\n解除後は別の試合に呼び出せます。")) return;
 try {
   const r=await api.post("/api/matches/"+duty.source+"/referee",{standby_member:0,expected_duty:duty.key});
   if (r.error) toast(r.error,"err");
   else toast("審判の待機を解除しました","ok");
   O.reload();
   return true;
 } catch (_) { toast("接続を確認し、最新の審判を確認してください","err"); }
 },

 // ── 進行中試合の審判変更/割当 ──
 async openChangeReferee(m) {
 if (m.referee_source_id) return toast("敗者審判はこの試合の終了まで担当します","warn");
 let playerRequest;
 let selectedId = "";

 // 即時割当 (ワンタップ)
 const assignNow = async pid => {
   const r = await api.post(`/api/matches/${m.id}/referee`, { referee_id:pid,if_match:m.op_token })
     .catch(()=>({error:"審判を確認できません。通信状況を確認してください。"}));
   if (r.error) return toast(r.error, "err");
   toast("審判を割当てました", "ok");
   modal.remove();
   O.reload();
 };

 // 敗者プール (おすすめ審判) — この種目を優先して上に
 const queue = (O.state.referee_queue || []);
 const sameEvent = queue.filter(r => r.event === m.event);
 const otherEvent = queue.filter(r => r.event !== m.event);
 const ordered = [...sameEvent, ...otherEvent].slice(0, 12);

 const poolChips = h("div", { style: { display: "flex", flexWrap: "wrap", gap: "6px" } });
 if (!ordered.length) {
   poolChips.appendChild(h("div", { className: "text-xs text-sub" },
     "審判候補がいません。下の検索から任意の選手を割当てられます。"));
 } else {
   ordered.forEach(r => {
     poolChips.appendChild(h("button", { className: "btn btn-sm",
       style: { background: r.event === m.event ? "#15803d" : "var(--ink-700)",
         color: "#fff", padding: "6px 12px", fontSize: "12px" },
       title: r.event + " の敗者" + (r.event === m.event ? " (同種目・おすすめ)" : ""),
       onClick: () => assignNow(r.loser_id) },
       r.loser_name + (r.loser_team ? " (" + r.loser_team + ")" : "")));
   });
 }

 // 任意選手 検索
 const input = h("input", { className: "input", placeholder: "選手名・ふりがなで検索…", autocomplete: "off" });
 const list = h("div", { className: "autoc-list hidden",
 style: { position: "relative", maxHeight: "200px", overflowY: "auto" } });
 input.addEventListener("input", async () => {
 selectedId="";
 const q = input.value.trim().toLowerCase();
 list.innerHTML = "";
 if (!q) { list.classList.add("hidden"); return; }
 if (!playerRequest) playerRequest=api.get("/api/players?sort=furigana").catch(()=>{playerRequest=null;return [];});
 const allPlayers=await playerRequest;
 if (!Array.isArray(allPlayers) || input.value.trim().toLowerCase()!==q) return;
 allPlayers.filter(p =>
 p.name.toLowerCase().includes(q) || (p.furigana || "").includes(q)
 ).slice(0, 10).forEach(p => {
 list.appendChild(h("div", { className: "autoc-item",
 onClick: () => {
 input.value = `${p.name} (${p.team || "未登録"})`;
 selectedId = p.id;
 list.classList.add("hidden");
 }},
 h("div", { className: "autoc-item-name" }, p.name + (p.furigana ? "  " + p.furigana : "")),
 h("div", { className: "autoc-item-team" }, TT.playerTeamLabel(p) || "未登録")));
 });
 list.classList.remove("hidden");
 });

 const body = h("div", {},
 // 現在の審判
 h("div", { style: { padding: "10px 12px", borderRadius: "8px", marginBottom: "14px",
   background: m.referee_name ? "#f0fdf4" : "#fffbeb",
   border: "1px solid " + (m.referee_name ? "#86efac" : "#fde68a") } },
 h("div", { style: { fontSize: "11px", color: "var(--sub)", marginBottom: "2px" } }, "現在の審判"),
 h("div", { style: { fontSize: "15px", fontWeight: "700",
   color: m.referee_name ? "#15803d" : "#b45309" } },
   m.referee_name || "未指定")),
 // 敗者プール (おすすめ)
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "審判候補から選ぶ (タップで即割当・緑=同種目おすすめ)"),
 poolChips),
 // 任意選手検索
 h("div", { className: "field mt-3" },
 h("label", { className: "field-label" }, "または 任意の選手を検索して割当"),
 h("div", { style: { position: "relative" } }, input, list),
 ),
 h("div", {className:"text-sub text-sm"}, "試合中・審判中の選手は指定できません。交代すると、前の審判を呼び出せます。"),
 );
 const foot = h("div", { className: "flex gap-2" },
 h("button", { className: "btn", onClick: async () => {
 if (!selectedId) return toast("審判候補から選ぶか、検索で選手を選んでください", "err");
 await assignNow(selectedId);
 } }, "検索した選手で割当"),
 );
 const modal=openModal(m.table_no+"番台　審判の割当・交代",body,foot,{trapFocus:true});
 },

 // 姓のみ抽出
 _surname(full) { return (full || "").split(/[\s　]/)[0] || full || ""; },

 // ── 呼べる対戦行 (idx=順番, isNext=次に呼ぶ強調) ──
 // 場内アナウンス(コール)済みフラグ — 端末ローカルに保持し、再描画/再読込でも維持
 _announcedKey() { return "tt_announced_" + (O.tournamentId || ""); },
 _announcedSet() {
   try { return new Set(JSON.parse(localStorage.getItem(O._announcedKey()) || "[]")); }
   catch (e) { return new Set(); }
 },
 _isAnnounced(id) { return O._announcedSet().has(id); },
 _setAnnounced(id, on) {
   const s = O._announcedSet();
   if (on) s.add(id); else s.delete(id);
   localStorage.setItem(O._announcedKey(), JSON.stringify([...s]));
 },

 // ── 団体戦 所属選手 (名簿) 表示 #199 ──
 _normTeam(s) {
   return String(s || "").trim().toLowerCase().replace(/[\s　]+/g, "");
 },
 _isTeamMatch(m) { return !!m && /団体|チーム/.test(m.event || ""); },
 _teamMembersFor(m, slot) {
   if (!O.teamRosterMap) return null;
   const name = slot === 1 ? m.player1_name : m.player2_name;
   const team = slot === 1 ? m.player1_team : m.player2_team;
   const eid  = slot === 1 ? m.player1_entrant_id : m.player2_entrant_id;
   let mem = (eid && O.teamRosterByEid && O.teamRosterByEid[eid]) || null;
   if (!mem) mem = O.teamRosterMap[O._normTeam(name)] || O.teamRosterMap[O._normTeam(team)] || null;
   return (mem && mem.length) ? mem : null;
 },
 // 団体戦のとき、各チームの所属選手(最大6名)を小さく表示
 renderTeamMembers(m) {
   if (!O._isTeamMatch(m)) return null;
   const mem1 = O._teamMembersFor(m, 1);
   const mem2 = O._teamMembersFor(m, 2);
   if (!mem1 && !mem2) return null;
   const line = (teamName, mem) => (mem && mem.length)
     ? h("div", { className: "trl-line" },
         h("span", { className: "trl-team" }, teamName || "チーム"),
         h("span", { className: "trl-members" },
           mem.map((nm, i) => h("span", { className: "trl-mem" }, nm))))
     : null;
   return h("div", { className: "team-roster" },
     h("span", { className: "trl-cap" }, "所属選手"),
     h("div", { className: "trl-body" },
       line(m.player1_name, mem1),
       line(m.player2_name, mem2)));
 },

 // コールOKリストを氏名で絞り込み (再描画せずDOM表示制御 → 入力フォーカス維持) #220
 _applyCallFilter() {
 const q = (O.callableSearch || "").trim().toLowerCase();
 document.querySelectorAll(".callable-row").forEach(r => {
   const names = r.getAttribute("data-names") || "";
   r.style.display = (!q || names.indexOf(q) >= 0) ? "" : "none";
 });
 },
 // ── 申込集計モード専用: 台の割り当てだけの画面 ──
 // コート配置の表示 + 「コールOKの対戦を台へ呼ぶ」「台から戻す」だけ。結果入力・審判・組合せ・公開などは出さない。
 _renderAssignOnly(main) {
 const t = O.state.tournament;
 main.appendChild(h("div", { className: "card" },
   h("div", { className: "card-head", style: { flexWrap: "wrap", gap: "8px" } },
     h("div", { className: "card-title" }, "台の割り当て"),
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openLayoutSettings() },
       `コートレイアウト (${O.state.tables.length}コート)`)),
   h("div", { className: "text-sm text-sub" },
     "空いているコートを押すと、コールOKの対戦をそのコートに呼べます。使用中のコートを押すと、台から戻せます。結果の入力や審判の指定は、この画面では行いません。")));
 const { board } = O.renderCourtGrid();
 main.prepend(board);
 },

 // 使用中のコートを押したときの小さな確認(台から戻すだけ)
 openAssignedActions(m) {
 const modal = openModal("コート" + (m.table_no || "?") + " の対戦",
   h("div", { style: { display: "flex", flexDirection: "column", gap: "10px" } },
     h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
       h("span", { className: "round-badge" }, TT.courtBoard.eventText(m.event), " ", m.round), O._elapsedBadge(m)),
     h("div", { className: "text-sm", style: { fontWeight: 700 } },
       (m.player1_name || "未定") + "  vs  " + (m.player2_name || "未定")),
     h("div", { className: "text-xs text-sub" }, "「台から戻す」を押すと、この対戦はコールOKの一覧に戻ります。")),
   h("button", { className: "btn btn-danger", onClick: async () => { modal.remove(); await O.uncallMatch(m.id); } }, "台から戻す"));
 },

 renderCallableRow(m, idx, isNext) {
 const blocks = m.blocks || [];
 const blocked = blocks.length > 0;
 const announced = O._isAnnounced(m.id);
 // 氏名検索用キー (#220)
 const namesKey = [m.player1_name, m.player1_furigana, m.player2_name, m.player2_furigana,
   m.player1_team, m.player2_team].filter(Boolean).join(" ").toLowerCase();
 const num1 = m.player1_bracket_number || m.entrant1_bracket_number;
 const num2 = m.player2_bracket_number || m.entrant2_bracket_number;
 // 選手ピル (番号 + シード印 + 氏名 + ふりがな + 所属)。シードは進行管理で明示(誰がシードか一目で)。
 const seedBadge = (seed, entryRound) => {
   if (!seed || seed < 1) return null;
   const superSeed = entryRound && entryRound > 1;   // 2回戦以降から登場=スーパーシード
   return h("span", { className: "seed-badge",
     title: superSeed ? `第${seed}シード(${entryRound}回戦から登場=スーパーシード)` : `第${seed}シード`,
     style: { display: "inline-block", fontSize: "11px", fontWeight: 700, lineHeight: "1.4",
       padding: "0 5px", borderRadius: "4px", marginRight: "3px",
       background: superSeed ? "#7c2d12" : "#b45309", color: "#fff" } },
     superSeed ? "SS" + seed : "S" + seed);
 };
 const pill = (name, furi, team, num, seed, entryRound) => h("span", { className: "player-pill" },
   num ? h("span", { className: "pnum" }, "#" + num) : null,
   " ", seedBadge(seed, entryRound),
   h("span", { className: "pname" }, name || ""),
   furi ? h("span", { className: "pfuri" }, furi) : null,
   h("span", { className: "pteam" }, team ? "(" + team + ")" : ""));
 const row = h("div", { className: "callable-row" + (blocked ? " waiting" : "") + (isNext ? " next-up" : "") + (announced ? " announced" : ""),
 "data-names": namesKey,
 },
 // 順番番号 + コール済みチェック
 h("div", { className: "call-order-wrap" },
   h("div", { className: "call-order" }, idx != null ? String(idx + 1) : "未定"),
   h("label", { className: "call-chk", title: "場内アナウンス(コール)済みにする" },
     h("input", { type: "checkbox", checked: announced ? "" : null,
       onChange: (e) => { O._setAnnounced(m.id, e.target.checked);
         row.classList.toggle("announced", e.target.checked); } }),
     h("span", {}, "コール済"))),
 h("div", { className: "cb-match-info" },
 h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", marginBottom: "3px" } },
 h("span", { className: "round-badge" },
   TT.courtBoard.eventText(m.event), " ", m.round),
 isNext ? h("span", { className: "next-tag" }, "次に呼ぶ") : null,
 ),
 h("div", { className: "vs-block" },
 pill(m.player1_name, m.player1_furigana, m.player1_team, num1, m.player1_seed, m.player1_entry_round),
 h("span", { className: "vs" }, "VS"),
 pill(m.player2_name, m.player2_furigana, m.player2_team, num2, m.player2_seed, m.player2_entry_round),
 ),
 O.renderTeamMembers(m),
 ...blocks.map(b =>
 h("div", { className: "lock-line" },
 h("span", { className: "lock-tag" }, "呼出制限"),
 h("span", { className: "lock-text" }, `${b.player_name}: ${b.label}`),
 b.type==="referee" && !A.entryOnly ? h("small",{}, "審判管理で確認") : null)),
 ),
 A.entryOnly ? null : h("div", { className: "flex gap-1", style: { alignItems: "center" } },
 m.referee_name
 ? h("span", { className: "text-sub", style: { fontSize: "13px", fontWeight: 600 } }, "審 " + O._surname(m.referee_name))
 : (m.referee_required === 0
 ? h("span", { className: "text-sub", style: { fontSize: "13px" } }, "(審判不要)")
 : h("span", { style: { fontSize: "13px", fontWeight: 700, color: "var(--warn)" } }, "審判未")),
 ),
 h("div", { className: "flex gap-1 cb-call-actions" },
 A.entryOnly ? null : h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => O.toggleRefereeRequired(m),
 title: "審判の要否切り替え" }, m.referee_required === 0 ? "審判要" : "審判不要"),
 h("button", { className: "btn btn-sm" + (blocked ? " btn-danger" : (isNext ? " btn-ok" : "")),
 style: isNext ? { fontWeight: "700" } : {},
 onClick: () => O.openCallFlow({ match: m }) },
 blocked ? (m.blocks.some(b=>b.type!=="priority") ? "待つ理由" : "優先順を変更") : "呼ぶ"),
 ),
 );
 return row;
 },

 async toggleRefereeRule() {
 const cur = O.state.tournament.enforce_referee_rule !== 0;
 if (!confirm(cur
 ? "次の試合結果から敗者の自動割当と種目の優先順を解除します。現在の審判・待機中・試合中の選手は引き続き呼べません。よろしいですか？"
 : "次の試合結果から敗者を同じ台の審判にします。ダブルスは2人とも次戦の終了まで呼べません。よろしいですか？"))
 return;
 await api.put(`/api/tournaments/${O.tournamentId}/op-settings`, {
 enforce_referee_rule: !cur
 });
 toast(cur ? "ルール OFF" : "ルール ON", "ok");
 O.reload();
 },

 async toggleRefereeRequired(m) {
 const newVal = m.referee_required === 0 ? true : false;
 const r=await api.put(`/api/matches/${m.id}/referee-required`, { required: newVal });
 if (r?.error) return toast(r.error,"err");
 toast(newVal ? "審判必要に変更" : "審判不要に変更", "ok");
 O.reload();
 },

 // ── 統合呼出フロー (#179): 1モーダルで「① 対戦 → ② コート → ③ 審判」を完結 ──
 // opts.table=事前選択するコート(空コートクリック時) / opts.match=事前選択する対戦(呼べる対戦リストから)
 async openCallFlow(opts) {
 opts = opts || {};
 const tid = O.tournamentId, fromCourt = !!opts.table && !opts.match;
 const request = O._callRequest = {};
 let data;
 if (navigator.onLine) {
   try {
     data = await api.get("/api/tournaments/"+encodeURIComponent(tid)+"/operations?view=call"+(fromCourt?"&ready=1":""));
   } catch (_) { /* 通信できないときだけ取得済みの進行表を使う */ }
 }
 if (O._callRequest!==request || O.tournamentId!==tid || !O.state) return;
 if (data && (data.error || data.id!==tid || data.status!=="ongoing"))
   return toast(data.error || "進行中の大会を選択してください", "err");
 const snapshot = data || O.state;
 const pending = api.pendingTags();
 const candidates = snapshot.callable.filter(m => (!fromCourt || (!m.is_blocked && !m.blocks?.length)) && !pending[m.id]);
 const standby = new Set((snapshot.referee_standby || []).map(d=>d.table));
 const assigned = m => m.referee_required===0 || m.referee_name;
 const optionsFor = no => fromCourt && standby.has(no) ? candidates.filter(m=>!assigned(m)) : candidates;
 let callable = optionsFor(opts.table);
 const total = (data?.excluded || 0) + snapshot.callable.length;
 const countLabel = h("div", { className:"field-label", role:"status" });
 const updateCount = shown => {
   const hidden = total - callable.length;
   countLabel.textContent = shown === callable.length
     ? (fromCourt ? "呼出可 "+shown+"試合"+(hidden?"　待機中など "+hidden+"試合を除外":"") : "対戦を選ぶ　"+shown+"試合")
     : "検索結果 "+shown+"試合　全"+callable.length+"試合";
 };

 const stale = message => { toast(message,"warn"); O.reload(); };
 if (opts.table && !snapshot.tables.some(t=>t.table_no===opts.table && !t.match))
   return stale("この台はすでに使用中です。空き台を選んでください。");
 if (!callable.length && snapshot.call_plan?.release) return stale("審判待ちで停止中です。呼出一覧の「本部で解除を確認」をご覧ください。");
 if (!callable.length && candidates.length) return stale("この台には待機中の審判がいます。審判指定のない空き台を選んでください。");
 if (!callable.length) return stale(total ? "今は呼べる対戦がありません。呼出順で待つ理由を確認してください。" : "現在、呼べる対戦がありません");
 let selMatch = opts.match ? callable.find(x => x.id === opts.match.id) : null;
 if (opts.match && (!selMatch || opts.match.op_token && opts.match.op_token!==selMatch.op_token))
   return stale("この対戦は更新されました。最新の進行表から選んでください。");
 const plan = snapshot.call_plan;
 let selectedTable = opts.table || (selMatch && (assigned(selMatch) ? plan?.empty : plan?.table)) || 0;
 let extraTables = [];
 let selectedRefereeId = "";
 let manualRefName = "";
 let refSource = A.entryOnly ? "none" : "auto"; // auto | pool | any | manual | none(申込集計モードは審判を扱わない)

 const busyTables = new Set(snapshot.tables.filter(t => t.match).map(t => t.table_no));
 const dutyForTable = () => snapshot.referee_standby?.find(d=>d.table===selectedTable);
 const dutyLine=h("div",{className:"cb-duty-line",role:"status"});
 const cols = O.state.tournament.court_cols || 11;
 let playerRequest;

 // ===== ① 対戦ピッカー (種目チップで切替+クリックで選択) =====
 let evFilter = (opts.match && opts.match.event) || "all";   // コート選択起点は「すべて」から種目で絞れる
 const evChipsWrap = h("div", { className:"cb-events", role:"group", "aria-label":"種目で絞り込み" });
 const matchListWrap = h("div", { className:"cb-matches", style: { overflowY: "auto",
   border: "1px solid var(--border)", borderRadius: "4px", padding: "6px", background: "#fff" } });
 const search = h("input", { type:"search", className:"input cb-call-search", "aria-label":"呼べる対戦を検索",
   placeholder:"氏名・所属・原本番号で検索", autocomplete:"off" });
 const norm = value => String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s/g,"");
 // 候補はこの画面を開いた時点のもの。入力のたびに全員の氏名・番号を変換し直さない。
 const searchKeys = new Map(candidates.map(m => [m, [
   m.player1_name,m.player2_name,m.player1_team,m.player2_team,m.event,m.round,
   m.player1_furigana,m.player2_furigana,m.player1_partner_name,m.player2_partner_name,
   m.player1_bracket_number || m.entrant1_bracket_number,m.player2_bracket_number || m.entrant2_bracket_number
 ].map(norm)]));
 let term = "";
 const visible = m => (evFilter==="all" || (m.event||"その他")===evFilter) &&
   (!term || searchKeys.get(m).some(value=>value.includes(term)));
 const filter = () => {
   term=norm(search.value);
   if (selMatch && !visible(selMatch)) { selMatch=null; extraTables=[]; refreshChips(); }
   renderMatchList();
   onMatchChange();
   matchListWrap.scrollTop=0;
 };
 search.addEventListener("input",filter);
 const renderEvChips = () => {
   evChipsWrap.replaceChildren();
   const cnt = Object.create(null);
   callable.forEach(m => { const ev = m.event || "その他"; cnt[ev] = (cnt[ev] || 0) + 1; });
   const evs = Object.keys(cnt);
   if (evs.length <= 1) return;   // 1種目なら切替不要
   const chip = (key, label, n) => h("button", {
     className: "btn btn-sm" + (evFilter === key ? "" : " btn-ghost"),
     type:"button", "aria-pressed":String(evFilter===key),
     onClick: () => {
       if (evFilter===key) return;
       evFilter = key; renderEvChips(); filter();
       evChipsWrap.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
     } },
     evFilter === key || key === "all" ? label : TT.courtBoard.eventText(label), n != null ? " (" + n + ")" : "");
   evChipsWrap.appendChild(chip("all", "すべて", callable.length));
   evs.forEach(ev => evChipsWrap.appendChild(chip(ev, ev, cnt[ev])));
 };
 // 検索時は同じ候補の氏名やペアの要素を再利用する。閉じれば一覧ごと破棄される。
 const matchButtons = new Map();
 const renderMatchList = () => {
   matchListWrap.replaceChildren();
   const byEv = Object.create(null);
   const shown = callable.filter(visible);
   updateCount(shown.length);
   shown.forEach(m => { (byEv[m.event || "その他"] = byEv[m.event || "その他"] || []).push(m); });
   if (!Object.keys(byEv).length) {
     matchListWrap.appendChild(h("div", { className: "text-sub", style: { padding: "10px" } }, "条件に合う対戦がありません", h("button",{className:"btn btn-ghost", type:"button", onClick:()=>{
       search.value=""; evFilter="all"; renderEvChips(); filter(); search.focus();
     }},"絞り込みを解除")));
   }
   Object.entries(byEv).forEach(([ev, ms]) => {
     matchListWrap.appendChild(h("div", { style: { display: "flex", alignItems: "center", gap: "6px",
       margin: "9px 3px 6px", fontSize: "14px", fontWeight: 700, color: "var(--ink-700)" } },
       TT.courtBoard.eventText(ev),
       h("span", { className: "text-xs text-sub" }, "(" + ms.length + ")")));
     ms.forEach(m => {
       const blocked = (m.blocks || []).length > 0;
       const isSel = selMatch?.id === m.id;
       const existing = matchButtons.get(m);
       if (existing) {
         existing.setAttribute("aria-pressed",String(isSel));
         matchListWrap.appendChild(existing);
         return;
       }
       const num1 = m.player1_bracket_number || m.entrant1_bracket_number;
       const num2 = m.player2_bracket_number || m.entrant2_bracket_number;
       const row = h("button", {
         type: "button", className: "cb-picker", "aria-pressed": String(!!isSel),
         onClick: e => {
           // 行を作り直すと長い一覧のスクロールとキーボードの位置を失う。
           if (selMatch?.id===m.id) return;
           matchListWrap.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed","false");
           e.currentTarget.setAttribute("aria-pressed","true");
           if (extraTables.length) { extraTables=[]; refreshChips(); }
           selMatch = m;
           onMatchChange();
         } },
         h("span", { className: "round-badge" }, m.round || ""),
         TT.operationDesk.matchup(m, [num1, num2]),
         blocked ? h("span", { className: "cb-limit" }, "呼出制限") : null);
       matchButtons.set(m,row);
       matchListWrap.appendChild(row);
     });
   });
 };

 // ===== ② コートチップ =====
 const tableChips = h("div", { className: "cb-table-choices", style: { display: "grid",
   gridTemplateColumns: `repeat(${cols}, minmax(44px, 1fr))`, gap: "4px", background: "#f8fafc",
   padding: "8px", borderRadius: "6px", maxHeight: "200px", overflowY: "auto" } });
 const chipMap = {};
 const refreshChips = () => {
   Object.entries(chipMap).forEach(([no, chip]) => {
     chip.classList.remove("selected", "extra");
     if (parseInt(no) === selectedTable) chip.classList.add("selected");
     else if (extraTables.includes(parseInt(no))) chip.classList.add("extra");
     chip.setAttribute("aria-pressed", String(chip.matches(".selected, .extra")));
   });
 };
 snapshot.tables.forEach(t => {
   const busy = busyTables.has(t.table_no);
   const chip = h("button", { type: "button", disabled: busy, className: "table-chip" + (busy ? " busy" : ""),
   "aria-label": "コート" + t.table_no + (busy ? " 使用中" : ""),
   style: { gridRow: String(t.display_row), gridColumn: String(t.display_col) },
     onClick: (e) => {
       if (busy) return;
       const isTeam = selMatch && /団体|チーム/.test(selMatch.event || "");
       if ((e.shiftKey || e.metaKey || e.ctrlKey) && isTeam) {
         const idx = extraTables.indexOf(t.table_no);
         if (idx >= 0) extraTables.splice(idx, 1);
         else if (t.table_no !== selectedTable) extraTables.push(t.table_no);
       } else {
         selectedTable = t.table_no;
         flowModal.querySelector(".modal-title").textContent = "コート "+selectedTable+" に試合を呼ぶ";
         if (fromCourt) {
           callable = optionsFor(selectedTable);
           if (!callable.includes(selMatch)) selMatch = null;
           if (!callable.some(m => (m.event||"その他") === evFilter)) evFilter = "all";
           renderEvChips();
           renderMatchList();
           onMatchChange();
         }
         const idx = extraTables.indexOf(t.table_no);
         if (idx >= 0) extraTables.splice(idx, 1);
       }
       refreshChips(); updateFoot();
     } }, String(t.table_no));
   chipMap[t.table_no] = chip;
   tableChips.appendChild(chip);
 });

 // ===== ③ 審判 =====
 const refPool = h("select", { className: "input" },
   h("option", { value: "" }, "（審判候補から選択）"));
 snapshot.referee_queue.forEach(r => { if (r.loser_id) {
   refPool.appendChild(h("option", { value: r.loser_id },
     `${r.loser_name} ${r.loser_team ? "(" + r.loser_team + ")" : ""}`)); } });
 refPool.addEventListener("change", e => { selectedRefereeId = e.target.value; });

 const refAny = h("input", { className: "input", placeholder: "選手名で検索…", autocomplete: "off" });
 const refAnyList = h("div", { className: "autoc-list hidden",
   style: { position: "relative", maxHeight: "180px", overflowY: "auto" } });
 refAny.addEventListener("input", async () => {
   selectedRefereeId="";
   const q = refAny.value.trim().toLowerCase();
   refAnyList.innerHTML = "";
   if (!q) { refAnyList.classList.add("hidden"); return; }
   if (!playerRequest) playerRequest = api.get("/api/players?sort=furigana").catch(() => { playerRequest = null; return []; });
   const allPlayers = await playerRequest;
   if (refAny.value.trim().toLowerCase() !== q || !Array.isArray(allPlayers)) return;
   allPlayers.filter(p => p.name.toLowerCase().includes(q) || (p.furigana || "").includes(q) ||
     (p.team || "").toLowerCase().includes(q)).slice(0, 8).forEach(p => {
     refAnyList.appendChild(h("div", { className: "autoc-item",
       onClick: () => { refAny.value = `${p.name} (${p.team || "未登録"})`; selectedRefereeId = p.id; refAnyList.classList.add("hidden"); } },
       h("div", { className: "autoc-item-name" }, p.name),
       h("div", { className: "autoc-item-team" }, TT.playerTeamLabel(p) || "未登録")));
   });
   refAnyList.classList.remove("hidden");
 });

 const refSection = h("div", { className: "field" });
 const refreshRefUI = () => {
   const mkTab = (key, label) => h("button", {
     className: "btn btn-sm" + (refSource === key ? "" : " btn-ghost"),
     type:"button", "aria-pressed":String(refSource===key),
     onClick: () => { if (refSource===key) return; refSource = key; selectedRefereeId = ""; manualRefName = ""; refPool.value=""; refAny.value=""; refAnyList.replaceChildren(); refreshRefUI(); updateFoot(); refSection.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true}); } }, label);
   const tabs = h("div", { className: "flex gap-1 mb-2 flex-wrap" },
     mkTab("auto", "自動 (同コート敗者)"), mkTab("pool", "審判候補"),
     mkTab("any", "DB から検索"), mkTab("manual", "手動入力 (DB外可)"), mkTab("none", "審判なし"));
   let nb;
   if (refSource === "pool") nb = refPool;
   else if (refSource === "any") nb = h("div", { style: { position: "relative" } }, refAny, refAnyList);
   else if (refSource === "manual") nb = h("div", {},
     h("input", { className: "input", placeholder: "氏名を直接入力 (例: 山本 満 / 外部審判員)",
       value: manualRefName, onInput: (e) => { manualRefName = e.target.value; } }),
     h("div", { className: "text-xs text-sub mt-1" }, "選手名簿に登録されていない外部の審判員も指定できます。"));
   else if (refSource === "none") nb = h("div", { className: "text-sub text-sm" }, "審判を割り当てずに呼びます。ほかの台で担当中の選手は呼べません。");
   else nb = h("div", { className: "text-sub text-sm" }, "同じ台で直前に負けた選手が担当します。ダブルスはペアの2人とも担当します。初戦や棄権後は本部で指定できます。");
   refSection.innerHTML = "";
   refSection.append(h("label", { className: "field-label" }, "③ 審判の指定 (任意)"), tabs, nb);
 };

 // ===== 警告 (選択中の対戦の拘束) + 団体戦ヒント =====
 const warnEl = h("div", { className: "text-sm",
   style: { background: "#fef2f2", padding: "8px 12px", borderRadius: "6px",
     color: "var(--accent)", marginBottom: "8px", display: "none" } });
 const teamHint = h("div", { className: "text-xs text-sub", style: { marginTop: "4px", display: "none" } },
   "団体戦: Shift / Cmd クリックで追加コートを選べます (2コート同時使用)");

 // ===== 呼ぶボタン + 状態更新 =====
 let sending = false;
 const callBtn = h("button", { type:"button",className:"btn" });
 const printBtn = h("button", { type:"button",className:"btn btn-ghost" },"呼んで印刷");
 const picked = h("div",{className:"cb-call-choice","aria-live":"polite"});
 const paperNote = h("small",{className:"cb-call-note"});
 const showPrint = !!TT.matchPaper && !A.entryOnly;
 const updateFoot = () => {
   const blocked = selMatch && (selMatch.blocks || []).length > 0;
   const hard = selMatch?.blocks?.some(b => b.type !== "priority");
   const duty=dutyForTable();
   refSection.hidden=!!duty;
   const conflict=duty && (selMatch?.referee_name || selMatch?.referee_required===0);
   dutyLine.textContent = conflict ? "審判の指定が異なります。別の台を選んでください。" :
     duty ? "審判　"+duty.candidates.map(p=>p.name).join("・")+"（"+selectedTable+"番台の直前の敗者）" :
     selMatch?.referee_name ? "割当済み　"+selMatch.referee_name :
     refSource!=="auto" ? "審判　"+({none:"なし",pool:"候補から指定",any:"選手を検索して指定",manual:"手動入力"}[refSource]) :
     !selectedTable ? "審判は台を選ぶと表示します" :
     selMatch?.referee_required===0 ? "審判不要" :
     "審判　未指定（必要な場合は手動で指定）";
   const ready = !!(selMatch && selectedTable && !hard && !conflict && !sending);
   printBtn.disabled = !ready || !data || !(selMatch.paper_state==="ready" || (data.printer && selMatch.paper_state==="queued"));
   printBtn.textContent = data?.printer ? "呼んで本部で印刷" : "呼んで印刷";
   picked.replaceChildren(selectedTable ? selectedTable+"番台　" : "台を選択　");
   if (selMatch) {
     picked.append(TT.courtBoard.eventText(selMatch.event || "その他"), "　" + (selMatch.round || ""), TT.operationDesk.matchup(selMatch, [selMatch.player1_bracket_number || selMatch.entrant1_bracket_number,
       selMatch.player2_bracket_number || selMatch.entrant2_bracket_number]));
   } else {
     picked.append("対戦を選んでください");
   }
   paperNote.textContent = !data ? "最終受信時の台配置です。印刷には再接続が必要です。" : showPrint && selMatch ? ({
     issued:"対戦票は発行済みです。再発行は原本照合から行えます。",
     queued:"本部端末で印刷待ちです。",
     unfixed:"QR付き対戦票を使う場合は、対象種目を「D 原本照合」で固定してください。",
     ready:data.printer?"自動印刷中です。呼出時に本部端末で発行します。":"対戦票が必要な場合は「呼んで印刷」を選びます。"
   }[selMatch.paper_state] || "") : "";
   callBtn.textContent = hard ? "試合・審判中" : blocked ? "優先順を変更して呼ぶ" : "呼ぶ";
   callBtn.disabled = !ready;
   callBtn.style.opacity = ready ? "1" : ".5";
   callBtn.style.cursor = ready ? "pointer" : "not-allowed";
   callBtn.classList.toggle("btn-danger", !!blocked);
 };
 const onMatchChange = () => {
   const blocks = selMatch ? (selMatch.blocks || []) : [];
   warnEl.innerHTML = "";
   if (blocks.length) {
     warnEl.style.display = "block";
     warnEl.appendChild(h("div", { className: "font-bold mb-1" }, "呼び出しを待つ理由"));
     blocks.forEach(b => warnEl.appendChild(h("div", {}, `・${b.player_name}: ${b.label}`)));
     warnEl.appendChild(h("div", { className: "mt-2 text-xs" }, blocks.some(b=>b.type!=="priority") ? "試合または審判の終了後に呼び出してください。" : "先に呼ぶ場合は、優先順の変更を確認してください。"));
   } else { warnEl.style.display = "none"; }
   teamHint.style.display = (selMatch && /団体|チーム/.test(selMatch.event || "")) ? "block" : "none";
   updateFoot();
 };

 renderEvChips(); renderMatchList(); refreshChips(); refreshRefUI(); onMatchChange();

 const useSummary = fromCourt || !!(selectedTable && selMatch && !selMatch.is_blocked);
 const settings = h(useSummary ? "details" : "div",{className:"cb-call-settings"},
   useSummary ? h("summary",{}, A.entryOnly ? "台を変更" : "台・審判を変更") : null,
   h("div", { className: "field" }, h("label", { className: "field-label" }, "② コートを選ぶ"),tableChips,teamHint),
   A.entryOnly ? null : refSection);
 const body = h("div", {className:"cb-call-body"},
   warnEl,
   h("div", { className: "field" },
     countLabel,
     evChipsWrap, search, matchListWrap),
   A.entryOnly ? null : dutyLine,settings
 );

 const buildPayload = () => {
   const p = { table_no: selectedTable, referee_id: null, referee_name: "",
     auto_assign_referee: refSource === "auto", extra_tables: extraTables.slice() };
   if (dutyForTable()) return {...p,auto_assign_referee:true,expected_duty:dutyForTable().key};
   if (refSource === "pool" || refSource === "any") p.referee_id = selectedRefereeId || null;
   if (refSource === "manual") p.referee_name = manualRefName;
   if (!A.entryOnly && snapshot.referee_standby) p.expected_duty = dutyForTable()?.key || "";
   if (refSource === "none") p.auto_assign_referee = false;
   return p;
 };
 const send = async print => {
   if (sending || !selMatch || !selectedTable || (print ? printBtn.disabled : callBtn.disabled)) return;
   if (tid!==O.tournamentId) { flowModal.remove(); return toast("大会が切り替わりました","warn"); }
   if (!dutyForTable() && (refSource==="pool" || refSource==="any") && !selectedRefereeId) return toast("審判を選んでください","err");
   if (!dutyForTable() && refSource==="manual" && !manualRefName.trim()) return toast("審判の氏名を入力してください","err");
   const m=selMatch, payload=buildPayload(), path="/api/matches/"+m.id+"/call";
   // 印刷が必要な操作は保留キューに残さない。時間差で無人の発券が起きるのを防ぐ。
   if (print && !navigator.onLine) return toast("再接続してから対戦票を印刷してください","err");
   const submit = force => print
     ? api.post(path,{...payload,force,...(data?.printer?{desk_print:true}:{print_paper:true}),op_id:crypto.randomUUID?.(),if_match:m.op_token})
     : api.opSend("POST",path,{...payload,force},{tag:m.id,token:m.op_token,tid});
   sending=true;
   body.inert=true;
   updateFoot();
   try {
     let r=await submit(false);
     if (r.blocked && r.can_force) {
       const reasons=r.blocked.map(b=>"・"+b.player_name+"　"+b.locked_by_label).join("\n");
       if (!confirm("先に行う種目があります\n"+reasons+"\n\n優先順を変更して呼びますか？")) return;
       r=await submit(true);
     }
     if (r.queued) { flowModal.remove(); return toast("呼出は送信待ちです。再接続後に台配置を確認してください。","warn"); }
     if (r.error) { flowModal.remove(); return stale(r.error); }
     flowModal.remove();
     O.reload();
     toast(payload.table_no+"番台に呼びました","ok");
     if (print && !data?.printer) {
       try { await TT.matchPaper.printCalled(r.paper_ticket,tid,m.id,payload.table_no); }
       catch (e) { toast("呼出済みです。印刷できなかった場合は台の対戦票から再発行してください。"+e.message,"err"); }
     }
   } catch (_) {
     flowModal.remove();
     stale("通信を確認できません。台配置と発行状況を確認してください。");
   } finally { sending=false; body.inert=false; updateFoot(); }
 };
 callBtn.onclick=()=>send(false);
 printBtn.onclick=()=>send(true);
 const foot = h("div", {className:"cb-call-footer"},picked,paperNote,h("div",{},callBtn,showPrint ? printBtn : null));
 // openModal は背景(.modal-bg)要素を返す。進行管理がオーバーレイ(.modal-bg)で開いている
 // 場合に querySelector だと親オーバーレイを閉じてしまうため、自分のモーダルを直接保持して閉じる。
 const flowModal = openModal(selectedTable ? `コート ${selectedTable} に試合を呼ぶ` : "試合を呼ぶ", body, foot, {trapFocus:true,canDismiss:()=>!sending});
 flowModal.classList.add("cb-call-modal");
 // 呼出順から開く場合も、選んだ行を一覧内で見える位置にする。
 settings.addEventListener("toggle",()=>{
   if (settings.open) tableChips.querySelector(".selected")?.scrollIntoView({block:"nearest",inline:"center"});
 });
 const selected = matchListWrap.querySelector('[aria-pressed="true"]');
 if (selected) matchListWrap.scrollTop = selected.getBoundingClientRect().top - matchListWrap.getBoundingClientRect().top - 8;
 updateFoot();
 },

 // 進行管理が握っている event_config (種目の type / tie_format 参照用)
 _eventConfig() {
 const t = O.state && O.state.tournament;
 let cfg = t && t.event_config;
 if (typeof cfg === "string") { try { cfg = JSON.parse(cfg || "[]"); } catch (_) { cfg = []; } }
 return Array.isArray(cfg) ? cfg : [];
 },
 // この試合が団体戦(tie)か。event_config の type==="team"、無ければ種目名で判定。
 _teamEventCfg(m) {
 const ev = O._eventConfig().find(c => c && c.name === (m && m.event));
 if (ev) return ev.type === "team" ? ev : null;
 return /団体|チーム/.test((m && m.event) || "") ? { name: m.event, type: "team", tie_format: "" } : null;
 },

 // ── 団体リーグ(総当たり)を生成 ──
 async openLeagueGen(event) {
 const ev = (O._eventConfig() || []).find(c => c && c.name === event);
 if (!ev) return toast("種目を選んでから「リーグ生成」を押してください", "err");
 const teamCnt = ((O.state && O.state.event_stats && O.state.event_stats[event]) || {}).entrants;
 const nbStr = prompt(
   "「" + event + "」を総当たりリーグで生成します。\nブロック数を入力してください(1=全チームで1リーグ。複数なら各ブロックで総当たり)。" +
   (teamCnt ? "\n登録チーム数: 約" + teamCnt : ""), "1");
 if (nbStr == null) return;
 const num_blocks = Math.max(1, parseInt(nbStr) || 1);
 if (!confirm("リーグを生成します。既存のこの種目のリーグ対戦は作り直されます。よろしいですか？")) return;
 let r = await api.post(`/api/tournaments/${O.tournamentId}/league/generate`, { event, num_blocks, regenerate: true });
 if (r && r.needs_force) {
   if (!confirm(r.error + "\n\n結果入力済みの試合も消して作り直しますか？")) return;
   r = await api.post(`/api/tournaments/${O.tournamentId}/league/generate`, { event, num_blocks, regenerate: true, force: true });
 }
 if (r.error) return toast(r.error, "err");
 toast(`リーグ生成: ${r.blocks}ブロック・${r.total_matches}対戦`, "ok");
 if (O._vbReload) O._vbReload();
 if (O.reload) O.reload();
 },

 // ── 取込形式の選択(トーナメント形式 / 名簿方式) ──
 // トーナメント形式=組合せ済みの表(会長杯/VICTAS杯の組合せ表・取込テンプレ)をその並びのまま反映(抽選しない)。
 // 名簿方式=出場者の名簿を取り込み、このあとアプリで抽選してトーナメントを作成する。
 openImportChooser(tid) {
   const id = tid || O.tournamentId;
   if (!id) return toast("先に大会を選んでください", "err");
   O.tournamentId = id;   // 以降の取込(名簿方式=O.*)が参照する操作対象を確定
   const card = (title, desc, note, onClick) => h("button", {
     className: "btn", style: { display: "block", width: "100%", textAlign: "left",
       padding: "14px 16px", marginBottom: "10px", border: "1px solid var(--border, #d1d5db)",
       borderRadius: "10px", background: "#fff", cursor: "pointer" },
     onClick: () => { document.querySelector(".modal-bg")?.remove(); onClick(); } },
     h("div", { style: { fontWeight: 800, fontSize: "15px", marginBottom: "3px" } }, title),
     h("div", { className: "text-sm text-sub" }, desc),
     h("div", { className: "text-xs", style: { color: "#b45309", marginTop: "4px" } }, note));
   const body = h("div", {},
     h("div", { className: "text-sm text-sub", style: { marginBottom: "12px" } },
       "取り込むExcelの形式を選んでください。"),
     card("トーナメント形式（組合せ表）",
       "組合せがもう決まっている表(会長杯・VICTAS杯の組合せ表や取込テンプレ)を、その並びのまま取り込みます。",
       "→ 抽選はしません。書かれた対戦・シード・登場回戦をそのまま反映します。",
       () => A.openExcelUpload(O.tournamentId)),
     card("名簿方式（出場者リスト → 抽選）",
       "出場者の名簿を取り込みます。このあとアプリの抽選でトーナメント表を作成します。",
       "→ 取込後に「抽選ドロー」で組合せを作成(近接警告・シード/スーパーシード対応)。",
       () => O.openRosterMethodChooser()));
   openModal("取り込み形式を選ぶ", body, null);
 },
 // 名簿方式のサブ選択(申込集計 / エントリーリスト)
 openRosterMethodChooser() {
   const card = (title, desc, onClick) => h("button", {
     className: "btn", style: { display: "block", width: "100%", textAlign: "left",
       padding: "14px 16px", marginBottom: "10px", border: "1px solid var(--border, #d1d5db)",
       borderRadius: "10px", background: "#fff", cursor: "pointer" },
     onClick: () => { document.querySelector(".modal-bg")?.remove(); onClick(); } },
     h("div", { style: { fontWeight: 800, fontSize: "15px", marginBottom: "3px" } }, title),
     h("div", { className: "text-sm text-sub" }, desc));
   const body = h("div", {},
     h("div", { className: "text-sm text-sub", style: { marginBottom: "12px" } }, "名簿Excelの体裁を選んでください。"),
     card("申込集計(男女シングルス/男女ダブルスのシート・区分列あり)",
       "1シートに全種目を区分列で分けた申込集計。オープン(男女別)/カテゴリ別を取込時に選べます。",
       () => O.openRosterImport()),
     card("申込一覧 / エントリーリスト(タブ名=種目)",
       "タブ名がそのまま種目の申込一覧(エントリーリスト)。列は氏名/チーム名/支部。支部列が無い小規模大会にも対応。今はExcel対応(PDFは追って対応)。",
       () => O.openEntryListImport()));
   openModal("名簿方式: 体裁を選ぶ", body, null);
 },

 // ── 名簿(エントリー表)Excel取込: プレビュー(支部修正可)→確定 ──
 openRosterImport() {
   if (!O.tournamentId) return toast("先に大会を選んでください", "err");
   let parsed = null;   // { entries, issues, stats }
   const fileIn = h("input", { type: "file", accept: ".xlsx,.xls" });
   const modeSel = h("select", { className: "input", style: { width: "auto" } },
     h("option", { value: "open" }, "オープン大会(男女別シングルス/ダブルスの4種目)"),
     h("option", { value: "category" }, "カテゴリ別(一般男子シングルス等・区分ごと)"));
   const stat = h("div", { className: "text-sm text-sub", style: { margin: "6px 0" } }, "ファイルを選んで「解析」を押してください");
   const issuesBox = h("div", { style: { maxHeight: "120px", overflowY: "auto", fontSize: "12px", margin: "6px 0" } });
   const tableBox = h("div", { style: { maxHeight: "300px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" } });
   const renderPreview = () => {
     clear(tableBox); clear(issuesBox);
     if (!parsed) return;
     const warns = parsed.issues.filter(i => i.level === "warn");
     const infos = parsed.issues.filter(i => i.level !== "warn");
     stat.textContent = `シングルス ${parsed.stats.singles}名 / ダブルス ${parsed.stats.doubles}組 / スキップ ${parsed.stats.skipped}行 / 警告 ${warns.length}件`;
     warns.forEach(i => issuesBox.appendChild(h("div", { style: { color: "#b45309" } }, "[" + i.sheet + i.row + "] " + i.msg)));
     infos.slice(0, 40).forEach(i => issuesBox.appendChild(h("div", { style: { color: "#64748b" } }, "[" + i.sheet + i.row + "] " + i.msg)));
     if (infos.length > 40) issuesBox.appendChild(h("div", { style: { color: "#94a3b8" } }, "…ほか正規化 " + (infos.length - 40) + "件"));
     const tbl = h("table", { className: "table", style: { fontSize: "12px" } },
       h("thead", {}, h("tr", {}, ...["区分", "性別(修正可)", "氏名", "チーム", "支部(修正可)", "パートナー", "P.チーム", "P.支部(修正可)"].map(x => h("th", {}, x)))));
     const tb = h("tbody", {});
     const regionInput = (e, key) => h("input", { className: "input", value: e[key] || "",
       style: { width: "72px", padding: "2px 6px", fontSize: "12px", background: e[key] ? "#fff" : "#fef3c7" },
       onInput: (ev) => { e[key] = ev.target.value.trim(); } });
     parsed.entries.forEach(e => {
       tb.appendChild(h("tr", {},
         h("td", {}, e.kubun + (e.type === "doubles" ? "D" : "S")),
         h("td", {}, (() => {
           const sel = h("select", { className: "input", style: { padding: "2px 4px", fontSize: "12px" } },
             h("option", { value: "male", selected: e.gender !== "female" && e.gender !== "mixed" ? "" : null }, "男子"),
             h("option", { value: "female", selected: e.gender === "female" ? "" : null }, "女子"),
             h("option", { value: "mixed", selected: e.gender === "mixed" ? "" : null }, "混合"));
           sel.addEventListener("change", () => { e.gender = sel.value; e.gender_known = true; });
           return sel;
         })()),
         h("td", {}, e.name), h("td", {}, e.team || "(空欄)"),
         h("td", {}, regionInput(e, "region")),
         h("td", {}, e.partner_name || ""), h("td", {}, e.type === "doubles" ? (e.partner_team || "(空欄)") : ""),
         h("td", {}, e.type === "doubles" ? regionInput(e, "partner_region") : "")));
     });
     tbl.appendChild(tb); tableBox.appendChild(tbl);
   };
   const analyzeBtn = h("button", { className: "btn btn-sm", onClick: async () => {
     const f = fileIn.files && fileIn.files[0];
     if (!f) return toast("Excelファイルを選んでください", "err");
     stat.textContent = "解析中…";
     const fd = new FormData(); fd.append("file", f); fd.append("format", "meibo");
     const resp = await fetch(`/api/tournaments/${O.tournamentId}/roster/preview`, {
       method: "POST", credentials: "same-origin", body: fd });
     const r = await resp.json();
     if (r.error) { stat.textContent = "解析に失敗しました"; return toast(r.error, "err"); }
     parsed = r; renderPreview();
   } }, "解析(プレビュー)");
   const regChk = h("input", { type: "checkbox", checked: true });
   const regLabel = h("label", { className: "text-sm", style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
     regChk, "初参加を選手DBに登録(フリガナは推定・後で選手DBで修正可)");
   const commitBtn = h("button", { className: "btn btn-primary btn-sm", onClick: async () => {
     if (!parsed || !parsed.entries.length) return toast("先に解析してください", "err");
     if (!confirm("この内容で " + parsed.entries.length + " 件を取り込みます。よろしいですか？(既に取込済みの同一エントリはスキップされます)")) return;
     const r = await api.post(`/api/tournaments/${O.tournamentId}/roster/commit`, { mode: modeSel.value, register_players: regChk.checked, entries: parsed.entries });
     if (r.error) return toast(r.error, "err");
     const reg = regChk.checked ? ` / 選手DB: 新規${r.players_new || 0}・連携${r.players_linked || 0}` : "";
     toast(`名簿取込: ${r.created}件作成 / ${r.skipped_duplicate}件スキップ(重複)${reg} / 種目: ${r.events.join("・")}`, "ok");
     if (O.reload) O.reload();
   } }, "取込を確定");
   const body = h("div", {},
     h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } }, fileIn, modeSel, analyzeBtn),
     stat, issuesBox, tableBox, h("div", { className: "mt-2" }, regLabel),
     h("div", { className: "text-sm text-sub mt-2" },
       "支部は自動正規化(「支部」「市」除去・根室管内卓球連盟→根室 等)されます。黄色の欄=支部未定(保留)。修正してから確定してください。"));
   openModal("名簿取込(エントリー表Excel)", body, h("div", {}, commitBtn));
 },

 // ── エントリーリストExcel直接取込(タブ=種目): プレビュー(支部修正可)→確定 ──
 openEntryListImport() {
   if (!O.tournamentId) return toast("先に大会を選んでください", "err");
   let parsed = null;
   const fileIn = h("input", { type: "file", accept: ".xlsx,.xls" });
   const openChk = h("input", { type: "checkbox" });
   const openLabel = h("label", { className: "text-sm", style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
     openChk, "オープン大会(スーパーシード必須チェックを有効化)");
   // 男女分割: 区分列(一般女子/高校男子等)やシート名から性別を判定し、種目を「男子◯◯/女子◯◯」に分ける
   const splitChk = h("input", { type: "checkbox", checked: true });
   const splitLabel = h("label", { className: "text-sm", style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
     splitChk, "男女で種目を分ける(区分列の「一般女子」「高校男子」等から判定・下の表で修正可)");
   const stat = h("div", { className: "text-sm text-sub", style: { margin: "6px 0" } }, "ファイルを選んで「解析」を押してください。タブ名がそのまま種目名になります");
   const issuesBox = h("div", { style: { maxHeight: "120px", overflowY: "auto", fontSize: "12px", margin: "6px 0" } });
   const tableBox = h("div", { style: { maxHeight: "300px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" } });
   const renderPreview = () => {
     clear(tableBox); clear(issuesBox);
     if (!parsed) return;
     const warns = parsed.issues.filter(i => i.level === "warn");
     const infos = parsed.issues.filter(i => i.level !== "warn");
     stat.textContent = `種目: ${(parsed.stats.sheets || []).join("・")} / シングルス ${parsed.stats.singles}名 / ダブルス ${parsed.stats.doubles}組 / スキップ ${parsed.stats.skipped}行 / 警告 ${warns.length}件`;
     warns.forEach(i => issuesBox.appendChild(h("div", { style: { color: "#b45309" } }, "[" + i.sheet + " " + i.row + "] " + i.msg)));
     infos.slice(0, 40).forEach(i => issuesBox.appendChild(h("div", { style: { color: "#64748b" } }, "[" + i.sheet + " " + i.row + "] " + i.msg)));
     if (infos.length > 40) issuesBox.appendChild(h("div", { style: { color: "#94a3b8" } }, "…ほか正規化 " + (infos.length - 40) + "件"));
     const tbl = h("table", { className: "table", style: { fontSize: "12px" } },
       h("thead", {}, h("tr", {}, ...["種目", "性別(修正可)", "氏名", "チーム", "支部(修正可)", "パートナー", "P.チーム", "P.支部(修正可)"].map(x => h("th", {}, x)))));
     const tb = h("tbody", {});
     const regionInput = (e, key) => h("input", { className: "input", value: e[key] || "",
       style: { width: "72px", padding: "2px 6px", fontSize: "12px", background: e[key] ? "#fff" : "#fef3c7" },
       onInput: (ev) => { e[key] = ev.target.value.trim(); } });
     // 性別セル: 判定済みは表示・未判定(gender_known=false)は黄色。手修正すると判定済みになる
     const genderSel = (e) => {
       const sel = h("select", { className: "input", style: { padding: "2px 4px", fontSize: "12px",
         background: e.gender_known === false ? "#fef3c7" : "#fff" } },
         h("option", { value: "male", selected: e.gender !== "female" && e.gender !== "mixed" ? "" : null }, "男子"),
         h("option", { value: "female", selected: e.gender === "female" ? "" : null }, "女子"),
         h("option", { value: "mixed", selected: e.gender === "mixed" ? "" : null }, "混合"));
       sel.addEventListener("change", () => { e.gender = sel.value; e.gender_known = true; sel.style.background = "#fff"; });
       return sel;
     };
     parsed.entries.forEach(e => {
       tb.appendChild(h("tr", {},
         h("td", {}, e.event),
         h("td", {}, genderSel(e)),
         h("td", {}, e.name), h("td", {}, e.team || "(空欄)"),
         h("td", {}, regionInput(e, "region")),
         h("td", {}, e.partner_name || ""), h("td", {}, e.type === "doubles" ? (e.partner_team || "(空欄)") : ""),
         h("td", {}, e.type === "doubles" ? regionInput(e, "partner_region") : "")));
     });
     tbl.appendChild(tb); tableBox.appendChild(tbl);
   };
   const analyzeBtn = h("button", { className: "btn btn-sm", onClick: async () => {
     const f = fileIn.files && fileIn.files[0];
     if (!f) return toast("Excelファイルを選んでください", "err");
     stat.textContent = "解析中…";
     const fd = new FormData(); fd.append("file", f); fd.append("format", "entrylist");
     const resp = await fetch(`/api/tournaments/${O.tournamentId}/roster/preview`, {
       method: "POST", credentials: "same-origin", body: fd });
     const r = await resp.json();
     if (r.error) { stat.textContent = "解析に失敗しました"; return toast(r.error, "err"); }
     parsed = r;
     // タブが「男子シングルス」等の男女別のみ=オープン大会らしければチェックを既定ON
     const sheets = (r.stats && r.stats.sheets) || [];
     openChk.checked = sheets.length > 0 && sheets.every(s => /^(男子|女子|混合)(シングルス|ダブルス)$/.test(s));
     renderPreview();
   } }, "解析(プレビュー)");
   const commitBtn = h("button", { className: "btn btn-primary btn-sm", onClick: async () => {
     if (!parsed || !parsed.entries.length) return toast("先に解析してください", "err");
     if (!confirm("この内容で " + parsed.entries.length + " 件を取り込みます。よろしいですか？(既に取込済みの同一エントリはスキップされます)")) return;
     const r = await api.post(`/api/tournaments/${O.tournamentId}/roster/commit`, { mode: "direct", open: openChk.checked, split_gender: splitChk.checked, register_players: regChk.checked, entries: parsed.entries });
     if (r.error) return toast(r.error, "err");
     const reg = regChk.checked ? ` / 選手DB: 新規${r.players_new || 0}・連携${r.players_linked || 0}` : "";
     toast(`申込一覧取込: ${r.created}件作成 / ${r.skipped_duplicate}件スキップ(重複)${reg} / 種目: ${r.events.join("・")}`, "ok");
     if (r.gender_warnings && r.gender_warnings.length) {
       alert("性別を判定できなかった選手がいます(元の種目名のまま取り込みました):\n\n" + r.gender_warnings.join("\n"));
     }
     if (O.reload) O.reload();
   } }, "取込を確定");
   const regChk = h("input", { type: "checkbox", checked: true });
   const regLabel = h("label", { className: "text-sm", style: { display: "inline-flex", alignItems: "center", gap: "4px" } },
     regChk, "初参加を選手DBに登録(フリガナは推定・後で選手DBで修正可)");
   const body = h("div", {},
     h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } }, fileIn, analyzeBtn, openLabel),
     h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", marginTop: "4px" } }, splitLabel),
     stat, issuesBox, tableBox, h("div", { className: "mt-2" }, regLabel),
     h("div", { className: "text-sm text-sub mt-2" },
       "タブ名=種目名。支部は自動正規化され、支部列が無い場合はDB照合で補完(無ければ保留)。黄色の欄=支部未定。修正してから確定してください。"));
   openModal("申込一覧(エントリーリスト・タブ=種目)の取込", body, h("div", {}, commitBtn));
 },

 // ── 予選リーグ→決勝トーナメント通過処理: 上位N名進出 or 順位別T(1位T/2位T…) ──
 async openLeaguePlayoff(event) {
   const ev = (O._eventConfig() || []).find(c => c && c.name === event);
   if (!ev) return toast("予選リーグを行った種目を選んでから押してください", "err");
   const modeStr = prompt(
     "「" + event + "」の予選リーグ順位から決勝トーナメントを生成します。\n方式を選んでください:\n" +
     "  1 = 上位N名進出(各ブロックの上位を集めて1つの決勝T)\n" +
     "  2 = 順位別トーナメント(1位T/2位T…を順位ごとに別生成)", "1");
   if (modeStr == null) return;
   const mode = String(modeStr).trim() === "2" ? "byrank" : "top";
   const nStr = prompt(mode === "top"
     ? "各ブロックから上位何名が決勝Tへ進出しますか？(例: 1 または 2)"
     : "何位まで順位別トーナメントを作りますか？(例: 2 → 1位T・2位T)", mode === "top" ? "1" : "2");
   if (nStr == null) return;
   const advance_n = Math.max(1, parseInt(nStr) || 1);
   if (!confirm("決勝トーナメントを生成します。決勝T種目が新しく追加され、種目一覧から選べるようになります。よろしいですか？")) return;
   let r = await api.post(`/api/tournaments/${O.tournamentId}/league/playoff`, { event, mode, advance_n });
   if (r && r.needs_force) {
     if (!confirm(r.error + "\n\n結果入力済みも消して作り直しますか？")) return;
     r = await api.post(`/api/tournaments/${O.tournamentId}/league/playoff`, { event, mode, advance_n, force: true });
   }
   if (r.error) return toast(r.error, "err");
   const names = (r.created || []).map(c => c.event + "(" + c.entrants + "名)").join(" ／ ");
   toast("決勝T生成: " + names, "ok");
   if ((r.warnings || []).length) alert("決勝T生成の注意:\n・" + r.warnings.join("\n・"));
   if (O._vbReload) O._vbReload();
   if (O.reload) O.reload();
 },

 // ── リーグ同率の抽選結果入力: 同率グループごとに現地抽選の順番を入れて順位を確定 ──
 async openLeagueTiebreak(event) {
   if (!event) return toast("種目を選んでから押してください", "err");
   const sd = await api.get(`/api/public/tournaments/${O.tournamentId}/standings?event=${encodeURIComponent(event)}`);
   const blocks = sd && sd.standings;
   if (!blocks || !Object.keys(blocks).length) return toast("この種目のリーグ順位表がありません", "err");
   const byBlock = Array.isArray(blocks) ? { "": blocks } : blocks;
   const ranks = {};
   let groups = 0;
   for (const bk of Object.keys(byBlock).sort()) {
     const arr = byBlock[bk];
     // 同率グループ(抽選対象)を抽出。抽選済も再入力できるよう対象に含める。
     for (let i = 0; i < arr.length;) {
       let j = i; while (j < arr.length && arr[j].rank === arr[i].rank) j++;
       let grp = arr.slice(i, j);
       if (grp.length <= 1 && arr[i].tiebreak === "抽選済") {
         // 抽選済で順位が割れているグループ: 同キー(勝敗・セット・得点が同じ)を集め直して再入力可能にする
         grp = arr.filter(x => x.wins === arr[i].wins && (x.sets_won - x.sets_lost) === (arr[i].sets_won - arr[i].sets_lost) && x.pts_won === arr[i].pts_won);
         j = i + 1;
       }
       if (grp.length > 1 && (grp[0].tiebreak === "抽選" || grp[0].tiebreak === "抽選済")) {
         groups++;
         const lines = grp.map((x, k) => (k + 1) + ": " + x.team_name).join("\n");
         const ans = prompt(
           (bk ? "ブロック" + bk + " " : "") + grp[0].rank + "位タイ(" + grp.length + "者)の抽選結果を入力してください。\n" +
           "下の番号を、抽選で決まった順位の順にカンマ区切りで(例: 2,1 = 2番が上位)\n\n" + lines, "");
         if (ans == null) return;   // 中断
         const order = ans.split(/[,、\s]+/).map(s => parseInt(s)).filter(n => n >= 1 && n <= grp.length);
         if (new Set(order).size !== grp.length) return toast("入力が不完全です(全員分の番号を重複なく)", "err");
         order.forEach((idx, k) => { const row = grp[idx - 1]; if (row && row.entrant_id) ranks[row.entrant_id] = k + 1; });
       }
       i = Math.max(j, i + 1);
     }
   }
   if (!groups) return toast("同率(抽選対象)のグループはありません", "ok");
   const r = await api.post(`/api/tournaments/${O.tournamentId}/league/tiebreak`, { event, ranks });
   if (r.error) return toast(r.error, "err");
   toast("同率抽選を確定しました(" + r.updated + "件)", "ok");
   if (O.reload) O.reload();
 },

 // ── シード/スーパーシード設定パネル: シード番号と登場回戦(1〜6回戦)を1画面で一括設定 ──
 // 「4回戦から登場」等の複雑な方式はここで指定する。シード番号が未入力でも登場回戦を
 // 指定すれば抽選時に自動補完される(db.drawSingleBracket)。保存後は onDone で元画面へ。
 async openSeedSetup(event, onDone) {
   if (!O.tournamentId) return toast("先に大会を選んでください", "err");
   if (!event) return toast("種目を選んでください", "err");
   const res = await api.get(`/api/tournaments/${O.tournamentId}/entrants?event=${encodeURIComponent(event)}`);
   const list = (res && res.entrants) || (Array.isArray(res) ? res : []);
   const confirmedList = list.filter(e => (e.status || "confirmed") === "confirmed");
   if (!confirmedList.length) return toast("出場者がいません(名簿を先に取り込んでください)", "err");
   confirmedList.sort((a, b) =>
     (((parseInt(a.seed) || 0) >= 1 ? parseInt(a.seed) : 9999) - ((parseInt(b.seed) || 0) >= 1 ? parseInt(b.seed) : 9999)) ||
     String(a.furigana || a.name).localeCompare(String(b.furigana || b.name), "ja"));
   const changed = new Map();   // entrant id → {seed?, entry_round?}
   const summary = h("div", { style: { fontSize: "12.5px", margin: "4px 0", color: "#374151", fontWeight: 700 } });
   const refreshSummary = () => {
     const cur = confirmedList.map(e => Object.assign({}, e, changed.get(e.id) || {}));
     const seeded = cur.filter(e => (parseInt(e.seed) || 0) >= 1);
     const ss = cur.filter(e => (parseInt(e.entry_round) || 1) > 1);
     summary.textContent = `シード ${seeded.length}名 / スーパーシード(2回戦以降から登場) ${ss.length}名` +
       (ss.length ? "：" + ss.slice(0, 5).map(e => (e.display_name || e.name) + "=" + (parseInt(e.entry_round) || 1) + "回戦から").join("・") + (ss.length > 5 ? " ほか" : "") : "");
   };
   const search = h("input", { className: "input", placeholder: "選手名・チームで絞り込み", style: { width: "240px" } });
   // SS大会の定型: Ａ〜Ｄ各ブロックのシード席8(外2+中6)=シード番号1〜32へ登場回戦を一括適用。
   // 外シード=各ブロックの1・8番目(ブロック上端/下端)、中シード=2〜7番目。回戦は大会ごとに手動指定。
   const outerSel = h("select", { className: "input", style: { padding: "3px 4px", fontSize: "12px" } },
     ...[2, 3, 4, 5, 6].map(r => h("option", { value: r, selected: r === 5 ? "" : null }, r + "回戦")));
   const midSel = h("select", { className: "input", style: { padding: "3px 4px", fontSize: "12px" } },
     ...[2, 3, 4, 5, 6].map(r => h("option", { value: r, selected: r === 3 ? "" : null }, r + "回戦")));
   const bulkRow = h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap",
     margin: "6px 0", padding: "7px 10px", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "7px" } },
     h("span", { style: { fontSize: "12px", fontWeight: 700 } }, "SS大会の定型(各ブロック8名):"),
     h("span", { className: "text-xs" }, "外シード"), outerSel,
     h("span", { className: "text-xs" }, "中シード"), midSel,
     h("button", { className: "btn btn-sm", onClick: () => {
       let applied = 0;
       confirmedList.forEach(e => {
         const cur = Object.assign({}, e, changed.get(e.id) || {});
         const r = parseInt(cur.seed) || 0;
         if (r >= 1 && r <= 32) {
           const local = ((r - 1) % 8) + 1;
           const er = (local === 1 || local === 8) ? parseInt(outerSel.value) : parseInt(midSel.value);
           changed.set(e.id, Object.assign(changed.get(e.id) || {}, { entry_round: er }));
           applied++;
         }
       });
       if (!applied) return toast("シード番号1〜32の選手がいません。先にシード番号を付けてください", "err");
       renderRows(); refreshSummary();
       toast(`${applied}名に登場回戦を設定しました(保存を押すと確定)`, "ok");
     } }, "シード1〜32に一括適用"),
     h("span", { className: "text-xs text-sub" }, "外=各ブロックの1・8番目 / 中=2〜7番目"));
   const tb = h("tbody", {});
   const renderRows = () => {
     clear(tb);
     const q = (search.value || "").trim();
     confirmedList.filter(e => !q || (e.display_name || e.name || "").includes(q) || (e.team || "").includes(q))
       .slice(0, 400).forEach(e => {
         const cur = Object.assign({}, e, changed.get(e.id) || {});
         const seedIn = h("input", { className: "input", type: "number", min: 0, max: 999,
           value: (parseInt(cur.seed) || 0) >= 1 ? parseInt(cur.seed) : "",
           placeholder: "なし", style: { width: "70px", padding: "3px 6px", fontSize: "12.5px" } });
         seedIn.addEventListener("input", () => {
           changed.set(e.id, Object.assign(changed.get(e.id) || {}, { seed: parseInt(seedIn.value) || 0 }));
           refreshSummary();
         });
         const erSel = h("select", { className: "input", style: { padding: "3px 4px", fontSize: "12.5px" } },
           ...[1, 2, 3, 4, 5, 6].map(r => h("option", { value: r, selected: (parseInt(cur.entry_round) || 1) === r ? "" : null },
             r === 1 ? "1回戦から(通常)" : r + "回戦から")));
         erSel.addEventListener("change", () => {
           changed.set(e.id, Object.assign(changed.get(e.id) || {}, { entry_round: parseInt(erSel.value) || 1 }));
           refreshSummary();
         });
         tb.appendChild(h("tr", {},
           h("td", { style: { padding: "2px 8px", whiteSpace: "nowrap" } },
             h("b", {}, e.display_name || e.name),
             h("span", { className: "text-xs text-sub", style: { marginLeft: "5px" } }, e.team || "")),
           h("td", {}, seedIn),
           h("td", {}, erSel)));
       });
   };
   search.addEventListener("input", renderRows);
   renderRows(); refreshSummary();
   let modal;
   const save = async () => {
     if (!changed.size) { toast("変更はありません", "ok"); modal.remove(); if (onDone) onDone(); return; }
     let okN = 0, ngN = 0, lastErr = "";
     for (const [id, ch] of changed) {
       try {
         if (ch.seed != null) { const r = await api.put(`/api/tournaments/${O.tournamentId}/entries/${id}/seed`, { seed: ch.seed }); if (r && r.error) throw new Error(r.error); }
         if (ch.entry_round != null) { const r = await api.put(`/api/tournaments/${O.tournamentId}/entries/${id}/entry-round`, { entry_round: ch.entry_round }); if (r && r.error) throw new Error(r.error); }
         okN++;
       } catch (err) { ngN++; lastErr = err.message || String(err); }
     }
     toast(`シード設定を保存: ${okN}名` + (ngN ? ` / 失敗${ngN}名(${lastErr})` : ""), ngN ? "err" : "ok");
     modal.remove();
     if (onDone) onDone();
   };
   const tbl = h("table", { className: "table", style: { fontSize: "12.5px", width: "100%" } },
     h("thead", {}, h("tr", {}, h("th", {}, "選手"), h("th", {}, "シード番号"), h("th", {}, "登場回戦"))), tb);
   const body = h("div", { style: { minWidth: "min(560px, 92vw)" } },
     h("div", { className: "text-xs text-sub", style: { marginBottom: "6px", lineHeight: 1.7 } },
       "スーパーシード=2回戦以降から登場する特別シード(なごやか亭杯/VICTAS杯)。例:「4回戦から」=下の山を勝ち上がった選手とスーパーシード戦で対戦。シード番号が未入力でも、登場回戦を指定すれば抽選時に番号を自動補完します。"),
     summary,
     bulkRow,
     h("div", { style: { margin: "6px 0" } }, search),
     h("div", { style: { maxHeight: "46vh", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" } }, tbl));
   const foot = h("div", { className: "flex gap-2" },
     h("button", { className: "btn btn-ok", onClick: save }, "保存"),
     h("button", { className: "btn btn-ghost", onClick: () => { modal.remove(); if (onDone) onDone(); } }, "閉じる"));
   modal = openModal("シード / スーパーシード設定（" + event + "）", body, foot);
 },

 // ── 抽選ドロー(個人戦): シード固定＋非シードのランダム抽選(同一所属/地区を分散) ──
 // for_mac.xls のマクロ(KUJI2)の本質を移植。シードは申込管理で指定した番号順に標準位置へ固定し、
 // 残りを抽選。同じ draw_seed で同じ並びを再現できる。結果は既存ブラケットとして凍結→手修正/Excel可。
// ── 抽選ウィザード(個人戦): 事前検査→分散→プレビュー(dry_run)→担当コード→確定/出力/取消 ──
 // 抽選条件を確認する画面。種目を指定し、サーバー側の抽選・記録処理に渡す。
 async openDrawBracket(event) {
 const ev = (O._eventConfig() || []).find(c => c && c.name === event);
 if (ev && ev.type === "team") return toast("団体種目は「リーグ生成」を使ってください", "err");
 const tid = O.tournamentId;
 let sep = "team", lastSeed = null, lastPreview = null;
 let rdy = null, diff = null;
 try { rdy = await api.get(`/api/tournaments/${tid}/bracket/draw-readiness?event=${encodeURIComponent(event)}`); } catch (e) {}
 try { diff = await api.get(`/api/tournaments/${tid}/bracket/draw-diff?event=${encodeURIComponent(event)}`); } catch (e) {}

 const sepDefs = [["team", "同一所属(クラブ)を散らす"], ["region", "地区で散らす"], ["none", "完全ランダム"]];
 const sepBtns = h("div", { className: "flex gap-1", style: { flexWrap: "wrap" } });
 const renderSep = () => { clear(sepBtns); sepDefs.forEach(([v, l]) => sepBtns.appendChild(
   h("button", { className: "btn btn-sm" + (sep === v ? "" : " btn-ghost"), onClick: () => { sep = v; renderSep(); } }, l))); };
 renderSep();
 const seedInput = h("input", { className: "input", type: "number", placeholder: "空欄=ランダム", style: { maxWidth: "130px" } });
 const drawnBy = h("input", { className: "input", placeholder: "操作担当コード(記録用・必須)", style: { maxWidth: "200px" } });
 const previewBox = h("div", { style: { marginTop: "10px" } });

 // ブロック別人数(必須・256枠以上): 紙の組合せ表と同じく、128リーフ=1ブロック(Ａ/Ｂ/Ｃ/Ｄ…)に
 // 何人入れるかを運営が決めてから抽選する。合計=出場者数でないとプレビュー/確定できない。
 const blockBox = h("div", { style: { margin: "8px 0" } });
 const blockInputs = [];
 const blockTotal = (rdy && rdy.confirmed) || 0;
 {
   const size = (rdy && rdy.bracket_size) || 0;
   const isOpenEv = (() => { try {
     return !!(((typeof O._eventConfig === "function" && O._eventConfig()) || []).find(c => c && c.name === event) || {}).open;
   } catch (e) { return false; } })();
   if (isOpenEv && size >= 16) {
     blockBox.appendChild(h("div", { className: "text-xs", style: { padding: "7px 10px",
       background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "7px", color: "#166534" } },
       "SS大会: Ａ〜Ｄの4ブロック固定・選手数は均等に自動割り(" + blockTotal + "名 → " +
       [...Array(4)].map((_, i) => Math.floor(blockTotal / 4) + (i >= 4 - (blockTotal % 4) ? 1 : 0)).join("・") + ")"));
   }
   const nb = (!isOpenEv && size >= 256) ? size / 128 : 0;
   if (nb > 1) {
     const base = Math.floor(blockTotal / nb), rem = blockTotal % nb;   // 端数は末尾ブロックへ(紙の実例準拠)
     const sumLbl = h("span", { style: { fontSize: "12px", fontWeight: 700 } });
     const refreshSum = () => {
       const s = blockInputs.reduce((a, i) => a + (parseInt(i.value) || 0), 0);
       sumLbl.textContent = "合計 " + s + " / " + blockTotal + (s === blockTotal ? " ✓" : "（一致させてください）");
       sumLbl.style.color = s === blockTotal ? "#15803d" : "#c01526";
     };
     const row = h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
       h("span", { style: { fontSize: "12.5px", fontWeight: 700 } }, "① ブロック別人数(必須):"));
     for (let i = 0; i < nb; i++) {
       const inp = h("input", { className: "input", type: "number", min: 1, max: 128,
         value: base + (i >= nb - rem ? 1 : 0), style: { width: "78px" } });
       inp.addEventListener("input", refreshSum);
       blockInputs.push(inp);
       row.appendChild(h("label", { style: { display: "flex", alignItems: "center", gap: "4px", fontSize: "12.5px", fontWeight: 700 } },
         String.fromCharCode(0xFF21 + i), inp));
     }
     row.appendChild(sumLbl);
     refreshSum();
     blockBox.appendChild(row);
   }
 }
 // 検証つきで送信値を作る。不一致なら null(呼び出し側でトースト)
 const blockSizesValue = () => {
   if (!blockInputs.length) return { ok: true, value: null };
   const arr = blockInputs.map(i => parseInt(i.value) || 0);
   const s = arr.reduce((a, b) => a + b, 0);
   if (s !== blockTotal) return { ok: false, sum: s };
   return { ok: true, value: arr };
 };

 const issuesBox = h("div", { style: { margin: "6px 0" } });
 if (diff && diff.has_draw) {
   issuesBox.appendChild(h("div", {
     style: { fontSize: "12px", fontWeight: 600, marginBottom: "4px", color: diff.intact ? "#1a7a45" : "#b45309" } },
     diff.intact
       ? `抽選済み(記録ID ${diff.draw_seed}・実施 ${diff.drawn_by || "未登録"})。原配置のまま。`
       : `抽選済み(記録ID ${diff.draw_seed})。原配置から ${diff.modified}件 手修正されています(${(diff.changes || []).slice(0, 3).map(c => c.original_name + "→" + c.current_name).join("、")}${diff.modified > 3 ? " ほか" : ""})。`));
 }
 if (rdy) {
   (rdy.issues || []).forEach(i => issuesBox.appendChild(h("div", {
     style: { color: i.level === "block" ? "#c01526" : "#b45309", fontSize: "12px", fontWeight: i.level === "block" ? 700 : 500 } },
     (i.level === "block" ? "" : "") + i.msg)));
   if (!(rdy.issues || []).length) issuesBox.appendChild(h("div", { style: { color: "#1a7a45", fontSize: "12px" } },
     `抽選OK: 承認${rdy.confirmed}名 / 枠${rdy.bracket_size} / 1回戦免除${rdy.bye_count}名 / シード${rdy.seeded}`));
 }
 // 既存配置の近接警告(手修正後の再チェック): 抽選済みの現在の並びに対して表示
 if (diff && diff.has_draw) {
   try {
     const px = await api.get(`/api/tournaments/${tid}/bracket/proximity?event=${encodeURIComponent(event)}`);
     if (px && px.count) {
       const det = h("details", { style: { margin: "4px 0" } },
         h("summary", { style: { color: "#b45309", fontSize: "12px", fontWeight: 700, cursor: "pointer" } },
           `現在の配置に近接警告 ${px.count}件(同チーム/同支部が10番以内・釧路支部同士は除く)`));
       (px.warnings || []).forEach(w => det.appendChild(h("div", { style: { color: "#b45309", fontSize: "12px", paddingLeft: "12px" } }, w)));
       issuesBox.appendChild(det);
     }
   } catch (e) {}
 }

 const renderPreview = (r) => {
   clear(previewBox);
   previewBox.appendChild(h("div", { style: { fontWeight: 700, marginBottom: "4px" } },
     `プレビュー: ${r.bracket_size}枠 / シード${r.seeded_count} / 1回戦免除${r.bye_count}名` + (r.r1_same_club ? ` / 1回戦同所属${r.r1_same_club}` : "")));
   (r.warnings || []).forEach(w => previewBox.appendChild(h("div", { style: { color: "#c01526", fontSize: "12px" } }, "" + w)));
   // 近接警告(プラン確認): 同チーム/同支部が番号10以内(釧路支部同士は除外)。引き直しや確定後の入替で調整する。
   if (r.proximity_count) {
     const px = h("details", { style: { margin: "4px 0" } },
       h("summary", { style: { color: "#b45309", fontSize: "12px", fontWeight: 700, cursor: "pointer" } },
         `近接警告 ${r.proximity_count}件: 同チーム/同支部が10番以内(釧路支部同士は除く)`));
     (r.proximity_warnings || []).forEach(w => px.appendChild(h("div", { style: { color: "#b45309", fontSize: "12px", paddingLeft: "12px" } }, w)));
     if (r.proximity_count > (r.proximity_warnings || []).length) px.appendChild(h("div", { style: { color: "#94a3b8", fontSize: "11px", paddingLeft: "12px" } }, "…ほか"));
     previewBox.appendChild(px);
   }
   const nm = (c) => c.bye ? "（BYE）" : (c.name + (c.seed ? ` [${c.seed}]` : "") + (c.team ? ` ・${c.team}` : ""));
   const tb = h("tbody", {});
   r.pairs.forEach(p => tb.appendChild(h("tr", {},
     h("td", { style: { textAlign: "right", color: "#94a3b8", padding: "1px 6px" } }, (p.pos + 1) + "."),
     h("td", { style: { padding: "1px 6px" } }, nm(p.p1)),
     h("td", { style: { color: "#94a3b8" } }, "vs"),
     h("td", { style: { padding: "1px 6px" } }, nm(p.p2)))));
   const tbl = h("table", { style: { fontSize: "12px", width: "100%" } }); tbl.appendChild(tb);
   previewBox.appendChild(h("div", { style: { maxHeight: "38vh", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "4px" } }, tbl));
   previewBox.appendChild(h("div", { className: "text-sub", style: { fontSize: "11px", marginTop: "4px" } }, `記録用ID(draw_seed): ${r.draw_seed} ・ 同じIDで同じ並びを再現`));
 };

 const doPreview = async (fresh) => {
   if (fresh) seedInput.value = "";
   const bs = blockSizesValue();
   if (!bs.ok) return toast(`ブロック人数の合計(${bs.sum})を出場者数(${blockTotal})に一致させてください`, "err");
   const body = { event, separate_by: sep, preview: true };
   if (bs.value) body.block_sizes = bs.value;
   const sd = parseInt(seedInput.value); if (Number.isFinite(sd)) body.draw_seed = sd;
   const r = await api.post(`/api/tournaments/${tid}/bracket/draw`, body);
   if (!r || r.error) return toast((r && r.error) || "プレビュー失敗", "err");
   lastPreview = r; lastSeed = r.draw_seed; seedInput.value = r.draw_seed; renderPreview(r);
 };
 const doConfirm = async () => {
   if (!lastPreview) return toast("先に『抽選してみる』を押してプレビューしてください", "err");
   const by = drawnBy.value.trim();
   if (!/^[A-Za-z0-9_-]{3,32}$/.test(by)) { drawnBy.focus(); return toast("操作担当コードを3〜32文字の英数字・ハイフン・アンダースコアで入力してください", "err"); }
   const bs = blockSizesValue();
   if (!bs.ok) return toast(`ブロック人数の合計(${bs.sum})を出場者数(${blockTotal})に一致させてください`, "err");
   const body = { event, separate_by: sep, draw_seed: lastSeed, drawn_by: by, base_rev: rdy && rdy.bracket_rev };
   if (bs.value) body.block_sizes = bs.value;
   let r = await api.post(`/api/tournaments/${tid}/bracket/draw`, body);
   if (r && r.needs_force) {
     if (!confirm(r.error + "\n\n結果入力済みの試合も消して確定しますか？")) return;
     body.force = true; r = await api.post(`/api/tournaments/${tid}/bracket/draw`, body);
   }
   if (!r || r.error) return toast((r && r.error) || "確定に失敗", "err");
   toast(`抽選確定: ${r.bracket_size}枠。1回戦を配置しました(自動進行なし)。編集後『▶進行開始』で進めます`, "ok");
   document.querySelector(".modal-bg")?.remove();
   O._structCheck(event, tid);   // 生成直後の構造保証(全員配置/SS区画/進出リンク/決勝固定ペア)
   if (O._vbReload) O._vbReload(); if (O.reload) O.reload();
 };
 const doUndo = async () => {
   if (!confirm("直前の抽選を取り消し、抽選前のブラケットに戻します。よろしいですか？")) return;
   let r = await api.post(`/api/tournaments/${tid}/bracket/undo-draw`, { event, base_rev: rdy && rdy.bracket_rev });
   if (r && r.needs_force) {
     // 結果入力済みガード(2026-07-17): 抽選取り消しは種目の全試合を抽選前へ戻すため結果も消える。
     if (!confirm(r.error + "\n\n本当に取り消しますか？(入力済みの結果も消えます)")) return;
     r = await api.post(`/api/tournaments/${tid}/bracket/undo-draw`, { event, force: true, base_rev: rdy && rdy.bracket_rev });
   }
   if (!r || r.error) return toast((r && r.error) || "取り消せません", "err");
   toast("直前の抽選を取り消しました", "ok");
   document.querySelector(".modal-bg")?.remove();
   if (O._vbReload) O._vbReload(); if (O.reload) O.reload();
 };

 const body = h("div", {},
   h("div", { className: "text-sm", style: { marginBottom: "4px" } },
     `「${event}」をシード固定＋ランダム抽選で組みます。シードは申込管理の番号順に標準位置へ固定し、残りを抽選(BYEは上位シードへ)。`),
   issuesBox,
   h("div", { className: "text-xs", style: { fontWeight: 700, margin: "8px 0 2px" } }, "① 非シードの分散方法"),
   sepBtns,
   h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", margin: "6px 0" } },
     h("button", { className: "btn btn-sm", onClick: () => {
       document.querySelector(".modal-bg")?.remove();
       O.openSeedSetup(event, () => O.openDrawBracket(event));
     } }, "シード / スーパーシードを設定…"),
     h("span", { className: "text-xs text-sub" },
       (rdy && rdy.seeded ? `現在: シード${rdy.seeded}名` : "現在: シードなし") + " ・ 4回戦から登場などはここで指定")),
   blockBox,
   h("div", { className: "flex gap-2", style: { alignItems: "center", marginTop: "8px", flexWrap: "wrap" } },
     h("button", { className: "btn btn-sm btn-ok", onClick: () => doPreview(false) }, "② 抽選してみる(確定しない)"),
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => doPreview(true) }, "引き直す"),
     h("span", { className: "text-xs text-sub" }, "種:"), seedInput),
   previewBox,
   h("div", { className: "flex gap-2", style: { alignItems: "center", marginTop: "10px", flexWrap: "wrap" } },
     h("span", { className: "text-xs", style: { fontWeight: 700 } }, "③ 操作担当コード:"), drawnBy));
 const foot = h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
   h("button", { className: "btn btn-ok", onClick: doConfirm }, "④ この並びで確定"),
   h("button", { className: "btn btn-ghost", title: "両山トーナメント表をExcelで出力", onClick: () => A.downloadAuthedFile(`/api/tournaments/${tid}/bracket/export.xlsx?event=${encodeURIComponent(event)}`, KTTAFiles.file("トーナメント表", O.state?.tournament, "xlsx", event)) }, "Excel出力"),
   h("button", { className: "btn", style: { background: "#b45309", color: "#fff" }, onClick: doUndo }, "直前の抽選を取消"));
 openModal("抽選ドロー（" + event + "）", body, foot);
 },

 // ── 進行開始(不戦勝確定): 抽選で配置・編集した1回戦を確定し、不戦勝(vs BYE)を繰り上げて進行を開始 ──
 async advanceByes(event) {
 const ev = (O._eventConfig() || []).find(c => c && c.name === event);
 if (ev && ev.type === "team") return toast("団体種目は対象外です", "err");
 if (!confirm("「" + event + "」の1回戦を確定し、不戦勝(vs BYE)を繰り上げて進行を開始します。\n以後はこの配置で進みます。よろしいですか？")) return;
 const r = await api.post(`/api/tournaments/${O.tournamentId}/bracket/advance-byes`, { event });
 if (!r || r.error) return toast((r && r.error) || "進行開始に失敗", "err");
 toast(r.advanced > 0 ? `進行開始: 不戦勝${r.advanced}件を繰り上げました` : "進行開始しました(不戦勝なし)", "ok");
 if (O._vbReload) O._vbReload(); if (O.reload) O.reload();
 },

 // ── Excelラウンドトリップ取込: 出力した表を手修正→再取込して『位置だけ』正本化(選手/結果は保持) ──
 async importBracketXlsx(event) {
 if (!api.adminKey) return toast("ログインが必要です（右上の「管理設定」からログインしてください）", "err");
 const tid = O.tournamentId;
 const inp = document.createElement("input");
 inp.type = "file"; inp.accept = ".xlsx";
 inp.onchange = async () => {
   const f = inp.files && inp.files[0]; if (!f) return;
   const post = async (qs, extra) => {
     const fd = new FormData(); fd.append("file", f);
     if (extra) Object.keys(extra).forEach(k => fd.append(k, extra[k]));
     const resp = await api.request(`/api/tournaments/${tid}/bracket/import-xlsx${qs || ""}`, { method: "POST", credentials: "same-origin", body: fd });
     return resp.json().catch(() => ({ error: "サーバーからの返事を読み取れませんでした" }));
   };
   const summOf = (r) => (r.results || []).map(x => x.error ? `${x.event}: ${x.error}`
   : x.to_draft ? `${x.event}: ${x.placed}名を下書きに反映(座席表で確認して確定)`
   : `${x.event}: ${x.placed}名配置 / BYE${x.byes}`).join("\n");
   const pv = await post("?dry_run=1");
   if (pv.error) return toast(pv.error, "err");
   if (!pv.ok) return alert("取込できません:\n\n" + summOf(pv));
   if (!confirm("このExcelの組合せでブラケットを更新します(選手データ・結果リンクは保持)。\n\n" + summOf(pv) + "\n\nよろしいですか？")) return;
   // 同時作業ガード: 編集UIで握った版(O._bracketRev[event])を base_rev として送る
   const baseRev = (O._bracketRev && O._bracketRev[event]) || "";
   let r = await post("", { ev: event, base_rev: baseRev });
   if (r.results && r.results.some(x => x.needs_force)) {
     if (!confirm("結果入力済みの試合があります。消して上書きしますか？")) return;
     r = await post("", { force: "1", ev: event, base_rev: baseRev });
   }
   if (r.error || (r.results || []).some(x => x.error)) return toast("取込失敗: " + (r.error || ((r.results || []).find(x => x.error) || {}).error || ""), "err");
   toast("Excelの組合せを反映しました", "ok");
   if (O._vbReload) O._vbReload(); if (O.reload) O.reload();
 };
 inp.click();
 },

 // ── シード自動提案: 選手DB(Elo+過去成績)から客観スコア順に提案→人手で採否・順位を調整して一括set ──
 // 過去の戦績や選手の情報に基づくシード候補を表示し、運営が採用する枠を選べるようにする。
 async openSeedSuggest(event) {
 const ev = (O._eventConfig() || []).find(c => c && c.name === event);
 if (ev && ev.type === "team") return toast("団体種目は対象外です", "err");
 const tid = O.tournamentId;
 let by = "blend", data = null;
 const state = {};   // entrant_id -> seed
 const tableWrap = h("div", { style: { maxHeight: "44vh", overflowY: "auto", marginTop: "8px" } });
 const byBtns = h("div", { className: "flex gap-1" });
 const nSeedInput = h("input", { type: "number", className: "input", style: { width: "64px" }, value: "8", min: 0, max: 64 });
 const setBy = h("input", { className: "input", placeholder: "操作担当コード", style: { maxWidth: "160px" } });
 const applyTopN = () => {
   const n = Math.max(0, parseInt(nSeedInput.value) || 0);
   (data.suggestions || []).forEach(s => { state[s.entrant_id] = (s.suggested_seed >= 1 && s.suggested_seed <= n) ? s.suggested_seed : 0; });
 };
 const render = () => {
   clear(tableWrap);
   if (!data) { tableWrap.appendChild(h("div", { className: "text-sub", style: { padding: "10px" } }, "読込中…")); return; }
   tableWrap.appendChild(h("div", { className: "text-xs", style: { marginBottom: "6px" } },
     `選手DB照合: ${data.matched}/${data.count}名(未照合は提案対象外)。根拠を見て採否・順位を人手で調整してください。`));
   const tbl = h("table", { className: "tbl", style: { fontSize: "12px", width: "100%" } });
   tbl.appendChild(h("thead", {}, h("tr", {}, h("th", {}, "提案"), h("th", {}, "シード"), h("th", {}, "氏名"), h("th", {}, "所属"), h("th", {}, "R"), h("th", {}, "成績"), h("th", {}, "根拠"))));
   const tb = h("tbody", {});
   (data.suggestions || []).forEach((s, i) => tb.appendChild(h("tr", {},
     h("td", { style: { color: "#94a3b8" } }, s.score != null ? (i + 1) : "未集計"),
     h("td", {}, h("input", { type: "number", className: "input-sm", style: { width: "54px" }, value: String(state[s.entrant_id] || 0), min: 0, max: 64,
       onChange: (e) => { state[s.entrant_id] = Math.max(0, parseInt(e.target.value) || 0); } })),
     h("td", { className: "font-bold" }, s.name),
     h("td", {}, s.team || ""),
     h("td", {}, s.rating != null ? String(s.rating) : "未集計"),
     h("td", {}, s.ach_score > 0 ? (s.ach_score + "pt") : "0"),
     h("td", { className: "text-sub" }, s.basis))));
   tbl.appendChild(tb); tableWrap.appendChild(tbl);
 };
 const load = async () => {
   data = await api.get(`/api/tournaments/${tid}/seed-suggestions?event=${encodeURIComponent(event)}&by=${by}`);
   if (!data || data.error) { data = null; return toast((data && data.error) || "取得失敗", "err"); }
   applyTopN(); render();
 };
 const renderBy = () => { clear(byBtns); [["blend", "実力＋成績"], ["elo", "実力のみ"], ["achievements", "成績のみ"]].forEach(([v, l]) =>
   byBtns.appendChild(h("button", { className: "btn btn-sm" + (by === v ? "" : " btn-ghost"), onClick: () => { by = v; renderBy(); load(); } }, l))); };
 renderBy();
 const apply = async () => {
   const assignments = Object.keys(state).map(eid => ({ entrant_id: eid, seed: state[eid],
     reason: ((data.suggestions || []).find(s => s.entrant_id === eid) || {}).basis || "" })).filter(a => a.seed >= 1);
   if (!assignments.length) return toast("シードを1人以上設定してください", "err");
   if (!/^[A-Za-z0-9_-]{3,32}$/.test(setBy.value.trim())) { setBy.focus(); return toast("操作担当コードを3〜32文字の英数字・ハイフン・アンダースコアで入力してください", "err"); }
   const r = await api.post(`/api/tournaments/${tid}/seed-suggestions/apply`, { assignments, by, set_by: setBy.value.trim() });
   if (!r || r.error) return toast((r && r.error) || "適用失敗", "err");
   toast(`シードを${r.applied}件設定しました`, "ok");
   document.querySelector(".modal-bg")?.remove();
   if (O.reload) O.reload();
 };
 const body = h("div", {},
   h("div", { className: "text-sm" }, `「${event}」のシードを選手名簿（実力レーティング＋過去成績）から提案します。自動確定はしません(人手で採否・順位を決定)。`),
   h("div", { className: "flex gap-2", style: { alignItems: "center", marginTop: "6px", flexWrap: "wrap" } },
     h("span", { className: "text-xs" }, "根拠:"), byBtns,
     h("span", { className: "text-xs" }, "シード数:"), nSeedInput,
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => { applyTopN(); render(); } }, "上位に反映")),
   tableWrap,
   h("div", { className: "flex gap-2", style: { alignItems: "center", marginTop: "8px" } },
     h("span", { className: "text-xs", style: { fontWeight: 700 } }, "操作担当コード:"), setBy));
 openModal("シード自動提案（" + event + "）", body, h("button", { className: "btn btn-ok", onClick: apply }, "この内容でシードを設定"));
 load();
 },

 // ── 釧路リーグ: 部別(division)振り分け(前回順位→昇降格提案→手動調整→生成) ──
 async openKushiroLeagueAssign(event) {
 if (/(?:くしろ|釧路)リーグ/.test(O.state?.tournament?.name) || O._eventConfig()?.some(e=>e.kushiro)) {
   return window.openKushiro(O.tournamentId);
 }
 const ev = (O._eventConfig() || []).find(c => c && c.name === event);
 if (!ev || ev.type !== "team") return toast("団体種目を選んでから押してください", "err");
 let prevs = [];
 try { prevs = await api.get(`/api/tournaments/${O.tournamentId}/league/previous-candidates`) || []; } catch (e) {}
 let suggestion = null;            // promotion-suggest の応答
 const state = {};                 // entrant_id -> 部番号(文字列)
 const tableWrap = h("div", { style: { maxHeight: "46vh", overflowY: "auto", marginTop: "8px" } });

 const prevSel = h("select", { className: "input", style: { maxWidth: "260px" } },
   h("option", { value: "" }, "— 前回大会を選択 —"),
   ...prevs.map(p => h("option", { value: p.id }, `${p.date || ""} ${p.name}`)));
 const prevEvtInput = h("input", { className: "input", style: { maxWidth: "180px" }, placeholder: "前回の団体種目名(空=今回と同じ)" });

 const renderTable = () => {
   clear(tableWrap);
   if (!suggestion) { tableWrap.appendChild(h("div", { className: "text-sub", style: { padding: "12px" } }, "前回大会を選んで「提案を取得」を押してください。")); return; }
   const counts = {};
   Object.values(state).forEach(d => { if (d) counts[d] = (counts[d] || 0) + 1; });
   tableWrap.appendChild(h("div", { className: "text-xs", style: { margin: "4px 0 8px", fontWeight: 700 } },
     "部ごとのチーム数(基本5・たまに6): " +
     (Object.keys(counts).length ? Object.keys(counts).sort((a, b) => (parseInt(a) || 99) - (parseInt(b) || 99))
       .map(d => `${d}部:${counts[d]}` + (counts[d] < 2 || counts[d] > 6 ? "※" : "")).join(" / ") : "(未設定)")));
   const rows = suggestion.suggestions.slice().sort((a, b) =>
     ((parseInt(state[a.entrant_id]) || 99) - (parseInt(state[b.entrant_id]) || 99)) ||
     String(a.team_name).localeCompare(b.team_name, "ja"));
   const tbl = h("table", { className: "tbl" });
   tbl.appendChild(h("thead", {}, h("tr", {}, h("th", {}, "チーム"), h("th", {}, "前回部"), h("th", {}, "前回順位"), h("th", {}, "動き"), h("th", {}, "今回の部"))));
   const tb = h("tbody", {});
   rows.forEach(s => {
     const moveLabel = s.status === "new" ? "新規" : ({ promote: "↑昇格", relegate: "↓降格", stay: "→残留" }[s.move] || "");
     const moveColor = s.status === "new" ? "#6b7280" : ({ promote: "#1a7a45", relegate: "#c01526", stay: "#334155" }[s.move] || "#334155");
     tb.appendChild(h("tr", {},
       h("td", { className: "font-bold" }, s.team_name),
       h("td", {}, s.prev_division ? s.prev_division + "部" : "未定"),
       h("td", {}, s.prev_rank ? s.prev_rank + "位" : "未定"),
       h("td", { style: { color: moveColor, fontWeight: 700 } }, moveLabel),
       h("td", {}, h("input", {
         type: "number", className: "input-sm", style: { width: "66px" }, min: 1, max: 99,
         value: state[s.entrant_id] || "",
         onChange: (e) => { const v = parseInt(e.target.value); state[s.entrant_id] = (v >= 1) ? String(v) : ""; renderTable(); }
       }))));
   });
   tbl.appendChild(tb); tableWrap.appendChild(tbl);
 };

 const fetchSuggest = async () => {
   if (!prevSel.value) return toast("前回大会を選択してください", "err");
   const pe = prevEvtInput.value.trim();
   const url = `/api/tournaments/${O.tournamentId}/league/promotion-suggest?event=${encodeURIComponent(event)}&prev=${encodeURIComponent(prevSel.value)}` + (pe ? `&prev_event=${encodeURIComponent(pe)}` : "");
   const r = await api.get(url);
   if (!r || r.error) return toast((r && r.error) || "提案取得に失敗", "err");
   suggestion = r;
   r.suggestions.forEach(s => { state[s.entrant_id] = s.suggested_division || ""; });
   renderTable();
   toast(`提案取得: 復帰${r.returning_count}・新規${r.new_count}` + (r.missing_count ? `・前回参加で今回未エントリ${r.missing_count}` : ""), "ok");
 };

 const generate = async () => {
   if (!suggestion) return toast("先に提案を取得してください", "err");
   const assignments = {}; const missing = [];
   suggestion.suggestions.forEach(s => { const d = (state[s.entrant_id] || "").trim(); if (!d) missing.push(s.team_name); else assignments[s.entrant_id] = d; });
   if (missing.length) return toast("部が未設定: " + missing.slice(0, 5).join("、") + (missing.length > 5 ? " ほか" : ""), "err");
   if (!confirm("この割当で釧路リーグ(各部 総当たり)を生成します。既存のこの種目のリーグ対戦は作り直されます。よろしいですか？")) return;
   let r = await api.post(`/api/tournaments/${O.tournamentId}/league/generate`, { event, assignments, regenerate: true });
   if (r && r.needs_force) {
     if (!confirm(r.error + "\n\n結果入力済みの試合も消して作り直しますか？")) return;
     r = await api.post(`/api/tournaments/${O.tournamentId}/league/generate`, { event, assignments, regenerate: true, force: true });
   }
   if (r.error) return toast(r.error, "err");
   toast(`釧路リーグ生成: ${r.blocks}部・${r.total_matches}対戦`, "ok");
   document.querySelector(".modal-bg")?.remove();
   if (O._vbReload) O._vbReload();
   if (O.reload) O.reload();
 };

 const body = h("div", {},
   h("div", { className: "text-sm", style: { marginBottom: "8px" } },
     "前回大会の各部順位から今回の部を提案します(1-2位↑昇格 / 3位→残留 / 4位以下↓降格)。新規チームは部を手入力。退会・定員(5〜6)は手で調整してください。"),
   h("div", { className: "flex gap-2", style: { flexWrap: "wrap", alignItems: "center" } },
     prevSel, prevEvtInput, h("button", { className: "btn btn-sm", onClick: fetchSuggest }, "提案を取得")),
   tableWrap);
 renderTable();
 openModal("釧路リーグ 部別振り分け", body, h("button", { className: "btn btn-ok", onClick: generate }, "この割当でリーグ生成"));
 },

 // ── 団体戦(tie)の結果入力 ──
 // 各個別試合の勝者(home/away)を入力 → チームスコアを集計。フォーマット未設定なら直接スコア入力。
 // winner_slot + winner_sets/loser_sets(=勝った試合数) + tie_results(内訳) を通常 /finish に送る。
 // 団体戦専用の結果入力。個別試合の勝敗とチーム全体の結果を一緒に扱う。
 openTeamResultInput(m, ev, opts) {
 opts = opts || {};
 const isCorrect = !!opts.correct;          // 完了済みの訂正(=/correct へ送る・既存値を復元)
 const home = m.player1_name || "ホーム", away = m.player2_name || "アウェイ";
 const fmt = TT.parseTieFormat(ev && ev.tie_format);
 const isLeague = !!(m.league_block);   // リーグ戦はセット率/得点率のためゲーム得点入力を推奨
 const existing = Array.isArray(m.tie_results) ? m.tie_results : [];   // 訂正時の既存内訳を復元
 const slotState = fmt.slots.map((s) => {
   const ex = existing.find(e => e && e.slot === s.key) || {};
   const gamesStr = Array.isArray(ex.games) ? ex.games.map(g => g[0] + "-" + g[1]).join(" ") : "";
   return { slot: s.key, type: s.type, label: s.label, winner: ex.winner || "", gamesStr, wo: !!ex.walkover,
     homePlayers: Array.isArray(ex.home_players) ? ex.home_players.slice() : [],
     awayPlayers: Array.isArray(ex.away_players) ? ex.away_players.slice() : [] };
 });
 let mode = fmt.slots.length ? "slots" : "score";   // slots: 試合ごと / score: チームスコア直接
 // オーダー(出場選手)の記録は任意。既存データに選手名があれば開いた状態で復元(訂正時)。
 let showOrder = slotState.some(st => st.homePlayers.length || st.awayPlayers.length);
 // 選手候補は団体名簿(entrant_id 優先、無ければ正規化チーム名)。名簿外も自由入力可。
 const homeRoster = (O.teamRosterByEid || {})[m.player1_entrant_id] || (O.teamRosterMap || {})[O._normTeam(m.player1_name)] || [];
 const awayRoster = (O.teamRosterByEid || {})[m.player2_entrant_id] || (O.teamRosterMap || {})[O._normTeam(m.player2_name)] || [];
 // 連続マッチ禁止のライブ判定(入力中の選手割当のみで判定。勝敗は無関係)
 const orderEntries = () => slotState.map(st => ({ slot: st.slot,
   home_players: (st.homePlayers || []).map(x => String(x || "").trim()).filter(Boolean),
   away_players: (st.awayPlayers || []).map(x => String(x || "").trim()).filter(Boolean) }));
 let hScore = 0, aScore = 0;
 const container = h("div", {});
 // "11-9 11-7 9-11" → [[11,9],[11,7],[9,11]] (区切りは空白/カンマ/読点)
 const parseGames = (str) => String(str || "").split(/[\s,、，]+/).filter(Boolean)
   .map(tok => { const mm = /^(\d{1,2})\s*[-－:]\s*(\d{1,2})$/.exec(tok); return mm ? [parseInt(mm[1]), parseInt(mm[2])] : null; }).filter(Boolean);
 // games があればそれを正に、無ければ手動 winner を使って各 slot を集計用に整形
 const slotsForSummary = () => slotState.map(st => {
   // 不戦勝(人数不足等): 勝者側を 3-0(セット)で記録。ゲーム得点は無し→得点率は実戦のみで算出。
   if (st.wo && st.winner) return { slot: st.slot, type: st.type, winner: st.winner, walkover: true,
     home_sets: st.winner === "home" ? 3 : 0, away_sets: st.winner === "home" ? 0 : 3 };
   const games = parseGames(st.gamesStr);
   return { slot: st.slot, type: st.type, winner: games.length ? "" : st.winner, games };
 });

 const render = () => {
 clear(container);
 if (fmt.slots.length) {
 container.appendChild(h("div", { className: "flex gap-1 mb-2", style: { flexWrap: "wrap" } },
 h("button", { className: "btn btn-sm" + (mode === "slots" ? "" : " btn-ghost"),
 onClick: () => { mode = "slots"; render(); } }, "試合ごとに入力"),
 h("button", { className: "btn btn-sm" + (mode === "score" ? "" : " btn-ghost"),
 onClick: () => { mode = "score"; render(); } }, "チームスコア直接")));
 }
 container.appendChild(h("div", { className: "mb-2 cb-input-info" },
   h("span", { className: "round-badge" }, [m.event, m.round].filter(Boolean).join(" ")),
   m.table_no ? h("strong", {}, "コート" + m.table_no + (m.extra_tables ? " + " + m.extra_tables : "")) : null,
   TT.courtBoard.elapsed(m) || TT.courtBoard.duration(m),
   !isCorrect && m.table_no ? h("button", { type: "button", className: "btn btn-sm btn-ghost",
     onClick: () => { container.closest(".modal-bg")?.remove(); O.openMatchActions(m); } }, "コートの操作") : null));
 container.appendChild(h("div", { className: "flex", style: { justifyContent: "space-between", alignItems: "center", fontWeight: 800, fontSize: "16px", marginBottom: "8px" } },
 h("span", {}, home), h("span", { className: "text-sub", style: { fontSize: "12px" } }, "団体戦"), h("span", {}, away)));

 if (mode === "slots") {
 const summary = TT.summarizeTie(slotsForSummary());
 const sc = { home: summary.home_wins, away: summary.away_wins };
 const decided = sc.home >= fmt.threshold || sc.away >= fmt.threshold;
 container.appendChild(h("div", { style: { textAlign: "center", margin: "2px 0 10px" } },
 h("span", { style: { fontSize: "26px", fontWeight: 800 } }, `${sc.home} - ${sc.away}`),
 h("span", { className: "text-xs text-sub", style: { marginLeft: "8px" } },
 `${fmt.threshold}勝で確定` + (decided ? "" : ""))));
 // オーダー(出場選手)の記録 — 任意。コートで決まったオーダーを入力する(事前確定・公開はしない)。
 const orderViolations = showOrder ? TTTieOrder.validateTieOrder(ev && ev.tie_format, orderEntries()) : [];
 container.appendChild(h("div", { style: { margin: "0 0 8px" } },
 h("button", { className: "btn btn-sm" + (showOrder ? "" : " btn-ghost"),
 onClick: () => { showOrder = !showOrder; render(); } },
 (showOrder ? "▾" : "▸") + " オーダー(出場選手)を記録（任意）"),
 showOrder && orderViolations.length
 ? h("div", { style: { marginTop: "6px", padding: "6px 8px", borderRadius: "6px",
   background: "#fef2f2", color: "#b91c1c", fontSize: "12px", fontWeight: 700 } },
   ...orderViolations.map(v => h("div", {}, "" + TTTieOrder.describeViolation(v))))
 : null));
 if (showOrder) {
 container.appendChild(h("datalist", { id: "tieRosterHome" }, ...homeRoster.map(n => h("option", { value: n }))));
 container.appendChild(h("datalist", { id: "tieRosterAway" }, ...awayRoster.map(n => h("option", { value: n }))));
 }
 slotState.forEach((st, i) => {
 const ss = summary.slots[i] || {};                 // 集計後(ゲーム得点/不戦勝から導出されたセット/勝者)
 const gderived = !st.wo && parseGames(st.gamesStr).length > 0;
 const lockWin = gderived;                           // ゲーム得点入力時は勝者ボタンを固定
 const effWin = gderived ? ss.winner : st.winner;
 const toggleWin = (side) => { if (lockWin) return; st.winner = st.winner === side ? "" : side; render(); };
 container.appendChild(h("div", { style: { padding: "6px 0", borderBottom: "1px solid var(--line,#eee)" } },
 h("div", { className: "flex gap-1", style: { alignItems: "center", flexWrap: "wrap" } },
 h("span", { style: { width: "44px", fontWeight: 700, fontSize: "13px" } }, st.label),
 h("button", { className: "btn btn-sm" + (effWin === "home" ? " btn-ok" : " btn-ghost"), style: { flex: "1", minWidth: "60px" },
 onClick: () => toggleWin("home") }, home),
 h("button", { className: "btn btn-sm" + (effWin === "away" ? " btn-ok" : " btn-ghost"), style: { flex: "1", minWidth: "60px" },
 onClick: () => toggleWin("away") }, away),
 h("button", { className: "btn btn-sm" + (st.wo ? " btn-warn" : " btn-ghost"), style: { minWidth: "78px" },
 title: "この個別試合を不戦勝(3-0)にする。先に勝つ側を選んでから押してください。",
 onClick: () => { st.wo = !st.wo; if (st.wo) { st.gamesStr = ""; if (!st.winner) toast("先に勝つチームを選んでください", "warn"); } render(); } }, st.wo ? "不戦勝" : "不戦勝3-0")),
 st.wo
 ? h("div", { className: "text-xs", style: { marginTop: "4px", fontWeight: 700, color: "#92400e" } },
   "不戦勝 3-0" + (st.winner ? "（" + (st.winner === "home" ? home : away) + " の勝ち）" : "（勝つチーム未選択）"))
 : h("div", { className: "flex gap-1", style: { alignItems: "center", marginTop: "4px" } },
   h("input", { className: "input", type: "text", placeholder: "ゲーム得点 例 11-9 11-7 9-11", value: st.gamesStr,
   style: { flex: "1", padding: "5px 7px", fontSize: "12px" },
   onInput: (e) => { st.gamesStr = e.target.value; }, onChange: () => render() }),
   gderived ? h("span", { className: "text-xs", style: { fontWeight: 700, minWidth: "56px", textAlign: "right" } },
   `${ss.home_sets}-${ss.away_sets}` + (ss.winner ? (ss.winner === "home" ? " ◀" : " ▶") : "")) : null),
 // オーダー入力: S/G=各1名, D=各2名。違反に関与する選手は赤枠でハイライト。
 showOrder ? h("div", { className: "flex gap-1", style: { alignItems: "center", marginTop: "4px" } },
   ...(() => {
     const cnt = st.type === "D" ? 2 : 1;
     const inMatchNo = TTTieOrder.slotKeysFor(ev && ev.tie_format).indexOf(st.slot) + 1;
     const bad = (side, name) => orderViolations.some(v => v.side === side &&
       TTTieOrder.normName(v.player) === TTTieOrder.normName(name) &&
       (v.type === "same_pair" ? v.match === inMatchNo : v.matches.indexOf(inMatchNo) >= 0));
     const mk = (side, idx) => {
       const arr2 = side === "home" ? st.homePlayers : st.awayPlayers;
       const val = arr2[idx] || "";
       return h("input", { className: "input", type: "text", value: val,
         placeholder: side === "home" ? home : away, list: side === "home" ? "tieRosterHome" : "tieRosterAway",
         style: Object.assign({ flex: "1", minWidth: "0", padding: "4px 6px", fontSize: "12px" },
           val && bad(side, val) ? { borderColor: "#dc2626", background: "#fef2f2" } : {}),
         onInput: (e) => { arr2[idx] = e.target.value; }, onChange: () => render() });
     };
     const els = [h("span", { className: "text-xs text-sub", style: { width: "44px" } }, "出場")];
     for (let k = 0; k < cnt; k++) els.push(mk("home", k));
     els.push(h("span", { className: "text-xs text-sub" }, "vs"));
     for (let k = 0; k < cnt; k++) els.push(mk("away", k));
     return els;
   })()) : null));
 });
 container.appendChild(h("div", { className: "score-hint" },
 isLeague
 ? "各試合のゲーム得点(例「11-9 11-7 9-11」)を入力 → セット率・得点率を自動算出。得点未入力なら勝者ボタンのみでも可(セット率/得点率は対象外)。"
 : "各試合の勝ったチームを選択。ゲーム得点を入れるとセット数・得点も記録されます。過半数で団体勝利。"));
 } else {
 const sideEl = (idSuf, name, val, sideNo) => h("div", { className: "score-side", id: "tside" + sideNo },
 h("div", { className: "score-name" }, name),
 h("input", { type: "number", className: "score-num", id: "t" + idSuf, min: 0, max: 99,
 inputmode: "numeric", value: String(val),
 onInput: (e) => {
 if (idSuf === "Home") hScore = parseInt(e.target.value) || 0; else aScore = parseInt(e.target.value) || 0;
 const w = hScore > aScore ? 1 : (aScore > hScore ? 2 : 0);
 document.getElementById("tside1")?.classList.toggle("is-winner", w === 1);
 document.getElementById("tside2")?.classList.toggle("is-winner", w === 2);
 } }));
 container.appendChild(h("div", { className: "score-entry" },
 sideEl("Home", home, hScore, 1), h("div", { className: "score-vs" }, "vs"), sideEl("Away", away, aScore, 2)));
 container.appendChild(h("div", { className: "score-hint" }, "各チームの勝った試合数を直接入力してください。多い方が勝ちチームです。"));
 }
 };
 render();

 const submit = async () => {
 let winnerSlot, ws, ls, tie_results;
 if (mode === "slots") {
 const summary = TT.summarizeTie(slotsForSummary());
 // 勝者/得点が入った slot に加え、オーダー(出場選手)だけ記録した slot も保存する
 // (オーダー交換済みだが未消化の試合=消化試合の記録を落とさない)。
 const orders = orderEntries();
 tie_results = summary.slots.map((s, i) => {
   const o = { slot: s.slot, type: s.type, winner: s.winner, home_sets: s.home_sets, away_sets: s.away_sets, score: s.home_sets + "-" + s.away_sets };
   if (Array.isArray(s.games) && s.games.length) o.games = s.games;
   if (s.walkover) o.walkover = true;
   if (showOrder && orders[i]) {   // 選手割当は空配列ならキー自体を付けない(紙運用データを汚さない)
     if (orders[i].home_players.length) o.home_players = orders[i].home_players;
     if (orders[i].away_players.length) o.away_players = orders[i].away_players;
   }
   return o;
 }).filter(s => s.winner || (Array.isArray(s.games) && s.games.length) || s.home_players || s.away_players);
 if (summary.home_wins === summary.away_wins) return toast("勝敗が決していません(各試合の勝者かゲーム得点を入力)", "err");
 winnerSlot = summary.home_wins > summary.away_wins ? 1 : 2;
 ws = Math.max(summary.home_wins, summary.away_wins); ls = Math.min(summary.home_wins, summary.away_wins);
 } else {
 hScore = parseInt(document.getElementById("tHome")?.value) || 0;
 aScore = parseInt(document.getElementById("tAway")?.value) || 0;
 if (hScore === aScore) return toast("チームスコアが同じです。勝ちチームを決めてください", "err");
 winnerSlot = hScore > aScore ? 1 : 2; ws = Math.max(hScore, aScore); ls = Math.min(hScore, aScore); tie_results = [];
 }
 const body = { winner_slot: winnerSlot, sets: [], winner_sets: ws, loser_sets: ls, tie_results };
 let r = await api.opSend("POST", `/api/matches/${m.id}/${isCorrect ? "correct" : "finish"}`, body, { tag: m.id, token:m.op_token, tid:m.tournament_id });
 if (r.queued) { document.querySelector(".modal-bg")?.remove();
 return toast("オフライン: 結果を保存しました(接続復帰後に自動送信)", "warn"); }
 // 連続マッチ禁止違反 → 確認のうえ force で再送(オーダーはコート上の事実なので記録自体は許す)
 if (r.error && r.needs_force) {
 if (!confirm("オーダーが連続マッチ禁止に違反しています:\n" + r.error + "\n\nこのまま強制保存しますか？")) return;
 r = await api.opSend("POST", `/api/matches/${m.id}/${isCorrect ? "correct" : "finish"}`,
   Object.assign({ force: true }, body), { tag: m.id, token:m.op_token, tid:m.tournament_id });
 if (r.queued) { document.querySelector(".modal-bg")?.remove();
 return toast("オフライン: 結果を保存しました(接続復帰後に自動送信)", "warn"); }
 }
 if (r.error) return toast(r.error + (r.next_match_label ? "\n次の試合: " + r.next_match_label : ""), "err");
 toast(`団体戦の結果を${isCorrect ? "修正" : "記録"}: ${r.winner_name} ${r.winner_sets}-${r.loser_sets}`, "ok");
 document.querySelector(".modal-bg")?.remove();
 O.reload();
 };
 const foot = h("div", { className: "flex gap-2", style: { width: "100%", justifyContent: "flex-end" } },
 h("button", { className: "btn btn-ok", onClick: submit }, isCorrect ? "団体戦の結果を修正" : "団体戦の結果を確定"));
 openModal(isCorrect ? "団体戦 結果修正" : "団体戦 結果入力", container, foot).classList.add("od-result");
 },

 // ── 結果入力 ──
 // モード: simple (セット数のみ・基本) / detail (各セット点数・任意)
 // 基本5セット制 (3-x で勝利)、3セット制も切替可能
 // 個人戦の勝者とゲーム数を入力する入口。団体戦には対戦内訳を入力する画面を使う。
 openResultInput(m) {
 // 団体戦(tie)は専用の結果入力へ分岐 (個別試合の勝者集計→チームスコア)。
 const teamEv = O._teamEventCfg(m);
 if (teamEv) return O.openTeamResultInput(m, teamEv);
 let bestOfGames = 5;   // 5セット or 3セット (表示の目安)
 let mode = "simple";   // winner (勝者のみ) | simple (セット数直接入力) | detail (各セット点数)
 // 入力方式を往復しても、同じ試合のダイアログ内だけ下書きを保持する。
 const points = new Map();
 let p1Sets = 0, p2Sets = 0;
 let winnerOnlySlot = 0; // 勝者のみモードで選ばれた勝者 (1|2)

 const renderBody = () => {
 const winsToTake = Math.ceil(bestOfGames / 2);
 // 勝者を数字から自動判定 (多い方が勝者)
 const winnerSlot = p1Sets > p2Sets ? 1 : (p2Sets > p1Sets ? 2 : 0);

 const option = (label,active,change) => h("button",{
   type:"button",className:"btn btn-sm"+(active?"":" btn-ghost"),"aria-pressed":String(active),
   onClick:()=>{ if (!active) { change(); refresh(); } }
 },label);
 const header = h("div", {className:"od-input-modes"},
   mode === "winner" ? null : h("div", {role:"group","aria-label":"試合形式"},
     [5,3].map(n=>option(n+"ゲーム制",bestOfGames===n,()=>{bestOfGames=n;}))),
   h("div", {role:"group","aria-label":"入力方式"},
     option("勝者のみ",mode==="winner",()=>{mode="winner";}),
     option("ゲーム数",mode==="simple",()=>{mode="simple";}),
     option("各ゲームの得点",mode==="detail",()=>{mode="detail";})));

 // 対戦見出し
 const matchInfo = h("div", { className: "mb-2 cb-input-info" },
 h("div", { className: "round-badge", style: { display: "inline-block" } },
 `${m.event} ${m.round}`),
 m.table_no ? h("strong", {}, `コート${m.table_no}`) : null,
 TT.courtBoard.elapsed(m),
 m.table_no ? h("button", { type: "button", className: "btn btn-sm btn-ghost",
   onClick: () => { bodyContainer.closest(".modal-bg")?.remove(); O.openMatchActions(m); } }, "コートの操作") : null,
 // 審判のセット速報を参考表示(自動セットはしない=誤確定防止。最終値は本部が入力/承認)
 (m.live && (m.live.s1 || m.live.s2)) ? h("span", { style: { marginLeft: "10px", fontSize: "13px",
   fontWeight: 800, color: "#c01526", background: "#fdf0f1", borderRadius: "6px", padding: "1px 8px" } },
   "速報 " + m.live.s1 + "-" + m.live.s2 + "（参考）") : null,
 );

 let inputs;
 if (mode === "winner") {
 // 勝者のみ (セット数不要・どちらが勝ったかだけ)。ベスト8までなど早いラウンド向け。
 const mkWO = (slot, name, team) => h("button", {
   type: "button", "aria-pressed": String(winnerOnlySlot === slot),
   className: "wo-btn" + (winnerOnlySlot === slot ? " sel" : ""), id: "wo" + slot,
   onClick: () => {
     winnerOnlySlot = slot;
     for (const n of [1, 2]) document.getElementById("wo" + n)?.setAttribute("aria-pressed", String(slot === n));
     document.getElementById("wo1")?.classList.toggle("sel", slot === 1);
     document.getElementById("wo2")?.classList.toggle("sel", slot === 2);
   } },
   h("div", { className: "wo-name" }, name || ("選手" + slot)),
   team ? h("div", { className: "wo-team" }, team) : null,
   h("div", { className: "wo-mark" }, "勝ち"));
 inputs = h("div", {},
   h("div", { className: "wo-pick" },
     mkWO(1, m.player1_name, m.player1_team),
     h("div", { className: "wo-vs" }, "VS"),
     mkWO(2, m.player2_name, m.player2_team)),
   h("div", { className: "score-hint" },
     "ゲーム数が不要な場合に。勝った選手を選んで「結果を確定」してください。"));
 } else if (mode === "simple") {
 // タップと直接入力を同じ入力欄に集約し、左右の得点と勝者表示を同期する。
 const side = (slot, label, value) => {
   const keys = h("div",{className:"od-games",role:"group","aria-label":label+"のゲーム数"});
   const field = h("input",{type:"number",className:"score-num",id:"p"+slot+"Num",
     "aria-label":label+"の獲得ゲーム数", min:0,max:5,value:Number.isFinite(value)?String(value):"",inputmode:"numeric",
     onFocus:e=>e.target.select(),
     onInput:()=>{
       if (slot===1) p1Sets=field.valueAsNumber; else p2Sets=field.valueAsNumber;
       for (const key of keys.children) key.setAttribute("aria-pressed",String(field.value===key.textContent));
       inputs.querySelector("#side1").classList.toggle("is-winner",p1Sets>p2Sets);
       inputs.querySelector("#side2").classList.toggle("is-winner",p2Sets>p1Sets);
     }});
   for (let n=0;n<=winsToTake;n++) keys.append(h("button",{type:"button","aria-pressed":String(value===n),
     onClick:()=>{field.value=String(n); field.dispatchEvent(new Event("input"));}},String(n)));
   return h("div",{className:"score-side"+(winnerSlot===slot?" is-winner":""),id:"side"+slot},
     h("div",{className:"score-name"},label),field,keys);
 };
 inputs = h("div", {},
   h("div",{className:"score-entry"},side(1,m.player1_name||"選手1",p1Sets),
     h("div",{className:"score-vs"},"対"),side(2,m.player2_name||"選手2",p2Sets)),
   h("div",{className:"score-hint"},winsToTake+"本先取。左右のゲーム数を選ぶか、数字を直接入力してください。"));
 } else {
 // 各セット点数入力 (任意) — 0〜11 のドロップダウンで選択 (#249)
 const setInputs = h("div", { className: "result-input-grid" });
 const ptSel = (game,side) => {
 const id = "rs"+game+"P"+side;
 const s = h("select", { id, className: "score-num",
   "aria-label":"第"+game+"ゲーム "+(side===1?"左":"右")+"の得点",
   onChange:()=>points.set(id,s.value) });
 s.appendChild(h("option", { value: "" }, "-"));
 for (let v = 0; v <= 11; v++) s.appendChild(h("option", { value: String(v) }, String(v)));
 s.value=points.get(id) || "";
 return s;
 };
 for (let i = 1; i <= bestOfGames; i++) {
 setInputs.appendChild(h("span", { className: "text-xs text-sub" }, `S${i}`));
 setInputs.appendChild(ptSel(i,1));
 setInputs.appendChild(h("span", { className: "text-center" }, "-"));
 setInputs.appendChild(ptSel(i,2));
 }
 inputs = h("div", { className: "field" },
 h("div", { className: "flex gap-2 mb-2", style: { fontSize: "13px", fontWeight: 700,
   justifyContent: "space-between" } },
   h("span", {}, m.player1_name), h("span", {}, "各ゲームの得点"), h("span", {}, m.player2_name)),
 setInputs,
 h("div", { className: "text-xs text-sub mt-1" },
 `入力したゲームの得点から勝敗を集計します。`),
 );
 }

 return h("div", {}, header, matchInfo, TT.matchPaper?.button(m), O._playerDbLinks(m), inputs);
 };

 let bodyContainer = h("div", {});
 const refresh = () => {
   const active = bodyContainer.contains(document.activeElement) ? document.activeElement.textContent : "";
   bodyContainer.replaceChildren(renderBody());
   if (active) Array.from(bodyContainer.querySelectorAll("button[aria-pressed]")).find(b=>b.textContent===active)?.focus({preventScroll:true});
 };
 refresh();

 const submitNormal = async () => {
 let sets = [];
 let wsCount, lsCount, winnerSlot;
 if (mode === "winner") {
 // 勝者のみ (セット数 0-0 で記録)
 if (!winnerOnlySlot) return toast("勝った選手を選んでください", "err");
 winnerSlot = winnerOnlySlot; wsCount = 0; lsCount = 0; sets = [];
 } else if (mode === "detail") {
 for (let i = 1; i <= bestOfGames; i++) {
 const v1 = document.getElementById(`rs${i}P1`)?.value;
 const v2 = document.getElementById(`rs${i}P2`)?.value;
 if (v1 !== "" && v2 !== "" && v1 != null && v2 != null) {
 sets.push([parseInt(v1), parseInt(v2)]);
 }
 }
 const w1 = sets.filter(s => s[0] > s[1]).length;
 const w2 = sets.filter(s => s[1] > s[0]).length;
 if (w1 === w2) return toast("勝敗が決していません (ゲーム数を確認)", "err");
 winnerSlot = w1 > w2 ? 1 : 2;
 wsCount = Math.max(w1, w2);
 lsCount = Math.min(w1, w2);
 } else {
 // 空欄を0として誤登録しない。
 if ([...bodyContainer.querySelectorAll(".score-num")].some(input=>!input.value || !input.validity.valid))
   return toast("左右のゲーム数を整数で入力してください","err");
 if (p1Sets === p2Sets) return toast("ゲーム数が同じです。勝者を決めてください", "err");
 winnerSlot = p1Sets > p2Sets ? 1 : 2;
 wsCount = Math.max(p1Sets, p2Sets);
 lsCount = Math.min(p1Sets, p2Sets);
 sets = [];
 }
 const r = await api.opSend("POST", `/api/matches/${m.id}/finish`, {
 winner_slot: winnerSlot, sets,
 winner_sets: wsCount, loser_sets: lsCount,
 }, { tag: m.id, token:m.op_token, tid:m.tournament_id });
 if (r.queued) { document.querySelector(".modal-bg")?.remove();
   return toast("オフライン: 結果を保存しました。接続復帰後に自動送信します（未送信" + api.pendingCount() + "件）", "warn"); }
 if (r.error) return toast(r.error, "err");
 const _sc = (r.winner_sets || 0) === 0 && (r.loser_sets || 0) === 0
   ? "の勝ち" : `${r.winner_sets}-${r.loser_sets}`;
 toast(`結果を記録: ${r.winner_name} ${_sc}`, "ok");
 document.querySelector(".modal-bg")?.remove();
 O.reload();
 };
 // 不戦勝(W.O.): 勝者を進めるが戦績・参加記録には算入しない
 const submitWalkover = async (winnerSlot) => {
 const wn = winnerSlot === 1 ? m.player1_name : m.player2_name;
 if (!confirm(`「${wn}」の不戦勝として記録します。\n(この試合は選手の戦績・参加記録に算入されません)`)) return;
 const r = await api.opSend("POST", `/api/matches/${m.id}/finish`, {
 winner_slot: winnerSlot, sets: [], winner_sets: 0, loser_sets: 0, walkover: true }, { tag: m.id, token:m.op_token, tid:m.tournament_id });
 if (r.queued) { document.querySelector(".modal-bg")?.remove();
   return toast("オフライン: 不戦勝を保存しました（接続復帰後に自動送信）", "warn"); }
 if (r.error) return toast(r.error, "err");
 toast(`不戦勝: ${r.winner_name}`, "ok");
 document.querySelector(".modal-bg")?.remove();
 O.reload();
 };
 const foot = h("div", { className: "flex gap-2", style: { flexWrap: "wrap", width: "100%", alignItems: "center" } },
 h("div", { className: "flex gap-1", style: { marginRight: "auto", flexWrap: "wrap" } },
 h("span", { className: "text-xs text-sub", style: { alignSelf: "center" } }, "不戦勝:"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => submitWalkover(1) }, (m.player1_name || "選手1")),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => submitWalkover(2) }, (m.player2_name || "選手2")),
 ),
 h("button", { className: "btn btn-ok", onClick: submitNormal }, "結果を確定"),
 );
 openModal("結果入力", bodyContainer, foot, {trapFocus:true}).classList.add("od-result");
 },

 // ── コートセルのアクションシート ──
 // 結果入力と進行一覧の両方から、再コール・審判変更・差し戻しなどの操作を開く。
 // モーダルはスタック式(.modal-bg削除は最下=親を消す)ため、別モーダルを開く操作は
 // 必ずこのシートを先に閉じてから遷移する。再コール/クリアはシートを開いたまま
 // ボタン表示を楽観更新する(両選手を続けて再コールする現場動線を止めない)。
 openMatchActions(m) {
 const closeSheet = () => document.querySelector(".modal-bg")?.remove();
 const cc = { 1: parseInt(m.call_count_p1) || 0, 2: parseInt(m.call_count_p2) || 0 };
 const recallStyle = (c) => ({ padding: "8px 10px", fontSize: "12.5px", width: "100%",
   background: c >= 2 ? "#dc2626" : (c >= 1 ? "#d97706" : "var(--ink-700)"), color: "#fff" });
 const recallLabel = (slot, pname) => "再コール " + (pname || ("選手" + slot)) + (cc[slot] > 0 ? " (" + cc[slot] + ")" : "");
 const recallBtns = {};
 const clearRow = h("div", {});
 const renderClearRow = () => {
   clearRow.replaceChildren();
   if (Math.max(cc[1], cc[2]) > 0) {
     clearRow.appendChild(h("button", { className: "btn btn-sm btn-ghost", style: { width: "100%" },
       onClick: async () => { await O.setCallCount(m, 0); cc[1] = 0; cc[2] = 0;
         [1, 2].forEach(s => { if (recallBtns[s]) { recallBtns[s].textContent = recallLabel(s, s === 1 ? m.player1_name : m.player2_name); Object.assign(recallBtns[s].style, recallStyle(0)); } });
         renderClearRow(); } }, "呼出回数をクリア"));
   }
 };
 const mkRecall = (slot, pname) => {
   const b = h("button", { className: "btn btn-sm", style: recallStyle(cc[slot]),
     title: (pname || "") + " を再コール (+1)",
     onClick: async () => {
       const r = await O.recallMatch(m, slot);
       if (r && r.error) return;   // 失敗時は表示を進めない(トーストは recallMatch が出す)
       cc[slot] += 1;   // 楽観更新(正確な値はサーバ応答のトーストが示す)
       b.textContent = recallLabel(slot, pname);
       Object.assign(b.style, recallStyle(cc[slot]));
       renderClearRow();
     } }, recallLabel(slot, pname));
   recallBtns[slot] = b;
   return b;
 };
 renderClearRow();
 const row = (label, onClick, opts) => h("button", {
   className: "btn " + ((opts && opts.klass) || "btn-ghost"),
   style: Object.assign({ display: "block", width: "100%", textAlign: "left", padding: "10px 14px" }, (opts && opts.style) || {}),
   onClick }, label);
 const body = h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
   h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
     h("span", { className: "round-badge" }, `${m.event} ${m.round || ""}`),
     O._elapsedBadge(m)),
   h("div", { className: "text-sm", style: { fontWeight: 700 } },
     (m.player1_name || "未定") + "  vs  " + (m.player2_name || "未定")),
   row("結果を入力する", () => { closeSheet(); O.openResultInput(m); },
     { klass: "btn-ok", style: { textAlign: "center", fontWeight: 800, fontSize: "15px", padding: "14px" } }),
   h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
     "審判: " + (m.referee_name || "未指定")),
   m.referee_source_id ? null : row("審判を変更…", () => { closeSheet(); O.openChangeReferee(m); }),
   h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" } },
     mkRecall(1, m.player1_name), mkRecall(2, m.player2_name)),
   clearRow,
   row("コートから戻す", () => { closeSheet(); O.uncallMatch(m.id); }),
   A.spectatorOnly ? null : row("試合を編集…", () => { closeSheet(); A.openEditMatch(m); }),
   O._playerDbLinks(m));
 openModal("コート" + (m.table_no || "?") + " の操作", body, null);
 },

 // 試合の選手を個人DB(編集/戦績)へリンク。シングルス/ダブルス両対応 (#255)
 _playerDbLinks(m) {
 if (A.spectatorOnly) return null;
 const first = (c) => String(c || "").split(" / ")[0].trim();
 const members = [
   { id: m.player1_id, name: m.player1_main_name || first(m.player1_name) || m.player1_name },
   (m.player1_partner_id || m.player1_partner_name) ? { id: m.player1_partner_id, name: m.player1_partner_name } : null,
   { id: m.player2_id, name: m.player2_main_name || first(m.player2_name) || m.player2_name },
   (m.player2_partner_id || m.player2_partner_name) ? { id: m.player2_partner_id, name: m.player2_partner_name } : null,
 ].filter(x => x && x.id);
 if (!members.length) return null;
 const badges = members.map(() => h("span", { title: "マイ番号(プッシュ通知)登録済み。呼出が届きます",
   style: { marginLeft: "4px", fontSize: "11px", fontWeight: 800, color: "#166534", background: "#dcfce7", borderRadius: "6px", padding: "1px 5px" } }, "通知ON"));
 const links = h("div", { className: "flex gap-2 mb-2", style: { flexWrap: "wrap", alignItems: "center" } },
   h("span", { className: "text-xs text-sub" }, "選手名簿:"),
   ...members.map((x, i) => h("button", { className: "btn btn-sm btn-ghost",
     onClick: () => A.editPlayer({ id: x.id }) },
     (x.name || "選手") + " ▸", badges[i])));
 const updateBadges = () => badges.forEach((badge, i) => {
   badge.hidden = !A.state.pushPlayers?.has(members[i].id);
 });
 updateBadges();
 if (!A.entryOnly && !A.state.pushPlayers) A.loadPushPlayers().then(updateBadges);
 return links;
 },

 async uncallMatch(id) {
 if (!confirm("この試合をコートから戻しますか？")) return;
 const r = await api.opSend("POST", `/api/matches/${id}/uncall`, {}, { tag: id, token:O.state?.on_table.find(m=>m.id===id)?.op_token, tid:O.tournamentId });
 if (r && r.queued) return toast("オフライン: コートから戻す操作を保存しました（接続復帰後に自動送信）", "warn");
 toast("コートから戻しました", "ok");
 O.reload();
 },

 // ── 大会終了 / 再開 (#6) ──
 async closeTournament() {
 if (!O.tournamentId) return;
 if (!confirm("全試合が終了しました。大会を『終了』にしますか？\n・閲覧者側で『終了した大会』として表示されます\n・結果の編集は引き続き可能です（必要なら再開できます）")) return;
 try {
   const r = await api.put("/api/tournaments/" + O.tournamentId, { status: "completed" });
   if (r && r.error) return toast(r.error, "err");
   toast("大会を終了しました", "ok");
   if (O.state && O.state.tournament) O.state.tournament.status = "completed";
   O.reload();
 } catch (e) { toast("通信エラー: " + (e.message || e), "err"); }
 },
 async reopenTournament() {
 if (!O.tournamentId) return;
 if (!confirm("大会を『進行中』に戻しますか？（閲覧側でも進行中に戻ります）")) return;
 try {
   const r = await api.put("/api/tournaments/" + O.tournamentId, { status: "ongoing" });
   if (r && r.error) return toast(r.error, "err");
   toast("大会を再開しました", "ok");
   if (O.state && O.state.tournament) O.state.tournament.status = "ongoing";
   O.reload();
 } catch (e) { toast("通信エラー: " + (e.message || e), "err"); }
 },

 // ── 審判結果入力 (本部に来ず審判が報告。テスト→本番の段階運用 #211) ──
 async openRefereeInput() {
 if (!O.tournamentId) return;
 const origin = (window.A && A.publicOrigin && A.publicOrigin()) || location.origin;
 const fetchCfg = async () => {
   try {
     const r = await fetch("/api/admin/tournaments/" + O.tournamentId + "/referee-config",
       { headers: api._headers() });
     return await r.json();
   } catch (e) { return { error: "設定の取得に失敗しました" }; }
 };
 const body = h("div", {});
 const render = (cfg) => {
   body.innerHTML = "";
   if (cfg && cfg.error) { body.appendChild(h("div", { className: "text-sm",
     style: { color: "#b91c1c" } }, cfg.error)); return; }
   const enabled = !!(cfg && cfg.enabled);
   const token = (cfg && cfg.token) || "";
 const url = token ? (origin + "/ref/#t=" + encodeURIComponent(token)) : "";
   body.appendChild(h("div", { className: "text-sm text-sub mb-3", style: { lineHeight: 1.7 } },
     "審判が自分のスマホで結果を報告できます（本部席に来なくてOK）。", h("br"),
     "管理キーは渡らず、", h("b", {}, "「コートに入っている試合の結果報告」だけ"), "ができる専用リンクです。"));
   // 状態 + ON/OFF トグル
   body.appendChild(h("div", { className: "flex gap-2 mb-3", style: { alignItems: "center" } },
     h("span", { className: "font-bold" }, "現在の状態:"),
     h("span", { style: { color: enabled ? "#15803d" : "#b91c1c", fontWeight: 700 } },
       enabled ? "● 有効" : "○ 無効"),
     h("button", { className: "btn btn-sm " + (enabled ? "btn-ghost" : "btn-ok"),
       style: { marginLeft: "auto" },
       onClick: async () => {
         const r = await api.put("/api/admin/tournaments/" + O.tournamentId + "/referee-input",
           { enabled: !enabled });
         if (r && r.error) return toast(r.error, "err");
         toast(!enabled ? "審判入力を有効にしました" : "審判入力を無効にしました", "ok");
         render(await fetchCfg());
         O.reload();
       } }, enabled ? "無効にする" : "有効にする")));
   if (enabled && url) {
     const urlBox = h("input", { className: "input", readOnly: true, value: url,
       style: { fontSize: "12px", width: "100%" }, onFocus: (e) => e.target.select() });
     body.appendChild(h("div", { className: "field" },
       h("label", { className: "field-label" }, "審判用リンク（このURLを審判へ配布）"),
       urlBox,
       h("div", { className: "flex gap-2", style: { marginTop: "6px", flexWrap: "wrap" } },
         h("button", { className: "btn btn-sm", onClick: async () => {
           try { await navigator.clipboard.writeText(url); toast("リンクをコピーしました", "ok"); }
           catch (e) { urlBox.select(); try { document.execCommand("copy"); } catch (e2) {} toast("コピーしました", "ok"); }
         } }, "リンクをコピー"),
         h("button", { className: "btn btn-sm btn-ghost", onClick: () => O._showRefQR(url) }, "QRを表示"),
         h("button", { className: "btn btn-sm btn-ghost",
           style: { marginLeft: "auto", color: "#b91c1c" },
           title: "新しいリンクを発行します。配布済みの古いリンクは使えなくなります。",
           onClick: async () => {
             if (!confirm("リンクを再発行しますか？\n（配布済みの古いリンクは使えなくなります）")) return;
             const r = await api.post("/api/admin/tournaments/" + O.tournamentId + "/referee-token", { enable: true });
             if (r && r.error) return toast(r.error, "err");
             toast("リンクを再発行しました", "ok");
             render(await fetchCfg());
           } }, "リンクを再発行"))));
     body.appendChild(h("div", { className: "text-xs text-sub", style: { lineHeight: 1.7 } },
       "・審判は「勝った選手」を選んで報告（セット数の入力は任意）。", h("br"),
       "・報告は本部にも自動反映。操作ログに『審判入力』として残ります。", h("br"),
       "・まずテスト用の大会で有効化して練習 → 本番大会で有効化、の順がおすすめです。"));
     // ── 会場パスコード (#261): 会場にいる審判だけが報告できる暗証番号 ──
     const passReq = !!(cfg && cfg.passcode_required);
     const passCode = (cfg && cfg.passcode) || "";
     const passBox = h("div", { style: { marginTop: "14px", border: "1px solid var(--border)",
       borderRadius: "10px", padding: "12px", background: passReq ? "#f0f9ff" : "var(--surface)" } });
     passBox.appendChild(h("div", { className: "flex gap-2", style: { alignItems: "center", marginBottom: "8px" } },
       h("span", { className: "font-bold" }, "会場パスコード"),
       h("span", { style: { fontSize: "12px", color: passReq ? "#0369a1" : "var(--sub)", fontWeight: 700 } },
         passReq ? "● 要求中" : "○ 無効"),
       h("button", { className: "btn btn-sm " + (passReq ? "btn-ghost" : "btn-ok"),
         style: { marginLeft: "auto" },
         onClick: async () => {
           const r = await api.put("/api/admin/tournaments/" + O.tournamentId + "/referee-passcode",
             { required: !passReq });
           if (r && r.error) return toast(r.error, "err");
           toast(!passReq ? "会場パスコードを有効にしました" : "会場パスコードを無効にしました", "ok");
           render(await fetchCfg());
         } }, passReq ? "無効にする" : "有効にする")));
     passBox.appendChild(h("div", { className: "text-xs text-sub", style: { lineHeight: 1.7, marginBottom: passReq ? "10px" : "0" } },
       "会場にいる審判だけが報告できるよう、報告前に暗証番号の入力を求めます。", h("br"),
       "本部から", h("b", {}, "会場で口頭・掲示でのみ"), "審判へ伝えてください（リンクが拡散しても会場外からは報告できません）。"));
     if (passReq) {
       passBox.appendChild(h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
         h("span", { style: { fontFamily: "monospace", fontSize: "30px", fontWeight: 800, letterSpacing: ".18em",
           background: "#fff", border: "2px solid #0ea5e9", borderRadius: "10px", padding: "6px 18px", color: "#0c4a6e" } },
           passCode || "----"),
         h("button", { className: "btn btn-sm", onClick: async () => {
           try { await navigator.clipboard.writeText(passCode); toast("パスコードをコピーしました", "ok"); }
           catch (e) { toast("コピーに失敗しました", "err"); }
         } }, "コピー"),
         h("button", { className: "btn btn-sm btn-ghost", title: "新しい番号に作り直します",
           onClick: async () => {
             if (!confirm("会場パスコードを再生成しますか？\n（古い番号で入力済みの審判は、次の報告時に再入力が必要になります）")) return;
             const r = await api.put("/api/admin/tournaments/" + O.tournamentId + "/referee-passcode",
               { regenerate: true });
             if (r && r.error) return toast(r.error, "err");
             toast("会場パスコードを再生成しました", "ok");
             render(await fetchCfg());
           } }, "再生成")));
     }
     body.appendChild(passBox);
     body.appendChild(h("div", { id: "refQrBox", style: { textAlign: "center", marginTop: "10px" } }));
     // ── コート別 審判QR (#229 実運用化): 台ごとにローカル生成QRを配布 ──
     // マスタトークンから各コートのキーをHMAC導出。審判は担当コートのQRをスキャンするだけで
     // 入力画面へ(長いURL手入力=伝達難易度 を回避)。会場オフラインでも生成可(外部QR非依存)。
     const cdet = h("details", { style: { marginTop: "12px", borderTop: "1px dashed var(--border)", paddingTop: "10px" } },
       h("summary", { style: { cursor: "pointer", fontWeight: 700, fontSize: "13px", color: "#0369a1" } }, "コート別 審判QR（台ごとに配布・おすすめ）"),
       h("div", { className: "text-xs text-sub", style: { lineHeight: 1.7, margin: "6px 0" } },
         "審判は担当コートのQRをスキャンするだけで入力画面に入れます（長いURLの手入力は不要）。", h("br"),
         "各コートからは", h("b", {}, "自分のコートの試合だけ"), "報告でき、他コートは見えません。", h("br"),
         "上の『リンクを再発行』で全コート分が一括更新されます（コート単位の個別発行は不要）。"),
       h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", margin: "8px 0" } },
         h("label", { className: "text-xs", style: { fontWeight: 700 } }, "コート数"),
         h("input", { id: "refQrCourts", type: "number", min: "1", max: "44", placeholder: "自動", className: "input", style: { width: "76px" } }),
         h("button", { className: "btn btn-sm btn-ok", id: "loadCourtQR" }, "QRを表示"),
         h("button", { className: "btn btn-sm btn-ghost", id: "printCourtQR" }, "まとめて印刷")),
       h("div", { id: "courtQrInfo", className: "text-xs text-sub", style: { margin: "4px 0", lineHeight: 1.6 } }),
       h("div", { id: "courtQrBox", style: { marginTop: "8px", display: "flex", flexWrap: "wrap", gap: "10px", maxHeight: "440px", overflowY: "auto" } }));
     body.appendChild(cdet);
     let _courtQrData = null;
     const fetchCourtQR = async () => {
       const box = document.getElementById("courtQrBox"), info = document.getElementById("courtQrInfo");
       box.innerHTML = ""; info.textContent = "読み込み中…";
       const n = parseInt(document.getElementById("refQrCourts").value) || 0;
       let data; try {
         const rr = await fetch("/api/admin/tournaments/" + O.tournamentId + "/referee-court-qr" + (n ? "?courts=" + n : ""),
           { headers: api._headers() });
         data = await rr.json();
       } catch (e) { info.textContent = "取得に失敗しました"; return null; }
       if (data && data.error) { info.textContent = data.error; return null; }
       _courtQrData = data;
       if (!document.getElementById("refQrCourts").value) document.getElementById("refQrCourts").value = data.count;
       info.innerHTML = "";
       info.appendChild(h("div", {}, "接続先: ", h("b", { style: { fontFamily: "monospace" } }, data.base)));
       if (/localhost|127\.0\.0\.1/.test(data.base))
         info.appendChild(h("div", { style: { color: "#b91c1c", fontWeight: 700 } },
           "この端末からしか開けません。本部PCを会場LANのIPで開き直すか、「端末接続」でLAN URLをご確認ください。"));
       if (data.passcode_required)
         info.appendChild(h("div", { style: { color: "#0369a1" } },
           "※会場パスコード要求中。審判には会場で口頭/掲示でパスコードも伝えてください。"));
       box.innerHTML = "";
       (data.courts || []).forEach(c => {
         const card = h("div", { style: { width: "150px", border: "1px solid var(--border)", borderRadius: "10px",
           padding: "8px", textAlign: "center", background: "#fff" } });
         card.appendChild(h("div", { style: { fontWeight: 800, fontSize: "15px", marginBottom: "4px" } }, "コート " + c.court));
         const qw = h("div", { style: { lineHeight: 0 } }); qw.innerHTML = c.qr || "";
         const sv = qw.querySelector("svg"); if (sv) { sv.setAttribute("width", "130"); sv.setAttribute("height", "130"); }
         card.appendChild(qw);
         card.appendChild(h("button", { className: "btn btn-sm btn-ghost", style: { marginTop: "4px", fontSize: "11px" },
           onClick: async () => {
             try { await navigator.clipboard.writeText(c.url); toast("コート" + c.court + "のリンクをコピー", "ok"); }
             catch (e) { toast("コピー失敗", "err"); }
           } }, "リンクをコピー"));
         box.appendChild(card);
       });
       return data;
     };
     cdet.querySelector("#loadCourtQR").onclick = fetchCourtQR;
     cdet.querySelector("#printCourtQR").onclick = async () => {
       const data = _courtQrData || await fetchCourtQR();
       if (data && data.courts && data.courts.length) O._printCourtQR(data);
     };
   } else {
     body.appendChild(h("div", { className: "text-xs text-sub", style: { lineHeight: 1.7 } },
       "「有効にする」を押すと専用リンクが発行されます。テスト大会で先に試せます。"));
   }
 };
 const foot = h("div", { className: "flex", style: { justifyContent: "flex-end" } },
   h("button", { className: "btn btn-ghost", onClick: () => bg.remove() }, "閉じる"));
 const bg = openModal("審判 結果入力（テスト→本番）", body, foot);
 render(await fetchCfg());
 },
 // 本部で見た左右の対戦者と報告が変わっていたら、古い画面から確定しない。
 async openApproveResult(m) {
   const p=m.pending, from=p?.by==="paper"?"選手":"審判";
   if (!p || !m.op_token) return toast("最新の台配置で報告を確認してください。","warn");
   const error=h("div",{role:"alert",style:{color:"#992818"}});
   const row=i=>{
     const name=m["player"+i+"_name"];
     const no=m["player"+i+"_bracket_number"];
     const win=p.winner_slot===i;
     return h("div",{className:"mp-player mp-review-row"+(win?" mp-winner":"")},
       h("div",{},h("small",{},(i===1?"左":"右")+(no?"　"+no+"番":"")+(win?"　勝ち":"")),
         h("strong",{},name)),
       h("b",{},p.winner_sets?String(win?p.winner_sets:p.loser_sets):""));
   };
   const body=h("div",{className:"mp-stack"},
     h("strong",{},m.table_no+"番台　"+m.event+"　"+(m.round||"")),
     row(1),row(2),
     p.conflict?h("div",{className:"mp-alert"},"異なる報告があります。現地で確認してください。"):null,
     h("small",{},"用紙の左右、勝者、ゲーム数を確認してください。誤りがあれば却下して、正しい結果を入力し直してください。"),
     error);
   let saving=false,refreshed=false;
   const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
   const save=async approve=>{
     if (saving || (!approve && !confirm("この報告を却下して、結果を未確定に戻しますか？"))) return;
     saving=true;
     foot.inert=true;
     error.textContent="";
     try {
       const r=await api.post("/api/matches/"+m.id+(approve?"/approve-result":"/reject-result"),{op_id:id,if_match:m.op_token});
       if (!r?.ok) {error.textContent=r?.error||"最新の台配置を確認してください。";return;}
       toast(approve?"結果を確定しました":"却下しました。正しい結果を入力してください。","ok");
       bg.remove();
       if (approve && !A.entryOnly) refreshed=TT.matchPaper?.afterResult?.(m,r);
     } catch {
       error.textContent="応答を確認できません。通信復帰後に同じ操作を再試行してください。";
     } finally {saving=false;foot.inert=false;if (!refreshed) O.reload();}
   };
   const foot=h("div",{className:"mp-buttons"},
     h("button",{className:"mp-btn",type:"button",onClick:()=>save(false)},"却下"),
     h("button",{className:"mp-btn mp-action",type:"button",onClick:()=>save(true)},"承認して確定"));
   const bg=openModal(from+"報告を確認",body,foot,{trapFocus:true,canDismiss:()=>!saving});
   bg.classList.add("od-result");
   bg.querySelector(".modal-box").classList.remove("fi");
 },
 async _showRefQR(url) {
 const box = document.getElementById("refQrBox");
 if (!box) return;
 if (box.dataset.shown === "1") { box.innerHTML = ""; box.dataset.shown = ""; return; }
 box.innerHTML = "";
 box.appendChild(h("div", { className: "text-xs text-sub" }, "QRを生成中…"));
 // 審判トークンを含むため、公開エンドポイントではなく管理用エンドポイントでローカル生成(外部QR非依存)。
 let svg = "";
 try {
   const r = await fetch("/api/admin/qr?size=240&text=" + encodeURIComponent(url), { headers: api._headers() });
   const j = await r.json(); svg = (j && j.svg) || "";
 } catch (e) {}
 box.innerHTML = "";
 if (!svg) { box.appendChild(h("div", { className: "text-xs", style: { color: "#b91c1c" } }, "QRの生成に失敗しました")); box.dataset.shown = ""; return; }
 const wrap = h("div", { style: { display: "inline-block", border: "1px solid var(--border)", borderRadius: "8px", padding: "6px", background: "#fff" } });
 wrap.innerHTML = svg;
 const s = wrap.querySelector("svg"); if (s) { s.setAttribute("width", "240"); s.setAttribute("height", "240"); }
 box.appendChild(wrap);
 box.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "4px" } },
   "このQRを審判に読み取ってもらえます（オフライン対応・本部で生成）"));
 box.dataset.shown = "1";
 },
 // コート別審判QRを「台に掲示する1枚」として印刷 (#229)。各カードにコート番号+QR+説明。
 _printCourtQR(data) {
 const e = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
 const pass = !!data.passcode_required;
 const cards = (data.courts || []).map((c) =>
   '<div class="card"><div class="ct">コート ' + e(c.court) + '</div>' +
   '<div class="qr">' + (c.qr || "") + '</div>' +
   '<div class="hint">スマホのカメラでこのQRを読み取り、<br>このコートの試合結果を報告してください。</div>' +
   (pass ? '<div class="pass">報告時に「会場パスコード」の入力が必要です</div>' : "") +
   "</div>").join("");
 const html = '<!doctype html><html lang="ja"><head><meta charset="utf-8">' +
   "<title>" + e(KTTAFiles.title("審判コート別QR", {name:data.tournament_name, date:data.tournament_date})) + "</title><style>" +
   "*{box-sizing:border-box}" +
   'body{font-family:-apple-system,"Hiragino Kaku Gothic ProN",sans-serif;margin:12mm;color:#111}' +
   "h1{font-size:17px;margin:0 0 2mm}.sub{font-size:11px;color:#555;margin:0 0 6mm;line-height:1.5}" +
   ".grid{display:flex;flex-wrap:wrap;gap:8mm}" +
   ".card{width:78mm;border:1.6px solid #111;border-radius:4mm;padding:5mm;text-align:center;page-break-inside:avoid}" +
   ".ct{font-size:24px;font-weight:800;margin-bottom:3mm}.qr svg{width:50mm;height:50mm}" +
   ".hint{font-size:11px;color:#333;margin-top:3mm;line-height:1.5}" +
   ".pass{margin-top:2mm;font-size:11px;font-weight:700;color:#b91c1c}" +
   "@media print{.noprint{display:none}}</style></head><body>" +
   "<h1>" + e(data.tournament_name || "大会") + "　審判 結果入力（コート別QR）</h1>" +
   '<div class="sub">各コートに掲示してください。審判はQRを読み取り、担当コートの試合結果だけを報告できます。' +
   (pass ? "　※報告には会場パスコードが必要です（会場で口頭/掲示でお伝えください）。" : "") + "</div>" +
   '<button class="noprint" onclick="window.print()" style="margin-bottom:6mm;padding:6px 16px;font-size:13px;cursor:pointer">印刷する</button>' +
   '<div class="grid">' + cards + "</div></body></html>";
 const w = window.open("", "_blank");
 if (!w) { toast("別ウィンドウが開けませんでした。画面の表示から『許可』してください。", "err"); return; }
 w.document.write(html); w.document.close();
 },

 // ── 操作ログ + Undo (誤操作/抗議対応 #203) ──
 async undoLast() {
 if (!O.tournamentId) return;
 if (!confirm("直前の操作を1つ取り消します。\n（結果入力・呼出・結果修正・入替・枠設定、無ければ この種目の抽選 が対象）\nよろしいですか？")) return;
 let r;
 // 統合Undo: 編集操作があればそれを、無ければ選択種目の抽選を取り消す(1ボタンで直前に戻す)。
 try { r = await api.post(`/api/tournaments/${O.tournamentId}/undo`, { event: O.selectedEvent || "" }); }
 catch (e) { return toast("通信できません（オフライン）。接続復帰後にお試しください", "err"); }
 if (r.error) return toast(r.error, "err");
 toast("取り消しました: " + (r.label || r.summary || (r.kind === "draw" ? "抽選" : "直前の操作")), "ok");
 if (O._vbReload) O._vbReload();
 O.reload();
 },
 _opLogLabel(a) {
 return ({ finish: "結果入力", correct: "結果修正", call: "呼出", uncall: "コートへ戻す",
   swap_doubles_order: "ダブルス選手1↔2入替", swap_partners: "ダブルス相方入替",
   set_slot: "枠の設定", swap_slot: "選手位置入替", swap_match: "試合入替" })[a] || a;
 },
 async openOpLog() {
 if (!O.tournamentId) return;
 const data = await api.get(`/api/tournaments/${O.tournamentId}/op-log`);
 const log = (data && data.log) || [];
 const body = h("div", {},
   h("div", { className: "text-sm text-sub", style: { marginBottom: "10px", lineHeight: "1.7" } },
     "新しい順に表示します。「直前を取り消す」で最新の操作を1つ元に戻せます（誤操作・抗議対応）。"),
   h("button", { className: "btn btn-sm",
     style: { marginBottom: "12px", background: "#fef3c7", color: "#78350f", borderColor: "#fbbf24" },
     onClick: () => { document.querySelector(".modal-bg")?.remove(); O.undoLast(); } }, "↶ 直前を取り消す"));
 if (!log.length) {
   body.appendChild(h("div", { className: "empty-state", style: { padding: "14px" } }, "まだ操作履歴がありません。"));
 } else {
   log.forEach(e => body.appendChild(h("div", { className: "oplog-row" + (e.undone ? " undone" : "") },
     h("span", { className: "oplog-ts" }, (e.ts || "").slice(5, 16)),
     h("span", { className: "oplog-act oplog-" + e.action }, O._opLogLabel(e.action)),
     h("span", { className: "oplog-sum" }, e.summary || ""),
     e.undone ? h("span", { className: "oplog-undone" }, "取消済") : null)));
 }
 openModal("操作ログ / 取り消し", body, null);
 },

 // ── ビジュアル トーナメント表 ──
 // 両側トーナメント (左半分=上から下、右半分=下から上) + ラウンド列表示
 async openVisualBracket() {
 // 種目選択
 const events = Object.keys(O.state.event_stats || {});
 if (!events.length) return toast("試合データがありません", "err");
 let selectedEv = O.selectedEvent || events[0];

 // 種目/ブロックのタブ切替
 const tabStrip = h("div", { className: "vb-tabs" });
 const renderTabs = () => {
   tabStrip.innerHTML = "";
   events.forEach(ev => {
     tabStrip.appendChild(h("button", {
       className: "vb-tab" + (ev === selectedEv ? " active" : ""),
       onClick: () => { selectedEv = ev; O.selectedEvent = ev; renderTabs(); reload(); },
     }, ev));
   });
 };

 // 高さは下のグリップでドラッグ調整・保存(既定は高め)。全画面時は CSS(:fullscreen #vbArea)が上限を持つ。
 const _vbmRaw = parseInt(localStorage.getItem("ktta_vb_modal_h")) || 0;
 const _vbmH = _vbmRaw ? Math.min(Math.max(180, _vbmRaw), Math.round((window.innerHeight || 800) * 2.5)) : 0;
 const bracketArea = h("div", { id: "vbArea",
   style: { overflow: "auto", height: (_vbmH ? _vbmH + "px" : "82vh"), minHeight: "200px", padding: "8px",
     background: "#f9fafb", borderRadius: "6px" } });

 const reload = async () => {
   bracketArea.innerHTML = "読込中...";
   try {
     const bdata = await api.get(`/api/tournaments/${O.tournamentId}/bracket/export?event=` +
       encodeURIComponent(selectedEv));
     if (bdata.error) { bracketArea.innerHTML = '<div style="color:#dc2626">' + bdata.error + '</div>'; return; }
     bracketArea.innerHTML = "";
     if (bdata && bdata.event) { O._bracketRev = O._bracketRev || {}; O._bracketRev[bdata.event] = bdata.bracket_rev; }   // 同時作業ガード用に組合せの版を種目別に保持
     bracketArea.appendChild(O.renderPaperBracket(bdata));   // 紙面ミラー(承認案1)
   } catch (e) {
     bracketArea.innerHTML = '<div style="color:#dc2626">読込失敗: ' + e.message + '</div>';
   }
 };
 // DnD入替後の再描画に使用
 O._vbReload = reload;
 O._vbEvent = () => selectedEv;

 // ── 大判印刷: 全ブロック一括+サイズ選択(A4〜A1横) ──
 // 画面のDOM移植ではなく、共有レイアウト(TTBracketLayout)から印刷専用の静的SVGを組む。
 // SVGはviewBox基準の無段階スケールなので、同じ座標データがA4でもA1でも原寸で崩れない。
 // 編集ハンドル・タブ・検索窓など画面用UIが紙に混ざらないのもこの方式の狙い。
 const _svgEsc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g,
   (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
 // 1ブロック分のSVG文字列。注釈の文言規則は画面(annotate)と同一:
 // 確定=勝者名 / 進行中=● 台N / スーパーシード戦 / 未確定=(回戦-番号の勝者)
 const _printBlockSVG = (L, blk) => {
   const p = [];
   p.push('<svg viewBox="0 0 ' + L.W + " " + blk.height + '" style="width:100%;height:auto;display:block" xmlns="http://www.w3.org/2000/svg">');
   blk.segments.forEach(sg => {
     p.push('<line x1="' + sg.x1 + '" y1="' + sg.y1 + '" x2="' + sg.x2 + '" y2="' + sg.y2 +
       '" stroke="#1f2937" stroke-width="' + (sg.w || 1.5) + '" shape-rendering="crispEdges"/>');
   });
   const text = (x, y, txt, anchor, size, color, bold) =>
     '<text x="' + x + '" y="' + y + '" text-anchor="' + (anchor || "start") + '" font-size="' + (size || 10.5) +
     '" fill="' + (color || "#6b7280") + '"' + (bold ? ' font-weight="700"' : "") +
     ' paint-order="stroke" stroke="#fff" stroke-width="3" stroke-linejoin="round">' + _svgEsc(txt) + "</text>";
   // レール(番号+氏名+所属)。画面と同じく中央(罫線の内端)へ寄せる。ダブルス/団体は2行。
   blk.rails.forEach(r => {
     const isL = r.side === "L", lf = r.leaf;
     // 氏名は罫線の外側(名前を書き始める側)に揃える(オーナー要望 2026-07-17)。左山=左端/右山=右端。
     const xEnd = isL ? 10 : L.W - 10;
     const anc = isL ? "start" : "end";
     const noTxt = lf.no + ".";
     // 氏名は罫線の高さに置き、白フチで名前の下の罫線を消す=「氏名→罫線→接続」の並び(罫線の上に浮かせない)。
     if (L.isDbl) {
       p.push(text(xEnd, r.lineY - 12, noTxt + " " + lf.name, anc, 12.5, "#1c1917", true));
       if (lf.team) p.push(text(xEnd, r.lineY - 1, lf.team, anc, 10, "#6b7280"));
     } else {
       p.push(text(xEnd, r.lineY - 1, lf.team ? noTxt + " " + lf.name + "　" + lf.team : noTxt + " " + lf.name,
         anc, 13, "#1c1917", true));
     }
   });
   blk.joins.forEach(j => {
     const mm = j.match;
     const winnerName = (mm.result && mm.result.winner_name) || mm.winner_name;
     const x = j.anchorSide === "L" ? j.xa + 3 : j.anchorSide === "R" ? j.xb - 3 : Math.round((j.xa + j.xb) / 2);
     const anc = j.anchorSide === "L" ? "start" : j.anchorSide === "R" ? "end" : "middle";
     const dy = j.kind === "blockFinal" ? 5 : 4;
     if (mm.status === "completed" && winnerName && winnerName !== "BYE") {
       const label = (j.kind === "blockFinal" && L.nBlocks === 1 ? "優勝 " : "") + winnerName;
       p.push(text(x, j.y - dy, label, anc, j.kind === "blockFinal" ? 12 : 11.5,
         j.kind === "blockFinal" ? "#c01526" : "#1f2937", true));
     } else if (mm.status === "on_table") {
       p.push(text(x, j.y - dy, "● 台" + (mm.table_no || "?"), anc, 10.5, "#c01526", true));
     } else if (j.ss) {
       p.push(text(x, j.y - dy, "スーパーシード戦", anc, 10.5, "#92400e", true));
     } else {
       const lbl = (mm.bracket_round || 1) + "-" + (mm.match_no || ((mm.bracket_pos || 0) + 1));
       p.push(text(x, j.y - dy, "(" + lbl + "の勝者)", anc, 10.5, "#9ca3af"));
     }
   });
   p.push("</svg>");
   return p.join("");
 };
 // 決勝T(複数ブロック時)の静的HTML。供給元表記は画面(buildFinalsEl)と同じ実配線の逆引き。
 const _printFinalsHTML = (L, matches) => {
   const byRPp = {};
   matches.forEach(m => { byRPp[(m.bracket_round || 1) + "_" + (m.bracket_pos || 0)] = m; });
   const blockName = (i) => String.fromCharCode(0xFF21 + i) + "ブロック";
   const cols = [];
   for (let r = L.blockRounds + 1; r <= L.totalRounds; r++) {
     const cnt = L.S / Math.pow(2, r);
     const cards = [];
     for (let q = 0; q < cnt; q++) {
       const mm = byRPp[r + "_" + q];
       const feed = (k) => {
         const nm = k === 1 ? (mm && mm.player1_name) : (mm && mm.player2_name);
         if (nm && nm !== "BYE") return '<b style="font-size:13.5px">' + _svgEsc(nm) + "</b>";
         const src = mm ? L.incoming.get(mm.id + ":" + k) : null;
         const label = !src ? "(未定)"
           : r === L.blockRounds + 1 ? (blockName(src.bracket_pos || 0) + "優勝")
           : "(" + src.bracket_round + "-" + (src.match_no || ((src.bracket_pos || 0) + 1)) + "の勝者)";
         return '<span style="color:#9ca3af;font-size:12.5px">' + _svgEsc(label) + "</span>";
       };
       const wN = mm && ((mm.result && mm.result.winner_name) || mm.winner_name);
       const done = mm && mm.status === "completed" && wN && wN !== "BYE";
       cards.push('<div style="border:1.5px solid #d6d3ce;border-radius:8px;padding:8px 12px;background:#fff">' +
         '<div style="font-size:10.5px;color:#6b7280;margin-bottom:2px">' + r + "-" + (q + 1) + "</div>" +
         "<div>" + feed(1) + "</div>" +
         '<div style="border-top:1px dashed #e2e0db;margin:3px 0"></div>' +
         "<div>" + feed(2) + "</div>" +
         (done ? '<div style="font-size:11.5px;color:#c01526;font-weight:700;text-align:right;margin-top:2px">勝者 ' +
           _svgEsc(wN) + (mm.result ? "　" + mm.result.winner_sets + "-" + mm.result.loser_sets : "") + "</div>" : "") +
         "</div>");
     }
     cols.push('<div style="display:flex;flex-direction:column;gap:10px;min-width:230px">' +
       '<div style="font-size:12px;font-weight:700;color:#6b7280;border-bottom:1px solid #d6d3ce;padding-bottom:4px">' +
       (cnt === 1 ? "決勝" : cnt === 2 ? "準決勝" : cnt === 4 ? "準々決勝" : r + "回戦") + "</div>" + cards.join("") + "</div>");
   }
   return '<div style="display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap;padding:10px 2px">' + cols.join("") + "</div>";
 };
 const printBracket = async () => {
   const tName = (O.state && O.state.tournament && O.state.tournament.name) || "トーナメント表";
   let bdata;
   try {
     bdata = await api.get(`/api/tournaments/${O.tournamentId}/bracket/export?event=` + encodeURIComponent(selectedEv));
   } catch (e) { return toast("通信できません（オフライン）", "err"); }
   if (!bdata || bdata.error) return toast((bdata && bdata.error) || "トーナメント表を読み込めません", "err");
   const _pbOpenP = (() => { try {
     return !!(((typeof O._eventConfig === "function" && O._eventConfig()) || []).find(c => c && c.name === selectedEv) || {}).open;
   } catch (e) { return false; } })();
   const L = TTBracketLayout.computeBracketLayout(bdata.matches || [], { open: _pbOpenP, event: selectedEv });
   if (!L) return toast("試合データがありません", "err");
   // 版スタンプ(案B P5): 確定済みシートがあれば「第N版・確定日時・照合コード」を全ページに印字し、
   // 出力履歴(print_log)を記録する。未確定・要再確定(dirty)は「見本」透かし=正式な掲示物にできない。
   // 版スタンプ/見本帯の三分岐(案B P5の回帰修正 2026-07-18):
   //  ① 確定シートあり&クリーン → 版スタンプ(第N版・照合コード)
   //  ② 確定シートあり&dirty(旧経路編集でズレ) → 「見本」帯(正式掲示不可の警告)
   //  ③ 確定シート無し(終了大会・移行対象外・未確定運用) → 素の印刷=帯も版も付けない(P5導入前の挙動)
   // ②③を区別せず一律 mihon にすると、終了済み過去大会の刷り直しが全部「見本」帯になる回帰があった。
   let stamp = "", mihon = false;
   try {
     const shSt = await api.get(`/api/tournaments/${O.tournamentId}/bracket/sheet?event=` + encodeURIComponent(selectedEv));
     if (shSt && shSt.confirmed && !shSt.dirty) {
       const c = shSt.confirmed;
       const dt = (c.confirmed_at || "").replace("T", " ").slice(0, 16);
       stamp = "組合せ 第" + c.rev_no + "版・確定 " + dt + "・照合 " + String(c.sheet_hash || "").slice(0, 6) +
         "｜印刷 " + new Date().toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
       api.post(`/api/tournaments/${O.tournamentId}/bracket/print-log`, { event: selectedEv, kind: "large_print" }).catch(() => {});
     } else if (shSt && shSt.confirmed && shSt.dirty) {
       mihon = true;   // 確定版はあるが旧経路編集でズレ=正式掲示不可
     }
     // 確定シートが無い場合は素の印刷(mihonにしない=見本帯の誤爆を防ぐ)
   } catch (e) { /* 取得失敗時も素の印刷(見本帯を誤爆させない) */ }
   const stampHtml = stamp
     ? '<div class="pb-stamp">' + esc(stamp) + '</div>'
     : (mihon ? '<div class="pb-mihon">見本（確定前）——正式な掲示物は「割当表で編集(新)」で組合せを確定してから印刷してください</div>' : '');
   const pages = [];
   L.blocks.forEach((blk, b) => {
     const label = L.nBlocks > 1 ? String.fromCharCode(0xFF21 + b) + "ブロック" : "";
     pages.push('<div class="pb-page">' + (label ? '<h2>' + label + "</h2>" : "") + _printBlockSVG(L, blk) + stampHtml + "</div>");
   });
   if (L.nBlocks > 1) pages.push('<div class="pb-page"><h2>決勝トーナメント</h2>' + _printFinalsHTML(L, bdata.matches || []) + stampHtml + "</div>");
   const html =
     '<!doctype html><html lang="ja"><head><meta charset="utf-8">' +
     '<title>' + esc(KTTAFiles.title("トーナメント表", O.state?.tournament, selectedEv, mihon ? "見本" : "")) + '</title>' +
     '<style id="pgsize">@page{size:A3 landscape;margin:8mm}</style>' +
     '<style>' +
     'body{font-family:"Hiragino Sans","Yu Gothic",system-ui,sans-serif;padding:0;margin:4mm;color:#1c1917}' +
     // ヘッダ・見出しはmm指定=どの紙サイズでも同じ物理寸法で読める。表(SVG)だけが紙に合わせて拡大する。
     'h1{font-size:7mm;margin:0 0 1mm}.sub{font-size:3.5mm;color:#666;margin-bottom:4mm}' +
     'h2{font-size:5mm;margin:0 0 2mm}' +
     '.pb-page{page-break-after:always}.pb-page:last-child{page-break-after:auto}' +
     '.toolbar{margin-bottom:10px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}' +
     '@media print{.toolbar{display:none}}' +
     'button{padding:8px 16px;font-size:14px;cursor:pointer;border:1px solid #ccc;border-radius:6px;background:#fff}' +
     'select{padding:6px 10px;font-size:13px}' +
     '.bignote{display:none;font-size:12px;color:#92400e;background:#fef3c7;border:1px solid #fbbf24;border-radius:6px;padding:6px 10px}' +
     // 版スタンプ(確定済み)は各ページ下部に小さく。見本(未確定)は目立つ帯=正式掲示物との見分けを紙側に作る
     '.pb-stamp{margin-top:2mm;font-size:2.8mm;color:#555;border-top:0.3mm solid #999;padding-top:1mm;' +
       'font-variant-numeric:tabular-nums;letter-spacing:.02em}' +
     '.pb-mihon{margin-top:2mm;font-size:3.5mm;font-weight:700;color:#92400e;background:#fef3c7;' +
       'border:0.5mm dashed #d97706;padding:2mm 3mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}' +
     '</style></head><body>' +
     '<div class="toolbar">' +
     '<button onclick="window.print()">印刷する</button>' +
     '<label style="font-size:13px">用紙: <select id="psz" onchange="' +
       "document.getElementById('pgsize').textContent='@page{size:'+this.value+' landscape;margin:8mm}';" +
       "document.getElementById('bignote').style.display=(this.value==='A2'||this.value==='A1')?'block':'none';" +
     '">' +
     '<option value="A4">A4 横</option>' +
     '<option value="A3" selected>A3 横</option>' +
     '<option value="A2">A2 横（大判）</option>' +
     '<option value="A1">A1 横（大判・掲示用）</option>' +
     '</select></label>' +
     '<span id="bignote" class="bignote">A2/A1は家庭用プリンタでは印刷できないことが多いため、印刷画面で「PDFに保存」し、コンビニ・出力センターで原寸印刷してください。</span>' +
     '</div>' +
     '<h1>' + esc(tName) + '</h1>' +
     '<div class="sub">' + esc(selectedEv) + '　トーナメント表' +
     (L.nBlocks > 1 ? "（Ａ〜" + String.fromCharCode(0xFF21 + L.nBlocks - 1) + "ブロック+決勝トーナメント・全" + (L.nBlocks + 1) + "ページ）" : "") +
     '</div>' +
     pages.join("") +
     '</body></html>';
   // 新ウィンドウへは document.write ではなく Blob URL で渡す(全可視文字列はesc済み)
   const blobUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
   const w = window.open(blobUrl, "_blank");
   if (!w) { URL.revokeObjectURL(blobUrl); return toast("ポップアップがブロックされました。許可してください。", "err"); }
   setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);   // 読み込み完了後に解放(1分で十分)
 };

 // 全画面トグル (大画面表示)
 const fsWrap = h("div", { className: "vb-fswrap" });
 const toggleFs = () => {
   try {
     if (document.fullscreenElement || document.webkitFullscreenElement) {
       (document.exitFullscreen || document.webkitExitFullscreen).call(document);
     } else {
       (fsWrap.requestFullscreen || fsWrap.webkitRequestFullscreen).call(fsWrap);
     }
   } catch (e) { toast("全画面表示に対応していません", "err"); }
 };
 // 拡大縮小
 let zoom = 1;
 const zoomLabel = h("span", { className: "text-xs", style: { minWidth: "38px", textAlign: "center", fontWeight: 700 } }, "100%");
 const applyZoom = () => { bracketArea.style.zoom = String(zoom); zoomLabel.textContent = Math.round(zoom * 100) + "%"; };
 const fitWidth = () => { try { const natural = bracketArea.scrollWidth / (zoom || 1);
   if (natural > 20) { let f = (bracketArea.clientWidth - 14) / natural; f = Math.max(0.4, Math.min(1.5, Math.round(f * 20) / 20)); zoom = f; applyZoom(); } } catch (e) {} };
 const toolbar = h("div", { className: "flex gap-2 mb-2", style: { alignItems: "center", flexWrap: "wrap" } },
   h("button", { className: "btn btn-sm btn-ghost", onClick: reload }, "更新"),
   h("div", { className: "flex", style: { alignItems: "center", gap: "2px" } },
     h("button", { className: "btn btn-sm btn-ghost", title: "縮小",
       onClick: () => { zoom = Math.max(0.4, Math.round((zoom - 0.1) * 10) / 10); applyZoom(); } }, "−"),
     zoomLabel,
     h("button", { className: "btn btn-sm btn-ghost", title: "拡大",
       onClick: () => { zoom = Math.min(2.5, Math.round((zoom + 0.1) * 10) / 10); applyZoom(); } }, "＋"),
     h("button", { className: "btn btn-sm btn-ghost", title: "等倍に戻す",
       onClick: () => { zoom = 1; applyZoom(); } }, "100%"),
   ),
   h("button", { className: "btn btn-sm btn-ghost", title: "横スクロール無しで全体が入るよう倍率を自動調整",
     onClick: fitWidth }, "⤢ 画面に合わせる"),
   h("button", { className: "btn btn-sm", style: { background: "#0ea5e9" }, onClick: toggleFs }, "⛶ 全画面"),
   h("button", { className: "btn btn-sm", onClick: printBracket, title: "全ブロック一括・用紙サイズ選択(A4/A3/A2/A1横)。大判は掲示用" }, "印刷・大判"),
   h("span", { className: "text-xs text-sub", style: { marginLeft: "auto" } },
     "選手を2人タップ=入れ替え ／ 選手の罫線の端(茶の丸)を右へドラッグ=スーパーシード(大罫線)"),
 );
 renderTabs();
 if (events.length > 1) fsWrap.appendChild(tabStrip); // 複数種目/ブロック時のみタブ表示
 fsWrap.appendChild(toolbar);
 fsWrap.appendChild(bracketArea);
 fsWrap.appendChild(O._attachResizeGrip(bracketArea, { key: "ktta_vb_modal_h", zoom: () => zoom, maxFrac: 2.5 }));   // 見えるドラッグ用グリップ
 const body = h("div", {}, fsWrap);
 const foot = h("button", { className: "btn btn-ghost",
   onClick: () => modalBg.remove() }, "閉じる");
 const modalBg = openModal("トーナメント表 (ビジュアル)", body, foot);
 // モーダルを画面いっぱいに拡大 (PC想定・上限撤廃で広いモニタをフル活用) #283
 const box = modalBg.querySelector(".modal-box");
 if (box) {
   box.style.width = "99vw"; box.style.maxWidth = "none"; box.style.height = "96vh";
   const mb = box.querySelector(".modal-body"); if (mb) mb.style.padding = "8px";
 }
 reload();
 },

 // トーナメント表パネル/モーダルを「見えるグリップ」で縦ドラッグ・リサイズ可能にする(見やすさ改善)。
 // area=スクロール領域。opts.key=高さ保存先。opts.zoom=現在のCSS zoom取得関数(offsetHeight補正用)。
 // 上下ドラッグで高さ変更、ダブルクリックで縦いっぱい。180px〜画面の maxFrac(既定92%)にクランプ。
 _attachResizeGrip(area, opts) {
   opts = opts || {};
   const z = () => (opts.zoom ? (opts.zoom() || 1) : 1);
   const maxFrac = opts.maxFrac || 2.5;   // 画面の2.5倍まで伸ばせる(長いトーナメント表を一望)
   const clamp = (px) => Math.min(Math.max(180, Math.round(px) || 0), Math.round((window.innerHeight || 800) * maxFrac));
   const grip = h("div", { className: "vb-resize-grip",
     style: { height: "22px", cursor: "ns-resize", display: "flex", alignItems: "center", justifyContent: "center",
       fontSize: "11px", fontWeight: "800", color: "#475569", background: "#e2e8f0",
       border: "1px solid #cbd5e1", borderTop: "none", borderRadius: "0 0 8px 8px",
       userSelect: "none", touchAction: "none", letterSpacing: ".04em", marginBottom: "6px" },
     title: "上下にドラッグして高さを変更 / ダブルクリックで最大" },
     h("span", { style: { pointerEvents: "none" } }, "⇕ ドラッグで高さ調整 ⇕"));
   // 絶対位置方式: ポインタ位置から area の高さを直接決める(zoom 適用後の rendered 高さ→/z で論理px)。
   // grab = 掴んだ瞬間のポインタと area 下端の差(初動のジャンプ防止)。delta 計算より zoom と独立で確実。
   let on = false, grab = 0;
   const save = () => { if (opts.key) { try { localStorage.setItem(opts.key, String(clamp(area.offsetHeight / z()))); } catch (e) {} } };
   grip.addEventListener("pointerdown", (e) => { on = true;
     const rect = area.getBoundingClientRect(); grab = e.clientY - (rect.top + area.offsetHeight);
     try { grip.setPointerCapture(e.pointerId); } catch (er) {} e.preventDefault(); grip.style.background = "#cbd5e1"; });
   grip.addEventListener("pointermove", (e) => { if (!on) return;
     const rect = area.getBoundingClientRect(); area.style.height = clamp((e.clientY - grab - rect.top) / z()) + "px"; });
   const end = (e) => { if (!on) return; on = false; grip.style.background = "#e2e8f0";
     try { grip.releasePointerCapture(e.pointerId); } catch (er) {} save(); };
   grip.addEventListener("pointerup", end);
   grip.addEventListener("pointercancel", end);
   grip.addEventListener("dblclick", () => { area.style.height = clamp((window.innerHeight || 800) * 0.95) + "px"; save(); });
   return grip;
 },

 // ─── ビジュアルブラケットの実 DOM 構築 (両側トーナメント) ─────
 // ═══ 紙面ミラー・トーナメント表(承認案1+案3注釈): 印刷Excelと同じ紙式で描く ═══
 // ・実選手だけのレール(番号/氏名/所属)を左右に立て、山の罫線は SVG に一元計算(ズレ禁止)。
 //   線の再帰は reports.js buildSideLines と同一(両子=山join / 片子=長線延長 / 子なし=描かない)。
 // ・注釈: join線上に 未確定=「(1-3の勝者)」/ 進行中=「● 台N」/ 確定=勝者名。
 // ・組換UI: レールをタップ→相手をタップ→下部バーで確定(swap API)。変更/シードもバーから。
 // ・全て inline style + SVG属性(印刷ウィンドウへ innerHTML 移植してもクラスCSS欠落で崩れない)。
 _pbSel: null,      // 選択中 {event, g, pos, slot, name}
 _pbSel2: null,     // 入替相手
 _pbBlock: {},      // 種目→表示中タブ("0".."n" or "F"=決勝T)
 _pbRelinkSel: null,   // 罫線編集で選択中の1人目(送り元試合) {event, matchId, round, label}
 _pbRelinkSel2: null,  // 罫線編集の2人目(入替相手試合) {event, matchId, round, label}
 renderPaperBracket(bdata, opts) {
 if (A.spectatorOnly) opts = { ...opts, readOnly: true };
 opts = opts || {};
 const matches = bdata.matches || [];
 if (!matches.length) return h("div", { className: "empty-state" }, "試合データなし");
 const event = bdata.event;
 const ctx = (opts && opts.ctx) || {
   tournamentId: O.tournamentId, event,
   getRev: () => (O._bracketRev && O._bracketRev[event]),
   setRev: (rev) => { O._bracketRev = O._bracketRev || {}; if (rev) O._bracketRev[event] = rev; },
   reload: () => { if (typeof O._vbReload === "function") O._vbReload(); },
 };
 // 手動ロック(event_config[].bracket_locked): ロック中は閲覧のみ(解除ボタンはタブ行に出す)
 const cfgLocked = (() => { try {
   return !!(((typeof O._eventConfig === "function" && O._eventConfig()) || []).find(c => c && c.name === event) || {}).bracket_locked;
 } catch (e) { return false; } })();
 // 進行中(ongoing)の大会は編集不可(オーナー要望 2026-07-17): 対戦が始まった表の構造は動かさない。
 const isOngoing = !!(bdata.tournament && bdata.tournament.status === "ongoing");
 const editable = !bdata.preview && !opts.readOnly && opts.editable !== false && !cfgLocked && !isOngoing;
 const canLockToggle = !bdata.preview && !opts.readOnly && opts.editable !== false;
 const byRP = {};
 matches.forEach(m => { byRP[(m.bracket_round || 1) + "_" + (m.bracket_pos || 0)] = m; });
 // 罫線は next_match_id/next_slot という実配線(データ)を辿って描く(位置演算ではない)。
 // 「試合Xのslot(1|2)へ進出してくるのはどの試合か」の逆引きマップ(自由配線編集後も正しく動く)。
 const incomingOf = new Map();   // "matchId:slot" -> 試合
 matches.forEach(m => { if (m.next_match_id) incomingOf.set(m.next_match_id + ":" + (m.next_slot || 1), m); });
 // 幾何計算は共有モジュール TTBracketLayout(shared/bracket-layout.js)に集約。
 // 罫線座標・レール幅・通し番号の定義はそちらが正典(viewer/印刷と同一の山になる)。
 // SS大会(open種目)はＡ〜Ｄ4ブロック固定(抽選と同じ)。
 const _pbOpen = (() => { try {
   return !!(((typeof O._eventConfig === "function" && O._eventConfig()) || []).find(c => c && c.name === event) || {}).open;
 } catch (e) { return false; } })();
 // 管理画面のトーナメント表は「1列(単一方向)」で表示する(オーナー要望 2026-07-17)。
 // 全員を縦1列に並べ右へ勝ち上げる(両山=左右対称は廃止)。観戦/印刷/Excelは当面 両山のまま。
 const layout = TTBracketLayout.computeBracketLayout(matches, { open: _pbOpen, event, linear: true });
 if (!layout) return h("div", { className: "empty-state" }, "試合データなし");
 const { S, totalRounds, BL, nBlocks, blockRounds, isDbl, ROW_H, RAIL_W, W } = layout;
 const ADV_W = layout.ADV_W, sideR = layout.sideR;   // 罫線ドラッグ(登場回戦)用の列幅・片側列数
 const leafArr = layout.leaves;
 const lockOf = (lf) => {   // 現行と同義: 進行中 or 実選手同士の確定済みは編集不可
   const m = byRP["1_" + lf.pos]; if (!m) return false;
   const bothReal = m.player1_name && m.player2_name && m.player1_name !== "BYE" && m.player2_name !== "BYE";
   return m.status === "on_table" || (m.status === "completed" && bothReal);
 };
 const NSVG = "http://www.w3.org/2000/svg";
 const sline = (svg, x1, y1, x2, y2, wpx, color) => {
   const l = document.createElementNS(NSVG, "line");
   l.setAttribute("x1", x1); l.setAttribute("y1", y1);
   l.setAttribute("x2", x2); l.setAttribute("y2", y2);
   l.setAttribute("stroke", color || "#1f2937");
   l.setAttribute("stroke-width", wpx || 1.5);
   l.setAttribute("shape-rendering", "crispEdges");
   svg.appendChild(l);
 };
 const stext = (svg, x, y, txt, anchor, size, color, bold) => {
   const t = document.createElementNS(NSVG, "text");
   t.setAttribute("x", x); t.setAttribute("y", y);
   t.setAttribute("text-anchor", anchor || "start");
   t.setAttribute("font-size", size || 10.5);
   t.setAttribute("fill", color || "#6b7280");
   if (bold) t.setAttribute("font-weight", "700");
   t.setAttribute("font-family", "inherit");
   // 白フチ(袋文字)。自由配線で罫線が離れた場所を結ぶと縦線やラベルどうしが重なることがあるため、
   // 線の上に乗っても文字が読めるようにする(getBBoxを要らない軽量な対策)。
   t.setAttribute("paint-order", "stroke");
   t.setAttribute("stroke", "#fff");
   t.setAttribute("stroke-width", "3");
   t.setAttribute("stroke-linejoin", "round");
   t.textContent = txt;
   svg.appendChild(t);
 };
 // join線の注釈: 確定=勝者名 / 進行中=● 台N / 未確定=(回戦-番号の勝者)
 // ssMatch=true はスーパーシード戦(深い長線の選手が最初に戦う特殊な試合)として明示する。
 const annotate = (svg, mm, xa, xb, y, anchorSide, ssMatch) => {
   if (!mm) return;
   const x = anchorSide === "L" ? xa + 3 : anchorSide === "R" ? xb - 3 : Math.round((xa + xb) / 2);
   const anc = anchorSide === "L" ? "start" : anchorSide === "R" ? "end" : "middle";
   // 勝者名は bdata.matches[].result.winner_name(exportBracket形式)にネストされる。
   // 直接 winner_name を持つ呼び出し元があっても壊れないようフォールバックも見る。
   const winnerName = (mm.result && mm.result.winner_name) || mm.winner_name;
   if (mm.status === "completed" && winnerName && winnerName !== "BYE") {
     stext(svg, x, y - 4, winnerName, anc, 11.5, "#1f2937", true);
   } else if (mm.status === "on_table") {
     stext(svg, x, y - 4, "● 台" + (mm.table_no || "?"), anc, 10.5, "#c01526", true);
   } else if (ssMatch) {
     stext(svg, x, y - 4, "スーパーシード戦", anc, 10.5, "#92400e", true);
   } else {
     const lbl = (mm.bracket_round || 1) + "-" + (mm.match_no || ((mm.bracket_pos || 0) + 1));
     stext(svg, x, y - 4, "(" + lbl + "の勝者)", anc, 10.5, "#9ca3af");
   }
 };

 // 1ブロックを描く。rails=クリック対象のDOM(選択/検索で使う)
 const buildBlockEl = (b) => {
   const rails = [];
   const wrap = h("div", { style: { position: "relative", width: W + "px", flex: "0 0 auto", margin: "0 auto" } });
   const svg = document.createElementNS(NSVG, "svg");
   // ── 罫線編集(自由配線): 試合の進出先ハンドルをドラッグ、またはタップ2回で組み替える ──
   // ハンドル=「次の対戦(next_match_id/next_slot)を持つ試合」の中間点に置く丸印。ドラッグ先/
   // タップ2人目に選んだハンドルの試合が現在占めているslotへ、送り元の進出先を付け替える
   // (relinkBracketMatch: 既にそのslotにいる試合とswapされ、常に有効な木を保つ)。
   // 同じ回戦の試合どうしのみ対象(round_skipで拒否されるため、UI側でも最初から候補を絞る)。
   const handles = [];   // {match, x, y}
   const relinkLabel = (m) => (m.bracket_round || 1) + "-" + (m.match_no || ((m.bracket_pos || 0) + 1));
   const relinkHandle = (m, x, y) => {
     if (!editable || !state.relinkMode || !m || !m.next_match_id) return;
     handles.push({ match: m, x, y });
     const selected = (O._pbRelinkSel && O._pbRelinkSel.event === event && O._pbRelinkSel.matchId === m.id) ||
       (O._pbRelinkSel2 && O._pbRelinkSel2.event === event && O._pbRelinkSel2.matchId === m.id);
     const c = document.createElementNS(NSVG, "circle");
     c.setAttribute("cx", x); c.setAttribute("cy", y); c.setAttribute("r", selected ? 7.5 : 6);
     c.setAttribute("fill", selected ? "#d97706" : "#fff");
     c.setAttribute("stroke", "#d97706"); c.setAttribute("stroke-width", "2");
     c.style.cursor = "pointer";
     c.style.pointerEvents = "all";
     c.dataset.relinkHandle = "1";
     svg.appendChild(c);
     c.addEventListener("pointerdown", (ev) => startRelinkDrag(ev, m, x, y));
   };
   const nearestHandle = (x, y, exclude) => {
     let best = null, bestD = Infinity;
     handles.forEach(hd => {
       if (hd.match.id === exclude.id) return;
       if ((hd.match.bracket_round || 1) !== (exclude.bracket_round || 1)) return;
       const d = Math.hypot(hd.x - x, hd.y - y);
       if (d < bestD) { bestD = d; best = hd; }
     });
     return (best && bestD < 260) ? best : null;
   };
   // タップ/ドロップの両方がここに合流する: 1人目=選択 / 同じ人=解除 / 2人目=候補(まだAPIは呼ばず
   // 下部バーで最終確認)。ネイティブ confirm() は自動化検証を止め見た目もKTTAの他UIと不揃いなため
   // 使わない(既存の選手入替バーと同じ「下部固定バーで確認」方式に統一)。
   const selectForRelink = (m) => {
     if (O._pbRelinkSel && O._pbRelinkSel.event === event && O._pbRelinkSel.matchId === m.id) {
       O._pbClearRelink(); render(); return;
     }
     if (O._pbRelinkSel2 && O._pbRelinkSel2.event === event && O._pbRelinkSel2.matchId === m.id) {
       O._pbRelinkSel2 = null; render(); return;
     }
     if (O._pbRelinkSel && O._pbRelinkSel.event === event) {
       if (O._pbRelinkSel.round !== (m.bracket_round || 1)) {
         toast("同じ回戦の試合どうしのみ入れ替えできます", "err");
         return;
       }
       O._pbRelinkSel2 = { event, matchId: m.id, round: m.bracket_round || 1, label: relinkLabel(m), match: m };
     } else {
       O._pbRelinkSel = { event, matchId: m.id, round: m.bracket_round || 1, label: relinkLabel(m), match: m };
       O._pbRelinkSel2 = null;
     }
     render();
   };
   const startRelinkDrag = (ev, m, x0, y0) => {
     ev.preventDefault(); ev.stopPropagation();
     const startClientX = ev.clientX, startClientY = ev.clientY;
     let moved = false;
     const ghost = document.createElementNS(NSVG, "line");
     ghost.setAttribute("x1", x0); ghost.setAttribute("y1", y0);
     ghost.setAttribute("x2", x0); ghost.setAttribute("y2", y0);
     ghost.setAttribute("stroke", "#d97706"); ghost.setAttribute("stroke-width", "2");
     ghost.setAttribute("stroke-dasharray", "4,3");
     ghost.style.pointerEvents = "none";
     svg.appendChild(ghost);
     const toSvgXY = (clientX, clientY) => {
       const r = svg.getBoundingClientRect();
       const vb = svg.viewBox.baseVal;
       return { x: (clientX - r.left) * (vb.width / r.width), y: (clientY - r.top) * (vb.height / r.height) };
     };
     const onMove = (e) => {
       if (Math.abs(e.clientX - startClientX) > 4 || Math.abs(e.clientY - startClientY) > 4) moved = true;
       const p = toSvgXY(e.clientX, e.clientY);
       ghost.setAttribute("x2", p.x); ghost.setAttribute("y2", p.y);
     };
     const onUp = (e) => {
       document.removeEventListener("pointermove", onMove);
       document.removeEventListener("pointerup", onUp);
       ghost.remove();
       if (!moved) { selectForRelink(m); return; }
       const p = toSvgXY(e.clientX, e.clientY);
       const target = nearestHandle(p.x, p.y, m);
       if (target) {
         // ドラッグは1操作で両方確定: 送り元→ドロップ先をそのまま選択状態にしてバー表示
         O._pbRelinkSel = { event, matchId: m.id, round: m.bracket_round || 1, label: relinkLabel(m), match: m };
         O._pbRelinkSel2 = { event, matchId: target.match.id, round: target.match.bracket_round || 1, label: relinkLabel(target.match), match: target.match };
         render();
       }
     };
     document.addEventListener("pointermove", onMove);
     document.addEventListener("pointerup", onUp);
   };
   // レール位置・罫線座標・join(注釈/ハンドルのアンカー)は共有レイアウトから取る。
   const blk = layout.blocks[b];
   blk.rails.forEach(r => rails.push(r));
   const H = blk.height;
   wrap.style.height = H + "px";
   svg.setAttribute("width", W); svg.setAttribute("height", H);
   svg.setAttribute("viewBox", "0 0 " + W + " " + H);
   Object.assign(svg.style, { position: "absolute", left: 0, top: 0, pointerEvents: "none" });
   wrap.appendChild(svg);
   // レール(番号/氏名/所属)+下罫線。ダブルス/団体は2行(上=番号+ペア名/下=所属)で見切れを防ぐ。
   // 選択ハイライトはここでは塗らず refreshSel()(全再描画なし・スクロール保持)が担当する。
   rails.forEach(r => {
     const isL = r.side === "L";
     const lf = r.leaf;
     const played = lockOf(lf);   // 進行済み(確定/試合中)の目印。ブロックはしない(確定時にforce確認)
     const noEl = h("span", { style: { fontSize: "11px", color: "#6b7280", minWidth: "22px",
       textAlign: "right", fontVariantNumeric: "tabular-nums", flex: "0 0 auto" } }, String(lf.no));
     const nameEl = h("span", { style: { fontWeight: 700, fontSize: isDbl ? "12.5px" : "13px",
       overflow: "hidden", textOverflow: "ellipsis" } }, lf.name);
     const teamEl = h("span", { style: { fontSize: "10.5px", color: "#6b7280",
       overflow: "hidden", textOverflow: "ellipsis" } }, lf.team);
     const content = isDbl
       ? [h("div", { style: { display: "flex", gap: "6px", alignItems: "baseline", overflow: "hidden",
             flexDirection: isL ? "row" : "row-reverse" } }, noEl, nameEl),
          h("div", { style: { paddingLeft: isL ? "28px" : "0", paddingRight: isL ? "0" : "28px", overflow: "hidden" } }, teamEl)]
       : [noEl, nameEl, teamEl];
     const div = h("div", {
       title: editable ? (played ? "進行済みの試合の選手(入替は確認つきで可能)" : "クリックで選択(2人選ぶと入れ替え)") : (cfgLocked ? "手動ロック中(タブ行のロックボタンで解除)" : ""),
       style: {
         // 高さはクリック領域確保のためレール一杯。border-box+paddingBottomで
         // 文字下端を罫線(y0+ROW_H-9)の1px上に固定する(ダブルス2行でも線の下に落ちない)。
         position: "absolute", top: r.y0 + "px", height: (ROW_H - 2) + "px",
         boxSizing: "border-box",
         left: isL ? "8px" : (W - RAIL_W) + "px", width: (RAIL_W - 8) + "px",
         display: "flex", gap: isDbl ? "1px" : "6px",
         flexDirection: isDbl ? "column" : (isL ? "row" : "row-reverse"),
         alignItems: isDbl ? "stretch" : "flex-end",
         // 氏名(番号・名前・所属)は罫線の外側=名前を書き始める側に揃える(オーナー要望 2026-07-17)。
         // 左山は左端・右山は右端(row-reverse により flex-start が右端になる)。
         justifyContent: "flex-start",
         textAlign: isL ? "left" : "right",
         cursor: (editable || (opts && opts.onLeafTap)) ? "pointer" : "default",
         opacity: 1,
         // 白フチ(袋文字)で氏名の下の罫線を消す=「氏名→罫線→接続」の並び(罫線の上に浮かせない)。
         textShadow: "0 0 3px #fff, 0 0 3px #fff, 0 0 2px #fff, 0 0 2px #fff",
         paddingBottom: "6px",
         outlineOffset: "-1px", borderRadius: "4px", overflow: "hidden", whiteSpace: "nowrap",
       },
       // onLeafTap(統合エディタ 2026-07-18): 指定時は従来の2タップ入替ではなく、呼び出し側の
       // 選手選択モーダルに委ねる(readOnly表示でもタップは有効=プレビュー中も編集できる)。
       onClick: (opts && opts.onLeafTap) ? (() => opts.onLeafTap(lf))
         : (editable ? (() => O._pbTap(ctx, lf, false)) : undefined),
       onMouseenter: editable ? ((e) => {
         const d = e.currentTarget;
         if (d.dataset.pbSel !== "1") d.style.background = "#f3f4f6";
         if (O._pbSel && O._pbSel.event === event && String(O._pbSel.g) !== d.dataset.pbG && !d.querySelector(".pb-swaphint")) {
           const s2 = document.createElement("span");
           s2.className = "pb-swaphint"; s2.textContent = "\u21c4";
           Object.assign(s2.style, { marginLeft: "4px", color: "#d97706", fontWeight: "800", flex: "0 0 auto" });
           d.appendChild(s2);
         }
       }) : undefined,
       onMouseleave: editable ? ((e) => {
         const d = e.currentTarget;
         if (d.dataset.pbSel !== "1") d.style.background = "transparent";
         const hint = d.querySelector(".pb-swaphint"); if (hint) hint.remove();
       }) : undefined,
     }, ...content);
     div.dataset.pbG = r.g;
     wrap.appendChild(div);
   });
   // 罫線: 共有レイアウトが実配線(next_match_id/next_slot)を辿って算出した座標をそのまま描く。
   // 線を全部先に引き、注釈・ハンドルを後から重ねる(テキストが常に線の上=白フチと併せ可読性確保)。
   blk.segments.forEach(sg => sline(svg, sg.x1, sg.y1, sg.x2, sg.y2, sg.w));
   blk.joins.forEach(j => {
     const mm = j.match;
     if (j.kind === "blockFinal") {
       const finalWinnerName = (mm.result && mm.result.winner_name) || mm.winner_name;
       // linear(1列)は決勝も右への合流(anchorSide:"L")なので、優勝表記を決勝線の右端に置く。
       // 両山は従来どおり中央(anchorSide:"C")。
       const isLin = j.anchorSide === "L";
       if (isLin) {
         if (mm.status === "completed" && finalWinnerName && finalWinnerName !== "BYE") {
           stext(svg, j.xb + 6, j.y - 5, "優勝 " + finalWinnerName, "start", 12, "#c01526", true);
         } else {
           annotate(svg, mm, j.xb + 6, j.xb + 6, j.y, "L", j.ss);
         }
       } else if (mm.status === "completed" && finalWinnerName && finalWinnerName !== "BYE") {
         stext(svg, Math.round((j.xa + j.xb) / 2), j.y - 5,
           (nBlocks === 1 ? "優勝 " : "") + finalWinnerName, "middle", 12, "#c01526", true);
       } else {
         annotate(svg, mm, j.xa, j.xb, j.y, "C", j.ss);
       }
     } else {
       annotate(svg, mm, j.xa, j.xb, j.y, j.anchorSide, j.ss);
       if (j.handle) relinkHandle(mm, j.handle.x, j.handle.y);
     }
   });
   // ── 罫線ドラッグ(スーパーシードの大罫線を直接ひく): 各選手の罫線の内端に丸つまみを置き、
   // 中央方向へドラッグ→ADV_W(1回戦=1列)刻みでスナップ→放すと登場回戦を設定(位置保持で再構築)。
   // relinkMode(進出先の組み替え)中は出さない(操作の衝突回避)。オーナー要望 2026-07-17。
   // opts.seedDrag: 読取専用ビュー(統合エディタ「表を編集」)でも、シードドラッグのつまみだけは出す。
   // ドラッグ→登場回戦は _applySeedRound がシート(下書き)に配線され、押し出しは未配置トレイに見える。
   if ((editable || (opts && opts.seedDrag)) && !state.relinkMode && ADV_W > 0) {
     const maxR = Math.max(1, Math.min(6, blockRounds));   // 登場回戦の上限(このブロックの決勝まで)
     const baseX = (side) => side === "L" ? RAIL_W : W - RAIL_W;
     const endX = (side, R) => side === "L" ? baseX(side) + (R - 1) * ADV_W : baseX(side) - (R - 1) * ADV_W;
     const roundFromX = (side, x) => {
       const dx = side === "L" ? (x - baseX(side)) : (baseX(side) - x);
       return Math.max(1, Math.min(maxR, Math.round(dx / ADV_W) + 1));
     };
     const toSvgXY = (clientX, clientY) => {
       const rc = svg.getBoundingClientRect(), vb = svg.viewBox.baseVal;
       return { x: (clientX - rc.left) * (vb.width / rc.width), y: (clientY - rc.top) * (vb.height / rc.height) };
     };
     blk.rails.forEach(r => {
       const lf = r.leaf; if (!lf || !lf.eid) return;
       const curR = Math.max(1, parseInt(lf.entry_round) || 1);
       // 通常(1回戦)のつまみは選手名DOMの右端と重なるため、進出列側へ8pxずらして掴めるようにする。
       const gx = curR <= 1 ? (r.side === "L" ? baseX("L") + 8 : baseX("R") - 8) : endX(r.side, Math.min(curR, maxR));
       const gy = r.lineY;
       const grip = document.createElementNS(NSVG, "circle");
       grip.setAttribute("cx", gx); grip.setAttribute("cy", gy); grip.setAttribute("r", 5.5);
       grip.setAttribute("fill", curR > 1 ? "#92400e" : "#fff");
       grip.setAttribute("stroke", "#92400e"); grip.setAttribute("stroke-width", "2");
       grip.style.cursor = "ew-resize"; grip.style.pointerEvents = "all";
       grip.dataset.seedGrip = "1";
       const title = document.createElementNS(NSVG, "title");
       title.textContent = "ドラッグで登場回戦を変更(右へ=後の回戦から/スーパーシードの大罫線)";
       grip.appendChild(title);
       grip.addEventListener("pointerdown", (ev) => {
         ev.preventDefault(); ev.stopPropagation();
         let moved = false;
         const ghost = document.createElementNS(NSVG, "line");
         ghost.setAttribute("x1", baseX(r.side)); ghost.setAttribute("y1", gy);
         ghost.setAttribute("x2", gx); ghost.setAttribute("y2", gy);
         ghost.setAttribute("stroke", "#92400e"); ghost.setAttribute("stroke-width", "3");
         ghost.setAttribute("stroke-dasharray", "5,3"); ghost.style.pointerEvents = "none";
         svg.appendChild(ghost);
         const lbl = document.createElementNS(NSVG, "text");
         lbl.setAttribute("y", gy - 8); lbl.setAttribute("font-size", "11"); lbl.setAttribute("font-weight", "700");
         lbl.setAttribute("fill", "#92400e"); lbl.setAttribute("paint-order", "stroke");
         lbl.setAttribute("stroke", "#fff"); lbl.setAttribute("stroke-width", "3"); lbl.style.pointerEvents = "none";
         svg.appendChild(lbl);
         let targetR = curR;
         const onMove = (e) => {
           moved = true;
           const p = toSvgXY(e.clientX, e.clientY);
           targetR = roundFromX(r.side, p.x);
           const ex = endX(r.side, targetR);
           ghost.setAttribute("x2", ex);
           lbl.setAttribute("x", r.side === "L" ? ex + 4 : ex - 4);
           lbl.setAttribute("text-anchor", r.side === "L" ? "start" : "end");
           lbl.textContent = targetR <= 1 ? "通常(1回戦から)" : targetR + "回戦から" + (targetR >= 3 ? "(SS)" : "");
         };
         const onUp = () => {
           document.removeEventListener("pointermove", onMove);
           document.removeEventListener("pointerup", onUp);
           ghost.remove(); lbl.remove();
           if (moved && targetR !== curR) O._applySeedRound(ctx, lf.eid, targetR);
         };
         document.addEventListener("pointermove", onMove);
         document.addEventListener("pointerup", onUp);
       });
       svg.appendChild(grip);
     });
   }
   return { wrap, rails };
 };

 // 決勝T(複数ブロック時の下段: 準決勝・決勝)
 const buildFinalsEl = () => {
   const box = h("div", { style: { display: "flex", gap: "18px", alignItems: "center",
     flexWrap: "wrap", padding: "14px 6px" } });
   // 決勝の形式は固定: 準決勝=Ａ優勝×Ｂ優勝 / Ｃ優勝×Ｄ優勝 → その勝者同士が決勝(抽選なし)
   box.appendChild(h("div", { style: { flexBasis: "100%", fontSize: "12.5px", color: "#374151",
     padding: "7px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "7px" } },
     h("b", {}, "決勝トーナメントは固定: "), "準決勝=Ａブロック優勝×Ｂブロック優勝 / Ｃブロック優勝×Ｄブロック優勝 → 勝者同士が決勝(抽選・入替はありません)"));
   const blockName = (i) => String.fromCharCode(0xFF21 + i) + "ブロック";
   for (let r = blockRounds + 1; r <= totalRounds; r++) {
     const cnt = S / Math.pow(2, r);
     const col = h("div", { style: { display: "flex", flexDirection: "column", gap: "10px", minWidth: "230px" } });
     col.appendChild(h("div", { style: { fontSize: "12px", fontWeight: 700, color: "#6b7280",
       borderBottom: "1px solid #d6d3ce", paddingBottom: "4px" } },
       cnt === 1 ? "決勝" : cnt === 2 ? "準決勝" : cnt === 4 ? "準々決勝" : (r + "回戦")));
     for (let q = 0; q < cnt; q++) {
       const mm = byRP[r + "_" + q];
       const feed = (k) => {   // 対戦者名: 未確定なら供給元(ブロック勝者/前戦勝者)を注釈。
         // next_match_id/next_slot の実配線をincomingOfで逆引きする(位置演算ではない=
         // 自由配線編集後も正しい供給元を指す)。
         const nm = k === 1 ? (mm && mm.player1_name) : (mm && mm.player2_name);
         if (nm && nm !== "BYE") return h("span", { style: { fontWeight: 700, fontSize: "13.5px" } }, nm);
         const src = mm ? incomingOf.get(mm.id + ":" + k) : null;
         const label = !src ? "(未定)"
           : r === blockRounds + 1 ? (blockName(src.bracket_pos || 0) + "優勝")
           : "(" + src.bracket_round + "-" + (src.match_no || ((src.bracket_pos || 0) + 1)) + "の勝者)";
         return h("span", { style: { color: "#9ca3af", fontSize: "12.5px" } }, label);
       };
       const mmWinnerName = mm && ((mm.result && mm.result.winner_name) || mm.winner_name);
       const done = mm && mm.status === "completed" && mmWinnerName && mmWinnerName !== "BYE";
       col.appendChild(h("div", { style: { border: "1.5px solid " + (mm && mm.status === "on_table" ? "#c01526" : "#d6d3ce"),
         borderRadius: "8px", padding: "8px 12px", background: "#fff" } },
         h("div", { style: { fontSize: "10.5px", color: "#6b7280", marginBottom: "2px" } },
           r + "-" + (q + 1) + (mm && mm.status === "on_table" ? "　● 台" + (mm.table_no || "?") : "")),
         h("div", {}, feed(1)),
         h("div", { style: { borderTop: "1px dashed #e2e0db", margin: "3px 0" } }),
         h("div", {}, feed(2)),
         done ? h("div", { style: { fontSize: "11.5px", color: "#c01526", fontWeight: 700,
           textAlign: "right", marginTop: "2px" } },
           "勝者 " + mmWinnerName + "　" + (mm.result ? (mm.result.winner_sets + "-" + mm.result.loser_sets) : "")) : null,
       ));
     }
     box.appendChild(col);
   }
   return box;
 };

 // ── 組立: タブ(Ａ〜/決勝T)+検索+ブロック紙面+選択バー ──
 const root = h("div", {});
 const state = { tab: (O._pbBlock[event] != null ? O._pbBlock[event] : 0), relinkMode: false };
 if (nBlocks === 1) state.tab = 0;
 const blockRange = (b) => {   // タブ表示用: ブロック内の通し番号範囲
   let lo = null, hi = null;
   for (let g = b * BL; g < (b + 1) * BL; g++) { const lf = leafArr[g]; if (lf) { if (lo == null) lo = lf.no; hi = lf.no; } }
   return lo == null ? "" : (lo + "-" + hi);
 };
 const render = () => {
   root.replaceChildren();
   const bar = h("div", { style: { display: "flex", gap: "6px", alignItems: "center",
     flexWrap: "wrap", margin: "2px 0 10px" } });
   if (nBlocks > 1) {
     for (let b = 0; b < nBlocks; b++) {
       const on = state.tab === b;
       bar.appendChild(h("button", { className: "btn btn-sm",
         style: { fontWeight: 700, background: on ? "#1f2937" : "#fff",
           color: on ? "#fff" : "#6b7280", border: "1px solid " + (on ? "#1f2937" : "#d6d3ce") },
         onClick: () => { state.tab = b; O._pbBlock[event] = b; render(); } },
         String.fromCharCode(0xFF21 + b) + " ",
         h("span", { style: { fontWeight: 400, fontSize: "11px" } }, blockRange(b))));
     }
     const onF = state.tab === "F";
     bar.appendChild(h("button", { className: "btn btn-sm",
       style: { fontWeight: 700, background: onF ? "#1f2937" : "#fff",
         color: onF ? "#fff" : "#6b7280", border: "1px solid " + (onF ? "#1f2937" : "#d6d3ce") },
       onClick: () => { state.tab = "F"; O._pbBlock[event] = "F"; render(); } }, "決勝T"));
   }
   if (canLockToggle) {
     bar.appendChild(h("button", { className: "btn btn-sm btn-ghost", title: "構造チェック: 全員1回配置・登場回戦の区画・進出リンク・決勝固定ペアを機械検証",
       onClick: () => O._structCheck(event, ctx.tournamentId) }, "✓構造"));
     bar.appendChild(h("button", { className: "btn btn-sm btn-ghost", title: "直前の編集(入替/変更)や結果を1つ取り消す(統合Undo)",
       onClick: async () => {
         if (!confirm("直前の操作(入替/枠変更/結果)を1つ取り消します。よろしいですか？")) return;
         const r = await api.post(`/api/tournaments/${ctx.tournamentId}/undo`, { event });
         if (r && r.error) return toast(r.error, "err");
         toast("直前の操作を取り消しました", "ok");
         O._pbClear(); ctx.reload();
       } }, "↶ 取消"));
     bar.appendChild(h("button", {
       className: "btn btn-sm" + (cfgLocked ? "" : " btn-ghost"),
       style: cfgLocked ? { background: "#b45309", color: "#fff", fontWeight: 700 } : {},
       title: cfgLocked ? "この種目は編集ロック中(クリックで解除)" : "この種目の表を編集ロックする(入替・編集を禁止)",
       onClick: async () => {
         if (!cfgLocked && !confirm("この種目の表をロックします。解除するまで入替・編集はできません。よろしいですか？")) return;
         const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/lock`, { event, locked: !cfgLocked });
         if (r && r.error) return toast(r.error, "err");
         toast(!cfgLocked ? "表をロックしました(編集不可)" : "ロックを解除しました(編集可)", "ok");
         O._pbClear();
         ctx.reload();
       } }, cfgLocked ? "ロック中(解除)" : "ロック"));
   }
   if (editable) {
     bar.appendChild(h("button", {
       className: "btn btn-sm" + (state.relinkMode ? "" : " btn-ghost"),
       style: state.relinkMode ? { background: "#b45309", color: "#fff", fontWeight: 700 } : {},
       title: "罫線編集(上級): 勝ち上がり先(進出先)そのものを組み替える。表の形が変わります。単に選手2人を入れ替えたいだけなら、この機能ではなく大会運営モードで選手を2人タップしてください。",
       onClick: () => {
         const entering = !state.relinkMode;
         state.relinkMode = entering; O._pbClear(); O._pbClearRelink();
         if (entering) toast("罫線編集=勝ち上がり先の組み替え(表の形が変わります)", "err");
         render();
       },
     }, state.relinkMode ? "罫線編集中(終了)" : "罫線編集(上級)"));
   }
   if (editable) {
     const si = h("input", { className: "input", placeholder: "選手名・チーム・番号で探す",
       style: { marginLeft: "auto", width: "220px", fontSize: "12.5px", padding: "6px 10px" } });
     si.addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(si.value); });
     si.addEventListener("input", () => { clearTimeout(si._t); si._t = setTimeout(() => doSearch(si.value), 350); });
     bar.appendChild(si);
   }
   root.appendChild(bar);
   const area = h("div", { style: { overflowX: "auto", paddingBottom: "4px" } });
   if (state.tab === "F") area.appendChild(buildFinalsEl());
   else {
     const bb = Math.min(parseInt(state.tab) || 0, nBlocks - 1);
     const { wrap } = buildBlockEl(bb);
     area.appendChild(wrap);
   }
   root.appendChild(area);
   // 選択バーの器(中身は renderBar が担当。タップ時は全再描画せずスクロール位置を保つ)
   root.appendChild(selBox);
   renderBar();
   refreshSel();
   root.appendChild(relinkBox);
   renderRelinkBar();
 };
 // 選択ハイライトをその場で塗り直す(再描画なし=横スクロール位置が飛ばない)
 const refreshSel = () => {
   root.querySelectorAll("[data-pb-g]").forEach(d => {
     const g = parseInt(d.dataset.pbG);
     const selA = O._pbSel && O._pbSel.event === event && O._pbSel.g === g;
     const selB = O._pbSel2 && O._pbSel2.event === event && O._pbSel2.g === g;
     d.dataset.pbSel = (selA || selB) ? "1" : "0";
     d.style.background = (selA || selB) ? "#fff7e6" : "transparent";
     d.style.outline = selA ? "2px solid #d97706" : (selB ? "2px dashed #d97706" : "none");
   });
 };
 // 罫線編集の確定バー(選手入替バーと同型・下部固定)。ネイティブ confirm() は使わず、ここで
 // 「入れ替える/強制的に入れ替える/やめる」を出す(自動化検証を止めない・見た目も既存UIと統一)。
 const relinkBox = h("div", {});
 const doRelink = async (matchA, matchB, force) => {
   O._pbRelinkNeedsForce = null;
   try {
     const payload = { event, match_id: matchA.id, target_match_id: matchB.next_match_id, target_slot: matchB.next_slot, base_rev: ctx.getRev() };
     if (force) payload.force = true;
     const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/relink`, payload);
     if (r && r.needs_force) {
       const aff = (r.affected && r.affected.length) ? "影響する試合: " + r.affected.join("、") : "";
       O._pbRelinkNeedsForce = [r.error || "確定済みの試合を巻き込みます。", aff].filter(Boolean).join(" ");
       renderRelinkBar(); return;
     }
     if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); O._pbClearRelink(); ctx.reload(); return; }
     if (r && r.error) { toast(r.error, "err"); O._pbClearRelink(); render(); return; }
     if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
     toast(r.unchanged ? "変更ありません(既に同じ組み合わせです)" : "対戦相手を入れ替えました", "ok");
     O._pbClearRelink();
     ctx.reload();
   } catch (e) { toast("入れ替えに失敗しました: " + (e.message || e), "err"); O._pbClearRelink(); render(); }
 };
 const renderRelinkBar = () => {
   relinkBox.replaceChildren();
   if (O._pbRelinkKeyH) { document.removeEventListener("keydown", O._pbRelinkKeyH); O._pbRelinkKeyH = null; }
   if (!(editable && state.relinkMode && O._pbRelinkSel && O._pbRelinkSel.event === event)) return;
   const s1 = O._pbRelinkSel, s2 = O._pbRelinkSel2;
   O._pbRelinkKeyH = (ev) => {
     if (ev.key === "Escape") { O._pbClearRelink(); render(); }
     else if (ev.key === "Enter" && s2) { ev.preventDefault(); doRelink(s1.match, s2.match, !!O._pbRelinkNeedsForce); }
   };
   document.addEventListener("keydown", O._pbRelinkKeyH);
   const needsForce = O._pbRelinkNeedsForce;
   relinkBox.appendChild(h("div", { style: { position: "sticky", bottom: "8px", marginTop: "10px",
     background: "#fff", border: "1.5px solid #d97706", borderRadius: "10px",
     padding: "10px 14px", display: "flex", alignItems: "center", gap: "10px",
     flexWrap: "wrap", boxShadow: "0 10px 26px -12px rgba(120,80,0,.3)", zIndex: 5 } },
     // 常時警告: 自由配線は「勝ち上がり先」の組み替え=表の形が変わる。選手の入れ替えとは別物。
     h("div", { style: { flexBasis: "100%", fontSize: "12px", color: "#9a3412", fontWeight: 700,
       background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: "7px", padding: "6px 9px" } },
       "⚠ これは勝ち上がり先(進出先)の組み替えです。2試合の勝者の進む先が入れ替わり、表の形が変わります。単に選手2人を入れ替えたいだけなら「やめる」→罫線編集を終了→選手を2人タップしてください。"),
     h("span", { style: { fontWeight: 700, fontSize: "13px" } }, s1.label + "の進出先"),
     h("span", { style: { color: "#d97706", fontWeight: 800 } }, "⇄"),
     s2 ? h("span", { style: { fontWeight: 700, fontSize: "13px" } }, s2.label + "の進出先")
        : h("span", { style: { color: "#6b7280", fontSize: "12.5px" } }, "入れ替える相手(同じ回戦)の丸印をタップ…(Escで解除)"),
     s2 ? h("span", { className: "text-xs text-sub" }, "Enterで確定 / Escで解除") : null,
     needsForce ? h("div", { style: { flexBasis: "100%", fontSize: "12.5px", color: "#c01526", fontWeight: 700 } }, needsForce) : null,
     h("span", { style: { flex: "1 0 auto" } }),
     s2 ? h("button", { className: "btn btn-sm", style: { background: needsForce ? "#c01526" : "#d97706", color: "#fff", fontWeight: 700 },
       onClick: () => doRelink(s1.match, s2.match, !!needsForce) }, needsForce ? "強制的に入れ替える" : "入れ替える") : null,
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => { O._pbClearRelink(); render(); } }, "やめる"),
   ));
 };
 O._pbClearRelink = () => {
   O._pbRelinkSel = null; O._pbRelinkSel2 = null; O._pbRelinkNeedsForce = null;
   if (O._pbRelinkKeyH) { document.removeEventListener("keydown", O._pbRelinkKeyH); O._pbRelinkKeyH = null; }
 };
 const selBox = h("div", {});
 const renderBar = () => {
   selBox.replaceChildren();
   // キーボード: Enter=入れ替える / Esc=やめる(選択中のみ張る・毎回張り替え)
   if (O._pbKeyH) { document.removeEventListener("keydown", O._pbKeyH); O._pbKeyH = null; }
   if (editable && O._pbSel && O._pbSel.event === event) {
     O._pbKeyH = (ev) => {
       if (ev.key === "Escape") { O._pbClear(); renderBar(); refreshSel(); }
       else if (ev.key === "Enter" && O._pbSel2) { ev.preventDefault(); O._pbSwap(ctx); }
     };
     document.addEventListener("keydown", O._pbKeyH);
   }
   if (!(editable && O._pbSel && O._pbSel.event === event)) return;
   const s1 = O._pbSel, s2 = O._pbSel2;
   const who = (s) => s.no + " " + s.name + (s.team ? "（" + s.team + "）" : "");
   selBox.appendChild(h("div", { style: { position: "sticky", bottom: "8px", marginTop: "10px",
     background: "#fff", border: "1.5px solid #d97706", borderRadius: "10px",
     padding: "10px 14px", display: "flex", alignItems: "center", gap: "10px",
     flexWrap: "wrap", boxShadow: "0 10px 26px -12px rgba(120,80,0,.3)", zIndex: 5 } },
     h("span", { style: { fontWeight: 700, fontSize: "13px" } }, who(s1)),
     h("span", { style: { color: "#d97706", fontWeight: 800 } }, "⇄"),
     s2 ? h("span", { style: { fontWeight: 700, fontSize: "13px" } }, who(s2))
        : h("span", { style: { color: "#6b7280", fontSize: "12.5px" } }, "入れ替える相手をクリック…（別ブロックでも可・Escで解除）"),
     s2 ? h("span", { className: "text-xs text-sub" }, "Enterで確定 / Escで解除") : null,
     h("span", { style: { flex: "1 0 auto" } }),
     s2 ? h("button", { className: "btn btn-sm", style: { background: "#c01526", color: "#fff", fontWeight: 700 },
       onClick: () => O._pbSwap(ctx) }, "入れ替える") : null,
     !s2 ? h("button", { className: "btn btn-sm btn-ghost",
       onClick: () => { const s = O._pbSel; O._pbClear(); renderBar(); refreshSel(); O._editSlot(ctx, s.pos, s.slot, s.name || ""); } }, "この枠を変更…") : null,
     (!s2 && s1.eid) ? h("button", { className: "btn btn-sm", style: { background: "#92400e", color: "#fff", fontWeight: 700 },
       title: "この選手を何回戦から登場させるか指定します。3回戦から等にすると、その場で大きい罫線(スーパーシード)が引かれます(再生成なし)",
       onClick: () => { const s = O._pbSel; O._pbClear(); renderBar(); refreshSel(); O._seedMenu(ctx, s.eid, s.name); } }, "シード・登場回戦（大罫線）") : null,
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => { O._pbClear(); renderBar(); refreshSel(); } }, "やめる"),
   ));
 };
 // タップ選択の反映もその場更新(全再描画しない)
 O._pbSelUpdate = () => { refreshSel(); renderBar(); };
 const doSearch = (q) => {
   q = String(q || "").trim();
   if (!q) return;
   const hit = leafArr.find(lf => lf && (String(lf.no) === q || lf.name.includes(q) || (lf.team || "").includes(q)));
   if (!hit) { toast("見つかりません: " + q, "err"); return; }
   const b = Math.floor((2 * hit.pos + (hit.slot - 1)) / BL);
   if (nBlocks > 1 && state.tab !== b) { state.tab = b; O._pbBlock[event] = b; render(); }
   requestAnimationFrame(() => {
     const tEl = root.querySelector('[data-pb-g="' + (2 * hit.pos + (hit.slot - 1)) + '"]');
     if (tEl) {
       tEl.scrollIntoView({ block: "center", behavior: "smooth" });
       const prev = tEl.style.outline;
       tEl.style.outline = "2px solid #c01526";
       setTimeout(() => { tEl.style.outline = prev; }, 1600);
     }
   });
 };
 O._pbRender = render;   // タップ選択後の再描画フック(直近の描画が優先)
 render();
 return root;
 },
 // 生成/抽選後の構造チェック(バリデータ)。OK=要約トースト / 問題=block一覧をアラート。
 async _structCheck(event, tid) {
   try {
     const v = await api.get(`/api/tournaments/${tid || O.tournamentId}/bracket/validate?event=${encodeURIComponent(event)}`);
     if (!v || v.error) return;
     if (v.ok) {
       const s = v.summary || {};
       toast("構造チェックOK: 選手" + s.players + "名/" + s.size + "枠" +
         (s.ss_ok ? " ・登場回戦" + s.ss_ok + "名成立" : "") +
         (s.finals_fixed ? " ・決勝=Ａ×Ｂ/Ｃ×Ｄ固定" : "") +
         (s.unplaced ? " ・未配置" + s.unplaced + "名(申込一覧で確認)" : ""), "ok");
     } else {
       alert("トーナメント表の構造チェックで問題が見つかりました:" + String.fromCharCode(10, 10) +
         (v.issues || []).filter(i => i.level === "block").slice(0, 12).map(i => "・" + i.msg).join(String.fromCharCode(10)));
     }
     return v;
   } catch (e) {}
 },

 // 紙面ミラーのタップ選択: 1人目=選択 / 同じ人=解除 / 2人目=入替相手
 _pbTap(ctx, lf, locked) {
   if (locked) { toast("この選手は進行中/確定済みの試合のため動かせません", "err"); return; }
   const g = 2 * lf.pos + (lf.slot - 1);
   const cur = { event: ctx.event, g, pos: lf.pos, slot: lf.slot, name: lf.name, team: lf.team, no: lf.no, eid: lf.eid };
   if (O._pbSel && O._pbSel.event === ctx.event && O._pbSel.g === g) { O._pbClear(); }
   else if (O._pbSel && O._pbSel.event === ctx.event) {
     if (O._pbSel2 && O._pbSel2.g === g) { O._pbSel2 = null; }   // 同じ2人目を再タップ=選択解除
     else {
       // 2人目をクリックした時点で入れ替え成立(オーナー要望 2026-07-17): 確認ボタンを待たず即実行。
       O._pbSel2 = cur;
       if (typeof O._pbSelUpdate === "function") O._pbSelUpdate();
       O._pbSwap(ctx);
       return;
     }
   } else { O._pbSel = cur; O._pbSel2 = null; }
   // その場更新(スクロール位置を保つ)。無ければ従来の全再描画にフォールバック。
   if (typeof O._pbSelUpdate === "function") O._pbSelUpdate();
   else if (typeof O._pbRender === "function") O._pbRender();
 },
 _pbClear() {
   O._pbSel = null; O._pbSel2 = null;
   if (O._pbKeyH) { document.removeEventListener("keydown", O._pbKeyH); O._pbKeyH = null; }
 },
 async _pbSwap(ctx) {
   const a = O._pbSel, b = O._pbSel2;
   if (!a || !b) return;
   try {
     const payload = { event: ctx.event, a: { pos: a.pos, slot: a.slot }, b: { pos: b.pos, slot: b.slot }, base_rev: ctx.getRev() };
     let r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/swap`, payload);
     if (r && r.needs_force) {
       if (!confirm(r.error + "\n\n続行しますか？")) return;
       r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/swap`, Object.assign({ force: true }, payload));
     }
     if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); O._pbClear(); ctx.reload(); return; }
     if (r && r.error) return toast(r.error, "err");
     if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
     O._pbClear();
     toast(`No.${a.no}「${a.name}」⇄ No.${b.no}「${b.name}」を入れ替えました`, "ok");
     // 近接警告の再チェック(同チーム/同支部が10番以内)
     try {
       const px = await api.get(`/api/tournaments/${ctx.tournamentId}/bracket/proximity?event=${encodeURIComponent(ctx.event)}`);
       if (px && px.count) toast(`近接警告 ${px.count}件: 同チーム/同支部が10番以内にあります(抽選ウィザードで詳細)`, "err");
     } catch (e) {}
     ctx.reload();
   } catch (e) { toast("入れ替えに失敗しました: " + (e.message || e), "err"); }
 },


 // ドラッグ&ドロップで1回戦の選手位置を入れ替え
 // ★ シードにする: 登場回戦(2回戦から/3回戦から…)を選んで紙どおり配置(set-seed-round)。
 _seedMenu(ctx, entrantId, label) {
   if (!entrantId) { toast("対象の選手が特定できません", "err"); return; }
   const opts = [[2, "2回戦から（シード）"], [3, "3回戦から（スーパーシード）"], [4, "4回戦から"], [5, "5回戦から"], [6, "6回戦から"], [1, "通常（1回戦から）に戻す"]];
   let modal;
   const body = h("div", { style: { minWidth: "260px", display: "flex", flexDirection: "column", gap: "6px" } },
     h("div", { style: { fontWeight: 700, marginBottom: "2px" } }, "「" + (label || "") + "」を何回戦から登場させますか？"),
     h("div", { style: { fontSize: "12px", color: "#64748b", marginBottom: "4px" } }, "シードは1回戦なしで、その回戦の枠に直接置かれます（紙どおり）。"),
     ...opts.map(([r, t]) => h("button", { className: "btn btn-sm", style: { textAlign: "left" },
       onClick: () => { if (modal) modal.remove(); O._applySeedRound(ctx, entrantId, r); } }, t)));
   modal = openModal("シード（登場回戦）の指定", body, null);
 },
 // 「線を引っ張ってシードに上げる」(罫線ドラッグ→登場回戦)。旧 set-seed-round は案B P8で410化された
 // ため、割当表(シート)の set_entry_round op に配線し直す(オーナー要望 2026-07-18「絶対に崩さないで」)。
 // シート側で区画の隣接枠が自動でBYE(大罫線)になり、押し出された選手は未配置トレイに残る(消えない)。
 // ctx.sheetDraft=true(統合エディタで下書き編集中)は下書きのまま、それ以外(ライブ木)は即確定して反映。
 async _applySeedRound(ctx, entrantId, entryRound) {
   const tid = ctx.tournamentId, event = ctx.event;
   try {
     const dr = await api.post(`/api/tournaments/${tid}/bracket/sheet/draft`, { event });
     if (dr && dr.error) { toast(dr.error, "err"); return; }
     const seats = (dr.draft && dr.draft.seats) || [];
     const seat = seats.find(s => s.entrant_id === entrantId);
     if (!seat) { toast("この選手は割当表に配置されていません。先に枠へ入れてください", "err"); return; }
     const r = await api.post(`/api/tournaments/${tid}/bracket/sheet/ops`,
       { event, base_hash: (dr.draft && dr.draft.sheet_hash) || "",
         ops: [{ op: "set_entry_round", pos: seat.pos, entry_round: entryRound }] });
     if (r && r.conflict) { toast(r.error || "組合せが他の端末で変更されています", "err"); ctx.reload(); return; }
     if (r && r.error) { toast(r.error, "err"); return; }
     const disp = (r.displaced && r.displaced.length) ? "（" + r.displaced.join("・") + " を未配置へ）" : "";
     const seedMsg = entryRound > 1 ? (entryRound + "回戦からのシード(大罫線)にしました") : "通常（1回戦から）に戻しました";
     if (ctx.sheetDraft) { toast(seedMsg + disp + "。確定で表に反映されます", "ok"); ctx.reload(); return; }
     // ライブ木(進行管理/トーナメント表): 下書きを即確定して materialize(木に反映)。
     let c = await api.post(`/api/tournaments/${tid}/bracket/sheet/confirm`,
       { event, by: "", reason: "登場回戦(シード)の設定" });
     if (c && c.needs_force) {
       if (!confirm((c.error || "結果に影響する可能性があります") + "\n\n強制的に作り直しますか？")) { ctx.reload(); return; }
       c = await api.post(`/api/tournaments/${tid}/bracket/sheet/confirm`,
         { event, by: "", reason: "登場回戦(シード)の設定", force: true });
     }
     if (c && c.error) { toast(c.error, "err"); ctx.reload(); return; }
     if (c && c.bracket_rev && ctx.setRev) ctx.setRev(c.bracket_rev);
     toast(seedMsg + disp, "ok");
     ctx.reload();
   } catch (e) { toast("失敗しました: " + (e.message || e), "err"); }
 },

 // 試合まるごと入替: 1回目の⇄で入替元を記憶、2回目の⇄で swap-match を実行。
 _matchSwapPick(ctx, pos) {
   if (O._swapFrom == null) {
     O._swapFrom = { tid: ctx.tournamentId, event: ctx.event, pos };
     toast("入替元を選択しました。もう1試合の「⇄ 試合入替」を押してください", "ok");
     return;
   }
   const from = O._swapFrom; O._swapFrom = null;
   if (from.tid !== ctx.tournamentId || from.event !== ctx.event) { toast("同じ種目内で選んでください", "err"); return; }
   if (from.pos === pos) { toast("同じ試合です", "err"); return; }
   api.post(`/api/tournaments/${ctx.tournamentId}/bracket/swap-match`,
     { event: ctx.event, posA: from.pos, posB: pos, base_rev: ctx.getRev() })
     .then(r => {
       if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); ctx.reload(); return; }
       if (r && r.error) return toast(r.error, "err");
       if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
       toast("試合をまるごと入れ替えました", "ok"); ctx.reload();
     }).catch(e => toast("入替に失敗しました: " + (e.message || e), "err"));
 },

 async _dndSwap(ctx, from, to) {
   const event = ctx.event;
   try {
     const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/swap`,
       { event, a: { pos: from.pos, slot: from.slot }, b: { pos: to.pos, slot: to.slot }, base_rev: ctx.getRev() });
     if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); ctx.reload(); return; }
     if (r && r.error) return toast(r.error, "err");
     if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
     toast(`「${from.name || "選手"}」の位置を入れ替えました`, "ok");
     ctx.reload();
   } catch (e) { toast("入れ替えに失敗しました: " + (e.message || e), "err"); }
 },

 // 1回戦スロットの手動編集 (#177): BYE化 / 空き / 別選手に置換
 // 取込のズレ修正・選手ごとのシード(BYE)設定をクリック操作で行う
 async _editSlot(ctx, pos, slot, currentName) {
   const event = ctx.event;   // 編集コンテキスト(進行管理 or トーナメント管理)から大会/種目/rev/再描画を受け取る
   const eventIsDoubles = /ダブルス|団体/.test(event || "");   // ダブルス/団体枠はマスタDB単独選択の対象外(v1)
   const slotLabel = (parseInt(slot) === 2) ? "下の選手" : "上の選手";
   const posLabel = (pos + 1) + "枠目・" + slotLabel;

   // 共通: スロット設定を送信して再描画
   const submit = async (payload) => {
     try {
       const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/set-slot`,
         { event, pos, slot, ...payload, base_rev: ctx.getRev() });
       if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); ctx.reload(); return; }
       if (r && r.error) return toast(r.error, "err");
       if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
       toast("トーナメント表を更新しました", "ok");
       modal.remove();
       ctx.reload();
     } catch (e) { toast("更新に失敗しました: " + (e.message || e), "err"); }
   };

   // 選手マスタDBから選択(未エントリーは自動で出場追加)。氏名一致ではなく player_id で紐づける。
   const dbSubmit = async (playerId) => {
     try {
       const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/set-slot-from-player`,
         { event, pos, slot, player_id: playerId, base_rev: ctx.getRev() });
       if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); ctx.reload(); return; }
       if (r && r.error) return toast(r.error, "err");
       if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
       toast("選手を枠に入れました", "ok");
       modal.remove();
       ctx.reload();
     } catch (e) { toast("更新に失敗しました: " + (e.message || e), "err"); }
   };
   const dbSearchInput = h("input", { className: "input", placeholder: "選手マスタDBを氏名・所属・ふりがなで検索…" });
   const dbListBox = h("div", { style: { maxHeight: "240px", overflow: "auto",
     border: "1px solid #e2e8f0", borderRadius: "6px", marginTop: "6px", background: "#fff" } });
   let dbPlayers = null;
   const renderDbList = () => {
     const q = (dbSearchInput.value || "").trim().toLowerCase();
     clear(dbListBox);
     if (dbPlayers === null) { dbListBox.appendChild(h("div", { style: { padding: "12px", color: "#94a3b8" } }, "読込中…")); return; }
     if (!q) { dbListBox.appendChild(h("div", { style: { padding: "12px", color: "#94a3b8" } }, "氏名・所属・ふりがなで検索してください")); return; }
     const items = dbPlayers.filter(p => [(p.name || ""), (p.team || ""), (p.furigana || "")].join(" ").toLowerCase().includes(q)).slice(0, 50);
     if (!items.length) { dbListBox.appendChild(h("div", { style: { padding: "12px", color: "#94a3b8" } }, "該当する選手がいません")); return; }
     items.forEach(p => {
       const row = h("div", { style: { display: "flex", alignItems: "center", gap: "8px",
         padding: "8px 10px", borderBottom: "1px solid #f1f5f9", cursor: "pointer" },
         onClick: () => dbSubmit(p.id) },
         h("span", { style: { fontWeight: 600, flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, p.name || "（無名）"),
         p.furigana ? h("span", { className: "text-xs text-sub", style: { flex: "0 0 auto" } }, p.furigana) : null,
         p.team ? h("span", { className: "text-xs text-sub", style: { flex: "0 0 auto" } }, p.team) : null);
       row.addEventListener("mouseenter", () => row.style.background = "#f1f5f9");
       row.addEventListener("mouseleave", () => row.style.background = "");
       dbListBox.appendChild(row);
     });
   };
   dbSearchInput.addEventListener("input", renderDbList);

   // 現在の選手表示
   const curBox = h("div", { className: "field" },
     h("label", { className: "field-label" }, "現在の選手"),
     currentName && currentName !== "BYE"
       ? h("div", { style: { fontWeight: 700, fontSize: "15px" } }, currentName)
       : h("div", { className: "text-sub", style: { fontSize: "15px" } },
           currentName === "BYE" ? "BYE (シード扱い)" : "（空き）"));

   // クイック操作: BYE化 / 空きに
   const quick = h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
     h("button", { className: "btn btn-sm", style: { background: "#0ea5e9" },
       onClick: () => submit({ mode: "bye" }) }, "BYE (シード扱い) にする"),
     h("button", { className: "btn btn-sm btn-ghost",
       onClick: () => submit({ mode: "clear" }) }, "空きにする"));

   // 参加者一覧から枠へ配置(オーナー要望 2026-07-17 / 2026-07-17 交換対応)。
   // mode:"exchange"=双方配置済みなら2枠の中身を入れ替え(誰も未配置にならない・紙の感覚)
   // mode:"move"=移動(選んだ選手の元位置は空欄・元々この枠にいた選手は未配置)。
   const placeSubmit = async (entrantId, nm, mode) => {
     try {
       const r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/place-entrant`,
         { event, pos, slot, entrant_id: entrantId, mode: mode || "move", base_rev: ctx.getRev() });
       if (r && r.needs_force) { toast(r.error || "進行済みの試合が絡むため入れ替えできません", "err"); return; }
       if (r && r.conflict) { toast(r.error || "他の端末で更新されました", "err"); ctx.reload(); return; }
       if (r && r.error) return toast(r.error, "err");
       if (r && r.bracket_rev) ctx.setRev(r.bracket_rev);
       if (r && r.applied === "exchange") {
         toast(`「${nm}」と「${currentName}」の枠を入れ替えました`, "ok");
       } else {
         toast(`「${nm}」をこの枠に入れました` + (currentName && currentName !== "BYE" ? `（元の「${currentName}」は未配置に）` : ""), "ok");
       }
       modal.remove();
       ctx.reload();
     } catch (e) { toast("更新に失敗しました: " + (e.message || e), "err"); }
   };
   // 占有枠への配置は「入れ替える(推奨)/未配置にして入れる」を選ばせる(confirm不使用の確認バー方式)。
   const placeChoiceBox = h("div", {});
   const showPlaceChoice = (entrantId, nm) => {
     clear(placeChoiceBox);
     placeChoiceBox.appendChild(h("div", { style: { marginTop: "8px", padding: "10px 12px",
       background: "#fff7ed", border: "1.5px solid #fdba74", borderRadius: "8px" } },
       h("div", { style: { fontSize: "12.5px", marginBottom: "8px", lineHeight: "1.6" } },
         `この枠には「${currentName}」がいます。「${nm}」をどう入れますか？`),
       h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
         h("button", { className: "btn btn-sm", style: { background: "#166534", color: "#fff", fontWeight: 700 },
           onClick: () => placeSubmit(entrantId, nm, "exchange") }, "2人の枠を入れ替える(推奨)"),
         h("button", { className: "btn btn-sm btn-ghost",
           onClick: () => placeSubmit(entrantId, nm, "move") }, `「${currentName}」を未配置にして入れる`),
         h("button", { className: "btn btn-sm btn-ghost", onClick: () => clear(placeChoiceBox) }, "やめる"))));
   };
   // 別の選手に置き換え (出場選手リストから選択)
   const searchInput = h("input", { className: "input", placeholder: "氏名・所属・No. で絞り込み…" });
   const listBox = h("div", { style: { maxHeight: "300px", overflow: "auto",
     border: "1px solid #e2e8f0", borderRadius: "6px", marginTop: "6px", background: "#fff" } });
   listBox.innerHTML = '<div style="padding:12px;color:#94a3b8">読込中…</div>';

   let entrants = [];
   const renderList = () => {
     const q = (searchInput.value || "").trim().toLowerCase();
     const items = entrants.filter(e => {
       if (!q) return true;
       const hay = [(e.display_name || ""), (e.team || ""), (e.partner_team || ""),
         (e.furigana || ""), (e.partner_furigana || ""), String(e.bracket_number || "")]
         .join(" ").toLowerCase();
       return hay.includes(q);
     });
     clear(listBox);
     if (!items.length) {
       listBox.appendChild(h("div", { style: { padding: "12px", color: "#94a3b8" } },
         entrants.length ? "該当する選手がいません" : "この種目の出場選手が登録されていません"));
       return;
     }
     items.forEach(e => {
       const nm = e.display_name || e.name || "（無名）";
       const row = h("div", { className: "es-row",
         style: { display: "flex", alignItems: "center", gap: "8px",
           padding: "8px 10px", borderBottom: "1px solid #f1f5f9", cursor: "pointer" },
         onClick: () => {
           // 対象枠が実選手で占有されているときは交換/移動を選ばせる。空き/BYEなら即配置。
           if (currentName && currentName !== "BYE") showPlaceChoice(e.id, nm);
           else placeSubmit(e.id, nm, "move");
         } },
         e.bracket_number
           ? h("span", { className: "meta-chip", style: { flex: "0 0 auto" } }, "No." + e.bracket_number) : null,
         e.seed
           ? h("span", { className: "meta-chip",
               style: { flex: "0 0 auto", background: "#fef3c7", color: "#92400e" } }, "第" + e.seed + "シード") : null,
         h("span", { style: { fontWeight: 600, flex: "1 1 auto", minWidth: 0,
           whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, nm),
         e.team ? h("span", { className: "text-xs text-sub", style: { flex: "0 0 auto" } }, e.team) : null,
         e.player_id
           ? h("span", { className: "text-xs", style: { flex: "0 0 auto", color: "#16a34a" } }, "DB連携") : null);
       row.addEventListener("mouseenter", () => row.style.background = "#f1f5f9");
       row.addEventListener("mouseleave", () => row.style.background = "");
       listBox.appendChild(row);
     });
   };
   searchInput.addEventListener("input", renderList);

   // シードに繰り上げ(既存選手を外して、選んだ登場回戦のシードとして上/下に再配置)
   const seedRoundSel = h("select", { className: "input input-sm", style: { width: "130px" } },
     ...[2, 3, 4, 5].map(r => h("option", { value: String(r), selected: r === 2 ? "" : null }, r + "回戦から")));
   const seedSideSel = h("select", { className: "input input-sm", style: { width: "110px" } },
     h("option", { value: "top" }, "表の上へ"), h("option", { value: "bottom" }, "表の下へ"));
   const promoteBox = (currentName && currentName !== "BYE") ? h("div", {},
     h("div", { className: "modal-section-title", style: { marginTop: "12px" } }, "シードに繰り上げ"),
     h("div", { className: "text-xs text-sub", style: { marginBottom: "6px", lineHeight: "1.6" } },
       "この選手を外して、選んだ登場回戦のシードとして上/下に再配置します（元の相手は不戦勝で繰り上がり、枠は自動で広がります）。"),
     h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap" } },
       seedRoundSel, seedSideSel,
       h("button", { className: "btn btn-sm btn-ok",
         onClick: async () => {
           if (!confirm(`「${currentName}」を ${seedRoundSel.value}回戦からのシードに繰り上げます。よろしいですか？`)) return;
           const payload = { event, pos, slot, entry_round: parseInt(seedRoundSel.value) || 2, side: seedSideSel.value, base_rev: ctx.getRev() };
           let r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/promote-seed`, payload);
           if (r && r.needs_force) { if (!confirm(r.error + "\n\n結果入力済みも消して作り直しますか？")) return; r = await api.post(`/api/tournaments/${ctx.tournamentId}/bracket/promote-seed`, { ...payload, force: true }); }
           if (r && r.error) return toast(r.error, "err");
           if (r.bracket_rev) ctx.setRev(r.bracket_rev);
           toast(`「${currentName}」をシードに繰り上げました`, "ok");
           modal.remove();
           ctx.reload();
         } }, "⬆ シードに繰り上げ"))) : null;

   const body = h("div", {},
     h("div", { className: "text-xs text-sub", style: { marginBottom: "8px" } },
       event + " ／ " + posLabel),
     curBox,
     h("div", { className: "modal-section-title" }, "クイック操作"),
     quick,
     promoteBox,
     h("div", { className: "modal-section-title", style: { marginTop: "12px" } },
       "参加者一覧からこの枠に入れる"),
     h("div", { className: "text-xs text-sub", style: { marginBottom: "6px", lineHeight: "1.6" } },
       currentName && currentName !== "BYE"
         ? "選ぶと「2人の枠を入れ替える(推奨)」か「未配置にして入れる」を選べます。入れ替えなら誰も表から外れません。"
         : "選ぶと、その選手をこの枠に入れます。選んだ選手が既に別の枠にいた場合、そこは空欄になります。"),
     searchInput,
     listBox,
     placeChoiceBox,
     eventIsDoubles ? null : h("div", { className: "modal-section-title", style: { marginTop: "12px" } },
       "選手DBから選択（未エントリーは自動で出場追加）"),
     eventIsDoubles ? null : dbSearchInput,
     eventIsDoubles ? null : dbListBox);
   const foot = h("button", { className: "btn btn-ghost",
     onClick: () => modal.remove() }, "キャンセル");
   const modal = openModal("1回戦スロットの編集", body, foot);

   // 出場選手 (entrants) を取得して一覧表示
   try {
     const res = await api.get(`/api/tournaments/${ctx.tournamentId}/entrants?event=` +
       encodeURIComponent(event));
     entrants = Array.isArray(res) ? res : [];
     entrants.sort((a, b) => (a.bracket_number || 9999) - (b.bracket_number || 9999));
     renderList();
   } catch (e) {
     listBox.innerHTML = '<div style="padding:12px;color:#dc2626">選手の取得に失敗しました</div>';
   }
   // 選手マスタDBを取得(遅延・ふりがな順)。ダブルス/団体枠はDB単独選択非対象なので取得しない。
   if (!eventIsDoubles) {
     try {
       const pl = await api.get("/api/players?sort=furigana");
       dbPlayers = Array.isArray(pl) ? pl : [];
     } catch (e) { dbPlayers = []; }
     renderDbList();
   }
 },

 // ── トーナメント生成ダイアログ ──
 async openBracketGen() {
 // ★出場選手名簿は entrants(申込・名簿取込の正本)から読む。旧 tournament_players は名簿取込で埋まらず
 //   「出場選手が登録されていません」で止まっていた(バグ)。種目を選ぶとその種目の出場者を一覧する。
 const entrants = await api.get("/api/tournaments/" + O.tournamentId + "/entrants") || [];
 if (!entrants.length) return toast("出場者がいません。先に「Excelから取り込む」→名簿方式 で名簿を取り込むか、出場選手タブで登録してください。", "err");
 const evOf = (e) => e.event || "(未分類)";
 const eventsWithEntrants = [...new Set(entrants.map(evOf))].filter(x => x !== "(未分類)");
 const defaultEvents = ["男子シングルス", "女子シングルス", "男子ダブルス", "女子ダブルス", "混合ダブルス", "団体戦"];
 const allEvents = [...new Set([...eventsWithEntrants, ...defaultEvents])];
 let curEvent = (O.selectedEvent && eventsWithEntrants.includes(O.selectedEvent)) ? O.selectedEvent : (eventsWithEntrants[0] || "男子シングルス");

 const selEl = h("select", { className: "input", id: "bgPlayers", multiple: "", size: 8, style: { height: "200px" } });
 const countEl = h("div", { className: "text-sm text-sub mt-1" });
 const rebuild = () => {
   clear(selEl);
   const list = entrants.filter(e => evOf(e) === curEvent);
   list.forEach(e => selEl.appendChild(h("option", { value: e.id, selected: "" },
     `${e.display_name || e.name}${e.team ? " (" + e.team + ")" : ""}${e.seed ? " シード" + e.seed : ""}`)));
   countEl.textContent = list.length + "名(この種目の出場者)。Ctrl/Cmdで一部だけ選択も可。";
 };
 const evInput = h("input", { className: "input", id: "bgEvent", list: "bgEventList",
   placeholder: "例: 男子シングルス", value: curEvent,
   onChange: (e) => { curEvent = e.target.value.trim(); rebuild(); },
   onInput: (e) => { curEvent = e.target.value.trim(); rebuild(); } });
 const body = h("div", {},
   h("div", { className: "field" },
     h("label", { className: "field-label" }, "種目名（この種目の出場者から生成します）"),
     evInput,
     h("datalist", { id: "bgEventList" }, ...allEvents.map(e => h("option", { value: e })))),
   h("div", { className: "field" },
     h("label", { className: "field-label" }, "対象の出場者 (Ctrl/Cmdで複数選択)"),
     selEl, countEl,
     h("div", { className: "flex gap-1 mt-1" },
       h("button", { className: "btn btn-sm btn-ghost", onClick: (e) => { e.preventDefault(); selEl.querySelectorAll("option").forEach(o => o.selected = true); } }, "全選択"),
       h("button", { className: "btn btn-sm btn-ghost", onClick: (e) => { e.preventDefault(); selEl.querySelectorAll("option").forEach(o => o.selected = false); } }, "全解除"))),
   h("label", { className: "flex gap-2", style: { alignItems: "center" } },
     h("input", { type: "checkbox", id: "bgRegen", checked: "" }),
     h("span", {}, "既存の表を作り直す（同種目の対戦を削除して再生成）")),
   h("div", { className: "flex gap-2", style: { alignItems: "center", flexWrap: "wrap", marginTop: "6px" } },
     h("button", { className: "btn btn-sm", onClick: () => {
       document.querySelector(".modal-bg")?.remove();
       O.openSeedSetup(curEvent, () => O.openBracketGen());
     } }, "シード / スーパーシードを設定…"),
     h("span", { className: "text-xs text-sub" }, "4回戦から登場などは生成前にここで指定(生成にも反映されます)")),
   h("div", { className: "text-sm text-sub mt-2" },
     "標準シード配置(申込番号順)で生成します。ランダムに並べたい場合は「抽選ドロー」を使ってください。不整合(性別・ふりがな等)があっても生成できます。"));
 rebuild();
 const foot = h("button", { className: "btn", onClick: async () => {
   const event = evInput.value.trim();
   if (!event) return toast("種目名を入力してください", "err");
   const ids = Array.from(selEl.selectedOptions).map(o => o.value);
   const regen = document.getElementById("bgRegen").checked;
   if (ids.length < 2) return toast("2人以上選択してください", "err");
   const _gbRev = O._bracketRev && O._bracketRev[event];   // 同時作業ガード
   const bodyReq = { event, entrant_ids: ids, regenerate: regen, base_rev: _gbRev };
   let r = await api.post(`/api/tournaments/${O.tournamentId}/bracket`, bodyReq);
   if (r && r.needs_force) {
     if (!confirm(r.error + "\n\n結果入力済みの試合も消して作り直しますか？")) return;
     r = await api.post(`/api/tournaments/${O.tournamentId}/bracket`, { ...bodyReq, force: true });
   }
   if (r.error) return toast(r.error, "err");
   toast(`${r.player_count || ids.length}名 ${r.total_matches}試合生成 (${r.total_rounds}ラウンド)`, "ok");
   document.querySelector(".modal-bg")?.remove();
   if (r.bracket_rev) { O._bracketRev = O._bracketRev || {}; O._bracketRev[event] = r.bracket_rev; }
   O.selectedEvent = event;
   O._structCheck(event);
   O.reload();
 } }, "生成");
 openModal("トーナメント表を作る（出場選手名簿から）", body, foot);
 },

 // ── 全種目のトーナメント表を一括削除(名簿は残す) ──
 // 結果入力済みの実対戦があるときはサーバが needs_force を返すので、2段階で確認する。
 async clearAllBrackets() {
   if (!O.tournamentId) return toast("先に大会を選んでください", "err");
   if (!confirm("この大会で作成した全種目のトーナメント表・リーグを削除します。\n出場選手名簿は残るので、最初から作り直せます。\nよろしいですか？")) return;
   let r = await api.del(`/api/tournaments/${O.tournamentId}/brackets`);
   if (r && r.needs_force) {
     if (!confirm(r.error + "\n\n結果も消して全削除しますか？")) return;
     r = await api.del(`/api/tournaments/${O.tournamentId}/brackets?force=1`);
   }
   if (r && r.error) return toast(r.error, "err");
   const evs = (r && r.events) || [];
   toast(`トーナメント表を全削除しました(${evs.length}種目 / ${(r && r.deleted) || 0}試合・名簿は保持)`, "ok");
   O._bracketRev = {};
   if (O._vbReload) O._vbReload();
   if (O.reload) O.reload();
 },

 // ── トーナメント表(対戦)だけを一括削除(名簿は残す・すぐ作り直せる) ──
 async clearBracket(event) {
   if (!event) return toast("種目を選んでください", "err");
   if (!confirm(`「${event}」のトーナメント表(対戦)を全て削除します。\n出場選手名簿は残るので、すぐ作り直せます。よろしいですか？`)) return;
   let r = await api.del(`/api/tournaments/${O.tournamentId}/bracket?event=${encodeURIComponent(event)}`);
   if (r && r.needs_force) {
     // 結果入力済みガード(2026-07-17): 件数を明示して2段目の確認。全種目版と同じ保護レベルにする。
     if (!confirm(r.error + "\n\n本当に削除しますか？(取り消せません)")) return;
     r = await api.del(`/api/tournaments/${O.tournamentId}/bracket?event=${encodeURIComponent(event)}&force=1`);
   }
   if (r && r.error) return toast(r.error, "err");
   toast(`「${event}」のトーナメント表を削除しました(名簿は保持)`, "ok");
   if (O._bracketRev) delete O._bracketRev[event];
   if (O._vbReload) O._vbReload();
   if (O.reload) O.reload();
 },

 // ── 名簿からトーナメント表を一括自動作成(まだ表の無い種目だけ・既存の表は保護) ──
 // 「名簿取り込み → トーナメント表の自動作成」を1クリックにする。既存の POST /bracket(出場者名簿から
 // 標準シード配置で生成)を種目ごとに回すだけ=新規ロジックなし。
 // ★作成済み判定は必ずこの大会の最新 /operations(event_stats=全matches由来。抽選ドロー/取込/手動編集済みで
 //   結果未入力の表も含む)から都度構築する。O.state 依存だと大会管理タブ経路で null/別大会stale になり、
 //   既存の抽選済み表を標準配置で無言に上書きする事故が起きる(敵対的検証で検出)。取得失敗時は中断する。
 async autoCreateAllBrackets() {
   if (!O.tournamentId) return toast("先に大会を選んでください", "err");
   let ents, fresh;
   try {
     [ents, fresh] = await Promise.all([
       api.get(`/api/tournaments/${O.tournamentId}/entrants`),
       api.get(`/api/tournaments/${O.tournamentId}/operations`),
     ]);
   } catch (e) { return toast("状態の取得に失敗しました。通信を確認してもう一度お試しください", "err"); }
   ents = ents || [];
   if (!ents.length) return toast("名簿がありません。先に「名簿を取り込む」で取り込んでください。", "err");
   const existing = new Set(Object.keys((fresh && fresh.event_stats) || {}));   // この大会で既に表がある種目(最新)
   const byEv = {};
   ents.forEach(e => { const ev = String(e.event || "").trim(); if (ev) byEv[ev] = (byEv[ev] || 0) + 1; });
   const eligible = Object.keys(byEv).filter(ev => byEv[ev] >= 2);
   const todo = eligible.filter(ev => !existing.has(ev));           // 2名以上かつ未作成のみ
   const skip = eligible.filter(ev => existing.has(ev));            // 既に表あり=触らない(保護)
   if (!todo.length) {
     return toast(skip.length
       ? `未作成の種目はありません(${skip.length}種目は作成済みのため保護)。作り直しは各種目で。`
       : "2名以上の種目がありません。名簿を確認してください。", skip.length ? "ok" : "err");
   }
   const skipMsg = skip.length ? `\n\n※作成済みの ${skip.length}種目(${skip.join("・")}) は上書きしません(保護)。作り直しは各種目で。` : "";
   if (!confirm(`名簿からトーナメント表を一括作成します(標準シード配置)。\n対象 ${todo.length}種目: ${todo.join("・")}${skipMsg}\n\nよろしいですか？`)) return;
   let ok = 0; const fail = [];
   for (const ev of todo) {
     try {
       const r = await api.post(`/api/tournaments/${O.tournamentId}/bracket`, { event: ev });   // 未作成のみ=regenerate不要
       if (r && !r.error) { ok++; if (r.bracket_rev) { O._bracketRev = O._bracketRev || {}; O._bracketRev[ev] = r.bracket_rev; } }
       else fail.push(ev + (r && r.error ? `(${r.error})` : ""));
     } catch (e) { fail.push(ev); }
   }
   toast(`${ok}種目のトーナメント表を作成しました${fail.length ? ` / 未作成${fail.length}種目: ${fail.join(" / ")}` : ""}`, ok ? "ok" : "err");
   if (ok) { O.selectedEvent = todo.find(ev => !fail.some(f => f.startsWith(ev))) || O.selectedEvent; }
   try { if (O.reload) await O.reload(); } catch (e) { /* 大会管理タブ等 O未マウント時も落とさない(APIは成功済み) */ }
 },

 // ── 表がまだ無いときの「作る手順」ガイド(進行管理の空状態を行き止まりにしない) ──
 // 既存の flow-step 意匠を再利用。①名簿を取り込む(件数表示) → ②トーナメント表を作る。状態で現在地を強調。
 _buildFlowGuide() {
   const wrap = h("div", { className: "flow-guide", style: { padding: "16px", borderRadius: "10px", margin: "4px 0" } });
   wrap.appendChild(h("div", { className: "card-title", style: { marginBottom: "3px" } }, "トーナメント表を作る手順"));
   wrap.appendChild(h("div", { className: "text-sm text-sub", style: { marginBottom: "12px" } },
     "名簿を取り込んで、トーナメント表を作成します。この2ステップだけです。"));
   const steps = h("div", { className: "flow-steps" });
   const stepEl = (n, title, hint, statusEl, actions) => {
     const el = h("div", { className: "flow-step", dataset: { step: String(n) } },
       h("div", { className: "flow-step-num" }, String(n)),
       h("div", { className: "flow-step-main" },
         h("div", { className: "flow-step-title" }, title),
         h("div", { className: "flow-step-hint" }, hint),
         h("div", { className: "flow-step-status" }, statusEl),
         h("div", { className: "flow-step-actions" }, ...actions.filter(Boolean))));
     steps.appendChild(el);
     return el;
   };
   const s1 = h("span", { className: "flow-chip todo" }, "確認中…");
   const step1 = stepEl(1, "名簿を取り込む", "出場者の名簿(申込集計 / エントリーリスト)のExcelを取り込みます。", s1, [
     h("button", { className: "btn btn-sm btn-ok", onClick: () => O.openRosterMethodChooser() }, "名簿を取り込む"),
   ]);
   const s2 = h("span", { className: "flow-chip todo" }, "未作成");
   const step2 = stepEl(2, "トーナメント表を作る", "名簿から自動で作成します(標準シード配置)。ランダムは後で抽選ドローに。", s2, [
     h("button", { className: "btn btn-sm btn-ok", onClick: () => O.autoCreateAllBrackets() }, "名簿から一括作成"),
     h("button", { className: "btn btn-sm btn-ghost", onClick: () => O.openBracketGen() }, "種目を選んで作成"),
   ]);
   (async () => {
     let total = 0;
     try { const st = await api.get(`/api/tournaments/${O.tournamentId}/entrants/stats`) || {};
       total = Object.values(st).reduce((a, e) => a + (e.total || 0), 0); } catch (e) {}
     s1.textContent = total ? (total + "名 取込済") : "まだ0名";
     s1.className = "flow-chip " + (total ? "ok" : "todo");
     step1.classList.toggle("done", total > 0);
     step1.classList.toggle("active", total === 0);   // 名簿0なら①を強調
     step2.classList.toggle("active", total > 0);      // 名簿ありなら②を強調(次はこれ)
   })();
   wrap.appendChild(steps);
   return wrap;
 },

 // ── コートレイアウト設定 (40/44プリセット付き) ──
 openLayoutSettings() {
 const { court_rows, court_cols, hq_position } = O.state.tournament;
 const PRESETS = [
 { label: "44コート (4×11)", rows: 4, cols: 11 },
 { label: "40コート (4×10)", rows: 4, cols: 10 },
 { label: "32コート (4×8)", rows: 4, cols: 8 },
 { label: "24コート (4×6)", rows: 4, cols: 6 },
 { label: "20コート (4×5)", rows: 4, cols: 5 },
 { label: "16コート (4×4)", rows: 4, cols: 4 },
 { label: "12コート (3×4)", rows: 3, cols: 4 },
 { label: "8コート (2×4)", rows: 2, cols: 4 },
 { label: "4コート (1×4)", rows: 1, cols: 4 },
 ];
 const presetsEl = h("div", { className: "flex gap-1 flex-wrap mb-3" });
 PRESETS.forEach(p => {
 const isCurrent = p.rows === court_rows && p.cols === court_cols;
 const btn = h("button", {
 className: "btn btn-sm" + (isCurrent ? "" : " btn-ghost"),
 onClick: () => {
 document.getElementById("lyRows").value = p.rows;
 document.getElementById("lyCols").value = p.cols;
 presetsEl.querySelectorAll("button").forEach(b => b.classList.add("btn-ghost"));
 btn.classList.remove("btn-ghost");
 },
 }, p.label);
 presetsEl.appendChild(btn);
 });

 const body = h("div", {},
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "プリセット (クリックで選択)"),
 presetsEl,
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "横（列数 / 1列のコート数）"),
 h("input", { className: "input", type: "number", id: "lyCols", min: 1, max: 30, value: court_cols })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "縦（行数 / 列の数）"),
 h("input", { className: "input", type: "number", id: "lyRows", min: 1, max: 20, value: court_rows })),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "本部の位置"),
 h("select", { className: "input", id: "lyHq" },
 h("option", { value: "bottom", selected: hq_position === "bottom" ? "" : null }, "下"),
 h("option", { value: "top", selected: hq_position === "top" ? "" : null }, "上"),
 h("option", { value: "left", selected: hq_position === "left" ? "" : null }, "左"),
 h("option", { value: "right", selected: hq_position === "right" ? "" : null }, "右"),
 )),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "コート番号の振り方"),
 h("select", { className: "input", id: "lyOrigin" },
 h("option", { value: "bottom-right",
 selected: (O.state.tournament.numbering_origin || "bottom-right") === "bottom-right" ? "" : null },
 "右下から1番 (左へ→上へ折返) 卓球協会 標準"),
 h("option", { value: "bottom-left",
 selected: O.state.tournament.numbering_origin === "bottom-left" ? "" : null },
 "左下から1番 (右へ→上へ折返)"),
 h("option", { value: "top-right",
 selected: O.state.tournament.numbering_origin === "top-right" ? "" : null },
 "右上から1番"),
 h("option", { value: "top-left",
 selected: O.state.tournament.numbering_origin === "top-left" ? "" : null },
 "左上から1番"),
 h("option", { value: "bottom-right-snake",
 selected: O.state.tournament.numbering_origin === "bottom-right-snake" ? "" : null },
 "右下から蛇行 (行ごと反転・歩行最短)"),
 h("option", { value: "bottom-left-snake",
 selected: O.state.tournament.numbering_origin === "bottom-left-snake" ? "" : null },
 "左下から蛇行"),
 h("option", { value: "col-top-left",
 selected: O.state.tournament.numbering_origin === "col-top-left" ? "" : null },
 "左上から縦 (列優先・本部が左右向き)"),
 h("option", { value: "col-bottom-right",
 selected: O.state.tournament.numbering_origin === "col-bottom-right" ? "" : null },
 "右下から縦 (列優先)"),
 )),
 ),
 h("div", { className: "text-sm text-sub" },
 "44コート (4×11) / 40コート (4×10) が大規模大会の標準配置。コート番号は本部から見て右下=1番が 卓球協会 標準。"),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 const data = {
 court_rows: parseInt(document.getElementById("lyRows").value) || 4,
 court_cols: parseInt(document.getElementById("lyCols").value) || 11,
 hq_position: document.getElementById("lyHq").value,
 numbering_origin: document.getElementById("lyOrigin").value,
 };
 const saved = await api.put(`/api/tournaments/${O.tournamentId}/court-layout`, data);
 if (!saved?.id) return toast(saved?.error || "台配置を保存できませんでした。最新の状態を確認してください。", "err");
 toast(`レイアウト保存: ${data.court_rows}×${data.court_cols}=${data.court_rows * data.court_cols}コート`, "ok");
 document.querySelector(".modal-bg")?.remove();
 O.reload();
 } }, "保存");
 openModal("コートレイアウト設定", body, foot);
 },

 // ── ブラケット JSON 書き出し ──
 async exportBracket() {
 const ev = O.selectedEvent;
 const url = ev
 ? `/api/tournaments/${O.tournamentId}/bracket/export?event=${encodeURIComponent(ev)}`
 : `/api/tournaments/${O.tournamentId}/bracket/export`;
 const data = await api.get(url);
 if (data.error) return toast(data.error, "err");
 const filename = KTTAFiles.file("トーナメント表", O.state.tournament, "json", ev || "全種目");
 downloadJSON(filename, data);
 toast(`書き出し完了: ${filename}`, "ok");
 },

 // ── ブラケット JSON 読み込み ──
 openImportBracket() {
 const sample = JSON.stringify({
 format: "tabletennis-seed-list-v1",
 event: "男子シングルス",
 players: [
 { name: "選手A", team: "高校", seed: 1, gender: "male" },
 { name: "選手B", team: "△△クラブ", seed: 2 },
 { name: "選手C", seed: 3 },
 { name: "選手D" }
 ],
 regenerate: true
 }, null, 2);

 const body = h("div", {},
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "JSON ファイル"),
 h("input", { type: "file", id: "impFile", accept: ".json", className: "input" }),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "または JSON を直接貼り付け"),
 h("textarea", { id: "impText", rows: 10,
 placeholder: sample,
 style: { fontFamily: "monospace", fontSize: "11px" } }),
 ),
 h("details", { style: { marginTop: "8px" } },
 h("summary", { style: { cursor: "pointer", fontSize: "12px", color: "var(--sub)" } },
 "対応する2形式"),
 h("div", { className: "text-xs", style: { padding: "8px 0" } },
 h("strong", {}, "① シード選手リスト (簡易): "),
 "選手名・所属・seedの配列。標準シーディングで自動展開",
 h("pre", { style: { background: "#f1f5f9", padding: "8px",
 borderRadius: "6px", overflow: "auto", marginTop: "6px" } },
 sample),
 h("strong", {}, "② 完全ブラケット形式: "),
 "「ファイルに書出」で出力される形式と同じ。試合の位置(bracket_round/bracket_pos)、対戦カード、結果を明示。",
 ),
 ),
 h("label", { className: "flex gap-2 mt-2", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "impRegen", checked: "" }),
 h("span", {}, "今ある同じ種目の表と入れ替える（今の試合は消えます。申込は消えません）"),
 ),
 h("label", { className: "flex gap-2 mt-1", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "impAutoCreate", checked: "" }),
 h("span", {}, "未登録の選手は自動作成"),
 ),
 );

 const foot = h("button", { className: "btn", onClick: async () => {
 let text = document.getElementById("impText").value.trim();
 const file = document.getElementById("impFile").files[0];
 if (file) text = await file.text();
 if (!text) return toast("JSON を貼り付けるかファイルを選択してください", "err");
 let data;
 try { data = JSON.parse(text); }
 catch (e) { return toast("JSON 解析失敗: " + e.message, "err"); }

 // フラグを上書き
 data.regenerate = document.getElementById("impRegen").checked;
 data.auto_create_players = document.getElementById("impAutoCreate").checked;

 const r = await BracketImport.run(O.tournamentId, data);
 if (!r) return;
 if (r.error) return toast(r.error, "err");
 const fails = BracketImport.failedText(r);
 const msg = r.imported
 ? `${r.imported.length}種目読み込み完了`
 : `${r.event} 読み込み完了（${r.total_matches}試合, ${r.new_players || 0}人新規）`;
 if (fails) toast("一部失敗: " + fails, "err"); else toast(msg, "ok");
 document.querySelector(".modal-bg")?.remove();
 O.reload();
 } }, "読み込む");

 openModal("ブラケット JSON 読み込み", body, foot);
 },
};

// ═══════════════════════════════════════════════════════
// 出場選手 (Entrants) 管理モジュール
// ═══════════════════════════════════════════════════════
// 出場名簿の専用画面。大会に出る選手、ペア、出場所属、選手DBとの連携を扱う。
const EnT = {
 tournamentId: null,
 entrants: [],
 stats: {},
 validation: null,
 filterEvent: "",
 filterBlock: "",
 filterText: "",

 async init() {
 const sel = document.getElementById("enTournamentSel");
 const ts = await api.get("/api/tournaments");
 clear(sel);
 sel.appendChild(h("option", { value: "" }, "— 大会を選択 —"));
 ts.forEach(t => sel.appendChild(h("option",
   { value: t.id, dataset: { status: t.status || "", date: t.date || "", name: t.name || "" } }, t.name)));
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });

 if (ts.length && !EnT.tournamentId) {
 const def = ts.find(t => t.status === "ongoing") || ts[0];
 sel.value = def.id;
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
 EnT.selectTournament(def.id);
 } else if (EnT.tournamentId) {
 sel.value = EnT.tournamentId;
 TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
 EnT.reload();
 } else {
 document.getElementById("enMain").innerHTML = '<div class="empty-state">大会を選択してください。</div>';
 }
 },

 async selectTournament(id) {
 EnT.tournamentId = id;
 EnT.filterEvent = "";
 EnT.filterBlock = "";
 EnT.filterText = "";
 if (!id) { document.getElementById("enMain").innerHTML = ""; return; }
 await EnT.reload();
 },

 async reload() {
 if (!EnT.tournamentId) return;
 try {
 const [entrants, stats] = await Promise.all([
 api.get(`/api/tournaments/${EnT.tournamentId}/entrants`),
 api.get(`/api/tournaments/${EnT.tournamentId}/entrants/stats`),
 ]);
 EnT.entrants = entrants || [];
 EnT.stats = stats || {};
 // 自動的に最初の event を選択
 if (!EnT.filterEvent && Object.keys(EnT.stats).length) {
 EnT.filterEvent = Object.keys(EnT.stats)[0];
 }
 await EnT.fetchValidation();
 EnT.render();
 } catch (e) { console.error(e); }
 },

 async fetchValidation() {
 if (!EnT.tournamentId) return;
 try {
 EnT.validation = await api.get(
 `/api/tournaments/${EnT.tournamentId}/entrants/validate?event=${encodeURIComponent(EnT.filterEvent || "")}`
 );
 } catch (e) { EnT.validation = null; }
 },

 render() {
 const main = document.getElementById("enMain");
 if (!main) return;
 clear(main);

 if (!EnT.entrants.length) {
 main.appendChild(h("div", { className: "empty-state" },
 "この大会には出場選手が登録されていません。"));
 main.appendChild(EnT.renderActionBar(true));
 return;
 }

 // アクションバー (上部)
 main.appendChild(EnT.renderActionBar(false));

 // サマリ統計
 main.appendChild(EnT.renderStats());

 // バリデーションエラー
 if (EnT.validation && (EnT.validation.error_count > 0 || EnT.validation.warning_count > 0)) {
 main.appendChild(EnT.renderValidation());
 }

 // 種目選択 (チップ)
 main.appendChild(EnT.renderEventChips());

 // ブロック選択 (チップ)
 const blocks = EnT.getCurrentBlocks();
 if (blocks.length > 1) {
 main.appendChild(EnT.renderBlockChips(blocks));
 }

 // 検索
 main.appendChild(h("div", { className: "field" },
 h("input", { className: "input", id: "enSearch",
 placeholder: "氏名・所属で絞り込み...",
 value: EnT.filterText,
 onInput: (e) => { EnT.filterText = e.target.value; EnT.renderList(); }
 })));

 // リスト本体
 const listWrap = h("div", { id: "enListWrap" });
 main.appendChild(listWrap);
 EnT.renderList();
 },

 // ── アクションバー ──
 renderActionBar(empty) {
 return h("div", { className: "flex gap-2 mb-3 flex-wrap" },
 h("button", { className: "btn btn-sm", onClick: () => EnT.openNewEntrant() }, "新規エントリー"),
 h("button", { className: "btn btn-sm btn-ghost", onClick: () => EnT.openExcelImport() },
 "Excel/JSON 一括取込"),
 !empty ? h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => EnT.openBracketGenFromHere() },
 "選択中の種目でブラケット生成") : null,
 !empty ? h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => EnT.exportCSV() }, "CSV書出") : null,
 );
 },

 // ── 種目選択チップ ──
 renderEventChips() {
 const wrap = h("div", { className: "flex gap-1 flex-wrap mb-3",
 style: { borderBottom: "1px solid var(--border)", paddingBottom: "8px" } });
 Object.entries(EnT.stats).forEach(([ev, st]) => {
 const active = ev === EnT.filterEvent;
 wrap.appendChild(h("button", {
 className: "btn btn-sm" + (active ? "" : " btn-ghost"),
 onClick: async () => {
 EnT.filterEvent = ev;
 EnT.filterBlock = "";
 await EnT.fetchValidation();
 EnT.render();
 }
 }, `${ev} (${st.total})`));
 });
 return wrap;
 },

 // ── ブロック選択チップ ──
 renderBlockChips(blocks) {
 const wrap = h("div", { className: "flex gap-1 flex-wrap mb-3" });
 wrap.appendChild(h("button", {
 className: "btn btn-sm" + (EnT.filterBlock === "" ? "" : " btn-ghost"),
 onClick: () => { EnT.filterBlock = ""; EnT.renderList(); }
 }, "全ブロック"));
 blocks.forEach(b => {
 const cnt = EnT.entrants.filter(e =>
 e.event === EnT.filterEvent && (e.block || "(未割当)") === b).length;
 wrap.appendChild(h("button", {
 className: "btn btn-sm" + (EnT.filterBlock === b ? "" : " btn-ghost"),
 onClick: () => { EnT.filterBlock = b; EnT.renderList(); }
 }, `${b}ブロック (${cnt})`));
 });
 return wrap;
 },

 getCurrentBlocks() {
 const blocks = new Set();
 EnT.entrants.filter(e => e.event === EnT.filterEvent).forEach(e => {
 blocks.add(e.block || "(未割当)");
 });
 return Array.from(blocks).sort();
 },

 // ── 統計サマリ ──
 renderStats() {
 const wrap = h("div", { className: "grid grid-auto mb-3" });
 Object.entries(EnT.stats).forEach(([ev, st]) => {
 const linkedPct = st.total ? Math.round((st.linked / st.total) * 100) : 0;
 wrap.appendChild(h("div", { className: "stat-box",
 style: { cursor: "pointer",
 ...(ev === EnT.filterEvent ? { borderColor: "var(--pri-l)", background: "var(--pri-bg)" } : {}) },
 onClick: async () => {
 EnT.filterEvent = ev; EnT.filterBlock = "";
 await EnT.fetchValidation(); EnT.render();
 }
 },
 h("div", { className: "stat-num" }, String(st.total)),
 h("div", { className: "stat-label" }, ev),
 h("div", { className: "text-xs", style: { color: "var(--sub)" } },
 `${st.doubles} ダブルス / DB連携 ${linkedPct}%`),
 ));
 });
 return wrap;
 },

 // ── バリデーション結果 ──
 renderValidation() {
 const v = EnT.validation;
 const wrap = h("div", { className: "card",
 style: { borderLeft: "3px solid var(--accent)", padding: "10px 14px" } });
 wrap.appendChild(h("div", { className: "font-bold mb-2" },
 `データチェック (${EnT.filterEvent || '全体'}): エラー ${v.error_count} 件, 警告 ${v.warning_count} 件`));

 // 所属相違 (進学/転職) は確認カードで個別対応 (#192)
 const branchIssues = (v.warnings || []).filter(w => w.type === "branch_mismatch");
 const others = [...(v.errors || []), ...(v.warnings || []).filter(w => w.type !== "branch_mismatch")];

 branchIssues.forEach(w => {
   const card = h("div", { style: { background: "#fffbeb", border: "1px solid #fde68a",
     borderRadius: "8px", padding: "10px 12px", margin: "6px 0" } },
     h("div", { className: "text-sm", style: { fontWeight: 700, color: "#92400e", marginBottom: "6px" } },
       "所属が変わった可能性 (進学・転職など)"),
     h("div", { className: "text-sm", style: { marginBottom: "8px" } }, w.message),
     h("div", { className: "flex gap-2", style: { flexWrap: "wrap" } },
       h("button", { className: "btn btn-sm btn-ok",
         onClick: async () => {
           const r = await api.post(`/api/entrants/${w.entrant_ids[0]}/resolve-branch`,
             { player_id: w.player_id, new_team: w.new_team });
           if (r && r.error) return toast(r.error, "err");
           toast(`同一人物として所属を「${w.new_team}」に更新しました`, "ok");
           EnT.reload();
         } }, `同一人物 → 所属を「${w.new_team}」に更新`),
       h("button", { className: "btn btn-sm btn-ghost",
         title: "別人として扱う (このentrantは新規選手のまま)",
         onClick: () => toast("別人として扱います (変更なし)", "ok") }, "別人として扱う")));
   wrap.appendChild(card);
 });

 others.slice(0, 8).forEach(e => {
 wrap.appendChild(h("div", { className: "text-sm",
 style: { color: e.type === "duplicate" || e.type === "missing_name" ? "var(--accent)" : "var(--warn)" }
 }, `・${e.message}`));
 });
 if (others.length > 8) {
 wrap.appendChild(h("div", { className: "text-xs text-sub" },
 `他 ${others.length - 8} 件...`));
 }
 return wrap;
 },

 // ── 選手リスト本体 ──
 renderList() {
 const wrap = document.getElementById("enListWrap");
 if (!wrap) return;
 clear(wrap);

 let list = EnT.entrants.filter(e => !EnT.filterEvent || e.event === EnT.filterEvent);
 if (EnT.filterBlock) {
 list = list.filter(e => (e.block || "(未割当)") === EnT.filterBlock);
 }
 if (EnT.filterText) {
 const q = EnT.filterText.toLowerCase();
 list = list.filter(e =>
 (e.display_name || "").toLowerCase().includes(q) ||
 (e.team || "").toLowerCase().includes(q) ||
 (e.partner_team || "").toLowerCase().includes(q)
 );
 }
 list.sort((a, b) => (a.seed || 9999) - (b.seed || 9999));

 if (!list.length) {
 wrap.appendChild(h("div", { className: "empty-state" }, "該当する選手がいません。"));
 return;
 }

 // テーブル
 const tbl = h("table", { className: "tbl" });
 tbl.appendChild(h("thead", {}, h("tr", {},
 h("th", { style: { width: "50px" } }, "seed"),
 h("th", { style: { width: "82px" } }, "選手番号"),
 h("th", {}, "氏名"),
 h("th", {}, "所属"),
 h("th", { style: { width: "80px" } }, "ブロック"),
 h("th", { style: { width: "100px" } }, "DB連携"),
 h("th", { style: { width: "140px" } }, "操作"),
 )));
 const tbody = h("tbody", {});
 list.forEach(e => tbody.appendChild(EnT.renderRow(e)));
 tbl.appendChild(tbody);
 wrap.appendChild(tbl);
 wrap.appendChild(h("div", { className: "text-sm text-sub mt-2" },
 `${list.length} / ${EnT.entrants.length} 件`));
 },

 renderRow(e) {
 const tr = h("tr", {});
 tr.appendChild(h("td", { className: "mono" }, e.seed ? "#" + e.seed : "未定"));
 // 選手番号 (大会固有: 左右別) - インライン編集可能
 const bnSide = h("select", {
   className: "input", style: { width: "44px", padding: "2px", fontSize: "11px" },
   onChange: (ev) => EnT.saveBracketNumber(e, null, ev.target.value),
 },
 h("option", { value: "L", selected: e.bracket_side === "L" ? "" : null }, "L"),
 h("option", { value: "R", selected: e.bracket_side === "R" ? "" : null }, "R"),
 );
 const bnNum = h("input", {
   className: "input mono", type: "number", min: "0", max: "999",
   style: { width: "50px", padding: "2px", fontSize: "11px", textAlign: "center" },
   value: e.bracket_number || 0,
   onChange: (ev) => EnT.saveBracketNumber(e, ev.target.value, null),
 });
 tr.appendChild(h("td", { style: { whiteSpace: "nowrap" } }, bnSide, " ", bnNum));
 const nameCell = h("td", {},
 h("div", { className: "font-bold" }, e.display_name || "(氏名未入力)"),
 e.is_doubles && e.partner_name ?
 h("div", { className: "text-xs text-sub" }, `ダブルス (短縮: ${e.display_short})`)
 : null,
 );
 tr.appendChild(nameCell);

 const teamCell = h("td", {},
 e.team || "未登録",
 e.is_doubles && e.partner_team
 ? h("div", { className: "text-xs text-sub" }, "P2: " + e.partner_team)
 : null,
 );
 tr.appendChild(teamCell);
 tr.appendChild(h("td", {}, e.block || h("span", { className: "text-sub" }, "未定")));
 const linkCell = h("td", {});
 if (e.player_id) {
 linkCell.appendChild(h("span", { className: "badge badge-ok" }, "連携済"));
 } else {
 linkCell.appendChild(h("span", { className: "badge badge-sub" }, "未連携"));
 }
 tr.appendChild(linkCell);

 const actCell = h("td", {},
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => EnT.openEdit(e) }, "編集"),
 " ",
 h("button", { className: "btn btn-sm btn-ghost",
 onClick: () => EnT.openLink(e) }, "DB連携"),
 " ",
 A.session?.owner ? h("button", { className: "btn btn-sm btn-danger",
 onClick: () => EnT.deleteEntrant(e) }, "削除") : null,
 );
 tr.appendChild(actCell);
 return tr;
 },

 // ── 新規追加モーダル ──
 openNewEntrant() {
 EnT.openEdit(null);
 },

 // ── 編集モーダル ──
 openEdit(existing) {
 const isNew = !existing;
 const e = existing || {
 event: EnT.filterEvent || "男子シングルス",
 seed: 0, block: "",
 name: "", surname: "", given_name: "",
 partner_name: "", partner_surname: "", partner_given_name: "",
 team: "", partner_team: "",
 is_doubles: 0, gender: "male", category: "general",
 };

 const body = h("div", {},
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "種目"),
 h("input", { className: "input", id: "enEvent", value: e.event || "" })),
 h("div", { className: "field em-hide" },
 h("label", { className: "field-label" }, "シード番号"),
 h("input", { className: "input", id: "enSeed", type: "number", value: e.seed || 0 })),
 ),
 h("div", { className: "two-col" },
 h("div", { className: "field em-hide" },
 h("label", { className: "field-label" }, "ブロック"),
 h("input", { className: "input", id: "enBlock", value: e.block || "" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "ダブルス"),
 h("select", { className: "input", id: "enDoubles" },
 h("option", { value: "0", selected: !e.is_doubles ? "" : null }, "シングルス"),
 h("option", { value: "1", selected: e.is_doubles ? "" : null }, "ダブルス"),
 )),
 ),
 // メンバー1
 h("div", { className: "card", style: { padding: "10px", margin: "8px 0" } },
 h("div", { className: "text-sm font-bold mb-2" }, "選手1"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "苗字"),
 h("input", { className: "input", id: "enSurname", value: e.surname || "" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "名前"),
 h("input", { className: "input", id: "enGivenName", value: e.given_name || "" })),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "所属"),
 h("input", { className: "input", id: "enTeam", value: e.team || "" })),
 ),
 // メンバー2 (ダブルス時)
 h("div", { className: "card", style: { padding: "10px", margin: "8px 0" } },
 h("div", { className: "text-sm font-bold mb-2" }, "選手2 (ダブルスのみ)"),
 h("div", { className: "two-col" },
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "苗字"),
 h("input", { className: "input", id: "enPSurname", value: e.partner_surname || "" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "名前"),
 h("input", { className: "input", id: "enPGivenName", value: e.partner_given_name || "" })),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "所属"),
 h("input", { className: "input", id: "enPTeam", value: e.partner_team || "" })),
 ),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "性別"),
 h("select", { className: "input", id: "enGender" },
 h("option", { value: "male", selected: e.gender === "male" ? "" : null }, "男子"),
 h("option", { value: "female", selected: e.gender === "female" ? "" : null }, "女子"),
 )),
 );

 const foot = h("button", { className: "btn", onClick: async () => {
 const data = {
 event: document.getElementById("enEvent").value.trim(),
 seed: parseInt(document.getElementById("enSeed").value) || 0,
 block: document.getElementById("enBlock").value.trim(),
 is_doubles: parseInt(document.getElementById("enDoubles").value),
 surname: document.getElementById("enSurname").value.trim(),
 given_name: document.getElementById("enGivenName").value.trim(),
 partner_surname: document.getElementById("enPSurname").value.trim(),
 partner_given_name: document.getElementById("enPGivenName").value.trim(),
 team: document.getElementById("enTeam").value.trim(),
 partner_team: document.getElementById("enPTeam").value.trim(),
 gender: document.getElementById("enGender").value,
 };
 if (!data.surname && !data.given_name) {
 return toast("氏名 (苗字 or 名前) を入力してください", "err");
 }
 if (isNew) {
 await api.post(`/api/tournaments/${EnT.tournamentId}/entrants`, data);
 } else {
 data.base_updated_at = existing.updated_at;   // 楽観ロック: 編集開始時の版
 const _r = await api.put(`/api/entrants/${existing.id}`, data);
 if (_r && _r.error) return toast(_r.error, "err");   // 競合(409)等を通知
 }
 toast("保存しました", "ok");
 // 最前面(=この編集モーダル)だけ閉じる。申込一覧から開いた場合に、下の申込一覧を消さず残すため。
 const _bgs = document.querySelectorAll(".modal-bg"); _bgs[_bgs.length - 1]?.remove();
 EnT.reload();
 } }, isNew ? "登録" : "保存");
 openModal(isNew ? "出場選手 新規登録" : "出場選手 編集", body, foot);
 },

 // ── DB連携モーダル ──
 // 選手番号 (大会固有・左右別) を保存
 async saveBracketNumber(entrant, numberStr, sideStr) {
 try {
   const number = numberStr !== null ? (parseInt(numberStr) || 0) : entrant.bracket_number;
   const side = sideStr !== null ? sideStr : (entrant.bracket_side || "");
   await api.put(`/api/entrants/${entrant.id}/bracket-number`, { number, side });
   entrant.bracket_number = number;
   entrant.bracket_side = side;
   toast("選手番号を保存しました", "ok");
 } catch (e) {
   toast("保存失敗: " + e.message, "err");
 }
 },

 async openLink(entrant) {
 const allPlayers = await api.get("/api/players?sort=furigana");
 const isDoubles = !!(entrant.is_doubles || entrant.partner_name);

 // 1メンバー分のリンクセクション (本人 or ペア)
 const buildSection = async (opt) => {
   const sug = await api.get(`/api/entrants/${entrant.id}/suggest-player` + (opt.isPartner ? "?partner=1" : ""));
   let selectedId = opt.currentId || "";
   const doLink = async (pid) => {
     await api.put(`/api/entrants/${entrant.id}/link`, { player_id: pid, is_partner: opt.isPartner });
     toast(pid ? "連携しました" : "連携解除しました", "ok");
     document.querySelector(".modal-bg")?.remove();
     EnT.openLink(Object.assign({}, entrant)); // 最新状態で開き直し
   };
   const searchInput = h("input", { className: "input input-sm", placeholder: "DBから選手検索...", autocomplete: "off" });
   const resultList = h("div", { className: "autoc-list hidden",
     style: { position: "relative", maxHeight: "180px", overflowY: "auto" } });
   searchInput.addEventListener("input", () => {
     const q = searchInput.value.trim().toLowerCase();
     resultList.innerHTML = "";
     if (!q) { resultList.classList.add("hidden"); return; }
     allPlayers.filter(p => p.name.toLowerCase().includes(q) || (p.furigana || "").includes(q))
       .slice(0, 10).forEach(p => {
       resultList.appendChild(h("div", { className: "autoc-item",
         onClick: () => { searchInput.value = `${p.name} (${p.team || "未登録"})`; selectedId = p.id; resultList.classList.add("hidden"); } },
         h("div", { className: "autoc-item-name" }, p.name),
         h("div", { className: "autoc-item-team" }, TT.playerTeamLabel(p) || "未登録")));
     });
     resultList.classList.remove("hidden");
   });
   const linked = !!opt.currentId;
   return h("div", { className: "field" },
     h("div", { className: "flex", style: { justifyContent: "space-between", alignItems: "flex-start", marginBottom: "6px" } },
       h("div", {},
         h("div", { className: "field-label", style: { margin: 0 } }, opt.label),
         h("div", { style: { fontWeight: 700, fontSize: "14px" } }, opt.memberName || "(未設定)"),
         h("div", { className: "text-xs text-sub" }, opt.memberTeam || "(所属なし)")),
       h("span", { style: { fontSize: "11px", fontWeight: 700, padding: "2px 9px", borderRadius: "10px",
         background: linked ? "#dcfce7" : "#fef3c7", color: linked ? "#15803d" : "#92400e" } },
         linked ? "連携済" : "未連携")),
     sug.suggested ? h("div", { style: { background: "#ecfdf5", border: "1px solid #a7f3d0",
       borderRadius: "6px", padding: "8px", margin: "6px 0" } },
       h("div", { className: "text-xs", style: { color: "#065f46", fontWeight: 700 } },
         "DBに同名候補: " + sug.suggested.name + " (" + (TT.playerTeamLabel(sug.suggested) || "未登録") + ")"),
       h("button", { className: "btn btn-sm", style: { marginTop: "5px" },
         onClick: () => doLink(sug.suggested.id) }, "この選手と連携")) : null,
     h("div", { style: { position: "relative", marginTop: "6px" } }, searchInput, resultList),
     h("div", { className: "flex gap-1", style: { marginTop: "8px", flexWrap: "wrap" } },
       h("button", { className: "btn btn-sm",
         onClick: () => { if (!selectedId) return toast("選手を選択してください", "err"); doLink(selectedId); } }, "選択を連携"),
       h("button", { className: "btn btn-sm btn-ghost",
         onClick: async () => {
           await api.post(`/api/entrants/${entrant.id}/create-player`, { is_partner: opt.isPartner });
           toast("新規作成して連携しました", "ok");
           document.querySelector(".modal-bg")?.remove();
           EnT.openLink(Object.assign({}, entrant));
         } }, "新規作成して連携"),
       linked ? h("button", { className: "btn btn-sm btn-ghost", style: { color: "#b91c1c" },
         onClick: () => doLink(null) }, "連携解除") : null,
     ),
   );
 };

 // 最新の entrant を取得 (連携状態を反映)
 try { const fresh = await api.get(`/api/entrants/${entrant.id}`); if (fresh && !fresh.error) entrant = fresh; } catch (e) {}

 const body = h("div", {});
 body.appendChild(h("div", { className: "text-xs text-sub", style: { marginBottom: "8px" } },
   isDoubles ? "ダブルス: ペア2名をそれぞれ個別にマスタDBへ連携できます。"
             : "この出場選手をマスタDBの選手に連携します。"));
 body.appendChild(await buildSection({ label: isDoubles ? "選手1 (本人)" : "選手",
   memberName: entrant.name, memberTeam: entrant.team, isPartner: false, currentId: entrant.player_id }));
 if (isDoubles) {
   body.appendChild(await buildSection({ label: "選手2 (ペア)",
     memberName: entrant.partner_name, memberTeam: entrant.partner_team || entrant.team,
     isPartner: true, currentId: entrant.partner_player_id }));
 }
 body.appendChild(h("div", { className: "text-xs text-sub", style: { marginTop: "6px" } },
   "DB連携すると、この大会の結果が各選手の個人成績に蓄積されます。"));
 const foot = h("button", { className: "btn btn-ghost",
   onClick: () => document.querySelector(".modal-bg")?.remove() }, "閉じる");
 openModal(isDoubles ? "DB連携 (ペア2名)" : "DB連携", body, foot);
 },

 async deleteEntrant(e) {
 if (!confirm(`「${e.display_name}」を削除しますか？ (関連する試合の選手参照もクリアされます)`)) return;
 await api.del(`/api/entrants/${e.id}`);
 toast("削除しました", "ok");
 EnT.reload();
 },

 // ── Excel/JSONインポートモーダル ──
 openExcelImport() {
 const body = h("div", {},
 h("div", { className: "text-sm mb-3" },
 "JSON ファイルを選択するか、テキストを直接貼り付けてください。"),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "JSON ファイル"),
 h("input", { type: "file", id: "enImpFile", accept: ".json", className: "input" })),
 h("div", { className: "field" },
 h("label", { className: "field-label" }, "またはテキスト直接貼り付け"),
 h("textarea", { id: "enImpText", rows: 8,
 style: { fontFamily: "monospace", fontSize: "11px" },
 placeholder: '{ "format": "tabletennis-tournament-v1", "brackets": [...] }' })),
 h("div", { className: "field mt-2" },
 h("label", { className: "flex gap-2", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "enImpReplace", checked: "" }),
 h("span", {}, "今ある同じ種目の表と入れ替える（今の試合は消えます。申込は消えません）"),
 )),
 h("div", { className: "field" },
 h("label", { className: "flex gap-2", style: { alignItems: "center" } },
 h("input", { type: "checkbox", id: "enImpAutoLink" }),
 h("span", {}, "マスタDB の選手と自動連携 (同名同所属を探す)"),
 )),
 h("div", { className: "text-sm text-sub mt-2" },
 "Excel ファイルから取り込む場合: 先にコマンドで JSON 化してください:",
 h("pre", { className: "mono mt-1",
 style: { background: "#f1f5f9", padding: "6px 10px", fontSize: "11px",
 borderRadius: "4px", overflowX: "auto" } },
 "python3 tools/parse_jtta_excel.py 大会.xlsx --all-sheets --output bracket.json"),
 ),
 );
 const foot = h("button", { className: "btn", onClick: async () => {
 let text = document.getElementById("enImpText").value.trim();
 const file = document.getElementById("enImpFile").files[0];
 if (file) text = await file.text();
 if (!text) return toast("JSONを貼り付けるかファイルを選択してください", "err");
 let data;
 try { data = JSON.parse(text); }
 catch (e) { return toast("JSON 解析失敗: " + e.message, "err"); }
 data.regenerate = document.getElementById("enImpReplace").checked;
 data.auto_link_to_players = document.getElementById("enImpAutoLink").checked;
 const r = await BracketImport.run(EnT.tournamentId, data);
 if (!r) return;
 if (r.error) return toast(r.error, "err");
 const fails = BracketImport.failedText(r);
 const summary = r.imported
 ? r.imported.map(x => `${x.event}: ${x.entrants_created || 0}名`).join(", ")
 : `${r.entrants_created || 0}名取込`;
 if (fails) toast("一部失敗: " + fails, "err"); else toast("取込成功: " + summary, "ok");
 document.querySelector(".modal-bg")?.remove();
 EnT.reload();
 } }, "取込");
 openModal("Excel/JSON 一括取込", body, foot);
 },

 // ── ブラケット生成 (この種目で) ──
 async openBracketGenFromHere() {
 if (!EnT.filterEvent) return toast("種目を選択してください", "err");
 const entrants = EnT.entrants.filter(e => e.event === EnT.filterEvent);
 if (entrants.length < 2) return toast("出場選手が2人未満です", "err");
 if (!confirm(`${EnT.filterEvent} (${entrants.length}名) でブラケット生成しますか？\n既存の対戦は削除されます。`)) return;
 const body = { event: EnT.filterEvent, entrant_ids: entrants.map(e => e.id), regenerate: true,
   base_rev: O._bracketRev && O._bracketRev[EnT.filterEvent] };   // 同時作業ガード
 let r = await api.post(`/api/tournaments/${EnT.tournamentId}/bracket`, body);
 if (r && r.needs_force) {
 if (!confirm(r.error + "\n\n結果入力済みの試合も消して作り直しますか？")) return;
 r = await api.post(`/api/tournaments/${EnT.tournamentId}/bracket`, { ...body, force: true });
 }
 if (r.error) return toast(r.error, "err");
 if (r.bracket_rev) { O._bracketRev = O._bracketRev || {}; O._bracketRev[EnT.filterEvent] = r.bracket_rev; }
 toast(`${r.total_matches} 試合を生成しました (${r.total_rounds} ラウンド)`, "ok");
 EnT.reload();
 },

 // ── CSV エクスポート ──
 async exportCSV() {
 const rows = [["seed", "種目", "ブロック", "氏名", "所属", "ふりがな", "ダブルス", "ペア氏名", "ペア所属", "性別", "DB連携"]];
 const list = EnT.entrants.filter(e => !EnT.filterEvent || e.event === EnT.filterEvent);
 list.forEach(e => rows.push([
 e.seed || "",
 e.event || "",
 e.block || "",
 e.display_name,
 e.team || "",
 e.furigana || "",
 e.is_doubles ? "ダブルス" : "シングル",
 e.partner_name || "",
 e.partner_team || "",
 e.gender === "female" ? "女子" : "男子",
 e.player_id ? "連携済" : "未連携",
 ]));
 const tournament = document.getElementById("enTournamentSel")?.selectedOptions[0]?.dataset;
 downloadCSV(KTTAFiles.file("出場者一覧", tournament, "csv", EnT.filterEvent || "全種目"), rows);
 },
};

// ── トーナメント管理タブ (TMgmt) ───────────────────────────────
// 進行管理と選手DBの間。大会/種目を選び、左=エクセル風グリッド(編集)/右=表ツリー(確認)。
// 表示は O.renderPaperBracket を再利用(旧 renderVisualBracket は撤去済み)、編集は割当表(表を編集)へ誘導。
// 組合せ表を枠番号で編集する専用画面。出場選手の配置、枠の入れ替え、配置の確認と保存を扱う。
const TMgmt = {
  tournamentId: null,
  event: null,
  _entrants: [],
  _bracket: null,

  // 直近の選択(大会/種目)を保存・復元。リロードしても大会選択画面に戻らないように。
  _saveState() { try { localStorage.setItem("tm_state", JSON.stringify({ tid: TMgmt.tournamentId, event: TMgmt.event })); } catch (e) {} },
  _loadState() { try { return JSON.parse(localStorage.getItem("tm_state") || "null"); } catch (e) { return null; } },

  async init() {
    const sel = document.getElementById("tmTournamentSel");
    if (!sel) return;
    let ts = (A.state && A.state.tournaments) || [];
    if (!ts.length) ts = (await api.get("/api/tournaments")) || [];
    clear(sel);
    sel.appendChild(h("option", { value: "" }, "大会を選択…"));
    ts.forEach(t => sel.appendChild(h("option",
      { value: t.id, dataset: { status: t.status || "", date: t.date || "", name: t.name || "" } }, t.name)));
    sel.onchange = () => TMgmt.selectTournament(sel.value);
    TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
    const evSel = document.getElementById("tmEventSel");
    evSel.onchange = () => TMgmt.selectEvent(evSel.value);
    // メモリに無ければ localStorage から直近選択を復元(リロード対策)。
    if (!TMgmt.tournamentId) { const s = TMgmt._loadState(); if (s && s.tid) { TMgmt.tournamentId = s.tid; TMgmt.event = s.event || null; } }
    if (TMgmt.tournamentId && ts.find(t => t.id === TMgmt.tournamentId)) {
      sel.value = TMgmt.tournamentId;
      TT.mountTournamentSelect(sel, { accent: "#0e8fa3", accentBg: "#e6f6f8" });
      await TMgmt.selectTournament(TMgmt.tournamentId, TMgmt.event);
    }
  },

  async selectTournament(id, keepEvent) {
    TMgmt.tournamentId = id || null;
    TMgmt.event = keepEvent || null;
    TMgmt._saveState();
    const evSel = document.getElementById("tmEventSel");
    evSel.innerHTML = "";
    document.getElementById("tmMain").innerHTML = "";
    document.getElementById("tmStatus").textContent = "";
    if (!id) return;
    const ents = (await api.get(`/api/tournaments/${id}/entrants`)) || [];
    TMgmt._entrants = Array.isArray(ents) ? ents : [];
    const events = [...new Set(TMgmt._entrants.map(e => e.event).filter(Boolean))];
    evSel.appendChild(h("option", { value: "" }, "種目を選択…"));
    events.forEach(ev => evSel.appendChild(h("option", { value: ev }, ev)));
    if (keepEvent && events.includes(keepEvent)) { evSel.value = keepEvent; await TMgmt.selectEvent(keepEvent); }
    else if (events.length === 1) { evSel.value = events[0]; await TMgmt.selectEvent(events[0]); }
  },

  async selectEvent(ev) {
    TMgmt.event = ev || null;
    TMgmt._saveState();
    TMgmt._treeEdit = false;   // 種目切替時は編集モードを安全側(OFF)へ
    if (!ev) { document.getElementById("tmMain").innerHTML = ""; document.getElementById("tmStatus").textContent = ""; return; }
    await TMgmt.reload();
  },

  async reload() {
    const tid = TMgmt.tournamentId, ev = TMgmt.event;
    if (!tid || !ev) return;
    const main = document.getElementById("tmMain");
    main.innerHTML = "読込中…";
    try {
      const ents = (await api.get(`/api/tournaments/${tid}/entrants`)) || [];
      TMgmt._entrants = (Array.isArray(ents) ? ents : []).filter(e => e.event === ev);
      const bdata = await api.get(`/api/tournaments/${tid}/bracket/export?event=` + encodeURIComponent(ev));
      // base_rev は大会+種目スコープの grid 応答(bracket_rev)を使う。event名のみキーの共有キャッシュ
      // O._bracketRev は使わない(別大会のrevで汚すと進行管理タブで偽409が起きるため)。
      TMgmt._bracket = (bdata && bdata.error) ? null : bdata;
      if (TMgmt._bracket) {
        const grid = await api.get(`/api/tournaments/${tid}/bracket/grid?event=` + encodeURIComponent(ev));
        TMgmt._grid = (grid && !grid.error) ? grid : null;
        TMgmt._gridRev = TMgmt._grid ? TMgmt._grid.bracket_rev : null;
      } else { TMgmt._grid = null; TMgmt._gridRev = null; }
      const iss = await api.get(`/api/tournaments/${tid}/entry-issues`);
      TMgmt._issues = (iss && Array.isArray(iss.items)) ? iss : { items: [] };
      TMgmt.render();
    } catch (e) {
      main.innerHTML = "";
      main.appendChild(h("div", { className: "tm-empty", style: { color: "#dc2626" } }, "読込失敗: " + e.message));
    }
  },

  render() {
    const main = document.getElementById("tmMain");
    main.innerHTML = "";
    const b = TMgmt._bracket;
    const status = document.getElementById("tmStatus");
    if (!b || !b.matches || !b.matches.length) {
      status.textContent = TMgmt._entrants.length ? ("出場 " + TMgmt._entrants.length + "名・表は未作成") : "";
      main.appendChild(h("div", { className: "tm-empty" },
        "この種目のトーナメント表はまだありません。",
        h("div", { style: { marginTop: "8px", fontSize: "13px" } },
          "「進行管理」または「申込一覧」から表を生成してください（編集グリッドは表の作成後に使えます）。")));
      return;
    }
    status.textContent = "ブラケット" + b.bracket_size + "・" + b.total_rounds + "回戦・出場" + TMgmt._entrants.length + "名";
    TMgmt.renderIntegrity(main);
    // 左右分割をやめ、「枠の編集」「トーナメント表」のタブ切替で各画面を全幅表示(視認性優先)。
    const tab = TMgmt._tab === "bracket" ? "bracket" : "grid";
    const mkTab = (key, label) => h("button",
      { className: "tm-tab" + (tab === key ? " active" : ""),
        onClick: () => { TMgmt._tab = key; TMgmt.render(); } }, label);
    main.appendChild(h("div", { className: "tm-tabs" }, mkTab("grid", "枠の編集"), mkTab("bracket", "トーナメント表")));
    if (tab === "bracket") {
      const editOn = false;   // 旧編集はP8で撤去(組合せの編集は申込一覧の「表を編集」に一本化)
      // 編集専用ビューであることの明示(呼出・結果入力は進行管理で)。
      main.appendChild(h("div", { className: "tm-editnote" },
        "ここは組み合わせ（配置）の編集専用です。試合の呼出・結果入力・進行は「進行管理(LIVE)」で行います。"));
      // 進行開始後(実戦の結果あり=不戦勝/BYE除く)の編集は確定試合に影響しうる旨を警告。
      const hasResults = (b.matches || []).some(m => (m.status === "completed" || m.status === "on_table")
        && m.player1_name && m.player2_name && m.player1_name !== "BYE" && m.player2_name !== "BYE");
      if (hasResults) main.appendChild(h("div", { className: "tm-editwarn" },
        "この種目はすでに試合結果があります。配置の変更は確定済みの試合に影響することがあります（確定/試合中の枠は編集できません）。"));
      main.appendChild(h("div", { style: { marginBottom: "8px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
        h("span", { style: { fontSize: "12.5px", color: "#57534e" } },
          "組合せの編集は 申込一覧 → 種目タブ → 「表を編集」 に統合されました(ここは閲覧のみ)。"),
        // ミス編集対策: 直前の編集をその場で取り消す(進行管理の Undo と同じ op_log を使用)。
        h("button", { className: "btn btn-sm", style: { background: "#fffbeb", color: "#b45309", borderColor: "#fcd34d" },
          title: "直前の編集（枠の設定・選手入替・試合入替など）を1つ取り消します",
          onClick: () => TMgmt._undoLast() }, "↶ 直前の編集を取り消す"),
        editOn ? h("span", { style: { fontSize: "12px", color: "#64748b" } },
          "クリックで枠編集 / ドラッグで選手入替 / ⇄で試合まるごと入替") : null));
      const tree = h("div", { className: "tm-tree-pane" });
      tree.appendChild(O.renderPaperBracket(b, { editable: editOn, ctx: TMgmt._treeCtx() }));   // 紙面ミラー(承認案1)
      main.appendChild(tree);
    } else {
      const pane = h("div", { className: "tm-grid-pane" });
      TMgmt.renderGrid(pane);
      main.appendChild(pane);
    }
  },

  // ── エクセル風 枠グリッド(左ペイン) ──────────────────────────
  renderGrid(container) {
    const g = TMgmt._grid;
    if (!g || !g.rows || !g.rows.length) {
      container.appendChild(h("div", { className: "tm-empty", style: { textAlign: "left" } }, "枠データを取得できませんでした。"));
      return;
    }
    container.appendChild(h("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "6px" } },
      h("button", { className: "btn btn-sm", onClick: () => TMgmt._openAddSeed() }, "＋ シードを追加"),
      h("span", { style: { fontSize: "12px", color: "#64748b" } },
        "セルをクリックで編集(Enter/Tab確定・Esc取消)。⋮で枠の操作(選手置換/BYE/登場回戦/相方入替)。")));
    const tbl = h("table", { className: "tm-grid" });
    tbl.appendChild(h("thead", {}, h("tr", {},
      ["枠", "選手名", "所属", "ふりがな", "シード", "登場R", "相手", "操作"].map(t => h("th", {}, t)))));
    const tbody = h("tbody", {});
    // 番号は実枠だけに連番(BYEは欠番=番号を振らない)。#1がシード→次の対戦は2から。
    let _slotN = 0;
    g.rows.forEach(row => TMgmt._appendGridRows(tbody, row, row.is_bye ? null : (++_slotN)));
    tbl.appendChild(tbody);
    container.appendChild(tbl);
  },

  _menuBtn(row, rowSpan) {
    const td = h("td", { style: { textAlign: "center" } });
    if (rowSpan && rowSpan > 1) td.rowSpan = rowSpan;
    td.appendChild(h("button", { className: "tm-menu-btn", title: "枠の操作", onClick: () => TMgmt._rowMenu(row) }, "⋮"));
    return td;
  },

  _appendGridRows(tbody, row, slotNo) {
    // 番号は実枠だけの連番(slotNo)。BYEは欠番(null)=「—」表示で番号を振らない。
    if (row.is_bye) {
      tbody.appendChild(h("tr", { className: "tm-row-bye" },
        h("td", { className: "tm-pos tm-pos-empty" }, ""),
        h("td", { colSpan: 6, style: { color: "#94a3b8", fontStyle: "italic" } }, "BYE（欠番・シード不戦勝）"),
        TMgmt._menuBtn(row, 1)));
      return;
    }
    if (!row.entrant_id) {
      tbody.appendChild(h("tr", {},
        h("td", { className: "tm-pos tm-pos-empty" }, slotNo),
        h("td", { colSpan: 6, style: { color: "#cbd5e1" } }, "（空き）"),
        TMgmt._menuBtn(row, 1)));
      return;
    }
    const seedTd = TMgmt._cell(row.seed || "", (v) => TMgmt._commitSeed(row, v), { numeric: true, rowSpan: row.is_doubles ? 2 : 1 });
    // 登場R: クリックでシード(登場回戦)を指定/解除(set-seed-round)。シードは表から消えてもグリッドで管理できる。
    const erTd = h("td", { className: "tm-cell-edit", rowSpan: row.is_doubles ? 2 : 1, style: { textAlign: "center", color: ((row.entry_round || 1) > 1) ? "#b45309" : "#64748b", fontWeight: ((row.entry_round || 1) > 1) ? 700 : 400 },
      title: "クリックでシード(登場回戦)を指定/解除",
      onClick: () => O._seedMenu(TMgmt._treeCtx(), row.entrant_id, row.display_name || row.surname || row.name || "") },
      ((row.entry_round || 1) > 1) ? ("SS" + row.entry_round) : "1");
    const oppTd = h("td", { rowSpan: row.is_doubles ? 2 : 1, style: { color: "#64748b", fontSize: "12px" } }, row.opponent || "未定");
    // 直前に編集した選手(メンバー)の行を黄色で表示。
    const le = TMgmt._lastEdited;
    const editedCls = (p) => (le && le.entrant_id === row.entrant_id && le.isPartner === p) ? "tm-edited" : "";
    // 「選手名」は姓名フリー入力をやめ、選手マスタDBから検索して設定する(クリックでセル直下に検索ドロップ)。
    if (row.is_doubles) {
      tbody.appendChild(h("tr", { className: editedCls(false) },
        h("td", { className: "tm-pos", rowSpan: 2 }, slotNo, h("div", { style: { fontSize: "11px", color: "#94a3b8", fontWeight: 400 } }, "ﾀﾞﾌﾞﾙｽ")),
        TMgmt._playerSearchCell(row, false),
        TMgmt._teamSearchCell(row, false),
        TMgmt._cell(row.furigana, (v) => TMgmt._commitField(row, "furigana", v)),
        seedTd, erTd, oppTd, TMgmt._menuBtn(row, 2)));
      tbody.appendChild(h("tr", { className: editedCls(true) },
        TMgmt._playerSearchCell(row, true),
        TMgmt._teamSearchCell(row, true),
        TMgmt._cell(row.partner_furigana, (v) => TMgmt._commitField(row, "partner_furigana", v))));
      return;
    }
    tbody.appendChild(h("tr", { className: editedCls(false) },
      h("td", { className: "tm-pos" }, slotNo),
      TMgmt._playerSearchCell(row, false),
      TMgmt._teamSearchCell(row, false),
      TMgmt._cell(row.furigana, (v) => TMgmt._commitField(row, "furigana", v)),
      seedTd, erTd, oppTd, TMgmt._menuBtn(row, 1)));
  },

  // 選手マスタDBを一度だけ取得(検索用キャッシュ)。
  async _ensurePlayers() {
    if (TMgmt._allPlayers) return;
    try { TMgmt._allPlayers = (await api.get("/api/players?sort=furigana")) || []; }
    catch (e) { TMgmt._allPlayers = []; }
  },
  // 選手名セル: クリックでセル直下にDB検索ドロップを出し、選手マスタから選んで設定する。
  _playerSearchCell(row, isPartner) {
    const curName = isPartner
      ? ((row.partner_surname || "") + " " + (row.partner_given_name || "")).trim()
      : ((row.surname || "") + " " + (row.given_name || "")).trim();
    const td = h("td", { className: "tm-cell-edit" });
    const showDisp = () => { td.replaceChildren(h("span", {}, curName || "（クリックで選手DB検索）")); };
    showDisp();
    td.onclick = async () => {
      if (td.querySelector("input")) return;
      await TMgmt._ensurePlayers();
      const input = h("input", { type: "text", placeholder: "氏名・所属・ふりがなで検索…", value: "" });
      const list = h("div", { className: "tm-psearch" });
      const wrap = h("div", { style: { position: "relative" } }, input, list);
      td.replaceChildren(wrap);
      input.focus();
      const render = () => {
        const q = input.value.trim();
        list.replaceChildren();
        const all = TMgmt._allPlayers || [];
        const items = q ? all.filter(p => ((p.name || "") + (p.furigana || "") + (p.team || "")).includes(q)).slice(0, 12) : [];
        items.forEach(p => list.appendChild(h("div", { className: "tm-psearch-item",
          onMouseDown: (e) => { e.preventDefault(); td.replaceChildren(h("span", { style: { color: "#94a3b8" } }, "…")); TMgmt._applyMemberFromPlayer(row, isPartner, p.id); } },
          h("span", { style: { fontWeight: 600 } }, p.name),
          h("span", { className: "text-xs text-sub", style: { marginLeft: "6px" } }, (p.team || "") + (p.furigana ? "  " + p.furigana : "")))));
        if (q && !items.some(p => (p.name || "") === q)) {
          list.appendChild(h("div", { className: "tm-psearch-item tm-psearch-new",
            onMouseDown: (e) => { e.preventDefault(); td.replaceChildren(h("span", { style: { color: "#94a3b8" } }, "…")); TMgmt._applyNewPlayer(row, isPartner, q); } },
            "＋「" + q + "」を選手DBに新規登録"));
        }
      };
      input.addEventListener("input", render);
      input.addEventListener("keydown", (e) => { if (e.key === "Escape") showDisp(); });
      input.addEventListener("blur", () => setTimeout(showDisp, 200));
      render();
    };
    return td;
  },
  async _applyMemberFromPlayer(row, isPartner, playerId) {
    try {
      let r = await api.post(`/api/entrants/${row.entrant_id}/member-from-player`, { is_partner: isPartner, player_id: playerId });
      if (r && r.error) { toast(r.error, "err"); return; }
      // 同じ氏名の他エントリー(他ペア/種目)があれば、同じ選手として一括反映するか確認。
      if (r && Array.isArray(r.name_matches) && r.name_matches.length) {
        const evs = [...new Set(r.name_matches.map(m => m.event))].join("・");
        if (confirm(`他に ${r.name_matches.length}件 の同じ氏名のエントリー（${evs}）があります。\n同じ選手として全て同じに更新しますか？\n（別人の同姓同名なら「キャンセル」してください）`)) {
          r = await api.post(`/api/entrants/${row.entrant_id}/member-from-player`, { is_partner: isPartner, player_id: playerId, apply_name_matches: true });
          if (r && r.error) { toast(r.error, "err"); }
        }
      }
      if (r && r.bracket_rev) TMgmt._gridRev = r.bracket_rev;
      TMgmt._lastEdited = { entrant_id: row.entrant_id, isPartner: !!isPartner };   // 直前に編集した選手=黄色表示
      toast("選手を設定しました" + ((r && r.propagated) ? `（他${r.propagated}件にも反映）` : ""), "ok");
      await TMgmt.reload();
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },
  async _applyNewPlayer(row, isPartner, name) {
    try {
      const p = await api.post("/api/players", { name, gender: "male", category: "general" });
      if (p && p.error) { toast(p.error, "err"); return; }   // 登録団体名等は弾かれる
      if (!p || !p.id) { toast("選手の作成に失敗しました", "err"); return; }
      TMgmt._allPlayers = null;   // キャッシュを次回更新
      await TMgmt._applyMemberFromPlayer(row, isPartner, p.id);
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },

  // 登録団体マスタを一度だけ取得(所属の選択用キャッシュ)。
  async _ensureTeams() {
    if (TMgmt._allTeams) return;
    try { TMgmt._allTeams = ((await api.get("/api/registered-teams")) || []).map(t => t.name); }
    catch (e) { TMgmt._allTeams = []; }
  },
  // 所属セル: クリックでセル直下に登録団体の検索ドロップを出し、一覧から選択(または手入力)する。
  _teamSearchCell(row, isPartner) {
    const field = isPartner ? "partner_team" : "team";
    const cur = isPartner ? (row.partner_team || "") : (row.team || "");
    const td = h("td", { className: "tm-cell-edit" });
    const showDisp = () => { td.replaceChildren(h("span", {}, cur || "未登録")); };
    showDisp();
    td.onclick = async () => {
      if (td.querySelector("input")) return;
      await TMgmt._ensureTeams();
      const input = h("input", { type: "text", placeholder: "所属を一覧から選択/入力…", value: "" });   // 空start=全団体を一覧表示
      const list = h("div", { className: "tm-psearch" });
      const wrap = h("div", { style: { position: "relative" } }, input, list);
      td.replaceChildren(wrap);
      input.focus(); try { input.select(); } catch (e) {}
      const render = () => {
        const q = input.value.trim();
        list.replaceChildren();
        const all = TMgmt._allTeams || [];
        const items = (q ? all.filter(t => t.includes(q)) : all).slice(0, 40);   // 空欄時は全団体を一覧表示
        items.forEach(t => list.appendChild(h("div", { className: "tm-psearch-item",
          onMouseDown: (e) => { e.preventDefault(); td.replaceChildren(h("span", { style: { color: "#94a3b8" } }, "…")); TMgmt._commitField(row, field, t); } }, t)));
        if (q && !all.some(t => t === q)) {
          list.appendChild(h("div", { className: "tm-psearch-item tm-psearch-new",
            onMouseDown: (e) => { e.preventDefault(); td.replaceChildren(h("span", { style: { color: "#94a3b8" } }, "…")); TMgmt._applyNewTeam(row, field, q); } },
            "＋「" + q + "」を登録団体に追加して設定"));
        }
      };
      input.addEventListener("input", render);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape") showDisp();
        else if (e.key === "Enter") { e.preventDefault(); td.replaceChildren(h("span", { style: { color: "#94a3b8" } }, "…")); TMgmt._commitField(row, field, input.value.trim()); }   // 手入力確定(一覧外も可)
      });
      input.addEventListener("blur", () => setTimeout(showDisp, 200));
      render();
    };
    return td;
  },
  async _applyNewTeam(row, field, name) {
    try { await api.post("/api/registered-teams", { name }); } catch (e) { /* 重複/失敗でも所属は設定 */ }
    TMgmt._allTeams = null;   // キャッシュ更新
    TMgmt._commitField(row, field, name);
  },

  // 編集可能セル: クリックで input 化、Enter/Tab/blurで確定、Escで取消
  _cell(value, commit, opts) {
    opts = opts || {};
    const disp = (v) => (v === "" || v == null) ? "" : String(v);
    const td = h("td", { className: "tm-cell-edit" });
    if (opts.rowSpan && opts.rowSpan > 1) td.rowSpan = opts.rowSpan;
    td.appendChild(h("span", {}, disp(value)));
    td.onclick = () => {
      if (td.querySelector("input")) return;
      const input = h("input", { type: opts.numeric ? "number" : "text", value: value == null ? "" : String(value) });
      td.innerHTML = ""; td.appendChild(input);
      input.focus(); try { input.select(); } catch (e) {}
      let done = false;
      const finish = async (save) => {
        if (done) return; done = true;
        const nv = input.value;
        if (save && String(nv) !== String(value == null ? "" : value)) {
          td.innerHTML = ""; td.appendChild(h("span", { style: { color: "#94a3b8" } }, "…"));
          await commit(nv);   // commit が grid 再描画(updated_at/表示名を正に)
        } else {
          td.innerHTML = ""; td.appendChild(h("span", {}, disp(value)));
        }
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        else if (e.key === "Escape") { e.preventDefault(); finish(false); }
        else if (e.key === "Tab") { finish(true); }   // 既定のTabでフォーカス移動、値は確定
      });
      input.addEventListener("blur", () => finish(true));
    };
    return td;
  },

  // PUT応答(entrant)からグリッド行をその場で更新。再取得をスキップしても updated_at/表示が正に保たれる。
  _patchRowFromEntrant(row, e) {
    if (!e) return;
    ["updated_at", "surname", "given_name", "furigana", "team", "seed", "entry_round",
      "name", "display_name", "gender", "partner_gender",
      "partner_surname", "partner_given_name", "partner_team", "partner_furigana"].forEach(k => {
      if (k in e) row[k] = e[k];
    });
  },

  async _commitField(row, field, value) {
    if (!row.entrant_id) { toast("この枠は選手が未割当です", "err"); return; }
    const tid = TMgmt.tournamentId, ev = TMgmt.event;
    try {
      const r = await api.put(`/api/entrants/${row.entrant_id}`, { [field]: value, base_updated_at: row.updated_at });
      if (!r || r.error || r.conflict) { toast((r && r.error) || "更新に失敗しました", "err"); return TMgmt.reload(); }
      TMgmt._lastEdited = { entrant_id: row.entrant_id, isPartner: /^partner_/.test(field) };   // 直前に編集した選手=黄色表示
      TMgmt._patchRowFromEntrant(row, r);   // 行をその場更新(連続編集でも updated_at が最新=偽競合を防ぐ)
      // 氏名(姓/名)・所属は表(matches の非正規化名・完了試合の勝敗名)へ再同期。resync は冪等で楽観ロック不要。
      if (/^(surname|given_name|team|partner_surname|partner_given_name|partner_team)$/.test(field)) {
        const rs = await api.post(`/api/tournaments/${tid}/bracket/resync-names`, { event: ev });
        if (rs && rs.error) { toast(rs.error, "err"); return TMgmt.reload(); }
        if (rs && rs.bracket_rev) TMgmt._gridRev = rs.bracket_rev;
        TMgmt._scheduleTreeRefresh();
      }
      await TMgmt._reloadGridOnly();
      toast("更新しました", "ok");
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); TMgmt.reload(); }
  },

  async _commitSeed(row, value) {
    if (!row.entrant_id) { toast("この枠は選手が未割当です", "err"); return; }
    const tid = TMgmt.tournamentId;
    try {
      const r = await api.put(`/api/tournaments/${tid}/entries/${row.entrant_id}/seed`, { seed: parseInt(value) || 0 });
      if (!r || r.error) { toast((r && r.error) || "シードの更新に失敗しました", "err"); return TMgmt.reload(); }
      if (r && r.seed != null) row.seed = r.seed;
      await TMgmt._reloadGridOnly();   // seed は生成済み表/revに影響しない(再同期不要)
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); TMgmt.reload(); }
  },

  // グリッドを再取得して左ペインを再描画。他セル編集中(input開)なら破壊的再描画を避け(打鍵保護)、
  // 取得中に種目/大会が切替わった場合は描画を破棄(stale-guard)。
  async _reloadGridOnly() {
    const pane0 = document.querySelector("#tmMain .tm-grid-pane");
    if (pane0 && pane0.querySelector("input")) return;   // 編集中: 行はcommit時にその場更新済みなので安全
    const tid = TMgmt.tournamentId, ev = TMgmt.event;
    try {
      const grid = await api.get(`/api/tournaments/${tid}/bracket/grid?event=` + encodeURIComponent(ev));
      if (TMgmt.tournamentId !== tid || TMgmt.event !== ev) return;
      if (grid && !grid.error) { TMgmt._grid = grid; TMgmt._gridRev = grid.bracket_rev; }
      const pane = document.querySelector("#tmMain .tm-grid-pane");   // 表タブ表示中はnull=データ更新のみ(切替時に最新で描画)
      if (pane && !pane.querySelector("input")) { pane.replaceChildren(); TMgmt.renderGrid(pane); }
    } catch (e) { /* 一時障害は次の編集/再読込で回復 */ }
  },

  // 右ツリーを遅延更新(連続編集をまとめる)。取得中に種目/大会が切替わった場合は破棄。
  _scheduleTreeRefresh() {
    clearTimeout(TMgmt._treeTimer);
    TMgmt._treeTimer = setTimeout(async () => {
      const tid = TMgmt.tournamentId, ev = TMgmt.event;
      if (!tid || !ev) return;
      try {
        const bdata = await api.get(`/api/tournaments/${tid}/bracket/export?event=` + encodeURIComponent(ev));
        if (TMgmt.tournamentId !== tid || TMgmt.event !== ev) return;
        if (bdata && !bdata.error) {
          TMgmt._bracket = bdata;
          const tree = document.querySelector("#tmMain .tm-tree-pane");   // 表タブ表示中のみその場更新(編集タブ時はデータのみ反映)
          if (tree) { tree.replaceChildren(); tree.appendChild(O.renderPaperBracket(bdata, { readOnly: true })); }
        }
      } catch (e) { /* 一時障害は無視 */ }
    }, 400);
  },

  // ── [⋮] 枠操作(構造変化を伴う書込: base_rev ガード付き・成功で全再読込) ──────────
  async _bracketWrite(path, body, modal, okMsg) {
    const tid = TMgmt.tournamentId;
    try {
      let r = await api.post(`/api/tournaments/${tid}${path}`, { ...body, base_rev: TMgmt._gridRev });
      if (r && r.needs_force) {
        if (!confirm((r.error || "結果に影響する可能性があります") + "\n\n強制的に実行しますか？")) return;
        r = await api.post(`/api/tournaments/${tid}${path}`, { ...body, force: true, base_rev: TMgmt._gridRev });
      }
      if (!r || r.error || r.conflict) {
        toast((r && r.error) || "操作に失敗しました", "err");
        if (r && r.conflict) { if (modal) modal.remove(); return TMgmt.reload(); }
        return;
      }
      if (r.bracket_rev) TMgmt._gridRev = r.bracket_rev;
      if (modal) modal.remove();
      toast(okMsg, "ok");
      await TMgmt.reload();   // 構造が変わるので全再読込(グリッド+ツリー)
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },

  _rowMenu(row) {
    const has = !!row.entrant_id && !row.is_bye;
    const label = row.is_bye ? "BYE（シード扱い）" : (has ? (row.display_name || row.slot_name || "選手") : "（空き）");
    const body = h("div", { className: "tm-menu", style: { minWidth: "320px", display: "flex", flexDirection: "column", gap: "10px" } });
    body.appendChild(h("div", { style: { fontWeight: 700, fontSize: "14px" } },
      (row.pos * 2 + row.slot) + "番枠 ・ " + label));
    let modal;
    if (has) {
      const erSel = h("select", {}, [1, 2, 3, 4, 5, 6].map(n => h("option", { value: n, selected: n === (row.entry_round || 1) }, n + "回戦")));
      const sideSel = h("select", {}, [["top", "上側"], ["bottom", "下側"]].map(a => h("option", { value: a[0] }, a[1])));
      body.appendChild(h("div", { className: "tm-menu-sec" },
        h("div", { className: "tm-menu-h" }, "登場回戦（シード繰り上げ）"),
        h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
          erSel, sideSel,
          h("button", { className: "btn btn-sm", onClick: () => TMgmt._doPromote(row, parseInt(erSel.value) || 1, sideSel.value, modal) }, "変更"))));
      if (row.is_doubles) {
        const others = ((TMgmt._grid && TMgmt._grid.rows) || []).filter(r => r.is_doubles && r.entrant_id && r.entrant_id !== row.entrant_id);
        const psel = h("select", {}, [h("option", { value: "" }, "相手ペアを選択…")].concat(
          others.map(r => h("option", { value: r.entrant_id }, (r.display_name || r.slot_name || "ペア") + "（" + (r.pos + 1) + (r.slot === 1 ? "上" : "下") + "）"))));
        body.appendChild(h("div", { className: "tm-menu-sec" },
          h("div", { className: "tm-menu-h" }, "ペアの相方を入替"),
          h("div", { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
            psel,
            h("button", { className: "btn btn-sm", onClick: () => { if (psel.value) TMgmt._doSwapPartner(row.entrant_id, psel.value, modal); else toast("相手ペアを選択してください", "err"); } }, "入替"))));
      }
    }
    const opRow = h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } });
    opRow.appendChild(h("button", { className: "btn btn-sm", onClick: () => TMgmt._openReplacePicker(row, modal) }, has ? "別の選手に置換" : "選手を設定"));
    // 選手マスタDBから選択(未エントリーは自動で出場追加)。ダブルス枠はv1非対象(ペアは出場/相方入替で対応)。
    if (!row.is_doubles) opRow.appendChild(h("button", { className: "btn btn-sm",
      onClick: () => { if (modal) modal.remove(); O._editSlot(TMgmt._treeCtx(), row.pos, row.slot, has ? (row.display_name || row.name || "") : ""); } }, "選手DBから選択…"));
    if (!row.is_bye) opRow.appendChild(h("button", { className: "btn btn-sm", style: { background: "#0ea5e9" }, onClick: () => TMgmt._doSetSlot(row, { mode: "bye" }, modal) }, "BYE(シード扱い)にする"));
    if (has || row.is_bye) opRow.appendChild(h("button", { className: "btn btn-sm btn-ghost", onClick: () => TMgmt._doSetSlot(row, { mode: "clear" }, modal) }, "空きにする"));
    body.appendChild(h("div", { className: "tm-menu-sec" }, h("div", { className: "tm-menu-h" }, "枠の操作"), opRow));
    modal = openModal("枠の操作", body, null);
  },

  _doPromote(row, entryRound, side, modal) {
    return TMgmt._bracketWrite("/bracket/promote-seed", { event: TMgmt.event, pos: row.pos, slot: row.slot, entry_round: entryRound, side: side }, modal, "登場回戦を変更しました");
  },
  _doSwapPartner(aId, bId, modal) {
    return TMgmt._bracketWrite("/bracket/swap-partner", { event: TMgmt.event, a_entrant_id: aId, b_entrant_id: bId }, modal, "ペアの相方を入れ替えました");
  },
  _doSetSlot(row, payload, modal) {
    return TMgmt._bracketWrite("/bracket/set-slot", { event: TMgmt.event, pos: row.pos, slot: row.slot, ...payload }, modal, "枠を更新しました");
  },

  // 選手の置換/設定: 出場者から選んで set-slot(mode:player)
  _openReplacePicker(row, parentModal) {
    if (parentModal) parentModal.remove();   // 親メニューを閉じてモーダルのスタックを避ける
    const ents = (TMgmt._entrants || []).slice();
    const search = h("input", { type: "text", placeholder: "氏名・所属で絞り込み", style: { width: "100%", padding: "6px 8px", marginBottom: "8px", boxSizing: "border-box" } });
    const list = h("div", { style: { maxHeight: "360px", overflow: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" } });
    let modal;
    const render = () => {
      list.innerHTML = "";
      const q = search.value.trim();
      const filtered = ents.filter(e => !q || ((e.display_name || e.name || "").indexOf(q) >= 0) || ((e.team || "").indexOf(q) >= 0)).slice(0, 300);
      if (!filtered.length) { list.appendChild(h("div", { style: { padding: "10px", color: "#94a3b8" } }, "該当なし")); return; }
      filtered.forEach(e => {
        list.appendChild(h("div", { className: "tm-pick",
          onClick: () => TMgmt._bracketWrite("/bracket/set-slot",
            { event: TMgmt.event, pos: row.pos, slot: row.slot, mode: "player", entrant_id: e.id, player_id: e.player_id || null, name: e.display_name || e.name || "", team: e.team || "" },
            modal, "選手を設定しました"),
        }, (e.display_name || e.name || "(無名)"),
          h("span", { style: { color: "#64748b", marginLeft: "6px", fontSize: "12px" } }, e.team ? "（" + e.team + "）" : "")));
      });
    };
    search.oninput = render; render();
    modal = openModal("選手を選択", h("div", {}, search, list), null);
  },

  // ＋シードを追加(表の先頭/末尾に登場回戦Rで合流。既存配置は保持)
  _openAddSeed() {
    if (!TMgmt.event) { toast("先に種目を選択してください", "err"); return; }
    const nameI = h("input", { type: "text", placeholder: "氏名（例: 山田 太郎）", style: { width: "100%", padding: "6px 8px", boxSizing: "border-box" } });
    const teamI = h("input", { type: "text", placeholder: "所属", style: { width: "100%", padding: "6px 8px", boxSizing: "border-box" } });
    const sideSel = h("select", {}, [["top", "表の先頭(上)"], ["bottom", "表の末尾(下)"]].map(a => h("option", { value: a[0] }, a[1])));
    const erSel = h("select", {}, [1, 2, 3, 4, 5, 6].map(n => h("option", { value: n, selected: n === 2 }, n + "回戦から登場")));
    const fld = (lbl, el) => h("div", { style: { marginBottom: "8px" } }, h("div", { style: { fontSize: "12px", color: "#64748b", marginBottom: "2px" } }, lbl), el);
    const body = h("div", { style: { minWidth: "320px" } }, fld("氏名", nameI), fld("所属", teamI), fld("追加位置", sideSel), fld("登場回戦", erSel));
    let modal;
    const submit = () => {
      const name = nameI.value.trim();
      if (!name) { toast("氏名を入力してください", "err"); return; }
      TMgmt._bracketWrite("/bracket/add-seed",
        { event: TMgmt.event, name: name, team: teamI.value.trim(), side: sideSel.value, entry_round: parseInt(erSel.value) || 2 },
        modal, "シードを追加しました");
    };
    const foot = h("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end" } },
      h("button", { className: "btn btn-sm", onClick: submit }, "追加"));
    modal = openModal("シードを追加", body, foot);
  },

  // ── 整合性チェック(取込の不整合を1画面で検出→ワンクリック修正) ─────────────
  // 重複エントリーの正準キー。サーバ db.entrantDupKey と同一規則(必ず両者を揃える)。
  // ダブルスは A/B と B/A を同一視、空白は畳む、氏名空は対象外(null)。
  _dupNorm(s) { return String(s == null ? "" : s).replace(/\s+/g, "").trim(); },
  _dupKey(e) {
    if (!e) return null;
    const ev = TMgmt._dupNorm(e.event);
    if (e.is_doubles) {
      if (!TMgmt._dupNorm(e.name) && !TMgmt._dupNorm(e.partner_name)) return null;
      const pair = [TMgmt._dupNorm(e.name) + "@" + TMgmt._dupNorm(e.team),
                    TMgmt._dupNorm(e.partner_name) + "@" + TMgmt._dupNorm(e.partner_team)].sort().join("|");
      return "D:" + ev + ":" + pair;
    }
    if (!TMgmt._dupNorm(e.name)) return null;
    return "S:" + ev + ":" + TMgmt._dupNorm(e.name) + "@" + TMgmt._dupNorm(e.team);
  },
  _dupGroups() {
    const map = new Map();
    (TMgmt._entrants || []).forEach(e => {
      const key = TMgmt._dupKey(e);
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(e);
    });
    const groups = [];
    map.forEach(arr => { if (arr.length > 1) groups.push({ label: arr[0].display_name || arr[0].name || "(無名)", entrants: arr }); });
    return groups;
  },

  _catLabel(c) { return TT.catLabel(c); },   // 区分ラベルは共有ヘルパに一元化(large=ラージ 等の取違え防止)

  // 団体 entrant か / 実ダブルスのペアか。サーバ db.isTeamEntrant / isRealDoublesPair と同義。
  // team_members を持つ entrant は団体扱いで入替対象外(サーバの entrantMembers>0 と一致)。
  _isTeamEntrant(e) {
    if (!e) return false;
    if (/団体/.test(e.event || "")) return true;
    try { const a = JSON.parse(e.team_members || "[]"); return Array.isArray(a) && a.filter(Boolean).length > 0; } catch (_) { return false; }
  },
  _isRealDoublesPair(e) {
    return !!(e && e.is_doubles) && !TMgmt._isTeamEntrant(e) && !!(e.partner_name || e.partner_surname || e.partner_given_name);
  },

  // トーナメント表の編集コンテキスト(renderPaperBracket に注入)。rev は種目スコープの _gridRev、
  // 再描画はグリッド/表の両方を最新化。進行管理(O)の状態には依存しない。
  _treeCtx() {
    return {
      tournamentId: TMgmt.tournamentId, event: TMgmt.event,
      getRev: () => TMgmt._gridRev,
      setRev: (rev) => { if (rev) TMgmt._gridRev = rev; },
      reload: () => { TMgmt._reloadGridOnly(); TMgmt._scheduleTreeRefresh(); },
    };
  },

  // 直前の編集を取り消す(枠の設定/選手入替/試合入替など。進行管理と同じ op_log・undoLastOp)。
  async _undoLast() {
    const tid = TMgmt.tournamentId;
    if (!tid) return;
    if (!confirm("直前の編集を1つ取り消します。よろしいですか？")) return;
    try {
      const r = await api.post(`/api/tournaments/${tid}/undo-last`, {});
      if (r && r.error) return toast(r.error, "err");
      toast("取り消しました" + (r && r.summary ? "：" + r.summary : ""), "ok");
      await TMgmt.reload();
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },

  renderIntegrity(container) {
    const ev = TMgmt.event;
    const issues = (((TMgmt._issues || {}).items) || []).filter(i => i.event === ev);
    const dups = TMgmt._dupGroups();
    // 実ペア(相方あり・団体でない)のみ。サーバ側 db.isRealDoublesPair と同義にして、
    // 表示ペア数と実際の入替スコープ(swapDoublesOrder)を一致させる。
    const doubles = (TMgmt._entrants || []).filter(e => TMgmt._isRealDoublesPair(e));
    const total = issues.length + dups.length;
    const panel = h("div", { className: "tm-integrity" });
    const open = !!TMgmt._integrityOpen;
    const body = h("div", { className: "tm-integrity-body", style: { display: open ? "block" : "none" } });
    const caret = h("span", { className: "tm-caret" }, open ? "▼" : "▶");
    const head = h("div", { className: "tm-integrity-head",
      onClick: () => { TMgmt._integrityOpen = !TMgmt._integrityOpen; body.style.display = TMgmt._integrityOpen ? "block" : "none"; caret.textContent = TMgmt._integrityOpen ? "▼" : "▶"; } },
      caret, h("span", { style: { fontWeight: 700 } }, "整合性チェック"),
      total ? h("span", { className: "tm-badge-warn" }, total + " 件") : h("span", { className: "tm-badge-ok" }, "問題なし"));
    panel.appendChild(head);

    // 1. 推定不一致(性別/カテゴリ/ふりがな)
    const s1 = h("div", { className: "tm-int-sec" }, h("div", { className: "tm-int-h" }, "推定不一致（性別 / カテゴリ / ふりがな）"));
    if (!issues.length) s1.appendChild(h("div", { className: "tm-int-ok" }, "問題なし"));
    else {
      // 一括修正で実際に直る件数だけを表示する(bulkFixEntrantInference と一致)。
      // missing_name と推定読みの無い missing_furigana は patch を生まない=fixされないので除外。
      const fixable = issues.filter(it => it.issues.some(x =>
        x.code === "gender_mismatch" || x.code === "category_mismatch" || (x.code === "missing_furigana" && x.suggested)));
      if (fixable.length) s1.appendChild(h("div", { style: { margin: "4px 0" } },
        h("button", { className: "btn btn-sm", onClick: () => TMgmt._bulkFixInference() }, "推定値で一括修正（" + fixable.length + "件）")));
      issues.slice(0, 60).forEach(it => {
        const row = h("div", { className: "tm-int-row" },
          h("span", { style: { fontWeight: 600 } }, (it.name || "(無名)")),
          h("span", { style: { color: "#b45309", marginLeft: "6px" } }, it.issues.map(x => x.label).join(" / ")));
        it.issues.forEach(x => {
          if (x.code === "missing_name") return;
          if (x.code === "missing_furigana" && !x.suggested) return;   // 推定読みが無ければボタンを出さない(グリッドで手入力)
          const disp = x.field === "gender" ? (x.suggested === "female" ? "女子" : x.suggested === "male" ? "男子" : x.suggested)
            : x.field === "category" ? TMgmt._catLabel(x.suggested) : (x.suggested || "");
          row.appendChild(h("button", { className: "btn btn-xs", style: { marginLeft: "6px" },
            onClick: () => TMgmt._fixOne(it.id, x.field, x.suggested) }, "修正→" + disp));
        });
        s1.appendChild(row);
      });
    }
    body.appendChild(s1);

    // 2. ダブルスの並びパターン
    if (doubles.length) {
      const sample = doubles.slice(0, 3).map(e => (e.surname || e.name || "?") + "／" + (e.partner_surname || e.partner_name || "?") + "（" + (e.team || "?") + "・" + (e.partner_team || "?") + "）").join("　　");
      const s2 = h("div", { className: "tm-int-sec" }, h("div", { className: "tm-int-h" }, "ダブルスの並び（" + doubles.length + "ペア）"),
        h("div", { style: { fontSize: "12px", color: "#64748b", margin: "3px 0" } }, "現在の並び（選手1／選手2・所属）: " + sample),
        h("div", { style: { fontSize: "12px", color: "#94a3b8", marginBottom: "4px" } }, "※ 取込でペアの上下が逆なら一括で入替できます。氏名⇄所属の取違えはグリッドのセルで個別修正。"),
        h("button", { className: "btn btn-sm",
          onClick: () => { if (confirm("この種目の全ダブルスで「選手1」と「選手2」を入れ替えます。よろしいですか？")) TMgmt._bracketWrite("/bracket/swap-doubles-order", { event: ev }, null, "選手1↔選手2を全員入替しました"); } }, "選手1⇄選手2を全員入替"));
      body.appendChild(s2);
    }

    // 3. 重複エントリー
    const s3 = h("div", { className: "tm-int-sec" }, h("div", { className: "tm-int-h" }, "重複エントリー"));
    if (!dups.length) s3.appendChild(h("div", { className: "tm-int-ok" }, "問題なし"));
    else dups.forEach(grp => {
      const row = h("div", { className: "tm-int-row" }, h("span", { style: { fontWeight: 600 } }, grp.label),
        h("span", { style: { color: "#b45309", marginLeft: "6px" } }, "×" + grp.entrants.length + "："));
      grp.entrants.forEach((e, i) => row.appendChild(h("button", { className: "btn btn-xs", style: { marginLeft: "4px" },
        onClick: () => TMgmt._deleteEntrant(e.id) }, "削除#" + (i + 1))));
      s3.appendChild(row);
    });
    body.appendChild(s3);

    panel.appendChild(body);
    container.appendChild(panel);
  },

  async _bulkFixInference() {
    const tid = TMgmt.tournamentId;
    const opts = { event: TMgmt.event, gender: true, category: true, furigana: true };
    let pre;
    try { pre = await api.post(`/api/tournaments/${tid}/entry-issues/bulk-fix`, { ...opts, dry_run: true }); }
    catch (e) { toast("確認の一覧を作れませんでした。", "err"); return; }
    if (!pre || pre.error) { toast((pre && pre.error) || "確認の一覧を作れませんでした。", "err"); return; }
    A.previewBulk({
      title: "推定値で一括修正（確認）",
      intro: "この種目の出場者のうち、性別・区分・ふりがなを推定値で直します。",
      count: pre.count || 0, headers: ["氏名", "種目", "変更前 → 変更後"], rows: A._bulkFixRows(pre.changes),
      applyLabel: "この内容で直す",
      onApply: async () => {
        const r = await api.post(`/api/tournaments/${tid}/entry-issues/bulk-fix`, opts);
        if (!r || r.error) throw new Error((r && r.error) || "修正できませんでした。");
        // gender/category/furigana は表の非正規化名(surname/given_name 由来)を変えないため resync-names 不要
        // (_fixOne も name/team のときだけ resync する。無駄な全試合UPDATEを避ける)。
        await TMgmt.reload();
        A.showBulkResult({ title: "一括修正しました", summary: `${r.fixed || 0}件を直しました。`,
          check: "この画面の「データの確認」の件数が減ったことを確かめてください。", backup: r.backup });
      } });
  },
  async _fixOne(pid, field, suggested) {
    const tid = TMgmt.tournamentId;
    try {
      const r = await api.post(`/api/tournaments/${tid}/entries/${pid}/fix`, { [field]: suggested });
      if (r && r.error) { toast(r.error, "err"); return; }
      if (field === "name" || field === "team") await api.post(`/api/tournaments/${tid}/bracket/resync-names`, { event: TMgmt.event });
      toast("修正しました", "ok");
      await TMgmt.reload();
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },
  async _deleteEntrant(id) {
    if (!confirm("この出場者を削除します。よろしいですか？\n（トーナメント表に配置されている場合、その枠は空きになります）")) return;
    try {
      // サーバ側 deleteEntrant が配置枠(全ラウンド)の氏名/参照を1トランザクションで消すため、
      // クライアントで枠を先に空ける必要は無い(clear→delの非アトミックな途中失敗を排除)。
      // base_rev はクエリで送り、他端末が組合せを変更済みなら 409 で弾く。
      const r = await api.del(`/api/entrants/${id}?base_rev=${encodeURIComponent(TMgmt._gridRev || "")}`);
      if (r && r.conflict) { toast(r.error || "組合せが他の端末で変更されています", "err"); await TMgmt.reload(); return; }
      if (r && r.error) { toast(r.error, "err"); return; }
      toast("削除しました", "ok");
      await TMgmt.reload();
    } catch (e) { toast("通信に失敗しました: " + ((e && e.message) || e), "err"); }
  },
};

// ── オフライン/未送信 インジケータ + 自動再送フック (#202) ──
(function () {
  if (typeof api === "undefined" || !api.onPending) return;
  const badge = document.createElement("div");
  badge.id = "connBadge";
  badge.style.cssText = "position:fixed;left:12px;bottom:12px;z-index:99999;display:none;" +
    "align-items:center;gap:7px;padding:9px 14px;border-radius:10px;font-size:12px;font-weight:800;" +
    "box-shadow:0 6px 20px rgba(0,0,0,.22);letter-spacing:.01em";
  document.body.appendChild(badge);
  // 一度の送信失敗で「オフライン」が出たまま残らないよう、赤い表示の前にサーバーへ届くかを確かめる
  let checking = null;
  const reachable = () => checking || (checking = (async () => {
    if (navigator.onLine === false) return false;
    try { const r = await fetch("/api/health", { cache: "no-store", credentials: "same-origin" }); return r.status < 500; }
    catch (e) { return false; }
    finally { setTimeout(() => { checking = null; }, 3000); }
  })());
  const setVisible = (on) => {
    badge.style.display = on ? "inline-flex" : "none";
    // 表示中は画面下に余白を足して、表の最後の行や入力欄を覆わない
    document.body.style.paddingBottom = on ? "64px" : "";
  };
  const render = async (count, online) => {
    if (!online && await reachable()) { api.online = true; online = true; }
    if (online && !count) { setVisible(false); return; }
    setVisible(true);
    if (!online) {
      badge.style.background = "#dc2626"; badge.style.color = "#fff";
      badge.textContent = count
        ? "● オフライン ・ 未送信 " + count + " 件（復帰後に自動送信）"
        : "● オフライン（操作は保存して自動再送します）";
    } else {
      badge.style.background = "#d97706"; badge.style.color = "#fff";
      badge.textContent = "↻ 送信中… 未送信 " + count + " 件";
    }
  };
  api.onPending(render);
  window.addEventListener("online", () => render(api.pendingCount(), true));
  window.addEventListener("offline", () => render(api.pendingCount(), false));
  // キューを送信し切ったら進行管理を再読込して反映
  api.onQueueFlushed = () => {
    try {
      if (typeof O !== "undefined" && O.tournamentId && document.getElementById("opMain")) O.reload();
    } catch (e) {}
  };
})();
