import fs from 'node:fs';
import path from 'node:path';
import { AppPaths } from './paths';

const SECRET_KEY = /token|key|cookie|session|auth|email|secret|password|uuid|name|(^|_)id$|Id$/i;
const SECRET_KEY_CASE_SENSITIVE_ID = /Id$/;
const SECRET_KEY_BASE = /token|key|cookie|session|auth|email|secret|password|uuid|name|(^|_)id$/i;
const TOKEN_LIKE = /[A-Za-z0-9_\-.]{32,}/g;

function isSecretKey(key: string): boolean {
  return SECRET_KEY_BASE.test(key) || SECRET_KEY_CASE_SENSITIVE_ID.test(key) || SECRET_KEY.test(key);
}

function redactNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(redactNode);
  }
  if (node !== null && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (isSecretKey(key) && (typeof value !== 'object' || value === null)) {
        out[key] = '[redacted]';
      } else {
        out[key] = redactNode(value);
      }
    }
    return out;
  }
  return node;
}

export function redact(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    return JSON.stringify(redactNode(parsed));
  } catch {
    const text = body.length > 300 ? `${body.slice(0, 300)}…` : body;
    return `(non-JSON, ${body.length} chars) ${text.replace(TOKEN_LIKE, '[redacted]')}`;
  }
}

function formatDateYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function writeLog(level: string, message: string): void {
  try {
    const dir = AppPaths.logsDir;
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const file = path.join(dir, `usagepanel-${formatDateYmd(now)}.log`);
    fs.appendFileSync(file, `${now.toISOString()} ${level} ${message}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Logging must never take the app down.
  }
}

export const AppLog = {
  info(message: string): void {
    writeLog('INFO', message);
  },
  error(message: string, err?: unknown): void {
    if (err instanceof Error) {
      writeLog('ERROR', `${message}: ${err.name}: ${err.message}`);
    } else if (err !== undefined) {
      writeLog('ERROR', `${message}: ${String(err)}`);
    } else {
      writeLog('ERROR', message);
    }
  },
  unexpectedPayload(source: string, body: string): void {
    writeLog('WARN', `${source} returned an unexpected payload: ${redact(body)}`);
  },
  payload(source: string, body: string): void {
    if (process.env.USAGEPANEL_LOG_PAYLOADS === '1') {
      writeLog('DEBUG', `${source} payload: ${redact(body)}`);
    }
  },
  redact,
};
