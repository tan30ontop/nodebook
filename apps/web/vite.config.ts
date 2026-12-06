import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

/**
 * Vite 配置。
 *
 * 产物是纯静态文件（dist/），断网环境由 nginx 直接 serve。
 * API 走同源反代 —— dev 用 Vite 的 proxy，生产用 nginx 的 proxy_pass：
 * 两边都让浏览器只看见一个 origin，于是 cookie / CORS / 相对路径全部不用改。
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  server: {
    port: 5173,
    proxy: {
      // 后端在 3001；前端所有 /api/* 请求都转过去
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // 断网环境不需要 source map，且它会泄露源码结构
    sourcemap: false,
    // 目标设 esnext：本项目只在自控的现代浏览器里跑（断网单机场景，浏览器版本可控）。
    // 设成旧目标（chrome87 等）时，esbuild 需要把解构降级成 ES5 写法，
    // 而当前 esbuild 版本对这一转换支持不完整，会直接报
    // `Transforming destructuring to the configured target environment is not supported yet`。
    // 改成 esnext 后不做任何语法降级，产物原样保留现代语法。
    target: 'esnext',
  },
});
