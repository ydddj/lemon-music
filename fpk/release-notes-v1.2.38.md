# 柠檬音乐 v1.2.38

## 本版重点

- 大曲库（10 万+）性能：目录范围改主键 B-Tree 扫描，消灭 match-online / 聚合全表扫描
- 在线匹配改进程内索引 + 响应缓存；搜索页切平台防抖与请求中止，减轻主线程卡死
- 下载页新增 summary / 分页 slim 列表与索引；启动与角标不再反复全量拉任务
- 文件管理 / 标签扫描优先走库索引分页，磁盘回退异步分片；伪 FLAC 扫描让出事件循环
- 路径安全：realpath / 环形 symlink 护栏；插件 bootstrap 恢复管理员 fail-closed
- 插件清单可选 `homepage`（须为 http/https）；商店卡片显示「访问插件首页」

## 安装包

- x86：`lemon-music-1.2.38-x86.fpk`
- ARM：`lemon-music-1.2.38-arm.fpk`
