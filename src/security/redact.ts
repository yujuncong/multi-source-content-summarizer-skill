import { AppError } from "../domain/errors.js";

const REDACTED = "[REDACTED]";
const EXACT_SECRET_KEYS = new Set(["authorization", "cookie"]);
const SECRET_SUFFIXES = ["apikey", "password", "secret", "accesstoken", "refreshtoken"];

function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, "").toLowerCase();
  return EXACT_SECRET_KEYS.has(normalized) || SECRET_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function safeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function marker(type: "Map" | "Set" | "UnsupportedObject"): Record<string, unknown> {
  const result = safeRecord();
  result.type = type;
  return result;
}

function redactError(value: Error, seen: WeakMap<object, unknown>): Record<string, unknown> {
  const copy = safeRecord();
  seen.set(value, copy);
  copy.name = value instanceof AppError ? "AppError" : "Error";
  copy.message = "[ERROR]";

  for (const key of Object.getOwnPropertyNames(value)) {
    if (key === "name" || key === "message" || key === "cause" || key === "stack") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) continue;
    copy[key] = isSecretKey(key) ? REDACTED : redact(descriptor.value, seen);
  }
  return copy;
}

function redact(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;

  const existing = seen.get(value);
  if (existing) return existing;

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return redactError(value, seen);
  if (value instanceof Map) return marker("Map");
  if (value instanceof Set) return marker("Set");

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(redact(item, seen));
    return copy;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return marker("UnsupportedObject");

  const copy = safeRecord();
  seen.set(value, copy);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    copy[key] = isSecretKey(key)
      ? REDACTED
      : "value" in descriptor
        ? redact(descriptor.value, seen)
        : "[ACCESSOR]";
  }
  return copy;
}

export function redactSecrets<T>(value: T): T {
  return redact(value, new WeakMap()) as T;
}
