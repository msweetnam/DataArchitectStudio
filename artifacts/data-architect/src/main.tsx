import { createRoot } from 'react-dom/client';

import App from './App';
import { ErrorBoundary } from '@/components/error-boundary';

import './index.css';

// Resizing the workbench panels makes React Flow re-measure nodes inside a
// ResizeObserver callback, so the browser defers some notifications to the next
// frame and reports "ResizeObserver loop ..." as an error event with no Error
// object. It is harmless, but the dev error overlay treats it as a crash.
// Capture-phase listeners on window run before the overlay's listener.
window.addEventListener(
  'error',
  (e) => {
    if (e.message?.startsWith('ResizeObserver loop')) e.stopImmediatePropagation();
  },
  true,
);

createRoot(document.getElementById('root')!, {
  // Keeps caught errors off reportError(), which would raise the dev overlay.
  onCaughtError: (error, errorInfo) => {
    console.error(error, errorInfo.componentStack);
  },
}).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);
