import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
// Tokens and primitives first, then the per-view sheets that build on them.
import './styles.css';
import './styles/workspace.css';
import './styles/scheduler.css';
import './styles/memory.css';
import './styles/labs.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root container #root not found.');
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
