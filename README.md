# 柠檬音乐 · Lemon Music

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

面向飞牛 NAS、Docker 与自托管的 **Web 音乐工具**：本地音乐库、标签整理、播放、播客订阅与网络电台；亦可作为 **Subsonic / OpenSubsonic** 服务端，供箭头音乐、Symfonium、Amperfy、Ultrasonic、Flacbox 等客户端连接曲库与播客。

开源协议：**[MIT](LICENSE)** · 飞牛应用中心显示名：**柠檬音乐**  
仓库：[https://github.com/jia070310/lemon-music](https://github.com/jia070310/lemon-music)

| 部署方式 | 说明 |
|----------|------|
| **飞牛 FPK** | 原生应用，运行时依赖应用中心 **Node.js v22**（有系统证书时自动 HTTPS） |
| **Docker / 服务器** | 拉镜像或本仓库自行构建，见 [docs/docker.md](docs/docker.md) |
| **开放 API** | [docs/open-api.md](docs/open-api.md) · 本机 `http://<主机>:7983/api/docs` · [OpenAPI](docs/openapi.yaml) |
| **Subsonic / OpenSubsonic** | [docs/subsonic.md](docs/subsonic.md) · `http://<主机>:7983/rest`（曲库 + 播客 + 情绪地图等） |
| **网络电台** | [docs/radio.md](docs/radio.md) · 自建 Icecast/Shoutcast 流 + Radio Browser 公共目录 |
| **插件** | [docs/plugin-spec.md](docs/plugin-spec.md) · [教程](docs/plugin-tutorial.md) · 侧栏「插件商店」可启用播客 / 电台等预置能力 |
| **上架介绍文案** | [docs/store-app-intro.md](docs/store-app-intro.md) |

### 配套客户端（社区）

本仓库是 **服务端 / Web**；以下客户端以柠檬音乐为后台（`/api/v1`），由社区维护，安装与问题请到对应仓库查看。

对接时请在每个请求带上 **`X-Lemon-Client: <app-id>`**（官方 Web 为 `web`），便于区分各 App 用户；详见 [docs/open-api.md](docs/open-api.md#客户端标识统计用)。

| 平台 | 项目 | `X-Lemon-Client` | 说明 |
|------|------|------------------|------|
| **Web** | 本仓库浏览器端 | `web` | 官方 Web UI |
| **iOS** | [liangddyy/lemon-music-ios](https://github.com/liangddyy/lemon-music-ios) | `lemon-music-ios` | 原生 iPhone 客户端：音乐库、收藏/歌单、后台播放与歌词；支持 **CarPlay** |
| **Android** | [zyhub/LMplayer](https://github.com/zyhub/LMplayer) | `lmplayer` | 高保真无损播放器：手机 / 平板大屏，并面向车机、TV 等 Android 设备 |

### Subsonic / OpenSubsonic 协议

柠檬可作为 **Subsonic / OpenSubsonic 兼容服务端**（与开放 API `/api/v1` 并存），供第三方播放器连接本机曲库与播客：

| 能力 | 说明 |
|------|------|
| **接入** | 根路径 `http://<主机>:7983/rest` · 设置 → 账号管理 → **Subsonic 协议** 复制地址 / API Key / 连接密码 |
| **鉴权** | 密码（`u`+`p`）/ Token（`u`+`t`+`s`，须先设连接密码）/ API Key；另支持**访客凭证**（独立 Key / 连接密码，可随时停用） |
| **曲库** | 浏览、搜索、流媒体、封面、歌词、歌单、收藏、评分、scrobble、扫库 |
| **播客** | 对齐 **OpenSubsonic 官方播客协议**（`getPodcasts` / `getPodcastEpisode` / 续听等），数据来自 Web 播客订阅 |
| **情绪地图** | 柠檬扩展 `moodMap`：`getMoodMap`（分类/标签+歌曲数）、`getMoodSongs`（按分类或标签分页取曲） |
| **歌曲发现（自定义）** | 扩展 `songLists` / `playHistory` / `playRank` / `dailyMix`：最近播放、播放最多、每日推荐等（需客户端主动对接） |
| **转码** | APE / DSD 等难播格式尽量转 MP3；客户端可传 `maxBitRate` / `format=mp3`（需主机 ffmpeg） |
| **统计** | 走 `/rest` 即计入 Subsonic 用户数，无需 `X-Lemon-Client` |

完整说明：[docs/subsonic.md](docs/subsonic.md) · [播客接口](docs/subsonic.md#podcast-api) · [情绪地图接口](docs/subsonic.md#mood-map-api) · [曲目列表/每日推荐](docs/subsonic.md#song-lists-api) · [箭头自定义歌词/封面/艺人](docs/subsonic.md#media-apis)

### 适配箭头音乐

[箭头音乐（Amcfy Music Player）](https://www.amcfy.com/) 是面向 NAS 的全平台播放器，覆盖 **iOS、Android、TV、车机、Windows、macOS、鸿蒙、Linux**。用 **Subsonic / OpenSubsonic** 接入柠檬即可听本机曲库与播客。官网：[amcfy.com](https://www.amcfy.com/) · 仓库：[amcfy-music/amcfy-music](https://github.com/amcfy-music/amcfy-music)。连接信息在设置页复制；自定义歌词 / 封面等填法见 [docs/subsonic.md#media-apis](docs/subsonic.md#media-apis)。

QQ 互动群「飞牛柠檬🍋muisc」（1群：1126326017）（2群号 **1104393408**）  
![1群](docs/screenshots/QQ1.png)
![2群](docs/screenshots/QQ2.PNG)

---

## 界面预览

### 应用介绍主图

| 每日推荐 | 文件管理 | 全屏歌词 |
|----------|----------|----------|
| ![每日推荐](docs/screenshots/intro-daily-mix-v1.2.17.png) | ![文件管理](docs/screenshots/intro-file-manager-v1.2.17.png) | ![全屏播放](docs/screenshots/intro-player-lyrics-v1.2.17.png) |

| 风格样式 |
|----------|
| ![风格样式](docs/screenshots/intro-appearance-v1.2.17.png) |

### 情绪地图 · 心情试听

分析本地音乐后，在坐标图上找歌；点封面进入独立心情队列。

![情绪地图总览](docs/screenshots/mood-map-v1.2.15.png)

![心情试听队列](docs/screenshots/mood-queue-v1.2.15.png)

### 音乐库 · 标签 · 其它

![标签编辑](docs/screenshots/tag-editor-v1.2.9.png)

| 查重 | 备份 | 睡眠定时 |
|------|------|----------|
| ![查重](docs/screenshots/library-duplicates-v1.2.8.png) | ![备份](docs/screenshots/backup-v1.2.8.png) | ![睡眠](docs/screenshots/player-sleep-v1.2.8.png) |

> 请仅用于个人已合法授权的音乐资源管理。请遵守当地法律法规，不要将本项目用于侵权或商业用途。

---

## 功能概览

### 播放

- 底栏播放器：播放控制、进度、音量；播放列表持久化（列表循环 / 单曲循环）
- **全屏播放**：大封面、逐行 / 逐字歌词、频谱；滚动后空闲回当前句
- **情绪地图 / 心情试听**：本地曲情绪坐标；独立心情队列；心形喜欢 / 碎心跳过
- 睡眠定时；桌面 / 手机自适应
- 本地 WAV 可直播；APE 等需主机 **ffmpeg** 转码后再播
- 弱网 / 车机可选本地转码流畅播放；局域网访问时可对本地曲直出原文件

### 播客

- Web **播客**页：订阅 RSS、浏览频道与单集、独立播客队列（与歌曲 / 心情队列互不混用）
- 播放进度服务端保存，Web 与 Subsonic 客户端可**跨端续听**
- 第三方客户端通过 **OpenSubsonic 播客协议**读取同一套订阅，说明见 [docs/subsonic.md#podcast-api](docs/subsonic.md#podcast-api)
- 可在侧栏 **插件商店** 一键启用官方预置「播客」包

### 网络电台

- Web **电台**页：添加 Icecast / Shoutcast 等直播流（直链或 `.m3u` / `.pls`），并搜索 [Radio Browser](https://www.radio-browser.info/) 公共目录一键收藏
- 独立电台队列；底栏显示 **直播中**，不可拖进度
- 可在侧栏 **插件商店** 一键启用官方预置「网络电台」包
- 说明见 [docs/radio.md](docs/radio.md)

### 音乐库

- 扫描「设置 → 文件路径」中的音乐库目录：歌曲、专辑、歌手、风格
- 每日推荐、智能歌单：最新添加、最近播放、收藏（歌曲 / 专辑 / 歌手）；自定义歌单
- 热更新：后台监测与进入库增量检查（可关，减轻低性能 NAS 压力）
- 路径权限：管理员可为用户指定管理员路径 / 专属路径 / 允许自选

### 文件管理

- **标签编辑**：批量改 MP3 / FLAC / WAV / APE / M4A 等；匹配缺失、按文件名重设、手动检测
- **清理**：重复曲目去重；按自定义大小阈值清理小文件；支持版本变体归组
- **整理**：按歌手 / 专辑迁移到目标目录；整理后刷新音乐库

### Subsonic / OpenSubsonic 协议

- 第三方客户端连接 `/rest`：浏览 / 搜索 / 流媒体 / 封面 / 歌词 / 歌单 / 收藏 / 评分 / scrobble / 扫库
- **播客**：OpenSubsonic 官方接口；订阅与进度与 Web 播客共用
- **情绪地图**：扩展 `moodMap` — `getMoodMap` / `getMoodSongs`（见 [docs/subsonic.md#mood-map-api](docs/subsonic.md#mood-map-api)）
- **鉴权**：登录密码 / 连接密码（Token）/ API Key；**访客凭证**可单独发放与停用
- **箭头等**：曲库 + 播客直连；自定义歌词 / 封面 / 艺人接口见 [docs/subsonic.md#media-apis](docs/subsonic.md#media-apis)

### 设置

| 模块 | 内容 |
|------|------|
| **文件路径** | 音乐库目录（可多路径）；下载共享目录 + 可选个人目录 |
| **风格样式** | 主题、配色、封面样式、可视化、歌词颜色、音乐库列数 |
| **试听下载** | 播放相关选项、流畅播放 / 本地转码等 |
| **账号管理** | 资料、改密、备份导入导出；Subsonic 地址 / API Key / 连接密码 / 访客凭证；管理员管用户与路径权限 |
| **关于** | 版本信息、互动群 |

### 飞牛 NAS

- 原生 **FPK**，不依赖 Docker；默认端口 **7983**
- 依赖应用中心 **Node.js v22**；安装向导填写绝对路径即可
- 有系统证书时应用内自动 HTTPS；桌面入口跟随飞牛当前协议
- 卸载可选保留配置，不删除用户音乐文件

---

## 技术栈

| 部分 | 说明 |
|------|------|
| 前端 | Vue 3 + Vue Router + Vite |
| 后端 | Node.js 20+、Express 5、WebSocket |
| 数据 | better-sqlite3 |
| 标签 | node-id3、music-metadata |
| 可视化 | Web Audio API + Canvas |
| 飞牛 | 原生 FPK + 商店 Node.js v22 |
| 服务器 | Docker（[docs/docker.md](docs/docker.md)）或 `npm start` |

---

## 快速开始（本地开发）

需要 [Node.js](https://nodejs.org/) 20 或以上。

```bash
git clone https://github.com/jia070310/lemon-music.git
cd lemon-music
npm install
npm run dev
```

| 地址 | 作用 |
|------|------|
| http://localhost:5174 | Vite 开发前端 |
| http://localhost:7983 | Express 后端 |

生产模式：

```bash
npm run build
npm start
```

### 首次使用

1. 默认账号 `admin123` / `admin123` 登录后立即修改用户名和密码  
2. **设置 → 文件路径**：添加音乐库目录  
3. 在 **音乐库 / 文件管理** 浏览与整理本地文件；需要时在插件商店启用播客 / 电台  

---

## 账号与恢复

用户数据在配置目录下的 SQLite：

| 环境 | 路径 |
|------|------|
| 本地开发（默认） | `config/lx-music.db` |
| 飞牛 NAS（示例） | `/vol1/@appdata/lemon-music/config/lx-music.db` |

相关表：`users`、`sessions`、`user_settings` 等。

### HTTPS

| 部署 | 行为 |
|------|------|
| **飞牛 FPK** | 有系统证书则自动 HTTPS；`HTTPS=0` 可强制 HTTP |
| **Docker / 服务器** | 默认 HTTP；挂载证书并设 `SSL_CERT` / `SSL_KEY`。见 [docs/docker.md](docs/docker.md) |

### Docker 快速启动

拉镜像部署，不必 clone、不必 `--build`。把下面保存为 `docker-compose.yml` 后执行 `docker compose up -d`。完整说明见 [docs/docker.md](docs/docker.md)。

```yaml
services:
  lemon-music:
    image: ghcr.io/jia070310/lemon-muisc:latest # 国内可改 ghcr.1ms.run/jia070310/lemon-muisc:latest
    container_name: lemon-music
    ports:
      - "7983:7983"
    restart: unless-stopped
    environment:
      PORT: "7983"
      DOWNLOAD_PATH: /downloads
      CONFIG_PATH: /config
    volumes:
      - ./data/music:/music
      - ./data/downloads:/downloads
      - ./data/config:/config
```

或：

```bash
docker pull ghcr.io/jia070310/lemon-muisc:latest
docker run -d --name lemon-music --restart unless-stopped -p 7983:7983 \
  -e PORT=7983 -e DOWNLOAD_PATH=/downloads -e CONFIG_PATH=/config \
  -v "$PWD/data/music:/music" -v "$PWD/data/downloads:/downloads" -v "$PWD/data/config:/config" \
  ghcr.io/jia070310/lemon-muisc:latest
```

国内拉不动 `ghcr.io` 时，把 `image` 换成 `ghcr.1ms.run/jia070310/lemon-muisc:latest`（步骤见 [docs/docker.md](docs/docker.md)「国内源拉取」）。

**宝塔面板**：镜像在 ghcr.io，请用「命令拉取」；默认目录 `/www/wwwroot/lemon-music/{config,music,downloads}`。步骤见 [docs/docker.md](docs/docker.md)「方式四：宝塔面板 Docker」。

启用 HTTPS（证书放到 `certs/`）：

```bash
docker compose -f docker-compose.yml -f docker-compose.https.yml up -d
```

### 忘记密码

只改登录密码，不清空歌单 / 收藏 / 音乐文件。飞牛请用商店 **Node.js v22**，不要用 `npm`：

```bash
PATH=/var/apps/nodejs_v22/target/bin:$PATH CONFIG_PATH=/vol1/@appdata/lemon-music/config node /var/apps/lemon-music/target/scripts/reset-password.js --list

PATH=/var/apps/nodejs_v22/target/bin:$PATH CONFIG_PATH=/vol1/@appdata/lemon-music/config node /var/apps/lemon-music/target/scripts/reset-password.js 用户名 新密码
```

配置在 **`@appdata`**，不是 `@appconf`。本地源码可用：

```bash
npm run auth:reset-password -- --list
npm run auth:reset-password -- 用户名 新密码
```

### 清空所有用户

会重新生成默认管理员 `admin123` / `admin123`，不清路径 / 下载任务：

```bash
# 本地源码
npm run auth:reset-users -- --yes

# 飞牛
PATH=/var/apps/nodejs_v22/target/bin:$PATH CONFIG_PATH=/vol1/@appdata/lemon-music/config node /var/apps/lemon-music/target/scripts/reset-users.js --yes
```

---

## 飞牛 NAS（FPK）

```powershell
npm run fpk:build
```

生成 `fpk/lemon-music-<版本>-x86.fpk` 与 `-arm.fpk`（版本以 `fpk/manifest` 为准）。说明见 [docs/fpk-install.md](docs/fpk-install.md)。

---

## 常用脚本

| 命令 | 说明 |
|------|------|
| `npm run dev` | 前后端开发服务 |
| `npm run build` | 构建前端到 `dist/public` |
| `npm run start` | 启动后端 |
| `npm run openapi:build` | 重新生成 OpenAPI 规格 |
| `npm run auth:reset-password` | 本地重置密码（飞牛见上文 `node ...`） |
| `npm run auth:reset-users -- --yes` | 本地清空用户并初始化 |
| `npm run fpk:build` | 打包原生 FPK |

---

## 文档与版本

- 产品介绍站（中英双语）：[在线浏览](https://jia070310.github.io/lemon-muisc/) · 源码 [website/](website/)（本地：`npx serve website`）
- Docker：[docs/docker.md](docs/docker.md) · 开放 API：[docs/open-api.md](docs/open-api.md) · Subsonic / 播客 / 箭头接口：[docs/subsonic.md](docs/subsonic.md) · 网络电台：[docs/radio.md](docs/radio.md)
- 插件：[规范](docs/plugin-spec.md) · [教程](docs/plugin-tutorial.md) · [示例](docs/plugin-examples/)

---

## 致谢与声明

- 项目定位为 NAS / 自托管上的个人音乐整理与播放工具。
- 感谢 **[箭头音乐](https://www.amcfy.com/) 作者** 完成对柠檬的 **OpenSubsonic 播客适配**，让箭头端可直接听柠檬订阅的播客并续听进度。
- 感谢老朋友 **狗哥**作为群管的热心肠，促成了柠檬与箭头之间的播客适配落地。
- 感谢所有提交建议、反馈 Bug、以及提交 PR 的朋友——篇幅所限，这里就不一一列举了；你们的反馈与贡献让柠檬越来越好。
- 社区客户端：iOS [@liangddyy/lemon-music-ios](https://github.com/liangddyy/lemon-music-ios)、Android [@zyhub/LMplayer](https://github.com/zyhub/LMplayer)；全平台 Subsonic 客户端 [箭头音乐](https://www.amcfy.com/)；代码贡献致谢 [@theroad](https://github.com/theroad) 等。
- 仅供个人合法使用。请确保你对所管理的音乐拥有相应权利，并遵守当地法律。

### 赞赏支持

柠檬长期用爱发电。若它对你有帮助，欢迎微信扫码赞赏，金额随意，都是一份心意。应用内 **关于** 页也可查看同一赞赏码。

<p align="center">
  <img src="docs/screenshots/tip-qr-wechat.png" alt="微信赞赏码" width="220" />
  <br />
  <sub>微信扫一扫即可赞赏</sub>
</p>

## License

本项目采用 [MIT License](LICENSE)。
