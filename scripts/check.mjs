#!/usr/bin/env node
/**
 * 現場圖文維修 SOP 打包器 — 輕量零依賴自檢腳本（純 Node.js 內建模組）
 * 執行方式：node scripts/check.mjs
 *
 * 檢查項目：
 * 1. 區塊錨點註解（[SEC-*]）完整性
 * 2. 零外部 CDN 資源連結、全相對路徑、無網路請求 API、無 type="module"
 * 3. index.html 內嵌 <script>、本地引用 JS（app.js）與匯出單檔內嵌 <script> 語法無誤
 * 4. @media print 與匯出單檔列印樣式包含白底黑字覆寫（#ffffff / #111111）與 281mm A4 滿版規則
 * 5. 公開倉庫未誤存現場照片、錄音檔、PDF 或大型二進位檔
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const results = [];

function recordPass(name, detail = '') {
  results.push({ ok: true, name, detail });
}

function recordFail(name, detail) {
  results.push({ ok: false, name, detail });
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

/**
 * 擷取某個 @media print { ... } 區塊內容（透過大括號層級配對）
 */
function extractMediaPrintBlocks(cssText) {
  const blocks = [];
  const regex = /@media\s+print\s*\{/gi;
  let match;
  while ((match = regex.exec(cssText)) !== null) {
    let idx = match.index + match[0].length;
    let depth = 1;
    while (idx < cssText.length && depth > 0) {
      const ch = cssText[idx];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      idx += 1;
    }
    blocks.push(cssText.slice(match.index, idx));
  }
  return blocks;
}

/**
 * 擷取 HTML 中的所有 <style> 與 <script> 標籤
 */
function extractHtmlTags(html, tagName) {
  const regex = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
  const items = [];
  let match;
  while ((match = regex.exec(html)) !== null) {
    items.push({
      attrs: match[1] || '',
      body: match[2] || '',
      index: match.index
    });
  }
  return items;
}

function getAttr(attrStr, name) {
  const regex = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = attrStr.match(regex);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? '';
}

function isExternalUrl(val) {
  const s = String(val || '').trim();
  return /^(https?:)?\/\//i.test(s);
}

function isRelativeLocalPath(val) {
  const s = String(val || '').trim();
  if (!s || s.startsWith('#') || s.startsWith('data:') || s.startsWith('blob:')) {
    return true;
  }
  if (isExternalUrl(s) || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith('/')) {
    return false;
  }
  return true;
}

// ============================================================================
// 檢查 1：讀取 index.html 與本地引用資源（styles.css / app.js）
// ============================================================================
const indexPath = path.join(ROOT_DIR, 'index.html');
if (!fs.existsSync(indexPath)) {
  console.error('[FAIL] 找不到 index.html');
  process.exit(1);
}

const indexHtml = readText('index.html');
const referencedCssFiles = [];
const referencedJsFiles = [];
const pathViolations = [];
const externalViolations = [];

// 掃描 <link ... href="...">
const linkRegex = /<link\b([^>]*)>/gi;
let mLink;
while ((mLink = linkRegex.exec(indexHtml)) !== null) {
  const href = getAttr(mLink[1], 'href');
  if (href === null || href === '') continue;
  if (isExternalUrl(href)) {
    externalViolations.push(`index.html <link href="${href}">`);
  } else if (!isRelativeLocalPath(href)) {
    pathViolations.push(`index.html <link href="${href}"> 非相對路徑`);
  } else if (!href.startsWith('#') && !href.startsWith('data:')) {
    const cleanRel = href.split('?')[0].split('#')[0];
    const abs = path.resolve(ROOT_DIR, cleanRel);
    if (!fs.existsSync(abs)) {
      pathViolations.push(`index.html 引用的檔案不存在：${href}`);
    } else if (cleanRel.toLowerCase().endsWith('.css')) {
      referencedCssFiles.push(path.relative(ROOT_DIR, abs));
    }
  }
}

// 掃描 <script ...>
const scriptTags = extractHtmlTags(indexHtml, 'script');
const inlineScripts = [];
for (const tag of scriptTags) {
  const typeVal = (getAttr(tag.attrs, 'type') || '').trim().toLowerCase();
  if (typeVal === 'module') {
    pathViolations.push('index.html 含禁止使用的 <script type="module">（影響 file:// 離線開啟）');
  }
  const src = getAttr(tag.attrs, 'src');
  if (src !== null && src !== '') {
    if (isExternalUrl(src)) {
      externalViolations.push(`index.html <script src="${src}">`);
    } else if (!isRelativeLocalPath(src)) {
      pathViolations.push(`index.html <script src="${src}"> 非相對路徑`);
    } else {
      const cleanRel = src.split('?')[0].split('#')[0];
      const abs = path.resolve(ROOT_DIR, cleanRel);
      if (!fs.existsSync(abs)) {
        pathViolations.push(`index.html 引用的腳本不存在：${src}`);
      } else {
        referencedJsFiles.push(path.relative(ROOT_DIR, abs));
      }
    }
  } else if (tag.body.trim()) {
    inlineScripts.push(tag.body);
  }
}

// 掃描 HTML 其他 src / href 屬性與行內 url(...)
const otherAttrRegex = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
let mAttr;
while ((mAttr = otherAttrRegex.exec(indexHtml)) !== null) {
  const val = (mAttr[1] ?? mAttr[2] ?? '').trim();
  if (!val) continue;
  if (isExternalUrl(val)) {
    externalViolations.push(`index.html 含外連屬性：${val}`);
  }
}

// 檢查所有核心前端檔案是否含 http(s)://、@import url(http...) 或網路請求 API
const cssContents = referencedCssFiles.map((f) => ({ file: f, text: readText(f) }));
const jsContents = referencedJsFiles.map((f) => ({ file: f, text: readText(f) }));
const allFrontendSources = [
  { file: 'index.html', text: indexHtml },
  ...cssContents,
  ...jsContents
];

const networkApiViolations = [];
const httpUrlPattern = /https?:\/\/[^\s"'<>)]+/gi;
const networkApiPattern = /\b(?:fetch\s*\(|XMLHttpRequest\b|navigator\.sendBeacon\b|new\s+WebSocket\b)/g;

for (const item of allFrontendSources) {
  const urlMatches = item.text.match(httpUrlPattern);
  if (urlMatches) {
    externalViolations.push(`${item.file} 偵測到外部網址：${[...new Set(urlMatches)].join(', ')}`);
  }
  if (item.file.endsWith('.js') || item.file === 'index.html') {
    const apiMatches = item.text.match(networkApiPattern);
    if (apiMatches) {
      networkApiViolations.push(`${item.file} 偵測到禁止之網路請求 API：${[...new Set(apiMatches)].join(', ')}`);
    }
  }
}

if (externalViolations.length === 0) {
  recordPass('零外部 CDN 與外連檢查', 'index.html 與引用 CSS/JS 均無外部連結');
} else {
  recordFail('零外部 CDN 與外連檢查', externalViolations.join('；'));
}

if (pathViolations.length === 0) {
  recordPass(
    '全相對路徑與資源存在檢查',
    `CSS: [${referencedCssFiles.join(', ') || 'inline'}], JS: [${referencedJsFiles.join(', ') || 'inline'}]`
  );
} else {
  recordFail('全相對路徑與資源存在檢查', pathViolations.join('；'));
}

if (networkApiViolations.length === 0) {
  recordPass('零網路請求 API 檢查', '未發現 fetch / XHR / sendBeacon / WebSocket');
} else {
  recordFail('零網路請求 API 檢查', networkApiViolations.join('；'));
}

// ============================================================================
// 檢查 2：區塊錨點（[SEC-*]）完整性
// ============================================================================
const requiredAnchors = [
  '[SEC-NIGHTLY-CSS]',
  '[SEC-PRINT-CSS]',
  '[SEC-PARSER]',
  '[SEC-PHOTO-GRID]',
  '[SEC-EXPORT-HTML]',
  '[SEC-UI]'
];
const combinedSourceText = allFrontendSources.map((s) => s.text).join('\n');
const missingAnchors = requiredAnchors.filter((anchor) => !combinedSourceText.includes(anchor));
if (missingAnchors.length === 0) {
  recordPass('區塊錨點註解檢查', `6/6 個 [SEC-*] 錨點齊全`);
} else {
  recordFail('區塊錨點註解檢查', `缺少錨點：${missingAnchors.join(', ')}`);
}

// ============================================================================
// 檢查 3：內嵌 <script>、外部本地 JS 與匯出單檔內嵌 <script> 語法檢查
// ============================================================================
const jsSyntaxErrors = [];

inlineScripts.forEach((code, idx) => {
  try {
    new vm.Script(code, { filename: `index.html#inline-script-${idx + 1}` });
  } catch (err) {
    jsSyntaxErrors.push(`index.html 內嵌 <script #${idx + 1}> 語法錯誤：${err.message}`);
  }
});

for (const jsFile of jsContents) {
  try {
    new vm.Script(jsFile.text, { filename: jsFile.file });
  } catch (err) {
    jsSyntaxErrors.push(`${jsFile.file} 語法錯誤：${err.message}`);
  }
}

let exportedHtml = '';
const appJsRel = referencedJsFiles.find((f) => path.basename(f) === 'app.js');
if (appJsRel) {
  try {
    const require = createRequire(import.meta.url);
    const coreApi = require(path.join(ROOT_DIR, appJsRel));
    if (coreApi && typeof coreApi.buildStandaloneHtml === 'function') {
      exportedHtml = coreApi.buildStandaloneHtml({
        docTitle: '自檢測試 SOP',
        photos: [
          {
            id: 'p1',
            name: 'test.jpg',
            takenAt: Date.now(),
            dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
            width: 1200,
            height: 900,
            sizeBytes: 128
          }
        ],
        steps: [
          {
            id: 's1',
            title: '測試步驟',
            timestamp: '00:10',
            timestampSec: 10,
            body: '關閉電源並確認表頭歸零',
            attachments: [{ photoId: 'p1', note: '注意反牙方向' }]
          }
        ]
      });

      const exportedScripts = extractHtmlTags(exportedHtml, 'script');
      if (exportedScripts.length === 0) {
        jsSyntaxErrors.push('匯出單檔 HTML 缺少內嵌 <script>');
      } else {
        exportedScripts.forEach((tag, idx) => {
          try {
            new vm.Script(tag.body, { filename: `exported-sop.html#script-${idx + 1}` });
          } catch (err) {
            jsSyntaxErrors.push(`匯出單檔內嵌 <script #${idx + 1}> 語法錯誤：${err.message}`);
          }
        });
      }

      const exportedHttpMatches = exportedHtml.match(httpUrlPattern);
      if (exportedHttpMatches) {
        jsSyntaxErrors.push(`匯出單檔含外部網址：${[...new Set(exportedHttpMatches)].join(', ')}`);
      }
    }
  } catch (err) {
    jsSyntaxErrors.push(`載入 ${appJsRel} 驗證匯出器失敗：${err.message}`);
  }
}

if (jsSyntaxErrors.length === 0) {
  recordPass(
    'JS 語法與匯出內嵌腳本檢查',
    `index.html 內嵌腳本 (${inlineScripts.length})、外部本地腳本 (${jsContents.length}) 與匯出單檔內嵌腳本皆通過`
  );
} else {
  recordFail('JS 語法與匯出內嵌腳本檢查', jsSyntaxErrors.join('；'));
}

// ============================================================================
// 檢查 4：@media print 白底黑字覆寫（#ffffff / #111111）與 281mm A4 滿版規則
// ============================================================================
const printErrors = [];

// 4a. 編輯器樣式（index.html inline <style> + styles.css）
const editorStyleText = [
  ...extractHtmlTags(indexHtml, 'style').map((s) => s.body),
  ...cssContents.map((c) => c.text)
].join('\n');
const editorPrintBlocks = extractMediaPrintBlocks(editorStyleText);
const editorPrintCss = editorPrintBlocks.join('\n');

if (editorPrintBlocks.length === 0) {
  printErrors.push('編輯器樣式缺少 @media print 區塊');
} else {
  if (!/#ffffff\b/i.test(editorPrintCss)) {
    printErrors.push('編輯器 @media print 缺少白底覆寫 #ffffff');
  }
  if (!/#111111\b/i.test(editorPrintCss)) {
    printErrors.push('編輯器 @media print 缺少黑字覆寫 #111111');
  }
}

// 4b. 匯出單檔列印樣式（優先檢驗 buildStandaloneHtml 實際產出，若無則回退掃描原始碼）
const exportStyleText = exportedHtml
  ? extractHtmlTags(exportedHtml, 'style').map((s) => s.body).join('\n')
  : combinedSourceText;
const exportPrintBlocks = extractMediaPrintBlocks(exportStyleText);
const exportPrintCss = exportPrintBlocks.join('\n');

if (!/@page\s*\{[^}]*A4\s+portrait[^}]*margin\s*:\s*6mm/i.test(exportStyleText)) {
  printErrors.push('匯出樣式缺少 @page { size: A4 portrait; margin: 6mm; } 規則');
}
if (exportPrintBlocks.length === 0) {
  printErrors.push('匯出樣式缺少 @media print 區塊');
} else {
  if (!/#ffffff\b/i.test(exportPrintCss)) {
    printErrors.push('匯出 @media print 缺少白底覆寫 #ffffff');
  }
  if (!/#111111\b/i.test(exportPrintCss)) {
    printErrors.push('匯出 @media print 缺少黑字覆寫 #111111');
  }
  if (!/height\s*:\s*281mm/i.test(exportPrintCss)) {
    printErrors.push('匯出 @media print 缺少一頁一步驟鎖定高度 281mm');
  }
  for (const pt of ['26pt', '22pt', '19pt']) {
    if (!new RegExp(`font-size\\s*:\\s*${pt}`, 'i').test(exportPrintCss)) {
      printErrors.push(`匯出 @media print 缺少三段自適應字級 ${pt}`);
    }
  }
  if (!/object-fit\s*:\s*contain/i.test(exportPrintCss)) {
    printErrors.push('匯出 @media print 缺少圖片比例保護 object-fit: contain');
  }
}

if (printErrors.length === 0) {
  recordPass(
    '列印白底黑字與 A4 281mm 滿版規則檢查',
    '編輯器與匯出單檔皆含 #ffffff/#111111、@page A4 6mm、281mm、26pt/22pt/19pt 與 object-fit: contain'
  );
} else {
  recordFail('列印白底黑字與 A4 281mm 滿版規則檢查', printErrors.join('；'));
}

// ============================================================================
// 檢查 5：公開倉庫機密防護（掃描照片、錄音檔、PDF 與大型二進位檔）
// ============================================================================
const FORBIDDEN_MEDIA_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic',
  '.m4a', '.mp3', '.wav', '.aac', '.ogg', '.flac',
  '.mp4', '.mov', '.pdf', '.zip', '.rar', '.7z'
]);
const ALLOWED_ICON_NAME_RE = /^(?:favicon|icon|apple-touch-icon)(?:-[\w.-]+)?\.png$/i;
const MAX_ICON_BYTES = 64 * 1024; // 64 KB
const MAX_BINARY_BYTES = 512 * 1024; // 512 KB
const SKIP_DIRS = new Set(['.git', 'node_modules']);

const repoFileViolations = [];

function walkRepo(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(ROOT_DIR, fullPath);

    if (entry.isDirectory()) {
      walkRepo(fullPath);
      continue;
    }
    if (!entry.isFile()) continue;

    const ext = path.extname(entry.name).toLowerCase();
    const stat = fs.statSync(fullPath);

    if (FORBIDDEN_MEDIA_EXTS.has(ext)) {
      const isSmallIcon = ALLOWED_ICON_NAME_RE.test(entry.name) && stat.size <= MAX_ICON_BYTES;
      if (!isSmallIcon) {
        repoFileViolations.push(`${relPath}（禁用媒體／二進位副檔名 ${ext}，${stat.size} bytes）`);
      }
      continue;
    }

    // 偵測未知二進位檔（檢查前 8KB 是否含 NUL 位元組）或異常大檔
    const probeLen = Math.min(stat.size, 8192);
    if (probeLen > 0) {
      const fd = fs.openSync(fullPath, 'r');
      const buf = Buffer.alloc(probeLen);
      fs.readSync(fd, buf, 0, probeLen, 0);
      fs.closeSync(fd);
      const hasNullByte = buf.includes(0);
      if (hasNullByte) {
        repoFileViolations.push(`${relPath}（偵測到非純文字二進位檔，${stat.size} bytes）`);
      } else if (stat.size > MAX_BINARY_BYTES) {
        repoFileViolations.push(`${relPath}（檔案超過 512 KB 上限：${stat.size} bytes，請確認未夾帶 Base64 照片或測試資料）`);
      }
    }
  }
}

walkRepo(ROOT_DIR);

if (repoFileViolations.length === 0) {
  recordPass('倉庫機密與媒體／大型二進位檔檢查', '未發現現場照片、錄音檔、PDF 或大型二進位檔');
} else {
  recordFail('倉庫機密與媒體／大型二進位檔檢查', repoFileViolations.join('；'));
}

// ============================================================================
// 輸出報告與回傳結束碼
// ============================================================================
console.log('=== field-sop-builder 離線自檢報告 ===');
for (const r of results) {
  const tag = r.ok ? '[PASS]' : '[FAIL]';
  console.log(`${tag} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}

const failures = results.filter((r) => !r.ok);
console.log('--------------------------------------');
if (failures.length === 0) {
  console.log(`PASS（共 ${results.length} 項全數通過）`);
  process.exit(0);
} else {
  console.error(`FAIL（共 ${failures.length} 項失敗）：`);
  for (const f of failures) {
    console.error(`  - ${f.name}：${f.detail}`);
  }
  process.exit(1);
}
