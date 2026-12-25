import { CONTENT_HOST } from './endpoints.mjs';

// In-page JS snippets executed through agent-browser eval on the reader site.

export const LOGIN_STATE_JS = `(function(){ var t = document.body ? document.body.innerText : ''; var links = Array.prototype.slice.call(document.querySelectorAll('a')); var hasLogin = links.some(function(a){ return (a.textContent || '').trim() === '登录'; }); return JSON.stringify({ host: location.host, loggedIn: t.indexOf('我的书架') !== -1 && !hasLogin, hasLogin: hasLogin }); })()`;

export const CLOSE_MODAL_JS = `(function(){ var b = document.querySelector('.wr_login_modal_close'); if (b) { b.click(); return 'closed'; } var m = document.querySelector('.wr_mask'); if (m) { m.click(); return 'mask'; } return 'none'; })()`;

export const CLICK_LOGIN_JS = `(function(){ var links = Array.prototype.slice.call(document.querySelectorAll('a')); for (var i = 0; i < links.length; i++) { if ((links[i].textContent || '').trim() === '登录') { links[i].click(); return 'clicked'; } } return 'no-link'; })()`;

export const GET_QR_JS = `(function(){ var img = document.querySelector('img.wr_login_modal_qr_img'); if (!img) return JSON.stringify({ src: '', w: 0, h: 0 }); return JSON.stringify({ src: img.src || '', w: img.naturalWidth || img.width || 0, h: img.naturalHeight || img.height || 0 }); })()`;

const SEARCH_TEMPLATE = String.raw`(async function(){
  var query = __QUERY__;
  var contentHost = __CONTENT_HOST__;
  var body = { query: query, offset: 0 };
  var seen = {};
  var out = [];
  var pages = 0;
  var dupStreak = 0;
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function cleanText(s, max) {
    var t = String(s == null ? '' : s)
      .replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return t.slice(0, max);
  }
  function isContentHost(u) {
    try { var x = new URL(u); return (x.protocol === 'http:' || x.protocol === 'https:') && x.hostname === contentHost; } catch (e) { return false; }
  }
  while (pages < 40) {
    var resp = null;
    try {
      resp = await fetch('/web/wx_search_broker_proxy', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'NETWORK' });
    }
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) return JSON.stringify({ ok: false, error: 'NEED_LOGIN' });
      return JSON.stringify({ ok: false, error: 'HTTP_' + resp.status });
    }
    var d = null;
    try { d = await resp.json(); } catch (e2) { return JSON.stringify({ ok: false, error: 'NOT_JSON' }); }
    if (d && (d.code === -2010 || d.errcode === -2010 || d.errCode === -2010 || d.code === -2012 || d.errcode === -2012 || d.errCode === -2012)) return JSON.stringify({ ok: false, error: 'NEED_LOGIN' });
    var c = d && d.content ? d.content : null;
    if (!c) return JSON.stringify({ ok: false, error: d && (d.errCode || d.errcode || d.code) ? 'NEED_LOGIN' : 'BAD_RESPONSE' });
    var items = [];
    (c.data || []).forEach(function (group) { (group.items || []).forEach(function (it) { items.push(it); }); });
    if (!items.length) break;
    pages += 1;
    var newCount = 0;
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var url = String(it.doc_url || '');
      if (!isContentHost(url)) continue;
      var key = String(it.docID || url);
      if (seen[key]) continue;
      seen[key] = 1;
      newCount += 1;
      var source = cleanText(it.source && it.source.title ? it.source.title : '', 60);
      var date = '';
      if (it.date) {
        var dt = new Date(Number(it.date) * 1000);
        if (!isNaN(dt.getTime())) date = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
      }
      if (!date && it.source && it.source.dateTime) date = String(it.source.dateTime).trim().slice(0, 20);
      out.push({ docId: key, title: cleanText(it.title, 180), source: source, date: date, url: url, desc: cleanText(it.desc, 160) });
    }
    if (!c.continueFlag) break;
    if (!newCount) { dupStreak += 1; if (dupStreak >= 2) break; } else { dupStreak = 0; }
    body.offset = (Number(c.offset) || 0) + items.length;
    if (c.searchID) body.searchid = c.searchID;
    if (c.cookies) body.searchcookies = (typeof c.cookies === 'string') ? c.cookies : JSON.stringify(c.cookies);
    await sleep(150);
  }
  return JSON.stringify({ ok: true, total: out.length, pages: pages, items: out });
})()`;

export function buildSearchJs(keyword) {
  return SEARCH_TEMPLATE
    .replace('__QUERY__', () => JSON.stringify(String(keyword)))
    .replace('__CONTENT_HOST__', () => JSON.stringify(CONTENT_HOST));
}

// ---- 来源模式 ----

const RESOLVE_ACCOUNT_TEMPLATE = String.raw`(async function(){
  var name = __NAME_JSON__;
  var maxPages = 12;
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var sid = null, ck = null, off = 0, total = 0, pages = 0;
  var srcCount = {}, matched = [], exhausted = false;
  for (var pg = 0; pg < maxPages; pg++) {
    var body = { query: name, offset: off };
    if (sid) body.searchid = sid;
    if (ck) body.searchcookies = ck;
    var d;
    try {
      var r = await fetch('/web/wx_search_broker_proxy', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status === 401 || r.status === 403) return JSON.stringify({ ok: false, error: 'need_login' });
      if (r.status !== 200) return JSON.stringify({ ok: false, error: 'http_' + r.status });
      d = await r.json();
    } catch (e) {
      return JSON.stringify({ ok: false, error: 'fetch_fail' });
    }
    if (d && (d.code === -2010 || d.errcode === -2010 || d.errCode === -2010 || d.code === -2012 || d.errcode === -2012 || d.errCode === -2012)) return JSON.stringify({ ok: false, error: 'need_login' });
    var c = d && d.content ? d.content : null;
    if (!c) return JSON.stringify({ ok: false, error: d && (d.errCode || d.errcode || d.code) ? 'need_login' : 'bad_response' });
    var items = [];
    (c.data || []).forEach(function (g) { (g.items || []).forEach(function (it) { items.push(it); }); });
    if (!items.length) {
      if (pg === 0) return JSON.stringify({ ok: false, error: 'not_indexed', scanned: { pages: 0, total: 0, exhausted: true } });
      exhausted = true;
      break;
    }
    total += items.length;
    pages += 1;
    items.forEach(function (it) {
      var s = (it.source && it.source.title) || '';
      if (s) srcCount[s] = (srcCount[s] || 0) + 1;
      if (s === name || (s && s.indexOf(name) >= 0)) matched.push({ title: it.title || '', source: s, docUrl: it.doc_url || '' });
    });
    sid = c.searchID || sid;
    ck = c.cookies ? (typeof c.cookies === 'string' ? c.cookies : JSON.stringify(c.cookies)) : ck;
    off = (Number(c.offset) || 0) + items.length;
    if (matched.some(function (m) { return m.source === name; })) break;
    if (!c.continueFlag) { exhausted = true; break; }
    await sleep(200);
  }
  if (!matched.length) {
    return JSON.stringify({ ok: false, error: 'not_indexed', scanned: { pages: pages, total: total, exhausted: exhausted }, topSources: Object.keys(srcCount).sort(function (a, b) { return srcCount[b] - srcCount[a]; }).slice(0, 6) });
  }
  var exact = matched.filter(function (m) { return m.source === name; });
  var pick = (exact.length ? exact : matched)[0];
  var bookId = '';
  var m2 = String(pick.docUrl || '').match(/[?&]__biz=([^&#]+)/);
  if (m2) {
    var dec = '';
    try { dec = atob(decodeURIComponent(m2[1])); } catch (e2) { try { dec = atob(m2[1]); } catch (e3) {} }
    var num = dec.replace(/[^0-9]/g, '');
    if (num) bookId = 'MP_WXS_' + num;
  }
  return JSON.stringify({ ok: !!bookId, error: bookId ? undefined : 'no_bookid', name: name, matchType: exact.length ? 'exact' : 'contains', bookId: bookId, matchedCount: matched.length, scanned: { pages: pages, total: total, exhausted: exhausted } });
})()`;

export function buildResolveAccountJs(name) {
  return RESOLVE_ACCOUNT_TEMPLATE.replace('__NAME_JSON__', () => JSON.stringify(String(name)));
}

const ACCOUNT_LIST_TEMPLATE = String.raw`(async function(){
  var BOOKID = __BOOKID_JSON__;
  var out = [];
  var seen = {};
  var error = '';
  var r;
  try {
    r = await fetch('/web/mp/chapters?bookId=' + encodeURIComponent(BOOKID), { credentials: 'include' });
  } catch (e) { error = 'fetch_fail'; }
  if (error) return JSON.stringify({ ok: false, count: 0, error: error, articles: [] });
  if (r.status === 401 || r.status === 403) return JSON.stringify({ ok: false, count: 0, error: 'need_login', articles: [] });
  if (!r.ok) return JSON.stringify({ ok: false, count: 0, error: 'http_' + r.status, articles: [] });
  var d;
  try { d = await r.json(); } catch (e2) { return JSON.stringify({ ok: false, count: 0, error: 'need_login', articles: [] }); }
  if (d && (d.errCode === -2010 || d.errcode === -2010 || d.errCode === -2012 || d.errcode === -2012 || d.code === -2010 || d.code === -2012)) return JSON.stringify({ ok: false, count: 0, error: 'need_login', articles: [] });
  var arr = d && Array.isArray(d.data) ? d.data : null;
  if (!arr) return JSON.stringify({ ok: false, count: 0, error: d && (d.errCode || d.errcode) ? 'need_login' : String((d && (d.errMsg || d.errmsg)) || 'bad_response').slice(0, 120), articles: [] });
  for (var i = 0; i < arr.length; i++) {
    var rr = arr[i] || {};
    var rid = String(rr.reviewId || '');
    if (!rid || seen[rid]) continue;
    seen[rid] = 1;
    var mp = rr.mpInfo || {};
    out.push({ reviewId: rid, title: mp.title || '', createTime: Number(rr.createTime) || 0, mp_name: mp.mp_name || '' });
  }
  out.sort(function (a, b) { return b.createTime - a.createTime; });
  return JSON.stringify({ ok: true, count: out.length, pages: 1, articles: out });
})()`;

export function buildAccountListJs(bookId) {
  return ACCOUNT_LIST_TEMPLATE.replace('__BOOKID_JSON__', () => JSON.stringify(String(bookId)));
}

const ACCOUNT_LINKS_TEMPLATE = String.raw`(async function(){
  var RIDS = __RIDS_JSON__;
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var items = [];
  for (var k = 0; k < RIDS.length; k++) {
    var rid = RIDS[k];
    var url = '';
    var err = '';
    try {
      var resp = await fetch('/web/mp/content?reviewId=' + encodeURIComponent(rid), { credentials: 'include' });
      if (!resp.ok) throw new Error('http_' + resp.status);
      var m = null;
      if (resp.body && resp.body.getReader) {
        var reader = resp.body.getReader();
        var decoder = new TextDecoder();
        var text = '';
        var chunks = 0;
        while (chunks < 30) {
          var res = await reader.read();
          if (res.done) break;
          text += decoder.decode(res.value, { stream: true });
          chunks++;
          m = text.match(/og:url[^>]*content="([^"]*)"/);
          if (m) break;
        }
        try { await reader.cancel(); } catch (e4) {}
      } else {
        var full = await resp.text();
        m = full.match(/og:url[^>]*content="([^"]*)"/);
      }
      if (m) url = m[1].replace(/&amp;/g, '&');
      else err = 'og_url_not_found';
    } catch (e3) {
      err = String(e3 && e3.message ? e3.message : e3).slice(0, 80);
    }
    items.push({ reviewId: rid, url: url, err: err });
    await sleep(150);
  }
  return JSON.stringify({ ok: true, items: items });
})()`;

export function buildAccountLinksJs(reviewIds) {
  return ACCOUNT_LINKS_TEMPLATE.replace('__RIDS_JSON__', () => JSON.stringify((reviewIds || []).map(String)));
}

// 来源模式的“下一页”：阅读平台旧的分页接口 /web/mp/articles（offset 步长 20）。
const ARTICLE_PAGE_TEMPLATE = String.raw`(async function(){
  var BOOKID = __BOOKID_JSON__;
  var OFFSET = __OFFSET_JSON__;
  var r;
  try {
    r = await fetch('/web/mp/articles?bookId=' + encodeURIComponent(BOOKID) + '&offset=' + OFFSET, { credentials: 'include' });
  } catch (e) { return JSON.stringify({ ok: false, error: 'fetch_fail', articles: [] }); }
  if (r.status === 401 || r.status === 403) return JSON.stringify({ ok: false, error: 'need_login', articles: [] });
  if (!r.ok) return JSON.stringify({ ok: false, error: 'http_' + r.status, articles: [] });
  var d;
  try { d = await r.json(); } catch (e2) { return JSON.stringify({ ok: false, error: 'need_login', articles: [] }); }
  if (d && (d.errCode === -2010 || d.errcode === -2010 || d.errCode === -2012 || d.errcode === -2012)) return JSON.stringify({ ok: false, error: 'need_login', articles: [] });
  if (d && (d.errCode === -2014 || d.errcode === -2014)) return JSON.stringify({ ok: false, error: 'rate_limited', articles: [] });
  var arr = d && Array.isArray(d.reviews) ? d.reviews : null;
  if (!arr) return JSON.stringify({ ok: false, error: d && (d.errCode || d.errcode) ? ('errcode_' + (d.errCode || d.errcode)) : String((d && (d.errMsg || d.errmsg)) || 'bad_response').slice(0, 120), articles: [] });
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var sub = (arr[i].subReviews && arr[i].subReviews[0]) || null;
    var rr = sub && sub.review;
    if (!rr || !rr.reviewId) continue;
    var mp = rr.mpInfo || {};
    out.push({ reviewId: String(rr.reviewId), title: mp.title || '', createTime: Number(rr.createTime) || 0, mp_name: mp.mp_name || '' });
  }
  return JSON.stringify({ ok: true, count: out.length, articles: out });
})()`;

export function buildArticlePageJs(bookId, offset) {
  return ARTICLE_PAGE_TEMPLATE
    .replace('__BOOKID_JSON__', () => JSON.stringify(String(bookId)))
    .replace('__OFFSET_JSON__', () => JSON.stringify(Number(offset) || 0));
}
