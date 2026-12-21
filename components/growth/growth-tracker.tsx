'use client';

import { useEffect, useRef } from 'react';
import { recordPublicGrowthEvent } from '@/app/growth-actions';
import type { GrowthEventType } from '@/lib/growth/demo-request';

/**
 * Aggregate-only page-view / CTA counting. Fires once per mount for the
 * page event and delegates clicks on elements marked data-growth-cta.
 * No identifiers are sent — the server only increments a daily counter.
 */
export function GrowthTracker({
  pageEvent,
  utmSource,
}: {
  pageEvent: Extract<GrowthEventType, 'landing_view' | 'demo_view'>;
  utmSource?: string | null;
}) {
  const fired = useRef(false);

  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    void recordPublicGrowthEvent(pageEvent, utmSource ?? null).catch(() => undefined);

    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-growth-cta]')) {
        void recordPublicGrowthEvent('cta_click', utmSource ?? null).catch(() => undefined);
      }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [pageEvent, utmSource]);

  return null;
}
