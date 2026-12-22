import { CITIES } from '../lib/cities';

interface Props {
  active?: string;
  onPick: (c: (typeof CITIES)[number]) => void;
}

export function CityBar({ active, onPick }: Props) {
  return (
    <nav className="citybar" aria-label="城市快捷栏">
      {CITIES.map((c) => (
        <button key={c.name} className={`chip ${active === c.name ? 'on' : ''}`} onClick={() => onPick(c)}>
          {c.name}
        </button>
      ))}
    </nav>
  );
}
