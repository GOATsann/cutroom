import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Fonts ship inside the app (it works offline): Inter for the UI, Geist Mono for numbers.
import '@fontsource-variable/inter/opsz.css';
import '@fontsource/geist-mono/400.css';
import '@fontsource/geist-mono/500.css';
import './styles/tokens.css';
import './styles/app.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
