import { defineConfig } from 'vite'

// V8 can compile the first-contact solvers off the main thread while
// receiving them. Keep lazy feature loading; don't prime by running a hit.
const eager = '//# allFunctionsCalledOnLoad\n'
const solver = (id: string) => id.includes('/src/sim/') && id.endsWith('.ts')

export default defineConfig({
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
        '*.{crt,pem}',
        '**/.git/**',
        '**/.private/**',
        '**/.study/**',
        '**/reference.mp4',
      ],
    },
    watch: { ignored: ['**/.private/**', '**/.study/**', '**/captures/**'] },
  },
  build: {
    target: 'es2023',
    modulePreload: { polyfill: false },
    rollupOptions: {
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
