import { Router } from 'express';

const BASEMAPS = [
  {
    id: 'esri-imagery',
    name: '卫星影像',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, Maxar, Earthstar Geographics',
  },
  {
    id: 'esri-street',
    name: '街道地图',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, HERE, Garmin, OpenStreetMap contributors',
  },
  {
    id: 'esri-labels',
    name: '中文注记',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 15,
    attribution: 'Esri',
  },
  {
    id: 'osm',
    name: 'OpenStreetMap',
    type: 'xyz',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    maxLevel: 19,
    attribution: '© OpenStreetMap contributors',
  },
  {
    // OpenTopoMap 的瓦片域名在境内不可达（DNS 污染/超时），改用 Esri 地形图；
    // id 保持 opentopomap 以兼容前端 localStorage 里已保存的底图偏好。
    id: 'opentopomap',
    name: '等高线地形图',
    type: 'xyz',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
    maxLevel: 19,
    attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS user community',
  },
];

export default (() => {
  const router = Router();
  router.get('/', (req, res) => res.ok(BASEMAPS));
  return router;
})();
