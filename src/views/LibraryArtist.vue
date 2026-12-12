<template>
  <div class="library-artist-page">
    <div class="page-header-row">
      <button class="btn-ghost btn-sm" @click="$router.back()">← 返回</button>
      <div class="page-title">歌手</div>
    </div>

    <div v-if="loading && !artist" class="loading card">正在加载音乐库…</div>
    <div v-else-if="!artist" class="empty card">
      <p>未找到该歌手</p>
      <router-link to="/library/artists" class="btn-ghost btn-sm">浏览全部歌手</router-link>
    </div>
    <template v-else>
      <section class="artist-hero card">
        <div class="artist-hero-cover">
          <CoverArt v-if="artist.cover" :src="artist.cover" />
          <div v-else class="artist-avatar-fallback">{{ artistInitial(artist.name) }}</div>
        </div>
        <div class="artist-hero-info">
          <p class="artist-hero-label">歌手</p>
          <h1 class="artist-hero-title">{{ artist.name }}</h1>
          <p class="artist-hero-meta">{{ artistTrackTotal }} 首 · {{ albumTotal }} 张专辑</p>
          <p
            v-if="artist.desc"
            class="artist-hero-desc"
            :class="{ expanded: descExpanded }"
          >{{ artist.desc }}</p>
          <button
            v-if="artist.desc && artist.desc.length > 90"
            type="button"
            class="btn-ghost btn-xs artist-desc-toggle"
            @click="descExpanded = !descExpanded"
          >{{ descExpanded ? '收起简介' : '展开简介' }}</button>
          <p v-else-if="bioLoading" class="artist-hero-desc muted">正在获取歌手简介…</p>
          <div class="artist-hero-actions">
            <button class="btn-primary btn-sm" :disabled="!displayTracks.length" @click="playAll">播放全部</button>
            <button class="btn-ghost btn-sm" :disabled="!displayTracks.length" @click="shufflePlay">随机播放</button>
            <button class="btn-ghost btn-sm" :disabled="!displayTracks.length" @click="queueAll">加入试听列表</button>
            <button
              v-if="hasDlnaCastActivity"
              class="btn-ghost btn-sm"
              type="button"
              :disabled="!castBatchCount || castBusy"
              @click="castBatch"
            >{{ castBusy ? '加入中…' : (selectedCount ? `投送当前勾选 (${selectedCount})` : '全部加入投屏') }}</button>
            <button
              class="btn-ghost btn-sm"
              type="button"
              :class="{ 'fav-active': artistFavorited }"
              @click="onToggleArtistFavorite"
            >
              {{ artistFavorited ? '已收藏歌手' : '收藏歌手' }}
            </button>
          </div>
        </div>
      </section>

      <section class="tracks-panel card">
        <div class="content-tabs">
          <button
            type="button"
            class="content-tab"
            :class="{ active: contentTab === 'songs' }"
            @click="contentTab = 'songs'"
          >歌曲 {{ artistTrackTotal }}</button>
          <button
            type="button"
            class="content-tab"
            :class="{ active: contentTab === 'albums' }"
            @click="contentTab = 'albums'"
          >专辑 {{ albumTotal }}</button>
        </div>
        <p v-if="networkLoading && contentTab === 'albums'" class="detail-hint">正在拉取专辑…</p>

        <template v-if="contentTab === 'albums'">
          <div v-if="!displayAlbums.length && !networkLoading" class="detail-empty">该歌手暂无专辑</div>
          <template v-else>
            <div ref="albumGridEl" class="album-grid">
              <button
                v-for="album in pagedAlbums"
                :key="albumKey(album)"
                type="button"
                class="album-card"
                @click="openAlbum(album)"
              >
                <div class="album-card-cover">
                  <CoverArt v-if="album.cover || album.img || album.picUrl" :src="album.cover || album.img || album.picUrl" />
                  <div v-else class="album-cover-fallback">专</div>
                  <span v-if="album.isLocal" class="album-local-badge">本地</span>
                </div>
                <div class="album-card-name" :title="album.name">{{ album.name }}</div>
                <div
                  v-if="Number(album.trackCount || album.songCount || 0) > 0"
                  class="album-card-meta"
                >{{ Number(album.trackCount || album.songCount) }} 首</div>
              </button>
            </div>
            <ListPager
              v-model:page="albumPage"
              :page-size="albumPageSize"
              :total="albumTotal"
              :show-size="false"
              :show-ends="true"
              :show-jump="true"
              aria-label="专辑分页"
            />
          </template>
        </template>

        <p v-if="networkSongsLoading && contentTab === 'songs'" class="detail-hint">正在拉取网络歌曲…</p>
        <div v-else-if="!displayTracks.length" class="detail-empty">
          <p>{{ preferOnlineSongs ? '该歌手暂无网络歌曲' : '该歌手暂无本地歌曲' }}</p>
          <p v-if="!preferOnlineSongs" class="detail-empty-hint">本页可展示本地曲；从发现页/网络歌单进入时会加载网络搜索结果。</p>
        </div>
        <template v-else-if="contentTab === 'songs' && displayTracks.length">
          <div class="track-toolbar">
            <label class="track-select-all">
              <input
                type="checkbox"
                :checked="pageAllSelected"
                :indeterminate.prop="pageSomeSelected && !pageAllSelected"
                @change="toggleSelectPage"
              />
              全选本页
            </label>
            <span v-if="selectedCount" class="batch-count">已选 {{ selectedCount }}</span>
            <button
              v-if="selectedCount"
              type="button"
              class="btn-ghost btn-sm"
              @click="clearSelection"
            >取消勾选</button>
          </div>
          <div class="track-list">
            <div
              v-for="(song, i) in pagedTracks"
              :key="trackRowKey(song, listStart + i)"
              class="track-row"
              :class="{ active: isPlayingSong(song), hovered: hoverKey === trackRowKey(song, listStart + i) }"
              @mouseenter="hoverKey = trackRowKey(song, listStart + i)"
              @mouseleave="hoverKey = ''"
              @dblclick="playOne(song)"
            >
              <div class="track-lead">
                <label class="track-check" @click.stop>
                  <input
                    type="checkbox"
                    :checked="selectedMap.has(trackRowKey(song, listStart + i))"
                    @change="toggleSelect(song, listStart + i)"
                  />
                </label>
                <span class="track-index">{{ listStart + i + 1 }}</span>
              </div>
              <button
                type="button"
                class="song-cover-btn"
                :class="{ rippling: tappingSongKey === trackRowKey(song, listStart + i) }"
                @click="onTrackCoverClick(song, listStart + i)"
              >
                <div class="song-cover-media">
                  <CoverArt :src="song.picUrl" />
                </div>
                <span class="song-cover-ripple" aria-hidden="true" />
                <span
                  class="song-play-overlay"
                  v-if="showCoverOverlay(song, listStart + i)"
                >
                  <svg v-if="isCoverPauseIcon(song, listStart + i)" viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="5" width="4" height="14" rx="1"/>
                    <rect x="14" y="5" width="4" height="14" rx="1"/>
                  </svg>
                  <svg v-else viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                    <polygon points="7,3 21,12 7,21"/>
                  </svg>
                </span>
              </button>
              <div class="track-meta">
                <div class="track-name" :title="song.name">{{ song.name }}</div>
                <TrackMetaLinks
                  class="track-artist"
                  :mode="song.isLocal ? 'library' : 'online'"
                  :singer="song.singer"
                  :album="song.album"
                  :source="song.isLocal ? 'local' : (song.source || queryOnlineSource || artist?.source || '')"
                  :album-id="song.albumId || song.albumMid || song.albummid || ''"
                  :artist-id="song.artistId || song.singerId || song.singerMid || ''"
                />
                <div
                  v-if="formatTrackTags({ ...song, album: '' }, { audioSpec: true })"
                  class="track-tags"
                  :title="formatTrackTags({ ...song, album: '' }, { audioSpec: true })"
                >{{ formatTrackTags({ ...song, album: '' }, { audioSpec: true }) }}</div>
                <div v-if="song.isLocal && trackPath(song)" class="track-path" :title="trackPath(song)">{{ trackPath(song) }}</div>
              </div>
              <MobileRowActions
                :open="actionsOpenKey === trackRowKey(song, listStart + i)"
                @toggle="toggleRowActions(trackRowKey(song, listStart + i))"
                @close="actionsOpenKey = ''"
              >
                <button type="button" class="icon-action-btn" title="加入试听列表" @click.stop="queueOne(song)">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
                </button>
                <button
                  v-if="hasDlnaCastActivity"
                  type="button"
                  class="icon-action-btn"
                  :class="{ added: songInCast(song) }"
                  :title="songInCast(song) ? '已在投屏列表' : '添加到投屏播放'"
                  @click.stop="castOne(song)"
                >
                  <svg v-if="songInCast(song)" viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><polyline points="20 6 9 17 4 12" stroke="currentColor" stroke-width="2" fill="none"/></svg>
                  <CastIcon v-else :size="16" />
                </button>
                <button type="button" class="icon-action-btn" title="加入歌单" @click.stop="openPickPlaylist(song)">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15V6"/><path d="M18.5 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z"/><path d="M12 12H3"/><path d="M16 6H3"/><path d="M12 18H3"/></svg>
                </button>
                <button
                  type="button"
                  class="icon-action-btn"
                  :class="{ 'fav-active': isFavorite(song) }"
                  :title="isFavorite(song) ? '取消收藏' : '收藏'"
                  @click.stop="toggleFavorite(song)"
                >
                  <FavoriteIcon :size="16" :active="isFavorite(song)" />
                </button>
                <button
                  v-if="song.isLocal && trackPath(song)"
                  type="button"
                  class="icon-action-btn danger"
                  title="删除"
                  :disabled="deleteBusy"
                  @click.stop="onDeleteSong(song)"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
                </button>
              </MobileRowActions>
            </div>
          </div>
          <ListPager
            v-model:page="page"
            v-model:page-size="pageSize"
            :total="artistTrackTotal"
          />
        </template>
      </section>
    </template>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>

    <PickPlaylistModal
      v-if="pickPlaylistTrack"
      :track="pickPlaylistTrack"
      :source="pickPlaylistTrack._playSource || 'local'"
      @close="pickPlaylistTrack = null"
      @added="onAddedToPlaylist"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { api } from '../api.js'
import PickPlaylistModal from '../components/PickPlaylistModal.vue'
import CoverArt from '../components/CoverArt.vue'
import FavoriteIcon from '../components/FavoriteIcon.vue'
import MobileRowActions from '../components/MobileRowActions.vue'
import CastIcon from '../components/CastIcon.vue'
import ListPager from '../components/ListPager.vue'
import TrackMetaLinks from '../components/TrackMetaLinks.vue'
import { useListPageSize, resolveLoadedTotal } from '../composables/useListPageSize.js'
import { countAutoFillColumns } from '../utils/grid.js'
import { formatTrackTags } from '../utils/format.js'
import { confirmDeleteLibraryTrack } from '../utils/deleteLibraryFile.js'
import {
  playItem, addToQueue, isInQueue, isPlayingItem, isPaused,
  hasDlnaCastActivity, isInCastQueue, requestAddToCastQueue, requestAddManyToCastQueue,
} from '../stores/player.js'
import {
  libraryScanned,
  artistFromId,
  artistToId,
  scanLibrary,
  isFavorite,
  toggleFavorite,
  isFavoriteArtist,
  toggleFavoriteArtist,
  fetchLibraryTracksPage,
  fetchLibraryAlbums,
  fetchLibraryArtists,
  fetchAllLibraryTracks,
  localCoverUrl,
} from '../stores/library.js'
import { loadSearchSources, searchState } from '../stores/search.js'
import { encodeAlbumId } from '../utils/albumId.js'
import { cleanTrackItem } from '../utils/text.js'

const route = useRoute()
const router = useRouter()
const artistId = ref('')
const artist = ref(null)
const loading = ref(false)
const networkLoading = ref(false)
const networkSongsLoading = ref(false)
const bioLoading = ref(false)
const descExpanded = ref(false)
const contentTab = ref('songs')
const page = ref(1)
const albumPage = ref(1)
const networkAlbums = ref([])
const networkTracks = ref([])
const localAlbums = ref([])
const albumGridEl = ref(null)
const albumCols = ref(6)
const ALBUM_GRID_ROWS = 8
const ALBUM_CARD_MIN = 132
const ALBUM_GRID_GAP = 14
let bioSeq = 0
let networkSeq = 0
let networkSongSeq = 0
let albumGridRo = null
const { pageSize } = useListPageSize()
const hoverKey = ref('')
const actionsOpenKey = ref('')

function toggleRowActions(key) {
  actionsOpenKey.value = actionsOpenKey.value === key ? '' : key
}
const tappingSongKey = ref('')
const coverPendingPauseKey = ref('')
const isNarrow = ref(false)
const toast = ref(null)
const pickPlaylistTrack = ref(null)
const deleteBusy = ref(false)
const castBusy = ref(false)
/** @type {import('vue').Ref<Map<string, any>>} */
const selectedMap = ref(new Map())
let narrowMq = null

/** 发现页/网络歌单带入 source 时：歌曲用网络搜索结果，布局仍用本页 */
const preferOnlineSongs = computed(() => Boolean(String(route.query.source || '').trim()))
const queryNetArtistId = computed(() => String(route.query.netId || '').trim())
const queryOnlineSource = computed(() => String(route.query.source || '').trim())

const artistFavorited = computed(() => (artist.value ? isFavoriteArtist(artist.value) : false))
const localTracks = computed(() => (
  (artist.value?.tracks || []).map((t) => ({ ...t, isLocal: true, source: t.source || 'local' }))
))
const displayTracks = computed(() => {
  if (preferOnlineSongs.value) {
    return networkTracks.value.length ? networkTracks.value : localTracks.value
  }
  return localTracks.value.length ? localTracks.value : networkTracks.value
})
const displayAlbums = computed(() => {
  const seen = new Set()
  const out = []
  for (const album of [...localAlbums.value, ...networkAlbums.value]) {
    const key = albumKey(album)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(album)
  }
  return out
})
const artistTrackTotal = computed(() => {
  if (preferOnlineSongs.value && networkTracks.value.length) {
    return Number(artist.value?.onlineTrackCount) || networkTracks.value.length
  }
  if (!preferOnlineSongs.value && localTracks.value.length) {
    return Number(artist.value?.trackCount) || localTracks.value.length
  }
  return displayTracks.value.length || Number(artist.value?.trackCount) || 0
})
const albumTotal = computed(() => {
  const declared = Number(artist.value?.albumCount) || 0
  if (declared > 0) return declared
  return displayAlbums.value.length || 0
})
const albumPageSize = computed(() => Math.max(ALBUM_GRID_ROWS, albumCols.value * ALBUM_GRID_ROWS))
const albumTotalPages = computed(() => Math.max(1, Math.ceil((albumTotal.value || 0) / albumPageSize.value)))
const pagedAlbums = computed(() => {
  const list = displayAlbums.value
  const size = albumPageSize.value
  const start = (Math.min(albumPage.value, albumTotalPages.value) - 1) * size
  return list.slice(start, start + size)
})
const listStart = computed(() => (page.value - 1) * pageSize.value)
const pagedTracks = computed(() => {
  const tracks = displayTracks.value
  const size = Math.max(1, Number(pageSize.value) || 20)
  if (tracks.length <= size) return tracks
  const start = (page.value - 1) * size
  return tracks.slice(start, start + size)
})

function updateAlbumCols() {
  if (isNarrow.value) {
    albumCols.value = 2
    return
  }
  const w = albumGridEl.value?.clientWidth || 0
  albumCols.value = countAutoFillColumns(w, { minSize: ALBUM_CARD_MIN, gap: ALBUM_GRID_GAP })
}

function bindAlbumGridObserver() {
  const el = albumGridEl.value
  if (!el) {
    updateAlbumCols()
    return
  }
  if (typeof ResizeObserver === 'undefined') {
    updateAlbumCols()
    return
  }
  if (!albumGridRo) {
    albumGridRo = new ResizeObserver(() => updateAlbumCols())
  }
  albumGridRo.disconnect()
  albumGridRo.observe(el)
  updateAlbumCols()
}

function clampAlbumPage() {
  const max = albumTotalPages.value
  if (albumPage.value > max) albumPage.value = max
  if (albumPage.value < 1) albumPage.value = 1
}
const selectedCount = computed(() => selectedMap.value.size)
const castBatchCount = computed(() => selectedCount.value || artistTrackTotal.value || pagedTracks.value.length)
const pageAllSelected = computed(() => (
  pagedTracks.value.length > 0
  && pagedTracks.value.every((s, i) => selectedMap.value.has(trackRowKey(s, listStart.value + i)))
))
const pageSomeSelected = computed(() => (
  pagedTracks.value.some((s, i) => selectedMap.value.has(trackRowKey(s, listStart.value + i)))
))

function trackRowKey(song, index = 0) {
  const explicit = String(song?.key || '').trim()
  if (explicit) return explicit
  const filePath = String(song?.localPath || song?.filePath || song?._libraryPath || '').trim()
  if (filePath) return `local:${filePath}`
  const source = String(song?.source || '').trim()
  const id = String(song?.id || song?.songmid || '').trim()
  if (source && id) return `${source}:${id}`
  const name = String(song?.name || '').trim()
  const album = String(song?.album || '').trim()
  return `row:${index}:${name}:${album}`
}

function toggleSelect(song, index = 0) {
  const key = trackRowKey(song, index)
  if (!key) return
  const next = new Map(selectedMap.value)
  if (next.has(key)) next.delete(key)
  else next.set(key, { ...song, key })
  selectedMap.value = next
}

function toggleSelectPage() {
  const next = new Map(selectedMap.value)
  if (pageAllSelected.value) {
    pagedTracks.value.forEach((s, i) => next.delete(trackRowKey(s, listStart.value + i)))
  } else {
    pagedTracks.value.forEach((s, i) => {
      const key = trackRowKey(s, listStart.value + i)
      next.set(key, { ...s, key })
    })
  }
  selectedMap.value = next
}

function clearSelection() {
  selectedMap.value = new Map()
}

function onToggleArtistFavorite() {
  if (!artist.value) return
  const added = toggleFavoriteArtist(artist.value)
  showToast(added ? '已收藏歌手' : '已取消收藏歌手', added ? 'success' : 'info')
}

async function loadArtistBio(name) {
  const seq = ++bioSeq
  bioLoading.value = true
  try {
    const res = await api.library.artistInfo(name)
    if (seq !== bioSeq) return
    const info = res?.data || res || {}
    const desc = String(info.desc || '').trim()
    const img = String(info.img || '').trim()
    if (!artist.value || artist.value.name !== name) return
    artist.value = {
      ...artist.value,
      desc: desc || artist.value.desc || '',
      cover: artist.value.cover || img || '',
      albumCount: Math.max(
        Number(artist.value.albumCount) || 0,
        Number(info.albumCount) || 0,
      ),
    }
  } catch {
    // 简介失败不阻断曲目列表
  } finally {
    if (seq === bioSeq) bioLoading.value = false
  }
}

function albumKey(album) {
  if (!album) return ''
  if (album.isLocal && album.id) return `local:${album.id}`
  const source = String(album.source || '').trim()
  const id = String(album.id || album.albumId || '').trim()
  if (source && id) return `${source}:${id}`
  return `name:${album.name || ''}|${album.artist || ''}`
}

function pickArtistSource() {
  const fromQuery = queryOnlineSource.value
  if (fromQuery) return fromQuery
  const keys = Object.keys(searchState.sources || {})
  if (!keys.length) return ''
  if (keys.includes(searchState.activeSource)) return searchState.activeSource
  return keys[0]
}

function mapNetworkTrack(t, source) {
  const item = cleanTrackItem({ ...t, source: t.source || source })
  const id = String(item.id || item.songmid || item.hash || '').trim()
  return {
    ...item,
    id,
    isLocal: false,
    source: item.source || source,
    key: item.key || (id ? `${item.source || source}:${id}` : ''),
  }
}

/** 按平台歌手详情（或先搜歌手 id）拉网络歌曲，填进本页歌曲列表 */
async function loadNetworkSongs(name) {
  const seq = ++networkSongSeq
  const source = pickArtistSource()
  if (!source || !name) {
    networkTracks.value = []
    return
  }
  networkSongsLoading.value = true
  try {
    await loadSearchSources(api)
    if (seq !== networkSongSeq) return
    if (source) searchState.activeSource = source

    let artistPlatformId = queryNetArtistId.value
    if (!artistPlatformId) {
      const searchRes = await api.search.searchArtists(name, source, 1).catch(() => null)
      if (seq !== networkSongSeq) return
      const list = searchRes?.data?.list || searchRes?.list || []
      const hit = list.find((a) => String(a.name || '').trim() === name) || list[0]
      artistPlatformId = String(hit?.id || '').trim()
      if (hit?.img || hit?.picUrl || hit?.cover) {
        if (artist.value && artist.value.name === name && !artist.value.cover) {
          artist.value = {
            ...artist.value,
            cover: hit.img || hit.picUrl || hit.cover || '',
          }
        }
      }
    }
    if (!artistPlatformId) {
      networkTracks.value = []
      return
    }

    const detailRes = await api.search.fetchArtist(source, artistPlatformId).catch(() => null)
    if (seq !== networkSongSeq) return
    const data = detailRes?.data || detailRes || {}
    const info = data?.info || {}
    const rawList = data?.list || data?.songs || []
    const tracks = rawList.map((t) => mapNetworkTrack(t, source))
    networkTracks.value = tracks

    if (artist.value && artist.value.name === name) {
      artist.value = {
        ...artist.value,
        source,
        onlineArtistId: artistPlatformId,
        onlineTrackCount: Number(info.songCount || info.trackCount || tracks.length) || tracks.length,
        albumCount: Math.max(
          Number(artist.value.albumCount) || 0,
          Number(info.albumCount) || 0,
        ),
        cover: artist.value.cover || info.img || info.picUrl || info.cover || '',
        desc: artist.value.desc || String(info.desc || '').trim() || '',
      }
    }
  } catch {
    if (seq === networkSongSeq) networkTracks.value = []
  } finally {
    if (seq === networkSongSeq) networkSongsLoading.value = false
  }
}

function mapNetworkAlbum(a, source, artistName) {
  return {
    ...a,
    id: a.id || a.albumId,
    albumId: a.albumId || a.id,
    source: a.source || source,
    name: a.name || a.title || '',
    artist: a.artist || a.author || artistName,
    cover: a.img || a.cover || a.picUrl || '',
    img: a.img || a.cover || a.picUrl || '',
    trackCount: Number(a.songCount || a.trackCount || 0) || 0,
    isLocal: false,
  }
}

function albumMatchesArtist(album, artistName) {
  const n = String(artistName || '').trim()
  if (!n) return true
  const artist = String(album?.artist || album?.author || '').trim()
  return !artist || artist.includes(n) || n.includes(artist)
}

/** 只拉网络专辑（歌曲始终用本地库）；翻页拉全，不截断第一页 */
async function loadNetworkAlbums(name) {
  const seq = ++networkSeq
  networkLoading.value = true
  try {
    await loadSearchSources(api)
    if (seq !== networkSeq) return
    const source = pickArtistSource()
    if (!source) return

    const collected = []
    const seen = new Set()
    let pageNo = 1
    let totalPages = 1
    const maxPages = 40
    let prevSig = ''

    const publish = () => {
      networkAlbums.value = [...collected]
      // 专辑数以搜索歌手字段为准；此处只填充列表，不覆盖已有 albumCount
      if (artist.value && !(Number(artist.value.albumCount) > 0)) {
        artist.value = {
          ...artist.value,
          albumCount: Math.max(collected.length, localAlbums.value.length),
        }
      }
    }

    while (pageNo <= totalPages && pageNo <= maxPages) {
      const albumSearch = await api.search.searchAlbums(name, source, pageNo).catch(() => null)
      if (seq !== networkSeq) return
      const data = albumSearch?.data || albumSearch || {}
      const albumRaw = data.list || (Array.isArray(data) ? data : [])
      const list = Array.isArray(albumRaw) ? albumRaw : []
      const reported = Math.max(1, Number(data.allPage || data.totalPage || 1) || 1)
      if (pageNo === 1) totalPages = reported
      else if (reported > totalPages) totalPages = reported

      if (!list.length) break
      const sig = list.map((a) => `${a?.source || source}:${a?.id || a?.albumId || a?.name || ''}`).join('|')
      if (pageNo > 1 && sig && sig === prevSig) break
      prevSig = sig

      let added = 0
      for (const a of list) {
        if (!albumMatchesArtist(a, name)) continue
        const id = String(a.id || a.albumId || '').trim()
        const key = `${a.source || source}:${id || a.name || a.title || ''}`
        if (!key || seen.has(key)) continue
        seen.add(key)
        collected.push(mapNetworkAlbum(a, source, name))
        added += 1
      }
      publish()

      // 满页或未到总页：继续（部分音源中途会返回不足一页但仍有后续）
      if (list.length >= 30 || pageNo < totalPages) {
        pageNo += 1
        continue
      }
      break
    }

    publish()
  } catch {
    // 网络专辑失败不影响本地歌曲
  } finally {
    if (seq === networkSeq) networkLoading.value = false
  }
}

async function loadLocalTracks(name) {
  const tracksRes = await fetchLibraryTracksPage(api, {
    page: page.value,
    limit: pageSize.value,
    artist: name,
    sort: 'album',
    replace: false,
    syncNavBadge: false,
  })
  if (!artist.value || artist.value.name !== name) return tracksRes
  artist.value = {
    ...artist.value,
    trackCount: Math.max(
      resolveLoadedTotal(tracksRes.total, page.value, pageSize.value, tracksRes.items.length),
      Number(artist.value.trackCount) || 0,
    ),
    tracks: (tracksRes.items || []).map((t) => ({ ...t, isLocal: true, source: 'local' })),
    cover: artist.value.cover
      || tracksRes.items.find((t) => t.picUrl)?.picUrl
      || (tracksRes.items[0]?.filePath ? localCoverUrl(tracksRes.items[0].filePath) : ''),
  }
  return tracksRes
}

async function loadArtist() {
  const name = artistFromId(artistId.value)
  if (!name) {
    artist.value = null
    networkAlbums.value = []
    networkTracks.value = []
    localAlbums.value = []
    return
  }
  loading.value = true
  descExpanded.value = false
  networkAlbums.value = []
  networkTracks.value = []
  try {
    const [tracksRes, albumsRes, artistsRes] = await Promise.all([
      fetchLibraryTracksPage(api, {
        page: page.value,
        limit: pageSize.value,
        artist: name,
        sort: 'album',
        replace: false,
        syncNavBadge: false,
      }),
      fetchLibraryAlbums(api, { page: 1, limit: 100, artist: name }),
      fetchLibraryArtists(api, { page: 1, limit: 20, q: name, sort: 'count' }),
    ])
    const meta = artistsRes.items.find((a) => a.name === name || a.id === artistId.value)
      || artistsRes.items[0]
    const cover = tracksRes.items.find((t) => t.picUrl)?.picUrl
      || (tracksRes.items[0]?.filePath ? localCoverUrl(tracksRes.items[0].filePath) : '')
    localAlbums.value = (albumsRes.items || []).map((a) => ({
      ...a,
      isLocal: true,
      cover: a.cover || a.picUrl || a.img || '',
      trackCount: Number(a.trackCount || a.songCount || 0) || 0,
    }))
    const localTrackCount = Math.max(
      resolveLoadedTotal(tracksRes.total, page.value, pageSize.value, tracksRes.items.length),
      Number(meta?.trackCount) || 0,
    )
    let netAlbumCount = Math.max(albumsRes.total || 0, localAlbums.value.length)
    try {
      const metaRes = await api.library.artistMeta([name], { ensure: true })
      const hit = metaRes?.data?.[name] || metaRes?.[name]
      if (Number(hit?.albumCount) > netAlbumCount) netAlbumCount = Number(hit.albumCount) || 0
    } catch { /* 索引失败不影响本地曲 */ }
    artist.value = {
      id: artistId.value || artistToId(name),
      name,
      cover,
      desc: '',
      trackCount: localTrackCount,
      albumCount: netAlbumCount,
      tracks: (tracksRes.items || []).map((t) => ({ ...t, isLocal: true, source: 'local' })),
      source: queryOnlineSource.value || '',
    }
    loadArtistBio(name)
    void loadNetworkAlbums(name)
    // 带 source（发现/网络歌单）或本地无歌时，拉网络歌曲填本页
    if (preferOnlineSongs.value || localTrackCount === 0) {
      void loadNetworkSongs(name)
    }
  } catch {
    artist.value = {
      id: artistId.value || artistToId(name),
      name,
      cover: '',
      desc: '',
      trackCount: 0,
      albumCount: 0,
      tracks: [],
      source: queryOnlineSource.value || '',
    }
    loadArtistBio(name)
    void loadNetworkAlbums(name)
    void loadNetworkSongs(name)
  } finally {
    loading.value = false
  }
}

function openAlbum(album) {
  if (!album) return
  if (album.isLocal && album.id) {
    router.push({ path: '/library/album', query: { id: album.id } })
    return
  }
  // 网络专辑进音乐库专辑页（与收藏专辑一致），不再跳搜索页
  const artistName = String(album.artist || artist.value?.name || '').trim()
  const name = String(album.name || '').trim()
  const fromName = name ? encodeAlbumId(artistName || '未知艺术家', name) : ''
  const source = String(album.source || '').trim()
  const netId = String(album.id || album.albumId || '').trim()
  const query = { id: fromName || netId }
  if (source && netId) {
    query.source = source
    query.netId = netId
  }
  if (!query.id) return
  router.push({ path: '/library/album', query })
}

watch(
  () => [route.query.id, route.query.source, route.query.netId].map((v) => String(v || '')).join('|'),
  () => {
    const nextId = route.query.id ? String(route.query.id) : ''
    artistId.value = nextId
    page.value = 1
    albumPage.value = 1
    contentTab.value = 'songs'
    selectedMap.value = new Map()
    networkTracks.value = []
    if (nextId) void loadArtist()
  },
)

watch([page, pageSize], () => {
  // 网络歌曲整表已在本页，仅翻页切片；本地曲才按页向服务端再取
  if (preferOnlineSongs.value && networkTracks.value.length) {
    selectedMap.value = new Map()
    return
  }
  const name = artist.value?.name || artistFromId(artistId.value)
  if (!name || !artistId.value) return
  selectedMap.value = new Map()
  void loadLocalTracks(name)
})

watch(contentTab, async (tab) => {
  if (tab !== 'albums') return
  await nextTick()
  bindAlbumGridObserver()
})

watch([albumTotal, albumPageSize], () => {
  clampAlbumPage()
})

watch(albumPage, async () => {
  await nextTick()
  albumGridEl.value?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
})

watch(isNarrow, async () => {
  updateAlbumCols()
  clampAlbumPage()
  if (contentTab.value === 'albums') {
    await nextTick()
    bindAlbumGridObserver()
  }
})

watch(() => displayAlbums.value.length, async () => {
  if (contentTab.value !== 'albums') return
  await nextTick()
  bindAlbumGridObserver()
})

function updateNarrow() {
  isNarrow.value = narrowMq?.matches ?? window.innerWidth <= 768
  updateAlbumCols()
}

onMounted(async () => {
  narrowMq = window.matchMedia('(max-width: 768px)')
  updateNarrow()
  narrowMq.addEventListener('change', updateNarrow)
  if (!libraryScanned.value) {
    try { await scanLibrary(api, { resync: true }) } catch {}
  }
  // 初次进入：与 route watch 对齐，避免漏加载
  if (route.query.id && !artist.value) {
    artistId.value = String(route.query.id)
    await loadArtist()
  }
  if (contentTab.value === 'albums') {
    await nextTick()
    bindAlbumGridObserver()
  }
})

onUnmounted(() => {
  narrowMq?.removeEventListener('change', updateNarrow)
  albumGridRo?.disconnect()
  albumGridRo = null
})

function trackPayload(song) {
  const filePath = String(song?.localPath || song?.filePath || song?._libraryPath || '').trim()
  if (song?.isLocal && filePath) {
    return {
      key: song.key || `local:${filePath}`,
      name: song.name,
      singer: song.singer || song.artist || '',
      album: song.album || '',
      localPath: filePath,
      filePath,
      source: 'local',
      picUrl: song.picUrl || song.img || '',
      lyric: song.lyric,
    }
  }
  const source = String(song?.source || artist.value?.source || '').trim() || 'kw'
  const id = String(song?.id || song?.songmid || '').trim()
  return {
    ...song,
    key: song.key || (id ? `${source}:${id}` : ''),
    id,
    name: song.name || song.title || '',
    singer: song.singer || song.artist || '',
    album: song.album || '',
    source,
    picUrl: song.picUrl || song.img || '',
  }
}

function trackPlaySource(song) {
  if (song?.isLocal && (song.localPath || song.filePath || song._libraryPath)) return 'local'
  return String(song?.source || artist.value?.source || '').trim() || 'kw'
}

function trackPath(song) {
  return String(song?.localPath || song?.filePath || song?._libraryPath || '').trim()
}

function isPlayingSong(song) {
  return isPlayingItem(trackPayload(song)) && !isPaused.value
}

function isCurrentSong(song) {
  return isPlayingItem(trackPayload(song))
}

function showCoverOverlay(song, index = 0) {
  const key = trackRowKey(song, index)
  return isNarrow.value || hoverKey.value === key || isCurrentSong(song)
}

function isCoverPauseIcon(song, index = 0) {
  const key = trackRowKey(song, index)
  if (coverPendingPauseKey.value === key) return true
  if (!isCurrentSong(song)) return false
  return !isPaused.value
}

async function playOne(song) {
  try {
    await playItem(trackPayload(song), trackPlaySource(song))
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

async function onTrackCoverClick(song, index = 0) {
  const key = trackRowKey(song, index)
  tappingSongKey.value = key
  setTimeout(() => {
    if (tappingSongKey.value === key) tappingSongKey.value = ''
  }, 560)

  if (isCurrentSong(song) && !isPaused.value) {
    coverPendingPauseKey.value = ''
  } else {
    coverPendingPauseKey.value = key
  }

  try {
    await playOne(song)
  } finally {
    if (coverPendingPauseKey.value === key) coverPendingPauseKey.value = ''
  }
}

async function loadAllArtistTracks() {
  if (preferOnlineSongs.value && networkTracks.value.length) {
    return [...networkTracks.value]
  }
  if (!preferOnlineSongs.value && !localTracks.value.length && networkTracks.value.length) {
    return [...networkTracks.value]
  }
  const name = artist.value?.name || artistFromId(artistId.value)
  if (!name) return []
  const list = await fetchAllLibraryTracks(api, { artist: name, sort: 'album' })
  return list.map((t) => ({ ...t, isLocal: true, source: 'local' }))
}

async function playAll() {
  const list = await loadAllArtistTracks()
  if (!list.length) return
  for (const s of list) addToQueue(trackPayload(s), trackPlaySource(s))
  try {
    await playItem(trackPayload(list[0]), trackPlaySource(list[0]))
    showToast(`开始播放：${artist.value?.name || ''}`, 'success')
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

async function shufflePlay() {
  const list = [...(await loadAllArtistTracks())]
  if (!list.length) return
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]]
  }
  for (const s of list) addToQueue(trackPayload(s), trackPlaySource(s))
  try {
    await playItem(trackPayload(list[0]), trackPlaySource(list[0]))
    showToast(`随机播放：${artist.value?.name || ''}`, 'success')
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

function queueOne(song) {
  const track = trackPayload(song)
  const source = trackPlaySource(song)
  if (isInQueue(track, source)) {
    showToast('已在试听列表', 'info')
    return
  }
  addToQueue(track, source)
  showToast(`已加入列表: ${song.name}`, 'success')
}

function songInCast(song) {
  return isInCastQueue(trackPayload(song), trackPlaySource(song))
}

async function castOne(song) {
  try {
    const res = await requestAddToCastQueue(trackPayload(song), trackPlaySource(song))
    if (res?.reason === 'cancelled') return
    if (res?.already) {
      showToast('已在投屏列表', 'info')
      return
    }
    if (!res?.ok) {
      showToast(res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败', 'error')
      return
    }
    showToast(`已加入投屏: ${song.name}`, 'success')
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  }
}

function openPickPlaylist(song) {
  pickPlaylistTrack.value = {
    ...trackPayload(song),
    _playSource: trackPlaySource(song),
  }
}

function onAddedToPlaylist({ playlist, duplicate }) {
  pickPlaylistTrack.value = null
  if (duplicate) showToast('歌曲已在歌单中', 'info')
  else showToast(`已加入歌单：${playlist?.name || ''}`, 'success')
}

async function onDeleteSong(song) {
  if (!song || deleteBusy.value) return
  deleteBusy.value = true
  try {
    const result = await confirmDeleteLibraryTrack(song)
    if (result.noPath) {
      showToast('未找到该歌曲的本地文件', 'error')
      return
    }
    if (result.cancelled) return
    actionsOpenKey.value = ''
    showToast(`已删除：${song.name}`, 'success')
    if (artist.value.tracks.length <= 1 && page.value > 1) {
      page.value -= 1
    } else {
      await loadArtist()
    }
  } catch (e) {
    showToast(e?.message || '删除失败', 'error')
  } finally {
    deleteBusy.value = false
  }
}

async function queueAll() {
  const list = await loadAllArtistTracks()
  if (!list.length) return
  let added = 0
  for (const s of list) {
    const track = trackPayload(s)
    const source = trackPlaySource(s)
    if (!isInQueue(track, source)) {
      addToQueue(track, source)
      added++
    }
  }
  showToast(added ? `已加入 ${added} 首` : '歌曲已在试听列表', added ? 'success' : 'info')
}

async function castBatch() {
  if (castBusy.value) return
  castBusy.value = true
  try {
    const list = selectedCount.value
      ? [...selectedMap.value.values()]
      : await loadAllArtistTracks()
    if (!list.length) return
    const res = await requestAddManyToCastQueue(list.map((s) => ({
      item: trackPayload(s),
      source: trackPlaySource(s),
    })))
    if (res?.reason === 'cancelled') return
    if (!res?.ok && !res?.added) {
      showToast(
        res?.already ? '歌曲已在投屏列表' : (res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败'),
        res?.already ? 'info' : 'error',
      )
      return
    }
    showToast(
      res.skipped ? `已加入投屏 ${res.added} 首（跳过 ${res.skipped} 首）` : `已加入投屏 ${res.added} 首`,
      'success',
    )
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  } finally {
    castBusy.value = false
  }
}

function artistInitial(name) {
  const n = String(name || '').trim()
  if (!n) return '?'
  const first = n[0]
  if (/[a-zA-Z]/.test(first)) return first.toUpperCase()
  return first
}

function showToast(text, type = 'info') {
  toast.value = { text, type }
  setTimeout(() => { toast.value = null }, 2800)
}
</script>

<style scoped>
.library-artist-page { width: 100%; max-width: 100%; min-width: 0; }
.page-header-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 18px;
}
.page-title { font-size: 22px; font-weight: 600; flex: 1; }
.loading, .empty {
  padding: 40px 20px;
  text-align: center;
  color: var(--text-muted);
}
.artist-hero {
  display: flex;
  gap: 20px;
  padding: 18px;
  margin-bottom: 16px;
  border-radius: 16px;
  flex-wrap: wrap;
}
.artist-hero-cover {
  width: 140px;
  height: 140px;
  border-radius: 50%;
  overflow: hidden;
  flex-shrink: 0;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
}
.artist-hero-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.artist-avatar-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 46px;
  font-weight: 700;
  color: var(--accent);
  background: var(--accent-muted);
}
.artist-hero-info { flex: 1; min-width: 200px; }
.artist-hero-label {
  margin: 0 0 4px;
  font-size: 12px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.artist-hero-title {
  margin: 0 0 8px;
  font-size: 28px;
  font-weight: 700;
  line-height: 1.25;
}
.artist-hero-desc {
  margin: 0 0 8px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-wrap;
}
.artist-hero-desc.expanded {
  display: block;
  -webkit-line-clamp: unset;
  overflow: visible;
}
.artist-hero-desc.muted {
  color: var(--text-muted);
  -webkit-line-clamp: 1;
}
.artist-desc-toggle {
  align-self: flex-start;
  margin: 0 0 10px;
  padding: 2px 8px;
  font-size: 12px;
}
.artist-hero-meta {
  margin: 0 0 14px;
  font-size: 14px;
  color: var(--text-muted);
}
.artist-hero-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.tracks-panel { padding: 16px 18px 18px; }
.content-tabs {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.content-tab {
  border: 1px solid var(--border-light);
  background: transparent;
  color: var(--text-secondary);
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}
.content-tab.active {
  background: var(--accent-muted);
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border-light));
  color: var(--accent);
  font-weight: 600;
}
.detail-hint {
  margin: 0 0 10px;
  font-size: 13px;
  color: var(--text-muted);
}
.detail-empty {
  color: var(--text-muted);
  font-size: 14px;
  padding: 12px 0;
}
.detail-empty p { margin: 0; }
.detail-empty-hint {
  margin-top: 8px !important;
  font-size: 12px;
  line-height: 1.45;
  opacity: 0.85;
}
.track-origin-badge {
  display: inline-flex;
  align-items: center;
  margin-left: 8px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 650;
  vertical-align: middle;
}
.track-origin-badge.local {
  color: #d8f5c8;
  background: rgba(88, 160, 70, 0.28);
  border: 1px solid rgba(120, 190, 100, 0.35);
}
.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: 14px;
}
.album-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  -webkit-tap-highlight-color: transparent;
}
.album-card:active .album-card-cover {
  transform: scale(0.98);
}
.album-card-cover {
  position: relative;
  width: 100%;
  aspect-ratio: 1;
  border-radius: 12px;
  overflow: hidden;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
  transition: transform 0.12s ease;
}
.album-card-cover :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.album-cover-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 28px;
  font-weight: 700;
  color: var(--accent);
  background: var(--accent-muted);
}
.album-local-badge {
  position: absolute;
  left: 8px;
  top: 8px;
  padding: 2px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 650;
  color: #d8f5c8;
  background: rgba(20, 28, 18, 0.72);
  border: 1px solid rgba(120, 190, 100, 0.35);
}
.album-card-name {
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.album-card-meta {
  font-size: 12px;
  color: var(--text-muted);
}
.track-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  padding: 0 4px;
}
.track-select-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}
.track-select-all input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}
.batch-count {
  font-size: 13px;
  color: var(--text-muted);
}
.track-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 14px;
}
.track-lead {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.track-row {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: 12px;
  transition: background 0.15s ease;
}
.track-row:hover,
.track-row.active,
.track-row.hovered { background: var(--bg-hover); }
.track-row.active .track-name { color: var(--accent); }
.track-check {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.track-check input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}
.track-index { width: 28px; color: var(--text-muted); font-size: 14px; flex-shrink: 0; text-align: center; }
.song-cover-btn {
  position: relative;
  width: 56px;
  height: 56px;
  padding: 0;
  border: none;
  border-radius: 10px;
  overflow: visible;
  flex-shrink: 0;
  background: var(--bg-elevated);
  cursor: pointer;
}
.song-cover-media {
  position: absolute;
  inset: 0;
  border-radius: inherit;
  overflow: hidden;
  background: var(--bg-elevated);
}
.song-cover-ripple {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 68%;
  height: 68%;
  border-radius: 50%;
  transform: translate(-50%, -50%) scale(0.3);
  border: 2px solid rgba(125, 211, 252, 0.95);
  box-shadow:
    0 0 0 0 rgba(125, 211, 252, 0.5),
    0 0 18px rgba(125, 211, 252, 0.28);
  background: rgba(125, 211, 252, 0.18);
  opacity: 0;
  pointer-events: none;
  z-index: 3;
}
.song-cover-btn.rippling .song-cover-ripple {
  animation: song-cover-ripple 0.65s cubic-bezier(0.2, 0.7, 0.2, 1);
}
@keyframes song-cover-ripple {
  0% {
    transform: translate(-50%, -50%) scale(0.35);
    opacity: 0.95;
  }
  100% {
    transform: translate(-50%, -50%) scale(2.2);
    opacity: 0;
  }
}
.song-cover-btn img { width: 100%; height: 100%; object-fit: cover; display: block; }
.song-cover-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 20px;
  font-weight: 700;
  color: var(--accent);
}
.song-play-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.42);
  color: #fff;
  z-index: 4;
  transition: background 0.18s ease, backdrop-filter 0.18s ease;
  backdrop-filter: saturate(1);
}
.song-play-overlay svg {
  transition: transform 0.22s ease, opacity 0.18s ease;
}
.song-cover-btn.rippling .song-play-overlay {
  background: color-mix(in srgb, var(--accent) 48%, rgba(0, 0, 0, 0.26));
  backdrop-filter: saturate(1.35);
}
.song-cover-btn.rippling .song-play-overlay svg {
  transform: scale(1.28);
}
.track-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.track-name {
  font-size: 15px;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-artist {
  margin-top: 0;
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-path {
  margin-top: 0;
  font-size: 12px;
  color: var(--text-muted);
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-tags {
  margin-top: 0;
  font-size: 12px;
  color: var(--text-muted);
  opacity: 0.92;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mobile-row-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
  align-items: center;
}
.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 16px;
  font-size: 13px;
  color: var(--text-muted);
}
.toast {
  position: fixed;
  bottom: 80px;
  right: 24px;
  padding: 10px 20px;
  border-radius: var(--radius);
  font-size: 14px;
  z-index: 1000;
  box-shadow: var(--shadow);
}
.toast.success { background: var(--success); color: #fff; }
.toast.error { background: var(--error); color: #fff; }
.toast.info { background: var(--bg-card); border: 1px solid var(--border); }

@media (max-width: 1100px) {
  .track-list {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .track-row { align-items: flex-start; }
  .track-row :deep(.mobile-row-actions) {
    align-self: center;
    margin-top: 2px;
  }
  .track-path { display: none; }
}

@media (max-width: 768px) {
  .page-title { font-size: 18px; }
  .artist-hero-cover { width: 96px; height: 96px; }
  .artist-hero-title { font-size: 22px; }
  .artist-avatar-fallback { font-size: 34px; }
  .album-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px 12px;
  }
  .album-card-cover {
    border-radius: 10px;
  }
  .album-card-name {
    font-size: 13px;
  }
  .album-card-meta {
    font-size: 11px;
  }
  .album-local-badge {
    left: 6px;
    top: 6px;
    font-size: 10px;
    padding: 2px 5px;
  }
  .track-row {
    gap: 8px;
    padding: 8px 2px;
  }
  .track-lead {
    flex-direction: row;
    align-items: center;
    gap: 6px;
    padding-top: 2px;
  }
  .track-index {
    width: 18px;
    font-size: 12px;
    font-weight: 650;
    line-height: 1;
  }
  .song-cover-btn {
    width: 48px;
    height: 48px;
    border-radius: 8px;
  }
  .track-name { font-size: 14px; line-height: 1.25; }
  .track-artist { font-size: 12px; line-height: 1.25; }
  .track-tags { font-size: 11px; line-height: 1.25; }
  .toast {
    left: 12px;
    right: 12px;
    bottom: calc(var(--player-height) + var(--mobile-nav-height) + 16px);
  }
}
</style>