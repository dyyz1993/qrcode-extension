// 页面内自动渲染 Markdown / JSON（主世界运行，由 content-md.js 注入）
// 识别命中后直接在页面内渲染，顶部常驻切换条可在「渲染视图 ⇄ 原始内容」间切换。
// 判定规则与 popup.js 保持一致；lib（marked/DOMPurify/hljs）按需动态加载。
(() => {
  if (window.__qrMdAuto) return;
  window.__qrMdAuto = true;

  const MD_EXT = /\.(md|markdown|mdown|mkd)$/i;
  const MAX_RENDER_CHARS = 2000000;  // 超大文本不自动渲染，避免卡页面

  const ct = (document.contentType || '').toLowerCase();
  const plain = ct.includes('text/plain') || ct.includes('text/markdown');
  const extUrl = (document.currentScript && document.currentScript.dataset && document.currentScript.dataset.extUrl) || '';

  function bodyText() { return document.body ? document.body.innerText : ''; }

  // looksLikeMarkdown —— 与 popup.js 同一套判定
  function looksLikeMarkdown(text) {
    if (!text || text.length < 30) return false;
    if (/<(!doctype|html|head|body)[\s>]/i.test(text.slice(0, 512))) return false;
    if (/^```/m.test(text)) return true;
    const signals = [
      /^#{1,6}\s+\S/m,
      /^[ \t]*[-*+]\s+\S/m,
      /^[ \t]*\d+\.\s+\S/m,
      /\[[^\]]+\]\([^)]+\)/,
      /^[ \t]*>[ \t]+\S/m,
      /\*\*[^*\n]+\*\*/,
      /^\|.+\|/m,
    ];
    let n = 0;
    for (const re of signals) {
      if (re.test(text)) n++;
      if (n >= 2) return true;
    }
    return false;
  }

  function detectMode() {
    if (ct.includes('json')) return 'json';
    if (ct.includes('markdown')) return 'markdown';
    if (MD_EXT.test(location.pathname) && plain) return 'markdown';
    if (plain) {
      const t = bodyText();
      if (looksLikeMarkdown(t)) return 'markdown';
      const s = t.trim();
      if (s.length > 1 && /^[[{]/.test(s) && /[\]}]$/.test(s)) {
        try { JSON.parse(s); return 'json'; } catch {}
      }
    }
    return null;
  }

  const mode = detectMode();
  if (!mode) return;
  const rawText = bodyText();
  if (!rawText || rawText.length > MAX_RENDER_CHARS) return;
  if (!document.body || !document.head) return;

  // ====== 收起原内容（节点原样保存，可完整还原）======
  const origBox = document.createElement('div');
  origBox.id = 'qrmd-original';
  origBox.style.display = 'none';
  while (document.body.firstChild) origBox.appendChild(document.body.firstChild);

  // ====== 样式（全部以 qrmd 前缀隔离，不影响页面）======
  const style = document.createElement('style');
  style.textContent = `
#qrmd-bar{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;
  display:flex;align-items:center;gap:8px;padding:6px 10px;background:rgba(255,255,255,.97);
  border:1px solid #d0d7de;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.14);
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;font-size:13px}
#qrmd-bar .qrmd-title{color:#656d76;padding:0 4px;white-space:nowrap}
.qrmd-btn{border:1px solid #d0d7de;background:#fff;color:#24292f;border-radius:6px;
  padding:5px 12px;font-size:12px;cursor:pointer;font-family:inherit;transition:background .15s}
.qrmd-btn:hover{background:#f6f8fa}
.qrmd-btn.active{background:#4a90d9;border-color:#4a90d9;color:#fff}
#qrmd-original{padding-top:60px}
#qrmd-view{max-width:880px;margin:64px auto 48px;padding:36px 44px;background:#fff;
  border:1px solid #eaeef2;border-radius:10px;color:#1f2328;font-size:15px;line-height:1.7;
  font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans','PingFang SC','Microsoft YaHei',sans-serif;
  word-wrap:break-word}
#qrmd-view h1,#qrmd-view h2,#qrmd-view h3,#qrmd-view h4,#qrmd-view h5,#qrmd-view h6{margin:24px 0 16px;font-weight:600;line-height:1.3;scroll-margin-top:76px}
#qrmd-view h1{font-size:1.9em;padding-bottom:.3em;border-bottom:1px solid #eaeef2}
#qrmd-view h2{font-size:1.45em;padding-bottom:.3em;border-bottom:1px solid #eaeef2}
#qrmd-view h3{font-size:1.22em}
#qrmd-view h4{font-size:1em}
#qrmd-view h1:first-child,#qrmd-view h2:first-child,#qrmd-view p:first-child{margin-top:0}
#qrmd-view p{margin:0 0 16px}
#qrmd-view a{color:#0969da;text-decoration:none}
#qrmd-view a:hover{text-decoration:underline}
#qrmd-view ul,#qrmd-view ol{margin:0 0 16px;padding-left:2em}
#qrmd-view li{margin:4px 0}
#qrmd-view li.qrmd-task{list-style:none;margin-left:-1.4em}
#qrmd-view li.qrmd-task input[type="checkbox"]{margin-right:6px}
#qrmd-view blockquote{margin:0 0 16px;padding:0 1em;color:#656d76;border-left:4px solid #d0d7de;background:#f6f8fa;border-radius:0 6px 6px 0}
#qrmd-view code{font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:85%;padding:.2em .4em;background:#f6f8fa;border-radius:6px}
#qrmd-view pre{margin:0 0 16px;padding:16px;background:#f6f8fa;border:1px solid #eaeef2;border-radius:8px;overflow-x:auto;line-height:1.5}
#qrmd-view pre code{padding:0;background:transparent;border:0;font-size:100%}
#qrmd-view pre code.hljs{padding:0;background:transparent;overflow-x:visible}
#qrmd-view table{margin:0 0 16px;border-collapse:collapse;display:block;overflow-x:auto;max-width:100%}
#qrmd-view th,#qrmd-view td{padding:6px 14px;border:1px solid #d0d7de}
#qrmd-view th{font-weight:600;background:#f6f8fa}
#qrmd-view tr:nth-child(2n){background:#f6f8fa}
#qrmd-view hr{height:1px;margin:24px 0;border:0;background:#eaeef2}
#qrmd-view img{max-width:100%;border-radius:6px}
/* highlight.js GitHub 浅色主题（精简内嵌） */
#qrmd-view .hljs-comment,#qrmd-view .hljs-quote{color:#6a737d;font-style:italic}
#qrmd-view .hljs-keyword,#qrmd-view .hljs-selector-tag,#qrmd-view .hljs-deletion{color:#d73a49}
#qrmd-view .hljs-string,#qrmd-view .hljs-regexp,#qrmd-view .hljs-addition,#qrmd-view .hljs-meta{color:#032f62}
#qrmd-view .hljs-number,#qrmd-view .hljs-literal,#qrmd-view .hljs-attr,#qrmd-view .hljs-variable,#qrmd-view .hljs-template-variable{color:#005cc5}
#qrmd-view .hljs-built_in,#qrmd-view .hljs-builtin-name{color:#e36209}
#qrmd-view .hljs-title,#qrmd-view .hljs-function .hljs-title,#qrmd-view .hljs-title.function_{color:#6f42c1}
#qrmd-view .hljs-type,#qrmd-view .hljs-class .hljs-title,#qrmd-view .hljs-title.class_{color:#22863a}
#qrmd-view .hljs-section{color:#005cc5;font-weight:bold}
#qrmd-view .hljs-emphasis{font-style:italic}
#qrmd-view .hljs-strong{font-weight:bold}
#qrmd-view .hljs-link{text-decoration:underline}`;
  document.head.appendChild(style);

  // ====== 顶栏切换条 ======
  const bar = document.createElement('div');
  bar.id = 'qrmd-bar';
  const modeLabel = mode === 'json' ? '🧩 JSON 自动格式化' : '📝 Markdown 自动渲染';
  bar.innerHTML = `<span class="qrmd-title">${modeLabel}</span>` +
    `<button type="button" class="qrmd-btn" id="qrmd-btn-view">${mode === 'json' ? '格式化视图' : '渲染视图'}</button>` +
    `<button type="button" class="qrmd-btn" id="qrmd-btn-orig">原始内容</button>`;

  const view = document.createElement('div');
  view.id = 'qrmd-view';
  let toc = null;  // 左侧大纲（lib/toc.js，渲染后挂载）

  function setMode(showRendered) {
    view.style.display = showRendered ? '' : 'none';
    origBox.style.display = showRendered ? 'none' : '';
    bar.querySelector('#qrmd-btn-view').classList.toggle('active', showRendered);
    bar.querySelector('#qrmd-btn-orig').classList.toggle('active', !showRendered);
    if (toc) toc.setVisible(showRendered);  // 原始内容模式下隐藏大纲
    window.scrollTo(0, 0);
  }
  bar.querySelector('#qrmd-btn-view').addEventListener('click', () => setMode(true));
  bar.querySelector('#qrmd-btn-orig').addEventListener('click', () => setMode(false));

  document.body.appendChild(origBox);
  document.body.appendChild(view);
  document.body.appendChild(bar);
  setMode(true);

  // ====== 加载渲染库（marked → DOMPurify → hljs）======
  function loadLib(rel) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = extUrl + rel;
      s.onload = () => res();
      s.onerror = () => rej(new Error('加载失败: ' + rel));
      document.head.appendChild(s);
    });
  }

  function renderMarkdown() {
    const html = marked.parse(rawText, { gfm: true, breaks: false });
    view.innerHTML = DOMPurify.sanitize(html);

    view.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href') || '';
      if (href.startsWith('#')) return;  // 页内锚点（下方有标题 ID）
      try { a.href = new URL(href, location.href).href; } catch {}
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
    view.querySelectorAll('img[src]').forEach(img => {
      try { img.src = new URL(img.getAttribute('src'), location.href).href; } catch {}
      img.loading = 'lazy';
    });
    view.querySelectorAll('li > input[type="checkbox"]').forEach(inp => {
      inp.disabled = true;
      if (inp.parentElement) inp.parentElement.classList.add('qrmd-task');
    });
    const used = new Set();
    view.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(h => {
      let slug = (h.textContent || '').toLowerCase().trim()
        .replace(/[^\w\u4e00-\u9fa5\s-]/g, '').replace(/\s+/g, '-') || 'section';
      let id = slug, i = 1;
      while (used.has(id)) id = slug + '-' + (i++);
      used.add(id);
      h.id = id;
    });
    view.querySelectorAll('pre code').forEach(b => { try { hljs.highlightElement(b); } catch {} });
  }

  function renderJson() {
    let obj = null;
    try { obj = JSON.parse(rawText); } catch {}
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-json';
    code.textContent = JSON.stringify(obj, null, 2);
    pre.appendChild(code);
    view.appendChild(pre);
    try { hljs.highlightElement(code); } catch {}
  }

  (async () => {
    try {
      await loadLib('lib/marked.min.js');
      await loadLib('lib/purify.min.js');
      await loadLib('lib/highlight.min.js');
      await loadLib('lib/toc.js');
    } catch (e) {
      view.textContent = '⚠️ 渲染组件加载失败，请点顶部「原始内容」查看';
      return;
    }
    if (mode === 'json') renderJson();
    else {
      renderMarkdown();
      try { toc = window.QrToc && window.QrToc.mount(view); } catch {}  // 左侧大纲
      if (toc) toc.setVisible(true);
    }
  })();
})();
