/**
 * 在线音源功能包：内含 musicSdk / discoverSdk 完整实现。
 * activate 时绑定到宿主 onlineMediaRegistry；停用后解绑，搜索/发现/取链不可用。
 * 核心侧歌词/封面/标签补全仍可走已激活音源脚本沙箱（不依赖本包绑定）。
 */
import * as musicSdk from './lib/musicSdk.js'
import * as discoverSdk from './lib/discoverSdk.js'

const marker = (label) => ({ kind: 'plugin-backed', label })

export async function activate(api) {
  api.bindOnlineMedia({
    AVAILABLE_SOURCES: musicSdk.AVAILABLE_SOURCES,
    searchMusic: musicSdk.searchMusic,
    searchAlbums: musicSdk.searchAlbums,
    searchArtists: musicSdk.searchArtists,
    searchPlaylists: musicSdk.searchPlaylists,
    fetchAlbum: musicSdk.fetchAlbum,
    fetchArtist: musicSdk.fetchArtist,
    fetchPlaylist: musicSdk.fetchPlaylist,
    fetchRecommendPlaylists: musicSdk.fetchRecommendPlaylists,
    getLyric: musicSdk.getLyric,
    kgResolveAlbumCover: musicSdk.kgResolveAlbumCover,
    kgResolveSongMeta: musicSdk.kgResolveSongMeta,
    parsePlaylistInput: musicSdk.parsePlaylistInput,
    attachSongTypes: musicSdk.attachSongTypes,
    getDiscoverRegions: discoverSdk.getDiscoverRegions,
    fetchNewSongs: discoverSdk.fetchNewSongs,
    fetchNewAlbums: discoverSdk.fetchNewAlbums,
    fetchToplists: discoverSdk.fetchToplists,
    fetchToplistDetail: discoverSdk.fetchToplistDetail,
  })

  api.registerCapabilities({
    apiVersion: 1,
    capabilities: {
      onlineSearch: marker('在线搜索'),
      discover: marker('发现'),
      playUrlResolve: marker('取链试听'),
      onlineDownload: marker('网络下载'),
      sourceManage: marker('音源管理'),
      onlineSubsonic: marker('Subsonic 网络'),
    },
  })
  api.log.info('在线音源功能包已启用（SDK 已绑定）')
}

export async function deactivate(api = {}) {
  try {
    api.unbindOnlineMedia?.()
  } catch {}
}
