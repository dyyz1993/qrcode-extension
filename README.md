# QR Code Tool

[![GitHub release](https://img.shields.io/github/v/release/dyyz1993/qrcode-extension)](https://github.com/dyyz1993/qrcode-extension/releases)
[![Build & Package](https://img.shields.io/github/actions/workflow/status/dyyz1993/qrcode-extension/package.yml)](https://github.com/dyyz1993/qrcode-extension/actions/workflows/package.yml)

一款 Chrome 扩展 + 轻量 Go 服务的组合工具：**二维码生成 / 解析** + **文本转短链二维码**。

粘贴任意文本 → 自动转成短链二维码 → 手机扫码打开页面 → 一键复制全文。

---

## ✨ 功能特性

### 🔗 链接 / 文本 → 二维码（本地生成）

点击工具栏图标，弹窗提供三个 Tab：

- **🔗 链接 Tab**：显示当前页 URL 的二维码，可手动输入任意 URL/文本，回车刷新
- **📝 文本 Tab**：粘贴长文本 → 调用远程服务转短链 → 生成**短链二维码**
  - 手机扫码后打开 HTML 页面，展示完整文本
  - 右上角「📋 复制」按钮，一键复制全文
  - 内容保留 7 天，自动清理
  - 回车直接生成 / Shift+Enter 换行 / 或点「🔲 生成二维码」按钮
  - 服务端不可达时自动降级为本地编码（依然可用，二维码较密）
- **📷 图片 Tab**：上传图片 → 短链二维码 → 手机扫码看图
  - 支持选择文件 / 拖拽 / Ctrl+V 粘贴截图
  - 在文本框粘贴图片也会自动切到此 Tab
  - 手机扫码打开图片页，右上角「💾 保存」可下载，长按图片可存相册
  - 支持 PNG/JPEG/GIF/WebP/BMP，单图上限 20MB
  - 7 天后自动清理

### 📷 网页图片 → 扫码看图（右键）

- 在网页图片上右键 → **「📷 此图传到服务器生成二维码」**
- 利用扩展的 SW fetch 绕过 CORS 和多数防盗链（请求带着页面 Cookie/Referer）
- 对服务器来说请求就像来自当前浏览器，大多数图床都能抓到
- 防盗链特别严格的图可能仍抓不到，会有清晰错误提示

### 📎 任意文件 → 扫码下载（APK/zip/pdf/exe 等）

- 点扩展图标 → **「📎 文件」Tab** → 选择本地文件或拖拽
- 文件信息卡显示文件名、大小、按扩展名的图标
- 单文件上限 **200MB**
- 手机扫码打开文件展示页：
  - 看到文件名、大小、MIME 类型
  - **视频/音频直接在线播放**（`<video>`/`<audio>` 内嵌播放器，流式拉取支持拖进度条），按钮变「⬇️ 保存到手机」；MKV/AVI 等浏览器不支持的格式仍可下载观看
  - 其他文件：大「⬇️ 下载文件」按钮（强制 attachment，浏览器不会尝试打开）
  - 中文文件名按 RFC 5987 编码，下载后文件名正确
- 7 天后自动清理

**设计原则**：扩展只做"上传入口 + 生成二维码"，不参与下载。手机扫码后直接跟服务端通信，浏览器根据 Content-Type 自动决定下载行为。**不会拦截**用户在浏览器里的下载操作。

### 📖 Markdown / JSON 自动渲染（页面内，无需点扩展）

打开 Markdown 或 JSON 内容页时**直接在页面内自动渲染**，页面顶部有常驻切换条，一键在「渲染视图 ⇄ 原始内容」间切换，全程不需要点扩展图标。

- **Markdown**：`text/markdown`、`.md` 等后缀纯文本页、`text/plain` 内容嗅探命中即渲染（代码围栏单独认定、其余特征 ≥2 种、HTML 排除，日志/网页不会误触）
- **JSON**：`application/json` 或可解析的纯文本 JSON → 自动缩进 + 语法高亮
- **切换条**：渲染视图 ⇄ 原始内容随时往返，原内容节点原样保存、完整还原
- **左侧大纲**：渲染视图带可折叠标题大纲（层级缩进、点击跳转、滚动高亮当前章节），「«」收起为左边缘标签，宽屏默认展开、窄屏收起，切原文自动隐藏
- marked + DOMPurify 消毒 + highlight.js 高亮 + 标题锚点 + 相对路径转绝对 + 外链新窗口
- 本地 `file://` 页面同样生效（需开「允许访问文件网址」让内容脚本运行）
- 也可点扩展图标走 popup 横幅 → 在新标签页打开独立查看器（内容脚本未运行时的兜底）

### 📖 Markdown 一键渲染（查看器）

当前打开的地址是 Markdown 内容时（**不管本地还是网络地址，只要响应 Content-Type 是 Markdown**），点扩展图标会在「🔗 链接」Tab 显示识别横幅，点 **「📖 渲染查看」** 在新标签页渲染出排版好的文档。

- **自动识别**：
  - URL 后缀 `.md` / `.markdown` / `.mdown` / `.mkd` → 直接识别，不发请求
  - 其余地址 → Content-Type 探测：含 `markdown` 即识别；`text/plain` 取前 8KB 嗅探内容；`text/html` 跳过
  - HEAD 被拒时兜底 GET 嗅探；嗅探需命中多种 Markdown 特征（代码围栏单独即可），日志/JSON 等不会误报
- **渲染查看器**：marked 解析 + DOMPurify 消毒（防 XSS）+ highlight.js 语法高亮，GitHub 风格排版，支持表格/代码块/任务列表/图片
- 标题自动生成锚点 ID，文档内 `#锚点` 链接可跳转；相对路径的链接和图片自动按源地址转绝对路径，链接新窗口打开
- 支持「📋 复制原文」「🔗 打开原地址」，地址返回 HTML 时（如 GitHub blob 页）可强制渲染
- **本地 `file://` 的 md 文件同样支持**：manifest 带 `tabs` 权限可读取本地文件页 URL；首次读取文件内容需在 chrome://extensions 开启「允许访问文件网址」，未开启时查看器会出引导页一键跳转
- 附带 Chromium 自动化测试套件（`test/`，23 个用例），改动能自动回归验证

### 🖼️ 解析图片中的二维码

- 右键网页中的 `<img>` 图片 → **"解析图片中的二维码"**
- 支持跨域图片（Service Worker 直接 fetch，绕过 CORS）

### 🟦 解析 Canvas 中的二维码

- 右键 Canvas 元素 → **"解析 Canvas 中的二维码"**
- 适用于动态生成的二维码

### 🔗 右键快捷生成

| 右键位置 | 功能 |
|---------|------|
| 链接上 | 为该链接生成二维码 |
| 选中的文字 | 为选中文本生成二维码 |
| 页面空白处 | 为当前页面生成二维码 |

---

## 📦 安装扩展

### 方法一：从 Release 安装（推荐）

1. 前往 [Releases](https://github.com/dyyz1993/qrcode-extension/releases) 下载最新 `.zip`
2. 解压到本地
3. 打开 Chrome → `chrome://extensions/`
4. 开启 **开发者模式**（右上角）
5. **加载已解压的扩展程序** → 选择解压后的文件夹

> ⚠️ 注意：要让「📝 文本」Tab 的短链功能可用，需要自行部署服务端（见下方）。
> 不部署也能用——会自动降级为本地编码原始文本。

---

## 🖥️ 部署远程短链服务（可选）

「📝 文本」Tab 的短链功能依赖一个轻量 Go 服务。部署后才能生成短链二维码。

### 前置要求

- 一台公网服务器（Linux）
- 本地安装 [Go 1.21+](https://go.dev/dl/)

### 一键部署

```bash
cd server
./deploy.sh              # 交叉编译 + 上传 + pm2 重启
```

首次部署后注册路由（以 [shanbox](https://github.com/) 网关为例）：

```bash
ssh your-host '/root/scripts/manage-route.sh add qrcode 3031 public'
```

### 配置

部署后修改两处保持一致：

1. **服务端** `server/ecosystem.config.cjs` —— `PORT` / `AUTH_TOKEN` / `BASE_URL`
2. **扩展端** `extension/config.js` —— `BASE_URL` / `AUTH_TOKEN`（必须与服务端一致）

```js
// extension/config.js
window.QR_CONFIG = {
  BASE_URL: 'https://your-domain.com',
  AUTH_TOKEN: 'your-secret-token'
};
```

详见 [`AGENTS.md`](AGENTS.md)。

---

## 🚀 使用指南

### 文本转短链二维码

1. 点工具栏图标 → 切到「📝 文本」Tab
2. 粘贴任意文本（支持多行，Shift+Enter 换行）
3. **回车** 或点「🔲 生成二维码」
4. 用手机扫码 → 打开页面 → 右上角「📋 复制」→ 全文已复制

### 链接转二维码

1. 点工具栏图标 → 「🔗 链接」Tab
2. 默认显示当前页 URL 的二维码
3. 在输入框修改内容 → 回车刷新

### 解析二维码

- **图片**：右键网页图片 → "解析图片中的二维码"
- **Canvas**：右键 Canvas 元素 → "解析 Canvas 中的二维码"
- 结果浮层支持复制内容 / 打开链接 / 生成二维码

---

## 🛠️ 技术栈

**扩展（`extension/`）**
- Manifest V3 + Service Worker
- OffscreenCanvas + jsQR（二维码解码）
- qrcode-generator（二维码生成）

**服务端（`server/`）**
- Go 标准库（`net/http` + `encoding/json` + `crypto/rand`）—— 零第三方依赖
- JSON 文件存储 + 原子写入
- pm2 进程守护
- ~5MB 静态二进制，~4MB 内存占用

---

## 📁 项目结构

```
qrcode-extension/
├── extension/                  # Chrome 扩展（MV3）
│   ├── manifest.json
│   ├── background.js           # Service Worker（菜单、解码、生成）
│   ├── content.js              # Content Script（捕获图片/Canvas）
│   ├── config.js               # 远程服务配置（BASE_URL + AUTH_TOKEN）
│   ├── result.html             # 结果浮层 fallback 页
│   ├── popup/                  # 工具栏弹窗（Tab: 链接 / 文本）
│   ├── lib/                    # jsQR.js + qrcode.min.js
│   └── icons/
│
├── server/                     # Go 远程短链服务
│   ├── main.go                 # 单文件 HTTP 服务
│   ├── deploy.sh               # 一键编译+部署
│   ├── ecosystem.config.cjs    # pm2 配置
│   └── .env.example
│
├── .github/workflows/package.yml   # CI/CD（自动打包 extension/）
├── AGENTS.md                    # AI Agent 指南
├── CHANGELOG.md
└── LICENSE
```

---

## 🤝 贡献

欢迎提交 Issue 和 Pull Request。

## 📄 开源协议

[MIT License](LICENSE)

## 🙏 致谢

- [jsQR](https://github.com/cozmo/jsQR) — 纯 JavaScript 二维码解码库
- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) — 二维码生成库
