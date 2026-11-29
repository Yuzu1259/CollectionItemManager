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
  let charset = '';

  if (ctLower.includes('shift_jis') || ctLower.includes('shift-jis') || ctLower.includes('sjis')) {
    charset = 'shift_jis';
  } else if (ctLower.includes('euc-jp') || ctLower.includes('euc_jp')) {
    charset = 'euc-jp';
  } else if (ctLower.includes('utf-8') || ctLower.includes('utf8')) {
    charset = 'utf-8';
  }

  if (!charset) {
    // 先頭4KBをASCIIとして読み取り <meta charset="..."> や content="...; charset=..." を確認
    const headSnippet = new TextDecoder('ascii', { fatal: false }).decode(buffer.slice(0, 4096));
    const metaMatch = headSnippet.match(/charset\s*=\s*["']?\s*([a-zA-Z0-9\-_]+)/i);
    if (metaMatch && metaMatch[1]) {
      const detected = metaMatch[1].toLowerCase();
      if (detected.includes('shift') || detected === 'sjis') charset = 'shift_jis';
      else if (detected.includes('euc')) charset = 'euc-jp';
      else if (detected.includes('utf')) charset = 'utf-8';
    }
  }

  // 文字コード指定が見つからない場合、UTF-8の置換文字(\uFFFD)発生率でEUC-JP/Shift_JISを自動判定
  if (!charset) {
    const utf8Text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    const invalidCount = (utf8Text.match(/\uFFFD/g) || []).length;
    if (invalidCount > 5) {
      const eucText = new TextDecoder('euc-jp', { fatal: false }).decode(buffer);
      const eucInvalid = (eucText.match(/\uFFFD/g) || []).length;
      if (eucInvalid < invalidCount) {
        return eucText;
      }
      return new TextDecoder('shift_jis', { fatal: false }).decode(buffer);
    }
    return utf8Text;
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

function cleanSiteTitleAndMeta(rawTitle, hostname) {
  let title = decodeHtmlEntities(rawTitle || '');
  let extractedMaker = '';
  const host = (hostname || '').toLowerCase();

  if (!title) return { title: '', extractedMaker: '' };

  if (host.includes('amazon.co.jp')) {
    title = title
      .replace(/^Amazon\.co\.jp\s*[:：]\s*/i, '')
      .replace(/\s*[:：]\s*(?:ホビー|おもちゃ|ゲーム|本|DVD|ミュージック|家電&カメラ|Amazon\.co\.jp).*$/i, '')
      .trim();
  } else if (host.includes('books.rakuten.co.jp')) {
    title = title
      .replace(/^楽天ブックス\s*[:：]\s*/i, '')
      .replace(/\s*-\s*[^-]+-\s*\d{13}\s*:\s*(?:本|ゲーム|DVD|CD|グッズ).*$/i, '')
      .replace(/\s*:\s*(?:本|ゲーム|DVD|CD|グッズ).*$/i, '')
      .trim();
  } else if (host.includes('amiami.jp')) {
    const bracketMaker = title.match(/\[([^\[\]]+)\](?:\s*(?:【[^】]+】|《[^》]+》|\s|- あみあみ.*))*$/);
    if (bracketMaker && bracketMaker[1] && !/限定特典|送料無料|予約|在庫/.test(bracketMaker[1])) {
      extractedMaker = bracketMaker[1].trim();
    }
    title = title
      .replace(/\s*-\s*あみあみ.*$/i, '')
      .replace(/(?:\s*(?:\[[^\[\]]+\]|【[^】]+】|《[^》]+》))+\s*$/g, '')
      .replace(/^【[^】]+】\s*/g, '')
      .trim();
  } else if (host.includes('animate-onlineshop.jp')) {
    title = title
      .replace(/^【[^】]+】/, '')
      .replace(/\s*\|\s*アニメイトオンラインショップ.*$/i, '')
      .trim();
  } else if (host.includes('goodsmile.')) {
    title = title.replace(/\s*\|\s*グッドスマイルカンパニー.*$/i, '').trim();
  } else if (host.includes('p-bandai.jp')) {
    title = title.replace(/\s*\|\s*プレミアムバンダイ.*$/i, '').trim();
  } else if (host.includes('suruga-ya.jp')) {
    title = title.replace(/^駿河屋\s*-\s*/i, '').trim();
    const makerMatch = title.match(/[（(]([^()（）]+)[）)]\s*$/);
    if (makerMatch && makerMatch[1]) {
      extractedMaker = makerMatch[1].trim();
      title = title.replace(/[（(][^()（）]+[）)]\s*$/, '').trim();
    }
  } else if (host.includes('melonbooks.co.jp')) {
    const circleMatch = title.match(/[（(]([^()（）]+)[）)]\s*の通販・購入はメロンブックス.*$/i);
    if (circleMatch && circleMatch[1]) {
      extractedMaker = circleMatch[1].trim();
    }
    title = title.replace(/[（(][^()（）]+[）)]\s*の通販・購入はメロンブックス.*$/i, '').trim();
  } else if (host.includes('booth.pm')) {
    const boothMatch = title.match(/^(.+?)\s*-\s*([^-]+)\s*-\s*BOOTH$/i);
    if (boothMatch) {
      title = boothMatch[1].trim();
      extractedMaker = boothMatch[2].trim();
    }
  }

  return { title, extractedMaker };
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
 * 楽天ブックス専用スペック・価格・タイトルパーサー
 */
function extractRakutenBooksData(html) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  // 1. 商品タイトル（<h1 id="productTitle"> や <h1> から抽出）
  const h1Match =
    html.match(/<h1[^>]*id=["']productTitle["'][^>]*>([\s\S]*?)<\/h1>/i) ||
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    const candidate = stripTags(h1Match[1]).replace(/^楽天ブックス\s*[:：]\s*/i, '').trim();
    if (candidate && candidate.length > 2 && !/^楽天ブックス$/.test(candidate)) {
      result.name = candidate;
    }
  }

  // 2. HTMLタグを改行付きテキストに変換して「項目名 ： 値」を安全に抽出
  const plainLines = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<\/(?:li|tr|p|div|dd|dt|h[1-6]|br\s*\/?)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean);

  let publisher = '';
  let series = '';

  for (let i = 0; i < plainLines.length; i++) {
    const line = plainLines[i];
    const combined = i + 1 < plainLines.length ? `${line} ${plainLines[i + 1]}` : line;

    if (!result.dateInfo.expectedMonth && /^発売日\b/.test(line)) {
      const m = combined.match(/^発売日\s*[:：]\s*(.+)$/);
      if (m && m[1]) {
        const parsed = normalizeDateString(m[1]);
        if (parsed.expectedMonth) {
          result.dateInfo = parsed;
        }
      }
    }

    if (!publisher && /^(?:販売元|発売元|メーカー|出版社)\b/.test(line)) {
      const m = combined.match(/^(?:販売元|発売元|メーカー|出版社)\s*[:：]\s*([^\n]+)$/);
      if (m && m[1]) {
        const val = m[1].split(/\s+(?:関連作品|対応機種|JAN|発売日)\s*[:：]/)[0].trim();
        if (val && val.length <= 60) {
          publisher = val;
        }
      }
    }

    if (!series && /^関連作品\b/.test(line)) {
      const m = combined.match(/^関連作品\s*[:：]\s*([^\n]+)$/);
      if (m && m[1]) {
        const val = m[1].split(/\s+(?:販売元|発売元|対応機種|JAN|発売日)\s*[:：]/)[0].trim();
        if (val && val.length <= 60) {
          series = val;
        }
      }
    }
  }

  if (publisher && series && publisher !== series) {
    result.maker = `${publisher} / ${series}`;
  } else {
    result.maker = publisher || series;
  }

  // 3. 税込販売価格の抽出（参考小売価格の取り消し線ではなく「18,957円（税込）」を最優先）
  const taxIncludedMatch = html.match(
    /([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円\s*(?:<[^>]+>\s*)*(?:\(\s*税込\s*\)|（\s*税込\s*）)/i
  );
  if (taxIncludedMatch && taxIncludedMatch[1]) {
    const p = Number(taxIncludedMatch[1].replace(/,/g, ''));
    if (Number.isFinite(p) && p > 0) {
      result.price = p;
    }
  }

  return result;
}

/**
 * 楽天ブックスのHTMLを取得（計測パラメータ除去＆検索フォールバック付き）
 */
async function fetchRakutenBooksHtml(parsedUrl, baseHeaders) {
  const rbIdMatch = parsedUrl.pathname.match(/\/rb\/(\d+)/);
  const candidateUrls = [];
  if (rbIdMatch && rbIdMatch[1]) {
    candidateUrls.push(`https://books.rakuten.co.jp/rb/${rbIdMatch[1]}/`);
  }
  candidateUrls.push(parsedUrl.toString());
  if (rbIdMatch && rbIdMatch[1]) {
    candidateUrls.push(`https://books.rakuten.co.jp/search?sitem=${rbIdMatch[1]}`);
  }

  for (const target of candidateUrls) {
    try {
      const res = await fetch(target, {
        headers: {
          ...baseHeaders,
          Referer: 'https://books.rakuten.co.jp/',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const buffer = await res.arrayBuffer();
      const html = decodeHtmlBuffer(buffer, res.headers.get('content-type') || '');
      if (html && html.length > 500 && !/Access Denied|Reference #/i.test(html)) {
        return html;
      }
    } catch (e) {}
  }
  return '';
}

/**
 * Amazon.co.jp 専用パーサー（商品名・ブランドストア・発売予定日・税込価格）
 */
function extractAmazonData(html, parsedUrl) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  // 1. 商品タイトル（<span id="productTitle">）
  const titleMatch = html.match(/<span[^>]*id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i);
  if (titleMatch && titleMatch[1]) {
    result.name = stripTags(titleMatch[1]);
  }
  if (!result.name) {
    result.name = extractNameFromUrlPath(parsedUrl);
  }

  // 2. ブランド / メーカー（「壽屋(KOTOBUKIYA)のストアを表示」または「ブランド: 〇〇」）
  const cleanAmazonBrand = (raw) =>
    stripTags(raw)
      .replace(/^title\s*=\s*["']?/i, '')
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .replace(/のストアを表示\s*$/, '')
      .replace(/^ブランド\s*[:：]\s*/, '')
      .trim();

  const bylineMatch = html.match(/<a[^>]*id=["']bylineInfo["'][^>]*>([\s\S]*?)<\/a>/i);
  if (bylineMatch && bylineMatch[1]) {
    const rawByline = cleanAmazonBrand(bylineMatch[1]);
    if (rawByline && rawByline.length <= 60) {
      result.maker = rawByline;
    }
  }
  if (!result.maker) {
    const storeTextMatch = html.match(/[>「『"]([^<>「」『』"']{1,50})のストアを表示/);
    if (storeTextMatch && storeTextMatch[1]) {
      result.maker = cleanAmazonBrand(storeTextMatch[1]);
    }
  }

  // 3. 発売予定日（「この商品の発売予定日は2027年5月31日です。」を最優先、次点でお届け予定日）
  const plainText = stripTags(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  );

  const releaseMatch = plainText.match(
    /この商品の発売予定日は\s*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)\s*です/
  );
  if (releaseMatch && releaseMatch[1]) {
    result.dateInfo = normalizeDateString(releaseMatch[1]);
  } else {
    const deliveryMatch = plainText.match(
      /(?:無料配送|お届け予定日?)\s*(20\d{2}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)\s*(?:[日月火水木金土]曜日)?\s*にお届け/
    );
    if (deliveryMatch && deliveryMatch[1]) {
      result.dateInfo = normalizeDateString(deliveryMatch[1]);
    }
  }

  // 4. 税込販売価格（<span class="a-price-whole">17,987</span> や ￥17,987 税込）
  const wholePriceMatch = html.match(
    /class=["'][^"']*a-price-whole[^"']*["'][^>]*>\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})/i
  );
  if (wholePriceMatch && wholePriceMatch[1]) {
    const p = Number(wholePriceMatch[1].replace(/,/g, ''));
    if (Number.isFinite(p) && p > 0) {
      result.price = p;
    }
  }
  if (!result.price) {
    const yenTaxMatch = plainText.match(/[¥￥]\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*税込/);
    if (yenTaxMatch && yenTaxMatch[1]) {
      const p = Number(yenTaxMatch[1].replace(/,/g, ''));
      if (Number.isFinite(p) && p > 0) {
        result.price = p;
      }
    }
  }

  return result;
}

/**
 * あみあみ（amiami.jp）公開API＆HTMLパーサー（タイトル・販売価格・発売日・ブランド名/原作名）
 */
async function fetchAmiamiApiData(parsedUrl) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  try {
    const scode = parsedUrl.searchParams.get('scode') || parsedUrl.searchParams.get('gcode') || '';
    if (!scode) return result;

    const paramName = parsedUrl.searchParams.get('scode') ? 'scode' : 'gcode';
    const apiUrl = `https://api.amiami.com/api/v1.0/item?${paramName}=${encodeURIComponent(scode)}&lang=jp`;
    const res = await fetch(apiUrl, {
      headers: {
        'X-User-Key': 'amiami_dev',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.amiami.jp/',
        Origin: 'https://www.amiami.jp',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(7000),
    });

    if (!res.ok) return result;
    const data = await res.json();
    const item = data && data.item ? data.item : null;
    if (!item) return result;

    if (item.sname) {
      result.name = decodeHtmlEntities(String(item.sname));
    }

    const brand = item.maker_name ? decodeHtmlEntities(String(item.maker_name)).trim() : '';
    const seriesTitle = item.orgi_title
      ? decodeHtmlEntities(String(item.orgi_title)).replace(/≪[^≫]+≫/g, '').trim()
      : '';
    if (brand && seriesTitle && brand !== seriesTitle) {
      result.maker = `${brand} / ${seriesTitle}`;
    } else {
      result.maker = brand || seriesTitle;
    }

    // 発売日（例: "2027-06-00" / "2027-06-25" / "27年06月未定"）
    if (item.releasedate) {
      const relStr = String(item.releasedate).trim();
      const zeroDayMatch = relStr.match(/^(20\d{2})-(\d{2})-00$/);
      if (zeroDayMatch) {
        result.dateInfo = {
          expectedMonth: `${zeroDayMatch[1]}-${zeroDayMatch[2]}`,
          confirmedDate: '',
        };
      } else {
        result.dateInfo = normalizeDateString(relStr);
      }
    }

    // 割引後の実際の販売価格（price）を優先
    const salePrice = Number(item.price || item.min_price || item.c_price_taxed || 0);
    if (Number.isFinite(salePrice) && salePrice > 0) {
      result.price = Math.round(salePrice);
    }
  } catch (e) {}

  return result;
}

function extractAmiamiData(html) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  // 1. 商品タイトル（h1 / #title / og:title）
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    const candidate = stripTags(h1Match[1]);
    if (candidate && candidate.length > 3 && !/^あみあみ/.test(candidate)) {
      result.name = candidate;
    }
  }

  // 2. HTMLを改行付きテキスト化してラベル（販売価格・発売日・ブランド名・原作名）を順に解析
  const plainLines = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '\n')
      .replace(/<style[\s\S]*?<\/style>/gi, '\n')
      .replace(/<\/(?:li|tr|p|div|dd|dt|h[1-6]|br\s*\/?)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean);

  let brand = '';
  let seriesTitle = '';

  for (let i = 0; i < plainLines.length; i++) {
    const line = plainLines[i];
    const nextLine = i + 1 < plainLines.length ? plainLines[i + 1] : '';
    const next2Line = i + 2 < plainLines.length ? plainLines[i + 2] : '';

    // 販売価格（参考価格ではなく「販売価格」の次の行にある「10%OFF 6,750円(税込)」を優先取得）
    if (!result.price && /^販売価格$/.test(line)) {
      const targetText = `${nextLine} ${next2Line}`;
      const priceMatch = targetText.match(/([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*円\s*(?:\(\s*税込\s*\)|（\s*税込\s*）)?/);
      if (priceMatch && priceMatch[1]) {
        const p = Number(priceMatch[1].replace(/,/g, ''));
        if (Number.isFinite(p) && p > 0) {
          result.price = p;
        }
      }
    }

    // 発売日（例: 「２７年０６月未定」）
    if (!result.dateInfo.expectedMonth && /^発売日$/.test(line)) {
      const parsed = normalizeDateString(`${nextLine} ${next2Line}`);
      if (parsed.expectedMonth) {
        result.dateInfo = parsed;
      }
    }

    // ブランド名（例: 「グッドスマイルカンパニー」）
    if (!brand && /^ブランド名$/.test(line) && nextLine && !/^(?:シリーズ名|原作名|キャラ名|造形師|製品仕様)$/.test(nextLine)) {
      brand = nextLine.trim();
    }

    // 原作名（例: 「ホロライブ」※直下の≪バーチャルYouTuber≫は除外）
    if (!seriesTitle && /^原作名$/.test(line) && nextLine && !/^(?:キャラ名|造形師|製品仕様|コピーライト)$/.test(nextLine)) {
      seriesTitle = nextLine.replace(/≪[^≫]+≫/g, '').trim();
    }
  }

  if (brand && seriesTitle && brand !== seriesTitle) {
    result.maker = `${brand} / ${seriesTitle}`;
  } else {
    result.maker = brand || seriesTitle;
  }

  return result;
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
    /(?:メーカー|ブランド名?|発売元|販売元|出版社|サークル名?|アーティスト)(?:<\/(?:th|dt|span|div|strong|b)>)?[\s:：]*<(?:td|dd|span|a|div)[^>]*>([\s\S]*?)<\/(?:td|dd|span|a|div)>/i
  );
  if (makerMatch && makerMatch[1]) {
    const candidate = stripTags(makerMatch[1]).replace(/^[:：\s]+/, '').replace(/\s+/g, ' ').trim();
    if (candidate && candidate.length <= 60 && !/^(詳細|一覧|もっと見る)$/.test(candidate)) {
      maker = candidate;
    }
  }

  // 3. 税込価格の抽出（参考価格より実際の税込販売価格を優先）
  const pricePatterns = [
    /([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円\s*(?:<[^>]+>\s*)*(?:\(税込\)|（税込）|税込)/i,
    /(?:販売価格|価格|税込価格)[\s\S]{0,140}?(?:¥|￥|税込\s*)\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})/i,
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
  const hostLower = parsedTarget.hostname.toLowerCase();
  const isRakutenBooks = hostLower.includes('books.rakuten.co.jp');
  const isAmazon = hostLower.includes('amazon.co.jp') || hostLower.includes('amzn.');
  const isAmiami = hostLower.includes('amiami.jp');

  const baseHeaders = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
    'Upgrade-Insecure-Requests': '1',
  };

  try {
    // あみあみは公開APIから正確な発売日・販売価格・原作名を並行取得
    const amiamiApiPromise = isAmiami ? fetchAmiamiApiData(parsedTarget) : Promise.resolve(null);

    let html = '';
    let lastStatus = 200;

    if (isRakutenBooks) {
      html = await fetchRakutenBooksHtml(parsedTarget, baseHeaders);
      if (!html) lastStatus = 403;
    } else {
      const res = await fetch(parsedTarget.toString(), {
        headers: baseHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      lastStatus = res.status;
      if (res.ok) {
        const buffer = await res.arrayBuffer();
        html = decodeHtmlBuffer(buffer, res.headers.get('content-type') || '');
      }
    }

    const amiamiApiData = await amiamiApiPromise;

    if (!html) {
      const apiName = amiamiApiData && amiamiApiData.name ? cleanSiteTitleAndMeta(amiamiApiData.name, parsedTarget.hostname).title : '';
      if (apiName || (amiamiApiData && amiamiApiData.price)) {
        return jsonResponse({
          ok: true,
          shop,
          name: apiName || urlFallbackName,
          maker: (amiamiApiData && amiamiApiData.maker) || '',
          expectedMonth: (amiamiApiData && amiamiApiData.dateInfo.expectedMonth) || '',
          confirmedDate: (amiamiApiData && amiamiApiData.dateInfo.confirmedDate) || '',
          price: (amiamiApiData && amiamiApiData.price) || 0,
        });
      }
      return jsonResponse({
        ok: true,
        partial: true,
        shop,
        name: urlFallbackName,
        message: urlFallbackName
          ? `URLからショップ名と商品名を推測しました（サイト応答: ${lastStatus}）`
          : `ショップ名のみ自動判定しました（相手先サイト応答: ${lastStatus}）`,
      });
    }

    // 1. 構造化データ (JSON-LD) / OGP / Microdata から抽出
    const jsonLd = extractJsonLdData(html);
    const ogTitle = extractMetaContent(html, 'property', 'og:title');
    const twitterTitle = extractMetaContent(html, 'name', 'twitter:title');
    const itemPropName = extractItemprop(html, 'name');
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const rawPageTitle = titleTagMatch ? stripTags(titleTagMatch[1]) : '';

    // 2. 楽天ブックス・Amazon・あみあみ専用パーサー＆汎用HTMLスペック表抽出
    const rakutenData = isRakutenBooks ? extractRakutenBooksData(html) : null;
    const amazonData = isAmazon ? extractAmazonData(html, parsedTarget) : null;
    const amiamiHtmlData = isAmiami ? extractAmiamiData(html) : null;
    const specData = extractFromSpecTables(html, parsedTarget.hostname);

    // 3. 商品名の決定とサイト固有の不要文字クリーニング
    const rawCandidateName =
      (rakutenData && rakutenData.name) ||
      (amazonData && amazonData.name) ||
      (amiamiApiData && amiamiApiData.name) ||
      (amiamiHtmlData && amiamiHtmlData.name) ||
      jsonLd.name ||
      ogTitle ||
      twitterTitle ||
      itemPropName ||
      rawPageTitle ||
      urlFallbackName;
    const cleaned = cleanSiteTitleAndMeta(rawCandidateName, parsedTarget.hostname);
    const name = cleaned.title || urlFallbackName;

    // 4. メーカー・発売時期・価格の統合
    const maker =
      (rakutenData && rakutenData.maker) ||
      (amazonData && amazonData.maker) ||
      (amiamiApiData && amiamiApiData.maker) ||
      (amiamiHtmlData && amiamiHtmlData.maker) ||
      jsonLd.maker ||
      extractItemprop(html, 'brand') ||
      cleaned.extractedMaker ||
      specData.maker;

    let dateInfo =
      rakutenData && rakutenData.dateInfo.expectedMonth
        ? rakutenData.dateInfo
        : amazonData && amazonData.dateInfo.expectedMonth
        ? amazonData.dateInfo
        : amiamiApiData && amiamiApiData.dateInfo.expectedMonth
        ? amiamiApiData.dateInfo
        : amiamiHtmlData && amiamiHtmlData.dateInfo.expectedMonth
        ? amiamiHtmlData.dateInfo
        : normalizeDateString(jsonLd.releaseDate || extractItemprop(html, 'releaseDate'));
    if (!dateInfo.expectedMonth && specData.dateInfo.expectedMonth) {
      dateInfo = specData.dateInfo;
    }

    let price =
      (rakutenData && rakutenData.price) ||
      (amazonData && amazonData.price) ||
      (amiamiApiData && amiamiApiData.price) ||
      (amiamiHtmlData && amiamiHtmlData.price) ||
      jsonLd.price;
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