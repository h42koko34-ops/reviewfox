// Relative, readable timestamps for the notification center.
// Pure and testable: `now` is injectable.

export function relativeTime(
  iso: string,
  lang: 'ar' | 'en',
  now: Date = new Date(),
): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const diffMs = now.getTime() - then;
  const ar = lang === 'ar';
  if (diffMs < 60_000) return ar ? 'الآن' : 'just now';

  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) {
    if (ar) {
      if (minutes === 1) return 'منذ دقيقة';
      if (minutes === 2) return 'منذ دقيقتين';
      if (minutes <= 10) return `منذ ${minutes} دقائق`;
      return `منذ ${minutes} دقيقة`;
    }
    return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    if (ar) {
      if (hours === 1) return 'منذ ساعة';
      if (hours === 2) return 'منذ ساعتين';
      if (hours <= 10) return `منذ ${hours} ساعات`;
      return `منذ ${hours} ساعة`;
    }
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
  }

  const days = Math.floor(hours / 24);
  if (days < 7) {
    if (ar) {
      if (days === 1) return 'منذ يوم';
      if (days === 2) return 'منذ يومين';
      return `منذ ${days} أيام`;
    }
    return days === 1 ? '1 day ago' : `${days} days ago`;
  }

  // Older than a week: a plain date in a single direction.
  return new Date(then).toLocaleDateString(ar ? 'ar-EG' : 'en-US', {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}
