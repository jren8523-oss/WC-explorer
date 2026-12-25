#!/usr/bin/env node
// 独立启动入口：不依赖 MiniMax Code 宿主，自己启动本地 HTTP 服务并打开浏览器。
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(ROOT, 'plugin');
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'miniapp', 'node', 'server.mjs');
const HOST = '127.0.0.1';
const NO_OPEN = process.argv.includes('--no-open') || process.env.MPF_NO_OPEN === '1';

const logger = {
  info: (...args) => console.log('[info]', ...args),
  warn: (...args) => console.warn('[warn]', ...args),
  error: (...args) => console.error('[error]', ...args),
};

function defaultDataDir() {
  if (process.env.MPF_DATA_DIR) return path.resolve(process.env.MPF_DATA_DIR);
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'wechat-mp-fetcher');
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, HOST, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd.exe', ['/d', '/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.on('error', () => {});
    child.unref();
  } catch {
    // 打不开浏览器时用户可手动复制上方地址
  }
}

async function main() {
  const dataDir = defaultDataDir();
  mkdirSync(dataDir, { recursive: true });

  const { start } = await import(pathToFileURL(SERVER_ENTRY).href);
  const controller = new AbortController();

  let app = null;
  let port = 0;
  let lastErr = null;
  for (let attempt = 0; attempt < 3 && !app; attempt += 1) {
    const candidate = await findFreePort();
    try {
      app = await start({
        pluginRoot: PLUGIN_ROOT,
        dataDir,
        listen: { host: HOST, port: candidate },
        signal: controller.signal,
        logger,
      });
      port = candidate;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!app) throw lastErr || new Error('服务启动失败');

  const url = 'http://' + HOST + ':' + port + '/';
  console.log('');
  console.log('  公众号搜索下载 已启动');
  console.log('  访问地址：' + url);
  console.log('  数据目录：' + dataDir);
  console.log('  关闭此窗口（或按 Ctrl+C）即可退出。');
  console.log('');

  if (!NO_OPEN) openBrowser(url);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try { controller.abort(); } catch { /* ignore */ }
    try { await app.dispose?.(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}

main().catch((err) => {
  console.error('启动失败：' + (err && err.message ? err.message : String(err)));
  process.exit(1);
});
