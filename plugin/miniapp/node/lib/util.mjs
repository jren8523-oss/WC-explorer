import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export class AppError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export function newId(prefix = 'j') {
  return prefix + '_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex');
}

export function isJobId(id) {
  return typeof id === 'string' && /^j_[a-z0-9]+_[a-f0-9]+$/.test(id);
}

export function atomicWriteFileSync(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  writeFileSync(tmp, data);
  renameSync(tmp, filePath);
}

export function atomicWriteJson(filePath, obj) {
  atomicWriteFileSync(filePath, JSON.stringify(obj));
}

export function appendNdjson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

export function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function readNdjson(filePath) {
  const map = new Map();
  if (!existsSync(filePath)) return map;
  const text = readFileSync(filePath, 'utf8');
  for (const line of text.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj.key === 'string') map.set(obj.key, obj);
    } catch { /* ignore torn line */ }
  }
  return map;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function truncate(s, max) {
  const str = String(s == null ? '' : s);
  return str.length > max ? str.slice(0, Math.max(0, max - 1)) + '…' : str;
}

export function formatDateYmd(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

export function stampCompact(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return '' + date.getFullYear() + p(date.getMonth() + 1) + p(date.getDate()) + '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds());
}

const BACKSLASH = String.fromCharCode(92);
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function sanitizeSegment(raw, maxLen = 40) {
  const src = String(raw == null ? '' : raw);
  let out = '';
  for (const ch of src) {
    const code = ch.codePointAt(0);
    if (code < 32 || code === 127) continue;
    if (ch === '<' || ch === '>' || ch === ':' || ch === '"' || ch === '/' || ch === '|' || ch === '?' || ch === '*' || ch === BACKSLASH) continue;
    out += ch;
  }
  out = out.replace(/\s+/g, ' ').trim();
  out = out.replace(/^[.\s]+|[.\s]+$/g, '');
  if (out.length > maxLen) out = out.slice(0, maxLen);
  out = out.replace(/[.\s]+$/g, '');
  if (!out) return '';
  if (RESERVED.test(out)) out = '_' + out;
  return out;
}

export function sanitizeTitle(raw, maxLen = 44) {
  const s = sanitizeSegment(raw, maxLen);
  return s || 'untitled';
}

export function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
