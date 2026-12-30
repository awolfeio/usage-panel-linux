# UsagePanel for Linux

A standalone Linux port of **UsagePanel** — a desktop widget and system tray panel that shows your AI coding tool usage limits in one place:

| Provider       | Windows shown                                                     |
| -------------- | ----------------------------------------------------------------- |
| Claude         | 5-hour, weekly                                                    |
| ChatGPT Codex  | 5-hour, weekly                                                    |
| Cursor         | Monthly, API models, on-demand                                    |
| Google AI      | Gemini and Claude/GPT pools, 5-hour and weekly (via Antigravity)  |

> **Status:** v0.1, early. The usage endpoints are undocumented and can change without notice.

## Surfaces

- **Desktop widget**: a borderless translucent window pinned below your other windows (on X11, stays on all workspaces and behind normal windows via EWMH `_NET_WM_STATE_BELOW`).
- **System tray icon + flyout**: a dynamic ring gauge icon (green <80%, amber 80–95%, red ≥95%, idle grey with center dot) that opens a compact flyout panel with the same data.
- **Settings**, built into the same panel (gear icon on hover): connect or unlink accounts, Theme (System / Light / Dark), Transparency (40–100%), Show desktop widget, and Start on login.
- **Collapse & Reorder**: hover a section to collapse it into a slim row or drag its 6-dot handle (or press `Alt+Up` / `Alt+Down`) to reorder services.

## Quick start for Linux users

### Option 1: AppImage (works on almost any Linux distro)

```bash
chmod +x UsagePanel-*.AppImage
./UsagePanel-*.AppImage
```

> **Note for Ubuntu 22.04+ / 24.04+:** AppImages need FUSE 2 (`sudo apt install libfuse2t64` or `libfuse2`), or you can run with `--appimage-extract-and-run` without installing FUSE.
>
> **Note for GNOME users:** Install/enable the **AppIndicator and KStatusNotifierItem Support** GNOME extension (built into Ubuntu) so the system tray gauge appears in the top bar.

### Option 2: Debian / Ubuntu / Mint `.deb` package

```bash
sudo apt install ./usage-panel_*.deb
usage-panel
```

### Option 3: Portable `.tar.gz`

```bash
tar -xzf usage-panel-*.tar.gz
./usage-panel-*/usage-panel
```

### Option 4: Run or build from source

Requires **Node.js 20+** and **npm**:

```bash
git clone <repo> usage-panel-linux
cd usage-panel-linux
npm install
npm start            # Run directly
npm run dist:linux   # Build AppImage, .deb, and .tar.gz into release/
```

To quit a running copy from a script or terminal:

```bash
usage-panel --quit
```

## Connecting accounts

| Service   | Options (Settings › Connections) |
| --------- | -------------------------------- |
| Claude    | **Connect** opens `claude.ai` in an embedded Chromium window. Uses an isolated browser profile and automatically falls back to a hidden Chromium fetch when Cloudflare challenges plain HTTP. Use email sign-in if Google sign-in is refused inside embedded browsers. |
| ChatGPT   | **Use sign-in on this PC** reads the Codex CLI's `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) on each refresh, read-only. **Connect** signs in to `chatgpt.com` instead. |
| Cursor    | **Use sign-in on this PC** reads Cursor's `~/.config/Cursor/User/globalStorage/state.vscdb` (WAL-safe read-only copy) on each refresh. **Connect** signs in to `cursor.com` instead. |
| Google AI | **Connect** uses Antigravity on Linux: prefers `agy usage --json` (`~/.gemini/bin/agy` or `agy` in `$PATH`), and falls back to discovering a running Antigravity language server via `/proc` on `127.0.0.1`. No Google credentials are read or stored. |

**Unlink** forgets the account and clears that service's embedded Chromium partition. It never touches Codex, Cursor, or Antigravity's own files.

## X11 & Wayland notes

- **X11 (KDE X11, XFCE, Cinnamon, Mint, GNOME Xorg, i3, etc.)**: Full desktop-widget support — borderless dragging, remembered screen coordinates, and pinning behind normal windows (install `wmctrl` for best `_NET_WM_STATE_BELOW` pinning).
- **Wayland (GNOME Wayland, KDE Plasma Wayland, Hyprland, Sway)**: Wayland restricts apps from self-positioning or setting global z-order, so the widget uses native window dragging and the system tray flyout works seamlessly. If you want X11-style pinned desktop widget positioning on a Wayland session with XWayland, launch with:
  ```bash
  USAGEPANEL_FORCE_X11=1 usage-panel --ozone-platform=x11
  ```
- **GPU/Transparency issues** on some older drivers: launch with `USAGEPANEL_DISABLE_GPU=1 usage-panel`.

## Where things live on Linux

| What | Where |
| ---- | ----- |
| Web sign-in credentials | Encrypted via system keyring (`libsecret` / GNOME Keyring / KWallet) in `~/.local/share/usage-panel/credentials.enc.json` (`0600`), or `0600` file fallback if no keyring daemon is running |
| Last usage + widget position | `~/.local/share/usage-panel/state.json` (respects `$XDG_DATA_HOME` and `$USAGEPANEL_DATA_DIR`) |
| Logs (secrets redacted) | `~/.local/share/usage-panel/logs/usagepanel-YYYYMMDD.log` |
| Embedded browser profiles | Electron userData partitions (`persist:usagepanel-<service>`) |
| Start on login | `~/.config/autostart/usage-panel.desktop` (only when turned on) |

**To reset everything:** quit UsagePanel, turn off **Start on login**, and delete `~/.local/share/usage-panel` and `~/.config/usage-panel-linux`.

## Development & testing

```bash
npm test         # Run unit tests (parsers, polling, rendering, storage, SQLite, /proc)
npm run typecheck
npm run build
```

## License

[MIT](LICENSE)
