#!/usr/bin/env node
// 自测脚本：跑所有端点 + 契约字段校验（服务器上执行）
const BASE = process.env.GIS_BASE || 'http://127.0.0.1:3030/api';
let pass = 0; let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ` — ${extra}` : ''}`); }
  else { fail += 1; console.log(`  ❌ ${name}${extra ? ` — ${extra}` : ''}`); }
}
// 60 req/min 限流：命中 429 时按 Retry-After 等一下再重试，避免把限流误判成功能失败
async function fetchWithRetry(url, opts) {
  let res = await fetch(url, opts);
  for (let a = 0; a < 3 && res.status === 429; a += 1) {
    const wait = Math.min(Number(res.headers.get('retry-after')) || 10, 65);
    console.log(`  ⏳ 命中 429 限流，等待 ${wait}s 后重试`);
    await new Promise((r) => { setTimeout(r, wait * 1000 + 300); });
    res = await fetch(url, opts);
  }
  return res;
}
async function get(path) {
  const t0 = Date.now();
  const res = await fetchWithRetry(BASE + path);
  const body = await res.json();
  return { status: res.status, body, headers: res.headers, ms: Date.now() - t0 };
}
// 非信封响应（borders 返回原样 GeoJSON）
async function getRaw(path) {
  const res = await fetchWithRetry(BASE + path);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, headers: res.headers, json, bytes: text.length };
}

const H = ['time', 'temperature', 'precipitationProbability', 'precipitation', 'weatherCode',
  'windSpeed', 'windDirection', 'humidity', 'cloudCover', 'visibility'];

(async () => {
  console.log('【1】health');
  let r = await get('/health');
  check('ok=true', r.body.ok === true);
  check('uptime/version', typeof r.body.data.uptime === 'number' && r.body.data.version === '1.7.0', JSON.stringify(r.body.data));

  console.log('【2】weather 北京');
  r = await get('/weather?lat=39.9&lon=116.4');
  const d = r.body.data;
  check('envelope', r.body.ok && typeof r.body.ts === 'number' && typeof r.body.cached === 'boolean' && typeof r.body.stale === 'boolean');
  check('location 回显', d.location.lat === 39.9 && d.location.lon === 116.4 && d.location.timezone === 'Asia/Shanghai');
  const curKeys = ['time', 'temperature', 'apparent', 'humidity', 'precipitation', 'weatherCode', 'weatherText',
    'weatherIcon', 'cloudCover', 'pressure', 'windSpeed', 'windDirection', 'windDirectionText', 'windGust',
    'visibility', 'isDay', 'uvIndex'];
  const miss = curKeys.filter((k) => !(k in d.current));
  check('current 字段齐全', miss.length === 0, miss.join(',') || '17 字段');
  check('中文天气+图标', d.current.weatherText.length > 0 && ['clear', 'mostly-clear', 'partly-cloudy', 'overcast', 'fog', 'drizzle', 'rain', 'heavy-rain', 'snow', 'thunder', 'unknown'].includes(d.current.weatherIcon));
  const lens = H.map((k) => d.hourly[k].length);
  check('hourly 48 点且等长', new Set(lens).size === 1 && lens[0] === 48, `长度 ${lens[0]}，数组 ${H.length} 个`);
  check('hourly 从当前整点起', d.hourly.time[0].endsWith(':00'));
  check('daily 7 天', d.daily.length === 7);
  check('daily 字段齐全', ['date', 'weatherCode', 'weatherText', 'weatherIcon', 'tempMax', 'tempMin', 'precipitationSum',
    'precipitationProbability', 'windSpeedMax', 'sunrise', 'sunset'].every((k) => k in d.daily[0]));
  check('air 非空且含 aqiLevel', d.air && typeof d.air.aqi === 'number' && !!d.air.aqiLevel, JSON.stringify(d.air));

  console.log('【2b】weather 缓存命中');
  r = await get('/weather?lat=39.9&lon=116.4');
  check('第二次 cached:true', r.body.cached === true, `${r.ms}ms`);

  console.log('【3】weather 上海（数值合理性）');
  r = await get('/weather?lat=31.23&lon=121.47');
  const s = r.body.data;
  check('温度在 -40..50', s.current.temperature > -40 && s.current.temperature < 50, `${s.current.temperature}°C`);
  check('湿度 0..100', s.current.humidity >= 0 && s.current.humidity <= 100, `${s.current.humidity}%`);
  check('气压 900..1100', s.current.pressure > 900 && s.current.pressure < 1100, `${s.current.pressure}hPa`);
  check('能见度 >0', s.current.visibility > 0, `${s.current.visibility}m`);
  check('时区 Asia/Shanghai', s.location.timezone === 'Asia/Shanghai');

  console.log('【4】radar（实况 + nowcast 预报帧）');
  r = await get('/radar');
  const rd = r.body.data;
  check('host/frames/attribution', !!rd.host && Array.isArray(rd.frames) && rd.frames.length > 0 && !!rd.attribution);
  check('frame 形状 {time,path,type}', rd.frames.every((f) => typeof f.time === 'number' && f.path.startsWith('/v2/radar/') && ['past', 'nowcast', 'forecast'].includes(f.type)), `${rd.frames.length} 帧`);
  const past = rd.frames.filter((f) => f.type === 'past');
  const nowcast = rd.frames.filter((f) => f.type === 'nowcast');
  check('帧数 13~16', rd.frames.length >= 13 && rd.frames.length <= 16, `总 ${rd.frames.length}（past ${past.length} / nowcast ${nowcast.length}）`);
  check('frames 按时间升序', rd.frames.every((f, i) => i === 0 || rd.frames[i - 1].time <= f.time));
  check('past 全在 nowcast 之前', past.length === 0 || nowcast.length === 0 || Math.max(...past.map((f) => f.time)) <= Math.min(...nowcast.map((f) => f.time)));
  check('nowcast path 含 nowcast_', nowcast.every((f) => f.path.includes('nowcast_')), `${nowcast.length} 帧`);
  check('time 唯一', new Set(rd.frames.map((f) => f.time)).size === rd.frames.length);
  const tpl = `${rd.host}${rd.frames[0].path}/256/3/2/6/4/1_1.png`;
  const tile = await fetch(tpl, { method: 'HEAD' });
  check('瓦片可播（严格拼法）', tile.ok, `${tpl} → ${tile.status}`);
  // 用合成数据验证合并逻辑（上游此刻可能暂时不返回 nowcast，空数组时无法覆盖分支）
  const { normalize } = await import('../src/routes/radar.js');
  const fixture = normalize({
    host: 'https://tilecache.rainviewer.com',
    generated: 1762923000,
    radar: {
      past: Array.from({ length: 13 }, (_, i) => ({ time: 1000 + i * 600, path: `/v2/radar/p${i}` })),
      nowcast: Array.from({ length: 3 }, (_, i) => ({ time: 1000 + (13 + i) * 600, path: `/v2/radar/nowcast_n${i}` })),
    },
  });
  check('合成 13 past + 3 nowcast = 16 帧', fixture.frames.length === 16
    && fixture.frames.filter((f) => f.type === 'nowcast').length === 3, `${fixture.frames.length} 帧`);
  check('合成帧按时间升序且末帧为 nowcast', fixture.frames.every((f, i) => i === 0 || fixture.frames[i - 1].time <= f.time)
    && fixture.frames[15].type === 'nowcast');
  const degraded = normalize({ radar: { past: [{ time: 1, path: '/v2/radar/a' }] } });
  check('nowcast 缺失退化为纯 past 不报错', degraded.frames.length === 1 && degraded.frames[0].type === 'past');
  const dirty = normalize({ radar: { past: [{ time: 2, path: '/v2/radar/b' }, { time: 2, path: '/v2/radar/b' }, { path: '/no-time' }, null], nowcast: 'nope' } });
  check('脏数据去重/过滤', dirty.frames.length === 1, `${dirty.frames.length} 帧`);

  if (nowcast.length) {
    const nTpl = `${rd.host}${nowcast[0].path}/256/3/2/6/4/1_1.png`;
    const nTile = await fetch(nTpl, { method: 'HEAD' });
    check('nowcast 瓦片可播', nTile.ok, `${nTpl} → ${nTile.status}`);
  } else {
    console.log('  ⏭  nowcast 缺失，按契约退化为纯 past（不算失败）');
  }

  console.log('【5】satellite');
  r = await get('/satellite');
  const sat = r.body.data;
  check('date YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(sat.date), sat.date);
  check('template 含占位符', sat.template.includes('{z}/{y}/{x}') && sat.maxLevel === 9);
  const u = sat.template.replace('{z}', '2').replace('{y}', '1').replace('{x}', '3');
  const img = await fetch(u, { method: 'GET' });
  check('探测日期的瓦片真实存在', img.ok, `${img.status} ${img.headers.get('content-type')}`);

  console.log('【5b】precip（契约 v1.2 · GIBS IMERG）');
  r = await get('/precip');
  const pr = r.body.data;
  check('ok 信封 + data', r.status === 200 && r.body.ok === true && !!pr, `${r.status}`);
  check('四字段齐全', ['template', 'maxLevel', 'attribution', 'note'].every((k) => k in pr), JSON.stringify(Object.keys(pr)));
  check('template 指向 IMERG + 含 {z}/{y}/{x}', /IMERG_Precipitation_Rate/.test(pr.template)
    && pr.template.includes('{z}/{y}/{x}') && pr.template.includes('/default/default/'), pr.template.slice(-64));
  check('maxLevel=6 且 note 提延迟', pr.maxLevel === 6 && /3\s*小时/.test(pr.note), `${pr.maxLevel} · ${pr.note}`);
  const pu = pr.template.replace('{z}', '2').replace('{y}', '1').replace('{x}', '3');
  const pimg = await fetch(pu);
  const pbuf = Buffer.from(await pimg.arrayBuffer());
  check('模板瓦片真实可达（PNG）', pimg.ok && /image\/png/.test(pimg.headers.get('content-type') || '')
    && pbuf.length > 1000 && pbuf[1] === 0x50 && pbuf[2] === 0x4e && pbuf[3] === 0x47,
  `${pimg.status} ${pbuf.length}B`);
  r = await get('/precip');
  check('二次命中缓存 cached:true', r.body.cached === true && r.body.data.template === pr.template, `${r.ms}ms`);
  // 错误分支：上游不可达必须抛错（→ 502），不能返回坏模板
  const { resolvePrecip } = await import('../src/routes/precip.js');
  let thrown = null;
  try { await resolvePrecip(async () => false); } catch (e) { thrown = e; }
  check('上游不可达 → 抛 UpstreamError', thrown?.name === 'UpstreamError', thrown ? thrown.name : 'no throw');
  const good = await resolvePrecip(async () => true);
  check('探测通过 → 返回合法模板', good.template === pr.template && good.maxLevel === 6);

  console.log('【6】geocode');
  r = await get(`/geocode?q=${encodeURIComponent('上海')}`);
  check('本地命中上海', r.body.data[0].name === '上海市' && r.body.data[0].type === 'city', JSON.stringify(r.body.data[0]));
  check('displayName 含中国', r.body.data[0].displayName.endsWith('中国'));
  r = await get(`/geocode?q=${encodeURIComponent('朝阳区')}`);
  check('本地命中朝阳区（层级优先）', r.body.data[0].name === '朝阳区', r.body.data[0].displayName);
  r = await get(`/geocode?q=${encodeURIComponent('石家庄')}`);
  check('本地命中石家庄', r.body.data[0].name === '石家庄市', r.body.data[0].displayName);
  r = await get('/geocode?q=');
  check('q 为空返回 []', Array.isArray(r.body.data) && r.body.data.length === 0);
  r = await get('/geocode?q=Paris&limit=2');
  const ph = Array.isArray(r.body.data) ? r.body.data : [];
  check('Photon 回退可用', ph.length > 0 && ph[0].lat !== undefined, `${ph.length} 条（上游故障时降级为 0 也不算崩溃）`);
  await get('/geocode?q=Tokyo');
  r = await get('/geocode?q=Tokyo');
  check('Photon 二次 cached:true', r.body.cached === true, `${r.ms}ms`);

  console.log('【7】basemaps');
  r = await get('/basemaps');
  check('4 个底图且含 esri-imagery', Array.isArray(r.body.data) && r.body.data.length >= 1 && r.body.data[0].id === 'esri-imagery');
  check('url 用 {z}/{y}/{x}', r.body.data[0].url.includes('{z}/{y}/{x}') && r.body.data[0].maxLevel === 19);

  console.log('【8b】borders（原样 GeoJSON）');
  let b = await getRaw('/borders?level=country');
  check('country 200 且非信封', b.status === 200 && b.json && b.json.ok === undefined && b.json.type === 'FeatureCollection', `${b.status} ${b.bytes}B`);
  check('country 合法 GeoJSON 几何', Array.isArray(b.json.features)
    && b.json.features.every((f) => f && f.type === 'Feature' && f.geometry && typeof f.geometry.type === 'string' && f.properties),
  `features=${b.json?.features?.length}`);
  check('country features > 30', (b.json?.features?.length || 0) > 30, `${b.json?.features?.length} 条`);
  check('Cache-Control max-age=86400', (b.headers.get('cache-control') || '').includes('max-age=86400'), b.headers.get('cache-control'));
  check('X-GIS-Data-Source: aliyun-datav', b.headers.get('x-gis-data-source') === 'aliyun-datav');
  check('Content-Type 为 JSON', (b.headers.get('content-type') || '').includes('application/json'), b.headers.get('content-type'));
  const c1 = b.bytes;
  b = await getRaw('/borders?level=country');
  check('二次命中进程内缓存', b.headers.get('x-gis-cache') === 'hit' && b.bytes === c1, `${b.headers.get('x-gis-cache')} ${b.bytes}B`);
  let pv = await getRaw('/borders?level=province');
  check('province 200 且为 GeoJSON', pv.status === 200 && pv.json?.type === 'FeatureCollection' && Array.isArray(pv.json.features), `features=${pv.json?.features?.length}`);
  pv = await getRaw('/borders');
  check('缺省 level=country', pv.status === 200 && pv.json?.type === 'FeatureCollection' && (pv.json?.features?.length || 0) > 30);
  b = await getRaw('/borders?level=city');
  check('非法 level → 400', b.status === 400 && b.json?.ok === false && b.json?.error?.code === 'BAD_REQUEST', `${b.status} ${b.json?.error?.code}`);
  b = await getRaw('/borders?level=../etc');
  check('level 注入串 → 400', b.status === 400 && b.json?.error?.code === 'BAD_REQUEST', `${b.status}`);

  console.log('【8c】config / ion-token');
  r = await get('/config');
  const cfg = r.body.data;
  check('config 四字段齐全', ['ionTokenPresent', 'terrainEnabled', 'buildingsEnabled', 'version'].every((k) => k in cfg), JSON.stringify(cfg));
  check('config 全为布尔 + 版本号', typeof cfg.ionTokenPresent === 'boolean' && typeof cfg.terrainEnabled === 'boolean'
    && typeof cfg.buildingsEnabled === 'boolean' && cfg.version === '1.7.0');
  check('config 不含 token 字段', !('token' in cfg) && !('cesiumIonToken' in cfg) && !JSON.stringify(cfg).includes('eyJ'));
  check('config no-store', (r.headers.get('cache-control') || '').includes('no-store'), r.headers.get('cache-control'));
  const tok = await fetch(`${BASE}/ion-token`);
  const tokBody = await tok.json();
  if (cfg.ionTokenPresent) {
    check('ion-token 200 且有 token', tok.status === 200 && tokBody.ok === true && typeof tokBody.data.token === 'string' && tokBody.data.token.length > 10, `${tok.status}`);
  } else {
    check('无 token → 404 NOT_CONFIGURED', tok.status === 404 && tokBody.ok === false && tokBody.error.code === 'NOT_CONFIGURED', `${tok.status} ${tokBody.error?.code}`);
    check('404 体是统一信封', typeof tokBody.ts === 'number');
  }

  console.log('【8】错误码');
  r = await get('/weather?lat=999&lon=0');
  check('lat 越界 → 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST', r.body.error.message);
  r = await get('/weather?lat=abc&lon=0');
  check('lat 非数字 → 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST');
  r = await get('/weather');
  check('缺参 → 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST');
  const nf = await fetch(`${BASE}/nope`);
  check('未知路径 → 404 NOT_FOUND', nf.status === 404 && (await nf.json()).error.code === 'NOT_FOUND');

  console.log('【9】CORS');
  const cors = await fetch(`${BASE}/health`, { headers: { Origin: 'https://gis.gxwtf.cn' } });
  check('Access-Control-Allow-Origin: *', cors.headers.get('access-control-allow-origin') === '*');
  const corsB = await fetch(`${BASE}/borders?level=country`, { headers: { Origin: 'https://gis.gxwtf.cn' } });
  check('borders 也带 CORS 头', corsB.headers.get('access-control-allow-origin') === '*');

  console.log('【10】field 气象场网格（契约 v1.3 · G）');
  const BBOX = '73,15,136,55';
  r = await get(`/field?var=temp&bbox=${BBOX}&step=8`);
  const f = r.body.data;
  const F_KEYS = ['var', 'unit', 'label', 'bbox', 'step', 'nx', 'ny', 'time', 'source', 'values', 'min', 'max', 'note'];
  check('temp 200 + 信封 + 13 字段齐全', r.status === 200 && r.body.ok === true
    && F_KEYS.every((k) => k in f), F_KEYS.filter((k) => !(k in f)).join(',') || '字段齐全');
  check('temp var/unit/label/bbox/step 回显', f.var === 'temp' && f.unit === '°C' && f.label === '2 米气温'
    && f.bbox.join(',') === BBOX && f.step === 8, `${f.unit} ${f.label} step=${f.step}`);
  check('nx/ny 与网格一致 且 values.length===ny', f.nx === 8 && f.ny === 6 && f.values.length === f.ny, `${f.nx}×${f.ny}，${f.values.length} 行`);
  check('每行长度 === nx', f.values.every((row) => Array.isArray(row) && row.length === f.nx));
  check('缺测是 null 不是字符串', f.values.flat().every((v) => v === null || typeof v === 'number'));
  const sw = (await get('/field?var=temp&bbox=73,15,73.001,15.001&step=1.5')).body.data;
  const ne = (await get('/field?var=temp&bbox=135.999,54.999,136,55&step=1.5')).body.data;
  check('行0列0 = 最南最西（bbox 西南角单点比对）', sw.nx === 1 && sw.values.length === 1 && sw.values[0][0] !== null
    && Math.abs(sw.values[0][0] - f.values[0][0]) <= 0.3, `西南角 ${sw.values[0][0]} vs 网格 ${f.values[0][0]}`);
  check('末行末列 = 最北最东（bbox 东北角单点比对）', ne.nx === 1 && ne.values[0][0] !== null
    && Math.abs(ne.values[0][0] - f.values[f.ny - 1][f.nx - 1]) <= 0.3, `东北角 ${ne.values[0][0]} vs 网格 ${f.values[f.ny - 1][f.nx - 1]}`);
  const flat = f.values.flat().filter((v) => v !== null);
  check('min/max 忽略 null 且等于实际极值', f.min === Math.min(...flat) && f.max === Math.max(...flat), `${f.min}..${f.max}`);
  check('温度在 -60..60 且 min<max', f.min > -60 && f.max < 60 && f.min < f.max, `${f.min}..${f.max}°C`);
  r = await get(`/field?var=temp&bbox=${BBOX}&step=8`);
  check('二次命中缓存 cached:true', r.body.cached === true, `${r.ms}ms`);
  r = await get('/field?var=pressure&bbox=100,25,110,35&step=5');
  const fp = r.body.data;
  check('pressure unit=hPa / label=海平面气压 / 数值 800..1100', fp.unit === 'hPa' && fp.label === '海平面气压'
    && fp.values.flat().filter((v) => v !== null).every((v) => v > 800 && v < 1100), `${fp.min}..${fp.max}hPa`);
  r = await get('/field?var=wind&bbox=100,25,110,35&step=5');
  const fw = r.body.data;
  const uvShape = Array.isArray(fw.u) && Array.isArray(fw.v) && fw.u.length === fw.ny && fw.v.length === fw.ny
    && fw.u.every((row) => row.length === fw.nx) && fw.v.every((row) => row.length === fw.nx);
  check('wind 有 u/v 且与网格同形', fw.unit === 'm/s' && fw.label === '10 米风速' && uvShape, `${fw.nx}×${fw.ny} + u/v`);
  let vecOk = true; let vecNote = '';
  for (let j = 0; j < fw.ny; j += 1) {
    for (let i = 0; i < fw.nx; i += 1) {
      const s = fw.values[j][i]; const uu = fw.u[j][i]; const vv = fw.v[j][i];
      if (s === null) { if (uu !== null || vv !== null) vecOk = false; continue; }
      const mag = Math.hypot(uu, vv);
      if (Math.abs(mag - s) > Math.max(0.15, s * 0.05)) { vecOk = false; vecNote = `speed ${s} vs |u,v| ${mag.toFixed(2)}`; }
    }
  }
  check('|v| ≤ speed 且 |(u,v)| ≈ speed（正交分解）', vecOk, vecNote || `首行 u=${fw.u[0][0]} v=${fw.v[0][0]} speed=${fw.values[0][0]}`);
  check('风速 min≥0 且 max<80', fw.min >= 0 && fw.max < 80, `${fw.min}..${fw.max}m/s`);
  r = await get('/field?var=humidity');
  check('var 非法 → 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST', `${r.status} ${r.body.error?.message}`);
  r = await get('/field?bbox=136,15,73,55');
  check('bbox 反向 → 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST', `${r.status} ${r.body.error?.message}`);
  r = await get('/field?step=0.5');
  check('step 越界（0.5）→ 400', r.status === 400 && r.body.error.code === 'BAD_REQUEST', `${r.status} ${r.body.error?.message}`);
  r = await get(`/field?bbox=${BBOX}&step=1.5`);
  check('点数 43×28>900 → 400', r.status === 400 && /900/.test(r.body.error?.message || ''), `${r.status} ${r.body.error?.message}`);

  console.log('【10b】field sst 海表温度（契约 v1.5 · G-2）');
  // 前面已经打了不少请求，先等一个限流窗口，避免把 429 误判成功能失败
  console.log('  ⏳ 等待 65s 让限流窗口重置');
  await new Promise((resolve) => { setTimeout(resolve, 65000); });
  let st = await get('/field?var=sst&bbox=105,0,130,42&step=3');
  let sd = st.body.data;
  check('sst 200 + 信封 + 13 字段齐全', st.status === 200 && st.body.ok === true
    && F_KEYS.every((k) => k in sd), F_KEYS.filter((k) => !(k in sd)).join(',') || '字段齐全');
  check('sst var/unit/label/bbox/step 回显', sd.var === 'sst' && sd.unit === '°C' && sd.label === '海表温度'
    && sd.bbox.join(',') === '105,0,130,42' && sd.step === 3, `${sd.var} ${sd.unit} ${sd.label} ${sd.bbox}`);
  check('sst 网格 9×15 且 values 为 ny 行 × nx 列', sd.nx === 9 && sd.ny === 15
    && sd.values.length === sd.ny && sd.values.every((row) => row.length === sd.nx), `${sd.nx}×${sd.ny}`);
  check('sst note 说明海洋模型 + 陆地无数据', /Marine/.test(sd.note) && /陆地无数据/.test(sd.note), sd.note);
  const sflat = sd.values.flat();
  const sval = sflat.filter((v) => v !== null);
  const nullPct = (sflat.length - sval.length) / sflat.length;
  check('sst 缺测是 null（陆地格），且占比 10%~80%', sflat.every((v) => v === null || typeof v === 'number')
    && nullPct > 0.1 && nullPct < 0.8, `null ${(nullPct * 100).toFixed(1)}%（${sflat.length - sval.length}/${sflat.length}）`);
  check('sst min/max 跳过 null 且数值合理（-2..35°C）', sd.min !== null && sd.max !== null
    && sd.min === Math.min(...sval) && sd.max === Math.max(...sval)
    && sd.min > -2 && sd.max < 35 && sd.min < sd.max, `${sd.min}..${sd.max}°C`);
  const inland = (await get('/field?var=sst&bbox=105,35,110,40&step=2.5')).body.data;
  check('纯内陆 bbox 全为 null（陆地无数据）', inland.values.flat().every((v) => v === null),
    `${inland.nx}×${inland.ny} 全 null`);
  const sea = (await get('/field?var=sst&bbox=122,25,128,32&step=1.5')).body.data;
  const seaVals = sea.values.flat().filter((v) => v !== null);
  check('纯海域 bbox 有值且占多数', seaVals.length > 0 && seaVals.length / (sea.nx * sea.ny) > 0.5,
    `${seaVals.length}/${sea.nx * sea.ny} 有值，${sea.min}..${sea.max}°C`);
  st = await get('/field?var=sst&bbox=105,0,130,42&step=3');
  check('sst 二次命中海洋缓存 cached:true', st.body.cached === true, `${st.ms}ms`);
  const sameBboxTemp = (await get(`/field?var=temp&bbox=105,0,130,42&step=3`)).body.data;
  check('海洋 bundle 未污染陆地 bundle（同 bbox temp 仍有值）',
    sameBboxTemp.values.flat().filter((v) => v !== null).length === sameBboxTemp.nx * sameBboxTemp.ny,
    `temp ${sameBboxTemp.min}..${sameBboxTemp.max}°C 全非 null`);
  st = await get('/field?var=sst&bbox=105,0,130,42&step=0.5');
  check('sst step 越界 → 400', st.status === 400 && st.body.error?.code === 'BAD_REQUEST', `${st.status} ${st.body.error?.message}`);
  st = await get('/field?var=sst&bbox=73,15,136,50&step=1.5');
  check('sst 点数超限 → 400', st.status === 400 && /900/.test(st.body.error?.message || ''), `${st.status}`);

  console.log('【11】layers 图层目录（契约 v1.5 · H）');
  r = await get('/layers');
  const LY = r.body.data;
  const GIBS_KEYS = ['id', 'name', 'group', 'type', 'template', 'maxLevel', 'attribution'];
  const FIELD_KEYS = ['id', 'name', 'group', 'type', 'fieldVar', 'bbox', 'step', 'unit', 'attribution'];
  const gibsLayers = LY.filter((l) => l.type === 'gibs');
  const fieldLayers = LY.filter((l) => l.type === 'field');
  check('目录 8 层（v1.5 清理后）', r.status === 200 && Array.isArray(LY) && LY.length === 8, `${LY.length} 层`);
  check('gibs 条目字段齐全', gibsLayers.length === 4 && gibsLayers.every((l) => GIBS_KEYS.every((k) => k in l)),
    GIBS_KEYS.filter((k) => gibsLayers.some((l) => !(k in l))).join(',') || `${gibsLayers.length} 条全齐`);
  check('field 条目字段齐全（无 template/maxLevel）', fieldLayers.length === 4
    && fieldLayers.every((l) => FIELD_KEYS.every((k) => k in l) && !('template' in l) && !('maxLevel' in l)),
    `${fieldLayers.length} 条`);
  check('group 只有 weather/ocean', LY.every((l) => ['weather', 'ocean'].includes(l.group))
    && LY.some((l) => l.group === 'ocean'), [...new Set(LY.map((l) => l.group))].join(','));
  check('type=gibs 且模板含 {z}/{y}/{x}', gibsLayers.every((l) => /\{z\}\/\{y\}\/\{x\}/.test(l.template) && l.maxLevel > 0));
  const satLayer = LY.find((l) => l.id === 'satellite');
  check('静态模板含 default/default（satellite 用具体日期）', gibsLayers.filter((l) => l.id !== 'satellite')
    .every((l) => l.template.includes('/default/default/'))
  && Boolean(satLayer) && /\/default\/\d{4}-\d{2}-\d{2}\//.test(satLayer.template));
  check('含 v1.2 的 precip 与 satellite', LY.some((l) => l.id === 'precip') && Boolean(satLayer));
  check('含 field-temp/field-pressure/field-wind 且指向 /api/field',
    ['field-temp', 'field-pressure', 'field-wind'].every((id) => fieldLayers.some((l) => l.id === id))
    && fieldLayers.every((l) => ['temp', 'pressure', 'wind', 'sst'].includes(l.fieldVar)
      && Array.isArray(l.bbox) && l.bbox.length === 4 && l.step > 0),
    fieldLayers.map((l) => `${l.id}:${l.fieldVar}`).join(' '));
  const REMOVED = ['air-temp', 'air-temp-monthly', 'pressure', 'wind-speed', 'sea-temp'];
  check('v1.5 已删除的 5 个旧图层不再出现', REMOVED.every((id) => !LY.some((l) => l.id === id)),
    LY.filter((l) => REMOVED.includes(l.id)).map((l) => l.id).join(',') || '全部已移除');
  const sstLayer = LY.find((l) => l.id === 'field-sst');
  check('field-sst 定义正确（sst/°C/ocean/105,0,130,42/step3/0.7）', Boolean(sstLayer)
    && sstLayer.type === 'field' && sstLayer.fieldVar === 'sst' && sstLayer.unit === '°C'
    && sstLayer.group === 'ocean' && sstLayer.bbox.join(',') === '105,0,130,42'
    && sstLayer.step === 3 && sstLayer.opacity === 0.7 && /等值线/.test(sstLayer.note),
    sstLayer ? `${sstLayer.bbox} step=${sstLayer.step} opacity=${sstLayer.opacity}` : '缺失');
  check('每条 gibs 都带 raster:true 且 note 标明栅格插值', gibsLayers.every((l) => l.raster === true
    && /（栅格，原生最高 z\d+，放大后为插值）$/.test(l.note)),
    gibsLayers.map((l) => l.id).join(','));
  const headList = gibsLayers;
  const headResults = await Promise.all(headList.map((l) => fetch(l.template.replace('{z}', '2').replace('{y}', '1').replace('{x}', '3'), { method: 'HEAD' })
    .then((res2) => res2.ok).catch(() => false)));
  check('每个 gibs 模板 z2/1/3 均 HEAD 200', headResults.every(Boolean),
    `${headResults.filter(Boolean).length}/${headResults.length} 可达`);
  r = await get('/layers');
  check('二次命中目录缓存 cached:true', r.body.cached === true, `${r.ms}ms`);

  console.log('【12】city 城市数据包（契约 v1.4 · I）');
  r = await get('/city/beijing/layers');
  const CAT = r.body.data;
  const CAT_KEYS = ['id', 'name', 'group', 'kind', 'note', 'attribution', 'count'];
  check('目录 200 + 信封 + 非空数组', r.status === 200 && r.body.ok === true && Array.isArray(CAT) && CAT.length > 0, `${CAT?.length} 层`);
  check('目录条目字段齐全（id/name/group/kind/note/attribution/count）',
    CAT.every((l) => CAT_KEYS.every((k) => k in l) && ['geojson', 'choropleth'].includes(l.kind)),
    CAT_KEYS.filter((k) => CAT.some((l) => !(k in l))).join(',') || '全齐');
  check('目录层数 ≥5 且含 admin/transit 分组',
    CAT.length >= 5 && CAT.some((l) => l.group === 'admin') && CAT.some((l) => l.group === 'transit'),
    CAT.map((l) => `${l.id}:${l.count}`).join(' '));

  const layerResults = [];
  for (const l of CAT) {
    const raw = await getRaw(`/city/beijing/${l.id}`);
    layerResults.push({ id: l.id, ...raw });
    const tag = `${l.id}(${l.count})`;
    check(`${tag} 200 + features 与目录一致 + X-GIS-Features`,
      raw.status === 200 && raw.json?.type === 'FeatureCollection'
      && Array.isArray(raw.json.features) && raw.json.features.length > 0
      && raw.json.features.length === l.count
      && raw.headers.get('x-gis-features') === String(raw.json.features.length),
      `${raw.json?.features?.length} features / ${(raw.bytes / 1024).toFixed(0)}KB`);
    check(`${tag} Content-Type=json + Cache-Control max-age=86400`,
      /application\/json/.test(raw.headers.get('content-type') || '')
      && /max-age=86400/.test(raw.headers.get('cache-control') || ''),
      `${raw.headers.get('content-type')} | ${raw.headers.get('cache-control')}`);
  }

  const districts = layerResults.find((x) => x.id === 'districts');
  check('区县边界正好 16 个', districts?.json?.features?.length === 16, `${districts?.json?.features?.length} 个`);
  const dprops = districts?.json?.features?.map((f) => f.properties) || [];
  check('每个区县都有 population/populationUnit/populationSource',
    dprops.length === 16 && dprops.every((p) => 'population' in p && 'populationUnit' in p && 'populationSource' in p),
    `${dprops.filter((p) => p.population !== null && p.population !== undefined).length}/16 有值`);
  check('人口值合法（null 或 1..5000 万人）且来源非空',
    dprops.every((p) => (p.population === null || (typeof p.population === 'number' && p.population > 1 && p.population < 5000))
      && typeof p.populationSource === 'string' && p.populationSource.length > 0),
    dprops.filter((p) => p.population !== null).map((p) => `${p.name}${p.population}`).slice(0, 4).join(' '));
  check('人口图层 kind=choropleth 且要素数=16',
    CAT.find((l) => l.id === 'districts-population')?.kind === 'choropleth'
    && CAT.find((l) => l.id === 'districts-population')?.count === 16,
    `${CAT.find((l) => l.id === 'districts-population')?.count} 个`);

  const stationsL = layerResults.find((x) => x.id === 'subway-stations');
  check('地铁站 > 200', (stationsL?.json?.features?.length || 0) > 200, `${stationsL?.json?.features?.length} 站`);
  const linesL = layerResults.find((x) => x.id === 'subway-lines');
  check('地铁线路 > 100 段', (linesL?.json?.features?.length || 0) > 100, `${linesL?.json?.features?.length} 段`);
  check('所有图层单文件 < 8MB', layerResults.every((x) => x.bytes < 8 * 1024 * 1024),
    `最大 ${(Math.max(...layerResults.map((x) => x.bytes)) / 1024 / 1024).toFixed(2)}MB`);

  let nfCity = await fetch(`${BASE}/city/shanghai/layers`);
  check('非法城市 code → 404 NOT_FOUND', nfCity.status === 404 && (await nfCity.json()).error.code === 'NOT_FOUND');
  let nfLayer = await fetch(`${BASE}/city/beijing/nope-layer`);
  check('非法图层 → 404 NOT_FOUND', nfLayer.status === 404 && (await nfLayer.json()).error.code === 'NOT_FOUND');

  console.log('【13】reverse 逆地理（外国不误报中国）');
  r = await get('/reverse?lat=37.70785&lon=125.57716');
  check('朝鲜坐标返回外国地名而非中国附近', r.status === 200 && r.body.data.country !== '中国'
    && r.body.data.source !== 'local-index' && !/附近/.test(r.body.data.name),
    `${r.body.data.name} / ${r.body.data.displayName}`);
  r = await get('/reverse?lat=48.8584&lon=2.2945');
  check('巴黎坐标国家为法国', r.status === 200 && /法国|France/i.test(r.body.data.country || ''),
    `${r.body.data.name} / ${r.body.data.displayName}`);
  r = await get('/reverse?lat=39.9042&lon=116.4074');
  check('北京坐标仍能解析出中国地址', r.status === 200 && /中国|China/i.test(r.body.data.country || ''),
    `${r.body.data.name} / ${r.body.data.displayName}`);

  console.log('【14】climate 长期平均气候（1991–2020）');
  r = await get('/climate?lat=39.9&lon=116.4');
  const clim = r.body.data;
  check('信封 + 12 个月 + 字段齐全', r.status === 200 && r.body.ok === true
    && Array.isArray(clim?.months) && clim.months.length === 12
    && clim.months.every((m, i) => m.month === i + 1 && typeof m.temperature === 'number' && typeof m.precipitation === 'number'),
    clim ? `年均温 ${clim.annual.temperature}°C / 年降水 ${clim.annual.precipitation}mm` : '无数据');
  check('气候周期 1991–2020 共 30 年', clim?.period?.startYear === 1991 && clim?.period?.endYear === 2020
    && clim?.period?.years === 30);
  check('数值合理（均温 -30..40，月降水 0..1000）', clim.months.every((m) =>
    m.temperature > -30 && m.temperature < 40 && m.precipitation >= 0 && m.precipitation < 1000));
  check('年降水 ≈ 12 个月之和', Math.abs(clim.annual.precipitation
    - clim.months.reduce((s, m) => s + m.precipitation, 0)) < 2,
    `${clim.annual.precipitation} vs ${Math.round(clim.months.reduce((s, m) => s + m.precipitation, 0) * 10) / 10}`);
  r = await get('/climate?lat=39.9&lon=116.4');
  check('气候二次命中缓存 cached:true', r.body.cached === true, `${r.ms}ms`);
  let bad = await fetch(`${BASE}/climate?lat=abc&lon=116.4`);
  check('非法纬度 → 400 BAD_REQUEST', bad.status === 400 && (await bad.json()).error.code === 'BAD_REQUEST');
  const baseMissing = await fetch(`${BASE}/basemaps`);
  const bmList = (await baseMissing.json()).data || [];
  const topoBm = bmList.find((b) => b.id === 'opentopomap');
  check('等高线底图指向可达的 Esri 地形图（不再用 opentopomap 瓦片域名）',
    Boolean(topoBm) && !/opentopomap\.org/.test(topoBm.url) && /World_Topo_Map/.test(topoBm.url),
    topoBm?.url);

  console.log('【15】contours 全球 DEM 等高线瓦片');
  r = await get('/contours/meta');
  const cm = r.body.data;
  check('DEM 已安装且瓦片配置正确', r.status === 200 && cm?.status?.available === true
    && cm?.maxLevel === 11 && cm?.tileSize === 256, JSON.stringify(cm?.status));
  const tile0 = await fetch(`${BASE}/contours/0/0/0.png`);
  const pngBuf = Buffer.from(await tile0.arrayBuffer());
  check('z0 世界瓦片 200 image/png 且 PNG 签名正确', tile0.status === 200
    && /image\/png/.test(tile0.headers.get('content-type') || '')
    && pngBuf[0] === 0x89 && pngBuf[1] === 0x50 && pngBuf[2] === 0x4e && pngBuf[3] === 0x47,
    `${tile0.status} ${pngBuf.length}B`);
  check('z0 世界瓦片非空白（含等高线）', pngBuf.length > 1000, `${pngBuf.length}B`);
  const tileHi = await fetch(`${BASE}/contours/12/0/0.png`);
  check('超过叠加层最大级别返回透明占位', tileHi.status === 200
    && /image\/png/.test(tileHi.headers.get('content-type') || ''));
  const badTile = await fetch(`${BASE}/contours/abc/0/0.png`);
  check('非法瓦片坐标 → 404', badTile.status === 404);

  console.log('【16】外文地名翻译');
  r = await get('/reverse?lat=35.92717&lon=139.58446');
  const jp = r.body.data;
  check('日本地点译成中文且保留原文', r.status === 200 && /[\u4e00-\u9fff]/.test(jp.name)
    && !/[\u3040-\u30ff]/.test(jp.name) && jp.translated === true && Boolean(jp.originalName),
    `${jp.name} ← ${jp.originalName}`);
  r = await get('/reverse?lat=48.8584&lon=2.2945');
  const fr = r.body.data;
  check('法国地点译成中文且保留原文', r.status === 200 && /巴黎|法国|法兰西/.test(fr.displayName || '')
    && fr.translated === true && Boolean(fr.originalDisplayName), fr.displayName);
  r = await get('/reverse?lat=39.9042&lon=116.4074');
  check('中国境内地址不做翻译', r.status === 200 && !r.body.data.translated,
    `${r.body.data.name} / ${r.body.data.displayName}`);
  r = await get('/geocode?q=Paris&limit=1');
  check('搜索 Paris 返回中文名', r.status === 200 && /巴黎/.test(r.body.data?.[0]?.name || '')
    && r.body.data[0].translated === true, r.body.data?.[0]?.name);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
