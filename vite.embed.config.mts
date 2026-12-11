import { defineConfig, type Plugin } from 'vite'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// The embed worker (public site's embed/dicompare-worker.js) for third-party
// tools (QSMbly, qsmxt web): a classic-worker script with dicompare's WASM
// glue and rules host bundled in, plus the WASM file next to it, named by its
// content hash so a cached worker never pairs with a different WASM.
// Run after the main build (it adds to dist/embed/, next to the controller
// and report renderer copied from public/embed/): `npm run build` does both.

const wasmPath = resolve(__dirname, 'src/wasm/dicompare/dicompare_bg.wasm')
const wasm = readFileSync(wasmPath)
const wasmFile = `dicompare_bg.${createHash('sha256').update(wasm).digest('hex').slice(0, 12)}.wasm`
const builtFrom = readFileSync(resolve(__dirname, 'src/wasm/dicompare/BUILT_FROM'), 'utf8')
const commit = (builtFrom.match(/([0-9a-f]{7,40})\s*$/) || [])[1] || 'unknown'

function embedWasm(): Plugin {
  return {
    name: 'dicompare-embed-wasm',
    enforce: 'pre',
    // The worker always passes the WASM URL to init(); drop the glue's
    // default (relative to import.meta.url, which a blob worker does not
    // have) so the WASM is not inlined into the script.
    transform(code, id) {
      if (!id.endsWith('/wasm/dicompare/dicompare.js')) return null
      const from = "new URL('dicompare_bg.wasm', import.meta.url)"
      if (!code.includes(from)) this.error('dicompare-embed-wasm: WASM URL default not found in the glue')
      return { code: code.replace(from, 'undefined'), map: null }
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: wasmFile, source: wasm })
    },
  }
}

export default defineConfig({
  publicDir: false,
  plugins: [embedWasm()],
  define: {
    __DICOMPARE_WASM_FILE__: JSON.stringify(wasmFile),
    __DICOMPARE_WASM_COMMIT__: JSON.stringify(commit),
  },
  build: {
    outDir: 'dist/embed',
    emptyOutDir: false,
    sourcemap: false,
    lib: {
      entry: resolve(__dirname, 'src/embed/dicompare-worker.ts'),
      formats: ['iife'],
      name: 'dicompareEmbedWorker',
      fileName: () => 'dicompare-worker.js',
    },
  },
})
