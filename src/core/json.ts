/**
 * Tolerant JSON readers. These endpoints are undocumented, so every lookup accepts
 * several candidate names and returns null instead of throwing on a mismatch.
 */

export type JsonObject = Record<string, unknown>;

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function prop(obj: unknown, ...names: string[]): unknown {
  if (!isJsonObject(obj)) {
    return null;
  }
  for (const name of names) {
    if (name in obj && obj[name] !== null && obj[name] !== undefined) {
      return obj[name];
    }
  }
  return null;
}

export function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asBool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** Reads an ISO-8601 string or Unix seconds into an ISO-8601 UTC string. */
export function asTime(value: unknown): string | null {
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) {
      return new Date(ms).toISOString();
    }
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(Math.trunc(value) * 1000).toISOString();
  }
  return null;
}

/** Decodes a JWT's payload without validating it (display claims only). */
export function jwtPayload(jwt: string | null | undefined): JsonObject | null {
  if (!jwt) {
    return null;
  }
  const parts = jwt.split('.');
  if (parts.length < 2) {
    return null;
  }
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = (4 - (b64.length % 4)) % 4;
    b64 += '='.repeat(pad);
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(decoded);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function titleize(s: string | null | undefined): string {
  if (!s || !s.trim()) {
    return '';
  }
  return s
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}
