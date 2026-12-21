export default function Loading() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-[50dvh] flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <div className="h-10 w-10 animate-spin rounded-full border-2 border-orange-500/30 border-t-orange-500" />
      <p className="text-sm text-zinc-500 dark:text-zinc-400">جاري التحميل…</p>
    </div>
  );
}
