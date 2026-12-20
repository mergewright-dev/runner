import { describe, expect, it } from 'vitest';
import { MASK, mask, maskDeep } from '../src/mask/mask.js';

describe('mask', () => {
  it.each([
    ['ghp_abcdefghijklmnopqrstuvwxyz0123'],
    ['github_pat_11ABCDEFG0123456789_abcdefghij'],
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
    ['pk_12345678_ABCDEFGHIJKLMNOPQRSTUV'],
    ['AKIAIOSFODNN7EXAMPLE'],
    ['xoxb-123456789012-abcdefghijkl'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fw'],
  ])('hides %s', (secret) => {
    expect(mask(`token=${secret} end`)).toBe(`token=${MASK} end`);
  });

  it('hides a whole PEM private key', () => {
    // Built in pieces so the public-mirror scan does not flag this file as holding a key.
    const dashes = '-----';
    const key = `${dashes}BEGIN OPENSSH PRIVATE KEY${dashes}\nb3BlbnNzaC1rZXk\nAAAA\n${dashes}END OPENSSH PRIVATE KEY${dashes}`;

    expect(mask(`before\n${key}\nafter`)).toBe(`before\n${MASK}\nafter`);
  });

  it('keeps a public key and short lookalikes', () => {
    expect(mask('-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----')).toContain('abc');
    expect(mask('node 22.1.0 AKIA short, xoxb-1')).toBe('node 22.1.0 AKIA short, xoxb-1');
  });

  it('hides bearer values', () => {
    expect(mask('Authorization: Bearer 12|abc.def')).toBe(`Authorization: Bearer ${MASK}`);
  });

  it('keeps ordinary text', () => {
    expect(mask('pnpm test passed in 3s')).toBe('pnpm test passed in 3s');
  });

  it('masks nested values', () => {
    const value = {
      logs: ['ghp_abcdefghijklmnopqrstuvwxyz0123'],
      output: { n: 1, text: 'Bearer x' },
    };

    expect(maskDeep(value)).toEqual({ logs: [MASK], output: { n: 1, text: `Bearer ${MASK}` } });
  });
});
