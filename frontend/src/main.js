import { createApp } from 'vue'
import { createHead } from '@unhead/vue/client'

// Tailwind（awesome-ui 组件依赖）——在 Naive UI 组件样式前引入，避免覆盖冲突
import './tailwind.css'
import './styles/workspace.css'

import App from './App.vue'
import router from './router'
import i18n from './i18n'
import { registerLocaleGetter, registerLoginRedirect } from './api'

registerLocaleGetter(() => i18n.global.locale.value)
registerLoginRedirect((target) => router.push(target))

const head = createHead()
const app = createApp(App)
app.use(i18n)
app.use(router)
app.use(head)
app.mount('#app')
