import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileCredentialStore } from '../src/core/credentialStore';
import { AppLog } from '../src/core/log';
import { formatProcCmdline, parseProcNetTcpListeningInodes } from '../src/core/providers/linuxProcesses';
import { createDefaultState, MIN_WIDGET_OPACITY, StateStore } from '../src/core/stateStore';

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usagepanel-storage-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Storage & Logging', () => {
  it('saves and loads AppState and clamps opacity', () => {
    const dir = mkTempDir();
    const store = new StateStore(path.join(dir, 'state.json'));
    const state = createDefaultState();
    state.theme = 'Dark';
    state.widgetOpacity = 0.1;
    state.widgetX = 120;
    state.widgetY = 48;
    store.save(state);

    const loaded = store.load();
    expect(loaded.theme).toBe('Dark');
    expect(loaded.widgetOpacity).toBe(MIN_WIDGET_OPACITY);
    expect(loaded.widgetX).toBe(120);
    expect(loaded.widgetY).toBe(48);
  });

  it('persists and deletes credentials with custom encryption codec', () => {
    const dir = mkTempDir();
    const store = new FileCredentialStore(path.join(dir, 'creds.enc.json'), {
      encrypt: (p) => Buffer.from(p, 'utf8').toString('base64'),
      decrypt: (c) => Buffer.from(c, 'base64').toString('utf8'),
    });

    store.write('claude', 'secret-cookie-value');
    expect(store.read('claude')).toBe('secret-cookie-value');
    store.delete('claude');
    expect(store.read('claude')).toBeNull();
  });

  it('redacts secret JSON fields and non-JSON tokens in logs', () => {
    const jsonRedacted = AppLog.redact(
      JSON.stringify({ email: 'a@b.com', access_token: 'tok123', utilization: 42 }),
    );
    expect(jsonRedacted).toContain('[redacted]');
    expect(jsonRedacted).not.toContain('a@b.com');
    expect(jsonRedacted).not.toContain('tok123');
    expect(jsonRedacted).toContain('42');

    const htmlRedacted = AppLog.redact('<html>token=ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890</html>');
    expect(htmlRedacted).toContain('(non-JSON');
    expect(htmlRedacted).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890');
  });
});

describe('Linux /proc parsing', () => {
  it('formats null-delimited /proc/<pid>/cmdline buffers', () => {
    const buf = Buffer.from(
      '/home/user/.gemini/bin/language_server_linux_x64\0--app_data_dir\0antigravity\0--csrf_token\0abc123\0--hub-port=42123\0',
      'utf8',
    );
    const parsed = formatProcCmdline(buf)!;
    expect(parsed.exeName).toBe('language_server_linux_x64');
    expect(parsed.commandLine).toContain('--app_data_dir antigravity');
    expect(parsed.commandLine).toContain('--csrf_token abc123');
    expect(parsed.commandLine).toContain('--hub-port=42123');
  });

  it('extracts listening TCP ports matching process socket inodes from /proc/net/tcp', () => {
    // 0xA48B = 42123, 0x1F90 = 8080 (state 0A = LISTEN, state 01 = ESTABLISHED)
    const sample = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:A48B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 998877 1 00000000 100 0 0 10 0',
      '   1: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 998878 1 00000000 100 0 0 10 0',
      '   2: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 112233 1 00000000 100 0 0 10 0',
    ].join('\n');

    const inodes = new Set(['998877', '998878']);
    expect(parseProcNetTcpListeningInodes(sample, inodes)).toEqual([42123]);
  });
});
