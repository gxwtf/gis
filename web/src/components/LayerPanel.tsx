import { useState, type ReactNode } from 'react';
import type { BasemapDesc, LayerCatalogItem } from '../lib/types';
import type { CityLayerItem } from '../lib/city';
import { FIELD_MODES, type FieldRenderMode } from '../lib/field';
import { fmtFieldTime } from '../lib/format';
import { coordText, MAX_MARKERS, type SavedMarker } from '../lib/markers';

export type LayerKey = 'borders' | 'labels' | 'satellite' | 'radar' | 'precip';

/** 目录图层（/api/layers）的开关状态：busy=请求中，开关先转圈，成功才真正打开 */
export interface CatalogLayerState {
  on: boolean;
  busy: boolean;
  /** field 图层的数据时刻（/api/field.time） */
  time?: string;
  /** field 图层的说明覆盖（/api/field.note） */
  note?: string;
}

/** 「三维」分组（v1.5）：地形起伏 / 3D 建筑，运行时开关，不重建 Viewer */
export type Toggle3DKey = 'terrain' | 'buildings';

interface Props {
  open: boolean;
  onClose: () => void;
  basemaps: BasemapDesc[];
  basemapId: string;
  onBasemap: (id: string) => void;
  layers: Record<LayerKey, boolean>;
  onToggle: (key: LayerKey, on: boolean) => void;
  /** 三维开关状态 / 请求中 / 是否可用（false 时置灰） */
  three: Record<Toggle3DKey, boolean>;
  threeBusy: Record<Toggle3DKey, boolean>;
  threeAvail: Record<Toggle3DKey, boolean>;
  onToggle3D: (key: Toggle3DKey, on: boolean) => void;
  /** 契约 v1.3 H：后端图层目录 */
  catalog: LayerCatalogItem[];
  catalogLoading: boolean;
  catalogError: string;
  onReloadCatalog: () => void;
  catalogStates: Record<string, CatalogLayerState>;
  onCatalogToggle: (item: LayerCatalogItem, on: boolean) => void;
  /** v1.7 气象场渲染模式（四档 · 运行时可变） */
  fieldMode: FieldRenderMode;
  /** 是否被用户 pin 住（pin 后不再自动降级） */
  fieldModePinned: boolean;
  /** 当前打开的 field 图层数（自动档提示用） */
  openFieldCount: number;
  onFieldMode: (mode: FieldRenderMode) => void;
  /** 「自动」开关：true = 跟随图层数自动切档（解除 pin） */
  onFieldModeAuto: (auto: boolean) => void;
  info: { satelliteDate?: string; radarFrames?: number };
  onLocate: (lon: number, lat: number, label?: string) => void;
  /** v1.6「我的标记」 */
  markers: SavedMarker[];
  markersVisible: boolean;
  onToggleMarkers: (on: boolean) => void;
  onLocateMarker: (m: SavedMarker) => void;
  onDeleteMarker: (id: string) => void;
  onExportMarkers: () => void;
  /** v1.8「城市」分组：后端目录驱动，标题显示城市名 */
  cityName: string;
  city: CityLayerItem[];
  cityLoading: boolean;
  cityError: string;
  onReloadCity: () => void;
  cityStates: Record<string, CatalogLayerState>;
  onCityToggle: (item: CityLayerItem, on: boolean) => void;
}

const TOGGLES: Array<{ key: LayerKey; label: string; desc: string }> = [
  { key: 'borders', label: '行政边界', desc: '中国省界（DataV GeoJSON）' },
  { key: 'labels', label: '地名注记', desc: 'Esri 参考注记层（中英混排）' },
  { key: 'satellite', label: '卫星云图', desc: 'NASA GIBS 真彩云图 · 70%' },
  { key: 'radar', label: '雷达回波', desc: 'RainViewer 降水雷达 · 含短时预报' },
  { key: 'precip', label: '降水强度', desc: '全球，约 3 小时延迟 · NASA IMERG' },
];

/** 原有开关（底图 / 边界 / 注记 / 云图 / 雷达 / 降水）归入「底图」与「气象」两组 */
const BASE_TOGGLES: LayerKey[] = ['borders', 'labels'];
const WEATHER_TOGGLES: LayerKey[] = ['satellite', 'radar', 'precip'];

/** 底图按钮短名（4 个并排时不换行） */
const BASEMAP_LABELS: Record<string, string> = {
  'esri-imagery': '影像',
  'esri-street': '街道',
  osm: 'OSM',
  opentopomap: '等高线',
};

interface RowProps {
  title: string;
  sub?: string;
  meta?: string;
  /** 标题右侧的小徽标（如栅格图层的「栅格 · 原生 z6」） */
  badge?: ReactNode;
  /** 徽标点开后的补充说明 */
  note?: string;
  on: boolean;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

function Row({ title, sub, meta, badge, note, on, busy, disabled, onClick }: RowProps) {
  return (
    <div className={`toggle-row ${disabled ? 'off' : ''}`}>
      <div className="tr-txt">
        <div className="tr-title">
          <strong>{title}</strong>
          {badge}
        </div>
        {sub ? <span>{sub}</span> : null}
        {note ? <em className="tr-note">{note}</em> : null}
        {meta ? <em className="tr-meta">{meta}</em> : null}
      </div>
      <button
        role="switch"
        aria-label={title}
        aria-checked={on}
        aria-busy={busy ? true : undefined}
        aria-disabled={disabled ? true : undefined}
        title={disabled ? sub : undefined}
        className={`switch ${on ? 'on' : ''} ${busy ? 'busy' : ''}`}
        onClick={onClick}
        disabled={busy || disabled}
      >
        {busy ? <span className="spin sm" aria-hidden="true" /> : <i />}
      </button>
    </div>
  );
}

export function LayerPanel({
  open,
  onClose,
  basemaps,
  basemapId,
  onBasemap,
  layers,
  onToggle,
  three,
  threeBusy,
  threeAvail,
  onToggle3D,
  catalog,
  catalogLoading,
  catalogError,
  onReloadCatalog,
  catalogStates,
  onCatalogToggle,
  fieldMode,
  fieldModePinned,
  openFieldCount,
  onFieldMode,
  onFieldModeAuto,
  info,
  onLocate,
  markers,
  markersVisible,
  onToggleMarkers,
  onLocateMarker,
  onDeleteMarker,
  onExportMarkers,
  cityName,
  city,
  cityLoading,
  cityError,
  onReloadCity,
  cityStates,
  onCityToggle,
}: Props) {
  const [coord, setCoord] = useState('');
  const [err, setErr] = useState('');
  /** 点开的栅格徽标说明（id） */
  const [rasterNote, setRasterNote] = useState<string | null>(null);

  function jump() {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(coord);
    if (!m) {
      setErr('格式：纬度,经度');
      return;
    }
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      setErr('超出经纬度范围');
      return;
    }
    setErr('');
    onLocate(lon, lat, `${lat.toFixed(3)}, ${lon.toFixed(3)}`);
  }

  const weather = catalog.filter((c) => c.group !== 'ocean');
  const ocean = catalog.filter((c) => c.group === 'ocean');

  function legacyRow(key: LayerKey) {
    const t = TOGGLES.find((x) => x.key === key)!;
    const desc =
      key === 'satellite' && info.satelliteDate
        ? `${t.desc} · ${info.satelliteDate}`
        : key === 'radar' && info.radarFrames
          ? `${t.desc} · ${info.radarFrames} 帧`
          : t.desc;
    return (
      <Row
        key={t.key}
        title={t.label}
        sub={desc}
        on={layers[t.key]}
        onClick={() => onToggle(t.key, !layers[t.key])}
      />
    );
  }

  function catalogRow(item: LayerCatalogItem) {
    const st = catalogStates[item.id];
    const on = !!st?.on;
    const busy = !!st?.busy;
    const isField = item.type === 'field';
    const note = st?.note || item.note || '';
    const time = on && isField ? fmtFieldTime(st?.time) : '';
    const sub = time ? `${note}${note ? ' · ' : ''}${time}` : note;
    const meta = [item.unit, item.attribution].filter(Boolean).join(' · ');
    // 栅格瓦片图层（type==='gibs'）：目录驱动，不写死任何 id —— 后端删/加图层这里自然跟着变
    const isRaster = item.type === 'gibs';
    const rasterBadge = isRaster ? (
      <button
        type="button"
        className="badge-raster"
        title={note || '栅格瓦片图层'}
        aria-label={`栅格图层，${note || '原生 z' + (item.maxLevel ?? 6)}`}
        onClick={(e) => {
          e.stopPropagation();
          setRasterNote((cur) => (cur === item.id ? null : item.id));
        }}
      >
        栅格 · 原生 z{item.maxLevel ?? 6}
      </button>
    ) : null;
    return (
      <Row
        key={item.id}
        title={item.name}
        sub={sub || undefined}
        meta={meta || undefined}
        badge={rasterBadge}
        note={rasterNote === item.id && note ? note : undefined}
        on={on}
        busy={busy}
        onClick={() => onCatalogToggle(item, !on)}
      />
    );
  }

  /** 城市分组的一行：名称 + 要素数徽标 + 开关（默认全关） */
  function cityRow(item: CityLayerItem) {
    const st = cityStates[item.id];
    const on = !!st?.on;
    return (
      <Row
        key={item.id}
        title={item.name}
        badge={
          <span className="badge-count" title={`${item.name}：${item.count ?? '—'} 个要素`}>
            {item.count ?? '—'}
          </span>
        }
        on={on}
        busy={!!st?.busy}
        onClick={() => onCityToggle(item, !on)}
      />
    );
  }

  function cityBody() {
    if (cityError) {
      return (
        <div className="pl-fallback">
          <span>图层目录暂不可用：{cityError}</span>
          <button onClick={onReloadCity}>重试</button>
        </div>
      );
    }
    if (cityLoading && !city.length) {
      return (
        <div className="pl-loading">
          <span className="spin sm" aria-hidden="true" /> 正在读取城市数据…
        </div>
      );
    }
    if (!city.length) return <div className="pl-empty">暂无可用城市图层</div>;
    return <>{city.map(cityRow)}</>;
  }

  function catalogBody(items: LayerCatalogItem[], emptyText: string, showError = true) {
    if (catalogError) {
      if (!showError) return null;
      return (
        <div className="pl-fallback">
          <span>图层目录暂不可用：{catalogError}</span>
          <button onClick={onReloadCatalog}>重试</button>
        </div>
      );
    }
    if (catalogLoading && !catalog.length) {
      return (
        <div className="pl-loading">
          <span className="spin sm" aria-hidden="true" /> 正在读取图层目录…
        </div>
      );
    }
    if (!items.length) return <div className="pl-empty">{emptyText}</div>;
    return <>{items.map(catalogRow)}</>;
  }

  return (
    <section className={`layer-panel glass ${open ? 'open' : ''}`} aria-hidden={!open}>
      <div className="panel-head">
        <h2>图层</h2>
        <button className="close" onClick={onClose} aria-label="关闭">
          ×
        </button>
      </div>

      <div className="pl-group">
        <div className="pl-label">底图</div>
        <div className={`seg ${basemaps.length > 3 ? 'wrap' : ''}`}>
          {basemaps.map((b) => (
            <button
              key={b.id}
              className={`seg-item ${basemapId === b.id ? 'on' : ''}`}
              onClick={() => onBasemap(b.id)}
              title={b.name}
            >
              {BASEMAP_LABELS[b.id] ?? b.name}
            </button>
          ))}
        </div>
        {BASE_TOGGLES.map(legacyRow)}
      </div>

      {/* v1.5：三维开关，放在「气象」之上；不可用时置灰（未配置 Cesium Ion token） */}
      <div className="pl-group">
        <div className="pl-label">三维</div>
        <Row
          title="地形起伏"
          sub={
            threeAvail.terrain
              ? 'Cesium World Terrain · 切换不重置视角'
              : '未配置 Cesium Ion token'
          }
          on={three.terrain}
          busy={threeBusy.terrain}
          disabled={!threeAvail.terrain}
          onClick={() => onToggle3D('terrain', !three.terrain)}
        />
        <Row
          title="3D 建筑"
          sub={
            threeAvail.buildings
              ? 'OSM 3D 建筑 · 放大到城市级可见'
              : '未配置 Cesium Ion token'
          }
          on={three.buildings}
          busy={threeBusy.buildings}
          disabled={!threeAvail.buildings}
          onClick={() => onToggle3D('buildings', !three.buildings)}
        />
      </div>

      <div className="pl-group">
        <div className="fm-head">
          <span className="pl-label fm-title">气象</span>
          <div className="seg seg-sm fm-seg" role="group" aria-label="气象场渲染模式">
            {FIELD_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`seg-item ${fieldMode === m.id ? 'on' : ''}`}
                aria-pressed={fieldMode === m.id}
                title={`${m.label}${m.fill === 'none' ? '（无填充）' : ''}`}
                onClick={() => onFieldMode(m.id)}
              >
                {m.short}
              </button>
            ))}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={!fieldModePinned}
            aria-label="自动切换渲染模式"
            className={`fm-auto ${fieldModePinned ? '' : 'on'}`}
            title="自动：同时打开 ≥2 个气象场 → 纯等值线；回到 1 个 → 分层设色"
            onClick={() => onFieldModeAuto(fieldModePinned)}
          >
            自动
          </button>
        </div>
        <div className="fm-note">
          {fieldModePinned
            ? '手动锁定 · 叠加时也是此档'
            : `自动 · 当前 ${openFieldCount} 层${openFieldCount >= 2 ? '（≥2 切纯线）' : ''}`}
        </div>
        {WEATHER_TOGGLES.map(legacyRow)}
        {catalogBody(weather, '暂无可用气象图层')}
      </div>

      <div className="pl-group">
        <div className="pl-label">海洋</div>
        {catalogBody(ocean, '暂无可用海洋图层', false)}
      </div>

      {/* v1.8「城市」：放在海洋之后、我的标记之前；标题显示城市名，全部默认关闭 */}
      <div className="pl-group">
        <div className="pl-label">城市 · {cityName}</div>
        {cityBody()}
      </div>

      {/* v1.6「我的标记」：总开关 + 列表 + 导出 */}
      <div className="pl-group">
        <div className="pl-label pl-label-row">
          <span>我的标记</span>
          <span className="pl-label-count">
            {markers.length}/{MAX_MARKERS}
          </span>
          <button
            role="switch"
            aria-label="显示我的标记"
            aria-checked={markersVisible}
            className={`switch sm ${markersVisible ? 'on' : ''}`}
            onClick={() => onToggleMarkers(!markersVisible)}
          >
            <i />
          </button>
        </div>
        {markers.length === 0 ? (
          <div className="pl-empty">点地球，在天气面板点「☆ 收藏」即可保存地点</div>
        ) : (
          <ul className={`mk-list ${markersVisible ? '' : 'dim'}`}>
            {markers.map((m) => (
              <li className="mk-row" key={m.id}>
                <div className="mk-txt">
                  <strong title={m.name}>{m.name}</strong>
                  <span>{coordText(m.lat, m.lon)}</span>
                </div>
                <div className="mk-btns">
                  <button onClick={() => onLocateMarker(m)} aria-label={`定位到 ${m.name}`}>
                    定位
                  </button>
                  <button className="del" onClick={() => onDeleteMarker(m.id)} aria-label={`删除 ${m.name}`}>
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <button className="mk-export" onClick={onExportMarkers} disabled={!markers.length}>
          导出 GeoJSON（{markers.length} 点）
        </button>
      </div>

      <div className="pl-group">
        <div className="pl-label">经纬度定位</div>
        <div className="pl-coord">
          <input
            value={coord}
            onChange={(e) => {
              setCoord(e.target.value);
              setErr('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') jump();
            }}
            placeholder="39.9,116.4"
            inputMode="text"
            enterKeyHint="go"
            aria-label="经纬度"
          />
          <button onClick={jump}>定位</button>
        </div>
        {err && <div className="pl-err">{err}</div>}
      </div>
    </section>
  );
}
