import { AppError } from './util.mjs';
import { CONTENT_HOST } from './endpoints.mjs';

// 来源模式：任意内容链接（长链 / 短链）→ bookId。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const URL_RE = new RegExp('https?:\\/\\/' + CONTENT_HOST.replace(/\./g, '\\.') + '\\/[A-Za-z0-9\\-._~:/?#\\[\\]@!$&\'()*+,;=%]+', 'i');

export function extractArticleUrl(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const m = s.match(URL_RE);
  if (!m) return '';
  return m[0].replace(/[。，、；！？」』》〉“”‘’]+$/g, '');
}

function b64ToDigits(raw) {
  let v = String(raw || '');
  try { v = decodeURIComponent(v); } catch { /* keep raw */ }
  v = v.trim().replace(/^['"]|['"]$/g, '');
  v += '='.repeat((4 - (v.length % 4)) % 4);
  let dec = '';
  try { dec = Buffer.from(v, 'base64').toString('utf8'); } catch { return ''; }
  const digits = dec.replace(/[^0-9]/g, '');
  return digits || '';
}

function decodeLongUrl(url) {
  const m = String(url).match(/__biz=([A-Za-z0-9+/=%]+)/);
  return m ? b64ToDigits(m[1]) : '';
}

function parseHtml(html) {
  if (html.indexOf('环境异常') !== -1 || html.indexOf('wappoc_appmsgcaptcha') !== -1) {
    return { error: 'BLOCKED' };
  }
  if (html.length < 5000) return { error: 'TOO_SMALL' };
  let digits = '';
  let via = '';
  const trySet = (raw, how) => {
    if (digits) return;
    const d = b64ToDigits(raw);
    if (d) { digits = d; via = how; }
  };
  const i = html.indexOf('og:url');
  if (i >= 0) {
    const m = html.slice(i, i + 400).match(/content="([^"]+)"/);
    if (m) {
      const u = m[1].replace(/&amp;/g, '&');
      const m2 = u.match(/__biz=([A-Za-z0-9+/=%]+)/);
      if (m2) trySet(m2[1], 'og:url');
    }
  }
  let m = html.match(/bizuin\s*[:=]\s*['"]([A-Za-z0-9+/=]+)['"]/);
  if (m) trySet(m[1], 'bizuin');
  m = html.match(/var\s+biz\s*=\s*["']([A-Za-z0-9+/=]+)["']/);
  if (m) trySet(m[1], 'var biz');
  m = html.match(/__biz=([A-Za-z0-9+/=%]{8,})/);
  if (m) trySet(m[1], 'html __biz');
  let nickname = '';
  for (const pat of [/nick_name\s*[:=]\s*['"]([^'"]{1,40})['"]/, /window\.name\s*=\s*"([^"]{1,40})"/, /var\s+nickname\s*=\s*["']([^"']{1,40})["']/]) {
    const mm = html.match(pat);
    if (mm) { nickname = mm[1].trim(); break; }
  }
  return { digits, via, nickname };
}

export async function resolveBookIdFromUrl(input) {
  const url = extractArticleUrl(input);
  if (!url) throw new AppError('NO_BIZ', '未能识别内容链接，请粘贴内容页链接，或直接输入来源名称', 400);
  const digits0 = decodeLongUrl(url);
  if (digits0) return { bookId: 'MP_WXS_' + digits0, name: '', via: 'long-url' };
  let html = '';
  let resp;
  try {
    resp = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(40000) });
    html = await resp.text();
  } catch {
    throw new AppError('FETCH_FAILED', '无法访问该内容链接，请检查链接是否有效，或直接输入来源名称', 502);
  }
  const info = parseHtml(html);
  if (info.error === 'BLOCKED') throw new AppError('BLOCKED', '页面要求验证，请稍后重试，或直接输入来源名称', 502);
  if (info.error === 'TOO_SMALL') throw new AppError('NO_BIZ', '链接无效或内容已被删除，请换一条链接', 400);
  if (!info.digits) throw new AppError('NO_BIZ', '未能从该页面识别来源，请确认是内容链接（非分享卡片/已删内容）', 400);
  return { bookId: 'MP_WXS_' + info.digits, name: info.nickname || '', via: info.via || '' };
}
