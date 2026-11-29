/**
 * Cloudflare Pages Functions: /api/fetch-meta
 * 主要通販サイト（楽天ブックス・あみあみ・アニメイト・Amazon・グッスマ・プレバン等）の
 * 公開ページおよび公開APIから商品名・メーカー・発売時期・税込価格を抽出します。
 */

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'Cache-Control': 'no-store',
    },
  });
}

function isAllowedPublicUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    // SSRF対策：ローカルホスト・プライベートIP・予約済みドメインを拒否
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      /^169\.254\./.test(host)
    ) {
      return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

function detectShopName(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (h.includes('books.rakuten.co.jp')) return '楽天ブックス';
  if (h.includes('rakuten.co.jp')) return '楽天市場';
  if (h.includes('amiami.jp')) return 'あみあみ';
  if (h.includes('animate-onlineshop.jp')) return 'アニメイト';
  if (h.includes('amazon.co.jp') || h.includes('amzn.')) return 'Amazon';
  if (h.includes('goodsmile.com') || h.includes('goodsmile.info')) return 'グッドスマイルカンパニー';
  if (h.includes('p-bandai.jp')) return 'プレミアムバンダイ';
  if (h.includes('kotobukiya.co.jp')) return 'コトブキヤオンラインショップ';
  if (h.includes('aniplex.co.jp') || h.includes('aniplexplus.com')) return 'アニプレックス オンライン';
  if (h.includes('suruga-ya.jp')) return '駿河屋';
  if (h.includes('melonbooks.co.jp')) return 'メロンブックス';
  if (h.includes('yodobashi.com')) return 'ヨドバシ.com';
  if (h.includes('biccamera.com')) return 'ビックカメラ.com';
  if (h.includes('square-enix.com')) return 'スクウェア・エニックス e-STORE';
  if (h.includes('nintendo.com')) return 'My Nintendo Store';
  if (h.includes('booth.pm')) return 'BOOTH';
  return '';
}

function extractNameFromUrlPath(parsedUrl) {
  try {
    const h = parsedUrl.hostname.toLowerCase();
    if (h.includes('amazon.co.jp')) {
      const m = parsedUrl.pathname.match(/^\/([^\/]+)\/(?:dp|gp\/product)\//i);
      if (m && m[1] && m[1] !== 'dp') {
        return decodeURIComponent(m[1]).replace(/[-_]+/g, ' ').trim();
      }
    }
  } catch (e) {}
  return '';
}

function decodeHtmlBuffer(buffer, contentType = '') {
  const bytes = new Uint8Array(buffer);
  const ctLower = String(contentType || '').toLowerCase();
  let charset = 'utf-8';

  const ctMatch = ctLower.match(/charset\s*=\s*["']?([a-z0-9\-_]+)/i);
  if (ctMatch && ctMatch[1]) {
    charset = ctMatch[1];
  } else {
    // HTML先頭2KBのmetaタグから文字コードを判定（楽天ブックス等のEUC-JP対応）
    const asciiHead = new TextDecoder('latin1').decode(bytes.slice(0, 2048));
    const metaMatch = asciiHead.match(/charset\s*=\s*["']?([a-z0-9\-_]+)/i);
    if (metaMatch && metaMatch[1]) {
      charset = metaMatch[1].toLowerCase();
    }
  }

  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch (e) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
}

function stripTags(html) {
  if (!html) return '';
  return decodeHtmlEntities(String(html).replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(
    `<meta[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`,
    'i'
  );
  const m1 = html.match(re1);
  if (m1 && m1[1]) return decodeHtmlEntities(m1[1]).trim();

  const re2 = new RegExp(
    `<meta[^>]*content=["']([^"']*)["'][^>]*${attrName}=["']${escaped}["'][^>]*>`,
    'i'
  );
  const m2 = html.match(re2);
  if (m2 && m2[1]) return decodeHtmlEntities(m2[1]).trim();

  return '';
}

function extractItemprop(html, propName) {
  const escaped = propName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const metaVal = extractMetaContent(html, 'itemprop', propName);
  if (metaVal) return metaVal;

  const tagRe = new RegExp(
    `<[^>]*itemprop=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/[^>]+>`,
    'i'
  );
  const m = html.match(tagRe);
  if (m && m[1]) return stripTags(m[1]);
  return '';
}

function extractJsonLdData(html) {
  const result = { name: '', maker: '', releaseDate: '', price: 0 };
  const scriptRe = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;

  const visitNode = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visitNode);
      return;
    }
    if (node['@graph']) {
      visitNode(node['@graph']);
    }

    const typeVal = Array.isArray(node['@type']) ? node['@type'].join(',') : String(node['@type'] || '');
    if (/BreadcrumbList/i.test(typeVal)) return;

    if (/Product|Book|VideoGame|IndividualProduct/i.test(typeVal)) {
      if (!result.name && node.name) {
        result.name = decodeHtmlEntities(String(node.name)).trim();
      }
      if (!result.maker) {
        const brandObj = node.brand || node.manufacturer || node.publisher;
        if (typeof brandObj === 'string') {
          result.maker = decodeHtmlEntities(brandObj).trim();
        } else if (brandObj && typeof brandObj === 'object' && brandObj.name) {
          result.maker = decodeHtmlEntities(String(brandObj.name)).trim();
        }
      }
      if (!result.releaseDate && (node.releaseDate || node.datePublished)) {
        result.releaseDate = String(node.releaseDate || node.datePublished).trim();
      }
      if (!result.price && node.offers) {
        const offerList = Array.isArray(node.offers) ? node.offers : [node.offers];
        for (const offer of offerList) {
          if (!offer || typeof offer !== 'object') continue;
          const nestedOffers = Array.isArray(offer.offers) ? offer.offers : [offer];
          for (const subOffer of nestedOffers) {
            if (!subOffer || typeof subOffer !== 'object') continue;
            const rawP =
              subOffer.price ??
              subOffer.lowPrice ??
              subOffer.highPrice ??
              (subOffer.priceSpecification && subOffer.priceSpecification.price);
            const cleanedP = toHalfWidthDigits(String(rawP || '')).replace(/,/g, '').replace(/[^\d.]/g, '');
            const numP = Math.round(Number(cleanedP));
            if (Number.isFinite(numP) && numP >= 100 && numP <= 5000000) {
              result.price = numP;
              break;
            }
          }
          if (result.price) break;
        }
      }
    }
  };

  while ((match = scriptRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      visitNode(parsed);
    } catch (e) {}
  }

  return result;
}

function toHalfWidthDigits(str) {
  return String(str || '').replace(/[０-９]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

function normalizeDateString(raw) {
  const s = toHalfWidthDigits(String(raw || '')).trim();
  if (!s) return { expectedMonth: '', confirmedDate: '' };

  // 4桁西暦 + 月 + 日（例: 2027年5月31日 / 2027-05-31 / 2027/05/31）
  const fullMatch = s.match(/(20\d{2})\s*[年\/\-]\s*(\d{1,2})\s*[月\/\-]\s*(\d{1,2})\s*日?/);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const m = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const mm = String(m).padStart(2, '0');
      const dd = String(d).padStart(2, '0');
      return { expectedMonth: `${y}-${mm}`, confirmedDate: `${y}-${mm}-${dd}` };
    }
  }

  // 4桁西暦 + 月のみ（例: 2026年12月頃 / 2026-12）
  const ymMatch = s.match(/(20\d{2})\s*[年\/\-]\s*(\d{1,2})\s*月?/);
  if (ymMatch) {
    const y = Number(ymMatch[1]);
    const m = Number(ymMatch[2]);
    if (m >= 1 && m <= 12) {
      const mm = String(m).padStart(2, '0');
      return { expectedMonth: `${y}-${mm}`, confirmedDate: '' };
    }
  }

  // 2桁西暦 + 月（例: あみあみ「27年06月未定」）
  const shortYmMatch = s.match(/(?:^|[^\d])(\d{2})\s*年\s*(\d{1,2})\s*月/);
  if (shortYmMatch) {
    const y = 2000 + Number(shortYmMatch[1]);
    const m = Number(shortYmMatch[2]);
    if (y >= 2020 && y <= 2099 && m >= 1 && m <= 12) {
      const mm = String(m).padStart(2, '0');
      return { expectedMonth: `${y}-${mm}`, confirmedDate: '' };
    }
  }

  return { expectedMonth: '', confirmedDate: '' };
}

function cleanSiteTitleAndMeta(rawTitle, hostname) {
  let title = decodeHtmlEntities(String(rawTitle || '')).replace(/\s+/g, ' ').trim();
  let extractedMaker = '';
  const h = String(hostname || '').toLowerCase();

  // 共通プレフィックス除去
  title = title
    .replace(/^Amazon\.co\.jp\s*[:：]\s*/i, '')
    .replace(/^楽天ブックス\s*[:：]\s*/i, '')
    .replace(/^【楽天市場】\s*/, '');

  // あみあみ特有の接尾辞（[ブランド名]【送料無料】《06月予約》）を整理
  if (h.includes('amiami.jp')) {
    const brandBracket = title.match(/\[([^\[\]]+)\]\s*(?:【[^】]+】|《[^》]+》|\s)*$/);
    if (brandBracket && brandBracket[1]) {
      extractedMaker = brandBracket[1].trim();
    }
    title = title
      .replace(/\s*《[^》]*予約[^》]*》\s*/g, ' ')
      .replace(/\s*【(?:送料無料|あみあみ限定特典|特典|発売済|在庫品)[^】]*】\s*/g, ' ')
      .replace(/\s*\[[^\[\]]+\]\s*$/, '')
      .replace(/\s*[-｜|]\s*あみあみ.*$/i, '');
  } else if (h.includes('books.rakuten.co.jp')) {
    title = title
      .replace(/\s*[-｜|]\s*楽天ブックス.*$/i, '')
      .replace(/\s*[:：]\s*(?:玩具|本|DVD|ゲーム|CD|雑誌)\s*$/, '')
      .replace(/\s*[-｜|]\s*\d{13}\s*$/, '');
  } else if (h.includes('amazon.co.jp')) {
    title = title.replace(/\s*[:：]\s*(?:ホビー|おもちゃ|ゲーム|本|DVD|アニメ|家電＆カメラ)\s*$/, '');
  } else if (h.includes('animate-onlineshop.jp')) {
    title = title
      .replace(/^【[^】]+】/, '')
      .replace(/\s*[-｜|]\s*アニメイト通販.*$/i, '');
  } else if (h.includes('goodsmile')) {
    title = title.replace(/\s*[-｜|]\s*グッドスマイルカンパニー.*$/i, '');
  } else if (h.includes('p-bandai.jp')) {
    title = title.replace(/\s*[-｜|]\s*プレミアムバンダイ.*$/i, '');
  } else if (h.includes('kotobukiya.co.jp')) {
    title = title.replace(/\s*[-｜|]\s*コトブキヤオンラインショップ.*$/i, '');
  } else if (h.includes('suruga-ya.jp')) {
    title = title.replace(/^駿河屋\s*[-｜|]\s*/, '');
  } else if (h.includes('melonbooks.co.jp')) {
    title = title.replace(/\s*[-｜|]\s*メロンブックス.*$/i, '');
  } else if (h.includes('yodobashi.com')) {
    title = title.replace(/^ヨドバシ\.com\s*[-｜|]\s*/, '');
  } else if (h.includes('booth.pm')) {
    title = title.replace(/\s*[-｜|]\s*BOOTH.*$/i, '');
  }

  title = title.replace(/\s+/g, ' ').trim();
  return { title, extractedMaker };
}

/**
 * 楽天ブックス専用スペック・価格・タイトルパーサー（OGP・メタディスクリプション補完対応）
 */
function extractRakutenBooksData(html) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  const h1Match =
    html.match(/<h1[^>]*id=["']productTitle["'][^>]*>([\s\S]*?)<\/h1>/i) ||
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    const candidate = stripTags(h1Match[1]).replace(/^楽天ブックス\s*[:：]\s*/i, '').trim();
    if (candidate && candidate.length > 2 && !/^楽天ブックス$/.test(candidate)) {
      result.name = candidate;
    }
  }

  const ogTitle = extractMetaContent(html, 'property', 'og:title');
  const ogDesc =
    extractMetaContent(html, 'property', 'og:description') ||
    extractMetaContent(html, 'name', 'description');

  if (!result.name && ogTitle) {
    const cleanedOg = ogTitle.replace(/^楽天ブックス\s*[:：]\s*/i, '').trim();
    if (cleanedOg && !/^楽天ブックス$/.test(cleanedOg)) {
      result.name = cleanedOg;
    }
  }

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
    const next = i + 1 < plainLines.length ? plainLines[i + 1] : '';
    const next2 = i + 2 < plainLines.length ? plainLines[i + 2] : '';
    const combined = `${line} ${next} ${next2}`.trim();

    if (!result.dateInfo.expectedMonth && /^発売日(?:\s*[:：].*)?$/.test(line)) {
      const m = combined.match(/^発売日\s*[:：]?\s*(.+)$/);
      if (m && m[1]) {
        const parsed = normalizeDateString(m[1]);
        if (parsed.expectedMonth) {
          result.dateInfo = parsed;
        }
      }
    }

    if (!publisher && /^(?:販売元|発売元|メーカー|出版社)(?:\s*[:：].*)?$/.test(line)) {
      const m = combined.match(/^(?:販売元|発売元|メーカー|出版社)\s*[:：]?\s*([^\n]+)$/);
      if (m && m[1]) {
        const val = m[1]
          .split(/\s+(?:関連作品|対応機種等?|JANコード?|JAN|発売日)\s*[:：]?/)[0]
          .replace(/^[:：\s]+/, '')
          .trim();
        if (val && val.length <= 60 && !/^(?:関連作品|対応機種等?|JAN)$/.test(val)) {
          publisher = val;
        }
      }
    }

    if (!series && /^関連作品(?:\s*[:：].*)?$/.test(line)) {
      const m = combined.match(/^関連作品\s*[:：]?\s*([^\n]+)$/);
      if (m && m[1]) {
        const val = m[1]
          .split(/\s+(?:販売元|発売元|対応機種等?|JANコード?|JAN|発売日)\s*[:：]?/)[0]
          .replace(/^[:：\s]+/, '')
          .trim();
        if (val && val.length <= 60) {
          series = val;
        }
      }
    }
  }

  if (ogDesc) {
    if (!result.dateInfo.expectedMonth) {
      const descDate = ogDesc.match(/発売日\s*[:：]\s*([^／\/\n]+)/);
      if (descDate && descDate[1]) {
        const parsed = normalizeDateString(descDate[1]);
        if (parsed.expectedMonth) result.dateInfo = parsed;
      }
    }
    if (!publisher) {
      const descPub = ogDesc.match(/(?:販売元|発売元|メーカー|出版社)\s*[:：]\s*([^／\/\n]+)/);
      if (descPub && descPub[1]) {
        publisher = descPub[1].trim();
      }
    }
    if (!result.price) {
      const descPrice = ogDesc.match(/([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*円/);
      if (descPrice && descPrice[1]) {
        const p = Number(descPrice[1].replace(/,/g, ''));
        if (Number.isFinite(p) && p > 0) result.price = p;
      }
    }
  }

  if (publisher && series && publisher !== series) {
    result.maker = `${publisher} / ${series}`;
  } else {
    result.maker = publisher || series;
  }

  if (!result.price) {
    const taxIncludedMatch = html.match(
      /([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円\s*(?:<[^>]+>\s*)*(?:\(\s*税込\s*\)|（\s*税込\s*）)/i
    );
    if (taxIncludedMatch && taxIncludedMatch[1]) {
      const p = Number(taxIncludedMatch[1].replace(/,/g, ''));
      if (Number.isFinite(p) && p > 0) {
        result.price = p;
      }
    }
  }

  return result;
}

/**
 * 楽天ブックスのHTMLを取得（SNSクローラー識別子・計測パラメータ除去・検索フォールバック付き）
 */
async function fetchRakutenBooksHtml(parsedUrl, baseHeaders) {
  const rbIdMatch = parsedUrl.pathname.match(/\/rb\/(\d+)/);
  const canonicalUrl = rbIdMatch && rbIdMatch[1] ? `https://books.rakuten.co.jp/rb/${rbIdMatch[1]}/` : '';
  const searchUrl = rbIdMatch && rbIdMatch[1] ? `https://books.rakuten.co.jp/search?sitem=${rbIdMatch[1]}` : '';

  const attempts = [];
  if (canonicalUrl) {
    attempts.push({
      url: canonicalUrl,
      headers: {
        'User-Agent': 'Twitterbot/1.0',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
    });
    attempts.push({
      url: canonicalUrl,
      headers: {
        'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      },
    });
    attempts.push({
      url: canonicalUrl,
      headers: {
        ...baseHeaders,
        Referer: 'https://books.rakuten.co.jp/',
      },
    });
  }

  attempts.push({
    url: parsedUrl.toString(),
    headers: {
      'User-Agent': 'Twitterbot/1.0',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  if (searchUrl) {
    attempts.push({
      url: searchUrl,
      headers: {
        ...baseHeaders,
        Referer: 'https://books.rakuten.co.jp/',
      },
    });
  }

  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt.url, {
        headers: attempt.headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const buffer = await res.arrayBuffer();
      const html = decodeHtmlBuffer(buffer, res.headers.get('content-type') || '');
      if (html && html.length > 400 && !/Access Denied|Reference #/i.test(html)) {
        return html;
      }
    } catch (e) {}
  }
  return '';
}

/**
 * Amazon.co.jp 専用パーサー
 */
function extractAmazonData(html, parsedUrl) {
  const result = {
    name: '',
    maker: '',
    dateInfo: { expectedMonth: '', confirmedDate: '' },
    price: 0,
  };

  const titleMatch = html.match(/<span[^>]*id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i);
  if (titleMatch && titleMatch[1]) {
    result.name = stripTags(titleMatch[1]);
  }
  if (!result.name) {
    result.name = extractNameFromUrlPath(parsedUrl);
  }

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
 * あみあみ（amiami.jp）公開API＆HTMLパーサー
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

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1Match && h1Match[1]) {
    const candidate = stripTags(h1Match[1]);
    if (candidate && candidate.length > 3 && !/^あみあみ/.test(candidate)) {
      result.name = candidate;
    }
  }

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

    if (!result.dateInfo.expectedMonth && /^発売日$/.test(line)) {
      const parsed = normalizeDateString(`${nextLine} ${next2Line}`);
      if (parsed.expectedMonth) {
        result.dateInfo = parsed;
      }
    }

    if (!brand && /^ブランド名$/.test(line) && nextLine && !/^(?:シリーズ名|原作名|キャラ名|造形師|製品仕様)$/.test(nextLine)) {
      brand = nextLine.trim();
    }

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

function extractFromSpecTables(html) {
  let dateInfo = { expectedMonth: '', confirmedDate: '' };
  let maker = '';
  let price = 0;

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

  const makerMatch = html.match(
    /(?:メーカー|ブランド名?|発売元|販売元|出版社|サークル名?|アーティスト)(?:<\/(?:th|dt|span|div|strong|b)>)?[\s:：]*<(?:td|dd|span|a|div)[^>]*>([\s\S]*?)<\/(?:td|dd|span|a|div)>/i
  );
  if (makerMatch && makerMatch[1]) {
    const candidate = stripTags(makerMatch[1]).replace(/^[:：\s]+/, '').replace(/\s+/g, ' ').trim();
    if (candidate && candidate.length <= 60 && !/^(詳細|一覧|もっと見る)$/.test(candidate)) {
      maker = candidate;
    }
  }

  const pricePatterns = [
    /([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円\s*(?:<[^>]+>\s*)*(?:[\(（]\s*(?:消費)?税(?:10%|8%|込|込み)?\s*[\)）]|税込)/i,
    /(?:販売価格|価格|税込価格|通常価格|予約価格)[\s\S]{0,160}?(?:¥|￥|税込\s*)?\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円?/i,
    /class=["'][^"']*(?:price|Price|amount|Amount)[^"']*["'][^>]*>[\s\S]{0,80}?(?:¥|￥)?\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})\s*(?:<[^>]+>\s*)*円?/i,
    /(?:¥|￥)\s*([1-9]\d{0,2}(?:,\d{3})+|\d{3,7})/,
    /([1-9]\d{0,2}(?:,\d{3})+)\s*円/,
  ];
  for (const re of pricePatterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const p = Number(toHalfWidthDigits(m[1]).replace(/,/g, ''));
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
      const apiName = amiamiApiData && amiamiApiData.name
        ? cleanSiteTitleAndMeta(amiamiApiData.name, parsedTarget.hostname).title
        : '';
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

    const jsonLd = extractJsonLdData(html);
    const ogTitle = extractMetaContent(html, 'property', 'og:title');
    const twitterTitle = extractMetaContent(html, 'name', 'twitter:title');
    const itemPropName = extractItemprop(html, 'name');
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const rawPageTitle = titleTagMatch ? stripTags(titleTagMatch[1]) : '';

    const rakutenData = isRakutenBooks ? extractRakutenBooksData(html) : null;
    const amazonData = isAmazon ? extractAmazonData(html, parsedTarget) : null;
    const amiamiHtmlData = isAmiami ? extractAmiamiData(html) : null;
    const specData = extractFromSpecTables(html);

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