const REQUEST_TIMEOUT_MS = 12000;
const BETWEEN_DELAY_MS = 600;
const MAX_NEWS = 5;

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const COUNTRIES = [
  {
    id: "840",
    code: "US",
    acceptLang: "en-US,en;q=0.9",
    feeds: [
      { source: "NPR", url: "https://feeds.npr.org/1001/rss.xml" },
      { source: "NYT", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml" },
    ],
  },
  {
    id: "158",
    code: "TW",
    acceptLang: "zh-TW,zh;q=0.9,en;q=0.8",
    feeds: [
      { source: "公視新聞網", url: "https://news.pts.org.tw/xml/newsfeed.xml" },
      { source: "中央社", url: "https://feeds.feedburner.com/rsscna/politics" },
      { source: "中央社", url: "https://feeds.feedburner.com/rsscna/intworld" },
    ],
  },
  {
    id: "392",
    code: "JP",
    acceptLang: "ja,en;q=0.8",
    feeds: [
      { source: "NHK", url: "https://www.nhk.or.jp/rss/news/cat0.xml" },
      { source: "NHK", url: "https://www3.nhk.or.jp/rss/news/cat0.xml" },
      { source: "Yahoo!ニュース", url: "https://news.yahoo.co.jp/rss/topics/top-picks.xml" },
    ],
  },
  {
    id: "410",
    code: "KR",
    acceptLang: "ko,en;q=0.8",
    feeds: [
      { source: "연합뉴스", url: "https://www.yna.co.kr/rss/news.xml" },
      { source: "Yonhap News", url: "https://en.yna.co.kr/RSS/news.xml" },
    ],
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
    const collected = [];

    for (const feed of cfg.feeds) {
      if (collected.length >= MAX_NEWS) break;
      try {
        const xml = await fetchText(feed.url, cfg.acceptLang);
        const items = parseFeedItems(xml, feed.source);
        if (items.length === 0) {
          errors.push(`${feed.source}: empty feed`);
        } else {
          collected.push(...items);
        }
      } catch (err) {
        errors.push(`${feed.source}: ${err.message}`);
      }
      if (collected.length < MAX_NEWS) {
        await sleep(BETWEEN_DELAY_MS);
      }
    }

    const news = mergeUnique(collected, MAX_NEWS);
    const withImages = news.filter((item) => Boolean(item.image)).length;
    console.log(
      `[${cfg.code}] news=${news.length} withImages=${withImages} sources=${JSON.stringify(
        [...new Set(news.map((n) => n.source))]
      )} errors=${JSON.stringify(errors)}`
    );

    // keyword 留空，統一交由 Worker 用 AI 從這 5 則頭條自動提煉關鍵字
    payload.countries[cfg.id] = {
      keyword: "",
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
      Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      "Accept-Language": acceptLang,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function parseFeedItems(xml, defaultSource) {
  let blocks = extractAllBlocks(xml, "item");
  if (blocks.length === 0) {
    blocks = extractAllBlocks(xml, "entry");
  }

  const items = [];
  for (const block of blocks) {
    const rawTitle = extractTagText(block, "title");
    const title = cleanText(stripHtmlTags(rawTitle));
    const url = extractItemLink(block);
    if (!title || !isSafeHttpUrl(url)) continue;

    const image = extractItemImage(block);
    items.push({
      title,
      url,
      source: defaultSource,
      image,
      imageSource: image ? defaultSource : "",
    });
    if (items.length >= 15) break;
  }
  return items;
}

function extractItemLink(block) {
  // 1. RSS 2.0: <link>https://...</link>（排除 <atom:link>）
  const linkPairRe = /<link(?=\s|>)([^>]*)>([\s\S]*?)<\/link>/gi;
  let m;
  while ((m = linkPairRe.exec(block)) !== null) {
    const rel = getAttr(m[1], "rel").toLowerCase();
    if (rel === "self") continue;
    const textUrl = decodeEntities(stripCdata(m[2])).trim();
    if (isSafeHttpUrl(textUrl)) return textUrl;
  }

  // 2. Atom: <link rel="alternate" href="https://..." />
  const linkSelfRe = /<link(?=\s|\/)([^>]*?)\/?>/gi;
  let fallbackHref = "";
  while ((m = linkSelfRe.exec(block)) !== null) {
    const attrs = m[1];
    const rel = getAttr(attrs, "rel").toLowerCase();
    const href = decodeEntities(getAttr(attrs, "href")).trim();
    if (!isSafeHttpUrl(href)) continue;
    if (rel === "self" || rel === "enclosure") continue;
    if (rel === "alternate" || !rel) return href;
    if (!fallbackHref) fallbackHref = href;
  }
  return fallbackHref;
}

function extractItemImage(block) {
  // 1. <media:content url="..." />（多張時挑較寬者，略過音訊/影片與極小圖）
  const mediaRe = /<media:content\b([^>]*?)\/?>/gi;
  let bestUrl = "";
  let bestWidth = -1;
  let m;
  while ((m = mediaRe.exec(block)) !== null) {
    const attrs = m[1];
    const medium = getAttr(attrs, "medium").toLowerCase();
    const type = getAttr(attrs, "type").toLowerCase();
    if (medium === "audio" || medium === "video") continue;
    if (type && !type.startsWith("image/")) continue;
    const url = decodeEntities(getAttr(attrs, "url")).trim();
    const w = parseInt(getAttr(attrs, "width"), 10);
    if (!isSafeHttpUrl(url) || isTrackingImageUrl(url)) continue;
    if (Number.isFinite(w) && w > 0 && w <= 20) continue;
    const score = Number.isFinite(w) ? w : 0;
    if (score > bestWidth) {
      bestWidth = score;
      bestUrl = url;
    }
  }
  if (bestUrl) return bestUrl;

  // 2. <media:thumbnail url="..." />
  const thumbRe = /<media:thumbnail\b([^>]*?)\/?>/gi;
  while ((m = thumbRe.exec(block)) !== null) {
    const attrs = m[1];
    const url = decodeEntities(getAttr(attrs, "url")).trim();
    const w = parseInt(getAttr(attrs, "width"), 10);
    if (Number.isFinite(w) && w > 0 && w <= 20) continue;
    if (isSafeHttpUrl(url) && !isTrackingImageUrl(url)) return url;
  }

  // 3. <enclosure url="..." type="image/..." />
  const encRe = /<enclosure\b([^>]*?)\/?>/gi;
  while ((m = encRe.exec(block)) !== null) {
    const attrs = m[1];
    const url = decodeEntities(getAttr(attrs, "url")).trim();
    const type = getAttr(attrs, "type").toLowerCase();
    if (!isSafeHttpUrl(url) || isTrackingImageUrl(url)) continue;
    if (type.startsWith("image/") || /\.(?:jpe?g|png|webp)(?:\?|\$)/i.test(url)) {
      return url;
    }
  }

  // 4. <content:encoded> 或 <description> 內文 HTML 的 <img>（如 NPR）
  for (const tag of ["content:encoded", "description", "content", "summary"]) {
    const html = extractTagText(block, tag);
    if (!html) continue;
    const imgRe = /<img\b([^>]*?)\/?>/gi;
    while ((m = imgRe.exec(html)) !== null) {
      const attrs = m[1];
      const w = parseInt(getAttr(attrs, "width"), 10);
      const h = parseInt(getAttr(attrs, "height"), 10);
      if ((Number.isFinite(w) && w > 0 && w < 40) || (Number.isFinite(h) && h > 0 && h < 40)) {
        continue;
      }
      const src = decodeEntities(getAttr(attrs, "src")).trim();
      if (isSafeHttpUrl(src) && !isTrackingImageUrl(src)) return src;
    }
  }

  return "";
}

function isTrackingImageUrl(url) {
  return /(?:tracking\.npr\.org|doubleclick|google-analytics|feedburner|\/~r\/|\/pixel|1x1|spacer|beacon|analytics|\.svg(?:\?|\$))/i.test(
    url
  );
}

function mergeUnique(items, limit) {
  const out = [];
  const seenTitles = new Set();
  const seenUrls = new Set();
  for (const item of items) {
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
  const re = new RegExp(`<${escaped}(?=\\s|>)(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "gi");
  const out = [];
  let match;
  while ((match = re.exec(xml)) !== null) out.push(match[1]);
  return out;
}

function extractTagText(xml, tagName) {
  const escaped = tagName.replace(/[.*+?^\${}()|[\]\\]/g, "\\\$&");
  const re = new RegExp(`<${escaped}(?=\\s|>)(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${escaped}>`, "i");
  const match = xml.match(re);
  if (!match) return "";
  return decodeEntities(stripCdata(match[1])).trim();
}

function getAttr(attrs, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2] ?? "").trim() : "";
}

function stripCdata(str) {
  const trimmed = str.trim();
  if (trimmed.startsWith("<![CDATA[") && trimmed.endsWith("]]>")) {
    return trimmed.slice(9, -3);
  }
  return trimmed;
}

function stripHtmlTags(str) {
  return str.replace(/<[^>]*>/g, " ");
}

function cleanText(val) {
  return typeof val === "string" ? val.replace(/\s+/g, " ").trim() : "";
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