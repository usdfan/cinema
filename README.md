# LightSNS 影视中心（`usdfan-pc-page-cinema`）

面向 LightSNS 社区的 PC 与移动端双端 WebAssembly 影视点播模块，参考 [MoonTechLab/LunaTV](https://github.com/MoonTechLab/LunaTV) 的多源聚合与在线播放理念并针对 LightSNS 原生架构重构。

## 核心特性

- **双端通吃（`page-route.platform: "any"`）**：默认路由 `/cinema`（支持子路由 `/play`、`/search`、`/library`、`/watchlist`），PC 端自然融入 LightSNS 浅色主站页头/页脚，播放页支持一键「剧场熄灯」；移动端支持 `own-navbar` 沉浸体验与 SPA 生命周期防泄漏回收。
- **开箱即用内置源 + 轻量设置表单**：内置 12 组公开标准 MacCMS v10 JSON 源（默认启用 10 组），站长可在 `settings.adminx.json` 表单内勾选启停、添加自定义源，或直接粘贴/订阅 LunaTV 兼容 `api_site` JSON；管理员在影院顶栏可一键实时测活。
- **混合双引擎发现**：默认以豆瓣热门电影/剧集/动漫/综艺榜单驱动发现（服务端 Redis 缓存 + 三层海报防盗链兜底），随时可切换「片库直览」直接浏览内置资源站分类片单，豆瓣异常时自动无感兜底。
- **并发流式聚合搜索与自动测速优选**：前端并发池调度单源 `search_one`，首条结果亚秒级上屏；支持多源自动清晰度/首片速度探测与播放中一键无感换源。
- **全栈三层智能去广告**：
  1. 自托管内置 `hls.js v1.7.4` + 全自研定制影院播放器直放（零外部 CDN 依赖、零第三方 iframe 弹窗广告）；
  2. 前后端同构多信号 M3U8 广告段切除引擎（精准识别 `ppvod-ad-injected` 标记、`/adjump/` 路径、异源短插播段、重复插播指纹与 `METHOD=NONE` 加密上下文保护，内置 30% 防误杀熔断阀；客户端直连优先，遇 CORS 失败自动切后端零带宽文本清洗且 TS 仍直连 CDN）；
  3. 剧集级自动跳过片头片尾（支持一键标记当前时间为片头/片尾）。
- **账号云端跨端同步 & 登录保护**：仅对已登录 LightSNS 用户开放，收藏片单、断点续播进度、搜索历史与片头片尾配置存入独立 MySQL 表（`{prefix}usdfan_cinema_*`），天然防匿名刷量。

## 远端构建与在线更新（支持 `plugin-updater`）

本模块遵循仓库规范，**全部 Rust 单元测试、`wasm32-wasip2` 编译与 `.lsmod` 打包均在 GitHub Actions 远端执行**（详见 `.github/workflows/build.yml`），并已完整接入 [plugin-updater](https://github.com/usdfan/plugin-updater) 在线更新体系：

- 已配置 `catalog/update.json`（`{"repo": "usdfan/cinema"}`）与 `manifest.json` 的 `catalog.author-uri`，安装后可直接在 LightSNS 后台 **「模块更新器」** 中检测新版本并一键热升级；
- 首次安装也可直接在「模块更新器」输入 `usdfan/cinema` 从最新 GitHub Release 直装 `usdfan-pc-page-cinema-<version>.lsmod`；
- 本地仅执行轻量静态校验：

```bash
node --check frontend/adfilter.js frontend/player.js frontend/module.js frontend/controller.js
node --test tests/adfilter.test.mjs
```

## 致谢与合规说明

- 产品能力参考自 [MoonTechLab/LunaTV](https://github.com/MoonTechLab/LunaTV) 与 [hls.js](https://github.com/video-dev/hls.js/)。
- 内置源均为公开第三方接口，模块默认开启敏感与伦理分类过滤，且仅对站点登录成员开放；站长部署使用时请遵守当地法律法规，仅作学习研究与社区内部交流。
