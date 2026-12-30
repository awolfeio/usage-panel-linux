import { execFile } from 'node:child_process';
import path from 'node:path';
import { BrowserWindow, screen } from 'electron';

export const WIDGET_WIDTH = 320;
const SHADOW_MARGIN = 12; // subtle transparent outer margin for clean rounded corners & shadow

export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.USAGEPANEL_FORCE_X11 === '1') {
    return false;
  }
  return (
    env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' ||
    Boolean(env.WAYLAND_DISPLAY && env.WAYLAND_DISPLAY.length > 0)
  );
}

/**
 * Best-effort X11 EWMH hint via wmctrl so the desktop widget stays pinned below normal windows
 * and appears on all workspaces (equivalent to HWND_BOTTOM + WS_EX_TOOLWINDOW on Windows).
 * Silently no-ops on Wayland or when wmctrl isn't installed.
 */
function applyX11WindowLayer(win: BrowserWindow, interactive: boolean): void {
  if (process.platform !== 'linux' || isWaylandSession() || win.isDestroyed()) {
    return;
  }
  try {
    const handle = win.getNativeWindowHandle();
    if (handle.length < 4) return;
    const xid = `0x${handle.readUInt32LE(0).toString(16)}`;
    const flags = interactive
      ? 'remove,below'
      : 'add,below,skip_taskbar,skip_pager,sticky';
    execFile('wmctrl', ['-i', '-r', xid, '-b', flags], () => {
      // ignore if wmctrl is not installed
    });
  } catch {
    // ignore
  }
}

export interface WidgetHostCallbacks {
  getSavedPosition: () => { x: number | null; y: number | null };
  savePosition: (x: number, y: number) => void;
  onUserClosed: () => void;
  isQuitting: () => boolean;
}

/**
 * The desktop widget: a borderless translucent window pinned below other windows that stays out
 * of the way while showing usage. Opening Settings lifts it and enables keyboard focus; going
 * back returns it to the desktop layer.
 */
export class WidgetWindow {
  readonly window: BrowserWindow;
  private readonly callbacks: WidgetHostCallbacks;
  private interactive = false;
  private dragStart: { cursorX: number; cursorY: number; winX: number; winY: number } | null = null;
  private currentHeight = 240;

  constructor(preloadPath: string, rendererHtmlPath: string, iconPath: string, callbacks: WidgetHostCallbacks) {
    this.callbacks = callbacks;

    this.window = new BrowserWindow({
      width: WIDGET_WIDTH + SHADOW_MARGIN * 2,
      height: this.currentHeight + SHADOW_MARGIN * 2,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      icon: iconPath,
      title: 'UsagePanel widget',
      webPreferences: {
        preload: preloadPath,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
      },
    });

    this.window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

    this.window.on('close', (e) => {
      if (!this.callbacks.isQuitting()) {
        e.preventDefault();
        this.hide();
        this.callbacks.onUserClosed();
      }
    });

    void this.window.loadFile(rendererHtmlPath, { query: { surface: 'widget' } });
  }

  get isVisible(): boolean {
    return !this.window.isDestroyed() && this.window.isVisible();
  }

  show(): void {
    if (this.window.isDestroyed()) return;
    const saved = this.callbacks.getSavedPosition();
    const pos = this.resolvePosition(saved.x, saved.y);
    this.window.setPosition(pos.x, pos.y);
    this.window.showInactive();
    applyX11WindowLayer(this.window, this.interactive);
  }

  hide(): void {
    if (!this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  showSettings(appearance = false): void {
    if (!this.isVisible) {
      this.show();
    }
    this.setInteractive(true);
    this.window.webContents.send('panel:showView', { view: 'settings', appearance });
  }

  setInteractive(interactive: boolean): void {
    this.interactive = interactive;
    if (this.window.isDestroyed()) return;

    this.window.setFocusable(interactive);
    if (interactive) {
      applyX11WindowLayer(this.window, true);
      this.window.setAlwaysOnTop(true, 'floating');
      this.window.show();
      this.window.focus();
    } else {
      this.window.setAlwaysOnTop(false);
      this.window.blur();
      applyX11WindowLayer(this.window, false);
    }
  }

  setContentHeight(contentHeight: number): void {
    if (this.window.isDestroyed()) return;
    const clamped = Math.max(80, Math.min(820, Math.ceil(contentHeight)));
    if (Math.abs(clamped - this.currentHeight) < 1) return;
    this.currentHeight = clamped;
    const [x, y] = this.window.getPosition();
    this.window.setBounds({
      x,
      y,
      width: WIDGET_WIDTH + SHADOW_MARGIN * 2,
      height: clamped + SHADOW_MARGIN * 2,
    });
  }

  startDrag(screenX: number, screenY: number): void {
    if (this.window.isDestroyed()) return;
    const [winX, winY] = this.window.getPosition();
    this.dragStart = { cursorX: screenX, cursorY: screenY, winX, winY };
  }

  moveDrag(screenX: number, screenY: number): void {
    if (!this.dragStart || this.window.isDestroyed()) return;
    const nx = Math.round(this.dragStart.winX + (screenX - this.dragStart.cursorX));
    const ny = Math.round(this.dragStart.winY + (screenY - this.dragStart.cursorY));
    this.window.setPosition(nx, ny);
  }

  endDrag(): void {
    if (!this.dragStart || this.window.isDestroyed()) return;
    this.dragStart = null;
    const bounds = this.window.getBounds();
    const display = screen.getDisplayNearestPoint({ x: bounds.x + 20, y: bounds.y + 20 });
    const work = display.workArea;
    const x = Math.min(Math.max(bounds.x, work.x), Math.max(work.x, work.x + work.width - bounds.width));
    const y = Math.min(Math.max(bounds.y, work.y), Math.max(work.y, work.y + work.height - bounds.height));
    if (x !== bounds.x || y !== bounds.y) {
      this.window.setPosition(x, y);
    }
    this.callbacks.savePosition(x, y);
    if (!this.interactive) {
      applyX11WindowLayer(this.window, false);
    }
  }

  destroy(): void {
    if (!this.window.isDestroyed()) {
      this.window.destroy();
    }
  }

  private resolvePosition(savedX: number | null, savedY: number | null): { x: number; y: number } {
    if (savedX !== null && savedY !== null && this.isPointOnAnyDisplay(savedX + 20, savedY + 20)) {
      return { x: Math.round(savedX), y: Math.round(savedY) };
    }
    const work = screen.getPrimaryDisplay().workArea;
    return {
      x: work.x + work.width - (WIDGET_WIDTH + SHADOW_MARGIN * 2) - 24,
      y: work.y + 24,
    };
  }

  private isPointOnAnyDisplay(x: number, y: number): boolean {
    return screen.getAllDisplays().some((d) => {
      const b = d.bounds;
      return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height;
    });
  }
}

export function resolveRendererPaths(baseDir: string): { preload: string; html: string; icon: string } {
  return {
    preload: path.join(baseDir, 'preload.js'),
    html: path.join(baseDir, '..', 'renderer', 'index.html'),
    icon: path.join(baseDir, '..', '..', 'assets', 'icon', 'png', 'usagepanel-256.png'),
  };
}
