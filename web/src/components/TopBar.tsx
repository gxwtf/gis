import { useRef, useState } from 'react';
import { getGeocode } from '../lib/api';
import type { GeoResult } from '../lib/types';

interface Props {
  onLocate: (lon: number, lat: number, label?: string, height?: number) => void;
  onToggleLayers: () => void;
  layersOpen: boolean;
  onScreenshot: () => void;
  onHome: () => void;
  busy?: boolean;
}

function parseLatLon(text: string): { lat: number; lon: number } | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!isFinite(lat) || !isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

export function TopBar({ onLocate, onToggleLayers, layersOpen, onScreenshot, onHome }: Props) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<GeoResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [err, setErr] = useState('');
  const [coord, setCoord] = useState('');
  const [coordErr, setCoordErr] = useState('');
  const [open, setOpen] = useState(false);
  const blurTimer = useRef<number | null>(null);

  async function submitSearch() {
    const key = q.trim();
    if (!key) return;
    setSearching(true);
    setErr('');
    setOpen(true);
    try {
      const list = await getGeocode(key, 6);
      setResults(list);
      if (!list.length) setErr('没有找到匹配的地点');
    } catch (e) {
      setErr((e as Error).message || '搜索失败');
      setResults([]);
    } finally {
      setSearching(false);
    }
  }

  function choose(r: GeoResult) {
    onLocate(r.lon, r.lat, r.name, 150000);
    setOpen(false);
    setQ(r.name);
  }

  function submitCoord() {
    const p = parseLatLon(coord);
    if (!p) {
      setCoordErr('格式应为 纬度,经度，如 39.9,116.4');
      return;
    }
    setCoordErr('');
    onLocate(p.lon, p.lat, `${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}`, 60000);
  }

  return (
    <header className="topbar">
      <div className="brand glass">
        <svg viewBox="0 0 32 32" width="26" height="26" aria-hidden="true">
          <circle cx="16" cy="16" r="13" fill="none" stroke="url(#bg1)" strokeWidth="1.6" />
          <ellipse cx="16" cy="16" rx="6" ry="13" fill="none" stroke="#6fd6ff" strokeOpacity=".55" strokeWidth="1" />
          <path d="M3.4 16h25.2" stroke="#6fd6ff" strokeOpacity=".45" strokeWidth="1" />
          <circle cx="16" cy="16" r="3.2" fill="#35c3ff" />
          <defs>
            <linearGradient id="bg1" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#7ef0ff" />
              <stop offset="1" stopColor="#2f7fff" />
            </linearGradient>
          </defs>
        </svg>
        <div className="brand-txt">
          <strong>广学 GIS</strong>
          <span>3D 地球 · 实时气象</span>
        </div>
      </div>

      <div className="search-wrap glass">
        <svg className="ico" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
          <circle cx="8.6" cy="8.6" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="m13 13 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitSearch();
            if (e.key === 'Escape') setOpen(false);
          }}
          onFocus={() => {
            if (blurTimer.current) window.clearTimeout(blurTimer.current);
            if (results.length || err) setOpen(true);
          }}
          onBlur={() => {
            blurTimer.current = window.setTimeout(() => setOpen(false), 160);
          }}
          placeholder="搜索地名，回车确认（如：上海）"
          enterKeyHint="search"
          aria-label="地名搜索"
        />
        {q && (
          <button
            className="clear-btn"
            aria-label="清空"
            onPointerDown={(e) => {
              e.preventDefault();
              setQ('');
              setResults([]);
              setOpen(false);
            }}
          >
            ×
          </button>
        )}

        {open && (
          <div className="search-drop">
            {searching && <div className="drop-note">搜索中…</div>}
            {!searching && err && <div className="drop-note err">{err}</div>}
            {!searching &&
              results.map((r, i) => (
                <button
                  key={`${r.lat}-${r.lon}-${i}`}
                  className="drop-item"
                  title={r.originalDisplayName || r.displayName}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    choose(r);
                  }}
                >
                  <span className="di-name">
                    {r.name}
                    {r.translated ? <em className="di-tr" title="已译为中文">译</em> : null}
                  </span>
                  <span className="di-sub">{r.displayName}</span>
                  <span className="di-coord">
                    {r.lat.toFixed(3)}, {r.lon.toFixed(3)}
                  </span>
                </button>
              ))}
          </div>
        )}
      </div>

      <div className="coord-wrap glass">
        <input
          value={coord}
          onChange={(e) => {
            setCoord(e.target.value);
            setCoordErr('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitCoord();
          }}
          placeholder="经纬度 39.9,116.4"
          aria-label="经纬度跳转"
          enterKeyHint="go"
        />
        <button onPointerDown={(e) => { e.preventDefault(); submitCoord(); }} className="mini-btn">
          跳转
        </button>
        {coordErr && <div className="coord-err">{coordErr}</div>}
      </div>

      <div className="top-actions">
        <button className={`act ${layersOpen ? 'on' : ''}`} onClick={onToggleLayers} aria-label="图层控制">
          <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
            <path d="m10 2.6 7.4 3.8L10 10.2 2.6 6.4 10 2.6Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            <path d="m3 10.4 7 3.6 7-3.6M3 14.2l7 3.6 7-3.6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span>图层</span>
        </button>
        <button className="act" onClick={onScreenshot} aria-label="截图">
          <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
            <rect x="2.6" y="5.6" width="14.8" height="10.4" rx="2.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <circle cx="10" cy="10.8" r="2.9" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M7.4 5.6 8.6 3.6h2.8l1.2 2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span>截图</span>
        </button>
        <button className="act icon-only" onClick={onHome} aria-label="回到中国">
          <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true">
            <path d="M10 3.2 3.4 9.4h2.2v7h8.8v-7h2.2L10 3.2Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
    </header>
  );
}
