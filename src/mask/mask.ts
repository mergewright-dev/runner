const patterns: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bpk_[A-Za-z0-9_]{20,}\b/g,
];

const bearer = /(Bearer\s+)[^\s"']+/gi;

export const MASK = '***';

export const mask = (text: string): string =>
  patterns
    .reduce((masked, pattern) => masked.replace(pattern, MASK), text)
    .replace(bearer, `$1${MASK}`);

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
      Object.entries(value).map(([key, item]) => [key, maskDeep(item)]),
    ) as T;
  }

  return value;
};
