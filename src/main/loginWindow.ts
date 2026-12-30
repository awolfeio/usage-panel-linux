import { BrowserWindow, session as electronSession } from 'electron';
import { AppLog } from '../core/log';
import { ConnectMode, ConnStatus, ProviderId, UsageSnapshot } from '../core/models';
import { AppPaths } from '../core/paths';
import { IUsageProvider, UsageFetchException, WebSession } from '../core/providers/types';

const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Embedded Chromium sign-in window with an isolated persistent partition per provider.
 * Once the session cookie appears, runs one test fetch, stores the session, and closes.
 */
export async function signInWithBrowser(
  provider: IUsageProvider,
  iconPath: string,
): Promise<UsageSnapshot | null> {
  const partition = AppPaths.partitionName(provider.id);
  const ses = electronSession.fromPartition(partition);

  return new Promise<UsageSnapshot | null>((resolve, reject) => {
    let settled = false;
    let testing = false;
    let retryAfterMs = 0;

    const finish = (value: UsageSnapshot | null) => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      if (!win.isDestroyed()) {
        win.close();
      }
      resolve(value);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      if (!win.isDestroyed()) {
        win.close();
      }
      reject(err);
    };

    const win = new BrowserWindow({
      width: 500,
      height: 680,
      title: `Sign in to ${provider.displayName}`,
      icon: iconPath,
      autoHideMenuBar: true,
      webPreferences: {
        partition,
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    const checkCookies = async () => {
      if (settled || testing || Date.now() < retryAfterMs || win.isDestroyed()) {
        return;
      }

      const login = provider.webLogin;
      let cookies;
      try {
        cookies = await ses.cookies.get({ url: login.cookieUrl });
      } catch {
        return;
      }

      const hasSession = cookies.some(
        (c) => c.name.startsWith(login.sessionCookiePrefix) && c.value.length > 0,
      );
      if (!hasSession) {
        return;
      }

      testing = true;
      win.setTitle(`Signing in to ${provider.displayName} — checking usage…`);

      const webSession: WebSession = {
        cookieHeader: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
        userAgent: win.webContents.getUserAgent(),
      };

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
      try {
        const snapshot = await provider.connect(ConnectMode.WebLogin, webSession, controller.signal);
        clearTimeout(timeout);
        finish(snapshot);
      } catch (err) {
        clearTimeout(timeout);
        if (err instanceof UsageFetchException && err.status === ConnStatus.NeedsReconnect) {
          // Probably a pre-login cookie: keep open and check again after a short delay
          if (!win.isDestroyed()) {
            win.setTitle(`Sign in to ${provider.displayName} — finish signing in to continue`);
          }
          retryAfterMs = Date.now() + 5000;
          testing = false;
          return;
        }
        AppLog.info(`${provider.id}: connect test failed: ${err instanceof Error ? err.name : String(err)}`);
        fail(
          err instanceof UsageFetchException
            ? err
            : new UsageFetchException(
                ConnStatus.DataUnavailable,
                `${provider.displayName} didn't answer within ${CONNECT_TIMEOUT_MS / 1000} seconds.`,
              ),
        );
      }
    };

    const pollTimer = setInterval(() => {
      void checkCookies();
    }, 1000);

    win.webContents.on('did-finish-load', () => {
      void checkCookies();
    });
    win.webContents.on('did-navigate', () => {
      void checkCookies();
    });

    win.on('closed', () => {
      if (!settled) {
        settled = true;
        clearInterval(pollTimer);
        resolve(null);
      }
    });

    void win.loadURL(provider.webLogin.startUrl).catch((err) => {
      AppLog.error(`${provider.id}: login window failed to load`, err);
    });
  });
}

/** Clears the provider's Chromium storage partition (cookies, localStorage, etc.). */
export async function clearBrowserProfile(id: ProviderId): Promise<void> {
  try {
    const ses = electronSession.fromPartition(AppPaths.partitionName(id));
    await ses.clearStorageData();
    await ses.clearCache();
    AppLog.info(`${id}: browser profile cleared`);
  } catch (err) {
    AppLog.error(`${id}: failed to clear browser profile`, err);
  }
}
