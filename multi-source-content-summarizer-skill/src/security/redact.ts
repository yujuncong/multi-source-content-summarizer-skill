const REDACTED = "[REDACTED]";
const SECRET_KEYS = /^(authorization|apikey|password|secret|accesstoken|refreshtoken|clientsecret|cookie)$/i;

function isSecretKey(key: string): boolean {
  return SECRET_KEYS.test(key.replace(/[-_\s]/g, ""));
}

function redact(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;

  const existing = seen.get(value);
  if (existing) return existing;

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(redact(item, seen));
    return copy;
  }

  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = isSecretKey(key) ? REDACTED : redact(entry, seen);
  }
  return copy;
}

export function redactSecrets<T>(value: T): T {
  return redact(value, new WeakMap()) as T;
}
