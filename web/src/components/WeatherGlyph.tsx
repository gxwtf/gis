import type { WeatherIcon } from '../lib/types';

/** 手写 SVG 天气图标（不引图标库） */
const PATHS: Record<WeatherIcon, { d: string; extra?: string }> = {
  clear: { d: 'M12 5.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z' },
  'mostly-clear': { d: 'M12 5a5.6 5.6 0 1 0 0 11.2A5.6 5.6 0 0 0 12 5Z' },
  'partly-cloudy': { d: 'M9.5 9.2a4.6 4.6 0 1 0 1.2 9H15a3.6 3.6 0 0 0 .4-7.2A4.2 4.2 0 0 0 9.5 9.2Z' },
  overcast: { d: 'M7.6 10.2a4 4 0 0 0-.5 8h9.4a3.4 3.4 0 0 0 .3-6.8 4.5 4.5 0 0 0-9.2-1.2Z' },
  fog: { d: 'M5 9h14M4 13h16M6 17h12' },
  drizzle: { d: 'M7.6 8.2a4 4 0 0 0-.4 8h9.2a3.3 3.3 0 0 0 .2-6.6 4.4 4.4 0 0 0-9-1.4ZM9 18.4l-.9 2.2M13 18.4l-.9 2.2M17 18.4l-.9 2.2' },
  rain: { d: 'M7.6 8.2a4 4 0 0 0-.4 8h9.2a3.3 3.3 0 0 0 .2-6.6 4.4 4.4 0 0 0-9-1.4ZM8.4 18.2l-1.2 3M12.6 18.2l-1.2 3M16.8 18.2l-1.2 3' },
  'heavy-rain': { d: 'M7.6 7.6a4 4 0 0 0-.4 8h9.2a3.3 3.3 0 0 0 .2-6.6 4.4 4.4 0 0 0-9-1.4ZM8 17.4l-1.6 4M12 17.4l-1.6 4M16 17.4l-1.6 4M20 17.4l-1.6 4' },
  snow: { d: 'M12 4v16M5 8l14 8M19 8 5 16' },
  thunder: { d: 'M7.6 8a4 4 0 0 0-.4 8h9.2a3.3 3.3 0 0 0 .2-6.6A4.4 4.4 0 0 0 7.6 8ZM13.4 17l-3 4.6h2.4l-.8 3.2' },
  unknown: { d: 'M12 17.6h.01M9.6 9.2a2.6 2.6 0 1 1 3.6 2.4c-.7.4-1.2 1-1.2 2v.6' },
};

export function WeatherGlyph({
  icon,
  size = 28,
  className = '',
}: {
  icon?: WeatherIcon;
  size?: number;
  className?: string;
}) {
  const key: WeatherIcon = icon && PATHS[icon] ? icon : 'unknown';
  const solid = key === 'clear' || key === 'mostly-clear' || key === 'partly-cloudy' || key === 'overcast' || key === 'snow';
  return (
    <svg
      className={`wglyph ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 26"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[key].d} fill={solid ? 'currentColor' : 'none'} fillOpacity={solid ? 0.22 : 0} />
    </svg>
  );
}
