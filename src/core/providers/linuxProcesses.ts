import fs from 'node:fs';
import path from 'node:path';

export interface ProcessCommandLine {
  pid: number;
  name: string;
  commandLine: string;
}

/**
 * Pure Linux /proc reader to discover a locally running Antigravity language server's
 * command line and listening TCP ports without needing root, ss, or lsof.
 */
export function parseProcNetTcpListeningInodes(
  procNetContent: string,
  targetInodes: ReadonlySet<string>,
): number[] {
  const ports = new Set<number>();
  const lines = procNetContent.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length < 10) {
      continue;
    }
    // cols[1] = local_address (HEX_IP:HEX_PORT), cols[3] = state ('0A' == TCP_LISTEN), cols[9] = inode
    if (cols[3].toUpperCase() !== '0A') {
      continue;
    }
    const inode = cols[9];
    if (!targetInodes.has(inode)) {
      continue;
    }
    const colon = cols[1].lastIndexOf(':');
    if (colon < 0) {
      continue;
    }
    const port = Number.parseInt(cols[1].slice(colon + 1), 16);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      ports.add(port);
    }
  }
  return [...ports];
}

export function formatProcCmdline(rawBuffer: Buffer): { exeName: string; commandLine: string } | null {
  if (rawBuffer.length === 0) {
    return null;
  }
  const parts = rawBuffer
    .toString('utf8')
    .split('\0')
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return null;
  }
  const exeName = path.basename(parts[0]);
  const commandLine = parts
    .map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
    .join(' ');
  return { exeName, commandLine };
}

export const LinuxProcesses = {
  /** Processes whose executable name starts with any of namePrefixes, with their command lines. */
  withCommandLines(namePrefixes: readonly string[], procRoot = '/proc'): ProcessCommandLine[] {
    const results: ProcessCommandLine[] = [];
    let entries: string[];
    try {
      entries = fs.readdirSync(procRoot);
    } catch {
      return results;
    }

    const lowerPrefixes = namePrefixes.map((p) => p.toLowerCase());
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) {
        continue;
      }
      const pid = Number.parseInt(entry, 10);
      try {
        const raw = fs.readFileSync(path.join(procRoot, entry, 'cmdline'));
        const parsed = formatProcCmdline(raw);
        if (!parsed) {
          continue;
        }
        const lowerName = parsed.exeName.toLowerCase();
        if (!lowerPrefixes.some((prefix) => lowerName.startsWith(prefix))) {
          continue;
        }
        results.push({ pid, name: parsed.exeName, commandLine: parsed.commandLine });
      } catch {
        // Process exited or belongs to another user
      }
    }
    return results;
  },

  /** TCP (IPv4 & IPv6) ports the process is listening on. */
  listeningPorts(pid: number, procRoot = '/proc'): number[] {
    const inodes = new Set<string>();
    const fdDir = path.join(procRoot, String(pid), 'fd');
    try {
      for (const fd of fs.readdirSync(fdDir)) {
        try {
          const target = fs.readlinkSync(path.join(fdDir, fd));
          const match = /^socket:\[(\d+)\]$/.exec(target);
          if (match) {
            inodes.add(match[1]);
          }
        } catch {
          // fd closed
        }
      }
    } catch {
      return [];
    }

    if (inodes.size === 0) {
      return [];
    }

    const ports = new Set<number>();
    for (const file of ['tcp', 'tcp6']) {
      try {
        const content = fs.readFileSync(path.join(procRoot, 'net', file), 'utf8');
        for (const p of parseProcNetTcpListeningInodes(content, inodes)) {
          ports.add(p);
        }
      } catch {
        // ignore if tcp6 unavailable
      }
    }
    return [...ports];
  },
};
