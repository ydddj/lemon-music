<template>
  <div class="library-album-page">
    <div class="page-header-row">
      <button class="btn-ghost btn-sm" @click="$router.back()">← 返回</button>
      <div class="page-title">{{ pageTitle }}</div>
    </div>

    <div v-if="loading && !album" class="loading card">正在加载音乐库…</div>
    <div v-else-if="!album" class="empty card">
      <p>未找到该专辑</p>
      <router-link to="/library" class="btn-ghost btn-sm">返回音乐库</router-link>
    </div>
    <section v-else class="detail card">
      <div class="detail-hero">
        <div class="album-cover-lg">
          <CoverArt :src="album.cover" />
        </div>
        <div class="detail-info">
          <h1 class="album-title">{{ album.name }}</h1>
          <p class="album-artist">{{ album.artist }}</p>
          <p v-if="albumTags" class="album-tags">{{ albumTags }}</p>
          <p class="detail-meta">{{ albumTrackTotal }} 首<span v-if="preferOnlineAlbum && networkLoading"> · 正在拉取完整曲目…</span></p>
          <div class="detail-actions">
            <button class="btn-primary btn-sm" :disabled="!displayTracks.length" @click="playAll">播放全部</button>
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
              :class="{ 'fav-active': albumFavorited }"
              @click="onToggleAlbumFavorite"
            >
              {{ albumFavorited ? '已收藏专辑' : '收藏专辑' }}
            </button>
            <button
              class="btn-ghost btn-sm"
              type="button"
              :disabled="albumSyncBusy || !albumTrackTotal"
              @click="openAlbumSync"
            >
              {{ albumSyncBusy ? '准备中…' : '专辑检测' }}
            </button>
          </div>
        </div>
      </div>

      <PlaylistPacedJobPanel
        v-if="pacedJob && (pacedJob.status === 'active' || pacedJob.status === 'paused')"
        :job="pacedJob"
        kind="playlist"
        @updated="onPacedJobUpdated"
        @cancelled="onPacedJobCancelled"
        @toast="({ text, type }) => showToast(text, type)"
      />

      <div v-if="!displayTracks.length && !(preferOnlineAlbum && networkLoading)" class="detail-empty">暂无歌曲</div>
      <div v-else-if="!displayTracks.length && preferOnlineAlbum && networkLoading" class="detail-empty">正在拉取专辑歌曲…</div>
      <template v-else-if="displayTracks.length">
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
                v-if="showCoverOverlay(song, listStart + i)"
                class="song-play-overlay"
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
              <div class="track-name" :title="song.name">
                <span>{{ song.name }}</span>
                <span v-if="song.isLocal" class="track-origin-badge local">本地</span>
              </div>
              <TrackMetaLinks
                class="track-artist"
                :singer="song.singer"
                :album="song.album"
                :show-album-link="false"
              />
              <div
                v-if="formatTrackTags({ ...song, album: '' }, { audioSpec: true })"
                class="track-tags"
                :title="formatTrackTags({ ...song, album: '' }, { audioSpec: true })"
              >{{ formatTrackTags({ ...song, album: '' }, { audioSpec: true }) }}</div>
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
                v-if="song.isLocal && getTrackFilePath(song)"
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
          :total="albumTrackTotal"
        />
      </template>
    </section>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>

    <PickPlaylistModal
      v-if="pickPlaylistTrack"
      :track="pickPlaylistTrack"
      :source="pickPlaylistTrack._playSource || 'local'"
      @close="pickPlaylistTrack = null"
      @added="onAddedToPlaylist"
    />

    <AlbumSyncDialog
      :open="albumSyncOpen"
      :artist="album?.artist || ''"
      :album="album?.name || ''"
      :local-tracks="albumSyncTracks"
      default-quality="flac"
      @cancel="closeAlbumSync"
      @done="onAlbumSyncDone"
    />
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../api.js'
import { formatTrackTags, formatAlbumTags } from '../utils/format.js'
import { getTrackFilePath } from '../utils/trackPath.js'
import { parseAlbumId } from '../utils/albumId.js'
import { cleanTrackItem } from '../utils/text.js'
import PickPlaylistModal from '../components/PickPlaylistModal.vue'
import AlbumSyncDialog from '../components/AlbumSyncDialog.vue'
import PlaylistPacedJobPanel from '../components/PlaylistPacedJobPanel.vue'
import { usePacedJobUi, formatPacedStartToast } from '../composables/usePacedJobUi.js'
import CoverArt from '../components/CoverArt.vue'
import MobileRowActions from '../components/MobileRowActions.vue'
import CastIcon from '../components/CastIcon.vue'
import FavoriteIcon from '../components/FavoriteIcon.vue'
import ListPager from '../components/ListPager.vue'
import TrackMetaLinks from '../components/TrackMetaLinks.vue'
import { useListPageSize, resolveLoadedTotal } from '../composables/useListPageSize.js'
import {
  playItem, addToQueue, isInQueue, isPlayingItem, isPaused,
  hasDlnaCastActivity, isInCastQueue, requestAddToCastQueue, requestAddManyToCastQueue,
} from '../stores/player.js'
import { assertActiveSourceForDownload } from '../stores/downloadGuard.js'
import { confirmDeleteLibraryTrack } from '../utils/deleteLibraryFile.js'
import {
  libraryScanned,
  scanLibrary,
  isFavorite,
  toggleFavorite,
  isFavoriteAlbum,
  toggleFavoriteAlbum,
  fetchLibraryTracksPage,
  fetchLibraryAlbums,
  fetchAllLibraryTracks,
  localCoverUrl,
} from '../stores/library.js'
import { loadSearchSources, searchState } from '../stores/search.js'

const route = useRoute()
const initialAlbumId = route.query.id ? String(route.query.id) : ''
const albumId = ref(initialAlbumId)
const album = ref(null)
const loading = ref(!!initialAlbumId)
const networkLoading = ref(false)
const page = ref(1)
const networkTracks = ref([])
const { pageSize } = useListPageSize()
const hoverKey = ref('')
const actionsOpenKey = ref('')
let loadSeq = 0
let networkSeq = 0
let matchOnlineSeq = 0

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
const albumSyncOpen = ref(false)
const albumSyncBusy = ref(false)
const albumSyncTracks = ref([])
const {
  pacedJob,
  setPacedJob,
  onPacedJobUpdated,
  onPacedJobCancelled,
} = usePacedJobUi()
let narrowMq = null

function updateNarrow() {
  isNarrow.value = narrowMq?.matches ?? window.innerWidth <= 768
}

function albumShell(artist, name, extras = {}) {
  return {
    id: albumId.value,
    name,
    artist: artist || '未知艺术家',
    cover: '',
    year: '',
    genre: '',
    trackCount: 0,
    tracks: [],
    ...extras,
  }
}

/** 带 source 为网络入口：拉完整网络曲目；本地曲库进入则只显示本地曲 */
const preferOnlineAlbum = computed(() => Boolean(String(route.query.source || '').trim()))
const pageTitle = computed(() => (preferOnlineAlbum.value ? '网络专辑' : '本地专辑'))
const albumTags = computed(() => (album.value ? formatAlbumTags(album.value) : ''))
const albumFavorited = computed(() => (album.value ? isFavoriteAlbum(album.value) : false))

function onToggleAlbumFavorite() {
  if (!album.value) return
  const added = toggleFavoriteAlbum(album.value)
  showToast(added ? '已收藏专辑' : '已取消收藏专辑', added ? 'success' : 'info')
}
const displayTracks = computed(() => {
  if (preferOnlineAlbum.value && networkTracks.value.length) return networkTracks.value
  return (album.value?.tracks || []).map((t) => ({ ...t, isLocal: true, source: 'local' }))
})
const albumTrackTotal = computed(() => {
  if (preferOnlineAlbum.value && networkTracks.value.length) return networkTracks.value.length
  return Number(album.value?.trackCount) || displayTracks.value.length || 0
})
const listStart = computed(() => (page.value - 1) * pageSize.value)
const pagedTracks = computed(() => {
  const tracks = displayTracks.value
  const size = Math.max(1, Number(pageSize.value) || 20)
  if (tracks.length <= size) return tracks
  const start = (page.value - 1) * size
  return tracks.slice(start, start + size)
})
const selectedCount = computed(() => selectedMap.value.size)
const castBatchCount = computed(() => selectedCount.value || albumTrackTotal.value || pagedTracks.value.length)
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
  const filePath = getTrackFilePath(song)
  if (filePath) return `local:${filePath}`
  const source = String(song?.source || '').trim()
  const id = String(song?.id || song?.songmid || '').trim()
  if (source && id) return `${source}:${id}`
  return `row:${index}:${song?.name || ''}:${song?.album || ''}`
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

function pickAlbumSource() {
  const fromQuery = String(route.query.source || '').trim()
  if (fromQuery) return fromQuery
  const keys = Object.keys(searchState.sources || {})
  if (!keys.length) return ''
  if (keys.includes(searchState.activeSource)) return searchState.activeSource
  return keys[0]
}

async function matchTracksLocal(list) {
  const seq = ++matchOnlineSeq
  if (!Array.isArray(list) || !list.length) return list
  const payload = []
  for (let i = 0; i < Math.min(list.length, 120); i++) {
    const item = list[i]
    const name = String(item?.name || item?.title || '').trim()
    if (!name) continue
    payload.push({
      key: String(item.key || `${item.source || 'online'}:${item.id || i}`),
      name,
      singer: String(item.singer || item.artist || '').trim(),
    })
  }
  if (!payload.length) return list
  try {
    const res = await api.library.matchOnline(payload)
    if (seq !== matchOnlineSeq) return list
    const matches = res?.matches || {}
    return list.map((item, i) => {
      const key = String(item.key || `${item.source || 'online'}:${item.id || i}`)
      const hit = matches[key]
      if (!hit?.path) return { ...item, isLocal: false }
      return {
        ...item,
        isLocal: true,
        localPath: hit.path,
        filePath: hit.path,
        _libraryPath: hit.path,
        picUrl: item.picUrl || localCoverUrl(hit.path),
      }
    })
  } catch {
    return list
  }
}

/** 拉取网络专辑完整曲目，并标本地 */
async function loadNetworkAlbumTracks(artist, name) {
  const seq = ++networkSeq
  networkLoading.value = true
  try {
    await loadSearchSources(api)
    if (seq !== networkSeq) return

    let source = pickAlbumSource()
    let netAlbumId = String(route.query.netId || '').trim()

    if (!netAlbumId) {
      if (!source) return
      const keyword = [artist, name].filter(Boolean).join(' ').trim() || name
      const albumSearch = await api.search.searchAlbums(keyword, source, 1).catch(() => null)
      if (seq !== networkSeq) return
      const albumRaw = albumSearch?.data?.list || albumSearch?.data || albumSearch?.list || []
      const list = Array.isArray(albumRaw) ? albumRaw : []
      const matched = list.find((a) => {
        const aName = String(a?.name || a?.title || '').trim()
        const aArtist = String(a?.artist || a?.author || '').trim()
        if (aName !== name) return false
        if (!artist || artist === '未知艺术家') return true
        return !aArtist || aArtist.includes(artist) || artist.includes(aArtist)
      }) || list.find((a) => String(a?.name || '').trim() === name) || list[0]
      if (!matched) return
      source = String(matched.source || source).trim()
      netAlbumId = String(matched.id || matched.albumId || '').trim()
    }
    if (!source || !netAlbumId) return

    const detail = await api.search.fetchAlbum(source, netAlbumId).catch(() => null)
    if (seq !== networkSeq) return
    const data = detail?.data || detail || {}
    const info = data.info || {}
    const rawList = data.list || data.songs || []
    const songs = rawList.map((t, i) => {
      const cleaned = cleanTrackItem({ ...t, source: t.source || source })
      const id = String(cleaned.id || cleaned.songmid || t.id || '').trim()
      const key = String(cleaned.key || (id ? `${source}:${id}` : `net:${source}:${i}:${cleaned.name || ''}`)).trim()
      return { ...cleaned, id: id || cleaned.id, key, album: cleaned.album || name }
    })
    if (!songs.length) return

    const matchedSongs = await matchTracksLocal(songs)
    if (seq !== networkSeq) return

    networkTracks.value = matchedSongs
    page.value = 1
    if (album.value) {
      album.value = {
        ...album.value,
        cover: album.value.cover || info.img || info.picUrl || matchedSongs.find((t) => t.picUrl)?.picUrl || '',
        year: album.value.year || info.publishTime || info.year || '',
        trackCount: matchedSongs.length,
        source,
        albumId: netAlbumId,
        tracks: matchedSongs,
      }
    }
  } catch {
    // 网络失败保留本地
  } finally {
    if (seq === networkSeq) networkLoading.value = false
  }
}

async function loadAlbum() {
  const seq = ++loadSeq
  const { artist, name } = parseAlbumId(albumId.value)
  if (!name) {
    if (seq === loadSeq) {
      album.value = null
      networkTracks.value = []
      loading.value = false
    }
    return
  }
  loading.value = true
  networkTracks.value = []
  if (!preferOnlineAlbum.value) {
    networkSeq += 1
    networkLoading.value = false
  }
  try {
    let items = []
    let total = 0
    const albumArtist = artist && artist !== '未知艺术家' ? artist : ''
    try {
      const tracksRes = await fetchLibraryTracksPage(api, {
        page: 1,
        limit: Math.max(pageSize.value, 100),
        album: name,
        albumArtist,
        sort: 'album',
        replace: false,
        syncNavBadge: false,
      })
      items = tracksRes.items
      total = tracksRes.total
    } catch {
      items = []
      total = 0
    }
    if (!items.length && !albumArtist) {
      const fallback = await fetchLibraryTracksPage(api, {
        page: 1,
        limit: Math.max(pageSize.value, 100),
        album: name,
        sort: 'album',
        replace: false,
        syncNavBadge: false,
      })
      items = fallback.items
      total = fallback.total
    }
    if (seq !== loadSeq) return
    let metaCount = 0
    try {
      const albumsRes = await fetchLibraryAlbums(api, {
        page: 1,
        limit: 8,
        album: name,
        albumArtist: albumArtist || undefined,
      })
      const meta = albumsRes.items.find((a) => a.name === name && (!albumArtist || a.artist === albumArtist))
        || albumsRes.items.find((a) => a.name === name)
        || albumsRes.items[0]
      metaCount = Number(meta?.trackCount) || 0
    } catch {
      metaCount = 0
    }
    const cover = items.find((t) => t.picUrl)?.picUrl
      || (items[0]?.filePath ? localCoverUrl(items[0].filePath) : '')
    album.value = albumShell(artist, name, {
      artist: artist || items[0]?.singer || '未知艺术家',
      cover,
      year: items[0]?.year || '',
      genre: items[0]?.genre || '',
      trackCount: Math.max(
        resolveLoadedTotal(total, 1, Math.max(pageSize.value, 100), items.length),
        metaCount,
      ),
      tracks: items.map((t) => ({ ...t, isLocal: true, source: 'local' })),
    })
    // 仅网络入口才拉完整网络曲目；本地曲库进入只显示本库歌曲
    if (preferOnlineAlbum.value) void loadNetworkAlbumTracks(artist, name)
  } catch {
    if (seq !== loadSeq) return
    album.value = albumShell(artist, name)
    if (preferOnlineAlbum.value) void loadNetworkAlbumTracks(artist, name)
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

watch(() => route.query.id, (id) => {
  albumId.value = id ? String(id) : ''
  page.value = 1
  selectedMap.value = new Map()
})

watch(
  () => [albumId.value, String(route.query.source || ''), String(route.query.netId || '')].join('|'),
  () => {
    if (!albumId.value) return
    selectedMap.value = new Map()
    page.value = 1
    loadAlbum()
  },
)

watch([page, pageSize], () => {
  selectedMap.value = new Map()
})

onMounted(async () => {
  narrowMq = window.matchMedia('(max-width: 768px)')
  updateNarrow()
  narrowMq.addEventListener('change', updateNarrow)
  if (!libraryScanned.value) {
    try { await scanLibrary(api, { resync: true }) } catch {}
    if (albumId.value) await loadAlbum()
  } else if (albumId.value && !album.value) {
    await loadAlbum()
  }
})

onUnmounted(() => {
  narrowMq?.removeEventListener('change', updateNarrow)
})

function trackPayload(song) {
  const filePath = getTrackFilePath(song)
  if (song?.isLocal && filePath) {
    return {
      key: song.key || `local:${filePath}`,
      name: song.name,
      singer: song.singer || song.artist || '',
      album: song.album || album.value?.name || '',
      localPath: filePath,
      filePath,
      source: 'local',
      picUrl: song.picUrl || song.img || '',
      lyric: song.lyric,
    }
  }
  const source = String(song?.source || album.value?.source || '').trim() || 'kw'
  const id = String(song?.id || song?.songmid || '').trim()
  return {
    ...song,
    key: song.key || (id ? `${source}:${id}` : ''),
    id,
    name: song.name || song.title || '',
    singer: song.singer || song.artist || '',
    album: song.album || album.value?.name || '',
    source,
    picUrl: song.picUrl || song.img || '',
  }
}

function trackPlaySource(song) {
  if (song?.isLocal && getTrackFilePath(song)) return 'local'
  return String(song?.source || album.value?.source || '').trim() || 'kw'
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

async function loadAllAlbumTracks() {
  if (preferOnlineAlbum.value && networkTracks.value.length) return [...networkTracks.value]
  const { artist, name } = parseAlbumId(albumId.value)
  if (!name) return []
  let list = await fetchAllLibraryTracks(api, {
    album: name,
    albumArtist: artist && artist !== '未知艺术家' ? artist : '',
    sort: 'album',
  })
  if (!list.length && artist) {
    list = await fetchAllLibraryTracks(api, { album: name, sort: 'album' })
  }
  return list.map((t) => ({ ...t, isLocal: true, source: 'local' }))
}

async function playAll() {
  const list = await loadAllAlbumTracks()
  if (!list.length) return
  for (const s of list) addToQueue(trackPayload(s), trackPlaySource(s))
  try {
    await playItem(trackPayload(list[0]), trackPlaySource(list[0]))
    showToast(`开始播放专辑：${album.value?.name || ''}`, 'success')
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
    if (album.value.tracks.length <= 1 && page.value > 1) {
      page.value -= 1
    } else {
      await loadAlbum()
    }
  } catch (e) {
    showToast(e?.message || '删除失败', 'error')
  } finally {
    deleteBusy.value = false
  }
}

async function openAlbumSync() {
  if (!(await assertActiveSourceForDownload())) return
  albumSyncBusy.value = true
  try {
    const { artist, name } = parseAlbumId(albumId.value)
    if (!name) {
      showToast('无法识别专辑', 'error')
      return
    }
    let list = await fetchAllLibraryTracks(api, {
      album: name,
      albumArtist: artist && artist !== '未知艺术家' ? artist : '',
      sort: 'album',
    })
    if (!list.length && artist) {
      list = await fetchAllLibraryTracks(api, { album: name, sort: 'album' })
    }
    if (!list.length) {
      showToast('该专辑暂无本地曲目，无法检测', 'info')
      return
    }
    albumSyncTracks.value = list
    albumSyncOpen.value = true
  } catch (e) {
    showToast(e.message || '加载专辑曲目失败', 'error')
  } finally {
    albumSyncBusy.value = false
  }
}

function closeAlbumSync() {
  albumSyncOpen.value = false
  albumSyncTracks.value = []
}

function onAlbumSyncDone({ added = 0, missing = 0, upgradable = 0, job = null } = {}) {
  closeAlbumSync()
  if (job) setPacedJob(job)
  const parts = []
  if (missing) parts.push(`补全 ${missing}`)
  if (upgradable) parts.push(`升级 ${upgradable}`)
  const extra = parts.length ? `（${parts.join(' · ')}）` : ''
  showToast(
    job
      ? formatPacedStartToast(job, { extra })
      : (added ? `已加入下载队列 ${added} 首${extra}` : '没有任务入队'),
    job || added ? 'success' : 'info',
  )
}

async function queueAll() {
  const list = await loadAllAlbumTracks()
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
      : await loadAllAlbumTracks()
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

function showToast(text, type = 'info') {
  toast.value = { text, type }
  setTimeout(() => { toast.value = null }, 2800)
}
</script>

<style scoped>
.library-album-page { width: 100%; }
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
.detail { padding: 18px; }
.paced-job-wrap { margin: 0 0 14px; }
.detail-hero {
  display: flex;
  gap: 22px;
  margin-bottom: 22px;
  flex-wrap: wrap;
}
.album-cover-lg {
  width: 200px;
  height: 200px;
  border-radius: 14px;
  overflow: hidden;
  flex-shrink: 0;
  background: var(--bg-elevated);
}
.album-cover-lg img {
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
  font-size: 48px;
  font-weight: 700;
  color: var(--accent);
  background: var(--accent-muted);
}
.detail-info { flex: 1; min-width: 220px; }
.album-title {
  margin: 0 0 8px;
  font-size: 26px;
  font-weight: 600;
  line-height: 1.3;
}
.album-artist {
  margin: 0 0 6px;
  font-size: 16px;
  color: var(--text-secondary);
}
.album-tags {
  margin: 0 0 8px;
  font-size: 13px;
  color: var(--text-muted);
}
.detail-meta { margin: 0 0 16px; color: var(--text-muted); font-size: 15px; }
.detail-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.detail-empty {
  color: var(--text-muted);
  font-size: 14px;
  padding: 20px 0;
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
.track-row.hovered {
  background: var(--bg-hover);
}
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
  width: 52px;
  height: 52px;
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
  font-size: 18px;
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
  font-size: 13px;
  color: var(--text-muted);
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-tags {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 0;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.track-row-actions,
.mobile-row-actions { display: flex; gap: 6px; flex-shrink: 0; align-items: center; }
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
}

@media (max-width: 768px) {
  .album-cover-lg {
    width: 160px;
    height: 160px;
  }
  .album-title { font-size: 22px; }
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
  .track-tags { display: block; font-size: 11px; line-height: 1.25; }
  .toast {
    left: 12px;
    right: 12px;
    bottom: calc(var(--player-height) + var(--mobile-nav-height) + 16px);
  }
}
</style>
