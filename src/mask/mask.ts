const patterns: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bpk_[A-Za-z0-9_]{20,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const bearer = /\b((?:Bearer|Basic)\s+)[^\s"']+/gi;

/** `NAME_TOKEN=value`, `password: x`, `"api_key": "x"`: a name that ends in a secret word, then its value. */
const assignment =
  /(\b[\w.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|credentials?|private[_-]?key)(?![A-Za-z0-9])["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;&]+)/gi;

/** `scheme://user:password@host`: the user and password go, the host stays. */
const urlCredentials = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

export const MASK = '***';

const MIN_SECRET_LENGTH = 8;
const secrets = new Set<string>();

/** Hides this exact value wherever it shows up, in any format (the runner token, for one). Returns what forgets it. */
export const registerSecret = (value: string): (() => void) => {
  if (value.length < MIN_SECRET_LENGTH) {
    return () => {};
  }
  secrets.add(value);

  return () => {
    secrets.delete(value);
  };
};

const detectors = patterns.map(
  (pattern) => new RegExp(pattern.source, pattern.flags.replace('g', '')),
);

/** Whether the text holds a secret of a known format (a token, a key, a private key). */
export const holdsSecret = (text: string): boolean =>
  detectors.some((detector) => detector.test(text));

export const mask = (text: string): string => {
  const known = [
    ...secrets,
  ].reduce((masked, secret) => masked.replaceAll(secret, MASK), text);

  return patterns
    .reduce((masked, pattern) => masked.replace(pattern, MASK), known)
    .replace(urlCredentials, `$1${MASK}@`)
    .replace(bearer, `$1${MASK}`)
    .replace(assignment, `$1${MASK}`);
};

const keyStart = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
const keyEnd = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;

/**
 * Masks log lines one by one, and follows a private key across lines: once a line opens one, the
 * lines after it are hidden up to the line that closes it, which `mask` alone cannot see.
 */
export const createLineMasker = (): ((line: string) => string) => {
  let insideKey = false;

  return (line) => {
    if (insideKey) {
      insideKey = !keyEnd.test(line);

      return MASK;
    }
    insideKey = keyStart.test(line) && !keyEnd.test(line);

    return mask(line);
  };
};

/** Masks every string inside a JSON-like value. */
export const maskDeep = <T>(value: T): T => {
  if (typeof value === 'string') {
    return mask(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map(maskDeep) as T;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        maskDeep(item),
      ]),
    ) as T;
  }

  return value;
};
