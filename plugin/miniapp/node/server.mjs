import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { AppError, sleep } from './lib/util.mjs';
import { Settings, FORMATS } from './lib/settings.mjs';
import { JobStore } from './lib/store.mjs';
import { BrowserClient } from './lib/ab.mjs';
import { WereadClient } from './lib/weread.mjs';
import { ImaClient, imaCredStatus } from './lib/ima.mjs';
import { Worker } from './lib/worker.mjs';
import { pickFolder } from './lib/folder-picker.mjs';

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

function publicJob(job) {
  const p = job.params || {};
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    params: {
      keyword: p.keyword || '',
      mode: p.mode || 'keyword',
      searchJobId: p.searchJobId || '',
      format: p.format || '',
      knowledgeBaseId: p.knowledgeBaseId || '',
      knowledgeBaseName: p.knowledgeBaseName || '',
      folderId: p.folderId || '',
      folderPath: p.folderPath || '',
      count: Array.isArray(p.docIds) ? p.docIds.length : 0,
    },
    progress: job.progress || {},
    result: job.result || null,
    error: job.error || null,
    cancelRequested: !!job.cancelRequested,
    outDir: (job.result && job.result.outDir) || (job.work && job.work.outDir) || '',
    createdAt: job.createdAt || 0,
    updatedAt: job.updatedAt || 0,
    startedAt: job.startedAt || 0,
    finishedAt: job.finishedAt || 0,
  };
}

function publicSettings(s) {
  const ima = imaCredStatus({ clientId: s.imaClientId || '', apiKey: s.imaApiKey || '' });
  return {
    exportRoot: s.exportRoot,
    lastFormat: s.lastFormat,
    lastKnowledgeBaseId: s.lastKnowledgeBaseId || '',
    lastKnowledgeBaseName: s.lastKnowledgeBaseName || '',
    ima: {
      configured: ima.configured,
      source: ima.source,
      clientIdMasked: ima.clientIdMasked,
      stored: !!(s.imaClientId && s.imaApiKey),
    },
  };
}

export async function start(context) {
  const logger = context.logger;
  const dataDir = context.dataDir;
  const settings = new Settings(dataDir, logger);
  const store = new JobStore(dataDir, logger);
  store.recover();
  store.prune();
  {
    const s = settings.get();
    if (s.lastSearchJobId) {
      const sj = store.get(s.lastSearchJobId);
      if (!sj || sj.type !== 'search' || sj.status !== 'done') settings.updateLast({ lastSearchJobId: '' });
    }
  }

  const ab = new BrowserClient({ getSession: () => settings.get().session || '', logger });
  const weread = new WereadClient({ ab, logger });
  const getSettingsCreds = () => {
    const s = settings.get();
    return { clientId: s.imaClientId || '', apiKey: s.imaApiKey || '' };
  };
  const ima = new ImaClient({ logger, getSettingsCreds });
  const worker = new Worker({ store, settings, weread, ima, logger });

  const staticBodies = {};
  for (const name of ['index.html', 'app.js', 'styles.css']) {
    try { staticBodies[name] = readFileSync(join(context.pluginRoot, 'miniapp', 'client', name), 'utf8'); }
    catch { staticBodies[name] = ''; }
  }

  function sendJson(res, status, obj) {
    if (res.headersSent) return;
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  }

  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      let failed = false;
      req.on('data', (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (size > limit) {
          failed = true;
          reject(new AppError('PAYLOAD_TOO_LARGE', '请求内容过大', 413));
          try { req.destroy(); } catch { /* ignore */ }
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (failed) return;
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) { resolve({}); return; }
        try {
          const v = JSON.parse(text);
          if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
          resolve(v);
        } catch {
          reject(new AppError('INVALID_INPUT', '请求格式不正确', 400));
        }
      });
      req.on('error', () => { if (!failed) reject(new AppError('INVALID_INPUT', '请求读取失败', 400)); });
    });
  }

  function parseSearch(body) {
    const mode = body.mode === 'account' ? 'account' : 'keyword';
    const raw = typeof body.query === 'string' ? body.query : (typeof body.keyword === 'string' ? body.keyword : '');
    const query = raw.trim();
    if (!query) throw new AppError('INVALID_INPUT', mode === 'account' ? '请输入公众号名称或文章链接' : '请输入关键词', 400);
    if (/[\r\n]/.test(query)) throw new AppError('INVALID_INPUT', '输入内容不能包含换行', 400);
    const max = mode === 'account' ? 600 : 80;
    if (query.length > max) throw new AppError('INVALID_INPUT', (mode === 'account' ? '输入内容' : '关键词') + '不能超过 ' + max + ' 个字符', 400);
    return { mode, query };
  }

  function parseDocIds(raw) {
    if (!Array.isArray(raw)) throw new AppError('INVALID_INPUT', '请先勾选文章', 400);
    const out = [];
    const seen = new Set();
    for (const v of raw) {
      if (typeof v !== 'string') continue;
      const s = v.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    if (!out.length) throw new AppError('INVALID_INPUT', '请先勾选文章', 400);
    if (out.length > 500) throw new AppError('INVALID_INPUT', '一次最多选择 500 篇文章', 400);
    return out;
  }

  function resolveSelected(searchJobId, docIds) {
    const sj = store.get(typeof searchJobId === 'string' ? searchJobId : '');
    if (!sj || sj.type !== 'search' || sj.status !== 'done') {
      throw new AppError('SEARCH_NOT_READY', '查询结果不存在或已过期，请重新查询', 409);
    }
    const all = store.loadItems(sj.id);
    const map = new Map(all.map((it) => [it.docId, it]));
    const selected = [];
    for (const docId of docIds) {
      const it = map.get(docId);
      if (!it) throw new AppError('INVALID_INPUT', '所选文章不存在，请重新查询', 400);
      selected.push({ docId: it.docId, title: it.title || '', source: it.source || '', date: it.date || '', url: it.url || '' });
    }
    return { searchJob: sj, selected };
  }

  async function handle(req, res) {
    const method = req.method || 'GET';
    let url;
    try { url = new URL(req.url || '/', 'http://miniapp.local'); }
    catch { sendJson(res, 400, { error: { code: 'INVALID_INPUT', message: '请求地址不正确' } }); return; }
    const pathname = url.pathname;
    try {
      if (method === 'GET' && STATIC_FILES[pathname]) {
        const [name, type] = STATIC_FILES[pathname];
        const body = staticBodies[name] || '';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(body);
        return;
      }
      if (!pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' } });
        return;
      }
      const seg = pathname.split('/').filter(Boolean).map((x) => { try { return decodeURIComponent(x); } catch { return x; } });

      if (seg[1] === 'overview' && seg.length === 2 && method === 'GET') {
        const s = settings.get();
        const running = store.list().find((j) => j.status === 'running') || null;
        const queued = running ? null : (store.list().filter((j) => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)[0] || null);
        const active = running || queued;
        const lastJob = s.lastSearchJobId ? store.get(s.lastSearchJobId) : null;
        const pubSettings = publicSettings(s);
        sendJson(res, 200, {
          login: weread.getLoginSnapshot(),
          ima: pubSettings.ima,
          settings: pubSettings,
          lastSearchJobId: lastJob && lastJob.status === 'done' ? lastJob.id : '',
          activeJob: active ? publicJob(active) : null,
        });
        return;
      }

      if (seg[1] === 'session' && seg[2] === 'check' && seg.length === 3 && method === 'POST') {
        await readBody(req);
        const state = await weread.checkLogin();
        sendJson(res, 200, { state });
        return;
      }

      if (seg[1] === 'login' && seg[2] === 'qr' && seg.length === 3 && method === 'POST') {
        await readBody(req);
        const qr = await weread.startLoginQr();
        sendJson(res, 200, qr);
        return;
      }

      if (seg[1] === 'search' && seg.length === 2 && method === 'POST') {
        const body = await readBody(req);
        const { mode, query } = parseSearch(body);
        const activeSearch = store.list().some((j) => j.type === 'search' && (j.status === 'running' || j.status === 'queued'));
        if (activeSearch) throw new AppError('BUSY', '已有查询正在进行，请稍候', 409);
        const job = store.create('search', { mode, keyword: query, query });
        worker.kick();
        sendJson(res, 202, { jobId: job.id });
        return;
      }

      if (seg[1] === 'search' && seg[2] === 'more' && seg.length === 3 && method === 'POST') {
        const body = await readBody(req);
        const sj = store.get(typeof body.searchJobId === 'string' ? body.searchJobId : '');
        if (!sj || sj.type !== 'search' || sj.status !== 'done' || (sj.params.mode || '') !== 'account') {
          throw new AppError('SEARCH_NOT_READY', '查询结果不存在或已过期，请重新查询', 409);
        }
        const items = store.loadItems(sj.id);
        const active = store.list().some((j) => j.status === 'running' || j.status === 'queued');
        if (active) throw new AppError('BUSY', '已有任务正在进行，请稍候', 409);
        if (!(sj.result && sj.result.hasMore)) throw new AppError('NO_MORE', '已经到该公众号最早的文章了', 400);
        const offset = Number(sj.result && sj.result.moreOffset) || items.length;
        const job = store.create('account-more', { searchJobId: sj.id, bookId: sj.result.bookId, label: sj.result.label || '', keyword: sj.result.label || sj.params.keyword || '', mode: 'account', offset });
        worker.kick();
        sendJson(res, 202, { jobId: job.id });
        return;
      }

      if (seg[1] === 'download' && seg.length === 2 && method === 'POST') {
        const body = await readBody(req);
        const format = typeof body.format === 'string' ? body.format : '';
        if (!FORMATS.includes(format)) throw new AppError('INVALID_INPUT', '下载格式不支持', 400);
        const docIds = parseDocIds(body.docIds);
        const { searchJob, selected } = resolveSelected(body.searchJobId, docIds);
        const label = (searchJob.result && searchJob.result.label) || searchJob.params.keyword || '';
        const job = store.create('download', { searchJobId: searchJob.id, format, keyword: label, mode: searchJob.params.mode || 'keyword', docIds: selected.map((x) => x.docId) }, selected);
        worker.kick();
        sendJson(res, 202, { jobId: job.id });
        return;
      }

      if (seg[1] === 'ima' && seg[2] === 'test' && seg.length === 3 && method === 'POST') {
        const body = await readBody(req);
        const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
        const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
        if (clientId || apiKey) {
          if (!clientId || !apiKey) throw new AppError('INVALID_INPUT', '请同时填写 IMA Client ID 和 API Key', 400);
          if (clientId.length > 200 || apiKey.length > 500 || /[\u0000-\u001f\u007f]/.test(clientId + apiKey)) {
            throw new AppError('INVALID_INPUT', 'IMA 凭证格式不正确', 400);
          }
        }
        const override = clientId && apiKey ? { clientId, apiKey } : null;
        await ima.testConnection(override);
        sendJson(res, 200, { ok: true, message: '连接成功，IMA 凭证可用' });
        return;
      }

      if (seg[1] === 'ima' && seg[2] === 'knowledge-bases' && seg.length === 3 && method === 'GET') {
        const refresh = url.searchParams.get('refresh') === '1';
        const r = await ima.listKnowledgeBases({ refresh });
        sendJson(res, 200, { items: r.items, cachedAt: r.cachedAt });
        return;
      }

      if (seg[1] === 'ima' && seg[2] === 'folders' && seg.length === 3 && method === 'GET') {
        const kbId = (url.searchParams.get('kbId') || '').trim();
        const folderId = (url.searchParams.get('folderId') || '').trim();
        if (!kbId) throw new AppError('INVALID_INPUT', '请选择 IMA 知识库', 400);
        const kbs = await ima.listKnowledgeBases({ refresh: false });
        if (!kbs.items.some((x) => x.id === kbId)) throw new AppError('UNKNOWN_KB', '知识库不存在或不可添加，请刷新列表后重试', 400);
        const target = folderId && folderId !== kbId ? folderId : '';
        const r = await ima.verifyFolder(kbId, target);
        sendJson(res, 200, {
          knowledgeBaseId: kbId,
          folderId: target || kbId,
          path: r.path.map((p) => ({ id: p.id, name: p.name })),
          folders: r.folders,
        });
        return;
      }

      if (seg[1] === 'ima' && seg[2] === 'import' && seg.length === 3 && method === 'POST') {
        const body = await readBody(req);
        const docIds = parseDocIds(body.docIds);
        const knowledgeBaseId = typeof body.knowledgeBaseId === 'string' ? body.knowledgeBaseId.trim() : '';
        const folderInput = typeof body.folderId === 'string' ? body.folderId.trim() : '';
        if (!knowledgeBaseId) throw new AppError('INVALID_INPUT', '请选择 IMA 知识库', 400);
        const { searchJob, selected } = resolveSelected(body.searchJobId, docIds);
        const kbs = await ima.listKnowledgeBases({ refresh: false });
        const kb = kbs.items.find((x) => x.id === knowledgeBaseId);
        if (!kb) throw new AppError('UNKNOWN_KB', '知识库不存在或不可添加，请刷新列表后重试', 400);
        let folder = null;
        if (folderInput && folderInput !== kb.id) folder = await ima.verifyFolder(kb.id, folderInput);
        const folderId = folder ? folderInput : kb.id;
        const folderNames = folder ? folder.path.map((p) => p.name).filter(Boolean) : [kb.name];
        const folderPath = (folderNames.length ? folderNames : [kb.name]).join(' / ');
        const label = (searchJob.result && searchJob.result.label) || searchJob.params.keyword || '';
        const job = store.create('ima-import', { searchJobId: searchJob.id, docIds: selected.map((x) => x.docId), knowledgeBaseId: kb.id, knowledgeBaseName: kb.name, folderId: folderId, folderPath: folderPath, keyword: label, mode: searchJob.params.mode || 'keyword' }, selected);
        worker.kick();
        sendJson(res, 202, { jobId: job.id });
        return;
      }

      if (seg[1] === 'jobs' && seg[2] && seg.length <= 4) {
        const id = seg[2];
        const action = seg[3] || '';
        if (!action && method === 'GET') {
          const job = store.get(id);
          if (!job) throw new AppError('JOB_NOT_FOUND', '任务不存在', 404);
          const payload = { job: publicJob(job) };
          if (job.type === 'search') {
            try { payload.items = store.loadItems(job.id); } catch { payload.items = []; }
          }
          sendJson(res, 200, payload);
          return;
        }
        if (action === 'cancel' && method === 'POST') {
          await readBody(req);
          const job = store.get(id);
          if (!job) throw new AppError('JOB_NOT_FOUND', '任务不存在', 404);
          if (job.status === 'queued') {
            job.status = 'canceled';
            job.cancelRequested = false;
            job.finishedAt = Date.now();
            job.progress = { ...(job.progress || {}), message: '已取消' };
            store.saveJob(job);
          } else if (job.status === 'running') {
            job.cancelRequested = true;
            store.saveJob(job);
          }
          sendJson(res, 200, { job: publicJob(job) });
          return;
        }
        if (action === 'retry' && method === 'POST') {
          await readBody(req);
          const job = store.get(id);
          if (!job) throw new AppError('JOB_NOT_FOUND', '任务不存在', 404);
          const canRetry = job.status === 'failed' || job.status === 'canceled' || (job.status === 'done' && job.result && Number(job.result.failed) > 0);
          if (!canRetry) throw new AppError('NOT_RETRYABLE', '当前任务不需要重试', 409);
          job.status = 'queued';
          job.error = null;
          job.cancelRequested = false;
          job.finishedAt = 0;
          job.result = null;
          job.progress = { ...(job.progress || {}), phase: 'queued', message: '等待重试' };
          store.saveJob(job);
          worker.kick();
          sendJson(res, 200, { job: publicJob(job) });
          return;
        }
        if (action === 'open-folder' && method === 'POST') {
          await readBody(req);
          const job = store.get(id);
          if (!job) throw new AppError('JOB_NOT_FOUND', '任务不存在', 404);
          const outDir = job.type === 'download' ? ((job.result && job.result.outDir) || (job.work && job.work.outDir) || '') : '';
          if (!outDir) throw new AppError('NO_OUTPUT_DIR', '该任务没有可打开的输出目录', 400);
          let okDir = false;
          try { okDir = existsSync(outDir) && statSync(outDir).isDirectory(); } catch { okDir = false; }
          if (!okDir) throw new AppError('NO_OUTPUT_DIR', '输出目录已不存在', 404);
          try {
            const child = spawn('explorer.exe', [outDir], { detached: true, stdio: 'ignore' });
            child.on('error', () => {});
            child.unref();
          } catch { throw new AppError('OPEN_FOLDER_FAILED', '无法打开文件夹', 500); }
          sendJson(res, 200, { ok: true });
          return;
        }
      }

      if (seg[1] === 'settings' && seg[2] === 'pick-folder' && seg.length === 3 && method === 'POST') {
        const body = await readBody(req);
        const initial = typeof body.initial === 'string' ? body.initial.trim().slice(0, 400) : '';
        const r = await pickFolder({ title: '选择下载保存目录', initial });
        sendJson(res, 200, { path: r.path || '' });
        return;
      }

      if (seg[1] === 'settings' && seg.length === 2) {
        if (method === 'GET') { sendJson(res, 200, { settings: publicSettings(settings.get()) }); return; }
        if (method === 'PATCH' || method === 'POST') {
          const body = await readBody(req);
          const patch = {};
          if (Object.prototype.hasOwnProperty.call(body, 'exportRoot')) patch.exportRoot = body.exportRoot;
          if (Object.prototype.hasOwnProperty.call(body, 'lastFormat')) patch.lastFormat = body.lastFormat;
          if (Object.prototype.hasOwnProperty.call(body, 'imaClientId')) patch.imaClientId = body.imaClientId;
          if (Object.prototype.hasOwnProperty.call(body, 'imaApiKey')) patch.imaApiKey = body.imaApiKey;
          if (!Object.keys(patch).length) throw new AppError('INVALID_INPUT', '没有可保存的修改', 400);
          const updated = settings.update(patch);
          if (patch.imaClientId !== undefined || patch.imaApiKey !== undefined) ima.clearCache();
          sendJson(res, 200, { settings: publicSettings(updated) });
          return;
        }
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在' } });
    } catch (err) {
      if (err instanceof AppError) {
        sendJson(res, err.status || 400, { error: { code: err.code, message: err.message } });
        return;
      }
      try { logger?.error('wechat-mp-fetcher.request.error', { method }); } catch { /* ignore */ }
      sendJson(res, 500, { error: { code: 'INTERNAL', message: '服务内部错误，请稍后重试' } });
    }
  }

  const server = createServer((req, res) => { void handle(req, res); });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  worker.start();
  try { logger?.info('wechat-mp-fetcher.started', {}); } catch { /* ignore */ }

  let disposed = false;
  const onAbort = () => { void dispose(); };
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try { context.signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
    try { worker.stop(); } catch { /* ignore */ }
    try { ab.dispose(); } catch { /* ignore */ }
    const closed = new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    });
    await Promise.race([closed, sleep(1200)]);
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();
  return { dispose };
}
