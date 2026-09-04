// Markdown 检测 + 渲染功能的 Chromium 自动化测试
// 运行: cd test && npm install && npm test
// 原理: 用 Chromium 无头模式加载未打包扩展，本地 HTTP 服务提供各种 Content-Type 的样例，
//       通过扩展页直接访问 popup/viewer 验证行为；全程拦截对真实服务器的请求。
// 产物: test/output/*.png 截图（人工复核用）

const http = require('http');
const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer-core');

const ROOT = path.join(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension');
const OUT_DIR = path.join(__dirname, 'output');
const CHROMIUM_CANDIDATES = [
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

// ====== 测试样例 ======
const DOC_MD = [
  '# 测试文档 QR Markdown Viewer',
  '',
  '这是一段 **加粗文本**，包含 [外部链接](https://example.com/) 和 `行内代码`。',
  '',
  '## 功能特性',
  '',
  '- 支持 **表格**',
  '- 支持 *斜体*',
  '- 相对路径图片：![小图](./pic.png)',
  '',
  '## 安装',
  '',
  '1. 下载压缩包',
  '2. 解压到任意目录',
  '3. 双击安装',
  '',
  '> 这是一段引用文字',
  '> 第二行引用',
  '',
  '- [x] 已完成任务',
  '- [ ] 待办任务',
  '',
  '| 列A | 列B | 列C |',
  '|-----|-----|-----|',
  '| 1   | 2   | 3   |',
  '',
  '### 代码示例',
  '',
  '```js',
  'const x = 42; // 注释',
  'function hello(name) {',
  "  return 'hi ' + name;",
  '}',
  '```',
  '',
  '```bash',
  'npm install && npm run build',
  '```',
  '',
  '---',
  '',
  '[跳到安装](#安装)',
].join('\n');

const PLAIN_MD = DOC_MD;                       // text/plain 但内容是 Markdown → 应嗅探命中
const PLAIN_LOG = [                            // text/plain 纯日志 → 不应命中
  '2026-09-04 13:00:01 INFO server started on port 3031',
  '2026-09-04 13:00:02 INFO health check passed ok',
  '2026-09-04 13:00:03 WARN slow query detected on /api/list',
  '2026-09-04 13:00:04 INFO request finished status 200',
].join('\n');
const PAGE_HTML = [                            // text/html → 不应命中（viewer 应出提示）
  '<!DOCTYPE html><html><head><title>普通网页</title></head>',
  '<body><h1>这是一个普通网页</h1><p>不是 Markdown 文件。</p></body></html>',
].join('\n');
// 1x1 透明 PNG
const PIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

// 本地样例服务：路由 → {ct, body, headStatus(可选)}
function startServer() {
  const routes = {
    '/doc.md':     { ct: 'text/markdown; charset=utf-8', body: DOC_MD },
    '/plainmd':    { ct: 'text/plain; charset=utf-8',    body: PLAIN_MD },
    '/plainlog':   { ct: 'text/plain; charset=utf-8',    body: PLAIN_LOG },
    '/page.html':  { ct: 'text/html; charset=utf-8',     body: PAGE_HTML },
    '/head405':    { ct: 'text/plain; charset=utf-8',    body: PLAIN_MD, headStatus: 405 },
    '/imgdata':    { ct: 'image/png',                    body: PIC_PNG },
    '/pic.png':    { ct: 'image/png',                    body: PIC_PNG },
    '/data.json':  { ct: 'application/json',             body: JSON.stringify({ name: 'qr-tool', version: 15, tags: ['md', 'json'], nested: { ok: true, items: [1, 2, 3] } }) },
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const route = routes[req.url.split('?')[0]];
      if (!route) { res.writeHead(404); res.end('not found'); return; }
      if (req.method === 'HEAD') {
        const st = route.headStatus || 200;
        res.writeHead(st, { 'Content-Type': route.ct });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': route.ct });
      res.end(route.body);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !extra ? '' : '  —— ' + extra}`);
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  const executablePath = CHROMIUM_CANDIDATES.find(p => fs.existsSync(p));
  if (!executablePath) { console.log('FAIL  未找到 Chromium/Chrome'); process.exit(1); }
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const { server, port: srvPort } = await startServer();
  const SRV = `http://127.0.0.1:${srvPort}`;

  const browser = await puppeteer.launch({
    executablePath,
    headless: true,   // 新无头模式，支持加载扩展
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  try {
    // 等扩展 Service Worker 出现，拿到扩展 ID
    const swTarget = await browser.waitForTarget(
      t => t.type() === 'service_worker' && t.url().startsWith('chrome-extension://'),
      { timeout: 15000 }
    );
    const extId = new URL(swTarget.url()).host;
    console.log(`扩展已加载: ${extId}  (${path.basename(executablePath)})`);

    // 保活页：避免测试中途所有标签页关闭导致无头浏览器会话退出
    const keeper = await browser.newPage();
    keeper.goto('about:blank').catch(() => {});

    // 拦截：只允许 localhost 样例与扩展页，杜绝碰真实服务器
    const guard = (page) => {
      page.setRequestInterception(true);
      page.on('request', (req) => {
        const u = new URL(req.url());
        const host = u.hostname;
        if (u.protocol === 'chrome-extension:' || u.protocol === 'file:' || host === '127.0.0.1' || host === 'localhost' || u.protocol === 'data:') {
          req.continue();
        } else {
          req.abort();
        }
      });
      return page;
    };

    // ---------- 一、查看器渲染 ----------
    // 绝对地址（file:）直接用，否则拼样例服务前缀
    const vUrl = (p) => `chrome-extension://${extId}/markdown/viewer.html?url=${
      encodeURIComponent(/^file:/i.test(p) ? p : SRV + p)
    }`;

    const v1 = guard(await browser.newPage());
    await v1.setViewport({ width: 1600, height: 1000 });
    await v1.goto(vUrl('/doc.md'), { waitUntil: 'domcontentloaded' });
    await v1.waitForSelector('#content h1', { timeout: 8000 });
    const d = await v1.evaluate(() => ({
      h1: document.querySelector('#content h1')?.textContent || '',
      h2Ids: [...document.querySelectorAll('h2[id]')].map(h => h.id),
      hljsBlock: !!document.querySelector('#content pre code.hljs'),
      hljsToken: !!document.querySelector('#content pre code.hljs .hljs-keyword, #content pre code.hljs .hljs-string, #content pre code.hljs .hljs-comment, #content pre code.hljs .hljs-title'),
      table: !!document.querySelector('#content table'),
      taskItem: !!document.querySelector('#content li.task-list-item input[type="checkbox"]'),
      quote: !!document.querySelector('#content blockquote'),
      // marked 会把 href 里的中文百分号编码，解码后比较
      anchorLink: [...document.querySelectorAll('#content a')].some(a => {
        const h = a.getAttribute('href') || '';
        return h.startsWith('#') && decodeURIComponent(h) === '#安装';
      }),
      anchorTarget: !!document.getElementById('安装'),
      extLinkBlank: (document.querySelector('#content a[href^="https://example.com"]') || {}).target === '_blank',
      metaCount: document.getElementById('meta-count')?.textContent || '',
      sourceUrl: document.getElementById('meta-url')?.textContent || '',
    }));
    check('viewer: 标题渲染 (text/markdown)', d.h1.includes('测试文档'));
    check('viewer: 标题锚点 ID 生成', d.h2Ids.includes('功能特性') && d.h2Ids.includes('安装'));
    check('viewer: 代码块语法高亮', d.hljsBlock && d.hljsToken);
    check('viewer: 表格渲染', d.table);
    check('viewer: 任务列表复选框', d.taskItem);
    check('viewer: 引用块渲染', d.quote);
    check('viewer: 页内锚点链接保留', d.anchorLink && d.anchorTarget);
    check('viewer: 外部链接新窗口打开', d.extLinkBlank);
    check('viewer: 统计条/源地址', d.metaCount.includes('字符') && d.sourceUrl === SRV + '/doc.md');
    // 相对路径图片按源地址解析并可加载
    const imgOk = await v1.waitForFunction(
      () => { const i = document.querySelector('#content img[src*="/pic.png"]'); return i && i.complete && i.naturalWidth > 0; },
      { timeout: 8000 }
    ).then(() => true).catch(() => false);
    check('viewer: 相对路径图片解析+加载', imgOk);
    const tocV = await v1.evaluate(() => ({
      visible: !!document.getElementById('qrmd-toc') && !document.getElementById('qrmd-toc').classList.contains('qrmd-toc-hidden'),
      links: document.querySelectorAll('#qrmd-toc .qrmd-toc-list a').length,
    }));
    check('viewer: 左侧大纲出现（宽屏默认展开）', tocV.visible && tocV.links === 4, JSON.stringify(tocV));
    await v1.screenshot({ path: path.join(OUT_DIR, 'viewer-doc.png') });
    await v1.close();

    // text/plain 嗅探命中后在 viewer 正常渲染
    const v2 = guard(await browser.newPage());
    await v2.goto(vUrl('/plainmd'), { waitUntil: 'domcontentloaded' });
    const okPlain = await v2.waitForSelector('#content h1', { timeout: 8000 }).then(() => true).catch(() => false);
    check('viewer: text/plain 内容正常渲染', okPlain);
    await v2.close();

    // HTML 地址 → 提示条 + 强制渲染
    const v3 = guard(await browser.newPage());
    await v3.goto(vUrl('/page.html'), { waitUntil: 'domcontentloaded' });
    const noticeShown = await v3.waitForSelector('#notice.info #force-btn', { timeout: 8000 }).then(() => true).catch(() => false);
    check('viewer: HTML 地址出提示条', noticeShown);
    if (noticeShown) {
      await Promise.all([
        v3.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 8000 }),
        v3.click('#force-btn'),
      ]);
      const forced = await v3.waitForFunction(
        () => document.getElementById('content') && document.getElementById('content').children.length > 0,
        { timeout: 8000 }
      ).then(() => true).catch(() => false);
      check('viewer: 强制渲染有输出', forced);
    }
    await v3.close();

    // ---------- 二、popup 检测 ----------
    const popupUrl = (p) => `chrome-extension://${extId}/popup/popup.html?_testUrl=${encodeURIComponent(SRV + p)}`;
    // 纯页面内函数：横幅是否可见（waitForFunction / evaluate 共用）
    const bannerVisibleFn = () => {
      const b = document.getElementById('md-banner');
      return !!b && b.style.display !== 'none' && b.style.display !== '';
    };

    // .md 后缀 → 横幅（不发请求）
    const p1 = guard(await browser.newPage());
    await p1.goto(popupUrl('/doc.md'), { waitUntil: 'domcontentloaded' });
    const okP1 = await p1.waitForFunction(bannerVisibleFn, { timeout: 8000, polling: 200 }).then(() => true).catch(() => false);
    check('popup: .md 后缀出横幅', okP1);
    await p1.screenshot({ path: path.join(OUT_DIR, 'popup-md-banner.png') });
    await p1.close();

    // text/plain + Markdown 内容 → 嗅探出横幅
    const p2 = guard(await browser.newPage());
    await p2.goto(popupUrl('/plainmd'), { waitUntil: 'domcontentloaded' });
    const okP2 = await p2.waitForFunction(bannerVisibleFn, { timeout: 8000, polling: 200 }).then(() => true).catch(() => false);
    check('popup: text/plain 嗅探出横幅', okP2);
    await p2.close();

    // text/plain 纯日志 → 不出横幅
    const p3 = guard(await browser.newPage());
    await p3.goto(popupUrl('/plainlog'), { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    check('popup: 纯日志不出横幅', !(await p3.evaluate(bannerVisibleFn)));
    await p3.close();

    // HEAD 405 → 兜底 GET 嗅探出横幅
    const p4 = guard(await browser.newPage());
    await p4.goto(popupUrl('/head405'), { waitUntil: 'domcontentloaded' });
    const okP4 = await p4.waitForFunction(bannerVisibleFn, { timeout: 8000, polling: 200 }).then(() => true).catch(() => false);
    check('popup: HEAD 被拒(405)时兜底嗅探出横幅', okP4);
    await p4.close();

    // text/html → 不出横幅
    const p5 = guard(await browser.newPage());
    await p5.goto(popupUrl('/page.html'), { waitUntil: 'domcontentloaded' });
    await sleep(2500);
    check('popup: 普通网页不出横幅', !(await p5.evaluate(bannerVisibleFn)));
    await p5.close();

    // octet-stream → 不出横幅
    const p6 = guard(await browser.newPage());
    await p6.goto(popupUrl('/doc.bin'), { waitUntil: 'domcontentloaded' }).catch(() => {});
    await sleep(2500);
    check('popup: 未知二进制不出横幅', !(await p6.evaluate(bannerVisibleFn)));
    await p6.close();

    // 图片回归：无后缀 image/png → 自动切图片 Tab（原有行为不回归）
    const p7 = guard(await browser.newPage());
    await p7.goto(popupUrl('/imgdata'), { waitUntil: 'domcontentloaded' });
    const okP7 = await p7.waitForFunction(
      () => document.body.classList.contains('compact'),
      { timeout: 8000, polling: 200 }
    ).then(() => true).catch(() => false);
    check('popup: 图片 URL 仍自动切图片 Tab（回归）', okP7);
    await p7.close();

    // ---------- 三、本地 file:// 支持 ----------
    const localMdPath = path.join(OUT_DIR, 'local-sample.md');
    fs.writeFileSync(localMdPath, '# 本地文件测试\n\n- 应该能渲染\n\n这是 **加粗** 文本。\n');
    const fileMdUrl = 'file://' + localMdPath;
    const localTxtPath = path.join(OUT_DIR, 'local-sample.txt');
    fs.writeFileSync(localTxtPath, 'local text tab for url visibility test');

    // 3.1 tabs 权限：扩展页里能读到 file:// 标签页的 URL（修复"本地文件连 URL 都读不到"）
    // 用一个扩展页作探针（扩展页有 chrome.tabs API），先开探针页，再让 file:// 标签页成为活动标签
    const probePage = guard(await browser.newPage());
    await probePage.goto(`chrome-extension://${extId}/markdown/viewer.html`, { waitUntil: 'domcontentloaded' });
    const fileTab = await browser.newPage();
    await fileTab.goto('file://' + localTxtPath, { waitUntil: 'load' }).catch(() => {});
    await fileTab.bringToFront();
    await sleep(500);
    const queriedUrl = await probePage.evaluate(async () => {
      const t = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return t && t.length ? (t[0].url || '(empty)') : '(no tab)';
    });
    check('popup: file:// 标签页 URL 可读取（tabs 权限）', queriedUrl === 'file://' + localTxtPath, 'got: ' + queriedUrl);
    await fileTab.close();
    await probePage.close();

    // 3.2 popup 横幅：file:// 的 .md 地址 → 横幅
    const p8 = guard(await browser.newPage());
    await p8.goto(`chrome-extension://${extId}/popup/popup.html?_testUrl=${encodeURIComponent(fileMdUrl)}`, { waitUntil: 'domcontentloaded' });
    const okP8 = await p8.waitForFunction(bannerVisibleFn, { timeout: 8000, polling: 200 }).then(() => true).catch(() => false);
    check('popup: 本地 .md 出横幅', okP8);
    await p8.close();

    // 3.3 viewer 读取本地文件：渲染成功，或出权限引导（取决于文件访问开关状态）
    const v4 = guard(await browser.newPage());
    await v4.goto(vUrl(fileMdUrl), { waitUntil: 'domcontentloaded' });
    const fileState = await v4.waitForFunction(() => {
      if (document.querySelector('#content h1')) return 'rendered';
      if (document.getElementById('open-ext-btn')) return 'notice';
      return null;
    }, { timeout: 8000, polling: 200 }).then(h => h.jsonValue()).catch(() => 'timeout');
    check('viewer: 本地文件渲染成功或出权限引导', fileState === 'rendered' || fileState === 'notice', 'state=' + fileState);
    console.log(`  ℹ️ 本地文件实际结果: ${fileState}（"notice"= 需用户开一次文件访问权限）`);
    await v4.screenshot({ path: path.join(OUT_DIR, 'viewer-local-file.png') });
    await v4.close();

    // ---------- 四、页面内自动渲染（content-md + md-auto）----------
    // 4.1 .md 地址：打开页面直接渲染，无需点扩展
    const c1 = guard(await browser.newPage());
    await c1.setViewport({ width: 1600, height: 1000 });
    await c1.goto(SRV + '/doc.md', { waitUntil: 'load' });
    await c1.waitForSelector('#qrmd-view h1', { timeout: 10000 });
    const st1 = await c1.evaluate(() => ({
      origHidden: document.getElementById('qrmd-original').style.display === 'none',
      barBtns: !!document.getElementById('qrmd-btn-view') && !!document.getElementById('qrmd-btn-orig'),
      hljs: !!document.querySelector('#qrmd-view pre code.hljs'),
      table: !!document.querySelector('#qrmd-view table'),
      headingId: !!document.getElementById('安装'),
    }));
    check('页面内: .md 打开即渲染', true);
    check('页面内: 原内容收起 + 顶栏切换条', st1.origHidden && st1.barBtns);
    check('页面内: 代码高亮 + 表格 + 锚点', st1.hljs && st1.table && st1.headingId);
    await c1.screenshot({ path: path.join(OUT_DIR, 'inpage-md.png') });

    // 一键切回原文，再切回渲染（可往返）
    await c1.click('#qrmd-btn-orig');
    await sleep(300);
    const st2 = await c1.evaluate(() => ({
      origShown: document.getElementById('qrmd-original').style.display !== 'none',
      viewHidden: document.getElementById('qrmd-view').style.display === 'none',
    }));
    check('页面内: 一键切回原始内容', st2.origShown && st2.viewHidden);
    await c1.click('#qrmd-btn-view');
    await sleep(300);
    const st3 = await c1.evaluate(() => document.getElementById('qrmd-view').style.display !== 'none');
    check('页面内: 再切回渲染视图', st3);

    // 左侧大纲：出现、条目数、点击跳转、收起/展开
    const tocSt = await c1.evaluate(() => ({
      visible: !!document.getElementById('qrmd-toc') && !document.getElementById('qrmd-toc').classList.contains('qrmd-toc-hidden'),
      links: document.querySelectorAll('#qrmd-toc .qrmd-toc-list a').length,
      tabHidden: document.getElementById('qrmd-toc-tab').classList.contains('qrmd-toc-hidden'),
    }));
    check('大纲: 宽屏默认展开且条目数正确', tocSt.visible && tocSt.links === 4 && tocSt.tabHidden, JSON.stringify(tocSt));
    await c1.evaluate(() => {
      const link = [...document.querySelectorAll('#qrmd-toc .qrmd-toc-list a')].find(a => a.textContent === '安装');
      link.click();
    });
    await sleep(900);
    check('大纲: 点击条目滚动到章节', await c1.evaluate(() => window.scrollY > 100));
    await c1.click('#qrmd-toc .qrmd-toc-fold');
    await sleep(200);
    const folded = await c1.evaluate(() => ({
      panelHidden: document.getElementById('qrmd-toc').classList.contains('qrmd-toc-hidden'),
      tabShown: !document.getElementById('qrmd-toc-tab').classList.contains('qrmd-toc-hidden'),
    }));
    check('大纲: 可收起为左边缘标签', folded.panelHidden && folded.tabShown);
    await c1.click('#qrmd-toc-tab');
    await sleep(200);
    check('大纲: 点标签再展开', await c1.evaluate(() =>
      !document.getElementById('qrmd-toc').classList.contains('qrmd-toc-hidden')));
    await c1.close();

    // 窄屏默认收起
    const c7 = guard(await browser.newPage());
    await c7.setViewport({ width: 1000, height: 900 });
    await c7.goto(SRV + '/doc.md', { waitUntil: 'load' });
    await c7.waitForSelector('#qrmd-view h1', { timeout: 10000 });
    await sleep(300);
    const narrow = await c7.evaluate(() => ({
      panelHidden: document.getElementById('qrmd-toc').classList.contains('qrmd-toc-hidden'),
      tabShown: !document.getElementById('qrmd-toc-tab').classList.contains('qrmd-toc-hidden'),
    }));
    check('大纲: 窄屏默认收起为标签', narrow.panelHidden && narrow.tabShown);
    await c7.close();

    // 4.2 text/plain 嗅探命中 → 也自动渲染
    const c2 = guard(await browser.newPage());
    await c2.goto(SRV + '/plainmd', { waitUntil: 'load' });
    const okC2 = await c2.waitForSelector('#qrmd-view h1', { timeout: 10000 }).then(() => true).catch(() => false);
    check('页面内: text/plain 嗅探命中自动渲染', okC2);
    await c2.close();

    // 4.3 纯日志 text/plain → 不渲染
    const c3 = guard(await browser.newPage());
    await c3.goto(SRV + '/plainlog', { waitUntil: 'load' });
    await sleep(2000);
    check('页面内: 纯日志不渲染', !(await c3.evaluate(() => !!document.getElementById('qrmd-view'))));
    await c3.close();

    // 4.4 普通网页 → 不渲染
    const c4 = guard(await browser.newPage());
    await c4.goto(SRV + '/page.html', { waitUntil: 'load' });
    await sleep(1500);
    check('页面内: 普通网页不渲染', !(await c4.evaluate(() => !!document.getElementById('qrmd-view'))));
    await c4.close();

    // 4.5 JSON 响应 → 自动格式化
    const c5 = guard(await browser.newPage());
    await c5.goto(SRV + '/data.json', { waitUntil: 'load' });
    await c5.waitForSelector('#qrmd-view pre code', { timeout: 10000 });
    const st5 = await c5.evaluate(() => ({
      label: (document.querySelector('#qrmd-bar .qrmd-title') || {}).textContent || '',
      pretty: (document.querySelector('#qrmd-view pre code').textContent || '').includes('\n  '),
      hljs: !!document.querySelector('#qrmd-view pre code .hljs-key, #qrmd-view pre code .hljs-string'),
    }));
    check('页面内: JSON 自动格式化 + 高亮', st5.label.includes('JSON') && st5.pretty && st5.hljs);
    await c5.screenshot({ path: path.join(OUT_DIR, 'inpage-json.png') });
    await c5.close();

    // 4.6 本地 file:// md → 页面内自动渲染（依赖文件访问权限，未开时内容脚本不运行）
    const c6 = guard(await browser.newPage());
    await c6.goto(fileMdUrl, { waitUntil: 'load' }).catch(() => {});
    const okC6 = await c6.waitForSelector('#qrmd-view h1', { timeout: 8000 }).then(() => true).catch(() => false);
    check('页面内: 本地 file:// md 自动渲染', okC6);
    if (okC6) await c6.screenshot({ path: path.join(OUT_DIR, 'inpage-local-file.png') });
    await c6.close();
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  const failed = results.filter(r => !r.ok);
  console.log(`\n===== ${results.length - failed.length}/${results.length} 通过 =====`);
  console.log(`截图: ${OUT_DIR}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error('测试执行失败:', e); process.exit(1); });
