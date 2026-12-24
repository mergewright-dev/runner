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
      {
        once: true,
      },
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

/** How long a 404 is retried, counted as the sum of the waits since the first one. */
export const NOT_FOUND_RETRY_MS = 300_000;

/**
 * Retries a backend call on network errors and 5xx, waiting 1 s, 2 s, 4 s... up to 1 min between tries.
 * A 404 is retried the same way, but only until the waits since the first one add up to
 * `NOT_FOUND_RETRY_MS`: a backend that is restarting answers it for a while. Any other 4xx is
 * final and goes up at once: the same request would get the same answer.
 */
export const withRetry = async <T>(
  call: () => Promise<T>,
  options: {
    sleep: Sleep;
    onRetry: (error: unknown, waitMs: number) => void;
  },
): Promise<T> => {
  // Stays null until the first 404; a clock would make the limit depend on how long the calls take.
  let waitedSinceNotFound: number | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        if (error.status !== 404) {
          throw error;
        }
        waitedSinceNotFound ??= 0;
        if (waitedSinceNotFound >= NOT_FOUND_RETRY_MS) {
          throw error;
        }
      }
      const waitMs = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
      if (waitedSinceNotFound !== null) {
        waitedSinceNotFound += waitMs;
      }
      options.onRetry(error, waitMs);
      await options.sleep(waitMs);
    }
  }
};
