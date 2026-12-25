import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { AppError, atomicWriteFileSync, escapeHtml, sanitizeSegment, sanitizeTitle, stampCompact } from './util.mjs';

const FORMATS = ['md', 'txt', 'html', 'json'];
export const EMPTY_TEXT_NOTE = '（本篇无正文文本，可能是图片帖或极短帖）';

export function ensureOutputDir(exportRoot, keyword) {
  const root = path.resolve(String(exportRoot || ''));
  try {
    mkdirSync(root, { recursive: true });
    accessSync(root, constants.W_OK);
  } catch {
    throw new AppError('EXPORT_DIR_UNAVAILABLE', '保存目录不可用：' + root, 500);
  }
  const seg = sanitizeSegment(keyword, 24) || '关键词';
  let dir = path.join(root, seg + '_' + stampCompact());
  if (existsSync(dir)) dir = dir + '_' + randomBytes(2).toString('hex');
  const resolved = path.resolve(dir);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new AppError('EXPORT_DIR_UNAVAILABLE', '保存目录不合法', 500);
  }
  try { mkdirSync(resolved, { recursive: true }); }
  catch { throw new AppError('EXPORT_DIR_UNAVAILABLE', '无法创建导出目录：' + resolved, 500); }
  return resolved;
}

function paragraphs(text) {
  return String(text || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
}

function renderContent(format, item, text) {
  const title = String(item.title || '');
  const source = String(item.source || '');
  const date = String(item.date || '');
  const url = String(item.url || '');
  const body = text || EMPTY_TEXT_NOTE;
  if (format === 'txt') {
    return '标题：' + title + '\n公众号：' + source + '\n发布日期：' + date + '\n原文链接：' + url + '\n\n' + body + '\n';
  }
  if (format === 'html') {
    const ps = paragraphs(body).map((p) => '<p>' + escapeHtml(p) + '</p>').join('\n');
    return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>' + escapeHtml(title) + '</title>\n<style>body{max-width:760px;margin:32px auto;padding:0 20px;font:16px/1.75 system-ui,-apple-system,"Segoe UI",sans-serif;color:#171717;background:#fff}p{margin:0 0 1em}h1{font-size:24px;line-height:1.35}.meta{color:#666;font-size:14px}</style>\n</head>\n<body>\n<h1>' + escapeHtml(title) + '</h1>\n<p class="meta">' + escapeHtml(source) + ' · ' + escapeHtml(date) + '</p>\n' + ps + '\n<p class="meta"><a href="' + escapeHtml(url) + '">原文链接</a></p>\n</body>\n</html>\n';
  }
  if (format === 'json') {
    return JSON.stringify({ title: title, account: source, date: date, url: url, text: text || '', savedAt: new Date().toISOString() }, null, 2) + '\n';
  }
  return '# ' + title + '\n\n> 公众号：' + source + '  \n> 发布日期：' + date + '  \n> 原文链接：' + url + '\n\n---\n\n' + body + '\n';
}

export function writeArticleFile({ outDir, format, item, text, usedNames }) {
  const ext = FORMATS.includes(format) ? format : 'md';
  const title = sanitizeTitle(item.title, 44);
  const datePrefix = typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date + '_' : '';
  const stem = datePrefix + title;
  let fname = stem + '.' + ext;
  let n = 1;
  const taken = (name) => {
    if (usedNames.has(name.toLowerCase())) return true;
    try { return existsSync(path.join(outDir, name)); } catch { return false; }
  };
  while (taken(fname)) {
    n += 1;
    if (n > 500) { fname = stem + '_' + Date.now().toString(36) + '.' + ext; break; }
    fname = stem + '_' + n + '.' + ext;
  }
  const content = renderContent(ext, item, text);
  try {
    atomicWriteFileSync(path.join(outDir, fname), content);
  } catch (e) {
    throw new AppError('EXPORT_DIR_UNAVAILABLE', '写入文件失败：' + (e && (e.code || e.message) ? String(e.code || e.message).slice(0, 40) : 'unknown'), 500);
  }
  usedNames.add(fname.toLowerCase());
  return { file: fname, bytes: Buffer.byteLength(content, 'utf8') };
}
