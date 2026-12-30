import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { AppPaths } from '../core/paths';

function resolveExecCommand(): string {
  // When running as an AppImage, APPIMAGE holds the real path to the .AppImage file
  // (process.execPath points inside the ephemeral /tmp/.mount_* directory).
  const appImage = process.env.APPIMAGE;
  if (appImage && appImage.length > 0) {
    return appImage.includes(' ') ? `"${appImage}"` : appImage;
  }

  const exe = app.getPath('exe');
  if (!app.isPackaged) {
    const appPath = app.getAppPath();
    return `"${exe}" "${appPath}"`;
  }
  return exe.includes(' ') ? `"${exe}"` : exe;
}

export const Autostart = {
  isEnabled(): boolean {
    try {
      return fs.existsSync(AppPaths.autostartDesktopFile);
    } catch {
      return false;
    }
  },

  set(enabled: boolean): void {
    const desktopPath = AppPaths.autostartDesktopFile;
    if (!enabled) {
      if (fs.existsSync(desktopPath)) {
        fs.unlinkSync(desktopPath);
      }
      return;
    }

    fs.mkdirSync(path.dirname(desktopPath), { recursive: true });
    const execCmd = resolveExecCommand();
    const content = [
      '[Desktop Entry]',
      'Type=Application',
      'Version=1.0',
      'Name=UsagePanel',
      'Comment=Show AI coding tool usage limits in one place',
      `Exec=${execCmd}`,
      'Icon=usage-panel',
      'Terminal=false',
      'Categories=Utility;Development;',
      'X-GNOME-Autostart-enabled=true',
      '',
    ].join('\n');

    fs.writeFileSync(desktopPath, content, { encoding: 'utf8', mode: 0o644 });
  },
};
