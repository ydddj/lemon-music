<template>
  <div class="plugin-store-page">
    <header class="page-head">
      <div>
        <h2>插件商店</h2>
        <p class="page-desc">
          浏览并管理扩展能力：官方预置可一键启用；可从在线商店目录安装，或本地导入 zip。添加第三方商店后默认启用并与官方源聚合展示。
        </p>
      </div>
      <div class="head-actions">
        <a class="btn-ghost btn-sm" :href="pluginDocUrl" target="_blank" rel="noopener">插件文档</a>
        <button type="button" class="btn-ghost btn-sm" :disabled="loading || onlineLoading" @click="reloadAll">
          刷新
        </button>
        <template v-if="isAdmin">
          <button type="button" class="btn-primary btn-sm" :disabled="busy" @click="openImportPicker">
            {{ busy ? '导入中…' : '导入 zip' }}
          </button>
          <input
            ref="zipInput"
            type="file"
            accept=".zip,application/zip"
            hidden
            @change="onImport"
          />
        </template>
        <button type="button" class="btn-ghost btn-sm" :disabled="storeBusy" @click="openStoreModal">
          商店列表
        </button>
      </div>
    </header>

    <p v-if="error" class="banner error">{{ error }}</p>
    <p v-if="notice" class="banner ok">{{ notice }}</p>

    <section class="cap-bar card">
      <span class="cap-label">已注册能力</span>
      <template v-if="capabilities.length">
        <code v-for="c in capabilities" :key="c" class="cap-chip">{{ c }}</code>
      </template>
      <span v-else class="text-muted">暂无（请启用预置或安装插件）</span>
    </section>

    <section class="plugin-section">
      <div class="section-head">
        <h3 class="section-title">在线目录</h3>
        <span v-if="onlineMeta || onlineLoading || singleStoreLoading" class="section-meta text-muted">
          <template v-if="onlineLoading || singleStoreLoading">刷新中…</template>
          <template v-else-if="onlineMeta">
            <template v-if="selectedStoreFilter !== 'all'">{{ selectedStoreName }}</template>
            <template v-else-if="enabledStores.length > 1">已启用 {{ enabledStores.length }} 个插件源</template>
            <template v-else>官方商店</template>
            <template v-if="onlineMeta.updatedAt"> · 更新于 {{ onlineMeta.updatedAt }}</template>
            <template v-if="onlineMeta.localFallback"> · 本机目录</template>
            <template v-else-if="onlineMeta.refreshed"> · 已刷新</template>
            <template v-else-if="onlineMeta.cached"> · 缓存</template>
            <template v-if="onlineMeta.stale"> · 离线缓存</template>
            <template v-if="filteredOnlinePlugins.length"> · {{ filteredOnlinePlugins.length }} 项</template>
          </template>
        </span>
      </div>

      <div
        v-if="enabledStores.length > 1"
        class="store-filter-bar"
        role="tablist"
        aria-label="按插件源筛选"
      >
        <button
          type="button"
          role="tab"
          class="store-filter-pill"
          :aria-selected="selectedStoreFilter === 'all'"
          :data-active="selectedStoreFilter === 'all' ? 'true' : 'false'"
          @click="selectStoreFilter('all')"
        >
          <span>全部</span>
          <span class="pill-count">{{ onlinePlugins.length }}</span>
        </button>
        <button
          v-for="s in enabledStores"
          :key="s.id"
          type="button"
          role="tab"
          class="store-filter-pill"
          :aria-selected="selectedStoreFilter === s.id"
          :data-active="selectedStoreFilter === s.id ? 'true' : 'false'"
          :data-failed="failedStoreIdSet.has(s.id) ? 'true' : 'false'"
          @click="selectStoreFilter(s.id)"
        >
          <span>{{ s.name }}</span>
          <span v-if="failedStoreIdSet.has(s.id)" class="pill-count pill-warn">失败</span>
          <span v-else class="pill-count">{{ visibleCountByStore[s.id] || 0 }}</span>
        </button>
      </div>

      <div v-if="selectedStoreFilter === 'all' && storeErrors.length && !onlineError" class="banner warn soft">
        <span>部分插件源拉取失败，其它源已正常展示：</span>
        <span v-for="(se, idx) in storeErrors" :key="se.storeId">
          <template v-if="idx > 0">；</template>
          <strong>{{ se.storeName }}</strong>（{{ se.error || '拉取失败' }}）
        </span>
      </div>

      <!-- 已有目录数据时不要挡「均已安装」空态；仅首次无数据或切换单源加载时显示拉取中 -->
      <div v-if="(onlineLoading && !online) || (selectedStoreFilter !== 'all' && singleStoreLoading && !activeSingleCatalog)" class="empty">正在拉取插件目录…</div>
      <p v-else-if="selectedStoreFilter === 'all' && onlineError" class="banner error soft">{{ onlineError }}</p>
      <p v-else-if="selectedStoreFilter !== 'all' && singleStoreError" class="banner error soft">{{ singleStoreError }}</p>
      <div v-else-if="!filteredOnlinePlugins.length" class="empty">
        {{ selectedStoreFilter !== 'all'
          ? (failedStoreIdSet.has(selectedStoreFilter)
            ? '该插件源本次拉取失败，请检查源地址或点击刷新重试'
            : (activeSingleCatalogTotal
              ? '该插件源中的插件均已在本机安装（有新版本时会出现在此处）'
              : '该插件源暂无可安装或可更新的插件'))
          : (onlineCatalogTotal
            ? '目录中的插件均已在本机安装（有新版本时会出现在此处）'
            : (enabledStores.length > 1
              ? '已启用商店目录暂无条目（请检查商店地址或点刷新）'
              : '在线目录暂无条目（若刚推送 GitHub，点刷新；或确认本机 plugin-packs/catalog.json 已有插件）')) }}
      </div>
      <ul v-else class="plugin-list">
        <li v-for="p in filteredOnlinePlugins" :key="'online-' + (p.storeId || 'official') + '-' + p.id" class="plugin-card card">
          <div class="plugin-main">
            <div class="plugin-title-row">
              <h4>{{ p.name }}</h4>
              <span
                class="badge source-badge"
                :data-kind="p.storeCustom ? 'sources' : 'preset'"
                :title="`来自：${pluginSourceLabel(p)}`"
              >
                {{ pluginSourceLabel(p) }}
              </span>
              <span
                v-if="p.badge && p.badge !== pluginSourceLabel(p)"
                class="badge"
                :data-kind="badgeKind(p)"
              >
                {{ p.badge }}
              </span>
              <span v-if="p.enabled" class="badge on">已启用</span>
              <span v-else-if="p.installed" class="badge">已安装</span>
              <span v-if="p.updateAvailable" class="badge warn">可更新</span>
              <a
                v-if="pluginHomepage(p)"
                class="badge homepage-badge"
                :href="pluginHomepage(p)"
                target="_blank"
                rel="noopener noreferrer"
                title="打开插件首页"
              >访问插件首页</a>
            </div>
            <p class="plugin-desc">{{ p.description || '无简介' }}</p>
            <p class="plugin-meta">
              <code>{{ p.id }}</code>
              · 目录 v{{ p.version || '—' }}
              <template v-if="p.localVersion"> · 本机 v{{ p.localVersion }}</template>
              <template v-if="p.capabilities?.length">
                · {{ p.capabilities.join(', ') }}
              </template>
            </p>
          </div>
          <div class="plugin-actions">
            <template v-if="isAdmin">
              <button
                v-if="!p.installed || p.updateAvailable"
                type="button"
                class="btn-primary btn-sm"
                :disabled="busyId === p.id"
                @click="installOnline(p)"
              >
                {{ busyId === p.id ? '安装中…' : (p.updateAvailable ? '更新' : '安装并启用') }}
              </button>
              <button
                v-else-if="!p.enabled"
                type="button"
                class="btn-primary btn-sm"
                :disabled="busyId === p.id"
                @click="enableLocal(p)"
              >
                {{ busyId === p.id ? '启用中…' : '启用' }}
              </button>
              <button
                v-else
                type="button"
                class="btn-ghost btn-sm"
                :disabled="busyId === p.id"
                @click="disableLocal(p)"
              >
                {{ busyId === p.id ? '停用中…' : '停用' }}
              </button>
              <a
                v-if="p.zipUrl"
                class="btn-ghost btn-sm linkish"
                :href="p.zipUrlGithub ? p.zipUrl : (p.zipUrlOrigin || p.zipUrl)"
                target="_blank"
                rel="noopener"
                :title="p.zipUrlOrigin || p.zipUrl"
              >{{ p.zipUrlGithub ? '加速下载' : '下载' }}</a>
            </template>
            <p v-else class="text-muted tip">仅管理员可安装</p>
          </div>
        </li>
      </ul>
    </section>

    <section class="plugin-section">
      <h3 class="section-title">本机已装 / 预置</h3>
      <div v-if="loading && !plugins.length" class="empty">加载中…</div>
      <div v-else-if="!plugins.length" class="empty">暂无本机插件</div>
      <ul v-else class="plugin-list">
        <li v-for="p in plugins" :key="p.id" class="plugin-card card" :data-enabled="p.enabled">
          <div class="plugin-main">
            <div class="plugin-title-row">
              <h4>{{ p.name }}</h4>
              <span class="badge" :data-kind="p.sourcesPack ? 'sources' : (p.bundled ? 'preset' : 'import')">
                {{ p.storeBadge }}
              </span>
              <span v-if="p.enabled" class="badge on">已启用</span>
              <span v-if="p.effectiveAccess === 'admin'" class="badge admin-only">仅管理员</span>
              <span
                v-if="isAdmin && p.accessOverride"
                class="badge override"
                :title="`清单默认：${accessLabel(p.defaultAccess)}；管理员已覆盖为：${accessLabel(p.accessOverride)}`"
              >
                自定义权限
              </span>
              <a
                v-if="pluginHomepage(p)"
                class="badge homepage-badge"
                :href="pluginHomepage(p)"
                target="_blank"
                rel="noopener noreferrer"
                title="打开插件首页"
              >访问插件首页</a>
            </div>
            <p class="plugin-desc">{{ p.description || '无简介' }}</p>
            <p class="plugin-meta">
              <code>{{ p.id }}</code>
              · v{{ p.version || '—' }}
              <template v-if="p.capabilities?.length">
                · {{ p.capabilities.join(', ') }}
              </template>
            </p>
          </div>
          <div class="plugin-actions">
            <template v-if="isAdmin">
              <div class="access-control" :title="`访问权限（清单默认：${accessLabel(p.defaultAccess)}）`">
                <span class="access-label">访问权限</span>
                <AppSelect
                  :model-value="p.accessOverride || 'default'"
                  :options="accessOptionsFor(p)"
                  size="sm"
                  block
                  min-width="140px"
                  :disabled="busyId === p.id"
                  :title="`访问权限（清单默认：${accessLabel(p.defaultAccess)}）`"
                  @change="(v) => changeAccess(p, v)"
                />
              </div>
              <button
                v-if="!p.enabled"
                type="button"
                class="btn-primary btn-sm"
                :disabled="busyId === p.id"
                @click="enable(p)"
              >
                {{ busyId === p.id ? '启用中…' : (p.bundled ? '一键启用' : '启用') }}
              </button>
              <button
                v-else
                type="button"
                class="btn-ghost btn-sm"
                :disabled="busyId === p.id"
                @click="disable(p)"
              >
                {{ busyId === p.id ? '停用中…' : '停用' }}
              </button>
              <button
                v-if="!p.bundled"
                type="button"
                class="btn-ghost btn-sm danger"
                :disabled="busyId === p.id"
                @click="uninstall(p)"
              >
                卸载
              </button>
            </template>
            <p v-else class="text-muted tip">仅管理员可启用 / 导入</p>
          </div>
        </li>
      </ul>
    </section>

    <div
      v-if="storeModalOpen"
      class="store-modal-mask"
      @click.self="closeStoreModal"
    >
      <div
        class="store-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="store-modal-title"
        tabindex="-1"
        ref="storeModalEl"
      >
          <div class="store-modal-head">
            <div>
              <h3 id="store-modal-title">商店列表</h3>
              <p class="text-muted tip">官方商店默认启用且不可改删；第三方商店添加即自动启用，所有已启用源同时生效。GitHub 走加速、其它直连。</p>
            </div>
            <div class="store-modal-head-actions">
              <button
                v-if="isAdmin"
                type="button"
                class="btn-primary btn-sm"
                :disabled="storeBusy"
                @click="openAddStore"
              >
                添加商店
              </button>
              <button type="button" class="btn-ghost btn-sm" :disabled="storeBusy" @click="closeStoreModal">关闭</button>
            </div>
          </div>

          <ul class="store-entries">
            <li
              v-for="s in storeList"
              :key="s.id"
              class="store-entry"
              :data-enabled="s.builtin || s.enabled !== false ? 'true' : 'false'"
            >
              <div class="store-entry-info">
                <div class="store-entry-main">
                  <span class="store-entry-name">
                    {{ s.name }}
                    <span v-if="s.builtin" class="badge" data-kind="preset">官方</span>
                    <span v-if="s.builtin" class="badge on">默认启用（不可改删）</span>
                    <template v-else>
                      <span v-if="s.enabled !== false" class="badge on">已启用</span>
                      <span v-else class="badge off">已停用</span>
                    </template>
                    <span v-if="s.github" class="badge" data-kind="sources">GitHub 加速</span>
                    <span v-else class="badge">直连</span>
                  </span>
                  <span class="store-entry-url text-muted">{{ s.url }}</span>
                </div>
              </div>
              <div v-if="isAdmin && !s.builtin" class="store-entry-actions">
                <button
                  type="button"
                  class="btn-ghost btn-sm"
                  :disabled="storeBusy"
                  @click="toggleStoreEnabled(s)"
                >
                  {{ s.enabled !== false ? '停用' : '启用' }}
                </button>
                <button type="button" class="btn-ghost btn-sm" :disabled="storeBusy" @click="openEditStore(s)">修改</button>
                <button type="button" class="btn-ghost btn-sm danger" :disabled="storeBusy" @click="removeStore(s)">删除</button>
              </div>
            </li>
          </ul>

          <div v-if="isAdmin && storeFormOpen" class="store-form">
            <div class="store-form-title">{{ storeFormMode === 'edit' ? '修改商店' : '添加商店' }}</div>
            <label class="store-form-field">
              <span>名称</span>
              <input v-model="storeFormName" class="store-url-input" type="text" maxlength="64" placeholder="第三方商店" :disabled="storeBusy" />
            </label>
            <label class="store-form-field">
              <span>catalog.json 地址</span>
              <input
                v-model="storeFormUrl"
                class="store-url-input"
                type="url"
                spellcheck="false"
                placeholder="https://…/catalog.json"
                :disabled="storeBusy"
                @keydown.enter.prevent="submitStoreForm"
              />
              <span class="tip">须为规范 catalog.json（含 plugins 数组即可，可为空）。GitHub 可用 raw / blob 地址（会自动加速），也可填 jsDelivr；不必再套一层 gh-proxy。添加校验通过后自动启用。</span>
            </label>
            <div class="store-form-actions">
              <button type="button" class="btn-primary btn-sm" :disabled="storeBusy || !storeFormUrl.trim()" @click="submitStoreForm">
                {{ storeBusy ? '校验中…' : (storeFormMode === 'edit' ? '保存' : '添加商店') }}
              </button>
              <button type="button" class="btn-ghost btn-sm" :disabled="storeBusy" @click="closeStoreForm">取消</button>
            </div>
          </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from '../api.js'
import AppSelect from '../components/AppSelect.vue'
import { REPO_URL } from '../constants/app.js'
import { isAdmin } from '../utils/auth.js'
import { formatUserError } from '../utils/userError.js'
import { loadPluginUi } from '../stores/pluginUi.js'
import { syncPluginUpdatesFromCatalog } from '../composables/usePluginStoreUpdates.js'

defineOptions({ name: 'PluginStore' })

const pluginDocUrl = `${REPO_URL}/blob/main/docs/plugin-tutorial.md`
const DEFAULT_FALLBACK_STORE = 'https://raw.githubusercontent.com/jia070310/lemon-music/main/plugin-packs/catalog.json'

const loading = ref(false)
const onlineLoading = ref(false)
const busy = ref(false)
const busyId = ref('')
const error = ref('')
const onlineError = ref('')
const notice = ref('')
const catalog = ref(null)
const online = ref(null)
const zipInput = ref(null)

const storeList = ref([])
const selectedStoreFilter = ref('all')
const singleStoreCatalogs = ref({})
const singleStoreLoading = ref(false)
const singleStoreError = ref('')
let isUnmounted = false
let onlineReqSeq = 0
let singleStoreReqSeq = 0
const storeBusy = ref(false)
const storeModalOpen = ref(false)
const storeModalEl = ref(null)
const storeFormOpen = ref(false)
const storeFormMode = ref('add') // add | edit
const storeFormId = ref('')
const storeFormName = ref('')
const storeFormUrl = ref('')

function onStoreModalKeydown(e) {
  if (e.key === 'Escape' && storeModalOpen.value) {
    e.preventDefault()
    closeStoreModal()
  }
}

async function openStoreModal() {
  if (isUnmounted) return
  storeModalOpen.value = true
  await reloadStoreInfo()
  if (isUnmounted) return
  await nextTick()
  if (isUnmounted) return
  storeModalEl.value?.focus?.()
}

function closeStoreModal() {
  if (storeBusy.value) return
  storeModalOpen.value = false
  closeStoreForm()
}

watch(storeModalOpen, (open) => {
  if (open) window.addEventListener('keydown', onStoreModalKeydown)
  else window.removeEventListener('keydown', onStoreModalKeydown)
})

onUnmounted(() => {
  isUnmounted = true
  onlineReqSeq += 1
  singleStoreReqSeq += 1
  window.removeEventListener('keydown', onStoreModalKeydown)
})

function applyStoreInfo(info) {
  if (isUnmounted || !info || typeof info !== 'object') return
  const list = Array.isArray(info.stores) ? info.stores : []
  storeList.value = list.length
    ? list.map((s) => ({
      ...s,
      enabled: s.builtin ? true : s.enabled !== false,
    }))
    : [{ id: 'official', name: '官方商店', url: DEFAULT_FALLBACK_STORE, builtin: true, enabled: true, github: true }]
}

function openImportPicker() {
  if (busy.value) return
  const el = zipInput.value
  if (!el) return
  // 每次打开前清空，避免选同一文件不触发 change；也不要因目录刷新卡住而禁死 input
  el.value = ''
  el.click()
}

const plugins = computed(() => catalog.value?.plugins || [])
const capabilities = computed(() => catalog.value?.capabilities || [])
const enabledStores = computed(() => storeList.value.filter((s) => s.builtin || s.enabled !== false))
const storeErrors = computed(() => (Array.isArray(online.value?.storeErrors) ? online.value.storeErrors : []))
const failedStoreIdSet = computed(() => new Set(storeErrors.value.map((e) => e.storeId).filter(Boolean)))
const selectedStoreName = computed(() => {
  if (selectedStoreFilter.value === 'all') return '全部'
  const hit = storeList.value.find((s) => s.id === selectedStoreFilter.value)
  return hit?.name || '第三方商店'
})
const activeSingleCatalog = computed(() => {
  if (selectedStoreFilter.value === 'all') return null
  return singleStoreCatalogs.value[selectedStoreFilter.value] || null
})
const activeSingleCatalogTotal = computed(() => (activeSingleCatalog.value?.plugins || []).length)

watch(enabledStores, (list) => {
  if (selectedStoreFilter.value === 'all') return
  if (list.length <= 1 || !list.some((s) => s.id === selectedStoreFilter.value)) {
    selectedStoreFilter.value = 'all'
    singleStoreReqSeq += 1
    singleStoreError.value = ''
    singleStoreLoading.value = false
  }
})

function filterVisibleOnlinePlugins(list) {
  const arr = Array.isArray(list) ? list : []
  const localIds = new Set(plugins.value.map((p) => p.id).filter(Boolean))
  return arr.filter((p) => {
    const installed = Boolean(p.installed) || localIds.has(p.id)
    if (!installed) return true
    return Boolean(p.updateAvailable)
  })
}

/** 在线目录：已装本机的隐藏；仅「可更新」仍露出 */
const onlinePlugins = computed(() => filterVisibleOnlinePlugins(online.value?.plugins || []))
const visibleCountByStore = computed(() => {
  const counts = {}
  const localIds = new Set(plugins.value.map((p) => p.id).filter(Boolean))
  for (const p of (online.value?.plugins || [])) {
    const installed = Boolean(p.installed) || localIds.has(p.id)
    const srcs = Array.isArray(p.sources) && p.sources.length
      ? p.sources
      : [{ storeId: String(p.storeId || 'official'), updateAvailable: Boolean(p.updateAvailable) }]
    for (const src of srcs) {
      const sid = String(src?.storeId || 'official')
      const canShow = !installed || Boolean(src?.updateAvailable)
      if (canShow) counts[sid] = (counts[sid] || 0) + 1
    }
  }
  for (const [sid, singleData] of Object.entries(singleStoreCatalogs.value || {})) {
    if (singleData && Array.isArray(singleData.plugins)) {
      counts[sid] = filterVisibleOnlinePlugins(singleData.plugins).length
    }
  }
  return counts
})
const filteredOnlinePlugins = computed(() => {
  if (selectedStoreFilter.value === 'all') return onlinePlugins.value
  const single = activeSingleCatalog.value
  if (single && Array.isArray(single.plugins)) {
    return filterVisibleOnlinePlugins(single.plugins)
  }
  return []
})
/** 模板勿写 online.value：ref 已自动解包，null 时读 .value 会抛错并打挂整站路由 */
const onlineCatalogTotal = computed(() => (online.value?.plugins || []).length)
const onlineMeta = computed(() => {
  const src = selectedStoreFilter.value === 'all' ? online.value : (activeSingleCatalog.value || online.value)
  if (!src) return null
  return {
    updatedAt: src.updatedAt || '',
    cached: Boolean(src.cached),
    stale: Boolean(src.stale),
    localFallback: Boolean(src.localFallback),
    refreshed: Boolean(src.refreshed),
  }
})

/** 清单 / 目录里的可选主页；仅 http(s) 才展示入口 */
function pluginHomepage(p) {
  const raw = String(p?.homepage || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString()
  } catch {
    return ''
  }
}

function pluginSourceLabel(p) {
  const name = String(p?.storeName || '').trim()
  if (name) return name
  return p?.storeCustom ? '第三方商店' : '官方商店'
}

function badgeKind(p) {
  if (String(p.badge || '').includes('第三方') || String(p.id || '').startsWith('community.')) return 'sources'
  if (String(p.badge || '').includes('官方')) return 'preset'
  return 'import'
}

function accessLabel(mode) {
  return mode === 'admin' ? '仅管理员' : '全员可用'
}

function accessOptionsFor(p) {
  return [
    { value: 'default', label: `默认（${accessLabel(p?.defaultAccess)}）` },
    { value: 'admin', label: '仅管理员' },
    { value: 'all', label: '全员可用' },
  ]
}

async function reloadLocal() {
  if (isUnmounted) return
  loading.value = true
  try {
    const res = await api.plugins.list()
    if (isUnmounted) return
    catalog.value = res?.data || res
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '加载本机插件失败')
  } finally {
    if (!isUnmounted) loading.value = false
  }
}

async function loadSingleStoreOnline(storeId, force = false) {
  if (isUnmounted) return
  const sid = String(storeId || '').trim()
  if (!sid || sid === 'all') return
  const seq = ++singleStoreReqSeq
  singleStoreLoading.value = true
  singleStoreError.value = ''
  try {
    const res = await api.plugins.online({ storeId: sid, refresh: force })
    if (isUnmounted || seq !== singleStoreReqSeq) return
    const data = res?.data || res
    singleStoreCatalogs.value = {
      ...singleStoreCatalogs.value,
      [sid]: data,
    }
  } catch (e) {
    if (isUnmounted || seq !== singleStoreReqSeq) return
    singleStoreError.value = formatUserError(e, '获取该插件源目录失败（请检查源地址或稍后重试）')
  } finally {
    if (!isUnmounted && seq === singleStoreReqSeq) {
      singleStoreLoading.value = false
    }
  }
}

function selectStoreFilter(sid) {
  if (isUnmounted) return
  const target = String(sid || 'all')
  selectedStoreFilter.value = target
  singleStoreError.value = ''
  if (target === 'all') {
    singleStoreReqSeq += 1
    singleStoreLoading.value = false
    return
  }
  loadSingleStoreOnline(target, false).catch(() => {})
}

async function reloadOnline(force = false) {
  if (isUnmounted) return
  const reqSeq = ++onlineReqSeq
  // 聚合刷新清空单源缓存时同步递增单源请求序号，作废所有在途单源请求，防止旧单源响应回落污染视图
  singleStoreReqSeq += 1
  singleStoreLoading.value = false
  singleStoreError.value = ''
  singleStoreCatalogs.value = {}
  onlineLoading.value = true
  onlineError.value = ''
  try {
    const res = await api.plugins.online({ refresh: force })
    if (isUnmounted || reqSeq !== onlineReqSeq) return
    const data = res?.data || res
    online.value = data
    syncPluginUpdatesFromCatalog(data)
    if (data?.stores || data?.storeUrl) applyStoreInfo(data)
  } catch (e) {
    if (isUnmounted || reqSeq !== onlineReqSeq) return
    onlineError.value = formatUserError(e, '获取在线插件列表失败（请检查网络或稍后重试）')
  } finally {
    if (!isUnmounted && reqSeq === onlineReqSeq) {
      onlineLoading.value = false
    }
  }
  if (isUnmounted || reqSeq !== onlineReqSeq) return
  if (
    selectedStoreFilter.value !== 'all'
    && enabledStores.value.some((s) => s.id === selectedStoreFilter.value)
  ) {
    // 聚合刷新已更新所有启用源的分桶缓存，此处读该源完整目录即可命中最新分桶
    await loadSingleStoreOnline(selectedStoreFilter.value, false).catch(() => {})
  }
}

async function reloadStoreInfo() {
  if (isUnmounted) return
  try {
    const res = await api.plugins.storeCatalog()
    if (isUnmounted) return
    applyStoreInfo(res?.data || res)
  } catch {
    /* 目录接口也会带回商店信息 */
  }
}

function openAddStore() {
  storeFormMode.value = 'add'
  storeFormId.value = ''
  storeFormName.value = ''
  storeFormUrl.value = ''
  storeFormOpen.value = true
}

function openEditStore(s) {
  if (!s || s.builtin) return
  storeFormMode.value = 'edit'
  storeFormId.value = s.id
  storeFormName.value = s.name || ''
  storeFormUrl.value = s.url || ''
  storeFormOpen.value = true
}

function closeStoreForm() {
  storeFormOpen.value = false
  storeFormId.value = ''
  storeFormName.value = ''
  storeFormUrl.value = ''
}

async function submitStoreForm() {
  if (isUnmounted || !isAdmin.value || storeBusy.value) return
  const url = String(storeFormUrl.value || '').trim()
  if (!url) return
  const editing = storeFormMode.value === 'edit'
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const payload = {
      name: String(storeFormName.value || '').trim(),
      url,
    }
    const res = editing
      ? await api.plugins.updateStoreCatalog(storeFormId.value, payload)
      : await api.plugins.addStoreCatalog(payload)
    if (isUnmounted) return
    const data = res?.data || res
    applyStoreInfo(data)
    closeStoreForm()
    const v = data?.validation
    const countTip = v?.validCount != null ? `（可用插件 ${v.validCount} 项）` : ''
    notice.value = editing ? `商店已更新${countTip}` : `已添加商店并自动启用${countTip}`
    await reloadOnline(false)
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, editing ? '修改商店失败' : '添加商店失败')
  } finally {
    if (!isUnmounted) storeBusy.value = false
  }
}

async function toggleStoreEnabled(s) {
  if (isUnmounted || !isAdmin.value || !s?.id || s.builtin || storeBusy.value) return
  const nextEnabled = s.enabled === false
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const res = await api.plugins.updateStoreCatalog(s.id, { enabled: nextEnabled })
    if (isUnmounted) return
    applyStoreInfo(res?.data || res)
    notice.value = nextEnabled ? `已启用商店「${s.name || '第三方商店'}」` : `已停用商店「${s.name || '第三方商店'}」`
    await reloadOnline(false)
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, nextEnabled ? '启用商店失败' : '停用商店失败')
  } finally {
    if (!isUnmounted) storeBusy.value = false
  }
}

async function removeStore(s) {
  if (isUnmounted || !isAdmin.value || !s?.id || s.builtin || storeBusy.value) return
  if (!confirm(`确定删除商店「${s.name}」？`)) return
  if (isUnmounted) return
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const res = await api.plugins.removeStoreCatalog(s.id)
    if (isUnmounted) return
    applyStoreInfo(res?.data || res)
    notice.value = `已删除「${s.name}」`
    closeStoreForm()
    await reloadOnline(false)
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '删除商店失败')
  } finally {
    if (!isUnmounted) storeBusy.value = false
  }
}

async function reloadAll() {
  if (isUnmounted) return
  error.value = ''
  notice.value = ''
  await Promise.all([reloadLocal(), reloadOnline(true), loadPluginUi({ force: true })])
}

async function applyCatalog(res) {
  if (isUnmounted) return
  catalog.value = res?.data || res
  await loadPluginUi({ force: true })
}

async function enable(p) {
  if (isUnmounted) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.enable(p.id))
    if (isUnmounted) return
    notice.value = `已启用「${p.name}」`
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '启用失败')
  } finally {
    if (!isUnmounted) busyId.value = ''
  }
  if (isUnmounted) return
  reloadOnline(false).catch(() => {})
}

async function disable(p) {
  if (isUnmounted) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.disable(p.id))
    if (isUnmounted) return
    notice.value = `已停用「${p.name}」`
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '停用失败')
  } finally {
    if (!isUnmounted) busyId.value = ''
  }
  if (isUnmounted) return
  reloadOnline(false).catch(() => {})
}

async function changeAccess(p, nextAccess) {
  if (isUnmounted) return
  const value = String(nextAccess || '').trim()
  if (!value || busyId.value === p.id) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.setAccess(p.id, value))
    if (isUnmounted) return
    const label = value === 'default'
      ? `恢复默认（${accessLabel(p.defaultAccess)}）`
      : accessLabel(value)
    notice.value = `已更新「${p.name}」访问权限：${label}`
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '更新访问权限失败')
    await reloadLocal().catch(() => {})
  } finally {
    if (!isUnmounted) busyId.value = ''
  }
}

async function enableLocal(p) {
  await enable({ id: p.id, name: p.name })
}

async function disableLocal(p) {
  await disable({ id: p.id, name: p.name })
}

async function uninstall(p) {
  if (isUnmounted) return
  if (!confirm(`确定卸载「${p.name}」？预置插件不可卸载。`)) return
  if (isUnmounted) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.uninstall(p.id))
    if (isUnmounted) return
    notice.value = `已卸载「${p.name}」`
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '卸载失败')
  } finally {
    if (!isUnmounted) busyId.value = ''
  }
  if (isUnmounted) return
  reloadOnline(false).catch(() => {})
}

async function installOnline(p) {
  if (isUnmounted) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.installOnline({
      id: p.id,
      storeId: p.storeId || undefined,
    }))
    if (isUnmounted) return
    notice.value = p.updateAvailable ? `已更新并启用「${p.name}」` : `已安装并启用「${p.name}」`
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '在线安装失败')
  } finally {
    if (!isUnmounted) busyId.value = ''
  }
  if (isUnmounted) return
  reloadOnline(true).catch(() => {})
}

async function onImport(ev) {
  if (isUnmounted) return
  const input = ev.target
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (!file) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.importZip(file))
    if (isUnmounted) return
    notice.value = '插件已导入并启用'
  } catch (e) {
    if (isUnmounted) return
    error.value = formatUserError(e, '导入失败')
  } finally {
    if (!isUnmounted) busy.value = false
  }
  if (isUnmounted) return
  // 目录刷新独立进行，失败/超时不再挡住再次导入
  reloadOnline(false).catch(() => {})
}

onMounted(async () => {
  if (isUnmounted) return
  await Promise.all([reloadStoreInfo(), reloadLocal(), reloadOnline(false)])
})
</script>

<style scoped>
.plugin-store-page {
  padding: 20px 24px 48px;
  max-width: 960px;
}
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}
.page-head h2 {
  margin: 0 0 6px;
  font-size: 1.35rem;
}
.page-desc {
  margin: 0;
  color: var(--text-muted, #888);
  font-size: 0.9rem;
  line-height: 1.5;
  max-width: 52em;
}
.head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.banner {
  padding: 10px 12px;
  border-radius: 8px;
  margin-bottom: 12px;
  font-size: 0.9rem;
}
.banner.error {
  background: color-mix(in srgb, var(--error) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--error) 32%, transparent);
  color: var(--error);
}
.banner.error.soft {
  margin-top: 0;
}
.banner.warn {
  background: color-mix(in srgb, var(--warning) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--warning) 35%, transparent);
  color: var(--text);
  font-size: 0.85rem;
  line-height: 1.5;
}
.banner.warn.soft {
  margin-top: 0;
}
.banner.ok {
  background: color-mix(in srgb, var(--success) 16%, transparent);
  border: 1px solid color-mix(in srgb, var(--success) 34%, transparent);
  color: var(--text);
}
.cap-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  margin-bottom: 20px;
}
.cap-label {
  font-size: 0.85rem;
  color: var(--text-muted);
  margin-right: 4px;
}
.cap-chip {
  font-size: 0.75rem;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  color: var(--text-secondary);
}
.plugin-section {
  margin-bottom: 28px;
}
.section-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 12px;
}
.section-title {
  margin: 0;
  font-size: 1rem;
}
.section-meta {
  font-size: 0.8rem;
}
.store-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}
.store-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 0.82rem;
  line-height: 1.25;
  cursor: pointer;
  transition: background-color 0.16s, border-color 0.16s, color 0.16s;
}
.store-filter-pill:hover {
  background: var(--bg-hover);
  color: var(--text);
}
.store-filter-pill[data-active='true'] {
  background: var(--accent-muted);
  border-color: var(--brand-border);
  color: var(--text);
  font-weight: 600;
}
.store-filter-pill[data-failed='true'] {
  border-color: color-mix(in srgb, var(--warning) 48%, transparent);
}
.pill-count {
  font-size: 0.72rem;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  color: var(--text-muted);
}
.store-filter-pill[data-active='true'] .pill-count {
  background: color-mix(in srgb, var(--accent) 26%, transparent);
  color: var(--text);
}
.pill-count.pill-warn {
  background: color-mix(in srgb, var(--warning) 24%, transparent);
  color: var(--text);
}
.store-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  background: rgba(0, 0, 0, 0.55);
}
.store-modal {
  width: min(640px, 100%);
  max-height: min(80vh, 720px);
  overflow: auto;
  padding: 16px 18px 18px;
  border-radius: var(--radius);
  background: var(--bg-card);
  color: var(--text);
  border: 1px solid var(--border);
  box-shadow: var(--shadow);
  outline: none;
}
.store-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}
.store-modal-head h3 {
  margin: 0 0 4px;
  font-size: 1.05rem;
}
.store-modal-head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
.store-entries {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.store-entry {
  display: flex;
  gap: 10px;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
}
.store-entry[data-enabled='true'] {
  border-color: var(--brand-border-soft);
}
.store-entry[data-enabled='false'] {
  opacity: 0.72;
  background: var(--bg-card);
}
.store-entry-info {
  flex: 1 1 240px;
  min-width: 0;
}
.store-entry-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.store-entry-name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--text);
}
.store-entry-url {
  font-size: 0.75rem;
  word-break: break-all;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.store-entry-actions {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-shrink: 0;
}
.store-form {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.store-form-title {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--text);
}
.store-form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.8rem;
  color: var(--text-muted);
}
.store-url-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-input);
  color: var(--text);
  font-size: 0.85rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.store-form-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.plugin-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.plugin-card {
  display: flex;
  gap: 16px;
  justify-content: space-between;
  align-items: flex-start;
  padding: 16px;
}
.plugin-card[data-enabled='false'] {
  opacity: 0.85;
}
.plugin-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.plugin-title-row h4 {
  margin: 0;
  font-size: 1.05rem;
}
.badge {
  font-size: 0.72rem;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  color: var(--text);
}
.badge[data-kind='preset'] {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
}
.badge[data-kind='sources'] {
  background: color-mix(in srgb, var(--text-muted) 22%, transparent);
}
.badge.source-badge {
  border: 1px solid var(--border-light);
}
.badge.on {
  background: color-mix(in srgb, var(--success) 26%, transparent);
}
.badge.homepage-badge {
  text-decoration: none;
  border: 1px solid var(--border-light);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--text);
  cursor: pointer;
}
.badge.homepage-badge:hover {
  background: color-mix(in srgb, var(--accent) 26%, transparent);
}
.badge.off {
  background: var(--bg-elevated);
  color: var(--text-muted);
}
.badge.warn {
  background: color-mix(in srgb, var(--warning) 28%, transparent);
}
.badge.admin-only {
  background: color-mix(in srgb, var(--error) 24%, transparent);
  color: var(--text);
}
.badge.override {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--text);
}
.plugin-desc {
  margin: 0 0 8px;
  font-size: 0.9rem;
  line-height: 1.45;
  color: var(--text-secondary);
}
.plugin-meta {
  margin: 0;
  font-size: 0.8rem;
  color: var(--text-muted);
}
.plugin-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: stretch;
  min-width: 148px;
}
.access-control {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.access-label {
  font-size: 0.72rem;
  color: var(--text-muted);
}
.access-control :deep(.app-select) {
  width: 100%;
}
.linkish {
  text-align: center;
  text-decoration: none;
}
.danger {
  color: var(--error);
}
.tip {
  font-size: 0.8rem;
  margin: 0;
}
.empty {
  padding: 24px;
  color: var(--text-muted);
}
.text-muted {
  color: var(--text-muted);
}
@media (max-width: 720px) {
  .page-head {
    flex-direction: column;
  }
  .plugin-card {
    flex-direction: column;
  }
  .plugin-actions {
    width: 100%;
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
