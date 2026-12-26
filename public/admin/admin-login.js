const { h, api, toast, openModal } = TT;

// ─── 管理アプリ ─────────────────────────────────────
// 招待(初回登録=氏名も入れる)と本人のパスワード再設定はリンクの印で分ける
let operatorLinkKind = "invite";
function takeOperatorInvite() {
  const m = /^#operator-(invite|reset)=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!m) return undefined;
  history.replaceState(null, "", location.pathname + location.search);
  operatorLinkKind = m[1];
  return m[2];
}
const initialOperatorInvite = takeOperatorInvite();

const A = {
 activeTab: "tournaments",
 entryOnly: false,   // 申込集計モード。サーバの /api/app-mode が正本
 spectatorOnly: false,
 appModeLocked: false,
 state: { tournaments: [], players: [], currentTournament: null },
 paperCode() {
   return /^#(?:operations\/paper\/|paper=)([\w-]{16}|test)$/.exec(location.hash)?.[1];
 },

 async init(appScripts) {
 // モードとHttpOnlyセッションは互いに依存しない。表示前に両方の結果を待つ。
 A.installSessionGuard();
 const [m, session] = await Promise.all([
   fetch("/api/app-mode", { credentials: "same-origin", signal:globalThis.AbortSignal?.timeout?.(10000) }).then(r => r.json()).catch(() => null),
   api.refreshSession().catch(() => null),
 ]);
 A.authPolicy = session || {};
 if (m) {
   A.entryOnly = m.mode === "entry";
   A.spectatorOnly = m.mode === "spectator";
   A.appModeLocked = !!m.locked;
   document.documentElement.dataset.appMode = m.mode;
   if (A.spectatorOnly) {
     document.querySelector(".admin-title .ktta-logo-tag").textContent = "観戦運営（トライアル）";
     document.querySelector('.tab[data-tab="operations"]').textContent = "観戦の運営";
   }
   if (A.entryOnly) {   // 進行管理のうち台の割り当てだけを出す
     const opTab = document.querySelector('.tab[data-tab="operations"]');
     if (opTab) opTab.textContent = "台の割り当て";
     const opTitle = document.getElementById("opTitle");
     if (opTitle) opTitle.textContent = "台の割り当て";
   }
   // <option> は CSS で隠せないブラウザがあるので実体を外す
   if (A.entryOnly) document.querySelector('#tab-players option[value="rating"]')?.remove();
 }

 // 管理キーの入口はログイン画面に出さず、専用のアドレスでだけ開く(案内画面がハッシュを消す前に覚える)
 const allowKeyEntry = !!session && (!session.passkey_required || session.emergency_admin || session.emergency_owner);
 A.keyEntry = A.spectatorOnly || allowKeyEntry && location.hash === "#kanri-key";
 // メールを送れないサーバー(オフライン版)は、認証コードを受け取れないので管理キーの画面を先に出す
 if (session?.key_login_first) A.keyEntry = true;
 const paper=A.paperCode();
 if (paper && (paper==="test" || !api.adminKey || A.entryOnly)) {
   // QRで来た人は大会進行の報告欄へ直行。未認証端末に名簿・運営データは読み込まない。
   A.showAuthGate(true);
   const gate=document.getElementById("authGate");
   gate.replaceChildren(h("h1",{},"大会進行"),h("p",{role:"status"},"対戦票を確認しています…"));
   window.addEventListener("hashchange",()=>location.reload());
   try {
     await Promise.all(appScripts.filter(src=>src.includes("/match-paper.")).map(src=>new Promise((resolve,reject)=>{
       const css=src.includes(".css");
       const node=document.createElement(css?"link":"script");
       if (css) {node.rel="stylesheet";node.href=src;} else node.src=src;
       node.onload=resolve;node.onerror=reject;document.head.append(node);
     })));
     return await TT.matchPaper.guest(gate,paper);
   } catch {
     gate.replaceChildren(h("h1",{},"大会進行"),h("p",{role:"alert"},"通信を確認して、もう一度開いてください。"));
     gate.append(h("button",{type:"button",className:"btn",onClick:()=>location.reload()},"再読み込み"));
     return;
   }
 }
 if (!api.adminKey) {
   // 未ログイン: 画面の中身は組み立てず、ログインの案内だけを出す。#players 等の直接指定も通さない
   A.showAuthGate(!A.entryOnly && /^#paper=[\w-]{16}$/.test(location.hash));
   if (initialOperatorInvite) A.openLogin(initialOperatorInvite);
   else if (session?.enrollment_required) A.openPasskeyEnrollment();
   else A.openLogin();
   window.addEventListener("hashchange", () => {
     if (A.paperCode()) return location.reload();
     const token = takeOperatorInvite();
     if (token) { document.querySelector(".modal-bg")?.remove(); A.openLogin(token); return; }
     const keyEntry = location.hash === "#kanri-key";
     if (location.hash) history.replaceState(null, "", location.pathname + location.search);
     if (keyEntry) {
       void api.refreshSession().then(current => {
         A.authPolicy = current;
         if (current.passkey_required && !current.emergency_admin && !current.emergency_owner) return;
         A.keyEntry = true;
         document.querySelector(".modal-bg")?.remove();
         A.openLogin();
       }).catch(() => {});
     }
   });
   return;
 }
 // 受付の一覧では統計・戦績・組合せなどを使わない。運営・観戦は従来の読込順を保つ。
 const groups = {
   players: ["player-match-records", "jtta-csv", "player-ledger", "participation"],
   statistics: ["entry-statistics", "participation"],
   desk: ["submission-editor", "kushiro"],
   operations: ["tie-order", "bracket-layout", "kushiro", "player-match-records"],
 };
 const optional = new Set(Object.values(groups).flat());
 const key = src => src.split("/").pop().split("?")[0].replace(/\.(?:js|css)$/, "");
 const loaded = new Map();
 function resources(hash) {
   const page = hash.slice(1).split("/")[0];
   // 進行・選手台帳はその画面を開いた時だけ取得する。QR直行は従来どおり。
   if (!A.spectatorOnly && ["", "home", "list", "tournaments", "reception"].includes(page) && (page === "home" || !hash.includes("/"))) {
     return appScripts.filter(src => ["admin-core", "entry-desk"].includes(key(src)));
   }
   if (!A.entryOnly || A.spectatorOnly) return appScripts;
   appScripts = appScripts.filter(src => key(src)!=="match-paper");
   let dependencies = page === "teams" ? groups.players : groups[page];
   if (["t","tournament","entries","reception"].includes(page)) dependencies = groups.desk;
   if (["more", "spectator-trial"].includes(page)) dependencies = [];
   if (!Array.isArray(dependencies)) return appScripts;
   return appScripts.filter(src => !optional.has(key(src)) || dependencies.includes(key(src)));
 }
 function load(src) {
   if (loaded.has(src)) return loaded.get(src);
   const ready = new Promise((resolve, reject) => {
     const css = /\.css(?:\?|$)/.test(src);
     const asset = document.createElement(css ? "link" : "script");
     if (css) { asset.rel = "stylesheet"; asset.href = src; }
     else { asset.async = false; asset.src = src; }
     asset.onload = resolve;
     asset.onerror = () => {
       loaded.delete(src);
       asset.remove();
       reject(new Error("画面を読み込めませんでした"));
     };
     document.head.appendChild(asset);
   });
   loaded.set(src, ready);
   return ready;
 }
 A.loadPage = hash => Promise.all(resources(hash).map(load));
 try {
   // 初回の一覧だけは認証後、画面のスクリプトと並行して取得する。
   const initial = location.hash;
   if (!A.spectatorOnly && /^(#(home|list|tournaments)?)?$/.test(initial)) {
     A.firstTournaments = api.get("/api/entry-desk/tournaments" + (!initial || initial === "#home" ? "?view=home" : "")).catch(() => null);
   }
   await A.loadPage(initial);
   if (initial !== location.hash) A.firstTournaments = null;
   await A.startAuthenticated(session);
 } catch (e) {
   console.error(e);
   A.showAuthGate(true);
   const gate = document.getElementById("authGate");
   gate.querySelector("h1").textContent = "運営画面を読み込めませんでした";
   gate.querySelector("p").textContent = "通信状況を確認して、再読み込みしてください。";
   const retry = h("button", { className: "btn", type: "button", onClick: () => location.reload() }, "再読み込み");
   gate.querySelector("button").replaceWith(retry);
 }
 },

 // ── ログインの有効期限切れ ──
 installSessionGuard() {
   A.inputWatch = window.AdminSessionGuard.watchInput(document);
   let keepScreen = false, loginModal = null, lastAction = 0, opening = false;
   // ログイン画面の中の操作(閉じる等)は数えない
   const touch = (e) => { if (!loginModal || !loginModal.contains(e.target)) lastAction = Date.now(); };
   document.addEventListener("pointerdown", touch, true);
   document.addEventListener("keydown", touch, true);
   A.sessionGuard = window.AdminSessionGuard.create({ win: window, api, onExpired: (message, again) => {
     if (opening || (loginModal && loginModal.isConnected) || document.querySelector(".modal-bg .operator-auth-field")) return;
     if (again) {
       // 背後の自動更新では出し直さない。利用者が操作した直後だけ
       if (Date.now() - lastAction > 10000) return;
       loginModal = A.openLogin(null, message);
       return;
     }
     keepScreen = A.inputWatch.hasUnsaved();
     const waiting = api.pendingCount ? api.pendingCount() : 0;
     const notes = [message + "。"];
     if (keepScreen) notes.push("入力中の内容は残しています。ログイン後に、もう一度保存してください。");
     if (waiting) notes.push("送信待ちの操作は、ログイン後に自動で送ります。");
     // 呼び出し元の後片づけ(モーダルを閉じる等)が済んでから出す
     opening = true;
     setTimeout(() => {
       opening = false;
       if (!keepScreen) {
         window.EntryDesk?.close?.();
         document.querySelectorAll(".modal-bg").forEach(el => el.remove());
         A.showAuthGate(true);
       }
       loginModal = A.openLogin(null, notes.join(""));
     }, 0);
   } }).install();
   // ログインし直せたとき。入力を残した画面なら、再読み込みせずに続きから使う
   A.resumeSession = async () => {
     if (!A.sessionGuard.expired || !keepScreen) return false;
     const session = await api.refreshSession();
     if (!api.adminKey) return false;
     A.sessionGuard.restore();
     A.authPolicy = session;
     loginModal?.remove();
     document.querySelectorAll("[data-login-form]").forEach(el => el.closest(".modal-bg")?.remove());
     A.renderWho(session);
     toast("ログインしました。内容を確かめて、もう一度保存してください", "ok");
     api.flushQueue?.();
     window.LoginSecurity?.prompt(session, { afterReauth: true });
     return true;
   };
 },

 // 未ログインの案内画面
 showAuthGate(keepHash) {
   const root = document.documentElement;
   root.classList.remove("auth-pending", "desk-on");
   root.classList.add("auth-gate");
   document.getElementById("authGate").hidden = false;
   // 期限切れのときはハッシュを残し、ログイン後に同じ画面へ戻る
 if (location.hash && !keepHash) history.replaceState(null, "", location.pathname + location.search);
 },
 openPasskeyEnrollment() {
   return window.LoginSecurity.openEnrollment({
     finish: async () => { if (!(await A.resumeSession?.())) location.reload(); },
     cancel: async modal => {
       try { await api.del("/api/auth/session"); } catch { /* 登録用のセッションは短時間で失効する */ }
       modal.remove();
       A.openLogin();
     },
   });
 },
 // ─── 設定モーダル ────────────────────────────────
 openLogin(inviteToken, message) {
 const required = A.authPolicy?.passkey_required === true;
 if (A.authPolicy?.trial_handoff) {
   return openModal("運営デモ", h("div", {},
     h("p", {}, "KTTA Platformにログインし、進行管理の「運営デモ」から開いてください。"),
     h("a", { className: "btn", href: "https://ktta.kushirotta.jp/admin/#operations" }, "本番の管理画面を開く")), null, { trapFocus: true });
 }
 if (A.spectatorOnly || (!inviteToken && A.keyEntry && (!required || A.authPolicy.emergency_admin || A.authPolicy.emergency_owner))) return A.openKeyLogin(message);
 const field = (label, attrs) => {
   const input = h("input", { className: "input", required: true, "aria-describedby": "adminLoginFeedback", ...attrs });
   return [input, h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: attrs.id }, label), input)];
 };
 const [email, emailField] = field("メールアドレス", { id: "adminLoginEmail", name: "username", type: "email", autocomplete: "username", autocapitalize: "none", maxlength: 254 });
 const [password, passField] = field("パスワード", { id: "adminLoginPassword", name: "password", type: "password", autocomplete: inviteToken ? "new-password" : "current-password", maxlength: 256 });
 const [confirm, confirmField] = field("パスワードの確認", { id: "adminLoginConfirm", type: "password", autocomplete: "new-password", maxlength: 256 });
 // 招待からの初回登録だけ氏名を入れてもらう(一覧で誰のアドレスか分かるように)
 const askName = !!inviteToken && operatorLinkKind !== "reset";
 const [fullName, nameField] = field("氏名", { id: "adminLoginName", name: "name", type: "text", autocomplete: "name", maxlength: 40 });
 const feedback = h("p", { id: "adminLoginFeedback", role: "status", className: "text-sm", style: { overflowWrap: "anywhere" } }, message || "");
 const submit = h("button", { type: "submit", className: "btn", style: { width: "100%", minHeight: "44px" } },
   inviteToken ? "パスワードを設定" : required ? "本人確認へ進む" : "ログイン");
 const finish = async () => { if (!(await A.resumeSession?.())) location.reload(); };
 let busy = false;
 let modal;
 const run = async (event) => {
   event.preventDefault();
   if (busy) return;
   feedback.textContent = "";
   if (inviteToken && password.value !== confirm.value) {
     confirm.setAttribute("aria-invalid", "true");
     feedback.textContent = "確認用のパスワードが一致しません。";
     confirm.focus();
     return;
   }
   confirm.removeAttribute("aria-invalid");
   busy = submit.disabled = true;
   feedback.textContent = "確認中…";
   try {
     const result = inviteToken ? await api.post("/api/auth/admin/activate", { token: inviteToken, password: password.value, ...(askName ? { name: fullName.value } : {}) })
       : await api.post("/api/auth/admin/password", { email: email.value, password: password.value });
     // パスワードが合っていたら、次はメールの認証コード
     if (result?.need_code) {
       const address = email.value;
       modal.remove();
       window.LoginSecurity.openCodeStep(result, { finish: done => done.enrollment_required ? A.openPasskeyEnrollment() : finish(),
         back: () => {
           const input = A.openLogin().querySelector("#adminLoginEmail");
           if (input) {
             if (input.closest("details")) input.closest("details").open = true;
             input.value = address;
             input.focus();
           }
         } });
       return;
     }
     if (!result?.ok) { feedback.textContent = result?.error || "操作を完了できませんでした。"; return; }
     if (inviteToken) { modal.remove(); A.openLogin(null, "パスワードを設定しました。ログインしてください。"); }
     else await finish();
   } catch { feedback.textContent = "通信できませんでした。もう一度お試しください。"; }
   finally { busy = submit.disabled = false; }
 };
 const form = h("form", { onSubmit: run },
   askName ? h("p", { className: "text-sm text-sub" }, "運営アカウントの登録です。氏名は運営アカウントの一覧で、誰のアドレスかを見分けるために使います。") : null,
   askName ? nameField : null,
   inviteToken && operatorLinkKind === "reset" ? h("p", { className: "text-sm text-sub" }, required ? "登録済みのパスキーと予備コードは引き続き使えます。"
     : "パスワードを設定し直すと、登録したパスキーと予備コードは使えなくなります。ログイン後に、作り直してください。") : null,
   inviteToken ? h("p", { className: "text-sm text-sub" }, "パスワードは6文字以上で、英字・数字・記号（! # $ % など）をそれぞれ1つ以上入れてください。") : emailField,
   passField, inviteToken ? confirmField : null, submit);
 const passkey = inviteToken ? null : window.LoginSecurity?.passkeyBlock({ finish: async () => { await finish(); modal.remove(); } });
 modal = openModal(askName ? "運営アカウントの登録" : inviteToken ? "パスワードを設定" : "運営ログイン",
   h("div", { "data-login-form": "" },
     form, feedback, passkey,
     inviteToken ? null : h("div", { className: "flex gap-2 flex-wrap", style: { marginTop: "8px" } },
       h("button", { type: "button", className: "btn btn-ghost btn-sm", style: { minHeight: "44px" },
         onClick: () => { modal.remove(); A.openPasswordReset(email.value); } }, "パスワードを忘れた場合"),
       h("button", { type: "button", className: "btn btn-ghost btn-sm", style: { minHeight: "44px" },
         onClick: () => { modal.remove(); A.openRegister(email.value); } }, "役員登録"))),
   null, { trapFocus: true });
 (askName ? fullName : inviteToken ? password : email)?.focus();
 return modal;
 },
 // 管理キーの入口(非常用)。ログイン画面には出さず、/admin/#kanri-key で開いたときだけ
 openKeyLogin(message) {
   const emergency = A.authPolicy?.passkey_required === true;
   const ownerOnly = emergency && !A.authPolicy.emergency_admin;
   const role = emergency && A.authPolicy.emergency_admin && A.authPolicy.emergency_owner
     ? h("select", { className: "input", id: "emergencyLoginRole" },
       h("option", { value: "admin" }, "管理キー"), h("option", { value: "owner" }, "オーナーキー")) : null;
   const key = h("input", { className: "input", id: "legacyLoginKey", type: "password", required: true, autocomplete: "off", "aria-describedby": "adminKeyFeedback" });
   const operator = h("input", { className: "input", id: "legacyLoginOperator", maxlength: 32, autocomplete: "off" });
   const feedback = h("p", { id: "adminKeyFeedback", role: "status", className: "text-sm", style: { overflowWrap: "anywhere" } }, message || "");
   const submit = h("button", { type: "submit", className: "btn", style: { width: "100%", minHeight: "44px" } }, "管理キーでログイン");
   let modal;
   const form = h("form", { onSubmit: async event => {
     event.preventDefault();
     if (submit.disabled) return;
     submit.disabled = true;
     feedback.textContent = "確認中…";
     try {
       const result = ownerOnly || role?.value === "owner"
         ? await api.post("/api/auth/owner/session", { key: key.value, operator: operator.value })
         : await api.loginAdmin(key.value, operator.value);
       if (!result?.ok) { feedback.textContent = result?.error || "ログインできませんでした。"; return; }
       if (!(await A.resumeSession?.())) location.reload();
     } catch { feedback.textContent = "通信できませんでした。もう一度お試しください。"; }
     finally { submit.disabled = false; }
   } },
     role ? h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: role.id }, "キーの種類"), role) : null,
     h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: "legacyLoginKey" }, emergency ? "緊急用の共通キー" : "管理キー"), key),
     h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: "legacyLoginOperator" }, "操作担当コード（任意）"), operator),
     submit);
   modal = openModal(emergency ? "緊急ログイン" : "管理キーでログイン", h("div", { "data-login-form": "" }, form, feedback,
     A.spectatorOnly ? null : h("button", { type: "button", className: "btn btn-ghost btn-sm", style: { minHeight: "44px", marginTop: "8px" },
       onClick: () => { modal.remove(); A.keyEntry = false; A.openLogin(); } }, emergency ? "通常のログインに戻る" : "メールアドレスでログイン")), null, { trapFocus: true });
   key.focus();
   return modal;
 },
 // 役員の自己登録。送ると「承認待ち」で作られ、オーナーが承認するまでログインできない
 openRegister(prefill) {
   const field = (label, attrs) => {
     const input = h("input", { className: "input", required: true, "aria-describedby": "adminRegFeedback", ...attrs });
     return [input, h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: attrs.id }, label), input)];
   };
   const [email, emailField] = field("メールアドレス", { id: "adminRegEmail", type: "email", autocomplete: "username", autocapitalize: "none", maxlength: 254, value: prefill || "" });
   const [fullName, nameField] = field("氏名", { id: "adminRegName", type: "text", autocomplete: "name", maxlength: 40 });
   const [password, passField] = field("パスワード", { id: "adminRegPassword", type: "password", autocomplete: "new-password", maxlength: 256 });
   const [confirm, confirmField] = field("パスワードの確認用", { id: "adminRegConfirm", type: "password", autocomplete: "new-password", maxlength: 256 });
   // ボット対策の隠し欄(人は見えない・入力しない)
   const trap = h("input", { type: "text", name: "website", tabindex: "-1", autocomplete: "off", "aria-hidden": "true", style: { position: "absolute", left: "-9999px", width: "1px", height: "1px" } });
   const feedback = h("p", { id: "adminRegFeedback", role: "status", className: "text-sm", style: { overflowWrap: "anywhere" } });
   const submit = h("button", { type: "submit", className: "btn", style: { width: "100%", minHeight: "44px" } }, "登録を申し込む");
   let modal;
   const form = h("form", { onSubmit: async event => {
     event.preventDefault();
     if (submit.disabled) return;
     feedback.textContent = "";
     if (password.value !== confirm.value) {
       confirm.setAttribute("aria-invalid", "true");
       feedback.textContent = "パスワードと確認用のパスワードが一致しません。";
       confirm.focus();
       return;
     }
     confirm.removeAttribute("aria-invalid");
     submit.disabled = true;
     feedback.textContent = "送信中…";
     try {
       const r = await api.post("/api/auth/admin/register", { email: email.value, name: fullName.value, password: password.value, password2: confirm.value, website: trap.value });
       if (r?.ok) {
         form.replaceChildren(h("p", { className: "text-sm" }, r.message || "登録を受け付けました。オーナーが承認すると、ログインできるようになります。"));
         feedback.textContent = "";
       } else feedback.textContent = r?.error || "登録できませんでした。時間をおいてお試しください。";
     } catch { feedback.textContent = "通信できませんでした。もう一度お試しください。"; }
     finally { submit.disabled = false; }
   } },
     h("p", { className: "text-sm text-sub" }, "役員の方の登録です。送信すると、オーナーに承認を依頼します。承認されるまでは、ログインできません。"),
     nameField, emailField,
     h("p", { className: "text-sm text-sub" }, "パスワードは6文字以上で、英字・数字・記号（! # $ % など）をそれぞれ1つ以上入れてください。"),
     passField, confirmField, trap, submit);
   modal = openModal("役員登録", h("div", {}, form, feedback,
     h("button", { type: "button", className: "btn btn-ghost btn-sm", style: { minHeight: "44px", marginTop: "8px" },
       onClick: () => { modal.remove(); A.openLogin(); } }, "ログインに戻る")), null, { trapFocus: true });
   fullName.focus();
 },
 // 本人が登録メールアドレス宛てに再設定リンクを受け取る(オーナーの操作は不要)
 openPasswordReset(prefill) {
   const email = h("input", { className: "input", id: "adminResetEmail", type: "email", required: true, autocomplete: "username",
     autocapitalize: "none", maxlength: 254, value: prefill || "", "aria-describedby": "adminResetFeedback" });
   const feedback = h("p", { id: "adminResetFeedback", role: "status", className: "text-sm", style: { overflowWrap: "anywhere" } });
   const submit = h("button", { type: "submit", className: "btn", style: { width: "100%", minHeight: "44px" } }, "再設定のメールを送る");
   let modal;
   const form = h("form", { onSubmit: async event => {
     event.preventDefault();
     if (submit.disabled) return;
     submit.disabled = true;
     feedback.textContent = "送信中…";
     try {
       const r = await api.post("/api/auth/admin/password-reset", { email: email.value });
       feedback.textContent = r?.ok ? r.message : (r?.error || "送れませんでした。時間をおいてお試しください。");
     } catch { feedback.textContent = "通信できませんでした。もう一度お試しください。"; }
     finally { submit.disabled = false; }
   } },
     h("p", { className: "text-sm text-sub" }, "登録しているメールアドレスを入れてください。新しいパスワードを設定するリンクを送ります（1時間有効）。設定し直すまでは今のパスワードのまま使えます。"),
     h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: email.id }, "メールアドレス"), email),
     submit);
   modal = openModal("パスワードの再設定", h("div", {}, form, feedback,
     h("button", { type: "button", className: "btn btn-ghost btn-sm", style: { minHeight: "44px", marginTop: "8px" },
       onClick: () => { modal.remove(); A.openLogin(); } }, "ログインに戻る")), null, { trapFocus: true });
   email.focus();
 },
};
