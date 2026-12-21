import type { MetadataRoute } from 'next';
import { PRIVATE_PATHS, PUBLIC_PATHS, appUrl } from '@/lib/growth/site';

// Only the public marketing/trust pages are crawlable; every signed-in or
// token-bearing area is explicitly disallowed.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: [...PUBLIC_PATHS],
      disallow: [...PRIVATE_PATHS],
    },
    sitemap: `${appUrl()}/sitemap.xml`,
  };
}
