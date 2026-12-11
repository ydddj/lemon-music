# community.online-sources

第三方在线音源功能包（**非柠檬官方宣发**）。

## 内容

- `lib/musicSdk.js` / `lib/discoverSdk.js`：平台搜索、发现、取链相关实现
- `index.js`：`activate` 时 `bindOnlineMedia` + 注册 `online*` / `sourceManage` 能力

## 打包

```powershell
node ../../scripts/pack-plugin-zip.mjs community.online-sources
```

保证 zip 根目录含 `lemon-plugin.json`、`index.js`、`lib/`、`package.json`。

## 公开仓说明

瘦核心公开仓库**不应**提交本目录下的 `lib/` 源码；仅通过私有仓构建 zip，再经插件商店导入或 Release 分发。
