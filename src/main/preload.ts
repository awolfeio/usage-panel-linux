import { contextBridge, ipcRenderer } from 'electron';
import type { ConnectMode, ProviderId, UsageSnapshot } from '../core/models';
import type { ThemeChoice } from '../core/stateStore';

export interface ProviderViewItem {
  id: ProviderId;
  displayName: string;
  isConnected: boolean;
  hasLocalSignIn: boolean;
  supportsWebLogin: boolean;
  isCollapsed: boolean;
  snapshot: UsageSnapshot | null;
  lastError: string | null;
  sourceNotRunning: boolean;
}

export interface PanelPayload {
  surface: 'widget' | 'flyout';
  isDark: boolean;
  theme: ThemeChoice;
  widgetOpacity: number;
  widgetVisible: boolean;
  autostartEnabled: boolean;
  isWayland: boolean;
  logsDir: string;
  providers: ProviderViewItem[];
  googleDownloadUrl: string;
}

export interface UsagePanelApi {
  getState(): Promise<PanelPayload>;
  refresh(): Promise<void>;
  connect(id: ProviderId, mode: ConnectMode): Promise<{ ok: boolean; error?: string }>;
  unlink(id: ProviderId): Promise<void>;
  moveProvider(id: ProviderId, visibleIndex: number): Promise<void>;
  toggleCollapsed(id: ProviderId): Promise<void>;
  setTheme(theme: ThemeChoice): Promise<void>;
  setWidgetOpacity(opacity: number): Promise<void>;
  setWidgetVisible(visible: boolean): Promise<void>;
  setAutostart(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; error?: string }>;
  openExternal(url: string): Promise<void>;
  reportHeight(height: number): void;
  setInteractive(interactive: boolean): void;
  startWindowDrag(screenX: number, screenY: number): void;
  moveWindowDrag(screenX: number, screenY: number): void;
  endWindowDrag(): void;
  onStateChanged(callback: (payload: PanelPayload) => void): () => void;
  onOpacityChanged(callback: (opacity: number) => void): () => void;
  onShowView(callback: (req: { view: 'usage' | 'settings'; appearance?: boolean }) => void): () => void;
}

const api: UsagePanelApi = {
  getState: () => ipcRenderer.invoke('panel:getState'),
  refresh: () => ipcRenderer.invoke('panel:refresh'),
  connect: (id, mode) => ipcRenderer.invoke('panel:connect', id, mode),
  unlink: (id) => ipcRenderer.invoke('panel:unlink', id),
  moveProvider: (id, visibleIndex) => ipcRenderer.invoke('panel:moveProvider', id, visibleIndex),
  toggleCollapsed: (id) => ipcRenderer.invoke('panel:toggleCollapsed', id),
  setTheme: (theme) => ipcRenderer.invoke('panel:setTheme', theme),
  setWidgetOpacity: (opacity) => ipcRenderer.invoke('panel:setWidgetOpacity', opacity),
  setWidgetVisible: (visible) => ipcRenderer.invoke('panel:setWidgetVisible', visible),
  setAutostart: (enabled) => ipcRenderer.invoke('panel:setAutostart', enabled),
  openExternal: (url) => ipcRenderer.invoke('panel:openExternal', url),
  reportHeight: (height) => ipcRenderer.send('panel:reportHeight', height),
  setInteractive: (interactive) => ipcRenderer.send('panel:setInteractive', interactive),
  startWindowDrag: (screenX, screenY) => ipcRenderer.send('panel:startWindowDrag', screenX, screenY),
  moveWindowDrag: (screenX, screenY) => ipcRenderer.send('panel:moveWindowDrag', screenX, screenY),
  endWindowDrag: () => ipcRenderer.send('panel:endWindowDrag'),
  onStateChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: PanelPayload) => cb(payload);
    ipcRenderer.on('panel:stateChanged', listener);
    return () => ipcRenderer.removeListener('panel:stateChanged', listener);
  },
  onOpacityChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, opacity: number) => cb(opacity);
    ipcRenderer.on('panel:opacityChanged', listener);
    return () => ipcRenderer.removeListener('panel:opacityChanged', listener);
  },
  onShowView: (cb) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      req: { view: 'usage' | 'settings'; appearance?: boolean },
    ) => cb(req);
    ipcRenderer.on('panel:showView', listener);
    return () => ipcRenderer.removeListener('panel:showView', listener);
  },
};

contextBridge.exposeInMainWorld('usagePanel', api);
