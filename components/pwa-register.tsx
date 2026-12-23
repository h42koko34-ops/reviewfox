// File: components/pwa-register.tsx
// Registers the hand-written service worker (public/sw.js) in production
// only, surfaces an update-available banner, and offers the browser install
// prompt when the browser provides one. No Push notifications (item 8).
'use client';

import { useEffect, useRef, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

export function PwaRegister() {
  const [updateReady, setUpdateReady] = useState(false);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const waitingWorker = useRef<ServiceWorker | null>(null);
  const reloading = useRef(false);

  useEffect(() => {
    if (process.env.NODE_ENV !== 'production') return;
    if (navigator.userAgent.includes('ReviewFoxAndroid')) return;
    if (!('serviceWorker' in navigator)) return;

    const onControllerChange = () => {
      if (reloading.current) return;
      reloading.current = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);

    const onInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallEvent(event as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onInstallPrompt);

    let cancelled = false;
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        if (cancelled) return;
        if (registration.waiting && navigator.serviceWorker.controller) {
          waitingWorker.current = registration.waiting;
          setUpdateReady(true);
        }
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            // "installed" + an existing controller = an update is waiting,
            // not a first install (first install needs no banner).
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              waitingWorker.current = registration.waiting ?? installing;
              setUpdateReady(true);
            }
          });
        });
      })
      .catch(() => {
        // Registration failure (unsupported browser, CSP, offline first
        // visit) must never break the app: PWA is progressive enhancement.
      });

    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
      window.removeEventListener('beforeinstallprompt', onInstallPrompt);
    };
  }, []);

  if (dismissed || (!updateReady && !installEvent)) return null;

  return (
    <div
      role="status"
      className="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-white/15 bg-zinc-900/95 px-4 py-3 text-sm text-white shadow-lg"
    >
      <p className="flex-1">
        {updateReady ? 'يتوفر تحديث جديد للتطبيق.' : 'يمكنك تثبيت ReviewFox على جهازك.'}
      </p>
      {updateReady ? (
        <button
          type="button"
          className="touch-target rounded-full bg-orange-500 px-4 py-2 font-semibold text-white"
          onClick={() => waitingWorker.current?.postMessage({ type: 'SKIP_WAITING' })}
        >
          تحديث
        </button>
      ) : (
        <button
          type="button"
          className="touch-target rounded-full bg-orange-500 px-4 py-2 font-semibold text-white"
          onClick={async () => {
            if (!installEvent) return;
            await installEvent.prompt();
            await installEvent.userChoice.catch(() => null);
            setInstallEvent(null);
          }}
        >
          تثبيت
        </button>
      )}
      <button
        type="button"
        aria-label="إغلاق"
        className="touch-target rounded-full px-3 py-2 opacity-80"
        onClick={() => setDismissed(true)}
      >
        ✕
      </button>
    </div>
  );
}
