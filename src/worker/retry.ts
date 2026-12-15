import { ConflictError, UnauthorizedError } from '../api/client.js';

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const sleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export const MAX_BACKOFF_MS = 60_000;

/**
 * Retries a backend call on network errors and 5xx, waiting 1 s, 2 s, 4 s... up to 1 min between tries.
 * A 401 or 409 is final and goes up at once.
 */
export const withRetry = async <T>(
  call: () => Promise<T>,
  options: { sleep: Sleep; onRetry: (error: unknown, waitMs: number) => void },
): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof UnauthorizedError || error instanceof ConflictError) {
        throw error;
      }
      const waitMs = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      options.onRetry(error, waitMs);
      await options.sleep(waitMs);
    }
  }
};
