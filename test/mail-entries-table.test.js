// メールのHTMLに、入力したタグや記号がそのまま実行される退行を防ぐ。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { entryMailBody } = require("../lib/entry-mail-body");

test("本文は入力を一度だけエスケープする", () => {
  const opts = {
    tournament: { id: "t", name: "架空<大会>" },
    formData: { contact_name: "架空&担当", team_name: "申込<団体>" },
    result: {
      created_entries: [{ type: "singles", name: "選手<img>", team: "所属&クラブ", fee: 100 }],
      options: [{ label: "弁当<大>", amount: 80, qty: 1 }],
      total_amount: 180,
    },
  };
  const { html, text } = entryMailBody(opts, {
    title: "申込内容を変更しました", detail: "変更理由 <script>",
    site: "https://example.invalid/", subscriptions: "https://example.invalid/subscriptions",
  });
  for (const escaped of ["架空&lt;大会&gt;", "架空&amp;担当", "申込&lt;団体&gt;", "選手&lt;img&gt;",
    "所属&amp;クラブ", "弁当&lt;大&gt;", "変更理由 &lt;script&gt;"]) {
    assert.ok(html.includes(escaped), escaped);
  }
  assert.doesNotMatch(html, /<img>|<script>|&amp;lt;|&lt;br&gt;/);
  assert.match(text, /選手<img>/);
  assert.match(text, /変更理由 <script>/);
});

test("申込メールには問い合わせリンクを載せず、確認・修正と配信先の案内は残す", () => {
  const { html, text } = entryMailBody({
    tournament: { id: "t", name: "架空の大会" },
    formData: {},
    result: { created_entries: [], total_amount: 0 },
    appOrigin: "https://entry.example.invalid",
  }, {
    title: "申込を受け付けました",
    site: "https://example.invalid/",
    subscriptions: "https://example.invalid/subscriptions",
  });
  for (const body of [html, text]) {
    assert.doesNotMatch(body, /協会へのお問い合わせ|mailto:/);
    assert.match(body, /申込内容を確認・修正/);
    assert.match(body, /https:\/\/entry\.example\.invalid\/entry\/status\?tournament=t/);
    assert.match(body, /https:\/\/example\.invalid\/subscriptions/);
    assert.match(body, /協会サイト/);
  }
});
