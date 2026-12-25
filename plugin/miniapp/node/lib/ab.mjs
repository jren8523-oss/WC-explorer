import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, sleep } from './util.mjs';
import { READER_HOST, READER_ORIGIN } from './endpoints.mjs';

function findExecutable() {
  const candidates = [];
  if (process.env.AGENT_BROWSER_BIN) candidates.push(process.env.AGENT_BROWSER_BIN);
  const parts = String(process.env.PATH || '').split(';');
  for (const dir of parts) {
    if (!dir) continue;
    candidates.push(path.join(dir, 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe'));
    candidates.push(path.join(dir, 'agent-browser.exe'));
  }
  candidates.push(path.join(os.homedir(), 'AppData', 'Local', 'pi-node', 'current', 'node_modules', 'agent-browser', 'bin', 'agent-browser-win32-x64.exe'));
  for (const c of candidates) {
    try { if (c && existsSync(c)) return c; } catch { /* ignore */ }
  }
  return '';
}

const DEFAULT_SESSION = 'wc-explorer';

export class BrowserClient {
  constructor({ getSession, logger }) {
    this.getSession = getSession;
    this.logger = logger;
    this.busy = false;
    this.queue = [];
    this.child = null;
    this.disposed = false;
  }

  async acquire() {
    if (!this.busy) { this.busy = true; return; }
    await new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    const next = this.queue.shift();
    if (next) next(); else this.busy = false;
  }

  async exclusive(fn, { immediate = false } = {}) {
    if (immediate && this.busy) throw new AppError('BROWSER_BUSY', '当前有任务正在使用浏览器，请稍后再试', 409);
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }

  sessionName() {
    const s = String(this.getSession() || '').trim();
    return s || DEFAULT_SESSION;
  }

  sessionArgs() {
    // 使用独立会话并开启 restore：登录取自该会话自己的持久化状态，
    // 不会与其他 agent 共用默认会话，也不会在浏览器/守护进程重启后丢失。
    const s = this.sessionName();
    return ['--session', s, '--restore=' + s];
  }

  runCli(args, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.disposed) { reject(new AppError('BROWSER_EVAL_FAILED', '应用正在关闭', 503)); return; }
      const exe = findExecutable();
      if (!exe) { reject(new AppError('BROWSER_NOT_FOUND', '未找到 agent-browser，请先安装：npm install -g agent-browser', 503)); return; }
      let child;
      try {
        child = spawn(exe, [...this.sessionArgs(), ...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        reject(new AppError('BROWSER_NOT_FOUND', '无法启动 agent-browser', 503));
        return;
      }
      this.child = child;
      const out = [];
      let size = 0;
      let done = false;
      const finish = (fn) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.child === child) this.child = null;
        fn();
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish(() => reject(new AppError('BROWSER_EVAL_FAILED', '浏览器响应超时，请稍后重试', 504)));
      }, timeoutMs);
      child.stdout.on('data', (d) => {
        if (size >= 8 * 1024 * 1024) return;
        const s = d.toString('utf8');
        out.push(s);
        size += s.length;
      });
      child.stderr.on('data', () => { /* stderr is intentionally not surfaced or logged */ });
      child.on('error', () => finish(() => reject(new AppError('BROWSER_NOT_FOUND', '无法启动 agent-browser', 503))));
      child.on('close', (code) => finish(() => {
        if (code === 0) resolve(out.join(''));
        else reject(new AppError('BROWSER_EVAL_FAILED', '浏览器操作失败，请稍后重试', 502));
      }));
    });
  }

  unwrap(text) {
    let v = String(text == null ? '' : text).trim();
    if (!v) throw new AppError('BROWSER_EVAL_FAILED', '浏览器返回为空', 502);
    try { v = JSON.parse(v); } catch { throw new AppError('BROWSER_EVAL_FAILED', '浏览器返回无法解析', 502); }
    for (let i = 0; i < 4; i++) {
      if (typeof v !== 'string') return v;
      let next;
      try { next = JSON.parse(v); } catch { return v; }
      v = next;
    }
    return v;
  }

  async rawEval(js, timeoutMs = 120000) {
    const out = await this.runCli(['eval', js], timeoutMs);
    return this.unwrap(out);
  }

  async evalJson(js, { timeoutMs = 120000 } = {}) {
    return this.rawEval(js, timeoutMs);
  }

  async goto(url) {
    return this.runCli(['goto', url], 30000);
  }

  async ensureReaderPage() {
    let host = '';
    try { host = String(await this.rawEval("location.host", 10000)); } catch { host = ''; }
    if (host === READER_HOST) return;
    try {
      await this.goto(READER_ORIGIN);
    } catch {
      try { await this.runCli(['open', READER_ORIGIN], 30000); }
      catch { throw new AppError('BROWSER_EVAL_FAILED', '无法打开阅读平台页面，请稍后重试', 502); }
    }
    await sleep(4500);
    let host2 = '';
    try { host2 = String(await this.rawEval("location.host", 10000)); } catch { host2 = ''; }
    if (host2 !== READER_HOST) throw new AppError('BROWSER_EVAL_FAILED', '无法打开阅读平台页面，请稍后重试', 502);
  }

  dispose() {
    this.disposed = true;
    try { if (this.child) this.child.kill(); } catch { /* ignore */ }
    this.child = null;
  }
}
