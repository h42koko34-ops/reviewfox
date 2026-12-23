'use client';

// Native bridge for the Google Play Android shell. Inert on the web/PWA:
// every plugin call is guarded by Capacitor.isNativePlatform().
import { useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Network } from '@capacitor/network';
import { Preferences } from '@capacitor/preferences';
import { PushNotifications } from '@capacitor/push-notifications';
import { SplashScreen } from '@capacitor/splash-screen';
import { StatusBar, Style } from '@capacitor/status-bar';
import { deepLinkPath, safeInternalPath, shouldOpenExternally } from '@/lib/android/play-mode';

const PUSH_PROMPT_KEY = 'reviewfox.pushPromptDismissedAt';
const AUTHED_PATHS = ['/dashboard', '/employee', '/super-admin'];

function isAuthedPath(pathname: string): boolean {
  return AUTHED_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export function NativeBridge() {
  const [offline, setOffline] = useState(false);
  const [showPushPrompt, setShowPushPrompt] = useState(false);
  const pushTokenRef = useRef<string | null>(null);
  const wasAuthedRef = useRef(false);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
    let cancelled = false;
    const removers: Array<() => void> = [];
    const on = (handle: Promise<{ remove: () => Promise<void> }>) => {
      handle.then((h) => removers.push(() => { void h.remove(); })).catch(() => undefined);
    };

    document.documentElement.classList.add('reviewfox-android');
    void SplashScreen.hide().catch(() => undefined);
    void StatusBar.setStyle({ style: Style.Dark }).catch(() => undefined);
    void StatusBar.setBackgroundColor({ color: '#07090e' }).catch(() => undefined);

    // Offline state: local banner only, no private data is cached.
    void Network.getStatus()
      .then((status) => { if (!cancelled) setOffline(!status.connected); })
      .catch(() => undefined);
    on(Network.addListener('networkStatusChange', (status) => setOffline(!status.connected)));

    // Hardware back: navigate back in-app, exit only at the entry screens.
    on(App.addListener('backButton', ({ canGoBack }) => {
      const path = window.location.pathname;
      if (canGoBack && path !== '/login' && path !== '/') {
        window.history.back();
      } else {
        void App.exitApp();
      }
    }));

    // Deep links (reviewfox://… and verified https app links).
    on(App.addListener('appUrlOpen', ({ url }) => {
      const path = deepLinkPath(url, window.location.origin);
      if (path) window.location.assign(path);
    }));

    // External links + Google OAuth leave the WebView.
    const clickHandler = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') ?? '';
      if (!shouldOpenExternally(href, window.location.origin)) return;
      event.preventDefault();
      const absolute = new URL(href, window.location.origin).toString();
      if (absolute.startsWith('http://') || absolute.startsWith('https://')) {
        void Browser.open({ url: absolute }).catch(() => { window.location.assign(absolute); });
      } else {
        window.location.assign(absolute);
      }
    };
    document.addEventListener('click', clickHandler, true);
    removers.push(() => document.removeEventListener('click', clickHandler, true));

    // Push registration: token is kept in memory only and posted to the
    // authenticated server route; nothing sensitive is stored on device.
    const postToken = async (token: string) => {
      try {
        const res = await fetch('/api/push/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, platform: 'android' }),
        });
        return res.ok;
      } catch {
        return false;
      }
    };
    on(PushNotifications.addListener('registration', (token) => {
      pushTokenRef.current = token.value;
      void postToken(token.value);
    }));
    on(PushNotifications.addListener('registrationError', () => {
      pushTokenRef.current = null;
    }));
    on(PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      const path = safeInternalPath(action.notification.data?.path);
      if (path) window.location.assign(path);
    }));

    // Offer push only inside authenticated areas, after explicit consent,
    // and at most once a week if dismissed.
    const maybePromptPush = async () => {
      if (!isAuthedPath(window.location.pathname)) return;
      try {
        const permission = await PushNotifications.checkPermissions();
        if (permission.receive === 'granted') {
          await PushNotifications.createChannel({
            id: 'reviewfox_alerts',
            name: 'تنبيهات ReviewFox',
            description: 'تنبيهات تشغيلية عن التقييمات والمطالبات والمزامنة',
            importance: 4,
            visibility: 0,
            vibration: true,
          }).catch(() => undefined);
          await PushNotifications.register().catch(() => undefined);
          return;
        }
        if (permission.receive === 'denied') return;
        const dismissed = await Preferences.get({ key: PUSH_PROMPT_KEY }).catch(() => ({ value: null }));
        const dismissedAt = dismissed.value ? Number(dismissed.value) : 0;
        if (!cancelled && Date.now() - dismissedAt > 7 * 24 * 60 * 60 * 1000) {
          setShowPushPrompt(true);
        }
      } catch {
        // Push is progressive enhancement; never break the app for it.
      }
    };
    void maybePromptPush();
    const routeTimer = window.setInterval(() => {
      const authed = isAuthedPath(window.location.pathname);
      if (authed && !wasAuthedRef.current) void maybePromptPush();
      if (!authed && wasAuthedRef.current && window.location.pathname === '/login') {
        // Logged out: drop the device token so the next user on this
        // phone receives nothing. Server prunes the stale token on send.
        pushTokenRef.current = null;
        void PushNotifications.unregister().catch(() => undefined);
      }
      wasAuthedRef.current = authed;
    }, 3000);
    removers.push(() => window.clearInterval(routeTimer));

    return () => {
      cancelled = true;
      removers.forEach((remove) => remove());
    };
  }, []);

  if (!offline && !showPushPrompt) return null;

  return (
    <>
      {offline && (
        <div
          role="alert"
          className="fixed inset-x-4 top-4 z-[90] mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-white/15 bg-zinc-900/95 px-4 py-3 text-sm text-white shadow-lg"
        >
          <p className="flex-1">لا يوجد اتصال بالإنترنت. مسودتك محفوظة على الجهاز، وهنكمل أول ما الشبكة ترجع.</p>
          <button
            type="button"
            className="min-h-11 rounded-full bg-orange-500 px-4 font-bold"
            onClick={() => window.location.reload()}
          >
            إعادة محاولة
          </button>
        </div>
      )}
      {showPushPrompt && !offline && (
        <div
          role="status"
          className="fixed inset-x-4 bottom-4 z-[90] mx-auto flex max-w-md items-center gap-3 rounded-2xl border border-white/15 bg-zinc-900/95 px-4 py-3 text-sm text-white shadow-lg"
        >
          <p className="flex-1">فعّل الإشعارات عشان توصلك تنبيهات التقييمات والمزامنة فورًا، من غير أي بيانات عميل في نص الإشعار.</p>
          <button
            type="button"
            className="min-h-11 rounded-full bg-orange-500 px-4 font-bold"
            onClick={async () => {
              setShowPushPrompt(false);
              try {
                const permission = await PushNotifications.requestPermissions();
                if (permission.receive === 'granted') {
                  await PushNotifications.createChannel({
                    id: 'reviewfox_alerts',
                    name: 'تنبيهات ReviewFox',
                    description: 'تنبيهات تشغيلية عن التقييمات والمطالبات والمزامنة',
                    importance: 4,
                    visibility: 0,
                    vibration: true,
                  }).catch(() => undefined);
                  await PushNotifications.register();
                }
              } catch {
                // Denied/unavailable: in-app notifications still work.
              }
            }}
          >
            تفعيل
          </button>
          <button
            type="button"
            aria-label="إغلاق"
            className="min-h-11 rounded-full px-3 opacity-80"
            onClick={() => {
              setShowPushPrompt(false);
              void Preferences.set({ key: PUSH_PROMPT_KEY, value: String(Date.now()) }).catch(() => undefined);
            }}
          >
            ✕
          </button>
        </div>
      )}
    </>
  );
}
