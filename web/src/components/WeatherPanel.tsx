import { useCallback, useEffect, useState } from 'react';
import { getWeather, getClimate, apiTs } from '../lib/api';
import type { ClimateData, ReverseResult, WeatherData } from '../lib/types';
import { coordText } from '../lib/markers';
import { WeatherGlyph } from './WeatherGlyph';
import { HourlyChart } from './HourlyChart';
import { ClimateChart } from './ClimateChart';
import { fmtClock, fmtDateLabel, fmtHourLabel, windArrow } from '../lib/format';

export interface WeatherTarget {
  lat: number;
  lon: number;
  label?: string;
}

interface Props {
  target: WeatherTarget | null;
  onClose: () => void;
  onDataTs: (ts: number) => void;
  /** 逆地理结果（可能为 null：接口未部署 / 失败 → 显示坐标） */
  place?: ReverseResult | null;
  /** 地名请求中（标题先显示坐标，固定高度占位，不抖动） */
  placeLoading?: boolean;
  /** 当前点是否已在「我的标记」里（名字相同 ±1 米） */
  saved?: boolean;
  /** 收藏回调：返回 false 表示本地存储不可用（仅内存） */
  onSave?: (name: string) => void;
}

function aqiClass(level?: string) {
  if (!level) return 'aqi-na';
  if (level.includes('优')) return 'aqi-1';
  if (level.includes('良')) return 'aqi-2';
  if (level.includes('轻度')) return 'aqi-3';
  if (level.includes('中度')) return 'aqi-4';
  return 'aqi-5';
}

export function WeatherPanel({ target, onClose, onDataTs, place, placeLoading, saved, onSave }: Props) {
  const [data, setData] = useState<WeatherData | null>(null);
  const [editName, setEditName] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [updated, setUpdated] = useState<number | null>(null);
  const [climate, setClimate] = useState<ClimateData | null>(null);
  const [climateLoading, setClimateLoading] = useState(false);
  const [climateError, setClimateError] = useState('');

  const load = useCallback(async () => {
    if (!target) return;
    setLoading(true);
    setError('');
    try {
      const d = await getWeather(target.lat, target.lon);
      setData(d);
      setUpdated(apiTs());
      onDataTs(apiTs());
    } catch (e) {
      setError((e as Error).message || '天气数据获取失败');
      setData(null);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.lat, target?.lon, tick]);

  useEffect(() => {
    void load();
  }, [load]);

  // 长期平均气候：与实况/预报并行加载，失败只影响气候小区块
  useEffect(() => {
    if (!target) return undefined;
    let alive = true;
    setClimate(null);
    setClimateError('');
    setClimateLoading(true);
    getClimate(target.lat, target.lon)
      .then((d) => {
        if (!alive) return;
        setClimate(d);
        setClimateLoading(false);
      })
      .catch((e) => {
        if (!alive) return;
        setClimateError((e as Error)?.message || '气候数据获取失败');
        setClimateLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [target?.lat, target?.lon]);

  // 换点时收起收藏输入框
  useEffect(() => {
    setEditName(null);
    setSavedFlash(false);
  }, [target?.lat, target?.lon]);

  if (!target) return null;

  const cur = data?.current;
  /** 主名：逆地理 name > 传进来的 label（城市名） > 坐标 */
  const placeName = (place?.name || '').trim() || (target.label && target.label !== '选定位置' ? target.label : '');
  const coordShort = coordText(target.lat, target.lon);

  return (
    <aside className="weather-panel glass" aria-label="天气详情">
      <div className="wp-head">
        <div className="wp-title">
          <h2 className="wp-name" title={placeName || coordShort}>
            {placeName || coordShort}
          </h2>
          <span className="wp-sub">{placeLoading ? '正在解析地名…' : place?.displayName || '\u00a0'}</span>
          {place?.translated && (place.originalDisplayName || place.originalName) ? (
            <span className="wp-orig" title="原文地名">
              {place.originalDisplayName || place.originalName}
            </span>
          ) : null}
          <span className="wp-coord">
            {target.lat.toFixed(4)}°, {target.lon.toFixed(4)}°
            {updated ? ` · ${fmtClock(updated)} 更新` : ''}
          </span>
        </div>
        <div className="wp-actions">
          {onSave && (
            <button
              className={`wp-star ${saved || savedFlash ? 'on' : ''}`}
              onClick={() => {
                if (editName === null) {
                  setEditName(placeName || target.label || coordShort);
                } else {
                  setEditName(null);
                }
              }}
              aria-label="收藏为我的标记"
              aria-expanded={editName !== null}
              title="收藏为我的标记"
            >
              {saved || savedFlash ? '★ 已收藏' : '☆ 收藏'}
            </button>
          )}
          <button className="close" onClick={onClose} aria-label="关闭天气面板">
            ×
          </button>
        </div>
      </div>

      {editName !== null && onSave && (
        <form
          className="wp-star-form"
          onSubmit={(e) => {
            e.preventDefault();
            const name = editName.trim() || placeName || coordShort;
            onSave(name);
            setSavedFlash(true);
            setEditName(null);
          }}
        >
          <input
            autoFocus
            value={editName}
            maxLength={40}
            onChange={(e) => setEditName(e.target.value)}
            placeholder="给这个地点起个名字"
            aria-label="标记名称"
            enterKeyHint="done"
          />
          <button type="submit" className="wp-star-save">
            保存
          </button>
          <button type="button" className="wp-star-cancel" onClick={() => setEditName(null)}>
            取消
          </button>
        </form>
      )}

      {loading && !data && <WeatherSkeleton />}

      {error && !loading && (
        <div className="wp-error">
          <div className="wp-error-ico">!</div>
          <p>{error}</p>
          <button className="retry" onClick={() => setTick((t) => t + 1)}>
            重试
          </button>
        </div>
      )}

      {data && cur && (
        <div className={`wp-body ${loading ? 'dim' : ''}`}>
          <div className="cur">
            <div className="cur-icon">
              <WeatherGlyph icon={cur.weatherIcon} size={56} />
            </div>
            <div className="cur-temp">
              <b>{Math.round(cur.temperature)}</b>
              <span>°C</span>
            </div>
            <div className="cur-meta">
              <strong>{cur.weatherText}</strong>
              <span>
                体感 {Math.round(cur.apparent)}° · {cur.windDirectionText} {cur.windSpeed.toFixed(1)} m/s
              </span>
              <span className="cur-range">
                今 {Math.round(data.daily[0]?.tempMin ?? 0)}° ~ {Math.round(data.daily[0]?.tempMax ?? 0)}°
              </span>
            </div>
          </div>

          <div className="metrics">
            <Metric label="湿度" value={`${Math.round(cur.humidity)}%`} />
            <Metric label="气压" value={`${Math.round(cur.pressure)} hPa`} />
            <Metric label="能见度" value={`${(cur.visibility / 1000).toFixed(1)} km`} />
            <Metric label="降水" value={`${cur.precipitation.toFixed(1)} mm`} />
            <Metric label="云量" value={`${Math.round(cur.cloudCover)}%`} />
            <Metric label="紫外线" value={cur.uvIndex?.toFixed(1) ?? '—'} />
            <Metric
              label="风"
              value={
                <span className="wind-val">
                  <svg width="11" height="11" viewBox="0 0 12 12" style={{ transform: `rotate(${windArrow(cur.windDirection)}deg)` }} aria-hidden="true">
                    <path d="M6 1.4 9.6 10 6 8.2 2.4 10 6 1.4Z" fill="currentColor" />
                  </svg>
                  {cur.windGust ? `阵风 ${cur.windGust.toFixed(1)}` : '—'}
                </span>
              }
            />
            <Metric label="日出 / 日落" value={`${fmtHourLabel(data.daily[0]?.sunrise ?? '')} / ${fmtHourLabel(data.daily[0]?.sunset ?? '')}`} />
          </div>

          <section className="wp-sec">
            <h3>未来 24 小时</h3>
            <HourlyChart
              time={data.hourly.time}
              temp={data.hourly.temperature}
              pop={data.hourly.precipitationProbability}
            />
          </section>

          <section className="wp-sec">
            <h3>未来 7 天</h3>
            <ul className="daily">
              {data.daily.slice(0, 7).map((d, i) => (
                <li key={d.date}>
                  <span className="d-day">{fmtDateLabel(d.date, i)}</span>
                  <span className="d-ico" title={d.weatherText}>
                    <WeatherGlyph icon={d.weatherIcon} size={20} />
                  </span>
                  <span className="d-txt">{d.weatherText}</span>
                  <span className="d-pop">{d.precipitationProbability > 0 ? `${d.precipitationProbability}%` : ''}</span>
                  <span className="d-range">
                    <b>{Math.round(d.tempMax)}°</b>
                    <i>{Math.round(d.tempMin)}°</i>
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className="wp-sec">
            <h3>
              长期气候
              {climate ? `（${climate.period.startYear}–${climate.period.endYear} 平均）` : ''}
            </h3>
            {climateLoading ? (
              <div className="chart-empty">正在加载气候数据…</div>
            ) : climateError ? (
              <div className="chart-empty">{climateError}</div>
            ) : climate ? (
              <>
                <div className="climate-sum">
                  <span>
                    年均温
                    <b>{climate.annual.temperature == null ? '—' : `${climate.annual.temperature.toFixed(1)} °C`}</b>
                  </span>
                  <span>
                    年降水量
                    <b>{climate.annual.precipitation == null ? '—' : `${Math.round(climate.annual.precipitation)} mm`}</b>
                  </span>
                </div>
                <ClimateChart months={climate.months} />
                <div className="climate-grid" aria-label="逐月平均气温与降水量">
                  {climate.months.map((m) => (
                    <div className="climate-cell" key={m.month}>
                      <span>{m.month} 月</span>
                      <b>{m.temperature == null ? '—' : `${m.temperature.toFixed(1)}°`}</b>
                      <i>{m.precipitation == null ? '—' : `${m.precipitation.toFixed(1)} mm`}</i>
                    </div>
                  ))}
                </div>
                <p className="climate-note">
                  {climate.period.years} 年逐日数据按月聚合 · Open-Meteo Climate{climate.model ? ` · ${climate.model}` : ''}
                </p>
              </>
            ) : null}
          </section>

          {data.air ? (
            <section className="wp-sec">
              <h3>空气质量</h3>
              <div className="air">
                <div className={`air-badge ${aqiClass(data.air.aqiLevel)}`}>
                  <b>{data.air.aqi}</b>
                  <span>AQI</span>
                </div>
                <div className="air-level">{data.air.aqiLevel}</div>
                <div className="air-grid">
                  <span>PM2.5 <b>{data.air.pm25.toFixed(1)}</b></span>
                  <span>PM10 <b>{data.air.pm10.toFixed(1)}</b></span>
                  <span>O₃ <b>{data.air.ozone.toFixed(1)}</b></span>
                  <span>NO₂ <b>{data.air.no2.toFixed(1)}</b></span>
                </div>
              </div>
            </section>
          ) : (
            <section className="wp-sec">
              <h3>空气质量</h3>
              <p className="muted">上游暂未返回空气质量数据</p>
            </section>
          )}

          <div className="wp-foot">{data.attribution || 'Weather data by Open-Meteo.com'}</div>
        </div>
      )}
    </aside>
  );
}

function Metric({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="metric">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

function WeatherSkeleton() {
  return (
    <div className="wp-body skeleton" aria-busy="true">
      <div className="sk-row big">
        <div className="sk sk-circle" />
        <div className="sk sk-h1" />
        <div className="sk sk-line" />
      </div>
      <div className="sk-grid">
        {Array.from({ length: 8 }).map((_, i) => (
          <div className="sk sk-cell" key={i} />
        ))}
      </div>
      <div className="sk sk-chart" />
      {Array.from({ length: 5 }).map((_, i) => (
        <div className="sk sk-line" key={`l${i}`} />
      ))}
    </div>
  );
}
