import { fileURLToPath, URL } from 'node:url'

import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import AutoImport from 'unplugin-auto-import/vite'
import Components from 'unplugin-vue-components/vite'
import { NaiveUiResolver } from 'unplugin-vue-components/resolvers'
import wasm from "vite-plugin-wasm";

// https://vitejs.dev/config/
export default defineConfig({
  build: {
    outDir: './dist',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('@wangeditor')) return 'vendor-editor';
            if (id.includes('naive-ui')) return 'vendor-naive-ui';
            if (id.includes('mail-parser-wasm')) return 'vendor-mail-parser-wasm';
            if (id.includes('postal-mime')) return 'vendor-postal-mime';
            if (id.includes('highlight.js') || id.includes('marked') || id.includes('dompurify')) return 'vendor-markdown';
            if (id.includes('/vue/') || id.includes('\\vue\\') || id.includes('vue-router') || id.includes('vue-i18n') || id.includes('@vueuse')) {
              return 'vendor-vue';
            }
          }
        }
      }
    }
  },
  // 本地 dev 直连本地 Worker（wrangler dev 默认 8787）。前后端分离：生产走 VITE_API_BASE 跨域直连，
  // dev 这里用同源 proxy 避免 CORS 干扰本地联调。wrangler dev 请用 `--local` 以复用本地 D1/KV。
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/open_api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/user_api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/admin': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/telegram': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/external': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
  plugins: [
    tailwindcss(),
    vue(),
    wasm(),
    AutoImport({
      imports: [
        'vue',
        {
          'naive-ui': [
            'useMessage',
            'useNotification',
            'NButton',
            'NPopconfirm',
            'NIcon',
          ]
        }
      ]
    }),
    Components({
      resolvers: [NaiveUiResolver()]
    }),
    VitePWA({
      // Keep the explicit no-PWA build usable for Pages/tag variants.
      disable: process.env.VITE_PWA_DISABLED === 'true',
      registerType: 'autoUpdate',
      devOptions: {
        enabled: false
      },
      workbox: {
        disableDevLogs: true,
        globPatterns: [],
        runtimeCaching: [],
        navigateFallback: null,
        cleanupOutdatedCaches: true,
      },
      manifest: {
        name: 'One Mail',
        short_name: 'One Mail',
        description: 'Every inbox. One calm space.',
        theme_color: '#f7f8f5',
        background_color: '#f7f8f5',
        icons: [
          {
            src: '/logo.png',
            sizes: '192x192',
            type: 'image/png'
          }
        ]
      }
    })
  ],
  // Vitest shares this config. plugin-vue compiles <img src="/logo.png"> into
  // `import '/logo.png'` (includeAbsolute defaults to true outside devServer),
  // and vitest's module runner turns that id into the file URL file:///logo.png,
  // which createRequire rejects on Windows (no drive letter). Map the public
  // asset to its real path so both platforms resolve it.
  test: {
    alias: {
      '/logo.png': fileURLToPath(new URL('./public/logo.png', import.meta.url)),
    },
  },
  resolve: {
    alias: [
      {
        find: '@',
        replacement: fileURLToPath(new URL('./src', import.meta.url))
      }
    ]
  },
  define: {
    'import.meta.env.PACKAGE_VERSION': JSON.stringify(process.env.npm_package_version),
  }
})
