const $ = (id) => document.getElementById(id);

const FORMATS = ['md', 'txt', 'html', 'json'];
const REASONS = {
  NETWORK: '网络错误，获取失败',
  BLOCKED: '页面被拦截，无法获取正文',
  PARSE_FAILED: '正文解析失败',
  ARTICLE_UNAVAILABLE: '文章不可访问或已删除',
  URL_INVALID: '链接无效',
  FETCH_FAILED: '获取失败',
  CANCELED: '已取消',
};

const THEME_KEY = 'mpf.theme';

function storedTheme() {
  try { return localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'; }
  catch { return 'light'; }
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = t;
  const btn = $('themeToggle');
  if (btn) {
    const label = t === 'dark' ? '日间' : '夜间';
    const title = t === 'dark' ? '切换为日间模式（白色背景）' : '切换为夜间模式（深色背景）';
    $('themeIcon').textContent = t === 'dark' ? '☀️' : '🌙';
    $('themeLabel').textContent = label;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.setAttribute('aria-pressed', String(t === 'dark'));
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'dark' ? '#171717' : '#ffffff');
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch { /* ignore */ }
}

const state = {
  settings: {
    exportRoot: '', lastFormat: 'md', lastKnowledgeBaseId: '',
    ima: { configured: false, source: 'none', clientIdMasked: '', stored: false },
  },
  login: { state: 'unknown', checkedAt: 0 },
  loginChecking: false,
  loginError: '',
  format: 'md',
  searchJobId: '',
  searchKeyword: '',
  mode: 'keyword',
  searchMode: 'keyword',
  searchTruncated: false,
  searchHasMore: false,
  items: [],
  selected: new Set(),
  rows: new Map(),
  activeJob: null,
  pollTimer: null,
  pollJobId: '',
  dialogTimer: null,
  ima: { kbId: '', folderId: '', path: [], folders: [], loading: false, reqToken: 0 },
};

async function api(path, options = {}) {
  const opts = { method: options.method || 'GET', cache: 'no-store', headers: {} };
  if (options.body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(options.body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    const err = new Error('无法连接本地服务，请稍后重试');
    err.code = 'NETWORK';
    err.status = 0;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const info = (data && data.error) || {};
    const err = new Error(info.message || ('请求失败（' + res.status + '）'));
    err.code = info.code || ('HTTP_' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showError(el, message) { el.textContent = message; el.hidden = false; }
function hideError(el) { el.hidden = true; el.textContent = ''; }
function showActionError(message) { showError($('actionError'), message); }
function hideActionError() { hideError($('actionError')); }
function showImaError(message) { showError($('imaError'), message); }
function hideImaError() { hideError($('imaError')); }

function isTerminal(status) { return status === 'done' || status === 'failed' || status === 'canceled'; }
function isBusy() { const j = state.activeJob; return !!(j && (j.status === 'queued' || j.status === 'running')); }

function reasonText(reason) {
  if (!reason) return '未知原因';
  const s = String(reason);
  if (REASONS[s]) return REASONS[s];
  if (s.indexOf('HTTP_') === 0) return '请求失败（HTTP ' + s.slice(5) + '）';
  return s;
}

/* ---------- 登录状态 ---------- */

function renderLoginBadge() {
  const badge = $('loginBadge');
  badge.classList.remove('is-in', 'is-out', 'is-unknown', 'is-error');
  const s = state.login.state;
  if (state.loginChecking) {
    badge.classList.add('is-unknown');
    badge.textContent = '检查登录中…';
    badge.title = '';
  } else if (s === 'logged_in') {
    badge.classList.add('is-in');
    badge.textContent = '微信读书已登录';
    badge.title = '点击重新检查登录状态';
  } else if (s === 'logged_out') {
    badge.classList.add('is-out');
    badge.textContent = '未登录 · 点击登录';
    badge.title = '点击扫码登录微信读书';
  } else if (s === 'error') {
    badge.classList.add('is-error');
    badge.textContent = '浏览器不可用';
    badge.title = state.loginError || '无法连接浏览器';
  } else {
    badge.classList.add('is-unknown');
    badge.textContent = '检查登录中…';
    badge.title = '';
  }
  if (typeof renderSettingsStatus === 'function') renderSettingsStatus();
}

let loginCheckPromise = null;

function checkSession(silent) {
  // 同一时间只发一个检查请求；重复点击或首屏检查未结束时共用同一个结果。
  if (loginCheckPromise) return loginCheckPromise;
  state.loginChecking = true;
  renderLoginBadge();
  loginCheckPromise = (async () => {
    try {
      const r = await api('/api/session/check', { method: 'POST', body: {} });
      state.login = { state: r.state, checkedAt: Date.now() };
      state.loginError = '';
      return r.state;
    } catch (e) {
      if (e.code === 'BROWSER_BUSY') {
        if (!silent) showActionError(e.message || '当前有任务正在使用浏览器，请稍后再试');
        if (state.login.state === 'unknown') {
          setTimeout(() => {
            if (state.login.state === 'unknown' && !state.loginChecking) checkSession(true);
          }, 2000);
        }
        return 'busy';
      }
      state.login = { state: 'error', checkedAt: Date.now() };
      state.loginError = e.message || '浏览器不可用';
      return 'error';
    } finally {
      state.loginChecking = false;
      loginCheckPromise = null;
      renderLoginBadge();
    }
  })();
  return loginCheckPromise;
}

function startLoginPolling() {
  stopLoginPolling();
  let inFlight = false;
  state.dialogTimer = setInterval(async () => {
    const dlg = $('loginDialog');
    if (!dlg || !dlg.open || inFlight) return;
    inFlight = true;
    try {
      const r = await api('/api/session/check', { method: 'POST', body: {} });
      if (r && r.state === 'logged_in') {
        state.login = { state: 'logged_in', checkedAt: Date.now() };
        state.loginError = '';
        renderLoginBadge();
        $('loginHint').textContent = '登录成功';
        if ($('settingsDialog').open) setWereadMsg('扫码登录成功，登录态已保存在本机', 'is-ok', 5000);
        closeLoginDialog();
      }
    } catch (e) { /* 继续等待，二维码错误在 refreshQr 中提示 */ } finally {
      inFlight = false;
    }
  }, 2000);
}

function stopLoginPolling() {
  if (state.dialogTimer) { clearInterval(state.dialogTimer); state.dialogTimer = null; }
}

function closeLoginDialog() {
  const dlg = $('loginDialog');
  if (dlg.open) dlg.close();
}

function onLoginDialogClosed() {
  stopLoginPolling();
  const img = $('qrImg');
  img.hidden = true;
  img.removeAttribute('src');
  const loading = $('qrLoading');
  loading.hidden = false;
  loading.textContent = '正在获取二维码…';
  hideError($('loginError'));
}

async function refreshQr() {
  hideError($('loginError'));
  const loading = $('qrLoading');
  loading.hidden = false;
  loading.textContent = '正在获取二维码…';
  const img = $('qrImg');
  img.hidden = true;
  $('qrRefreshBtn').disabled = true;
  try {
    const r = await api('/api/login/qr', { method: 'POST', body: {} });
    if (!r || typeof r.dataUrl !== 'string' || r.dataUrl.indexOf('data:image/png;base64,') !== 0) {
      throw Object.assign(new Error('未能获取登录二维码，请刷新重试'), { code: 'LOGIN_QR_FAILED' });
    }
    img.src = r.dataUrl;
    img.hidden = false;
    loading.hidden = true;
    $('loginHint').textContent = '请用微信扫一扫，并在手机上确认登录';
  } catch (e) {
    if (e.code === 'ALREADY_LOGGED_IN') {
      state.login = { state: 'logged_in', checkedAt: Date.now() };
      state.loginError = '';
      renderLoginBadge();
      if ($('settingsDialog').open) setWereadMsg('当前已是登录状态', 'is-ok', 4000);
      closeLoginDialog();
    } else {
      loading.textContent = '暂未获取到二维码';
      showError($('loginError'), e.message || '获取二维码失败，请稍后重试');
    }
  } finally {
    $('qrRefreshBtn').disabled = false;
  }
}

async function openLoginDialog() {
  const dlg = $('loginDialog');
  if (dlg.open) return;
  hideError($('loginError'));
  const img = $('qrImg');
  img.hidden = true;
  img.removeAttribute('src');
  const loading = $('qrLoading');
  loading.hidden = false;
  loading.textContent = '正在获取二维码…';
  $('loginHint').textContent = '请用微信扫一扫，并在手机上确认登录';
  dlg.showModal();
  startLoginPolling();
  await refreshQr();
}

async function onLoginBadgeClick() {
  if ($('loginDialog').open) return;
  if (state.login.state === 'logged_out') { await openLoginDialog(); return; }
  const s = await checkSession(false);
  if (s === 'logged_out') await openLoginDialog();
}

/* ---------- 搜索模式 ---------- */

const MODES = {
  keyword: {
    label: '关键词',
    placeholder: '输入关键词，如：人工智能',
    hint: '按关键词搜索公开文章',
    empty: '请输入关键词',
  },
  account: {
    label: '来源',
    placeholder: '输入来源名称，或任意一篇内容链接',
    hint: '按来源查看已收录内容：输入来源名称，或粘贴任意一篇内容链接',
    empty: '请输入来源名称或内容链接',
  },
};

function setMode(mode, opts = {}) {
  const m = MODES[mode] ? mode : 'keyword';
  state.mode = m;
  $('modeKeyword').classList.toggle('is-active', m === 'keyword');
  $('modeAccount').classList.toggle('is-active', m === 'account');
  $('modeKeyword').setAttribute('aria-selected', String(m === 'keyword'));
  $('modeAccount').setAttribute('aria-selected', String(m === 'account'));
  $('keywordInput').placeholder = MODES[m].placeholder;
  $('searchHint').textContent = MODES[m].hint;
  if (opts.clearError !== false) hideError($('searchError'));
  if (opts.focus) $('keywordInput').focus();
}

/* ---------- 结果列表与选择 ---------- */

function persistSelection() {
  try {
    if (state.searchJobId) sessionStorage.setItem('mpf.sel.' + state.searchJobId, JSON.stringify(Array.from(state.selected)));
  } catch { /* ignore */ }
}

function updateSelectionUI() {
  const n = state.selected.size;
  const total = state.items.length;
  $('selectedCount').textContent = '已选 ' + n + ' 篇';
  $('downloadBtn').textContent = n ? '下载所选 (' + n + ')' : '下载所选';
  const busy = isBusy();
  $('downloadBtn').disabled = busy || n === 0;
  $('imaBtn').disabled = busy || n === 0;
  $('moreBtn').disabled = busy || !state.searchHasMore;
  const sa = $('selectAll');
  sa.disabled = total === 0;
  sa.checked = total > 0 && n === total;
  sa.indeterminate = n > 0 && n < total;
}

function updateBusyUI() {
  $('searchBtn').disabled = isBusy();
  updateSelectionUI();
}

function renderResultSection() {
  $('resultSection').hidden = false;
  let note = '';
  if (state.searchMode === 'account') {
    if (state.searchHasMore) note = '（已加载 ' + state.items.length + ' 篇，还有更早文章）';
    else if (state.searchTruncated) note = '（共 ' + state.items.length + ' 篇，已到最早文章）';
  }
  $('resultSummary').textContent = '共 ' + state.items.length + ' 篇 · ' + (state.searchMode === 'account' ? '来源「' : '关键词「') + state.searchKeyword + '」' + note;
  const tbody = $('resultBody');
  tbody.replaceChildren();
  state.rows = new Map();
  if (!state.items.length) {
    $('resultEmpty').hidden = false;
    $('tableWrap').hidden = true;
  } else {
    $('resultEmpty').hidden = true;
    $('tableWrap').hidden = false;
    const frag = document.createDocumentFragment();
    for (const it of state.items) {
      const tr = document.createElement('tr');
      const tdCheck = document.createElement('td');
      tdCheck.className = 'col-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.setAttribute('aria-label', '选择：' + (it.title || '无标题文章'));
      cb.checked = state.selected.has(it.docId);
      cb.addEventListener('change', () => {
        if (cb.checked) state.selected.add(it.docId); else state.selected.delete(it.docId);
        persistSelection();
        updateSelectionUI();
      });
      tdCheck.appendChild(cb);
      const tdTitle = document.createElement('td');
      if (it.url) {
        const a = document.createElement('a');
        a.href = it.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = it.title || '(无标题)';
        a.title = it.title || '';
        tdTitle.appendChild(a);
      } else {
        const span = document.createElement('span');
        span.className = 'title-plain';
        span.textContent = it.title || '(无标题)';
        span.title = (it.title || '') + '（未取到原文链接）';
        tdTitle.appendChild(span);
      }
      const tdSrc = document.createElement('td');
      tdSrc.className = 'src';
      tdSrc.textContent = it.source || '';
      tdSrc.title = it.source || '';
      const tdDate = document.createElement('td');
      tdDate.className = 'date';
      tdDate.textContent = it.date || '';
      tr.appendChild(tdCheck);
      tr.appendChild(tdTitle);
      tr.appendChild(tdSrc);
      tr.appendChild(tdDate);
      frag.appendChild(tr);
      state.rows.set(it.docId, { cb: cb });
    }
    tbody.appendChild(frag);
  }
  $('moreBtn').hidden = !(state.searchMode === 'account' && state.searchHasMore);
  updateSelectionUI();
}

function onSelectAllChange() {
  const checked = $('selectAll').checked;
  if (checked) { for (const it of state.items) state.selected.add(it.docId); }
  else { state.selected.clear(); }
  for (const it of state.items) {
    const row = state.rows.get(it.docId);
    if (row && row.cb) row.cb.checked = state.selected.has(it.docId);
  }
  persistSelection();
  updateSelectionUI();
}

function applySearchResult(job, items) {
  const list = Array.isArray(items) ? items : [];
  state.searchJobId = job.id;
  state.searchMode = (job.params && job.params.mode) === 'account' ? 'account' : 'keyword';
  state.searchTruncated = state.searchMode === 'account' && !!(job.result && job.result.truncated);
  state.searchHasMore = state.searchMode === 'account' && !!(job.result && job.result.hasMore);
  state.searchKeyword = (job.result && job.result.label) || (job.params && job.params.keyword) || (job.result && job.result.keyword) || '';
  if (job.params && typeof job.params.keyword === 'string') $('keywordInput').value = job.params.keyword;
  setMode(state.searchMode, { clearError: false });
  state.items = list.map((it, i) => ({
    i: it.i || (i + 1),
    docId: it.docId,
    title: it.title || '',
    source: it.source || '',
    date: it.date || '',
    url: it.url || '',
    desc: it.desc || '',
  }));
  state.selected = new Set();
  try {
    const raw = sessionStorage.getItem('mpf.sel.' + job.id);
    if (raw) {
      const arr = JSON.parse(raw);
      const allowed = new Set(state.items.map((x) => x.docId));
      if (Array.isArray(arr)) { for (const id of arr) { if (allowed.has(id)) state.selected.add(id); } }
    }
  } catch { /* ignore */ }
  $('expiredNotice').hidden = true;
  renderResultSection();
}

/* ---------- 任务展示与轮询 ---------- */

function stopPolling() {
  if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
  state.pollJobId = '';
}

function jobTypeLabel(job) {
  if (job.type === 'search') return '查询';
  if (job.type === 'account-more') return '加载更多';
  if (job.type === 'download') return '下载';
  if (job.type === 'ima-import') return '导入 IMA';
  return '任务';
}

function renderJob(job) {
  const sec = $('jobSection');
  if (!job) { sec.hidden = true; return; }
  sec.hidden = false;
  const type = job.type;
  const status = job.status;
  const p = job.progress || {};
  let title = '';
  let line = '';
  if (status === 'queued') {
    title = jobTypeLabel(job) + '排队中…';
    line = p.message || '等待前面的任务完成';
  } else if (status === 'running') {
    if (type === 'search') {
      const account = job.params && job.params.mode === 'account';
      title = account ? '正在整理相关文章…' : '正在搜索文章…';
      line = p.message || (account ? '正在识别来源…' : '正在搜索…');
    } else if (type === 'account-more') {
      title = '正在加载更早的文章…';
      line = p.message || '正在加载更早的文章…';
    }
    else if (type === 'download') { title = '正在下载文章'; line = p.message || ('已处理 ' + (p.done || 0) + '/' + (p.total || 0)); }
    else { title = '正在导入 IMA 知识库'; line = p.message || ('已处理 ' + (p.done || 0) + '/' + (p.total || 0)); }
  } else if (status === 'done') {
    title = type === 'search' ? '查询完成' : (type === 'account-more' ? '加载完成' : (type === 'download' ? '下载完成' : '导入完成'));
    line = p.message || '完成';
  } else if (status === 'failed') {
    title = jobTypeLabel(job) + '失败';
    line = (job.error && job.error.message) || p.message || '处理失败';
  } else {
    title = jobTypeLabel(job) + '已取消';
    line = p.message || '已取消';
  }
  $('jobTitle').textContent = title;
  $('jobLine').textContent = line;

  const bar = $('jobProgress');
  const fill = $('jobProgressFill');
  const determinate = (type === 'download' || type === 'ima-import' || ((type === 'search' || type === 'account-more') && p.phase === 'links')) && Number(p.total) > 0;
  if (determinate) {
    bar.classList.remove('indeterminate');
    const pct = Math.max(0, Math.min(100, Math.round((Number(p.done) || 0) * 100 / Number(p.total))));
    fill.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));
    bar.setAttribute('aria-valuetext', (p.done || 0) + ' / ' + (p.total || 0));
  } else if (status === 'running' || status === 'queued') {
    bar.classList.add('indeterminate');
    fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
    bar.setAttribute('aria-valuetext', '进行中');
  } else {
    bar.classList.remove('indeterminate');
    fill.style.width = status === 'done' ? '100%' : '0%';
    bar.removeAttribute('aria-valuenow');
    bar.setAttribute('aria-valuetext', status === 'done' ? '完成' : (status === 'failed' ? '失败' : '已取消'));
  }

  $('jobCancelBtn').hidden = !(status === 'queued' || status === 'running');

  const resBox = $('jobResult');
  const resText = $('jobResultText');
  let resultText = '';
  let showOpen = false;
  let showRetry = false;
  let showRetryFailed = false;
  const failures = [];
  if (status === 'done') {
    if (type === 'download' && job.result) {
      const r = job.result;
      resultText = '已下载 ' + r.ok + ' 篇到 ' + r.outDir + (r.failed ? '，失败 ' + r.failed + ' 篇' : '');
      showOpen = !!r.outDir;
      showRetryFailed = Number(r.failed) > 0;
      if (Array.isArray(r.failures)) { for (const f of r.failures) failures.push({ text: (f.title || '') + ' — ' + reasonText(f.reason) }); }
    } else if (type === 'ima-import' && job.result) {
      const r = job.result;
      const where = r.folderPath || r.knowledgeBaseName || '';
      resultText = '成功导入 ' + r.ok + ' 篇' + (where ? '到「' + where + '」' : '') + (r.failed ? '，失败 ' + r.failed + ' 篇' : '');
      showRetryFailed = Number(r.failed) > 0;
      if (Array.isArray(r.items)) {
        for (const f of r.items) { if (!f.ok) failures.push({ text: (f.title || f.url || '') + ' — ' + (f.msg || 'IMA 导入失败') }); }
      }
    }
  } else if (status === 'failed' || status === 'canceled') {
    showRetry = true;
    if (type === 'download' && job.outDir) showOpen = true;
  }
  resBox.hidden = !(resultText || showOpen || showRetry || showRetryFailed);
  resText.textContent = resultText;
  resText.hidden = !resultText;
  $('openFolderBtn').hidden = !showOpen;
  $('retryBtn').hidden = !showRetry;
  $('retryFailedBtn').hidden = !showRetryFailed;

  const fd = $('failureDetails');
  if (failures.length) {
    fd.hidden = false;
    $('failureSummary').textContent = '失败 ' + failures.length + ' 项（点击查看）';
    const ul = $('failureList');
    ul.replaceChildren();
    for (const f of failures.slice(0, 100)) {
      const li = document.createElement('li');
      li.textContent = f.text;
      ul.appendChild(li);
    }
    if (failures.length > 100) {
      const li = document.createElement('li');
      li.textContent = '……共 ' + failures.length + ' 项';
      ul.appendChild(li);
    }
    fd.open = false;
  } else {
    fd.hidden = true;
    $('failureSummary').textContent = '';
    $('failureList').replaceChildren();
  }
}

function onJobTerminal(job) {
  stopPolling();
  state.activeJob = job;
  if (job.type === 'search' && job.status === 'done') {
    applySearchResult(job, job.items || []);
    state.activeJob = null;
    $('jobSection').hidden = true;
    updateBusyUI();
    return;
  }
  if (job.type === 'account-more') {
    if (job.status === 'done') {
      const sid = (job.params && job.params.searchJobId) || state.searchJobId;
      state.activeJob = null;
      $('jobSection').hidden = true;
      updateBusyUI();
      reloadSearchResult(sid);
      return;
    }
    renderJob(job);
    updateBusyUI();
    return;
  }
  renderJob(job);
  updateBusyUI();
  if (job.error && job.error.code === 'NEED_LOGIN') openLoginDialog();
}

function startPolling(jobId) {
  stopPolling();
  state.pollJobId = jobId;
  const tick = async () => {
    state.pollTimer = null;
    if (state.pollJobId !== jobId) return;
    let r;
    try {
      r = await api('/api/jobs/' + encodeURIComponent(jobId));
    } catch (e) {
      if (state.pollJobId !== jobId) return;
      if (e.status === 404) {
        stopPolling();
        if (state.activeJob && state.activeJob.id === jobId) { state.activeJob = null; $('jobSection').hidden = true; }
        showActionError('任务不存在或已过期');
        updateBusyUI();
        return;
      }
      state.pollTimer = setTimeout(tick, document.hidden ? 2500 : 1500);
      return;
    }
    if (state.pollJobId !== jobId) return;
    const job = r.job;
    if (job.type === 'search' && Array.isArray(r.items)) job.items = r.items;
    if (isTerminal(job.status)) {
      state.activeJob = job;
      onJobTerminal(job);
      return;
    }
    state.activeJob = job;
    renderJob(job);
    updateBusyUI();
    state.pollTimer = setTimeout(tick, document.hidden ? 2500 : 1000);
  };
  state.pollTimer = setTimeout(tick, 250);
}

async function reloadSearchResult(jobId) {
  if (!jobId) return;
  try {
    const r = await api('/api/jobs/' + encodeURIComponent(jobId));
    if (r.job && r.job.type === 'search') applySearchResult(r.job, r.items || []);
  } catch (e) {
    showActionError(e.message || '刷新结果失败，请重新查询');
  }
}

async function onMore() {
  hideActionError();
  if (!state.searchJobId || !state.searchHasMore || isBusy()) return;
  $('moreBtn').disabled = true;
  try {
    const r = await api('/api/search/more', { method: 'POST', body: { searchJobId: state.searchJobId } });
    adoptJob(r.jobId, 'account-more', '', 'account');
  } catch (e) {
    updateSelectionUI();
    showActionError(e.message || '加载更多失败，请稍后重试');
  }
}

function adoptJob(jobId, type, keyword, mode) {
  hideActionError();
  state.activeJob = {
    id: jobId, type: type, status: 'queued', params: { keyword: keyword || '', mode: mode || 'keyword' },
    progress: { phase: 'queued', done: 0, total: 0, message: '等待处理' }, result: null, error: null, outDir: '',
  };
  renderJob(state.activeJob);
  updateBusyUI();
  startPolling(jobId);
  try { $('jobSection').scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
}

/* ---------- 动作 ---------- */

async function onSearchSubmit(ev) {
  ev.preventDefault();
  hideError($('searchError'));
  hideActionError();
  const mode = state.mode;
  const kw = $('keywordInput').value.trim();
  if (!kw) { showError($('searchError'), MODES[mode].empty); $('keywordInput').focus(); return; }
  if (mode === 'keyword' && kw.length > 80) { showError($('searchError'), '关键词不能超过 80 个字符'); return; }
  if (mode === 'account' && kw.length > 600) { showError($('searchError'), '输入内容不能超过 600 个字符'); return; }
  if (/[\r\n]/.test(kw)) { showError($('searchError'), '输入内容不能包含换行'); return; }
  if (isBusy()) return;
  $('searchBtn').disabled = true;
  try {
    const r = await api('/api/search', { method: 'POST', body: { mode: mode, query: kw } });
    adoptJob(r.jobId, 'search', kw, mode);
  } catch (e) {
    updateBusyUI();
    showError($('searchError'), e.message || '查询失败，请稍后重试');
  }
}

async function onDownload() {
  hideActionError();
  if (!state.searchJobId || !state.selected.size || isBusy()) return;
  const format = $('formatSelect').value;
  state.format = FORMATS.includes(format) ? format : 'md';
  try {
    const r = await api('/api/download', { method: 'POST', body: { searchJobId: state.searchJobId, docIds: Array.from(state.selected), format: state.format } });
    adoptJob(r.jobId, 'download');
  } catch (e) {
    showActionError(e.message || '下载失败，请稍后重试');
  }
}

async function onCancel() {
  const job = state.activeJob;
  if (!job) return;
  hideActionError();
  try {
    const r = await api('/api/jobs/' + encodeURIComponent(job.id) + '/cancel', { method: 'POST', body: {} });
    if (r && r.job) {
      if (isTerminal(r.job.status)) { state.activeJob = r.job; onJobTerminal(r.job); }
      else { state.activeJob = r.job; renderJob(r.job); updateBusyUI(); }
    }
  } catch (e) {
    showActionError(e.message || '取消失败，请稍后重试');
  }
}

async function onRetry() {
  const job = state.activeJob;
  if (!job || isBusy()) return;
  hideActionError();
  try {
    const r = await api('/api/jobs/' + encodeURIComponent(job.id) + '/retry', { method: 'POST', body: {} });
    if (r && r.job) adoptJob(r.job.id, r.job.type, (r.job.params && r.job.params.keyword) || '', (r.job.params && r.job.params.mode) || 'keyword');
  } catch (e) {
    showActionError(e.message || '重试失败，请稍后重试');
  }
}

async function onOpenFolder() {
  const job = state.activeJob;
  if (!job) return;
  hideActionError();
  try {
    await api('/api/jobs/' + encodeURIComponent(job.id) + '/open-folder', { method: 'POST', body: {} });
  } catch (e) {
    showActionError(e.message || '无法打开文件夹');
  }
}

function onFormatChange() {
  const v = $('formatSelect').value;
  state.format = FORMATS.includes(v) ? v : 'md';
  state.settings.lastFormat = state.format;
  try { localStorage.setItem('mpf.lastFormat', state.format); } catch { /* ignore */ }
  api('/api/settings', { method: 'PATCH', body: { lastFormat: state.format } }).catch(() => {});
}

/* ---------- IMA ---------- */

function resetImaFolder(kbId, kbName) {
  const ima = state.ima;
  ima.reqToken += 1;
  ima.kbId = kbId || '';
  ima.folderId = '';
  ima.loading = false;
  ima.folders = [];
  ima.path = kbId ? [{ id: kbId, name: kbName || '知识库' }] : [];
  renderImaFolder();
}

function renderImaFolder() {
  const ima = state.ima;
  const pathEl = $('imaFolderPath');
  const listEl = $('imaFolderList');
  const hintEl = $('imaFolderHint');
  pathEl.replaceChildren();
  listEl.replaceChildren();
  if (!ima.kbId) {
    const span = document.createElement('span');
    span.className = 'folder-crumb current';
    span.textContent = '请先选择知识库';
    pathEl.appendChild(span);
    hintEl.textContent = '选择知识库后，可进入其内部文件夹作为导入位置。';
    return;
  }
  const crumbs = ima.path.length ? ima.path : [{ id: ima.kbId, name: '根目录' }];
  crumbs.forEach((c, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span');
      sep.className = 'folder-sep';
      sep.textContent = '/';
      sep.setAttribute('aria-hidden', 'true');
      pathEl.appendChild(sep);
    }
    const last = idx === crumbs.length - 1;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'folder-crumb' + (last ? ' current' : '');
    btn.textContent = c.name || '未命名';
    btn.disabled = last || ima.loading;
    if (!last) {
      btn.title = '回到「' + (c.name || '未命名') + '」';
      btn.addEventListener('click', () => { if (!state.ima.loading) loadImaFolders(ima.kbId, c.id === ima.kbId ? '' : c.id); });
    }
    pathEl.appendChild(btn);
  });
  if (ima.loading) {
    const div = document.createElement('div');
    div.className = 'folder-empty';
    div.textContent = '正在加载文件夹…';
    listEl.appendChild(div);
    hintEl.textContent = '正在读取该知识库的文件夹…';
    return;
  }
  if (!ima.folders.length) {
    const div = document.createElement('div');
    div.className = 'folder-empty';
    div.textContent = '此位置下没有子文件夹';
    listEl.appendChild(div);
  } else {
    for (const f of ima.folders) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'folder-item';
      btn.title = '进入「' + f.name + '」';
      const icon = document.createElement('span');
      icon.className = 'folder-icon';
      icon.textContent = '📁';
      icon.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'folder-name';
      name.textContent = f.name;
      const arrow = document.createElement('span');
      arrow.className = 'folder-arrow';
      arrow.textContent = '›';
      arrow.setAttribute('aria-hidden', 'true');
      btn.append(icon, name, arrow);
      btn.addEventListener('click', () => { if (!state.ima.loading) loadImaFolders(ima.kbId, f.id); });
      listEl.appendChild(btn);
    }
  }
  const current = crumbs.map((c) => c.name || '未命名').join(' / ');
  hintEl.textContent = '将导入到「' + current + '」' + (ima.folders.length ? '；点击文件夹可进入下一级' : '');
}

async function loadImaFolders(kbId, folderId) {
  const ima = state.ima;
  ima.kbId = kbId || '';
  ima.folderId = folderId && folderId !== kbId ? folderId : '';
  ima.loading = !!ima.kbId;
  ima.path = ima.kbId ? [{ id: ima.kbId, name: ($('imaKbSelect').selectedOptions[0] && $('imaKbSelect').selectedOptions[0].textContent) || '知识库' }] : [];
  ima.folders = [];
  ima.reqToken += 1;
  const token = ima.reqToken;
  $('imaConfirmBtn').disabled = true;
  $('imaOpenSettingsBtn').hidden = true;
  hideImaError();
  renderImaFolder();
  if (!ima.kbId) return;
  const kbName = ima.path[0].name;
  try {
    const r = await api('/api/ima/folders?kbId=' + encodeURIComponent(ima.kbId) + '&folderId=' + encodeURIComponent(ima.folderId));
    if (token !== ima.reqToken) return;
    const path = Array.isArray(r.path) ? r.path.map((p) => ({ id: String(p.id || ''), name: String(p.name || '') })).filter((p) => p.id) : [];
    ima.path = path.length ? path : [{ id: ima.kbId, name: kbName }];
    ima.folders = Array.isArray(r.folders) ? r.folders.map((f) => ({ id: String(f.id || ''), name: String(f.name || '') })).filter((f) => f.id) : [];
    const last = ima.path[ima.path.length - 1];
    ima.folderId = last && last.id !== ima.kbId ? last.id : '';
    ima.loading = false;
    renderImaFolder();
    $('imaConfirmBtn').disabled = !ima.kbId;
  } catch (e) {
    if (token !== ima.reqToken) return;
    ima.loading = false;
    if (ima.folderId) {
      // 目标文件夹打不开时退回知识库根目录，避免卡在无法导入的状态
      const failedMsg = e.message || '文件夹加载失败';
      const backKb = ima.kbId;
      await loadImaFolders(backKb, '');
      if (state.ima.kbId === backKb && state.ima.reqToken === token + 1) showImaError('无法进入所选文件夹（' + failedMsg + '），已回到知识库根目录');
      return;
    }
    ima.path = [{ id: ima.kbId, name: kbName }];
    ima.folders = [];
    renderImaFolder();
    $('imaConfirmBtn').disabled = !ima.kbId;
    showImaError('文件夹列表加载失败：' + (e.message || '请稍后重试') + '。仍可导入到知识库根目录');
  }
}

async function loadImaKbs(refresh) {
  const sel = $('imaKbSelect');
  sel.disabled = true;
  sel.replaceChildren();
  sel.appendChild(new Option('正在加载知识库…', ''));
  $('imaConfirmBtn').disabled = true;
  $('imaReloadBtn').disabled = true;
  hideImaError();
  try {
    const r = await api('/api/ima/knowledge-bases' + (refresh ? '?refresh=1' : ''));
    const items = Array.isArray(r.items) ? r.items : [];
    sel.replaceChildren();
    if (!items.length) {
      sel.appendChild(new Option('未获取到可添加的知识库', ''));
      resetImaFolder('', '');
      showImaError('未获取到可添加的知识库，请确认 IMA 凭证与知识库权限后刷新重试');
      return;
    }
    sel.appendChild(new Option('请选择知识库', ''));
    for (const kb of items) sel.appendChild(new Option(kb.name, kb.id));
    const prefer = state.settings.lastKnowledgeBaseId;
    if (prefer && items.some((k) => k.id === prefer)) sel.value = prefer;
    sel.disabled = false;
    if (sel.value) {
      await loadImaFolders(sel.value, '');
    } else {
      resetImaFolder('', '');
      $('imaConfirmBtn').disabled = true;
    }
  } catch (e) {
    sel.replaceChildren();
    sel.appendChild(new Option('加载失败', ''));
    resetImaFolder('', '');
    $('imaConfirmBtn').disabled = true;
    $('imaOpenSettingsBtn').hidden = e.code !== 'IMA_CREDENTIALS_MISSING';
    showImaError(e.message || '加载知识库失败，请稍后重试');
  } finally {
    $('imaReloadBtn').disabled = false;
  }
}

async function openImaDialog() {
  hideActionError();
  hideImaError();
  $('imaOpenSettingsBtn').hidden = true;
  if (!state.searchJobId || !state.selected.size || isBusy()) return;
  $('imaDesc').textContent = '已选 ' + state.selected.size + ' 篇文章，将按原文链接导入到所选知识库及文件夹。';
  resetImaFolder('', '');
  const dlg = $('imaDialog');
  if (!dlg.open) dlg.showModal();
  await loadImaKbs(false);
}

async function onImaConfirm() {
  const kbId = $('imaKbSelect').value;
  if (!kbId || isBusy() || state.ima.loading) return;
  hideImaError();
  $('imaConfirmBtn').disabled = true;
  try {
    const folderId = state.ima.folderId || kbId;
    const r = await api('/api/ima/import', { method: 'POST', body: { searchJobId: state.searchJobId, docIds: Array.from(state.selected), knowledgeBaseId: kbId, folderId: folderId } });
    state.settings.lastKnowledgeBaseId = kbId;
    $('imaDialog').close();
    adoptJob(r.jobId, 'ima-import');
  } catch (e) {
    $('imaOpenSettingsBtn').hidden = e.code !== 'IMA_CREDENTIALS_MISSING';
    showImaError(e.message || '导入失败，请稍后重试');
    $('imaConfirmBtn').disabled = !$('imaKbSelect').value || state.ima.loading;
  }
}

/* ---------- 设置 ---------- */

let wereadMsgTimer = null;

function setWereadMsg(text, cls, autoClearMs) {
  const el = $('settingsWereadMsg');
  if (!el) return;
  if (wereadMsgTimer) { clearTimeout(wereadMsgTimer); wereadMsgTimer = null; }
  el.textContent = text || '';
  el.className = 'test-result' + (cls ? ' ' + cls : '');
  if (text && autoClearMs) {
    wereadMsgTimer = setTimeout(() => {
      el.textContent = '';
      el.className = 'test-result';
      wereadMsgTimer = null;
    }, autoClearMs);
  }
}

function imaSourceLabel(source) {
  if (source === 'settings') return '保存在设置中';
  if (source === 'env') return '来自环境变量';
  if (source === 'file') return '来自 ~/.config/ima 配置文件';
  if (source === 'mixed') return '来自环境变量与配置文件';
  return '';
}

function renderSettingsStatus() {
  // 微信读书登录状态
  const wrPill = $('settingsWereadStatus');
  const wrBtn = $('settingsWereadBtn');
  const wrErr = $('settingsWereadError');
  const wrState = state.login.state;
  wrPill.classList.remove('is-ok', 'is-off', 'is-error', 'is-unknown');
  if (state.loginChecking) {
    wrPill.classList.add('is-unknown');
    wrPill.textContent = '检查中…';
    wrBtn.textContent = '正在检查登录状态…';
    wrBtn.disabled = true;
    hideError(wrErr);
  } else if (wrState === 'logged_in') {
    wrBtn.disabled = false;
    wrPill.classList.add('is-ok');
    wrPill.textContent = '已登录';
    wrBtn.textContent = '检查登录状态';
    hideError(wrErr);
  } else if (wrState === 'logged_out') {
    wrBtn.disabled = false;
    wrPill.classList.add('is-off');
    wrPill.textContent = '未登录';
    wrBtn.textContent = '扫码登录微信读书';
    hideError(wrErr);
  } else if (wrState === 'error') {
    wrBtn.disabled = false;
    wrPill.classList.add('is-error');
    wrPill.textContent = '浏览器不可用';
    wrBtn.textContent = '重试检查';
    if (state.loginError) showError(wrErr, state.loginError);
    else hideError(wrErr);
  } else {
    wrBtn.disabled = false;
    wrPill.classList.add('is-unknown');
    wrPill.textContent = '未检查';
    wrBtn.textContent = '检查登录状态';
    hideError(wrErr);
  }

  // IMA 凭证状态
  const ima = state.settings.ima || { configured: false, source: 'none', clientIdMasked: '', stored: false };
  const imaPill = $('settingsImaStatus');
  imaPill.classList.remove('is-ok', 'is-off');
  if (ima.configured) {
    imaPill.classList.add('is-ok');
    imaPill.textContent = '已配置';
  } else {
    imaPill.classList.add('is-off');
    imaPill.textContent = '未配置';
  }
  const hint = $('imaCredHint');
  const idInput = $('imaClientIdInput');
  const keyInput = $('imaApiKeyInput');
  if (ima.configured) {
    const src = imaSourceLabel(ima.source);
    hint.textContent = '当前凭证' + (src ? '：' + src : '已配置')
      + (ima.clientIdMasked ? '（Client ID ' + ima.clientIdMasked + '）' : '')
      + '。留空保存保持不变，填写则覆盖；已保存的凭证不会回显。';
    idInput.placeholder = '已配置，留空保持不变';
    keyInput.placeholder = '已配置，留空保持不变';
  } else {
    hint.textContent = '填写后点「保存」即可使用「导入 IMA」；已保存的凭证不会回显。';
    idInput.placeholder = '填写 IMA Client ID';
    keyInput.placeholder = '填写 IMA API Key';
  }
  $('imaClearBtn').hidden = !ima.stored;
}

function openSettingsDialog() {
  $('rootInput').value = state.settings.exportRoot || '';
  $('imaClientIdInput').value = '';
  $('imaApiKeyInput').value = '';
  $('imaTestResult').textContent = '';
  $('imaTestResult').className = 'test-result';
  hideError($('settingsError'));
  hideError($('settingsWereadError'));
  setWereadMsg('');
  renderSettingsStatus();
  const dlg = $('settingsDialog');
  if (!dlg.open) dlg.showModal();
  // 状态过旧且可能已登录时自动复查，避免看到过期的「已登录」；
  // 已确认未登录时直接让用户点扫码登录，不额外等待一次浏览器检查。
  const stale = Date.now() - (state.login.checkedAt || 0) > 60000;
  if (!state.loginChecking && stale && state.login.state !== 'logged_out') {
    checkSession(true);
  }
  api('/api/settings').then((r) => {
    if (r && r.settings && r.settings.ima) {
      state.settings.ima = r.settings.ima;
      renderSettingsStatus();
    }
  }).catch(() => {});
}

async function onPickFolder() {
  hideError($('settingsError'));
  const btn = $('rootPickBtn');
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = '选择中…';
  try {
    const r = await api('/api/settings/pick-folder', { method: 'POST', body: { initial: ($('rootInput').value || '').trim() } });
    if (r && r.path) $('rootInput').value = r.path;
  } catch (e) {
    showError($('settingsError'), e.message || '无法打开文件夹选择窗口');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function onSettingsSave() {
  hideError($('settingsError'));
  const exportRoot = $('rootInput').value.trim();
  const clientId = $('imaClientIdInput').value.trim();
  const apiKey = $('imaApiKeyInput').value.trim();
  const patch = { exportRoot: exportRoot };
  if (clientId || apiKey) {
    if (!clientId || !apiKey) {
      showError($('settingsError'), '请同时填写 IMA Client ID 和 API Key（两项都留空则保持不变）');
      return;
    }
    patch.imaClientId = clientId;
    patch.imaApiKey = apiKey;
  }
  $('settingsSaveBtn').disabled = true;
  try {
    const r = await api('/api/settings', { method: 'PATCH', body: patch });
    state.settings.exportRoot = (r.settings && r.settings.exportRoot) || exportRoot;
    if (r.settings && r.settings.lastFormat) state.settings.lastFormat = r.settings.lastFormat;
    if (r.settings && r.settings.ima) state.settings.ima = r.settings.ima;
    $('rootLink').textContent = state.settings.exportRoot;
    $('imaClientIdInput').value = '';
    $('imaApiKeyInput').value = '';
    $('settingsDialog').close();
  } catch (e) {
    showError($('settingsError'), e.message || '保存失败，请稍后重试');
  } finally {
    $('settingsSaveBtn').disabled = false;
  }
}

async function onSettingsWereadClick() {
  hideError($('settingsError'));
  hideError($('settingsWereadError'));
  setWereadMsg('');
  if (state.login.state === 'logged_out' && !state.loginChecking) {
    await openLoginDialog();
    return;
  }
  const s = await checkSession(true);
  if (s === 'busy') {
    showError($('settingsWereadError'), '当前有任务正在使用浏览器，请稍后再试');
    return;
  }
  if (s === 'logged_out') { await openLoginDialog(); return; }
  if (s === 'logged_in') setWereadMsg('登录状态正常，可以开始搜索', 'is-ok', 4000);
}

async function onImaTest() {
  const btn = $('imaTestBtn');
  const out = $('imaTestResult');
  out.textContent = '';
  out.className = 'test-result';
  hideError($('settingsError'));
  const clientId = $('imaClientIdInput').value.trim();
  const apiKey = $('imaApiKeyInput').value.trim();
  const body = {};
  if (clientId || apiKey) {
    if (!clientId || !apiKey) {
      showError($('settingsError'), '测试连接时请同时填写 IMA Client ID 和 API Key');
      return;
    }
    body.clientId = clientId;
    body.apiKey = apiKey;
  } else if (!state.settings.ima || !state.settings.ima.configured) {
    showError($('settingsError'), '请先填写并保存 IMA Client ID 和 API Key，再测试连接');
    return;
  }
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = '测试中…';
  try {
    const r = await api('/api/ima/test', { method: 'POST', body: body });
    const unsaved = !!(clientId && apiKey);
    out.textContent = (r && r.message ? r.message : '连接成功，IMA 凭证可用') + (unsaved ? '（点「保存」后生效）' : '');
    out.classList.add('is-ok');
  } catch (e) {
    out.textContent = e.message || '连接失败，请检查凭证与网络';
    out.classList.add('is-error');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

async function onImaClear() {
  hideError($('settingsError'));
  const out = $('imaTestResult');
  out.textContent = '';
  out.className = 'test-result';
  const btn = $('imaClearBtn');
  btn.disabled = true;
  try {
    const r = await api('/api/settings', { method: 'PATCH', body: { imaClientId: '', imaApiKey: '' } });
    if (r.settings && r.settings.ima) state.settings.ima = r.settings.ima;
    $('imaClientIdInput').value = '';
    $('imaApiKeyInput').value = '';
    renderSettingsStatus();
    out.textContent = '已清除保存在设置中的 IMA 凭证';
    out.classList.add('is-ok');
  } catch (e) {
    showError($('settingsError'), e.message || '清除失败，请稍后重试');
  } finally {
    btn.disabled = false;
  }
}

/* ---------- 初始化 ---------- */

function bindEvents() {
  $('searchForm').addEventListener('submit', onSearchSubmit);
  $('keywordInput').addEventListener('input', () => hideError($('searchError')));
  $('modeKeyword').addEventListener('click', () => setMode('keyword', { focus: true }));
  $('modeAccount').addEventListener('click', () => setMode('account', { focus: true }));
  $('themeToggle').addEventListener('click', toggleTheme);
  $('loginBadge').addEventListener('click', onLoginBadgeClick);
  $('settingsBtn').addEventListener('click', openSettingsDialog);
  $('rootLink').addEventListener('click', openSettingsDialog);
  $('selectAll').addEventListener('change', onSelectAllChange);
  $('formatSelect').addEventListener('change', onFormatChange);
  $('downloadBtn').addEventListener('click', onDownload);
  $('imaBtn').addEventListener('click', openImaDialog);
  $('moreBtn').addEventListener('click', onMore);
  $('jobCancelBtn').addEventListener('click', onCancel);
  $('retryBtn').addEventListener('click', onRetry);
  $('retryFailedBtn').addEventListener('click', onRetry);
  $('openFolderBtn').addEventListener('click', onOpenFolder);

  $('loginCloseBtn').addEventListener('click', closeLoginDialog);
  $('loginDoneBtn').addEventListener('click', closeLoginDialog);
  $('qrRefreshBtn').addEventListener('click', () => { refreshQr(); });
  $('loginDialog').addEventListener('close', onLoginDialogClosed);

  $('imaCloseBtn').addEventListener('click', () => $('imaDialog').close());
  $('imaCancelBtn').addEventListener('click', () => $('imaDialog').close());
  $('imaReloadBtn').addEventListener('click', () => { loadImaKbs(true); });
  $('imaKbSelect').addEventListener('change', () => {
    const kbId = $('imaKbSelect').value;
    if (kbId) loadImaFolders(kbId, '');
    else { resetImaFolder('', ''); $('imaConfirmBtn').disabled = true; }
  });
  $('imaConfirmBtn').addEventListener('click', onImaConfirm);
  $('imaOpenSettingsBtn').addEventListener('click', () => {
    $('imaDialog').close();
    openSettingsDialog();
    try { $('imaClientIdInput').scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
    setTimeout(() => { $('imaClientIdInput').focus(); }, 60);
  });

  $('settingsCloseBtn').addEventListener('click', () => $('settingsDialog').close());
  $('settingsCancelBtn').addEventListener('click', () => $('settingsDialog').close());
  $('settingsSaveBtn').addEventListener('click', onSettingsSave);
  $('rootPickBtn').addEventListener('click', onPickFolder);
  $('rootInput').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); onSettingsSave(); } });
  $('settingsWereadBtn').addEventListener('click', onSettingsWereadClick);
  $('imaTestBtn').addEventListener('click', onImaTest);
  $('imaClearBtn').addEventListener('click', onImaClear);
}

async function loadInitial() {
  try {
    const ov = await api('/api/overview');
    const st = ov.settings || {};
    state.settings = {
      exportRoot: st.exportRoot || '',
      lastFormat: st.lastFormat || 'md',
      lastKnowledgeBaseId: st.lastKnowledgeBaseId || '',
      ima: st.ima || { configured: false, source: 'none', clientIdMasked: '', stored: false },
    };
    state.login = ov.login || state.login;
    $('rootLink').textContent = state.settings.exportRoot || '设置保存目录';
    let saved = '';
    try { saved = localStorage.getItem('mpf.lastFormat') || ''; } catch { saved = ''; }
    state.format = FORMATS.includes(saved) ? saved : (FORMATS.includes(state.settings.lastFormat) ? state.settings.lastFormat : 'md');
    $('formatSelect').value = state.format;
    renderLoginBadge();

    if (ov.lastSearchJobId) {
      try {
        const r = await api('/api/jobs/' + encodeURIComponent(ov.lastSearchJobId));
        if (r.job && r.job.type === 'search' && r.job.status === 'done') applySearchResult(r.job, r.items || []);
      } catch (e) {
        if (e.status === 404) $('expiredNotice').hidden = false;
      }
    }

    if (ov.activeJob) {
      state.activeJob = ov.activeJob;
      renderJob(state.activeJob);
      startPolling(ov.activeJob.id);
    }
    updateBusyUI();

    if (state.login.state === 'unknown' || Date.now() - (state.login.checkedAt || 0) > 5 * 60 * 1000) {
      checkSession(true);
    }
  } catch (e) {
    state.login = { state: 'error', checkedAt: Date.now() };
    state.loginError = e.message || '服务不可用';
    renderLoginBadge();
    showActionError(e.message || '加载失败，请稍后重试');
  }
}

applyTheme(storedTheme());
bindEvents();
loadInitial();
