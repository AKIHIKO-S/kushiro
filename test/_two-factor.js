// 2段階認証を通してログインするためのテスト用の部品。認証コードは、メール送信の差し替えで受け取る。
function twoStepLogin(t, mailer, post) {
  const codes = [];
  t.mock.method(mailer, "isEnabled", () => true);
  t.mock.method(mailer, "sendOperatorLoginCode", async (to, code) => { codes.push({ to, code }); });
  // パスワードで失敗したときは、その応答をそのまま返す
  const login = async (email, password, extra = {}) => {
    const first = await post("/api/auth/admin/password", { email, password });
    if (first.status !== 200) return first;
    const step = await first.clone().json();
    if (!step.need_code) return first;
    return post("/api/auth/admin/code", { challenge: step.challenge, code: codes.at(-1).code, ...extra });
  };
  return { codes, login };
}
module.exports = { twoStepLogin };
