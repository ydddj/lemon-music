<template>
  <div class="catalog-page">
    <header class="page-head">
      <div class="title-line">
        <h1 class="page-title"><PodcastIcon :size="22" />公共目录</h1>
        <button type="button" class="back-btn" @click="goBack">← 返回</button>
      </div>
      <p class="catalog-hint">
        来自
        <a href="https://getpodcast.xyz/" target="_blank" rel="noopener noreferrer">GetPodcast</a>
        /
        <a href="https://shenglianfm.com/" target="_blank" rel="noopener noreferrer">声链</a>
        ，一键订阅 RSS
        <template v-if="catalogCount > 0"> · 已索引 {{ catalogCount }} 个</template>
        <br />
        本应用不内置任何内容，内容来源互联网，如有侵权，联系删除
      </p>
    </header>

    <p v-if="toast" class="form-toast" :class="toast.type">{{ toast.text }}</p>

    <div class="catalog-toolbar">
      <div class="catalog-chips" role="tablist" aria-label="公共目录来源">
        <button
          type="button"
          class="catalog-chip"
          :class="{ active: catalogSource === '' }"
          @click="setCatalogSource('')"
        >全部</button>
        <button
          type="button"
          class="catalog-chip"
          :class="{ active: catalogSource === 'getpodcast' }"
          @click="setCatalogSource('getpodcast')"
        >GetPodcast</button>
        <button
          type="button"
          class="catalog-chip"
          :class="{ active: catalogSource === 'shenglian' }"
          @click="setCatalogSource('shenglian')"
        >声链</button>
      </div>
      <form class="catalog-search" @submit.prevent="loadCatalog({ reset: true })">
        <ClearableInput
          v-model="catalogQ"
          class="catalog-search-input"
          type="search"
          variant="pill"
          show-search-icon
          placeholder="搜索播客名 / 作者"
          enterkeyhint="search"
        />
        <button type="submit" class="btn-ghost btn-sm" :disabled="catalogLoading">搜索</button>
      </form>
    </div>

    <div v-if="catalogLoading && !catalogItems.length" class="empty-hint card">正在加载公共目录…</div>
    <div v-else-if="!catalogItems.length" class="empty-hint card dashed">
      {{ catalogCount ? '没有匹配的播客，换个关键词试试' : '目录尚未同步完成，稍后刷新或稍等后台入库' }}
    </div>
    <div v-else class="catalog-grid">
      <article v-for="item in catalogItems" :key="item.id" class="catalog-card card">
        <img
          v-if="item.imageUrl"
          class="catalog-cover"
          :src="coverSrc(item.imageUrl)"
          alt=""
          loading="lazy"
        />
        <div v-else class="catalog-cover catalog-cover-empty"><PodcastIcon :size="22" /></div>
        <div class="catalog-body">
          <h3 class="catalog-title" :title="item.title">{{ item.title }}</h3>
          <p class="catalog-meta">
            {{ item.author || '未知作者' }}
            <span class="catalog-source-tag">{{ catalogSourceLabel(item.source) }}</span>
          </p>
          <p v-if="item.description" class="catalog-desc">{{ item.description }}</p>
        </div>
        <button
          type="button"
          class="btn-primary btn-sm catalog-sub-btn"
          :disabled="item.subscribed || catalogSubId === item.id"
          @click="subscribeCatalogItem(item)"
        >
          {{ item.subscribed ? '已订阅' : (catalogSubId === item.id ? '订阅中…' : '订阅') }}
        </button>
      </article>
    </div>
    <div v-if="catalogItems.length" class="catalog-more">
      <button
        type="button"
        class="btn-ghost btn-sm"
        :disabled="catalogLoading || !catalogHasMore"
        @click="loadCatalog({ more: true })"
      >
        {{ catalogLoading ? '加载中…' : (catalogHasMore ? '加载更多' : '没有更多了') }}
      </button>
    </div>
  </div>
</template>

<script setup>
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { api } from '../api.js'
import ClearableInput from '../components/ClearableInput.vue'
import PodcastIcon from '../components/PodcastIcon.vue'
import { toPlayableCoverUrl } from '../utils/coverDisplay.js'

const router = useRouter()
const catalogItems = ref([])
const catalogQ = ref('')
const catalogSource = ref('')
const catalogLoading = ref(false)
const catalogCount = ref(0)
const catalogOffset = ref(0)
const catalogHasMore = ref(false)
const catalogSubId = ref('')
const toast = ref(null)
const CATALOG_PAGE = 24
let toastTimer = 0

function goBack() {
  if (window.history.length > 1) router.back()
  else router.push('/podcasts')
}

function coverSrc(url) {
  return toPlayableCoverUrl(url)
}

function showToast(text, type = 'info') {
  toast.value = { text, type }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = null }, 2800)
}

function catalogSourceLabel(source) {
  if (source === 'getpodcast') return 'GetPodcast'
  if (source === 'shenglian') return '声链'
  return source || '公共'
}

function setCatalogSource(source) {
  catalogSource.value = source
  loadCatalog({ reset: true })
}

function markCatalogSubscribed({ id = '', rssUrl = '' } = {}) {
  const u = String(rssUrl || '').trim()
  const pid = String(id || '').trim()
  if (!u && !pid) return
  catalogItems.value = catalogItems.value.map((item) => (
    (pid && item.id === pid) || (u && item.rssUrl === u)
      ? { ...item, subscribed: true }
      : item
  ))
}

async function loadCatalog({ reset = false, more = false } = {}) {
  if (catalogLoading.value) return
  if (more && !catalogHasMore.value) return
  catalogLoading.value = true
  try {
    const offset = reset ? 0 : (more ? catalogOffset.value : 0)
    const res = await api.podcasts.catalog({
      q: catalogQ.value.trim(),
      source: catalogSource.value,
      limit: CATALOG_PAGE,
      offset,
    })
    const list = Array.isArray(res?.data) ? res.data : []
    catalogItems.value = more ? [...catalogItems.value, ...list] : list
    catalogOffset.value = offset + list.length
    catalogHasMore.value = list.length >= CATALOG_PAGE
    const count = Number(res?.meta?.count)
    if (Number.isFinite(count) && count >= 0) catalogCount.value = count
  } catch (e) {
    if (!catalogItems.value.length) {
      showToast(e?.message || '公共目录加载失败', 'error')
    }
  } finally {
    catalogLoading.value = false
  }
}

async function subscribeCatalogItem(item) {
  const feedUrl = String(item?.rssUrl || '').trim()
  if (!feedUrl || item.subscribed) return
  catalogSubId.value = item.id
  try {
    await api.podcasts.subscribe(feedUrl)
    markCatalogSubscribed({ id: item.id, rssUrl: feedUrl })
    showToast(`已订阅「${item.title || '播客'}」`, 'success')
  } catch (e) {
    showToast(e?.message || '订阅失败', 'error')
  } finally {
    catalogSubId.value = ''
  }
}

onMounted(() => {
  loadCatalog({ reset: true })
})
</script>

<style scoped>
.catalog-page { padding: 4px 0 24px; }
.page-head { margin-bottom: 14px; }
.title-line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.back-btn {
  height: 34px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--border-light);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 13px;
  cursor: pointer;
}
.back-btn:active { opacity: 0.7; }
.catalog-hint {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--text-muted);
  line-height: 1.45;
}
.catalog-hint a {
  color: var(--accent, #3b82f6);
  text-decoration: none;
}
.catalog-hint a:hover { text-decoration: underline; }
.form-toast { font-size: 13px; margin: 0 0 12px; color: var(--text-muted); }
.form-toast.success { color: var(--accent); }
.form-toast.error { color: #ef4444; }
.catalog-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  margin-bottom: 12px;
}
.catalog-chips {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 3px;
  border-radius: 999px;
  border: 1px solid var(--border-light, rgba(255, 255, 255, 0.1));
  background: var(--bg-elevated);
}
.catalog-chip {
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-muted);
  padding: 6px 14px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.catalog-chip:hover { color: var(--text); }
.catalog-chip.active {
  background: var(--accent, #3b82f6);
  color: #fff;
}
.catalog-search {
  display: flex;
  flex: 1;
  min-width: min(100%, 220px);
  gap: 8px;
  align-items: center;
}
.catalog-search-input { flex: 1; min-width: 0; }
.empty-hint {
  padding: 14px 16px;
  font-size: 13px;
  color: var(--text-muted);
  text-align: center;
}
.empty-hint.dashed { border-style: dashed; }
.catalog-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 10px;
}
.catalog-card {
  display: grid;
  grid-template-columns: 64px 1fr auto;
  gap: 10px;
  align-items: start;
  padding: 10px;
}
.catalog-cover {
  width: 64px;
  height: 64px;
  border-radius: 10px;
  object-fit: cover;
  background: var(--bg);
  display: block;
}
.catalog-cover-empty {
  display: grid;
  place-items: center;
  color: var(--text-muted);
}
.catalog-body { min-width: 0; }
.catalog-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.catalog-meta {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--text-muted);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.catalog-source-tag {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border-light, rgba(255, 255, 255, 0.12));
  color: var(--text-secondary);
  flex-shrink: 0;
}
.catalog-desc {
  margin: 5px 0 0;
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.catalog-sub-btn {
  align-self: center;
  white-space: nowrap;
  min-width: 64px;
}
.catalog-more {
  display: flex;
  justify-content: center;
  margin-top: 12px;
}

@media (max-width: 768px) {
  .catalog-page {
    padding: 0 0 calc(12px + env(safe-area-inset-bottom, 0px));
  }
  .page-title { font-size: 18px; gap: 6px; }
  .back-btn {
    height: 32px;
    padding: 0 10px;
    font-size: 13px;
  }
  .catalog-toolbar { gap: 8px; }
  .catalog-search { min-width: 100%; }
  .catalog-grid { grid-template-columns: 1fr; }
  .catalog-card {
    grid-template-columns: 56px 1fr auto;
    gap: 8px;
    padding: 8px;
  }
  .catalog-cover {
    width: 56px;
    height: 56px;
    border-radius: 9px;
  }
}
</style>
