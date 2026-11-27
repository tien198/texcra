import { defineConfig } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import { paraglideVitePlugin } from '@inlang/paraglide-js'

import { tanstackStart } from '@tanstack/react-start/plugin/vite'

import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { nitro } from 'nitro/vite'

const config = defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [
    devtools(),
    paraglideVitePlugin({
      project: './project.inlang',
      outdir: './src/paraglide',
      strategy: ['url', 'baseLocale'],
    }),
    nitro({
      rollupConfig: { external: [/^@sentry\//] },
      // Keep Nitro as the adapter for both Cloudflare and future Node.js deployments.
      preset: process.env.NITRO_PRESET || 'cloudflare-module',
      cloudflare: { deployConfig: false },
    }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
  server: {
    open: 'http://localhost:3000/admin/posts/1',
    port: 3000,
  },
})

export default config
