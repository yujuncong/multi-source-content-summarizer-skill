const REDACTED = "[REDACTED]";
const EXACT_SECRET_KEYS = new Set(["authorization", "cookie"]);
const SECRET_SUFFIXES = ["apikey", "password", "secret", "accesstoken", "refreshtoken"];

function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, "").toLowerCase();
  return EXACT_SECRET_KEYS.has(normalized) || SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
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

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;

  const copy = Object.create(null) as Record<string, unknown>;
  seen.set(value, copy);
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = isSecretKey(key) ? REDACTED : redact(entry, seen);
  }
  return copy;
}

export function redactSecrets<T>(value: T): T {
  return redact(value, new WeakMap()) as T;
}
