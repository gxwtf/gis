import type { ClimateMonth } from '../lib/types';

interface Props {
  months: ClimateMonth[];
}

/**
 * 纯手写 SVG：12 个月气候态——蓝色柱 = 月平均降水量（mm/月），橙色线 = 月平均气温（°C）。
 * 双 Y 轴各自独立缩放，只用于看全年走势；具体数值在下方月份明细里。
 */
export function ClimateChart({ months }: Props) {
  const n = months.length;
  if (n !== 12) return <div className="chart-empty">暂无气候数据</div>;

  const W = 360;
  const H = 168;
  const padL = 10;
  const padR = 10;
  const top = 26;
  const baseY = H - 24;
  const plotW = W - padL - padR;
  const plotH = baseY - top;

  const temps = months.map((m) => m.temperature);
  const precs = months.map((m) => m.precipitation);
  const validT = temps.filter((v): v is number => Number.isFinite(v as number));
  const validP = precs.filter((v): v is number => Number.isFinite(v as number));
  const tMin = validT.length ? Math.min(...validT) : 0;
  const tMax = validT.length ? Math.max(...validT) : 1;
  const tSpan = Math.max(1, tMax - tMin);
  const tLo = tMin - tSpan * 0.18;
  const tHi = tMax + tSpan * 0.18;
  const pMax = Math.max(1, ...validP) * 1.12;

  const step = plotW / n;
  const x = (i: number) => padL + step * (i + 0.5);
  const yT = (v: number) => top + plotH * (1 - (v - tLo) / (tHi - tLo));
  const barW = Math.max(6, step * 0.52);

  let line = '';
  let started = false;
  temps.forEach((v, i) => {
    if (!Number.isFinite(v as number)) {
      started = false;
      return;
    }
    line += `${started ? 'L' : 'M'}${x(i).toFixed(1)},${yT(v as number).toFixed(1)} `;
    started = true;
  });

  const tMaxIdx = temps.findIndex((v) => v === tMax);
  const tMinIdx = temps.findIndex((v) => v === tMin);

  return (
    <svg className="chart climate-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="12 个月平均气温与降水量">
      {[0, 1, 2].map((k) => {
        const yy = top + (plotH * k) / 2;
        return (
          <line key={k} x1={padL} x2={W - padR} y1={yy} y2={yy} stroke="rgba(255,255,255,.07)" strokeWidth="1" />
        );
      })}

      {/* 月平均降水量柱 */}
      {months.map((m, i) => {
        const p = Number.isFinite(m.precipitation as number) ? (m.precipitation as number) : 0;
        const h = Math.max(0, (p / pMax) * plotH);
        return (
          <rect
            key={`p${i}`}
            x={x(i) - barW / 2}
            y={baseY - h}
            width={barW}
            height={h}
            rx={2}
            fill="rgba(74,168,255,.42)"
          />
        );
      })}

      {/* 月平均气温折线 */}
      <path d={line} fill="none" stroke="#ffb454" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      {temps.map((v, i) =>
        Number.isFinite(v as number) ? (
          <circle key={`t${i}`} cx={x(i)} cy={yT(v as number)} r={2.2} fill="#ffd79a" stroke="#1a1206" strokeWidth="0.7" />
        ) : null,
      )}

      {tMaxIdx >= 0 && validT.length ? (
        <text x={x(tMaxIdx)} y={Math.max(12, yT(tMax) - 7)} textAnchor="middle" className="cx-label max">
          {Math.round(tMax)}°
        </text>
      ) : null}
      {tMinIdx >= 0 && validT.length ? (
        <text x={x(tMinIdx)} y={Math.min(baseY - 4, yT(tMin) + 13)} textAnchor="middle" className="cx-label min">
          {Math.round(tMin)}°
        </text>
      ) : null}

      {months.map((m, i) => (
        <text key={`m${i}`} x={x(i)} y={H - 8} textAnchor="middle" className="cx-time">
          {m.month}
        </text>
      ))}
      <text x={padL} y={15} className="cx-legend">
        气温 °C
      </text>
      <text x={padL + 58} y={15} className="cx-legend rain">
        月降水 mm
      </text>
      <text x={W - padR} y={15} textAnchor="end" className="cx-time">
        月份
      </text>
    </svg>
  );
}
