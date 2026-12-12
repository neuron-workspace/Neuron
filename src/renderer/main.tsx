import React from 'react';
import ReactDOM from 'react-dom/client';
// Tailwind's font-mono and the terminal both ask for JetBrains Mono, which was
// never shipped: each machine fell back to its own monospace, with its own
// character width -- and a terminal sized for one width wraps wrongly in another.
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './index.css';
import { platform } from './lib/platform';

// Before the first paint: the app chunks load lazily, and the platform's safe areas
// and typography must not wait for them.
document.body.classList.add(`platform-${platform}`);

const App = React.lazy(() => new URLSearchParams(window.location.search).get('window') === 'settings'
  ? import('./features/settings/SettingsApp') : import('./shell/App'));

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><React.Suspense fallback={null}><App /></React.Suspense></React.StrictMode>
);
