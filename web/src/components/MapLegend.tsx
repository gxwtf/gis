/**
 * 右下角图层图例（契约 v1.3 I-4）。
 * 每个打开的图层一条：色条 + 单位 + 数据来源 + note；
 * 多个同时打开纵向堆叠，最多显示 3 个，超出的折叠成「+N」（点开全部展示）。
 * 雷达 / 降水沿用 v1.2 的固定色条，新增图层用 scales.ts 生成的 CSS 渐变，两者同一套排版。
 */
import { useState } from 'react';

export interface LegendEntry {
  key: string;
  title: string;
  unit?: string;
  attribution?: string;
  note?: string;
  /** field 图层的数据时刻 */
  time?: string;
  dotColor?: string;
  /** 内置色条（雷达 / 降水强度） */
  barClass?: 'radar' | 'precip';
  /** 自定义色条（scales.ts 的 scaleCssGradient） */
  gradient?: string;
  /** 精确刻度：百分比定位 */
  ticks?: Array<{ pct: number; label: string }>;
  /** 内置色条的等距刻度文字 */
  tickLabels?: string[];
}

interface Props {
  entries: LegendEntry[];
  /** 雷达时间轴展开时上移，避免遮挡 */
  raised?: boolean;
}

/** 最多同时展示的图例数 */
const MAX_VISIBLE = 3;

export function MapLegend({ entries, raised }: Props) {
  const [expanded, setExpanded] = useState(false);
  if (!entries.length) return null;

  const overflow = entries.length - MAX_VISIBLE;
  const shown = expanded || overflow <= 0 ? entries : entries.slice(0, MAX_VISIBLE);
  const hidden = overflow > 0 && !expanded ? overflow : 0;

  return (
    <aside className={`map-legend glass ${raised ? 'raised' : ''}`} aria-label="图层图例">
      {shown.map((e) => (
        <div className="ml-block" key={e.key}>
          <div className="ml-head">
            <i
              className={`ml-dot ${e.dotColor ? 'custom' : ''}`}
              style={e.dotColor ? { background: e.dotColor } : undefined}
            />
            {e.title}
            {e.attribution ? <em>{e.attribution}</em> : null}
          </div>
          {(e.barClass || e.gradient) && (
            <div
              className={`ml-bar ${e.barClass ?? 'scale'}`}
              style={e.gradient ? { background: e.gradient } : undefined}
              aria-hidden="true"
            />
          )}
          {e.ticks?.length ? (
            <div className="ml-ticks abs" aria-hidden="true">
              {e.ticks.map((t) => (
                <span key={`${t.pct}-${t.label}`} style={{ left: `${t.pct}%` }}>
                  {t.label}
                </span>
              ))}
            </div>
          ) : e.tickLabels?.length ? (
            <div className="ml-ticks" aria-hidden="true">
              {e.tickLabels.map((t) => (
                <span key={t}>{t}</span>
              ))}
            </div>
          ) : null}
          {e.unit ? <div className="ml-unit">{e.unit}</div> : null}
          {(e.note || e.time) && (
            <p className="ml-note">
              {e.note}
              {e.time ? `${e.note ? ' · ' : ''}数据时刻 ${e.time}` : ''}
            </p>
          )}
        </div>
      ))}
      {hidden > 0 && (
        <button className="ml-more" onClick={() => setExpanded(true)}>
          +{hidden} 个图层
        </button>
      )}
      {expanded && overflow > 0 && (
        <button className="ml-more" onClick={() => setExpanded(false)}>
          收起
        </button>
      )}
    </aside>
  );
}
