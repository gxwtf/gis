import { fmtCoord, fmtHeight, fmtClock } from '../lib/format';

interface Props {
  lon: number;
  lat: number;
  height: number;
  dataTs: number | null;
  attribution: string;
  hint?: string;
}

export function StatusBar({ lon, lat, height, dataTs, attribution, hint }: Props) {
  return (
    <footer className="statusbar">
      <span className="sb-item">
        <i className="dot" />
        {fmtCoord(lat, lon)}
      </span>
      <span className="sb-item">相机高 {fmtHeight(height)}</span>
      <span className="sb-item">数据时间 {fmtClock(dataTs)}</span>
      {attribution && <span className="sb-item attr">{attribution}</span>}
      {hint && <span className="sb-item hint">{hint}</span>}
    </footer>
  );
}
