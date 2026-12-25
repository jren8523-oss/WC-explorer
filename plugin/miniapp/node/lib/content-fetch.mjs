import { AppError, sleep } from './util.mjs';
import { isContentHost } from './endpoints.mjs';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BLOCK_MARKERS = ['wappoc_appmsgcaptcha', '环境异常', '访问过于频繁'];
const GONE_MARKERS = ['该内容已被发布者删除', '此内容因违规无法查看', '内容已被删除'];
const GONE_PATTERNS = [/该[^，。\s]{1,8}已迁移/];

export function htmlToText(html) {
  return String(html == null ? '' : html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|section|h[1-6]|li|blockquote|div|tr|figcaption|table)>/gi, '\n')
    .replace(/<br[^>]*>/gi, '\n')
    .replace(/<img[^>]*>/gi, ' [图片] ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&hellip;/g, '…')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&middot;/g, '·')
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function decodeCneText(raw) {
  let t = String(raw == null ? '' : raw);
  t = t.replace(/\\x([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  t = t.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
  t = t.replace(/\\'/g, "'").replace(/\\"/g, '"');
  t = t.replace(/\\\//g, '/');
  return htmlToText(t);
}

export function extractFromHtml(html) {
  const src = String(html == null ? '' : html);
  const cneCandidates = [];
  try {
    const re1 = /content_noencode\s*[:=]\s*'((?:[^'\\]|\\.)*)'/g;
    let m;
    while ((m = re1.exec(src))) cneCandidates.push(m[1]);
    const re2 = /content_noencode\s*[:=]\s*"((?:[^"\\]|\\.)*)"/g;
    while ((m = re2.exec(src))) cneCandidates.push(m[1]);
  } catch { /* ignore */ }
  let cneText = '';
  for (const raw of cneCandidates) {
    const t = decodeCneText(raw);
    if (t.length > cneText.length) cneText = t;
  }
  let domText = '';
  const markerA = src.indexOf('id="js_content"');
  const markerB = src.indexOf("id='js_content'");
  const marker = Math.max(markerA, markerB);
  if (marker >= 0) {
    const openStart = src.lastIndexOf('<div', marker);
    if (openStart >= 0) {
      const tagRe = /<(\/?)div\b[^>]*>/gi;
      tagRe.lastIndex = openStart;
      let depth = 0;
      let end = -1;
      let m;
      let guard = 0;
      while ((m = tagRe.exec(src)) && guard < 200000) {
        guard += 1;
        const isClose = src[m.index + 1] === '/';
        const selfClose = /\/\s*>$/.test(m[0]);
        if (isClose) depth -= 1; else if (!selfClose) depth += 1;
        if (depth === 0) { end = m.index; break; }
      }
      if (end > openStart) {
        const openEnd = src.indexOf('>', openStart) + 1;
        if (openEnd > 0 && openEnd < end) domText = htmlToText(src.slice(openEnd, end));
      }
    }
  }
  const markersFound = cneCandidates.length > 0 || marker >= 0 || src.includes('content_noencode') || src.includes('js_content');
  let text = '';
  let source = 'none';
  if (cneText.length > domText.length) { text = cneText; source = 'cne'; }
  else if (domText.length > 0) { text = domText; source = 'dom'; }
  return { text, source, domLen: domText.length, cneLen: cneText.length, markersFound };
}

export async function fetchArticleContent(rawUrl, opts = {}) {
  let url;
  try {
    const u = new URL(String(rawUrl));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    if (!isContentHost(u.hostname)) throw new Error('bad host');
    u.protocol = 'https:';
    url = u.toString();
  } catch {
    return { ok: false, reason: 'URL_INVALID' };
  }
  const delays = [0, 2000, 5000];
  let lastReason = 'FETCH_FAILED';
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) await sleep(delays[attempt]);
    if (opts.signal && opts.signal.aborted) return { ok: false, reason: 'CANCELED' };
    let res;
    try {
      const signals = [AbortSignal.timeout(30000)];
      if (opts.signal) signals.push(opts.signal);
      res = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': CHROME_UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        signal: AbortSignal.any(signals),
      });
    } catch {
      if (opts.signal && opts.signal.aborted) return { ok: false, reason: 'CANCELED' };
      lastReason = 'NETWORK';
      continue;
    }
    if (res.status === 404 || res.status === 410) return { ok: false, reason: 'ARTICLE_UNAVAILABLE' };
    if (res.status === 429 || res.status >= 500) {
      lastReason = 'HTTP_' + res.status;
      try { await res.body?.cancel(); } catch { /* ignore */ }
      continue;
    }
    if (!res.ok) return { ok: false, reason: 'HTTP_' + res.status };
    let html = '';
    try { html = await res.text(); } catch {
      if (opts.signal && opts.signal.aborted) return { ok: false, reason: 'CANCELED' };
      lastReason = 'NETWORK';
      continue;
    }
    if (!html || html.length < 1000) { lastReason = 'BLOCKED'; continue; }
    if (BLOCK_MARKERS.some((m) => html.includes(m))) { lastReason = 'BLOCKED'; continue; }
    const hasBodyMarkers = html.includes('js_content') || html.includes('content_noencode');
    if (!hasBodyMarkers && (GONE_MARKERS.some((m) => html.includes(m)) || GONE_PATTERNS.some((re) => re.test(html)))) return { ok: false, reason: 'ARTICLE_UNAVAILABLE' };
    const parsed = extractFromHtml(html);
    if (!parsed.markersFound) { lastReason = 'PARSE_FAILED'; continue; }
    return { ok: true, text: parsed.text, source: parsed.source };
  }
  return { ok: false, reason: lastReason };
}
