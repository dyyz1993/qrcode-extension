// 左侧大纲（Markdown 标题导航）：层级缩进、点击跳转、滚动高亮、可折叠
// 用法: const toc = QrToc.mount(container, opts)
//   container  渲染容器（内含 h1-h6，需已生成锚点 id）
//   opts.isVisible  可选，() => bool，返回 false 时面板与标签都隐藏（如切到原始内容模式）
// 返回 { setVisible } 或 null（标题不足时不出大纲）
(function () {
  const STYLE_ID = 'qrmd-toc-style';

  const CSS = `
#qrmd-toc{position:fixed;left:16px;top:84px;z-index:2147483000;width:236px;max-height:calc(100vh - 150px);
  display:flex;flex-direction:column;background:rgba(255,255,255,.97);border:1px solid #d0d7de;border-radius:10px;
  box-shadow:0 4px 16px rgba(0,0,0,.10);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;
  font-size:12px;color:#1f2328;overflow:hidden}
#qrmd-toc.qrmd-toc-hidden{display:none}
#qrmd-toc .qrmd-toc-head{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid #eaeef2;flex-shrink:0}
#qrmd-toc .qrmd-toc-head b{font-size:12px;color:#57606a;font-weight:600}
#qrmd-toc .qrmd-toc-fold{border:none;background:none;cursor:pointer;color:#656d76;font-size:14px;line-height:1;padding:2px 6px;border-radius:4px}
#qrmd-toc .qrmd-toc-fold:hover{background:#f6f8fa;color:#1f2328}
#qrmd-toc .qrmd-toc-list{overflow-y:auto;padding:8px 6px 10px;scrollbar-width:thin}
#qrmd-toc .qrmd-toc-list a{display:block;color:#57606a;text-decoration:none;padding:3px 8px;border-radius:6px;line-height:1.45;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#qrmd-toc .qrmd-toc-list a:hover{background:#f6f8fa;color:#1f2328}
#qrmd-toc .qrmd-toc-list a.qrmd-toc-active{background:#eaf2ff;color:#1f66d0;font-weight:600}
#qrmd-toc-tab{position:fixed;left:0;top:96px;z-index:2147483000;border:1px solid #d0d7de;border-left:none;
  background:rgba(255,255,255,.97);color:#57606a;border-radius:0 8px 8px 0;padding:8px 9px;cursor:pointer;
  font-size:12px;font-family:inherit;box-shadow:2px 2px 10px rgba(0,0,0,.08)}
#qrmd-toc-tab:hover{color:#1f2328;background:#f6f8fa}
#qrmd-toc-tab.qrmd-toc-hidden{display:none}`;

  function ensureStyle(doc) {
    if (doc.getElementById(STYLE_ID)) return;
    const st = doc.createElement('style');
    st.id = STYLE_ID;
    st.textContent = CSS;
    doc.head.appendChild(st);
  }

  function mount(container, opts) {
    opts = opts || {};
    const doc = container.ownerDocument || document;
    const win = doc.defaultView || window;
    const headings = container.querySelectorAll('h1,h2,h3,h4,h5,h6');
    if (headings.length < 2) return null;
    ensureStyle(doc);

    // ===== 面板与列表 =====
    const panel = doc.createElement('div');
    panel.id = 'qrmd-toc';
    const head = doc.createElement('div');
    head.className = 'qrmd-toc-head';
    head.innerHTML = '<b>大纲</b>';
    const fold = doc.createElement('button');
    fold.type = 'button';
    fold.className = 'qrmd-toc-fold';
    fold.title = '收起大纲';
    fold.textContent = '«';
    head.appendChild(fold);
    const list = doc.createElement('div');
    list.className = 'qrmd-toc-list';
    panel.appendChild(head);
    panel.appendChild(list);

    const links = [];
    headings.forEach(h => {
      const level = parseInt(h.tagName[1], 10);
      const a = doc.createElement('a');
      a.href = '#' + h.id;
      a.textContent = h.textContent || '(无标题)';
      a.style.paddingLeft = (8 + (level - 1) * 12) + 'px';
      if (level === 1) a.style.fontWeight = '600';
      a.addEventListener('click', (e) => {
        e.preventDefault();
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
        setActive(a);
      });
      a.__target = h;
      list.appendChild(a);
      links.push(a);
    });

    // ===== 收起后的左边缘小标签 =====
    const tab = doc.createElement('button');
    tab.type = 'button';
    tab.id = 'qrmd-toc-tab';
    tab.title = '展开大纲';
    tab.textContent = '☰ 大纲';

    let expanded = win.innerWidth >= 1400;  // 宽屏默认展开，窄屏默认收起
    let sectionVisible = true;              // 调用方控制（如原始内容模式下隐藏）

    function apply() {
      const show = sectionVisible && expanded;
      panel.classList.toggle('qrmd-toc-hidden', !show);
      tab.classList.toggle('qrmd-toc-hidden', !(sectionVisible && !expanded));
    }
    fold.addEventListener('click', () => { expanded = false; apply(); });
    tab.addEventListener('click', () => { expanded = true; apply(); });

    // ===== 滚动高亮当前章节 =====
    function setActive(link) {
      links.forEach(l => l.classList.toggle('qrmd-toc-active', l === link));
    }
    let ticking = false;
    function onScroll() {
      if (ticking) return;
      ticking = true;
      win.requestAnimationFrame(() => {
        ticking = false;
        if (!(sectionVisible && expanded)) return;
        let current = links[0] || null;
        for (const l of links) {
          const top = l.__target.getBoundingClientRect().top + (win.scrollY || win.pageYOffset || 0);
          if (top <= (win.scrollY || 0) + 110) current = l;
          else break;
        }
        if (current) setActive(current);
      });
    }
    win.addEventListener('scroll', onScroll, { passive: true });

    (doc.body || doc.documentElement).appendChild(panel);
    (doc.body || doc.documentElement).appendChild(tab);
    apply();
    onScroll();

    return {
      setVisible(v) { sectionVisible = !!v; apply(); }
    };
  }

  window.QrToc = { mount };
})();
