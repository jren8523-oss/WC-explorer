import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, atomicWriteJson } from './util.mjs';

export const FORMATS = ['md', 'txt', 'html', 'json'];

const DEFAULT_EXPORT_ROOT = path.join(os.homedir(), 'Downloads', '公众号文章');

export const DEFAULT_SETTINGS = {
  version: 1,
  exportRoot: DEFAULT_EXPORT_ROOT,
  session: '',
  lastFormat: 'md',
  lastSearchJobId: '',
  lastKnowledgeBaseId: '',
  lastKnowledgeBaseName: '',
  imaClientId: '',
  imaApiKey: '',
};

function validateImaCred(raw, label, max) {
  if (typeof raw !== 'string') throw new AppError('INVALID_INPUT', 'IMA 凭证格式不正确', 400);
  const s = raw.trim();
  if (s.length > max) throw new AppError('INVALID_INPUT', label + '过长', 400);
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code < 32 || code === 127) throw new AppError('INVALID_INPUT', label + '包含非法字符', 400);
  }
  return s;
}

export function validateExportRoot(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) throw new AppError('INVALID_EXPORT_ROOT', '保存目录不能为空', 400);
  if (s.length > 200) throw new AppError('INVALID_EXPORT_ROOT', '保存目录过长', 400);
  if (!path.isAbsolute(s)) throw new AppError('INVALID_EXPORT_ROOT', '请填写绝对路径，例如 ' + DEFAULT_EXPORT_ROOT, 400);
  const body = s.replace(/^[A-Za-z]:/, '');
  for (const ch of body) {
    const code = ch.codePointAt(0);
    if (code < 32 || code === 127 || '<>"|?*'.includes(ch)) {
      throw new AppError('INVALID_EXPORT_ROOT', '保存目录包含非法字符', 400);
    }
  }
  const resolved = path.resolve(s);
  try {
    if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true });
    if (!existsSync(resolved)) throw new Error('ENOENT');
    accessSync(resolved, constants.W_OK);
  } catch {
    throw new AppError('INVALID_EXPORT_ROOT', '无法访问或创建保存目录：' + s, 400);
  }
  return resolved;
}

export class Settings {
  constructor(dataDir, logger) {
    this.file = path.join(dataDir, 'settings.json');
    this.logger = logger;
    this.loadError = false;
    this.data = { ...DEFAULT_SETTINGS, exportRoot: path.resolve(DEFAULT_SETTINGS.exportRoot) };
    this.load();
  }

  load() {
    try {
      if (!existsSync(this.file)) {
        this.save();
        return;
      }
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object') throw new Error('bad settings');
      const merged = { ...DEFAULT_SETTINGS, exportRoot: path.resolve(DEFAULT_SETTINGS.exportRoot) };
      if (typeof raw.exportRoot === 'string' && raw.exportRoot.trim()) merged.exportRoot = raw.exportRoot;
      if (typeof raw.session === 'string') merged.session = raw.session;
      if (FORMATS.includes(raw.lastFormat)) merged.lastFormat = raw.lastFormat;
      if (typeof raw.lastSearchJobId === 'string') merged.lastSearchJobId = raw.lastSearchJobId;
      if (typeof raw.lastKnowledgeBaseId === 'string') merged.lastKnowledgeBaseId = raw.lastKnowledgeBaseId;
      if (typeof raw.lastKnowledgeBaseName === 'string') merged.lastKnowledgeBaseName = raw.lastKnowledgeBaseName;
      if (typeof raw.imaClientId === 'string') merged.imaClientId = raw.imaClientId.trim();
      if (typeof raw.imaApiKey === 'string') merged.imaApiKey = raw.imaApiKey.trim();
      merged.version = 1;
      this.data = merged;
    } catch {
      this.loadError = true;
      this.logger?.warn('wechat-mp-fetcher.settings.corrupt', {});
      this.data = { ...DEFAULT_SETTINGS, exportRoot: path.resolve(DEFAULT_SETTINGS.exportRoot) };
    }
  }

  save() {
    atomicWriteJson(this.file, this.data);
  }

  get() {
    return { ...this.data };
  }

  update(patch) {
    if (this.loadError) throw new AppError('STATE_CORRUPT', '设置文件损坏，已保留原文件；请修复或删除设置文件后重启应用', 500);
    const next = { ...this.data };
    if (patch && patch.exportRoot !== undefined) next.exportRoot = validateExportRoot(patch.exportRoot);
    if (patch && patch.lastFormat !== undefined) {
      if (!FORMATS.includes(patch.lastFormat)) throw new AppError('INVALID_INPUT', '下载格式不支持', 400);
      next.lastFormat = patch.lastFormat;
    }
    const hasClientId = !!patch && Object.prototype.hasOwnProperty.call(patch, 'imaClientId');
    const hasApiKey = !!patch && Object.prototype.hasOwnProperty.call(patch, 'imaApiKey');
    if (hasClientId || hasApiKey) {
      if (!hasClientId || !hasApiKey) throw new AppError('INVALID_INPUT', '请同时填写 IMA Client ID 和 API Key', 400);
      const clientId = validateImaCred(patch.imaClientId, 'Client ID', 200);
      const apiKey = validateImaCred(patch.imaApiKey, 'API Key', 500);
      if (!!clientId !== !!apiKey) throw new AppError('INVALID_INPUT', '请同时填写 IMA Client ID 和 API Key', 400);
      next.imaClientId = clientId;
      next.imaApiKey = apiKey;
    }
    this.data = next;
    this.save();
    return this.get();
  }

  updateLast(partial) {
    if (this.loadError) return;
    Object.assign(this.data, partial);
    try { this.save(); } catch { /* ignore last-used write errors */ }
  }
}
