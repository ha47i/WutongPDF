import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

function listedImportMapModules() {
  const start = indexHtml.indexOf('var modules = [');
  assert.ok(start >= 0, 'index.html 应包含 import map 模块清单');
  const end = indexHtml.indexOf('];', start);
  assert.ok(end > start, 'import map 模块清单应正确闭合');
  return [...indexHtml.slice(start, end).matchAll(/'([^']+\.(?:js|mjs))'/g)].map((match) => match[1]);
}

test('cache: 所有应用 JS 模块都进入 import map 版本清单', () => {
  const listed = new Set(listedImportMapModules());
  const appDir = path.join(root, 'src', 'js');
  const files = fs
    .readdirSync(appDir, { recursive: true })
    .filter((file) => typeof file === 'string' && file.endsWith('.js'))
    .map((file) => `/js/${file.split(path.sep).join('/')}`);
  assert.ok(files.length > 20, '应扫描到应用模块');
  const missing = files.filter((file) => !listed.has(file));
  assert.deepEqual(missing, [], '新增模块请同步加入 index.html 的版本清单，避免旧缓存');
  assert.ok(listed.has('/libs/pdfjs/legacy/build/pdf.mjs'), 'PDF.js 入口也要带版本号');
});

test('cache: 入口 CSS/JS 与 Worker 使用版本查询参数', () => {
  assert.match(indexHtml, /css\/style\.css\?v=/);
  assert.match(indexHtml, /css\/ui\.css\?v=/);
  assert.match(indexHtml, /bootstrap\.js\?v=/);
  const engine = fs.readFileSync(path.join(root, 'src', 'js', 'core', 'pdf-engine.js'), 'utf8');
  assert.match(engine, /withAssetQuery\(new URL\('pdf\.worker\.mjs'/);
  assert.match(engine, /withAssetQuery\(new URL\('pdf\.renderer\.mjs'/);
  const writer = fs.readFileSync(path.join(root, 'src', 'js', 'core', 'pdf-writer.js'), 'utf8');
  assert.match(writer, /url\.search = new URL\(import\.meta\.url\)\.search/);
  const worker = fs.readFileSync(path.join(root, 'src', 'js', 'core', 'pdf-writer.worker.js'), 'utf8');
  assert.match(worker, /pdf-lib\.min\.js' \+ \(self\.location\?\.search/);
});
