// ═══════════════════════════════════════════════════════
// 申込フォーム HTML 生成
// 完全スタンドアロン (CDN不要、外部依存なし)。公開URL(/entry/大会ID)で配信する
// ═══════════════════════════════════════════════════════

// 共通ユーティリティ (lib/) を取り込み。escapeHtml/escapeJs/escapeJsId/eventName は entry_form 既存実装と同一。
// 公開フォームと申込確認・修正画面のHTMLをサーバーで生成する。テンプレート内の renderEvents は種目別の入力欄、ttSug は選手候補、ttImportExcel は名簿取込を担当する。
const { escapeHtml, escapeJs, escapeJsId, jsonForScript } = require("./lib/text");
const { eventName: _eventName } = require("./lib/events");
const { isMiddleSchoolEntry } = require("./lib/entry-player-link");
const siteTone = require("./lib/site-tone");
const entryControlsCss = `<style>
  /* 申込、控え、変更、再送信で同じ主操作色にする。印刷と警告の色は維持。 */
  @media screen {
    :root { --st-navy:#074e49; --st-navy-d:#043e38; --st-blue:#006356; --st-sky:#eaf7f3; --st-rule:1px solid #ccdedb; }
    body :is(.submit-btn,.bulk-sheet .bk-foot .bk-ok) {min-height:50px;background:#006356;border-radius:14px}
    body :is(.form-section,.event-block) :is(button,input:not([type=checkbox],[type=radio]),select,textarea) {border-radius:10px;min-height:44px}
    body :is(.form-header h1,.form-section h2) {letter-spacing:normal;line-height:1.4;text-wrap:pretty}
    body :focus-visible {outline:3px solid #075e65;outline-offset:2px}
    .entry-jumps {display:flex;flex-wrap:wrap;justify-content:space-evenly;border-block:1px solid #cedfe0;margin:12px 0;gap:0 6px}
    .entry-jumps a {display:inline-flex;align-items:center;min-height:44px;font-size:14px;color:#07585e;font-weight:700;text-underline-offset:4px}
    #entryForm,#entryEvents,#entryFees {scroll-margin-top:14px}
    @media(max-width:680px) { body :is(input,select,textarea) {font-size:16px} }
  }
</style>`;
const { releaseVersionLabel } = require("./lib/release-version");
const associationLink = '<a style="display:inline-flex;align-items:center;justify-content:center;min-height:44px;margin-left:auto;flex:none;padding:0 9px;border:1px solid #a8b3c0;border-radius:4px;background:white;color:#14294a;font-size:13px;font-weight:700;text-decoration:none;white-space:nowrap" href="https://www.kushirotta.jp/" target="_blank" rel="noopener noreferrer" aria-label="協会サイト（新しいタブで開く）">協会サイト</a>';

const participantFeeStyles = `
  .participant-fees { margin-top: 16px; text-align: left; }
  .participant-fees:empty { display: none; }
  .participant-fees h3 { margin: 0 0 6px; font-size: 16px; text-align: left; }
  .participant-fees p { margin: 6px 0 10px; font-size: 13px; }
  .participant-fees table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 14px; }
  .participant-fees th, .participant-fees td { padding: 7px 4px; border-bottom: 1px solid #d7dee7; overflow-wrap: anywhere; text-align: left; }
  .participant-fees .money { width: 88px; text-align: right; font-variant-numeric: tabular-nums; }
  .participant-fees button { margin-top: 10px; min-height: 44px; max-width: 100%; padding: 8px 12px;
    color: var(--st-navy); background: var(--st-white, #fff); border: 1px solid var(--st-navy);
    border-radius: var(--st-radius, 4px); font: inherit; font-size: 14px; font-weight: 700; cursor: pointer; }
  .participant-fees button:hover, .participant-fees button:focus-visible { color: var(--st-white, #fff); background: var(--st-navy); }
  .participant-fees textarea { display: block; width: 100%; margin-top: 8px; }
`;

// 受付直後と申込確認ページで同じ配分表示・転記形式を使う。
function renderParticipantFees(host, data) {
  host.replaceChildren();
  if (!data || (!data.rows.length && !data.other)) return;
  const money = value => value.toLocaleString("ja-JP") + "円";
  const title = document.createElement("h3");
  title.textContent = "参加者別の徴収額（参考）";
  const note = document.createElement("p");
  note.textContent = "ダブルスはペアの料金を按分しています。";
  const rows = data.rows.slice();
  if (data.other) rows.push({ name: "オプション・その他", team: "", amount: data.other });
  const table = document.createElement("table");
  table.setAttribute("aria-label", title.textContent);
  const add = (parent, values, tag) => {
    const row = parent.insertRow();
    values.forEach((value, i) => {
      const cell = document.createElement(tag);
      if (tag === "th") cell.scope = "col";
      if (i === 2) cell.className = "money";
      cell.textContent = value;
      row.append(cell);
    });
  };
  add(table.createTHead(), ["氏名", "所属", "徴収額"], "th");
  const body = table.createTBody();
  rows.forEach(p => add(body, [p.name, p.team, money(p.amount)], "td"));
  add(table.createTFoot(), ["合計", "", money(data.total)], "td");
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "btn";
  copy.textContent = "クリップボードにコピー";
  const feedback = document.createElement("p");
  feedback.setAttribute("role", "status");
  feedback.hidden = true;
  const safeCell = value => {
    const text = String(value || "").replace(/[\t\r\n]+/g, " ").trim();
    return /^[=+@-]/.test(text.normalize("NFKC")) ? "'" + text : text;
  };
  const tsv = [["氏名", "所属", "徴収額（円）"], ...rows.map(p => [safeCell(p.name), safeCell(p.team), p.amount]),
    ["合計", "", data.total]].map(row => row.join("\t")).join("\n");
  copy.onclick = async () => {
    feedback.hidden = false;
    try {
      await navigator.clipboard.writeText(tsv);
      feedback.textContent = "コピーしました。";
    } catch (_) {
      let field = host.querySelector("textarea");
      if (!field) {
        field = document.createElement("textarea");
        field.readOnly = true;
        field.setAttribute("aria-label", "転記用の徴収額");
        field.value = tsv;
        host.append(field);
      }
      field.focus();
      field.select();
      feedback.textContent = "選択した内訳をコピーしてください。";
    }
  };
  host.append(title, note, table, copy, feedback);
}

// buildEntryFormHTML の前処理(締切/参加料注記/種目名正規化などの派生値)を計算する内部ヘルパ。
function _formPreamble(tournament, opts, events) {
  opts = opts || {};
  return {
    // 締切は開催日と同じ行に並ぶので、表記を揃える(片方だけ 2027-02-01 のISO表記だと素人臭い)。
    // 「2027-02-01 17:00」のような日付+時刻を受け、日付部分だけ和文に直して時刻はそのまま残す。
    deadline: (() => {
      const raw = String(opts.deadline || "").trim();
      if (!raw) return "";
      const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(.*)$/);
      if (!m) return raw;                       // 「未定」等の自由記入はそのまま
      const dt = new Date(m[1] + "-" + m[2] + "-" + m[3] + "T00:00:00");
      if (isNaN(dt.getTime())) return raw;
      return dt.toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" })
        + (m[4] || "");
    })(),
    paymentNote: opts.payment_note ||
      "参加料は、大会当日、本部席裏でお支払いください。",
    notes: opts.notes || "",
    tournName: escapeHtml(tournament.name || ""),
    tournDate: (() => {
      if (!tournament.date) return "";
      const dt = new Date(tournament.date);
      // date は自由記入TEXT。非ISO値(例「未定」)だと Invalid Date になるため、reports.js 同様 isNaN でガードし
      // そのまま表示する。tournDate はテンプレートで未エスケープ展開されるため、passthrough は escapeHtml する (#16)。
      return isNaN(dt.getTime())
        ? escapeHtml(String(tournament.date))
        : dt.toLocaleDateString("ja-JP", { year: "numeric", month: "long", day: "numeric", weekday: "short" });
    })(),
    events: (events || []).map(e => ({ ...e, name: _eventName(e.name) })),
  };
}

/**
 * 大会の申込フォーム HTML を生成。
 *
 * @param {Object} tournament - 大会オブジェクト (DB getTournament)
 * @param {Array} events - 種目リスト [{name, fee, type, gender, category}, ...]
 * @param {Object} opts -
 *   submit_url: フォームの送信先(このアプリの submit-team-entry)
 *   admin_email: 主催者メールアドレス
 *   notes: 申込フォーム下部の注意事項
 *   deadline: 申込締切日 (表示用)
 *   payment_note: 支払方法の説明
 */
const EVENT_GENDER_SRC = require("fs").readFileSync(require("path").join(__dirname, "public", "shared", "event-gender.js"), "utf8").replace(/<\/script/gi, "<\\/script");
const { connectEntryAnalytics } = require("./lib/entry-analytics");
function buildEntryFormHTML(tournament, events, opts) {
  opts = opts || {};
  const submitUrl = opts.submit_url || "";
  const scriptAttr = opts.script_nonce ? ' nonce="' + escapeHtml(opts.script_nonce) + '"' : "";
  const adminEmail = opts.admin_email || "";
  const turnstileSitekey = opts.turnstile_sitekey || "";   // 設定時のみ Turnstile ウィジェットを表示
  const _c = _formPreamble(tournament, opts, events);
  const { deadline, paymentNote, notes, tournName, tournDate } = _c;
  const titleParts = tournName.trim().split(/\s+/).map(part => '<span class="title-part">' + part + '</span>').join(' ');
  // 書体・ロゴは配信元(このアプリ)から読む。絶対URLにして、配信元が変わっても同じ見た目にする
  const assetOrigin = ((String(submitUrl).match(/^https?:\/\/[^/]+/) || [""])[0]);
  events = _c.events;   // 壊れた event_config (name=オブジェクト) は _formPreamble で正規化済み

  // events は [{ name, fee, type, ... }, ...]
  // 種目を「個人戦 / 団体戦」「ダブルス」に分類してフォーム要素を作る
  const teamEvents = events.filter(e => e.type === "team");
  const singlesEvents = events.filter(e => e.type === "singles");
  const doublesEvents = events.filter(e => e.type === "doubles");

  // 各種目を JS データとして埋込 (インラインscript安全化: </script>等のブレイクアウト防止)
  // 受付状況(定員・残り枠)。server が db.getEntryCapacityState を渡す。
  // 種目名 → {remaining(null=無制限), full} に畳んでフォームへ埋め込む。
  const capState = (opts.capacity && Array.isArray(opts.capacity.events)) ? opts.capacity : null;
  const capByEvent = {};
  if (capState) capState.events.forEach(c => { capByEvent[c.event] = { remaining: c.remaining, full: !!c.full }; });
  // 受付が閉じている(締切超過 / 受付OFF / 大会全体が満員)ときは、フォームより先に理由を告げ、
  // 送信を止める。理由を出さずに送信時エラーだけ返すと、全部入力してから弾かれることになる。
  const closedReason = capState
    ? (capState.closed_reason || (capState.total_full ? "この大会は定員に達したため、申込を締め切りました。" : ""))
    : "";
  const closedNotice = closedReason
    ? '<div class="closed-banner"><strong>申込は締め切りました</strong>' +
      '<div class="closed-why">' + escapeHtml(closedReason) + "</div>" +
      "<div class=\"closed-why\">お問い合わせは大会本部までお願いします。</div></div>"
    : "";

  // 有料オプション(弁当・懇親会など)。主催者が定義したものだけを出す。
  // 単価はここでは表示だけに使い、請求額は受付時にサーバが定義から計算し直す。
  const entryOptions = Array.isArray(opts.entry_options) ? opts.entry_options : [];
  const optionsSection = entryOptions.length ? `
<div class="form-section">
  <h2><span class="en" aria-hidden="true">OPTION</span>オプション</h2>
  <div class="opt-list">
    ${entryOptions.map(o => `<div class="opt-row">
      <div class="opt-info">
        <div class="opt-label">${escapeHtml(o.label)}</div>
        <div class="opt-price">1${escapeHtml(o.unit)} ¥${(o.price || 0).toLocaleString("ja-JP")}${o.max ? " ・上限" + o.max + escapeHtml(o.unit) : ""}</div>
        ${o.note ? '<div class="fld-help">' + escapeHtml(o.note) + "</div>" : ""}
      </div>
      <div class="opt-qty">
        <input type="number" inputmode="numeric" min="0"${o.max ? ' max="' + o.max + '"' : ""}
          name="opt_${escapeHtml(o.key)}" value="" placeholder="0"
          aria-label="${escapeHtml(o.label)}の数量" oninput="recalcTotal()">
        <span class="opt-unit">${escapeHtml(o.unit)}</span>
      </div>
    </div>`).join("")}
  </div>
</div>` : "";
  const optionsJson = jsonForScript(entryOptions.map(o => ({ key: o.key, label: o.label, price: o.price, unit: o.unit, max: o.max })));

  const eventsJson = jsonForScript(events.map(e => ({
    kushiro: !!e.kushiro,
    name: e.name,
    fee: e.fee || 0,
    // 残り枠(null=無制限)と満員フラグ。満員種目は行を追加できないようにする。
    remaining: capByEvent[e.name] ? capByEvent[e.name].remaining : null,
    full: capByEvent[e.name] ? capByEvent[e.name].full : false,
    // 中高校生料金 (空/未設定なら一般と同額)。数値化し、未設定は null にして「一般と同じ」と判定。
    fee_student: (e.fee_student != null && e.fee_student !== "" && !isNaN(parseInt(e.fee_student)))
      ? (parseInt(e.fee_student) || 0) : null,
    type: e.type || "singles",
    note: e.note || "",
    per_team: e.per_team || 6,
    // 種目の対象区分(elementary/middle/high/junior/youth/general/senior/large)。
    // 学年欄を学生の種目だけに出すために使う。
    category: e.category || "",
    middle_school_team: isMiddleSchoolEntry(tournament, e.name || "", e),
    // 団体戦の成立に必要な最少人数(要項の「4人以上」「3〜4人」等)。0/未設定なら下限なし。
    per_team_min: Math.max(0, parseInt(e.per_team_min) || 0),
    // 料金の単位("person"=1人あたり。団体戦で人数分を請求する大会がある)
    fee_unit: e.fee_unit === "person" ? "person" : undefined,
    // 大会が定義した参加区分(自己申告)。value/label/short/fee_override/min_age/max_age/combined を使う。
    entry_categories: Array.isArray(e.entry_categories) ? e.entry_categories : undefined,
    // 年齢の聞き方。
    //   "birthdate" … 生年月日を入力し、基準日時点の満年齢で資格判定する
    //   "age"       … 年齢を直接入力する(紙の申込用紙が年齢欄で運用されている大会)
    // どちらもフォーム側で欄の出し分けに使うので、両方そのまま渡す。
    age_check: (e.age_check && (e.age_check.mode === "birthdate" || e.age_check.mode === "age"))
      ? e.age_check : undefined,
  })));

  // 年齢基準日 = 大会の年度の4月1日(学校年度)。生年月日から満年齢を算出する基準。
  // 大会日付が非ISO("未定"等)でも、種目に明示 as_of があればそれを使う(サーバの解決と揃える)。
  const AGE_ASOF = (function () {
    const m = String(tournament.date || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) { const y = +m[1], mo = +m[2]; return (mo >= 4 ? y : y - 1) + "-04-01"; }
    for (const e of events) {
      if (e.age_check && String(e.age_check.as_of || "").match(/^\d{4}-\d{2}-\d{2}/)) return String(e.age_check.as_of).slice(0, 10);
    }
    return "";
  })();
  // いずれかの種目が同意書年齢を持つか(同意チェックボックスの表示要否)。最小の consent_age を採る。
  const _consentAge = (function () {
    let ca = null;
    events.forEach(function (e) {
      if (e.age_check && e.age_check.mode === "birthdate" && e.age_check.consent_age != null && e.age_check.consent_age !== "") {
        const v = parseInt(e.age_check.consent_age); if (!isNaN(v) && (ca == null || v < ca)) ca = v;
      }
    });
    return ca;
  })();

  // ── 必須項目設定(field_config) ──────────────────────────────
  // server.js が db.resolveFieldConfig(tournament) を opts.field_config で渡す。
  // 未指定(直接呼び出し等)は現行フォーム相当の既定にフォールバックし、既存挙動を完全維持する。
  const FALLBACK_FC = {
    fields: { team_name: "required", furigana: "hidden", player_team: "optional", grade: "hidden",
      player_gender: "hidden", supervisor: "optional", advisor: "hidden", coach: "optional", note: "optional" },
    custom: [], event_overrides: {},
  };
  const fc = (opts.field_config && typeof opts.field_config === "object" && opts.field_config.fields)
    ? opts.field_config : FALLBACK_FC;
  const fcFields = fc.fields || {};
  const fcCustom = Array.isArray(fc.custom) ? fc.custom : [];
  const fcOverrides = (fc.event_overrides && typeof fc.event_overrides === "object") ? fc.event_overrides : {};
  const fcMeta = (fc.field_meta && typeof fc.field_meta === "object") ? fc.field_meta : {};
  const fst = (k) => fcFields[k] || "hidden";   // 大会レベルの項目状態 "required|optional|hidden"
  // 項目の表示名(主催者が field_meta.label で変更可能)。集計スプレッドシートの列名も同じ定義から
  // 作られるため、フォームの見出しとシートの列名が必ず一致する。
  const fcLabel = (k, def) => {
    const l = fcMeta[k] && typeof fcMeta[k].label === "string" ? fcMeta[k].label.trim() : "";
    return l || def;
  };
  const reqSpan = '<span class="required">必須</span>';
  // 任意の印は必須の印と同じ形で、地だけ中立色にする(引率顧問・顧問・コーチ。2026-12-02 オーナー指示)
  const optSpan = '<span class="required opt">任意</span>';
  // 連絡先セクションの標準テキスト項目を状態に応じて出す。hidden=DOMごと省略 / optional=required属性なし。
  // field_meta.help があれば入力欄の下に説明文を出す(項目名と同じく主催者が設定できる)。
  const stdTextField = (key, label, name, type, placeholder) => {
    const st = fst(key);
    if (st === "hidden") return "";
    const req = st === "required";
    const helpTxt = fcMeta[key] && typeof fcMeta[key].help === "string" ? fcMeta[key].help.trim() : "";
    const optMark = (!req && st === "optional" && (key === "supervisor" || key === "advisor" || key === "coach")) ? " " + optSpan : "";
    return '<div><label>' + label + (req ? " " + reqSpan : optMark) + "</label>" +
      '<input type="' + (type || "text") + '" name="' + name + '"' + (req ? " required" : "") +
      (placeholder ? ' placeholder="' + escapeHtml(placeholder) + '"' : "") + ">" +
      (helpTxt ? '<div class="fld-help">' + escapeHtml(helpTxt) + "</div>" : "") + "</div>";
  };
  // 自由項目1つ分のHTMLを生成(text/select/checkbox)。name はフォーム送信キー。
  // 説明文(help)・入力制限(input/maxlen)・表示条件(when → data-wk/data-wv、ttWhenSync が制御)に対応。
  const renderCustomFieldHtml = (c, name) => {
    if (!c || !c.key) return "";
    const req = !!c.required;
    const label = escapeHtml(c.label || c.key) + (req ? " " + reqSpan : "");
    const helpHtml = c.help ? '<div class="fld-help">' + escapeHtml(String(c.help)) + "</div>" : "";
    const whenAttr = (c.when && c.when.key)
      ? ' data-wk="' + escapeHtml(String(c.when.key)) + '" data-wv="' + escapeHtml(c.when.equals != null ? String(c.when.equals) : "") + '"'
      : "";
    const textAttrs = (c.input === "number" ? ' inputmode="numeric" pattern="[0-9]*"'
      : c.input === "tel" ? ' inputmode="tel"' : "") +
      (c.maxlen ? ' maxlength="' + parseInt(c.maxlen) + '"' : "");
    if (c.type === "checkbox") {
      return '<div class="cust-field"' + whenAttr + '><label class="cust-check"><input type="checkbox" name="' + name + '" value="1"' +
        (req ? " required" : "") + "> " + label + "</label>" + helpHtml + "</div>";
    }
    if (c.type === "select") {
      const optsHtml = (Array.isArray(c.options) ? c.options : []).map(o =>
        '<option value="' + escapeHtml(String(o)) + '">' + escapeHtml(String(o)) + "</option>").join("");
      return '<div class="cust-field"' + whenAttr + '><label>' + label + "</label>" +
        '<select name="' + name + '"' + (req ? " required" : "") +
        '><option value="">選択してください</option>' + optsHtml + "</select>" + helpHtml + "</div>";
    }
    return '<div class="cust-field"' + whenAttr + '><label>' + label + "</label>" +
      '<input type="text" name="' + name + '"' + (req ? " required" : "") + textAttrs + ">" + helpHtml + "</div>";
  };
  // 申込単位スコープの自由項目(scope=submission)を連絡先セクション末尾に出す。
  const submissionCustomHtml = fcCustom.filter(c => c && c.scope === "submission")
    .map(c => renderCustomFieldHtml(c, "cust_" + c.key)).join("");
  // FIELD_CFG をクライアントへ埋込(選手行の可変項目 addEntry / gatherFormData が参照)。
  const fieldCfgJson = jsonForScript({ fields: fcFields, custom: fcCustom, event_overrides: fcOverrides,
    field_meta: fcMeta });

  // タンチョウ+卓球 イラスト (インラインSVG・HTTPS依存なし)
  const TANCHO_SVG = `<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs>
      <linearGradient id="tcsky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#fef3c7"/>
        <stop offset="1" stop-color="#fde68a"/>
      </linearGradient>
    </defs>
    <!-- 背景の朝焼け -->
    <ellipse cx="100" cy="105" rx="120" ry="40" fill="url(#tcsky)" opacity="0.6"/>
    <!-- 地平線 -->
    <line x1="20" y1="85" x2="180" y2="85" stroke="#a16207" stroke-width="0.8" opacity="0.45"/>
    <!-- タンチョウ (左) -->
    <g transform="translate(40 35)">
      <!-- 体 -->
      <ellipse cx="0" cy="20" rx="22" ry="11" fill="#fafafa" stroke="#27272a" stroke-width="1"/>
      <!-- 尾羽 -->
      <path d="M 20 18 L 32 14 L 32 25 Z" fill="#0f172a"/>
      <!-- 脚 -->
      <line x1="-8" y1="30" x2="-8" y2="48" stroke="#1f2937" stroke-width="1.4" stroke-linecap="round"/>
      <line x1="2"  y1="30" x2="2"  y2="48" stroke="#1f2937" stroke-width="1.4" stroke-linecap="round"/>
      <!-- 首 S字 -->
      <path d="M -10 17 Q -16 0, -8 -10 Q 0 -18, 8 -16"
            stroke="#27272a" stroke-width="2.4" fill="none" stroke-linecap="round"/>
      <!-- 頭 -->
      <circle cx="10" cy="-17" r="4" fill="#fafafa" stroke="#27272a" stroke-width="1"/>
      <!-- 頭頂の赤 -->
      <path d="M 8 -20 Q 10 -23, 12 -20 L 12 -17 L 8 -17 Z" fill="#dc2626"/>
      <!-- くちばし -->
      <path d="M 13 -17 L 19 -17 L 13 -15 Z" fill="#0c0a09"/>
      <!-- 目 -->
      <circle cx="10" cy="-17" r="0.6" fill="#09090b"/>
    </g>
    <!-- 卓球ボール (右上、ラリー軌道) -->
    <circle cx="150" cy="30" r="6" fill="#fafafa" stroke="#71717a" stroke-width="1"/>
    <circle cx="148" cy="28" r="1.4" fill="#dc2626" opacity="0.85"/>
    <!-- 軌跡 (タンチョウ→ボール) -->
    <path d="M 55 18 Q 100 -5, 150 30"
          stroke="#dc2626" stroke-width="1.2" fill="none"
          stroke-dasharray="2 3" opacity="0.5" stroke-linecap="round"/>
    <!-- ラケット -->
    <g transform="translate(135 50) rotate(-30)">
      <ellipse cx="0" cy="0" rx="8" ry="10" fill="#dc2626" stroke="#7f1d1d" stroke-width="1"/>
      <ellipse cx="0" cy="0" rx="5" ry="7" fill="#1f2937"/>
      <rect x="-2" y="9" width="4" height="11" fill="#92400e" rx="1"/>
    </g>
  </svg>`;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${tournName} 申込フォーム</title>
<script${scriptAttr}>
/* ── 安全網: 何が起きても真っ白(クラッシュ)にせず、利用者に分かる案内を出す ──
   初期化/通信エラーを捕捉し、再読み込み導線を提示する。最初の<script>として最優先で設置。*/
(function () {
  function showFatal(msg) {
    try {
      var b = document.getElementById("ttFatal");
      if (!b) {
        b = document.createElement("div");
        b.id = "ttFatal";
        b.style.cssText = "margin:16px;padding:14px 16px;background:#fef2f2;" +
          "border:2px solid #dc2626;border-radius:8px;color:#7f1d1d;" +
          "font-family:'Hiragino Sans','Yu Gothic UI',system-ui,sans-serif;" +
          "font-size:14px;line-height:1.7;max-width:840px;margin-left:auto;margin-right:auto";
        var host = document.body || document.documentElement;
        host.insertBefore(b, host.firstChild);
      }
      b.innerHTML =
        "<strong>申込フォームの読み込みで問題が発生しました。</strong><br>" +
        "お手数ですが「再読み込み」を押すか、時間をおいて再度お試しください。" +
        "繰り返す場合は大会主催者へお知らせください。" +
        "<div style='margin-top:10px'><button type='button' onclick='location.reload()' " +
        "style='padding:8px 16px;border:0;border-radius:6px;background:#dc2626;color:#fff;" +
        "font-weight:700;cursor:pointer'>再読み込み</button></div>" +
        "<div style='margin-top:6px;font-size:11px;color:#9ca3af'>" +
        (msg ? String(msg).slice(0, 200).replace(/[<>&]/g, " ") : "") + "</div>";
    } catch (_) {}
  }
  window.__ttShowFatal = showFatal;
  window.addEventListener("error", function (e) {
    showFatal(e && (e.message || (e.error && e.error.message)));
  });
  window.addEventListener("unhandledrejection", function (e) {
    var r = e && e.reason; showFatal(r && (r.message || r) || "通信エラー");
  });
})();
</script>
<style>
  /* ───────────────────────────────────────────────
     丹頂エディトリアル — 釧路卓球協会 申込フォーム
     温かみのある紙 × 丹頂レッド × 墨。明朝の見出し + ゴシック本文。
     システムフォントのみ (HTTPS/CSP 準拠)。
     ─────────────────────────────────────────────── */
  :root {
    --paper:   #f1e9d9;
    --card:    #fffdf8;
    --card-2:  #fbf6ec;
    --ink:     #211b15;
    --ink-2:   #6c6153;
    --line:    #e4d8c2;
    --line-2:  #efe6d4;
    --red:     #c01526;   /* 丹頂レッド */
    --red-2:   #9c0f1c;
    --amber:   #9a6a10;
    --amber-bg:#f6ebcd;
    --green:   #1a7a45;
    --green-bg:#e9f7ee;
    --gothic:  'Hiragino Sans','BIZ UDPGothic','Yu Gothic UI','Yu Gothic','Meiryo',system-ui,sans-serif;
    --mincho:  'Hiragino Mincho ProN','Yu Mincho','YuMincho','Hiragino Mincho Pro',serif;
    --shadow:  0 18px 44px -22px rgba(48,32,16,.45);
    --radius:  16px;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    font-family: var(--gothic);
    color: var(--ink);
    line-height: 1.78;
    font-size: 16.5px;
    letter-spacing: .005em;
    padding: 30px 16px 48px;
    max-width: 768px; margin: 0 auto;
    background-color: var(--paper);
    background-image:
      radial-gradient(1100px 520px at 108% -8%, rgba(192,21,38,.07), transparent 58%),
      radial-gradient(900px 520px at -12% 112%, rgba(154,106,16,.08), transparent 58%);
    -webkit-font-smoothing: antialiased;
  }
  /* かすかな紙の粒状感 */
  body::before {
    content:""; position:fixed; inset:0; z-index:-1; pointer-events:none; opacity:.6;
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='.04'/%3E%3C/svg%3E");
  }
  @keyframes ttRise { from { opacity:0; transform: translateY(14px); } to { opacity:1; transform:none; } }

  /* ── ヘッダー (大会プログラム風バナー) ── */
  .form-header {
    position: relative; overflow: hidden;
    background: linear-gradient(155deg, #241d16 0%, #36281c 60%, #2c2118 100%);
    color: #f6efe2;
    padding: 34px 34px 30px;
    border-radius: var(--radius) var(--radius) 0 0;
    border-top: 5px solid var(--red);
    animation: ttRise .5s ease both;
  }
  .form-header::after {
    content:""; position:absolute; left:0; right:0; bottom:0; height:3px;
    background: linear-gradient(90deg, var(--red), #d4a017 70%, transparent);
    opacity:.85;
  }
  .form-header-art {
    position: absolute; right: -6px; top: -6px;
    width: 224px; height: 116px; opacity: .9; pointer-events: none;
    filter: drop-shadow(0 4px 12px rgba(0,0,0,.25));
  }
  .form-header-art svg { width: 100%; height: 100%; }
  .form-header h1 {
    font-family: var(--mincho);
    font-size: 34px; font-weight: 700; line-height: 1.25;
    letter-spacing: .02em;
    position: relative; z-index: 1;
    text-wrap: balance;
  }
  .form-header .seal {
    display: inline-block; vertical-align: middle;
    background: var(--red); color: #fff;
    font-family: var(--gothic);
    font-size: 11px; font-weight: 800;
    padding: 5px 11px; border-radius: 4px;
    margin-right: 12px; letter-spacing: .22em;
    box-shadow: 0 2px 0 rgba(0,0,0,.25);
  }
  .form-header .meta {
    font-family: var(--gothic);
    font-size: 13.5px; color: #d8cdba; margin-top: 12px;
    position: relative; z-index: 1; letter-spacing: .04em;
  }

  /* ── 本文セクション ── */
  .form-section {
    background: var(--card);
    padding: 28px 30px;
    border-left: 1px solid var(--line);
    border-right: 1px solid var(--line);
    animation: ttRise .5s ease both;
  }
  .form-section:nth-of-type(2){ animation-delay:.05s; }
  .form-section:nth-of-type(3){ animation-delay:.1s; }
  .form-section:last-of-type {
    border-radius: 0 0 var(--radius) var(--radius);
    border-bottom: 1px solid var(--line);
    padding-bottom: 30px;
    box-shadow: var(--shadow);
  }
  .form-section h2 {
    font-family: var(--mincho);
    font-size: 21px; font-weight: 700;
    margin-bottom: 18px; color: var(--ink);
    display: flex; align-items: center; gap: 11px;
    letter-spacing: .03em;
  }
  .form-section h2::before {
    content:""; width: 6px; height: 22px; border-radius: 2px;
    background: linear-gradient(var(--red), var(--red-2));
    box-shadow: 0 1px 4px rgba(192,21,38,.4);
  }

  .form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
  .form-row.full { grid-template-columns: 1fr; }
  .form-row label {
    display: block; font-size: 12.5px; font-weight: 800;
    color: var(--ink-2); margin-bottom: 7px; letter-spacing: .08em;
  }
  .form-row label .required {
    background: var(--red); color: #fff;
    font-size: 11px; padding: 2px 7px; border-radius: 3px;
    margin-left: 7px; letter-spacing: .12em; vertical-align: 1px;
  }
  .form-row input[type="text"],
  .form-row input[type="email"],
  .form-row input[type="tel"],
  .form-row input[type="number"],
  .form-row select,
  .form-row textarea {
    width: 100%; padding: 13px 15px;
    border: 1.5px solid var(--line); border-radius: 9px;
    font-family: inherit; font-size: 16px;
    background: var(--card-2); color: var(--ink);
    transition: border-color .15s, box-shadow .15s, background .15s;
  }
  .form-row input:focus, .form-row select:focus, .form-row textarea:focus {
    outline: none; border-color: var(--red);
    box-shadow: 0 0 0 4px rgba(192,21,38,.12);
    background: #fff;
  }
  .form-row input::placeholder, .form-row textarea::placeholder { color: #8a7a64; }
  input:user-invalid { border-color: var(--red); background: #fff7f7; }
  /* 項目の説明文(主催者が設定)。ラベルより一段小さく、入力欄の直下に添える */
  .fld-help { font-size: 12px; color: var(--ink-2); margin-top: 5px; line-height: 1.6; }
  /* 定員の表示。残りわずか=琥珀、受付終了=丹頂(いずれも状態を示す機能色) */
  .cap-tag {
    display: inline-block; font-size: 11.5px; font-weight: 700;
    padding: 3px 9px; border-radius: 3px; margin-left: 8px;
    background: var(--amber-bg); color: var(--amber);
  }
  .cap-tag.cap-full { background: #fdecee; color: var(--red); }
  /* 団体戦の人数の決まり(要項の「4人以上」「3〜4人」) */
  .cap-tag.size { background: var(--card-2); color: var(--ink-2); border: 1px solid var(--line); }
  .cap-closed {
    padding: 14px 16px; font-size: 13.5px; color: var(--ink-2);
    background: var(--card-2); border-top: 1px solid var(--line);
  }
  /* 受付終了バナー(締切超過・受付OFF・大会全体が満員) */
  .closed-banner {
    background: #fdecee; border-top: 3px solid var(--red);
    padding: 18px 22px; color: #7f1d1d;
    font-size: 15px; font-weight: 800; line-height: 1.7;
  }
  .closed-banner .closed-why { font-size: 13px; font-weight: 500; margin-top: 4px; color: #8a4a4a; }
  /* 有料オプション(弁当・懇親会など) */
  .opt-list { display: flex; flex-direction: column; gap: 10px; }
  .opt-row {
    display: flex; align-items: center; justify-content: space-between; gap: 14px;
    padding: 12px 14px; background: var(--card-2);
    border: 1.5px solid var(--line-2); border-radius: 9px;
  }
  .opt-row:focus-within { border-color: var(--red); background: #fff; }
  .opt-label { font-weight: 700; font-size: 14.5px; }
  .opt-price { font-size: 12.5px; color: var(--ink-2); margin-top: 2px; }
  .opt-qty { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .opt-qty input {
    width: 76px; padding: 10px 8px; text-align: right;
    border: 1.5px solid var(--line); border-radius: 8px;
    font-family: inherit; font-size: 16px; background: #fff; color: var(--ink);
  }
  .opt-qty input:focus { outline: none; border-color: var(--red); box-shadow: 0 0 0 3px rgba(192,21,38,.13); }
  .opt-unit { font-size: 13px; color: var(--ink-2); }
  /* 団体戦: メンバーごとに項目がある場合の区切り */
  .member-block {
    position: relative;
    padding: 10px 12px 10px 34px; margin-bottom: 8px;
    background: var(--card-2); border: 1px solid var(--line-2); border-radius: 8px;
  }
  .member-block .member-no {
    position: absolute; left: 10px; top: 12px;
    width: 18px; height: 18px; border-radius: 50%;
    background: var(--line); color: var(--ink-2);
    font-size: 11px; font-weight: 700;
    display: flex; align-items: center; justify-content: center;
  }
  .member-block:focus-within { border-color: var(--red); background: #fff; }
  .member-block:focus-within .member-no { background: var(--red); color: #fff; }

  /* ── 追加ボタン / カウント ── */
  .btn-add {
    background: #fff; color: var(--amber);
    border: 1.5px dashed #d9c8a8;
    padding: 12px 20px; border-radius: 9px;
    cursor: pointer; font-size: 14.5px; font-weight: 800;
    font-family: inherit; transition: all .15s;
  }
  .btn-add:hover { background: var(--amber-bg); border-color: var(--amber); transform: translateY(-1px); }
  .btn-add-bulk { background: var(--amber-bg); border-style: solid; border-color: #e0b75a; }
  .btn-add-bulk:hover { background: #f0e0b8; }
  .add-buttons { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  .count-badge {
    display: inline-flex; align-items:center; margin-left: auto;
    padding: 4px 12px; background: var(--green-bg);
    color: var(--green); border: 1px solid #aee3c2;
    border-radius: 999px; font-size: 11.5px; font-weight: 800;
    font-family: var(--gothic); letter-spacing: .04em;
  }

  /* ── 種目ブロック ── */
  .event-block {
    border: 1.5px solid var(--line); border-radius: 13px;
    padding: 18px 20px; margin-bottom: 14px;
    background: var(--card);
    box-shadow: 0 2px 0 var(--line-2);
  }
  .event-block[open] { border-color: #d8c6a6; box-shadow: 0 6px 22px -14px rgba(160,90,16,.4); }
  .event-block summary {
    cursor: pointer; font-weight: 800;
    font-size: 16px; font-family: var(--gothic);
    list-style: none; outline: none;
    display: flex; align-items: center; flex-wrap: wrap; gap: 4px;
    letter-spacing: .02em;
  }
  .event-block summary::-webkit-details-marker { display: none; }
  .event-block summary::before {
    content: "+"; display: inline-flex;
    align-items: center; justify-content: center;
    width: 26px; height: 26px; margin-right: 12px;
    background: linear-gradient(var(--red), var(--red-2)); color: #fff;
    border-radius: 7px; font-size: 17px; font-weight: 700;
    box-shadow: 0 2px 6px rgba(192,21,38,.35);
    transition: transform .2s;
  }
  .event-block[open] summary::before { content: "−"; }
  .event-block .members { margin-top: 16px; }
  .entry-row {
    background: var(--card-2);
    border: 1.5px solid var(--line-2);
    /* 区別は上端帯で作る。左縁の色付き線は使わない(KTTAの規範。過去に全画面で上端帯へ統一した) */
    border-top: 3px solid #d6c8ab;
    border-radius: 10px;
    padding: 14px 16px; margin-bottom: 10px;
    transition: border-color .15s, box-shadow .15s;
    animation: ttRise .3s ease both;
  }
  .entry-row:hover { border-top-color: #211d18; box-shadow: 0 4px 16px -12px rgba(33,29,24,.35); }
  .entry-row .row-head { display:flex; align-items:center; gap:10px; margin-bottom:12px; }
  .entry-row .row-head .num {
    font-weight:800; font-size:13px; color:#fff;
    background: linear-gradient(var(--red),var(--red-2));
    width:24px; height:24px; border-radius:50%;
    display:inline-flex; align-items:center; justify-content:center;
  }
  .entry-grid { display:grid; grid-template-columns:1fr 1fr; gap:9px; }
  .entry-row input[type="text"] {
    width:100%; padding:12px 14px;
    border:1.5px solid var(--line); border-radius:9px;
    font-size:15.5px; background:#fff; color:var(--ink);
    font-family:inherit; transition:border-color .15s, box-shadow .15s;
  }
  .entry-row input[type="text"]:focus { outline:none; border-color:var(--red); box-shadow:0 0 0 3px rgba(192,21,38,.13); }
  .entry-row input[type="text"]::placeholder { color:#8a7a64; }

  /* ── 参加区分セグメント (大会ごとの区分。既定は一般/中学生/高校生) ── */
  .div-seg {
    display: flex; flex-wrap: wrap; gap: 6px; margin: 4px 0 12px;
    background: #f0e7d6; padding: 4px; border-radius: 11px;
    border: 1px solid var(--line);
  }
  /* min-width:84px + flex-wrap で、区分が多い/狭い画面(375px)でも切れずに折り返す */
  .div-seg .seg { flex: 1 1 auto; min-width: 84px; position: relative; cursor: pointer; }
  .div-seg .seg input { position: absolute; opacity: 0; inset: 0; cursor: pointer; }
  .div-seg .seg span {
    display: flex; flex-direction: column; align-items: center; gap: 1px;
    padding: 8px 4px; border-radius: 8px; text-align: center;
    font-size: 13.5px; font-weight: 800; color: var(--ink-2);
    transition: all .15s; line-height: 1.25;
  }
  .div-seg .seg span small { font-size: 11px; font-weight: 700; color: #a99a80; }
  .div-seg .seg input:checked + span {
    background: #fff; color: var(--red);
    box-shadow: 0 2px 8px -2px rgba(192,21,38,.35);
  }
  .div-seg .seg input:checked + span small { color: var(--red); }
  .div-seg .seg input:focus-visible + span { box-shadow: 0 0 0 3px rgba(192,21,38,.25); }
  .div-label { font-size: 11.5px; font-weight: 800; color: var(--ink-2); letter-spacing: .08em; margin-bottom: 2px; }

  .fee-tag {
    display: inline-flex; align-items:center;
    padding: 4px 12px; background: var(--amber-bg);
    color: var(--amber); border: 1px solid #e7d3a4;
    border-radius: 999px; font-size: 11.5px; font-weight: 800;
    margin-left: 10px; font-family: var(--gothic); letter-spacing: .03em;
  }

  .btn-del {
    background: transparent; color: var(--red);
    border: 1px solid #ecc6c6; padding: 4px 11px;
    border-radius: 6px; cursor: pointer; font-size: 11.5px;
    font-weight: 700; font-family: inherit; transition: all .15s;
    /* 押し間違えると入力済みの選手が消えるので、指で確実に押せる大きさを確保する */
    min-height: 44px; min-width: 56px;
  }
  .btn-del:hover { background: #fbe9e9; border-color: var(--red); }
  .events-lead { font-size: 13px; color: #57534e; line-height: 1.75; margin: 0 0 14px; }
  .entry-name-note { margin: 0 0 16px; padding: 12px 14px 4px; border: 2px solid var(--st-red);
    border-radius: 4px; background: #fff1ef; color: #421c23; font-size: 15px; line-height: 1.65; }
  .entry-name-note h3 { margin: 0 0 4px; color: var(--st-red); font-size: 16px; }
  .entry-name-note p { margin: 0; }
  .entry-name-note a { display: inline-flex; align-items: center; min-height: 44px; color: var(--st-navy);
    font-weight: 700; text-decoration: underline; text-underline-offset: .2em; }
  /* 団体戦の人数の決まり(何人まで必須で、どこからが任意か)を欄のすぐ下に置く */
  .member-hint { font-size: 12px; color: var(--ink-2); line-height: 1.7; margin-top: 8px; }

  /* ── 合計 ── */
  .total-box {
    background: linear-gradient(150deg, #fffdf8, #faf2e3);
    border: 2px solid var(--amber);
    border-radius: 13px;
    padding: 20px 24px; margin: 22px 0;
    display: flex; justify-content: space-between; align-items: center;
    position: relative; overflow: hidden;
    box-shadow: 0 8px 26px -16px rgba(160,90,16,.5);
  }
  .total-box::before {
    content:""; position:absolute; top:-30px; right:-20px;
    width: 120px; height: 120px;
    background: radial-gradient(circle, rgba(192,21,38,.1) 30%, transparent 70%);
  }
  .total-box .label {
    font-family: var(--mincho);
    font-size: 16px; font-weight: 700; color: var(--amber); letter-spacing: .06em;
  }
  .total-box .amount {
    font-family: var(--mincho);
    font-size: 38px; font-weight: 700; color: var(--red);
    letter-spacing: .01em; line-height: 1; position: relative; z-index: 1;
    font-variant-numeric: tabular-nums;
  }

  /* ── 送信ボタン ── */
  .submit-btn {
    width: 100%; padding: 19px;
    font-size: 17px; font-weight: 800;
    font-family: var(--gothic);
    background: linear-gradient(var(--red), var(--red-2)); color: #fff;
    border: none; border-radius: 11px;
    cursor: pointer; margin-top: 20px;
    letter-spacing: .2em;
    transition: transform .12s, box-shadow .15s, filter .15s;
    box-shadow: 0 10px 24px -10px rgba(192,21,38,.6);
  }
  .submit-btn:hover { transform: translateY(-2px); filter: brightness(1.05); box-shadow: 0 14px 30px -10px rgba(192,21,38,.7); }
  .submit-btn:active { transform: translateY(0); }
  .submit-btn:disabled { background: #b9ad9c; cursor: not-allowed; transform: none; box-shadow: none; filter: none; }
  /* 送信中: グレーアウトでなく赤を保ち、回転スピナーを表示(処理中であることを明確に) */
  .submit-btn.is-sending, .submit-btn.is-sending:disabled {
    background: linear-gradient(var(--red), var(--red-2)); color: #fff;
    cursor: progress; opacity: .92; box-shadow: 0 10px 24px -10px rgba(192,21,38,.6); filter: none;
  }
  .btn-spinner {
    display: inline-block; box-sizing: border-box;
    width: 1.25em; height: 1.25em; vertical-align: -0.2em;
    border: 2.6px solid currentColor; border-right-color: transparent; border-radius: 50%;
    animation: ttSpin .7s linear infinite;
  }
  @keyframes ttSpin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .btn-spinner { animation-duration: 1.6s; } }

  .notice {
    background: var(--card-2);
    border-left: 4px solid var(--amber);
    padding: 13px 18px; font-size: 13px; margin: 16px 0;
    border-radius: 0 8px 8px 0; color: var(--ink-2);
  }
  .message { white-space: pre-line;
    padding: 18px; margin: 16px 0;
    border-radius: 10px; text-align: center;
    font-weight: 800; font-size: 15.5px; font-family: var(--gothic);
  }
  .message.ok  { background: var(--green-bg); color: var(--green); border: 1px solid #aee3c2; }
  .message.err { background: #fbeaea; color: #8c1118; border: 1px solid #f0b9bb; }

  /* ── 確認 / 完了 ── */
  .confirm-overlay {
    position: fixed; inset: 0; z-index: 9999;
    background: rgba(33,27,21,.6); display: flex;
    align-items: center; justify-content: center; padding: 20px;
  }
  .confirm-modal {
    background: var(--card); max-width: 580px; width: 100%;
    max-height: 88vh; overflow: auto;
    border-radius: 16px; padding: 26px 28px;
    box-shadow: 0 30px 70px rgba(20,12,4,.4);
    font-family: var(--gothic);
    border-top: 5px solid var(--red);
  }
  .confirm-modal h3 {
    font-family: var(--mincho);
    font-size: 21px; margin-bottom: 16px; color: var(--ink);
    border-bottom: 2px solid var(--line); padding-bottom: 12px;
    letter-spacing: .03em;
  }
  .confirm-modal table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 14px; }
  .confirm-modal td { padding: 8px 8px; border-bottom: 1px solid var(--line-2); vertical-align: top; }
  .confirm-modal td.label { color: var(--ink-2); width: 84px; font-weight: 700; }
  .confirm-modal td.val { font-weight: 700; }
  .confirm-modal .total {
    margin-top: 18px; padding: 16px 18px;
    background: linear-gradient(150deg, var(--amber-bg), #fbf2dc);
    border-radius: 10px; display: flex; justify-content: space-between;
    align-items: center; font-size: 15px;
  }
  .confirm-modal .total .amount {
    font-family: var(--mincho);
    font-size: 30px; font-weight: 700; color: var(--red);
    font-variant-numeric: tabular-nums;
  }
  .confirm-modal .buttons { display: flex; gap: 10px; margin-top: 20px; }
  .confirm-modal .buttons button {
    flex: 1; padding: 14px; border-radius: 10px;
    border: none; cursor: pointer; font-size: 14.5px;
    font-weight: 800; font-family: inherit; transition: filter .15s, transform .12s;
  }
  .confirm-modal .buttons button:hover { filter: brightness(1.04); transform: translateY(-1px); }
  .confirm-modal .btn-cancel { background: #efe7d6; color: var(--ink); }
  .confirm-modal .btn-confirm { background: linear-gradient(var(--red), var(--red-2)); color: #fff; }
  .confirm-modal .btn-confirm:disabled { background: #b9ad9c; cursor: wait; }
  .confirm-inline { max-width: 580px; margin: 8px auto 22px; animation: ttRise .35s ease both; }
  .confirm-inline .confirm-modal { max-height: none; box-shadow: var(--shadow); }

  .success-card {
    margin: 22px 0; padding: 24px;
    background: linear-gradient(150deg, var(--green-bg) 0%, #eafaf0 100%);
    border: 2px solid var(--green); border-radius: 14px;
    animation: ttRise .4s ease both;
  }
  .success-card h3 {
    font-family: var(--mincho);
    font-size: 21px; color: var(--green); margin-bottom: 12px; text-align: center;
  }
  #ttPendingSummary pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 1.6; }
  .success-card .summary-text {
    background: #fff; padding: 16px;
    border-radius: 9px; font-size: 12.5px; line-height: 1.8;
    white-space: pre-wrap; word-break: break-word;
    font-family: var(--gothic);
    margin: 14px 0; max-height: 220px; overflow-y: auto;
    border: 1px solid #c9ecd6;
  }
  .copy-btn {
    width: 100%; padding: 14px; border-radius: 10px;
    background: var(--green); color: #fff; border: none;
    cursor: pointer; font-size: 14.5px; font-weight: 800; font-family: inherit;
    transition: filter .15s;
  }
  .copy-btn:hover { filter: brightness(1.06); }
  .copy-btn.copied { background: #14633a; }
  /* Phase4: 申込番号(本人が後から確認するためのチケット) */
  .ticket {
    margin: 6px 0 16px; padding: 16px 18px; text-align: center;
    background: var(--card); border: 2px dashed var(--red);
    border-radius: 12px; position: relative;
  }
  .ticket-label {
    font-family: var(--gothic); font-size: 11px; font-weight: 800;
    letter-spacing: .18em; color: var(--red); text-transform: uppercase;
  }
  .ticket-code {
    font-family: 'SFMono-Regular','Menlo','Consolas',monospace;
    font-size: 26px; font-weight: 800; letter-spacing: .12em;
    color: var(--ink); margin: 6px 0 8px; user-select: all;
  }
  .ticket-note { font-family: var(--gothic); font-size: 11.5px; color: var(--ink-2); line-height: 1.7; }
  .ticket-link {
    display: inline-block; margin-top: 11px; padding: 9px 18px;
    background: var(--red); color: #fff; border-radius: 8px;
    font-size: 13px; font-weight: 800; text-decoration: none; font-family: var(--gothic);
  }
  .ticket-link:hover { background: var(--red-2); }

  /* ── フッター ── */
  .form-footer {
    text-align: center; margin-top: 28px; padding: 22px;
    color: var(--ink-2); font-size: 11.5px;
  }
  .form-footer .org {
    font-family: var(--mincho);
    font-size: 14px; font-weight: 700; color: var(--ink);
    margin-bottom: 5px; letter-spacing: .14em;
  }

  /* ── レスポンシブ ── */
  @media (max-width: 600px) {
    body { padding: 16px 16px 36px; font-size: 16px; } /* 受付前・締切後も見出し帯の左右余白と合わせる */
    .form-header { padding: 26px 20px 24px; }
    .form-header h1 { font-size: 27px; }
    .form-header-art { width: 150px; height: 80px; opacity: .8; }
    .form-section { padding: 22px 17px; }
    .form-row { grid-template-columns: 1fr; gap: 12px; margin-bottom: 13px; }
    .entry-grid { grid-template-columns: 1fr; }
    .total-box { padding: 16px 18px; }
    .total-box .amount { font-size: 30px; }
    .div-seg .seg span { font-size: 12.5px; }
  }
  /* ══════════════════════════════════════════════════════════
     承認デザイン「白磁×墨罫」(2026-07-27 オーナー承認・見本案2)
     サイト/viewer の正典に合わせる。ここは既存定義への後勝ち上書きなので、
     上の既存CSSは消さずにこのブロックだけを直す。
     ══════════════════════════════════════════════════════════ */
  :root {
    --paper: #fbfaf7;
    --card: #ffffff;
    --card-2: #ffffff;
    --line: #d9d2c4;
    --line-2: #d9d2c4;
    --ink: #211d18;
    --shadow: none;
    --radius: 0px;
  }
  body {
    background-color: var(--paper);
    background-image: none;
    padding-top: 0;
  }
  body::before { display: none; }   /* 紙の粒状感オーバーレイを廃止(白磁はフラット) */

  /* ── マストヘッド: 白地+墨の太罫(新聞様式)。暗色バナー・金グラデを廃止 ── */
  .form-header {
    background: #fff;
    color: var(--ink);
    border-top: none;
    border-bottom: 2.5px solid #211d18;
    border-radius: 0;
    padding: 26px 30px 20px;
    animation: none;
  }
  .form-header::after { display: none; }
  .form-header-art { opacity: .5; filter: none; }
  .form-header h1 {
    font-family: var(--gothic);
    font-weight: 800;
    font-size: 27px;
    letter-spacing: .01em;
  }
  .form-header .seal {
    box-shadow: none;
    border-radius: 3px;
  }
  .form-header .meta { color: #52525b; }
  /* モバイル: 印(大会申込)を行から独立させ、題字の途中折れ(「釧」で改行)を防ぐ */
  @media (max-width: 480px) {
    .form-header { padding: 20px 18px 16px; }
    .form-header h1 { font-size: 21.5px; line-height: 1.35; }
    .form-header .seal { display: block; width: fit-content; margin: 0 0 10px; }
  }

  /* ── セクション: 白地+細罫。影で浮かせない ── */
  .form-section {
    border-color: var(--line);
    animation: none;
  }
  .form-section:last-of-type { box-shadow: none; border-radius: 0; }
  .form-section h2 {
    font-family: var(--gothic);
    font-size: 17.5px;
    font-weight: 800;
    letter-spacing: .02em;
    padding-bottom: 9px;
    border-bottom: 1.5px solid #211d18;   /* 新聞の小見出し=中罫 */
  }
  .form-section h2::before { display: none; }   /* 左の赤バー(左縁アクセント)を廃止 */

  /* ── 入力欄: 白地+細罫。フォーカスは丹頂(機能色) ── */
  .form-row input[type="text"], .form-row input[type="email"], .form-row input[type="tel"],
  .form-row input[type="number"], .form-row input[type="date"],
  .form-row select, .form-row textarea,
  .entry-row input[type="text"], .entry-row input[type="date"], .entry-row select {
    background: #fff;
    border-color: var(--line);
    border-radius: 3px;
  }
  .form-row input::placeholder, .form-row textarea::placeholder,
  .entry-row input::placeholder { color: #8e8a80; }

  /* いま入力している欄=墨のリング。丹頂は「必須・未入力・エラー」に温存する
     (現在地とエラーが同じ赤だと、書いている欄が間違えた欄に見える) */
  .form-row input:focus, .form-row select:focus, .form-row textarea:focus,
  .entry-row input:focus, .entry-row select:focus {
    border-color: #211d18 !important;
    box-shadow: 0 0 0 3px rgba(33, 29, 24, .14) !important;
  }
  input:user-invalid { border-color: var(--red); background: #fffafa; }

  /* ── 行(選手)・種目ブロック: 罫線で構造を作る ── */
  .entry-row { background: #fff; border-radius: 3px; animation: none; }
  .event-block { border-radius: 3px; }
  .event-block summary { border-radius: 3px; }

  /* 追加ボタン: 琥珀(意味=呼出間近)をやめ、白地+墨罫のゴシックに */
  .btn-add {
    background: #fff; color: var(--ink);
    border: 1.5px solid #211d18;
    border-radius: 3px; box-shadow: none;
  }
  .btn-add:hover { background: rgba(72, 58, 46, .07); }

  /* 参加区分セグメント: 生成り地をやめ、白磁のヘアライン枠+選択=墨の白抜き(首位セルと同じ文法) */
  .div-seg {
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 3px;
    padding: 3px;
  }
  .div-seg .seg span { border-radius: 2px; box-shadow: none; }
  .div-seg .seg span small { color: #8e8a80; }
  .div-seg .seg input:checked + span {
    background: #211d18; color: #fff;
    box-shadow: none;
  }
  .div-seg .seg input:checked + span small { color: #e8e4dc; }

  /* ── 注意書き: 左縁の色付きアクセント線(最頻の禁止則)を廃止し、上下ヘアラインの帯に ── */
  .notice {
    background: #fff;
    border: none;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    border-radius: 0;
    color: #52525b;
  }

  /* ── 合計: 琥珀の枠・グラデ地・赤グローを廃止。墨罫の勘定書きにする ── */
  .total-box {
    background: #fff;
    border: 1.5px solid #211d18;
    border-radius: 3px;
    box-shadow: none;
  }
  .total-box::before, .total-box::after { display: none !important; }
  .total-box .label { font-family: var(--gothic); font-weight: 700; color: #52525b; }
  .total-box .amount {
    font-family: var(--gothic);
    font-weight: 800;
    color: var(--ink);                 /* 金額は情報。丹頂(機能色)を装飾に使わない */
    font-variant-numeric: tabular-nums;
  }

  /* ── 種目ブロックの開閉チップ・行番号バッジ ──
     案2(白磁)の時点では「赤グラデ+影 → 墨のフラット」だった。
     案1(罫線の帳簿・2026-07-29承認)で塗りチップ自体をやめ、墨の文字だけにしたため
     背景を落とす。!important は下の基底CSSの赤グラデを消すために必要
     (ここを外すと基底の linear-gradient が復活する)。 */
  .event-block summary::before,
  .entry-row .row-head .num {
    background: none !important;
    box-shadow: none !important;
  }
  /* 料金・人数のピル: 琥珀/緑の常時色を白地+細罫の文字チップへ(色は状態にだけ使う) */
  .fee-tag, .count-badge {
    background: #fff !important;
    border: 1px solid var(--line) !important;
    color: #52525b !important;
    box-shadow: none !important;
    border-radius: 2px !important;
  }

  /* ── 送信ボタン: 丹頂は機能色として維持。グラデとグローだけ外す ── */
  .submit-btn {
    background: var(--red);
    box-shadow: none;
    border-radius: 3px;
  }
  .submit-btn:hover { background: var(--red-2, #9c0f1c); transform: none; }

  /* ── 確認・完了・エラーも同じ紙面に揃える(承認後に「見本と違う画面」を出さない) ── */
  .confirm-modal { border-radius: 3px; border-top-color: #211d18; }
  .confirm-modal h3, .success-card h3, .form-footer .org, .total b {
    font-family: var(--gothic);
    font-weight: 800;
  }
  .confirm-inline, .success-card { animation: none; }
  .success-card { background: #fff; border: 1.5px solid #211d18; border-radius: 3px; box-shadow: none; }
  .ticket { border-radius: 3px; }
  .message { border-radius: 3px; }

  /* チェックボックス・ラジオの既定青を白磁パレットへ */
  input[type="checkbox"], input[type="radio"] { accent-color: #211d18; }

  /* 動きの規範(業務UI): transition:all を捨て、色と枠だけを200ms以内で動かす */
  .btn-add, .div-seg .seg span, .submit-btn {
    transition: background-color .15s ease-out, border-color .15s ease-out, color .15s ease-out;
  }

  /* ══ 道しるべ(見本案2): いま何を書いていて、あと何が要るかを常に示す ══ */
  #ttRail {
    position: sticky; top: 0; z-index: 50;
    background: #fbfaf7;
    border-bottom: 1.5px solid #211d18;
    padding: 0 8px;
    display: flex; align-items: stretch; gap: 2px;
    font-family: var(--gothic);
  }
  #ttRail .step {
    position: relative; flex: 1; text-align: center;
    padding: 10px 2px 12px;
    font-size: 12.5px; letter-spacing: .04em; color: var(--ink-2);
    cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent;
    background: none; border: none; font-family: inherit;
  }
  #ttRail .step .st { font-size: 10.5px; display: block; margin-top: 2px; color: #8a7a64; }
  #ttRail .step.done .st { color: var(--green); }
  #ttRail .step.cur { color: var(--ink); font-weight: 700; }
  #ttRail .bar {
    position: absolute; left: 0; bottom: -1.5px; height: 3px;
    background: var(--red); transform: translateX(0);
    transition: transform .18s ease-out; pointer-events: none;
  }
  /* 残り必須の常設チップ */
  #ttRemain {
    position: fixed; right: 14px; bottom: 14px; z-index: 60;
    background: #fff; border: 1.5px solid var(--line); border-radius: 999px;
    padding: 9px 16px; font-family: var(--gothic); font-size: 13px; color: var(--ink);
    box-shadow: 0 10px 26px -14px rgba(48, 32, 16, .4);
  }
  #ttRemain.ok { border-color: var(--green); color: var(--green); background: var(--green-bg); }
  /* 入力補助(チーム名・選手名の候補)。サイト正典の白磁: 白地・墨の細罫・丹頂は使わない */
  .tt-suggest {
    position: absolute; z-index: 80; display: none; background: #fff;
    border: 1px solid var(--ink); box-shadow: 0 12px 28px -16px rgba(48, 32, 16, .45);
    font-family: var(--gothic);
  }
  /* 候補は「名前」を1行目、補足(ふりがな・所属)を2行目に積む。補足は1かたまりずつ折り返し、語の途中では切らない */
  .tt-suggest__item {
    display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%;
    min-height: 44px; padding: 8px 12px; text-align: left; font: inherit; font-size: 14px; color: var(--ink);
    background: none; border: none; border-bottom: 1px solid var(--line); cursor: pointer;
  }
  .tt-suggest__item:last-child { border-bottom: none; }
  .tt-suggest__item > span { font-weight: 700; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .tt-suggest__item small { color: var(--ink-2); font-size: 12px; line-height: 1.5; display: flex; flex-wrap: wrap; gap: 0 10px; max-width: 100%; }
  .tt-suggest__item small span { white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .tt-suggest__item:hover, .tt-suggest__item.is-on { background: #f4f1ea; }
  .tt-player-link { grid-column: 1 / -1; min-width: 0; padding: 8px 0; color: #57534e; font-size: 13px; }
  .tt-player-link__tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .tt-player-link__tools input { width: 128px; min-width: 0; min-height: 44px; }
  .tt-player-link button { min-height: 44px; padding: 8px 12px; border: 1px solid #d6d0c7; border-radius: 4px; background: #fbfaf7; color: #211d18; font: inherit; cursor: pointer; }
  .tt-player-link__status { margin-top: 5px; overflow-wrap: anywhere; }
  .pair-opt { font-weight: 500; font-size: 12px; color: var(--st-mute, #5c6068); margin-left: 6px; }
  .pair-wish { font-size: 13px; line-height: 1.6; color: var(--st-warn, #8a6510); background: var(--st-warn-bg, #f6eedb); padding: 8px 10px; margin: 6px 0; }
  .pair-wish[hidden] { display: none; }
  .first-time.zendo { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
  .zendo-lb { font-size: 13px; font-weight: 700; flex: 1 0 100%; }
  .tt-dupwarn { grid-column: 1 / -1; font-size: 14px; line-height: 1.6; color: #7a4300; background: #fff4e0; border: 1px solid #e8c48a; border-radius: 4px; padding: 10px 12px; margin: 4px 0; min-width: 0; overflow-wrap: anywhere; }
  .tt-dupwarn strong { display: block; margin-bottom: 3px; }
  .tt-dupwarn[data-duplicate-review] { color: #8c1118; background: #fbeaea; border: 2px solid var(--red); }
  .tt-dupwarn a, .duplicate-action { display: inline-flex; align-items: center; min-height: 44px; color: #153a64; font-weight: 700; text-decoration: underline; text-underline-offset: 3px; }
  .tt-dupwarn[hidden], body.duplicate-review .tt-dupwarn:not([data-duplicate-review]) { display: none; }
  .tt-dup-target { outline: 2px solid var(--red); outline-offset: 2px; }
  .tt-dup-summary.message { text-align: left; white-space: normal; font-size: 14px; font-weight: 500; line-height: 1.65; border: 2px solid var(--red); padding: 14px; overflow-wrap: anywhere; }
  .tt-dup-summary h4 { margin: 0 0 6px; font-size: 17px; }
  .tt-dup-summary ul { margin: 10px 0; padding-inline-start: 1.35em; }
  .tt-dup-summary li + li, .tt-dup-summary p + p { margin-top: 8px; }
  .tt-dup-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; margin-top: 10px; }
  .tt-dup-actions button { min-height: 44px; padding: 8px 12px; border: 1px solid currentColor; border-radius: 4px; color: var(--ink); font: inherit; font-weight: 700; cursor: pointer; }
  .tt-dup-ack { display: flex; align-items: center; gap: 10px; min-height: 44px; margin-top: 14px; font-weight: 700; line-height: 1.55; }
  .tt-dup-ack input { flex: none; width: 20px; height: 20px; accent-color: var(--st-navy); }
  .confirm-modal:has(.tt-dup-summary) .btn-confirm:disabled { cursor: not-allowed; }
  @media (prefers-reduced-motion: reduce) {
    #ttRail .bar { transition-duration: .01ms; }
  }

  /* ══════════════════════════════════════════════════════════
     承認デザイン「罫線の帳簿」(2026-07-29 オーナー承認・見本案1)
     囲みを捨てて罫線だけで区切る。参照は大会本部の申込用紙。
     きっかけは「種目カード → 選手ブロック → 入力欄」の入れ子3重で、
     囲みが多く視線の起点が定まらなかったこと。入れ子を0にする。
     ここも既存定義への後勝ち上書きなので、上のCSSは消さずにここだけ直す。
     ══════════════════════════════════════════════════════════ */

  /* ── 種目 = 太罫の上に立つ見出し。カードの箱を捨てる ── */
  .event-block {
    border: none; border-top: 2px solid var(--ink);
    border-radius: 0; background: transparent; box-shadow: none;
    padding: 14px 0 0; margin: 0 0 26px;
  }
  .event-block[open] { border-color: var(--ink); box-shadow: none; }
  .event-block summary { padding-bottom: 12px; gap: 10px; }
  /* 開閉の印は塗り箱をやめ、墨の文字だけにする(帳簿の行頭に置く記号)。
     位置を固定して種目名の頭を揃える。 */
  .event-block summary::before {
    content: "＋"; display: inline-block;
    width: 22px; flex: 0 0 22px; height: auto; margin-right: 0;
    background: none; color: var(--ink); box-shadow: none; border-radius: 0;
    font-size: 14px; font-weight: 800; text-align: left; line-height: inherit;
  }
  .event-block[open] summary::before { content: "－"; }
  .event-block .members { margin-top: 0; }
  .event-block .add-buttons { padding-left: 22px; margin-top: 14px; }
  .cap-closed { background: transparent; border-top: 1px solid var(--line); padding: 14px 0 4px 22px; }

  /* 件数バッジ: 丸ピルをやめる(色・枠は白磁ブロックの白地+細罫をそのまま使う) */
  .count-badge { padding: 3px 10px; }
  /* 0件のときは hidden 属性で消す。.count-badge の display 指定が [hidden] の既定より
     詳細度で勝ってしまうため、空の枠だけが残っていた(実機で発見)。ここで明示的に消す。 */
  .count-badge[hidden] { display: none; }

  /* ── 選手 = 帳簿の1行。囲みを捨て、上に細罫を1本だけ引く ── */
  .entry-row {
    background: transparent; border: none; border-top: 1px solid var(--line);
    border-radius: 0; box-shadow: none;
    padding: 12px 0 14px 22px; margin: 0;
  }
  .entry-row:hover { border-top-color: var(--line); box-shadow: none; }
  .entry-row .row-head { margin-bottom: 6px; }
  /* 行番号は墨の細字。赤丸バッジをやめる(丹頂は機能色に限る) */
  .entry-row .row-head .num {
    background: none; color: var(--ink-2); width: auto; height: auto;
    font-size: 12px; font-weight: 800; letter-spacing: .1em;
  }

  /* ── 入力欄は枠を持たず下線だけ(3つ目の囲みが消える) ── */
  .entry-row input[type="text"], .entry-row input[type="date"], .entry-row select {
    border: none; border-bottom: 1px solid var(--line); border-radius: 0;
    background: transparent; padding: 9px 2px;
  }
  .entry-row input[type="text"]:focus,
  .entry-row input[type="date"]:focus,
  .entry-row select:focus {
    outline: none; border-bottom: 1.5px solid var(--ink);
    box-shadow: none; background: transparent;
  }
  .entry-row input:user-invalid { border-bottom-color: var(--red); background: transparent; }

  /* PCでは1人ぶんを横1行に詰めて名簿のように読めるようにし、狭い画面では縦に積む。
     項目数は大会設定で変わる(ふりがな・学年・性別・自由項目)ので、
     列数を固定せず auto-fit で入るだけ並べる。 */
  .entry-grid { grid-template-columns: repeat(auto-fit, minmax(168px, 1fr)); gap: 2px 18px; }
  /* 出場経験(初めて/出場したことがある)は1行ぶん使い、押しやすい高さを取る */
  .entry-row .first-time { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 4px 20px; padding: 4px 0; font-size: 14px; }
  .entry-row .first-time label { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; cursor: pointer; }
  .entry-row .first-time input { width: 18px; height: 18px; margin: 0; }

  /* ダブルスは選手ごとに区切る。囲みは作らず、小さな見出しと細罫だけで分ける */
  .entry-row .pair-side + .pair-side { border-top: 1px dashed var(--line); margin-top: 10px; padding-top: 8px; }
  .entry-row .pair-no {
    font-size: 11.5px; font-weight: 800; color: var(--ink-2);
    letter-spacing: .1em; margin-bottom: 2px;
  }

  /* 団体戦のメンバー枠も囲みを捨てる(番号 + 罫線で足りる) */
  .member-block {
    background: transparent; border: none; border-top: 1px solid var(--line);
    border-radius: 0; padding: 8px 0 8px 26px; margin-bottom: 0;
  }
  .member-block .member-no {
    background: none; color: var(--ink-2); width: auto; height: auto;
    left: 2px; top: 14px; font-size: 12px; font-weight: 800;
  }

  /* 追加ボタンは墨の細枠(白磁の作法に合わせる) */
  .btn-add-bulk { background: #fff; border-color: var(--line); color: var(--ink-2); font-weight: 600; }
  .btn-add-bulk:hover { background: rgba(33,29,24,.06); }

  @media (max-width: 560px) {
    .entry-grid { grid-template-columns: 1fr; }
    .entry-row { padding-left: 18px; }
    .event-block .add-buttons { padding-left: 18px; }
  }

  /* ══════════════════════════════════════════════════════════
     協会サイト調(2026-11-15 オーナー承認)。値は public/shared/site-tokens.css の
     --st-* だけを使う(lib/site-tone.js が :root へ写す)。上の白磁・帳簿の構造は残し、
     色・書体・罫・主ボタンをサイトに揃える後勝ちの上書き。
     赤は「エラー・必須の未入力・受付終了」だけに使い、主な操作は紺にする(サイトの規則)。
     ══════════════════════════════════════════════════════════ */
  ${siteTone.rootCss(assetOrigin)}
  :root {
    --paper: var(--st-paper); --card: var(--st-white); --card-2: var(--st-white);
    --ink: var(--st-ink); --ink-2: var(--st-mute);
    --line: var(--st-line); --line-2: var(--st-line2);
    --red: var(--st-red); --red-2: #951a22;
    --amber: var(--st-warn); --amber-bg: var(--st-warn-bg);
    --green: var(--st-ok); --green-bg: var(--st-ok-bg);
    --gothic: var(--st-jp); --mincho: var(--st-jp);
  }
  body { background: var(--st-paper); color: var(--st-ink); font-family: var(--st-jp); font-weight: 500; }
  :focus-visible { outline: 3px solid var(--st-blue); outline-offset: 2px; }

  /* 頭: 協会名(紺)+大会名。サイトのヘッダと同じ組み */
  .form-header { background: var(--st-white); color: var(--st-ink); border-bottom: var(--st-rule); }
  .form-header-art { display: none; }
  .st-brand { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; color: var(--st-navy);
    font-weight: 700; font-size: 15px; letter-spacing: .02em; line-height: 1.3; }
  .st-brand img { width: 34px; height: 34px; display: block; flex: 0 0 34px; }
  .st-brand small { display: block; font-family: var(--st-num); font-size: 10.5px; font-weight: 700;
    letter-spacing: .02em; color: var(--st-mute); }
  .form-header h1 { color: var(--st-ink); }
  .form-header .seal { background: var(--st-sky); color: var(--st-navy); letter-spacing: .12em; }
  .form-header .meta { color: var(--st-mute); }

  /* 見出しと区切りはサイトの2px太罫 */
  .form-section h2 { border-bottom: var(--st-rule); }
  .event-block { border-top: var(--st-rule); }
  /* 種目の性別の色分け(男子=青・女子=赤・混合=緑・その他=無色)。淡い地+太い上端帯+濃い文字。判定は shared/event-gender.js */
  .event-block[data-gx] summary { padding: 10px 10px 10px; }
  .event-block[data-gx="male"] { border-top: 3px solid var(--st-gx-male-ink); }
  .event-block[data-gx="male"] summary { background: var(--st-gx-male-tint); color: var(--st-gx-male-ink); }
  .event-block[data-gx="female"] { border-top: 3px solid var(--st-gx-female-ink); }
  .event-block[data-gx="female"] summary { background: var(--st-gx-female-tint); color: var(--st-gx-female-ink); }
  .event-block[data-gx="mixed"] { border-top: 3px solid var(--st-gx-mixed-ink); }
  .event-block[data-gx="mixed"] summary { background: var(--st-gx-mixed-tint); color: var(--st-gx-mixed-ink); }
  .form-row input:focus, .form-row select:focus, .form-row textarea:focus,
  .entry-row input:focus, .entry-row select:focus {
    border-color: var(--st-navy) !important; box-shadow: 0 0 0 3px rgba(30,95,168,.18) !important;
  }
  .entry-row input[type="text"]:focus, .entry-row input[type="date"]:focus, .entry-row select:focus {
    border-bottom: 2px solid var(--st-navy); box-shadow: none !important;
  }
  input[type="checkbox"], input[type="radio"] { accent-color: var(--st-navy); }
  .div-seg .seg input:checked + span { background: var(--st-navy); color: var(--st-white); }

  /* 主な操作(申し込む)は紺。押せる高さはサイトと同じ46px以上 */
  .submit-btn { background: var(--st-navy); color: var(--st-white); border-radius: var(--st-radius); min-height: var(--st-tap); }
  .submit-btn:hover { background: var(--st-navy-d); }
  .btn-add { border: 1.5px solid var(--st-navy); color: var(--st-navy); border-radius: var(--st-radius); }
  .btn-add:hover { background: var(--st-sky); }
  .st-link { color: var(--st-blue); font-weight: 700; }

  /* 合計・金額は英数字書体で桁を揃える */
  .total-box { border: var(--st-rule); border-radius: var(--st-radius); }
  .total-box .amount, .fee-tag, .count-badge { font-family: var(--st-num); font-variant-numeric: tabular-nums; }
  .notice { border-top: var(--st-hair); border-bottom: var(--st-hair); color: var(--st-mute); }

  /* 道しるべ: 現在地は紺の下線 */
  #ttRail { background: var(--st-paper); border-bottom: var(--st-hair); }
  #ttRail .bar { background: var(--st-navy); }
  #ttRail .step .st { color: var(--st-mute); }
  .confirm-modal { border-top-color: var(--st-ink); }
  .success-card { border: var(--st-rule); }

  /* ══ 協会サイト(v8)の部品の形に合わせる(2026-11-19 オーナー承認の見本)。
     サイトの大会ページと同じ: 水色の帯の見出し・英字の大見出し+紺の太罫・角丸の白パネル・丸いボタン。
     色と書体は上の --st-* のまま、形だけを後勝ちで揃える。 ══ */
  body { background: var(--st-paper); color: var(--st-ink); }
  .form-header { background: var(--st-sky) !important; border: 0 !important; border-radius: 0 !important;
    margin: 0 -16px 0 !important; padding: 22px 20px 26px !important; box-shadow: none !important; }
  .form-header h1 { color: var(--st-navy) !important; font-weight: 900 !important;
    font-size: clamp(24px, 4.6vw, 36px) !important; line-height: 1.3 !important; margin: 14px 0 6px !important; }
  .form-header h1 .seal { display: inline-flex; align-items: center; background: var(--st-white) !important;
    color: var(--st-navy) !important; border: 1px solid rgba(20,41,74,.25) !important; border-radius: 4px !important;
    font-size: 12px !important; font-weight: 800 !important; padding: 3px 9px !important; vertical-align: middle; margin-right: 10px; }
  .form-header .meta { color: var(--st-ink) !important; font-weight: 700; }
  .st-link { display: inline-flex !important; align-items: center; justify-content: center; min-height: var(--st-tap);
    padding: 0 22px; margin: 18px 0 6px; border-radius: 999px; background: var(--st-white); border: 1.5px solid var(--st-navy);
    color: var(--st-navy) !important; font-weight: 800; text-decoration: none !important; font-size: 14px; }
  .st-note { color: var(--st-mute); }
  .form-section { background: var(--st-white) !important; border: 1px solid var(--st-line) !important; border-radius: 12px !important;
    box-shadow: 0 14px 28px -22px rgba(20,41,74,.45) !important; padding: 22px 20px 24px !important; margin: 22px 0 !important; }
  .form-section h2 { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; border: 0 !important;
    border-bottom: 3px solid var(--st-navy) !important; padding: 0 0 12px !important; margin: 0 0 16px !important;
    color: var(--st-ink) !important; font-size: 15px !important; font-weight: 800 !important; }
  .form-section h2 .en { font: 800 32px/1 var(--st-num); color: var(--st-navy); letter-spacing: .01em; }
  .required { background: var(--st-navy) !important; color: #fff !important; border-radius: 3px !important;
    font-size: 10.5px !important; padding: 2px 6px !important; }
  input[type=text], input[type=tel], input[type=email], input[type=number], input[type=date], textarea, select {
    border-radius: 8px !important; border: 1px solid rgba(27,29,34,.22) !important; background: #fff !important; }
  input:focus, textarea:focus, select:focus { outline: 2px solid var(--st-blue) !important; outline-offset: 1px; border-color: var(--st-blue) !important; }
  .total-box { border: 0 !important; border-radius: 0 !important; background: var(--st-sky) !important; padding: 16px 18px !important; }
  .total-box .amount { font-family: var(--st-num) !important; color: var(--st-navy) !important; font-weight: 800 !important; }
  .notice { background: var(--st-wash) !important; border: 0 !important; border-radius: 10px !important; }
  .submit-btn { border-radius: 999px !important; background: var(--st-navy) !important; min-height: 56px; font-size: 16px !important;
    letter-spacing: .08em; box-shadow: 0 12px 24px -16px rgba(20,41,74,.8) !important; }
  .submit-btn:hover { background: var(--st-navy-d) !important; }
  #eventsContainer .btn-add, .add-buttons button { border-radius: 999px !important; }
  #eventsContainer .btn-del { border-radius: 6px !important; }
  #ttRail { background: var(--st-white) !important; border-radius: 12px; border: 1px solid var(--st-line) !important; overflow: hidden; }
  .fee-tag, .cap-tag { border-radius: 4px !important; }
  /* Excelで一括入力 */
  .xl-import { padding: 18px 20px !important; }
  .xl-import .xl-lead { font-size: 14px; line-height: 1.8; margin: 0 0 12px; color: var(--st-ink); }
  .xl-import .xl-acts { display: flex; flex-wrap: wrap; gap: 10px; }
  .xl-import .xl-btn { display: inline-flex; align-items: center; justify-content: center; min-height: var(--st-tap, 46px);
    padding: 0 20px; border-radius: 999px; border: 1.5px solid var(--st-navy); background: var(--st-white); color: var(--st-navy);
    font: 700 14px/1 var(--st-jp); text-decoration: none; cursor: pointer; }
  .xl-import .xl-btn.primary { background: var(--st-navy); color: #fff; }
  .xl-import .xl-btn:focus-visible { outline: 3px solid var(--st-blue); outline-offset: 2px; }
  .xl-import input[type=file] { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .xl-import .xl-result { margin-top: 12px; font-size: 14px; line-height: 1.8; white-space: pre-line; }
  .xl-import .xl-result.ok { background: var(--st-sky); border-radius: 8px; padding: 10px 14px; color: var(--st-navy); }
  .xl-import .xl-result.ng { background: #fdf0f0; border-radius: 8px; padding: 10px 14px; color: #8a1c1c; }
  .xl-import .xl-note { font-size: 12.5px; color: var(--st-mute); margin: 10px 0 0; line-height: 1.7; }
  /* 最初の画面(1段目の一番上)の、テンプレートのダウンロード。入力しなくても押せる */
  .xl-top .xl-top-btn { width: 100%; min-height: 58px; font-size: 17px; line-height: 1.5; text-align: center; padding: 8px 14px; white-space: normal; }
  .xl-top .xl-top-lead { margin: 10px 0 0; }

  /* ══ 3段の申込(2026-11-24 オーナー承認の見本): 連絡先 → 種目と選手 → 確認して送信 ══
     年配の方・スマホでも読めるよう、文字は17px以上、入力欄・ボタンは高さ56px以上。 */
  body.wz { padding-bottom: 150px; font-size: 17px; }
  body.wz [data-wz]:not(.wz-on) { display: none; }
  body.wz-done { padding-bottom: 0; }
  body.wz-done #ttSteps, body.wz-done #ttBar { display: none !important; }
  body.wz .st-brand { gap: 16px; margin: 0 0 16px; }
  body.wz .st-brand img { width: 64px; height: 64px; flex: 0 0 64px; border: 1px solid var(--st-line); background: #fff; }
  body.wz .st-brand span { font-size: 26px; font-weight: 800; letter-spacing: .05em; line-height: 1.3; }
  body.wz .st-brand small { font-size: 11.5px; letter-spacing: .16em; }
  body.wz .form-header h1 { font-size: 28px; }
  body.wz .form-header .meta { font-size: 16px; }
  body.wz .form-row label { font-size: 16.5px; }
  body.wz .form-row input[type="text"], body.wz .form-row input[type="email"], body.wz .form-row input[type="tel"],
  body.wz .form-row input[type="number"], body.wz .form-row select { min-height: 56px; font-size: 18px; }
  body.wz .form-row textarea { font-size: 18px; min-height: 110px; }
  body.wz .btn-add, body.wz .btn-remove { min-height: 48px; font-size: 16px; }
  #ttSteps { list-style: none; display: grid; grid-template-columns: repeat(3, 1fr); margin: 18px auto 0; padding: 0;
    max-width: 760px; border: 2px solid var(--st-ink); background: #fff; }
  #ttSteps li { margin: 0; padding: 0; border-right: 1px solid var(--st-ink); }
  #ttSteps li:last-child { border-right: 0; }
  #ttSteps button { width: 100%; min-height: 64px; padding: 8px 4px; border: 0; background: none; cursor: pointer; font: 700 14.5px/1.35 var(--st-jp); color: var(--st-mute); }
  #ttSteps button b { display: block; font: 800 26px/1.1 var(--st-num); }
  #ttSteps li.cur button { background: var(--st-navy); color: #fff; }
  #ttSteps li.done button { background: var(--st-ok-bg); color: var(--st-ok); }
  #ttSteps button:focus-visible { outline: 3px solid var(--st-blue); outline-offset: -3px; }
  #ttBar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 70; background: rgba(253, 252, 249, .97); border-top: 2px solid var(--st-ink); padding: 10px 0 calc(12px + env(safe-area-inset-bottom)); }
  #ttBar .in { max-width: 760px; margin: 0 auto; padding: 0 16px; display: grid; grid-template-columns: auto 1fr; gap: 10px; align-items: center; }
  #ttBar .sum { grid-column: 1 / -1; display: flex; justify-content: space-between; align-items: baseline; font-weight: 800; font-size: 16px; }
  #ttBar .sum b { font: 800 26px/1 var(--st-num); color: var(--st-navy); }
  #ttBar button, #ttBar .submit-btn { min-height: 58px; border-radius: 29px; font: 800 18px/1.2 var(--st-jp); cursor: pointer; margin: 0; }
  #ttBar #ttBack { padding: 0 24px; border: 2px solid var(--st-navy); background: #fff; color: var(--st-navy); }
  #ttBar #ttNext { width: 100%; border: 2px solid var(--st-navy); background: var(--st-navy); color: #fff; }
  #ttBar #submitBtn { display: none; width: 100%; background: var(--st-navy); color: #fff; border: 2px solid var(--st-navy); box-shadow: none; transform: none; }
  body.wz-s3 #ttBar #ttNext, body.wz.duplicate-review #ttBar #ttNext { display: none; }
  body.wz-s3 #ttBar #submitBtn, body.wz.duplicate-review #ttBar #submitBtn { display: inline-flex; align-items: center; justify-content: center; }
  body.wz-s3 #ttBar .sum { display: none; }
  body.wz-s1 #ttBar #ttBack { display: none; }
  body.wz-s1 #ttBar .in { grid-template-columns: 1fr; }
  body.wz-s1 #ttBar .sum { display: none; }
  #ttStepMsg { max-width: 760px; margin: 0 auto 8px; padding: 0 16px; font-weight: 700; font-size: 15.5px; color: var(--st-red); }
  #ttStepMsg:empty { display: none; }
  #ttCheck .ck-head { display: flex; align-items: baseline; gap: 10px; margin: 18px 0 4px; padding-bottom: 8px; border-bottom: 2px solid var(--st-ink); }
  #ttCheck .ck-head b { font-size: 19px; }
  #ttCheck .ck-edit { margin-left: auto; min-height: 44px; padding: 0 16px; border: 1px solid var(--st-navy); border-radius: 22px; background: #fff; color: var(--st-navy); font: 800 15px/1 var(--st-jp); cursor: pointer; }
  #ttCheck dl { margin: 0; display: grid; grid-template-columns: 140px 1fr; }
  #ttCheck dt, #ttCheck dd { margin: 0; padding: 10px 4px; border-bottom: 1px solid var(--st-line); }
  #ttCheck dt { color: var(--st-mute); font-weight: 700; font-size: 15.5px; }
  #ttCheck dd { font-weight: 700; font-size: 18px; overflow-wrap: anywhere; }
  #ttCheck .ck-ev { display: flex; justify-content: space-between; gap: 10px; padding: 10px 4px; border-bottom: 1px solid var(--st-line); font-weight: 700; font-size: 18px; }
  #ttCheck .ck-ev small { display: block; color: var(--st-mute); font-weight: 500; font-size: 14.5px; }
  #ttCheck .ck-ev .amt { font: 800 18px/1.4 var(--st-num); white-space: nowrap; }
  #ttCheck .ck-warn { margin: 0 0 6px; padding: 12px 14px; background: var(--st-warn-bg); border: 1px solid #e6d6ad; color: #5f4707; font-size: 15.5px; }
  @media (max-width: 600px) {
    body.wz { padding-left: 16px; padding-right: 16px; }   /* 頭の帯の負の余白(-16px)と合わせ、横に6pxはみ出すのを防ぐ */
    body.wz .st-brand { gap: 12px; }
    body.wz .st-brand span { font-size: 22px; min-width: 0; }
    body.wz .st-brand small { font-size: 10px; letter-spacing: .05em; }
    body.wz .form-header h1 { font-size: 22.5px; }
    #ttSteps button { font-size: 12.5px; }
    #ttSteps button b { font-size: 24px; }
    #ttCheck dl { grid-template-columns: 1fr; }
    #ttCheck dt { border-bottom: 0; padding-bottom: 0; }
  }



  /* ══ 1画面の申込(2026-12-02 オーナー承認の見本): 左=Excelと連絡先 / 右=種目と選手 / 下=合計と送信を固定 ══
     直接入力の欄は青い枠+淡い青地にして、読み取り専用・選択肢と見分けがつくようにする。 */
  /* 合計の補足(種目別の参加料)。バーでは合計の横(スマホは上の1行)、TOTAL欄では金額の下 */
  .total-box .amount-sub { font-size: 13px; line-height: 1.6; color: var(--st-mute); margin-top: 6px; font-weight: 600; }
  .total-box .amount-sub:empty { display: none; }
  body.one #ttBar .in { flex-wrap: wrap; }
  body.one #ttBar .sum-sub { order: -1; flex: 1 0 100%; font-size: 12px; line-height: 1.5; color: var(--st-mute); font-weight: 600; }
  body.one #ttBar .sum-sub:empty { display: none; }
  @media (min-width: 960px) { body.one #ttBar .sum-sub { order: 0; flex: 1 1 0; min-width: 0; } }
  .required.opt { background: var(--st-wash) !important; color: var(--st-mute) !important; }
  body.one.wz-done { padding-bottom: 0; }
  body.one { padding: 0 16px 110px; font-size: 16px; }   /* 左右16pxは見出し帯の -16px と対(はみ出し防止) */
  body.one #xlTop { display: none; }
  body.one .one-cols { display: block; }
  @media (min-width: 960px) {
    body.one .one-cols { display: grid; grid-template-columns: 400px minmax(0, 1fr); gap: 0 24px; align-items: start; }
    body.one .one-a { position: sticky; top: 12px; }
    body.one { max-width: 1320px; margin-left: auto; margin-right: auto; padding-left: 32px; padding-right: 32px; }
    body.one .form-header { margin-left: -32px !important; margin-right: -32px !important; padding-left: 32px !important; padding-right: 32px !important; }
    body.one .one-a .form-row { grid-template-columns: 1fr !important; }
  }
  /* Excelは控えめに: 「申込済みの方」ボタンの横の小さなエリア。375pxでは下に折り返す */
  body.one .one-top { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 16px; margin: 18px 0 6px; }
  body.one .one-top > p { margin: 0; }
  body.one .one-top .st-link { margin: 0; }
  body.one .xl-import { margin: 0 !important; padding: 8px 12px !important; background: var(--st-white) !important; border: 1px solid var(--st-line) !important; border-radius: 4px !important; box-shadow: none !important; flex: 1 1 280px; min-width: 0; }
  body.one .xl-import h2, body.one .xl-import .xl-lead { display: none; }
  body.one .one-top details { min-width:0; }
  body.one .one-top summary { cursor:pointer; padding:12px 0; color:var(--st-navy); font-weight:700; }
  @media(max-width:600px) {
    .form-header h1 { word-break:auto-phrase; overflow-wrap:anywhere; }
    .form-header h1 .seal { display:table !important; margin-bottom:6px; }
    .form-header .title-part { display:inline-block; max-width:100%; }
    body.one .form-row label { font-size:14px; }
    .form-header .meta span { display:block; }
  }
  body.one .xl-import .xl-note { font-size: 12px; color: var(--st-mute); margin: 6px 0 0; line-height: 1.6; }
  body.one .xl-import .xl-acts { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; }
  body.one .xl-import .xl-btn, body.one .xl-import .xl-btn.primary { min-height: 44px; padding: 0 12px; border-radius: 4px; font-size: 13.5px; background: #fff; color: var(--st-navy); border: 1px solid var(--st-navy); font-weight: 700; white-space: nowrap; }
  body.one .xl-import .xl-btn:hover { background: var(--st-sky); }
  body.one .fh { font-size: 12.5px; line-height: 1.55; color: var(--st-mute); margin: 4px 0 6px; font-weight: 500; }
  body.one input[type=text], body.one input[type=tel], body.one input[type=email], body.one input[type=number],
  body.one input[type=date], body.one textarea, body.one select {
    border: 1.5px solid #3d73b3 !important; background: #f6f9fd !important; border-radius: 4px !important; min-height: 48px; font-size: 16px; }
  body.one input:focus, body.one textarea:focus, body.one select:focus {
    background: #fff !important; border-color: var(--st-navy) !important; box-shadow: 0 0 0 3px rgba(30,95,168,.2); outline: none !important; }
  body.one .kind-tag { font-size: 11.5px; font-weight: 800; padding: 1px 8px; border-radius: 3px; background: #fff; color: var(--st-navy);
    border: 1px solid var(--st-navy); margin-left: 8px; white-space: nowrap; }
  body.one .btn-bulk-sheet { background: var(--st-navy) !important; color: #fff !important; border-color: var(--st-navy) !important; }
  body.one #ttBar { position: fixed; left: 0; right: 0; bottom: 0; z-index: 70; background: #fff; border-top: 2px solid var(--st-ink);
    padding: 10px 0 calc(10px + env(safe-area-inset-bottom)); }
  body.one #ttBar .in { max-width: 1320px; margin: 0 auto; padding: 0 16px; display: flex; align-items: center; gap: 14px; }
  body.one #ttBar .sum { display: flex; flex-direction: column; line-height: 1.2; min-width: 96px; font-weight: 700; }
  body.one #ttBar .sum span { font-size: 12px; color: var(--st-mute); }
  body.one #ttBar .sum b { font: 700 24px/1.1 var(--st-num); color: var(--st-navy); }
  body.one #ttBar #submitBtn { display: inline-flex; align-items: center; justify-content: center; flex: 1; width: auto; min-height: 54px; border-radius: 4px !important; font-size: 16px; letter-spacing: 0; margin: 0; box-shadow: none !important; }
  body.duplicate-review #ttBar #submitBtn { color: #8c1118; background: #fff; border-color: var(--red); }
  body.duplicate-confirm-open #ttBar { display: none; }
  @media (min-width: 960px) {
    body.one #ttBar .in { justify-content: flex-end; }
    body.one #ttBar .sum { margin-right: auto; flex-direction: row; align-items: baseline; gap: 12px; }
    body.one #ttBar #submitBtn { flex: 0 0 360px; }
  }
  .bulk-sheet::backdrop { background: rgba(14,30,55,.5); }
  .bulk-sheet { position: fixed; inset: auto 0 0; width: 100%; max-width: none; margin: 0; color: inherit;
    max-height: 92dvh; overflow: auto; scroll-padding-bottom: 132px; background: #fff;
    border: 0; border-top: 2px solid var(--st-ink); padding: 16px 16px 0; font-family: var(--st-jp); }
  @media (min-width: 760px) { .bulk-sheet { left: 50%; right: auto; bottom: auto; top: 50%; transform: translate(-50%, -50%); width: 760px; max-height: 88vh; border: 1px solid var(--st-line); border-top: 2px solid var(--st-ink); } }
  .bulk-sheet h3 { font-size: 19px; font-weight: 800; margin: 0 0 4px; }
  .bulk-sheet .bk-help { font-size: 13px; line-height: 1.6; color: var(--st-mute); margin: 0 0 6px; }
  .bulk-sheet .bk-row { display: grid; grid-template-columns: 28px 1fr; gap: 0 8px; margin-top: 10px; border: 0; padding: 0; min-width: 0; }
  .bulk-sheet fieldset.bk-row { display: block; border: 1px solid var(--st-line); padding: 8px 10px 10px; }
  .bulk-sheet fieldset.bk-row legend { font: 700 13px var(--st-num); color: var(--st-mute); padding: 0 4px; }
  .bulk-sheet .bk-n { font: 700 14px var(--st-num); color: var(--st-mute); padding-top: 14px; text-align: right; }
  .bulk-sheet .bk-fields, .bulk-sheet .bk-side { display: grid; gap: 8px; align-items: start; min-width: 0; }
  @media (min-width: 760px) { .bulk-sheet .bk-fields, .bulk-sheet .bk-side { grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); } }
  .bulk-sheet .bk-side b { grid-column: 1 / -1; font-size: 12.5px; }
  .bulk-sheet .bk-side + .bk-side { margin-top: 8px; }
  .bulk-sheet .bk-name { min-width: 0; }
  .bulk-sheet .tt-suggest { position: static; width: 100%; max-height: 160px; overflow: auto; margin-top: 3px; }
  .bulk-sheet .bk-in { width: 100%; min-height: 48px; padding: 8px 12px; font-size: 16px; border: 1.5px solid #3d73b3; background: #f6f9fd; border-radius: 4px; }
  .bulk-sheet .bk-in::placeholder { color: var(--st-mute); opacity: 1; }
  .bulk-sheet .bk-in:focus { background: #fff; border-color: var(--st-navy); box-shadow: 0 0 0 3px rgba(30,95,168,.2); outline: none; }
  .bulk-sheet .bk-in[aria-invalid="true"] { border-color: var(--st-red); }
  .bulk-sheet .bk-msg { grid-column: 1 / -1; color: var(--st-red); font-weight: 700; font-size: 14px; }
  .bulk-sheet .bk-msg:empty { display: none; }
  .bulk-sheet .bk-foot { position: sticky; bottom: 0; background: #fff; border-top: 1px solid var(--st-line); margin: 12px -16px 0; padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .bulk-sheet .bk-foot button { min-height: 48px; border-radius: 4px; border: 1.5px solid var(--st-navy); background: #fff; color: var(--st-navy); font: 800 15px/1 var(--st-jp); cursor: pointer; }
  .bulk-sheet .bk-foot .bk-ok { grid-column: 1 / 3; min-height: 54px; background: var(--st-navy); color: #fff; font-size: 16px; }
  .bulk-sheet .bk-foot .bk-cancel { border-color: var(--st-line); color: var(--st-mute); }
  .import-review label { display: block; padding: 10px 0; border-bottom: 1px solid var(--st-line); overflow-wrap: anywhere; }
  .import-review select { display: block; width: 100%; margin-top: 5px; }
  ${participantFeeStyles}
</style>
${turnstileSitekey ? '<script' + scriptAttr + ' src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : ''}
${entryControlsCss}
</head>
<body>
<div class="form-header">
  <div class="st-brand" style="flex-wrap:wrap"><img src="${assetOrigin}/shared/assets/ktta-logo-256.png" alt="" width="64" height="64"><span>釧路卓球協会<small>KUSHIRO TABLE TENNIS ASSOCIATION</small><small class="ktta-release">${releaseVersionLabel()}</small></span>${associationLink}</div>
  <h1><span class="seal">大会申込</span>${titleParts}</h1>
  <div class="meta">
    <span>開催日 ${tournDate || "日程未定"}</span>
    ${tournament.venue ? "<span>会場 " + escapeHtml(tournament.venue) + "</span>" : ""}
    ${deadline ? "<span>締切 " + escapeHtml(deadline) + "</span>" : ""}
  </div>
</div>
${closedNotice}
${closedReason ? "" : `<nav class="entry-jumps" aria-label="申込の入力箇所">
  <a href="#entryForm">1 申込者</a><a href="#entryEvents">2 出場選手</a><a href="#entryFees">3 参加費</a>
</nav>
<div class="form-section xl-import xl-top" id="xlTop">
  <a class="xl-btn primary xl-top-btn" id="xlTopDl" href="${assetOrigin}/api/public/tournaments/${encodeURIComponent(tournament.id)}/entry-template.xlsx" download>Excelの入力用テンプレートをダウンロード</a>
  <p class="xl-lead xl-top-lead">入力しなくても受け取れます。Excelに記入したら、2段目の「記入したExcelを読み込む」で取り込めます。</p>
</div>`}

<p><a href="/entry/status?tournament=${encodeURIComponent(tournament.id)}" target="_top" class="st-link" style="display:inline-flex;align-items:center;min-height:44px">申込済みの方：申込番号で追加・修正する</a></p>
<p class="st-note" style="font-size:14px;line-height:1.6;margin:0 0 12px">受付後、申込番号を控えメールでお知らせします。</p>
<p class="st-note" style="font-size:14px;line-height:1.6">送信中の入力は、再読込に備えてこのタブに一時保存します（24時間以内）。共有端末では終了後にタブを閉じてください。</p>

${closedReason ? "" : `<div class="form-section xl-import" id="xlImport">
  <h2><span class="en" aria-hidden="true">EXCEL</span>Excelで一括入力</h2>
  <p class="xl-lead">人数が多いときは、テンプレートに記入して読み込むと、下の入力欄に自動で入ります。読み込んだあと、内容を確かめてから送信してください。</p>
  <div class="xl-acts">
    <a class="xl-btn" href="${assetOrigin}/api/public/tournaments/${encodeURIComponent(tournament.id)}/entry-template.xlsx" download>テンプレートをダウンロード</a>
    <label class="xl-btn primary" for="xlFile">記入したExcelを読み込む</label>
    <input type="file" id="xlFile" accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onchange="ttImportExcel(this)">
  </div>
  <div class="xl-result" id="xlResult" role="status" aria-live="polite" hidden></div>
  <p class="xl-note">読み込んだだけでは申込になりません。すでに入力した欄は、読み込んだ内容で上書きされます。</p>
</div>`}

<form id="entryForm" onsubmit="return submitForm(event)">

<div class="form-section">
  <h2><span class="en" aria-hidden="true">CONTACT</span>申込者・連絡先</h2>
  <div class="form-row">
    ${stdTextField('team_name', '団体名', 'team_name', 'text', '例: ○○高校 / □□クラブ')}
    <div>
      <label for="contactName">申込者 (氏名) ${reqSpan}</label>
      <input type="text" id="contactName" name="contact_name" autocomplete="name" required>
    </div>
  </div>
  <div class="form-row">
    <div>
      <label for="contactTel">連絡先 (電話番号) ${reqSpan}</label>
      <input type="tel" id="contactTel" name="contact_tel" autocomplete="tel" required placeholder="例: 0154-XX-XXXX">
    </div>
    <div>
      <label for="contactEmail">メールアドレス <span class="required">必須・自動返信用</span></label>
      <input type="email" id="contactEmail" name="contact_email" autocomplete="email" required placeholder="example@example.com">
    </div>
  </div>
  ${(fst('supervisor') !== 'hidden' || fst('advisor') !== 'hidden' || fst('coach') !== 'hidden')
    ? '<div class="form-row">' + stdTextField('supervisor', fcLabel('supervisor', '引率顧問'), 'supervisor')
        + stdTextField('advisor', fcLabel('advisor', '顧問'), 'advisor')
        + stdTextField('coach', fcLabel('coach', 'コーチ'), 'coach') + '</div>'
    : ''}
  ${submissionCustomHtml ? '<div class="form-row full">' + submissionCustomHtml + '</div>' : ''}
</div>

<div class="form-section">
  <h2 id="entryEvents"><span class="en" aria-hidden="true">EVENTS</span>出場種目</h2>
  ${events.length > 3 ? '<p class="events-lead">出場する種目をタップして開き、選手を記入してください。出ない種目はそのままで構いません。</p>' : ''}
  ${closedReason ? "" : `<section class="entry-name-note" aria-labelledby="entry-name-note-title">
    <h3 id="entry-name-note-title">重要：選手の氏名とふりがなを確認</h3>
    <p>候補が出ない場合や、候補に本人がいない場合は、氏名とふりがなを手入力してください。</p>
    <p><strong>自動入力された漢字・ふりがなが違う場合も、必ず正しい表記に手入力で修正してください。</strong></p>
    <a href="https://www.kushirotta.jp/guide/entry#players" target="_blank" rel="noopener noreferrer" aria-label="大会参加ガイド（新しいタブで開く）">大会参加ガイドを見る</a>
  </section>`}
  <div id="eventsContainer"></div>
</div>

<div class="form-section">
  <h2><span class="en" aria-hidden="true">TOTAL</span>合計</h2>
  <div class="total-box" id="entryFees">
    <div class="label">参加料合計</div>
    <div class="amount">¥ <span id="totalAmount">0</span></div>
    <div class="amount-sub" id="totalBreak" aria-live="polite"></div>
  </div>
  ${paymentNote ? '<div class="notice">' + escapeHtml(paymentNote) + '</div>' : ''}
  ${notes ? '<div class="notice">' + escapeHtml(notes) + '</div>' : ''}
</div>

${optionsSection}

${fst('note') !== 'hidden' ? `<div class="form-section">
  <h2><span class="en" aria-hidden="true">NOTE</span>通信欄${fst('note') === 'required' ? ' ' + reqSpan : ''}</h2>
  <div class="form-row full">
    <textarea name="note" rows="3"${fst('note') === 'required' ? ' required' : ''} placeholder="連絡事項があればこちらに記入してください"></textarea>
  </div>
</div>` : ''}

<!-- ハニーポット: 人間には不可視。ボットが埋めるとサーバーで弾く (スパム対策) -->
<div aria-hidden="true" style="position:absolute;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden">
  <label>この欄は空のままにしてください<input type="text" name="hp_url" tabindex="-1" autocomplete="off"></label>
</div>
${_consentAge != null ? `<div class="form-section" style="padding:16px 18px;">
  <label style="display:flex;gap:10px;align-items:flex-start;font-size:14px;cursor:pointer;">
    <input type="checkbox" name="consent_check" style="margin-top:3px;">
    <span>${_consentAge}歳以上の選手が出場する場合、家族の同意書（別紙）を別途提出することを確認しました。</span>
  </label>
</div>` : ''}
${turnstileSitekey ? '<div class="cf-turnstile" data-sitekey="' + escapeHtml(turnstileSitekey) + '" style="margin:14px 0"></div>' : ''}
<button type="submit" class="submit-btn" id="submitBtn"${closedReason ? " disabled" : ""}>${closedReason ? "受付は終了しました" : "申込内容を送信"}</button>
<div id="messageBox"></div>

</form>

<div class="form-footer">
  <div class="org">釧路卓球協会 KUSHIRO TABLE TENNIS ASSOCIATION</div>
  <div>Powered by KTTA Platform</div>
</div>

<script${scriptAttr}>${EVENT_GENDER_SRC}</script>
<script${scriptAttr}>
${renderParticipantFees.toString()}
const TT_WIZARD = false;   // 3段の申込は2026-12-02に廃止(1画面の申込に置換。旧コードは残すが動かさない)
const TT_ONE = ${closedReason ? 'false' : 'true'};   // 1画面の申込。受付終了のフォームでは使わない
const TOURNAMENT_ID = ${escapeJs(tournament.id)};
const TOURNAMENT_NAME = ${escapeJs(tournament.name || "")};
const SUBMIT_URL = ${escapeJs(submitUrl)};  // 送信先。同一オリジン(自サーバー)
const EVENTS = ${eventsJson};
const FIELD_CFG = ${fieldCfgJson};
const ENTRY_OPTIONS = ${optionsJson};
${opts.analytics_relay ? connectEntryAnalytics.toString() : ""}
// オプションの数量を読み、上限を超えていれば入力欄ごと丸めてから小計を返す。
function optionsTotal() {
  let sum = 0;
  (ENTRY_OPTIONS || []).forEach(function (o) {
    const el = document.querySelector('[name="opt_' + o.key + '"]');
    if (!el) return;
    let n = parseInt(el.value) || 0;
    if (n < 0) n = 0;
    if (o.max && n > o.max) n = o.max;
    if (String(n) !== String(el.value || "") && el.value !== "") el.value = n ? String(n) : "";
    sum += (o.price || 0) * n;
  });
  return sum;
}
// 申込に含めるオプションの数量 {key: qty}(0は載せない)。
function gatherOptions() {
  const out = {};
  (ENTRY_OPTIONS || []).forEach(function (o) {
    const el = document.querySelector('[name="opt_' + o.key + '"]');
    if (!el) return;
    let n = parseInt(el.value) || 0;
    if (o.max && n > o.max) n = o.max;
    if (n > 0) out[o.key] = n;
  });
  return out;
}
const AGE_ASOF = ${escapeJs(AGE_ASOF)};   // 年齢基準日(大会年度の4/1)。空なら年齢判定は無効。

// その種目が学生対象か。学年を聞く意味があるのは小中高・ジュニアの種目だけで、
// 一般・シニア・ラージボールの年代別には学年が無い。
// category(種目設定)を第一に見て、未設定なら種目名から推定する。
function isStudentEvent(ev) {
  const c = String((ev && ev.category) || "");
  if (["elementary", "middle", "high", "junior", "youth", "student"].indexOf(c) >= 0) return true;
  if (["general", "senior", "large"].indexOf(c) >= 0) return false;
  return /小学|中学|高校|中高|高中|ジュニア|カデット|ホープス|カブ|バンビ|学生/.test(String((ev && ev.name) || ""));
}
// その種目に明示的な項目指定(event_overrides)があるか。あれば主催者の判断を優先する。
function hasEventOverride(evName, key) {
  const ov = FIELD_CFG.event_overrides && FIELD_CFG.event_overrides[evName];
  return !!(ov && ov[key]);
}
// 学年欄をどう出すか。
//  ・種目ごとの明示指定があればそれに従う(主催者の判断が最優先)
//  ・シニア/ラージボールの年代別 … 学年の概念が無いので出さない
//  ・学生の種目 … 大会レベルの設定どおり(学年別の部があるため必要)
//  ・一般の種目 … 任意で出す。「中3・高3は一般の部へ」「小6・管外の中学生も一般の部へ
//    出場できる」(バタフライ杯)のように、一般の部に学生が出場する場合に記入してもらう
function gradeStateFor(ev, evName) {
  const st = fstFor(evName, "grade");
  if (hasEventOverride(evName, "grade")) return st;
  if (st === "hidden") return "hidden";
  const c = String((ev && ev.category) || "");
  if (c === "senior" || c === "large") return "hidden";
  // 学年別の種目だけ必須。ふつうの種目では聞かない(db.js・lib/entry-template.js と同じ規則。2026-12-02 承認)
  return isStudentEvent(ev) ? "required" : "hidden";
}
// 所属: 団体戦ではない種目(個人戦・ダブルス・混合)で必須。大会設定で聞かない(hidden)・種目ごとの上書きは尊重。
function ptStateFor(evName) {
  if (hasEventOverride(evName, "player_team")) return fstFor(evName, "player_team");
  const st = fstFor(evName, "player_team");
  if (st !== "hidden" && EVENTS.find(ev => ev.name === evName)?.middle_school_team) return "optional";
  return st === "hidden" ? "hidden" : "required";
}
// 種目単位の項目状態を解決(event_overrides > 大会レベル fields > hidden)。"required|optional|hidden"。
function fstFor(evName, key) {
  const ov = FIELD_CFG.event_overrides && FIELD_CFG.event_overrides[evName];
  if (ov && ov[key]) return ov[key];
  return (FIELD_CFG.fields && FIELD_CFG.fields[key]) || "hidden";
}
// クライアント側の自由項目レンダラ(text/select/checkbox)。name はフォーム送信キー。
// 説明文は選手行(グリッド密集地帯)では title 属性で出す。入力制限(input/maxlen)・
// 表示条件(when → data-wk/data-wv)はサーバ側レンダラと同じ挙動にする。
function renderCustomClient(c, name) {
  if (!c || !c.key) return "";
  const req = !!c.required;
  const label = c.label || c.key;
  const helpAttr = c.help ? ' title="' + escapeHtml(String(c.help)) + '"' : "";
  const whenAttr = (c.when && c.when.key)
    ? ' data-wk="' + escapeHtml(String(c.when.key)) + '" data-wv="' + escapeHtml(c.when.equals != null ? String(c.when.equals) : "") + '"'
    : "";
  const textAttrs = (c.input === "number" ? ' inputmode="numeric" pattern="[0-9]*"'
    : c.input === "tel" ? ' inputmode="tel"' : "") +
    (c.maxlen ? ' maxlength="' + parseInt(c.maxlen) + '"' : "");
  if (c.type === "checkbox") {
    return '<label class="cust-check"' + whenAttr + helpAttr + ' style="grid-column:1/-1;display:flex;align-items:center;gap:6px;font-size:13px;">' +
      '<input type="checkbox" name="' + name + '" value="1"' + (req ? " required" : "") + '> ' +
      escapeHtml(label) + (req ? " (必須)" : "") + '</label>';
  }
  if (c.type === "select") {
    const opts = (c.options || []).map(function (o) {
      return '<option value="' + escapeHtml(String(o)) + '">' + escapeHtml(String(o)) + '</option>';
    }).join("");
    return '<select name="' + name + '"' + (req ? " required" : "") + whenAttr + helpAttr + '>' +
      '<option value="">' + escapeHtml(label) + (req ? " (必須)" : "") + '</option>' + opts + '</select>';
  }
  return '<input type="text" name="' + name + '" placeholder="' + escapeHtml(label) + (req ? " (必須)" : "") + '"' +
    (req ? " required" : "") + whenAttr + helpAttr + textAttrs + ' />';
}
// 記入されていない選手行の必須を外す。
// gatherFormData は氏名(団体はチーム名/メンバー)が空の行を送信対象から外すので、必須検証も
// 同じ規則に揃える。揃えないと「追加したが使わなかった予備行」や「申し込まない種目の初期行」の
// ふりがな等が HTML5 検証に引っかかり、送信ボタンを押しても何も起きない(閉じている種目の行だと
// ブラウザがフォーカスできずエラー表示すら出ない)という詰みが起きる(2026-07-27 修正)。
function ttRowIsUsed(row) {
  var hit = false;
  row.querySelectorAll('input[name$="_name"], input[name$="_n1"], input[name$="_n2"], input[name*="_m"]')
    .forEach(function (el) { if (String(el.value || "").trim()) hit = true; });
  return hit;
}
// そのメンバー欄に何か書かれているか(氏名でも、ふりがな等の付随項目でも)。
function ttMemberIsUsed(block) {
  return [...block.querySelectorAll("input, select, textarea")].some(function (el) {
    if (el.disabled || el.type === "hidden") return false;
    if (el.type === "checkbox" || el.type === "radio") return el.checked && !el.defaultChecked;
    return String(el.value || "").trim() !== "";
  });
}
// 氏名のない行を集計から外す前に、所属やふりがなを記入済みの欄がないか確認する。
function ttValidateEntryNames() {
  const missing = (block, name) => !name?.value.trim() && ttMemberIsUsed(block) ? name : null;
  for (const row of document.querySelectorAll("#eventsContainer .entry-row")) {
    let field = null;
    const members = [...row.querySelectorAll(".member-block[data-mi]")];
    const sides = [...row.querySelectorAll(".pair-side")];
    if (members.length) {
      field = members.map(block => missing(block, block.querySelector('input[name$="_m' + block.dataset.mi + '"]'))).find(Boolean);
      if (!field && !ttRowIsUsed(row)) field = missing(row, row.querySelector('input[name$="_name"]'));
    } else if (sides.length === 2) {
      const first = sides[0].querySelector('input[name$="_n1"]'), second = sides[1].querySelector('input[name$="_n2"]');
      field = (!first?.value.trim() && ttMemberIsUsed(sides[1]) ? first : missing(sides[0], first)) || missing(sides[1], second);
    } else {
      field = missing(row, row.querySelector('input[name$="_name"]'));
    }
    if (!field) continue;
    const input = field.type === "hidden" ? [...row.querySelectorAll("[data-join]")].find(el => el.dataset.join === field.name) : field;
    showMessage("氏名のない入力欄があります。出場する選手の氏名を入力するか、不要な行の入力を消してください。", "err");
    const details = row.closest("details");
    if (details) details.open = true;
    input?.focus({ preventScroll: true });
    input?.scrollIntoView({ block: "center" });
    return false;
  }
  return true;
}
function ttSyncRowRequired() {
  document.querySelectorAll(".entry-row").forEach(function (row) {
    if (!row.getAttribute("data-req-scanned")) {
      row.querySelectorAll("[required]").forEach(function (el) { el.setAttribute("data-req-orig", "1"); });
      row.setAttribute("data-req-scanned", "1");
    }
    var used = ttRowIsUsed(row);
    // 団体戦は「行」単位で必須を切り替えると、上限人数ぶん全員の入力を求めてしまう。
    // 最少人数までは必須、それ以降は「書き始めた人だけ」必須にする
    // (例: 4〜7人の大会で5人目の氏名だけ書いたら、その人のふりがなは必須になる)。
    var blocks = row.querySelectorAll(".member-block[data-mi]");
    if (blocks.length) {
      blocks.forEach(function (b) {
        var live = used && (b.querySelector('[data-req-orig="1"][name$="_m' + b.getAttribute("data-mi") + '"]')
          ? true : ttMemberIsUsed(b));
        b.querySelectorAll('[data-req-orig="1"]').forEach(function (el) {
          if (live) el.setAttribute("required", "");
          else el.removeAttribute("required");
        });
      });
      // メンバー欄の外(チーム名など)は従来どおり行単位
      row.querySelectorAll('[data-req-orig="1"]').forEach(function (el) {
        if (el.closest(".member-block[data-mi]")) return;
        if (used) el.setAttribute("required", "");
        else el.removeAttribute("required");
      });
      return;
    }
    // ダブルスは選手2が空欄でも申し込める(ペア希望)。選手2の欄は、何か書き始めたときだけ必須にする
    var sides = row.querySelectorAll(".pair-side");
    if (sides.length === 2) {
      var wish = used && !ttMemberIsUsed(sides[1]);
      row.querySelectorAll('[data-req-orig="1"]').forEach(function (el) {
        var inSide2 = sides[1].contains(el);
        var live = used && (!inSide2 || !wish);
        if (live) el.setAttribute("required", ""); else el.removeAttribute("required");
      });
      var note = sides[1].querySelector(".pair-wish");
      if (note) note.hidden = !wish;
      return;
    }
    row.querySelectorAll('[data-req-orig="1"]').forEach(function (el) {
      if (used) el.setAttribute("required", "");
      else el.removeAttribute("required");
    });
  });
}

// 表示条件(data-wk/data-wv)の一括評価。参照先の値は「同じ選手行の回答」→「申込単位の回答」の順で
// 解決する(サーバ側 _customVisible と同じ規則)。非表示中は disabled にして送信・必須検証から外す。
function ttWhenSync() {
  const nodes = document.querySelectorAll('[data-wk]');
  nodes.forEach(function (el) {
    const key = el.getAttribute('data-wk');
    const want = el.getAttribute('data-wv') || "";
    // 参照先: 同じ選手行(.entry-row)に「〜_cust_key」があればそれ、
    // 無ければフォーム全体の「cust_key」(申込単位)。
    const row = el.closest('.entry-row');
    let src = row ? row.querySelector('[name$="_cust_' + key + '"]') : null;
    if (!src) src = document.querySelector('[name="cust_' + key + '"]');
    let v = "";
    if (src) v = (src.type === "checkbox") ? (src.checked ? "1" : "") : (src.value || "");
    const met = want ? (v === want) : !!v;
    el.style.display = met ? "" : "none";
    el.querySelectorAll('input,select,textarea').forEach(function (inp) { inp.disabled = !met; });
    if (el.tagName === "INPUT" || el.tagName === "SELECT") el.disabled = !met;
  });
}
// 選手1スロット分の可変項目(ふりがな/学年/性別/選手スコープ自由項目)のHTML。
// prefix は input 名の接頭辞(行スコープで一意)。所属(player_team)は addEntry 側で扱う。
// 生年月日(YYYY-MM-DD)から基準日時点の満年齢を返す(サーバ ageAtDate と同一ロジック)。
function ttAgeAt(birth, asOf) {
  // ここはテンプレートリテラル内に埋め込まれるクライアントJS。数字クラスは \\d と二重に
  // 書かないと、テンプレート評価時にバックスラッシュが食われて「リテラルの文字 d」に化け、
  // 生年月日が永遠にマッチせず「満N歳」ヒントが一切出なくなる(2026-07-27 修正)。
  const bm = String(birth || "").match(/^(\\d{4})-(\\d{2})-(\\d{2})/);
  const am = String(asOf || "").match(/^(\\d{4})-(\\d{2})-(\\d{2})/);
  if (!bm || !am) return null;
  let age = (+am[1]) - (+bm[1]);
  if ((+am[2]) < (+bm[2]) || ((+am[2]) === (+bm[2]) && (+am[3]) < (+bm[3]))) age--;
  return (age >= 0 && age < 150) ? age : null;
}
// 項目の表示名(主催者が field_meta.label で変更できる。未指定なら標準の日本語名)。
// 集計スプレッドシートの列名も同じ定義から作られるため、フォームの見出しと列名が必ず一致する。
function flabel(key, def) {
  const m = FIELD_CFG.field_meta && FIELD_CFG.field_meta[key];
  const l = m && typeof m.label === "string" ? m.label.trim() : "";
  return l || def;
}
// 支部(北海道の支部。道外は1つにまとめる)と学年の選択肢。
const TT_BRANCHES = ["釧路", "釧根", "根室", "十勝", "北見", "網走", "斜里", "紋別", "札幌", "函館", "旭川", "千歳", "苫小牧",
  "江別", "室蘭", "名寄", "後志", "滝川", "岩見沢", "留萌", "日高", "稚内", "小樽", "深川", "富良野"];
const TT_GRADES = ["小1", "小2", "小3", "小4", "小5", "小6", "中1", "中2", "中3", "高1", "高2", "高3", "一般"];
// 氏名・ふりがなを姓と名に分けて聞くか(項目設定「氏名を姓・名に分ける」)。
function ttNameSplit(evName) { return fstFor(evName, "name_split") !== "hidden"; }
// 姓・名の2欄 + 送信用の隠し欄(従来の name をそのまま使う)。入力のたびに「姓 名」へまとめる。
function ttSplitInputs(target, n1, n2, l1, l2, label, required) {
  const rq = required ? " required" : "";
  const sfx = required ? " (必須)" : "";
  return '<input type="hidden" name="' + target + '" />' +
    '<input type="text" name="' + n1 + '" data-join="' + target + '" placeholder="' + label + '（' + l1 + '）' + sfx + '" aria-label="' + label + '（' + l1 + '）"' + rq + ' oninput="ttJoin(this)" />' +
    '<input type="text" name="' + n2 + '" data-join="' + target + '" placeholder="' + label + '（' + l2 + '）' + sfx + '" aria-label="' + label + '（' + l2 + '）"' + rq + ' oninput="ttJoin(this)" />';
}
function ttJoin(inp) {
  const target = inp.getAttribute("data-join");
  const scope = inp.closest(".entry-row") || document;
  const parts = Array.from(scope.querySelectorAll('[data-join="' + target + '"]'))
    .map(function (el) { return String(el.value || "").trim(); }).filter(Boolean);
  const hid = scope.querySelector('input[name="' + target + '"]');
  if (hid) hid.value = parts.join(" ");
  ttFormSync();
  recalcTotal();
}
function playerFieldsHtml(prefix, ev, opts) {
  const evName = ev.name;
  const forTeam = !!(opts && opts.team);   // 団体メンバーには支部・出場経験・姓名の分割を出さない
  let h = "";
  const furi = fstFor(evName, "furigana");
  if (furi !== "hidden") {
    const lb = escapeHtml(flabel("furigana", "ふりがな"));
    const rq = furi === "required";
    if (!forTeam && ttNameSplit(evName)) {
      // 姓・名に分けて聞く。送信・照合は従来どおり「せい めい」を1つにした _furi を使う。
      h += ttSplitInputs(prefix + "_furi", prefix + "_fsei", prefix + "_fmei", "せい", "めい", lb, rq);
    } else {
      h += '<input type="text" name="' + prefix + '_furi" placeholder="' + lb + (rq ? " (必須)" : "") +
        '" aria-label="' + lb + '"' + (rq ? " required" : "") + ' oninput="recalcTotal()" />';
    }
  }
  // 年齢自動判定が有効な種目は生年月日を入力(基準日=年度4/1 時点の満年齢で資格判定)。
  if (ev.age_check && ev.age_check.mode === "birthdate" && AGE_ASOF) {
    h += '<input type="date" name="' + prefix + '_bdate" aria-label="生年月日 (必須)" required ' +
      'title="生年月日(' + AGE_ASOF + ' 時点の満年齢で出場資格を判定します)" ' +
      'oninput="ttUpdateAge(this)" style="color:#555;" />' +
      '<span class="age-hint" style="font-size:12px;color:var(--ink-2);align-self:center;"></span>';
  } else if (ev.age_check && ev.age_check.mode === "age") {
    // 紙の申込用紙が「年齢」欄で運用されている大会は、生年月日ではなく年齢を直接書いてもらう。
    // 用紙と同じものを聞くのが、転記する本部にとっても申込者にとっても間違いが少ない。
    h += '<input type="number" name="' + prefix + '_age" min="0" max="120" inputmode="numeric" required ' +
      'placeholder="年齢 (必須)" aria-label="年齢 (必須)"' +
      (AGE_ASOF ? ' title="' + AGE_ASOF + ' 時点の年齢をご記入ください"' : '') +
      ' oninput="recalcTotal()" />';
  }
  // 学年の扱い(gradeStateFor): 学生の種目は設定どおり、一般の部は任意で出す
  // (一般の部に学生が出場する場合に記入してもらう)、シニア・ラージの年代別は出さない。
  const grade = gradeStateFor(ev, evName);
  if (grade !== "hidden") {
    const lb = escapeHtml(flabel("grade", "学年"));
    // 一般の部で「なぜ学年を聞かれるのか」が分からないと空欄のまま出されるので、
    // 任意で出しているときはプレースホルダで用途を言う(例: 中3・高3が一般の部に出る場合)。
    const ph = grade === "required" ? lb + " (必須)"
      : (isStudentEvent(ev) ? lb : lb + " (学生の方のみ)");
    // 学年は選択式(小1〜6・中1〜3・高1〜3・一般)。書き方のゆれで区分判定を誤らないため。
    h += '<select name="' + prefix + '_grade" aria-label="' + lb + '"' + (grade === "required" ? " required" : "") + '>' +
      '<option value="">' + escapeHtml(ph) + '</option>' +
      TT_GRADES.map(function (g) { return '<option value="' + g + '">' + g + '</option>'; }).join("") + '</select>';
  }
  const pg = fstFor(evName, "player_gender");
  if (pg !== "hidden") {
    const lb = escapeHtml(flabel("player_gender", "性別"));
    h += '<select name="' + prefix + '_pgender" aria-label="' + lb + '"' + (pg === "required" ? " required" : "") +
      '><option value="">' + lb + '</option><option value="male">男</option><option value="female">女</option></select>';
  }
  const rg = forTeam ? "hidden" : fstFor(evName, "player_region");
  if (rg !== "hidden") {
    const lb = escapeHtml(flabel("player_region", "支部"));
    h += '<select name="' + prefix + '_region" aria-label="' + lb + '"' + (rg === "required" ? " required" : "") + '>' +
      '<option value="">' + lb + (rg === "required" ? " (必須)" : "") + '</option>' +
      TT_BRANCHES.map(function (b) { return '<option value="' + b + '">' + b + '支部</option>'; }).join("") +
      '<option value="道外">道外</option></select>';
  }
  const ft = forTeam ? "hidden" : fstFor(evName, "first_time");
  if (ft !== "hidden") {
    const lb = escapeHtml(flabel("first_time", "出場経験"));
    const rq = ft === "required" ? " required" : "";
    h += '<div class="first-time" role="radiogroup" aria-label="' + lb + '">' +
      '<label><input type="radio" name="' + prefix + '_first" value="初めて"' + rq + ' onchange="recalcTotal()"> 初めて出場する</label>' +
      '<label><input type="radio" name="' + prefix + '_first" value="出場したことがある"' + rq + ' onchange="recalcTotal()"> 出場したことがある</label></div>';
  }
  // 全道大会に出場する意思(選手ごと)。全道の出場権が絡む大会だけ、フォーム設定でONにする。団体メンバーには聞かない
  const zd = forTeam ? "hidden" : fstFor(evName, "zendo_intent");
  if (zd !== "hidden") {
    const lb = escapeHtml(flabel("zendo_intent", "全道大会に出場する意思"));
    const rq = zd === "required" ? " required" : "";
    h += '<div class="first-time zendo" role="radiogroup" aria-label="' + lb + '"><span class="zendo-lb">' + lb + (zd === "required" ? " (必須)" : "") + '</span>' +
      '<label><input type="radio" name="' + prefix + '_zendo" value="あり"' + rq + ' onchange="recalcTotal()"> あり</label>' +
      '<label><input type="radio" name="' + prefix + '_zendo" value="なし"' + rq + ' onchange="recalcTotal()"> なし</label></div>';
  }
  (FIELD_CFG.custom || []).filter(function (c) { return c && c.scope === "player"; }).forEach(function (c) {
    h += renderCustomClient(c, prefix + "_cust_" + c.key);
  });
  return h;
}
// 生年月日入力の隣に算出年齢を表示(入力補助。最終判定はサーバが権威)。
function ttUpdateAge(inp) {
  const hint = inp.parentNode ? inp.parentNode.querySelector(".age-hint") : null;
  if (!hint) return;
  const age = ttAgeAt(inp.value, AGE_ASOF);
  hint.textContent = age == null ? "" : ("満" + age + "歳");
}

// 各種目ブロックを動的生成 (開いた状態 + 初期1行を表示)
function renderEvents() {
  const c = document.getElementById("eventsContainer");
  c.innerHTML = "";
  if (!EVENTS || !EVENTS.length) {
    c.innerHTML =
      '<div style="padding:16px;background:#fef2f2;border-left:4px solid #dc2626;' +
      'border-radius:4px;color:#7f1d1d;font-size:13px;line-height:1.7;">' +
      '<strong>出場種目が設定されていません。</strong><br>' +
      '大会主催者にお問い合わせください。</div>';
    return;
  }
  EVENTS.forEach((ev, idx) => {
    const isTeam = ev.type === "team";
    const isDoubles = ev.type === "doubles";
    const det = document.createElement("details");
    det.className = "event-block";
    det.dataset.idx = idx;
    try { const g = window.KTTAEventGender ? window.KTTAEventGender.of(ev.name) : ""; if (g) det.dataset.gx = g; } catch (e) { /* 色分けなしで続行 */ }
    // 種目が多い大会では、出ない種目の入力欄まで最初から全部見えていると
    // 「これを全部埋めるのか」と誤解させ、画面も十数ページぶんに膨らむ。
    // 3種目までは全部開いたほうが早いので開き、4種目以上はたたんで「選んで開く」形にする。
    det.open = EVENTS.length <= 3;
    const fee = ev.fee || 0;
    const hasStuFee = (ev.fee_student != null && ev.fee_student !== fee);   // 中高生に別料金がある種目
    const feeStu = hasStuFee ? ev.fee_student : fee;
    const unit = isTeam ? "チーム" : (isDoubles ? "ペア" : "選手");
    // 見出しに出す件数の助数詞。「0 選手」は日本語として不自然なので、数え方を分ける
    const countUnit = isTeam ? "チーム" : (isDoubles ? "組" : "名");
    const unitSfx = isTeam ? " / チーム" : (isDoubles ? " / ペア" : " / 人");
    const feeTagHtml = hasStuFee
      ? '一般 ¥' + fee.toLocaleString("ja-JP") + ' ／ 中高生 ¥' + feeStu.toLocaleString("ja-JP") + unitSfx
      : '参加料 ¥' + fee.toLocaleString("ja-JP") + unitSfx;
    // 団体戦の人数の決まり(要項の「4人以上」「3〜4人」)を見出しに添える
    const minN = isTeam ? (ev.per_team_min || 0) : 0;
    const maxN = isTeam ? (ev.per_team || 0) : 0;
    const sizeTag = !isTeam ? "" :
      (minN && maxN && minN !== maxN) ? '<span class="cap-tag size">' + minN + '〜' + maxN + '人</span>'
      : (minN ? '<span class="cap-tag size">' + minN + '人以上</span>' : "");
    // 定員: 満員なら申込欄を出さず「受付終了」、残りわずかなら残り枠を添える
    const isFull = !!ev.full;
    const remain = (ev.remaining == null) ? null : ev.remaining;
    const capTag = isFull
      ? '<span class="cap-tag cap-full">受付終了（定員に達しました）</span>'
      : (remain != null && remain <= 5
          ? '<span class="cap-tag">残り' + remain + unit + '</span>'
          : "");
    det.innerHTML = '<summary>' +
      escapeHtml(ev.name) +
      '<span class="fee-tag">' + feeTagHtml + '</span>' +
      sizeTag +
      capTag +
      (isFull ? "" : '<span class="count-badge" id="count_' + idx + '" data-unit="' + countUnit + '" hidden></span>') +
      '</summary>' +
      (isFull
        ? '<div class="cap-closed">この種目は定員に達したため、申込を締め切りました。</div>'
        : '<div class="members" id="members_' + idx + '"></div>' +
          '<div class="add-buttons">' +
            '<button type="button" class="btn-add" onclick="addEntry(' + idx + ')">' +
              '+ ' + unit + 'を1つ追加</button>' +
            (isTeam ? '' :
              '<button type="button" class="btn-add btn-add-bulk" onclick="addEntryBulk(' + idx + ', 5)">' +
              '+ 5' + (isDoubles ? '組' : '人') + 'ぶんまとめて追加</button>') +
          '</div>');
    c.appendChild(det);
    // ★ 初期1行をプリ表示 (空行で何をすればいいか分かりやすく)。満員種目には行を出さない。
    if (!isFull) addEntry(idx);
  });
}

// 複数行を一括追加 (まとめて担当者が登録するため)
function addEntryBulk(eventIdx, n) {
  for (let i = 0; i < n; i++) addEntry(eventIdx);
}

// 担当者所属を全選手の所属欄に一括反映
function applyTeamNameToAll() {
  const teamName = (document.querySelector('input[name="team_name"]') || {}).value || "";
  if (!teamName) return;
  document.querySelectorAll('input[name*="_team"]').forEach(inp => {
    if (!inp.value || inp.value === "") {
      inp.value = teamName;
    }
  });
  recalcTotal();
}

// 種目別の現在エントリー数を画面に反映 (記入済みのみカウント)
function updateCounts() {
  EVENTS.forEach((ev, idx) => {
    const container = document.getElementById("members_" + idx);
    const badge = document.getElementById("count_" + idx);
    if (!container || !badge) return;
    let filled = 0;
    Array.from(container.children).forEach((row) => {
      let hasContent = false;
      if (ev.type === "team") {
        const tn = row.querySelector('input[name$="_name"]');
        const members = row.querySelectorAll('input[name*="_m"]');
        if (tn && tn.value.trim()) hasContent = true;
        Array.from(members).forEach(m => { if (m.value.trim()) hasContent = true; });
      } else if (ev.type === "doubles") {
        const n1 = row.querySelector('input[name*="_n1"]');
        const n2 = row.querySelector('input[name*="_n2"]');
        if ((n1 && n1.value.trim()) || (n2 && n2.value.trim())) hasContent = true;
      } else {
        const n = row.querySelector('input[name*="_name"]');
        if (n && n.value.trim()) hasContent = true;
      }
      if (hasContent) filled++;
    });
    // 0件のときはバッジを出さない(「0 選手」は日本語として不自然で、しかも情報量がゼロ)。
    // 1件以上になって初めて「3名」「2組」「1チーム」と出す。たたんだ種目でも件数が見える。
    const unit = badge.dataset.unit || "件";
    badge.hidden = filled === 0;
    badge.textContent = filled === 0 ? "" : filled + unit;
  });
}

function addEntry(eventIdx) {
  const ev = EVENTS[eventIdx];
  const container = document.getElementById("members_" + eventIdx);
  const idx = container.children.length;
  const isTeam = ev.type === "team";
  const isDoubles = ev.type === "doubles";

  const row = document.createElement("div");
  row.className = "entry-row";

  // 中高校生に別料金がある種目だけ、行ごとに参加区分セグメント(一般/中学生/高校生)を出す。
  // 選んだ区分で料金が変動 (中学生・高校生は fee_student)。グループ名はグローバル一意にする。
  // 参加区分セグメント。大会が entry_categories を定義していればそれを、無ければ中高生別料金がある
  // 種目に限り従来の 一般/中学生/高校生 を自動表示する(後方互換)。各区分は value/表示ラベル/料金を持ち、
  // 料金は data-fee に載せて rowFee がそこから読む(区分ごと料金 fee_override に対応)。
  const hasStuFee = (ev.fee_student != null && ev.fee_student !== (ev.fee || 0));
  const seq = (window.__ttSeq = (window.__ttSeq || 0) + 1);
  let divSeg = "";
  let segOpts = null;
  if (Array.isArray(ev.entry_categories) && ev.entry_categories.length) {
    segOpts = ev.entry_categories.map(function (c) {
      const fee = (c.fee_override != null && c.fee_override !== "") ? (parseInt(c.fee_override) || 0) : (ev.fee || 0);
      return { value: String(c.value || c.label || ""), label: String(c.short || c.label || c.value || ""), fee: fee };
    }).filter(function (o) { return o.value || o.label; });
  } else if (hasStuFee) {
    segOpts = [{ value: "general", label: "一般", fee: ev.fee || 0 },
               { value: "middle", label: "中学生", fee: ev.fee_student || 0 },
               { value: "high", label: "高校生", fee: ev.fee_student || 0 }];
  }
  if (segOpts && segOpts.length) {
    divSeg = '<div class="div-label">参加区分を選択してください</div>' +
      '<div class="div-seg" role="radiogroup" aria-label="参加区分">' +
      segOpts.map(function (o, i) {
        return '<label class="seg"><input type="radio" name="ttdiv' + seq + '" value="' + escapeHtml(o.value) + '"' +
          ' data-fee="' + o.fee + '" data-label="' + escapeHtml(o.label) + '"' +
          (i === 0 ? ' checked' : '') + ' onchange="recalcTotal()">' +
          '<span>' + escapeHtml(o.label) + '<small>¥' + o.fee.toLocaleString("ja-JP") + '</small></span></label>';
      }).join('') + '</div>';
  }

  let html = '<div class="row-head"><span class="num">' + (idx + 1) + '</span>' +
    '<button type="button" class="btn-del" onclick="removeEntry(this, ' + eventIdx + ')">削除</button></div>';

  if (isTeam) {
    html += '<input type="text" name="ev' + eventIdx + '_team' + idx + '_name" placeholder="チーム名" aria-label="チーム名" oninput="recalcTotal()" style="margin-bottom:9px;" />';
    if (ev.kushiro) {
      html += '<div class="entry-grid"><label>前回のチーム名<input data-kl="previous" maxlength="80" placeholder="新規の場合は空欄"></label>' +
        '<label>希望する部<input data-kl="wish" type="number" min="1" max="99" placeholder="任意"></label>' +
        '<label>編成について<input data-kl="note" maxlength="120" placeholder="卒業・新加入・チーム再編など"></label></div>';
    }
    const per = ev.per_team || 6;
    // 要項の最少人数(例: プリンセス大会は4〜7人)。ここまでは必須、それ以降は任意にする。
    // 登録できる上限の人数ぶん欄を出しているだけなので、全部埋めさせてはいけない。
    const minN = Math.max(0, Math.min(per, parseInt(ev.per_team_min) || 0));
    const memberLabel = (i) => "メンバー" + (i + 1) + " 氏名" + (i < minN ? " (必須)" : " (任意)");
    // メンバーごとの可変項目(ふりがな・学年・性別・選手スコープの自由項目)。
    // 種目別設定で1つでも表示される項目があるときだけメンバーを枠で囲む
    // (何も無ければ従来どおり氏名だけのフラットな並び=既存の見た目を変えない)。
    const memberFields = playerFieldsHtml('ev' + eventIdx + '_team' + idx + '_mx', ev, { team: true });
    if (memberFields) {
      for (let i = 0; i < per; i++) {
        const pre = 'ev' + eventIdx + '_team' + idx + '_m' + i;
        // 最少人数を超える枠は「書く人だけ」。付随項目(ふりがな等)の見出しから「(必須)」を外す
        // ---書かない人の欄に必須と表示されていると、埋めないと送れないと誤解させる。
        // required 属性自体は残す(ttSyncRowRequired が、書き始めた人にだけ効かせ直す)。
        const fields = i < minN ? playerFieldsHtml(pre + '_x', ev, { team: true })
          : playerFieldsHtml(pre + '_x', ev, { team: true }).split(' (必須)"').join('"');
        html += '<div class="member-block" data-mi="' + i + '">' +
          '<div class="member-no">' + (i + 1) + '</div>' +
          '<div class="entry-grid">' +
          '<input type="text" name="' + pre + '" placeholder="' + memberLabel(i) + '" aria-label="メンバー' + (i + 1) + ' 氏名"' +
          (i < minN ? " required" : "") + ' oninput="recalcTotal()" />' +
          fields +
          '</div></div>';
      }
    } else {
      html += '<div class="entry-grid">';
      for (let i = 0; i < per; i++) {
        html += '<div class="member-block" data-mi="' + i + '" style="padding:0;border:none">' +
          '<input type="text" name="ev' + eventIdx + '_team' + idx + '_m' + i + '" placeholder="' + memberLabel(i) +
          '" aria-label="メンバー' + (i + 1) + ' 氏名"' + (i < minN ? " required" : "") + ' oninput="recalcTotal()" /></div>';
      }
      html += '</div>';
    }
    if (minN) {
      html += '<div class="member-hint">' + minN + '人まで必須です。' + (per > minN
        ? (minN + 1) + '人目から' + per + '人目までは、出場する方だけご記入ください'
          + (memberFields ? '（記入した方は他の欄も必要です）' : '') + '。' : '') + '</div>';
    }
  } else if (isDoubles) {
    // 所属(player_team)の状態で 所属入力の要否を切替(hidden=省略 / required=必須)。
    const ptm = ptStateFor(ev.name);
    const teamInput = (n) => ptm === "hidden" ? "" :
      '<input type="text" name="ev' + eventIdx + '_pair' + idx + '_t' + n + '" placeholder="所属' +
      (ptm === "required" ? " (必須)" : "") + '" aria-label="選手' + n + ' 所属"' +
      (ptm === "required" ? " required" : "") + ' oninput="recalcTotal()" />';
    // ペアは選手ごとに区切る。1つのグリッドに8欄まとめて流し込むと、ふりがな・学年が
    // 選手1のものか選手2のものか読めなくなる(項目数が大会設定で変わるため列がずれる)。
    // name属性は変えないので、送信データの形は従来どおり。
    const side = (n) => '<div class="pair-side">' +
      '<div class="pair-no">選手' + n + (n === 2 ? '<small class="pair-opt">（空欄でも申し込めます）</small>' : '') + '</div>' +
      (n === 2 ? '<div class="pair-wish" role="status" hidden>ペア希望として申し込みます。選手2は空欄のまま登録され、パートナーは本部が探します。</div>' : '') +
      '<div class="entry-grid">' +
      (ttNameSplit(ev.name)
        ? ttSplitInputs('ev' + eventIdx + '_pair' + idx + '_n' + n, 'ev' + eventIdx + '_pair' + idx + '_ns' + n,
            'ev' + eventIdx + '_pair' + idx + '_nm' + n, '姓', '名', '選手' + n + ' 氏名', true)
        : '<input type="text" name="ev' + eventIdx + '_pair' + idx + '_n' + n + '" placeholder="氏名 (フルネーム)" aria-label="選手' + n + ' 氏名" oninput="recalcTotal()" />') +
      teamInput(n) +
      playerFieldsHtml('ev' + eventIdx + '_pair' + idx + '_' + n, ev) +
      '</div></div>';
    html += side(1) + side(2);
  } else {
    const ptm = ptStateFor(ev.name);
    const teamInput = ptm === "hidden" ? "" :
      '<input type="text" name="ev' + eventIdx + '_p' + idx + '_team" placeholder="所属' +
      (ptm === "required" ? " (必須)" : "") + '" aria-label="所属"' +
      (ptm === "required" ? " required" : "") + ' oninput="recalcTotal()" />';
    html += '<div class="entry-grid">' +
      (ttNameSplit(ev.name)
        ? ttSplitInputs('ev' + eventIdx + '_p' + idx + '_name', 'ev' + eventIdx + '_p' + idx + '_nsei',
            'ev' + eventIdx + '_p' + idx + '_nmei', '姓', '名', '氏名', true)
        : '<input type="text" name="ev' + eventIdx + '_p' + idx + '_name" placeholder="氏名 (フルネーム)" aria-label="氏名 (フルネーム)" oninput="recalcTotal()" />') +
      teamInput +
      playerFieldsHtml('ev' + eventIdx + '_p' + idx, ev) +
      '</div>';
  }
  html += divSeg;
  // 1画面の申込: 直接入力の欄に入力補助の一文を添える(団体戦は所属を聞かない)
  if (TT_ONE && !isTeam) {
    const needTeam = ptStateFor(ev.name) === "required";
    html = html.replace('</div>', '</div><p class="fh">氏名は姓と名の間を空けて書いてください。' + (needTeam ? '所属は学校やクラブの名前です(必須)。' : '') + '</p>');
  }
  row.innerHTML = html;
  container.appendChild(row);
  ttFormSync();   // 追加行の表示条件と必須状態(未記入なので必須は外れる)を初期化
  recalcTotal();
}

function removeEntry(btn, eventIdx) {
  btn.closest(".entry-row").remove();
  ttClearDuplicateReview();
  ttFormSync();   // 残った行の必須・表示条件を評価し直す
  recalcTotal();
}

// 行の参加区分の value を返す(entry_categories の value または general/middle/high)。無区分は general。
function rowDivision(row) {
  const r = row.querySelector(".div-seg input:checked");
  return r ? r.value : "general";
}
// 選択中の区分の表示ラベル(entry_categories の short/label。無区分は "")。
function rowDivLabel(row) {
  const r = row.querySelector(".div-seg input:checked");
  return r ? (r.getAttribute("data-label") || "") : "";
}
// 行の料金は選択区分の data-fee から読む(区分ごと料金 fee_override / 中高生別料金の両対応)。
function rowFee(ev, row) {
  let unit = ev.fee || 0;
  const r = row.querySelector(".div-seg input:checked");
  if (r) { const f = r.getAttribute("data-fee"); if (f != null && f !== "") unit = parseInt(f) || 0; }
  if (ev.fee_unit !== "person") return unit;
  // 「1人あたり」の種目は人数を掛ける(団体=記入済みメンバー数 / ダブルス=2)。
  // 実例: まりもオープンの団体戦は1人1,000円なので、4人チームなら4,000円。
  let n = 1;
  if (ev.type === "team") {
    n = 0;
    row.querySelectorAll('input[name*="_m"]').forEach(function (inp) {
      if (/_m\\d+$/.test(inp.name || "") && String(inp.value || "").trim()) n++;
    });
  } else if (ev.type === "doubles") {
    // 記入された人数(ペア希望=選手2が空なら1人)。サーバー(_feeResolver の feeQtyOf)と同じ数え方
    n = 0;
    ["_n1", "_n2"].forEach(function (k) {
      const inp = row.querySelector('input[name*="' + k + '"]');
      if (inp && String(inp.value || "").trim()) n++;
    });
  }
  return unit * Math.max(1, n);
}
// 区分の表示ラベル (一般は空文字 = 表示しない)。
function ttDivLabel(d) {
  return d === "middle" ? "中学生" : d === "high" ? "高校生" : d === "student" ? "中高生" : "";
}

// 合計の補足: 種目別の参加料小計。parts は [{label, sum}]。金額は recalcTotal / サーバーと同じ参加料(rowFee・e.fee)の合算。
function ttFeePartsText(parts) {
  return parts.filter(function (p) { return p.sum > 0; })
    .map(function (p) { return p.label + " " + p.sum.toLocaleString("ja-JP") + "円"; }).join(" / ");
}
// 申込データ(entries の event と fee)を種目ごとに足した小計。順序は大会の種目順、無い種目は後ろ
function ttFeePartsOf(entries, optionsSum) {
  var order = (EVENTS || []).map(function (e) { return e.name; }), sums = {};
  (entries || []).forEach(function (e) { sums[e.event] = (sums[e.event] || 0) + (e.fee || 0); });
  var names = Object.keys(sums).sort(function (a, b) {
    var ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  var parts = names.map(function (n) { return { label: n, sum: sums[n] }; });
  if (optionsSum > 0) parts.push({ label: "オプション", sum: optionsSum });
  return parts;
}

// 入力中の参加費を種目・申込数に合わせて表示する。受付で使用する確定額はサーバーから受け取る。
function recalcTotal() {
  let total = 0;
  const subs = {};   // 種目名 → 小計(合計の補足に使う。合計と同じ rowFee の合算)
  EVENTS.forEach((ev, idx) => {
    const container = document.getElementById("members_" + idx);
    if (!container) return;
    // ★ 空入力行はカウントしない (氏名 or チーム名が1文字以上ある行のみ)
    let filled = 0;
    Array.from(container.children).forEach((row) => {
      let hasContent = false;
      if (ev.type === "team") {
        const tn = row.querySelector('input[name*="_team"][name$="_name"]');
        const members = row.querySelectorAll('input[name*="_m"]');
        if (tn && tn.value.trim()) hasContent = true;
        Array.from(members).forEach(m => { if (m.value.trim()) hasContent = true; });
      } else if (ev.type === "doubles") {
        const n1 = row.querySelector('input[name*="_n1"]');
        const n2 = row.querySelector('input[name*="_n2"]');
        if ((n1 && n1.value.trim()) || (n2 && n2.value.trim())) hasContent = true;
      } else {
        const n = row.querySelector('input[name*="_name"]');
        if (n && n.value.trim()) hasContent = true;
      }
      if (hasContent) { filled++; const f = rowFee(ev, row); total += f; subs[ev.name] = (subs[ev.name] || 0) + f; }   // 区分別料金で加算
    });
  });
  // 有料オプション(弁当等)。単価は定義から取り、上限を超える入力はその場で丸める
  // (最終的な請求額はサーバが同じ定義で計算し直すので、ここは案内の表示)。
  const optSum = optionsTotal();
  total += optSum;
  document.getElementById("totalAmount").textContent = total.toLocaleString("ja-JP");
  // 合計の補足(種目別の参加料)。下の固定バーとTOTAL欄の両方に出す
  const parts = EVENTS.map(function (ev) { return { label: ev.name, sum: subs[ev.name] || 0 }; });
  if (optSum > 0) parts.push({ label: "オプション", sum: optSum });
  const partsText = ttFeePartsText(parts);
  const sb = document.getElementById("ttSumSub"); if (sb) sb.textContent = partsText;
  const tb = document.getElementById("totalBreak"); if (tb) tb.textContent = partsText;
  // ★ 種目ごとのカウント表示も更新 (記入済みのみ)
  updateCounts();
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function gatherFormData(duplicateTargets) {
  const form = document.getElementById("entryForm");
  const fd = new FormData(form);
  const data = {
    tournament_id: TOURNAMENT_ID,
    tournament_name: TOURNAMENT_NAME,
    team_name: fd.get("team_name"),
    contact_name: fd.get("contact_name"),
    contact_tel: fd.get("contact_tel"),
    contact_email: fd.get("contact_email"),
    supervisor: fd.get("supervisor") || "",
    advisor: fd.get("advisor") || "",
    coach: fd.get("coach") || "",
    note: fd.get("note") || "",
    submitted_at: new Date().toISOString(),
    entries: [],
    total_amount: 0,
    cf_turnstile_token: fd.get("cf-turnstile-response") || "",   // Turnstile ウィジェットが挿入する隠しトークン
    hp_url: fd.get("hp_url") || "",                              // ハニーポット(空のはず)
    _consent: fd.get("consent_check") ? true : false,           // 同意書提出の確認(consent_age がある大会)
  };
  // 申込単位スコープの自由項目(scope=submission)を収集。checkbox は true/false。
  const subAnswers = {};
  (FIELD_CFG.custom || []).filter(function (c) { return c && c.scope === "submission"; }).forEach(function (c) {
    const el = form.querySelector('[name="cust_' + c.key + '"]');
    if (!el || el.disabled) return;   // disabled=表示条件で非表示中(回答として送らない)
    const v = el.type === "checkbox" ? !!el.checked : (el.value || "");
    if (v !== "" && v !== false) subAnswers[c.key] = v;
  });
  if (Object.keys(subAnswers).length) data.extra = subAnswers;
  // 有料オプションの数量。金額はサーバが定義から計算するので、ここでは数量だけを送る。
  const optQty = gatherOptions();
  if (Object.keys(optQty).length) data.options = optQty;

  EVENTS.forEach((ev, idx) => {
    const container = document.getElementById("members_" + idx);
    if (!container) return;
    // ★ DOM上の各行を「行スコープのセレクタ」で読む (recalcTotal と同じ方式)。
    //   旧実装は現在のDOM位置(ri)で input 名を組み立てていたため、途中行を削除すると
    //   名前(=追加時のindex)とズレて以降の選手が送信から欠落していた。行内の input を
    //   index非依存で拾うことでデータ欠落を解消し、表示合計と送信内容を常に一致させる。
    // 選手1スロット分の可変項目(ふりがな/学年/性別/選手スコープ自由項目)を行スコープで読む。
    //   token: シングルスは ""(接頭辞なし)、ダブルスは "_1"/"_2"(選手スロット識別)。
    // 接尾辞一致(name$=)で読む。前方/部分一致だと custom key(例 "furiX")が構造フィールド
    //   (_furi 等)と誤マッチするため。custom key は英数字_に無害化済み(sanitizeFieldConfig)。
    const readSlot = (row, token) => {
      const q = (suf) => { const el = row.querySelector('[name$="' + token + suf + '"]'); return el ? (el.value || "") : ""; };
      const furigana = q("_furi");
      const gender = q("_pgender");
      const ex = {};
      const g = q("_grade"); if (g) ex.grade = g;
      const rgn = q("_region"); if (rgn) ex.player_region = rgn;   // 支部(選手ごと)
      const ftEl = row.querySelector('[name$="' + token + '_first"]:checked');
      if (ftEl) ex.first_time = ftEl.value;                         // 出場経験(初めて/出場したことがある)
      const zdEl = row.querySelector('[name$="' + token + '_zendo"]:checked');
      if (zdEl) ex.zendo_intent = zdEl.value;                       // 全道大会に出場する意思(あり/なし)
      const bd = q("_bdate"); if (bd) ex.birth_date = bd;   // 年齢自動判定用(サーバが基準日で満年齢を検証)
      const ag = q("_age"); if (ag !== "") ex.age = parseInt(ag, 10);   // 紙の用紙と同じ「年齢」直接入力
      const answers = {};
      (FIELD_CFG.custom || []).filter((c) => c && c.scope === "player").forEach((c) => {
        const el = row.querySelector('[name$="' + token + "_cust_" + c.key + '"]');
        if (!el || el.disabled) return;   // disabled=表示条件で非表示中(回答として送らない)
        const v = el.type === "checkbox" ? !!el.checked : (el.value || "");
        if (v !== "" && v !== false) answers[c.key] = v;
      });
      if (Object.keys(answers).length) ex.answers = answers;
      return { furigana, gender, extra: Object.keys(ex).length ? ex : null };
    };
    Array.from(container.children).forEach((row) => {
      const val = (sel) => { const el = row.querySelector(sel); return el ? (el.value || "") : ""; };
      const obj = { event: ev.name, type: ev.type || "singles",
        fee: rowFee(ev, row), division: rowDivision(row),     // 区分別料金 + 区分の value
        division_label: rowDivLabel(row) };                    // 区分の表示ラベル(entry_categories 用)
      if (ev.type === "team") {
        obj.team_name = val('input[name*="_team"][name$="_name"]');
        if (ev.kushiro) {
          const league = {};
          row.querySelectorAll("[data-kl]").forEach(field => { league[field.dataset.kl] = field.value.trim(); });
          obj.extra_json = { league };
        }
        obj.members = [];
        // メンバー氏名は「_m<数字>」で終わる入力だけを拾う(可変項目 _m0_x_furi 等と混ざらないように)。
        // 数字クラスは \\d と二重に書く(テンプレートリテラル内なので、単一だと文字dに化ける)。
        const memberInputs = Array.from(row.querySelectorAll('input[name*="_m"]'))
          .filter((inp) => /_m\\d+$/.test(inp.name || ""));
        const detail = [];
        memberInputs.forEach((inp) => {
          const v = (inp.value || "").trim();
          if (v) obj.members.push(v);
          // メンバーごとの可変項目(ふりがな・学年・性別・自由回答)。項目を出していない
          // 種目では readSlot が空を返すので detail も空のままになる。
          const s = readSlot(row, inp.name.replace(/^.*?(_m\\d+)$/, "$1") + "_x");
          if (v) {
            const link = ttPlayerLinkValue(inp);
            const m = { name: v };
            if (link) { m.player_id = link.player_id; m.player_no = link.player_no; m.team = link.team; }
            if (s.furigana) m.furigana = s.furigana;
            if (s.gender) m.gender = s.gender;
            if (s.extra) Object.assign(m, s.extra);
            detail.push(m);
          }
        });
        // 可変項目を1つでも集めたときだけ members_detail を送る(従来の申込は形を変えない)。
        if (detail.some((m) => Object.keys(m).length > 1)) obj.members_detail = detail;
        if (!obj.team_name && obj.members.length === 0) return;
      } else if (ev.type === "doubles") {
        obj.name1 = val('input[name$="_n1"]');
        obj.name2 = val('input[name$="_n2"]');
        obj.team1 = val('input[name$="_t1"]');
        obj.team2 = val('input[name$="_t2"]');
        obj.team = obj.team1; // 後方互換
        [1, 2].forEach(function (n) {
          var link = ttPlayerLinkValue(row.querySelector('input[name$="_n' + n + '"]'));
          if (link) { obj["player_id" + n] = link.player_id; obj["player_no" + n] = link.player_no; if (!row.querySelector('input[name$="_t' + n + '"]')) obj["team" + n] = link.team; }
        });
        if (!obj.name1 && !obj.name2) return;
        // ペアの可変項目: ふりがな→氏名/相方の読み、学年/性別/自由回答→extra_json.players[]。
        const s1 = readSlot(row, "_1"), s2 = readSlot(row, "_2");
        if (s1.furigana) obj.furigana1 = s1.furigana;
        if (s2.furigana) obj.furigana2 = s2.furigana;
        if (s1.gender) obj.gender = s1.gender;
        if (s2.gender) obj.partner_gender = s2.gender;
        if (s1.extra && s1.extra.player_region) obj.region1 = s1.extra.player_region;
        if (s2.extra && s2.extra.player_region) obj.region2 = s2.extra.player_region;
        if (s1.extra || s2.extra) obj.extra_json = { players: [s1.extra || {}, s2.extra || {}] };
        // 年齢は集計シートの「年齢」列(紙の申込用紙と同じ並び)にそのまま入る形でも送る。
        if (s1.extra && s1.extra.age != null) obj.age1 = s1.extra.age;
        if (s2.extra && s2.extra.age != null) obj.age2 = s2.extra.age;
      } else {
        obj.name = val('input[name$="_name"]');
        obj.team = val('input[name$="_team"]');
        var link = ttPlayerLinkValue(row.querySelector('input[name$="_name"]'));
        if (link) { obj.player_id = link.player_id; obj.player_no = link.player_no; if (!row.querySelector('input[name$="_team"]')) obj.team = link.team; }
        if (!obj.name) return;
        // シングルスの可変項目: ふりがな→氏名の読み、学年/自由回答→extra_json、性別→gender。
        const s = readSlot(row, "");
        if (s.furigana) obj.furigana = s.furigana;
        if (s.gender) obj.gender = s.gender;
        if (s.extra) obj.extra_json = s.extra;
        if (s.extra && s.extra.player_region) obj.region = s.extra.player_region;
        if (s.extra && s.extra.age != null) obj.age = s.extra.age;
      }
      data.entries.push(obj);
      if (duplicateTargets) {
        const inputs = ev.type === "team"
          ? [...row.querySelectorAll("input")].filter(input => /_m\\d+$/.test(input.name) && input.value.trim())
          : ev.type === "doubles" ? [row.querySelector('input[name$="_n1"]'), row.querySelector('input[name$="_n2"]')]
            : [row.querySelector('input[name$="_name"]')];
        duplicateTargets.push({ row, inputs, team: row.querySelector('input[name*="_team"][name$="_name"]') });
      }
      data.total_amount += obj.fee;
    });
  });
  data.total_amount += optionsTotal();   // 有料オプション分(確認画面の表示用。請求額はサーバが再計算)

  return data;
}

// 申込内容を平文サマリーに変換 (LINE共有・コピー用)
function buildSummaryText(data, share = false) {
  const lines = [];
  lines.push("【" + TOURNAMENT_NAME + "】 申込内容");
  lines.push("━━━━━━━━━━━━━━━━━━");
  lines.push("団体: " + (data.team_name || ""));
  if (!share) {
    lines.push("担当: " + (data.contact_name || ""));
    if (data.contact_tel) lines.push("電話: " + data.contact_tel);
    if (data.contact_email) lines.push("メール: " + data.contact_email);
  }
  lines.push("");
  lines.push("【申込内容】");
  data.entries.forEach((e, i) => {
    if (e.type === "team") {
      const members = (e.members || []).join("、");
      lines.push("・[団体] " + e.event);
      lines.push("    " + (e.team_name || "") + ": " + members);
      lines.push("    参加料 ¥" + (e.fee || 0).toLocaleString("ja-JP") + (ttDivLabel(e.division) ? "（" + ttDivLabel(e.division) + "）" : ""));
    } else if (e.type === "doubles") {
      lines.push("・[ダブルス] " + e.event);
      lines.push("    " + (e.name1 || "") + " (" + (e.team1 || e.team || "") + ")");
      lines.push("    " + (e.name2 ? (e.name2 + " (" + (e.team2 || e.team1 || e.team || "") + ")") : "(空欄) ペア希望として申し込みます"));
      lines.push("    参加料 ¥" + (e.fee || 0).toLocaleString("ja-JP") + (ttDivLabel(e.division) ? "（" + ttDivLabel(e.division) + "）" : ""));
    } else {
      lines.push("・" + e.event + ": " + (e.name || "") + " (" + (e.team || "") + ")");
      lines.push("    参加料 ¥" + (e.fee || 0).toLocaleString("ja-JP") + (ttDivLabel(e.division) ? "（" + ttDivLabel(e.division) + "）" : ""));
    }
  });
  // 有料オプション(弁当等)の明細
  if (Array.isArray(data.pricedOptions)) data.pricedOptions.forEach(function (o) {
    lines.push("・" + o.label + ": " + o.qty + (o.unit || "") + "  ¥" + (o.amount || 0).toLocaleString("ja-JP"));
  });
  else (ENTRY_OPTIONS || []).forEach(function (o) {
    const n = (data.options || {})[o.key] || 0;
    if (!n) return;
    lines.push("・" + o.label + ": " + n + o.unit +
      "  ¥" + ((o.price || 0) * n).toLocaleString("ja-JP"));
  });
  lines.push("━━━━━━━━━━━━━━━━━━");
  lines.push("合計: ¥" + (data.total_amount || 0).toLocaleString("ja-JP"));
  lines.push("");
  lines.push("※当日、本部席裏で参加料をお支払いください。");
  return lines.join("\\n");
}

// 確認モーダルを表示
function showConfirmModal(data, duplicateReview) {
  return new Promise((resolve) => {
    // 確認はインラインで表示する(全画面オーバーレイを使わない)。
    const ov = document.createElement("div");
    ov.className = "confirm-inline";
    let entriesHTML = "";
    data.entries.forEach((e, i) => {
      let memberText = "";
      if (e.type === "team") {
        memberText = "[団体] " + (e.team_name || "") + " (" + (e.members || []).join("、") + ")";
      } else if (e.type === "doubles") {
        memberText = (e.name1 || "") + " / " + (e.name2 || "(空欄・ペア希望)") + " (" + (e.team || "") + ")";
      } else {
        memberText = (e.name || "") + " (" + (e.team || "") + ")";
      }
      // 選手IDは申込側では見せない(内部で送る player_id/player_no はそのまま)
      entriesHTML +=
        '<tr><td class="label">' + escapeHtml(e.event) + '</td>' +
        '<td class="val">' + escapeHtml(memberText) +
          (ttDivLabel(e.division) ? ' <span style="font-size:11px;color:#0369a1;font-weight:bold;">' + ttDivLabel(e.division) + '</span>' : '') +
          ' <span style="color:#b91c1c;font-weight:bold;">¥' +
          (e.fee || 0).toLocaleString("ja-JP") + '</span></td></tr>';
    });
    const issues = duplicateReview?.issues || [];
    const explanations = [...new Set(issues.flatMap(issue => issue.reasons.map(reason => reason.text)))];
    const warning = duplicateReview ? '<div class="message err tt-dup-summary">' +
      '<h4 id="ttDuplicateSummary" tabindex="-1">重複の可能性があります</h4>' +
      '<p>今回の申込はまだ受け付けていません。</p>' +
      '<ul>' + issues.map(issue => '<li><strong>' + escapeHtml(issue.label) + '</strong><br>' +
        escapeHtml(issue.reasons.map(reason => reason.label).join("／")) + '</li>').join("") + '</ul>' +
      explanations.map(line => '<p>' + escapeHtml(line) + '</p>').join("") +
      '<div class="tt-dup-actions"><button type="button" class="btn-cancel">該当欄へ戻る</button>' +
      (issues.some(issue => issue.prior) ?
        '<a class="duplicate-action" target="_blank" rel="noopener" href="' + escapeHtml(ttDuplicateStatusUrl()) +
        '">申込番号で確認・修正する（別タブ）</a>' : '') +
      '</div></div>' : '';
    ov.innerHTML =
      '<div class="confirm-modal">' +
      '<h3>申込内容のご確認</h3>' +
      (warning || '<div style="font-size:13px;color:#57534e;margin-bottom:10px;">' +
        '送信前に内容をご確認ください。修正する場合は「戻る」を押してください。</div>') +
      '<table>' +
      '<tr><td class="label">団体</td><td class="val">' + escapeHtml(data.team_name || "") + '</td></tr>' +
      '<tr><td class="label">申込者</td><td class="val">' + escapeHtml(data.contact_name || "") + '</td></tr>' +
      (data.contact_tel ? '<tr><td class="label">電話</td><td class="val">' + escapeHtml(data.contact_tel) + '</td></tr>' : '') +
      (data.contact_email ? '<tr><td class="label">メール</td><td class="val">' + escapeHtml(data.contact_email) + '</td></tr>' : '') +
      '</table>' +
      '<div style="margin-top:14px;font-size:13px;font-weight:bold;color:#57534e;">申込内容 (' + data.entries.length + '件)</div>' +
      '<table>' + entriesHTML + '</table>' +
      '<div class="total"><div>合計参加料</div><div class="amount">¥' +
        (data.total_amount || 0).toLocaleString("ja-JP") + '</div></div>' +
      (function () {
        var parts = ttFeePartsOf(data.entries, optionsTotal());
        var tx = ttFeePartsText(parts);
        return tx ? '<div style="margin:4px 0 0;font-size:12.5px;line-height:1.6;color:#57534e;font-weight:600;">内訳: ' + escapeHtml(tx) + '</div>' : "";
      })() +
      (duplicateReview ? '<label class="tt-dup-ack"><input type="checkbox" id="ttDuplicateAck">' +
        '<span>同じ選手・同じ申込を重ねて送るものではありません</span></label>' : '') +
      '<div class="buttons">' +
      '<button type="button" class="btn-cancel">戻って修正</button>' +
      '<button type="button" class="btn-confirm"' + (duplicateReview ? ' disabled' : '') + '>この内容で送信する</button>' +
      '</div></div>';
    // フォームを一時的に隠し、確認パネルをその位置にインライン表示する。
    const form = document.getElementById("entryForm");
    const sections = form ? form.querySelectorAll(".form-section") : [];
    const submitBtn = document.getElementById("submitBtn");
    sections.forEach(function (s) { s.style.display = "none"; });
    if (submitBtn) submitBtn.style.display = "none";
    if (duplicateReview) document.body.classList.add("duplicate-confirm-open");
    if (form && form.parentNode) form.parentNode.insertBefore(ov, form);
    else document.body.appendChild(ov);
    ttScrollTop();
    ov.querySelector("#ttDuplicateSummary")?.focus({ preventScroll: true });
    function finish(result) {
      ov.remove();
      // 確認を抜けたらフォームを元に戻す(送信成功時は submitForm 側で改めて隠す)。
      sections.forEach(function (s) { s.style.display = ""; });
      if (submitBtn) submitBtn.style.display = "";
      if (duplicateReview) document.body.classList.remove("duplicate-confirm-open");
      if (!result && duplicateReview?.firstField) ttFocusDuplicateField(duplicateReview.firstField);
      else ttScrollTop();
      resolve(result);
    }
    ov.querySelectorAll(".btn-cancel").forEach(button => { button.onclick = () => finish(false); });
    const submit = ov.querySelector(".btn-confirm");
    const ack = ov.querySelector("#ttDuplicateAck");
    if (ack) ack.onchange = function () { submit.disabled = !ack.checked; };
    submit.onclick = function () { if (!ack || ack.checked) finish(true); };
  });
}

// 同じ画面内の再試行では同じ鍵。鍵そのものは入力内容から推測できない乱数にする。
let ttLastEntry = null;
let ttEntryMetrics = null;
let ttPendingEntry = null;
let ttPendingFields = [];
let ttPendingExpiryTimer = null;
let ttEntryRetryTimer = null;
const TT_PENDING_KEY = "ktta-entry-pending:" + TOURNAMENT_ID;
function ttExpirePendingCopy() {
  if (!ttPendingEntry) return;
  clearTimeout(ttPendingExpiryTimer);
  ttPendingExpiryTimer = setTimeout(() => { try { sessionStorage.removeItem(TT_PENDING_KEY); } catch (_) {} }, Math.max(0, ttPendingEntry.expires - Date.now()));
}
function ttPendingControls() {
  return [...document.querySelectorAll('#entryForm input[name],#entryForm select[name],#entryForm textarea[name]')]
    .filter(el => !["cf-turnstile-response", "hp_url"].includes(el.name) && el.type !== "file");
}
function ttPendingFieldKey(el) {
  const row = el.closest(".entry-row");
  const choice = ["radio", "checkbox"].includes(el.type) ? ":" + el.value : "";
  if (!row) return "contact:" + el.name + choice;
  const index = Number(row.closest("details[data-idx]")?.dataset.idx);
  return JSON.stringify([EVENTS[index]?.name, [...row.parentElement.children].indexOf(row),
    el.name.replace(/^ev\\d+_(p|pair|team)\\d+_/, "").replace(/^ttdiv\\d+$/, "division") + choice]);
}
function ttPendingSummary(data) {
  let summary = document.getElementById("ttPendingSummary");
  if (!summary) {
    summary = document.createElement("details"); summary.id = "ttPendingSummary"; summary.className = "form-section";
    const title = document.createElement("summary"); title.textContent = "送信した内容を確認";
    const text = document.createElement("pre"); text.className = "summary-text";
    summary.append(title, text); document.getElementById("entryForm").before(summary);
  }
  const answers = (ttPendingEntry?.fields || []).filter(field => field.sent !== false && field.type !== "hidden"
    && field.value && (!["checkbox", "radio"].includes(field.type) || field.checked))
    .map(field => (field.label || field.key) + ": " + field.value);
  summary.querySelector("pre").textContent = buildSummaryText(data) + (answers.length ? "\\n\\n入力した回答（送信時）\\n" + answers.join("\\n") : "");
}
function ttLockPending(lock) {
  if (!lock) { ttPendingFields.forEach(el => { el.disabled = false; }); ttPendingFields = []; return; }
  if (ttPendingFields.length) return;
  ttPendingFields = [...document.querySelectorAll('#entryForm input,#entryForm select,#entryForm textarea,#entryForm button')]
    .filter(el => !el.disabled && el.id !== "submitBtn" && el.name !== "cf-turnstile-response" && !el.closest(".cf-turnstile"));
  ttPendingFields.forEach(el => { el.disabled = true; });
}
function ttClearPending(keepSummary = false) {
  clearTimeout(ttPendingExpiryTimer);
  clearTimeout(ttEntryRetryTimer);
  document.getElementById("ttRetryWait")?.remove();
  document.getElementById("submitBtn").removeAttribute("aria-describedby");
  ttPendingEntry = null;
  ttLockPending(false);
  try { sessionStorage.removeItem(TT_PENDING_KEY); } catch (_) {}
  if (!keepSummary) document.getElementById("ttPendingSummary")?.remove();
}
function ttKeepPending(data, opId) {
  if (ttPendingEntry) return;
  const copy = { ...data }; delete copy.cf_turnstile_token; delete copy.hp_url;
  ttPendingEntry = { data: copy, opId, last: ttLastEntry, expires: Date.now() + 24 * 60 * 60_000,
    signature: JSON.stringify([EVENTS.map(e => [e.name, e.type]), FIELD_CFG]),
    rows: EVENTS.map((event, i) => ({ name: event.name, type: event.type, count: document.getElementById("members_" + i)?.children.length || 0 })),
    fields: ttPendingControls().map(el => ({ key: ttPendingFieldKey(el), type: el.type, value: el.value, checked: el.checked, link: el._ttPlayerLink,
      sent: !el.disabled, label: el.getAttribute("aria-label") || el.closest(".cust-field")?.querySelector("label")?.textContent.trim()
        || el.closest("label")?.textContent.trim() || (el.id && document.querySelector('label[for="' + el.id + '"]')?.textContent.trim()) || el.placeholder || el.name })) };
  ttSavePending();
  ttExpirePendingCopy();
  ttLockPending(true);
}
function ttSavePending() {
  if (!ttPendingEntry) return;
  if (ttPendingEntry.expires <= Date.now()) {
    try { sessionStorage.removeItem(TT_PENDING_KEY); } catch (_) {}
    return;
  }
  try { sessionStorage.setItem(TT_PENDING_KEY, JSON.stringify(ttPendingEntry)); }
  catch (_) {
    ttPendingEntry.storageUnavailable = true;
    showMessage("このブラウザーでは入力の一時保存ができません。受付結果が出るまで、この画面を閉じたり再読込したりしないでください。", "err");
  }
}
function ttRefreshEntryRetry() {
  clearTimeout(ttEntryRetryTimer);
  const btn = document.getElementById("submitBtn");
  const retryAt = ttPendingEntry?.retryAt || 0;
  const wait = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  btn.disabled = wait > 0 || btn.classList.contains("is-sending");
  if (!btn.classList.contains("is-sending")) btn.textContent = wait ? "あと" + wait + "秒お待ちください" : ttSubmitLabel();
  if (!retryAt) return;
  let notice = document.getElementById("ttRetryWait");
  if (!notice) {
    notice = document.createElement("p"); notice.id = "ttRetryWait"; notice.className = "message err";
    // 秒ごとの読み上げを避け、待機理由は直前の案内で伝える。
    notice.setAttribute("aria-live", "off");
    document.getElementById("messageBox").append(notice);
  }
  btn.setAttribute("aria-describedby", "ttRetryWait");
  notice.textContent = wait ? "あと" + wait + "秒お待ちください。再試行できる時刻: "
    + new Date(retryAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    + "。入力内容は保持しています。自動では再送しません。"
    : "待ち時間が終わりました。入力内容は保持しています。ボタンから再試行できます。";
  if (wait) ttEntryRetryTimer = setTimeout(ttRefreshEntryRetry, Math.min(1000, retryAt - Date.now()));
}
function ttSetEntryRetry(lookup) {
  if (lookup?.resp.status !== 429 || !ttPendingEntry) return;
  const header = Number(lookup.resp.headers.get("Retry-After"));
  const body = Number(lookup.result?.retry_after_seconds);
  const seconds = Number.isFinite(header) && header > 0 ? header : Number.isFinite(body) && body > 0 ? body : 60;
  if (lookup.result?.retry_past_deadline === true) {
    // 送信枠が空く頃には締切後でも、保存済みかを確認する通信は続けられる。
    ttPendingEntry.retryPastDeadline = true;
    ttPendingEntry.retryAt = 0;
  } else {
    ttPendingEntry.retryAt = Math.max(ttPendingEntry.retryAt || 0, Date.now() + Math.max(1, Math.ceil(seconds)) * 1000);
  }
  ttPendingEntry.notFound = false;
  ttSavePending();
}
// 応答が途切れて申込の成否が不明なとき、操作番号と入力を復元して同じ申込の保存状況を確認する。
function ttRestorePending() {
  let saved;
  try { saved = JSON.parse(sessionStorage.getItem(TT_PENDING_KEY) || "null"); } catch (_) { return; }
  if (!saved || saved.expires < Date.now() || !saved.data || !saved.last?.receiptKey || !saved.opId) {
    try { sessionStorage.removeItem(TT_PENDING_KEY); } catch (_) {} return;
  }
  ttPendingEntry = saved; ttLastEntry = saved.last;
  ttExpirePendingCopy();
  if (Array.isArray(saved.rows) && Array.isArray(saved.fields)) {
    saved.rows.forEach(savedEvent => {
      const i = EVENTS.findIndex(e => e.name === savedEvent.name && e.type === savedEvent.type);
      if (i < 0) return;
      const container = document.getElementById("members_" + i);
      if (!container) return;
      container.replaceChildren();
      for (let n = 0; n < Math.min(100, savedEvent.count || 0); n++) addEntry(i);
      if (savedEvent.count) container.closest("details").open = true;
    });
    const controls = new Map(ttPendingControls().map(el => [ttPendingFieldKey(el), el]));
    saved.fields.forEach(field => {
      const el = controls.get(field.key);
      if (!el || el.type !== field.type) return;
      el.value = field.value; el.checked = field.checked;
      if (field.link) el._ttPlayerLink = field.link;
    });
    ttFormSync(); recalcTotal();
  }
  if (saved.signature !== JSON.stringify([EVENTS.map(e => [e.name, e.type]), FIELD_CFG])) ttPendingSummary(saved.data);
  ttLockPending(true);
  ttRefreshEntryRetry();
  // 再読込では受付確認だけを行い、申込を勝手に再送しない。
  if (!saved.reviewOnly) setTimeout(() => submitForm({ preventDefault() {}, receiptOnly: true }), 0);
}
// 申込の「同一性」を表す鍵。同じ内容の再送(二度押し・通信リトライ)はこれが一致し、
// サーバ側で1件として扱われる=重複登録が起きない。
//
// 申込内容の一部だけを拾ってはいけない。以前は 氏名・団体名・種目 だけを見ていたため、
// 参加区分を選び直した / ふりがなを直した / 弁当の数量を変えた だけの送り直しが
// 「同じ申込」と判定され、前回の内容のまま「受け付けました」と返っていた
// (申込者は直ったと思い、本部には古い内容が残る)。
// そこで送信内容そのものを鍵にする。毎回変わる値(Turnstileトークン)だけ除く。
function ttEntryBody(data) {
  var copy = {};
  Object.keys(data || {}).forEach(function (k) {
    if (k === "cf_turnstile_token" || k === "hp_url" || k === "submitted_at" || k === "receipt_key" || k === "duplicate_confirmation") return;
    copy[k] = data[k];
  });
  return JSON.stringify(copy);
}
function ttOpId(data) {
  const body = ttEntryBody(data);
  if (!ttLastEntry || ttLastEntry.body !== body) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const key = Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
    const secret = crypto.getRandomValues(new Uint8Array(32));
    ttLastEntry = { body, key, receiptKey: Array.from(secret, n => n.toString(16).padStart(2, "0")).join("") };
  }
  return ttLastEntry.key;
}

let ttDuplicateReview = null;

function ttDuplicateStatusUrl() {
  return "/entry/status?tournament=" + encodeURIComponent(TOURNAMENT_ID);
}
function ttDuplicateStatusLink() {
  const link = document.createElement("a");
  link.className = "duplicate-action";
  link.href = ttDuplicateStatusUrl();
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "申込番号で確認・修正する（別タブ）";
  return link;
}
function ttDuplicateIssues(review, data, targets) {
  const issues = review.fields.flatMap(({ row, slot, registered, repeated }) => {
    const entry = data.entries[row];
    if (!entry) return [];
    const name = slot === -1 ? entry.team_name : entry.members?.[slot] ||
      (slot === 1 ? entry.name2 : entry.name || entry.name1);
    if (!name) return [];
    const subject = slot === -1 ? "団体名" : "氏名";
    const detail = slot === -1 ? "・団体名" : Array.isArray(entry.members) ? "・メンバー" + (slot + 1)
      : (entry.name1 !== undefined || entry.name2 !== undefined) ? "・選手" + (slot + 1) : "";
    const reasons = [];
    if (repeated) reasons.push({ label: "今回の入力内で重複",
      text: "今回の入力内で、同じ種目の別の欄にも同じ" + subject + "が入力されています。二重入力なら、不要な行を削除するか入力を直してください。" });
    if (registered) reasons.push({ label: "受付済みの申込と" + subject + "が一致",
      text: "受付済みの申込と、同じ大会・同じ種目で" + subject + "が一致しました。" +
        (slot === -1 ? "" : "氏名だけで同じ選手とは判断できません。") });
    if (!reasons.length) reasons.push({ label: "重複の可能性", text: "同じ種目に重複の可能性があります。入力内容を確認してください。" });
    const target = targets[row];
    let field = slot === -1 ? target?.team : target?.inputs[slot];
    if (field?.type === "hidden") {
      const name = field.name;
      field = [...target.row.querySelectorAll("[data-join]")].find(el => el.dataset.join === name);
    }
    return [{ field, label: entry.event + "：" + name + "（明細" + (row + 1) + detail + "）",
      reasons, prior: !!registered || !repeated }];
  });
  if (review.applicant) issues.push({
    field: targets.length ? document.querySelector('#entryForm [name="contact_name"]') : null,
    label: "申込団体・申込者",
    reasons: [{ label: "受付済みの申込と団体名・申込者名が一致",
      text: "この大会に、入力した団体名と申込者名の両方が一致する申込があります。変更・追加は、控えの申込番号から行ってください。" }],
    prior: true,
  });
  return issues;
}
function ttFocusDuplicateField(field) {
  for (let el = field.parentElement; el; el = el.parentElement) if (el.tagName === "DETAILS") el.open = true;
  if (TT_WIZ) ttWizShow(field.closest("[data-wz]")?.dataset.wz === "1" ? 1 : 2);
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: "center" });
}
function ttSubmitLabel() {
  if (ttPendingEntry?.terminal) return "申込番号で確認";
  if (ttPendingEntry?.retryPastDeadline) return "受付結果を確認する";
  if (ttPendingEntry && !ttPendingEntry.reviewOnly) return ttPendingEntry.notFound ? "同じ内容で再送する" : "受付結果を確認する";
  return ttDuplicateReview ? "重複を確認する" : TT_ONE ? "入力内容を確認" : TT_WIZ ? "この内容で送信する" : "申込内容を送信";
}
function ttClearDuplicateReview() {
  if (!ttDuplicateReview) return;
  for (const { field, warningId } of ttDuplicateReview.issues) {
    if (!field || !warningId) continue;
    field.classList.remove("tt-dup-target");
    const remaining = (field.getAttribute("aria-describedby") || "").split(/\\s+/).filter(id => id && id !== warningId);
    if (remaining.length) field.setAttribute("aria-describedby", remaining.join(" "));
    else field.removeAttribute("aria-describedby");
  }
  ttDuplicateReview = null;
  document.body.classList.remove("duplicate-review");
  document.querySelectorAll("[data-duplicate-review]").forEach(el => el.remove());
  document.getElementById("submitBtn").textContent = ttSubmitLabel();
}
function ttConfirmDuplicate(result, targets, opId, data, restored) {
  ttClearDuplicateReview();
  const review = result.duplicate_review;
  if (!review || !result.duplicate_confirmation) { showDuplicateEntryMessage(result.error); return; }
  let sameForm = true;
  if (restored) {
    targets.length = 0;
    sameForm = ttEntryBody(gatherFormData(targets)) === ttEntryBody(data);
    if (!sameForm) targets.length = 0;
  }
  const issues = ttDuplicateIssues(review, data, targets);
  const firstField = issues.find(issue => issue.field)?.field;
  if (sameForm && issues.length) {
    ttDuplicateReview = { token: result.duplicate_confirmation, opId, issues, firstField };
    document.body.classList.add("duplicate-review");
  }
  if (!firstField) {
    // 前回送信の内容と現在の入力欄が違うときは、位置が同じでも別人の欄と結び付けない。
    const intro = sameForm ? "重複の可能性があります。入力を見直すか「重複を確認する」へ進んでください。"
      : "前回送信時の明細に重複の可能性があります。現在の入力内容を確認し直してください。";
    showDuplicateEntryMessage(issues.length ? intro + "\\n" + issues.map(issue =>
      issue.label + "：" + issue.reasons.map(reason => reason.label).join("／")).join("\\n") : result.error,
      !issues.length || issues.some(issue => issue.prior));
    return;
  }
  issues.forEach((issue, i) => {
    const field = issue.field;
    if (!field) return;
    field.classList.add("tt-dup-target");
    for (let el = field.parentElement; el; el = el.parentElement) if (el.tagName === "DETAILS") el.open = true;
    const warning = document.createElement("div");
    const title = document.createElement("strong");
    warning.className = "tt-dupwarn";
    warning.id = issue.warningId = "ttDuplicateWarning" + i;
    warning.setAttribute("data-duplicate-review", "");
    title.textContent = "未受付：重複の確認が必要です";
    warning.append(title, document.createTextNode(issue.reasons.map(reason => reason.text).join(" ")));
    if (issue.prior) warning.append(document.createElement("br"), ttDuplicateStatusLink());
    field.setAttribute("aria-describedby", [field.getAttribute("aria-describedby"), warning.id].filter(Boolean).join(" "));
    const join = field.dataset.join;
    const parts = join && field.closest(".entry-row")?.querySelectorAll('[data-join="' + join + '"]');
    const last = parts && parts[parts.length - 1] || field;
    last.insertAdjacentElement("afterend", warning);
  });
  ttFocusDuplicateField(firstField);
}

async function ttEntryRequest(data, opId, url, timeoutMs = 25000) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller && setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8", "X-Op-Id": opId },
      body: JSON.stringify(data),
      signal: controller?.signal,
    });
    const result = await resp.json().catch(() => null);
    return { resp, result };
  } finally {
    clearTimeout(timer);
  }
}

async function ttCheckReceipt(data, opId, retries = 1) {
  const url = new URL(SUBMIT_URL, location.href); url.searchParams.set("review", "receipt");
  let last = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
    try {
      last = await ttEntryRequest(data, opId, url, 8000);
      if (last.resp.ok && ttHasReceiptProof(last.result, data.entries.length)) return last;
      if (last.resp.status === 429) return last;
      if ([403, 409, 410].includes(last.resp.status)) return last;
    } catch (_) { last = null; }
  }
  return last;
}
async function ttFreshCaptcha() {
  if (!document.querySelector(".cf-turnstile") || !window.turnstile) return "";
  window.turnstile.reset();
  for (let i = 0; i < 100; i++) {
    const token = document.querySelector('[name="cf-turnstile-response"]')?.value;
    if (token) return token;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return "";
}
function ttPendingMessage(lookup) {
  ttSetEntryRetry(lookup);
  if (ttPendingEntry && [403, 409, 410].includes(lookup?.resp.status)) {
    ttPendingEntry.terminal = true;
    ttPendingSummary(ttPendingEntry.data);
  }
  if (ttPendingEntry) ttPendingEntry.notFound = lookup?.resp.ok && lookup.result?.receipt_state === "not_found";
  const pastDeadline = ttPendingEntry?.retryPastDeadline;
  const text = pastDeadline && !ttPendingEntry.terminal
    ? (ttPendingEntry.notFound ? "保存済みの申込は確認できませんでした。" : "再送できる時刻が申込締切を過ぎるため、再送は行いません。")
      + "入力は残っています。控えメールをご確認いただき、確認できない場合は大会事務局へご連絡ください。"
    : lookup?.resp.status === 429
    ? "操作が続いているため、少しお待ちください。受付結果はまだ確定できません。入力内容は保持しています。"
    : lookup?.result?.error || (ttPendingEntry?.notFound
    ? "受付はまだ確認できません。同じ内容で再送できます。入力内容は保持しています。"
    : "受付結果を確認できませんでした。入力内容は保持しています。通信が戻ったら「受付結果を確認する」を押してください。");
  ttSavePending();
  showMessage(text
    + (ttPendingEntry?.storageUnavailable ? " このブラウザーでは再読込後の入力復元ができないため、この画面を閉じないでください。" : ""), "err");
  if (pastDeadline) ttPendingSummary(ttPendingEntry.data);
  if (ttPendingEntry?.terminal || pastDeadline) {
    const link = document.createElement("a"); link.className = "ticket-link";
    link.href = "/entry/status?tournament=" + encodeURIComponent(TOURNAMENT_ID); link.target = "_blank"; link.rel = "noopener";
    link.textContent = "控えメールの申込番号で確認・修正する";
    document.getElementById("messageBox").append(link);
  }
  ttRefreshEntryRetry();
}

async function submitForm(e) {
  e.preventDefault();
  const btn = document.getElementById("submitBtn");
  if (ttPendingEntry?.retryAt > Date.now()) { ttRefreshEntryRetry(); return false; }
  if (btn.disabled) return false;
  if (ttPendingEntry?.terminal) { window.open("/entry/status?tournament=" + encodeURIComponent(TOURNAMENT_ID), "_blank", "noopener"); return false; }
  if (TT_WIZ && !ttWizValidateAll()) return false;
  const targets = [];
  const pending = ttPendingEntry;
  if (!pending && !ttValidateEntryNames()) return false;
  const needsReview = !pending || (pending.reviewOnly && !pending.retryPastDeadline);
  const data = pending ? { ...pending.data } : gatherFormData(targets);
  if (data.entries.length === 0) {
    showMessage("少なくとも 1 種目に 1名以上の参加者を登録してください。", "err");
    return false;
  }
  if (!pending) ttEntryMetrics?.start();
  const opId = pending ? pending.opId : ttOpId(data);
  data.receipt_key = ttLastEntry.receiptKey;
  if (ttDuplicateReview?.opId !== opId) ttClearDuplicateReview();
  const duplicateReview = ttDuplicateReview;
  const confirmation = duplicateReview?.token;
  const platform = SUBMIT_URL.includes("/submit-team-entry");
  btn.disabled = true;
  btn.classList.add("is-sending");
  btn.innerHTML = '<span class="btn-spinner" role="status" aria-label="送信中"></span>';

  try {
    let response;
    if (pending && !needsReview && platform) {
      showMessage("送信後の受付結果を確認しています。入力内容は残っています。", "ok");
      response = await ttCheckReceipt(data, opId);
      if (!response?.resp.ok || !ttHasReceiptProof(response.result, data.entries.length)) {
        if (e.receiptOnly || pending.retryPastDeadline || !response?.resp.ok || response.result?.receipt_state !== "not_found") { ttPendingMessage(response); return false; }
        if (pending.retryAt > Date.now()) { ttPendingMessage(response); return false; }
        data.cf_turnstile_token = await ttFreshCaptcha();
        response = null;
      }
    }
    if (needsReview && duplicateReview) {
      if (!await showConfirmModal(data, duplicateReview)) return false;
      if (ttDuplicateReview !== duplicateReview || ttEntryBody(gatherFormData()) !== ttEntryBody(data)) {
        ttClearDuplicateReview();
        showMessage("入力内容が変わりました。重複の確認をやり直してください。", "err");
        return false;
      }
    }
    if (needsReview && !confirmation && !TT_WIZ) {
      if (platform) {
        const previewUrl = new URL(SUBMIT_URL, location.href);
        previewUrl.searchParams.set("review", "duplicates");
        const preview = await ttEntryRequest(data, opId, previewUrl);
        if (preview.resp.status === 429) {
          ttKeepPending(data, opId);
          ttPendingEntry.reviewOnly = true;
          ttPendingMessage(preview);
          return false;
        }
        if (!pending && ttOpId(gatherFormData()) !== opId) {
          showMessage("入力内容が変わりました。もう一度、入力内容を確認してください。", "err");
          return false;
        }
        if (preview.result?.code === "duplicate_entry") {
          ttClearPending(true);
          ttConfirmDuplicate(preview.result, targets, opId, data, !!pending);
          return false;
        }
        if (!preview.resp.ok || !preview.result?.review_ok) {
          if (preview.resp.status >= 400 && preview.resp.status < 500) ttClearPending(true);
          showMessage(preview.result?.error || "申込内容を確認できませんでした。もう一度お試しください。", "err");
          return false;
        }
      }
      if (!await showConfirmModal(data)) {
        if (pending?.reviewOnly) ttClearPending(true);
        return false;
      }
    }
    // 確認画面を見ている間に認証トークンが更新される場合がある。
    if (needsReview) data.cf_turnstile_token = new FormData(document.getElementById("entryForm")).get("cf-turnstile-response") || "";
    if (confirmation) data.duplicate_confirmation = confirmation;
    if (!response) {
      if (platform) {
        ttKeepPending(data, opId);
        delete ttPendingEntry.reviewOnly;
        ttSavePending();
      }
      try { response = await ttEntryRequest(data, opId, SUBMIT_URL); }
      catch (err) {
        if (!platform) throw err;
      }
      if (platform && [429, 409, 410].includes(response?.resp.status)) { ttPendingMessage(response); return false; }
      if (platform && (!response || response.resp.status >= 500 || !response.result || response.result.captcha ||
          (response.resp.ok && !ttHasReceiptProof(response.result, data.entries.length)))) {
        showMessage("送信後の受付結果を確認しています。入力内容は残っています。", "ok");
        response = await ttCheckReceipt(data, opId, 3);
        if (!response?.resp.ok || !ttHasReceiptProof(response.result, data.entries.length)) { ttPendingMessage(response); return false; }
      }
    }
    const { resp, result } = response;
    if (resp.ok && result?.ok === true && (!platform || ttHasReceiptProof(result, data.entries.length))) {
      if (platform && result.receipt_state === "accepted" && result.applicant_token && !result.already_registered) {
        ttEntryMetrics?.complete();
      }
      ttClearPending();
      ttClearDuplicateReview();
      // ★ 送信成功 → LINE 共有用コピーカードを表示
      const summary = buildSummaryText(result.created_entries?.length ? {
        ...data, entries: result.created_entries, total_amount: result.total_amount, pricedOptions: result.options,
      } : data, true);
      // Phase4: 申込番号(トークン)。本人が後から /entry/status で申込内容を確認できる。
      const token = result.applicant_token || "";
      let appOrigin = ""; try { appOrigin = new URL(SUBMIT_URL).origin; } catch (_) {}
      // 申込番号をURLへ入れると履歴・アクセスログへ残るため、確認ページは番号入力式にする。
      const statusUrl = token ? appOrigin + "/entry/status?tournament=" + encodeURIComponent(TOURNAMENT_ID) : "";
      const tokenBlock = token ? (
        '<div class="ticket">' +
          '<div class="ticket-label">申込番号</div>' +
          '<div class="ticket-code">' + escapeHtml(token) + '</div>' +
          '<div class="ticket-note">申込内容の確認・修正に必要な番号です。第三者に伝えないでください。控えメールが届かなくても再申込は不要です。' +
            (statusUrl ? '' : '控えメールにも記載しています。') + '</div>' +
          (statusUrl ? '<a class="ticket-link" href="' + statusUrl + '" target="_blank" rel="noopener">申込内容を確認する →</a>' : '') +
        '</div>'
      ) : "";
      // 全件が重複(既に申込済み)で新規作成が無かった場合は、失敗と誤認させないよう明示する。
      const alreadyRegistered = !!result.already_registered || (result.entry_count === 0 && !token);
      const merged = !!result.merged && !alreadyRegistered;   // 既存申込へ追加併合
      const heading = alreadyRegistered ? 'この内容はすでに申込済みです'
        : merged ? '既存のお申込に追加しました' : '申込を受け付けました';
      const intro = alreadyRegistered
        ? '同じ内容の申込がすでに登録されています。最初に申込まれた際の<b>申込番号</b>(控えメール)でご確認ください。お心当たりがない場合や修正が必要な場合は大会本部までご連絡ください。'
        : merged
          ? '今回の追加分を、既存のお申込にまとめました。下記の<b>申込番号</b>で全種目をまとめて確認できます(以前の申込番号でも確認できます)。'
          : 'お申込ありがとうございます。メールが届かない場合に備え、下記の申込番号を控えてください。<br>お申込内容をLINE等で関係者と共有する場合は、下記をコピーしてご利用ください。';
      const card = document.createElement("div");
      card.className = "success-card";
      card.innerHTML =
        '<h3>' + heading + '</h3>' +
        (result.accepted_at ? '<p class="st-note">受付日時 ' + escapeHtml(new Date(result.accepted_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })) + '（日本時間）</p>' : '') +
        '<div style="text-align:center;font-size:13px;color:#14532d;line-height:1.7;">' + intro + '</div>' +
        tokenBlock +
        '<div class="summary-text" id="ttSummaryText">' + escapeHtml(summary) + '</div>' +
        '<button type="button" class="copy-btn" id="ttCopyBtn">クリップボードにコピー (LINE等で共有可)</button>' +
        '<div class="participant-fees" id="ttParticipantFees"></div>' +
        '<button type="button" class="copy-btn" id="ttNewBtn" ' +
          'style="margin-top:8px;background:#78716c;">新しく申込みする (リセット)</button>';
      document.getElementById("messageBox").innerHTML = "";
      document.getElementById("messageBox").appendChild(card);
      renderParticipantFees(document.getElementById("ttParticipantFees"), result.participant_fees);
      // フォームを隠す
      document.getElementById("entryForm").querySelectorAll(".form-section").forEach(s => s.style.display = "none");
      document.getElementById("submitBtn").style.display = "none";
      document.body.classList.add("wz-done");   // 3段の道しるべと操作バーを隠す
      // コピーボタン
      document.getElementById("ttCopyBtn").onclick = async function() {
        try {
          await navigator.clipboard.writeText(summary);
          this.textContent = "コピーしました";
          this.classList.add("copied");
          setTimeout(() => {
            this.textContent = "クリップボードにコピー (LINE等で共有可)";
            this.classList.remove("copied");
          }, 2500);
        } catch (e) {
          // フォールバック: textarea 経由で選択
          const ta = document.createElement("textarea");
          ta.value = summary; document.body.appendChild(ta);
          ta.select(); document.execCommand("copy"); ta.remove();
          this.textContent = "コピーしました";
        }
      };
      // 新規申込ボタン
      document.getElementById("ttNewBtn").onclick = function() {
        ttEntryMetrics?.reset();
        ttLastEntry = null;
        document.getElementById("entryForm").reset();
        document.getElementById("entryForm").querySelectorAll(".form-section").forEach(s => s.style.display = "");
        document.getElementById("submitBtn").style.display = "";
        document.getElementById("messageBox").innerHTML = "";
        document.body.classList.remove("wz-done");
        if (TT_WIZ) ttWizShow(1);
        renderEvents();
        recalcTotal();
        ttScrollTop();
      };
      ttScrollTop();
    } else {
      if (platform && (resp.status === 429 || resp.status >= 500)) {
        ttPendingMessage(response); return false;
      }
      ttClearPending(true);
      if (document.querySelector(".cf-turnstile")) {
        try { window.turnstile?.reset(); } catch (_) { /* 認証の再表示より申込結果の案内を優先する。 */ }
      }
      if (result?.code === "duplicate_entry") ttConfirmDuplicate(result, targets, opId, data, !!pending);
      else showMessage(result?.error
        ? "送信できませんでした: " + result.error
        : "受付できたか確認できませんでした。入力は残っています。控えを確認し、必要なら同じ内容で再送してください。", "err");
    }
  } catch (err) {
    if (ttPendingEntry) { ttPendingMessage(null); return false; }
    const aborted = err && err.name === "AbortError";
    showMessage(aborted
      ? "通信がタイムアウトしました。電波の良い場所で、もう一度「送信」ボタンを押してください。(入力内容は保持されています)"
      : "送信できませんでした。通信環境をご確認のうえ、もう一度お試しください。(" + ((err && err.message) || "network") + ")",
      "err");
  } finally {
    btn.classList.remove("is-sending");
    ttRefreshEntryRetry();
  }
  return false;
}

function ttHasReceiptProof(result, count) {
  return result?.ok === true && result.receipt_state === "accepted" && !!result.applicant_token && !!result.submission_id
    && count > 0 && result.entry_count === count && result.created_entries?.length === count
    && Array.isArray(result.entrant_ids) && result.entrant_ids.length === count
    && new Set(result.entrant_ids).size === count;
}
function showMessage(text, type) {
  const box = document.getElementById("messageBox");
  box.innerHTML = '<div class="message ' + type + '" role="' + (type === "err" ? "alert" : "status") + '">' + escapeHtml(text) + '</div>';
  window.scrollTo({ top: box.offsetTop - 100, behavior: "smooth" });
  if (type === "ok") {
    const notice = box.firstElementChild;
    setTimeout(() => notice?.remove(), 8000);
  }
}
function showDuplicateEntryMessage(text, includeFix = true) {
  showMessage(text, "err");
  if (includeFix) document.querySelector("#messageBox .message").append(document.createElement("br"), ttDuplicateStatusLink());
}

// 確認/完了の表示に切り替えた時、フォーム先頭へスクロールする。
function ttScrollTop() {
  try { window.scrollTo(0, 0); } catch (_) {}
}

// ══ 3段の申込: 連絡先 → 種目と選手 → 確認して送信(2026-11-24 オーナー承認) ══
// 段の切替は表示だけ(入力欄は消さない=戻っても入力が残る)。「次へ」で、その段の必須と形式を確かめる。
// 3段目が送信前の確認なので、従来の確認画面(showConfirmModal)は出さない。
// ══ 1画面の申込(2026-12-02 オーナー承認の見本): 連絡先とExcelを左、種目と選手を右に置き、合計と送信を下に固定する ══
// 段の切替は無い。入力欄は従来のまま(送信データの形も同じ)。確認画面(showConfirmModal)は従来どおり出す。
function ttOneBuild() {
  var form = document.getElementById("entryForm");
  if (!form) return;
  var secs = Array.prototype.slice.call(form.querySelectorAll(":scope > .form-section"));
  var contact = secs[0];
  var xl = document.getElementById("xlImport");
  var wrap = document.createElement("div");
  wrap.className = "one-cols";
  var a = document.createElement("div"); a.className = "one-a";
  var b = document.createElement("div"); b.className = "one-b";
  wrap.appendChild(a); wrap.appendChild(b);
  form.insertBefore(wrap, form.firstChild);
  // 直接入力が主役。Excelは「申込済みの方: 申込番号で追加・修正する」ボタンの横に、小さな専用エリアとして置く
  // (テンプレートのダウンロードと読み込み。機能・ID は従来のまま)
  if (contact) a.appendChild(contact);
  var editLink = document.querySelector("a.st-link");
  var editP = editLink ? editLink.closest("p") : null;
  if (xl && editP && editP.parentNode) {
    var top = document.createElement("div");
    top.className = "one-top";
    editP.parentNode.insertBefore(top, editP);
    top.appendChild(editP);
    var fold = document.createElement("details");
    var lb = document.createElement("summary");
    lb.textContent = "Excelで一括入力";
    fold.appendChild(lb);
    fold.appendChild(xl);
    top.appendChild(fold);
  } else if (xl) {
    a.appendChild(xl);
  }
  secs.forEach(function (sec) { if (sec !== contact) b.appendChild(sec); });
  // 入力欄に使い方を添える: 所属は団体戦以外で必須などの説明は、各欄のplaceholder/title側にある
  var bar = document.createElement("div");
  bar.id = "ttBar";
  bar.className = "one";
  bar.innerHTML = '<div class="in"><div class="sum"><span>参加料の合計</span><b id="ttSum">¥ 0</b></div><div class="sum-sub" id="ttSumSub" aria-live="polite"></div></div>';
  document.body.appendChild(bar);
  var sb = document.getElementById("submitBtn");
  if (sb) { sb.textContent = "入力内容を確認"; sb.setAttribute("form", "entryForm"); bar.querySelector(".in").appendChild(sb); }
  var amt = document.getElementById("totalAmount");
  var sum = document.getElementById("ttSum");
  var syncSum = function () { if (amt && sum) sum.textContent = "¥ " + amt.textContent; };
  if (amt && window.MutationObserver) new MutationObserver(syncSum).observe(amt, { childList: true, characterData: true, subtree: true });
  syncSum();
  document.body.classList.add("one");
  ttBulkInit();
}

// ── 選手名をまとめて入力(5名ぶん)。読み込んだExcelと同じ流し込み(ttApplyImport)を使う ──
var TT_BULK = null;
function ttBulkInit() {
  EVENTS.forEach(function (ev, idx) {
    if (ev.type === "team" || ev.full) return;
    var box = document.querySelector("#members_" + idx);
    var acts = box && box.parentNode.querySelector(".add-buttons");
    if (!acts) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-add btn-bulk-sheet";
    btn.textContent = "選手名をまとめて入力(5" + (ev.type === "doubles" ? "組" : "名") + "ぶん)";
    btn.addEventListener("click", function () { ttBulkOpen(idx, btn); });
    acts.insertBefore(btn, acts.firstChild);
    // 種目の見出しに「学年別」「年齢別」を出す(その種目だけ学年・生年月日・年齢が必須になるため)
    var sum = box.parentNode.querySelector("summary");
    var kind = ttEventKind(ev);
    if (sum && kind) {
      var tag = document.createElement("span");
      tag.className = "kind-tag";
      tag.textContent = kind;
      sum.insertBefore(tag, sum.querySelector(".fee-tag"));
    }
  });
}
// その種目の種類: 学年が必須なら「学年別」、年齢(生年月日)が必須なら「年齢別」
function ttEventKind(ev) {
  if (ev.age_check && (ev.age_check.mode === "birthdate" || ev.age_check.mode === "age")) return "年齢別";
  if (gradeStateFor(ev, ev.name) === "required") return "学年別";
  return "";
}
function ttBulkCols(ev) {
  var cols = [{ k: "name", l: "氏名", ph: "例: 釧路 太郎", req: true },
    { k: "furigana", l: flabel("furigana", "ふりがな"), ph: "例: くしろ たろう", req: true }];
  var pt = ptStateFor(ev.name);
  if (pt !== "hidden") cols.push({ k: "team", l: "所属", ph: "例: 釧路中学校", req: pt === "required" });
  var g = gradeStateFor(ev, ev.name);
  if (g !== "hidden") cols.push({ k: "grade", l: flabel("grade", "学年"), sel: TT_GRADES, req: g === "required" });
  if (ev.age_check && ev.age_check.mode === "birthdate" && AGE_ASOF) cols.push({ k: "birthdate", l: "生年月日", ph: "例: 1975/4/1", req: true });
  else if (ev.age_check && ev.age_check.mode === "age") cols.push({ k: "age", l: "年齢", ph: "例: 52", req: true });
  return cols;
}
function ttBulkField(inp, key) {
  return inp.closest(".bk-fields, .bk-side").querySelector('[data-k="' + key + '"]');
}
// 複数選手をまとめて入力する欄を開く。確定した行だけを現在の種目のフォームに反映する。
function ttBulkOpen(idx, trigger) {
  var ev = EVENTS[idx];
  var dbl = ev.type === "doubles";
  var base = ttBulkCols(ev);
  var splitFuri = ttNameSplit(ev.name) && fstFor(ev.name, "furigana") !== "hidden";
  var teamDefault = ((document.querySelector('input[name="team_name"]') || {}).value) || "";
  ttBulkClose();
  ttSugClose();
  var box = document.createElement("dialog"); box.className = "bulk-sheet";
  box.setAttribute("aria-labelledby", "bkTitle");
  box.setAttribute("aria-describedby", "bkHelp");
  var rows = 0;
  var cell = function (c, n, pre) {
    // ダブルスの選手2は空欄でも申し込める(ペア希望)ので、必須の表示は付けない
    if (pre === "p2." && c.req) c = Object.assign({}, c, { req: false });
    var label = escapeHtml((pre ? n + "組目 選手" + pre[1] : n + "行目") + " " + c.l);
    var f = c.sel
      ? '<select class="bk-in" data-k="' + c.k + '" aria-label="' + label + '"><option value="">' + escapeHtml(c.l) + (c.req ? "(必須)" : "") + '</option>' +
        c.sel.map(function (g) { return '<option value="' + g + '">' + g + '</option>'; }).join("") + '</select>'
      : '<input class="bk-in" type="text" data-k="' + c.k + '" placeholder="' + escapeHtml(c.l + (c.req ? "(必須) " : " ") + (c.ph || "")) + '" aria-label="' + label + '"' +
        (c.req ? ' aria-required="true"' : '') + (c.k === "name" ? ' autocomplete="off" data-bulk-player' : '') +
        (c.k === "team" && teamDefault ? ' value="' + escapeHtml(teamDefault) + '" data-sug-team="' + escapeHtml(teamDefault) + '"' : '') + ' />';
    return c.k === "name" ? '<div class="bk-name">' + f + '</div>' : f;
  };
  var addRows = function (n) {
    var html = "";
    for (var i = 0; i < n; i++) {
      rows++;
      if (dbl) {
        html += '<fieldset class="bk-row"><legend>' + rows + '組目</legend>' +
          [1, 2].map(function (p) { return '<div class="bk-side"><b>選手' + p + '</b>' + base.map(function (c) { return cell(c, rows, "p" + p + "."); }).join("") + '</div>'; }).join("") + '</fieldset>';
      } else {
        html += '<div class="bk-row"><b class="bk-n">' + rows + '</b><div class="bk-fields">' + base.map(function (c) { return cell(c, rows, ""); }).join("") + '</div></div>';
      }
    }
    box.querySelector(".bk-rows").insertAdjacentHTML("beforeend", html);
  };
  box.innerHTML = '<h3 id="bkTitle">選手名をまとめて入力</h3>' +
    '<p id="bkHelp" class="bk-help">' + escapeHtml(ev.name) + '。出場する方のふりがなは必須です。' +
    (TT_SUG.players ? '氏名は1文字から候補を探せます。' : '') +
    (dbl ? 'ペア希望の場合は選手2を空欄にしてください。' : '') + '</p>' +
    '<div class="bk-rows"></div><div class="bk-foot"><div id="bkMessage" class="bk-msg" role="alert"></div>' +
    '<button type="button" class="bk-ok">入力欄に入れる</button><button type="button" class="bk-more">5行ふやす</button><button type="button" class="bk-cancel">やめる</button></div>';
  document.body.appendChild(box);
  TT_BULK = { box: box, trigger: trigger };
  addRows(5);
  var msg = box.querySelector(".bk-msg");
  box.addEventListener("cancel", function (e) { e.preventDefault(); ttBulkClose(); });
  box.addEventListener("click", function (e) {
    if (e.target !== box) return;
    var r = box.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) ttBulkClose();
  });
  box.addEventListener("focusin", function (e) {
    if (TT_SUG.cur && e.target !== TT_SUG.cur.inp) ttSugClose();
  });
  box.addEventListener("keydown", ttSugKeydown);
  box.addEventListener("input", function (e) {
    var inp = e.target;
    inp.removeAttribute("aria-invalid"); inp.removeAttribute("aria-describedby");
    msg.textContent = "";
    if (!inp.hasAttribute("data-bulk-player")) return;
    if (inp._ttBulkPlayer && inp.value.trim() !== inp._ttBulkPlayer.name) {
      var furi = ttBulkField(inp, "furigana");
      if (furi.value === inp._ttBulkPlayer.furigana) furi.value = "";
      inp._ttBulkPlayer = null;
    }
    ttBulkField(inp, "furigana").setAttribute("aria-required", String(!!inp.value.trim()));
    if (e.isComposing) ttSugClose();
    else ttSugQueue(inp);
  });
  box.addEventListener("compositionend", function (e) { ttSugQueue(e.target); });
  box.querySelector(".bk-more").addEventListener("click", function () { addRows(5); });
  box.querySelector(".bk-cancel").addEventListener("click", ttBulkClose);
  box.querySelector(".bk-ok").addEventListener("click", function () {
    var recs = [];
    for (const [i, row] of Array.from(box.querySelectorAll(".bk-row")).entries()) {
      const slots = Array.from(row.querySelectorAll("[data-bulk-player]"), function (name) {
        var values = {}, fields = {};
        base.forEach(function (c) {
          fields[c.k] = ttBulkField(name, c.k);
          values[c.k] = fields[c.k].value.trim();
        });
        var used = base.some(c => values[c.k] && (c.k !== "team" || values.team !== fields.team.defaultValue.trim()));
        var picked = name._ttBulkPlayer;
        if (picked && values.name === picked.name && (!fields.team || values.team === picked.team)) values.selectedPlayer = picked;
        return { fields: fields, values: values, used: used };
      });
      if (slots.every(s => !s.used)) continue;
      const people = [];
      for (const [pi, slot] of slots.entries()) {
        if (pi === 1 && !slot.used) break;
        const missing = base.find(c => c.req && !slot.values[c.k]);
        const joined = splitFuri && slot.values.furigana.split(/[\\s　]+/).length < 2;
        if (missing || joined) {
          const bad = slot.fields[missing ? missing.k : "furigana"];
          const where = (i + 1) + (dbl ? "組目 選手" + (pi + 1) : "行目");
          msg.textContent = where + "の" + (missing ? missing.l + "を入力してください。" : flabel("furigana", "ふりがな") + "は姓と名の間を空けて入力してください。");
          bad.setAttribute("aria-invalid", "true"); bad.setAttribute("aria-describedby", "bkMessage"); bad.focus();
          return;
        }
        slot.values.bulkFurigana = true;
        people.push(slot.values);
      }
      recs.push(dbl ? { p1: people[0], p2: people[1] } : people[0]);
    }
    if (!recs.length) { msg.textContent = "氏名を1名以上書いてください"; return; }
    var r = ttApplyImport({ contact: {}, events: [{ name: ev.name, type: ev.type, rows: recs }] });
    ttBulkClose();
    if (r.miss && r.miss.length) showMessage(r.miss.join("、"), "err");
    var det = document.getElementById("members_" + idx);
    if (det) { try { det.scrollIntoView({ block: "start", behavior: "smooth" }); } catch (e) {} }
  });
  box.showModal();
}
function ttBulkClose() {
  if (!TT_BULK) return;
  var sheet = TT_BULK; TT_BULK = null;
  ttSugClose();
  sheet.box.close(); sheet.box.remove();
  if (sheet.trigger) sheet.trigger.focus({ preventScroll: true });
}

var TT_WIZ = null;
function ttWizBuild() {
  var form = document.getElementById("entryForm");
  if (!TT_WARD_OK()) return false;
  var secs = Array.prototype.slice.call(form.querySelectorAll(".form-section"));
  var contact = secs[0];
  var events = secs.filter(function (s) { return s.querySelector("#eventsContainer"); })[0];
  if (!contact || !events) return false;
  var xl = document.getElementById("xlImport");
  var link = document.querySelector("a.st-link");
  var linkP = link ? link.closest("p") : null;
  var noteP = document.querySelector("p.st-note");
  var tag = function (el, n) { if (el) el.setAttribute("data-wz", String(n)); };
  [contact, linkP, noteP, document.getElementById("xlTop")].forEach(function (el) { tag(el, 1); });
  [xl, events].forEach(function (el) { tag(el, 2); });
  secs.forEach(function (s) { if (s !== contact && s !== events) tag(s, 3); });
  Array.prototype.slice.call(form.querySelectorAll(".cf-turnstile")).forEach(function (el) { tag(el, 3); });
  tag(document.getElementById("messageBox"), 3);
  // 確認パネル(3段目の先頭)。入った時に作り直す
  var check = document.createElement("div");
  check.className = "form-section";
  check.id = "ttCheck";
  tag(check, 3);
  var first3 = form.querySelector('.form-section[data-wz="3"]');
  form.insertBefore(check, first3 || document.getElementById("messageBox"));
  form.noValidate = true;   // 検査は段ごとに自前で行う(隠れた段の欄で送信が止まらないように)

  var names = ["連絡先", "種目と選手", "確認して送信"];
  var ol = document.createElement("ol");
  ol.id = "ttSteps";
  ol.setAttribute("aria-label", "申込の手順");
  names.forEach(function (t, i) {
    var li = document.createElement("li");
    var b = document.createElement("button");
    b.type = "button";
    b.innerHTML = "<b>" + (i + 1) + "</b>" + t;
    b.addEventListener("click", function () { ttWizTo(i + 1); });
    li.appendChild(b); ol.appendChild(li);
  });
  var anchor = xl || form;
  anchor.parentNode.insertBefore(ol, linkP || anchor);

  var bar = document.createElement("div");
  bar.id = "ttBar";
  bar.innerHTML = '<div id="ttStepMsg" role="alert"></div><div class="in"><button type="button" id="ttBack">戻る</button>' +
    '<button type="button" id="ttNext"></button><div class="sum"><span>参加料の合計</span><b id="ttSum">¥ 0</b></div></div>';
  document.body.appendChild(bar);
  var sb = document.getElementById("submitBtn");
  if (sb) { sb.textContent = "この内容で送信する"; sb.setAttribute("form", "entryForm"); bar.querySelector(".in").insertBefore(sb, bar.querySelector(".sum")); }
  document.getElementById("ttBack").addEventListener("click", function () { ttWizTo(TT_WIZ.cur - 1); });
  document.getElementById("ttNext").addEventListener("click", function () { ttWizTo(TT_WIZ.cur + 1); });
  var amt = document.getElementById("totalAmount");
  var sum = document.getElementById("ttSum");
  var syncSum = function () { if (amt && sum) sum.textContent = "¥ " + amt.textContent; };
  if (amt && window.MutationObserver) new MutationObserver(syncSum).observe(amt, { childList: true, characterData: true, subtree: true });
  syncSum();
  document.body.classList.add("wz");
  TT_WIZ = { cur: 1, form: form, names: names, ol: ol, check: check };
  ttWizShow(1);
  return true;
}
function TT_WARD_OK() { return typeof TT_WIZARD !== "undefined" && TT_WIZARD && document.getElementById("entryForm"); }
function ttWizShow(n) {
  var W = TT_WIZ;
  W.cur = n;
  Array.prototype.slice.call(document.querySelectorAll("[data-wz]")).forEach(function (el) {
    el.classList.toggle("wz-on", el.getAttribute("data-wz") === String(n));
  });
  [1, 2, 3].forEach(function (k) { document.body.classList.toggle("wz-s" + k, k === n); });
  Array.prototype.slice.call(W.ol.children).forEach(function (li, i) {
    li.classList.toggle("cur", i + 1 === n);
    li.classList.toggle("done", i + 1 < n);
    var b = li.firstChild;
    if (i + 1 === n) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
  });
  var next = document.getElementById("ttNext");
  if (next) next.textContent = n === 1 ? "次へ: 種目と選手" : "次へ: 確認する";
  var msg = document.getElementById("ttStepMsg");
  if (msg) msg.textContent = "";
  if (n === 3) ttWizBuildCheck();
  ttScrollTop();
}
// その段の必須・形式を確かめる。問題があれば、その欄へ移して知らせ、false を返す
function ttWizCheck(n, quiet) {
  var W = TT_WIZ;
  var scope = Array.prototype.slice.call(W.form.querySelectorAll('[data-wz="' + n + '"]'));
  var bad = null;
  scope.forEach(function (box) {
    if (bad) return;
    var els = Array.prototype.slice.call(box.querySelectorAll("input,select,textarea")).filter(function (el) { return !el.disabled && el.type !== "hidden" && el.name !== "hp_url"; });
    for (var i = 0; i < els.length; i++) { if (!els[i].checkValidity()) { bad = els[i]; break; } }
  });
  if (bad) {
    if (quiet) return false;
    if (W.cur !== n) ttWizShow(n);
    try { bad.scrollIntoView({ block: "center" }); bad.focus(); bad.reportValidity(); } catch (e) {}
    ttWizMsg("入力が足りない欄があります。赤く知らせている欄を直してください。");
    return false;
  }
  if (n === 2) {
    var picked = 0;
    try { picked = gatherFormData().entries.length; } catch (e) { picked = 0; }
    if (!picked) {
      if (!quiet) {
        if (W.cur !== n) ttWizShow(n);
        ttWizMsg("少なくとも1つの種目に、選手を1人以上入れてください。");
        var ec = document.getElementById("eventsContainer");
        if (ec) ec.scrollIntoView({ block: "start" });
      }
      return false;
    }
  }
  return true;
}
function ttWizMsg(t) { var m = document.getElementById("ttStepMsg"); if (m) m.textContent = t || ""; }
// 段を移る。先へ進むときは、いまの段から順に確かめる
function ttWizTo(k) {
  var W = TT_WIZ;
  if (!W || k < 1 || k > 3) return;
  if (k > W.cur) {
    for (var n = W.cur; n < k; n++) { if (!ttWizCheck(n)) return; }
  }
  ttWizShow(k);
}
// 送信の直前: 全部の段を確かめる(問題があればその段へ戻る)。問題なしなら true
function ttWizValidateAll() {
  for (var n = 1; n <= 3; n++) { if (!ttWizCheck(n)) return false; }
  return true;
}
function ttWizBuildCheck() {
  var W = TT_WIZ, data;
  try { data = gatherFormData(); } catch (e) { return; }
  var money = function (v) { return "¥" + (v || 0).toLocaleString("ja-JP"); };
  var byEv = {}, order = [];
  data.entries.forEach(function (e) {
    if (!byEv[e.event]) { byEv[e.event] = []; order.push(e.event); }
    byEv[e.event].push(e);
  });
  var rows = order.map(function (ev) {
    var list = byEv[ev], fee = 0, who = [];
    list.forEach(function (e) {
      fee += e.fee || 0;
      if (e.type === "team") who.push((e.team_name || "") + (e.members && e.members.length ? "(" + e.members.join("、") + ")" : ""));
      else if (e.type === "doubles") who.push((e.name1 || "") + " / " + (e.name2 || "(空欄・ペア希望)"));
      else who.push(e.name || "");
    });
    var unit = list[0].type === "team" ? "チーム" : list[0].type === "doubles" ? "組" : "人";
    return '<div class="ck-ev"><span>' + escapeHtml(ev) + '<small>' + escapeHtml(who.join("、")) + '</small></span><span class="amt">' + list.length + unit + " " + money(fee) + '</span></div>';
  }).join("");
  var opts = (ENTRY_OPTIONS || []).map(function (o) {
    var n = (data.options || {})[o.key] || 0;
    return n ? '<div class="ck-ev"><span>' + escapeHtml(o.label) + '</span><span class="amt">' + n + escapeHtml(o.unit || "") + " " + money((o.price || 0) * n) + '</span></div>' : "";
  }).join("");
  var dt = function (k, v) { return v ? "<dt>" + k + "</dt><dd>" + escapeHtml(v) + "</dd>" : ""; };
  W.check.innerHTML =
    '<h2><span class="en" aria-hidden="true">CHECK</span>申込の内容</h2>' +
    '<p class="ck-warn"><b>まだ申込は終わっていません。</b>内容を確かめて、画面の下の「この内容で送信する」を押してください。</p>' +
    '<div class="ck-head"><b>連絡先</b><button type="button" class="ck-edit" data-go="1">直す</button></div>' +
    "<dl>" + dt("団体名", data.team_name) + dt("申込者", data.contact_name) + dt("電話番号", data.contact_tel) + dt("メール", data.contact_email) +
    dt("引率顧問", data.supervisor) + dt("顧問", data.advisor) + dt("コーチ", data.coach) + "</dl>" +
    '<div class="ck-head"><b>種目と選手</b><button type="button" class="ck-edit" data-go="2">直す</button></div>' +
    (rows || '<p class="ck-warn">出場する種目がまだありません。「直す」で入れてください。</p>') + opts;
  Array.prototype.slice.call(W.check.querySelectorAll(".ck-edit")).forEach(function (b) {
    b.addEventListener("click", function () { ttWizShow(parseInt(b.getAttribute("data-go"), 10)); });
  });
}

// ══ 道しるべ(見本案2・2026-07-27 承認): 行程レールと残り必須の表示 ══
// 目的は「いま何を書いていて、あと何が要るか」を常に見せること。
var TT_RAIL = null;
function ttBuildRail() {
  var form = document.getElementById("entryForm");
  if (!form || document.getElementById("ttRail")) return;
  var secs = Array.prototype.slice.call(form.querySelectorAll(".form-section"));
  if (secs.length < 2) return;
  var submitBtn = document.getElementById("submitBtn");
  var submitSec = submitBtn && submitBtn.closest(".form-section");
  var groups = [
    { label: "連絡先", secs: [secs[0]] },
    { label: "種目・選手", secs: secs.filter(function (s) { return s.querySelector("#eventsContainer"); }) },
    { label: "確認事項", secs: secs.filter(function (s, i) { return i > 0 && !s.querySelector("#eventsContainer") && s !== submitSec; }) },
    { label: "送信", secs: submitSec ? [submitSec] : (submitBtn ? [submitBtn] : []), isSubmit: true },
  ].filter(function (g) { return g.secs.length; });
  if (groups.length < 2) return;

  var reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  var rail = document.createElement("div");
  rail.id = "ttRail";
  rail.setAttribute("role", "navigation");
  rail.setAttribute("aria-label", "入力の進み具合");
  groups.forEach(function (g) {
    var el = document.createElement("button");
    el.type = "button";
    el.className = "step";
    el.appendChild(document.createTextNode(g.label));
    var st = document.createElement("span");
    st.className = "st";
    st.textContent = "未入力";
    el.appendChild(st);
    el.addEventListener("click", function () {
      g.secs[0].scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
    });
    g.el = el; g.stEl = st;
    rail.appendChild(el);
  });
  var bar = document.createElement("div");
  bar.className = "bar";
  bar.style.width = (100 / groups.length) + "%";
  rail.appendChild(bar);
  form.parentNode.insertBefore(rail, form);

  var remain = document.createElement("div");
  remain.id = "ttRemain";
  document.body.appendChild(remain);

  var current = -1;
  function setCurrent(i) {
    if (current === i) return;
    current = i;
    groups.forEach(function (g, j) { g.el.classList.toggle("cur", j === i); });
    bar.style.transform = "translateX(" + (i * 100) + "%)";
  }
  // 現在地の追従は IntersectionObserver で行う(scrollイベントは使わない)。
  // 送信ボタンは画面下端に来ても判定帯に入らないことがあるため、最下部到達で最終工程に送る。
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      if (!e.isIntersecting) return;
      groups.forEach(function (g, i) { if (g.secs.indexOf(e.target) >= 0) setCurrent(i); });
    });
  }, { rootMargin: "-35% 0px -55% 0px" });
  groups.forEach(function (g) { g.secs.forEach(function (s) { io.observe(s); }); });
  setCurrent(0);

  TT_RAIL = { groups: groups, remain: remain, setCurrent: setCurrent };
  ttRailUpdate();
}
// 表示中の必須欄だけを数える(表示条件で隠れた欄・未記入行の解除済み必須は数えない)。
function ttRailReqs(root) {
  return Array.prototype.slice.call(root.querySelectorAll("[required]")).filter(function (el) {
    return !el.disabled && el.offsetParent !== null;
  });
}
function ttRailFilled(el) {
  if (el.type === "checkbox") return el.checked;
  return String(el.value || "").trim() !== "";
}
function ttRailUpdate() {
  if (!TT_RAIL) return;
  // left は「まだ埋まっていない入力欄の数」だけを数える。
  // 出場種目の選択は「欄を埋める」ことではないので、ここに足し込むと画面の数字が実際と食い違う
  // (欄は4つしか無いのに「あと5項目」と出て、5つ目を探させてしまう)。別の条件として扱う。
  var left = 0;
  var picked = 0;
  try { picked = gatherFormData().entries.length; } catch (e) { picked = 0; }
  var needEvent = picked === 0;
  TT_RAIL.groups.forEach(function (g) {
    if (g.isSubmit) return;
    var reqs = [];
    g.secs.forEach(function (s) { reqs = reqs.concat(ttRailReqs(s)); });
    var n = reqs.filter(function (el) { return !ttRailFilled(el); }).length;
    left += n;
    var isEvents = g.secs.some(function (s) { return s.querySelector && s.querySelector("#eventsContainer"); });
    if (isEvents) {
      // 未記入の行は必須が外れているため、欄の数では「任意」に見えてしまう。件数で見る。
      if (needEvent) { g.stEl.textContent = "未選択"; g.el.classList.remove("done"); }
      else if (n === 0) { g.stEl.textContent = picked + "件 済"; g.el.classList.add("done"); }
      else { g.stEl.textContent = "あと" + n; g.el.classList.remove("done"); }
      return;
    }
    if (!reqs.length) { g.stEl.textContent = "任意"; g.el.classList.remove("done"); }
    else if (n === 0) { g.stEl.textContent = "済"; g.el.classList.add("done"); }
    else { g.stEl.textContent = "あと" + n; g.el.classList.remove("done"); }
  });
  var ready = left === 0 && !needEvent;
  TT_RAIL.groups.forEach(function (g) {
    if (!g.isSubmit) return;
    g.stEl.textContent = ready ? "できます" : "準備中";
    g.el.classList.toggle("done", ready);
  });
  TT_RAIL.remain.className = ready ? "ok" : "";
  // 「あと何をすればよいか」を、欄の数と種目の選択に分けて言う。
  TT_RAIL.remain.textContent = ready ? "送信できます"
    : left === 0 ? "出場種目を選んでください"
    : needEvent ? "必須があと" + left + "項目 ・ 出場種目 未選択"
    : "必須があと" + left + "項目";
}

// 表示条件つき項目の連動 + 未記入行の必須解除(入力のたびに評価し直す。件数は高々数十なので全走査で足りる)
function ttFormSync() { ttWhenSync(); ttSyncRowRequired(); ttRailUpdate(); ttPlayerLinksSync(); }

// ── Excelで一括入力: 読み取り結果をフォームの入力欄へ流し込む(送信はいつもの手順) ──
function ttXq(row, name) { return row.querySelector('[name="' + name + '"]'); }
function ttXset(el, v) {
  if (!el) return false;
  v = String(v == null ? "" : v).trim();
  if (el.tagName === "SELECT") {
    var hit = null;
    Array.prototype.forEach.call(el.options, function (o) {
      if (!hit && o.value && (o.value === v || o.text === v || o.text.replace("支部", "") === v.replace("支部", ""))) hit = o;
    });
    if (!hit) return false;
    el.value = hit.value;
  } else {
    el.value = v;
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
function ttXdigits(v) {
  return String(v || "").replace(/[０-９]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xFEE0); });
}
function ttXgrade(v) {
  v = ttXdigits(v).replace(/[ 　]/g, "");
  if (v === "一般" || v === "社会人") return "一般";
  var m = v.match(/^(小|中|高)[^0-9]*([0-9])/);
  return m ? m[1] + m[2] : v;
}
function ttXgender(v) {
  v = String(v || "").trim();
  if (/^(男|M|m|male)/.test(v)) return "男";
  if (/^(女|F|f|female)/.test(v)) return "女";
  return v;
}
function ttXdate(v) {
  var p = ttXdigits(v).split(/[^0-9]+/).filter(Boolean);
  if (p.length < 3 || p[0].length !== 4) return "";
  return p[0] + "-" + ("0" + p[1]).slice(-2) + "-" + ("0" + p[2]).slice(-2);
}
function ttXname(row, target, s1, s2, v, miss, label) {
  if (!v) return;
  var a = ttXq(row, s1);
  if (a) {
    var parts = String(v).replace(/　/g, " ").split(" ").filter(Boolean);
    ttXset(a, parts[0] || "");
    ttXset(ttXq(row, s2), parts.slice(1).join(" "));
    if (parts.length < 2) miss.push(label + "「" + v + "」は姓と名の間に空白がないため、姓の欄に入れました");
    ttJoin(a);
  } else {
    ttXset(ttXq(row, target), v);
  }
}
function ttXperson(row, base, nameT, s1, s2, teamName, p, miss, label) {
  ttXname(row, nameT, s1, s2, p.name, miss, label);
  if (p.team) ttXset(ttXq(row, teamName), p.team);
  if (p.bulkFurigana) {
    var furi = ttXq(row, base + "_furi");
    if (!furi) {
      // 大会設定で非表示のときも、まとめ入力で確認した読みを申込欄で編集・送信できるようにする。
      var grid = ttXq(row, nameT).closest(".entry-grid");
      var furiLabel = escapeHtml(flabel("furigana", "ふりがな"));
      grid.insertAdjacentHTML("beforeend", '<input type="text" name="' + base + '_furi" placeholder="' + furiLabel + ' (必須)" aria-label="' + furiLabel + '" data-req-orig="1" />');
    } else if (furi.type === "hidden") {
      row.querySelectorAll('[data-join="' + furi.name + '"]').forEach(el => el.setAttribute("data-req-orig", "1"));
    } else {
      furi.setAttribute("data-req-orig", "1");
    }
  }
  if (p.furigana) ttXname(row, base + "_furi", base + "_fsei", base + "_fmei", p.furigana, [], label);
  if (p.selectedPlayer && ttNameSpaceKey(ttSugQuery(ttXq(row, nameT))) === ttNameSpaceKey(p.name)) ttPlayerLinkPick(ttXq(row, nameT), p.selectedPlayer);
  if (p.grade && !ttXset(ttXq(row, base + "_grade"), ttXgrade(p.grade))) miss.push(label + "の学年「" + p.grade + "」");
  if (p.birthdate) {
    var d = ttXdate(p.birthdate), el = ttXq(row, base + "_bdate");
    if (d && el) { ttXset(el, d); if (typeof ttUpdateAge === "function") ttUpdateAge(el); }
    else if (el) miss.push(label + "の生年月日「" + p.birthdate + "」");
  }
  if (p.age) ttXset(ttXq(row, base + "_age"), ttXdigits(p.age).replace(/[^0-9]/g, ""));
  if (p.gender && !ttXset(ttXq(row, base + "_pgender"), ttXgender(p.gender))) miss.push(label + "の性別「" + p.gender + "」");
  if (p.region && !ttXset(ttXq(row, base + "_region"), p.region)) miss.push(label + "の支部「" + p.region + "」");
  if (p.first_time) {
    var want = p.first_time.indexOf("初") >= 0 ? "初めて" : "出場したことがある";
    var r = row.querySelector('input[name="' + base + '_first"][value="' + want + '"]');
    if (r) { r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); }
  }
  if (p.zendo_intent) {
    var wz = /^(あり|有|はい|○|する|出場する)/.test(String(p.zendo_intent).trim()) ? "あり" : "なし";
    var rz = row.querySelector('input[name="' + base + '_zendo"][value="' + wz + '"]');
    if (rz) { rz.checked = true; rz.dispatchEvent(new Event("change", { bubbles: true })); }
  }
  Object.keys(p.custom || {}).forEach(function (k) {
    var el = ttXq(row, base + "_cust_" + k), v = p.custom[k];
    if (!el) return;
    if (el.type === "checkbox") { el.checked = !/^(いいえ|なし|無|0|×)$/.test(String(v).trim()); el.dispatchEvent(new Event("change", { bubbles: true })); }
    else if (!ttXset(el, v)) miss.push(label + "の" + k + "「" + v + "」");
  });
}
function ttXdivision(row, v, miss, label) {
  if (!v) return;
  var hit = null;
  row.querySelectorAll(".div-seg input").forEach(function (r) {
    if (!hit && (r.getAttribute("data-label") === v || r.value === v)) hit = r;
  });
  if (hit) { hit.checked = true; hit.dispatchEvent(new Event("change", { bubbles: true })); }
  else miss.push(label + "の参加区分「" + v + "」");
}
function ttXnextRow(idx) {
  var c = document.getElementById("members_" + idx);
  if (!c) return null;
  var free = Array.prototype.filter.call(c.children, function (r) { return !ttRowIsUsed(r); });
  if (free.length) return free[0];
  addEntry(idx);
  return c.lastElementChild;
}
function ttApplyImport(data) {
  var miss = [], count = 0, evCount = 0;
  var c = data.contact || {};
  Object.keys(c).forEach(function (k) { ttXset(document.querySelector('#entryForm [name="' + k + '"]'), c[k]); });
  (data.events || []).forEach(function (ie) {
    var idx = EVENTS.findIndex(function (e) { return e.name === ie.name; });
    if (idx < 0 || !document.getElementById("members_" + idx)) return;
    // 読み込んだ種目だけ開く(たたんだ種目に入れても見えないため)
    var blk = document.getElementById("members_" + idx).closest("details");
    if (blk) blk.open = true;
    evCount++;
    (ie.rows || []).forEach(function (rec, i) {
      var row = ttXnextRow(idx);
      if (!row) return;
      var label = ie.name + " " + (i + 1) + "行目";
      if (ie.type === "team") {
        var tn = row.querySelector('input[name$="_name"]');
        var base = tn ? tn.name.slice(0, -5) : "";
        ttXset(tn, rec.team_name);
        (rec.members || []).forEach(function (m, k) {
          var input = ttXq(row, base + "_m" + k);
          ttXset(input, m);
          if (rec.selectedMembers?.[k]) ttPlayerLinkPick(input, rec.selectedMembers[k]);
        });
      } else if (ie.type === "doubles") {
        var n1 = row.querySelector('input[name$="_n1"]');
        var b = n1 ? n1.name.slice(0, -3) : "";
        [1, 2].forEach(function (n) {
          ttXperson(row, b + "_" + n, b + "_n" + n, b + "_ns" + n, b + "_nm" + n, b + "_t" + n, rec["p" + n] || {}, miss, label + " 選手" + n);
        });
      } else {
        var nm = row.querySelector('input[name$="_name"]');
        var sb = nm ? nm.name.slice(0, -5) : "";
        ttXperson(row, sb, sb + "_name", sb + "_nsei", sb + "_nmei", sb + "_team", rec, miss, label);
      }
      ttXdivision(row, rec.division, miss, label);
      count++;
    });
  });
  ttFormSync();
  recalcTotal();
  return { count: count, evCount: evCount, miss: miss };
}
function ttReviewImportedPlayers(data) {
  var matches = [];
  function add(label, name, candidates, pick) {
    if (candidates && candidates.length) matches.push({ label, name, candidates, pick });
  }
  (data.events || []).forEach(function (event) {
    event.rows.forEach(function (row, index) {
      var label = event.name + " " + (index + 1) + "行目";
      if (event.type === "team") {
        row.members.forEach(function (name, i) {
          add(label + " メンバー" + (i + 1), name, row.memberCandidates?.[i], function (candidate) {
            row.members[i] = candidate.name;
            (row.selectedMembers ||= {})[i] = candidate;
          });
        });
      } else {
        var people = event.type === "doubles" ? [row.p1, row.p2] : [row];
        people.forEach(function (p, i) {
          add(label + (people.length > 1 ? " 選手" + (i + 1) : ""), p.name, p.candidates, function (candidate) {
            if (/\\s/u.test(candidate.name) || !/\\s/u.test(p.name)) p.name = candidate.name;
            p.team ||= candidate.team;
            p.furigana ||= candidate.furigana;
            p.selectedPlayer = candidate;
          });
        });
      }
    });
  });
  if (!matches.length) return Promise.resolve();
  return new Promise(function (resolve) {
    ttSugClose();
    var dialog = document.createElement("dialog");
    dialog.className = "bulk-sheet import-review";
    dialog.setAttribute("aria-labelledby", "importReviewTitle");
    dialog.innerHTML = '<h3 id="importReviewTitle">この選手で合っていますか？</h3>' +
      '<p class="bk-help">氏名の空白をそろえて照合しました。所属と読みを確認し、ご本人の場合だけ選んでください。</p>';
    var selectors = matches.map(function (match) {
      var label = document.createElement("label");
      label.textContent = match.label + "　" + match.name;
      var select = document.createElement("select");
      select.add(new Option("入力のまま取り込む", ""));
      var labels = match.candidates.map(c => [c.name, c.furigana, c.team || "所属未登録"].filter(Boolean).join(" ／ "));
      match.candidates.forEach(function (candidate, i) {
        var ambiguous = labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i]);
        var hint = ambiguous ? "（区別できない候補）" : candidate.can_link ? "" : "（所属を確認してください）";
        var display = [candidate.name, candidate.furigana, candidate.team_label || candidate.team || "所属未登録"].filter(Boolean).join(" ／ ");
        var option = new Option(display + hint, String(i));
        option.disabled = ambiguous || !candidate.can_link;
        select.add(option);
      });
      label.append(select);
      dialog.append(label);
      return select;
    });
    var actions = document.createElement("div");
    actions.className = "bk-foot";
    actions.innerHTML = '<button type="button" class="bk-ok">選んだ候補で取り込む</button>' +
      '<button type="button" class="bk-cancel">候補を選ばず取り込む</button>';
    actions.querySelector(".bk-ok").onclick = function () {
      selectors.forEach(function (select, i) {
        if (select.value !== "" && !select.selectedOptions[0].disabled) matches[i].pick(matches[i].candidates[Number(select.value)]);
      });
      dialog.close();
    };
    actions.querySelector(".bk-cancel").onclick = function () { dialog.close(); };
    dialog.append(actions);
    dialog.addEventListener("close", function () { dialog.remove(); resolve(); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

function ttImportExcel(inp) {
  var f = inp.files && inp.files[0];
  var box = document.getElementById("xlResult");
  var show = function (ok, text) { box.hidden = false; box.className = "xl-result " + (ok ? "ok" : "ng"); box.textContent = text; };
  if (!f) return;
  if (f.size > 1024 * 1024) { show(false, "ファイルが大きすぎます(1MBまで)。"); inp.value = ""; return; }
  show(true, "読み込んでいます…");
  var rd = new FileReader();
  rd.onload = async function () {
    if (!TT_SUG.ticket || Date.now() - TT_SUG.ticketAt > 25 * 60 * 1000) await ttSugFetchTicket();
    fetch(SUBMIT_URL.replace(/submit-team-entry$/, "entry-template/read"), {
      method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8", "X-Suggest-Ticket": TT_SUG.ticket },
      body: JSON.stringify({ file: String(rd.result || "") }),
    }).then(function (r) { return r.json().catch(function () { return { error: "読み取りに失敗しました" }; }); })
      .then(async function (d) {
        inp.value = "";
        if (!d || d.error) { show(false, (d && d.error) || "読み取りに失敗しました"); return; }
        await ttReviewImportedPlayers(d);
        var res = ttApplyImport(d);
        if (res.count || Object.keys(d.contact || {}).length) ttEntryMetrics?.start();
        var lines = [];
        if (!res.count && !Object.keys(d.contact || {}).length) lines.push("読み込める記入がありませんでした。テンプレートに記入してから読み込んでください。");
        else lines.push(res.evCount + "種目・" + res.count + "件を入力欄に入れました。内容を確かめてから「申込内容を送信」を押してください。");
        (d.warnings || []).forEach(function (w) { lines.push(w); });
        if (res.miss.length) lines.push("次の値は選択肢に合わないため入れていません。フォームで選び直してください:\\n・" + res.miss.slice(0, 12).join("\\n・") + (res.miss.length > 12 ? "\\n・ほか" + (res.miss.length - 12) + "件" : ""));
        show(res.count > 0 && !res.miss.length, lines.join("\\n"));
      })
      .catch(function () { inp.value = ""; show(false, "通信できませんでした。電波の良い場所でもう一度お試しください。"); });
  };
  rd.onerror = function () { show(false, "ファイルを開けませんでした。"); };
  rd.readAsDataURL(f);
}
document.getElementById("entryForm").addEventListener("input", ttFormSync);
document.getElementById("entryForm").addEventListener("change", ttFormSync);

// ══ 入力補助: チーム名・選手名の候補(任意) ══
// 候補は選ぶ前の「ヒント」で、無視して自由に入力できる(所属を自由に決められる大会がある)。
// 選手名の候補は氏名・ふりがな・所属。選ぶと、氏名・ふりがなと所属が入る(所属は後から消す・直すのも自由)。学年などは出さない/入れない。候補が出ない環境でも入力は普通にできる。
var TT_SUG = { base: SUBMIT_URL.replace(/submit-team-entry$/, ""), ticket: "", players: false, seq: 0, timer: null, box: null, cur: null, items: [], idx: -1 };
function ttNameSpaceKey(name) { return String(name || "").replace(/\\s+/g, ""); }
function ttSugFetchTicket() {
  return fetch(TT_SUG.base + "suggest-ticket", { method: "POST" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) { if (j && j.ticket) { TT_SUG.ticket = j.ticket; TT_SUG.ticketAt = Date.now(); TT_SUG.players = !!j.players; ttPlayerLinksSync(); } return !!(j && j.ticket); })
    .catch(function () { return false; });
}
// 入力欄の種類: "team"(所属・チーム名)/ "player"(氏名)/ ""(対象外)
function ttSugKind(inp) {
  if (!inp || inp.tagName !== "INPUT" || (inp.type && inp.type !== "text")) return "";
  if (inp.getAttribute("data-bulk-player") !== null) return "player";
  var n = inp.name || "";
  var join = inp.getAttribute("data-join") || "";
  if (join) return /(_name|_n[12])$/.test(join) ? "player" : "";
  if (n === "team_name" || /_team$/.test(n) || /_t[12]$/.test(n) || /^ev\\d+_team\\d+_name$/.test(n)) return "team";
  if (/^ev\\d+_p\\d+_name$/.test(n) || /^ev\\d+_pair\\d+_n[12]$/.test(n) || /^ev\\d+_team\\d+_m\\d+$/.test(n)) return "player";
  return "";
}
// 氏名の入力欄から、その行の所属(並べ替えのヒントに使う)を探す
function ttSugTeamEl(inp) {
  if (inp.getAttribute("data-bulk-player") !== null) return ttBulkField(inp, "team");
  var row = inp.closest(".entry-row") || document;
  var n = inp.getAttribute("data-join") || inp.name || "";
  var m;
  if ((m = /^(ev\\d+_p\\d+)_/.exec(n))) return row.querySelector('input[name="' + m[1] + '_team"]');
  if ((m = /^(ev\\d+_pair\\d+)_n([12])/.exec(n))) return row.querySelector('input[name="' + m[1] + '_t' + m[2] + '"]');
  return null;   // 団体のメンバーには、その選手の所属欄がない
}
function ttSugTeamOf(inp) {
  var el = ttSugTeamEl(inp);
  if (!el || !String(el.value || "").trim()) {
    var n = inp.getAttribute("data-join") || inp.name || "", row = inp.closest(".entry-row") || document, m;
    if ((m = /^(ev\\d+_team\\d+)_m/.exec(n))) el = row.querySelector('input[name="' + m[1] + '_name"]');
    if (!el || !String(el.value || "").trim()) el = document.querySelector('input[name="team_name"]');
  }
  return el ? String(el.value || "").trim() : "";
}
function ttSugQuery(inp) {
  var join = inp.getAttribute("data-join");
  if (join) { var h = document.querySelector('input[name="' + join + '"]'); var scope = inp.closest(".entry-row") || document; h = scope.querySelector('input[name="' + join + '"]') || h; return h ? String(h.value || "") : String(inp.value || ""); }
  return String(inp.value || "");
}
function ttPlayerNameEl(inp) {
  if (!inp) return null;
  var join = inp.getAttribute("data-join");
  return join ? (inp.closest(".entry-row") || document).querySelector('input[name="' + join + '"]') : inp;
}
function ttPlayerLinkValue(inp) {
  var el = ttPlayerNameEl(inp), link = el && el._ttPlayerLink;
  if (!link) return null;
  if (ttNameSpaceKey(ttSugQuery(el)) !== ttNameSpaceKey(link.name) || (ttSugTeamEl(el) && ttSugTeamOf(el) !== link.entryTeam)) {
    el._ttPlayerLink = null;
    if (el._ttLinkStatus) el._ttLinkStatus.textContent = "氏名・所属が変わりました。候補を確認してください。";
    return null;
  }
  return link;
}
function ttPlayerLinkPick(inp, it) {
  var el = ttPlayerNameEl(inp);
  if (!el || !it.player_id) return;
  el._ttPlayerLink = { player_id: it.player_id, player_no: it.player_no || "", name: ttSugQuery(el).trim(), team: it.team || "", entryTeam: ttSugTeamOf(el) };
  if (el._ttLinkStatus) el._ttLinkStatus.textContent = "選択済み: " + it.name + " / " + (it.team || "所属未登録");
}
function ttPlayerLinksSync() {
  if (typeof TT_SUG === "undefined" || !TT_SUG || !TT_SUG.players) return;
  document.querySelectorAll('.entry-row input[name]').forEach(function (el) {
    if (!/^ev\\d+_(?:p\\d+_name|pair\\d+_n[12]|team\\d+_m\\d+)$/.test(el.name)) return;
    ttPlayerLinkValue(el);
    if (el._ttLinkStatus) return;
    var scope = el.closest(".entry-row"), parts = scope.querySelectorAll('[data-join="' + el.name + '"]');
    var anchor = parts.length ? parts[parts.length - 1].parentNode : el;
    var wrap = document.createElement("div"); wrap.className = "tt-player-link";
    var tools = document.createElement("div"); tools.className = "tt-player-link__tools";
    // 申込側では6桁の選手IDを入力させない・見せない(2026-12-02 オーナー指示)。候補の一覧から選ぶだけ。
    // 選んだ結果の player_id / player_no は、これまでどおり内部で送る(サーバーの照合補完用)。
    var search = document.createElement("button"); search.type = "button"; search.className = "tt-player-link__search"; search.textContent = "候補を確認";
    var clear = document.createElement("button"); clear.type = "button"; clear.textContent = "選択を解除";
    var status = document.createElement("div"); status.className = "tt-player-link__status"; status.setAttribute("role", "status");
    status.textContent = "氏名・所属を入れて「候補を確認」を押し、ご本人を一覧から選んでください。不明な方は空欄のまま申し込めます。";
    el._ttLinkStatus = status;
    search.addEventListener("click", function () {
      var q = ttSugQuery(el).trim();
      if ([...q.replace(/[\\s\u3000]+/g, "")].length < 1) { status.textContent = "氏名を1文字以上入れてから押してください。"; return; }
      var input = parts[0] || el;
      if (input.type !== "hidden") input.focus();
      ttSugRequest(input, "player", q);
    });
    clear.addEventListener("click", function () { el._ttPlayerLink = null; status.textContent = "選択を解除しました。氏名・所属はそのまま申し込めます。"; });
    tools.appendChild(search); tools.appendChild(clear);
    wrap.appendChild(tools); wrap.appendChild(status);
    // 候補の操作(ボタンと案内)は入力欄のまとまりの最後に置く。氏名・所属・ふりがなの欄の間には挟まない
    var gridBox = (parts[0] || el).closest(".entry-grid");
    if (gridBox) gridBox.appendChild(wrap); else anchor.insertAdjacentElement("afterend", wrap);
  });
}
function ttSugClose() {
  TT_SUG.seq++;
  clearTimeout(TT_SUG.timer);
  if (TT_SUG.box) TT_SUG.box.style.display = "none";
  if (TT_SUG.cur && TT_SUG.cur.bulk) {
    TT_SUG.cur.inp.setAttribute("aria-expanded", "false");
    TT_SUG.cur.inp.removeAttribute("aria-activedescendant");
  }
  TT_SUG.cur = null;
  TT_SUG.items = []; TT_SUG.idx = -1;
}
// 入力欄の下に候補を表示する。支部の頭文字を含む所属はラベルにだけ使い、選択時の入力値には元の所属を使う。
function ttSugRender(inp, kind, items) {
  if (!items.length) {
    var emptyEl = ttPlayerNameEl(inp);
    if (kind === "player" && emptyEl && emptyEl._ttLinkStatus) emptyEl._ttLinkStatus.textContent = "候補が見つかりません。氏名・所属を確認するか、そのまま申し込んでください。";
    return ttSugClose();
  }
  if (!TT_SUG.box) {
    TT_SUG.box = document.createElement("div");
    TT_SUG.box.className = "tt-suggest";
    TT_SUG.box.id = "entrySuggestions";
    TT_SUG.box.setAttribute("role", "listbox");
  }
  var box = TT_SUG.box;
  var bulk = inp.getAttribute("data-bulk-player") !== null;
  var host = bulk ? inp.closest(".bk-name") : document.body;
  host.appendChild(box);
  box.innerHTML = "";
  items.forEach(function (it, i) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "tt-suggest__item";
    b.setAttribute("role", "option");
    if (bulk) { b.id = box.id + "-" + i; b.tabIndex = -1; b.setAttribute("aria-selected", "false"); }
    var main = document.createElement("span");
    main.textContent = kind === "team" ? it : it.name;
    b.appendChild(main);
    if (kind === "player") {
      // ふりがな・所属を1かたまりずつ別の語にして、折り返しは「かたまりの間」だけにする(語の途中で切れない)
      var s = document.createElement("small");
      [it.furigana, it.team_label || it.team].filter(Boolean).forEach(function (t) {
        var sp = document.createElement("span"); sp.textContent = t; s.appendChild(sp);
      });
      b.appendChild(s);
    }
    b.addEventListener("click", function () { if (TT_SUG.items[i] === it) ttSugPick(i); });
    b.addEventListener("mousedown", function (e) { e.preventDefault(); ttSugPick(i); });
    if (!bulk) b.addEventListener("touchstart", function (e) { e.preventDefault(); ttSugPick(i); }, { passive: false });
    box.appendChild(b);
  });
  if (bulk) {
    box.style.width = "";
    inp.setAttribute("role", "combobox");
    inp.setAttribute("aria-autocomplete", "list");
    inp.setAttribute("aria-controls", box.id);
    inp.setAttribute("aria-expanded", "true");
  } else {
    var r = inp.getBoundingClientRect();
    box.style.left = (window.scrollX + r.left) + "px";
    box.style.top = (window.scrollY + r.bottom + 2) + "px";
    box.style.width = Math.min(Math.max(220, r.width), window.innerWidth - r.left - 12) + "px";
  }
  box.style.display = "block";
  TT_SUG.cur = { inp: inp, kind: kind, bulk: bulk };
  TT_SUG.items = items; TT_SUG.idx = -1;
}
function ttSugSet(el, v) { if (!el) return; el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); }
function ttSugSetTeam(inp, team) {
  // 選手を選び直したとき、前の選手や手入力の所属を引き継がない。
  var tel = ttSugTeamEl(inp);
  if (tel) ttSugSet(tel, team || "");
}
function ttSugPick(i) {
  var c = TT_SUG.cur, it = TT_SUG.items[i];
  if (!c || it == null) return;
  var inp = c.inp;
  if (c.kind === "team") { ttSugSet(inp, it); ttSugClose(); return; }
  if (c.bulk) {
    ttSugSet(inp, it.name);
    ttSugSetTeam(inp, it.team);
    ttSugSet(ttBulkField(inp, "furigana"), it.furigana || "");
    inp._ttBulkPlayer = it;
    ttSugClose();
    return;
  }
  var join = inp.getAttribute("data-join");
  var scope = inp.closest(".entry-row") || document;
  var target = join || inp.name || "";
  var m, furiTarget = "";
  if ((m = /^(ev\\d+_p\\d+)_name$/.exec(target))) furiTarget = m[1] + "_furi";
  else if ((m = /^(ev\\d+_pair\\d+)_n([12])$/.exec(target))) furiTarget = m[1] + "_" + m[2] + "_furi";
  else if ((m = /^(ev\\d+_team\\d+_m\\d+)$/.exec(target))) furiTarget = m[1] + "_x_furi";
  var split = function (full) { var s = String(full || "").trim().split(/[\\s　]+/); return [s[0] || "", s.slice(1).join(" ")]; };
  if (join) {
    var parts = scope.querySelectorAll('[data-join="' + join + '"]');
    var nm = split(it.name);
    if (nm[1] || ttNameSpaceKey(it.name) !== ttNameSpaceKey(ttSugQuery(inp))) {
      if (parts[0]) parts[0].value = nm[0];
      if (parts[1]) parts[1].value = nm[1];
    }
    ttJoin(parts[0] || inp);
  } else {
    ttSugSet(inp, it.name);
  }
  ttSugSetTeam(inp, it.team);
  if (furiTarget) {
    var fparts = scope.querySelectorAll('[data-join="' + furiTarget + '"]');
    if (fparts.length) {
      var fm = split(it.furigana);
      fparts[0].value = fm[0]; if (fparts[1]) fparts[1].value = fm[1];
      ttJoin(fparts[0]);
    } else {
      var f = scope.querySelector('input[name="' + furiTarget + '"]');
      if (f) ttSugSet(f, it.furigana || "");
    }
  }
  ttPlayerLinkPick(inp, it);
  ttSugClose();
}
function ttSugRequest(inp, kind, query, retried) {
  clearTimeout(TT_SUG.blurTimer);
  var q = query || ttSugQuery(inp).trim();
  var minLen = 1;
  if ([...q.replace(/[\\s　]+/g, "")].length < minLen) return ttSugClose();
  if (kind === "player" && !TT_SUG.players) return;
  if (!TT_SUG.ticket) return;
  var mine = ++TT_SUG.seq;
  var url = TT_SUG.base + "suggest/" + (kind === "team" ? "teams" : "players") + "?q=" + encodeURIComponent(q) +
    (kind === "player" ? "&team=" + encodeURIComponent(ttSugTeamOf(inp)) : "");
  fetch(url, { headers: { "X-Suggest-Ticket": TT_SUG.ticket } }).then(function (r) {
    if (r.status === 401 && !retried) {
      return ttSugFetchTicket().then(function (ok) {
        if (ok && mine === TT_SUG.seq && document.activeElement === inp) ttSugRequest(inp, kind, q, true);
        return null;
      });
    }
    return r.ok ? r.json() : null;
  }).then(function (j) {
    if (mine !== TT_SUG.seq || !j || !Array.isArray(j.items)) return;   // 古い応答は捨てる
    if (document.activeElement !== inp) return;
    ttSugRender(inp, kind, j.items);
  }).catch(function () {});
}
function ttSugQueue(inp) {
  var kind = ttSugKind(inp);
  ttSugClose();
  if (kind) TT_SUG.timer = setTimeout(function () { ttSugRequest(inp, kind); }, 250);
}
function ttSugKeydown(e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (!TT_SUG.box || TT_SUG.box.style.display === "none" || !TT_SUG.items.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    var count = TT_SUG.items.length, down = e.key === "ArrowDown";
    TT_SUG.idx = TT_SUG.idx < 0 ? (down ? 0 : count - 1) : (TT_SUG.idx + (down ? 1 : -1) + count) % count;
    Array.prototype.forEach.call(TT_SUG.box.children, function (el, i) {
      var active = i === TT_SUG.idx;
      el.classList.toggle("is-on", active);
      if (TT_SUG.cur.bulk) {
        el.setAttribute("aria-selected", String(active));
        if (active) {
          TT_SUG.cur.inp.setAttribute("aria-activedescendant", el.id);
          el.scrollIntoView({ block: "nearest" });
        }
      }
    });
  } else if (e.key === "Enter" && TT_SUG.idx >= 0) {
    e.preventDefault(); ttSugPick(TT_SUG.idx);
  } else if (e.key === "Escape") {
    if (TT_SUG.cur.bulk) e.preventDefault();
    ttSugClose();
  }
}
// 候補は補助機能。ここで何が起きても申込フォームの初期化を止めない
try {
  document.getElementById("entryForm").addEventListener("input", function (e) { ttSugQueue(e.target); });
  document.getElementById("entryForm").addEventListener("keydown", ttSugKeydown);
  document.getElementById("entryForm").addEventListener("focusout", function () {
    clearTimeout(TT_SUG.blurTimer);
    TT_SUG.blurTimer = setTimeout(function () {
      if (ttSugKind(document.activeElement) || (TT_SUG.cur && document.activeElement === TT_SUG.cur.inp) || (TT_SUG.box && TT_SUG.box.contains(document.activeElement))) return;
      ttSugClose();
    }, 150);
  });
  document.getElementById("entryForm").addEventListener("focusin", function (e) {
    if (TT_SUG.cur && e.target !== TT_SUG.cur.inp) ttSugClose();
  });
  window.addEventListener("resize", ttSugClose);   // 位置は文書座標で置くので、スクロールでは閉じない
  ttSugFetchTicket();
} catch (e) { /* 候補なしで続行 */ }

// ══ 二重申込の事前警告(入力中) ══
// 同じ種目に、同じ名前の選手が既に申込まれていそうなときだけ、その欄に注意を出す。警告だけで送信は止めない(同姓同名の別人がいるため)。
// サーバーには「種目と名前」を送り、「いる/いない」だけを受け取る。誰の申込か・何人かは分からない。
var TT_DUP = { cache: {}, timers: {} };
var TT_DUP_MSG = "この大会の同じ種目に、入力した氏名と一致する申込があります。氏名だけでは同じ選手とは判断できません。すでに申し込んだ方は新しく送信せず、控えの申込番号で確認してください。";
function ttDupEvent(inp) {
  var n = inp.getAttribute("data-join") || inp.name || "";
  var m = /^ev(\\d+)_/.exec(n);
  return m && EVENTS[+m[1]] ? EVENTS[+m[1]].name : "";
}
function ttDupWarnEl(inp) {
  var join = inp.getAttribute("data-join"), scope = inp.closest(".entry-row") || document, anchor = inp;
  if (join) { var ps = scope.querySelectorAll('[data-join="' + join + '"]'); anchor = ps[ps.length - 1] || inp; }
  var key = join || inp.name;
  var el = anchor.parentNode.querySelector('.tt-dupwarn[data-for="' + key + '"]');
  if (!el) {
    el = document.createElement("div"); el.className = "tt-dupwarn"; el.setAttribute("data-for", key);
    el.setAttribute("role", "status"); el.hidden = true;
    var title = document.createElement("strong");
    title.textContent = "同じ種目に同名の申込があります";
    el.append(title, document.createTextNode(TT_DUP_MSG), document.createElement("br"), ttDuplicateStatusLink());
    anchor.insertAdjacentElement("afterend", el);
  }
  return el;
}
function ttDupCheck(inp) {
  if (!inp.isConnected) return;
  var ev = ttDupEvent(inp), name = ttSugQuery(inp).trim(), el = ttDupWarnEl(inp);
  var compact = name.replace(/[\\s\u3000]+/g, "");
  if (!ev || [...compact].length < 2) { el.hidden = true; return; }
  var ck = ev + "|" + compact;
  if (ck in TT_DUP.cache) { el.hidden = !TT_DUP.cache[ck]; return; }
  if (!TT_SUG.ticket) return;
  fetch(TT_SUG.base + "check-duplicate", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Suggest-Ticket": TT_SUG.ticket }, body: JSON.stringify({ event: ev, name: name }) })
    .then(function (r) { if (r.status === 401) { return ttSugFetchTicket().then(function () { return null; }); } return r.ok ? r.json() : null; })
    .then(function (j) {
      if (!j || typeof j.duplicate !== "boolean") return;
      TT_DUP.cache[ck] = j.duplicate;
      if (ttSugQuery(inp).trim().replace(/[\\s\u3000]+/g, "") === compact) el.hidden = !j.duplicate;   // 古い応答は捨てる
    }).catch(function () {});
}
try {
  ["input", "change"].forEach(type => document.getElementById("entryForm").addEventListener(type, e => {
    if (e.target.name !== "cf-turnstile-response") ttClearDuplicateReview();
  }));
  document.getElementById("entryForm").addEventListener("input", function (e) {
    var inp = e.target;
    if (ttSugKind(inp) !== "player") return;
    ttDupWarnEl(inp).hidden = true;
    var key = inp.getAttribute("data-join") || inp.name;
    clearTimeout(TT_DUP.timers[key]);
    TT_DUP.timers[key] = setTimeout(function () { ttDupCheck(inp); }, 500);
  });
} catch (e) { /* 警告なしで続行 */ }

// 初期化 (失敗しても安全網が案内を表示)
try {
  renderEvents();
  recalcTotal();
  if (TT_ONE) ttOneBuild(); else if (!ttWizBuild()) ttBuildRail();
  ttFormSync();
  ${opts.analytics_relay ? `if (TT_ONE) {
    try { ttEntryMetrics = connectEntryAnalytics(${escapeJs(opts.analytics_relay)}, document.getElementById("entryForm"), TOURNAMENT_ID); }
    catch (_) { /* 計測の可否は申込処理に影響させない。 */ }
  }` : ""}
  ttRestorePending();
} catch (e) {
  if (window.__ttShowFatal) window.__ttShowFatal(e && e.message);
  else throw e;
}
</script>
</body>
</html>`;
}

// 申込集計モードの公開の入口。閲覧画面を閉じている間、直打ち・古いリンクの行き先になる。
function buildEntryUnavailableHTML(tournamentId, nonce) {
  const statusUrl = "/entry/status?tournament=" + encodeURIComponent(tournamentId);
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>大会申込の確認</title>
<style>
  ${siteTone.rootCss("")}
  body { color: var(--st-ink); background: var(--st-paper); font-family: system-ui, "Hiragino Sans", "Meiryo", sans-serif; line-height: 1.6; }
  main { max-width: 38rem; margin: 3rem auto; padding: 0 1rem; }
  a { color: var(--st-navy); }
  #check { min-height: 44px; padding: .5rem 1rem; font: inherit; border: 1px solid var(--st-navy); border-radius: 4px; color: var(--st-navy); background: var(--st-white); }
  #receipt { color: var(--st-navy); font-size: 1.4rem; font-weight: 700; overflow-wrap: anywhere; }
</style>
${entryControlsCss}
</head><body><main>
<small class="ktta-release">${releaseVersionLabel()}</small> ${associationLink}
<h1>大会申込の確認</h1>
<p id="unavailable">公開されている申込フォームが見つかりません。</p>
<p id="outcome" role="status"></p><p id="receipt" aria-live="polite" hidden></p>
<button type="button" id="check" hidden>送信済みの受付結果を確認する</button>
<p><a href="${escapeHtml(statusUrl)}">申込番号で確認・修正する</a></p>
<script nonce="${escapeHtml(nonce)}">
  (function () {
    const id = ${jsonForScript(tournamentId)};
    const key = "ktta-entry-pending:" + id;
    let pending;
    try { pending = JSON.parse(sessionStorage.getItem(key) || "null"); } catch (_) { return; }
    if (!pending?.data?.receipt_key || !pending.opId) return;
    const outcome = document.getElementById("outcome");
    const receipt = document.getElementById("receipt");
    const button = document.getElementById("check");
    let expiry;
    let waitTimer;
    function clearPending() {
      clearTimeout(expiry);
      clearTimeout(waitTimer);
      pending = null;
      button.hidden = true;
      try { sessionStorage.removeItem(key); } catch (_) {}
    }
    function expire() {
      clearPending();
      outcome.textContent = "受付結果を確認できる時間を過ぎました。控えメールまたは事務局でご確認ください。";
    }
    if (!(pending.expires > Date.now())) { expire(); return; }
    expiry = setTimeout(expire, pending.expires - Date.now());
    if (pending.retryPastDeadline) {
      outcome.textContent = "再送できる時刻が申込締切を過ぎています。控えメールを確認し、必要に応じ大会事務局へご連絡ください。";
    }
    if (pending.reviewOnly) return;
    function applyWait() {
      if (!pending) return;
      const wait = Math.max(0, (Number(pending.retryAt) || 0) - Date.now());
      button.disabled = wait > 0;
      if (wait) {
        outcome.textContent = Math.ceil(wait / 1000) + "秒待ってから、受付結果を確認してください。";
        waitTimer = setTimeout(() => {
          if (!pending) return;
          outcome.textContent = "受付結果を確認できます。";
          button.disabled = false;
        }, wait);
      }
    }
    button.hidden = false;
    applyWait();
    button.onclick = async function () {
      if (!pending) return;
      if (pending.expires <= Date.now()) { expire(); return; }
      if (Date.now() < (Number(pending.retryAt) || 0)) return;
      button.disabled = true;
      outcome.textContent = "保存済みの受付結果を確認しています。申込は再送しません。";
      try {
        const response = await fetch("/api/public/tournaments/" + encodeURIComponent(id) + "/submit-team-entry?review=receipt", {
          method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8", "X-Op-Id": pending.opId },
          body: JSON.stringify(pending.data), signal: AbortSignal.timeout(8000)
        });
        const result = await response.json().catch(() => null);
        if (!pending) return;
        if (response.ok && result?.ok === true && result.receipt_state === "accepted" && result.applicant_token
          && result.entry_count === pending.data.entries?.length && result.created_entries?.length === result.entry_count) {
          document.getElementById("unavailable").hidden = true;
          outcome.textContent = "申込は受け付け済みです。申込番号を控えてください。";
          receipt.textContent = "申込番号：" + result.applicant_token;
          receipt.hidden = false;
          clearPending();
        } else if (response.status === 429) {
          const seconds = Math.max(1, Number(response.headers.get("Retry-After")) || Number(result?.retry_after_seconds) || 60);
          pending.retryAt = Date.now() + seconds * 1000;
          try { sessionStorage.setItem(key, JSON.stringify(pending)); } catch (_) {}
        } else {
          outcome.textContent = result?.error || "受付済みか確認できません。控えメールまたは事務局でご確認ください。";
        }
      } catch (_) {
        if (pending) outcome.textContent = "受付結果を確認できませんでした。通信が戻ってからお試しください。";
      } finally {
        applyWait();
      }
    };
  })();
</script></main></body></html>`;
}

function buildEntryLandingHTML(tournaments) {
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const jpDate = (d) => {
    const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(String(d || ""));
    return m ? `${m[1]}年${+m[2]}月${+m[3]}日` : String(d || "");
  };
  const rows = (tournaments || []).map((t) => {
    const meta = [jpDate(t.date) || "日程未定", t.venue].filter(Boolean).join("・");
    return `<li><div class="info"><div class="name">${esc(t.name)}</div><div class="meta">${esc(meta)}</div>` +
      (t.entry_deadline ? `<div class="due">申込締切 ${esc(jpDate(t.entry_deadline))}</div>` : "") +
      `</div><a class="go" href="/entry/${encodeURIComponent(t.id)}">申し込む</a></li>`;
  }).join("");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>大会の申込 | 釧路卓球協会</title>
<style>
  :root{--bg:#fff;--ink:#211b15;--ink-2:#6c6153;--red:#c01526;--line:#e4dccb;
    --gothic:'Hiragino Sans','BIZ UDPGothic','Yu Gothic UI','Meiryo',system-ui,sans-serif;}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--gothic);font-size:16px;line-height:1.6;padding:28px 16px 56px;}
  .wrap{max-width:640px;margin:0 auto;}
  h1{font-size:24px;margin:0 0 6px;}
  .note{color:var(--ink-2);font-size:14px;margin:0 0 22px;}
  ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line);}
  li{display:flex;gap:14px;align-items:center;justify-content:space-between;padding:16px 0;border-bottom:1px solid var(--line);}
  .info{min-width:0;}
  .name{font-weight:700;overflow-wrap:anywhere;}
  .meta{font-size:13px;color:var(--ink-2);}
  .due{font-size:13px;color:var(--red);}
  .go{flex:none;display:inline-flex;align-items:center;min-height:44px;padding:0 16px;background:var(--red);color:#fff;text-decoration:none;font-weight:700;border-radius:6px;}
  .empty{padding:22px 0;border-bottom:1px solid var(--line);color:var(--ink-2);}
  .sub{margin-top:22px;font-size:14px;}
  .sub a{color:var(--red);display:inline-block;padding:10px 0;}
  /* 協会サイト調(値は site-tokens.css の --st-* のみ)。紺=操作、赤=締切などの注意 */
  ${siteTone.rootCss("")}
  :root{--bg:var(--st-paper);--ink:var(--st-ink);--ink-2:var(--st-mute);--red:var(--st-red);--line:var(--st-line);--gothic:var(--st-jp);}
  body{font-weight:500;}
  h1{padding-bottom:10px;border-bottom:var(--st-rule);}
  ul{border-top:0;}
  li{border-bottom:var(--st-hair);}
  .go{background:var(--st-navy);border-radius:var(--st-radius);min-height:var(--st-tap);}
  .go:hover{background:var(--st-navy-d);}
  .sub a{color:var(--st-blue);font-weight:700;}
  .st-brand{display:flex;align-items:center;gap:10px;margin:0 0 18px;color:var(--st-navy);font-weight:700;font-size:15px;line-height:1.3;}
  .st-brand img{width:34px;height:34px;display:block;flex:0 0 34px;}
  .st-brand small{display:block;font-family:var(--st-num);font-size:10.5px;font-weight:700;color:var(--st-mute);}
  :focus-visible{outline:3px solid var(--st-blue);outline-offset:2px;}
</style>
${entryControlsCss}
</head>
<body>
<main class="wrap">
  <div class="st-brand" style="flex-wrap:wrap"><img src="/shared/assets/ktta-logo-256.png" alt="" width="34" height="34"><span>釧路卓球協会<small>KUSHIRO TABLE TENNIS ASSOCIATION</small><small class="ktta-release">${releaseVersionLabel()}</small></span>${associationLink}</div>
  <h1>大会の申込</h1>
  <p class="note">現在、このページでは大会の申込のみご案内しています。組合せや試合結果の掲載は休止しています。</p>
  ${rows ? `<ul>${rows}</ul>` : `<div class="empty">現在受付中の大会はありません。</div>`}
  <p class="sub"><a href="/entry/status">申込内容の確認・修正はこちら</a></p>
</main>
</body>
</html>`;
}

// ─────────────────────────────────────────────────────────────
// 申込者本人の閲覧ページ。申込番号はURLに含めず、同一オリジンでHttpOnlyセッションへ交換する。
// ─────────────────────────────────────────────────────────────
// 申込番号で開く確認・修正画面を生成する。受付一覧とは別に、申込者本人向けの変更と再送を扱う。
function buildApplicantStatusHTML(tournamentId = "", openTournaments = [], { recoveryOpen = false } = {}) {
  const recoveryTournamentField = tournamentId
    ? '<input type="hidden" name="tournament_id" value="' + escapeHtml(tournamentId) + '">'
    : '<label for="recoveryTournament">大会</label><select name="tournament_id" id="recoveryTournament" required>' +
      '<option value="">大会を選択</option>' + openTournaments.map(t =>
        '<option value="' + escapeHtml(t.id) + '">' + escapeHtml([t.name, t.date].filter(Boolean).join(" / ")) + '</option>').join("") + '</select>';
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>申込内容の確認 | 釧路卓球協会</title>
<style>
  :root{
    --paper:#f1e9d9; --card:#fffdf8; --ink:#211b15; --ink-2:#6c6153;
    --red:#c01526; --red-2:#9c0f1c; --line:#e4dccb;
    --gothic:'Hiragino Sans','BIZ UDPGothic','Yu Gothic UI','Meiryo',system-ui,sans-serif;
    --mincho:'Hiragino Mincho ProN','Yu Mincho','YuMincho',serif;
    --ok:#15803d; --ok-bg:#e7f6ec; --warn:#9a6a10; --warn-bg:#f6ebcd; --err:#b91c1c; --err-bg:#fbe8e8;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--paper);color:var(--ink);font-family:var(--gothic);
    font-size:16px;line-height:1.6;padding:24px 14px 60px;}
  .wrap{max-width:640px;margin:0 auto;}
  .head{text-align:center;margin-bottom:18px;}
  .kicker{font-size:11px;letter-spacing:.2em;color:var(--red);font-weight:800;text-transform:uppercase;}
  h1{font-family:var(--mincho);font-size:26px;margin:6px 0 2px;}
  .sub{color:var(--ink-2);font-size:13px;}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;
    padding:20px;margin-bottom:16px;box-shadow:0 8px 24px -18px rgba(33,27,21,.5);}
  .lookup{display:flex;gap:8px;flex-wrap:wrap;}
  .lookup input{flex:1;min-width:180px;padding:12px 14px;border:1.5px solid var(--line);
    border-radius:9px;font-size:18px;font-family:'SFMono-Regular','Menlo',monospace;letter-spacing:.08em;}
  .btn{padding:12px 20px;background:var(--red);color:#fff;border:none;border-radius:9px;
    font-size:15px;font-weight:800;cursor:pointer;font-family:inherit;}
  .btn:hover{background:var(--red-2)}
  .ticket-code{font-family:'SFMono-Regular','Menlo',monospace;font-size:22px;font-weight:800;
    letter-spacing:.1em;text-align:center;color:var(--ink);}
  .meta{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;font-size:14px;margin-top:6px;}
  .meta dt{color:var(--ink-2);}
  .meta dd{margin:0;font-weight:700;}
  table{width:100%;border-collapse:collapse;margin-top:6px;font-size:14px;}
  th,td{padding:9px 8px;text-align:left;border-bottom:1px solid var(--line);}
  th{font-size:11px;letter-spacing:.08em;color:var(--ink-2);text-transform:uppercase;}
  td.num{text-align:right;font-variant-numeric:tabular-nums;}
  .badge{display:inline-block;padding:2px 9px;border-radius:10px;font-size:11px;font-weight:800;}
  /* 申込後の変更(選手の差し替え・取消) */
  .act-row td{padding-top:0!important;border-top:none!important;}
  .mini{padding:7px 12px;margin:0 6px 6px 0;font-size:12.5px;font-weight:700;font-family:inherit;
    background:#fff;color:var(--ink);border:1.5px solid var(--line);border-radius:7px;cursor:pointer;
    min-height:34px;}
  .mini:hover{background:#faf7f2;border-color:var(--ink-2);}
  .mini.danger{color:var(--red);border-color:#e8c9cc;}
  .mini.danger:hover{background:#fdf3f4;}
  .mbg{position:fixed;inset:0;background:rgba(33,27,21,.45);display:flex;align-items:center;
    justify-content:center;padding:18px;z-index:100;}
  .mbox{background:var(--card);border-radius:12px;padding:22px;max-width:460px;width:100%;
    max-height:88vh;overflow:auto;box-shadow:0 24px 60px -20px rgba(33,27,21,.6);}
  .mbox h3{font-size:17px;font-weight:800;margin-bottom:14px;}
  .mbox .fld{margin-bottom:12px;}
  .mbox .fld label{display:block;font-size:12.5px;font-weight:700;color:var(--ink-2);margin-bottom:5px;}
  .mbox .fld input{width:100%;padding:11px 12px;border:1.5px solid var(--line);border-radius:8px;
    font-size:16px;font-family:inherit;box-sizing:border-box;}
  .mbox .fld input:focus{outline:none;border-color:var(--red);box-shadow:0 0 0 3px rgba(192,21,38,.12);}
  .mbox .note{font-size:12.5px;color:var(--ink-2);background:#faf7f2;padding:10px 12px;
    border-radius:8px;line-height:1.7;margin-bottom:12px;}
  .merr{color:var(--err);font-size:13px;margin:8px 0 0;line-height:1.6;}
  .mfoot{display:flex;gap:8px;justify-content:flex-end;margin-top:16px;}
  .btn.ghost{background:#fff;color:var(--ink);border:1.5px solid var(--line);}
  .btn.ghost:hover{background:#faf7f2;}
  .btn.danger{background:var(--red);}
  @media(max-width:480px){
    .mfoot{flex-direction:column-reverse;}
    .mfoot .btn{width:100%;}
  }
  .b-ok{background:var(--ok-bg);color:var(--ok);}
  .b-warn{background:var(--warn-bg);color:var(--warn);}
  .b-err{background:var(--err-bg);color:var(--err);}
  .total{display:flex;justify-content:space-between;align-items:baseline;
    margin-top:12px;padding-top:12px;border-top:2px solid var(--ink);}
  .total b{font-size:24px;font-family:var(--mincho);}
  .note{font-size:12.5px;color:var(--ink-2);line-height:1.8;}
  .msg{padding:14px;border-radius:9px;text-align:center;font-size:14px;}
  .msg.err{background:var(--err-bg);color:var(--err);}
  .hidden{display:none;}
  a.home{color:var(--red);font-weight:700;text-decoration:none;font-size:13px;}
  /* 協会サイト調(値は site-tokens.css の --st-* のみ)。箱と影をやめて罫で区切り、
     操作は紺、赤は取消など戻せない操作とエラーだけに使う */
  ${siteTone.rootCss("")}
  :root{--paper:var(--st-paper);--card:var(--st-paper);--ink:var(--st-ink);--ink-2:var(--st-mute);
    --red:var(--st-red);--red-2:#951a22;--line:var(--st-line);--gothic:var(--st-jp);--mincho:var(--st-jp);
    --ok:var(--st-ok);--ok-bg:var(--st-ok-bg);--warn:var(--st-warn);--warn-bg:var(--st-warn-bg);--err:var(--st-red);--err-bg:var(--st-red-bg);}
  body{font-weight:500;}
  .head{text-align:left;padding-bottom:12px;border-bottom:var(--st-rule);}
  .kicker{display:flex;align-items:center;flex-wrap:wrap;gap:10px;color:var(--st-navy);font-size:15px;letter-spacing:.02em;text-transform:none;}
  .kicker img{width:34px;height:34px;display:block;}
  h1{font-weight:800;margin-top:14px;}
  .card{border:0;border-bottom:var(--st-hair);border-radius:0;box-shadow:none;padding:20px 2px;background:transparent;}
  .lookup input,.mbox .fld input{border:var(--st-hair);border-radius:var(--st-radius);background:var(--st-white);font-family:var(--st-num);}
  #tokenInput{text-transform:uppercase;}
  .lookup input:focus,.mbox .fld input:focus{outline:none;border-color:var(--st-navy);box-shadow:0 0 0 3px rgba(30,95,168,.18);}
  .entry-recovery{margin-top:16px;border-top:var(--st-hair);padding-top:4px;}
  .entry-recovery summary{cursor:pointer;min-height:var(--st-tap);padding:10px 0;color:var(--st-navy);font-weight:700;}
  .entry-recovery form{display:grid;gap:6px;max-width:460px;}
  .entry-recovery input:not([type="hidden"]),.entry-recovery select{width:100%;min-height:var(--st-tap);min-width:0;
    border:var(--st-hair);border-radius:var(--st-radius);padding:8px 12px;background:var(--st-white);color:var(--st-ink);font:inherit;}
  .entry-recovery .btn{margin-top:6px;justify-self:start;}
  #recoveryFeedback{margin:8px 0 0;overflow-wrap:anywhere;}
  #recoveryFeedback:empty{display:none;}
  #recoveryFeedback.is-error{color:var(--err);}
  .btn{background:var(--st-navy);border-radius:var(--st-radius);min-height:var(--st-tap);}
  .btn:hover{background:var(--st-navy-d);}
  .btn.ghost{background:var(--st-white);color:var(--st-navy);border:var(--st-hair);}
  .btn.ghost:hover{background:var(--st-sky);}
  .btn.danger{background:var(--st-red);}
  .mini{border:var(--st-hair);border-radius:var(--st-radius);min-height:40px;}
  .mini:hover{background:var(--st-sky);border-color:var(--st-navy);}
  .mini.danger{color:var(--st-red);border-color:rgba(184,32,42,.35);}
  .ticket-code,td.num,.total b{font-family:var(--st-num);font-variant-numeric:tabular-nums;}
  .badge{border-radius:3px;}
  .mbox{background:var(--st-paper);border-radius:6px;border-top:var(--st-rule);}
  .mbox .note{background:var(--st-wash);border-radius:var(--st-radius);}
  .total{border-top:var(--st-rule);}
  a.home{color:var(--st-blue);}
  :focus-visible{outline:3px solid var(--st-blue);outline-offset:2px;}

  /* ══ 確認・修正ページの刷新(2026-12-02 オーナー承認の見本) ══
     種目ごとの色(大会内の種目の並び順で8色。9種目目以降は番号を併記)。PCは画面幅いっぱいに使い、左に申込の要約、右に種目カード。 */
  .c0{--c:#1d4e89;--t:#eaf1fa}.c1{--c:#136f6a;--t:#e4f2f1}.c2{--c:#2d6a2f;--t:#e8f2e6}.c3{--c:#8a6510;--t:#f6eedb}
  .c4{--c:#a24a12;--t:#fbeee3}.c5{--c:#5b3a8c;--t:#efe9f7}.c6{--c:#8c2f68;--t:#f6e8f0}.c7{--c:#4a5568;--t:#eceef1}
  .total-sub{font-size:12.5px;line-height:1.6;color:var(--st-mute);font-weight:600;margin-top:6px;}
  .total-sub:empty{display:none;}
  .sec-h{font-size:17px;font-weight:800;margin:4px 0 10px;display:flex;flex-wrap:wrap;align-items:baseline;gap:0 10px;}
  .sec-h small{font-size:12.5px;color:var(--st-mute);font-weight:600;}
  .chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;}
  .chip{display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:800;color:var(--c);background:var(--t);border:1px solid var(--c);border-radius:3px;padding:2px 9px;min-height:30px;text-decoration:none;}
  .chip:before{content:"";width:10px;height:10px;background:var(--c);display:block;}
  .evc{background:var(--st-white);border:1px solid var(--st-line);border-top:4px solid var(--c);margin-bottom:12px;break-inside:avoid;}
  .evc>header{background:var(--t);color:var(--c);padding:8px 12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
  .evc>header h3{font-size:16px;font-weight:800;margin:0;}
  .evc>header .cnt{margin-left:auto;font:700 13px var(--st-num);}
  .evc .no{font:700 12px var(--st-num);border:1px solid var(--c);padding:0 6px;border-radius:3px;background:var(--st-white);}
  .prow{padding:10px 12px;border-top:1px solid var(--st-line);}
  .prow:first-of-type{border-top:0;}
  .prow .top{display:flex;justify-content:space-between;gap:10px;align-items:flex-start;}
  .prow .nm{font-weight:800;}
  .prow .sub{font-size:12.5px;color:var(--st-mute);}
  .prow .st{display:flex;flex-direction:column;align-items:flex-end;gap:2px;flex:none;}
  .prow .yen{font:700 15px var(--st-num);}
  .prow .acts{margin-top:6px;}
  .prow.is-off{opacity:.55;}
  @media(min-width:960px){
    .wrap{max-width:none;padding:0 32px;}
    .sgrid{display:grid;grid-template-columns:340px 1fr;gap:24px;align-items:start;}
    .sgrid .side{position:sticky;top:12px;}
    .evgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(380px,1fr));gap:14px;align-items:start;}
    .evgrid .evc{margin-bottom:0;}
  }
  /* 修正画面: 注意書きは青い帯の枠、ボタンは下に固定して常に見せる */
  .notice-strong{background:var(--st-sky);border:1px solid #c9d7e8;border-top:4px solid var(--st-navy);padding:14px 16px;margin:0 0 16px;}
  .notice-strong h3{font-size:17px;font-weight:800;color:var(--st-navy);margin:0 0 8px;}
  .notice-strong ul{margin:0;padding-left:1.2em;font-size:14.5px;line-height:1.75;color:var(--st-ink);}
  .notice-strong li+li{margin-top:4px;}
  .notice-strong b{color:var(--st-navy);}
  #editPane{padding-bottom:96px;}
  #editPane .mfoot{position:fixed;left:0;right:0;bottom:0;z-index:50;margin:0;background:var(--st-white);border-top:2px solid var(--st-ink);
    padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;flex-direction:row;gap:10px;justify-content:center;}
  #editPane .mfoot .btn{min-height:54px;font-size:16px;flex:1;max-width:340px;width:auto;}
  #editPane .mfoot #editCancel{flex:0 0 auto;max-width:none;padding:0 22px;}
  #editBody input,#editBody select{border:1.5px solid #3d73b3;background:#f6f9fd;border-radius:4px;min-height:48px;}
  #editBody input:focus,#editBody select:focus{background:#fff;border-color:var(--st-navy);}
  ${participantFeeStyles}
</style>
${entryControlsCss}
</head>
<body>
<div class="wrap">
  <div class="head">
    <div class="kicker"><img src="/shared/assets/ktta-logo-256.png" alt="" width="34" height="34">釧路卓球協会 <small class="ktta-release" style="letter-spacing:0">${releaseVersionLabel()}</small>${associationLink}</div>
    <h1>申込内容の確認</h1>
    <div class="sub">申込番号を入力すると、前回の申込を確認し、出場種目の追加や内容の修正ができます。</div>
  </div>

  <div class="card" id="lookupCard">
    <label for="tokenInput"><strong>申込番号</strong></label>
    <p id="tokenHelp">控えメール本文の「申込番号」欄に記載されています。分からない場合は、下の「申込番号を忘れた方」からメールで受け取れます。</p>
    <form id="lookupForm" class="lookup">
      <input id="tokenInput" type="text" inputmode="latin" autocomplete="off" autocapitalize="characters" spellcheck="false"
        placeholder="例: ABCDEFGHJKMN" aria-describedby="tokenHelp" />
      <button class="btn" type="submit">申込内容を表示</button>
    </form>
    <details id="entry-recovery" class="entry-recovery"${recoveryOpen ? " open" : ""}>
      <summary>申込番号を忘れた方</summary>
      <p class="sub" id="recoveryHelp">${recoveryOpen && tournamentId ? "大会は選択済みです。" : ""}申込に登録したメールアドレスと団体名を入力してください。登録済みのメールアドレスに申込番号をお送りします。${tournamentId ? "" : "受付終了した大会は、大会別の確認・修正リンクからお手続きください。"}</p>
      <form id="recoveryForm" method="post" action="/api/auth/applicant/recover" aria-describedby="recoveryHelp">
        ${recoveryTournamentField}
        <label for="recoveryEmail">登録したメールアドレス</label>
        <input type="email" id="recoveryEmail" name="email" autocomplete="email" maxlength="200" required>
        <label for="recoveryTeam">登録した団体名</label>
        <input type="text" id="recoveryTeam" name="team_name" autocomplete="organization" maxlength="200" required>
        <button class="btn ghost" type="submit">申込番号をメールで送る</button>
      </form>
      <p id="recoveryFeedback" role="status"></p>
    </details>
  </div>

  <div id="msg" role="alert"></div>

  <div id="result" class="hidden">
    <div class="sgrid">
      <aside class="side">
        <div class="card">
          <div class="kicker" style="text-align:center;">申込番号（末尾4文字）</div>
          <div class="ticket-code" id="rToken"></div>
          <dl class="meta">
            <dt>大会</dt><dd id="rTournament"></dd>
            <dt>申込団体</dt><dd id="rTeam"></dd>
            <dt>申込者</dt><dd id="rContact"></dd>
            <dt>申込日時</dt><dd id="rDate"></dd>
            <dt>最終保存</dt><dd id="rSaved"></dd>
          </dl>
          <p class="sub" id="rMail" role="status" style="white-space:pre-line;font-size:14px;line-height:1.65"></p>
          <div class="total"><span>合計参加料</span><b id="rTotal"></b></div>
          <div class="total-sub" id="rTotalSub"></div>
          <div style="margin-top:14px;"><button type="button" class="btn" id="editOpen" style="width:100%">申込内容を追加・修正する</button></div>
          <button type="button" class="btn ghost" id="endLookup" style="margin-top:10px;width:100%">確認を終了する</button>
        </div>
        <div class="card note">
          <b>状態について：</b> <span class="badge b-ok">受付済</span> = 受付完了 ／
          <span class="badge b-warn">確認中</span> = 本部で確認中 ／
          <span class="badge b-err">無効</span> = 受付対象外。<br>
          申込締切前・組合せ作成前であれば、「申込内容を追加・修正する」から<b>選手・種目・連絡先・お弁当などの数</b>を直せ、<b>種目の追加</b>もできます（申込番号は今のまま）。
          締切後は連絡先だけ直せます。それ以外は大会本部へご連絡ください。
        </div>
      </aside>
      <main>
        <p class="sec-h">申し込んだ種目 <small id="rEvCount"></small></p>
        <nav class="chips" id="rChips" aria-label="種目の色の見方"></nav>
        <div class="evgrid" id="rEvents"></div>
        <section class="participant-fees" id="rParticipantFees"></section>
      </main>
    </div>
  </div>

  <div id="editPane" class="hidden">
    <div class="card">
      <h2 style="font-size:18px;margin:0 0 4px;">申込内容の修正</h2>
      <section class="notice-strong" aria-label="修正する前の注意"><h3>修正する前にお読みください</h3><ul>
        <li><b>締切前・組合せ作成前</b>は、選手・種目・連絡先を直せます。種目を追加することも出来ます。</li>
        <li><b>締切のあと</b>は、連絡先だけ修正出来ます。それ以外は大会本部へご連絡ください。</li>
        <li>同じ選手を同じ種目に重ねて申し込むことはできません。</li>
        <li>「保存する」を押すと事務局へ送信されます。</li></ul></section>
      <div id="editBody"></div>
      <div class="merr" id="editErr" role="status"></div>
      <div class="mfoot">
        <button type="button" class="btn ghost" id="editCancel">やめる</button>
        <button type="button" class="btn" id="editSave">保存する</button>
      </div>
    </div>
  </div>

  <div style="text-align:center;margin-top:10px;">
    <a class="home" href="javascript:history.length>1?history.back():window.close()">← 戻る</a>
  </div>
</div>

<script src="/shared/submission-editor.js?v=20261224-branch"></script>
<script>
${renderParticipantFees.toString()}
  function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){
    return {"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","'":"&#39;"}[c];});}
  var DIV={general:"一般",middle:"中学生",high:"高校生",student:"中高生"};
  var CAT={general:"一般",middle:"中学",high:"高校",elementary:"小学",university:"大学",
    senior:"シニア",junior:"ジュニア",youth:"ユース",large:"ラージ"};
  function yen(n){return "¥"+(parseInt(n)||0).toLocaleString("ja-JP");}
  function statusBadge(s){
    if(s==="rejected")return '<span class="badge b-err">無効</span>';
    if(s==="pending")return '<span class="badge b-warn">確認中</span>';
    return '<span class="badge b-ok">受付済</span>';
  }
  function divLabel(e){
    if(e.division&&DIV[e.division])return DIV[e.division];
    if(e.category&&CAT[e.category])return CAT[e.category];
    return "";
  }
  function show(id,on){document.getElementById(id).classList[on?"remove":"add"]("hidden");}
  function setMsg(html){document.getElementById("msg").innerHTML=html?('<div class="card"><div class="msg err">'+html+'</div></div>'):"";}
  function tokenError(html){
    var input=document.getElementById("tokenInput");
    input.setAttribute("aria-invalid","true");
    input.setAttribute("aria-describedby","tokenHelp msg");
    setMsg(html);input.focus();
  }

  function receiptNotice(mail){
    if(!mail)return;
    var state={sent:"メールサーバー受付済み（受信箱への到着は未確認）",pending:"送信待ち",sending:"送信中",
      failed:"未送信です。事務局へご連絡ください。",restore_hold:"送信結果を事務局で確認中です。"};
    document.getElementById("rMail").textContent="申込は保存済みです。再申込は不要です。\\n"+
      (mail.kind==="change"?"修正後の控え：":"申込時の控え：")+(state[mail.state]||"送信記録なし");
  }
  function render(d){
    setMsg("");
    show("lookupCard",false);
    receiptNotice(d.receipt_mail);
    document.getElementById("rSaved").textContent=d.updated_at||d.created_at||"";
    document.getElementById("rTournament").textContent=(d.tournament&&d.tournament.name||"")+(d.tournament&&d.tournament.date?(" ("+d.tournament.date+")"):"");
    document.getElementById("rTeam").textContent=d.team_name||"未登録";
    document.getElementById("rContact").textContent=d.contact_name||"未登録";
    document.getElementById("rDate").textContent=d.created_at||"";
    LAST=d;
    // 種目ごとの色: 大会の種目の並び順で割り当てる(同じ大会なら誰の申込でも同じ色)。9種目目以降は色が重なるので番号を併記する
    var order=(d.event_order||[]).slice();
    (d.entries||[]).forEach(function(e){if(order.indexOf(e.event)<0)order.push(e.event);});
    var cls=function(ev){return "c"+(order.indexOf(ev)%8);};
    var numTag=function(ev){var k=order.indexOf(ev);return k>=8?'<span class="no">'+(k+1)+'</span>':"";};
    var groups={},names=[];
    (d.entries||[]).forEach(function(e,i){
      if(!groups[e.event]){groups[e.event]=[];names.push(e.event);}
      groups[e.event].push({e:e,i:i});
    });
    names.sort(function(a,b){return order.indexOf(a)-order.indexOf(b);});
    var chips="",cards="",people=0;
    names.forEach(function(ev,gi){
      var list=groups[ev],sum=0,live=0;
      var rows=list.map(function(x){
        var e=x.e,i=x.i;
        var who=esc(e.name||"");
        if(e.is_doubles&&e.partner_name)who+=" / "+esc(e.partner_name);
        var sub=[divLabel(e),e.grade?esc(e.grade):""].filter(Boolean).join(" ・ ");
        if(e.team_members&&e.team_members.length)sub+=(sub?" ・ ":"")+esc(e.team_members.join("、"));
        // 締切前・組合せ作成前だけ操作を出す。できないときは理由を小さく添える。
        var act="";
        if(e.cancelled){
          act='<span style="font-size:12px;color:var(--st-mute)">取消済み</span>';
        }else if(e.editable){
          if(e.is_doubles){
            act='<button type="button" class="mini" onclick="openEdit('+i+',1)">選手1を変更</button>'+
                '<button type="button" class="mini" onclick="openEdit('+i+',2)">選手2を変更</button>';
          }else{
            act='<button type="button" class="mini" onclick="openEdit('+i+',1)">選手を変更</button>';
          }
          act+='<button type="button" class="mini danger" onclick="openCancel('+i+')">取り消す</button>';
        }else if(e.lock_reason){
          act='<span style="font-size:11.5px;color:var(--st-mute)">'+esc(e.lock_reason)+'</span>';
        }
        if(!e.cancelled){sum+=e.fee||0;live++;people++;}
        return '<div class="prow'+(e.cancelled?' is-off':'')+'"><div class="top"><div><div class="nm">'+who+'</div>'+(sub?'<div class="sub">'+sub+'</div>':'')+
          '</div><div class="st"><span class="yen">'+(e.cancelled?"—":yen(e.fee))+'</span>'+(e.cancelled?'<span class="badge">取消</span>':statusBadge(e.status))+'</div></div>'+
          (act?'<div class="acts">'+act+'</div>':'')+'</div>';
      }).join("");
      var c=cls(ev),id="ev"+gi;
      chips+='<a class="chip '+c+'" href="#'+id+'">'+esc(ev)+'</a>';
      cards+='<section class="evc '+c+'" id="'+id+'"><header>'+numTag(ev)+'<h3>'+esc(ev)+'</h3><span class="cnt">'+live+'名 / '+yen(sum)+'</span></header>'+rows+'</section>';
    });
    document.getElementById("rChips").innerHTML=chips;
    document.getElementById("rEvents").innerHTML=cards||'<p style="color:var(--st-mute)">エントリーがありません</p>';
    document.getElementById("rEvCount").textContent=names.length?(names.length+"種目 "+people+"名"):"";
    document.getElementById("rTotal").textContent=yen(d.total_amount);
    // 合計の補足: 種目別の参加料(取り消した出場は除く)。残りはオプション(弁当など)
    var live=0,parts=[];
    names.forEach(function(ev){var sm=0;groups[ev].forEach(function(x){if(!x.e.cancelled)sm+=x.e.fee||0;});live+=sm;if(sm>0)parts.push(ev+" "+sm.toLocaleString("ja-JP")+"円");});
    var optSum=(d.total_amount||0)-live;if(optSum>0)parts.push("オプション "+optSum.toLocaleString("ja-JP")+"円");
    document.getElementById("rTotalSub").textContent=parts.join(" / ");
    renderParticipantFees(document.getElementById("rParticipantFees"), d.participant_fees);
    show("result",true);
  }

  // ── 申込後の選手変更(締切前・組合せ作成前のみ) ──────────────────
  var LAST=null;
  var candidateTicket=null;
  function applicantPlayerSearch(tournamentId) {
    var url="/api/public/tournaments/"+encodeURIComponent(tournamentId);
    return async function search(name,team,retried) {
      if (!candidateTicket || candidateTicket.tournamentId!==tournamentId) {
        var ticket=fetch(url+"/suggest-ticket",{method:"POST"}).then(function(r){
          if(!r.ok)throw new Error("候補の確認に失敗");
          return r.json();
        });
        candidateTicket={tournamentId:tournamentId,pending:ticket};
      }
      var session=candidateTicket, data;
      try { data=await session.pending; }
      catch (error) { if(candidateTicket===session)candidateTicket=null; throw error; }
      if(!data.players)return null;
      var params=new URLSearchParams({q:name,team:team||""});
      async function request(ticket) {
        return fetch(url+"/suggest/players?"+params,{headers:{"X-Suggest-Ticket":ticket}});
      }
      var response=await request(data.ticket);
      if(response.status===401 && !retried) {
        if(candidateTicket===session)candidateTicket=null;
        return search(name,team,true);
      }
      if(!response.ok)throw new Error("候補の取得に失敗");
      var result=await response.json();
      return result.items.map(function(p){return {id:p.player_id,name:p.name,team:p.team,team_label:p.team_label,furigana:p.furigana};});
    };
  }
  function openEdit(idx,slot){
    var e=(LAST&&LAST.entries||[])[idx]; if(!e)return;
    var cur = slot===2 ? (e.name2||e.partner_name||"") : (e.name1||e.name||"");
    var curFuri = slot===2 ? (e.furigana2||"") : (e.furigana||"");
    var curTeam = slot===2 ? (e.team2||"") : (e.team||"");
    var dialog=modal("選手を変更",
      '<div class="fld"><label>新しい選手の氏名</label>'+
      '<input id="mName" data-k="modal.name" aria-label="新しい選手の氏名" type="text" value="'+esc(cur)+'" placeholder="例: 鈴木 三郎"></div>'+
      '<div class="fld"><label>ふりがな</label>'+
      '<input id="mFuri" data-k="modal.furigana" aria-label="ふりがな" type="text" value="'+esc(curFuri)+'" placeholder="例: すずき さぶろう"></div>'+
      '<div class="fld"><label>所属</label>'+
      '<input id="mTeam" data-k="modal.team" aria-label="所属" type="text" value="'+esc(curTeam)+'" placeholder="例: 釧路湖陵"></div>'+
      '<div class="fld"><label>変更の理由（任意）</label>'+
      '<input id="mReason" type="text" placeholder="例: ケガのため"></div>'+
      '<div class="note">変更前: '+esc(e.event)+' / '+esc(cur||"(未記入)")+'</div>',
      "この内容で変更する",
      function(){
        return send("/entrants/"+encodeURIComponent(e.entrant_id)+"/replace",{
          slot:slot, player_id:document.getElementById("mName").dataset.sePlayerId,
          name:val("mName"), furigana:val("mFuri"), team:val("mTeam"), reason:val("mReason"),
        });
      });
    if(LAST.player_suggestions) {
      window.KTTASubEditor.injectCss();
      window.KTTASubEditor.wirePlayerSuggestions(dialog, applicantPlayerSearch(LAST.tournament.id));
    }
  }
  function openCancel(idx){
    var e=(LAST&&LAST.entries||[])[idx]; if(!e)return;
    modal("出場を取り消す",
      '<div class="note">'+esc(e.event)+' / '+esc(e.name||"")+' の出場を取り消します。<br>'+
      'この操作の後、同じ内容で申し込み直すことはできません（再度お申し込みください）。</div>'+
      '<div class="fld"><label>取消の理由（任意）</label>'+
      '<input id="mReason" type="text" placeholder="例: 部活の都合により"></div>',
      "取り消す",
      function(){
        return send("/entrants/"+encodeURIComponent(e.entrant_id)+"/cancel",{ reason:val("mReason") });
      }, true);
  }
  function val(id){var el=document.getElementById(id);return el?String(el.value||"").trim():"";}
  function send(path,body){
    return fetch("/api/applicant"+path,{
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body),
    }).then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};});})
      .then(function(x){
        if(!x.ok||x.j.error){ return { error: x.j.error||"変更できませんでした" }; }
        render(x.j);
        return { ok:true };
      })
      .catch(function(){ return { error:"通信エラーが発生しました。時間をおいて再度お試しください。" }; });
  }
  // 簡易モーダル(この画面だけで使う。外部ライブラリ不要)
  function modal(title, bodyHtml, okLabel, onOk, danger){
    var bg=document.createElement("div");
    bg.className="mbg";
    bg.innerHTML='<div class="mbox" role="dialog" aria-modal="true">'+
      '<h3>'+esc(title)+'</h3>'+
      '<div class="mbody">'+bodyHtml+'</div>'+
      '<div class="merr" id="mErr"></div>'+
      '<div class="mfoot">'+
      '<button type="button" class="btn ghost" id="mCancel">やめる</button>'+
      '<button type="button" class="btn'+(danger?" danger":"")+'" id="mOk">'+esc(okLabel)+'</button>'+
      '</div></div>';
    document.body.appendChild(bg);
    var close=function(){ if(bg.parentNode)bg.parentNode.removeChild(bg); };
    bg.querySelector("#mCancel").addEventListener("click",close);
    bg.addEventListener("click",function(ev){ if(ev.target===bg)close(); });
    var ok=bg.querySelector("#mOk");
    ok.addEventListener("click",function(){
      ok.disabled=true; ok.textContent="送信中…";
      Promise.resolve(onOk()).then(function(r){
        if(r&&r.error){
          bg.querySelector("#mErr").textContent=r.error;
          ok.disabled=false; ok.textContent=okLabel;
          return;
        }
        close();
      });
    });
    var first=bg.querySelector("input"); if(first)first.focus();
    return bg;
  }

  function lookup(token){
    token=String(token||"").trim();
    var input=document.getElementById("tokenInput");
    input.removeAttribute("aria-invalid");input.setAttribute("aria-describedby","tokenHelp");
    if(!token){tokenError("申込番号を入力してください。");return;}
    var button=document.querySelector("#lookupForm button");
    if(button.disabled)return;
    button.disabled=true; input.readOnly=true;
    var target;
    show("result",false);
    setMsg("");
    var tournamentId=new URLSearchParams(location.search).get("tournament")||"";
    fetch("/api/auth/applicant/session",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:token,tournament_id:tournamentId})})
      .then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};});})
      .then(function(x){
        if(!x.ok||x.j.error){tokenError(esc(x.j.error||"申込が見つかりませんでした。番号をご確認ください。"));return;}
        target=x.j.submission_id;
        return fetch("/api/applicant/me").then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};});});
      }).then(function(x){
        if(!x)return;
        if(!x.ok||x.j.error){setMsg(esc(x.j.error||"申込内容を読み込めませんでした。"));return;}
        if(!target||target!==x.j.submission_id){tokenError("確認中の申込が切り替わりました。申込番号を再度ご確認ください。");return;}
        document.getElementById("rToken").textContent=token.normalize("NFKC").replace(/[^A-Za-z0-9]/g,"").slice(-4).toUpperCase();
        input.value="";
        document.getElementById("recoveryForm").reset();
        render(x.j);
      })
      .catch(function(){setMsg("通信エラーが発生しました。時間をおいて再度お試しください。");})
      .finally(function(){button.disabled=false;input.readOnly=false;});
  }

  // ── 申込全体の修正(連絡先・種目・選手・オプション) ──────────────
  var editSaver=null;
  function showOfficeNotice(el,job,tries){
    if(!el.isConnected)return;
    var office=job.office_state||job.state, applicant=job.applicant_state||job.state;
    receiptNotice({kind:"change",state:applicant});
    el.textContent=office==="sent"?"事務局へ送信しました。":office==="failed"?"事務局へのメールは未送信です。修正は保存されています。":office==="restore_hold"?"事務局へのメールは送信状況を確認中です。修正は保存されています。":"事務局へのメールは送信待ちです。";
    el.textContent+=applicant==="not_requested"?" この修正はPDF添付開始前の通知です。":applicant==="sent"?" 申込先のメールアドレスへPDFの控えを送信しました。":applicant==="failed"?" PDFの控えは未送信です。事務局で再送できます。":applicant==="restore_hold"?" PDFの控えは送信状況を確認中です。":" PDFの控えは送信待ちです。";
    if(job.state==="sent"||job.state==="failed"||job.state==="restore_hold")return;
    if(!job.id||tries>=15)return;
    setTimeout(function(){
      if(!el.isConnected)return;
      fetch("/api/applicant/submission/notification/"+encodeURIComponent(job.id))
        .then(function(r){return r.ok?r.json():job;})
        .then(function(next){showOfficeNotice(el,next,tries+1);})
        .catch(function(){showOfficeNotice(el,job,tries+1);});
    },2000);
  }
  function openFullEdit(){
    var err=document.getElementById("editErr"); err.textContent="";
    var target=LAST?.submission_id;
    fetch("/api/applicant/edit-view").then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};});})
      .then(function(x){
        if(!x.ok||!x.j?.ok||!x.j.submission?.id){ setMsg(esc(x.j?.error||"修正画面を開けませんでした。")); return; }
        if(target&&target!==x.j.submission.id){setMsg("開いている申込が切り替わりました。元の申込番号を入力し直してください。");return;}
        editSaver=window.KTTASubEditor.createSaver("/api/applicant/submission","POST",x.j.submission.id,x.j.revision);
        document.getElementById("editBody").inert=false;
        document.getElementById("editSave").textContent="保存する";
        window.KTTASubEditor.injectCss();
        window.KTTASubEditor.render(document.getElementById("editBody"), x.j, { admin:false,
          searchPlayers: LAST && LAST.player_suggestions ? applicantPlayerSearch(x.j.tournament.id) : null,
          checkDuplicate:function(ev,name){
          return fetch("/api/applicant/check-duplicate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({event:ev,name:name})})
            .then(function(r){return r.ok?r.json():{};}).then(function(j){return !!j.duplicate;});
        } });
        show("result",false); show("editPane",true);
        window.scrollTo(0,0);
      })
      .catch(function(){ setMsg("通信エラーが発生しました。時間をおいて再度お試しください。"); });
  }
  function closeFullEdit(){
    if(document.getElementById("editSave").disabled)return;
    if(editSaver?.pending&&!window.confirm("保存結果はまだ確認できません。入力を残すには画面を閉じず、保存結果を確認してください。閉じますか？"))return;
    editSaver=null;
    show("editPane",false);
    show("result",true);
  }
  async function saveFullEdit(){
    var btn=document.getElementById("editSave"), err=document.getElementById("editErr");
    if(btn.disabled||!editSaver)return;
    var form=document.getElementById("editBody");
    var body=editSaver.pending?null:window.KTTASubEditor.collect(form);
    btn.disabled=true; form.inert=true;
    err.textContent=editSaver.pending?"保存結果を確認しています…":"保存を確認しています…";
    var result;
    try { result=await editSaver.save(body); }
    finally {
      form.inert=editSaver.pending;
      btn.disabled=false;
      btn.textContent=editSaver.pending?"保存を確認・再試行":"保存する";
    }
    if(result.ok!==true){ err.textContent=result.error; btn.focus({preventScroll:true}); return; }
    var lines=(result.changes||[]).map(function(c){return "<li>"+esc((c.event?c.event+"：":"")+c.summary)+"</li>";}).join("");
    if(result.submission)render(result.submission);
    closeFullEdit();
    document.getElementById("msg").innerHTML='<div class="card"><div class="msg" role="status" style="background:var(--ok-bg);color:var(--ok)">'+
      (result.unchanged?'保存済みの内容と同じです。':'修正を保存しました。')+
      '<div id="officeNotice"></div>'+
      (lines?'<ul style="margin:8px 0 0;padding-left:1.2em;text-align:left">'+lines+'</ul>':'')+'</div></div>';
    if(result.notification)showOfficeNotice(document.getElementById("officeNotice"),result.notification,0);
    window.scrollTo(0,0);
  }
  document.getElementById("editOpen").addEventListener("click",openFullEdit);
  document.getElementById("editCancel").addEventListener("click",closeFullEdit);
  document.getElementById("editSave").addEventListener("click",saveFullEdit);

  // 表の中のボタン(onclick)から呼べるように公開する。この画面は即席のIIFEで包まれているため。
  window.openEdit=openEdit;
  window.openCancel=openCancel;

  document.getElementById("lookupForm").addEventListener("submit",function(e){
    e.preventDefault();lookup(document.getElementById("tokenInput").value);
  });
  document.getElementById("endLookup").addEventListener("click",async function(){
    if(!LAST?.submission_id||this.disabled)return;
    this.disabled=true;
    try {
      var r=await fetch("/api/auth/session",{method:"DELETE",headers:{"X-Applicant-Submission":LAST.submission_id}});
      if(!r.ok&&r.status!==401&&r.status!==409)throw new Error();
      LAST=null;
      show("result",false);
      location.reload();
    } catch(e) {
      this.disabled=false;
      setMsg("確認を終了できませんでした。通信状態を確認して、再度お試しください。");
    }
  });
  window.addEventListener("pageshow",function(e){if(e.persisted&&LAST)location.reload();});
  var recoveryForm=document.getElementById("recoveryForm");
  recoveryForm.addEventListener("submit",async function(e){
    e.preventDefault();
    var button=recoveryForm.querySelector("button"), feedback=document.getElementById("recoveryFeedback");
    if(button.disabled)return;
    button.disabled=true;
    feedback.classList.remove("is-error");
    feedback.textContent="再発行を受け付けています。";
    try {
      var response=await fetch(recoveryForm.action,{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify(Object.fromEntries(new FormData(recoveryForm)))});
      var data=await response.json();
      feedback.classList.toggle("is-error",!response.ok);
      feedback.textContent=response.ok?data.message:data.error || "再発行できませんでした。時間をおいてお試しください。";
      if(response.ok)recoveryForm.reset();
    } catch(e) {
      feedback.classList.add("is-error");
      feedback.textContent="通信できませんでした。時間をおいてお試しください。";
    } finally {button.disabled=false;}
  });
</script>
</body>
</html>`;
}

module.exports = {
  buildEntryUnavailableHTML,
  buildEntryFormHTML,
  buildApplicantStatusHTML,
  buildEntryLandingHTML,
};
