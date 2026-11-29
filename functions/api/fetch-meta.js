/**
 * Cloudflare Pages Functions: 商品ページのメタ情報・発売日自動抽出エンドポイント
 * 配置パス: functions/api/fetch-meta.js
 * エンドポイント: GET /api/fetch-meta?url=https://...
 */

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /\.local$/i,
  /\.internal$/i,
];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store',
    },
  });
}

function isAllowedPublicUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname;
    if (!host || PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
      return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

function decodeHtmlBuffer(buffer, contentTypeHeader = '') {
  const ctLower = contentTypeHeader.toLowerCase();
  let charset = 'utf-8';

  if (ctLower.includes('shift_jis') || ctLower.includes('shift-jis') || ctLower.includes('sjis')) {
    charset = 'shift_jis';
  } else if (ctLower.includes('euc-jp')) {
    charset = 'euc-jp';
  } else {
    // 先頭2KBをASCIIとして読み取り <meta charset="..."> を確認
    const headSnippet = new TextDecoder('ascii', { fatal: false }).decode(buffer.slice(0, 2048));
    const metaMatch = headSnippet.match(/charset=["']?\s*([a-zA-Z0-9\-_]+)/i);
    if (metaMatch && metaMatch[1]) {
      const detected = metaMatch[1].toLowerCase();
      if (detected.includes('shift') || detected === 'sjis') charset = 'shift_jis';
      else if (detected.includes('euc')) charset = 'euc-jp';
    }
  }

  try {
    return new TextDecoder(charset, { fatal: false }).decode(buffer);
  } catch (e) {
    return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  }
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, num) => String.fromCharCode(Number(num)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]*>/g, ' '));
}

const SHOP_RULES = [
  { pattern: /books\.rakuten\.co\.jp/i, name: '楽天ブックス' },
  { pattern: /rakuten\.co\.jp/i, name: '楽天市場' },
  { pattern: /amiami\.jp/i, name: 'あみあみ' },
  { pattern: /animate-onlineshop\.jp/i, name: 'アニメイト' },
  { pattern: /amazon\.co\.jp|amzn\./i, name: 'Amazon' },
  { pattern: /goodsmile\.(com|info)/i, name: 'グッドスマイルカンパニー' },
  { pattern: /p-bandai\.jp/i, name: 'プレミアムバンダイ' },
  { pattern: /kotobukiya\.co\.jp/i, name: 'コトブキヤオンラインショップ' },
  { pattern: /aniplex\.co\.jp|aniplexplus\.com/i, name: 'アニプレックス オンライン' },
  { pattern: /suruga-ya\.jp/i, name: '駿河屋' },
  { pattern: /melonbooks\.co\.jp/i, name: 'メロンブックス' },
  { pattern: /yodobashi\.com/i, name: 'ヨドバシ.com' },
  { pattern: /biccamera\.com/i, name: 'ビックカメラ.com' },
  { pattern: /square-enix\.com/i, name: 'スクウェア・エニックス e-STORE' },
  { pattern: /nintendo\.com/i, name: 'My Nintendo Store' },
  { pattern: /booth\.pm/i, name: 'BOOTH' },
];

function detectShopName(hostname) {
  const matched = SHOP_RULES.find((rule) => rule.pattern.test(hostname));
  return matched ? matched.name : '';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function normalizeDateString(raw) {
  if (!raw) return { expectedMonth: '', confirmedDate: '' };
  // 全角数字を半角へ正規化
  const text = String(raw)
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim();

  // 1. YYYY年MM月DD日 / YYYY-MM-DD / YYYY/MM/DD
  let m = text.match(/(20\d{2})\s*[年\/\-]\s*(\d{1,2})\s*[月\/\-]\s*(\d{1,2})\s*日?/);
  if (m) {
    const y = m[1];
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return {
        expectedMonth: `${y}-${pad2(mo)}`,
        confirmedDate: `${y}-${pad2(mo)}-${pad2(d)}`,
      };
    }
  }

  // 2. YYYY年MM月 / YYYY/MM / YYYY-MM（上旬・中旬・下旬・未定含む）
  m = text.match(/(20\d{2})\s*[年\/\-]\s*(\d{1,2})\s*月?/);
  if (m) {
    const y = m[1];
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) {
      return { expectedMonth: `${y}-${pad2(mo)}`, confirmedDate: '' };
    }
  }

  // 3. あみあみ等の2桁西暦表記（例: 26年12月未定 / 26年11月）
  m = text.match(/(?:^|[^\d])(\d{2})\s*年\s*(\d{1,2})\s*月/);
  if (m) {
    const y = `20${m[1]}`;
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) {
      return { expectedMonth: `${y}-${pad2(mo)}`, confirmedDate: '' };
    }
  }

  return { expectedMonth: '', confirmedDate: '' };
}

function extractMetaContent(html, attrName, attrValue) {
  const re1 = new RegExp(
    `<meta[^>]+${attrName}=["']${attrValue}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const m1 = html.match(re1);
  if (m1 && m1[1]) return decodeHtmlEntities(m1[1]);

  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${attrValue}["']`,
    'i'
  );
  const m2 = html.match(re2);
  if (m2 && m2[1]) return decodeHtmlEntities(m2[1]);

  return '';
}

function extractItemprop(html, propName) {
  const re = new RegExp(
    `<[^>]+itemprop=["']${propName}["'][^>]*(?:content=["']([^"']+)["']|>([\\s\\S]*?)<\\/)`,
    'i'
  );
  const m = html.match(re);
  if (!m) return '';
  return stripTags(m[1] || m[2] || '');
}

function extractJsonLdData(html) {
  const result = { name: '', maker: '', releaseDate: '', price: 0 };
  const scriptRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;

  while ((match = scriptRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const nodes = Array.isArray(parsed)
        ? parsed
        : parsed['@graph'] && Array.isArray(parsed['@graph'])
        ? parsed['@graph']
        : [parsed];

      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        // パンくずリスト（BreadcrumbList）は誤抽出防止のためスキップ
        const nodeType = Array.isArray(node['@type']) ? node['@type'].join(',') : String(node['@type'] || '');
        if (/BreadcrumbList|WebSite|Organization/i.test(nodeType)) continue;

        if (!result.name && typeof node.name === 'string') {
          result.name = decodeHtmlEntities(node.name);
        }
        if (!result.releaseDate) {
          const rawDate = node.releaseDate || node.availabilityStarts || node.datePublished;
          if (typeof rawDate === 'string') {
            result.releaseDate = rawDate;
          }
        }
        if (!result.maker) {
          const brandObj = node.brand || node.manufacturer || node.publisher || node.author;
          if (typeof brandObj === 'string') {
            result.maker = decodeHtmlEntities(brandObj);
          } else if (Array.isArray(brandObj) && brandObj[0]) {
            result.maker = decodeHtmlEntities(typeof brandObj[0] === 'string' ? brandObj[0] : brandObj[0].name || '');
          } else if (brandObj && typeof brandObj.name === 'string') {
            result.maker = decodeHtmlEntities(brandObj.name);
          }
        }
        if (!result.price && node.offers) {
          const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
          if (offer) {
            const rawPrice = offer.price ?? offer.lowPrice ?? offer.highPrice;
            if (rawPrice !== undefined) {
              const p = Number(String(rawPrice).replace(/[^\d.]/g, ''));
              if (Number.isFinite(p) && p > 0) result.price = Math.round(p);
            }
          }
        }
      }
    } catch (e) {}
  }
  return result;
}

/**
 * URLパス自体から商品名を推測するフォールバック（Amazon等のボット制限時用）
 */
function extractNameFromUrlPath(parsedUrl) {
  try {
    const host = parsedUrl.hostname.toLowerCase();
    if (host.includes('amazon.co.jp')) {
      const m = parsedUrl.pathname.match(/^\/([^\/]+)\/(?:dp|gp\/product)\//i);
      if (m && m[1] && m[1] !== 'dp') {
        return decodeURIComponent(m[1]).replace(/[-_]+/g, ' ').trim();
      }
    }
  } catch (e) {}
  return '';
}

/**
 * サイトごとの余分な接頭辞・接尾辞を除去し、タイトル内のメーカー情報も抽出する
 */
function cleanSiteTitleAndMeta(rawTitle, hostname) {
  let title = decodeHtmlEntities(rawTitle);
  let extractedMaker = '';
  const h = hostname.toLowerCase();

  if (h.includes('books.rakuten.co.jp')) {
    title = title
      .replace(/^楽天ブックス\s*[:：]\s*/i, '')
      .replace(/\s*[-－]\s*\d{8,14}\s*[:：]\s*[^:：]+$/i, '')
      .replace(/\s*[:：]\s*(本|ゲーム|DVD|ブルーレイ|CD|グッズ|ホビー)$/i, '');
  } else if (h.includes('rakuten.co.jp')) {
    title = title.replace(/^【楽天市場】\s*/i, '').replace(/\s*[:：]\s*[^:：]+$/, '');
  } else if (h.includes('amiami.jp')) {
    title = title.replace(/\s*[\|｜]\s*あみあみ.*$/i, '');
  } else if (h.includes('animate-onlineshop.jp')) {
    title = title
      .replace(/^【[^】]+】\s*/, '')
      .replace(/\s*[\|｜]\s*アニメイト.*$/i, '');
  } else if (h.includes('amazon.co.jp')) {
    title = title
      .replace(/^Amazon\.co\.jp\s*[:：]\s*/i, '')
      .replace(/\s*[:：]\s*(ホビー|おもちゃ|ゲーム|本|ミュージック|DVD|アニメ|家電＆カメラ).*$/i, '');
  } else if (h.includes('goodsmile.')) {
    title = title.replace(/\s*[\|｜]\s*グッドスマイルカンパニー.*$/i, '');
  } else if (h.includes('p-bandai.jp')) {
    title = title.replace(/\s*[\|｜]\s*(プレミアムバンダイ|バンダイナムコグループ).*$/i, '');
  } else if (h.includes('kotobukiya.co.jp')) {
    title = title.replace(/\s*[\|｜]\s*コトブキヤ.*$/i, '');
  } else if (h.includes('suruga-ya.jp')) {
    title = title.replace(/^駿河屋\s*[-－]\s*/i, '');
    const makerMatch = title.match(/\(([^()]+)\)\s*$/);
    if (makerMatch && makerMatch[1]) {
      extractedMaker = makerMatch[1].trim();
      title = title.replace(/\s*\([^()]+\)\s*$/, '');
    }
  } else if (h.includes('melonbooks.co.jp')) {
    title = title.replace(/の通販・購入はメロンブックス.*$/i, '');
    const circleMatch = title.match(/（([^（）]+)）\s*$/);
    if (circleMatch && circleMatch[1]) {
      extractedMaker = circleMatch[1].trim();
      title = title.replace(/（[^（）]+）\s*$/, '');
    }
  } else if (h.includes('yodobashi.com')) {
    title = title
      .replace(/^ヨドバシ\.com\s*[-－]\s*/i, '')
      .replace(/\s*通販【全品無料配達】.*$/i, '');
  } else if (h.includes('booth.pm')) {
    const boothMatch = title.match(/^(.*?)\s*[-－]\s*([^-－]+?)\s*[-－]\s*BOOTH$/i);
    if (boothMatch) {
      title = boothMatch[1];
      extractedMaker = boothMatch[2].trim();
    } else {
      title = title.replace(/\s*[-－]\s*BOOTH$/i, '');
    }
  } else {
    title = title.replace(/\s*[\|｜\-－]\s*(公式オンラインショップ|公式通販|オンラインストア).*$/i, '');
  }

  return { title: title.trim(), extractedMaker };
}

/**
 * HTML内のスペック表（th/td, dt/dd, テキストラベル）から発売日・メーカー・価格を汎用抽出
 */
function extractFromSpecTables(html, hostname) {
  let dateInfo = { expectedMonth: '', confirmedDate: '' };
  let maker = '';
  let price = 0;

  // 1. 発売日・お届け予定日・発送予定の抽出
  const datePatterns = [
    /(?:発売日|発売予定日?|発売時期|お届け予定日?|お届け日|発送予定日?|発送時期)[\s\S]{0,160}?((?:20)?\d{2}\s*[年\/\-]\s*\d{1,2}\s*[月\/\-]\s*(?:\d{1,2}\s*日?)?)/i,
    /((?:20)?\d{2}\s*年\s*\d{1,2}\s*月\s*(?:\d{1,2}\s*日)?)\s*(?:発売|お届け|発送)/i,
  ];
  for (const re of datePatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const parsed = normalizeDateString(m[1]);
      if (parsed.expectedMonth) {
        dateInfo = parsed;
        break;
      }
    }
  }

  // 2. メーカー・ブランド・発売元・サークル名の抽出
  const makerMatch = html.match(
    /(?:メーカー|ブランド名?|発売元|販売元|出版社|サークル名?|アーティスト)[\s\S]{0,140}?<(?:td|dd|span|a|div)[^>]*>([\s\S]*?)<\/(?:td|dd|span|a|div)>/i
  );
  if (makerMatch && makerMatch[1]) {
    const candidate = stripTags(makerMatch[1]).replace(/\s+/g, ' ').trim();
    if (candidate && candidate.length <= 60 && !/^(詳細|一覧|もっと見る)$/.test(candidate)) {
      maker = candidate;
    }
  }

  // 3. 税込価格の抽出（¥12,800 / 12,800円(税込) 等）
  const pricePatterns = [
    /(?:販売価格|価格|税込価格|参考価格)[\s\S]{0,140}?(?:¥|￥|税込\s*)\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})/i,
    /([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*円\s*(?:\(税込\)|（税込）|税込)/i,
    /(?:¥|￥)\s*([1-9]\d{0,2}(?:,\d{3})+)/,
  ];
  for (const re of pricePatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const p = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(p) && p >= 100 && p <= 5000000) {
        price = p;
        break;
      }
    }
  }

  return { dateInfo, maker, price };
}

export async function onRequestGet(context) {
  const reqUrl = new URL(context.request.url);
  const targetRaw = reqUrl.searchParams.get('url') || '';
  const parsedTarget = isAllowedPublicUrl(targetRaw);

  if (!parsedTarget) {
    return jsonResponse({ ok: false, error: '有効な公開URL（http/https）を指定してください' }, 400);
  }

  const shop = detectShopName(parsedTarget.hostname);
  const urlFallbackName = extractNameFromUrlPath(parsedTarget);

  try {
    const res = await fetch(parsedTarget.toString(), {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      return jsonResponse({
        ok: true,
        partial: true,
        shop,
        name: urlFallbackName,
        message: urlFallbackName
          ? `URLからショップ名と商品名を推測しました（サイト応答: ${res.status}）`
          : `ショップ名のみ自動判定しました（相手先サイト応答: ${res.status}）`,
      });
    }

    const buffer = await res.arrayBuffer();
    const html = decodeHtmlBuffer(buffer, res.headers.get('content-type') || '');

    // 1. 構造化データ (JSON-LD) / OGP / Microdata から抽出
    const jsonLd = extractJsonLdData(html);
    const ogTitle = extractMetaContent(html, 'property', 'og:title');
    const twitterTitle = extractMetaContent(html, 'name', 'twitter:title');
    const itemPropName = extractItemprop(html, 'name');
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const rawPageTitle = titleTagMatch ? stripTags(titleTagMatch[1]) : '';

    // 2. HTMLスペック表・テキストからの汎用抽出
    const specData = extractFromSpecTables(html, parsedTarget.hostname);

    // 3. 商品名の決定とサイト固有の不要文字クリーニング
    const rawCandidateName = jsonLd.name || ogTitle || twitterTitle || itemPropName || rawPageTitle || urlFallbackName;
    const cleaned = cleanSiteTitleAndMeta(rawCandidateName, parsedTarget.hostname);
    const name = cleaned.title || urlFallbackName;

    // 4. メーカー・発売時期・価格の統合
    const maker = jsonLd.maker || extractItemprop(html, 'brand') || cleaned.extractedMaker || specData.maker;

    let dateInfo = normalizeDateString(jsonLd.releaseDate || extractItemprop(html, 'releaseDate'));
    if (!dateInfo.expectedMonth && specData.dateInfo.expectedMonth) {
      dateInfo = specData.dateInfo;
    }

    let price = jsonLd.price;
    if (!price) {
      const metaPrice =
        extractMetaContent(html, 'property', 'product:price:amount') ||
        extractMetaContent(html, 'property', 'og:price:amount') ||
        extractItemprop(html, 'price');
      if (metaPrice) {
        price = Math.round(Number(metaPrice.replace(/[^\d.]/g, ''))) || 0;
      }
    }
    if (!price && specData.price) {
      price = specData.price;
    }

    return jsonResponse({
      ok: true,
      shop,
      name,
      maker,
      expectedMonth: dateInfo.expectedMonth,
      confirmedDate: dateInfo.confirmedDate,
      price,
    });
  } catch (err) {
    return jsonResponse({
      ok: true,
      partial: true,
      shop,
      name: urlFallbackName,
      message: 'ショップ名を自動判定しました（ページの自動読取がタイムアウトしました）',
    });
  }
}