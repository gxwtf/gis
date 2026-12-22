import { createRoot } from 'react-dom/client';
import App from './App';
import './styles/base.css';
import './styles/panels.css';
import './styles/responsive.css';

const el = document.getElementById('root');
if (el) createRoot(el).render(<App />);
