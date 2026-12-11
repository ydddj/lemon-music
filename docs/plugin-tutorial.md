# 柠檬音乐 · 插件教程

> 面向想导入或编写插件的用户与开发者。规范全文见 [plugin-spec.md](./plugin-spec.md)（`pluginApiVersion = 1`）。

---

## 1. 用户：导入与卸载

1. 打开左侧栏 **插件商店**。
2. 从 **在线目录** 安装（数据来自仓库 [`plugin-packs/catalog.json`](../plugin-packs/catalog.json)），或本地导入 `.zip`，或对预置项点「一键启用」。
3. 核心校验：
   - `engines.lemonPlugin === 1`
   - 清单字段完整
   - 权限与拟注册能力合法
4. 校验通过后执行 `activate` → **启用即开启**对应能力。
5. 停用 / 卸载 → **立即关闭**其全部能力（无包内半开开关）。

停用某插件后，其对应功能入口会一并隐藏。本地库、播放、标签等核心能力不受影响。

> 音源相关能力（搜索 / 发现 / 取链等）也由插件以 `online*` 等 capability 提供；启用后出现对应入口，停用后隐藏。细节见 [plugin-spec.md](./plugin-spec.md) 能力表，本文不展开。

---

## 2. 开发者：最小 Hello 插件（只注册搜索）

目标：注册 `onlineSearch`，演示契约。

### 2.1 目录

仓库内完整示例：[plugin-examples/hello-search/](./plugin-examples/hello-search/)

```
hello-search/
├── lemon-plugin.json
└── index.js
```

### 2.2 `lemon-plugin.json`

```json
{
  "id": "com.example.hello-search",
  "name": "Hello 搜索示例",
  "version": "0.1.0",
  "description": "最小 onlineSearch 示例，勿用于生产",
  "engines": { "lemonPlugin": 1 },
  "main": "index.js",
  "permissions": ["net"],
  "contributes": {
    "capabilities": ["onlineSearch"]
  }
}
```

### 2.3 `index.js`（示意）

```js
export async function activate(api) {
  api.registerCapabilities({
    apiVersion: 1,
    capabilities: {
      onlineSearch: {
        async searchSongs(query, opts = {}) {
          const q = String(query || '').trim()
          if (!q) return { list: [], total: 0 }
          // 真实插件应经 api.http（需 permissions 含 net）访问后端或公开 API
          return {
            list: [
              {
                name: `示例：${q}`,
                singer: 'Plugin Demo',
                source: 'demo',
                songmid: 'demo-1',
              },
            ],
            total: 1,
          }
        },
        async searchAlbums() {
          return { list: [], total: 0 }
        },
        async searchPlaylists() {
          return { list: [], total: 0 }
        },
      },
    },
  })
}

export async function deactivate() {
  // 可选清理
}
```

打包：将目录打成 `hello-search.zip`（保证 zip 根下直接是 `lemon-plugin.json`，不要多包一层无清单的父目录）。

### 2.4 注意

- 同一时刻同一 `capabilityId` 只能由一个插件持有；若该能力已被其它插件占用，需先停用对方，或改示例去注册其它未占用能力。
- 返回字段需与现有搜索前端对齐；示例仅表达形状。
- 不要在插件里直接 `import` 核心内部路径；只使用 `activate(api)` 注入的 API。

---

## 3. 权限怎么选

| 你想做的事 | 至少声明 |
| --- | --- |
| 访问外网搜歌 / 取链 | `net` |
| 增加自己的 HTTP API | `routes` |
| 增加前端页面 / 菜单 | `ui.routes` |
| 读曲库元数据做匹配 | `library.read` |
| 读写插件自己的设置 | `settings.read` / `settings.write` |

未声明的权限会在运行时被拒绝。完整表见 [plugin-spec.md §5](./plugin-spec.md#5-权限列表)。

---

## 4. 版本不匹配

若提示「请升级应用 / 插件」：

- 插件 `engines.lemonPlugin` 必须等于核心 `pluginApiVersion`（当前为 **1**）。
- 核心升级到 2 后，旧插件需发布新版并改清单，否则无法加载——这是刻意行为，避免半残状态。

---

## 5. 安全建议（写插件时）

1. 最小权限：能不用 `library.write` 就不要声明。
2. 不要执行远程下发的任意字符串代码。
3. 出站只走核心注入的 HTTP，便于日后审计与限流。
4. `activate` 内做好 try/catch；抛错会导致本插件加载失败，不应拖垮主程序（由核心隔离）。
