import { ICredentialStore } from '../credentialStore';
import { asNumber, asString, isJsonObject, prop } from '../json';
import { AppLog } from '../log';
import { ConnStatus, ProviderId, UsageSnapshot, UsageWindow, WindowKind } from '../models';
import { UsageProviderBase } from './providerBase';
import {
  IBrowserFetcher,
  IHttpClient,
  StoredConnection,
  UsageFetchException,
  WebLoginInfo,
} from './types';

export interface ClaudeOrganization {
  uuid: string;
  name: string;
  plan: string;
}

const WINDOW_KEYS: ReadonlyArray<readonly [key: string, label: string, kind: WindowKind]> = [
  ['five_hour', '5-hour', WindowKind.FiveHour],
  ['seven_day', 'Weekly', WindowKind.Weekly],
  ['seven_day_opus', 'Weekly (Opus)', WindowKind.Weekly],
  ['seven_day_sonnet', 'Weekly (Sonnet)', WindowKind.Weekly],
];

function capabilities(org: unknown): Set<string> {
  const caps = prop(org, 'capabilities');
  if (!Array.isArray(caps)) {
    return new Set();
  }
  const set = new Set<string>();
  for (const item of caps) {
    if (typeof item === 'string') {
      set.add(item.toLowerCase());
    }
  }
  return set;
}

function resolvePlan(org: unknown): string {
  const display = asString(prop(org, 'plan_display_name'));
  if (display && display.length > 0) {
    return display;
  }

  const tier = (asString(prop(org, 'rate_limit_tier')) ?? '').toLowerCase();
  const caps = capabilities(org);
  if (caps.has('claude_max') || tier.includes('max')) {
    if (tier.includes('20x')) return 'Max 20x';
    if (tier.includes('5x')) return 'Max 5x';
    return 'Max';
  }

  if (caps.has('claude_pro')) return 'Pro';
  if (caps.has('raven') || caps.has('team')) return 'Team';
  return 'Free';
}

export const ClaudeParser = {
  pickOrganization(root: unknown): ClaudeOrganization | null {
    if (!Array.isArray(root)) {
      return null;
    }
    const orgs = root.filter((o) => isJsonObject(o) && asString(prop(o, 'uuid')) !== null);
    const chat = orgs.find((o) => capabilities(o).has('chat'));
    const org = chat ?? orgs[0];
    if (!org) {
      return null;
    }
    return {
      uuid: asString(prop(org, 'uuid'))!,
      name: asString(prop(org, 'name')) ?? 'Claude',
      plan: resolvePlan(org),
    };
  },

  parseUsage(root: unknown): UsageWindow[] | null {
    if (!isJsonObject(root)) {
      return null;
    }
    const windows: UsageWindow[] = [];
    for (const [key, label, kind] of WINDOW_KEYS) {
      const w = prop(root, key);
      if (!isJsonObject(w)) {
        continue;
      }
      const used = asNumber(prop(w, 'utilization'));
      if (used === null) {
        continue;
      }
      const resetsRaw = prop(w, 'resets_at');
      let resetsAt: string | null = null;
      if (typeof resetsRaw === 'string') {
        const ms = Date.parse(resetsRaw);
        if (!Number.isNaN(ms)) {
          resetsAt = new Date(ms).toISOString();
        }
      } else if (typeof resetsRaw === 'number' && Number.isFinite(resetsRaw)) {
        resetsAt = new Date(Math.trunc(resetsRaw) * 1000).toISOString();
      }
      windows.push({
        label,
        usedPercent: used,
        resetsAt,
        spendUsd: null,
        kind,
      });
    }
    return windows.length > 0 ? windows : null;
  },

  accountEmail(root: unknown): string | null {
    return (
      asString(prop(root, 'email_address', 'email')) ??
      asString(prop(prop(root, 'account'), 'email_address', 'email'))
    );
  },
};

/**
 * Claude 5-hour and weekly limits, read from the claude.ai web session (cookie "sessionKey").
 * Switches to the hidden Chromium browser fetcher if Cloudflare challenges plain HTTP.
 */
export class ClaudeProvider extends UsageProviderBase {
  private static readonly BASE = 'https://claude.ai';
  private readonly browser?: IBrowserFetcher;
  private useBrowser = false;

  readonly id = ProviderId.Claude;
  readonly displayName = 'Claude';
  readonly webLogin: WebLoginInfo = {
    startUrl: `${ClaudeProvider.BASE}/login`,
    cookieUrl: ClaudeProvider.BASE,
    sessionCookiePrefix: 'sessionKey',
  };

  constructor(credentials: ICredentialStore, http: IHttpClient, browser?: IBrowserFetcher) {
    super(credentials, http);
    this.browser = browser;
  }

  protected async fetchWithConnection(
    connection: StoredConnection,
    signal?: AbortSignal,
  ): Promise<UsageSnapshot> {
    const session = connection.session;
    if (!session) {
      throw new UsageFetchException(ConnStatus.NeedsReconnect, 'Claude needs a web sign-in.');
    }

    if (!this.useBrowser || !this.browser) {
      try {
        return await this.fetchWith(async (p) =>
          this.getJson(
            `${ClaudeProvider.BASE}${p}`,
            {
              Cookie: session.cookieHeader,
              'User-Agent': session.userAgent,
              Referer: `${ClaudeProvider.BASE}/settings/usage`,
            },
            signal,
          ),
        );
      } catch (err) {
        if (err instanceof UsageFetchException && err.botChallenge && this.browser) {
          AppLog.info('Claude: switching to the browser fetcher for this session');
          this.useBrowser = true;
        } else {
          throw err;
        }
      }
    }

    const fetcher = this.browser;
    if (!fetcher) {
      throw new Error('Unreachable: HTTP path returns or rethrows without a browser.');
    }

    const started = Date.now();
    const page = await fetcher.open(this.id, ClaudeProvider.BASE, signal);
    try {
      const snapshot = await this.fetchWith(async (p) =>
        this.checkResponse(p, await page.get(`${ClaudeProvider.BASE}${p}`, signal)),
      );
      AppLog.info(`Claude: browser fetch took ${Date.now() - started} ms`);
      return snapshot;
    } finally {
      await page.dispose();
    }
  }

  private async fetchWith(get: (pathname: string) => Promise<string>): Promise<UsageSnapshot> {
    const org = this.parse(
      '/api/organizations',
      await get('/api/organizations'),
      ClaudeParser.pickOrganization,
    );
    const windows = this.parse(
      '/usage',
      await get(`/api/organizations/${encodeURIComponent(org.uuid)}/usage`),
      ClaudeParser.parseUsage,
    );

    let account = org.name;
    try {
      const rawAccount = await get('/api/account');
      const parsed: unknown = JSON.parse(rawAccount);
      account = ClaudeParser.accountEmail(parsed) ?? account;
    } catch {
      // Email is only a label; usage is what matters.
    }

    return {
      id: this.id,
      account,
      plan: org.plan,
      windows,
      status: ConnStatus.Active,
      fetchedAt: new Date().toISOString(),
    };
  }
}
