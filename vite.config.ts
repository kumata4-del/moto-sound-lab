import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  build: {
    outDir: 'docs',
    emptyOutDir: true,
    // iOS 15.4 で止まった iPhone でも開けるようにする
    target: ['es2022', 'safari15.4'],
    // AudioWorklet は data: URL を読めないブラウザがあるので、必ずファイルとして出す
    assetsInlineLimit: 0,
  },
  worker: { format: 'es' },
})
