# 柠檬音乐 · 插件规范（pluginApiVersion = 1）

> 契约定稿：能力清单、注册 API、清单格式、权限与沙箱。  
> 产品边界见 [plugin-handoff.md](./plugin-handoff.md)（商店侧栏、播客/电台预置、音源插件化且去柠檬宣发）。  
> 落雪 / 澜音 / MusicFree / BakaMusic **单源脚本协议不改**。

相关文档：[插件教程](./plugin-tutorial.md) · [开发者指南](./developer-guide.md) · [交接](./plugin-handoff.md)

---

## 1. 目标与非目标

### 目标

- 核心可在**不装任何在线音源插件**时完整运行：本地库、播放、标签、Subsonic 本地、本地曲在线补全（**不含**播客/电台页：二者为预置插件）。
- **插件商店在左侧栏**：浏览预置、一键启用、本地导入、卸载；**导入即开、卸载即关**。
- **官方预置插件**（包内自带、不用外下）：至少 **播客**、**电台**，商店一键启用。
- **在线音源全部由插件提供**：须还原现有搜 / 发现 / 取链试听 / 网络下载 / 音源导入与管理 / 监测 / Subsonic 网络等**功能与样式**；可一个大包或用户自研小包。
- **不以柠檬名义对外宣发音源能力**（合规：音源不作为柠檬官方卖点 / 署名推广）；宿主 UI 仍按能力门控显示，文案避免「柠檬官方音源」。
- 人人可按本规范 + 教程做自定义插件（含小音源包）。

### 非目标（本期不做）

- 不改落雪 / MusicFree 等单源脚本协议（仍由音源类插件内部经现有沙箱加载）。
- 不把**本地库** / **播放器壳** / **账户与路径**做成插件。
- 不做强制签名审核流、付费商店（商店壳与预置/导入先做）。
- 本地曲在线补全**不迁入**音源插件（留在核心）。

---

## 2. 能力清单

| Capability ID | 有对应插件时 | 无插件时 | 归属 |
| --- | --- | --- | --- |
| `podcast` | 播客侧栏与页、订阅/进度等 | 隐藏播客入口 | **官方预置**插件 |
| `radio` | 电台侧栏与页 | 隐藏电台入口 | **官方预置**插件 |
| `onlineSearch` | 多平台搜歌 / 专辑 / 歌单 | 入口隐藏 | 音源类插件 |
| `discover` | 推荐 / 榜 / 新歌新碟等 | 无发现页 | 音源类插件 |
| `playUrlResolve` | 网络曲取链试听 | 不播网络曲 | 音源类插件 |
| `onlineDownload` | 网络下载入队与音质策略 | 下载页仅本地相关 | 音源类插件 |
| `sourceManage` | 设置「音源管理」整页（导入/激活/监测） | Tab 隐藏 | 音源类插件 |
| `onlineSubsonic` | `search3` 合并网络、`ol-` / `op-` 等 | 仅本地；网络 id 提示 | 音源类插件 |

**核心行为（不单独 register）：**

| 行为 | 说明 |
| --- | --- |
| 网络条目隐藏 | 无 `playUrlResolve` 时不播网络曲；无 `onlineSearch`/`discover` 时隐藏对应侧栏 |
| 本地曲在线补全 | **封面 / 歌词 / 标签匹配始终可用**；不依赖音源包是否启用（沿用已激活脚本） |
| 侧栏商店 | 始终可见；预置包一键启用 |

**永不作为可搬走的 capability：** 本地库扫描与索引、播放器壳、账户与路径管理。

音源类插件可注册上表 `online*` 的全部或子集；大包应一次注册全部 `online*` 以对齐现网。允许用户自研小包；同一 `capabilityId` 同时仅一个插件持有（见 §6）。

### 无音源类插件时的产品行为

| 面 | 行为 |
| --- | --- |
| Web 路由 | 隐藏 `/search`、`/discover*`；保留 `/library/search` |
| 设置 | 无音源管理、无音源监测 |
| 下载 | 去掉「仅网络下载」相关入口 |
| 播放 | 不解析、不播放网络曲 |
| 服务端启动 | 不做网络曲库 / 发现预热、不预载音源元数据 |
| Subsonic | 只搜 / 流本地；遇到网络链提示「当前无网络源插件」，引导在插件商店导入或改播本地 |
| 插件商店 | 仍可启用预置播客/电台；音源依赖用户导入/发现（不以柠檬音源名义宣发） |

### 无播客 / 电台插件时

| 面 | 行为 |
| --- | --- |
| 侧栏 | 隐藏「播客」「电台」 |
| 路由 | `/podcasts*`、`/radio` 不可达或提示去商店启用预置插件 |

---

## 3. 版本契约

| 字段 | 含义 |
| --- | --- |
| 核心 `pluginApiVersion` | 当前为 **`1`** |
| 清单 `engines.lemonPlugin` | 插件声明所需的核心 API 主版本（整数） |

加载规则：

1. 读取 `lemon-plugin.json`。
2. 若 `engines.lemonPlugin !==` 核心 `pluginApiVersion` → **拒绝加载**，提示升级应用或插件。
3. 仅主版本精确匹配（v1 不做范围表达式）；日后若引入兼容范围，另开 `pluginApiVersion = 2` 说明。

---

## 4. 清单格式 `lemon-plugin.json`

插件包形态：

- **推荐**：zip，根目录含 `lemon-plugin.json` + `main` 指向的入口文件；
- **亦可**：单目录（开发用），同级放置清单与入口。

```json
{
  "id": "community.online-sources",
  "name": "在线音源",
  "version": "1.0.0",
  "description": "搜索、发现、取链试听、网络下载与音源管理（第三方功能包，非柠檬官方宣发）",
  "homepage": "https://example.com/my-plugin",
  "engines": { "lemonPlugin": 1 },
  "main": "index.js",
  "permissions": [
    "net",
    "routes",
    "ui.routes",
    "library.read",
    "settings.read"
  ],
  "contributes": {
    "capabilities": [
      "onlineSearch",
      "discover",
      "playUrlResolve",
      "onlineDownload",
      "sourceManage",
      "onlineSubsonic"
    ]
  }
}
```

> 上例为音源类功能示意（中性 id，避免「柠檬官方音源」宣发）。预置播客/电台用 `lemon.podcast` / `lemon.radio`，`contributes.capabilities` 为 `["podcast"]` 或 `["radio"]`，permissions 按需收敛。

### 字段说明

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 全局唯一，建议 reverse-DNS（如 `community.online-sources`、`com.example.hello-search`）；音源类包勿用 `lemon.` 前缀 |
| `name` | 是 | 展示名 |
| `version` | 是 | 插件自身 semver 字符串 |
| `description` | 否 | 简介 |
| `homepage` | 否 | 插件主页 / 文档 / 仓库链接；**有值时必须是 `http://` 或 `https://` URL**，非法则拒绝加载；商店页会显示「访问插件首页」 |
| `engines.lemonPlugin` | 是 | 必须为 `1`（与当前核心一致） |
| `main` | 是 | 相对包根的入口模块（ESM） |
| `access` | 否 | 插件默认访问范围：`"admin"`（仅管理员）或 `"all"`（全员可用，缺省默认 `"all"`）；非法值将被宿主拒绝加载 |
| `permissions` | 是 | 权限字符串数组，见 §5；未声明的权限不可用 |
| `contributes.capabilities` | 是 | 拟注册的能力 ID 列表；实际 `register` 时不得超出此列表 |

---

## 5. 权限列表

| 权限 | 允许的行为 |
| --- | --- |
| `net` | 经核心提供的 HTTP 客户端出站请求（禁止插件私自 `require('http')` 绕过） |
| `routes` | 向 Express 注册 `/api/plugins/ext/<pluginId>/…` 需会话鉴权子路由 |
| `routes.public` | 向 Express 注册 `/api/plugins/pub/<pluginId>/…` 免 Web 会话鉴权公开子路由（并允许调用 `api.services.authenticateRequest(req)` 按需验签 Web 会话或 Subsonic 凭据） |
| `ui.routes` | 声明前端路由/菜单贡献（由核心按能力门控合并） |
| `library.read` | 只读访问当前用户可见的曲库索引元数据（路径列表、标签字段） |
| `library.write` | 写曲库相关数据（一期官方大包不需要；自定义插件慎用） |
| `settings.read` | 读与插件相关的用户设置项 |
| `settings.write` | 写插件私有设置命名空间 |
| `events.play` | 通过 `api.on('play.resolved', handler)` 订阅播放取链成功事件（脱敏元数据，不含鉴权 URL / 票据） |
| `events.library` | 通过 `api.on('library.favorites.changed', handler)` 订阅用户收藏变更 diff 事件（含 `origin` 来源标识） |
| `download.enqueue` | 通过 `api.services.enqueueDownload(userId, track, opts)` 请求宿主合规下载入队（受用户下载权限、`onlineDownload` 能力与目录策略约束） |

规则：

- 清单未声明的权限，运行时 API 调用直接抛错 / 返回拒绝。
- `contributes.capabilities` 中若含 `playUrlResolve` / `onlineSearch` 等通常需要 `net`；核心可在加载时做软校验并警告，但不替代显式声明。

---

## 6. 注册 API（核心契约）

实现落点（接线阶段）：例如 `server/plugin/capabilityRegistry.js`、`server/plugin/loader.js`。

### 6.1 核心导出（概念）

```js
/** 当前核心插件 API 版本 */
export const PLUGIN_API_VERSION = 1

/**
 * 由插件在 activate 内调用。
 * @param {string} pluginId 须与清单 id 一致
 * @param {{ apiVersion: number, capabilities: Record<string, object> }} payload
 */
registerCapabilities(pluginId, payload)

/** 卸载：移除该插件注册的全部能力、路由与 UI 贡献 */
unregisterPlugin(pluginId)

hasCapability(capabilityId)
getCapability(capabilityId) // 无则 null
listCapabilities() // string[]
```

### 6.2 `registerCapabilities` 约定

```js
registerCapabilities(pluginId, {
  apiVersion: 1,
  capabilities: {
    onlineSearch: {
      searchSongs: async (query, opts) => { /* ... */ },
      searchAlbums: async (query, opts) => { /* ... */ },
      searchPlaylists: async (query, opts) => { /* ... */ },
    },
    discover: {
      // 与现有 discover 入口对齐的方法集（接线时按 discoverSdk 对齐）
    },
    playUrlResolve: {
      resolvePlayUrl: async (track, opts) => { /* { url, ... } */ },
    },
    onlineDownload: {
      // 可由 playUrlResolve + 核心 download 队列消费；大包可提供补充 hooks
    },
    sourceManage: {
      // hooks；或依赖 permissions.routes 自挂管理 API
    },
    onlineSubsonic: {
      searchOnline: async (query, opts) => { /* ... */ },
      resolveStreamMeta: async (onlineId, opts) => { /* ... */ },
    },
  },
})
```

约束：

1. `payload.apiVersion` 必须等于 `PLUGIN_API_VERSION`。
2. `capabilities` 的 key **只能**是清单 `contributes.capabilities` 的子集。
3. 同一 `capabilityId` 同时只允许一个插件持有；后注册冲突则拒绝并保留先注册者（或卸载后再装）。
4. `unregisterPlugin` 必须幂等。

### 6.3 插件入口生命周期

入口模块默认导出或命名导出：

```js
export async function activate(api) {
  // api: { pluginId, registerCapabilities, permissions, log, http?, ... }
  api.registerCapabilities({
    apiVersion: 1,
    capabilities: { /* ... */ },
  })
}

export async function deactivate() {
  // 可选；核心仍会调用 unregisterPlugin(pluginId)
}
```

- **导入 / 覆盖升级** → 校验清单 / 版本 / 权限 → 若已有旧活跃实例则先对原实例调用 `deactivate()` 并清理注册项 → 加载新 `main` → `activate` → 成功才标记已启用。
- **停用 / 卸载** → 对已缓存的原模块实例调用 `deactivate(ctx)`（绝不重新加载新实例）→ `unregisterPlugin`（自动清理能力、HTTP 路由、UI 贡献与事件监听器）→（卸载时）删除包文件。
- 无「包内半开」：不做「已导入但关闭在线」的二级开关；要关就卸载。

### 6.4 可选事件钩子与受控宿主服务（`pluginApiVersion = 1` 向后兼容扩展）

`activate(api)` 可选使用以下宿主能力（旧插件忽略即可，完全向后兼容）：

1. **事件订阅 `api.on(eventName, handler)`**（返回幂等 `unsubscribe()`；插件停用/卸载时由 `unregisterPlugin(pluginId)` 自动解绑；派发采用异步隔离，单监听器异常不影响宿主或其它插件）：
   - `play.resolved`（需 `events.play` 权限）：`POST /api/play/url` 成功返回后触发，载荷 `{ userId, track, quality, mimeType, local, resolvedAt }`，不包含 `ticket`/`token`/`cookie` 或带鉴权参数的原始 URL。
   - `library.favorites.changed`（需 `events.library` 权限）：`setLibraryUserData` 写入 `library.favorites` 且存在增删变化时触发，载荷 `{ userId, origin: 'user' | 'subsonic' | 'backup', added, removed, timestamp }`（插件可按 `origin === 'backup'` 跳过备份恢复批量事件）。
2. **受控宿主服务 `api.services`**：
   - `checkTrackExistsInLibrary(userId, { name, singer, album })`（需 `library.read` 权限）：复用宿主同曲索引与目录查重逻辑，结果严格收敛在目标用户可访问目录内。
   - `enqueueDownload(userId, track, opts)`（需 `download.enqueue` 权限）：强制校验 `onlineDownload` 能力、`isDownloadAllowedForUser`、平台启用状态、激活音源及 `download.pathPolicy` / 用户目录边界，禁止指定 `replacePath` 或强制覆写本地文件。

### 6.5 访问权限控制与角色隔离（`access`）

宿主对插件提供统一的 fail-closed 访问控制：

1. **生效策略优先级**：管理员显式覆盖（持久化于 `plugins-state.json` 的 `accessOverrides[pluginId]`）> 清单默认 `lemon-plugin.json` 的 `access` 字段 > `"all"`（完全向后兼容存量插件）。
2. **管理员策略接口**：
   - `GET /api/plugins`：管理员返回全部插件及其 `defaultAccess`、`accessOverride`、`effectiveAccess`；普通用户仅返回自身可见的插件与能力。
   - `PUT /api/plugins/access`（仅管理员）：body `{ id, access: "admin" | "all" | "default" }`（`"default"` 清除覆盖并恢复清单默认），更新立即生效无需重启；插件卸载时自动清理其 `accessOverrides` 残留。
3. **四层 fail-closed 隔离**：
   - **`GET /api/plugins/bootstrap` 角色过滤**：普通用户响应中彻底剔除 `effectiveAccess === "admin"` 插件的 `plugins`、`capabilities`、`registry`、`ui.nav`、`ui.routes` 与对应 `flags`，侧栏不可见且不注册动态路由。
   - **`/api/plugins/ext/:pluginId/*` 硬拦截**：非管理员访问 `"admin"` 插件扩展路由直接返回 `403`（`code: "PLUGIN_ADMIN_ONLY"`）。
   - **`/api/plugins/assets/:pluginId/*` 硬拦截**：通过会话 Cookie / Bearer Token 鉴权；未登录或非管理员访问 `"admin"` 插件前端静态资源直接返回 `403`（`code: "PLUGIN_ADMIN_ONLY"`）。
   - **事件总线非管理员隔离**：当事件载荷包含 `userId` 且触发用户非管理员时，宿主自动跳过派发给所有 `effectiveAccess === "admin"` 的插件监听器；无用户上下文的纯系统后台事件保持正常派发。

### 6.6 前端门控与路由命名安全

- 建议接口：`GET /api/plugins/capabilities`（或并入 bootstrap），返回当前已注册能力 ID 列表。
- 路由与菜单**只问** `has('discover')` 等，禁止硬编码「必有音源」。
- 插件动态路由名在前端统一规范为 `plugin:${pluginId}:<name>` 前缀，禁止覆盖或移除宿主保留路由名与核心路径。
- 登出、切换账号、角色变更或管理员修改插件权限后，前端通过 `resetPluginUiState()` / `loadPluginUi({ force: true })` 与 `syncPluginRoutesToRouter` 卸载无权插件的旧动态路由，避免残留页面或侧栏入口。

---

## 7. 沙箱与失败隔离

| 层级 | 说明 |
| --- | --- |
| 外层插件 | 加载 `activate` / 运行期调用包在 try/catch；**不得**因插件抛错导致 HTTP `listen` 崩溃或拖垮整进程 |
| 内层音源脚本 | 音源大包内部继续使用现有 [`server/sourceManager.js`](../server/sourceManager.js) 的 vm 沙箱加载落雪等脚本 |
| 出站网络 | 仅通过核心注入的、受 `net` 权限约束的客户端 |
| 文件系统 | 插件只能读写自己的安装目录与核心明确开放的路径；禁止任意读 NAS 根 |

坏插件：加载失败时标记错误状态并提示用户，不影响其它已加载插件与核心功能。

---

## 8. 预置插件与音源包约定

### 8.1 官方预置（可用柠檬名义）

| 建议 `id` | 能力 | 说明 |
| --- | --- | --- |
| `lemon.podcast` | `podcast` | 随安装介质预置；商店一键启用，不用外下 |
| `lemon.radio` | `radio` | 同上 |

### 8.2 音源功能包（不以柠檬名义宣发 · 不内置）

| 项 | 约定 |
| --- | --- |
| 分发 | 源码在仓库 `plugin-packs/community.online-sources/`；**不**进 `plugins/presets/`，需用户导入 zip |
| 注册能力 | 全部 `online*` + `sourceManage`（搜/发现/试听/下载/音源管理/Subsonic 网络） |
| 内部 | 插件内 `lib/musicSdk` / `lib/discoverSdk`，activate 时 `bindOnlineMedia`；落雪脚本仍由核心 `sourceManager` 沙箱加载 |
| 对外 | **不**作为柠檬官方音源宣发；商店/关于/官网勿写成「柠檬官方音源」 |
| 包 id | `community.online-sources`（勿用 `lemon.` 前缀） |
| 小包 | 允许；教程示例继续用 `com.example.*` |

宿主保留现有音源相关页面与样式，仅按 `hasCapability('online*')` 显示。

---

## 9. 实现顺序（参考）

1. 更新本契约 + [交接](./plugin-handoff.md)（**当前步骤**）。
2. registry + 加载器 + **侧栏「插件商店」**（预置一键启用 / 本地导入 / 已安装）。
3. 播客、电台拆为预置插件 + 侧栏/路由门控（默认启用）。
4. 在线调用改经 registry；打音源功能包并接满现有 UI；文案去柠檬音源宣发。
5. 文档化用户小音源包；最后物理瘦核心发行物。
