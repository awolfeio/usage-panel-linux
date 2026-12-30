import { BrowserWindow, screen } from 'electron';

export const FLYOUT_WIDTH = 340;
const SHADOW_MARGIN = 12;

export interface FlyoutCallbacks {
  getTrayBounds: () => Electron.Rectangle | null;
  onOpened: () => void;
  isQuitting: () => boolean;
}

/**
 * The same panel as the widget, shown near the tray icon (or bottom-right / top-right corner of
 * the work area) when clicking the tray icon; hides when it loses focus.
 */
export class FlyoutWindow {
  readonly window: BrowserWindow;
  private readonly callbacks: FlyoutCallbacks;
  private hiddenAtMs = 0;
  private currentHeight = 260;

  constructor(preloadPath: string, rendererHtmlPath: string, iconPath: string, callbacks: FlyoutCallbacks) {
    this.callbacks = callbacks;

    this.window = new BrowserWindow({
      width: FLYOUT_WIDTH + SHADOW_MARGIN * 2,
      height: this.currentHeight + SHADOW_MARGIN * 2,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      icon: iconPath,
      title: 'UsagePanel',
      webPreferences: {
        preload: preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
      },
    });

    this.window.on('close', (e) => {
      if (!this.callbacks.isQuitting()) {
        e.preventDefault();
        this.hide();
      }
    });

    this.window.on('blur', () => {
      this.hiddenAtMs = Date.now();
      this.hide();
    });

    void this.window.loadFile(rendererHtmlPath, { query: { surface: 'flyout' } });
  }

  toggle(): void {
    if (this.window.isDestroyed()) return;
    if (this.window.isVisible() || Date.now() - this.hiddenAtMs < 300) {
      this.hide();
      return;
    }
    this.open();
  }

  showSettings(appearance = false): void {
    if (this.window.isDestroyed()) return;
    this.window.webContents.send('panel:showView', { view: 'settings', appearance });
    this.open();
  }

  setContentHeight(contentHeight: number): void {
    if (this.window.isDestroyed()) return;
    const clamped = Math.max(80, Math.min(820, Math.ceil(contentHeight)));
    if (Math.abs(clamped - this.currentHeight) < 1) return;
    this.currentHeight = clamped;
    this.positionAndResize();
  }

  destroy(): void {
    if (!this.window.isDestroyed()) {
      this.window.destroy();
    }
  }

  private open(): void {
    this.callbacks.onOpened();
    this.positionAndResize();
    this.window.show();
    this.window.focus();
  }

  private hide(): void {
    if (this.window.isDestroyed()) return;
    this.window.hide();
    this.window.webContents.send('panel:showView', { view: 'usage', appearance: false });
  }

  private positionAndResize(): void {
    const width = FLYOUT_WIDTH + SHADOW_MARGIN * 2;
    const height = this.currentHeight + SHADOW_MARGIN * 2;
    const trayBounds = this.callbacks.getTrayBounds();

    const anchorPoint = trayBounds
      ? { x: Math.round(trayBounds.x + trayBounds.width / 2), y: Math.round(trayBounds.y + trayBounds.height / 2) }
      : screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(anchorPoint);
    const work = display.workArea;
    const margin = 8;

    let x: number;
    let y: number;

    if (trayBounds && (trayBounds.x !== 0 || trayBounds.y !== 0)) {
      // Position horizontally centered on the tray icon, clamped to workArea
      x = Math.round(trayBounds.x + trayBounds.width / 2 - width / 2);
      x = Math.min(Math.max(x, work.x + margin), work.x + work.width - width - margin);

      // Linux panels can be at the top (GNOME, XFCE) or bottom (KDE, Cinnamon, Mint)
      const isTopPanel = trayBounds.y < work.y + work.height / 2;
      y = isTopPanel
        ? trayBounds.y + trayBounds.height + margin
        : trayBounds.y - height - margin;
      y = Math.min(Math.max(y, work.y + margin), work.y + work.height - height - margin);
    } else {
      // Fallback when tray coordinates aren't exposed (e.g. Wayland SNI): top-right on GNOME-like
      // top bars or bottom-right if workArea starts at y=0
      const hasTopBar = work.y > display.bounds.y;
      x = work.x + work.width - width - margin;
      y = hasTopBar ? work.y + margin : work.y + work.height - height - margin;
    }

    this.window.setBounds({ x, y, width, height });
  }
}
