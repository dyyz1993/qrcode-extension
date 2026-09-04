// 页面内自动渲染的引导脚本（隔离世界，document_end 运行）
// 命中"可能是 Markdown/JSON 内容页"时，把主世界渲染器 md-auto.js 注入页面；
// 其余页面零开销直接退出。lib 与 md-auto.js 通过 web_accessible_resources 暴露。
(() => {
  const ct = (document.contentType || '').toLowerCase();
  const path = location.pathname || '';
  const hit = /\.(md|markdown|mdown|mkd|json|txt)$/i.test(path)
    || ct.includes('markdown')
    || ct.includes('json')
    || ct.includes('text/plain');
  if (!hit) return;

  const s = document.createElement('script');
  s.src = chrome.runtime.getURL('md-auto.js');
  s.dataset.extUrl = chrome.runtime.getURL('');
  (document.head || document.documentElement).appendChild(s);
  s.onload = () => s.remove();
})();
