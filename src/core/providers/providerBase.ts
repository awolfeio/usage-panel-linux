import { ICredentialStore } from '../credentialStore';
import { AppLog } from '../log';
import { ConnectMode, ConnStatus, ProviderId, UsageSnapshot } from '../models';
import {
  IHttpClient,
  IUsageProvider,
  RawResponse,
  StoredConnection,
  UsageFetchException,
  WebLoginInfo,
  WebSession,
} from './types';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';

export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = Date.parse(header);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

export class FetchHttpClient implements IHttpClient {
  private readonly timeoutMs: number;

  constructor(timeoutMs = 30_000) {
    this.timeoutMs = timeoutMs;
  }

  async get(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<RawResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Request timed out')), this.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...headers,
        },
        signal: controller.signal,
      });

      const body = await response.text();
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        body,
        cloudflareMitigated: response.headers.has('cf-mitigated'),
        retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

export abstract class UsageProviderBase implements IUsageProvider {
  protected readonly credentials: ICredentialStore;
  protected readonly http: IHttpClient;

  constructor(credentials: ICredentialStore, http: IHttpClient) {
    this.credentials = credentials;
    this.http = http;
  }

  abstract readonly id: ProviderId;
  abstract readonly displayName: string;
  abstract readonly webLogin: WebLoginInfo;

  get hasLocalSignIn(): boolean {
    return false;
  }

  get supportsWebLogin(): boolean {
    return true;
  }

  get isConnected(): boolean {
    return this.stored !== null;
  }

  private get credentialKey(): string {
    return this.id.toLowerCase();
  }

  protected get stored(): StoredConnection | null {
    const raw = this.credentials.read(this.credentialKey);
    if (!raw) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as StoredConnection;
      if (parsed && typeof parsed === 'object' && parsed.mode) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  async connect(mode: ConnectMode, session: WebSession | null = null, signal?: AbortSignal): Promise<UsageSnapshot> {
    if (mode === ConnectMode.WebLogin && !session) {
      throw new Error('Web sign-in needs the captured session.');
    }
    if (mode === ConnectMode.ImportLocal && !this.hasLocalSignIn) {
      throw new UsageFetchException(
        ConnStatus.NotConnected,
        `No ${this.displayName} sign-in was found on this machine.`,
      );
    }

    const connection: StoredConnection = {
      mode,
      session: mode === ConnectMode.WebLogin ? session : null,
    };

    let snapshot: UsageSnapshot;
    try {
      snapshot = await this.fetchWithConnection(connection, signal);
    } catch (err) {
      if (err instanceof UsageFetchException && err.status === ConnStatus.DataUnavailable) {
        AppLog.info(`${this.id} connected via ${mode}, but usage is unavailable: ${err.message}`);
        snapshot = {
          id: this.id,
          account: this.displayName,
          plan: '',
          windows: [],
          status: ConnStatus.DataUnavailable,
          fetchedAt: new Date().toISOString(),
        };
      } else {
        throw err;
      }
    }

    this.credentials.write(this.credentialKey, JSON.stringify(connection));
    AppLog.info(`${this.id} connected via ${mode}`);
    return snapshot;
  }

  fetch(signal?: AbortSignal): Promise<UsageSnapshot> {
    const connection = this.stored;
    if (!connection) {
      return Promise.reject(
        new UsageFetchException(ConnStatus.NotConnected, `${this.displayName} isn't connected.`),
      );
    }
    return this.fetchWithConnection(connection, signal);
  }

  async unlink(): Promise<void> {
    this.credentials.delete(this.credentialKey);
    AppLog.info(`${this.id} unlinked`);
  }

  protected abstract fetchWithConnection(
    connection: StoredConnection,
    signal?: AbortSignal,
  ): Promise<UsageSnapshot>;

  protected async getJson(
    url: string,
    headers: Record<string, string | null | undefined>,
    signal?: AbortSignal,
  ): Promise<string> {
    const cleanHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v && v.length > 0) {
        cleanHeaders[k] = v;
      }
    }

    let raw: RawResponse;
    try {
      raw = await this.http.get(url, cleanHeaders, signal);
    } catch (err) {
      let host = url;
      try {
        host = new URL(url).host;
      } catch {
        // fallback to url
      }
      throw new UsageFetchException(ConnStatus.DataUnavailable, `Couldn't reach ${host}.`, {
        transient: true,
        cause: err,
      });
    }

    let pathname = url;
    try {
      pathname = new URL(url).pathname;
    } catch {
      // fallback
    }
    return this.checkResponse(pathname, raw);
  }

  protected checkResponse(pathname: string, response: RawResponse): string {
    const isJson = response.contentType?.toLowerCase().includes('json') === true;

    if (response.cloudflareMitigated || (!isJson && response.body.trimStart().startsWith('<'))) {
      AppLog.info(`${this.id} ${pathname}: blocked by a bot challenge (${response.status})`);
      throw new UsageFetchException(
        ConnStatus.DataUnavailable,
        `${this.displayName} blocked the request (bot check). Try again later.`,
        { transient: true, botChallenge: true },
      );
    }

    if (response.status === 401 || response.status === 403) {
      AppLog.info(`${this.id} ${pathname}: ${response.status}`);
      throw new UsageFetchException(ConnStatus.NeedsReconnect, `${this.displayName} sign-in expired.`);
    }

    if (response.status === 429 || response.status >= 500) {
      AppLog.info(`${this.id} ${pathname}: ${response.status}`);
      throw new UsageFetchException(
        ConnStatus.DataUnavailable,
        `${this.displayName} is busy (${response.status}).`,
        { transient: true, retryAfterMs: response.retryAfterMs ?? null },
      );
    }

    if (response.status < 200 || response.status > 299) {
      AppLog.unexpectedPayload(`${this.id} ${pathname} (${response.status})`, response.body);
      throw new UsageFetchException(
        ConnStatus.DataUnavailable,
        `${this.displayName} returned ${response.status}.`,
      );
    }

    return response.body;
  }

  protected parse<T>(source: string, body: string, map: (root: unknown) => T | null): T {
    AppLog.payload(`${this.id} ${source}`, body);
    try {
      const root: unknown = JSON.parse(body);
      const result = map(root);
      if (result !== null) {
        return result;
      }
    } catch (err) {
      AppLog.error(`${this.id} ${source}: parse failed`, err);
    }

    AppLog.unexpectedPayload(`${this.id} ${source}`, body);
    throw new UsageFetchException(
      ConnStatus.DataUnavailable,
      `${this.displayName} changed its usage format; UsagePanel needs an update.`,
    );
  }
}
