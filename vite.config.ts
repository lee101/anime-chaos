import { defineConfig } from 'vite'

// V8 can compile the first-contact solvers off the main thread while
// receiving them. Keep lazy feature loading; don't prime by running a hit.
const eager = '//# allFunctionsCalledOnLoad\n'
const solver = (id: string) => id.includes('/src/sim/') && id.endsWith('.ts')

export default defineConfig({
  base: './',
  envDir: false,
  envPrefix: [],
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  plugins: [
    {
      name: 'impact-compile-hint',
      enforce: 'post',
      apply: 'serve',
      transform(code, id) {
        if (solver(id)) return { code: eager + code, map: null }
      },
    },
    {
      name: 'impact-chunk-hint',
      renderChunk: {
        order: 'post',
        handler(code, chunk) {
          if (chunk.moduleIds.some(solver)) return { code: eager + code, map: null }
        },
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: {
      deny: [
        '.env',
        '.env.*',
        '**/*.{crt,pem,key,p12,pfx}',
        '**/.git/**',
        '**/.github/**',
        '**/aireport/**',
        '**/report/**',
        '**/tools/**',
        '**/.venv/**',
        '**/.private/**',
        '**/.study/**',
        '**/reference.mp4',
      ],
    },
    watch: {
      ignored: [
        '**/.private/**',
        '**/.study/**',
        '**/captures/**',
        '**/aireport/**',
        '**/report/**',
      ],
    },
  },
  build: {
    target: 'es2023',
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: { game: 'index.html', studio: 'studio.html' },
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (id.includes('/src/core/')) return 'engine'
          if (id.includes('/src/city/')) return 'coast'
        },
      },
    },
  },
})
