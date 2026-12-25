import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, sleep } from './util.mjs';

const IMA_BASE = 'https://ima.qq.com';
const IMA_SKILL_VERSION = '1.1.10';

function readCreds(settingCreds = {}) {
  const setClientId = String((settingCreds && settingCreds.clientId) || '').trim();
  const setApiKey = String((settingCreds && settingCreds.apiKey) || '').trim();
  if (setClientId && setApiKey) return { clientId: setClientId, apiKey: setApiKey, source: 'settings' };

  let clientId = process.env.IMA_CLIENT_ID || process.env.IMA_OPENAPI_CLIENTID || '';
  let apiKey = process.env.IMA_API_KEY || process.env.IMA_OPENAPI_APIKEY || '';
  const envUsed = !!(clientId || apiKey);
  let fileUsed = false;
  const dir = path.join(os.homedir(), '.config', 'ima');
  try {
    if (!clientId && existsSync(path.join(dir, 'client_id'))) {
      clientId = readFileSync(path.join(dir, 'client_id'), 'utf8').trim();
      if (clientId) fileUsed = true;
    }
  } catch { /* ignore */ }
  try {
    if (!apiKey && existsSync(path.join(dir, 'api_key'))) {
      apiKey = readFileSync(path.join(dir, 'api_key'), 'utf8').trim();
      if (apiKey) fileUsed = true;
    }
  } catch { /* ignore */ }
  let source = 'none';
  if (clientId || apiKey) {
    if (envUsed && fileUsed) source = 'mixed';
    else if (envUsed) source = 'env';
    else if (fileUsed) source = 'file';
  }
  return { clientId, apiKey, source };
}

function maskCredential(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return s.slice(0, 3) + '••••' + s.slice(-4);
}

export function imaCredStatus(settingCreds = {}) {
  const c = readCreds(settingCreds);
  return {
    configured: !!(c.clientId && c.apiKey),
    source: c.source,
    clientIdMasked: maskCredential(c.clientId),
  };
}

async function imaPost(apiPath, body, timeoutMs = 60000, creds = {}) {
  const { clientId, apiKey } = creds;
  if (!clientId || !apiKey) {
    throw new AppError('IMA_CREDENTIALS_MISSING', '未配置 IMA 凭证：请在「设置」中填写 Client ID 与 API Key（获取地址：https://ima.qq.com/agent-interface），或写入 ~/.config/ima/ 目录 / 环境变量后重试', 503);
  }
  let res;
  try {
    res = await fetch(IMA_BASE + '/' + apiPath, {
      method: 'POST',
      headers: {
        'ima-openapi-clientid': clientId,
        'ima-openapi-apikey': apiKey,
        'ima-openapi-ctx': 'skill_version=' + IMA_SKILL_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AppError('IMA_NETWORK_ERROR', '连接 IMA 服务失败，请检查网络后重试', 502);
  }
  let text = '';
  try { text = await res.text(); } catch { /* ignore */ }
  let d = null;
  try { d = JSON.parse(text); } catch { d = null; }
  if (!res.ok) {
    const msg = d && d.msg ? String(d.msg).slice(0, 200) : ('HTTP ' + res.status);
    throw new AppError('IMA_API_ERROR', 'IMA 服务返回错误：' + msg, 502);
  }
  if (!d || typeof d.code !== 'number') {
    throw new AppError('IMA_API_ERROR', 'IMA 服务返回了无法解析的响应', 502);
  }
  if (d.code !== 0) {
    throw new AppError('IMA_API_ERROR', 'IMA 服务返回错误：' + String(d.msg || ('code ' + d.code)).slice(0, 200), 502);
  }
  return d.data && typeof d.data === 'object' ? d.data : {};
}

export class ImaClient {
  constructor({ logger, getSettingsCreds } = {}) {
    this.logger = logger;
    this.getSettingsCreds = typeof getSettingsCreds === 'function' ? getSettingsCreds : () => ({});
    this.cacheItems = null;
    this.cacheAt = 0;
  }

  clearCache() {
    this.cacheItems = null;
    this.cacheAt = 0;
  }

  resolveCreds(override) {
    if (override && override.clientId && override.apiKey) {
      return { clientId: String(override.clientId).trim(), apiKey: String(override.apiKey).trim() };
    }
    const c = readCreds(this.getSettingsCreds());
    return { clientId: c.clientId, apiKey: c.apiKey };
  }

  post(apiPath, body, timeoutMs = 60000, override) {
    return imaPost(apiPath, body, timeoutMs, this.resolveCreds(override));
  }

  async testConnection(override) {
    await this.post('openapi/wiki/v1/get_addable_knowledge_base_list', { cursor: '', limit: 1 }, 20000, override);
    return { ok: true };
  }

  async fetchKbList() {
    const items = [];
    let cursor = '';
    let pages = 0;
    while (pages < 5) {
      const data = await this.post('openapi/wiki/v1/get_addable_knowledge_base_list', { cursor: cursor, limit: 50 }, 60000);
      const list = Array.isArray(data.addable_knowledge_base_list) ? data.addable_knowledge_base_list : [];
      for (const it of list) {
        if (!it || !it.id) continue;
        const id = String(it.id);
        if (!items.some((x) => x.id === id)) items.push({ id: id, name: String(it.name || '未命名知识库') });
      }
      pages += 1;
      const next = typeof data.next_cursor === 'string' ? data.next_cursor : '';
      if (data.is_end || !next || !list.length) break;
      cursor = next;
    }
    return items;
  }

  async listKnowledgeBases({ refresh = false } = {}) {
    const ttl = 5 * 60 * 1000;
    if (!refresh && this.cacheItems && Date.now() - this.cacheAt < ttl) {
      return { items: this.cacheItems, cachedAt: this.cacheAt };
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const items = await this.fetchKbList();
        if (items.length) {
          this.cacheItems = items;
          this.cacheAt = Date.now();
          return { items: items, cachedAt: this.cacheAt };
        }
        lastErr = null;
      } catch (e) {
        lastErr = e;
        if (e instanceof AppError && e.code === 'IMA_CREDENTIALS_MISSING') throw e;
        if (attempt === 1) throw e;
      }
      await sleep(600);
    }
    if (lastErr) throw lastErr;
    this.cacheItems = [];
    this.cacheAt = Date.now();
    return { items: [], cachedAt: this.cacheAt };
  }

  async getCachedKnowledgeBases() {
    if (!this.cacheItems) return null;
    return { items: this.cacheItems, cachedAt: this.cacheAt };
  }

  async listFolders(knowledgeBaseId, folderId) {
    const folders = [];
    let path = [];
    let cursor = '';
    for (let pages = 0; pages < 20; pages++) {
      const body = { knowledge_base_id: knowledgeBaseId, cursor: cursor, limit: 50 };
      if (folderId) body.folder_id = folderId;
      const data = await this.post('openapi/wiki/v1/get_knowledge_list', body, 60000);
      const list = Array.isArray(data.knowledge_list) ? data.knowledge_list : [];
      for (const it of list) {
        // media_type 99 表示文件夹条目
        if (!it || Number(it.media_type) !== 99) continue;
        const id = String(it.media_id || '');
        if (!id || folders.some((f) => f.id === id)) continue;
        folders.push({ id: id, name: String(it.title || '未命名文件夹') });
      }
      if (!path.length && Array.isArray(data.current_path)) {
        path = data.current_path
          .map((p) => ({ id: String((p && p.folder_id) || ''), name: String((p && p.name) || '') }))
          .filter((p) => p.id);
      }
      const next = typeof data.next_cursor === 'string' ? data.next_cursor : '';
      if (data.is_end || !next || !list.length) break;
      cursor = next;
    }
    return { path: path, folders: folders };
  }

  async verifyFolder(knowledgeBaseId, folderId) {
    // folderId 为空或等于知识库 ID 表示根目录；返回 { path, folders }
    const target = folderId && folderId !== knowledgeBaseId ? folderId : '';
    let r;
    try {
      r = await this.listFolders(knowledgeBaseId, target);
    } catch (e) {
      if (e instanceof AppError && e.code === 'IMA_API_ERROR') throw new AppError('INVALID_FOLDER', '无法打开该知识库文件夹，请重新选择导入位置', 400);
      throw e;
    }
    const last = r.path[r.path.length - 1];
    const rootOk = r.path.length > 0 && r.path[0].id === knowledgeBaseId;
    const targetOk = target ? (!!last && last.id === target) : true;
    if (!rootOk || !targetOk) throw new AppError('INVALID_FOLDER', '知识库文件夹不存在或已变更，请重新选择导入位置', 400);
    return { path: r.path, folders: r.folders };
  }

  async importUrls(knowledgeBaseId, folderId, urls) {
    const target = folderId && folderId !== knowledgeBaseId ? folderId : knowledgeBaseId;
    const data = await this.post('openapi/wiki/v1/import_urls', { knowledge_base_id: knowledgeBaseId, folder_id: target, urls: urls }, 120000);
    return data && typeof data.results === 'object' && data.results ? data.results : {};
  }
}
