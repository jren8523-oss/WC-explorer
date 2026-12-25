import { AppError, formatDateYmd, sleep, truncate } from './util.mjs';
import { fetchArticleContent } from './content-fetch.mjs';
import { extractArticleUrl, resolveBookIdFromUrl } from './bookid.mjs';
import { ensureOutputDir, writeArticleFile } from './exporter.mjs';

function pickImportResult(results, url) {
  if (!results || typeof results !== 'object') return null;
  if (results[url]) return results[url];
  for (const k of Object.keys(results)) {
    try {
      if (decodeURIComponent(k) === url || k === decodeURIComponent(url)) return results[k];
    } catch { /* ignore */ }
  }
  return null;
}

export class Worker {
  constructor({ store, settings, weread, ima, logger }) {
    this.store = store;
    this.settings = settings;
    this.weread = weread;
    this.ima = ima;
    this.logger = logger;
    this.stopped = false;
    this.loopScheduled = false;
    this.busy = false;
    this.currentAbort = null;
  }

  start() {
    this.stopped = false;
    this.kick();
  }

  stop() {
    this.stopped = true;
    try { if (this.currentAbort) this.currentAbort.abort(); } catch { /* ignore */ }
  }

  kick() {
    if (this.stopped || this.loopScheduled) return;
    this.loopScheduled = true;
    setImmediate(() => {
      this.loopScheduled = false;
      this.loop().catch(() => {
        this.logger?.warn('wechat-mp-fetcher.worker.loop_error', {});
      });
    });
  }

  isCancelled(job) { return job.cancelRequested === true; }

  checkStopOrCancel(job) {
    if (this.stopped) throw new AppError('WORKER_STOPPED', '服务正在停止', 503);
    if (this.isCancelled(job)) throw new AppError('CANCELED', '已取消', 200);
  }

  async loop() {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      while (!this.stopped) {
        const next = this.store.list().filter((j) => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!next) break;
        await this.runJob(next);
      }
    } finally {
      this.busy = false;
    }
    if (!this.stopped && this.store.list().some((j) => j.status === 'queued')) this.kick();
  }

  async runJob(job) {
    job.status = 'running';
    job.startedAt = job.startedAt || Date.now();
    job.error = null;
    job.cancelRequested = false;
    job.progress = { phase: 'starting', done: 0, total: 0, current: '', failed: 0, message: '准备中…' };
    this.store.saveJob(job);
    this.currentAbort = new AbortController();
    try {
      if (job.type === 'search') await this.runSearch(job);
      else if (job.type === 'account-more') await this.runAccountMore(job);
      else if (job.type === 'download') await this.runDownload(job);
      else if (job.type === 'ima-import') await this.runImaImport(job);
      else throw new AppError('INVALID_INPUT', '未知任务类型', 400);
      if (this.stopped) return;
      job.status = 'done';
      job.finishedAt = Date.now();
      this.store.saveJob(job);
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof AppError && err.code === 'CANCELED') {
        job.cancelRequested = false;
        job.status = 'canceled';
        job.finishedAt = Date.now();
        job.progress = { ...(job.progress || {}), message: '已取消' };
        this.store.saveJob(job);
        return;
      }
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.error = err instanceof AppError ? { code: err.code, message: err.message } : { code: 'INTERNAL', message: '处理失败，请稍后重试' };
      job.progress = { ...(job.progress || {}), message: job.error.message };
      this.store.saveJob(job);
      this.logger?.warn('wechat-mp-fetcher.job.failed', { jobId: job.id, type: job.type, code: job.error.code });
    } finally {
      this.currentAbort = null;
    }
  }

  async runSearch(job) {
    if (job.params && job.params.mode === 'account') return this.runAccountSearch(job);
    job.progress = { phase: 'searching', done: 0, total: 0, current: '', failed: 0, message: '正在搜索…' };
    this.store.saveJob(job);
    const res = await this.weread.searchAll(job.params.keyword);
    if (this.stopped) return;
    if (this.isCancelled(job)) throw new AppError('CANCELED', '已取消', 200);
    const items = (res.items || []).map((it, i) => ({ i: i + 1, docId: it.docId, title: it.title, source: it.source, date: it.date, url: it.url, desc: it.desc }));
    this.store.saveItems(job.id, items);
    job.result = { keyword: job.params.keyword, total: items.length, fetchedAt: Date.now() };
    job.progress = { phase: 'done', done: items.length, total: items.length, current: '', failed: 0, message: '查询完成' };
    this.settings.updateLast({ lastSearchJobId: job.id });
    this.logger?.info('wechat-mp-fetcher.search.done', { jobId: job.id, total: items.length });
  }

  async runAccountSearch(job) {
    const query = String(job.params.keyword || '');
    job.progress = { phase: 'resolving', done: 0, total: 0, current: '', failed: 0, message: '正在解析公众号…' };
    this.store.saveJob(job);
    this.checkStopOrCancel(job);
    let resolved;
    const articleUrl = extractArticleUrl(query);
    if (articleUrl) {
      resolved = await resolveBookIdFromUrl(articleUrl);
    } else if (/^https?:\/\//i.test(query)) {
      throw new AppError('NO_BIZ', '未能识别公众号文章链接，请粘贴 mp.weixin.qq.com 的文章链接，或直接输入公众号名称', 400);
    } else {
      resolved = await this.weread.resolveAccountByName(query);
    }
    this.checkStopOrCancel(job);
    let label = String(resolved.name || '').trim();
    if (!label || /mp\.weixin\.qq\.com/i.test(label) || /^https?:\/\//i.test(label)) label = '';
    job.progress = { phase: 'listing', done: 0, total: 0, current: '', failed: 0, message: label ? '正在拉取「' + truncate(label, 24) + '」的文章列表…' : '正在拉取公众号文章列表…' };
    this.store.saveJob(job);
    const listRes = await this.weread.fetchAccountArticles(resolved.bookId);
    this.checkStopOrCancel(job);
    const articles = Array.isArray(listRes.articles) ? listRes.articles : [];
    if (!label) label = (articles[0] && articles[0].mp_name) || ('公众号_' + String(resolved.bookId || '').replace(/^MP_WXS_/, ''));
    label = truncate(label, 40);
    const total = articles.length;
    const urlById = new Map();
    const BATCH = 10;
    let linkFailed = 0;
    for (let start = 0; start < total; start += BATCH) {
      this.checkStopOrCancel(job);
      const batch = articles.slice(start, start + BATCH);
      job.progress = { phase: 'links', done: start, total: total, current: '', failed: linkFailed, message: '正在提取原文链接 ' + start + '/' + total };
      this.store.saveJob(job);
      try {
        const got = await this.weread.extractAccountLinks(batch.map((a) => a.reviewId));
        for (const g of got) {
          if (g && g.reviewId && g.url) urlById.set(String(g.reviewId), String(g.url));
        }
      } catch (err) {
        if (this.stopped) return;
        if (err instanceof AppError && (err.code === 'NEED_LOGIN' || err.code === 'CANCELED')) throw err;
        linkFailed += batch.length;
      }
    }
    if (this.stopped) return;
    this.checkStopOrCancel(job);
    const items = articles.map((a, i) => ({
      i: i + 1,
      docId: String(a.reviewId),
      title: a.title || '',
      source: a.mp_name || label,
      date: a.createTime ? formatDateYmd(new Date(Number(a.createTime) * 1000)) : '',
      url: urlById.get(String(a.reviewId)) || '',
      desc: '',
    }));
    this.store.saveItems(job.id, items);
    const withUrl = items.filter((x) => x.url).length;
    const capped = articles.length >= 100;
    job.result = { mode: 'account', keyword: query, label: label, bookId: resolved.bookId, total: items.length, withUrl: withUrl, truncated: capped, hasMore: capped, moreOffset: capped ? 100 : 0, pagesLoaded: 1, fetchedAt: Date.now() };
    job.progress = {
      phase: 'done', done: items.length, total: items.length, current: '', failed: items.length - withUrl,
      message: items.length
        ? '已拉取 ' + items.length + ' 篇文章' + (capped ? '（微信读书接口最多返回最近 100 篇）' : '') + (withUrl < items.length ? '（' + (items.length - withUrl) + ' 篇未取到原文链接）' : '')
        : '该公众号暂无可拉取的文章',
    };
    this.settings.updateLast({ lastSearchJobId: job.id });
    this.logger?.info('wechat-mp-fetcher.account.done', { jobId: job.id, total: items.length, withUrl: withUrl });
  }

  async runAccountMore(job) {
    const sj = this.store.get(job.params.searchJobId);
    if (!sj || sj.type !== 'search' || sj.status !== 'done' || (sj.params.mode || '') !== 'account') {
      throw new AppError('SEARCH_NOT_READY', '查询结果不存在或已过期，请重新查询', 409);
    }
    const items = this.store.loadItems(sj.id) || [];
    const seen = new Set(items.map((it) => it.docId));
    const bookId = job.params.bookId || (sj.result && sj.result.bookId) || '';
    if (!bookId) throw new AppError('SEARCH_NOT_READY', '查询结果缺少公众号信息，请重新查询', 409);
    const label = job.params.label || (sj.result && sj.result.label) || '';
    let offset = Number.isFinite(Number(job.params.offset)) ? Number(job.params.offset) : (Number(sj.result && sj.result.moreOffset) || items.length);
    job.progress = { phase: 'more', done: 0, total: 0, current: '', failed: 0, message: '正在加载更早的文章…' };
    this.store.saveJob(job);
    const newArticles = [];
    let hasMore = false;
    for (let page = 0; page < 5 && newArticles.length < 100; page++) {
      this.checkStopOrCancel(job);
      const res = await this.weread.fetchArticlePage(bookId, offset);
      offset += 20;
      const arr = res.articles || [];
      if (!arr.length) { hasMore = false; break; }
      hasMore = arr.length > 0;
      for (const a of arr) {
        const rid = String(a.reviewId || '');
        if (!rid || seen.has(rid)) continue;
        seen.add(rid);
        newArticles.push({ reviewId: rid, title: a.title || '', createTime: Number(a.createTime) || 0, mp_name: a.mp_name || '' });
      }
      await sleep(350);
    }
    if (this.stopped) return;
    this.checkStopOrCancel(job);
    const total = newArticles.length;
    const urlById = new Map();
    const BATCH = 10;
    let linkFailed = 0;
    for (let start = 0; start < total; start += BATCH) {
      this.checkStopOrCancel(job);
      const batch = newArticles.slice(start, start + BATCH);
      job.progress = { phase: 'links', done: start, total: total, current: '', failed: linkFailed, message: '正在提取原文链接 ' + start + '/' + total };
      this.store.saveJob(job);
      try {
        const got = await this.weread.extractAccountLinks(batch.map((a) => a.reviewId));
        for (const g of got) { if (g && g.reviewId && g.url) urlById.set(String(g.reviewId), String(g.url)); }
      } catch (err) {
        if (this.stopped) return;
        if (err instanceof AppError && (err.code === 'NEED_LOGIN' || err.code === 'CANCELED')) throw err;
        linkFailed += batch.length;
      }
    }
    if (this.stopped) return;
    this.checkStopOrCancel(job);
    const baseIndex = items.length;
    newArticles.forEach((a, k) => {
      items.push({
        i: baseIndex + k + 1,
        docId: a.reviewId,
        title: a.title || '',
        source: a.mp_name || label,
        date: a.createTime ? formatDateYmd(new Date(Number(a.createTime) * 1000)) : '',
        url: urlById.get(a.reviewId) || '',
        desc: '',
      });
    });
    this.store.saveItems(sj.id, items);
    const withUrl = items.filter((x) => x.url).length;
    sj.result = { ...(sj.result || {}), total: items.length, withUrl: withUrl, hasMore: hasMore, moreOffset: offset, pagesLoaded: (Number(sj.result && sj.result.pagesLoaded) || 1) + 1 };
    this.store.saveJob(sj);
    job.result = { searchJobId: sj.id, added: newArticles.length, total: items.length, hasMore: hasMore, withUrl: withUrl };
    job.progress = {
      phase: 'done', done: total, total: total, current: '', failed: total - (urlById.size || 0),
      message: newArticles.length
        ? '已追加 ' + newArticles.length + ' 篇，共 ' + items.length + ' 篇' + (hasMore ? '，可继续加载更早文章' : '，已到该号最早文章')
        : (hasMore ? '没有取到新的文章，可稍后再试' : '已到该号最早文章'),
    };
    this.logger?.info('wechat-mp-fetcher.account.more.done', { jobId: job.id, added: newArticles.length, total: items.length, hasMore: hasMore });
  }

  async runDownload(job) {
    const items = this.store.loadItems(job.id);
    if (!Array.isArray(items) || !items.length) throw new AppError('INVALID_INPUT', '没有可下载的文章，请重新查询', 400);
    const total = items.length;
    const format = job.params.format;
    const keyword = job.params.keyword || '下载';
    let outDir = job.work && job.work.outDir ? job.work.outDir : '';
    if (!outDir) {
      outDir = ensureOutputDir(this.settings.get().exportRoot, keyword);
      job.work = { ...(job.work || {}), outDir: outDir };
      this.store.saveJob(job);
    }
    const doneMap = this.store.loadDone(job.id);
    const usedNames = new Set();
    for (const it of items) {
      const rec = doneMap.get(it.docId);
      if (rec && rec.ok && rec.file) usedNames.add(String(rec.file).toLowerCase());
    }
    let processed = 0;
    for (const it of items) {
      const rec = doneMap.get(it.docId);
      if (rec && rec.ok) { processed += 1; continue; }
      this.checkStopOrCancel(job);
      job.progress = { phase: 'fetching', done: processed, total: total, current: truncate(it.title, 40), failed: 0, message: '正在抓取正文 ' + (processed + 1) + '/' + total + ' · ' + truncate(it.title, 28) };
      this.store.saveJob(job);
      const r = await fetchArticleContent(it.url, { signal: this.currentAbort.signal });
      if (this.stopped) return;
      if (r.reason === 'CANCELED') throw new AppError('CANCELED', '已取消', 200);
      if (r.ok === true) {
        const written = writeArticleFile({ outDir: outDir, format: format, item: it, text: r.text, usedNames: usedNames });
        const record = { key: it.docId, ok: true, file: written.file, len: r.text.length, source: r.source };
        this.store.appendDone(job.id, record);
        doneMap.set(it.docId, record);
      } else {
        const record = { key: it.docId, ok: false, err: r.reason || 'FETCH_FAILED' };
        this.store.appendDone(job.id, record);
        doneMap.set(it.docId, record);
      }
      processed += 1;
      job.progress = { phase: 'fetching', done: processed, total: total, current: '', failed: 0, message: '已处理 ' + processed + '/' + total };
      this.store.saveJob(job);
      await sleep(400);
    }
    const failures = [];
    let okCount = 0;
    for (const it of items) {
      const rec = doneMap.get(it.docId);
      if (rec && rec.ok) okCount += 1;
      else failures.push({ title: it.title, url: it.url, reason: (rec && rec.err) || '未处理' });
    }
    job.result = { outDir: outDir, format: format, total: total, ok: okCount, failed: failures.length, failures: failures.slice(0, 200) };
    job.progress = { phase: 'done', done: total, total: total, current: '', failed: failures.length, message: failures.length ? '完成，失败 ' + failures.length + ' 篇' : '完成' };
    this.logger?.info('wechat-mp-fetcher.download.done', { jobId: job.id, total: total, ok: okCount, failed: failures.length });
  }

  async runImaImport(job) {
    const items = this.store.loadItems(job.id);
    if (!Array.isArray(items) || !items.length) throw new AppError('INVALID_INPUT', '没有可导入的文章，请重新查询', 400);
    const total = items.length;
    const kbId = job.params.knowledgeBaseId;
    if (!kbId) throw new AppError('INVALID_INPUT', '缺少知识库信息', 400);
    const folderId = job.params.folderId && job.params.folderId !== kbId ? job.params.folderId : kbId;
    const folderPath = job.params.folderPath || job.params.knowledgeBaseName || '';
    const targetText = folderPath ? '「' + folderPath + '」' : '';
    const doneMap = this.store.loadDone(job.id);
    let processed = 0;
    for (const it of items) {
      const rec = doneMap.get(it.docId);
      if (rec && rec.ok) processed += 1;
    }
    for (let i = 0; i < total; i += 10) {
      this.checkStopOrCancel(job);
      const batch = items.slice(i, i + 10).filter((it) => {
        const rec = doneMap.get(it.docId);
        return !(rec && rec.ok);
      });
      if (!batch.length) continue;
      job.progress = { phase: 'importing', done: processed, total: total, current: '', failed: 0, message: '正在导入 IMA 知识库' + targetText + ' ' + Math.min(processed + 1, total) + '/' + total };
      this.store.saveJob(job);
      const results = await this.ima.importUrls(kbId, folderId, batch.map((it) => it.url));
      for (const it of batch) {
        const r = pickImportResult(results, it.url);
        const ok = !!(r && Number(r.ret_code) === 0);
        const msg = ok ? '' : String((r && (r.msg || r.ret_msg || r.err_msg || r.message)) || 'IMA 未返回成功结果').slice(0, 160);
        const record = { key: it.docId, ok: ok, retCode: r && r.ret_code !== undefined ? r.ret_code : null, msg: msg, mediaId: r && r.media_id ? String(r.media_id) : '' };
        this.store.appendDone(job.id, record);
        doneMap.set(it.docId, record);
        processed += 1;
      }
      job.progress = { phase: 'importing', done: processed, total: total, current: '', failed: 0, message: '正在导入 IMA 知识库' + targetText + ' ' + processed + '/' + total };
      this.store.saveJob(job);
    }
    const details = [];
    let okCount = 0;
    for (const it of items) {
      const rec = doneMap.get(it.docId);
      const ok = !!(rec && rec.ok);
      if (ok) okCount += 1;
      details.push({ title: it.title, url: it.url, ok: ok, retCode: rec ? rec.retCode : null, msg: rec ? rec.msg : '未处理' });
    }
    const failed = total - okCount;
    job.result = { knowledgeBaseId: kbId, knowledgeBaseName: job.params.knowledgeBaseName || '', folderId: folderId, folderPath: folderPath, total: total, ok: okCount, failed: failed, items: details.slice(0, 500) };
    job.progress = { phase: 'done', done: total, total: total, current: '', failed: failed, message: failed ? '完成，失败 ' + failed + ' 篇' : '完成' };
    this.settings.updateLast({ lastKnowledgeBaseId: kbId, lastKnowledgeBaseName: job.params.knowledgeBaseName || '' });
    this.logger?.info('wechat-mp-fetcher.ima.done', { jobId: job.id, total: total, ok: okCount, failed: failed });
  }
}
