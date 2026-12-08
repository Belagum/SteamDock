# SteamDock

Minimalist desktop Steam account switcher with refresh token (JWT) login, live Steam Guard 2FA codes, local session scanning, and background CS2 ban / VAC Live checks.

![SteamDock main window](docs/screenshots/tokens.png)

## Features

- **Token login (JWT)** — sign into Steam using a refresh token (`eyAidHlwIjog...` or `login:token`) without entering a password or Steam Guard code. Automatically parses `SteamID64` from the JWT payload.
- **Password & Steam Guard** — supports `login:password` with optional `maFile` (JSON) or raw `shared_secret`, showing live rotating 2FA codes with click-to-copy.
- **Bulk import** — paste lists of `login:token`, `login:password`, or `login:password:shared_secret` lines.
- **Local PC accounts (`On PC`)** — scans accounts remembered by Steam (`loginusers.vdf`, `config.vdf`, `local.vdf`), supports one-click switching and clean removal without touching game configs (`userdata`).
- **Background CS2 checker** — checks accounts via CS2 Game Coordinator (`AppID 730`) and GCPD without launching or restarting Steam:
  - VAC Live and temporary matchmaking cooldowns with exact expiry time and reason code
  - Permanent CS2 VAC / Game bans (separated from bans in other games)
  - Global communication mute, CS2 trade bans, Prime status, level, and invalid/expired tokens
  - Local PC accounts are checked the same way by reading their cached refresh token from `local.vdf`
- **Invisible mode** — optional sign-in directly into Invisible status in Steam Friends.
- **Encrypted local storage** — vault (`steamdock-vault.dat`) is encrypted with Electron `safeStorage` (Windows DPAPI).
- **English & Russian UI** — auto-detected from OS locale on first launch, switchable anytime in Settings.

## Screenshots

| On PC (`local.vdf` sessions) | Add account (JWT auto-detect) |
| --- | --- |
| ![On PC tab](docs/screenshots/pc-accounts.png) | ![Add account modal](docs/screenshots/add-account.png) |

| Settings |
| --- |
| ![Settings modal](docs/screenshots/settings.png) |

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+N` | Add account |
| `Ctrl+F` / `Ctrl+K` | Focus search |
| `Ctrl+1` / `Ctrl+2` | Switch between **Tokens** and **On PC** |
| `↑` / `↓`, `Enter` | Select and sign into account |
| `Right-click` | Account context menu (sign in, check, copy, edit, remove) |

## How it works

- **Session injection:** closes Steam, updates `loginusers.vdf`, `config.vdf`, `localconfig.vdf`, sets `AutoLoginUser`, and writes the encrypted refresh token into `local.vdf` (`ConnectCache`) using Windows DPAPI (`CurrentUser` scope, account login as entropy) or Valve's AES-256 `SymmetricEncrypt` on Linux/macOS.
- **CS2 checks:** connects over `steam-user` with the refresh token (without setting Online persona), queries CS2 GC protobuf messages and GCPD matchmaking data, and surfaces only active CS2 flags on account badges.

## Download

Prebuilt binaries are attached to [GitHub Releases](https://github.com/Belagum/SteamDock/releases):

- **Windows (x64):** `SteamDock-Setup-*.exe` (installer), `SteamDock-Portable-*.exe` (single-file portable), `SteamDock-*-win-x64.zip` (unpacked portable archive)
- **macOS (arm64 / x64):** `.dmg` and `.zip`
- **Linux (x64):** `.AppImage`, `.deb`, and `.tar.gz`

## Build from source

Requires **Node.js 20+** and **pnpm**.

```bash
pnpm install
pnpm run dev        # run in development mode
pnpm run typecheck  # TypeScript check (main + renderer)
pnpm run build      # build out/ bundles
pnpm run pack       # unpacked release/win-unpacked/
pnpm run dist       # installer & portable packages in release/
```

## Notes

- Built with Electron 33, React 19, Vite 6, TypeScript, `steam-user`, and `steam-session`.
- All screenshots use dummy placeholder accounts and fake JWT values.
