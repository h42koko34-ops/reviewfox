'use client';

import { useSyncExternalStore } from 'react';
import { useTheme } from 'next-themes';
import { Moon, Sun } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/lib/i18n/language-context';

/**
 * Theme switch based on the resolved theme, so a first tap from the
 * "system" choice always flips what the user actually sees. The icon
 * shows the destination: sun in dark mode (tap for light), moon in
 * light mode (tap for dark). 44px touch target with a localized label.
 */
export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const { language } = useLanguage();
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );

  const ar = language === 'ar';
  const isDark = mounted && resolvedTheme === 'dark';
  const label = !mounted
    ? (ar ? 'تبديل الوضع' : 'Toggle theme')
    : isDark
      ? (ar ? 'التبديل إلى الوضع الفاتح' : 'Switch to light mode')
      : (ar ? 'التبديل إلى الوضع الداكن' : 'Switch to dark mode');

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-11 w-11"
      aria-label={label}
      title={label}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
    >
      {isDark ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
    </Button>
  );
}
