import fs from 'node:fs';
import path from 'node:path';
import { AppLog } from './log';

export interface ICredentialStore {
  read(key: string): string | null;
  write(key: string, secret: string): void;
  delete(key: string): void;
}

/**
 * In-memory credential store (useful for unit tests).
 */
export class MemoryCredentialStore implements ICredentialStore {
  private readonly map = new Map<string, string>();

  read(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  write(key: string, secret: string): void {
    this.map.set(key, secret);
  }

  delete(key: string): void {
    this.map.delete(key);
  }
}

/**
 * File-backed credential store with strict 0600 permissions.
 * Accepts optional encrypt/decrypt hooks (e.g. Electron safeStorage / libsecret)
 * so secrets are encrypted at rest with the user's Linux keyring whenever available.
 */
export class FileCredentialStore implements ICredentialStore {
  private readonly filePath: string;
  private readonly encrypt?: (plain: string) => string;
  private readonly decrypt?: (cipher: string) => string;

  constructor(
    filePath: string,
    codec?: { encrypt: (plain: string) => string; decrypt: (cipher: string) => string },
  ) {
    this.filePath = filePath;
    this.encrypt = codec?.encrypt;
    this.decrypt = codec?.decrypt;
  }

  read(key: string): string | null {
    const entries = this.loadMap();
    const raw = entries[key];
    if (typeof raw !== 'string') {
      return null;
    }
    if (!this.decrypt) {
      return raw;
    }
    try {
      return this.decrypt(raw);
    } catch (err) {
      AppLog.error(`Couldn't decrypt credential "${key}"`, err);
      return null;
    }
  }

  write(key: string, secret: string): void {
    const entries = this.loadMap();
    entries[key] = this.encrypt ? this.encrypt(secret) : secret;
    this.saveMap(entries);
  }

  delete(key: string): void {
    const entries = this.loadMap();
    if (!(key in entries)) {
      return;
    }
    delete entries[key];
    this.saveMap(entries);
  }

  private loadMap(): Record<string, string> {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {};
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...(parsed as Record<string, string>) };
      }
    } catch (err) {
      AppLog.error('Credential store file unreadable; treating as empty', err);
    }
    return {};
  }

  private saveMap(entries: Record<string, string>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(temp, 0o600);
    } catch {
      // chmod may be a no-op on Windows during local tests
    }
    fs.renameSync(temp, this.filePath);
  }
}
