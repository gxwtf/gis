import { fmtHourLabel } from '../lib/format';

interface Props {
  time: string[];
  temp: number[];
  pop: number[];
}

/** 纯手写 SVG：未来 24h 温度折线 + 降水概率柱 */
export function HourlyChart({ time, temp, pop }: Props) {
  const n = Math.min(24, time.length, temp.length);
  if (n < 2) return <div className="chart-empty">暂无逐时数据</div>;

  const W = 360;
  const H = 156;
  const padL = 8;
  const padR = 8;
  const top = 30;
  const baseY = H - 30; // 降水柱基线
  const plotW = W - padL - padR;

  const temps = temp.slice(0, n);
  const probs = pop.slice(0, n).map((v) => (Number.isFinite(v) ? v : 0));
  const tMin = Math.min(...temps);
  const tMax = Math.max(...temps);
  const span = Math.max(1, tMax - tMin);
  const lo = tMin - span * 0.25;
  const hi = tMax + span * 0.25;

  const x = (i: number) => padL + (plotW * i) / (n - 1);
  const y = (v: number) => top + (H - 30 - top) * (1 - (v - lo) / (hi - lo));

  const line = temps.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const area = `${line} L${x(n - 1).toFixed(1)},${H - 30} L${padL},${H - 30} Z`;

  const maxIdx = temps.indexOf(tMax);
  const minIdx = temps.indexOf(tMin);
  const barW = Math.max(2.2, plotW / n - 2.4);

  return (
    <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="未来 24 小时温度与降水概率">
      <defs>
        <linearGradient id="tg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffb454" stopOpacity="0.34" />
          <stop offset="1" stopColor="#ffb454" stopOpacity="0" />
        </linearGradient>
      </defs>

      {[0, 1, 2].map((k) => {
        const yy = top + ((H - 30 - top) * k) / 2;
        return <line key={k} x1={padL} x2={W - padR} y1={yy} y2={yy} stroke="rgba(255,255,255,.07)" strokeWidth="1" />;
      })}

      {/* 降水概率柱 */}
      {probs.map((p, i) => {
        const h = (Math.min(100, Math.max(0, p)) / 100) * 46;
        return (
          <rect
            key={`p${i}`}
            x={x(i) - barW / 2}
            y={baseY - h}
            width={barW}
            height={h}
            rx={1.4}
            fill="rgba(74,168,255,.5)"
          />
        );
      })}

      <path d={area} fill="url(#tg)" />
      <path d={line} fill="none" stroke="#ffb454" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />

      {temps.map((v, i) =>
        i % 3 === 0 || i === n - 1 ? (
          <circle key={`d${i}`} cx={x(i)} cy={y(v)} r={i === n - 1 ? 3 : 2} fill="#ffd79a" stroke="#1a1206" strokeWidth="0.8" />
        ) : null,
      )}

      <text x={x(maxIdx)} y={y(tMax) - 7} textAnchor="middle" className="cx-label max">
        {Math.round(tMax)}°
      </text>
      <text x={x(minIdx)} y={y(tMin) + 14} textAnchor="middle" className="cx-label min">
        {Math.round(tMin)}°
      </text>

      {time.slice(0, n).map((t, i) =>
        i % 6 === 0 ? (
          <text key={`t${i}`} x={x(i)} y={H - 9} textAnchor={i === 0 ? 'start' : 'middle'} className="cx-time">
            {fmtHourLabel(t)}
          </text>
        ) : null,
      )}
      <text x={W - padR} y={H - 9} textAnchor="end" className="cx-time">
        {fmtHourLabel(time[n - 1])}
      </text>
      <text x={padL} y={16} className="cx-legend">
        温度 °C
      </text>
      <text x={padL + 58} y={16} className="cx-legend rain">
        降水概率 %
      </text>
    </svg>
  );
}
