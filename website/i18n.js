/* 柠檬音乐介绍站 · 中英文字典（无构建） */
;(function (global) {
  const STRINGS = {
    zh: {
      langName: '中文',
      brand: '柠檬音乐',
      navFeatures: '能力',
      navPlugins: '插件',
      navGallery: '界面',
      navDeploy: '部署',
      navProtocol: '协议',
      navGithub: 'GitHub',
      langSwitch: 'EN',
      langSwitchAria: '切换到英文',
      menuOpen: '打开菜单',
      menuClose: '关闭菜单',

      heroBrand: '柠檬音乐',
      heroTitle: '你的音乐，你的服务器',
      heroLead:
        '面向飞牛 NAS、Docker 与自托管的 Web 音乐工具：本地曲库、标签整理、播放、播客与网络电台，亦可作为 Subsonic / OpenSubsonic 服务端。',
      heroCtaPrimary: '打开仓库',
      heroCtaSecondary: '快速开始',
      heroNote: 'MIT 开源 · 请仅管理你合法拥有的音乐资源。',

      featuresEyebrow: '核心能力',
      featuresTitle: '为自托管而生的音乐工作台',
      featLibraryTitle: '本地音乐库',
      featLibraryBody:
        '扫描多路径曲库，每日推荐、收藏与歌单与 Web / App 同步；热更新与增量检查可按 NAS 性能开关。',
      featPlayTitle: '播放与歌词',
      featPlayBody:
        '底栏播放器与全屏歌词、频谱；情绪地图按本地曲坐标找歌；弱网可转码流畅播放。',
      featRadioTitle: '网络电台',
      featRadioBody:
        '拟物收音机、我的电台，以及 Radio Browser 公共目录（热门 / 国内）；收藏与 Subsonic Internet Radio 同步。',
      featPodcastTitle: '播客',
      featPodcastBody:
        '粘贴 RSS 订阅、播放历史与最近更新；OpenSubsonic 播客协议与 Web 进度同源，箭头等客户端可续听。',
      featMoodTitle: '情绪地图',
      featMoodBody:
        '按 valence / arousal 坐标归类本地曲；概览卡片与标签一键进心情队列，也可通过 Subsonic 扩展 moodMap 拉取。',
      featFilesTitle: '文件与标签',
      featFilesBody:
        '批量改标签、查重、按歌手整理；APE / DSD 等可转码流畅播放。',

      pluginsEyebrow: '扩展',
      pluginsTitle: '插件商店与规范',
      pluginsLead:
        '侧栏插件商店可一键启用官方预置「播客」「网络电台」，也可导入社区 zip。能力由插件注册，核心本地库与播放不依赖扩展。',
      pluginsSpecTitle: '插件规范',
      pluginsSpecBody: '能力清单、registerCapabilities、lemon-plugin.json、权限与沙箱（pluginApiVersion = 1）。',
      pluginsSpecCta: '阅读规范',
      pluginsTutorialTitle: '编写教程',
      pluginsTutorialBody: '如何导入、生命周期与权限说明；含最小示例包说明。',
      pluginsTutorialCta: '阅读教程',
      pluginsExampleTitle: 'Hello 示例',
      pluginsExampleBody: '最小示例包（lemon-plugin.json + index.js），可对照契约开发。',
      pluginsExampleCta: '查看示例',
      pluginsNote: '应用内「插件商店」已可用；文档与示例持续对齐契约。',

      galleryEyebrow: '界面一览',
      galleryTitle: '日常主流程，一眼看清',
      galleryDaily: '每日推荐',
      galleryPlayer: '全屏播放',
      galleryRadio: '柠檬电台',
      galleryPodcast: '播客',
      galleryMood: '情绪地图',
      galleryFiles: '文件管理',
      gallerySettings: '账号与 Subsonic',

      deployEyebrow: '开始使用',
      deployTitle: '选择你的安装方式',
      deployFpkTitle: '飞牛 FPK',
      deployFpkBody: '原生应用，依赖应用中心 Node.js v22；可从仓库文档了解安装与打包。',
      deployFpkCta: 'FPK 说明',
      deployDockerTitle: 'Docker',
      deployDockerBody: '拉取 ghcr 镜像即可；国内可用加速源。配置目录独立挂载，更新不丢数据。',
      deployDockerCta: 'Docker 文档',
      deployLocalTitle: '本地开发',
      deployLocalBody: 'Node.js 20+，clone 后 npm install && npm run dev，前后端默认 5174 / 7983。',
      deployLocalCta: '仓库 README',

      protocolEyebrow: '连接与客户端',
      protocolTitle: '开放协议，社区客户端',
      protocolApiTitle: '柠檬开放 API',
      protocolApiBody: '/api/v1 · Bearer 鉴权 · 建议带 X-Lemon-Client',
      protocolSubsonicTitle: 'Subsonic / OpenSubsonic',
      protocolSubsonicBody: '/rest · 曲库、播客、情绪地图与柠檬扩展',
      protocolClientsTitle: '社区客户端',
      protocolIos: 'iOS · lemon-music-ios',
      protocolAndroid: 'Android · LMplayer',
      protocolArrow: '箭头音乐 · Subsonic 接入柠檬',
      protocolArrowSite: '官网',
      protocolArrowRepo: '仓库',
      protocolDocs: '查看协议文档',

      complianceTitle: '合规与声明',
      complianceBody:
        '不内置、不分发任何受版权保护的音乐内容。请仅管理你合法拥有的资源，并遵守当地法律。本项目采用 MIT License。',

      footerRepo: 'GitHub 仓库',
      footerPlugins: '插件规范',
      footerGroup: 'QQ 互动群',
      footerGroupNo: '1104393408',
      footerGroupCap: 'QQ群',
      footerTip: '赞赏支持',
      footerTipHint: '微信扫一扫，金额随意',
      footerLicense: 'MIT License',
      footerCopy: '柠檬音乐 · 个人合法使用',
    },
    en: {
      langName: 'English',
      brand: 'Lemon Music',
      navFeatures: 'Features',
      navPlugins: 'Plugins',
      navGallery: 'Gallery',
      navDeploy: 'Deploy',
      navProtocol: 'Protocols',
      navGithub: 'GitHub',
      langSwitch: '中文',
      langSwitchAria: 'Switch to Chinese',
      menuOpen: 'Open menu',
      menuClose: 'Close menu',

      heroBrand: 'Lemon Music',
      heroTitle: 'Your music. Your server.',
      heroLead:
        'A self-hosted Web music toolkit for fnOS NAS, Docker, and home servers—local library, tagging, playback, podcasts, internet radio, plus a Subsonic / OpenSubsonic endpoint.',
      heroCtaPrimary: 'Open repository',
      heroCtaSecondary: 'Get started',
      heroNote: 'MIT open source · manage only music you legally own.',

      featuresEyebrow: 'Capabilities',
      featuresTitle: 'A music workstation built for self-hosting',
      featLibraryTitle: 'Local library',
      featLibraryBody:
        'Scan multiple music folders; daily mix, favorites, and playlists stay in sync across Web and apps. Hot reload is optional for lighter NAS boxes.',
      featPlayTitle: 'Playback & lyrics',
      featPlayBody:
        'Dock player and fullscreen lyrics with spectrum. Emotion map finds local tracks by mood coordinates; optional transcoding for weak networks.',
      featRadioTitle: 'Internet radio',
      featRadioBody:
        'Physical-radio UI, personal stations, and Radio Browser public catalogs (hot / CN). Favorites sync with Subsonic Internet Radio.',
      featPodcastTitle: 'Podcasts',
      featPodcastBody:
        'Paste RSS feeds, browse history and recent updates. OpenSubsonic podcasts share progress with the Web UI for Amcfy and others.',
      featMoodTitle: 'Emotion map',
      featMoodBody:
        'Classify local tracks by valence / arousal. Jump into mood queues from overview cards and tags, or pull via the Subsonic moodMap extension.',
      featFilesTitle: 'Files & tags',
      featFilesBody:
        'Batch tagging, dedupe, and artist-based organize. APE / DSD can be transcoded for smoother playback.',

      pluginsEyebrow: 'Extend',
      pluginsTitle: 'Plugin store & docs',
      pluginsLead:
        'Enable official Podcast and Radio presets from the in-app store, or import community zip packs. Capabilities register via plugins; the core library and player work without them.',
      pluginsSpecTitle: 'Specification',
      pluginsSpecBody: 'Capability list, registerCapabilities, lemon-plugin.json, permissions, and sandbox (pluginApiVersion = 1).',
      pluginsSpecCta: 'Read the spec',
      pluginsTutorialTitle: 'Tutorial',
      pluginsTutorialBody: 'Import flow, lifecycle, and permissions—plus a minimal example walkthrough.',
      pluginsTutorialCta: 'Read the tutorial',
      pluginsExampleTitle: 'Hello example',
      pluginsExampleBody: 'Minimal package (lemon-plugin.json + index.js) for contract reference.',
      pluginsExampleCta: 'Browse the example',
      pluginsNote: 'The in-app Plugin Store is available; docs stay aligned with the contract.',

      galleryEyebrow: 'Gallery',
      galleryTitle: 'Clear screens for the daily flow',
      galleryDaily: 'Daily mix',
      galleryPlayer: 'Fullscreen player',
      galleryRadio: 'Lemon Radio',
      galleryPodcast: 'Podcasts',
      galleryMood: 'Emotion map',
      galleryFiles: 'File manager',
      gallerySettings: 'Account & Subsonic',

      deployEyebrow: 'Get started',
      deployTitle: 'Pick how you install',
      deployFpkTitle: 'fnOS FPK',
      deployFpkBody: 'Native app; needs Node.js v22 from the App Center. See the repo docs for install and packaging.',
      deployFpkCta: 'FPK guide',
      deployDockerTitle: 'Docker',
      deployDockerBody: 'Pull from ghcr (mirrors available in CN). Keep config on a volume so upgrades stay safe.',
      deployDockerCta: 'Docker docs',
      deployLocalTitle: 'Local / npm',
      deployLocalBody: 'Node.js 20+. Clone, npm install && npm run dev—Vite on 5174, API on 7983 by default.',
      deployLocalCta: 'Repository README',

      protocolEyebrow: 'Connect',
      protocolTitle: 'Open protocols & community clients',
      protocolApiTitle: 'Lemon Open API',
      protocolApiBody: '/api/v1 · Bearer auth · send X-Lemon-Client',
      protocolSubsonicTitle: 'Subsonic / OpenSubsonic',
      protocolSubsonicBody: '/rest · library, podcasts, mood map, Lemon extensions',
      protocolClientsTitle: 'Community clients',
      protocolIos: 'iOS · lemon-music-ios',
      protocolAndroid: 'Android · LMplayer',
      protocolArrow: 'Amcfy · Subsonic to Lemon',
      protocolArrowSite: 'Website',
      protocolArrowRepo: 'Repo',
      protocolDocs: 'Protocol docs',

      complianceTitle: 'Compliance',
      complianceBody:
        'We do not ship or distribute copyrighted music. Only manage content you legally own, and follow local law. MIT License.',

      footerRepo: 'GitHub',
      footerPlugins: 'Plugin docs',
      footerGroup: 'QQ groups',
      footerGroupNo: '1104393408',
      footerGroupCap: 'QQ group',
      footerTip: 'Tip jar',
      footerTipHint: 'WeChat scan · any amount',
      footerLicense: 'MIT License',
      footerCopy: 'Lemon Music · personal lawful use',
    },
  }

  const STORAGE_KEY = 'lemon-site-lang'

  function detectLang() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      if (saved === 'zh' || saved === 'en') return saved
    } catch (_) {}
    const nav = String(navigator.language || navigator.userLanguage || 'zh').toLowerCase()
    return nav.startsWith('zh') ? 'zh' : 'en'
  }

  function applyStrings(lang) {
    const dict = STRINGS[lang] || STRINGS.zh
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n')
      if (!key || dict[key] == null) return
      el.textContent = dict[key]
    })
    document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
      const key = el.getAttribute('data-i18n-aria')
      if (key && dict[key] != null) el.setAttribute('aria-label', dict[key])
    })
    document.title =
      lang === 'en'
        ? 'Lemon Music · Self-hosted music server'
        : '柠檬音乐 · 自托管个人音乐服务器'
  }

  function setLang(lang) {
    const next = lang === 'en' ? 'en' : 'zh'
    try {
      localStorage.setItem(STORAGE_KEY, next)
    } catch (_) {}
    document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en'
    document.documentElement.dataset.lang = next
    applyStrings(next)
    return next
  }

  global.LemonSiteI18n = { STRINGS, detectLang, setLang, applyStrings }
})(typeof window !== 'undefined' ? window : globalThis)
