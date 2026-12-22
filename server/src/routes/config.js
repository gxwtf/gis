// GET /api/config —— 前端启动时读取的公开配置。只回布尔，绝不回 token。
import { Router } from 'express';

const truthy = (v) => v === '1' || v === 'true' || v === 'yes' || v === 'on';

export default function configRouter(version) {
  const router = Router();
  router.get('/', (req, res) => {
    const token = process.env.CESIUM_ION_TOKEN;
    res.setHeader('Cache-Control', 'no-store');
    res.ok({
      ionTokenPresent: Boolean(token && String(token).trim()),
      terrainEnabled: truthy(String(process.env.GIS_TERRAIN ?? '').toLowerCase()),
      buildingsEnabled: truthy(String(process.env.GIS_BUILDINGS ?? '').toLowerCase()),
      version,
    });
  });
  return router;
}
