# 插件包（独立分发）

本目录存放可单独打包为 `.zip` 的插件源码与**在线商店目录**。

| 路径 | 说明 |
| --- | --- |
| `catalog.json` | 插件商店在线列表（GitHub `main` 托管；应用启动后拉取） |
| `*.zip` | 与目录条目对应的安装包（`zipUrl` 指向仓库 raw / github raw） |
| `lemon.podcast/` / `lemon.radio/` | 官方预置源码（应用内亦可一键启用） |
| `community.online-sources/` | 音源完整实现；**不内置**；本机可留目录/zip，**勿提交公开仓**（`.gitignore`） |
| `community.mv/` / `community.mv-*.zip` | MV 插件；本机可留，**勿提交公开仓**（`.gitignore`） |

## 在线目录字段

`catalog.json` 支持 `//` / `/* */` 注释（JSONC，应用解析时会剥离）。每项至少包含：

- `id` / `name` / `version` / `description`
- `zipUrl`：GitHub 原始 zip 直链（推荐 `https://github.com/<owner>/<repo>/raw/main/plugin-packs/<id>.zip`）
- 应用侧会自动套上 `gh-proxy.org` 等加速器地址再下载；目录接口返回 `zipUrl`（加速优先）、`zipUrlOrigin`、`zipUrls`
- 可选：`capabilities`、`badge`、`homepage`

更新插件后：改源码 → 重打 zip → 改 `catalog.json` 的 `version` / `updatedAt` → 推送到 `main`。

## 打成 zip

推荐压缩**目录内的文件**（zip 根下直接有 `lemon-plugin.json`），并用仓库脚本打包（保证入口路径为 `/`，避免 Windows `Compress-Archive` 写入反斜杠导致 Linux 解压失败）：

```bash
node scripts/pack-plugin-zip.mjs lemon.podcast lemon.radio community.online-sources
```

商店也可「导入 zip」本地安装。每个包需含 `package.json`（`"type": "module"`）。
