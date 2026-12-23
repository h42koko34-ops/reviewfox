'use client';

import { useSyncExternalStore } from 'react';
import { Capacitor } from '@capacitor/core';
import {
  PLAY_COOKIE_NAME,
  isPlayPlatformParam,
  isPlayUserAgent,
} from '@/lib/android/play-mode';

function detectPlayMode(): boolean {
  if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') return true;
  if (isPlayUserAgent(window.navigator.userAgent)) return true;
  const params = new URLSearchParams(window.location.search);
  if (isPlayPlatformParam(params.get('platform'))) return true;
  return document.cookie
    .split(';')
    .some((part) => part.trim() === `${PLAY_COOKIE_NAME}=1`);
}

const subscribe = () => () => undefined;

/** Client-side Play-shell detection (commerce UI stays hidden there). */
export function usePlayMode(): boolean {
  return useSyncExternalStore(subscribe, detectPlayMode, () => false);
}
