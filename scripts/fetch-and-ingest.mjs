const REQUEST_TIMEOUT_MS = 12000;
const BETWEEN_DELAY_MS = 1000;
const MAX_NEWS = 5;

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const COUNTRIES = [
  {
    id: "840",
    code: "US",
    acceptLang: "en-US,en;q=0.9",
    trendsUrl: "https://trends.google.com/trending/rss?geo=US",
    newsUrl: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en",
  },
  {
    id: "158",
    code: "TW",
    acceptLang: "zh-TW,zh;q=0.9,en;q=0.8",
    trendsUrl: "https://trends.google.com/trending/rss?geo=TW",
    newsUrl: "https://news.google.com/rss?hl=zh-TW&gl=TW&ceid=TW:zh-Hant",
  },
  {
    id: "392",
    code: "JP",
    acceptLang: "ja,en;q=0.8",
    trendsUrl: "https://trends.google.com/trending/rss?geo=JP",
    newsUrl: "https://news.google.com/rss?hl=ja&gl=JP&ceid=JP:ja",
  },
  {
    id: "410",
    code: "KR",
    acceptLang: "ko,en;q=0.8",
    trendsUrl: "https://trends.google.com/trending/rss?geo=KR",
    newsUrl: "https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko",
  },
];

const rawWorkerUrl = (process.env.WORKER_URL || "").trim();
const adminToken = (process.env.ADMIN_TOKEN || "").trim();

if (!rawWorkerUrl || !adminToken) {
  console.error("Missing WORKER_URL or ADMIN_TOKEN environment variable.");
  process.exit(1);
}

const baseWorkerUrl = rawWorkerUrl
  .replace(/\/+\$/, "")
  .replace(/\/api\/(news|ingest|refresh)\$/, "");

async function main() {
  const payload = { countries: {} };

  for (const cfg of COUNTRIES) {
    const errors = [];
    let trendItems = [];
    let fallbackHeadlines = [];

    try {
      const xml = await fetchText(cfg.trendsUrl, cfg.acceptLang);
      trendItems = parseTrendsRssItems(xml);
    } catch (err) {
      errors.push(`trends: ${err.message}`);
    }

    const topKeyword = trendItems[0]?.keyword || "";
    const trendNews = pickNewsFromTrends(trendItems, MAX_NEWS);

    // 只有 Trends 不足 5 則時才補打 Google News RSS，降低外部請求與 429 風險
    if (trendNews.length < MAX_NEWS) {
      await sleep(BETWEEN_DELAY_MS);
      try {
        const xml = await fetchText(cfg.newsUrl, cfg.acceptLang);
        fallbackHeadlines = parseGoogleNewsRss(xml);
      } catch (err) {
        errors.push(`news: ${err.message}`);
      }
    }

    const news = mergeUnique(trendNews, fallbackHeadlines, MAX_NEWS);
    const withImages = news.filter((item) => Boolean(item.image)).length;
    console.log(
      `[${cfg.code}] keyword="${topKeyword}" news=${news.length} withImages=${withImages} errors=${JSON.stringify(errors)}`
    );

    payload.countries[cfg.id] = {
      keyword: topKeyword,
      news,
      errors,
    };

    await sleep(BETWEEN_DELAY_MS);
  }

  const ingestUrl = `${baseWorkerUrl}/api/ingest`;
  const res = await fetch(ingestUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${adminToken}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });

  const text = await res.text();
  console.log(`Ingest HTTP ${res.status}:`, text);

  if (!res.ok) process.exit(1);
  const parsed = JSON.parse(text);
  if (!parsed.ok) process.exit(1);
}

async function fetchText(url, acceptLang) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      "Accept-Language": acceptLang,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function parseTrendsRssItems(xml) {
  return extractAllBlocks(xml, "item")
    .map((item) => {
      const keyword = extractTag(item, "title");
      const picture = extractTag(item, "ht:picture");
      const pictureSource = extractTag(item, "ht:picture_source");
      const news = extractAllBlocks(item, "ht:news_item")
        .map((nb) => {
          const title = extractTag(nb, "ht:news_item_title");
          const url = extractTag(nb, "ht:news_item_url");
          const source = extractTag(nb, "ht:news_item_source");
          const itemPicture = extractTag(nb, "ht:news_item_picture");

          // 優先用新聞本身縮圖，沒有則退回該趨勢的代表圖
          const image = isSafeHttpUrl(itemPicture)
            ? itemPicture
            : isSafeHttpUrl(picture)
              ? picture
              : "";
          const imageSource = isSafeHttpUrl(itemPicture)
            ? source
            : isSafeHttpUrl(picture)
              ? pictureSource
              : "";

          return { title, url, source, image, imageSource };
        })
        .filter((entry) => entry.title && isSafeHttpUrl(entry.url));

      return { keyword, picture, pictureSource, news };
    })
    .filter((entry) => entry.keyword || entry.news.length > 0);
}

// 先從各個熱門趨勢輪流取第 1 則新聞，確保話題多元且盡量每則都有圖片
function pickNewsFromTrends(trendItems, limit) {
  const candidates = [];
  for (let newsIdx = 0; newsIdx < 3; newsIdx++) {
    for (const trend of trendItems) {
      if (trend.news[newsIdx]) {
        candidates.push(trend.news[newsIdx]);
      }
    }
  }
  return mergeUnique(candidates, [], limit);
}

function parseGoogleNewsRss(xml) {
  const list = [];
  for (const item of extractAllBlocks(xml, "item")) {
    const rawTitle = extractTag(item, "title");
    const url = extractTag(item, "link");
    const source = extractTag(item, "source");
    const title =
      source && rawTitle.endsWith(` - ${source}`)
        ? rawTitle.slice(0, -` - ${source}`.length).trim()
        : rawTitle.trim();
    if (title && isSafeHttpUrl(url)) {
      list.push({ title, url, source, image: "", imageSource: "" });
    }
    if (list.length >= 10) break;
  }
  return list;
}

function mergeUnique(primary, secondary, limit) {
  const out = [];
  const seenTitles = new Set();
  const seenUrls = new Set();
  for (const item of [...primary, ...secondary]) {
    if (out.length >= limit) break;
    const nt = item.title.toLowerCase().replace(/\s+/g, "");
    const nu = item.url.replace(/\/+\$/, "");
    if (seenTitles.has(nt) || seenUrls.has(nu)) continue;
    seenTitles.add(nt);
    seenUrls.add(nu);
    out.push(item);
  }
  return out;
}

function extractAllBlocks(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^\${}()|[\]\\]/g, "\\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  const out = [];
  let match;
  while ((match = re.exec(xml)) !== null) out.push(match[1]);
  return out;
}

function extractTag(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^\${}()|[\]\\]/g, "\\\$&");
  const re = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
  const match = xml.match(re);
  if (!match) return "";
  const trimmed = match[1].trim();
  const inner =
    trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")
      ? trimmed.slice(9, -3)
      : trimmed;
  return decodeEntities(inner).trim();
}

function decodeEntities(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (e, code) => {
    if (code === "amp") return "&";
    if (code === "lt") return "<";
    if (code === "gt") return ">";
    if (code === "quot") return '"';
    if (code === "apos") return "'";
    if (code.startsWith("#x")) {
      const cp = parseInt(code.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : e;
    }
    if (code.startsWith("#")) {
      const cp = parseInt(code.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : e;
    }
    return e;
  });
}

function isSafeHttpUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});