import express from 'express';
import compression from 'compression';

import healthRouter from './routes/health.js';
import weatherRouter from './routes/weather.js';
import radarRouter from './routes/radar.js';
import satelliteRouter from './routes/satellite.js';
import precipRouter from './routes/precip.js';
import geocodeRouter from './routes/geocode.js';
import reverseRouter from './routes/reverse.js';
import basemapsRouter from './routes/basemaps.js';
import bordersRouter from './routes/borders.js';
import configRouter from './routes/config.js';
import ionTokenRouter from './routes/ion-token.js';
import fieldRouter from './routes/field.js';
import layersRouter from './routes/layers.js';
import cityRouter from './routes/city.js';
import climateRouter from './routes/climate.js';
import contoursRouter from './routes/contours.js';

const PORT = Number(process.env.PORT) || 3030;
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = '1.7.0';
const RATE_LIMIT = 60; // 每分钟每 IP
const RATE_WINDOW_MS = 60 * 1000;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

app.use(compression({ threshold: 1024 }));

// ---- 请求计时 + JSON lines 访问日志 ----
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.locals.startedAt = started;
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const line = {
      ts: new Date().toISOString(),
      level: 'info',
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms: Math.round(ms * 10) / 10,
      cached: Boolean(res.locals.cached),
      stale: Boolean(res.locals.stale),
      ip: req.ip,
    };
    process.stdout.write(`${JSON.stringify(line)}\n`);
  });
  next();
});

// ---- CORS：公开数据，全部放开 ----
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Accept');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ---- 限流：内存令牌桶（固定窗口计数） ----
const buckets = new Map();
function rateLimit(req, res, next) {
  // 等高线瓦片由浏览器按视口批量请求（一次几十块），不计入普通 API 限流
  if (String(req.originalUrl || '').startsWith('/api/contours/')) return next();
  const now = Date.now();
  const ip = req.ip || 'unknown';
  let b = buckets.get(ip);
  if (!b || now > b.resetAt) {
    b = { count: 0, resetAt: now + RATE_WINDOW_MS };
    buckets.set(ip, b);
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
    }
  }
  b.count += 1;
  if (b.count > RATE_LIMIT) {
    res.setHeader('Retry-After', String(Math.ceil((b.resetAt - now) / 1000)));
    return res.status(429).json({
      ok: false,
      error: { code: 'RATE_LIMITED', message: `请求过于频繁，限制 ${RATE_LIMIT} 次/分钟` },
      ts: Math.floor(now / 1000),
    });
  }
  next();
}
app.use('/api', rateLimit);

// ---- 统一信封 helper ----
app.use((req, res, next) => {
  res.ok = (data, opts = {}) => {
    const cached = Boolean(opts.cached);
    const stale = Boolean(opts.stale);
    res.locals.cached = cached;
    res.locals.stale = stale;
    return res.json({
      ok: true,
      data,
      ts: Math.floor(Date.now() / 1000),
      cached,
      stale,
    });
  };
  res.fail = (status, code, message) => {
    res.locals.cached = false;
    return res.status(status).json({
      ok: false,
      error: { code, message },
      ts: Math.floor(Date.now() / 1000),
    });
  };
  next();
});

// ---- 路由 ----
app.use('/api/health', healthRouter(VERSION));
app.use('/api/weather', weatherRouter);
app.use('/api/radar', radarRouter);
app.use('/api/satellite', satelliteRouter);
app.use('/api/precip', precipRouter);
app.use('/api/geocode', geocodeRouter);
app.use('/api/reverse', reverseRouter);
app.use('/api/basemaps', basemapsRouter);
app.use('/api/borders', bordersRouter);
app.use('/api/config', configRouter(VERSION));
app.use('/api/ion-token', ionTokenRouter());
app.use('/api/field', fieldRouter);
app.use('/api/layers', layersRouter);
app.use('/api/city', cityRouter);
app.use('/api/climate', climateRouter);
app.use('/api/contours', contoursRouter);

app.use((req, res) => res.fail(404, 'NOT_FOUND', `接口不存在: ${req.method} ${req.path}`));

// ---- 错误兜底 ----
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const name = err?.name;
  if (name === 'UpstreamError' || err?.status === 502) {
    return res.fail(502, 'UPSTREAM_FAILED', err.message || '上游服务不可用');
  }
  console.error(JSON.stringify({ level: 'error', msg: err?.message, stack: err?.stack }));
  if (res.headersSent) return;
  res.fail(500, 'INTERNAL_ERROR', '服务器内部错误');
});

const server = app.listen(PORT, HOST, () => {
  console.log(JSON.stringify({
    level: 'info', ts: new Date().toISOString(), msg: 'gx-gis server started', host: HOST, port: PORT, version: VERSION,
  }));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(JSON.stringify({ level: 'info', msg: `received ${sig}, shutting down` }));
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
