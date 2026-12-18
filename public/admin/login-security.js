// 運営ログインの2段階目(メールの認証コード・予備コード)、パスキー、本人の「ログインの設定」の画面。
// 管理画面だけで読み込む。common.js の TT を使う。
(function (root) {
  "use strict";
  const { h, api, openModal, toast } = root.TT;

  // ── パスキー: サーバーとのやり取りは base64url の文字列、ブラウザの機能はバイト列 ──
  const toBytes = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)).buffer;
  const toText = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const withIds = list => (list || []).map(item => ({ ...item, id: toBytes(item.id) }));
  const supported = () => !!(root.PublicKeyCredential && root.navigator?.credentials?.create && root.navigator.credentials.get);

  async function askForPasskey(options) {
    const credential = await navigator.credentials.get({ publicKey: {
      ...options, challenge: toBytes(options.challenge), allowCredentials: withIds(options.allowCredentials) } });
    const r = credential.response;
    return { id: credential.id, rawId: toText(credential.rawId), type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: { clientDataJSON: toText(r.clientDataJSON), authenticatorData: toText(r.authenticatorData),
        signature: toText(r.signature), userHandle: r.userHandle ? toText(r.userHandle) : undefined } };
  }
  async function makePasskey(options) {
    const credential = await navigator.credentials.create({ publicKey: {
      ...options, challenge: toBytes(options.challenge), user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: withIds(options.excludeCredentials) } });
    const r = credential.response;
    return { id: credential.id, rawId: toText(credential.rawId), type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: { clientDataJSON: toText(r.clientDataJSON), attestationObject: toText(r.attestationObject),
        transports: r.getTransports ? r.getTransports() : [] } };
  }
  async function registerPasskey() {
    const start = await api.post("/api/auth/admin/passkeys/options", {});
    if (!start?.ok) return start;
    const response = await makePasskey(start.options);
    return api.post("/api/auth/admin/passkeys", { flow: start.flow, response });
  }

  // ── 画面の部品 ──
  const feedbackLine = id => h("p", { id, role: "status", className: "text-sm ls-feedback" });
  const primary = (label, attrs) => h("button", { type: "button", className: "btn ls-wide", ...attrs }, label);
  const secondary = (label, attrs) => h("button", { type: "button", className: "btn btn-ghost ls-wide", ...attrs }, label);
  const link = (label, attrs) => h("button", { type: "button", className: "ls-link", ...attrs }, label);
  const OFFLINE = "通信できませんでした。もう一度お試しください。";
  const day = ms => {
    const d = new Date(ms);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  };

  // ── ログイン画面に足す「パスキーでログイン」 ──
  function passkeyBlock({ finish, preferred = false, reauth = false }) {
    if (!supported()) return null;
    // 結果は、押したボタンのすぐ下に出す
    const feedback = feedbackLine(reauth ? "lsReauthFeedback" : "lsPasskeyFeedback");
    const button = (preferred ? primary : secondary)(reauth ? "パスキーで本人確認" : "パスキーでログイン",
      { "aria-describedby": feedback.id });
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      feedback.textContent = "端末の確認を待っています…";
      try {
        const start = await api.post("/api/auth/admin/passkey/options", { reauth });
        if (!start?.ok) { feedback.textContent = start?.error || OFFLINE; return; }
        const response = await askForPasskey(start.options);
        const result = await api.post("/api/auth/admin/passkey/verify", { flow: start.flow, response, reauth });
        if (!result?.ok) { feedback.textContent = result?.error || OFFLINE; return; }
        await finish();
      } catch (error) {
        feedback.textContent = error?.name === "NotAllowedError" || error?.name === "AbortError"
          ? "パスキーの確認を中止しました。" : "パスキーを確認できませんでした。もう一度お試しください。";
      } finally { button.disabled = false; }
    });
    return h("div", {},
      preferred ? null : h("div", { className: "ls-or" }, "または"),
      button,
      feedback,
      h("p", { className: "ls-note" }, "指紋・顔認証や画面ロックで入ります。"));
  }

  function confirmPasskey(title = "オーナーの本人確認") {
    if (!supported()) return Promise.resolve(false);
    return new Promise(resolve => {
      let accepted = false;
      const block = passkeyBlock({ preferred: true, reauth: true, finish: () => {
        if (!modal.isConnected) return;
        accepted = true;
        modal.querySelector(".modal-close").click();
      } });
      const modal = openModal(title, block, null, { trapFocus: true });
      const observer = new MutationObserver(() => {
        if (modal.isConnected) return;
        observer.disconnect();
        resolve(accepted);
      });
      observer.observe(document.body, { childList: true });
      block.querySelector("button").focus();
    });
  }

  function askOwnerKey(path, method) {
    const action = path.endsWith("/players/delete-all") ? "全選手の削除"
      : /restore/.test(path) ? "バックアップからの復元"
      : /\/operators\//.test(path) ? "運営アカウントの変更"
      : /download|entry-backup|export\/all/.test(path) ? "データの書き出し"
      : method === "DELETE" ? "データの削除" : "重要操作の実行";
    return new Promise(resolve => {
      const input = h("input", { type: "password", required: true, autocomplete: "off",
        className: "input", style: { width: "100%", marginTop: "8px" } });
      const submit = primary("確認して実行", { type: "submit" });
      const form = h("form", { "data-login-form": "", autocomplete: "off", className: "ls-stack" },
        h("label", {}, "オーナーキー", input),
        h("p", { className: "ls-note" }, "この操作に限り有効です。キーは保存しません。"), submit,
        secondary("中止する", { onClick: () => modal.querySelector(".modal-close").click() }));
      const modal = openModal(action + "の確認", form, null, { trapFocus: true });
      const observer = new MutationObserver(() => {
        if (!modal.isConnected) { observer.disconnect(); input.value = ""; resolve(null); }
      });
      observer.observe(document.body, { childList: true });
      form.addEventListener("submit", e => {
        e.preventDefault();
        if (!input.value || !modal.isConnected) return;
        resolve(input.value);
        input.value = "";
        modal.querySelector(".modal-close").click();
      });
      input.focus();
    });
  }

  // 実行前の確認要求にだけ応答する。転送先・外部サイトにキーを付けない。通信失敗時は再実行しない。
  async function request(url, init = {}) {
    let response = await fetch(url, init);
    if (response.status !== 403 || response.redirected) return response;
    const target = new URL(url, location.href);
    if (target.origin !== location.origin || !target.pathname.startsWith("/api/")) return response;
    if (response.headers.get("X-KTTA-Confirm") === "passkey") {
      const title = /^\/api\/players\/[^/]+\/merge\/?$/.test(target.pathname)
        ? "選手を統合するための本人確認" : undefined;
      if (!await confirmPasskey(title)) return response;
      response = await fetch(target, { ...init, redirect: "error" });
    }
    if (response.status !== 403 || response.headers.get("X-KTTA-Confirm") !== "owner") return response;
    const key = await askOwnerKey(target.pathname, init.method);
    if (!key) return response;
    const headers = new Headers(init.headers);
    headers.set("X-KTTA-Owner-Confirm", encodeURIComponent(key));
    return fetch(target, { ...init, headers, mode: "same-origin", redirect: "error", cache: "no-store" });
  }

  function openEnrollment({ finish, cancel }) {
    const feedback = feedbackLine("lsEnrollmentFeedback");
    const stage = h("div", { className: "ls-stack" });
    const modal = openModal("パスキーを登録", h("div", { "data-login-form": "" }, stage, feedback,
      link("ログインに戻る", { onClick: async () => { await cancel(modal); } })), null, { trapFocus: true });
    const add = primary("この端末にパスキーを登録", { "aria-describedby": feedback.id });
    stage.replaceChildren(h("p", { className: "text-sm" }, "本人確認が済みました。パスキーを登録してから運営画面にログインしてください。"), add);
    if (!supported()) {
      add.disabled = true;
      feedback.textContent = "このブラウザでは登録できません。パスキーに対応するブラウザで開き直してください。";
    }
    add.addEventListener("click", async () => {
      add.disabled = true;
      feedback.textContent = "端末の確認を待っています…";
      try {
        const result = await registerPasskey();
        if (!result?.ok) { feedback.textContent = result?.error || OFFLINE; return; }
        const next = passkeyBlock({ preferred: true, finish });
        stage.replaceChildren(next);
        feedback.textContent = "登録しました。新しいパスキーでログインしてください。";
        next.querySelector("button").focus();
      } catch { feedback.textContent = "登録を完了できませんでした。端末の設定を確認してお試しください。"; }
      finally { add.disabled = false; }
    });
    if (supported()) add.focus();
    return modal;
  }

  // ── 認証コード / 予備コードの入力 ──
  // step: パスワードの確認に通ったときのサーバーの応答。finish: ログイン後の処理。back: ログイン画面へ戻る。
  function openCodeStep(step, { finish, back }) {
    let modal;
    const close = () => modal?.remove();
    const submitCode = async (url, body, feedback, submit) => {
      if (submit.disabled) return;
      submit.disabled = true;
      feedback.textContent = "確認中…";
      try {
        const result = await api.post(url, body);
        if (result?.ok) { close(); await finish(result); return; }
        feedback.textContent = result?.error || OFFLINE;
      } catch { feedback.textContent = OFFLINE; }
      finally { submit.disabled = false; }
    };

    // 送信の状態は、画面を行き来しても持ち越す
    let sent = !!step.sent;
    let resendAt = sent ? Date.now() + 60_000 : 0;
    const limited = !!step.limited;

    function showMail() {
      close();
      const input = h("input", { className: "input ls-code", id: "lsCode", required: true, inputmode: "numeric", autocomplete: "one-time-code",
        maxlength: 7, "aria-describedby": "lsCodeFeedback" });
      const remember = h("input", { type: "checkbox", id: "lsRemember" });
      const feedback = feedbackLine("lsCodeFeedback");
      const submit = h("button", { type: "submit", className: "btn ls-wide" }, step.enrollment ? "確認してパスキーを登録" : "確認してログイン");
      const lead = h("p", { className: "text-sm ls-lead" }, limited
        ? "認証コードを送れる回数の上限に達しました。しばらくしてからログインし直してください。"
        : sent ? step.to + " に6桁の認証コードを送りました。10分以内に入力してください。"
          : "認証コードのメールを送れませんでした。「コードを送り直す」を押してください。");
      const resend = link("コードを送り直す");
      const tick = () => {
        const wait = Math.ceil((resendAt - Date.now()) / 1000);
        resend.disabled = wait > 0;
        resend.textContent = wait > 0 ? "コードを送り直す（あと" + wait + "秒）" : "コードを送り直す";
        if (wait > 0) setTimeout(() => { if (resend.isConnected) tick(); }, 1000);
      };
      resend.addEventListener("click", async () => {
        resend.disabled = true;
        feedback.textContent = "送信中…";
        try {
          const result = await api.post("/api/auth/admin/code/resend", { challenge: step.challenge });
          if (result?.ok) {
            sent = true;
            resendAt = Date.now() + 60_000;
            lead.textContent = step.to + " に6桁の認証コードを送りました。10分以内に入力してください。";
            feedback.textContent = "送り直しました。前のコードは使えません。";
          } else {
            resendAt = result?.wait ? Date.now() + result.wait * 1000 : 0;
            feedback.textContent = result?.error || OFFLINE;
          }
        } catch { feedback.textContent = OFFLINE; }
        tick();
      });
      const form = h("form", { onSubmit: event => {
        event.preventDefault();
        submitCode("/api/auth/admin/code", { challenge: step.challenge, code: input.value, remember: remember.checked }, feedback, submit);
      } },
        lead,
        h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: input.id }, "認証コード"), input),
        step.require_code || step.enrollment ? null : h("label", { className: "ls-check", for: remember.id }, remember, h("span", {}, "この端末では30日間、コードを聞かない")),
        step.require_code || step.enrollment ? null : h("p", { className: "ls-note ls-note--left" }, "共用のパソコンではチェックしないでください。"),
        submit);
      modal = openModal("メールで確認", h("div", { "data-login-form": "" }, form, feedback,
        h("div", { className: "ls-links" },
          limited ? null : resend,
          !step.require_code || step.has_passkey
            ? link(step.has_passkey ? "予備コードでパスキーを再登録" : "予備コードを使う", { onClick: showBackup }) : null,
          link("ログインに戻る", { onClick: () => { close(); back(); } }))), null, { trapFocus: true });
      tick();
      input.focus();
    }

    function showBackup() {
      close();
      const input = h("input", { className: "input ls-code", id: "lsBackup", required: true, inputmode: "numeric", autocomplete: "off",
        maxlength: 10, placeholder: "例 0000-0000", "aria-describedby": "lsBackupFeedback" });
      const feedback = feedbackLine("lsBackupFeedback");
      const submit = h("button", { type: "submit", className: "btn ls-wide" },
        step.enrollment || step.has_passkey ? "確認してパスキーを登録" : "確認してログイン");
      const form = h("form", { onSubmit: event => {
        event.preventDefault();
        submitCode("/api/auth/admin/backup-code", { challenge: step.challenge, code: input.value }, feedback, submit);
      } },
        h("p", { className: "text-sm ls-lead" }, step.backup_only
          ? "別のパスキーを登録するには予備コードが必要です。予備コードがない場合は、オーナーへ再登録を依頼してください。"
          : "メールが届かないときに使います。控えてある予備コードを1つ入力してください。使ったコードは、次からは使えません。"),
        h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: input.id }, "予備コード"), input),
        submit);
      modal = openModal(step.enrollment ? "予備コードで本人確認" : "予備コードでログイン", h("div", { "data-login-form": "" }, form, feedback,
        h("div", { className: "ls-links" },
          step.backup_only ? null : link("認証コードの入力に戻る", { onClick: showMail }),
          link("ログインに戻る", { onClick: () => { close(); back(); } }))), null, { trapFocus: true });
      input.focus();
    }

    if (step.backup_only) showBackup(); else showMail();
    return modal;
  }

  // ── 予備コードを控える(作った直後の1回だけ) ──
  function showCodes(codes, after) {
    let modal;
    const print = () => {
      document.body.classList.add("ls-printing");
      root.addEventListener("afterprint", () => document.body.classList.remove("ls-printing"), { once: true });
      root.print();
    };
    modal = openModal("予備コードを控える", h("div", {},
      h("p", { className: "text-sm ls-lead" }, "この画面を閉じると、もう表示できません。印刷して、人目につかない場所に保管してください。"),
      h("p", { className: "ls-print-title" }, "KTTA Platform 予備コード（" + day(Date.now()) + " 作成・1つにつき1回だけ使えます）"),
      h("ul", { className: "ls-codes" }, ...codes.map(code => h("li", {}, code))),
      h("div", { className: "ls-stack" },
        primary("印刷する", { onClick: print }),
        secondary("控えたので閉じる", { onClick: () => { modal.remove(); after?.(); } }))), null, { trapFocus: true });
    modal.classList.add("ls-codes-modal");
    // 外側をうっかり触って消えないようにする
    modal.addEventListener("click", e => { if (e.target === modal) e.stopImmediatePropagation(); }, true);
  }

  // 登録でメール認証のセッションは失効する。権限を得るには新しいパスキーでログインする。
  function requestFirstLogin(body) {
    const next = passkeyBlock({ preferred: true, finish: async () => {
      // 入力を保ったまま本人が再認証したときは、再読込による内容の消失を避ける。
      if (A.inputWatch?.hasUnsaved()) {
        const session = await api.refreshSession();
        if (session.authenticated && session.principal_id === A.authPolicy?.principal_id) {
          A.authPolicy = session;
          A.renderWho(session);
          body.closest(".modal-bg")?.remove();
          return;
        }
      }
      root.location.reload();
    } });
    body.replaceChildren(h("p", { role: "status", className: "text-sm ls-lead" }, "登録しました。新しいパスキーでログインしてください。"), next);
    next.querySelector("button").focus();
  }

  // ── ログインの設定 ──
  async function openSettings() {
    let modal;
    const body = h("div", {}, h("p", { className: "text-sm" }, "読み込み中…"));
    modal = openModal("ログインの設定", body, null, { trapFocus: true });

    const fail = (feedback, result) => {
      feedback.textContent = result?.error || OFFLINE;
      if (result?.relogin) feedback.append(secondary("パスキーで本人確認", { onClick: async () => {
        if (await confirmPasskey("本人確認")) feedback.textContent = "本人確認が済みました。もう一度、操作のボタンを押してください。";
      } }));
    };

    async function render() {
      let status;
      try { status = await api.get("/api/auth/admin/security"); } catch { status = null; }
      if (!status || status.error) {
        body.replaceChildren(h("p", { className: "text-sm", role: "alert" }, status?.error || OFFLINE));
        return;
      }
      const keyFeedback = feedbackLine("lsKeyFeedback");
      const codeFeedback = feedbackLine("lsCodesFeedback");
      const deviceFeedback = feedbackLine("lsDeviceFeedback");

      const rows = status.passkeys.map(key => h("li", { className: "ls-key" },
        h("div", { className: "ls-key__text" },
          h("strong", {}, key.name || "端末"),
          h("span", {}, day(key.created) + " 登録・" + (key.last_used ? "最後に使った日 " + day(key.last_used) : "まだ使っていません"))),
        h("button", { type: "button", className: "btn btn-ghost", disabled: status.passkey_required && status.passkeys.length === 1 ? true : undefined,
          "aria-label": (key.name || "端末") + " のパスキーを削除", onClick: async () => {
          if (!root.confirm((key.name || "端末") + " のパスキーを削除しますか。この端末では、パスキーでログインできなくなります。")) return;
          try {
            const result = await api.del("/api/auth/admin/passkeys/" + encodeURIComponent(key.id));
            if (!result?.ok) return fail(keyFeedback, result);
            toast("パスキーを削除しました", "ok");
            await render();
          } catch { fail(keyFeedback); }
        } }, "削除")));

      const add = primary("この端末をパスキーに登録", {});
      add.addEventListener("click", async () => {
        add.disabled = true;
        keyFeedback.textContent = "端末の確認を待っています…";
        try {
          const result = await registerPasskey();
          if (!result?.ok) return fail(keyFeedback, result);
          if (result.passkey_login_required) return requestFirstLogin(body);
          toast("パスキーを登録しました。次から「パスキーでログイン」が使えます", "ok");
          await render();
        } catch (error) {
          keyFeedback.textContent = error?.name === "InvalidStateError" ? "この端末は、すでに登録されています。"
            : error?.name === "NotAllowedError" || error?.name === "AbortError" ? "登録を中止しました。"
              : "パスキーを登録できませんでした。画面ロックの設定を確かめて、もう一度お試しください。";
        } finally { add.disabled = false; }
      });

      const make = secondary(status.backup_codes_total ? "予備コードを作り直す" : "予備コードを作る", {});
      make.addEventListener("click", async () => {
        if (status.backup_codes_total && !root.confirm("予備コードを作り直しますか。前のコードは使えなくなります。")) return;
        make.disabled = true;
        try {
          const result = await api.post("/api/auth/admin/backup-codes", {});
          if (!result?.ok) return fail(codeFeedback, result);
          showCodes(result.codes, () => { if (body.isConnected) render(); });
        } catch { fail(codeFeedback); }
        finally { make.disabled = false; }
      });

      const sections = [
        h("section", { className: "ls-section" },
          h("h3", {}, "パスキー"),
          rows.length ? h("ul", { className: "ls-keys" }, ...rows) : h("p", { className: "ls-text" }, "まだ登録していません。指紋・顔認証や画面ロックでログインできるようになります。"),
          supported() && status.passkey_available ? add : h("p", { className: "ls-text" }, "このブラウザまたはサーバーでは、パスキーを登録できません。"),
          keyFeedback),
        status.passkey_required && !rows.length ? null : h("section", { className: "ls-section" },
          h("h3", {}, "予備コード"),
          h("p", { className: "ls-text" }, status.backup_codes_total
            ? "残り " + status.backup_codes_left + " 個（" + status.backup_codes_total + "個のうち）。作り直すと、前のコードは使えなくなります。"
            : status.passkey_required ? "まだ作っていません。パスキーを使えなくなったときの再登録に使います。"
              : "まだ作っていません。認証コードのメールが届かないときに、代わりに使います。"),
          make, codeFeedback),
        status.passkey_required ? null : h("section", { className: "ls-section" },
          h("h3", {}, "コードを聞かない端末"),
          h("p", { className: "ls-text" }, status.trusted_devices
            ? status.trusted_devices + "台を覚えています。端末をなくしたときは解除してください。"
            : "覚えている端末はありません。"),
          status.trusted_devices ? secondary("すべて解除する", { onClick: async () => {
            try {
              const result = await api.del("/api/auth/admin/trusted-devices");
              if (!result?.ok) return fail(deviceFeedback, result);
              toast("解除しました。次のログインから認証コードを聞きます", "ok");
              await render();
            } catch { fail(deviceFeedback); }
          } }) : null,
          deviceFeedback)];
      body.replaceChildren(...sections.filter(Boolean));
    }
    await render();
  }

  // 未登録のアカウントへの案内は、同じログインの間は一度だけにする。
  let promptedSession;
  async function prompt(session, { afterReauth = false } = {}) {
    if (session?.kind !== "account" || !session.expires_at || !supported()) return;
    // 当日の台割・結果入力やQRの読み取りを、任意の登録案内で遮らない。
    const onDuty = () => ["full", "spectator"].includes(document.documentElement?.dataset.appMode) ||
      /^#(?:operations(?:\/|$)|paper=)/.test(root.location?.hash || "");
    if (onDuty() || (session.passkey_required && !session.passkey_prompt)) return;
    const key = "ktta_passkey_reminder";
    const mark = (session.principal_id || "") + ":" + session.expires_at;
    const alreadyShown = () => {
      if (promptedSession === mark) return true;
      try { return root.localStorage.getItem(key) === mark; } catch { return false; }
    };
    if (alreadyShown()) return;
    let status;
    try { status = await api.get("/api/auth/admin/security"); } catch { return; }
    if (!status?.passkey_available || status.error || !Array.isArray(status.passkeys) || status.passkeys.length) return;
    if (onDuty() || alreadyShown() || (!afterReauth && document.querySelector(".modal-bg"))) return;
    promptedSession = mark;
    try { root.localStorage.setItem(key, mark); } catch { /* ページ内の記録だけ使う */ }
    const feedback = feedbackLine("lsReminderFeedback");
    let busy = false, registered = false;
    const add = primary("パスキーを登録する", { "aria-describedby": feedback.id, onClick: async () => {
      if (busy) return;
      busy = add.disabled = skip.disabled = true;
      feedback.textContent = "端末の確認を待っています…";
      try {
        const result = await registerPasskey();
        if (!result?.ok) { feedback.textContent = result?.error || OFFLINE; return; }
        registered = true;
        if (result.passkey_login_required) return requestFirstLogin(body);
        close();
        toast("パスキーを登録しました", "ok");
      } catch (error) {
        feedback.textContent = ["NotAllowedError", "AbortError"].includes(error?.name)
          ? "登録を中止しました。今回は見送ることもできます。" : "登録できませんでした。後からログインの設定で登録できます。";
      } finally { busy = add.disabled = skip.disabled = false; }
    } });
    const close = () => modal.querySelector(".modal-close").click();
    const skip = secondary("今回は見送る", { onClick: close });
    const body = h("div", { className: "ls-reminder" },
      h("p", { className: "ls-lead" }, "次回から指紋や顔認証、", h("span", {}, "画面ロックでログインできます。")),
      h("p", { className: "ls-lead" }, "登録は任意です。", h("span", {}, "後から「ログインの設定」で登録できます。")),
      session.passkey_prompt ? h("p", { className: "ls-lead" }, "見送ると、7日間は案内を表示しません。") : null,
      h("div", { className: "ls-stack" }, add, skip), feedback);
    const modal = openModal("パスキーを登録しませんか", body, null, { trapFocus: true, canDismiss: () => {
      if (busy && !registered) return false;
      if (!registered && session.passkey_prompt) {
        // 記録が失敗しても、ログイン済みの本人の作業は止めない。
        const warn = () => toast("案内の設定を保存できませんでした。次回も表示される場合があります。", "err");
        api.post("/api/auth/admin/passkey-reminder/defer", {}).then(result => { if (!result?.ok) warn(); }, warn);
      }
      return true;
    } });
  }

  root.LoginSecurity = { supported, request, passkeyBlock, confirmPasskey, openEnrollment, openCodeStep, openSettings, prompt };
})(window);
