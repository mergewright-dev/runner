import { describe, expect, it } from 'vitest';
import { createLineMasker, MASK, mask, maskDeep, registerSecret } from '../src/mask/mask.js';

describe('mask', () => {
  it.each([
    [
      'ghp_abcdefghijklmnopqrstuvwxyz0123',
    ],
    [
      'github_pat_11ABCDEFG0123456789_abcdefghij',
    ],
    [
      'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
    ],
    [
      'pk_12345678_ABCDEFGHIJKLMNOPQRSTUV',
    ],
    [
      'AKIAIOSFODNN7EXAMPLE',
    ],
    [
      'xoxb-123456789012-abcdefghijkl',
    ],
    [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fw',
    ],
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
      logs: [
        'ghp_abcdefghijklmnopqrstuvwxyz0123',
      ],
      output: {
        n: 1,
        text: 'Bearer x',
      },
    };

    expect(maskDeep(value)).toEqual({
      logs: [
        MASK,
      ],
      output: {
        n: 1,
        text: `Bearer ${MASK}`,
      },
    });
  });

  it.each([
    [
      'GITHUB_TOKEN=abc123',
      `GITHUB_TOKEN=${MASK}`,
    ],
    [
      'export DB_PASSWORD="hunter two"',
      `export DB_PASSWORD=${MASK}`,
    ],
    [
      'password: swordfish',
      `password: ${MASK}`,
    ],
    [
      '{"api_key": "k-123"}',
      `{"api_key": ${MASK}}`,
    ],
    [
      'STRIPE_SECRET=abc; next',
      `STRIPE_SECRET=${MASK}; next`,
    ],
    [
      'Authorization: Basic dXNlcjpwYXNz',
      `Authorization: Basic ${MASK}`,
    ],
  ])('hides the value of %s', (text, expected) => {
    expect(mask(text)).toBe(expected);
  });

  it('hides the password of a URL and keeps its host', () => {
    expect(mask('git clone https://ci-bot:s3cr3t@github.com/acme/app.git')).toBe(
      `git clone https://${MASK}@github.com/acme/app.git`,
    );
  });

  it('keeps ordinary lines that only mention these words', () => {
    for (const text of [
      'max_tokens: 1000',
      'tokens_in 120',
      'Token ceiling of 5000 exceeded',
      'git@github.com:acme/app.git',
      'ssh://git@github.com/acme/app.git',
      'author: Ana',
      'run the secret scanner',
    ]) {
      expect(mask(text)).toBe(text);
    }
  });

  it('hides a registered secret in any format, and forgets it afterwards', () => {
    const value = [
      'runner',
      'token',
      '12345678',
    ].join('-');
    const forget = registerSecret(value);

    expect(mask(`sent ${value} to the backend`)).toBe(`sent ${MASK} to the backend`);
    forget();
    expect(mask(`sent ${value}`)).toBe(`sent ${value}`);
    registerSecret('short')();
    expect(mask('short')).toBe('short');
  });

  it('follows a private key across log lines', () => {
    const dashes = '-----';
    const masker = createLineMasker();

    expect(masker('before')).toBe('before');
    expect(masker(`${dashes}BEGIN RSA PRIVATE KEY${dashes}`)).toBe(MASK);
    expect(masker('MIIEowIBAAKCAQEA')).toBe(MASK);
    expect(masker(`${dashes}END RSA PRIVATE KEY${dashes}`)).toBe(MASK);
    expect(masker('after')).toBe('after');
  });
});
