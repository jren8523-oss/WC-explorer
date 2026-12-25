#!/usr/bin/env node
// 本地打包脚本：把已提交的 HEAD 打成源码 zip，输出到 dist/。
// 用法：node scripts/build-release.mjs [版本号]
// 不传版本号时读取 package.json 的 version。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = String(process.argv[2] || pkg.version).replace(/^v/, '');
const name = `wechat-mp-fetcher-${version}`;
const outDir = path.join(ROOT, 'dist');
const outFile = path.join(outDir, `${name}.zip`);

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

const dirty = git('status', '--porcelain');
if (dirty) {
  console.warn('[warn] 工作区有未提交的改动；压缩包只包含已提交的 HEAD，不包含这些改动。');
}

mkdirSync(outDir, { recursive: true });
// git archive 只打包已提交的文件，.gitignore 里的个人数据/归档不会进入压缩包。
git('archive', '--format=zip', `--prefix=${name}/`, '-o', outFile, 'HEAD');

const size = (statSync(outFile).size / 1024).toFixed(1);
console.log(`已生成 ${path.relative(ROOT, outFile)}（${size} KB）`);
console.log(`发布：git tag v${version} && git push origin v${version}，GitHub Actions 会自动打包并发布到 Releases。`);
