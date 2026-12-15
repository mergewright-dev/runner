import { describe, expect, it, vi } from 'vitest';
import { ApiError, ConflictError, createApi, UnauthorizedError } from '../src/api/client.js';

const config = { url: 'https://mergewright.test', token: '1|secret' };

describe('createApi', () => {
  it('sends the token and the version, and maps 204 to no job', async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));

    expect(await createApi(config, fetchImpl).next('1.0.0')).toBeNull();

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toBe('https://mergewright.test/api/runner/jobs/next');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer 1|secret');
    expect(init.body).toBe('{"version":"1.0.0"}');
  });

  it('returns the job envelope', async () => {
    const envelope = { id: 1, type: 'prepare', step: 'prepare', payload: {} };
    const api = createApi(config, async () => Response.json(envelope));

    expect(await api.next('1.0.0')).toEqual(envelope);
  });

  it.each([
    [401, UnauthorizedError],
    [409, ConflictError],
    [500, ApiError],
  ])('maps %i to %o', async (status, errorClass) => {
    const api = createApi(config, async () => new Response('', { status }));

    await expect(api.progress(1, [])).rejects.toBeInstanceOf(errorClass);
  });
});
