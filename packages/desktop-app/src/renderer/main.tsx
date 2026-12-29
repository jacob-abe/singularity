import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import './navigation.css';

// Apply saved theme before first render to avoid flash
window.singularity.settings.get().then((settings) => {
  if (settings.theme === 'light') {
    document.documentElement.setAttribute('data-theme', 'light');
  }
});

const container = document.getElementById('root');
if (!container) throw new Error('Root element not found');

const root = createRoot(container);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
