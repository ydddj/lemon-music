<template>
  <div class="plugin-store-page">
    <header class="page-head">
      <div>
        <h2>插件商店</h2>
        <p class="page-desc">
          浏览并管理扩展能力：官方预置可一键启用；可从在线商店目录安装，或本地导入 zip。可添加多个第三方商店并切换。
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
        <span v-if="onlineMeta || onlineLoading" class="section-meta text-muted">
          <template v-if="onlineLoading">刷新中…</template>
          <template v-else-if="onlineMeta">
            <template v-if="activeStoreName">{{ activeStoreName }} · </template>
            <template v-if="onlineMeta.updatedAt">更新于 {{ onlineMeta.updatedAt }}</template>
            <template v-if="storeCustom"> · 第三方</template>
            <template v-else-if="onlineMeta.localFallback"> · 本机目录</template>
            <template v-else-if="onlineMeta.refreshed"> · 已清缓存</template>
            <template v-else-if="onlineMeta.cached"> · 缓存</template>
            <template v-if="onlineMeta.stale"> · 离线缓存</template>
            <template v-if="onlinePlugins.length"> · {{ onlinePlugins.length }} 项</template>
          </template>
        </span>
      </div>

      <!-- 已有目录数据时不要挡「均已安装」空态；仅首次无数据才显示拉取中 -->
      <div v-if="onlineLoading && !online" class="empty">正在拉取插件目录…</div>
      <p v-else-if="onlineError" class="banner error soft">{{ onlineError }}</p>
      <div v-else-if="!onlinePlugins.length" class="empty">
        {{ onlineCatalogTotal
          ? '目录中的插件均已在本机安装（有新版本时会出现在此处）'
          : (storeCustom
            ? '第三方商店目录暂无条目（请检查商店地址或点刷新）'
            : '在线目录暂无条目（若刚推送 GitHub，点刷新；或确认本机 plugin-packs/catalog.json 已有插件）') }}
      </div>
      <ul v-else class="plugin-list">
        <li v-for="p in onlinePlugins" :key="'online-' + p.id" class="plugin-card card">
          <div class="plugin-main">
            <div class="plugin-title-row">
              <h4>{{ p.name }}</h4>
              <span v-if="p.badge" class="badge" :data-kind="badgeKind(p)">{{ p.badge }}</span>
              <span v-if="p.enabled" class="badge on">已启用</span>
              <span v-else-if="p.installed" class="badge">已安装</span>
              <span v-if="p.updateAvailable" class="badge warn">可更新</span>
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
              <p class="text-muted tip">官方不可改删。GitHub 走加速、其它直连；添加/改地址时会校验 catalog.json 是否规范。</p>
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
              :data-active="s.id === activeStoreId ? 'true' : 'false'"
            >
              <button
                type="button"
                class="store-select"
                :disabled="storeBusy || s.id === activeStoreId || !isAdmin"
                :title="!isAdmin ? '仅管理员可切换商店' : (s.id === activeStoreId ? '当前商店' : '切换到此商店')"
                @click="switchStore(s)"
              >
                <span class="store-radio" :data-on="s.id === activeStoreId ? 'true' : 'false'" />
                <span class="store-entry-main">
                  <span class="store-entry-name">
                    {{ s.name }}
                    <span v-if="s.builtin" class="badge" data-kind="preset">官方</span>
                    <span v-if="s.github" class="badge" data-kind="sources">GitHub 加速</span>
                    <span v-else class="badge">直连</span>
                    <span v-if="s.id === activeStoreId" class="badge on">当前</span>
                  </span>
                  <span class="store-entry-url text-muted">{{ s.url }}</span>
                </span>
              </button>
              <div v-if="isAdmin && !s.builtin" class="store-entry-actions">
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
              <span class="tip">须为规范 catalog.json（含 plugins 数组即可，可为空）。GitHub 走加速，其它直连。</span>
            </label>
            <div class="store-form-actions">
              <button type="button" class="btn-primary btn-sm" :disabled="storeBusy || !storeFormUrl.trim()" @click="submitStoreForm">
                {{ storeBusy ? '校验中…' : (storeFormMode === 'edit' ? '保存' : '添加并切换') }}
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
const activeStoreId = ref('official')
const activeStoreName = ref('官方商店')
const storeUrl = ref(DEFAULT_FALLBACK_STORE)
const storeCustom = ref(false)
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
  storeModalOpen.value = true
  await reloadStoreInfo()
  await nextTick()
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
  window.removeEventListener('keydown', onStoreModalKeydown)
})

function applyStoreInfo(info) {
  if (!info || typeof info !== 'object') return
  const list = Array.isArray(info.stores) ? info.stores : []
  storeList.value = list.length
    ? list
    : [{ id: 'official', name: '官方商店', url: DEFAULT_FALLBACK_STORE, builtin: true }]
  activeStoreId.value = String(info.activeId || info.storeId || 'official')
  activeStoreName.value = String(info.name || info.storeName || '官方商店')
  storeUrl.value = String(info.url || info.storeUrl || DEFAULT_FALLBACK_STORE).trim()
  storeCustom.value = Boolean(info.custom ?? info.storeCustom)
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
/** 在线目录：已装本机的隐藏；仅「可更新」仍露出 */
const onlinePlugins = computed(() => {
  const list = online.value?.plugins || []
  const localIds = new Set(plugins.value.map((p) => p.id).filter(Boolean))
  return list.filter((p) => {
    const installed = Boolean(p.installed) || localIds.has(p.id)
    if (!installed) return true
    return Boolean(p.updateAvailable)
  })
})
/** 模板勿写 online.value：ref 已自动解包，null 时读 .value 会抛错并打挂整站路由 */
const onlineCatalogTotal = computed(() => (online.value?.plugins || []).length)
const onlineMeta = computed(() => {
  if (!online.value) return null
  return {
    updatedAt: online.value.updatedAt || '',
    cached: Boolean(online.value.cached),
    stale: Boolean(online.value.stale),
    localFallback: Boolean(online.value.localFallback),
    refreshed: Boolean(online.value.refreshed),
  }
})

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
  loading.value = true
  try {
    const res = await api.plugins.list()
    catalog.value = res?.data || res
  } catch (e) {
    error.value = formatUserError(e, '加载本机插件失败')
  } finally {
    loading.value = false
  }
}

async function reloadOnline(force = false) {
  onlineLoading.value = true
  onlineError.value = ''
  try {
    const res = await api.plugins.online({ refresh: force })
    const data = res?.data || res
    online.value = data
    syncPluginUpdatesFromCatalog(data)
    if (data?.stores || data?.storeUrl) applyStoreInfo(data)
  } catch (e) {
    onlineError.value = formatUserError(e, '获取在线插件列表失败（请检查网络或稍后重试）')
  } finally {
    onlineLoading.value = false
  }
}

async function reloadStoreInfo() {
  try {
    const res = await api.plugins.storeCatalog()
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
  if (!isAdmin.value || storeBusy.value) return
  const url = String(storeFormUrl.value || '').trim()
  if (!url) return
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const payload = {
      name: String(storeFormName.value || '').trim(),
      url,
    }
    const res = storeFormMode.value === 'edit'
      ? await api.plugins.updateStoreCatalog(storeFormId.value, payload)
      : await api.plugins.addStoreCatalog(payload)
    const editing = storeFormMode.value === 'edit'
    const data = res?.data || res
    applyStoreInfo(data)
    closeStoreForm()
    const v = data?.validation
    const countTip = v?.validCount != null ? `（可用插件 ${v.validCount} 项）` : ''
    notice.value = editing ? `商店已更新${countTip}` : `已添加并切换到该商店${countTip}`
    await reloadOnline(true)
  } catch (e) {
    error.value = formatUserError(e, storeFormMode.value === 'edit' ? '修改商店失败' : '添加商店失败')
  } finally {
    storeBusy.value = false
  }
}

async function switchStore(s) {
  if (!s?.id || s.id === activeStoreId.value || storeBusy.value) return
  if (!isAdmin.value) {
    error.value = '仅管理员可切换商店'
    return
  }
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const res = await api.plugins.setActiveStoreCatalog(s.id)
    applyStoreInfo(res?.data || res)
    notice.value = `已切换到「${s.name || '商店'}」`
    await reloadOnline(true)
  } catch (e) {
    error.value = formatUserError(e, '切换商店失败')
  } finally {
    storeBusy.value = false
  }
}

async function removeStore(s) {
  if (!isAdmin.value || !s?.id || s.builtin || storeBusy.value) return
  if (!confirm(`确定删除商店「${s.name}」？`)) return
  storeBusy.value = true
  error.value = ''
  notice.value = ''
  try {
    const wasActive = s.id === activeStoreId.value
    const res = await api.plugins.removeStoreCatalog(s.id)
    applyStoreInfo(res?.data || res)
    notice.value = `已删除「${s.name}」`
    closeStoreForm()
    if (wasActive) await reloadOnline(true)
  } catch (e) {
    error.value = formatUserError(e, '删除商店失败')
  } finally {
    storeBusy.value = false
  }
}

async function reloadAll() {
  error.value = ''
  notice.value = ''
  await Promise.all([reloadLocal(), reloadOnline(true), loadPluginUi({ force: true })])
}

async function applyCatalog(res) {
  catalog.value = res?.data || res
  await loadPluginUi({ force: true })
}

async function enable(p) {
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.enable(p.id))
    notice.value = `已启用「${p.name}」`
  } catch (e) {
    error.value = formatUserError(e, '启用失败')
  } finally {
    busyId.value = ''
  }
  reloadOnline(false).catch(() => {})
}

async function disable(p) {
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.disable(p.id))
    notice.value = `已停用「${p.name}」`
  } catch (e) {
    error.value = formatUserError(e, '停用失败')
  } finally {
    busyId.value = ''
  }
  reloadOnline(false).catch(() => {})
}

async function changeAccess(p, nextAccess) {
  const value = String(nextAccess || '').trim()
  if (!value || busyId.value === p.id) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.setAccess(p.id, value))
    const label = value === 'default'
      ? `恢复默认（${accessLabel(p.defaultAccess)}）`
      : accessLabel(value)
    notice.value = `已更新「${p.name}」访问权限：${label}`
  } catch (e) {
    error.value = formatUserError(e, '更新访问权限失败')
    await reloadLocal().catch(() => {})
  } finally {
    busyId.value = ''
  }
}

async function enableLocal(p) {
  await enable({ id: p.id, name: p.name })
}

async function disableLocal(p) {
  await disable({ id: p.id, name: p.name })
}

async function uninstall(p) {
  if (!confirm(`确定卸载「${p.name}」？预置插件不可卸载。`)) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.uninstall(p.id))
    notice.value = `已卸载「${p.name}」`
  } catch (e) {
    error.value = formatUserError(e, '卸载失败')
  } finally {
    busyId.value = ''
  }
  reloadOnline(false).catch(() => {})
}

async function installOnline(p) {
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.installOnline({
      id: p.id,
      zipUrl: p.zipUrlOrigin || p.zipUrl,
      zipUrls: p.zipUrls,
    }))
    notice.value = p.updateAvailable ? `已更新并启用「${p.name}」` : `已安装并启用「${p.name}」`
  } catch (e) {
    error.value = formatUserError(e, '在线安装失败')
  } finally {
    busyId.value = ''
  }
  reloadOnline(true).catch(() => {})
}

async function onImport(ev) {
  const input = ev.target
  const file = input?.files?.[0]
  if (input) input.value = ''
  if (!file) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.importZip(file))
    notice.value = '插件已导入并启用'
  } catch (e) {
    error.value = formatUserError(e, '导入失败')
  } finally {
    busy.value = false
  }
  // 目录刷新独立进行，失败/超时不再挡住再次导入
  reloadOnline(false).catch(() => {})
}

onMounted(async () => {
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
  background: color-mix(in srgb, #e11 12%, transparent);
  color: #c44;
}
.banner.error.soft {
  margin-top: 0;
}
.banner.ok {
  background: color-mix(in srgb, #1a8 12%, transparent);
  color: var(--text, #333);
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
  color: var(--text-muted, #888);
  margin-right: 4px;
}
.cap-chip {
  font-size: 0.75rem;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-2, rgba(127, 127, 127, 0.12));
}
.plugin-section {
  margin-bottom: 28px;
}
.section-head {
  display: flex;
  align-items: baseline;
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
  border-radius: 12px;
  background: var(--surface, #1c1c1c);
  color: var(--text, #eee);
  border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.35);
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
  gap: 8px;
  align-items: stretch;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.25));
}
.store-entry[data-active='true'] {
  border-color: color-mix(in srgb, var(--accent, #6a4) 45%, transparent);
  background: color-mix(in srgb, var(--accent, #6a4) 8%, transparent);
}
.store-select {
  flex: 1 1 220px;
  display: flex;
  gap: 10px;
  align-items: flex-start;
  text-align: left;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0;
  min-width: 0;
}
.store-select:disabled {
  cursor: default;
}
.store-radio {
  width: 14px;
  height: 14px;
  margin-top: 3px;
  border-radius: 50%;
  border: 2px solid var(--text-muted, #888);
  flex-shrink: 0;
}
.store-radio[data-on='true'] {
  border-color: var(--accent, #6a4);
  box-shadow: inset 0 0 0 3px var(--accent, #6a4);
}
.store-entry-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.store-entry-name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 0.9rem;
  font-weight: 600;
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
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.25));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.store-form-title {
  font-size: 0.85rem;
  font-weight: 600;
}
.store-form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 0.8rem;
  color: var(--text-muted, #888);
}
.store-url-input {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
  background: var(--surface, transparent);
  color: var(--text, inherit);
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
  border-radius: 999px;
  background: var(--surface-2, rgba(127, 127, 127, 0.15));
}
.badge[data-kind='preset'] {
  background: color-mix(in srgb, var(--accent, #6a4) 22%, transparent);
}
.badge[data-kind='sources'] {
  background: color-mix(in srgb, #888 22%, transparent);
}
.badge.on {
  background: color-mix(in srgb, #1a8 25%, transparent);
}
.badge.warn {
  background: color-mix(in srgb, #c80 28%, transparent);
}
.badge.admin-only {
  background: color-mix(in srgb, #c84b31 24%, transparent);
  color: var(--text, inherit);
}
.badge.override {
  background: color-mix(in srgb, var(--accent, #6a4) 18%, transparent);
  color: var(--text, inherit);
}
.plugin-desc {
  margin: 0 0 8px;
  font-size: 0.9rem;
  line-height: 1.45;
  color: var(--text-muted, #666);
}
.plugin-meta {
  margin: 0;
  font-size: 0.8rem;
  color: var(--text-muted, #888);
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
  color: var(--text-muted, #888);
}
.access-control :deep(.app-select) {
  width: 100%;
}
.linkish {
  text-align: center;
  text-decoration: none;
}
.danger {
  color: #c44;
}
.tip {
  font-size: 0.8rem;
  margin: 0;
}
.empty {
  padding: 24px;
  color: var(--text-muted, #888);
}
.text-muted {
  color: var(--text-muted, #888);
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
