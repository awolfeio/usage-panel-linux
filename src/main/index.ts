import { app, ipcMain, nativeTheme, powerMonitor, shell } from 'electron';
import { AppLog } from '../core/log';
import { ConnectMode, ProviderId, UsageSnapshot } from '../core/models';
import { AppPaths } from '../core/paths';
import { PollingService } from '../core/pollingService';
import { ClaudeProvider } from '../core/providers/claudeProvider';
import { CodexProvider } from '../core/providers/codexProvider';
import { CursorProvider } from '../core/providers/cursorProvider';
import { GOOGLE_DOWNLOAD_URL, GoogleProvider } from '../core/providers/googleProvider';
import { FetchHttpClient } from '../core/providers/providerBase';
import { IUsageProvider, UsageFetchException } from '../core/providers/types';
import { ProviderOrder } from '../core/rendering/providerOrder';
import { ResetDisplay } from '../core/rendering/resetDisplay';
import { AppState, MIN_WIDGET_OPACITY, StateStore, ThemeChoice } from '../core/stateStore';
import { Autostart } from './autostart';
import { ElectronBrowserFetcher } from './browserFetcher';
import { FlyoutWindow } from './flyoutWindow';
import { clearBrowserProfile, signInWithBrowser } from './loginWindow';
import type { PanelPayload, ProviderViewItem } from './preload';
import { createLinuxCredentialStore } from './safeCredentialStore';
import { TrayController } from './trayController';
import { isWaylandSession, resolveRendererPaths, WidgetWindow } from './widgetWindow';

// Improve transparent window compositing on Linux (X11 & Wayland)
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-transparent-visuals');
  if (process.env.USAGEPANEL_DISABLE_GPU === '1') {
    app.commandLine.appendSwitch('disable-gpu');
  }
}

const isQuitArg = process.argv.some((a) => a.toLowerCase() === '--quit');
const gotLock = app.requestSingleInstanceLock({ quit: isQuitArg });

if (!gotLock || isQuitArg) {
  app.quit();
} else {
  let quitting = false;
  let state: AppState;
  let store: StateStore;
  let providers: IUsageProvider[] = [];
  let polling: PollingService;
  let browserFetcher: ElectronBrowserFetcher;
  let tray: TrayController | null = null;
  let widget: WidgetWindow | null = null;
  let flyout: FlyoutWindow | null = null;
  let opacitySaveTimer: NodeJS.Timeout | null = null;
  let iconPath = '';

  const isDarkTheme = (): boolean => {
    if (state.theme === 'Dark') return true;
    if (state.theme === 'Light') return false;
    return nativeTheme.shouldUseDarkColors;
  };

  const orderedProviders = (): IUsageProvider[] => {
    const ids = ProviderOrder.resolve(
      state.order,
      providers.map((p) => p.id),
    );
    return ids.map((id) => providers.find((p) => p.id === id)!);
  };

  const effectiveSnapshot = (id: ProviderId): UsageSnapshot | null => {
    const raw = polling.snapshots[id];
    return raw ? ResetDisplay.effectiveSnapshot(raw, Date.now()) : null;
  };

  const buildPayload = (surface: 'widget' | 'flyout'): PanelPayload => {
    const items: ProviderViewItem[] = orderedProviders().map((p) => ({
      id: p.id,
      displayName: p.displayName,
      isConnected: p.isConnected,
      hasLocalSignIn: p.hasLocalSignIn,
      supportsWebLogin: p.supportsWebLogin,
      isCollapsed: state.collapsed.includes(p.id),
      snapshot: effectiveSnapshot(p.id),
      lastError: polling.lastError(p.id),
      sourceNotRunning: polling.isSourceNotRunning(p.id),
    }));

    return {
      surface,
      isDark: isDarkTheme(),
      theme: state.theme,
      widgetOpacity: state.widgetOpacity,
      widgetVisible: widget?.isVisible ?? state.widgetVisible,
      autostartEnabled: Autostart.isEnabled(),
      isWayland: isWaylandSession(),
      logsDir: AppPaths.logsDir,
      providers: items,
      googleDownloadUrl: GOOGLE_DOWNLOAD_URL,
    };
  };

  const broadcastState = () => {
    const connectedSnapshots = orderedProviders()
      .filter((p) => p.isConnected)
      .map((p) => effectiveSnapshot(p.id))
      .filter((s): s is UsageSnapshot => s !== null);

    tray?.update(connectedSnapshots);

    if (widget && !widget.window.isDestroyed()) {
      widget.window.webContents.send('panel:stateChanged', buildPayload('widget'));
    }
    if (flyout && !flyout.window.isDestroyed()) {
      flyout.window.webContents.send('panel:stateChanged', buildPayload('flyout'));
    }
  };

  const saveState = () => {
    store.save(state);
  };

  const openSettings = () => {
    if (widget?.isVisible) {
      widget.showSettings();
    } else {
      flyout?.showSettings();
    }
  };

  const quitApp = async () => {
    if (quitting) return;
    quitting = true;
    AppLog.info('Quitting');

    const watchdog = setTimeout(() => {
      AppLog.info('Shutdown took over 2 s; forcing exit');
      process.exit(0);
    }, 2000);
    watchdog.unref();

    try {
      if (opacitySaveTimer) {
        clearTimeout(opacitySaveTimer);
        opacitySaveTimer = null;
      }
      tray?.dispose();
      flyout?.destroy();
      widget?.destroy();
      browserFetcher?.dispose();
      await Promise.race([
        polling.dispose(),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      saveState();
    } catch (err) {
      AppLog.error('A shutdown step failed; exiting anyway', err);
    }

    AppLog.info('Exited');
    app.quit();
  };

  app.on('second-instance', (_event, argv, additionalData) => {
    const wantsQuit =
      (additionalData as { quit?: boolean } | null)?.quit === true ||
      argv.some((a) => a.toLowerCase() === '--quit');
    if (wantsQuit) {
      void quitApp();
    } else {
      openSettings();
    }
  });

  // Tray-resident app: keep running even if all windows are hidden/closed
  app.on('window-all-closed', () => {
    // Do not quit until explicit Quit
  });

  app.whenReady().then(() => {
    const paths = resolveRendererPaths(__dirname);
    iconPath = paths.icon;

    store = new StateStore();
    state = store.load();

    const credentials = createLinuxCredentialStore();
    const httpClient = new FetchHttpClient(30_000);
    browserFetcher = new ElectronBrowserFetcher();

    providers = [
      new ClaudeProvider(credentials, httpClient, browserFetcher),
      new CodexProvider(credentials, httpClient),
      new CursorProvider(credentials, httpClient),
      new GoogleProvider(credentials, httpClient),
    ];

    polling = new PollingService(providers, store, state);
    polling.on('changed', broadcastState);

    // Watch Linux system sleep / screen lock
    powerMonitor.on('suspend', () => polling.setPaused('asleep', true));
    powerMonitor.on('resume', () => polling.setPaused('asleep', false));
    powerMonitor.on('lock-screen', () => polling.setPaused('locked', true));
    powerMonitor.on('unlock-screen', () => polling.setPaused('locked', false));

    nativeTheme.on('updated', broadcastState);

    tray = new TrayController({
      toggleFlyout: () => flyout?.toggle(),
      refreshNow: () => void polling.refreshNow(),
      showSettings: () => flyout?.showSettings(),
      toggleWidget: () => {
        const next = !(widget?.isVisible ?? false);
        if (next) {
          widget?.show();
        } else {
          widget?.hide();
        }
        state.widgetVisible = next;
        saveState();
        broadcastState();
      },
      isWidgetVisible: () => widget?.isVisible ?? state.widgetVisible,
      quit: () => void quitApp(),
    });

    widget = new WidgetWindow(paths.preload, paths.html, paths.icon, {
      getSavedPosition: () => ({ x: state.widgetX, y: state.widgetY }),
      savePosition: (x, y) => {
        state.widgetX = x;
        state.widgetY = y;
        saveState();
      },
      onUserClosed: () => {
        state.widgetVisible = false;
        saveState();
        broadcastState();
      },
      isQuitting: () => quitting,
    });

    flyout = new FlyoutWindow(paths.preload, paths.html, paths.icon, {
      getTrayBounds: () => tray?.getBounds() ?? null,
      onOpened: () => {
        void polling.refreshStale();
      },
      isQuitting: () => quitting,
    });

    // IPC handlers
    ipcMain.handle('panel:getState', (event) => {
      const surface = widget && event.sender === widget.window.webContents ? 'widget' : 'flyout';
      return buildPayload(surface);
    });

    ipcMain.handle('panel:refresh', async () => {
      await polling.refreshNow();
    });

    ipcMain.handle('panel:connect', async (_event, id: ProviderId, mode: ConnectMode) => {
      const provider = providers.find((p) => p.id === id);
      if (!provider) {
        return { ok: false, error: 'Unknown provider.' };
      }
      try {
        const snapshot =
          mode === ConnectMode.ImportLocal
            ? await provider.connect(ConnectMode.ImportLocal)
            : await signInWithBrowser(provider, iconPath);
        if (snapshot) {
          polling.publish(snapshot);
        }
        broadcastState();
        return { ok: true };
      } catch (err) {
        if (err instanceof UsageFetchException) {
          return { ok: false, error: `Couldn't connect ${provider.displayName}: ${err.message}` };
        }
        AppLog.error(`${provider.id} connect failed`, err);
        return {
          ok: false,
          error: `Couldn't connect ${provider.displayName}. See the log in ${AppPaths.logsDir}.`,
        };
      }
    });

    ipcMain.handle('panel:unlink', async (_event, id: ProviderId) => {
      const provider = providers.find((p) => p.id === id);
      if (!provider) return;
      await provider.unlink();
      polling.forget(id);
      const idx = state.collapsed.indexOf(id);
      if (idx >= 0) {
        state.collapsed.splice(idx, 1);
        saveState();
      }
      await clearBrowserProfile(id);
      broadcastState();
    });

    ipcMain.handle('panel:moveProvider', (_event, id: ProviderId, visibleIndex: number) => {
      const ordered = orderedProviders();
      const visible = ordered.filter((p) => p.isConnected).map((p) => p.id);
      state.order = ProviderOrder.move(
        ordered.map((p) => p.id),
        visible,
        id,
        visibleIndex,
      );
      saveState();
      broadcastState();
    });

    ipcMain.handle('panel:toggleCollapsed', (_event, id: ProviderId) => {
      const idx = state.collapsed.indexOf(id);
      if (idx >= 0) {
        state.collapsed.splice(idx, 1);
      } else {
        state.collapsed.push(id);
      }
      saveState();
      broadcastState();
    });

    ipcMain.handle('panel:setTheme', (_event, theme: ThemeChoice) => {
      state.theme = theme;
      saveState();
      broadcastState();
    });

    ipcMain.handle('panel:setWidgetOpacity', (_event, opacity: number) => {
      state.widgetOpacity = Math.min(1.0, Math.max(MIN_WIDGET_OPACITY, opacity));
      if (widget && !widget.window.isDestroyed()) {
        widget.window.webContents.send('panel:opacityChanged', state.widgetOpacity);
      }
      if (flyout && !flyout.window.isDestroyed()) {
        flyout.window.webContents.send('panel:opacityChanged', state.widgetOpacity);
      }
      if (opacitySaveTimer) clearTimeout(opacitySaveTimer);
      opacitySaveTimer = setTimeout(() => {
        saveState();
        opacitySaveTimer = null;
      }, 500);
    });

    ipcMain.handle('panel:setWidgetVisible', (_event, visible: boolean) => {
      if (visible) {
        widget?.show();
      } else {
        widget?.hide();
      }
      state.widgetVisible = visible;
      saveState();
      broadcastState();
    });

    ipcMain.handle('panel:setAutostart', (_event, enabled: boolean) => {
      try {
        Autostart.set(enabled);
        return { ok: true, enabled: Autostart.isEnabled() };
      } catch (err) {
        AppLog.error("Couldn't change Start on login", err);
        return {
          ok: false,
          enabled: Autostart.isEnabled(),
          error: "Couldn't update autostart entry.",
        };
      }
    });

    ipcMain.handle('panel:openExternal', async (_event, url: string) => {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          await shell.openExternal(url);
        }
      } catch {
        // ignore invalid URLs
      }
    });

    ipcMain.on('panel:reportHeight', (event, height: number) => {
      if (widget && event.sender === widget.window.webContents) {
        widget.setContentHeight(height);
      } else if (flyout && event.sender === flyout.window.webContents) {
        flyout.setContentHeight(height);
      }
    });

    ipcMain.on('panel:setInteractive', (event, interactive: boolean) => {
      if (widget && event.sender === widget.window.webContents) {
        widget.setInteractive(interactive);
      }
    });

    ipcMain.on('panel:startWindowDrag', (event, screenX: number, screenY: number) => {
      if (widget && event.sender === widget.window.webContents) {
        widget.startDrag(screenX, screenY);
      }
    });

    ipcMain.on('panel:moveWindowDrag', (event, screenX: number, screenY: number) => {
      if (widget && event.sender === widget.window.webContents) {
        widget.moveDrag(screenX, screenY);
      }
    });

    ipcMain.on('panel:endWindowDrag', (event) => {
      if (widget && event.sender === widget.window.webContents) {
        widget.endDrag();
      }
    });

    // Show widget once ready if enabled
    widget.window.webContents.once('did-finish-load', () => {
      if (state.widgetVisible) {
        widget?.show();
      }
      if (!providers.some((p) => p.isConnected)) {
        openSettings();
      }
    });

    broadcastState();
    polling.start();
    AppLog.info('UsagePanel (Linux) started');
  });
}
