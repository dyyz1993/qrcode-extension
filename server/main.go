// Package main: qrcode-server
// 一个极简的短链服务：接收文本 -> 存 JSON -> 返回短码 -> /s/:code 展示页面
// 零第三方依赖，只用标准库。7 天过期自动清理。
package main

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// ===== 配置（通过环境变量注入）=====

var (
	port      = envOrDefault("PORT", "3031")
	authToken = envOrDefault("AUTH_TOKEN", "")
	dataDir   = envOrDefault("DATA_DIR", "./data")
	dataFile  = "" // 在 main 里初始化
	baseURL   = envOrDefault("BASE_URL", "") // e.g. https://qrcode.shanbox.19930810.xyz
)

func envOrDefault(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// ===== 数据模型 =====

type Link struct {
	Content  string    `json:"content"`            // 文本内容（kind=text）
	Kind     string    `json:"kind,omitempty"`     // "text" | "image" | "file"（空 = text）
	MIME     string    `json:"mime,omitempty"`     // 图片/文件 MIME
	Size     int64     `json:"size,omitempty"`     // 图片/文件字节数
	Filename string    `json:"filename,omitempty"` // 原始文件名（kind=file）
	Created  time.Time `json:"created"`
	Expires  time.Time `json:"expires"`
}

type Store struct {
	mu   sync.RWMutex
	data map[string]Link
}

func newStore() *Store {
	return &Store{data: make(map[string]Link)}
}

// ===== 全局存储 =====

var store = newStore()

// ===== 持久化 =====

func loadFromDisk() {
	dataFile = filepath.Join(dataDir, "links.json")
	store.mu.Lock()
	defer store.mu.Unlock()

	b, err := os.ReadFile(dataFile)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[WARN] 读取数据文件失败: %v", err)
		}
		return // 文件不存在是正常的
	}
	if err := json.Unmarshal(b, &store.data); err != nil {
		log.Printf("[WARN] 解析数据文件失败: %v，将从头开始", err)
		store.data = make(map[string]Link)
	}
	log.Printf("[INFO] 已加载 %d 条记录", len(store.data))
}

// save 把内存数据整体写入磁盘（数据量小，整体覆盖可接受）
func save() error {
	store.mu.RLock()
	defer store.mu.RUnlock()
	b, err := json.MarshalIndent(store.data, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dataDir, 0755); err != nil {
		return err
	}
	tmp := dataFile + ".tmp"
	if err := os.WriteFile(tmp, b, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, dataFile) // 原子替换
}

// ===== 过期清理 =====

func pruneExpired() int {
	store.mu.Lock()
	// 先在锁内收集要删的文件清单，文件 IO 放到锁外做
	type toRemove struct {
		code string
		link Link
	}
	var files []toRemove
	now := time.Now()
	removed := 0
	for code, link := range store.data {
		if now.After(link.Expires) {
			if link.Kind == "image" || link.Kind == "file" {
				files = append(files, toRemove{code, link})
			}
			delete(store.data, code)
			removed++
		}
	}
	store.mu.Unlock()
	for _, f := range files {
		removeLinkFile(f.link, f.code)
	}
	if removed > 0 {
		log.Printf("[INFO] 清理了 %d 条过期记录（其中文件 %d）", removed, len(files))
	}
	return removed
}

func startPruneLoop() {
	go func() {
		// 启动时先清一遍
		removed := pruneExpired()
		if removed > 0 {
			_ = save()
		}
		// 每小时清一次
		ticker := time.NewTicker(time.Hour)
		defer ticker.Stop()
		for range ticker.C {
			if pruneExpired() > 0 {
				_ = save()
			}
		}
	}()
}

// ===== 短码生成 =====

const codeAlphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
const codeLen = 6

// genCode 生成 6 位 base62 短码，碰撞则重试最多 5 次
func genCode() string {
	for attempt := 0; attempt < 5; attempt++ {
		buf := make([]byte, codeLen)
		randBytes := make([]byte, codeLen)
		if _, err := rand.Read(randBytes); err != nil {
			continue
		}
		for i := 0; i < codeLen; i++ {
			buf[i] = codeAlphabet[int(randBytes[i])%len(codeAlphabet)]
		}
		code := string(buf)
		store.mu.RLock()
		_, exists := store.data[code]
		store.mu.RUnlock()
		if !exists {
			return code
		}
	}
	// 极端情况：重试都碰撞，用时间戳兜底
	return fmt.Sprintf("%x", time.Now().UnixNano())[0:6]
}

// ===== 频率限制（内存，每 IP 每分钟 N 次）=====

var (
	rateMu    sync.Mutex
	rateMap   = make(map[string][]time.Time)
	rateLimit = 10 // 每 IP 每分钟
)

func rateAllow(ip string) bool {
	rateMu.Lock()
	defer rateMu.Unlock()
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	hits := rateMap[ip]
	// 清掉一分钟外的
	pruned := hits[:0]
	for _, t := range hits {
		if t.After(cutoff) {
			pruned = append(pruned, t)
		}
	}
	if len(pruned) >= rateLimit {
		rateMap[ip] = pruned
		return false
	}
	pruned = append(pruned, now)
	rateMap[ip] = pruned
	return true
}

// ===== HTTP 中间件 =====

func clientIP(r *http.Request) string {
	// 优先取 X-Forwarded-For（经 shanbox 代理时）
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		return strings.TrimSpace(strings.Split(xff, ",")[0])
	}
	// 去掉端口
	idx := strings.LastIndex(r.RemoteAddr, ":")
	if idx > 0 {
		return r.RemoteAddr[:idx]
	}
	return r.RemoteAddr
}

// ===== 路由处理 =====

const maxContentLen = 64 * 1024    // 文本上限 64KB
const maxImageSize = 20 * 1024 * 1024 // 图片上限 20MB（海报/手机原图场景）
const imageRateLimit = 5            // 图片上传每 IP 每分钟 5 次（省磁盘）
const maxFileSize = 200 * 1024 * 1024 // 通用文件上限 200MB
const fileRateLimit = 3              // 文件上传每 IP 每分钟 3 次（更省磁盘）

// mimeToExt 把 MIME 类型映射成文件扩展名
func mimeToExt(mime string) string {
	switch mime {
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/bmp":
		return ".bmp"
	default:
		return ".bin"
	}
}

// imagePath 返回图片在磁盘上的绝对路径
func imagePath(code, mime string) string {
	return filepath.Join(dataDir, "images", code+mimeToExt(mime))
}

// isImageMIME 判断是否为支持的图片类型
func isImageMIME(mime string) bool {
	switch mime {
	case "image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp", "image/bmp":
		return true
	}
	return false
}

// removeImageFile 删除图片文件（忽略错误，文件可能已不存在）
func removeImageFile(code, mime string) {
	if mime == "" {
		return
	}
	// 兜底：尝试所有可能的扩展名（万一 MIME 变过）
	for _, ext := range []string{mimeToExt(mime), ".jpg", ".png", ".gif", ".webp", ".bmp", ".bin"} {
		p := filepath.Join(dataDir, "images", code+ext)
		if _, err := os.Stat(p); err == nil {
			os.Remove(p)
		}
	}
}

// imageRateAllow 图片上传频率限制（独立计数，避免和文本混）
var (
	imageRateMu  sync.Mutex
	imageRateMap = make(map[string][]time.Time)
)

func imageRateAllow(ip string) bool {
	imageRateMu.Lock()
	defer imageRateMu.Unlock()
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	hits := imageRateMap[ip]
	pruned := hits[:0]
	for _, t := range hits {
		if t.After(cutoff) {
			pruned = append(pruned, t)
		}
	}
	if len(pruned) >= imageRateLimit {
		imageRateMap[ip] = pruned
		return false
	}
	pruned = append(pruned, now)
	imageRateMap[ip] = pruned
	return true
}

// ===== 通用文件（kind=file）相关 =====

// extFromFilename 从文件名取扩展名，兜底用 MIME 推导
func extFromFilename(filename, mime string) string {
	filename = filepath.Base(filename)
	if idx := strings.LastIndex(filename, "."); idx >= 0 {
		ext := filename[idx:]
		// 避免拿到 ".." 或只有 "."
		if len(ext) > 1 && len(ext) <= 16 {
			return strings.ToLower(ext)
		}
	}
	return mimeToExt(mime)
}

// filePath 返回通用文件在磁盘上的绝对路径（独立目录 data/files/）
func filePath(code, filename, mime string) string {
	return filepath.Join(dataDir, "files", code+extFromFilename(filename, mime))
}

// removeFileByExt 删除指定 code + ext 的文件（忽略错误）
func removeFileByExt(code, ext string) {
	p := filepath.Join(dataDir, "files", code+ext)
	if _, err := os.Stat(p); err == nil {
		os.Remove(p)
	}
}

// removeLinkFile 按 Kind 删除对应的二进制文件（统一入口，给 pruneExpired 用）
func removeLinkFile(link Link, code string) {
	switch link.Kind {
	case "image":
		removeImageFile(code, link.MIME)
	case "file":
		// 兜底：尝试文件名扩展名 + 常见扩展名
		removeFileByExt(code, extFromFilename(link.Filename, link.MIME))
		for _, ext := range []string{".apk", ".zip", ".pdf", ".exe", ".dmg", ".bin"} {
			removeFileByExt(code, ext)
		}
	}
}

// fileRateAllow 文件上传频率限制（独立计数）
var (
	fileRateMu  sync.Mutex
	fileRateMap = make(map[string][]time.Time)
)

func fileRateAllow(ip string) bool {
	fileRateMu.Lock()
	defer fileRateMu.Unlock()
	now := time.Now()
	cutoff := now.Add(-time.Minute)
	hits := fileRateMap[ip]
	pruned := hits[:0]
	for _, t := range hits {
		if t.After(cutoff) {
			pruned = append(pruned, t)
		}
	}
	if len(pruned) >= fileRateLimit {
		fileRateMap[ip] = pruned
		return false
	}
	pruned = append(pruned, now)
	fileRateMap[ip] = pruned
	return true
}

// sanitizeFilename 清理文件名里的危险字符（防路径穿越 + 防头部注入）
func sanitizeFilename(name string) string {
	name = filepath.Base(name) // 去掉任何路径
	name = strings.ReplaceAll(name, "\x00", "")
	if name == "" || name == "." || name == "/" {
		name = "file"
	}
	return name
}

// contentDisposition 生成符合 RFC 5987 的 Content-Disposition 头（支持中文）
func contentDisposition(filename string) string {
	filename = sanitizeFilename(filename)
	// ASCII fallback：转义双引号 + 去掉控制字符
	ascii := strings.Map(func(r rune) rune {
		if r < 32 || r > 126 {
			return '_'
		}
		return r
	}, filename)
	ascii = strings.ReplaceAll(ascii, `"`, `\"`)
	// RFC 5987 encoded version（支持 UTF-8）
	encoded := url.PathEscape(filename)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, ascii, encoded)
}

// POST /api/shorten
func handleShorten(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")

	ip := clientIP(r)

	// 鉴权
	if authToken != "" {
		provided := r.Header.Get("X-Auth-Token")
		if provided != authToken {
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
	}

	// 频率限制
	if !rateAllow(ip) {
		writeJSON(w, 429, map[string]any{"error": "rate_limited", "message": "请求太频繁，请稍后再试"})
		return
	}

	// 只接受 POST
	if r.Method != http.MethodPost {
		writeJSON(w, 405, map[string]any{"error": "method_not_allowed"})
		return
	}

	// 读 body
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxContentLen+1024))
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": "body_too_large", "message": "内容过长（上限 64KB）"})
		return
	}

	var req struct {
		Content string `json:"content"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, 400, map[string]any{"error": "bad_json", "message": err.Error()})
		return
	}

	content := strings.TrimSpace(req.Content)
	if content == "" {
		writeJSON(w, 400, map[string]any{"error": "empty_content"})
		return
	}
	if len(content) > maxContentLen {
		writeJSON(w, 400, map[string]any{"error": "content_too_long", "message": "内容过长（上限 64KB）"})
		return
	}

	// 生成短码并存
	code := genCode()
	now := time.Now()
	link := Link{
		Content: content,
		Created: now,
		Expires: now.Add(7 * 24 * time.Hour),
	}
	store.mu.Lock()
	store.data[code] = link
	store.mu.Unlock()

	if err := save(); err != nil {
		log.Printf("[ERROR] 保存失败: %v", err)
		writeJSON(w, 500, map[string]any{"error": "persist_failed"})
		return
	}

	shortURL := buildShortURL(code)
	log.Printf("[INFO] 创建短链 code=%s ip=%s len=%d", code, ip, len(content))
	writeJSON(w, 200, map[string]any{
		"code": code,
		"url":  shortURL,
	})
}

func buildShortURL(code string) string {
	if baseURL != "" {
		return strings.TrimRight(baseURL, "/") + "/s/" + code
	}
	return "/s/" + code
}

// POST /api/upload —— multipart 图片上传
func handleUpload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")

	ip := clientIP(r)

	// 鉴权（拒绝路径先读掉 body 再回 401：提前断连会让 nginx 写管道断裂报 502，客户端只能看到 backend unreachable）
	if authToken != "" {
		if r.Header.Get("X-Auth-Token") != authToken {
			io.Copy(io.Discard, io.LimitReader(r.Body, 256<<20))
			writeJSON(w, 401, map[string]any{"error": "unauthorized"})
			return
		}
	}

	if r.Method != http.MethodPost {
		io.Copy(io.Discard, io.LimitReader(r.Body, 256<<20))
		writeJSON(w, 405, map[string]any{"error": "method_not_allowed"})
		return
	}

	// 先解析小部分（拿 kind 字段），再决定 MaxBytesReader 上限
	// 注意：multipart 的字段顺序不保证，所以这里先限制 1MB 读 kind，后面再放宽
	// 简化做法：直接按 query 参数判 kind，避免双阶段解析
	isFile := r.URL.Query().Get("kind") == "file"

	var maxSize int64
	var rateName string
		if isFile {
			maxSize = maxFileSize
			rateName = "文件"
			if !fileRateAllow(ip) {
				io.Copy(io.Discard, io.LimitReader(r.Body, 256<<20))
				writeJSON(w, 429, map[string]any{"error": "rate_limited", "message": "上传太频繁，请稍后再试"})
				return
			}
		} else {
			maxSize = maxImageSize
			rateName = "图片"
			if !imageRateAllow(ip) {
				io.Copy(io.Discard, io.LimitReader(r.Body, 256<<20))
				writeJSON(w, 429, map[string]any{"error": "rate_limited", "message": "上传太频繁，请稍后再试"})
				return
			}
		}

	// 限制整体请求体大小（保留底层引用：拒绝路径要把剩余 body 读完再断，
	// 否则提前断连会让 nginx 写管道断裂报 502，客户端只能看到 backend unreachable）
	origBody := r.Body
	r.Body = http.MaxBytesReader(w, r.Body, maxSize+1024)
	// ParseMultipartForm 的 maxMemory 是内存缓冲上限，超过部分会写临时文件
	if err := r.ParseMultipartForm(32 << 20); err != nil {
		io.Copy(io.Discard, io.LimitReader(origBody, 256<<20))
		writeJSON(w, 400, map[string]any{"error": "parse_failed", "message": rateName + "解析失败或过大（上限 " + humanSize(maxSize) + "）：" + err.Error()})
		return
	}

	// 接受字段名 "image" 或 "file"
	file, header, err := r.FormFile("image")
	if err != nil {
		file, header, err = r.FormFile("file")
	}
	if err != nil {
		writeJSON(w, 400, map[string]any{"error": "no_file", "message": "未找到 image/file 字段：" + err.Error()})
		return
	}
	defer file.Close()

	if header.Size > maxSize {
		writeJSON(w, 400, map[string]any{"error": "too_large", "message": rateName + "过大（上限 " + humanSize(maxSize) + "）"})
		return
	}

	// 嗅探真实 MIME：读前 512 字节
	head := make([]byte, 512)
	n, _ := file.Read(head)
	head = head[:n]
	mime := http.DetectContentType(head)
	// 拨回开头
	if seeker, ok := file.(io.Seeker); ok {
		seeker.Seek(0, io.SeekStart)
	}

	if !isFile {
		// 图片模式：必须是支持的图片类型
		if !isImageMIME(mime) {
			writeJSON(w, 400, map[string]any{"error": "not_image", "message": "不支持的图片类型：" + mime})
			return
		}
	}

	// 生成短码 + 决定存储目录和路径
	code := genCode()
	var dir, finalPath string
	if isFile {
		dir = filepath.Join(dataDir, "files")
		finalPath = filePath(code, header.Filename, mime)
	} else {
		dir = filepath.Join(dataDir, "images")
		finalPath = imagePath(code, mime)
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		writeJSON(w, 500, map[string]any{"error": "mkdir_failed"})
		return
	}

	// 原子写入
	tmpPath := finalPath + ".tmp"
	out, err := os.Create(tmpPath)
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": "create_failed"})
		return
	}
	written, err := io.Copy(out, file)
	out.Close()
	if err != nil {
		os.Remove(tmpPath)
		writeJSON(w, 500, map[string]any{"error": "write_failed"})
		return
	}
	if err := os.Rename(tmpPath, finalPath); err != nil {
		os.Remove(tmpPath)
		writeJSON(w, 500, map[string]any{"error": "rename_failed"})
		return
	}

	// 存元数据
	now := time.Now()
	kind := "image"
	if isFile {
		kind = "file"
	}
	link := Link{
		Kind:     kind,
		MIME:     mime,
		Size:     written,
		Filename: sanitizeFilename(header.Filename),
		Created:  now,
		Expires:  now.Add(7 * 24 * time.Hour),
	}
	store.mu.Lock()
	store.data[code] = link
	store.mu.Unlock()

	if err := save(); err != nil {
		removeLinkFile(link, code)
		log.Printf("[ERROR] 保存元数据失败: %v", err)
		writeJSON(w, 500, map[string]any{"error": "persist_failed"})
		return
	}

	shortURL := buildShortURL(code)
	resp := map[string]any{
		"code": code,
		"url":  shortURL,
		"size": written,
		"mime": mime,
	}
	if isFile {
		resp["filename"] = link.Filename
		log.Printf("[INFO] 上传文件 code=%s ip=%s name=%s mime=%s size=%d", code, ip, link.Filename, mime, written)
	} else {
		log.Printf("[INFO] 上传图片 code=%s ip=%s mime=%s size=%d", code, ip, mime, written)
	}
	writeJSON(w, 200, resp)
}

// humanSize 把字节数格式化成人类可读（用于错误消息）
func humanSize(b int64) string {
	if b >= 1024*1024 {
		return fmt.Sprintf("%dMB", b/1024/1024)
	}
	if b >= 1024 {
		return fmt.Sprintf("%dKB", b/1024)
	}
	return fmt.Sprintf("%dB", b)
}

// GET /img/:code -> 返回原始图片二进制
func handleImg(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimPrefix(r.URL.Path, "/img/")
	if code == "" || len(code) > 16 || !isValidCode(code) {
		http.NotFound(w, r)
		return
	}

	store.mu.RLock()
	link, ok := store.data[code]
	store.mu.RUnlock()

	if !ok || link.Kind != "image" {
		http.NotFound(w, r)
		return
	}

	if time.Now().After(link.Expires) {
		// 惰性清理
		store.mu.Lock()
		delete(store.data, code)
		store.mu.Unlock()
		removeLinkFile(link, code)
		_ = save()
		http.NotFound(w, r)
		return
	}

	p := imagePath(code, link.MIME)
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	w.Header().Set("Content-Type", link.MIME)
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", link.Size))
	io.Copy(w, f)
}

// GET /f/:code -> 返回通用文件二进制（强制下载，流式输出）
func handleFile(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimPrefix(r.URL.Path, "/f/")
	if code == "" || len(code) > 16 || !isValidCode(code) {
		http.NotFound(w, r)
		return
	}

	store.mu.RLock()
	link, ok := store.data[code]
	store.mu.RUnlock()

	if !ok || link.Kind != "file" {
		http.NotFound(w, r)
		return
	}

	if time.Now().After(link.Expires) {
		store.mu.Lock()
		delete(store.data, code)
		store.mu.Unlock()
		removeLinkFile(link, code)
		_ = save()
		http.NotFound(w, r)
		return
	}

	p := filePath(code, link.Filename, link.MIME)
	f, err := os.Open(p)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	// 音视频走在线播放落地页（<video>/<audio> 拉流用 ?raw=1，下载按钮用 ?dl=1）
	if isPlayableMIME(link.MIME) && r.URL.Query().Get("raw") != "1" && r.URL.Query().Get("dl") != "1" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write([]byte(mediaPage(link.Filename, link.MIME, link.Size, code)))
		return
	}

	w.Header().Set("Content-Type", link.MIME)
	if r.URL.Query().Get("raw") == "1" {
		// inline 流：不设 attachment；ServeContent 原生支持 Range，手机拖进度条才不会从头缓冲
		w.Header().Set("Cache-Control", "public, max-age=3600")
		http.ServeContent(w, r, link.Filename, link.Created, f)
		return
	}

	// 强制下载（attachment），文件名按 RFC 5987 编码支持中文
	w.Header().Set("Content-Disposition", contentDisposition(link.Filename))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", link.Size))
	w.Header().Set("Cache-Control", "public, max-age=3600")
	io.Copy(w, f)
}

// isPlayableMIME 判断是否走在线播放落地页（浏览器原生能播的类型）
func isPlayableMIME(mime string) bool {
	return strings.HasPrefix(mime, "video/") || strings.HasPrefix(mime, "audio/")
}

// mediaPage 音视频落地页：在线播放 + 保存按钮（移动端优先）
func mediaPage(filename, mime string, size int64, code string) string {
	mediaTag := `<video controls playsinline preload="metadata" src="/f/` + code + `?raw=1" style="width:100%;border-radius:10px;background:#000;max-height:70vh"></video>`
	if strings.HasPrefix(mime, "audio/") {
		mediaTag = `<audio controls preload="metadata" src="/f/` + code + `?raw=1" style="width:100%;margin:10px 0"></audio>`
	}
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>扫码内容</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f5f7;color:#1a1a1a;padding:20px;min-height:100vh}
.wrap{max-width:640px;margin:0 auto;background:#fff;border-radius:16px;padding:20px;box-shadow:0 1px 4px rgba(0,0,0,.06)}
h1{font-size:17px;word-break:break-all;line-height:1.4}
.meta{font-size:13px;color:#86868b;margin:8px 0 14px}
.btn{display:block;text-align:center;background:#0a84ff;color:#fff;text-decoration:none;font-size:16px;font-weight:600;padding:13px;border-radius:12px;margin-top:14px}
.hint{font-size:12px;color:#86868b;margin-top:12px;line-height:1.5}
</style>
</head>
<body>
<div class="wrap">
  <h1>` + html.EscapeString(filename) + `</h1>
  <div class="meta">` + humanSize(size) + ` · ` + html.EscapeString(mime) + ` · 内容保留 7 天</div>
  ` + mediaTag + `
  <a class="btn" href="/f/` + code + `?dl=1">保存到手机</a>
  <div class="hint">若无法在线播放（如 MKV、AVI 等格式），请点上方按钮下载后观看。</div>
</div>
</body>
</html>`
}

// GET /s/:code -> 返回展示页面
func handleView(w http.ResponseWriter, r *http.Request) {
	code := strings.TrimPrefix(r.URL.Path, "/s/")
	if code == "" || len(code) > 16 || !isValidCode(code) {
		http.NotFound(w, r)
		return
	}

	store.mu.RLock()
	link, ok := store.data[code]
	store.mu.RUnlock()

	if !ok {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(404)
		w.Write([]byte(viewPage("", "", true, false)))
		return
	}

	if time.Now().After(link.Expires) {
		// 惰性删除（图片/文件还要删文件）
		store.mu.Lock()
		delete(store.data, code)
		store.mu.Unlock()
		removeLinkFile(link, code)
		_ = save()
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(404)
		w.Write([]byte(viewPage("", "", true, false)))
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	switch link.Kind {
	case "image":
		w.Write([]byte(viewImagePage(code, link.MIME, link.Size, link.Created)))
	case "file":
		w.Write([]byte(viewFilePage(code, link.Filename, link.MIME, link.Size, link.Created)))
	default:
		w.Write([]byte(viewPage(link.Content, code, false, true)))
	}
}

func isValidCode(code string) bool {
	for _, c := range code {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
			return false
		}
	}
	return true
}

// GET /api/health
func handleHealth(w http.ResponseWriter, r *http.Request) {
	store.mu.RLock()
	count := len(store.data)
	store.mu.RUnlock()
	writeJSON(w, 200, map[string]any{
		"ok":     true,
		"count":  count,
		"uptime": int(time.Since(startTime).Seconds()),
	})
}

var startTime = time.Now()

// ===== 展示页面 HTML =====

func viewPage(content, code string, notFound, withCopy bool) string {
	if notFound {
		return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>二维码短链</title><style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f5f7;color:#1a1a1a;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}
.box{text-align:center;max-width:400px}
.icon{font-size:56px;margin-bottom:12px}
h1{font-size:18px;font-weight:600;margin-bottom:8px}
p{color:#888;font-size:14px;line-height:1.6}
</style></head><body><div class="box"><div class="icon">🗑️</div><h1>内容不存在或已过期</h1><p>短链保留 7 天，可能已被清理。<br>请重新生成二维码。</p></div></body></html>`
	}

	createdStr := time.Now().Format("2006-01-02 15:04")
	_ = code
	// 把内容做 HTML 转义后塞进 <pre>，再用 JSON 注入给 JS 复制用
	contentJSON, _ := json.Marshal(content)
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>扫码内容</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f5f7;color:#1a1a1a;padding:20px;min-height:100vh}
.wrap{max-width:600px;margin:0 auto}
.head{text-align:center;padding:16px 0 20px}
.head .ic{font-size:40px;margin-bottom:8px}
.head h1{font-size:17px;font-weight:600;color:#333;padding:0 110px}
.content-box{background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,0.06);margin-bottom:20px}
pre{white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:14px;line-height:1.65;color:#222;max-height:50vh;overflow-y:auto;-webkit-overflow-scrolling:touch}
.btn{position:fixed;top:16px;right:16px;z-index:100;padding:10px 16px;background:#4a90d9;color:#fff;border:none;border-radius:999px;font-size:14px;font-weight:600;cursor:pointer;box-shadow:0 4px 12px rgba(74,144,217,0.35);transition:transform .1s,background .15s;-webkit-tap-highlight-color:transparent;user-select:none}
.btn:active{transform:scale(0.95)}
.btn.done{background:#34a853;box-shadow:0 4px 12px rgba(52,168,83,0.35)}
.foot{text-align:center;color:#bbb;font-size:11px;margin-top:16px}
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div class="ic">📋</div>
    <h1>扫码获得以下内容</h1>
  </div>
  <button class="btn" id="copyBtn" onclick="doCopy()">📋 复制</button>
  <div class="content-box">
    <pre id="content"></pre>
  </div>
  <div class="foot">生成于 ` + createdStr + ` · 7 天后过期</div>
</div>
<script>
var CONTENT = ` + string(contentJSON) + `;
document.getElementById('content').textContent = CONTENT;
function doCopy(){
  var btn = document.getElementById('copyBtn');
  var done = function(){ btn.textContent='✅ 已复制'; btn.classList.add('done'); setTimeout(function(){ btn.textContent='📋 一键复制'; btn.classList.remove('done'); },2000); };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(CONTENT).then(done).catch(function(){ fallbackCopy(done); });
  } else { fallbackCopy(done); }
}
function fallbackCopy(done){
  var ta=document.createElement('textarea');
  ta.value=CONTENT;
  ta.style.position='fixed';ta.style.opacity='0';
  document.body.appendChild(ta);
  ta.select();
  try{document.execCommand('copy');done();}catch(e){alert('复制失败，请长按内容手动复制');}
  document.body.removeChild(ta);
}
</script>
</body>
</html>`
}

// viewImagePage 返回图片展示页 HTML
func viewImagePage(code, mime string, size int64, created time.Time) string {
	createdStr := created.Format("2006-01-02 15:04")
	sizeStr := fmt.Sprintf("%.1f KB", float64(size)/1024)
	if size >= 1024*1024 {
		sizeStr = fmt.Sprintf("%.1f MB", float64(size)/1024/1024)
	}
	imgURL := "/img/" + code
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>扫码图片</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f5f7;color:#1a1a1a;padding:20px;min-height:100vh}
.wrap{max-width:600px;margin:0 auto}
.head{text-align:center;padding:16px 0 20px}
.head .ic{font-size:40px;margin-bottom:8px}
.head h1{font-size:17px;font-weight:600;color:#333;padding:0 110px}
.img-box{background:#fff;border-radius:14px;padding:12px;box-shadow:0 1px 3px rgba(0,0,0,0.06);margin-bottom:16px;text-align:center}
.img-box img{max-width:100%;border-radius:8px;display:block;margin:0 auto}
.btn{position:fixed;top:16px;right:16px;z-index:100;padding:10px 16px;background:#4a90d9;color:#fff;border:none;border-radius:999px;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;box-shadow:0 4px 12px rgba(74,144,217,0.35);transition:transform .1s;-webkit-tap-highlight-color:transparent;user-select:none}
.btn:active{transform:scale(0.95)}
.foot{text-align:center;color:#bbb;font-size:11px;margin-top:8px}
.hint{font-size:12px;color:#999;text-align:center;padding:8px 12px;background:#fff;border-radius:8px;margin-bottom:14px}
</style>
</head>
<body>
<a class="btn" href="` + imgURL + `" download>💾 保存</a>
<div class="wrap">
  <div class="head">
    <div class="ic">📷</div>
    <h1>扫码获得图片</h1>
  </div>
  <div class="hint">📱 在图片上长按可直接保存到相册，或点右上角「💾 保存」</div>
  <div class="img-box">
    <img src="` + imgURL + `" alt="扫码图片" onerror="this.parentElement.innerHTML='<div style=\\'padding:40px;color:#999\\'>图片加载失败或已删除</div>'">
  </div>
  <div class="foot">` + sizeStr + ` · ` + mime + ` · ` + createdStr + ` · 7 天后过期</div>
</div>
</body>
</html>`
}

// viewFilePage 返回文件下载页 HTML
func viewFilePage(code, filename, mime string, size int64, created time.Time) string {
	createdStr := created.Format("2006-01-02 15:04")
	sizeStr := humanSize(size)
	icon := fileIconFor(filename)
	displayName := filename
	if displayName == "" {
		displayName = "未命名文件"
	}
	// HTML 注入安全：转义文件名
	escName := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&#39;",
	).Replace(displayName)
	fileURL := "/f/" + code
	// 音视频内嵌在线播放器（流走 ?raw=1 支持 Range 拖进度），下载按钮改指 ?dl=1 保证强下载
	isMedia := isPlayableMIME(mime)
	var mediaBlock, btnLabel, warnText string
	if isMedia {
		if strings.HasPrefix(mime, "video/") {
			mediaBlock = `<video controls playsinline preload="metadata" src="` + fileURL + `?raw=1" style="width:100%;border-radius:14px;background:#000;margin-bottom:16px;max-height:70vh"></video>`
		} else {
			mediaBlock = `<audio controls preload="metadata" src="` + fileURL + `?raw=1" style="width:100%;margin-bottom:16px"></audio>`
		}
		btnLabel = "⬇️ 保存到手机"
		warnText = "若无法在线播放（如 MKV、AVI 等格式），点上方按钮下载后观看。"
	} else {
		btnLabel = "⬇️ 下载文件"
		warnText = "⚠️ 仅下载来自可信来源的文件。手机浏览器点上面按钮会开始下载，下载完成后点击文件即可使用。"
	}
	if isMedia {
		fileURL += "?dl=1"
	}
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>扫码文件</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f5f5f7;color:#1a1a1a;padding:20px;min-height:100vh}
.wrap{max-width:600px;margin:0 auto}
.head{text-align:center;padding:16px 0 20px}
.head .ic{font-size:40px;margin-bottom:8px}
.head h1{font-size:17px;font-weight:600;color:#333}
.file-card{background:#fff;border-radius:14px;padding:20px;box-shadow:0 1px 3px rgba(0,0,0,0.06);margin-bottom:16px;display:flex;align-items:center;gap:16px}
.file-card .icon{font-size:44px;flex-shrink:0}
.file-card .meta{flex:1;min-width:0}
.file-card .name{font-size:15px;font-weight:600;color:#222;word-break:break-all;margin-bottom:4px}
.file-card .sub{font-size:12px;color:#999}
.btn{display:block;width:100%;padding:16px;background:#4a90d9;color:#fff;border:none;border-radius:12px;font-size:16px;font-weight:600;text-decoration:none;text-align:center;cursor:pointer;box-shadow:0 4px 12px rgba(74,144,217,0.3);transition:transform .1s,background .15s;-webkit-tap-highlight-color:transparent;user-select:none}
.btn:active{transform:scale(0.98)}
.warn{background:#fff4e5;color:#b25600;padding:10px 14px;border-radius:8px;font-size:12px;margin-top:14px;line-height:1.6}
.foot{text-align:center;color:#bbb;font-size:11px;margin-top:16px}
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div class="ic">📎</div>
    <h1>扫码获得文件</h1>
  </div>
  <div class="file-card">
    <div class="icon">` + icon + `</div>
    <div class="meta">
      <div class="name">` + escName + `</div>
      <div class="sub">` + sizeStr + ` · ` + mime + `</div>
    </div>
  </div>
  ` + mediaBlock + `
  <a class="btn" href="` + fileURL + `" download>` + btnLabel + `</a>
  <div class="warn">` + warnText + `</div>
  <div class="foot">生成于 ` + createdStr + ` · 7 天后过期</div>
</div>
</body>
</html>`
}

// fileIconFor 根据文件扩展名返回 emoji 图标
func fileIconFor(filename string) string {
	ext := strings.ToLower(filename)
	if idx := strings.LastIndex(ext, "."); idx >= 0 {
		ext = ext[idx:]
	} else {
		ext = ""
	}
	switch ext {
	case ".apk":
		return "📦"
	case ".zip", ".rar", ".7z", ".tar", ".gz", ".bz2":
		return "🗜️"
	case ".pdf":
		return "📄"
	case ".doc", ".docx":
		return "📝"
	case ".xls", ".xlsx", ".csv":
		return "📊"
	case ".ppt", ".pptx":
		return "📑"
	case ".mp3", ".wav", ".flac", ".m4a":
		return "🎵"
	case ".mp4", ".mov", ".avi", ".mkv":
		return "🎬"
	case ".exe", ".msi":
		return "⚙️"
	case ".dmg", ".pkg":
		return "🍎"
	case ".txt", ".md":
		return "📃"
	case ".json", ".xml", ".yaml", ".yml":
		return "🔧"
	}
	return "📎"
}

// ===== 工具函数 =====

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.WriteHeader(status)
	b, _ := json.Marshal(body)
	w.Write(b)
}

// ===== CORS（允许扩展跨域请求）=====

func withCORS(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-Auth-Token")
		if r.Method == http.MethodOptions {
			w.WriteHeader(204)
			return
		}
		h(w, r)
	}
}

// ===== 主函数 =====

func main() {
	loadFromDisk()
	startPruneLoop()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/shorten", withCORS(handleShorten))
	mux.HandleFunc("/api/upload", withCORS(handleUpload))
	mux.HandleFunc("/api/health", withCORS(handleHealth))
	mux.HandleFunc("/s/", handleView)
	mux.HandleFunc("/img/", handleImg)
	mux.HandleFunc("/f/", handleFile)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write([]byte("<h1>QR Code Short Link Server</h1><p>OK</p>"))
			return
		}
		http.NotFound(w, r)
	})

	addr := ":" + port
	log.Printf("[INFO] qrcode-server 启动于 %s, 数据目录=%s", addr, dataDir)
	if authToken == "" {
		log.Printf("[WARN] AUTH_TOKEN 未设置，鉴权已关闭！")
	}
	if baseURL != "" {
		log.Printf("[INFO] BASE_URL=%s", baseURL)
	}
	srv := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatalf("[FATAL] 服务启动失败: %v", err)
	}
}
