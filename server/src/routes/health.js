import { Router } from 'express';

export default function healthRouter(version) {
  const router = Router();
  router.get('/', (req, res) => {
    res.ok({ uptime: Math.round(process.uptime() * 10) / 10, version });
  });
  return router;
}
