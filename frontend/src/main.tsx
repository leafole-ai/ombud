import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Elemento raiz não encontrado.');
}

createRoot(rootElement).render(<App />);
