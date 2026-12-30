import { ConnectMode, ConnStatus, ProviderId, UsageSnapshot } from '../models';

/** Cookies captured from the embedded sign-in browser, replayed with the same user agent. */
export interface WebSession {
  cookieHeader: string;
  userAgent: string;
}

export interface WebLoginInfo {
  startUrl: string;
  cookieUrl: string;
  sessionCookiePrefix: string;
}

export interface StoredConnection {
  mode: ConnectMode;
  session: WebSession | null;
}

export interface RawResponse {
  status: number;
  contentType: string | null;
  body: string;
  cloudflareMitigated?: boolean;
  retryAfterMs?: number | null;
}

export interface IBrowserSession {
  get(url: string, signal?: AbortSignal): Promise<RawResponse>;
  dispose(): Promise<void>;
}

export interface IBrowserFetcher {
  open(id: ProviderId, origin: string, signal?: AbortSignal): Promise<IBrowserSession>;
}

export interface IHttpClient {
  get(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<RawResponse>;
}

export class UsageFetchException extends Error {
  readonly status: ConnStatus;
  readonly transient: boolean;
  readonly botChallenge: boolean;
  readonly sourceNotRunning: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    status: ConnStatus,
    message: string,
    options?: {
      transient?: boolean;
      botChallenge?: boolean;
      sourceNotRunning?: boolean;
      retryAfterMs?: number | null;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'UsageFetchException';
    this.status = status;
    this.transient = options?.transient ?? false;
    this.botChallenge = options?.botChallenge ?? false;
    this.sourceNotRunning = options?.sourceNotRunning ?? false;
    this.retryAfterMs = options?.retryAfterMs ?? null;
  }
}

export interface IUsageProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  readonly webLogin: WebLoginInfo;
  readonly supportsWebLogin: boolean;
  readonly isConnected: boolean;
  readonly hasLocalSignIn: boolean;

  connect(mode: ConnectMode, session?: WebSession | null, signal?: AbortSignal): Promise<UsageSnapshot>;
  fetch(signal?: AbortSignal): Promise<UsageSnapshot>;
  unlink(): Promise<void>;
}
