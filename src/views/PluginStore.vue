<template>
  <div class="plugin-store-page">
    <header class="page-head">
      <div>
        <h2>插件商店</h2>
        <p class="page-desc">
          浏览并管理扩展能力：官方预置可一键启用；亦可从 GitHub 在线目录安装，或本地导入 zip。
        </p>
      </div>
      <div class="head-actions">
        <a class="btn-ghost btn-sm" :href="pluginDocUrl" target="_blank" rel="noopener">插件文档</a>
        <button type="button" class="btn-ghost btn-sm" :disabled="loading || onlineLoading" @click="reloadAll">
          刷新
        </button>
        <label v-if="isAdmin" class="btn-primary btn-sm import-btn">
          导入 zip
          <input type="file" accept=".zip,application/zip" hidden :disabled="busy" @change="onImport" />
        </label>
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
        <span v-if="onlineMeta" class="section-meta text-muted">
          <template v-if="onlineMeta.updatedAt">更新于 {{ onlineMeta.updatedAt }}</template>
          <template v-if="onlineMeta.localFallback"> · 本机目录</template>
          <template v-else-if="onlineMeta.cached"> · 缓存</template>
          <template v-if="onlineMeta.stale"> · 离线缓存</template>
          <template v-if="onlinePlugins.length"> · {{ onlinePlugins.length }} 项</template>
        </span>
        <a class="section-meta" :href="onlineCatalogDocUrl" target="_blank" rel="noopener">catalog.json</a>
      </div>
      <div v-if="onlineLoading && !onlinePlugins.length" class="empty">正在拉取插件目录…</div>
      <p v-else-if="onlineError" class="banner error soft">{{ onlineError }}</p>
      <div v-else-if="!onlinePlugins.length" class="empty">
        {{ onlineCatalogTotal
          ? '目录中的插件均已在本机安装（有新版本时会出现在此处）'
          : '在线目录暂无条目（若刚推送 GitHub，点刷新；或确认本机 plugin-packs/catalog.json 已有插件）' }}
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
                :href="p.zipUrl"
                target="_blank"
                rel="noopener"
                :title="p.zipUrlOrigin || p.zipUrl"
              >加速下载</a>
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

    <ConfirmModal
      :open="Boolean(uninstallTarget)"
      title="卸载插件"
      :message="uninstallTarget ? `确定卸载「${uninstallTarget.name}」？` : ''"
      hint="预置插件不可卸载。卸载后需重新导入或从商店安装。"
      confirm-text="卸载"
      cancel-text="取消"
      danger
      :busy="Boolean(uninstallTarget && busyId === uninstallTarget.id)"
      busy-text="卸载中…"
      @cancel="closeUninstallConfirm"
      @confirm="confirmUninstall"
    />
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { api } from '../api.js'
import { REPO_URL } from '../constants/app.js'
import { isAdmin } from '../utils/auth.js'
import { formatUserError } from '../utils/userError.js'
import { loadPluginUi } from '../stores/pluginUi.js'
import ConfirmModal from '../components/ConfirmModal.vue'

defineOptions({ name: 'PluginStore' })

const pluginDocUrl = `${REPO_URL}/blob/main/docs/plugin-tutorial.md`
const onlineCatalogDocUrl = `${REPO_URL}/blob/main/plugin-packs/catalog.json`

const loading = ref(false)
const onlineLoading = ref(false)
const busy = ref(false)
const busyId = ref('')
const error = ref('')
const onlineError = ref('')
const notice = ref('')
const catalog = ref(null)
const online = ref(null)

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
  }
})

function badgeKind(p) {
  if (String(p.badge || '').includes('第三方') || String(p.id || '').startsWith('community.')) return 'sources'
  if (String(p.badge || '').includes('官方')) return 'preset'
  return 'import'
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
    online.value = res?.data || res
  } catch (e) {
    onlineError.value = formatUserError(e, '获取在线插件列表失败（请检查网络或稍后重试）')
  } finally {
    onlineLoading.value = false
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
    await reloadOnline(false)
  } catch (e) {
    error.value = formatUserError(e, '启用失败')
  } finally {
    busyId.value = ''
  }
}

async function disable(p) {
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.disable(p.id))
    notice.value = `已停用「${p.name}」`
    await reloadOnline(false)
  } catch (e) {
    error.value = formatUserError(e, '停用失败')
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

const uninstallTarget = ref(null)

function uninstall(p) {
  if (!p || p.bundled) return
  uninstallTarget.value = { id: p.id, name: p.name }
}

function closeUninstallConfirm() {
  if (uninstallTarget.value && busyId.value === uninstallTarget.value.id) return
  uninstallTarget.value = null
}

async function confirmUninstall() {
  const p = uninstallTarget.value
  if (!p) return
  busyId.value = p.id
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.uninstall(p.id))
    notice.value = `已卸载「${p.name}」`
    uninstallTarget.value = null
    await reloadOnline(false)
  } catch (e) {
    error.value = formatUserError(e, '卸载失败')
  } finally {
    busyId.value = ''
  }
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
    await reloadOnline(true)
  } catch (e) {
    error.value = formatUserError(e, '在线安装失败')
  } finally {
    busyId.value = ''
  }
}

async function onImport(ev) {
  const file = ev.target?.files?.[0]
  ev.target.value = ''
  if (!file) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await applyCatalog(await api.plugins.importZip(file))
    notice.value = '插件已导入并启用'
    await reloadOnline(false)
  } catch (e) {
    error.value = formatUserError(e, '导入失败')
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  await Promise.all([reloadLocal(), reloadOnline(false)])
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
.import-btn {
  cursor: pointer;
  display: inline-flex;
  align-items: center;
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
  min-width: 118px;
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
