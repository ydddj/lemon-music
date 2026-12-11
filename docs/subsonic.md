# Subsonic / OpenSubsonic 接入说明

柠檬音乐提供 Subsonic 兼容接口，第三方播放器可浏览与播放本机音乐库；有关键词搜索时可合并已启用音源的网络结果（歌曲 / 专辑 / 艺人）。

## 连接信息

| 项 | 值 |
| --- | --- |
| 服务根地址 | `http://<主机>:7983`（HTTPS 时用 `https://`） |
| REST 路径 | `/rest`（完整如 `http://<主机>:7983/rest`） |
| 用户名 | 柠檬登录用户名 |
| 密码 | 柠檬登录密码，或账号页设置的「连接密码」 |
| API Key | 设置 → 账号管理 → Subsonic 连接（OpenSubsonic） |

**怎么填：** 多数客户端（Symfonium、Amperfy、Ultrasonic、Flacbox 等）服务器栏只需填**服务根地址**，App 会自动请求 `/rest`，**不必**在路径里手写 `/rest`。仅当客户端明确要求「REST / API Base URL」时，再填带 `/rest` 的完整地址。

Web 端：**设置 → 账号管理 → Subsonic 连接** 可复制地址与 API Key；也可使用「一键连接箭头音乐」。

### 一键连接箭头音乐（深链）

箭头官方「新增平台」深链（参数值须 **URL 编码**）：

```text
amcfy://app/api?type=add-platform&platform={platform}&url={url}&auth={password|api-key}&username={username}&password={password}&remark={remark}
```

- `type`：固定 `add-platform`
- `platform`：柠檬填 `subsonic`（箭头举例还有 `navidrome` / `jellyfin`）
- `url`：柠檬**服务根地址**（不要带 `/rest`）
- `auth`：`api-key`（仅 Subsonic 系）或 `password`
- `api-key` 时追加 `apiKey=`，不要带 `username` / `password`
- `password` 时带 `username` + `password`（登录密码或连接密码）
- `remark`：连接列表备注，默认可用「柠檬音乐」

设置页「连接箭头音乐」按条分开操作（箭头一次只收一条深链）：

- **新增平台**：打开 / 复制 `type=add-platform`（服务根地址 + 主 API Key）
- **歌词 / 封面 / 头像 / 简介**：分别打开，或「复制四类媒体深链」

默认用主 API Key。深链含密钥，勿转发；给家人请发访客凭证后让对方自行添加。

| 箭头 `type` | 柠檬服务地址 |
| --- | --- |
| `add-platform` | 服务根地址 + `auth=api-key` + `apiKey`（或 password） |
| `lyric` | `HOST/rest/getLyricsByMeta.view?artist={artist}&title={title}&c=amcfy&v=1.16.1` |
| `album-cover` | `HOST/rest/getCoverByMeta.view?title={title}&artist={artist}&album={album}&size=500&c=amcfy&v=1.16.1` |
| `artist-avatar` | `HOST/rest/getArtistAvatarByName.view?artist={artist}&size=500&c=amcfy&v=1.16.1` |
| `artist-info` | `HOST/rest/getArtistInfoByName.view?artist={artist}&c=amcfy&v=1.16.1` |

Headers（有 API Key 时）：`Authorization: Bearer <apiKey>`。详见 [箭头自定义接口](#media-apis)。

## 鉴权（三种方式）

柠檬同时支持 Subsonic 经典鉴权与 OpenSubsonic API Key。客户端一般在「服务器类型 / 鉴权方式」里二选一或三选一；**不要混用**（例如填了 `apiKey` 就不要再带 `u`/`p`/`t`/`s`）。

| 方式 | 请求参数 | 客户端里通常怎么填 | 何时用 |
|------|----------|--------------------|--------|
| **1. 密码（明文 / enc）** | `u` + `p`（可选 `p=enc:` + 十六进制） | 用户名 + 密码；API 类型选 Legacy / Password | 最常见、最好排查 |
| **2. Token（t/s）** | `u` + `t` + `s` | 用户名 + 密码，但客户端内部会算 Token；API 类型选 Token / Subsonic | Flacbox 等默认 Token 的 App |
| **3. API Key** | 仅 `apiKey` | 只填 API Key（OpenSubsonic） | 支持 apiKey 的客户端，免用户名密码 |

### 1. 密码鉴权（`u` + `p`）

- **用户名**：柠檬登录用户名  
- **密码**：柠檬登录密码，**或**账号页设置的「Subsonic 连接密码」（两者任一正确即可）  
- `p` 可为明文，或 `enc:` + 密码的 hex 编码（协议兼容写法）

适合：Symfonium、Amperfy、Ultrasonic，以及 Flacbox 选择 **Legacy / 密码** 模式时。

```bash
curl -s "http://127.0.0.1:7983/rest/ping.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"
```

### 2. Token 鉴权（`u` + `t` + `s`）

协议规定：`t = md5(密码 + salt)`，`s` 为随机盐。

柠檬登录密码以 **scrypt** 入库，**无法**用原始登录密码校验 Token，因此：

- **必须先在「设置 → 账号管理 → Subsonic 协议」设置「连接密码」**
- 客户端里填的「密码」= 该连接密码（不是登录密码）
- 未设置连接密码时 Token 登录会失败（常见报错类似 1013 / Wrong username or password）

适合：Flacbox 等默认走 Token 的客户端。也可改用方式 1（密码）避开这一步。

### 3. API Key 鉴权（`apiKey`）

- 在账号页复制 **API Key**，客户端只填 Key，**不必**再填用户名/密码  
- 与 `u`/`p`/`t`/`s` **互斥**，不要同时传  
- 属 OpenSubsonic 扩展；不支持 apiKey 的老客户端请用方式 1 或 2  

账号页可「更换 API Key」使旧 Key 立即失效。

### 访客凭证（家人朋友）

设置页「Subsonic 连接 → 访客凭证」可为每位朋友单独发放一条凭证，**不影响**主 API Key / 主连接密码：

| 类型 | 客户端怎么填 | 说明 |
|------|--------------|------|
| **访客 API Key** | 只填该 Key | 可多条；免用户名密码；停用或删除后立即失效 |
| **访客连接密码** | 用户名 = 柠檬用户名，密码 = 该条连接密码 | 可多条且同时有效；支持密码鉴权与 Token（t/s）；停用或删除后立即失效 |

适合临时分享给家人朋友：对方用自己的凭证登录，你可随时停用，无需轮换主 Key / 主连接密码。多条连接密码与主连接密码可同时用于鉴权。

### 选型建议

1. 客户端支持 API Key → 优先方式 3  
2. 客户端只有密码框、或可选 Legacy → 方式 1（可用登录密码，无需另设连接密码）  
3. 客户端强制 Token → 先设连接密码，再用方式 2  

建议生产环境走 **HTTPS**；明文 `p=` 仅适合内网或测试。

## 统计说明

访问 `/rest` 且鉴权成功即计入当日 **Subsonic 协议用户数**（按柠檬登录用户去重），**不做**客户端名细分，也**不需要** `X-Lemon-Client`。协议本身仍要求带参数 `c=`（Subsonic 标准），仅作协议兼容，不参与柠檬侧按 App 拆分。

## 已实现接口（MVP）

- 系统：`ping`、`getLicense`、`getOpenSubsonicExtensions`（**无需鉴权**）、`tokenInfo`（扩展 `apiKeyAuthentication`）、`getUser`（`username` 必填；非管理员仅可查自己；扩展字段 `avatarVersion` 毫秒时间戳）、`getAvatar`（[文档](https://opensubsonic.github.io/docs/endpoints/getavatar/)：按 `username` 返回头像二进制；`Cache-Control: no-cache` + `ETag`/`Last-Modified`；失败固定 `text/xml`；未设置头像/预设时回退平台 logo。客户端应在 `avatarVersion` 变化或进账号页时重拉 `getAvatar`，勿永久本地强缓存）
- 用户管理：`getUsers`、`createUser`、`updateUser`、`deleteUser`、`changePassword`（管理员；`changePassword` 亦可改自己）
- 浏览：`getMusicFolders`、`getIndexes`、`getArtists`、`getArtist`、`getAlbum`、`getSong`、`getAlbumList` / `getAlbumList2`（`newest`=最近添加按 mtime；`recent`=最近播放按 `recentPlays`/`scrobble`；另含 `frequent` / `starred` / `byGenre` / `byYear` / `random` / 字母序）、`getMusicDirectory`、`getGenres`、`getSongsByGenre`（流派歌曲分页：`genre` + `count`/`offset`）、`getVideos` / `getVideoInfo`（网络 MV：`om-…`，依赖 `community.mv`；未启用插件时 `getVideos` 为空列表）
- 检索：`search`（旧版扁平 match）、`search2` / `search3`（**一个搜索**：有关键词时本地 + 网络的歌曲 / 专辑 / 艺人合并；空 query / `*` 仅返回全库本地，供「全部歌曲」）、`getRandomSongs`、`getSimilarSongs` / `getSimilarSongs2`、`getTopSongs`（扩展 `topSongsByArtistId`：可用 `id`）、`getSonicSimilarTracks` / `findSonicPath`（扩展 `sonicSimilarity`：元数据近似分，非声学指纹）
- 媒体：`stream`（支持 `timeOffset` 转码起点，扩展 `transcodeOffset`；亦支持网络 MV `om-…`）、`download`、`getCoverArt`；柠檬扩展 `getLyricsByMeta` / `getCoverByMeta` / `getArtistAvatarByName` / `getArtistInfoByName`（扩展名 `mediaByMeta`，见 [箭头自定义接口](#media-apis)）（本地 APE/DSD 等难播格式会转 MP3，传 `maxBitRate` / `format=mp3` 时可转码；网络曲 `ol-…` 走 `download` 或 `stream?format=raw` 时自动按高到低音质阶梯取链并在下载前拦截短试听/广告片段，传 `maxBitRate` / `format=mp3` 按对应码率取链，未传参数时默认跟随用户 `player.playQuality` 设置）；`getTranscodeDecision`（**POST** + JSON `ClientInfo`）/ `getTranscodeStream`（扩展 `transcoding`）；`hls` / `getCaptions` 仍返回不支持
- 歌词：`getLyrics`、`getLyricsBySongId`（读文件内嵌标签 + 同名 `.lrc`；流媒体不会改原文件）
- 歌单：`getPlaylists`、`getPlaylist`、`createPlaylist`、`updatePlaylist`、`deletePlaylist`（本地自建；`getPlaylist` 也接受网络 `op-…`）
- 网络歌单搜索 / 详情（柠檬扩展 `onlinePlaylists`）：`searchOnlinePlaylists`、`getOnlinePlaylist`（见 [网络歌单接口](#online-playlists-api)）
- 网络 MV（柠檬扩展 `onlineMv` + 标准视频接口）：`searchOnlineMvs`、`getOnlineMv`；标准 `getVideos` / `getVideoInfo` / `stream?id=om-…` / `getCoverArt?id=om-…`（见 [网络 MV 接口](#online-mv-api)；**依赖已启用的 `community.mv` 插件**）
- 收藏 / 评分：`star`、`unstar`、`getStarred` / `getStarred2`（歌曲 + 专辑 + 艺人）、`setRating`（1–5，列表可带 `userRating`）
- 元信息：`getAlbumInfo` / `getAlbumInfo2`、`getArtistInfo` / `getArtistInfo2`（含本地相似艺人）
- 播放记录：`scrobble`（写入最近播放 / 播放统计，并更新 `getNowPlaying`）、`getNowPlaying`、`reportPlayback`（扩展 `playbackReport`）
- 播放队列：`getPlayQueue` / `savePlayQueue`；OpenSubsonic `getPlayQueueByIndex` / `savePlayQueueByIndex`（扩展 `indexBasedQueue`）
- 外链分享：`getShares`、`createShare`、`updateShare`、`deleteShare`（公开页 `/share/{id}?secret=…`，可流本地曲）
- 聊天：`getChatMessages`、`addChatMessage`
- Jukebox：`jukeboxControl`（无服务端扬声器，维护队列/状态供客户端兼容）
- 扫库：`startScan`、`getScanStatus`（对接柠檬本地库扫描任务）
- 播客（**OpenSubsonic 官方协议**）：见下方 [播客接口说明](#podcast-api)
- 网络电台（**Subsonic / OpenSubsonic**）：`getInternetRadioStations`、`createInternetRadioStation`、`updateInternetRadioStation`、`deleteInternetRadioStation`（见 [网络电台接口说明](#internet-radio-api)）
- 公共电台目录 / 搜索（柠檬扩展 `radioBrowser`）：`getPublicRadioStations`（`scope=hot|cn`）、`searchPublicRadio`（`query` / `q`）（见 [公共目录接口](#public-radio-api)）
- 电台封面：列表 / 搜索的 `coverArt` → 标准 `getCoverArt`（`rb-…` 公共台、`ir-…` 收藏台；见 [电台封面客户端对接](#radio-cover-client)）
- 情绪地图（柠檬扩展 `moodMap`）：见下方 [情绪地图接口](#mood-map-api)
- 播放历史 / 排行 / 每日推荐（**有标准走标准，否则柠檬自定义**）：专辑 `getAlbumList2?type=recent|frequent`；歌曲/歌手见扩展 `songLists` / `playHistory` / `playRank`；`dailyMix` → `getDailyMix`（见 [曲目列表 / 播放历史 / 排行](#song-lists-api)）

OpenSubsonic 官方扩展已声明并对接：`formPost`、`transcodeOffset`、`apiKeyAuthentication`、`transcoding`、`sonicSimilarity`、`topSongsByArtistId`、`songLyrics`、`getPodcastEpisode`、`playbackReport`、`indexBasedQueue`（另含柠檬扩展 `moodMap` / `radioBrowser` / `onlinePlaylists` / `onlineMv` / `songLists` / `playHistory` / `playRank` / `dailyMix`）。  


**说明：** 客户端独立「播客」能力请对接本节 OpenSubsonic 播客接口。部分 App 首页「有声书」专区仍只认道理鱼 / ABS，与播客协议无关；ABS 兼容层一般不推荐（见 [audiobookshelf.md](./audiobookshelf.md)）。网络电台请用下方 Internet Radio 接口（与 Web「我的电台」同步）；公共目录另见柠檬扩展 `radioBrowser`。收藏 / 歌单 / 电台与 Web 的同步约定见下方 [收藏 / 歌单 / 电台同步约定](#sync-conventions)。

## 收藏 / 歌单 / 电台同步约定

<a id="sync-conventions"></a>

App（Subsonic `/rest`）与柠檬 Web 共用**同一用户账号下的服务端数据**。一端写入后，另一端再拉列表即可看到；不是各存一份再对账。

### 总览

| 对象 | App 写入 | App 读取 | 服务端存储 | Web 对应 |
| --- | --- | --- | --- | --- |
| 歌曲 / 专辑 / 歌手收藏 | `star` / `unstar` | `getStarred2`（及 `getAlbumList2?type=starred`） | `library.favorites` / `favoriteAlbums` / `favoriteArtists` | 音乐库收藏 |
| 评分 | `setRating` | 列表字段 `userRating` | `library.ratings` | 曲目评分 |
| 最近播放 | `scrobble` | 专辑：`getAlbumList2?type=recent`；歌曲：`getRecentSongs`；歌手：`getRecentArtists` | `library.recentPlays` | 歌单卡「最近播放」（单曲/专辑/歌手） |
| 最多播放 | `scrobble`（计入 `playStats`） | 专辑标准：`getAlbumList2?type=frequent`；歌曲/专辑/歌手自定义：`getMostPlayedSongs` / `Albums` / `Artists`（可 `range=week\|all`） | `library.playStats` | 歌单卡「最多播放」（单曲/专辑/歌手 + 一周/全部） |
| 每日推荐 | （只读）`getDailyMix` | 同上 | 服务端按日种子即时生成，**不入库** | Web 另有客户端侧每日推荐（不同源） |
| 歌单 | `createPlaylist` / `updatePlaylist` / `deletePlaylist` | `getPlaylists` / `getPlaylist` | `library.customPlaylists` | 自建歌单（客户端本地搜索可基于此列表） |
| 网络歌单 | （只读）`searchOnlinePlaylists` / `getOnlinePlaylist` | 同上；`getPlaylist?id=op-…` 也可 | 音源代理，**不入库** | Web 搜索 → 歌单 |
| 我的电台 | `create` / `update` / `deleteInternetRadioStation` | `getInternetRadioStations` | 表 `radio_stations` | 电台 → 我的电台 |
| 公共目录 | （只读）`getPublicRadioStations` / `searchPublicRadio` | 同上 | Radio Browser 代理，**不入库** | 电台 → 公共目录（页内亦称全球公共频道） |

虚拟歌单 `pl-favorites`（「收藏」）为 `getStarred` 歌曲视图的只读入口；改收藏请用 `star` / `unstar`，不要用 `updatePlaylist` 改它。

### 机制说明

1. **同一存储**：Web 的 `/library/user-data`、`/radio/stations` 与 Subsonic 上述接口读写同一份数据。
2. **请求式同步**：无服务端主动推送到第三方 App。App 在进页、下拉刷新或回到前台时重新 `get*` 即可。
3. **Web 热更新**：Subsonic 写入收藏 / 歌单 / 评分 / 最近播放后，会推送 WebSocket `library:user-data-changed`（带 `revision`），已打开的 Web 页可即时刷新。电台变更走同一用户备份调度；Web 电台页需重新进入或自行拉 `/radio/stations`。
4. **歌单字段**：服务端以 Web 用的 `trackKeys` + `trackSnapshots` 为准；Subsonic 增删歌曲会同步维护，并兼容旧的 `tracks[{trackId}]`。App 侧仍按标准 `songId` / `songIdToAdd` / `songIndexToRemove` 调用即可。
5. **公共台 ≠ 收藏**：浏览 / 搜索 / 播放 `rb-…` 不会进入「我的电台」。收藏请再调 `createInternetRadioStation`（可传 `streamUrl`+`name`，或柠檬扩展 `id=rb-…` / `stationUuid`，服务端补全并标 `radio-browser`）。

### App 推荐顺序

| 场景 | 建议 |
| --- | --- |
| 收藏一首歌 | `star?id=<songId>` → 需要列表时 `getStarred2` |
| 取消收藏 | `unstar?id=<songId>`（专辑 / 艺人用 `albumId` / `artistId` 或同前缀 id） |
| 新建 / 改歌单 | `createPlaylist` / `updatePlaylist` → `getPlaylist` 核对 |
| 听公共台 | `searchPublicRadio` 或 `getPublicRadioStations` → 直连结果里的 `streamUrl` |
| 收藏公共台 | `createInternetRadioStation`（`id=rb-…` 或 `streamUrl`+`name`）→ `getInternetRadioStations` |
| 取消电台收藏 | `deleteInternetRadioStation?id=ir-…` |

详见 [网络电台](#internet-radio-api)、[公共目录](#public-radio-api)、[电台封面客户端对接](#radio-cover-client)、[radio.md](./radio.md)。

## 网络电台接口说明（Subsonic / OpenSubsonic）

<a id="internet-radio-api"></a>

对齐官方文档：

- [getInternetRadioStations](https://opensubsonic.github.io/docs/endpoints/getinternetradiostations/)（Since 1.9.0）
- [createInternetRadioStation](https://opensubsonic.github.io/docs/endpoints/createinternetradiostation/)（Since 1.16.0）
- [updateInternetRadioStation](https://opensubsonic.github.io/docs/endpoints/updateinternetradiostation/)
- [deleteInternetRadioStation](https://opensubsonic.github.io/docs/endpoints/deleteinternetradiostation/)

数据来自柠檬 Web **电台 → 我的电台**（收藏 / 自建流）。客户端一般直接播放返回的 `streamUrl`；少数 App 会用 `stream?id=ir-…`（服务端反向代理直播流）。

### 权限与探测

| 项 | 约定 |
| --- | --- |
| OpenSubsonic | 响应含 `openSubsonic: true` |
| 用户权限 | 登录用户可管理**自己的**电台列表（与 Web 一致）；**不强制** `adminRole`（官方文档写 admin，柠檬按个人收藏处理） |
| 列表探测 | [`getInternetRadioStations`](http://127.0.0.1:7983/rest/getInternetRadioStations.view) → `internetRadioStations.internetRadioStation` |
| 协议路径 | 标准 `/rest/*` |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 列表 | [`getInternetRadioStations`](http://127.0.0.1:7983/rest/getInternetRadioStations.view) | — |
| 添加 | [`createInternetRadioStation`](http://127.0.0.1:7983/rest/createInternetRadioStation.view) | `streamUrl`、`name`（官方必填）；或柠檬扩展 `id=rb-…` / `stationUuid` 收藏公共台；可选 `homepageUrl`、封面图 URL（`favicon` / `faviconUrl` / `cover` / `coverUrl` / `imageUrl`） |
| 更新 | [`updateInternetRadioStation`](http://127.0.0.1:7983/rest/updateInternetRadioStation.view) | `id`、`streamUrl`、`name`；可选 `homepageUrl`、封面图 URL（同上，柠檬扩展；官方无此字段） |
| 删除 | [`deleteInternetRadioStation`](http://127.0.0.1:7983/rest/deleteInternetRadioStation.view) | `id` |
| 封面 | [`getCoverArt`](http://127.0.0.1:7983/rest/getCoverArt.view) | `id` = `ir-…`（有 favicon / 上传封面时） |
| 播放（可选） | [`stream`](http://127.0.0.1:7983/rest/stream.view) | `id` = `ir-…`；**优先**用列表里的 `streamUrl` 直连 |

推荐顺序：`getInternetRadioStations` → 客户端播 `streamUrl`；需代理时再 `stream?id=ir-…`。

### ID 规则

| 对象 | id 前缀 | 示例 |
| --- | --- | --- |
| 网络电台 | `ir-` | `ir-<stationId>`（与 Web 电台 id 对应） |

`coverArt` 与电台 `id` 相同，可用于 `getCoverArt`。客户端如何拉公共搜索 / 收藏封面见 [电台封面客户端对接](#radio-cover-client)。

### 电台字段（internetRadioStation）

| 字段 | 说明 |
| --- | --- |
| `id` | 电台 id（`ir-…`） |
| `name` | 名称 |
| `streamUrl` | 直播流地址（http/https；可能为 m3u/pls，客户端或本站 `stream` 会解析） |
| `homePageUrl` | 主页（可选） |
| `coverArt` | 封面 id（OpenSubsonic；同 `id`） |

### 与 Web 的关系

- Web「我的电台」增删改 ↔ Subsonic create / update / delete / get 同步同一存储
- 公共目录浏览 / 搜索见下方 [公共目录接口](#public-radio-api)；仅播放不收藏 **不**进入 `getInternetRadioStations`
- 收藏 / 歌单 / 电台的完整同步约定见 [收藏 / 歌单 / 电台同步约定](#sync-conventions)；电台细节见 [radio.md](./radio.md)

## 公共目录接口（柠檬扩展 `radioBrowser`）

<a id="public-radio-api"></a>

代理 [Radio Browser](https://www.radio-browser.info/) 公共电台目录（与 Web「电台 → 公共目录 / 全球公共频道」同源）。`getOpenSubsonicExtensions` 声明扩展名：`radioBrowser`。

### 探测

| 项 | 约定 |
| --- | --- |
| 扩展列表 | [`getOpenSubsonicExtensions`](http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view) → 含 `radioBrowser` |
| 热门 / 国内 | [`getPublicRadioStations`](http://127.0.0.1:7983/rest/getPublicRadioStations.view) |
| 搜索 | [`searchPublicRadio`](http://127.0.0.1:7983/rest/searchPublicRadio.view) |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 公共目录 | [`getPublicRadioStations`](http://127.0.0.1:7983/rest/getPublicRadioStations.view) | `scope=hot\|cn`（默认 `hot`）；`size` / `limit`（默认 40，最大 100）；`offset`（换页） |
| 搜索 | [`searchPublicRadio`](http://127.0.0.1:7983/rest/searchPublicRadio.view) | `query` / `q`；可选 `tag`、`countrycode` / `cc`、`country`；`size` / `limit`；`offset` |
| 封面 | [`getCoverArt`](http://127.0.0.1:7983/rest/getCoverArt.view) | `id` = `rb-…`（有 favicon 时） |
| 播放（可选） | [`stream`](http://127.0.0.1:7983/rest/stream.view) | `id` = `rb-…`；**优先**直连结果里的 `streamUrl` |
| 收藏到我的电台 | [`createInternetRadioStation`](http://127.0.0.1:7983/rest/createInternetRadioStation.view) | `streamUrl`+`name`，或直接传 `id=rb-…` / `stationUuid`（服务端补全并标 `radio-browser`，与 Web 同源） |

无关键词时 `searchPublicRadio` 与空搜行为同 Web：按票选返回热门台。

### ID 规则

| 对象 | id 前缀 | 示例 |
| --- | --- | --- |
| 公共台（Radio Browser） | `rb-` | `rb-<stationuuid>` |
| 我的电台（收藏） | `ir-` | `ir-<stationId>` |

### 响应字段（`publicRadioStations.station[]`）

| 字段 | 说明 |
| --- | --- |
| `id` | `rb-…` |
| `name` | 台名 |
| `streamUrl` | 直播流（优先直连播放） |
| `homePageUrl` | 主页（可选） |
| `coverArt` | 同 `id`，供 `getCoverArt` |
| `stationUuid` | Radio Browser UUID |
| `country` / `countryCode` | 国家 / ISO 代码 |
| `tags` / `language` / `codec` / `bitrate` / `votes` | 元数据（有则返回） |
| `faviconUrl` | 原始图标 URL（可选；可直连，失败再走 `getCoverArt`） |
| `source` | 固定 `radio-browser` |

封面拉取步骤见 [电台封面客户端对接](#radio-cover-client)。

**JSON 示例**（节选）：

```json
{
  "subsonic-response": {
    "status": "ok",
    "openSubsonic": true,
    "publicRadioStations": {
      "scope": "hot",
      "count": 2,
      "station": [
        {
          "id": "rb-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
          "name": "Example FM",
          "streamUrl": "https://example.com/stream.mp3",
          "coverArt": "rb-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
          "countryCode": "US",
          "tags": "pop,hits",
          "source": "radio-browser"
        }
      ]
    }
  }
}
```

### 自测示例

```bash
# 应含 radioBrowser
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 热门公共台
curl -s "http://127.0.0.1:7983/rest/getPublicRadioStations.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&scope=hot&size=10"

# 国内台
curl -s "http://127.0.0.1:7983/rest/getPublicRadioStations.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&scope=cn&size=10"

# 搜索
curl -s "http://127.0.0.1:7983/rest/searchPublicRadio.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&query=jazz&size=10"
```

## 电台封面客户端对接（公共搜索 / 收藏）

<a id="radio-cover-client"></a>

公共目录搜索与「我的电台」收藏的封面，**统一走标准** [`getCoverArt`](https://opensubsonic.github.io/docs/endpoints/getcoverart/)，没有单独的电台封面扩展接口。列表 / 搜索结果里每条都会带 `coverArt`（一般等于电台 `id`），客户端用该值请求图片即可。

鉴权参数与其它 `/rest` 接口相同（`u` / `p` 或 token、`v`、`c`）。`size` 可选（像素边长）。

### 1. 公共目录搜索封面

1. 调用 `searchPublicRadio`（或 `getPublicRadioStations`）
2. 每条使用返回的 `coverArt`（一般等于 `id`，形如 `rb-…`）
3. 请求封面：

```http
GET /rest/getCoverArt.view?id=rb-<stationuuid>&size=300&u=...&p=...&v=1.16.1&c=YourApp
```

- 有图：返回 JPEG / PNG
- 无 favicon：返回 **404**，客户端用占位图即可
- 也可先试列表里的 `faviconUrl`（原始地址），失败再走 `getCoverArt`

### 2. 收藏（我的电台）封面

1. 调用 `getInternetRadioStations`
2. 每条使用 `coverArt`（等于 `id`，形如 `ir-…`）
3. 请求封面：

```http
GET /rest/getCoverArt.view?id=ir-<stationId>&size=300&u=...&p=...&v=1.16.1&c=YourApp
```

- 有本地上传封面或 favicon：返回图片
- 都没有：返回 **404**

### 3. 客户端注意

| 点 | 说明 |
| --- | --- |
| 统一入口 | 公共台、收藏台都走标准 `getCoverArt`，不要另造封面接口 |
| ID 别混 | 搜索结果用 `rb-…`；收藏后变 `ir-…`，要用**新列表**里的 `coverArt` |
| 缓存 | 可按 `id` + `size` 缓存；404 也宜短缓存，避免刷 |
| 占位图 | 404 表示无图，显示默认图标即可，勿反复狂刷 |
| 收藏公共台 | `createInternetRadioStation` 传 `id=rb-…` 或 `stationUuid`，之后封面走 `ir-…`；若已有封面 URL 可一并传 `favicon` / `faviconUrl` / `cover` / `coverUrl` |
| 编辑自定义封面 | 箭头等 App 编辑电台时可填封面图 URL；走 **`updateInternetRadioStation`**（或 create）的柠檬扩展参数写入，**不是**单独的自定义媒体接口；展示仍用 `getCoverArt?id=ir-…` |

### 4. 示例伪代码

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

> 若客户端已按上述方式请求仍无图，请提供具体 `id` 与响应状态码，便于排查是 favicon 缺失还是代理失败。

相关：[网络电台](#internet-radio-api)、[公共目录](#public-radio-api)、[radio.md](./radio.md)。

## 网络歌单接口（柠檬扩展 `onlinePlaylists`）

<a id="online-playlists-api"></a>

搜索各音源平台的**网络歌单**（与 Web「搜索 → 歌单」同源）。本地自建歌单继续用标准 `getPlaylists` / `getPlaylist`（`pl-…`），客户端可自行在本地列表上过滤；**不会**把网络结果塞进 `getPlaylists`。

`getOpenSubsonicExtensions` 声明扩展名：`onlinePlaylists`。

### 探测

| 项 | 约定 |
| --- | --- |
| 扩展列表 | [`getOpenSubsonicExtensions`](http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view) → 含 `onlinePlaylists` |
| 搜索 | [`searchOnlinePlaylists`](http://127.0.0.1:7983/rest/searchOnlinePlaylists.view) |
| 详情 | [`getOnlinePlaylist`](http://127.0.0.1:7983/rest/getOnlinePlaylist.view)（或标准 [`getPlaylist?id=op-…`](http://127.0.0.1:7983/rest/getPlaylist.view)） |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 搜索网络歌单 | `searchOnlinePlaylists` | `query` / `q`（必填）；可选 `source`（如 `kw` / `wy` / `tx`）；`size`/`limit`（默认 30，最大 100）；`offset` |
| 打开歌单 | `getOnlinePlaylist` 或 `getPlaylist` | `id=op-…` |
| 封面 | `getCoverArt` | `id=op-…`（同列表 `coverArt`） |
| 播放曲目 | `stream` | `id=ol-…`（详情 `entry[].id`） |

推荐顺序：`getOpenSubsonicExtensions` → `searchOnlinePlaylists?query=…` → `getOnlinePlaylist?id=op-…` → `stream?id=ol-…`。

### id 约定

| 前缀 | 含义 |
| --- | --- |
| `op-` | 网络歌单：`op-` + base64url(`source:playlistId`) |
| `ol-` | 网络曲（详情展开后的 `entry`） |
| `pl-` | 本地自建 / 虚拟收藏歌单（标准接口） |

### searchOnlinePlaylists

缺 `query` → 错误码 `10`。跨已启用音源并行搜索后合并去重；指定 `source` 时只搜该源。

**响应**（`subsonic-response.onlinePlaylists`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `playlist` | array | 歌单摘要（Subsonic Playlist 形） |
| `playlist[].id` | string | `op-…` |
| `playlist[].name` | string | 歌单名 |
| `playlist[].owner` | string | 创建者 |
| `playlist[].songCount` | number | 曲目数（搜索结果可能为平台估值） |
| `playlist[].coverArt` | string | 同 `id`，用 `getCoverArt` |
| `playlist[].source` | string | 音源（柠檬扩展字段） |
| `playlist[].comment` | string | 简介 |
| `query` / `source` / `offset` / `count` | | 回显 |

### getOnlinePlaylist / getPlaylist?id=op-…

拉取平台歌单详情，`entry[]` 为可 `stream` 的网络曲（`ol-…`）。失败或不存在 → 错误码 `70`。

### 自测示例

```bash
# 应含 onlinePlaylists
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 搜索网络歌单
curl -s "http://127.0.0.1:7983/rest/searchOnlinePlaylists.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&query=周杰伦&size=10"

# 指定音源
curl -s "http://127.0.0.1:7983/rest/searchOnlinePlaylists.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&query=流行&source=kw&size=10"

# 详情（把上一响应里的 id 填进来）
curl -s "http://127.0.0.1:7983/rest/getOnlinePlaylist.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&id=op-…"
```

## 网络 MV 接口（柠檬扩展 `onlineMv` + 标准视频）

<a id="online-mv-api"></a>

网络 MV **取链 / 列表 / 搜索**实现在第三方插件 `community.mv` 内；柠檬核心只做 Subsonic 协议映射。未安装或未启用该插件时：`searchOnlineMvs` / `getOnlineMv` 返回错误码 `50`；标准 `getVideos` 返回空列表。

客户端可先按**柠檬扩展**对接，后续也可直接走**标准** `getVideos` / `getVideoInfo` / `stream`（id 均为 `om-…`），便于兼容准备标准协议 MV 播放的客户端。

`getOpenSubsonicExtensions` 声明扩展名：`onlineMv`。

### 探测

| 项 | 约定 |
| --- | --- |
| 扩展列表 | `getOpenSubsonicExtensions` → 含 `onlineMv` |
| 搜索 | `searchOnlineMvs` |
| 详情 | `getOnlineMv` 或标准 `getVideoInfo?id=om-…` |
| 浏览 | 标准 `getVideos`（一页推荐/榜单，可选 `platform`） |
| 播放 | 标准 `stream?id=om-…` |
| 封面 | 标准 `getCoverArt?id=om-…` |

推荐顺序：`getOpenSubsonicExtensions` →（确认已启用 `community.mv`）→ `searchOnlineMvs?query=…` → `getVideoInfo?id=om-…` → `stream?id=om-…`。

### id 约定

| 前缀 | 含义 |
| --- | --- |
| `om-` | 网络 MV：`om-` + base64url(`platform:mvId`)，如 `tx:…` / `wy:…` / `kg:…` / `kw:…` |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 搜索 | `searchOnlineMvs` | `query` / `q`（必填）；可选 `platform` / `source`（`all`/`tx`/`wy`/`kg`/`kw`）；`size`/`limit`；`offset` |
| 详情 | `getOnlineMv` 或 `getVideoInfo` | `id=om-…` |
| 列表 | `getVideos` | 可选 `platform`、`size`、`offset`、`area`/`type`/`order`（单平台筛选） |
| 播放 | `stream` | `id=om-…`（支持 Range） |
| 封面 | `getCoverArt` | `id=om-…` |

### searchOnlineMvs

缺 `query` → 错误码 `10`。插件未启用 → `50`。

**响应**（`subsonic-response.onlineMvs`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `video` | array | Subsonic Child（`isVideo=true`，`type=video`） |
| `video[].id` | string | `om-…` |
| `video[].title` / `artist` / `duration` / `coverArt` | | 元数据 |
| `video[].source` | string | 平台（柠檬扩展字段） |
| `query` / `platform` / `offset` / `count` / `total` / `hasMore` | | 回显 |

### getVideos / getVideoInfo / stream

- `getVideos`：从插件拉一页 MV，映射为 `videos.video[]`（id=`om-…`）。
- `getVideoInfo`：返回 `videoInfo` + `video`；会顺带向平台取播链并缓存封面。
- `stream?id=om-…`：服务端向平台取链后反向代理（非直给 CDN 地址），便于客户端用标准播放器。

### 自测示例

```bash
# 应含 onlineMv
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 搜索
curl -s "http://127.0.0.1:7983/rest/searchOnlineMvs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&query=周杰伦&size=10"

# 标准列表
curl -s "http://127.0.0.1:7983/rest/getVideos.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10"

# 详情 / 播放（把上一响应里的 id 填进来）
curl -s "http://127.0.0.1:7983/rest/getVideoInfo.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&id=om-…"
# stream：浏览器或播放器打开 /rest/stream.view?id=om-…&u=…&p=…&v=1.16.1&c=curl
```

## 播客接口说明（OpenSubsonic）

<a id="podcast-api"></a>

对齐官方文档：

- [OpenSubsonic Endpoints](https://opensubsonic.github.io/docs/endpoints/)（播客相关）
- [getPodcasts](https://opensubsonic.github.io/docs/endpoints/getpodcasts/)
- [getPodcastEpisode](https://opensubsonic.github.io/docs/endpoints/getpodcastepisode/)（扩展名 `getPodcastEpisode`）
- [getNewestPodcasts](https://opensubsonic.github.io/docs/endpoints/getnewestpodcasts/) 等

数据来自柠檬 Web **播客**订阅；节目为**在线流**，不必本地下载。`getOpenSubsonicExtensions` 已声明扩展：`getPodcastEpisode`（另有 `formPost` / `transcodeOffset` / `apiKeyAuthentication` / `transcoding` / `sonicSimilarity` / `topSongsByArtistId` / `songLyrics` / `moodMap` / `radioBrowser` / `onlinePlaylists` / `songLists` / `dailyMix` 等）。

### 权限与探测

| 项 | 约定 |
| --- | --- |
| OpenSubsonic | 响应含 `openSubsonic: true`；扩展列表含 `getPodcastEpisode` |
| 用户权限 | [`getUser`](http://127.0.0.1:7983/rest/getUser.view) → `podcastRole: true` |
| 是否有订阅 | [`getPodcasts`](http://127.0.0.1:7983/rest/getPodcasts.view) → `podcasts.channel`（可先 `includeEpisodes=false`） |
| 协议路径 | 标准 `/rest/*` |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 扩展列表 | [`getOpenSubsonicExtensions`](http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view) | — |
| 频道列表 / 单频道 | [`getPodcasts`](http://127.0.0.1:7983/rest/getPodcasts.view) | `includeEpisodes`（默认 true）；`id`（频道 id） |
| 单集详情（OS 扩展） | [`getPodcastEpisode`](http://127.0.0.1:7983/rest/getPodcastEpisode.view) | `id`（单集 id）→ `podcastEpisode` |
| 最新单集 | [`getNewestPodcasts`](http://127.0.0.1:7983/rest/getNewestPodcasts.view) | `count`（默认 20） |
| 订阅 | [`createPodcastChannel`](http://127.0.0.1:7983/rest/createPodcastChannel.view) | `url`（RSS） |
| 退订 | [`deletePodcastChannel`](http://127.0.0.1:7983/rest/deletePodcastChannel.view) | `id`（频道 id） |
| 刷新 | [`refreshPodcasts`](http://127.0.0.1:7983/rest/refreshPodcasts.view) | 可选 `id` |
| 下载 / 删单集 | [`downloadPodcastEpisode`](http://127.0.0.1:7983/rest/downloadPodcastEpisode.view) · [`deletePodcastEpisode`](http://127.0.0.1:7983/rest/deletePodcastEpisode.view) | `id`；在线流 **占位成功** |
| 播放 | [`stream`](http://127.0.0.1:7983/rest/stream.view) | `id` = 单集 id（同 `streamId`） |
| 封面 | [`getCoverArt`](http://127.0.0.1:7983/rest/getCoverArt.view) | `id` = 频道 / 单集 id |
| 单集（Child） | [`getSong`](http://127.0.0.1:7983/rest/getSong.view) | `id` = 单集 id |
| 续听 | [`getBookmarks`](http://127.0.0.1:7983/rest/getBookmarks.view) · [`createBookmark`](http://127.0.0.1:7983/rest/createBookmark.view) · [`deleteBookmark`](http://127.0.0.1:7983/rest/deleteBookmark.view) | `position` 为 **毫秒** |

推荐顺序：`getOpenSubsonicExtensions` → `getPodcasts?includeEpisodes=false` → `getPodcasts?id=pc-…` 或 `getPodcastEpisode?id=pe-…` → `stream?id=pe-…` → `createBookmark`。

### ID 规则

| 对象 | id 前缀 | 示例 |
| --- | --- | --- |
| 频道（channel） | `pc-` | `pc-<feedId>` |
| 单集（episode） | `pe-` | `pe-<episodeId>` |

`streamId` 与单集 `id` 一致，可用于 `stream` / `getCoverArt` / `getPodcastEpisode` / 书签。

### 频道字段（channel）

| 字段 | 说明 |
| --- | --- |
| `id` | 频道 id（`pc-…`） |
| `url` | RSS 地址 |
| `title` | 标题 |
| `description` | 简介 |
| `coverArt` | 封面 id（同 `id`） |
| `originalImageUrl` | 原始封面 URL（若有） |
| `status` | `completed` / `error` |
| `errorMessage` | `status=error` 时原因 |
| `episode` | 单集数组（`includeEpisodes=false` 时可省略） |

### 单集字段（episode / podcastEpisode）

| 字段 | 说明 |
| --- | --- |
| `id` | 单集 id（`pe-…`） |
| `streamId` | 播放 id（与 `id` 相同） |
| `channelId` | 所属频道 |
| `parent` / `albumId` | 同频道 id |
| `title` / `album` / `artist` | 标题 / 节目名 / 作者 |
| `coverArt` | 封面 id |
| `description` | 单集简介 |
| `duration` | 时长（秒） |
| `publishDate` / `created` | ISO-8601 |
| `type` / `mediaType` | `podcast` |
| `contentType` / `suffix` | 如 `audio/mpeg` / `mp3` |
| `status` | 可播即为 `completed`（进度走书签） |
| `isDir` / `isVideo` | `false` |

### 自测示例

```bash
# 扩展列表（应含 getPodcastEpisode）
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 频道列表（不含单集）
curl -s "http://127.0.0.1:7983/rest/getPodcasts.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&includeEpisodes=false"

# 某频道；将 PC_ID 换成 channel.id
curl -s "http://127.0.0.1:7983/rest/getPodcasts.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&id=PC_ID"

# 单集详情（OpenSubsonic 扩展）
curl -s "http://127.0.0.1:7983/rest/getPodcastEpisode.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&id=PE_ID"

# 播放
curl -s -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:7983/rest/stream.view?u=USER&p=PASS&v=1.16.1&c=curl&id=PE_ID"
```

## 情绪地图接口（柠檬扩展）

<a id="mood-map-api"></a>

OpenSubsonic 扩展名：`moodMap`（见 `getOpenSubsonicExtensions`）。数据与 Web「情绪地图」总览同源：已分析曲目的 valence / arousal 坐标归类。仅返回当前用户可访问音乐目录内、且 `mood_status=ok` 的曲目。

### 探测

| 项 | 约定 |
| --- | --- |
| 扩展列表 | [`getOpenSubsonicExtensions`](http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view) → 含 `moodMap` |
| 协议路径 | 标准 `/rest/*`（`.view` 可选） |

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 分类 + 标签（含歌曲数） | [`getMoodMap`](http://127.0.0.1:7983/rest/getMoodMap.view) | — |
| 按分类/标签分页取曲 | [`getMoodSongs`](http://127.0.0.1:7983/rest/getMoodSongs.view) | `category` 或 `tag`；`offset`；`size` |
| 播放 / 封面 | [`stream`](http://127.0.0.1:7983/rest/stream.view) · [`getCoverArt`](http://127.0.0.1:7983/rest/getCoverArt.view) | `id` = 曲目 id（同 `song.id`） |

推荐顺序：`getOpenSubsonicExtensions` → `getMoodMap` → `getMoodSongs?category=…` / `tag=…` → `stream?id=…`。

### 分类与标签 id

| 类型 | id | 名称 | 说明 |
| --- | --- | --- | --- |
| 分类 | `happy` | 开心 | 互斥主分类 |
| 分类 | `heal` | 治愈 | 互斥主分类 |
| 分类 | `sad` | 伤感 | 互斥主分类 |
| 分类 | `fire` | 热血 | 互斥主分类 |
| 分类 | `night` | 深夜 | 互斥主分类 |
| 分类 | `travel` | 旅行 | 互斥主分类 |
| 标签 | 同上分类 id | 同名 | 可作 `tag=` 传入，口径与分类相同 |
| 标签 | `commute` | 通勤 | 区域标签（可与主分类重叠计数） |
| 标签 | `memory` | 回忆 | 区域标签（可与主分类重叠计数） |

### getMoodMap

无额外业务参数（仍需 Subsonic 鉴权：`u` / `p` 或 API Key 等）。

**响应**（`f=json` 时位于 `subsonic-response.moodMap`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `analyzedCount` | number | 已分析曲目总数 |
| `category` | array | 全部分类（含 `songCount=0`） |
| `category[].id` | string | 分类 id |
| `category[].name` | string | 显示名 |
| `category[].songCount` | number | 该分类歌曲数 |
| `tag` | array | 有曲目的标签（`songCount>0`）；含分类同名标签 + `commute` / `memory` |
| `tag[].id` / `name` / `songCount` | — | 同分类字段 |

**示例响应**：

```json
{
  "subsonic-response": {
    "status": "ok",
    "version": "1.16.1",
    "type": "Lemon Music",
    "openSubsonic": true,
    "moodMap": {
      "analyzedCount": 1280,
      "category": [
        { "id": "happy", "name": "开心", "songCount": 210 },
        { "id": "heal", "name": "治愈", "songCount": 320 },
        { "id": "sad", "name": "伤感", "songCount": 180 },
        { "id": "fire", "name": "热血", "songCount": 150 },
        { "id": "night", "name": "深夜", "songCount": 240 },
        { "id": "travel", "name": "旅行", "songCount": 180 }
      ],
      "tag": [
        { "id": "heal", "name": "治愈", "songCount": 320 },
        { "id": "night", "name": "深夜", "songCount": 240 },
        { "id": "happy", "name": "开心", "songCount": 210 },
        { "id": "commute", "name": "通勤", "songCount": 96 },
        { "id": "memory", "name": "回忆", "songCount": 140 }
      ]
    }
  }
}
```

### getMoodSongs

| 参数 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `category` | 与 `tag` 二选一 | — | 分类 id（见上表） |
| `tag` | 与 `category` 二选一 | — | 标签 id；若同时传，**以 `tag` 为准** |
| `offset` | 否 | `0` | 分页偏移 |
| `size` | 否 | `50` | 每页条数，最大 `500` |

缺 `category`/`tag` → 错误码 `10`；未知 id → 错误码 `70`。列表按曲名（大小写不敏感）再按路径升序。

**响应**（`subsonic-response.moodSongs`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `category` | string? | 本次使用的分类（若有） |
| `tag` | string? | 本次使用的标签（若有） |
| `offset` | number | 实际偏移 |
| `size` | number | 实际页大小 |
| `total` | number | 匹配总数（用于分页） |
| `song` | array | 标准 Subsonic **Child** 歌曲列表（含 `userRating` 等时与曲库一致） |

`song[]` 常用字段：`id`、`title`、`album`、`artist`、`albumId`、`artistId`、`coverArt`、`duration`、`path`、`suffix`、`contentType`、`isDir=false`、`type=music`。可用同一 `id` 调 `stream` / `getCoverArt` / `getSong`。

**示例响应**：

```json
{
  "subsonic-response": {
    "status": "ok",
    "version": "1.16.1",
    "type": "Lemon Music",
    "openSubsonic": true,
    "moodSongs": {
      "category": "happy",
      "offset": 0,
      "size": 20,
      "total": 210,
      "song": [
        {
          "id": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
          "parent": "al-…",
          "isDir": false,
          "title": "示例歌名",
          "album": "示例专辑",
          "artist": "示例艺人",
          "coverArt": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
          "duration": 240,
          "path": "/music/…",
          "suffix": "flac",
          "contentType": "audio/flac",
          "albumId": "al-…",
          "artistId": "ar-…",
          "type": "music",
          "mediaType": "song"
        }
      ]
    }
  }
}
```

### 自测示例

```bash
# 应含 moodMap
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 分类 + 标签 + 歌曲数
curl -s "http://127.0.0.1:7983/rest/getMoodMap.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 按分类分页
curl -s "http://127.0.0.1:7983/rest/getMoodSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&category=happy&offset=0&size=20"

# 按标签分页
curl -s "http://127.0.0.1:7983/rest/getMoodSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&tag=commute&size=20"
```

## 曲目列表 / 每日推荐（柠檬自定义接口）

<a id="song-lists-api"></a>

**原则：OpenSubsonic 有的严格走标准；没有的才用柠檬自定义扩展**（路径仍在 `/rest`，鉴权与 `ping` 相同）；**不会**做成虚拟歌单塞进 `getPlaylists`。第三方客户端需自行探测并调用。

### 探测

| 项 | 约定 |
| --- | --- |
| 扩展列表 | [`getOpenSubsonicExtensions`](http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view) → 含 `songLists`、`playHistory`、`playRank`、`dailyMix` |
| 协议路径 | 标准 `/rest/*`（`.view` 可选）；`f=json` 推荐 |

| 扩展名 | 接口 | 说明 |
| --- | --- | --- |
| `songLists` | `getNewestSongs` / `getRecentSongs` | 歌曲级最近添加 / 最近播放 |
| `playHistory` | `getRecentArtists` | 歌手级最近播放（专辑请用标准 `type=recent`；歌曲见 `songLists`） |
| `playRank` | `getMostPlayedSongs` / `getMostPlayedAlbums` / `getMostPlayedArtists` | 播放最多（支持 `range=week\|all`） |
| `dailyMix` | `getDailyMix` | 当日稳定的本地推荐列表 |

### Web 歌单卡 ↔ 协议（给客户端对接）

| Web 入口 | Tab | 协议 | 接口 |
| --- | --- | --- | --- |
| 最近播放 | 单曲（默认） | 自定义 `songLists` | `getRecentSongs` |
| 最近播放 | 专辑 | **OpenSubsonic 标准** | `getAlbumList2?type=recent` |
| 最近播放 | 歌手 | 自定义 `playHistory` | `getRecentArtists` |
| 最多播放 | 单曲（默认） | 自定义 `playRank` | `getMostPlayedSongs?range=week\|all` |
| 最多播放 | 专辑 | 标准 **或** 自定义 | 全部时间：`getAlbumList2?type=frequent`；要「最近一周」：`getMostPlayedAlbums?range=week` |
| 最多播放 | 歌手 | 自定义 `playRank` | `getMostPlayedArtists?range=week\|all` |

### 播放记录：标准 vs 自定义

| 需求 | 协议 | 接口 |
| --- | --- | --- |
| 最近播放**专辑** | **OpenSubsonic 标准** | `getAlbumList2?type=recent`（同源：`getAlbumList?type=recent`） |
| 最近播放**歌曲** | 柠檬自定义 `songLists` | `getRecentSongs`（Astiga 别名 `getLastplayedSongs`） |
| 最近播放**歌手** | 柠檬自定义 `playHistory` | `getRecentArtists` |
| 播放最多**专辑**（全部） | **OpenSubsonic 标准** | `getAlbumList2?type=frequent` |
| 播放最多歌曲/专辑/歌手 | 柠檬自定义 `playRank` | `getMostPlayedSongs` / `getMostPlayedAlbums` / `getMostPlayedArtists`（Astiga 歌曲别名 `getMostplayedSongs`） |
| 最近添加专辑 | **OpenSubsonic 标准** | `getAlbumList2?type=newest` |
| 最近添加歌曲 | 柠檬自定义 `songLists` | `getNewestSongs`（Astiga 别名 `getNewaddedSongs`） |
| 今日推荐 | 柠檬自定义 `dailyMix` | `getDailyMix` |

数据同源：Web / `scrobble` 写入的 `library.recentPlays`、`library.playStats`。电台与播客不进入最近播放 / 排行。

`type=recent` 条目可带 `played`；`type=frequent` / `getMostPlayed*` 条目带 `playCount`。仅返回当前能解析到本地库的项。

### 接口一览

| 能力 | 链接 | 主要参数 |
| --- | --- | --- |
| 最近播放专辑（标准） | [`getAlbumList2?type=recent`](http://127.0.0.1:7983/rest/getAlbumList2.view) | `type=recent`、`size`、`offset` |
| 最近添加歌曲 | [`getNewestSongs`](http://127.0.0.1:7983/rest/getNewestSongs.view) | `size`（或 `count`，默认 50，最大 500）、`offset` |
| 最近播放歌曲 | [`getRecentSongs`](http://127.0.0.1:7983/rest/getRecentSongs.view) | `size`/`count`、`offset` |
| 最近播放歌手 | [`getRecentArtists`](http://127.0.0.1:7983/rest/getRecentArtists.view) | `size`/`count`、`offset` |
| 播放最多歌曲 | [`getMostPlayedSongs`](http://127.0.0.1:7983/rest/getMostPlayedSongs.view) | `size`/`count`、`offset`、`range=all\|week` |
| 播放最多专辑 | [`getMostPlayedAlbums`](http://127.0.0.1:7983/rest/getMostPlayedAlbums.view) | 同上 |
| 播放最多歌手 | [`getMostPlayedArtists`](http://127.0.0.1:7983/rest/getMostPlayedArtists.view) | 同上 |
| 每日推荐 | [`getDailyMix`](http://127.0.0.1:7983/rest/getDailyMix.view) | `size`（默认 30，范围 10–100） |

推荐接入顺序：`getOpenSubsonicExtensions` → 确认扩展 → 标准 `getAlbumList2` + 上表自定义 → `stream?id=…` / `getCoverArt?id=…`。

### getNewestSongs / getRecentSongs / getRecentArtists

**响应**（`f=json`）：

| 根键 | 字段 | 说明 |
| --- | --- | --- |
| `newestSongs` / `recentSongs` | `song[]` | 标准 Child（可直接 `stream`）；`recentSongs` 可带 `played` |
| `recentArtists` | `artist[]` | 标准 ArtistID3 字段 + `played` |
| | `offset` / `count` | 分页回显 |

`getNewestSongs`：本地库按文件 `mtime`。  
`getRecentSongs` / `getRecentArtists`：读 `library.recentPlays`（`trackId` / `local:路径` / 歌名+歌手回退）；仅返回当前能解析到的本地项。

### getMostPlayedSongs / Albums / Artists

扩展名 `playRank`。数据来自 `library.playStats`；`range=week` 用 `recentAts` 近似近一周。

**响应根键**：`mostPlayedSongs.song[]` / `mostPlayedAlbums.album[]` / `mostPlayedArtists.artist[]`（另带小写别名兼容 Astiga）。条目含 `playCount`。

### getDailyMix

仅用**本地库**：约一半来自收藏 / 常听口味，一半来自较新文件探索；按「上海时区日期 + 用户」种子打乱，**同日同用户结果稳定**（不拉在线音源）。与 Web「每日推荐」思路相近，但**不共享** Web 客户端本地缓存的那一份歌单。

**响应**（`subsonic-response.dailyMix`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `date` | string | `YYYY-MM-DD`（Asia/Shanghai） |
| `song` | array | Child 歌曲列表 |
| `count` | number | 条数 |

### 自测示例

```bash
# 应含 songLists、playHistory、playRank、dailyMix
curl -s "http://127.0.0.1:7983/rest/getOpenSubsonicExtensions.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

# 专辑（标准）：最近添加 / 最近播放 / 常听
curl -s "http://127.0.0.1:7983/rest/getAlbumList2.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&type=newest&size=5"
curl -s "http://127.0.0.1:7983/rest/getAlbumList2.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&type=recent&size=5"
curl -s "http://127.0.0.1:7983/rest/getAlbumList2.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&type=frequent&size=5"

# 歌曲 / 歌手（柠檬自定义）
curl -s "http://127.0.0.1:7983/rest/getNewestSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10"
curl -s "http://127.0.0.1:7983/rest/getRecentSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10"
curl -s "http://127.0.0.1:7983/rest/getRecentArtists.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10"
curl -s "http://127.0.0.1:7983/rest/getMostPlayedSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10&range=all"
curl -s "http://127.0.0.1:7983/rest/getMostPlayedAlbums.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10&range=week"
curl -s "http://127.0.0.1:7983/rest/getMostPlayedArtists.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=10&range=all"
curl -s "http://127.0.0.1:7983/rest/getDailyMix.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=30"
```

## 快速自测

```bash
# 将 USER/PASS 换成你的账号；f=json 便于查看
curl -s "http://127.0.0.1:7983/rest/ping.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

curl -s "http://127.0.0.1:7983/rest/getMusicFolders.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"

curl -s "http://127.0.0.1:7983/rest/getAlbumList2.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&type=newest&size=5"

curl -s "http://127.0.0.1:7983/rest/getNewestSongs.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json&size=5"

curl -s "http://127.0.0.1:7983/rest/getDailyMix.view?u=USER&p=PASS&v=1.16.1&c=curl&f=json"
```

## 说明与限制

- 映射本地 SQLite 音乐库索引与用户歌单/收藏；歌单同时包含本地曲（`local:路径` / `trackId`）与网络曲（`source:id`，Subsonic id 为 `ol-…`，`stream` 走音源取链代理）。
- `search2` / `search3` 有关键词时：本地优先，再用网络结果填满名额——歌曲 `ol-…`、专辑 `oa-…`、艺人 `oar-…`。点进网络专辑/艺人会拉在线详情；元数据会缓存以便 `stream` / 封面 / 歌词。网络**歌单**不在 `search3` 内，请用扩展 `searchOnlinePlaylists`（id=`op-…`）。
- 网络曲需已启用对应平台（有激活音源时走插件；否则可用内置平台）；取链失败时该曲可能无法播放。
- APE / DSD 等难播格式：`stream` 会尽量转 MP3；也可由客户端传 `maxBitRate` / `format=mp3` 触发转码（需服务器已装 ffmpeg）。
- 与原生 `/api`、`/api/v1` 并存，互不影响。

## 箭头自定义接口（歌词 / 封面 / 艺人头像 / 简介）

<a id="media-apis"></a>

箭头音乐可在「歌词来源 / 封面接口 / 艺术家头像接口 / 艺术家简介接口」中添加**自定义服务**。添加方式为深链（参数值须 **URL 编码**）；`url` 必填，`title`、`headers` 可省略；未提供 `title` 时默认用接口域名；`headers` 支持 JSON 或 `key: value`。

| 类型 | 深链 `type` | 深链模板 |
| --- | --- | --- |
| 歌词 | `lyric` | `amcfy://app/api?type=lyric&url={url}&title={title}&headers={headers}` |
| 封面 | `album-cover` | `amcfy://app/api?type=album-cover&url={url}&title={title}&headers={headers}` |
| 艺人头像 | `artist-avatar` | `amcfy://app/api?type=artist-avatar&url={url}&title={title}&headers={headers}` |
| 艺人简介 | `artist-info` | `amcfy://app/api?type=artist-info&url={url}&title={title}&headers={headers}` |

下方 `HOST` = `http://<柠檬主机>:7983`（外网换成你的域名 / HTTPS）。鉴权优先用 **API Key**（设置 → 账号管理 → Subsonic 连接），填进 Headers：`Authorization: Bearer <apiKey>`；也可用 URL 查询参数 `u` / `p`（连接密码）。

---

### 1. 歌词接口（`type=lyric`）

箭头表单约定：

| 项 | 说明 |
| --- | --- |
| 方法 | `GET` |
| 服务地址 | 可直接返回歌词的 URL；支持占位符（常见 `{title}` / `{artist}` / `{album}` / `{duration}`） |
| Headers | 每行一个，`key: value` |
| 歌词路径 | JSON 路径，用于从响应里取出歌词正文；纯文本响应可留空 |

**对接柠檬：**

1）推荐：柠檬扩展 **`getLyricsByMeta`**（返回**纯文本**歌词；箭头「歌词路径」留空即可）：

```text
HOST/rest/getLyricsByMeta.view?artist={artist}&title={title}&c=amcfy&v=1.16.1
```

2）也可继续用标准 `getLyrics`（JSON）：

```text
HOST/rest/getLyrics.view?artist={artist}&title={title}&f=json&c=amcfy&v=1.16.1
```

- Headers（API Key 时）：

```text
Authorization: Bearer <apiKey>
```

- 歌词路径：`getLyricsByMeta` 留空；`getLyrics` 填：

```text
["subsonic-response"].lyrics.value
```

或（部分解析器）：

```text
subsonic-response.lyrics.value
```

- 深链示例（先把 `url` / `title` / `headers` 各自 URL 编码后再拼）：

```text
amcfy://app/api?type=lyric&url=<编码后的服务地址>&title=%E6%9F%A0%E6%AA%AC%E6%AD%8C%E8%AF%8D&headers=<编码后的Headers>
```

说明：本地内嵌 / `.lrc` 优先，没有再在线取词。`getLyricsByMeta` 属扩展 `mediaByMeta`。曲目 id 场景仍可用 [`getLyricsBySongId`](http://127.0.0.1:7983/rest/getLyricsBySongId.view)。

---

### 2. 封面接口（`type=album-cover`）

箭头表单约定：

| 项 | 说明 |
| --- | --- |
| 方法 | `GET` |
| 服务地址 | 返回**图片二进制**或 **302 到图片**；占位符 `{title}` / `{artist}` / `{album}` |
| Headers | 如 `Content-Type: image/*`、`Authorization: Bearer …` |

**对接柠檬：**

1）有曲库 **id** 时仍用标准 `getCoverArt`（曲目 / 专辑 `al-…` / 艺人 `ar-…` / 歌单 `pl-…` / 播客 `pc-…` `pe-…` 等）：

```text
HOST/rest/getCoverArt.view?id={id}&size=500&c=amcfy&v=1.16.1
```

2）箭头自定义封面只有 `{title}` / `{artist}` / `{album}`、没有曲库 id 时，用柠檬扩展 **`getCoverByMeta`**（先本地内嵌，再按歌名在线搜图；返回图片二进制）：

```text
HOST/rest/getCoverByMeta.view?title={title}&artist={artist}&album={album}&size=500&c=amcfy&v=1.16.1
```

Headers：

```text
Authorization: Bearer <apiKey>
```

深链（自定义封面推荐走 `getCoverByMeta`）：

```text
amcfy://app/api?type=album-cover&url=<编码后的服务地址>&title=%E6%9F%A0%E6%AA%AC%E5%B0%81%E9%9D%A2&headers=<编码后的Headers>
```

说明：`getCoverByMeta` 在 `getOpenSubsonicExtensions` 里挂在柠檬扩展名 `mediaByMeta`。无命中时返回 404。

---

### 3. 艺术家头像接口（`type=artist-avatar`）

箭头表单约定：

| 项 | 说明 |
| --- | --- |
| 方法 | `GET` |
| 服务地址 | 使用 `{artist}` 代表艺术家名称；返回图片或跳转图片 |
| Headers | 同上 |

**对接柠檬：**

1）有艺人 **id** 时：`getCoverArt`（本地多为 `ar-…`，网络为 `oar-…`）：

```text
HOST/rest/getCoverArt.view?id={id}&size=500&c=amcfy&v=1.16.1
```

2）箭头自定义艺人头像只有 `{artist}` 时，用柠檬扩展 **`getArtistAvatarByName`**（按艺人名补网络头像；返回图片二进制）：

```text
HOST/rest/getArtistAvatarByName.view?artist={artist}&size=500&c=amcfy&v=1.16.1
```

Headers：

```text
Authorization: Bearer <apiKey>
```

深链模板：

```text
amcfy://app/api?type=artist-avatar&url=<编码后的服务地址>&title=%E6%9F%A0%E6%AA%AC%E8%89%BA%E4%BA%BA%E5%A4%B4%E5%83%8F&headers=<编码后的Headers>
```

说明：同属扩展 `mediaByMeta`；无命中返回 404。库内无头像时多为在线补全或专辑图顶替。

---

### 4. 艺术家简介接口（`type=artist-info`）

箭头表单约定：

| 项 | 说明 |
| --- | --- |
| 方法 | `GET` |
| 服务地址 | 使用 `{artist}`；返回 JSON 或纯文本 |
| Headers | 如 `Content-Type: application/json`、`Authorization: Bearer …` |
| 简介 JSON 路径 | 如 `data[0].bio`；纯文本可留空 |

**对接柠檬：**

1）推荐：柠檬扩展 **`getArtistInfoByName`**（扁平 JSON；简介路径填 `biography`）：

```text
HOST/rest/getArtistInfoByName.view?artist={artist}&c=amcfy&v=1.16.1
```

响应示例：

```json
{ "name": "周杰伦", "biography": "…", "img": "https://…", "source": "wy" }
```

简介 JSON 路径：

```text
biography
```

2）也可继续用标准 `getArtistInfo2`（按 id 或 `name=`）：

```text
HOST/rest/getArtistInfo2.view?name={artist}&f=json&c=amcfy&v=1.16.1
```

简介 JSON 路径：

```text
["subsonic-response"].artistInfo2.biography
```

Headers：

```text
Authorization: Bearer <apiKey>
```

深链模板：

```text
amcfy://app/api?type=artist-info&url=<编码后的服务地址>&title=%E6%9F%A0%E6%AA%AC%E8%89%BA%E4%BA%BA%E7%AE%80%E4%BB%8B&headers=<编码后的Headers>
```

说明：`getArtistInfoByName` 属扩展 `mediaByMeta`；按艺人名向已启用平台检索补全。`getArtistInfo2` 仍返回完整 `artistInfo2`（含 `*ImageUrl` / `similarArtist`）。

---

### 填写检查清单

1. 深链里的 `url` / `title` / `headers` **整段 URL 编码**后再写入 `amcfy://…`。  
2. 柠檬建议用 API Key + `Authorization: Bearer …`，避免把密码写进 URL。  
3. 四类自定义源推荐柠檬扩展（均属 `mediaByMeta`）：歌词 `getLyricsByMeta`（路径留空）· 封面 `getCoverByMeta` · 头像 `getArtistAvatarByName` · 简介 `getArtistInfoByName`（路径 `biography`）。  
4. 若仍用标准 `getLyrics` / `getArtistInfo2`，务必填对 JSON 路径。  
5. 封面 / 头像须返回图片流（或重定向到图片），不要返回 HTML。  
6. 同一柠檬实例可同时：Subsonic 连库播放 + 上述自定义来源补歌词 / 图 / 简介。
