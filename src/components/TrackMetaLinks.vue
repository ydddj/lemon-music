<template>
  <div v-if="artists.length || showAlbum" class="track-meta-links" :class="{ busy }" @click.stop>
    <template v-for="(name, i) in artists" :key="`${name}-${i}`">
      <button
        type="button"
        class="track-meta-link"
        :disabled="busy"
        :title="`查看歌手：${name}`"
        @click="goArtist(name, i)"
      >{{ name }}</button>
      <span v-if="i < artists.length - 1" class="track-meta-sep"> / </span>
    </template>
    <template v-if="showAlbum">
      <span v-if="artists.length" class="track-meta-dot">·</span>
      <button
        type="button"
        class="track-meta-link"
        :disabled="busy"
        :title="`查看专辑：${albumName}`"
        @click="goAlbum"
      >{{ albumName }}</button>
    </template>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api.js'
import { splitArtists } from '../utils/text.js'
import { encodeAlbumId } from '../utils/albumId.js'
import { artistToId } from '../stores/library.js'
import { loadSearchSources, searchState } from '../stores/search.js'

const props = defineProps({
  /** 歌手署名（可多歌手） */
  singer: { type: String, default: '' },
  /** 专辑名 */
  album: { type: String, default: '' },
  /** 音源平台（在线曲目时带入歌手/专辑页拉网络结果） */
  source: { type: String, default: '' },
  /** 平台专辑 id */
  albumId: { type: String, default: '' },
  /** 平台歌手 id（多歌手时仅在单歌手场景使用） */
  artistId: { type: String, default: '' },
  /**
   * online：进音乐库歌手/专辑页，并带 source 拉网络曲目/专辑
   * library：始终只进本地页（不带 source）
   * auto：有非 local 的 source 则 online，否则 library
   */
  mode: { type: String, default: 'auto' },
  showAlbumLink: { type: Boolean, default: true },
  showArtistLink: { type: Boolean, default: true },
})

const router = useRouter()
const busy = ref(false)

const artists = computed(() => {
  if (!props.showArtistLink) return []
  return splitArtists(props.singer).filter((n) => n && n !== '未知歌手' && n !== '未知艺术家')
})

const albumName = computed(() => String(props.album || '').trim())
const showAlbum = computed(() => (
  props.showAlbumLink
  && albumName.value
  && albumName.value !== '未知专辑'
))

const platformSource = computed(() => {
  const s = String(props.source || '').trim()
  if (!s || s === 'local') return ''
  return s
})

const useOnline = computed(() => {
  if (props.mode === 'library') return false
  return Boolean(platformSource.value)
})

function goLibraryArtist(name, extra = {}) {
  const id = artistToId(name)
  if (!id) return
  router.push({ path: '/library/artist', query: { id, ...extra } })
}

function goLibraryAlbum(extra = {}) {
  if (!albumName.value) return
  const artist = String(props.singer || '').trim() || '未知艺术家'
  router.push({
    path: '/library/album',
    query: { id: encodeAlbumId(artist, albumName.value), ...extra },
  })
}

async function resolveOnlineArtistId(name, index) {
  const source = platformSource.value
  if (!source) return ''
  if (artists.value.length === 1 || index === 0) {
    const given = String(props.artistId || '').trim()
    if (given) return given
  }
  await loadSearchSources(api)
  if (source) searchState.activeSource = source
  const res = await api.search.searchArtists(name, source, 1)
  const list = res?.data?.list || res?.list || []
  const hit = list.find((a) => String(a.name || '').trim() === name) || list[0]
  return String(hit?.id || '').trim()
}

async function resolveOnlineAlbumId() {
  const source = platformSource.value
  if (!source || !albumName.value) return ''
  const given = String(props.albumId || '').trim()
  if (given) return given
  await loadSearchSources(api)
  if (source) searchState.activeSource = source
  const res = await api.search.searchAlbums(albumName.value, source, 1)
  const list = res?.data?.list || res?.list || []
  const hit = list.find((a) => String(a.name || '').trim() === albumName.value) || list[0]
  return String(hit?.id || hit?.albumId || '').trim()
}

async function goArtist(name, index = 0) {
  if (busy.value) return
  if (!useOnline.value) {
    goLibraryArtist(name)
    return
  }
  busy.value = true
  try {
    const source = platformSource.value
    const netId = await resolveOnlineArtistId(name, index)
    goLibraryArtist(name, {
      source,
      ...(netId ? { netId } : {}),
    })
  } catch {
    goLibraryArtist(name)
  } finally {
    busy.value = false
  }
}

async function goAlbum() {
  if (busy.value) return
  if (!useOnline.value) {
    goLibraryAlbum()
    return
  }
  busy.value = true
  try {
    const source = platformSource.value
    const netId = await resolveOnlineAlbumId()
    goLibraryAlbum({
      source,
      ...(netId ? { netId } : {}),
    })
  } catch {
    goLibraryAlbum()
  } finally {
    busy.value = false
  }
}
</script>

<style scoped>
.track-meta-links {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: inherit;
  color: inherit;
  line-height: inherit;
}
.track-meta-links.busy {
  opacity: 0.7;
}
.track-meta-link {
  display: inline;
  margin: 0;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
  text-decoration: none;
  vertical-align: baseline;
}
.track-meta-link:disabled {
  cursor: wait;
}
.track-meta-link:hover:not(:disabled) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.track-meta-sep,
.track-meta-dot {
  opacity: 0.6;
  pointer-events: none;
}
.track-meta-dot { margin: 0 5px; }
</style>
