import type { RadarFrame } from '../lib/types';
import { fmtRadarTime, radarFrameLabel } from '../lib/format';

interface Props {
  frames: RadarFrame[];
  index: number;
  playing: boolean;
  loading: boolean;
  error: string;
  onTogglePlay: () => void;
  onSeek: (i: number) => void;
  onClose: () => void;
  onRetry: () => void;
}

export function RadarBar({
  frames,
  index,
  playing,
  loading,
  error,
  onTogglePlay,
  onSeek,
  onClose,
  onRetry,
}: Props) {
  const cur = frames[index];
  const baseTs = frames[0]?.time;
  // 契约 v1.1 A：past=实况；nowcast / forecast 一律按「预报」橙色标签
  const isForecast = !!cur && cur.type !== 'past';
  const badgeText = radarFrameLabel(cur?.type);
  const futureCount = frames.filter((f) => f.type !== 'past').length;

  return (
    <div className="radar-bar glass" role="group" aria-label="雷达时间轴">
      <button
        className="play"
        onClick={onTogglePlay}
        disabled={!frames.length || loading}
        aria-label={playing ? '暂停' : '播放'}
      >
        {playing ? (
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <rect x="5.4" y="4" width="3.6" height="12" rx="1" fill="currentColor" />
            <rect x="11" y="4" width="3.6" height="12" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
            <path d="M6.4 3.8 16 10l-9.6 6.2V3.8Z" fill="currentColor" />
          </svg>
        )}
      </button>

      <div className="radar-mid">
        <div className="radar-top">
          <span className="rb-title">雷达回波</span>
          {loading && <span className="rb-note">加载中…</span>}
          {error && !loading && <span className="rb-note err">加载失败</span>}
          {!loading && !error && cur && (
            <>
              <span
                className={`rb-badge ${isForecast ? 'forecast' : ''}`}
                title={isForecast ? '短时预报帧（RainViewer nowcast）' : '实况观测帧'}
              >
                {badgeText}
              </span>
              <span className="rb-time">{fmtRadarTime(cur.time, baseTs)}</span>
              {futureCount > 0 && (
                <span className="rb-legend">
                  <i className="past" />
                  实况 <i className="fc" />
                  预报
                </span>
              )}
              <span className="rb-count">
                {index + 1}/{frames.length}
              </span>
            </>
          )}
          <button className="rb-close" onClick={onClose} aria-label="关闭雷达">
            ×
          </button>
        </div>

        {frames.length > 0 ? (
          <div className="slider-wrap">
            <input
              type="range"
              min={0}
              max={Math.max(0, frames.length - 1)}
              step={1}
              value={index}
              onChange={(e) => onSeek(Number(e.target.value))}
              aria-label="雷达帧"
            />
            <div className="slider-ticks" aria-hidden="true">
              {frames.map((f, i) => (
                <i key={f.time + i} className={`${i <= index ? 'done' : ''} ${f.type !== 'past' ? 'fc' : ''}`} />
              ))}
            </div>
            <div className="slider-labels" aria-hidden="true">
              <span>{fmtRadarTime(frames[0]?.time, baseTs)}</span>
              <span>{fmtRadarTime(frames[Math.floor((frames.length - 1) / 2)]?.time, baseTs)}</span>
              <span>{fmtRadarTime(frames[frames.length - 1]?.time, baseTs)}</span>
            </div>
          </div>
        ) : (
          <div className="radar-empty">
            {error ? (
              <button className="retry small" onClick={onRetry}>
                重新加载
              </button>
            ) : (
              <span>正在获取雷达帧…</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
