// File: capacitor.config.ts
import type { CapacitorConfig } from '@capacitor/cli';

// Google Play Android shell (items 1-2 of the Play plan). The Next.js app
// cannot be fully static-exported (Server Actions + cookie session), so the
// shell loads the hosted app over HTTPS, starts at login (never the sales
// page), and adds native camera/push/deep-links/offline. The appended
// user-agent marker lets the server hide commerce in Play context.
// REVIEWFOX_ANDROID_SERVER_URL overrides the origin for staging builds;
// production builds must use the final owned domain once Omar approves it.
const serverUrl =
  process.env.REVIEWFOX_ANDROID_SERVER_URL?.trim() ||
  'https://reviewfox.vercel.app/login?platform=android-play';

const config: CapacitorConfig = {
  appId: 'com.reviewfox.app',
  appName: 'ReviewFox',
  webDir: 'android-shell',
  appendUserAgent: 'ReviewFoxAndroid/1.0',
  server: {
    url: serverUrl,
    cleartext: false,
    androidScheme: 'https',
    errorPath: 'offline.html',
    allowNavigation: [],
  },
  android: {
    allowMixedContent: false,
    captureInput: true,
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      launchAutoHide: false,
      backgroundColor: '#07090e',
      androidSplashResourceName: 'splash',
      androidScaleType: 'CENTER_CROP',
      showSpinner: false,
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert', 'list'],
    },
  },
};

export default config;
