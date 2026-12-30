import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ICredentialStore } from '../credentialStore';
import { asBool, asNumber, asString, asTime, isJsonObject, jwtPayload, prop, titleize } from '../json';
import { ConnectMode, ConnStatus, ProviderId, UsageSnapshot, UsageWindow, WindowKind } from '../models';
import { getConfigRoot } from '../paths';
import { DEFAULT_USER_AGENT, UsageProviderBase } from './providerBase';
import { IHttpClient, StoredConnection, UsageFetchException, WebLoginInfo } from './types';

export interface CursorUsage {
  windows: UsageWindow[];
  plan: string | null;
}

interface CursorLocalSignIn {
  accessToken: string;
  email: string | null;
  plan: string | null;
}

const KEYS = [
  'cursorAuth/accessToken',
  'cursorAuth/cachedEmail',
  'cursorAuth/stripeMembershipType',
] as const;

export const CursorParser = {
  /** Builds WorkosCursorSessionToken value: "{userId}%3A%3A{jwt}", userId = JWT sub after last '|'. */
  sessionCookieValue(accessToken: string): string {
    const sub = asString(prop(jwtPayload(accessToken), 'sub'));
    if (!sub) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        "Cursor's sign-in token is unreadable. Sign in to Cursor again.",
      );
    }
    const userId = sub.slice(sub.lastIndexOf('|') + 1);
    return `${userId}%3A%3A${accessToken}`;
  },

  parseUsageSummary(root: unknown): CursorUsage | null {
    if (!isJsonObject(root)) {
      return null;
    }
    const cycleEnd = asTime(prop(root, 'billingCycleEnd', 'billing_cycle_end'));
    const individual = prop(root, 'individualUsage', 'individual_usage');
    const windows: UsageWindow[] = [];

    const plan = prop(individual, 'plan');
    if (isJsonObject(plan) && asBool(prop(plan, 'enabled')) !== false) {
      const used = asNumber(prop(plan, 'used'));
      const limit = asNumber(prop(plan, 'limit'));
      const percent =
        asNumber(prop(plan, 'totalPercentUsed', 'percentUsed')) ??
        (used !== null && limit !== null && limit > 0 ? (used / limit) * 100 : null);
      if (percent !== null) {
        windows.push({
          label: 'Monthly',
          usedPercent: percent,
          resetsAt: cycleEnd,
          spendUsd: used !== null ? used / 100 : null,
          kind: WindowKind.Monthly,
        });
      }

      const api = asNumber(prop(plan, 'apiPercentUsed'));
      if (api !== null) {
        windows.push({
          label: 'API models',
          usedPercent: api,
          resetsAt: cycleEnd,
          spendUsd: null,
          kind: WindowKind.Monthly,
        });
      }
    }

    const onDemand = prop(individual, 'onDemand', 'on_demand');
    if (isJsonObject(onDemand) && asBool(prop(onDemand, 'enabled')) === true) {
      const spent = asNumber(prop(onDemand, 'used'));
      if (spent !== null && spent > 0) {
        const limit = asNumber(prop(onDemand, 'limit'));
        windows.push({
          label: 'On-demand',
          usedPercent: limit !== null && limit > 0 ? (spent / limit) * 100 : 0,
          resetsAt: cycleEnd,
          spendUsd: spent / 100,
          kind: WindowKind.Monthly,
        });
      }
    }

    return windows.length > 0
      ? { windows, plan: asString(prop(root, 'membershipType', 'membership_type')) }
      : null;
  },
};

function decodeItemTableValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const text =
    value instanceof Uint8Array || Buffer.isBuffer(value)
      ? Buffer.from(value).toString('utf8')
      : String(value);
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'string' ? parsed : text;
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * Reads the three Cursor auth keys from a SQLite state.vscdb copy (including -wal/-shm).
 * Prefers Node's built-in node:sqlite (WAL-aware, zero native rebuilds), falls back to
 * system sqlite3 CLI (also WAL-aware), then to sql.js WASM.
 */
export async function readCursorStateDb(dbPath: string): Promise<Record<string, string | null>> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usagepanel-cursor-'));
  const copiedDb = path.join(tempDir, 'state.vscdb');
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        fs.copyFileSync(dbPath + suffix, copiedDb + suffix);
      }
    }

    const query = `SELECT key, value FROM ItemTable WHERE key IN (${KEYS.map((k) => `'${k}'`).join(', ')})`;

    // 1. Node built-in node:sqlite (Node 22.5+ / Electron 35+)
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const nodeSqlite = require('node:sqlite') as {
        DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => {
          prepare(sql: string): { all(): Array<{ key: string; value: unknown }> };
          close(): void;
        };
      };
      const db = new nodeSqlite.DatabaseSync(copiedDb, { readOnly: true });
      try {
        const rows = db.prepare(query).all();
        const values: Record<string, string | null> = {};
        for (const row of rows) {
          values[row.key] = decodeItemTableValue(row.value);
        }
        return values;
      } finally {
        db.close();
      }
    } catch {
      // Fall through to sqlite3 CLI / sql.js
    }

    // 2. System sqlite3 CLI (handles WAL cleanly)
    try {
      const out = execFileSync('sqlite3', ['-readonly', '-json', copiedDb, query], {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const values: Record<string, string | null> = {};
      if (out.length > 0) {
        const rows = JSON.parse(out) as Array<{ key: string; value: unknown }>;
        for (const row of rows) {
          values[row.key] = decodeItemTableValue(row.value);
        }
      }
      return values;
    } catch {
      // Fall through to sql.js
    }

    // 3. sql.js WASM fallback
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const initSqlJs = require('sql.js') as (opts?: {
      locateFile?: (file: string) => string;
    }) => Promise<{
      Database: new (data: Uint8Array) => {
        exec(sql: string): Array<{ values: unknown[][] }>;
        close(): void;
      };
    }>;
    const wasmBesideCore = path.join(__dirname, '..', 'sql-wasm.wasm');
    const SQL = await initSqlJs({
      locateFile: (file: string) =>
        fs.existsSync(wasmBesideCore) ? wasmBesideCore : require.resolve(`sql.js/dist/${file}`),
    });
    const db = new SQL.Database(fs.readFileSync(copiedDb));
    try {
      const res = db.exec(query);
      const values: Record<string, string | null> = {};
      if (res.length > 0) {
        for (const row of res[0].values) {
          const key = String(row[0]);
          values[key] = decodeItemTableValue(row[1]);
        }
      }
      return values;
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

export function getCursorStateDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    path.join(getConfigRoot(env), 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(os.homedir(), '.var', 'app', 'com.cursor.Cursor', 'config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
}

/**
 * Cursor monthly usage. Reads Cursor's Linux state.vscdb (read-only copy) or uses
 * the WorkosCursorSessionToken cookie from a cursor.com web sign-in.
 */
export class CursorProvider extends UsageProviderBase {
  private static readonly BASE = 'https://cursor.com';
  private static readonly SESSION_COOKIE = 'WorkosCursorSessionToken';
  private readonly stateDbPath: () => string;

  readonly id = ProviderId.Cursor;
  readonly displayName = 'Cursor';
  readonly webLogin: WebLoginInfo = {
    startUrl: `${CursorProvider.BASE}/dashboard`,
    cookieUrl: CursorProvider.BASE,
    sessionCookiePrefix: CursorProvider.SESSION_COOKIE,
  };

  constructor(
    credentials: ICredentialStore,
    http: IHttpClient,
    stateDbPath: () => string = getCursorStateDbPath,
  ) {
    super(credentials, http);
    this.stateDbPath = stateDbPath;
  }

  override get hasLocalSignIn(): boolean {
    return fs.existsSync(this.stateDbPath());
  }

  protected async fetchWithConnection(
    connection: StoredConnection,
    signal?: AbortSignal,
  ): Promise<UsageSnapshot> {
    let cookie: string;
    let userAgent: string;
    let localEmail: string | null = null;
    let localPlan: string | null = null;

    if (connection.mode === ConnectMode.ImportLocal) {
      const local = await this.readLocalSignIn();
      cookie = `${CursorProvider.SESSION_COOKIE}=${CursorParser.sessionCookieValue(local.accessToken)}`;
      userAgent = DEFAULT_USER_AGENT;
      localEmail = local.email;
      localPlan = local.plan;
    } else {
      cookie = connection.session!.cookieHeader;
      userAgent = connection.session!.userAgent;
    }

    const headers = {
      Cookie: cookie,
      'User-Agent': userAgent,
      Origin: CursorProvider.BASE,
      Referer: `${CursorProvider.BASE}/dashboard`,
    };

    const body = await this.getJson(`${CursorProvider.BASE}/api/usage-summary`, headers, signal);
    const usage = this.parse('/api/usage-summary', body, CursorParser.parseUsageSummary);

    let email = localEmail;
    if (!email) {
      try {
        const meBody = await this.getJson(`${CursorProvider.BASE}/api/auth/me`, headers, signal);
        const me: unknown = JSON.parse(meBody);
        email = asString(prop(me, 'email'));
      } catch {
        // Label only
      }
    }

    return {
      id: this.id,
      account: email ?? 'Cursor',
      plan: titleize(usage.plan ?? localPlan),
      windows: usage.windows,
      status: ConnStatus.Active,
      fetchedAt: new Date().toISOString(),
    };
  }

  private async readLocalSignIn(): Promise<CursorLocalSignIn> {
    const dbPath = this.stateDbPath();
    if (!fs.existsSync(dbPath)) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        "Cursor's sign-in data is missing. Sign in to Cursor again.",
      );
    }

    const values = await readCursorStateDb(dbPath);
    const token = values['cursorAuth/accessToken'];
    if (!token || token.length === 0) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        "Cursor isn't signed in on this machine.",
      );
    }

    return {
      accessToken: token,
      email: values['cursorAuth/cachedEmail'] ?? null,
      plan: values['cursorAuth/stripeMembershipType'] ?? null,
    };
  }
}
