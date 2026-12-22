# 网络电台

柠檬音乐支持 **在线直播电台**（Icecast / Shoutcast 等持续流），与「心情电台 / 深夜电台」（本地曲库轮播）不是同一功能。

侧栏进入 **电台**（`/radio`），或手机端「更多 → 网络电台」。页内分三栏：**柠檬电台** / **我的电台** / **公共目录**。进入电台页时会隐藏全局底栏播放器，改用页内播放坞控台。

## 自建流

1. 在「我的电台」点 **添加电台**，填写 **流地址**（名称可选），可上传封面或填封面链接
2. 支持：
   - `http(s)` 音频直链（如 `/stream`、`/;stream.mp3`）
   - 单台 `.m3u8` HLS 流（Web 端经 `hls.js` / Safari 原生播放）
   - 单台 `.m3u` / `.pls`（解析到可播地址，含嵌套一层）
   - **分类列表** `.m3u` / `.pls`（如 `https://live.hacks.tools/radio/categories/综合广播.m3u`）：按 `#EXTINF` 批量导入名称、封面与流地址
3. **自动补全**：单台直链 / `.m3u8` 未填名称或封面时，会按流地址反查国内分类列表（`tvg-logo`）与 [Radio Browser](https://www.radio-browser.info/)，尽量填入台名、封面、主页与标签（`.m3u8` 清单本身通常不含封面）
4. 添加后进入「我的电台」，点「收听」即可；卡片上的编辑可改名称、流地址、主页、标签与封面

直播由页内播放坞与「柠檬电台」拟物控台控制：显示台名与 **直播中**，不可拖进度条；离开电台页后恢复全局播放栏与原先歌曲列表。直播流经本站代理播放（HLS 走 `/api/play/hls` + `hls.js`），不经过酷我等歌曲音源/音质切换。

## 公共目录

内置 [Radio Browser](https://www.radio-browser.info/) 公共电台目录（用户贡献、非版权曲库）：

1. 快捷筛选：**热门**（全球票选）/ **国内**（`countrycode=CN`）/ **FM广播**（[iptv.hacks.tools](https://iptv.hacks.tools/#fm-radio-section) 同源国内收音机源，不含电视 IPTV）；**换一批** 换页浏览。公共目录可由日活看板远程关闭（`flags.radioPublicCatalog`）
2. 也可搜索电台名或风格（如 `jazz`、`古典`、`交通`）
3. **播放** 直接开播，不自动写入收藏；卡片上的 **收藏**，或柠檬电台页「电台信息」右上角心形按钮，才会写入「我的电台」。我的电台空态会引导去 **全球公共频道**（即公共目录）。
4. 进入电台页时会后台预载热门 / 国内 / FM 目录到浏览器侧缓存，点开公共目录尽量秒开；仅代理检索元数据与解析播放列表，**不缓存**音频内容
5. **服务端本地索引**：后台静默分页拉取 Radio Browser（封面、台名、流地址、标签、国家等）写入 SQLite；另定时全量同步国内 FM m3u（`htfm-*`）；搜索与公共目录优先读本地，降低外网超时。用户搜索到的结果也会回写索引。条目默认约 **7 天** TTL，过期后预热任务或命中时静默刷新（可用环境变量覆盖，见下）
6. **连通探测索引**：后台小步探测流是否可达并记录延迟（表 `radio_stream_probe`）。浏览推荐（热门 / 国内 / FM，无搜索词）按「已连通、延迟低」优先；可用样本足够时只推已连通台。成功约 6 小时复测、失败约 2 小时再试（可用环境变量覆盖）
7. **网关流解析**：国内 FM 常见 `radio.0472.org/?id=` 等跳转地址，播放前会跟随跳转解析到真实 `.m3u8`，再走 `/api/play/hls`；否则会被当成普通音频代理而一直缓冲

国内台同样来自社区贡献，覆盖不全且可能失效；央广等官方流若搜不到，可用自建直链添加。部分台可能有地区限制、证书问题或临时下线。

### 本地索引环境变量（可选）

| 变量 | 默认 | 说明 |
|------|------|------|
| `LEMON_RADIO_INDEX_TTL_MS` | 7 天 | 索引条目过期时间（≥1 小时） |
| `LEMON_RADIO_WARM_BOOT_MS` | 12 分钟 | 进程启动后多久挂上预热调度（0=立刻） |
| `LEMON_RADIO_WARM_INTERVAL_MS` | 3 分钟 | 后台每轮拉取间隔（≥30 秒） |
| `LEMON_RADIO_WARM_INITIAL_MS` | 12 分钟 | 调度启动后首次拉取再延迟多久 |
| `LEMON_RADIO_WARM_PAGE_SIZE` | 50 | 每轮拉取条数（10–100） |
| `LEMON_HACKS_FM_BOOT_MS` | 3 分钟 | 进程启动后多久挂上国内 FM 同步 |
| `LEMON_HACKS_FM_INITIAL_MS` | 30 秒 | 调度启动后首次同步再延迟多久 |
| `LEMON_HACKS_FM_INTERVAL_MS` | 6 小时 | 国内 FM 全量同步间隔（≥1 分钟） |
| `LEMON_RADIO_PROBE_BOOT_MS` | 5 分钟 | 进程启动后多久挂上连通探测 |
| `LEMON_RADIO_PROBE_INITIAL_MS` | 20 秒 | 调度启动后首次探测再延迟多久 |
| `LEMON_RADIO_PROBE_INTERVAL_MS` | 30 秒 | 每轮探测间隔（≥15 秒） |
| `LEMON_RADIO_PROBE_BATCH` | 3 | 每轮探测台数（1–5） |
| `LEMON_RADIO_PROBE_TIMEOUT_MS` | 7 秒 | 单台探测超时 |
| `LEMON_RADIO_PROBE_OK_TTL_MS` | 6 小时 | 成功台复测间隔 |
| `LEMON_RADIO_PROBE_FAIL_TTL_MS` | 2 小时 | 失败台重试间隔 |

## API（本站 Web / 开放 API）

需登录。前缀 `/api` 或 `/api/v1`：

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/radio/stations` | 我的电台列表 |
| `POST` | `/radio/stations` | 添加：`{ name?, url, homepage?, favicon?, tags?, source? }`（分类 `.m3u`/`.pls` 会自动批量导入，响应可带 `import`） |
| `POST` | `/radio/stations/import` | 从分类列表批量导入：`{ url }` → `{ added, skipped, total, stations }` |
| `PATCH` | `/radio/stations/:id` | 更新：`{ name?, url?, homepage?, tags?, favicon?, clearCover? }` |
| `GET` | `/radio/stations/:id/cover` | 本地上传封面图片 |
| `DELETE` | `/radio/stations/:id` | 移除 |
| `GET` | `/radio/search?q=&countrycode=&tag=&scope=&limit=&offset=&order=` | 公共目录搜索（本地索引优先，不足再打 Radio Browser 并回写；`countrycode=CN` 为国内；`scope=fm` 为国内 FM） |
| `GET` | `/radio/index/status` | 本地索引条数 / TTL / 预热进度（含 `hacksFm`、`probe` 连通统计） |
| `POST` | `/radio/resolve` | 解析 m3u/pls → 可播地址（HLS 原样返回并标 `hls`） |

播放取链与播客类似：`POST /play/url`，`source: "radio"`；已收藏台带 `radioStationId`，未收藏公共台可直接传 `streamUrl` / `url`。

## Subsonic / OpenSubsonic

### 我的电台（官方 Internet Radio）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/rest/getInternetRadioStations` | 收藏列表 |
| `GET/POST` | `/rest/createInternetRadioStation` | 添加：`streamUrl` + `name`；可选封面 URL（`favicon` / `cover` / `coverUrl` 等） |
| `GET/POST` | `/rest/updateInternetRadioStation` | 更新；可选封面 URL（同上，柠檬扩展） |
| `GET/POST` | `/rest/deleteInternetRadioStation` | 删除 |
| `GET` | `/rest/getCoverArt?id=ir-…` / `stream?id=ir-…` | 封面 / 可选代理流 |

### 公共目录 / 搜索（柠檬扩展 `radioBrowser`）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/rest/getPublicRadioStations` | 热门 / 国内：`scope=hot\|cn`；`size`；`offset` |
| `GET` | `/rest/searchPublicRadio` | 搜索：`query` / `q`；可选 `tag`、`countrycode`；`offset` |
| `GET` | `/rest/getCoverArt?id=rb-…` / `stream?id=rb-…` | 封面 / 可选代理流 |
| `GET/POST` | `/rest/createInternetRadioStation` | 收藏：`streamUrl`+`name`，或 `id=rb-…` / `stationUuid` |

公共台 id 形如 `rb-<stationuuid>`；播放优先直连结果里的 `streamUrl`。完整约定与 JSON 示例见 [subsonic.md · 公共目录](./subsonic.md#public-radio-api)。

### 客户端如何拉封面（公共搜索 / 收藏）

公共目录搜索与「我的电台」收藏的封面，统一走标准 `getCoverArt`，不要另造封面接口。

#### 1. 公共目录搜索封面

1. 调 `searchPublicRadio`（或 `getPublicRadioStations`）
2. 每条用返回的 `coverArt`（一般等于 `id`，形如 `rb-…`）
3. 请求：

```http
GET /rest/getCoverArt.view?id=rb-<stationuuid>&size=300&u=...&p=...&v=1.16.1&c=YourApp
```

有图返回 JPEG/PNG；没有 favicon 则 **404**，用占位图即可。  
也可先试列表里的 `faviconUrl`（原始地址），失败再走 `getCoverArt`。

#### 2. 收藏（我的电台）封面

1. 调 `getInternetRadioStations`
2. 每条用 `coverArt`（等于 `id`，形如 `ir-…`）
3. 请求：

```http
GET /rest/getCoverArt.view?id=ir-<stationId>&size=300&u=...&p=...&v=1.16.1&c=YourApp
```

有本地上传封面或 favicon 就返回图片，否则 **404**。

#### 3. 客户端注意

| 点 | 说明 |
| --- | --- |
| 统一入口 | 公共台、收藏台都走标准 `getCoverArt`，不要另造封面接口 |
| ID 别混 | 搜索结果用 `rb-…`；收藏后变 `ir-…`，要用新列表里的 `coverArt` |
| 缓存 | 可按 `id` + `size` 缓存；404 也宜短缓存，避免刷 |
| 收藏公共台 | `createInternetRadioStation` 传 `id=rb-…` 或 `stationUuid`，之后封面走 `ir-…` |

#### 4. 示例伪代码

```js
// 搜索结果
const stations = await searchPublicRadio({ q: '中国之声' })
for (const s of stations) {
  img.src = `/rest/getCoverArt.view?id=${encodeURIComponent(s.coverArt || s.id)}&size=200&...`
}

// 我的收藏
const mine = await getInternetRadioStations()
for (const s of mine) {
  img.src = `/rest/getCoverArt.view?id=${encodeURIComponent(s.coverArt || s.id)}&size=200&...`
}
```

更完整说明见 [subsonic.md · 电台封面客户端对接](./subsonic.md#radio-cover-client)。

App 与 Web 的收藏 / 歌单 / 电台同步约定见 [subsonic.md · 同步约定](./subsonic.md#sync-conventions)。

## 边界

- 不与心情 / 播客队列混播；进入电台会暂存当前歌曲列表
- 请仅收听你有权访问的公开流或自建源
