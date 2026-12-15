import { describe, expect, it } from 'vitest';
import { MASK, mask, maskDeep } from '../src/mask/mask.js';

describe('mask', () => {
  it.each([
    ['ghp_abcdefghijklmnopqrstuvwxyz0123'],
    ['github_pat_11ABCDEFG0123456789_abcdefghij'],
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz'],
    ['pk_12345678_ABCDEFGHIJKLMNOPQRSTUV'],
  ])('hides %s', (secret) => {
    expect(mask(`token=${secret} end`)).toBe(`token=${MASK} end`);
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
