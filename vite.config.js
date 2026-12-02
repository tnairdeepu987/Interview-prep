import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// GitHub Pages project sites live at https://<user>.github.io/<repo>/, so the
// build needs that sub-path as its base. The deploy workflow sets VITE_BASE.
// Locally (and for root-domain hosts) it falls back to './'.
const base = process.env.VITE_BASE ?? './'

export default defineConfig({
  base,
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // The whole question bank is bundled, so a full precache makes the app
      // work offline — the point of installing it for study on a commute.
      workbox: {
        globPatterns: ['**/*.{js,css,html,png,svg,woff2}'],
        // The JS bundle is over the 2 MiB default because all content is inlined.
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
      },
      includeAssets: ['apple-touch-icon.png'],
      manifest: {
        name: '.NET Interview Prep',
        short_name: 'NET Prep',
        description:
          'Study .NET, .NET Core, Web API, Azure, SQL Server and PostgreSQL interview questions with in-depth answers and code examples.',
        theme_color: '#0e1116',
        background_color: '#0e1116',
        display: 'standalone',
        orientation: 'any',
        // Relative so the manifest works under a repo sub-path
        start_url: '.',
        scope: '.',
        categories: ['education', 'productivity'],
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      devOptions: { enabled: false },
    }),
  ],
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // Split the heavy, rarely-changing libraries out of the app chunk so a
        // content edit doesn't invalidate the whole precache on every deploy.
        manualChunks: {
          vendor: ['react', 'react-dom'],
          markdown: ['marked', 'marked-highlight', 'highlight.js'],
        },
      },
    },
  },
})
