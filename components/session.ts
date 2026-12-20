/** Clear PWA/runtime caches on logout so the next user on this device cannot
 * see cached authenticated pages or data. */
export async function clearClientCaches(): Promise<void> {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    // Cache cleanup is best-effort; logout must still proceed.
  }
}
