// File: capacitor.config.ts
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.reviewfox.app',
  appName: 'ReviewFox',
  webDir: 'public',
  // STATUS: website/PWA wrapper only. There are no generated android/ or
  // ios/ native projects in this repo and none should be generated without
  // an explicit store-release decision. If that decision is made, this
  // config wraps the LIVE hosted site in a WebView shell (the Next.js SSR
  // app cannot be fully static-exported); app-store review rules for
  // wrapper apps and native push/biometrics would need separate work.
  server: {
    url: process.env.NEXT_PUBLIC_APP_URL || 'https://app.reviewfox.com',
    cleartext: false,
    androidScheme: 'https',
  },
  ios: {
    contentInset: 'automatic',
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;