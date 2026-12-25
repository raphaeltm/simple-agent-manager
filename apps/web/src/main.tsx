import './app.css';
import './index.css';
import './styles/acp-chat.css';

import React from 'react';
import ReactDOM from 'react-dom/client';

import App from './App';
import { applyThemeAttribute, readStoredTheme } from './contexts/ThemeContext';
import { initAnalytics } from './lib/analytics';
import { getAnalyticsApiUrl, getClientErrorsApiUrl } from './lib/api';
import { initErrorReporter } from './lib/error-reporter';
import { startMobileViewportSync } from './lib/mobile-viewport';
import { registerAppServiceWorker } from './lib/pwa';
import { startSavedIdentity } from './lib/saved-identity';

// Pre-paint theme init: resolve the persisted preference (dark | light |
// system; default system) and apply the effective `data-ui-theme` before first
// render so there is no flash of the wrong theme (FOUC). `system` is resolved
// inline against the OS color-scheme media query inside applyThemeAttribute.
applyThemeAttribute(readStoredTheme());

// Before anything that can send a request: on a page load that shows a saved chat first, nothing
// leaves the page until the server has said who is signed in.
startSavedIdentity();

const stopViewportSync = startMobileViewportSync();
registerAppServiceWorker({ enabled: import.meta.env.PROD });
initErrorReporter(getClientErrorsApiUrl());
initAnalytics(getAnalyticsApiUrl());

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    stopViewportSync();
  });
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('main.tsx: could not find #root element to mount the app');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
