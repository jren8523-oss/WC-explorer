import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AppError, appendNdjson, atomicWriteJson, isJobId, newId, readJsonFile, readNdjson } from './util.mjs';

const MAX_TERMINAL_JOBS = 20;

export class JobStore {
  constructor(dataDir, logger) {
    this.dir = path.join(dataDir, 'jobs');
    this.logger = logger;
    mkdirSync(this.dir, { recursive: true });
    this.jobs = new Map();
    this.loadAll();
  }

  fileOf(id) { return path.join(this.dir, id + '.json'); }
  itemsFileOf(id) { return path.join(this.dir, id + '.items.json'); }
  doneFileOf(id) { return path.join(this.dir, id + '.done.ndjson'); }

  loadAll() {
    let names = [];
    try { names = readdirSync(this.dir); } catch { names = []; }
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.items.json')) continue;
      const id = name.slice(0, -5);
      if (!isJobId(id)) continue;
      try {
        const job = readJsonFile(path.join(this.dir, name));
        if (job && job.id === id && job.type && job.status) this.jobs.set(id, job);
      } catch {
        this.logger?.warn('wechat-mp-fetcher.job.corrupt', { id });
      }
    }
  }

  recover() {
    let changed = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') {
        job.status = 'queued';
        job.cancelRequested = false;
        job.progress = { ...(job.progress || {}), phase: 'queued', message: '服务恢复，等待继续' };
        job.updatedAt = Date.now();
        this.saveJob(job);
        changed += 1;
      }
    }
    return changed;
  }

  create(type, params, items) {
    const id = newId('j');
    const job = {
      id, type, params: params || {}, status: 'queued',
      progress: { phase: 'queued', done: 0, total: 0, current: '', failed: 0, message: '等待处理' },
      result: null, error: null, cancelRequested: false, work: {},
      createdAt: Date.now(), updatedAt: Date.now(), startedAt: 0, finishedAt: 0,
    };
    this.jobs.set(id, job);
    this.saveJob(job);
    if (items) this.saveItems(id, items);
    return job;
  }

  saveJob(job) {
    job.updatedAt = Date.now();
    atomicWriteJson(this.fileOf(job.id), job);
  }

  get(id) {
    if (!isJobId(id)) return null;
    return this.jobs.get(id) || null;
  }

  list() {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  saveItems(id, items) {
    atomicWriteJson(this.itemsFileOf(id), { id, items });
  }

  loadItems(id) {
    const f = this.itemsFileOf(id);
    if (!existsSync(f)) return [];
    try {
      const d = readJsonFile(f);
      return Array.isArray(d.items) ? d.items : [];
    } catch {
      throw new AppError('STATE_CORRUPT', '任务数据文件损坏，已保留原文件', 500);
    }
  }

  loadDone(id) { return readNdjson(this.doneFileOf(id)); }
  appendDone(id, record) { appendNdjson(this.doneFileOf(id), record); }

  remove(id) {
    this.jobs.delete(id);
    for (const f of [this.fileOf(id), this.itemsFileOf(id), this.doneFileOf(id)]) {
      try { rmSync(f, { force: true }); } catch { /* ignore */ }
    }
  }

  prune() {
    const jobs = this.list();
    const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    const terminal = jobs.filter((j) => !(j.status === 'queued' || j.status === 'running'));
    const removed = [];
    for (const j of terminal.slice(MAX_TERMINAL_JOBS)) {
      this.remove(j.id);
      removed.push(j.id);
    }
    return removed;
  }
}
