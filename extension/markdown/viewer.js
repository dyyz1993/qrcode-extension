// Markdown 查看器 —— 从 URL 抓取 Markdown 内容并渲染
// 用法: viewer.html?url=<encoded>&tabId=<optional>&force=1
// - url    必填，原始 Markdown 地址（http/https/file）
// - tabId  可选，来源标签页。fetch 失败时（如 file:// 未授权）退回从页面读文本
// - force  可选，地址返回 HTML 时强制按 Markdown 渲染

document.addEventListener('DOMContentLoaded', () => {
  const params = new URLSearchParams(location.search);
  const srcUrl = params.get('url') || '';
  const srcTabId = parseInt(params.get('tabId') || '', 10);
  const forceRender = params.get('force') === '1';

  const titleEl = document.getElementById('doc-title');
  const metaUrlEl = document.getElementById('meta-url');
  const metaCountEl = document.getElementById('meta-count');
  const noticeEl = document.getElementById('notice');
  const contentEl = document.getElementById('content');
  const copyBtn = document.getElementById('copy-btn');
  const sourceLink = document.getElementById('source-link');

  let rawText = '';  // 保留原文给「复制」按钮

  // ====== 初始化页面框架 ======
  function setPageTitle(url) {
    let name = 'Markdown 文档';
    try {
      const p = new URL(url).pathname;
      const last = p.split('/').pop();
      if (last) name = decodeURIComponent(last);
    } catch {}
    titleEl.textContent = name;
    document.title = name + ' - Markdown 渲染';
    metaUrlEl.textContent = url;
    sourceLink.href = url;
  }

  function showLoading() {
    contentEl.className = 'markdown-body loading';
    contentEl.textContent = '⏳ 正在获取内容...';
  }

  function showNotice(type, html) {
    noticeEl.style.display = 'block';
    noticeEl.className = 'notice ' + type;
    noticeEl.innerHTML = html;
  }

  function showError(msg) {
    contentEl.className = 'markdown-body loading';
    contentEl.textContent = '';
    showNotice('error', `❌ 获取失败：${escapeHtml(msg)}<br>
      <span style="font-size:12px;">可尝试直接打开原地址确认内容是否可访问。</span>`);
  }

  function escapeHtml(t) {
    return String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // 本地文件（file://）读取失败时的权限引导：一键打开本扩展的管理页
  function showFilePermissionNotice(err) {
    contentEl.className = 'markdown-body loading';
    contentEl.textContent = '';
    showNotice('error',
      `❌ 无法读取本地文件${err ? '（' + escapeHtml(err.message) + '）' : ''}<br><br>
      读取本地 Markdown 需要开启一次文件访问权限：<br>
      1. 点下方按钮打开扩展管理页<br>
      2. 找到 <b>QR Code Tool</b> → 点「详情」→ 打开「<b>允许访问文件网址</b>」开关<br>
      3. 回到原页面，重新点「📖 渲染查看」<br>
      <button id="open-ext-btn">⚙️ 打开扩展管理页</button>`);
    document.getElementById('open-ext-btn').onclick = () => {
      chrome.tabs.create({ url: 'chrome://extensions/?id=' + chrome.runtime.id });
    };
  }

  // ====== 内容获取 ======
  const FETCH_TIMEOUT_MS = 15000;  // 挂起的地址不让查看器永远转圈

  async function fetchContent() {
    const resp = await fetch(srcUrl, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    const ct = (resp.headers.get('Content-Type') || '').toLowerCase();
    // 返回的是网页而不是原始 Markdown（如 GitHub blob 页），提示可强制渲染
    if (ct.includes('text/html') && !forceRender) {
      showNotice('info',
        `ℹ️ 该地址返回的是网页（HTML），不是原始 Markdown。<br>
        <button id="force-btn">仍按 Markdown 强制渲染</button>`);
      document.getElementById('force-btn').onclick = () => {
        params.set('force', '1');
        location.search = params.toString();
      };
      throw new Error('SKIP_RENDER');
    }
    return await resp.text();
  }

  // fetch 失败时的兜底：从来源标签页读取渲染后的文本（file:// 未开文件访问权限等场景）
  async function fetchFromTab() {
    if (!Number.isInteger(srcTabId) || srcTabId <= 0) return null;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: srcTabId },
        func: () => (document.body ? document.body.innerText : '')
      });
      const text = results && results[0] && results[0].result;
      return text || null;
    } catch {
      return null;
    }
  }

  // ====== 渲染 ======
  function render(text) {
    rawText = text;
    const html = marked.parse(text, { gfm: true, breaks: false });
    contentEl.className = 'markdown-body';
    contentEl.innerHTML = DOMPurify.sanitize(html);

    postProcess();
    metaCountEl.textContent =
      `${text.length.toLocaleString()} 字符 · ${text.split('\n').length.toLocaleString()} 行`;
  }

  // 相对路径转绝对路径、链接新窗口打开、任务列表样式、标题锚点、代码高亮
  function postProcess() {
    contentEl.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      if (href.startsWith('#')) return;  // 页内锚点（配合下方标题 ID）
      try { a.href = new URL(href, srcUrl).href; } catch {}
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });

    contentEl.querySelectorAll('img[src]').forEach(img => {
      try { img.src = new URL(img.getAttribute('src'), srcUrl).href; } catch {}
      img.loading = 'lazy';
      img.addEventListener('error', () => img.classList.add('img-broken'));
    });

    contentEl.querySelectorAll('li > input[type="checkbox"]').forEach(inp => {
      inp.disabled = true;
      if (inp.parentElement) inp.parentElement.classList.add('task-list-item');
    });

    assignHeadingIds();
    highlightCode();

    // 左侧大纲（标题 ≥2 时出现；宽屏默认展开）
    if (window.QrToc) {
      try { window.QrToc.mount(contentEl); } catch {}
    }
  }

  // 给标题生成 GitHub 风格的 slug ID，让文档内的 #锚点链接可用
  function assignHeadingIds() {
    const used = new Set();
    contentEl.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(h => {
      let slug = (h.textContent || '').toLowerCase().trim()
        .replace(/[^\w\u4e00-\u9fa5\s-]/g, '')
        .replace(/\s+/g, '-');
      if (!slug) slug = 'section';
      let id = slug;
      let i = 1;
      while (used.has(id)) id = slug + '-' + (i++);
      used.add(id);
      h.id = id;
    });
  }

  // 代码块语法高亮（highlight.js 常用语言包，高亮失败不影响展示）
  function highlightCode() {
    if (typeof hljs !== 'object' || !hljs) return;
    contentEl.querySelectorAll('pre code').forEach(block => {
      try { hljs.highlightElement(block); } catch {}
    });
  }

  // ====== 复制原文 ======
  copyBtn.addEventListener('click', async () => {
    if (!rawText) return;
    const done = () => {
      const old = copyBtn.textContent;
      copyBtn.textContent = '✅ 已复制';
      setTimeout(() => { copyBtn.textContent = old; }, 1500);
    };
    try {
      await navigator.clipboard.writeText(rawText);
      done();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = rawText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    }
  });

  // ====== 主流程 ======
  if (!srcUrl || !/^(https?|file):\/\//i.test(srcUrl)) {
    showError('缺少有效的 url 参数');
    return;
  }
  setPageTitle(srcUrl);
  showLoading();

  (async () => {
    let text = null;
    let err = null;
    try {
      text = await fetchContent();
    } catch (e) {
      if (e.message === 'SKIP_RENDER') return;  // 已展示提示条
      err = e;
      text = await fetchFromTab();
    }
    if (text) {
      render(text);
    } else if (/^file:/i.test(srcUrl)) {
      // 本地文件读取失败：fetch 和脚本注入都被 Chrome 拦截 = 未开「允许访问文件网址」
      showFilePermissionNotice(err);
    } else {
      showError(err ? err.message : '内容为空');
    }
  })();
});
