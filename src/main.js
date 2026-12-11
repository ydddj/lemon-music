import { createApp } from 'vue'
import App from './App.vue'
import { router } from './router.js'
import { installPluginRouteGuard } from './stores/pluginUi.js'
import './styles/global.css'
import './utils/theme.js'
import { installAppTooltip } from './utils/tooltip.js'
import { registerServiceWorker } from './utils/pwa.js'
import { installRuntimeLog } from './utils/runtimeLog.js'

installRuntimeLog()
installAppTooltip()
registerServiceWorker()
installPluginRouteGuard()

// 飞牛选目录若被挂到 /app/lemon-music/app-auth/…，先跳到网关根 /app-auth/…
;(function redirectMisplacedAppAuth() {
  try {
    const path = String(window.location.pathname || '')
    const m = path.match(/^\/app\/[^/]+(\/app-auth\/.*)$/)
    if (!m) return
    // 应用直连端口没有飞牛系统页，留给 Vue 说明页处理
    if (String(window.location.port || '') === '7983') return
    window.location.replace(`${window.location.origin}${m[1]}${window.location.search || ''}`)
  } catch {}
})()

createApp(App).use(router).mount('#app')
