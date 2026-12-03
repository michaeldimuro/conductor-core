import './lib/theme.js';
import './styles/base.css';
import './styles/layout.css';
import './styles/components.css';
import './styles/views.css';
import './styles/artifacts.css';
import './styles/icons.css';
import './styles/setup.css';
import './styles/workflows.css';
import './styles/catalog.css';
import './styles/voice.css';
import './styles/trackers.css';
import './styles/apps.css';
import './styles/chat.css';
import './styles/org-map.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.js';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
