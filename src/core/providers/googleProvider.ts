import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { ICredentialStore } from '../credentialStore';
import { asNumber, asString, asTime, isJsonObject, prop } from '../json';
import { AppLog } from '../log';
import { ConnStatus, ProviderId, UsageSnapshot, UsageWindow, WindowKind } from '../models';
import { LinuxProcesses } from './linuxProcesses';
import { UsageProviderBase } from './providerBase';
import { IHttpClient, StoredConnection, UsageFetchException, WebLoginInfo } from './types';

export const GOOGLE_DOWNLOAD_URL = 'https://antigravity.google/download';
const LANGUAGE_SERVER_SERVICE = 'exa.language_server_pb.LanguageServerService';
const CLI_TIMEOUT_MS = 15_000;
const LOOPBACK_TIMEOUT_MS = 5_000;

const APP_DATA_DIR_RE = /--app_data_dir[= ]"?([^\s"]+)/;
const CSRF_TOKEN_RE = /--csrf_token[= ]"?([^\s"]+)/;
const HUB_PORT_RE = /--hub-port[= ]"?(\d+)/;

function poolName(group: unknown): string {
  const name = asString(prop(group, 'displayName', 'name'))?.trim();
  const desc = asString(prop(group, 'description'));
  const text = `${name ?? ''} ${desc ?? ''}`.toLowerCase();
  if (text.includes('claude') || text.includes('gpt')) {
    return 'Claude/GPT';
  }
  if (name && name.length > 0) {
    const suffix = ' models';
    if (name.toLowerCase().endsWith(suffix)) {
      return name.slice(0, name.length - suffix.length).trimEnd();
    }
    return name;
  }
  return desc?.toLowerCase().includes('gemini') ? 'Gemini' : 'Google';
}

function bucketKind(bucket: unknown): WindowKind {
  const text = `${asString(prop(bucket, 'window')) ?? ''} ${asString(prop(bucket, 'bucketId', 'id')) ?? ''}`.toLowerCase();
  if (text.includes('week')) return WindowKind.Weekly;
  if (text.includes('5h') || text.includes('five')) return WindowKind.FiveHour;
  return WindowKind.Other;
}

export const GoogleParser = {
  tryReadCliFailure(body: string): { status: string; detail: string | null } | null {
    try {
      const root: unknown = JSON.parse(body);
      const s = asString(prop(root, 'status'));
      if (s && s.length > 0 && s.toLowerCase() !== 'success') {
        return {
          status: s,
          detail: asString(prop(root, 'error', 'message', 'response')),
        };
      }
    } catch {
      // not JSON
    }
    return null;
  },

  parseQuotaSummary(root: unknown): UsageWindow[] | null {
    const container = prop(prop(root, 'command'), 'data') ?? prop(root, 'response') ?? root;
    const groups = prop(container, 'groups');
    if (!Array.isArray(groups)) {
      return null;
    }

    const windows: UsageWindow[] = [];
    for (const group of groups) {
      const pool = poolName(group);
      const buckets = prop(group, 'buckets');
      if (!Array.isArray(buckets)) {
        continue;
      }

      // Order non-weekly (5-hour) before weekly, preserving original order otherwise
      const ordered = [...buckets].sort((a, b) => {
        const aw = bucketKind(a) === WindowKind.Weekly ? 1 : 0;
        const bw = bucketKind(b) === WindowKind.Weekly ? 1 : 0;
        return aw - bw;
      });

      for (const bucket of ordered) {
        if (!isJsonObject(bucket)) {
          continue;
        }
        const remObj = prop(bucket, 'remaining');
        const fraction =
          asNumber(prop(bucket, 'remainingFraction', 'remaining_fraction')) ??
          asNumber(prop(remObj, 'remainingFraction', 'remaining_fraction'));
        if (fraction === null) {
          continue;
        }

        const kind = bucketKind(bucket);
        const suffix =
          kind === WindowKind.FiveHour
            ? '5-hour'
            : kind === WindowKind.Weekly
              ? 'weekly'
              : (asString(prop(bucket, 'window')) ?? '');
        const label = `${pool} ${suffix}`.trim();
        const resetsAt =
          asTime(prop(bucket, 'resetTime', 'reset_time')) ??
          asTime(prop(remObj, 'resetTime', 'reset_time'));

        const usedPercent = Math.min(100, Math.max(0, (1 - fraction) * 100));
        windows.push({
          label,
          usedPercent,
          resetsAt,
          spendUsd: null,
          kind,
        });
      }
    }

    return windows.length > 0 ? windows : null;
  },

  parseUserStatus(body: string): { email: string | null; plan: string | null } {
    try {
      const root: unknown = JSON.parse(body);
      const status = prop(root, 'userStatus');
      const rawPlan = asString(prop(prop(prop(status, 'planStatus'), 'planInfo'), 'planName'));
      const plan =
        !rawPlan || rawPlan.length === 0
          ? null
          : rawPlan === 'Pro' || rawPlan === 'Ultra'
            ? `AI ${rawPlan}`
            : rawPlan;
      return {
        email: asString(prop(status, 'email')),
        plan,
      };
    } catch {
      return { email: null, plan: null };
    }
  },
};

function looksLikeSignInError(text: string | null | undefined): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes('sign in') ||
    lower.includes('login') ||
    lower.includes('logged in') ||
    lower.includes('unauthenticated') ||
    lower.includes('unauthorized')
  );
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function findAgyExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const defaultPath = path.join(os.homedir(), '.gemini', 'bin', 'agy');
  if (isExecutableFile(defaultPath)) {
    return defaultPath;
  }

  const pathEnv = env.PATH;
  if (pathEnv) {
    for (const dir of pathEnv.split(path.delimiter)) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      const candidate = path.join(trimmed, 'agy');
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function callLoopbackRpc(
  scheme: 'http' | 'https',
  port: number,
  csrf: string,
  method: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    const payload = '{}';
    const options: https.RequestOptions = {
      hostname: '127.0.0.1',
      port,
      path: `/${LANGUAGE_SERVER_SERVICE}/${method}`,
      method: 'POST',
      timeout: LOOPBACK_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'X-Codeium-Csrf-Token': csrf,
        'Connect-Protocol-Version': '1',
      },
    };
    if (scheme === 'https') {
      // Strictly scoped to 127.0.0.1 loopback only
      options.rejectUnauthorized = false;
    }

    const req = (scheme === 'https' ? https : http).request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          AppLog.info(`Google: language server ${method} on ${scheme} port ${port} returned ${status}`);
          resolve(null);
          return;
        }
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });

    const onAbort = () => {
      req.destroy();
      resolve(null);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => {
      resolve(null);
    });
    req.on('close', () => {
      signal?.removeEventListener('abort', onAbort);
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Google AI (AI Pro / Ultra) limits, read from Antigravity on Linux.
 * Prefers `agy usage --json` CLI when installed, falling back to a running Antigravity
 * language server discovered via Linux /proc.
 */
export class GoogleProvider extends UsageProviderBase {
  readonly id = ProviderId.Google;
  readonly displayName = 'Google AI';
  readonly webLogin: WebLoginInfo = {
    startUrl: GOOGLE_DOWNLOAD_URL,
    cookieUrl: GOOGLE_DOWNLOAD_URL,
    sessionCookiePrefix: '',
  };

  constructor(credentials: ICredentialStore, httpClient: IHttpClient) {
    super(credentials, httpClient);
  }

  override get supportsWebLogin(): boolean {
    return false;
  }

  override get hasLocalSignIn(): boolean {
    if (findAgyExecutable() !== null) {
      return true;
    }
    const home = os.homedir();
    const dirs = [
      path.join(home, '.gemini', 'antigravity'),
      path.join(home, '.antigravity'),
      path.join(home, '.local', 'share', 'antigravity'),
      '/usr/share/antigravity',
      '/opt/Antigravity',
      '/opt/antigravity',
    ];
    if (dirs.some((d) => fs.existsSync(d))) {
      return true;
    }
    return this.findServers().length > 0;
  }

  protected async fetchWithConnection(
    _connection: StoredConnection,
    signal?: AbortSignal,
  ): Promise<UsageSnapshot> {
    const agyPath = findAgyExecutable();
    if (agyPath) {
      return this.fetchViaCli(agyPath, signal);
    }

    const servers = this.findServers();
    if (servers.length === 0) {
      throw new UsageFetchException(ConnStatus.DataUnavailable, 'Open Antigravity to update', {
        transient: true,
        sourceNotRunning: true,
      });
    }

    for (const { pid, csrf, hubPort } of servers) {
      const ports = this.candidatePorts(pid, hubPort);
      for (const port of ports) {
        const hit = await this.tryCall(port, csrf, 'RetrieveUserQuotaSummary', signal);
        if (!hit) {
          continue;
        }
        const windows = this.parse('RetrieveUserQuotaSummary', hit.body, GoogleParser.parseQuotaSummary);
        const statusBody = await callLoopbackRpc(hit.scheme, port, csrf, 'GetUserStatus', signal);
        const { email, plan } = statusBody ? GoogleParser.parseUserStatus(statusBody) : { email: null, plan: null };
        return {
          id: this.id,
          account: email ?? this.displayName,
          plan: plan ?? '',
          windows,
          status: ConnStatus.Active,
          fetchedAt: new Date().toISOString(),
        };
      }
    }

    throw new UsageFetchException(
      ConnStatus.DataUnavailable,
      "Antigravity is running but didn't answer; try again shortly.",
      { transient: true },
    );
  }

  private fetchViaCli(agyPath: string, signal?: AbortSignal): Promise<UsageSnapshot> {
    return new Promise((resolve, reject) => {
      execFile(
        agyPath,
        ['usage', '--json'],
        {
          encoding: 'utf8',
          timeout: CLI_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          signal,
        },
        (error, stdoutRaw, stderrRaw) => {
          if (signal?.aborted) {
            reject(new Error('Aborted'));
            return;
          }

          const stdout = (stdoutRaw ?? '').trim();
          const stderr = (stderrRaw ?? '').trim();

          if (error) {
            const errObj = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
            if (errObj.killed) {
              AppLog.info('Google: agy usage --json timed out');
              reject(
                new UsageFetchException(
                  ConnStatus.DataUnavailable,
                  "Antigravity didn't respond in time; try again shortly.",
                  { transient: true },
                ),
              );
              return;
            }
            const detail = stderr || stdout;
            AppLog.info(`Google: agy usage exited with ${String(errObj.code ?? 'error')}`);
            if (looksLikeSignInError(detail)) {
              reject(new UsageFetchException(ConnStatus.NeedsReconnect, 'Sign in to Antigravity to update.'));
              return;
            }
            reject(
              new UsageFetchException(
                ConnStatus.DataUnavailable,
                "Antigravity didn't return usage; try again shortly.",
                { transient: true },
              ),
            );
            return;
          }

          if (!stdout) {
            reject(
              new UsageFetchException(
                ConnStatus.DataUnavailable,
                "Antigravity didn't return usage; try again shortly.",
                { transient: true },
              ),
            );
            return;
          }

          const failure = GoogleParser.tryReadCliFailure(stdout);
          if (failure) {
            AppLog.info(`Google: agy usage returned status ${failure.status}`);
            if (looksLikeSignInError(failure.detail)) {
              reject(new UsageFetchException(ConnStatus.NeedsReconnect, 'Sign in to Antigravity to update.'));
              return;
            }
            reject(
              new UsageFetchException(
                ConnStatus.DataUnavailable,
                "Antigravity didn't return usage; try again shortly.",
                { transient: true },
              ),
            );
            return;
          }

          try {
            const windows = this.parse('agy usage', stdout, GoogleParser.parseQuotaSummary);
            resolve({
              id: this.id,
              account: this.displayName,
              plan: '',
              windows,
              status: ConnStatus.Active,
              fetchedAt: new Date().toISOString(),
            });
          } catch (parseErr) {
            reject(parseErr);
          }
        },
      );
    });
  }

  private findServers(): Array<{ pid: number; csrf: string; hubPort: number | null }> {
    const found: Array<{ pid: number; csrf: string; hubPort: number | null }> = [];
    for (const proc of LinuxProcesses.withCommandLines(['agy', 'language_server', 'antigravity'])) {
      const dirMatch = APP_DATA_DIR_RE.exec(proc.commandLine);
      const csrfMatch = CSRF_TOKEN_RE.exec(proc.commandLine);
      if (dirMatch && dirMatch[1].toLowerCase().startsWith('antigravity') && csrfMatch) {
        const hubMatch = HUB_PORT_RE.exec(proc.commandLine);
        const hubPort = hubMatch ? Number.parseInt(hubMatch[1], 10) : null;
        found.push({
          pid: proc.pid,
          csrf: csrfMatch[1],
          hubPort: hubPort !== null && Number.isInteger(hubPort) ? hubPort : null,
        });
      }
    }
    return found;
  }

  private candidatePorts(pid: number, hubPort: number | null): number[] {
    const ports: number[] = [];
    if (hubPort !== null) {
      ports.push(hubPort);
    }
    for (const port of LinuxProcesses.listeningPorts(pid)) {
      if (!ports.includes(port)) {
        ports.push(port);
      }
    }
    return ports;
  }

  private async tryCall(
    port: number,
    csrf: string,
    method: string,
    signal?: AbortSignal,
  ): Promise<{ scheme: 'http' | 'https'; body: string } | null> {
    for (const scheme of ['http', 'https'] as const) {
      const body = await callLoopbackRpc(scheme, port, csrf, method, signal);
      if (body !== null) {
        return { scheme, body };
      }
    }
    return null;
  }
}
