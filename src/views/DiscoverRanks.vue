<template>
  <div class="discover-more-page">
    <div class="more-toolbar">
      <button type="button" class="btn-ghost btn-sm" @click="onBack">← {{ detailId ? '返回榜单' : '返回发现' }}</button>
      <h1 class="more-title">{{ detailId ? detailTitle : (detailInfo?.name || '排行榜') }}</h1>
    </div>

    <div v-if="!detailId" class="more-filters card">
      <div class="source-tabs">
        <button
          v-for="(info, key) in sources"
          :key="key"
          type="button"
          class="tab"
          :class="{ active: source === key }"
          @click="onSourceChange(key)"
        >{{ platformLabel(key, info) }}</button>
      </div>
    </div>

    <div
      v-if="showLoadBar"
      class="rank-load-bar card"
      role="progressbar"
      :aria-valuenow="loadProgress"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-label="loadLabel"
    >
      <div class="rank-load-meta">
        <span class="rank-load-text">{{ loadLabel }}</span>
        <span class="rank-load-percent">{{ loadProgress }}%</span>
      </div>
      <div class="rank-load-track" :class="{ indeterminate: loadIndeterminate }">
        <div class="rank-load-fill" :style="{ width: `${loadProgress}%` }" />
      </div>
    </div>

    <template v-if="!detailId">
      <div v-if="loading && !list.length" class="state">正在加载排行榜...</div>
      <div v-else-if="unsupported" class="state">当前平台暂不支持</div>
      <div v-else-if="error && !list.length" class="state error">{{ error }}</div>
      <div v-else-if="!list.length" class="state">暂无排行榜</div>
      <div v-else class="rank-grid">
        <button
          v-for="(item, idx) in list"
          :key="`${item.source}-${item.id}`"
          type="button"
          class="rank-card"
          :style="cardStyle(item, idx)"
          @click="openDetail(item)"
        >
          <div class="rank-name">{{ cleanText(item.name) }}</div>
          <ol class="rank-songs">
            <li v-for="(song, i) in previewSongs(item)" :key="i">
              {{ i + 1 }}. {{ song.name }}<template v-if="song.singer"> - {{ song.singer }}</template>
            </li>
            <li v-if="!previewSongs(item).length">点击查看榜单</li>
          </ol>
        </button>
      </div>
    </template>

    <template v-else>
      <div v-if="detailLoading && !detailTracks.length" class="state">正在加载榜单歌曲...</div>
      <div v-else-if="detailError && !detailTracks.length" class="state error">{{ detailError }}</div>
      <div v-else-if="!detailTracks.length" class="state">暂无歌曲，请稍后重试或换其他榜单</div>
      <div v-else class="results card">
        <div class="results-toolbar">
          <span class="results-count">
            共 {{ detailTracks.length }} 首
            <template v-if="showPagination"> · 第 {{ trackPage }}/{{ trackTotalPages }} 页</template>
            <template v-if="detailLoadingMore"> · 加载剩余歌曲...</template>
            <template v-if="selectedCount"> · 已选 {{ selectedCount }}</template>
          </span>
          <label class="mobile-select-all">
            <input
              type="checkbox"
              :checked="allLoadedSelected"
              :indeterminate.prop="someSelected && !allLoadedSelected"
              @change="toggleSelectAllLoaded"
            />
            全选榜单
          </label>
          <div class="results-actions">
            <div class="dl-wrap batch-dl-wrap">
              <button
                class="btn-ghost btn-sm"
                :disabled="!selectedCount || batchDownloading"
                @click.stop="toggleBatchQualityMenu($event)"
              >
                {{ batchDownloading ? '创建中...' : `批量下载${selectedCount ? ` (${selectedCount})` : ''}` }}
              </button>
              <Teleport to="body">
                <div
                  v-if="showBatchQualityMenu"
                  class="quality-menu discover-batch-quality-menu"
                  :style="batchMenuStyle"
                  @click.stop
                >
                  <div class="quality-menu-title">批量音质：仅下载已勾选的歌曲</div>
                  <template v-if="batchQualities.length">
                    <button
                      v-for="q in batchQualities"
                      :key="q"
                      class="quality-option"
                      @click="downloadSelected(q)"
                    >{{ getQualityLabel(q) }}</button>
                  </template>
                  <div v-else class="quality-empty">所选歌曲暂无可用音质信息</div>
                </div>
              </Teleport>
            </div>
            <div class="dl-wrap batch-dl-wrap">
              <button
                class="btn-primary btn-sm"
                :disabled="!detailTracks.length || pacedBusy || detailLoadingMore"
                title="整榜循序下载，无需勾选；可设每批数量与间隔"
                @click.stop="togglePacedQualityMenu($event)"
              >
                {{ pacedBusy ? '创建中…' : `下载歌单 (${detailTracks.length})` }}
              </button>
              <Teleport to="body">
                <div
                  v-if="showPacedQualityMenu"
                  class="quality-menu discover-batch-quality-menu"
                  :style="pacedMenuStyle"
                  @click.stop
                >
                  <div class="quality-menu-title">整榜循序下载：选择目标音质</div>
                  <template v-if="pacedQualities.length">
                    <button
                      v-for="q in pacedQualities"
                      :key="q"
                      class="quality-option"
                      @click="openPacedDialog(q)"
                    >{{ getQualityLabel(q) }}</button>
                  </template>
                  <div v-else class="quality-empty">暂无可用音质信息</div>
                </div>
              </Teleport>
            </div>
            <button
              class="btn-ghost btn-sm"
              :disabled="!selectedCount"
              @click="addSelectedToPlaylist"
            >
              加入歌单{{ selectedCount ? ` (${selectedCount})` : '' }}
            </button>
            <button
              class="btn-ghost btn-sm"
              :disabled="!detailTracks.length || detailLoading || detailLoadingMore || importingPlaylist"
              @click="importCurrentRankToLibrary"
            >
              {{ importingPlaylist ? '导入中...' : '导入到音乐库' }}
            </button>
            <button class="btn-ghost btn-sm" @click="addAllToQueue">全部加入列表</button>
            <button
              v-if="hasDlnaCastActivity"
              class="btn-ghost btn-sm"
              :disabled="!castBatchCount"
              @click="addBatchToCast"
            >
              {{ selectedCount ? `加入投屏 (${selectedCount})` : '全部加入投屏' }}
            </button>
            <button class="btn-primary btn-sm" @click="playAll">播放全部</button>
          </div>
        </div>

        <div v-if="pacedJob && (pacedJob.status === 'active' || pacedJob.status === 'paused')" class="paced-job-wrap">
          <PlaylistPacedJobPanel
            :job="pacedJob"
            @updated="onPacedJobUpdated"
            @cancelled="onPacedJobCancelled"
            @toast="({ text, type }) => showToast(text, type)"
          />
        </div>

        <div class="result-header song-list-header">
          <label class="header-select-all">
            <input
              type="checkbox"
              :checked="pageAllSelected"
              :indeterminate.prop="pageSomeSelected && !pageAllSelected"
              @change="toggleSelectPage"
            />
            全选本页
          </label>
          <button
            type="button"
            class="btn-ghost btn-sm header-select-all-loaded"
            :disabled="!detailTracks.length"
            @click="toggleSelectAllLoaded"
          >
            {{ allLoadedSelected ? '取消全选榜单' : `全选歌单 (${detailTracks.length})` }}
          </button>
        </div>

        <div
          ref="trackListContainerRef"
          class="result-list-body song-list-body"
          @scroll="onTrackListScroll"
        >
          <div class="playlist-song-grid">
            <DiscoverSongItem
              v-for="{ item, i } in displayRows"
              :key="trackSelectKey(item, i)"
              :item="item"
              :index="i + 1"
              :selectable="true"
              :selected="isSelected(item, i)"
              :playing="isPlayingItem(item)"
              :paused="isPaused"
              :loading="loadingPlay === item.id"
              :show-album="true"
              :eager-cover="i < 60"
              :fallback-source="source"
              @toggle-select="toggleSelect(item, i)"
              @play="playOne(item)"
            >
              <template #actions>
                <DiscoverSongActions
                  :item="item"
                  :source="item.source || source"
                  @toast="onToast"
                />
              </template>
            </DiscoverSongItem>
          </div>
        </div>

        <ListPager
          v-if="showPagination"
          v-model:page="trackPage"
          v-model:page-size="trackPageSize"
          :total="detailTracks.length"
          :total-pages="trackTotalPages"
        />
      </div>
    </template>

    <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>

    <ConfirmModal
      :open="Boolean(importConfirm)"
      title="导入到音乐库歌单"
      :message="importConfirm?.message || ''"
      :hint="importConfirm?.hint || ''"
      :cover="importConfirm?.cover || ''"
      confirm-text="导入"
      :busy="importingPlaylist"
      busy-text="导入中…"
      @cancel="closeImportConfirm"
      @confirm="confirmImportPlaylist"
    />

    <BatchQualityDialog
      :plan="batchDialog"
      :preferred-label="batchPreferredLabel"
      :playlist-name="detailTitle"
      :busy="batchDownloading"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      @cancel="closeBatchDialog"
      @confirm="handleBatchConfirm"
    />

    <PlaylistPacedDownloadDialog
      :open="Boolean(pacedDialog)"
      :total-count="detailTracks.length"
      :preferred="pacedDialog?.preferred || '320k'"
      :preferred-label="pacedPreferredLabel"
      :playlist-name="detailTitle"
      :default-batch-size="pacedDefaults.batchSize"
      :default-interval-hours="pacedDefaults.intervalHours"
      :busy="pacedBusy"
      @cancel="pacedDialog = null"
      @confirm="handlePacedConfirm"
    />

    <PickPlaylistModal
      v-if="pickPlaylistTracks?.length"
      :tracks="pickPlaylistTracks"
      :source="source"
      @close="pickPlaylistTracks = null"
      @added="onBatchPlaylistAdded"
    />
  </div>
</template>

<script setup>
defineOptions({ name: 'DiscoverRanks' })
import { ref, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import BatchQualityDialog from '../components/BatchQualityDialog.vue'
import PlaylistPacedDownloadDialog from '../components/PlaylistPacedDownloadDialog.vue'
import ConfirmModal from '../components/ConfirmModal.vue'
import ListPager from '../components/ListPager.vue'
import DiscoverSongItem from '../components/discover/DiscoverSongItem.vue'
import DiscoverSongActions from '../components/discover/DiscoverSongActions.vue'
import PickPlaylistModal from '../components/PickPlaylistModal.vue'
import PlaylistPacedJobPanel from '../components/PlaylistPacedJobPanel.vue'
import { useBatchDownload, formatBatchDownloadToast } from '../composables/useBatchDownload.js'
import { usePacedJobUi, formatPacedStartToast } from '../composables/usePacedJobUi.js'
import { useTrackListView } from '../composables/useTrackListView.js'
import { useProgressiveTrackCovers } from '../composables/useProgressiveTrackCovers.js'
import { api } from '../api.js'
import { discoverState, loadDiscoverSources } from '../stores/discover.js'
import {
  playItem, addToQueue, isPlayingItem, isPaused, loadingPlay, isInQueue,
  hasDlnaCastActivity, requestAddManyToCastQueue,
} from '../stores/player.js'
import { playlistPickTarget, addTracksToPickingPlaylist, importPlaylistFromLoaded } from '../stores/library.js'
import { assertActiveSourceForDownload } from '../stores/downloadGuard.js'
import { buildBatchDownloadTasks, trackSelectKey } from '../utils/musicPayload.js'
import { getQualityLabel } from '../utils/quality.js'
import { platformLabel } from '../utils/platforms.js'
import { cleanText, cleanTrackItem } from '../utils/text.js'
import { useQualityMenuPosition } from '../utils/qualityMenu.js'

const route = useRoute()
const router = useRouter()
const sources = ref({})
const source = ref(String(route.query.source || discoverState.activeSource || 'tx'))
const list = ref([])
const loading = ref(false)
const error = ref('')
const unsupported = ref(false)
const toast = ref(null)
let toastTimer = 0

const detailId = computed(() => String(route.query.id || ''))
const detailInfo = ref(null)
const detailTracks = ref([])
const detailLoading = ref(false)
const detailLoadingMore = ref(false)
const detailError = ref('')

const detailTitle = computed(() => (
  detailInfo.value?.name
  || String(route.query.name || '').trim()
  || '排行榜'
))

const MAX_PLAYLIST_QUEUE = 100
const selectedKeys = ref(new Set())
const pickPlaylistTracks = ref(null)
const showBatchQualityMenu = ref(false)
const showPacedQualityMenu = ref(false)
const pacedDialog = ref(null)
const pacedBusy = ref(false)
const importingPlaylist = ref(false)
const importConfirm = ref(null)
const { menuStyle: batchMenuStyle, positionMenu: positionBatchMenu, clearMenuPosition: clearBatchMenuPosition } = useQualityMenuPosition()
const { menuStyle: pacedMenuStyle, positionMenu: positionPacedMenu, clearMenuPosition: clearPacedMenuPosition } = useQualityMenuPosition()

const rankJobId = computed(() => {
  const src = source.value || ''
  const id = detailId.value || detailInfo.value?.name || ''
  return `rank:${src}:${id}`
})

const {
  pacedJob,
  setPacedJob,
  refreshPacedJob,
  onPacedJobUpdated,
  onPacedJobCancelled,
} = usePacedJobUi({ getPlaylistId: () => rankJobId.value })

const {
  batchDialog,
  batchDownloading,
  pacedDefaults,
  loadPacedDefaults,
  startBatchDownload,
  confirmBatchDialog,
  closeBatchDialog,
  getBatchQualities,
} = useBatchDownload({
  getSource: () => source.value,
  getPlaylistName: () => detailTitle.value,
  getPlaylistId: () => rankJobId.value,
  onCompleted: (count, summary) => {
    if (summary?.job) setPacedJob(summary.job)
    showToast(formatBatchDownloadToast(count, summary), 'success')
    clearSelection()
  },
  onError: (e) => showToast(e.message, 'error'),
})

const {
  page: trackPage,
  totalPages: trackTotalPages,
  pageSize: trackPageSize,
  displayRows,
  containerRef: trackListContainerRef,
  onScroll: onTrackListScroll,
  resetView: resetTrackPage,
  showPagination,
  measureViewport,
} = useTrackListView(() => detailTracks.value, {
  enableVirtual: false,
  paginateWhen: () => Boolean(detailId.value),
})

const selectedCount = computed(() => selectedKeys.value.size)
const someSelected = computed(() => selectedCount.value > 0)
const allLoadedSelected = computed(() =>
  detailTracks.value.length > 0
  && detailTracks.value.every((item, i) => selectedKeys.value.has(trackSelectKey(item, i))),
)
const selectedItems = computed(() =>
  detailTracks.value.filter((item, i) => selectedKeys.value.has(trackSelectKey(item, i))),
)
const batchQualities = computed(() => getBatchQualities(selectedItems.value))
const batchPreferredLabel = computed(() => {
  const q = batchDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const pacedQualities = computed(() => getBatchQualities(detailTracks.value))
const pacedPreferredLabel = computed(() => {
  const q = pacedDialog.value?.preferred
  return q ? getQualityLabel(q) : ''
})
const pageTrackKeys = computed(() =>
  displayRows.value.map(({ item, i }) => trackSelectKey(item, i)),
)
const pageAllSelected = computed(() =>
  pageTrackKeys.value.length > 0
  && pageTrackKeys.value.every((k) => selectedKeys.value.has(k)),
)
const pageSomeSelected = computed(() =>
  pageTrackKeys.value.some((k) => selectedKeys.value.has(k)),
)
const castBatchCount = computed(() => (
  selectedCount.value || Math.min(detailTracks.value.length, MAX_PLAYLIST_QUEUE)
))

useProgressiveTrackCovers(() => displayRows.value, {
  getSource: () => source.value,
  enabled: () => Boolean(detailId.value),
})

const loadProgress = ref(0)
const loadVisible = ref(false)
const loadPhase = ref('idle')
let progressTimer = null
let hideTimer = null

const showLoadBar = computed(() => loadVisible.value && (loading.value || detailLoading.value || detailLoadingMore.value || loadPhase.value === 'done'))
const loadIndeterminate = computed(() => loadProgress.value < 8 && (loading.value || detailLoading.value))
const loadLabel = computed(() => {
  if (loadPhase.value === 'detail' || detailLoading.value || detailLoadingMore.value) {
    const n = detailTracks.value.length
    if (detailLoadingMore.value && n) return `已加载 ${n} 首，继续加载…`
    return n ? `已加载 ${n} 首` : '正在加载榜单详情…'
  }
  if (loadPhase.value === 'lists' || loading.value) {
    return list.value.length ? `已加载 ${list.value.length} 个榜单` : '正在加载排行榜…'
  }
  return detailTracks.value.length
    ? `加载完成，共 ${detailTracks.value.length} 首`
    : '加载完成'
})

const PALETTE = [
  'linear-gradient(160deg, #e8a0b0, #c45c7a)',
  'linear-gradient(160deg, #c45c7a, #8b3a55)',
  'linear-gradient(160deg, #8fa3b5, #5a6f82)',
  'linear-gradient(160deg, #7ec8b5, #3d8f7c)',
  'linear-gradient(160deg, #5a8f8a, #2f5e5a)',
]

function cardStyle(item, idx) {
  return { background: item.color || PALETTE[idx % PALETTE.length] }
}

function previewSongs(item) {
  return (item?.songs || [])
    .map((s) => {
      if (!s || typeof s !== 'object') return null
      let name = cleanText(s.name || s.title || '')
      let singer = cleanText(s.singer || s.author || s.artist || '')
      const combined = cleanText(s.songname || s.filename || '')
      if ((!name || !singer) && combined) {
        const parts = combined.split(/\s*-\s*/)
        if (parts.length > 1) {
          if (!singer) singer = parts[0]
          if (!name) name = parts.slice(1).join(' - ')
        } else if (!name) {
          name = combined
        }
      }
      if (!name && !singer) return null
      return { name: name || '未知歌曲', singer }
    })
    .filter(Boolean)
    .slice(0, 3)
}

function showToast(text, type = 'info') {
  toast.value = { text, type }
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => { toast.value = null }, 3000)
}

function onToast({ text, type }) {
  showToast(text, type || 'info')
}

function clearProgressTimers() {
  if (progressTimer) {
    clearInterval(progressTimer)
    progressTimer = null
  }
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

function startProgress(phase) {
  clearProgressTimers()
  loadPhase.value = phase
  loadVisible.value = true
  loadProgress.value = 6
  progressTimer = setInterval(() => {
    if (loadProgress.value >= 92) return
    const step = loadProgress.value < 40 ? 7 : loadProgress.value < 70 ? 4 : 2
    loadProgress.value = Math.min(92, loadProgress.value + step)
  }, 180)
}

function finishProgress() {
  clearProgressTimers()
  loadProgress.value = 100
  loadPhase.value = 'done'
  hideTimer = setTimeout(() => {
    loadVisible.value = false
    loadPhase.value = 'idle'
    loadProgress.value = 0
    hideTimer = null
  }, 420)
}

function onBack() {
  if (detailId.value) {
    router.replace({ path: '/discover/ranks', query: { source: source.value } })
    return
  }
  router.push('/discover')
}

function openDetail(item) {
  router.push({
    path: '/discover/ranks',
    query: {
      source: item.source || source.value,
      id: String(item.id),
      name: item.name ? String(item.name) : undefined,
    },
  })
}

async function onSourceChange(key) {
  if (source.value === key) return
  source.value = key
  list.value = []
  await loadLists()
}

function clearSelection() {
  selectedKeys.value = new Set()
}

function closeMenus() {
  showBatchQualityMenu.value = false
  showPacedQualityMenu.value = false
  clearBatchMenuPosition()
  clearPacedMenuPosition()
}

function isSelected(item, i) {
  return selectedKeys.value.has(trackSelectKey(item, i))
}

function toggleSelect(item, i) {
  const key = trackSelectKey(item, i)
  const next = new Set(selectedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedKeys.value = next
}

function toggleSelectPage() {
  const keys = pageTrackKeys.value
  if (!keys.length) return
  const next = new Set(selectedKeys.value)
  if (pageAllSelected.value) {
    for (const k of keys) next.delete(k)
  } else {
    for (const k of keys) next.add(k)
  }
  selectedKeys.value = next
}

function toggleSelectAllLoaded() {
  if (allLoadedSelected.value) {
    selectedKeys.value = new Set()
    return
  }
  selectedKeys.value = new Set(detailTracks.value.map((item, i) => trackSelectKey(item, i)))
}

function getSelectedEntries() {
  return detailTracks.value
    .map((item, index) => ({ item, key: trackSelectKey(item, index) }))
    .filter(({ key }) => selectedKeys.value.has(key))
}

function toggleBatchQualityMenu(event) {
  if (!selectedCount.value) return
  showPacedQualityMenu.value = false
  clearPacedMenuPosition()
  showBatchQualityMenu.value = !showBatchQualityMenu.value
  if (showBatchQualityMenu.value) {
    positionBatchMenu(event?.currentTarget, { align: 'left', zIndex: 120 })
  } else {
    clearBatchMenuPosition()
  }
}

function togglePacedQualityMenu(event) {
  if (!detailTracks.value.length) return
  showBatchQualityMenu.value = false
  clearBatchMenuPosition()
  showPacedQualityMenu.value = !showPacedQualityMenu.value
  if (showPacedQualityMenu.value) {
    positionPacedMenu(event?.currentTarget, { align: 'left', zIndex: 120 })
  } else {
    clearPacedMenuPosition()
  }
}

function openPacedDialog(quality) {
  closeMenus()
  pacedDialog.value = { preferred: quality }
}

async function downloadSelected(quality) {
  const entries = getSelectedEntries()
  if (!entries.length) return
  closeMenus()
  await startBatchDownload(entries, quality)
}

async function handleBatchConfirm(payload) {
  await confirmBatchDialog(payload)
}

async function handlePacedConfirm(payload) {
  const preferred = pacedDialog.value?.preferred || '320k'
  const entries = detailTracks.value.map((item, i) => ({
    item,
    key: trackSelectKey(item, i),
  }))
  if (!entries.length) return
  if (!(await assertActiveSourceForDownload())) return

  pacedBusy.value = true
  try {
    const { tasks, skippedCount } = buildBatchDownloadTasks(entries, source.value, {
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
    })
    if (!tasks.length) {
      showToast(skippedCount ? '所选歌曲均无要求音质，未创建任务' : '没有可下载的歌曲', 'error')
      return
    }
    const res = await api.download.createPlaylistJob({
      playlistId: rankJobId.value,
      playlistName: detailTitle.value || '排行榜',
      batchSize: payload.batchSize,
      intervalHours: payload.intervalHours,
      saveListFolder: payload.saveListFolder,
      preferredQuality: preferred,
      strategy: payload.strategy,
      floorQuality: payload.floorQuality,
      tasks,
    })
    pacedDialog.value = null
    if (res?.job) setPacedJob(res.job)
    showToast(formatPacedStartToast(res?.job, { skippedCount }), 'success')
    try {
      await api.settings.update({
        'download.playlistBatchSize': String(payload.batchSize),
        'download.playlistIntervalHours': String(payload.intervalHours),
      })
      pacedDefaults.value = {
        batchSize: payload.batchSize,
        intervalHours: payload.intervalHours,
      }
    } catch { /* ignore */ }
  } catch (e) {
    showToast(e.message || '创建失败', 'error')
  } finally {
    pacedBusy.value = false
  }
}

function addSelectedToPlaylist() {
  const items = selectedItems.value
  if (!items.length) {
    showToast('请先勾选要加入的歌曲', 'info')
    return
  }
  if (playlistPickTarget.value) {
    const res = addTracksToPickingPlaylist(items, source.value)
    onBatchPlaylistAdded(res)
    return
  }
  pickPlaylistTracks.value = items.map((item) => ({
    ...cleanTrackItem(item),
    source: item.source || source.value,
  }))
}

function onBatchPlaylistAdded({ playlist, duplicate, added }) {
  pickPlaylistTracks.value = null
  if (!added) {
    showToast(duplicate ? '所选歌曲已在歌单中' : (playlistPickTarget.value ? '未能加入歌单' : '请先打开歌单并点击添加歌曲'), 'info')
    return
  }
  const name = playlist?.name || playlistPickTarget.value?.name || ''
  showToast(added === 1 ? `已加入歌单：${name}` : `已加入歌单「${name}」${added} 首`, 'success')
}

function importCurrentRankToLibrary() {
  if (detailLoading.value || detailLoadingMore.value) {
    showToast('榜单仍在加载，请稍后再导入', 'info')
    return
  }
  if (!detailTracks.value.length) {
    showToast('榜单为空，无法导入', 'info')
    return
  }
  if (importingPlaylist.value || importConfirm.value) return
  const name = detailTitle.value || '导入的排行榜'
  importConfirm.value = {
    name,
    cover: detailInfo.value?.img || detailTracks.value[0]?.picUrl || detailTracks.value[0]?.img || '',
    message: `将「${name}」共 ${detailTracks.value.length} 首导入到音乐库歌单？`,
    hint: '导入后可在「音乐库 → 歌单」中查看，并支持同步本地。',
  }
}

function closeImportConfirm() {
  if (importingPlaylist.value) return
  importConfirm.value = null
}

async function confirmImportPlaylist() {
  const pending = importConfirm.value
  if (!pending || importingPlaylist.value) return
  importingPlaylist.value = true
  try {
    const result = importPlaylistFromLoaded({
      name: pending.name,
      source: source.value,
      url: '',
      tracks: detailTracks.value,
      info: {
        name: pending.name,
        img: pending.cover,
        desc: `发现 · 排行榜 · ${pending.name}`,
      },
    })
    importConfirm.value = null
    const localText = result.localMatched ? `（已匹配本地 ${result.localMatched} 首）` : ''
    showToast(`已导入「${result.playlist?.name || pending.name}」${result.total} 首${localText}`, 'success')
    if (result.playlist?.id) {
      router.push({ path: '/library/playlists', query: { id: result.playlist.id } })
    }
  } catch (e) {
    showToast(e.message || '导入失败', 'error')
  } finally {
    importingPlaylist.value = false
  }
}

function addAllToQueue() {
  let added = 0
  const items = detailTracks.value.slice(0, MAX_PLAYLIST_QUEUE)
  for (const item of items) {
    const src = item.source || source.value
    if (!isInQueue(item, src)) {
      addToQueue(item, src)
      added += 1
    }
  }
  const tip = detailTracks.value.length > MAX_PLAYLIST_QUEUE
    ? `已加入 ${added} 首（仅前 ${MAX_PLAYLIST_QUEUE} 首，共 ${detailTracks.value.length} 首）`
    : (added ? `已加入 ${added} 首` : '全部已在列表中')
  showToast(tip, added ? 'success' : 'info')
}

async function addBatchToCast() {
  const items = selectedCount.value
    ? selectedItems.value
    : detailTracks.value.slice(0, MAX_PLAYLIST_QUEUE)
  if (!items.length) return
  try {
    const res = await requestAddManyToCastQueue(
      items.map((item) => ({ item, source: item.source || source.value })),
    )
    if (res?.reason === 'cancelled') return
    if (!res?.ok && !res?.added) {
      showToast(
        res?.already ? '所选歌曲已在投屏列表' : (res?.reason === 'inactive' ? '当前没有投屏' : '加入投屏失败'),
        res?.already ? 'info' : 'error',
      )
      return
    }
    const tip = res.skipped
      ? `已加入投屏 ${res.added} 首（跳过 ${res.skipped} 首）`
      : `已加入投屏 ${res.added} 首`
    showToast(tip, 'success')
  } catch (e) {
    showToast(e.message || '加入投屏失败', 'error')
  }
}

async function loadLists() {
  loading.value = true
  error.value = ''
  unsupported.value = false
  startProgress('lists')
  try {
    const res = await api.discover.toplists(source.value)
    const data = res.data || {}
    list.value = (data.list || []).map((item) => ({
      ...item,
      songs: previewSongs(item),
    }))
    unsupported.value = Boolean(data.unsupported)
  } catch (e) {
    error.value = e.message || '加载失败'
  } finally {
    loading.value = false
    finishProgress()
  }
}

async function loadDetail() {
  if (!detailId.value) return
  detailLoading.value = true
  detailLoadingMore.value = false
  detailError.value = ''
  detailTracks.value = []
  resetTrackPage()
  clearSelection()
  closeMenus()
  const queryName = String(route.query.name || '').trim()
  if (queryName) detailInfo.value = { name: queryName }
  startProgress('detail')
  try {
    const pageSize = 100
    let page = 1
    let total = Infinity
    const all = []
    let info = { name: queryName || '排行榜' }
    while (all.length < total) {
      const res = await api.discover.toplist(source.value, detailId.value, page, pageSize)
      const data = res.data || {}
      if (data.info) {
        info = {
          ...data.info,
          name: data.info.name && data.info.name !== '排行榜'
            ? data.info.name
            : (info.name || queryName || '排行榜'),
        }
      }
      const batch = (data.list || []).map((item) => cleanTrackItem({
        ...item,
        source: item.source || source.value,
      }))
      all.push(...batch)
      total = Number(data.total) || all.length
      detailInfo.value = info
      detailTracks.value = all.slice()
      if (page === 1) {
        detailLoading.value = false
        if (total > pageSize) detailLoadingMore.value = true
      }
      if (!batch.length || batch.length < pageSize || all.length >= total) break
      page += 1
      if (page > 30) break
    }
    detailInfo.value = info
    detailTracks.value = all
    if (!all.length) {
      detailError.value = '榜单暂无歌曲或接口暂时不可用，请稍后重试'
    }
  } catch (e) {
    detailError.value = e.message || '加载榜单失败'
  } finally {
    detailLoading.value = false
    detailLoadingMore.value = false
    finishProgress()
    nextTick(() => measureViewport())
  }
}

async function playOne(item) {
  try {
    await playItem(item, item.source || source.value)
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

async function playAll() {
  if (!detailTracks.value.length) return
  const items = detailTracks.value.slice(0, MAX_PLAYLIST_QUEUE)
  for (const item of items) {
    addToQueue(item, item.source || source.value)
  }
  try {
    await playItem(items[0], items[0].source || source.value)
    const tip = detailTracks.value.length > MAX_PLAYLIST_QUEUE
      ? `开始播放，已加入前 ${MAX_PLAYLIST_QUEUE} 首（共 ${detailTracks.value.length} 首）`
      : `开始播放，共 ${items.length} 首`
    showToast(tip, 'success')
  } catch (e) {
    showToast(e.message || '播放失败', 'error')
  }
}

watch(detailId, async (id) => {
  if (id) {
    await loadDetail()
    refreshPacedJob()
    return
  }
  detailInfo.value = null
  detailTracks.value = []
  clearSelection()
  closeMenus()
  if (!list.value.length) await loadLists()
})

watch(rankJobId, () => {
  if (detailId.value) refreshPacedJob()
})

watch(() => detailTracks.value.length, () => {
  nextTick(() => measureViewport())
})

onMounted(async () => {
  await loadDiscoverSources(api)
  sources.value = discoverState.sources
  if (!sources.value[source.value]) source.value = Object.keys(sources.value)[0] || source.value
  loadPacedDefaults()
  document.addEventListener('click', closeMenus)
  if (detailId.value) {
    await loadDetail()
    refreshPacedJob()
  } else {
    await loadLists()
  }
})

onUnmounted(() => {
  clearProgressTimers()
  document.removeEventListener('click', closeMenus)
  clearTimeout(toastTimer)
})
</script>

<style scoped>
.discover-more-page { padding-bottom: 24px; }
.more-toolbar { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }
.more-title {
  margin: 0; font-size: 20px; font-weight: 700;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.more-filters {
  display: flex; flex-wrap: wrap; gap: 12px; align-items: center;
  padding: 12px 14px; margin-bottom: 16px;
}
.source-tabs { display: flex; gap: 6px; flex-wrap: wrap; }
.tab {
  padding: 5px 14px;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  border: 1px solid var(--border);
  cursor: pointer;
}
.tab:hover { background: var(--bg-hover); color: var(--text); }
.tab.active {
  color: #fff;
  background: var(--accent);
  border-color: var(--accent);
}
.rank-load-bar { padding: 12px 16px; margin-bottom: 14px; }
.rank-load-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}
.rank-load-percent {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
  font-weight: 600;
}
.rank-load-track {
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-input);
  overflow: hidden;
  border: 1px solid var(--border-light);
}
.rank-load-track.indeterminate .rank-load-fill {
  width: 35% !important;
  animation: rank-load-indeterminate 1.2s ease-in-out infinite;
}
.rank-load-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--lemon-gradient, linear-gradient(90deg, var(--accent), #f59e0b));
  transition: width 0.28s ease;
}
@keyframes rank-load-indeterminate {
  0% { transform: translateX(-120%); }
  100% { transform: translateX(320%); }
}
.state { text-align: center; padding: 40px 8px; color: var(--text-muted); }
.state.error { color: var(--error); }
.rank-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 12px;
}
.rank-card {
  min-height: 220px; border: none; border-radius: 12px; padding: 16px 14px;
  color: #fff; text-align: left; cursor: pointer;
}
.rank-name { font-size: 18px; font-weight: 700; margin-bottom: 12px; }
.rank-songs { margin: 0; padding-left: 0; list-style: none; font-size: 12px; opacity: 0.95; }
.rank-songs li {
  margin-bottom: 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.results { overflow: visible; }
.paced-job-wrap { margin: 12px 16px; }
.results-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-elevated);
  flex-wrap: wrap;
  gap: 8px;
}
.results-count { font-size: 13px; color: var(--text-muted); }
.mobile-select-all {
  display: none;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
}
.mobile-select-all input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}
.results-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.batch-dl-wrap { display: inline-block; }
.result-header.song-list-header {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 16px;
  color: var(--text-muted);
  font-size: 12px;
  border-bottom: 1px solid var(--border-light);
  background: var(--bg-elevated);
}
.header-select-all-loaded { margin-left: auto; }
.header-select-all {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  user-select: none;
}
.header-select-all input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}
.playlist-song-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 12px;
  padding: 8px 12px 12px;
}
.song-list-body :deep(.discover-song-item) {
  padding-left: 8px;
  padding-right: 8px;
  border-radius: 10px;
  border-bottom: none;
}
.dl-wrap { position: relative; display: inline-block; }
.quality-menu,
.discover-batch-quality-menu {
  min-width: 160px;
  max-height: min(280px, 50vh);
  overflow-y: auto;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
}
.quality-menu-title {
  padding: 8px 12px;
  font-size: 11px;
  color: var(--text-muted);
  border-bottom: 1px solid var(--border-light);
}
.quality-option {
  display: block;
  width: 100%;
  padding: 8px 12px;
  text-align: left;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  border: none;
  border-radius: 0;
  cursor: pointer;
}
.quality-option:hover { background: var(--bg-hover); color: var(--accent); }
.quality-empty { padding: 10px 12px; font-size: 13px; color: var(--text-muted); }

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
.toast.info { background: var(--bg-card); border: 1px solid var(--border); color: var(--text); }

@media (max-width: 960px) {
  .song-list-body :deep(.song-time) { display: none; }
}
@media (max-width: 768px) {
  .result-header { display: none; }
  .results-toolbar { flex-wrap: wrap; gap: 8px; }
  .mobile-select-all { display: inline-flex; }
  .results-actions { width: 100%; display: flex; gap: 8px; }
  .results-actions .btn-sm { flex: 1; }
  .batch-dl-wrap { flex: 1 1 100%; }
  .batch-dl-wrap .btn-sm { width: 100%; }
  .toast { left: 12px; right: 12px; bottom: 72px; text-align: center; }
}
@media (max-width: 1100px) {
  .playlist-song-grid {
    grid-template-columns: 1fr;
    gap: 4px;
    padding: 6px 8px 10px;
  }
}
</style>
