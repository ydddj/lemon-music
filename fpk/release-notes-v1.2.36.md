# 柠檬音乐 v1.2.36

## 本版重点

- 进度总时长对齐媒体 `audio.duration`，避免错误元数据导致未播完就结束或进度条偏长
- 拖到接近曲尾时等待缓冲可听再播放，减少无声空跑
- 手机端进度条支持按住拖动（pointer capture）
- 全屏歌词拖动时显示中央时间线（播放三角 + 时间），可跳到选中句播放
- MusicFree 音源 duration 统一按秒存储（兼容毫秒字段）

## 安装包

- x86：`lemon-music-1.2.36-x86.fpk`
- ARM：`lemon-music-1.2.36-arm.fpk`
