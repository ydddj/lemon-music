<template>
  <div class="plugin-page-host" :class="{ 'is-fixed': contentFixed }">
    <div v-if="loadError" class="state error">
      <p>{{ loadError }}</p>
      <router-link class="btn-primary btn-sm" to="/plugins">去插件商店</router-link>
    </div>
    <div v-else-if="!PageComp" class="state">加载插件页面…</div>
    <component :is="PageComp" v-else />
  </div>
</template>

<script setup>
defineOptions({ name: 'PluginPageHost' })
import { computed, onBeforeUnmount, shallowRef, watch } from 'vue'
import * as Vue from 'vue'
import { useRoute, useRouter } from 'vue-router'
import * as VueFull from 'vue/dist/vue.esm-bundler.js'
import CoverArt from '../components/CoverArt.vue'
import ListPager from '../components/ListPager.vue'
import { apiRequest } from '../api.js'
import { pauseLocalPlayback } from '../stores/player.js'
import { withBase } from '../utils/appBase.js'

const props = defineProps({
  pluginId: { type: String, required: true },
  entry: { type: String, required: true },
  contentFixed: { type: Boolean, default: false },
  styleEntry: { type: String, default: 'mv.css' },
})

const route = useRoute()
const router = useRouter()
const PageComp = shallowRef(null)
const loadError = shallowRef('')
let styleEl = null
let loadSeq = 0
let unmounted = false

const assetBase = computed(() => withBase(`/api/plugins/assets/${encodeURIComponent(props.pluginId)}/`))

function assetUrl(rel) {
  const clean = String(rel || '').replace(/^\/+/, '')
  // 仅缓存破坏；会话令牌走 cookie / Authorization，不再拼进查询串
  const qs = new URLSearchParams({ t: String(Date.now()) })
  return `${assetBase.value}${clean}?${qs.toString()}`
}

function ensureStyles() {
  // 默认 mv.css：资源路由会回退到插件 web/ 目录
  const href = assetUrl(props.styleEntry || 'mv.css')
  if (!styleEl) {
    styleEl = document.createElement('link')
    styleEl.rel = 'stylesheet'
    styleEl.dataset.pluginStyle = props.pluginId
    document.head.appendChild(styleEl)
  }
  styleEl.href = href
}

async function loadPage() {
  const seq = ++loadSeq
  loadError.value = ''
  PageComp.value = null
  try {
    ensureStyles()
    const url = assetUrl(props.entry)
    const mod = await import(/* @vite-ignore */ url)
    if (unmounted || seq !== loadSeq) return
    if (typeof mod.definePage !== 'function') {
      throw new Error('插件页面未导出 definePage')
    }
    const compile = VueFull.compile || ((tpl) => {
      throw new Error('当前环境无法编译插件模板')
    })
    const page = mod.definePage(Vue, {
      request: apiRequest,
      route,
      router,
      CoverArt,
      ListPager,
      pauseLocalPlayback,
      compile,
    })
    if (unmounted || seq !== loadSeq) return
    PageComp.value = page
  } catch (e) {
    if (unmounted || seq !== loadSeq) return
    loadError.value = e?.message || '加载插件页面失败'
  }
}

watch(() => [props.pluginId, props.entry], () => {
  loadPage()
}, { immediate: true })

onBeforeUnmount(() => {
  unmounted = true
  loadSeq += 1
  if (styleEl?.parentNode) styleEl.parentNode.removeChild(styleEl)
  styleEl = null
})
</script>

<style scoped>
.plugin-page-host { min-width: 0; }
.plugin-page-host.is-fixed {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.plugin-page-host.is-fixed > :deep(.mv-player-page) {
  flex: 1;
  min-height: 0;
}
.state {
  text-align: center;
  padding: 48px 16px;
  color: var(--text-muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
}
.state.error { color: var(--error); }
</style>
