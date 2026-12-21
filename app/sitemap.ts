import type { MetadataRoute } from 'next';
import { PUBLIC_PATHS, appUrl } from '@/lib/growth/site';

// Public pages only — no dashboard, employee, super-admin, login or
// invite URLs ever appear here.
export default function sitemap(): MetadataRoute.Sitemap {
  const base = appUrl();
  return PUBLIC_PATHS.map((path) => ({
    url: path === '/' ? `${base}/` : `${base}${path}`,
    changeFrequency: path === '/' ? 'weekly' : 'monthly',
    priority: path === '/' ? 1 : 0.7,
  }));
}
