import React from 'react'
import ReactDOM from 'react-dom/client'
import AppRouter from './Router'
import './index.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { HelmetProvider } from 'react-helmet-async'

const queryClient = new QueryClient()

// Purge any legacy PWA / Workbox service worker & precaches so browsers always run the latest deployment
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  (async () => {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const hadController = Boolean(navigator.serviceWorker.controller);
      let removedAny = false;
      for (const reg of registrations) {
        const scriptUrl = reg.active?.scriptURL || reg.waiting?.scriptURL || reg.installing?.scriptURL || '';
        if (scriptUrl) {
          const ok = await reg.unregister();
          if (ok) removedAny = true;
        }
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        for (const k of keys) {
          await caches.delete(k);
          removedAny = true;
        }
      }
      if ((removedAny || hadController) && !sessionStorage.getItem('qubook_sw_purged_v2')) {
        sessionStorage.setItem('qubook_sw_purged_v2', '1');
        window.location.reload();
      }
    } catch {
      // Ignore SW cleanup errors
    }
  })();
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <HelmetProvider>
      <QueryClientProvider client={queryClient}>
        <AppRouter />
      </QueryClientProvider>
    </HelmetProvider>
  </React.StrictMode>
)

