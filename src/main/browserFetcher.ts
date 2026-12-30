import { BrowserWindow } from 'electron';
import { AppLog } from '../core/log';
import { ConnStatus, ProviderId } from '../core/models';
import { AppPaths } from '../core/paths';
import { parseRetryAfterMs } from '../core/providers/providerBase';
import {
  IBrowserFetcher,
  IBrowserSession,
  RawResponse,
  UsageFetchException,
} from '../core/providers/types';

const LOAD_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TIMEOUT')), ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new Error('ABORTED'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Runs same-origin fetch() calls inside a hidden Chromium BrowserWindow using the provider's
 * persistent partition, so requests carry a real browser fingerprint and Cloudflare cookies.
 * The window exists only for the duration of a single fetch session.
 */
export class ElectronBrowserFetcher implements IBrowserFetcher {
  private readonly activeWindows = new Set<BrowserWindow>();

  async open(id: ProviderId, origin: string, signal?: AbortSignal): Promise<IBrowserSession> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.openOnce(id, origin, signal);
      } catch (err) {
        const isTimeout = err instanceof Error && err.message === 'TIMEOUT';
        if (isTimeout && attempt === 1) {
          let host = origin;
          try {
            host = new URL(origin).host;
          } catch {
            // ignore
          }
          AppLog.info(`${id}: hidden browser didn't load ${host} in ${LOAD_TIMEOUT_MS / 1000} s; retrying once`);
          continue;
        }
        if (isTimeout) {
          let host = origin;
          try {
            host = new URL(origin).host;
          } catch {
            // ignore
          }
          throw new UsageFetchException(
            ConnStatus.DataUnavailable,
            `${host} didn't load in the background browser.`,
            { transient: true },
          );
        }
        throw err;
      }
    }
  }

  dispose(): void {
    for (const win of this.activeWindows) {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    }
    this.activeWindows.clear();
  }

  private async openOnce(id: ProviderId, origin: string, signal?: AbortSignal): Promise<IBrowserSession> {
    const win = new BrowserWindow({
      width: 800,
      height: 600,
      show: false,
      webPreferences: {
        partition: AppPaths.partitionName(id),
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    this.activeWindows.add(win);

    try {
      const targetUrl = new URL('/robots.txt', origin).toString();
      await withTimeout(win.loadURL(targetUrl), LOAD_TIMEOUT_MS, signal);

      return {
        get: async (url: string, reqSignal?: AbortSignal): Promise<RawResponse> => {
          if (win.isDestroyed()) {
            throw new UsageFetchException(
              ConnStatus.DataUnavailable,
              'The background browser closed unexpectedly.',
              { transient: true },
            );
          }

          const script = `(async () => {
            const r = await fetch(${JSON.stringify(url)}, {
              credentials: 'include',
              headers: { accept: 'application/json' }
            });
            return JSON.stringify({
              status: r.status,
              type: r.headers.get('content-type'),
              mitigated: r.headers.has('cf-mitigated'),
              retryAfter: r.headers.get('retry-after'),
              body: await r.text()
            });
          })()`;

          let jsonStr: string;
          try {
            jsonStr = await withTimeout(
              win.webContents.executeJavaScript(script, true) as Promise<string>,
              FETCH_TIMEOUT_MS,
              reqSignal,
            );
          } catch (err) {
            if (err instanceof Error && err.message === 'TIMEOUT') {
              throw new UsageFetchException(ConnStatus.DataUnavailable, 'The request timed out.', {
                transient: true,
              });
            }
            throw new UsageFetchException(
              ConnStatus.DataUnavailable,
              "The browser couldn't complete the request.",
              { transient: true, cause: err },
            );
          }

          try {
            const parsed = JSON.parse(jsonStr) as {
              status: number;
              type: string | null;
              mitigated: boolean;
              retryAfter: string | null;
              body: string;
            };
            return {
              status: parsed.status,
              contentType: parsed.type,
              body: parsed.body ?? '',
              cloudflareMitigated: Boolean(parsed.mitigated),
              retryAfterMs: parseRetryAfterMs(parsed.retryAfter),
            };
          } catch (err) {
            throw new UsageFetchException(
              ConnStatus.DataUnavailable,
              "The browser couldn't complete the request.",
              { transient: true, cause: err },
            );
          }
        },

        dispose: async (): Promise<void> => {
          this.activeWindows.delete(win);
          if (!win.isDestroyed()) {
            win.destroy();
          }
        },
      };
    } catch (err) {
      this.activeWindows.delete(win);
      if (!win.isDestroyed()) {
        win.destroy();
      }
      throw err;
    }
  }
}
