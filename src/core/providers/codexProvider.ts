import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ICredentialStore } from '../credentialStore';
import { asNumber, asString, asTime, isJsonObject, jwtPayload, prop, titleize } from '../json';
import { ConnectMode, ConnStatus, ProviderId, UsageSnapshot, UsageWindow, WindowKind } from '../models';
import { DEFAULT_USER_AGENT, UsageProviderBase } from './providerBase';
import { IHttpClient, StoredConnection, UsageFetchException, WebLoginInfo } from './types';

export interface CodexAuth {
  accessToken: string;
  accountId: string | null;
  email: string | null;
  plan: string | null;
}

export interface CodexUsage {
  windows: UsageWindow[];
  plan: string | null;
}

const AUTH_CLAIM = 'https://api.openai.com/auth';

function windowLabel(seconds: number | null, fallback: string): string {
  if (seconds === null) {
    return fallback;
  }
  const hours = seconds / 3600;
  if (hours < 1) {
    return fallback;
  }
  if (hours >= 167 && hours <= 169) {
    return 'Weekly';
  }
  if (hours >= 24) {
    return `${Math.round(hours / 24)}-day`;
  }
  return `${Math.round(hours)}-hour`;
}

export const CodexParser = {
  parseAuthFile(root: unknown): CodexAuth | null {
    const tokens = prop(root, 'tokens');
    const access = asString(prop(tokens, 'access_token'));
    if (!access) {
      return null;
    }

    const claims = jwtPayload(asString(prop(tokens, 'id_token')));
    const authClaim = prop(claims, AUTH_CLAIM);
    return {
      accessToken: access,
      accountId: asString(prop(tokens, 'account_id')) ?? asString(prop(authClaim, 'chatgpt_account_id')),
      email: asString(prop(claims, 'email')),
      plan: asString(prop(authClaim, 'chatgpt_plan_type')),
    };
  },

  parseWebSession(root: unknown): CodexAuth | null {
    const access = asString(prop(root, 'accessToken'));
    if (!access) {
      return null;
    }
    const account = prop(root, 'account');
    return {
      accessToken: access,
      accountId: asString(prop(account, 'id')),
      email: asString(prop(prop(root, 'user'), 'email')),
      plan: asString(prop(account, 'planType', 'plan_type')),
    };
  },

  parseUsage(root: unknown, nowMs: number): CodexUsage | null {
    const limits = prop(root, 'rate_limit', 'rate_limits');
    const windows: UsageWindow[] = [];

    for (const [key, fallback] of [
      ['primary_window', '5-hour'],
      ['secondary_window', 'Weekly'],
    ] as const) {
      const w = prop(limits, key, key.replace('_window', ''));
      if (!isJsonObject(w)) {
        continue;
      }
      const used = asNumber(prop(w, 'used_percent'));
      if (used === null) {
        continue;
      }
      let resetsAt = asTime(prop(w, 'reset_at', 'resets_at'));
      if (!resetsAt) {
        const secs = asNumber(prop(w, 'reset_after_seconds', 'resets_in_seconds'));
        if (secs !== null) {
          resetsAt = new Date(nowMs + secs * 1000).toISOString();
        }
      }
      const label = windowLabel(asNumber(prop(w, 'limit_window_seconds')), fallback);
      const kind =
        label === '5-hour'
          ? WindowKind.FiveHour
          : label === 'Weekly'
            ? WindowKind.Weekly
            : WindowKind.Other;
      windows.push({
        label,
        usedPercent: used,
        resetsAt,
        spendUsd: null,
        kind,
      });
    }

    return windows.length > 0 ? { windows, plan: asString(prop(root, 'plan_type')) } : null;
  },
};

export function getCodexAuthFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME && env.CODEX_HOME.length > 0
    ? env.CODEX_HOME
    : path.join(os.homedir(), '.codex');
  return path.join(home, 'auth.json');
}

/**
 * ChatGPT Codex 5-hour and weekly limits. Either reads the Codex CLI's auth.json (read-only,
 * on every fetch) or exchanges a chatgpt.com web session for an access token.
 */
export class CodexProvider extends UsageProviderBase {
  private static readonly BASE = 'https://chatgpt.com';
  private readonly authFilePath: () => string;

  readonly id = ProviderId.ChatGpt;
  readonly displayName = 'ChatGPT';
  readonly webLogin: WebLoginInfo = {
    startUrl: `${CodexProvider.BASE}/auth/login`,
    cookieUrl: CodexProvider.BASE,
    sessionCookiePrefix: '__Secure-next-auth.session-token',
  };

  constructor(
    credentials: ICredentialStore,
    http: IHttpClient,
    authFilePath: () => string = getCodexAuthFilePath,
  ) {
    super(credentials, http);
    this.authFilePath = authFilePath;
  }

  override get hasLocalSignIn(): boolean {
    return fs.existsSync(this.authFilePath());
  }

  protected async fetchWithConnection(
    connection: StoredConnection,
    signal?: AbortSignal,
  ): Promise<UsageSnapshot> {
    const auth =
      connection.mode === ConnectMode.ImportLocal
        ? this.readAuthFile()
        : await this.exchangeSession(connection.session!, signal);

    const body = await this.getJson(
      `${CodexProvider.BASE}/backend-api/wham/usage`,
      {
        Authorization: `Bearer ${auth.accessToken}`,
        'ChatGPT-Account-Id': auth.accountId,
        'User-Agent': connection.session?.userAgent ?? DEFAULT_USER_AGENT,
      },
      signal,
    );

    const nowMs = Date.now();
    const usage = this.parse('/wham/usage', body, (root) => CodexParser.parseUsage(root, nowMs));
    const plan = titleize(usage.plan ?? auth.plan);
    return {
      id: this.id,
      account: auth.email ?? 'ChatGPT',
      plan,
      windows: usage.windows,
      status: ConnStatus.Active,
      fetchedAt: new Date(nowMs).toISOString(),
    };
  }

  private readAuthFile(): CodexAuth {
    let text: string;
    try {
      text = fs.readFileSync(this.authFilePath(), 'utf8');
    } catch (err) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        'Codex sign-in file is missing. Sign in to Codex again.',
        { cause: err },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        'Codex sign-in file is unreadable. Sign in to Codex again.',
        { cause: err },
      );
    }

    const auth = CodexParser.parseAuthFile(parsed);
    if (!auth) {
      throw new UsageFetchException(
        ConnStatus.NeedsReconnect,
        "Codex isn't signed in with a ChatGPT account (API-key logins have no plan limits).",
      );
    }
    return auth;
  }

  private async exchangeSession(
    session: { cookieHeader: string; userAgent: string },
    signal?: AbortSignal,
  ): Promise<CodexAuth> {
    const body = await this.getJson(
      `${CodexProvider.BASE}/api/auth/session`,
      {
        Cookie: session.cookieHeader,
        'User-Agent': session.userAgent,
      },
      signal,
    );

    const parsed: unknown = JSON.parse(body);
    const auth = CodexParser.parseWebSession(parsed);
    if (!auth) {
      throw new UsageFetchException(ConnStatus.NeedsReconnect, 'ChatGPT sign-in expired.');
    }
    return auth;
  }
}
