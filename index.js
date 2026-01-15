/**
 * ir-worker: TDnet RSS監視 → Slack通知（重要度★ + タグ + 整形）
 *
 * 重要:
 * - 本WorkerはRSSの「タイトル等のメタ情報」をもとに分類・要約(短文)する設計。
 * - PDF本文の転載/保存はしない（リンクのみ）。
 * - RSS取得元は差し替え可能（env.FEED_URL）。
 *
 * 必須:
 * - env.KV (Workers KV)
 * - env.SLACK_WEBHOOK_URL (Secret)
 * - env.FEED_URL (RSS URL)
 */

const KV_KEYS = {
  LAST_GUID: "last_guid",
  LAST_RUN: "last_run_iso",
  LAST_STATUS: "last_status",
};

const DEFAULTS = {
  MAX_ITEMS_PER_RUN: 25,   // 取りすぎ防止
  SLACK_MAX_LINES: 45,     // Slackが長くなりすぎ防止（バッチ投稿の上限）
};

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      const action = url.searchParams.get("action") || "";

      // 互換: /?action=xxx
      if (action === "status") return await handleStatus(env);
      if (action === "run") return await handleRun(env, { manual: true });
      if (action === "reset") return await handleReset(env);
      if (action === "slack_test") return await handleSlackTest(env);

      // デフォルト案内
      return new Response(
        [
          "ir-worker is running.",
          "Actions:",
          "  /?action=status",
          "  /?action=run",
          "  /?action=reset",
          "  /?action=slack_test",
        ].join("\n"),
        { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    } catch (err) {
      return new Response(`Error: ${String(err?.stack || err)}`, { status: 500 });
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleRun(env, { manual: false }));
  },
};

/* =========================
 * Actions
 * ========================= */

async function handleStatus(env) {
  const [lastGuid, lastRun, lastStatus] = await Promise.all([
    env.KV.get(KV_KEYS.LAST_GUID),
    env.KV.get(KV_KEYS.LAST_RUN),
    env.KV.get(KV_KEYS.LAST_STATUS),
  ]);

  const body = {
    ok: true,
    feedUrl: env.FEED_URL || null,
    last_guid: lastGuid || null,
    last_run_iso: lastRun || null,
    last_status: lastStatus || null,
  };
  return json(body);
}

async function handleReset(env) {
  await Promise.all([
    env.KV.delete(KV_KEYS.LAST_GUID),
    env.KV.delete(KV_KEYS.LAST_RUN),
    env.KV.put(KV_KEYS.LAST_STATUS, "reset"),
  ]);

  return json({ ok: true, action: "reset", message: "KV reset done (last_guid cleared)." });
}

async function handleSlackTest(env) {
  await postToSlack(env, {
    text: "ir-worker slack_test: webhook is working ✅",
    blocks: [
      headerBlock("ir-worker slack_test ✅"),
      sectionBlock("Webhook投稿テストです。"),
      contextBlock([`time: ${new Date().toISOString()}`]),
    ],
  });
  return json({ ok: true, action: "slack_test", message: "Posted test message to Slack." });
}

async function handleRun(env, { manual }) {
  const started = new Date().toISOString();
  await env.KV.put(KV_KEYS.LAST_RUN, started);

  const feedUrl = env.FEED_URL;
  if (!feedUrl) {
    await env.KV.put(KV_KEYS.LAST_STATUS, "error: FEED_URL missing");
    return json({ ok: false, error: "FEED_URL is not set" }, 400);
  }

  // 1) RSS取得
  let xml;
  try {
    const res = await fetch(feedUrl, {
      headers: { "user-agent": "ir-worker/1.0 (Cloudflare Workers)" },
      cf: { cacheTtl: 0, cacheEverything: false },
    });
    if (!res.ok) throw new Error(`Feed fetch failed: ${res.status} ${res.statusText}`);
    xml = await res.text();
  } catch (e) {
    await env.KV.put(KV_KEYS.LAST_STATUS, `error: fetch failed (${String(e)})`);
    return json({ ok: false, error: String(e) }, 502);
  }

  // 2) RSS parse（簡易XML抽出）
  const items = parseRssItems(xml).slice(0, DEFAULTS.MAX_ITEMS_PER_RUN);

  // 3) last_guid 以降の新着だけ抽出
  const lastGuid = (await env.KV.get(KV_KEYS.LAST_GUID)) || null;

  // RSSは基本「新しい順」の想定だが、提供元が変わる可能性があるので、
  // いったん "出現順" を信じつつ lastGuid までを新着扱いにする。
  // lastGuid が見つからない場合: 初回 or 仕様変更 → "最新1件だけ通知"に抑制
  let newItems = [];
  if (!lastGuid) {
    if (items.length > 0) newItems = [items[0]];
  } else {
    for (const it of items) {
      if ((it.guid || it.link) === lastGuid) break;
      newItems.push(it);
    }
  }

  // 4) 新着が無ければ終了
  if (newItems.length === 0) {
    await env.KV.put(KV_KEYS.LAST_STATUS, `ok: no new items (${manual ? "manual" : "cron"})`);
    return json({ ok: true, action: "run", newCount: 0, last_guid: lastGuid });
  }

  // 5) 分類（★＋タグ）して “読むべき順” に並び替え
  const enriched = newItems.map(enrichItem);
  enriched.sort((a, b) => {
    if (b.stars !== a.stars) return b.stars - a.stars;
    // pubDateが無ければ最後
    return (b.pubTime || 0) - (a.pubTime || 0);
  });
  // ★いくつ以上をAI要約するか（固定費を抑えるためデフォルト4）
  const MIN_STARS_FOR_AI = 4;

  for (const it of enriched) {
    if (it.stars < MIN_STARS_FOR_AI) continue;
    if (!it.link) continue;

    try {
      it.ai_summary = await summarizePdfWithOpenAI(env, {
        pdfUrl: it.link,
        title: it.title,
      });
    } catch (e) {
      it.ai_summary = `（AI要約失敗: ${String(e).slice(0, 160)}）`;
    }
  }

  // 6) Slackにバッチ投稿（読みやすく）
  const slackPayload = buildSlackPayload(enriched, {
    feedUrl,
    note:
      "※取得元RSSは非公式の可能性があります。停止/仕様変更リスクがあるため、FEED_URL差し替え可能な設計にしています。",
  });

  try {
    await postToSlack(env, slackPayload);
  } catch (e) {
    await env.KV.put(KV_KEYS.LAST_STATUS, `error: slack failed (${String(e)})`);
    return json({ ok: false, error: String(e) }, 502);
  }

  // 7) last_guid 更新（今回の最上位を保存）
  const newestGuid = (items[0]?.guid || items[0]?.link) || null;
  if (newestGuid) await env.KV.put(KV_KEYS.LAST_GUID, newestGuid);

  await env.KV.put(
    KV_KEYS.LAST_STATUS,
    `ok: posted ${enriched.length} items (${manual ? "manual" : "cron"})`
  );

  return json({
    ok: true,
    action: "run",
    manual,
    feedUrl,
    last_guid_before: lastGuid,
    saved_last_guid: newestGuid,
    newCount: enriched.length,
    preview: enriched.slice(0, 5).map((x) => ({
      stars: x.stars,
      tags: x.tags,
      title: x.title,
      link: x.link,
    })),
  });
}

/* =========================
 * RSS parsing (簡易)
 * ========================= */

function parseRssItems(xml) {
  // <item> ... </item> をざっくり切り出し
  const itemBlocks = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  const items = itemBlocks.map((block) => {
    const title = decodeXml(getTag(block, "title") || "").trim();
    const link = decodeXml(getTag(block, "link") || "").trim();
    const guid = decodeXml(getTag(block, "guid") || "").trim();
    const pubDate = decodeXml(getTag(block, "pubDate") || "").trim();
    return { title, link, guid: guid || link, pubDate };
  });

  // title無しは除外
  return items.filter((it) => it.title);
}

function getTag(xmlBlock, tag) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = xmlBlock.match(re);
  return m ? m[1] : "";
}

function decodeXml(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)));
}

/* =========================
 * Classification (★ + tags)
 * ========================= */

function enrichItem(item) {
  const { stars, tags } = classifyTitle(item.title);

  const code = extractCode(item.title);
  const pubTime = parsePubDate(item.pubDate);

  return {
    ...item,
    stars,
    tags,
    code,
    pubTime,
  };
}

function parsePubDate(s) {
  // RSSの形式が色々あるので Date に投げる（失敗したら null）
  if (!s) return 0;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function extractCode(title) {
  // よくある4桁コード抽出
  const m = title.match(/(?:\b|[^0-9])(\d{4})(?:\b|[^0-9])/);
  return m ? m[1] : null;
}

function classifyTitle(titleRaw) {
  const title = normalize(titleRaw);

  // ★5: 上方修正/増配/自社株買い/優待新設 など
  const star5 = [
    { k: ["上方修正", "業績予想", "予想を修正", "通期予想を修正"], tag: "上方修正" },
    { k: ["増配", "配当予想の修正", "配当予想を修正", "記念配当", "特別配当"], tag: "増配" },
    { k: ["自己株式取得", "自社株買", "自己株式の取得", "自己株式消却", "消却"], tag: "自社株" },
    { k: ["株主優待", "優待", "株主優待制度", "優待制度"], tag: "優待" },
    { k: ["決算説明資料", "決算説明会", "補足資料"], tag: "説明資料" },
  ];

  // ★4: 注意系/下方/希薄化/大型イベント
  const star4 = [
    { k: ["下方修正"], tag: "下方修正" },
    { k: ["公募増資", "第三者割当", "新株予約権", "CB", "転換社債", "希薄化"], tag: "希薄化" },
    { k: ["M&A", "買収", "子会社化", "事業譲渡", "合弁", "資本業務提携"], tag: "M&A/提携" },
    { k: ["訴訟", "不正", "不適切", "特別損失", "減損"], tag: "ネガ注意" },
    { k: ["上場", "IPO", "市場変更", "プライム", "スタンダード", "グロース"], tag: "市場" },
  ];
// ★3: 決算短信・有報
const star3 = [
  { k: ["決算短信", "四半期決算短信", "通期決算短信"], tag: "決算短信" },
  { k: ["有価証券報告書", "四半期報告書"], tag: "開示書類" },
  { k: ["業績予想", "通期予想"], tag: "業績予想" },
];

// ★2: 決算説明・質疑応答・月次・進捗
const star2 = [
  { k: ["決算説明資料", "決算説明会資料", "補足資料"], tag: "決算説明" },
  { k: ["質疑応答", "Q&A", "QA"], tag: "質疑応答" },
  { k: ["月次", "kpi", "受注", "販売状況", "稼働"], tag: "月次/KPI" },
  { k: ["上場維持基準", "市場区分", "グロース", "スタンダード", "プライム"], tag: "市場" },
];


  // ★1: 形式的なお知らせ
  const star1 = [
    { k: ["お知らせ", "公告", "定款", "株主総会", "議決権", "人事", "役員", "異動", "組織変更"], tag: "お知らせ" },
    { k: ["支配株主", "主要株主", "大量保有", "変更報告"], tag: "株主" },
  ];

  // 判定：上から優先
  const hit = [];

  for (const r of star5) if (includesAny(title, r.k)) hit.push({ stars: 5, tag: r.tag });
  if (hit.length) return { stars: 5, tags: uniq(hit.map((x) => x.tag)) };

  for (const r of star4) if (includesAny(title, r.k)) hit.push({ stars: 4, tag: r.tag });
  if (hit.length) return { stars: 4, tags: uniq(hit.map((x) => x.tag)) };

  for (const r of star3) if (includesAny(title, r.k)) hit.push({ stars: 3, tag: r.tag });
  if (hit.length) return { stars: 3, tags: uniq(hit.map((x) => x.tag)) };

  for (const r of star2) if (includesAny(title, r.k)) hit.push({ stars: 2, tag: r.tag });
  if (hit.length) return { stars: 2, tags: uniq(hit.map((x) => x.tag)) };

  for (const r of star1) if (includesAny(title, r.k)) hit.push({ stars: 1, tag: r.tag });
  if (hit.length) return { stars: 1, tags: uniq(hit.map((x) => x.tag)) };

  return { stars: 1, tags: ["その他"] };
}

function normalize(s) {
  return (s || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[（(].*?[）)]/g, (m) => m); // いったん残す（必要なら消してOK）
}

function includesAny(text, keywords) {
  for (const k of keywords) {
    if (!k) continue;
    if (text.includes(k.toLowerCase())) return true;
  }
  return false;
}

function uniq(arr) {
  return [...new Set(arr)].filter(Boolean);
}

/* =========================
 * Slack formatting
 * ========================= */

function buildSlackPayload(items, { feedUrl, note }) {
  const now = new Date();

  // Slack blocks は最大 50。安全側に 45 で運用。
  const MAX_BLOCKS = 45;

  const blocks = [];
  blocks.push(headerBlock(`TDnet 新着 ${items.length}件（読むべき順）`));
  blocks.push(
    contextBlock([
      `time: ${now.toISOString()}`,
      `source: ${feedUrl}`,
    ])
  );
  if (note) blocks.push(contextBlock([note]));

  // ここまでで使ったブロック数
  const baseBlocks = blocks.length;

  // 1件あたり基本 2ブロック（section + divider）
  const blocksPerItem = 2;

  // 収まる件数に自動で絞る（最低1件は出す）
  const maxItems = Math.max(1, Math.floor((MAX_BLOCKS - baseBlocks) / blocksPerItem));
  const top = items.slice(0, maxItems);

  for (let i = 0; i < top.length; i++) {
    const it = top[i];
    const stars = "★".repeat(it.stars) + "☆".repeat(5 - it.stars);
    const tags = it.tags && it.tags.length ? it.tags.map((t) => `#${t}`).join(" ") : "";
    const code = it.code ? `\`${it.code}\`` : "";
    const title = escapeSlack(it.title);
    const link = it.link ? `<${it.link}|PDF/開示リンク>` : "(linkなし)";

    const headline = `*${stars}* ${code} ${tags}`.trim();
    const body = `• ${title}\n• ${link}`;

let ai = "";
if (it.ai_summary) {
  const trimmed = it.ai_summary.length > 900 ? it.ai_summary.slice(0, 900) + "…" : it.ai_summary;
  ai = `\n\n*AI要約*\n${escapeSlack(trimmed)}`;
}

blocks.push(sectionBlock(`${headline}\n${body}${ai}`));


    // 最後だけ divider を省略してブロック節約
    if (i !== top.length - 1) blocks.push(dividerBlock());
  }

  if (items.length > top.length) {
    blocks.push(
      sectionBlock(`…ほか ${items.length - top.length}件（Slack制限のため省略）`)
    );
  }

  const text = `TDnet 新着 ${items.length}件（読むべき順）`;
  return { text, blocks };
}


function escapeSlack(s) {
  return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function headerBlock(text) {
  return {
    type: "header",
    text: { type: "plain_text", text: text.slice(0, 150), emoji: true },
  };
}
function sectionBlock(text) {
  return { type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } };
}
function contextBlock(elements) {
  return {
    type: "context",
    elements: elements.map((t) => ({ type: "mrkdwn", text: t.slice(0, 2000) })),
  };
}
function dividerBlock() {
  return { type: "divider" };
}

/* =========================
 * Slack post
 * ========================= */

async function postToSlack(env, payload) {
  const webhook = env.SLACK_WEBHOOK_URL;
  if (!webhook) throw new Error("SLACK_WEBHOOK_URL secret is not set");

  const res = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Slack webhook failed: ${res.status} ${res.statusText} ${t}`);
  }
}
async function summarizePdfWithOpenAI(env, { pdfUrl, title }) {
  if (!env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not set");

  const prompt = `
あなたは証券アナリストの補助AIです。売買判断はしません。
PDFの内容から「変化点」だけを抽出し、短く整理してください。

【出力フォーマット（必ずこの形）】
【注目ポイント】箇条書き3〜5点
【ポジティブ要因】箇条書き1〜3点
【注意点・リスク】箇条書き1〜3点

【タイトル】
${title}
`.trim();

  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: "gpt-5.2",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: prompt },
            { type: "input_file", file_url: pdfUrl },
          ],
        },
      ],
      max_output_tokens: 700,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`OpenAI error ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  }

  return data.output_text || "(要約が空でした)";
}


function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

