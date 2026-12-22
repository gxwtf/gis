// GET /api/ion-token —— 仅当 CESIUM_ION_TOKEN 存在时可用。
// token 是 Cesium 设计上的客户端凭据，允许下发；建议在 Cesium Ion 后台限制 allowed URLs。
import { Router } from 'express';

export default function ionTokenRouter() {
  const router = Router();
  router.get('/', (req, res) => {
    const token = process.env.CESIUM_ION_TOKEN;
    res.setHeader('Cache-Control', 'no-store');
    if (!token || !String(token).trim()) {
      return res.fail(404, 'NOT_CONFIGURED', '未配置 CESIUM_ION_TOKEN，地形与 3D 建筑不可用');
    }
    return res.ok({ token: String(token).trim() });
  });
  return router;
}
