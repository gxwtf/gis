import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** 构建基路径可配：GIS_BASE=/gis/ pnpm build */
const base = process.env.GIS_BASE || '/';

/**
 * 把 node_modules/cesium/Build/Cesium/{Assets,ThirdParty,Widgets,Workers}
 * 拷到 dist/cesium/，配合 window.CESIUM_BASE_URL = BASE_URL + 'cesium/'
 */
function cesiumStaticAssets(): Plugin {
  const dirs = ['Assets', 'ThirdParty', 'Widgets', 'Workers'];
  const outDir = process.env.GIS_OUT_DIR || 'dist';
  return {
    name: 'gx-cesium-assets',
    apply: 'build',
    closeBundle() {
      const src = resolve('node_modules/cesium/Build/Cesium');
      const dest = resolve(outDir, 'cesium');
      if (!existsSync(src)) {
        this.error(`找不到 Cesium 静态资源目录：${src}`);
        return;
      }
      mkdirSync(dest, { recursive: true });
      for (const d of dirs) {
        cpSync(resolve(src, d), resolve(dest, d), { recursive: true });
      }
      this.info(`Cesium 静态资源已拷贝到 dist/cesium/`);
    },
  };
}

export default defineConfig({
  base,
  plugins: [react(), cesiumStaticAssets()],
  build: {
    outDir: process.env.GIS_OUT_DIR || 'dist',
    emptyOutDir: true,
    target: 'es2020',
    chunkSizeWarningLimit: 9000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/cesium')) return 'cesium';
          if (id.includes('node_modules/react')) return 'react';
        },
      },
    },
  },
});
