import os from 'node:os';
import path from 'node:path';
import { ProviderId } from './models';

/**
 * Where UsagePanel keeps its non-secret files on Linux:
 * $USAGEPANEL_DATA_DIR, or $XDG_DATA_HOME/usage-panel, or ~/.local/share/usage-panel.
 */
export function getDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.USAGEPANEL_DATA_DIR && env.USAGEPANEL_DATA_DIR.length > 0) {
    return env.USAGEPANEL_DATA_DIR;
  }
  const xdgData = env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0
    ? env.XDG_DATA_HOME
    : path.join(os.homedir(), '.local', 'share');
  return path.join(xdgData, 'usage-panel');
}

export function getConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0) {
    return env.XDG_CONFIG_HOME;
  }
  return path.join(os.homedir(), '.config');
}

export const AppPaths = {
  get root(): string {
    return getDataRoot();
  },
  get stateFile(): string {
    return path.join(getDataRoot(), 'state.json');
  },
  get logsDir(): string {
    return path.join(getDataRoot(), 'logs');
  },
  get credentialsFile(): string {
    return path.join(getDataRoot(), 'credentials.json');
  },
  get encryptedCredentialsFile(): string {
    return path.join(getDataRoot(), 'credentials.enc.json');
  },
  partitionName(id: ProviderId): string {
    return `persist:usagepanel-${id.toLowerCase()}`;
  },
  get autostartDesktopFile(): string {
    return path.join(getConfigRoot(), 'autostart', 'usage-panel.desktop');
  },
};
