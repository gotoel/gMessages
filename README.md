# gMessages

An **unofficial** desktop wrapper for [Google Messages](https://messages.google.com/web). 

It runs messages.google.com in Electron with session persistence, system tray, and native notifications.

## Download

| Platform | Installer |
|----------|-----------|
| Windows | [gMessages-Setup-win.exe](https://github.com/gotoel/gMessages/releases/latest/download/gMessages-Setup-win.exe) |
| macOS (Apple Silicon) | [gMessages-mac-arm64.dmg](https://github.com/gotoel/gMessages/releases/latest/download/gMessages-mac-arm64.dmg) · [.zip](https://github.com/gotoel/gMessages/releases/latest/download/gMessages-mac-arm64.zip) |
| Linux | [gMessages-linux.AppImage](https://github.com/gotoel/gMessages/releases/latest/download/gMessages-linux.AppImage) |

> Builds are unsigned. See [Unsigned builds](#unsigned-builds) for first-launch steps per platform.

## Screenshots

<details>
<summary>Show screenshots</summary>
<br>

<img src="docs/screenshots/main.png" alt="Main window" width="700">

<br><br>

<table><tr>
<td><img src="docs/screenshots/settings.png" alt="Settings" width="320"></td>
<td valign="middle"><img src="docs/screenshots/tray.png" alt="System tray with unread badge" width="220"></td>
</tr></table>

</details>

## Requirements

- Node.js 18+
- Windows, macOS, or Linux to build; Windows is the primary target

## Setup

```bash
npm install
```

## Run

```bash
npm start
```

DevTools (main window only):

```bash
npm run dev
```

GPU issues (mapped drives, black screen):

```bash
npm run start:safe
```

## Build

Build icons and package for the current OS:

```bash
npm run build
```

Platform-specific installers (run on matching OS, or in CI):

```bash
npm run build:win     # Windows .exe (NSIS)
npm run build:mac     # macOS .dmg + .zip (unsigned)
npm run build:linux   # Linux .AppImage
```

Unpackaged app directory (for testing):

```bash
npm run build:dir
# or: npm run build:dir:win | build:dir:mac | build:dir:linux
```

Output goes to `electron-dist/`. Icons in `build/` are generated automatically before packaging.

### Unsigned builds

Release artifacts are **unsigned**. macOS builds are not notarized — right-click the app and choose Open the first time, or allow it in System Settings. Linux AppImages may need `chmod +x` before running. Windows may show SmartScreen for new publishers.

## Features

- Loads messages.google.com with persistent login session
- Close button minimizes to system tray
- Tray unread indicator (red dot) and taskbar/dock badge
- Native OS notifications (privacy controlled in [Google Messages settings](https://messages.google.com/web/settings))
- Tray menu opens Google Messages web settings directly
- Configurable tray click: single- or double-click to open
- Remembers window size and position
- Single instance — launching again focuses the existing window
- Global shortcut `Ctrl+Shift+M` to show or hide the window
- Inline Play button for video attachments Google Messages only offers as a download, such as iPhone `.mov` files (experimental)
- Threads posts shown inline under messages that link to them, using Threads' official embed
- Stalled image downloads time out and retry instead of loading forever

## Tray menu

Right-click the tray icon (Windows) or use the tray menu (macOS/Linux):

| Item | Action |
|------|--------|
| Show gMessages | Open the main window |
| Reload messages | Reload Google Messages without quitting, for example if it gets stuck |
| Google Settings | Open Google Messages web settings |
| gMessages Settings | Open app settings (startup, tray behavior) |
| Quit | Exit the application |

Left-click behavior (open app) is configurable in gMessages Settings.

## gMessages Settings

Open from the tray menu → **gMessages Settings**.

| Setting | Description |
|---------|-------------|
| Launch at startup | Register with OS to run on login |
| Start minimized to tray | Skip the main window on launch and stay in the system tray |
| Tray icon clicks to open | Single click (default) or double click |
| Play videos inline (experimental) | Add a Play button to video attachments shown as a download card (on by default). HEVC videos play only where the computer's hardware can decode them |
| Show Threads posts inline | Show the linked post under messages with a Threads post link (on by default). Loads the embed from Threads (Meta) |

## Windows note

On first launch, gMessages registers a **Start Menu shortcut** (`gMessages.lnk`) so Windows notifications are branded correctly. This is required for native toast notifications to associate with the app.

## Project structure

```
src/
  main.js              App entry, single-instance lock, session config
  window.js            Main BrowserWindow for Google Messages
  tray.js              System tray and context menu
  notifications.js     Native notification handling
  badge.js             Unread count and taskbar/dock badge
  shortcuts.js         Global keyboard shortcuts
  settings.js          electron-store + settings window
  video.js             Download capture for the inline video player
  embeds.js            Lets Threads embed frames through the page's CSP
  windows-notifications.js  Windows Start Menu shortcut for notifications
  gpu.js               Optional GPU workarounds
  app-icon.js          Icon path resolution
  page-main.cjs        Notification interception, unread detection, inline video player and Threads embeds (main world)
  sw-preload.cjs       Service worker notification interception
  settings-preload.cjs Settings window IPC bridge
ui/
  settings.html        Settings page
  settings.js          Settings page logic
scripts/
  generate-icons.mjs   Build-time PNG → ICO / ICNS / PNG icons
assets/
  icon.png             App icon
```

## Contributing

Pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening one.

- Target the **`develop`** branch for feature and fix work
- Run `npm run lint` before submitting
- CI must pass (`check` and `build` jobs) before merge

## Security

See [SECURITY.md](SECURITY.md) for how to report vulnerabilities.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

MIT
