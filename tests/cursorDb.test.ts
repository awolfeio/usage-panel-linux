import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readCursorStateDb } from '../src/core/providers/cursorProvider';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Cursor state.vscdb reader', () => {
  it('reads text, JSON-quoted, and BLOB values from ItemTable in WAL mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usagepanel-cursor-db-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.vscdb');

    // Create a WAL-mode SQLite database with node:sqlite
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): void };
        close(): void;
      };
    };

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);');
    const ins = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
    ins.run('cursorAuth/accessToken', '"my-jwt-token"');
    ins.run('cursorAuth/cachedEmail', Buffer.from('dev@example.com', 'utf8'));
    ins.run('cursorAuth/stripeMembershipType', 'pro_plus');

    // Keep DB open (just like running Cursor app) while reading!
    try {
      const values = await readCursorStateDb(dbPath);
      expect(values['cursorAuth/accessToken']).toBe('my-jwt-token');
      expect(values['cursorAuth/cachedEmail']).toBe('dev@example.com');
      expect(values['cursorAuth/stripeMembershipType']).toBe('pro_plus');
    } finally {
      db.close();
    }
  });
});
