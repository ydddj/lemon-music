<template>
  <div class="library-artists-page">
    <div class="page-header-row">
      <button class="btn-ghost btn-sm" @click="$router.back()">← 返回</button>
      <div class="page-title">歌手</div>
      <div class="sort-tabs" role="tablist" aria-label="歌手排序方式">
        <button
          type="button"
          class="sort-tab"
          :class="{ active: sort === 'count' }"
          @click="selectSort('count')"
        >
          按曲数
        </button>
        <button
          type="button"
          class="sort-tab"
          :class="{ active: sort === 'name' }"
          @click="selectSort('name')"
        >
          按拼音 A–Z
        </button>
      </div>
    </div>

    <nav
      v-if="totalAll > 0 || activeInitial"
      class="initial-index-bar"
      aria-label="歌手拼音首字母快速索引"
    >
      <button
        type="button"
        class="initial-btn initial-btn-all"
        :class="{ active: !activeInitial }"
        :title="`全部（${totalAll} 位）`"
        @click="selectInitial('')"
      >
        全部
      </button>
      <button
        v-for="letter in INITIAL_LETTERS"
        :key="letter"
        type="button"
        class="initial-btn"
        :class="{
          active: activeInitial === letter,
          empty: !(initialCounts[letter] > 0) && activeInitial !== letter,
        }"
        :disabled="!(initialCounts[letter] > 0) && activeInitial !== letter"
        :title="`${letter}（${initialCounts[letter] || 0} 位）`"
        @click="selectInitial(letter)"
      >
        {{ letter }}
      </button>
    </nav>

    <div v-if="loading && !artists.length" class="loading card">正在加载音乐库…</div>
    <div v-else-if="!artists.length && activeInitial" class="empty card">
      <p>首字母「{{ activeInitial }}」下暂无歌手</p>
      <p class="empty-hint">可切换其他字母或查看全部歌手</p>
      <button type="button" class="btn-ghost btn-sm" @click="selectInitial('')">查看全部歌手</button>
    </div>
    <div v-else-if="!artists.length" class="empty card">
      <p>暂无歌手</p>
      <p class="empty-hint">歌曲需包含歌手（Artist）标签信息</p>
      <router-link to="/library" class="btn-ghost btn-sm">返回音乐库</router-link>
    </div>
    <section v-else class="artists-panel">
      <p class="artists-summary">
        <template v-if="activeInitial">
          首字母「{{ activeInitial }}」共 {{ total }} 位歌手（全部 {{ totalAll }} 位）
        </template>
        <template v-else>
          共 {{ total }} 位歌手
        </template>
      </p>
      <div class="artist-grid">
        <button
          v-for="artist in artists"
          :key="artist.id"
          type="button"
          class="artist-card"
          @click="openArtist(artist)"
        >
          <div class="artist-card-cover">
            <CoverArt v-if="artist.cover" :src="artist.cover" />
            <div v-else class="artist-avatar-fallback">{{ artistInitial(artist.name) }}</div>
          </div>
          <div class="artist-card-name">{{ artist.name }}</div>
          <div class="artist-card-meta">{{ artist.trackCount }} 首 · {{ artist.albumCount }} 张专辑</div>
        </button>
      </div>
      <ListPager
        v-model:page="page"
        v-model:page-size="pageSize"
        :total="total"
        @change-page-size="onChangePageSize"
      />
    </section>
  </div>
</template>

<script setup>
import { onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { INITIAL_LETTERS, getPinyinInitial } from '@shared/pinyinInitial.js'
import { api } from '../api.js'
import CoverArt from '../components/CoverArt.vue'
import ListPager from '../components/ListPager.vue'
import { useListPageSize } from '../composables/useListPageSize.js'
import { fetchLibraryArtists, scanLibrary, libraryScanned } from '../stores/library.js'

const router = useRouter()
const artists = ref([])
const total = ref(0)
const totalAll = ref(0)
const initialCounts = ref({})
const activeInitial = ref('')
const sort = ref('count')
const page = ref(1)
const { pageSize } = useListPageSize()
const loading = ref(false)
let loadSeq = 0

async function loadPage() {
  const seq = ++loadSeq
  loading.value = true
  try {
    const params = {
      page: page.value,
      limit: pageSize.value,
      sort: sort.value,
    }
    if (activeInitial.value) params.initial = activeInitial.value
    const res = await fetchLibraryArtists(api, params)
    if (seq !== loadSeq) return
    artists.value = res.items
    total.value = res.total
    totalAll.value = res.totalAll
    initialCounts.value = res.initialCounts || {}
  } catch {
    if (seq !== loadSeq) return
    artists.value = []
    total.value = 0
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function selectInitial(letter) {
  const next = letter || ''
  if (activeInitial.value === next) return
  activeInitial.value = next
  if (page.value !== 1) {
    page.value = 1
  } else {
    loadPage()
  }
}

function selectSort(nextSort) {
  const normalized = nextSort === 'name' ? 'name' : 'count'
  if (sort.value === normalized) return
  sort.value = normalized
  if (page.value !== 1) {
    page.value = 1
  } else {
    loadPage()
  }
}

function onChangePageSize() {
  if (page.value !== 1) {
    page.value = 1
  } else {
    loadPage()
  }
}

watch(page, () => { loadPage() })

onMounted(async () => {
  if (!libraryScanned.value) {
    try { await scanLibrary(api, { resync: true }) } catch {}
  }
  await loadPage()
})

function openArtist(artist) {
  if (!artist?.id) return
  router.push({ path: '/library/artist', query: { id: artist.id } })
}

function artistInitial(name) {
  return getPinyinInitial(name)
}
</script>

<style scoped>
.library-artists-page { width: 100%; max-width: 100%; min-width: 0; }
.page-header-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
  flex-wrap: wrap;
}
.page-title { font-size: 22px; font-weight: 600; flex: 1; min-width: 80px; }
.sort-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  border: 1px solid var(--border-light);
  background: var(--bg-card, var(--bg-elevated));
}
.sort-tab {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 7px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.sort-tab:hover {
  color: var(--text);
}
.sort-tab.active {
  background: var(--accent);
  color: #fff;
}

.initial-index-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  padding: 10px 12px;
  margin-bottom: 16px;
  border-radius: 12px;
  border: 1px solid var(--border-light);
  background: var(--bg-card, var(--bg-elevated));
}
.initial-btn {
  min-width: 30px;
  height: 28px;
  padding: 0 7px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
}
.initial-btn-all {
  padding: 0 11px;
  font-weight: 500;
}
.initial-btn:hover:not(:disabled) {
  background: var(--accent-muted);
  color: var(--accent);
}
.initial-btn.active {
  background: var(--accent);
  color: #fff;
  border-color: var(--accent);
}
.initial-btn.empty,
.initial-btn:disabled {
  color: var(--text-muted);
  opacity: 0.35;
  cursor: not-allowed;
}

.loading, .empty {
  padding: 40px 20px;
  text-align: center;
  color: var(--text-muted);
}
.empty-hint { margin: 8px 0 14px; font-size: 13px; }
.artists-summary {
  margin: 0 0 14px;
  font-size: 13px;
  color: var(--text-muted);
}
.artist-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 14px;
}
.artist-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  padding: 16px 12px 14px;
  border-radius: 14px;
  border: 1px solid var(--border-light);
  background: var(--bg-card, var(--bg-elevated));
  cursor: pointer;
  transition: transform 0.15s ease, box-shadow 0.15s ease, border-color 0.15s ease;
}
.artist-card:hover {
  transform: translateY(-2px);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.14);
  border-color: var(--accent);
}
.artist-card-cover {
  width: 86px;
  height: 86px;
  border-radius: 50%;
  overflow: hidden;
  flex-shrink: 0;
  margin-bottom: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-light);
}
.artist-card-cover img {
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
  font-size: 30px;
  font-weight: 700;
  color: var(--accent);
  background: var(--accent-muted);
}
.artist-card-name {
  max-width: 100%;
  font-size: 15px;
  font-weight: 650;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.artist-card-meta {
  margin-top: 4px;
  font-size: 12px;
  color: var(--text-muted);
}
.pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  margin-top: 18px;
  font-size: 13px;
  color: var(--text-muted);
}

@media (max-width: 768px) {
  .page-title { font-size: 18px; }
  .sort-tab { font-size: 12px; padding: 4px 9px; }
  .initial-index-bar {
    gap: 4px;
    padding: 8px 9px;
    margin-bottom: 12px;
  }
  .initial-btn {
    min-width: 26px;
    height: 26px;
    padding: 0 5px;
    font-size: 12px;
  }
  .initial-btn-all {
    padding: 0 9px;
  }
  .artist-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .artist-card { padding: 12px 8px 10px; }
  .artist-card-cover { width: 64px; height: 64px; }
  .artist-card-name { font-size: 13.5px; }
  .artist-card-meta { font-size: 11px; }
}
</style>
