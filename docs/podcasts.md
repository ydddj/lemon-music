# 播客

侧栏进入 **播客**（`/podcasts`）。支持粘贴 RSS/Atom 订阅，节目进入播放队列，不经过音乐库扫描。

## 手动订阅

1. 在顶部输入框粘贴 **RSS / Atom 源地址**（不要贴播客网页链接）
2. 点 **订阅**；成功后出现在「我的订阅」
3. **刷新全部** 拉取各频道新节目；**导出订阅** 可备份 OPML/列表

## 公共目录

首页标题栏点 **公共目录** 进入独立页（`/podcasts/catalog`）。可浏览目录来源（可由日活看板远程关闭，见日活 `flags.podcastPublicCatalog`）：

- [GetPodcast](https://getpodcast.xyz/)（首页 featured / rightNow / promoted）
- [声链](https://shenglianfm.com/)（分类列表 + sitemap 详情慢速补全）

仅索引 **标题、作者、封面、RSS** 等元数据，**不缓存**音频。卡片上 **订阅** 走与手动粘贴相同的 `POST /podcasts`。

GetPodcast 部分条目的原始地址走 `rssgen.podwise.ai` 代理，国内常不可达。同步时若带有 Apple `itunesId`，会改写成 iTunes lookup 得到的官方 RSS（如喜马拉雅 `.xml` / `feed.xyzfm.space` 等）；订阅时也会做同样回退，避免一直停在「订阅中」。

服务端后台定时同步写入 SQLite（`podcast_catalog_index`）；Web 用 `GET /podcasts/catalog` 搜索与分页。

### 环境变量（可选）

| 变量 | 默认 | 说明 |
|------|------|------|
| `LEMON_PODCAST_CATALOG_BOOT_MS` | 4 分钟 | 进程启动后多久挂上同步调度（0=立刻） |
| `LEMON_PODCAST_CATALOG_INITIAL_MS` | 20 秒 | 调度启动后首次同步再延迟多久 |
| `LEMON_PODCAST_CATALOG_INTERVAL_MS` | 6 小时 | 全量/增量同步间隔（≥1 分钟） |
| `LEMON_PODCAST_CATALOG_DETAIL_BATCH` | 12 | 每轮从声链 sitemap 补抓的详情页数（1–40） |

## HTTP API（需登录）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/podcasts/catalog?q=&source=&tag=&limit=&offset=` | 公共目录；`source=getpodcast\|shenglian`；每条带 `subscribed` |
| `GET` | `/podcasts/catalog/status` | 索引条数、按来源统计、同步状态 |
| `GET`/`POST` | `/podcasts` | 我的订阅列表 / 用 RSS URL 订阅 |
| `GET` | `/podcasts/{id}/episodes` | 节目列表 |
| `POST` | `/podcasts/refresh-all` | 刷新全部订阅 |

OpenSubsonic 播客接口见 [subsonic.md · 播客](./subsonic.md#podcast-api)。
