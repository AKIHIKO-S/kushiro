// 運営ログインの2段階目(メールの認証コード・予備コード)、パスキー、本人の「ログインの設定」の画面。
// 管理画面だけで読み込む。common.js の TT を使う。
(function (root) {
  "use strict";
  const { h, api, openModal, toast } = root.TT;

  // ── パスキー: サーバーとのやり取りは base64url の文字列、ブラウザの機能はバイト列 ──
  const toBytes = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)).buffer;
  const toText = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const withIds = list => (list || []).map(item => ({ ...item, id: toBytes(item.id) }));
  const supported = () => !!(root.PublicKeyCredential && root.navigator && root.navigator.credentials);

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
  function passkeyBlock({ finish }) {
    if (!supported()) return null;
    // 結果は、押したボタンのすぐ下に出す
    const feedback = feedbackLine("lsPasskeyFeedback");
    const button = secondary("パスキーでログイン", { className: "btn btn-ghost ls-wide ls-passkey" });
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      button.disabled = true;
      feedback.textContent = "端末の確認を待っています…";
      try {
        const start = await api.post("/api/auth/admin/passkey/options", {});
        if (!start?.ok) { feedback.textContent = start?.error || OFFLINE; return; }
        const response = await askForPasskey(start.options);
        const result = await api.post("/api/auth/admin/passkey/verify", { flow: start.flow, response });
        if (!result?.ok) { feedback.textContent = result?.error || OFFLINE; return; }
        await finish();
      } catch (error) {
        feedback.textContent = error?.name === "NotAllowedError" || error?.name === "AbortError"
          ? "パスキーでのログインを中止しました。登録していない場合は、メールアドレスとパスワードでログインしてください。"
          : "パスキーでログインできませんでした。メールアドレスとパスワードでログインしてください。";
      } finally { button.disabled = false; }
    });
    return h("div", {},
      h("div", { className: "ls-or" }, "または"),
      button,
      feedback,
      h("p", { className: "ls-note" }, "指紋・顔認証や画面ロックで入ります。"));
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
        if (result?.ok) { await finish(); close(); return; }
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
      const submit = h("button", { type: "submit", className: "btn ls-wide" }, "確認してログイン");
      const lead = h("p", { className: "text-sm ls-lead" }, limited
        ? "認証コードを送れる回数の上限に達しました。予備コードを使うか、しばらくしてからログインし直してください。"
        : sent ? step.to + " に6桁の認証コードを送りました。10分以内に入力してください。"
          : "認証コードのメールを送れませんでした。「コードを送り直す」を押すか、予備コードを使ってください。");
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
        h("label", { className: "ls-check", for: remember.id }, remember, h("span", {}, "この端末では30日間、コードを聞かない")),
        h("p", { className: "ls-note ls-note--left" }, "共用のパソコンではチェックしないでください。"),
        submit);
      modal = openModal("メールで確認", h("div", { "data-login-form": "" }, form, feedback,
        h("div", { className: "ls-links" },
          limited ? null : resend,
          link("予備コードを使う", { onClick: showBackup }),
          link("ログインに戻る", { onClick: () => { close(); back(); } }))), null, { trapFocus: true });
      tick();
      input.focus();
    }

    function showBackup() {
      close();
      const input = h("input", { className: "input ls-code", id: "lsBackup", required: true, inputmode: "numeric", autocomplete: "off",
        maxlength: 10, placeholder: "例 0000-0000", "aria-describedby": "lsBackupFeedback" });
      const feedback = feedbackLine("lsBackupFeedback");
      const submit = h("button", { type: "submit", className: "btn ls-wide" }, "確認してログイン");
      const form = h("form", { onSubmit: event => {
        event.preventDefault();
        submitCode("/api/auth/admin/backup-code", { challenge: step.challenge, code: input.value }, feedback, submit);
      } },
        h("p", { className: "text-sm ls-lead" }, "メールが届かないときに使います。控えてある予備コードを1つ入力してください。使ったコードは、次からは使えません。"),
        h("div", { className: "operator-auth-field" }, h("label", { className: "field-label", for: input.id }, "予備コード"), input),
        submit);
      modal = openModal("予備コードでログイン", h("div", { "data-login-form": "" }, form, feedback,
        h("div", { className: "ls-links" },
          link("認証コードの入力に戻る", { onClick: showMail }),
          link("ログインに戻る", { onClick: () => { close(); back(); } }))), null, { trapFocus: true });
      input.focus();
    }

    showMail();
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

  // ── ログインの設定 ──
  async function openSettings() {
    let modal;
    const body = h("div", {}, h("p", { className: "text-sm" }, "読み込み中…"));
    modal = openModal("ログインの設定", body, null, { trapFocus: true });

    const fail = (feedback, result) => {
      feedback.textContent = result?.error || OFFLINE;
      if (result?.relogin) feedback.append(secondary("ログアウトする", { onClick: () => root.A.logout() }));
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
        h("button", { type: "button", className: "btn btn-ghost", "aria-label": (key.name || "端末") + " のパスキーを削除", onClick: async () => {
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
          const start = await api.post("/api/auth/admin/passkeys/options", {});
          if (!start?.ok) return fail(keyFeedback, start);
          const response = await makePasskey(start.options);
          const result = await api.post("/api/auth/admin/passkeys", { flow: start.flow, response });
          if (!result?.ok) return fail(keyFeedback, result);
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

      body.replaceChildren(
        h("section", { className: "ls-section" },
          h("h3", {}, "パスキー"),
          rows.length ? h("ul", { className: "ls-keys" }, ...rows) : h("p", { className: "ls-text" }, "まだ登録していません。指紋・顔認証や画面ロックでログインできるようになります。"),
          supported() && status.passkey_available ? add : h("p", { className: "ls-text" }, "このブラウザまたはサーバーでは、パスキーを登録できません。"),
          keyFeedback),
        h("section", { className: "ls-section" },
          h("h3", {}, "予備コード"),
          h("p", { className: "ls-text" }, status.backup_codes_total
            ? "残り " + status.backup_codes_left + " 個（" + status.backup_codes_total + "個のうち）。作り直すと、前のコードは使えなくなります。"
            : "まだ作っていません。認証コードのメールが届かないときに、代わりに使います。"),
          make, codeFeedback),
        h("section", { className: "ls-section" },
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
          deviceFeedback));
    }
    await render();
  }

  // 未登録のアカウントへの案内は、同じログインの間は一度だけにする。
  let promptedSession;
  async function prompt(session, { afterReauth = false } = {}) {
    if (session?.kind !== "account" || !session.expires_at || !supported()) return;
    const key = "ktta_passkey_reminder";
    const mark = session.expires_at;
    const alreadyShown = () => {
      if (promptedSession === mark) return true;
      try { return root.localStorage.getItem(key) === mark; } catch { return false; }
    };
    if (alreadyShown()) return;
    let status;
    try { status = await api.get("/api/auth/admin/security"); } catch { return; }
    if (!status?.passkey_available || status.error || !Array.isArray(status.passkeys) || status.passkeys.length) return;
    if (alreadyShown() || (!afterReauth && document.querySelector(".modal-bg"))) return;
    promptedSession = mark;
    try { root.localStorage.setItem(key, mark); } catch { /* ページ内の記録だけ使う */ }
    const close = () => modal.querySelector(".modal-close").click();
    const modal = openModal("パスキーを登録しませんか", h("div", {},
      h("p", { className: "text-sm ls-lead" }, "パスキーを登録すると、次回から指紋・顔認証や端末の画面ロックでログインできます。"),
      h("div", { className: "ls-stack" },
        primary("登録画面を開く", { onClick: () => { close(); openSettings(); } }),
        secondary("あとで", { onClick: close }))), null, { trapFocus: true });
  }

  root.LoginSecurity = { supported, passkeyBlock, openCodeStep, openSettings, prompt };
})(window);
