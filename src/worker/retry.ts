import { ApiError } from '../api/client.js';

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
 * The short reason a backend call failed, for one log line.
 * The `fetch` of Node only says "fetch failed": what went wrong is in the cause of the error.
 */
export const describeFailure = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const { cause } = error;
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    typeof cause.code === 'string'
  ) {
    return cause.code;
  }
  if (cause instanceof Error) {
    return cause.message;
  }
  if (error.name === 'TimeoutError') {
    return 'request timed out';
  }

  return error.message;
};

/**
 * Retries a backend call on network errors and 5xx, waiting 1 s, 2 s, 4 s... up to 1 min between tries.
 * Any 4xx is final and goes up at once: the same request would get the same answer.
 */
export const withRetry = async <T>(
  call: () => Promise<T>,
  options: { sleep: Sleep; onRetry: (error: unknown, waitMs: number) => void },
): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        throw error;
      }
      const waitMs = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      options.onRetry(error, waitMs);
      await options.sleep(waitMs);
    }
  }
};
