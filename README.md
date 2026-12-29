# SteamDock

Minimalist desktop Steam account switcher with refresh token (JWT) login, live Steam Guard 2FA codes, local session scanning, and background CS2 ban / VAC Live checks.

![SteamDock main window](docs/screenshots/tokens.png)

## Features

- **Account pinning** — keep favorite accounts at the top of Tokens, On PC, and Guard. Pins are shared when the same SteamID64 is known.

- **Token login (JWT)** — sign into Steam using a refresh token (`eyAidHlwIjog...` or `login:token`) without entering a password or Steam Guard code. Automatically parses `SteamID64` from the JWT payload.
- **Password & Steam Guard** — supports `login:password` and automatically fills Steam Guard codes from an optional `.maFile` (JSON), `otpauth://` URI, or raw `shared_secret`. Automatic push login approval also requires a `MobileApp` session token embedded in the `.maFile` or connected in Guard.
- **Steam Guard Authenticator (`Guard`)** — full mobile authenticator workspace:
  - Live rotating 2FA codes synchronized with Steam server time (`QueryTime`)
  - Trade & Market confirmations with item details and single/batch Accept & Cancel
  - Push sign-in approvals & QR code login scanner (`Approve` / `Deny`)
  - Authorized devices list with session revocation, plus authenticator enrollment, transfer, and removal
  - `.maFile` import/export (supports standalone `.maFile` entries without adding an account to the vault, plus local `On PC` session integration)
- **Bulk import** — paste lists of `login:token`, `login:password`, or `login:password:shared_secret` lines, or attach `.maFile` files.
- **Local PC accounts (`On PC`)** — scans accounts remembered by Steam (`loginusers.vdf`, `config.vdf`, `local.vdf`), supports one-click switching and clean removal without touching game configs (`userdata`).
- **Background CS2 checker** — checks accounts via CS2 Game Coordinator (`AppID 730`) and GCPD without launching or restarting Steam:
  - VAC Live and temporary matchmaking cooldowns with exact expiry time and reason code
  - Permanent CS2 VAC / Game bans (separated from bans in other games)
  - Global communication mute, CS2 trade bans, Prime status, level, and invalid/expired tokens
  - Local PC accounts are checked the same way by reading their cached refresh token from `local.vdf`
- **Invisible mode** — Steam signs in to Friends as Invisible during SteamDock-managed launches and account switches when enabled. When disabled, Steam keeps Friends signed out.
- **Workshop unsubscribe on sign-in** — enable **Settings → Unsubscribe from all Workshop items on sign-in** to remove the selected account’s Workshop subscriptions across all games each time you sign in through SteamDock. This global setting is off by default. It applies to Tokens and On PC and requires a valid Steam client session for the selected account. Background checks never trigger it.
- **Workshop exceptions** — with auto-unsubscribe enabled, right-click an account in Tokens or On PC. Choose **Sign in, keep subscriptions** for one sign-in or **Always keep subscriptions** to save an exception. A green shield marks protected accounts. The exception follows the SteamID across lists and applies to launches from Guard too. For a first password sign-in, SteamDock remembers the exception on the saved entry until it learns the SteamID. Choose **Remove Workshop exception** to resume normal cleanup on future sign-ins.
- **Encrypted local storage** — vault (`steamdock-vault.dat`) is encrypted with Electron `safeStorage` (Windows DPAPI).
- **English & Russian UI** — auto-detected from OS locale on first launch, switchable anytime in Settings.

## Screenshots

| Steam Guard (`Ctrl+3`) | On PC (`local.vdf` sessions) |
| --- | --- |
| ![Steam Guard tab](docs/screenshots/guard.png) | ![On PC tab](docs/screenshots/pc-accounts.png) |

| Add account (JWT + `.maFile`) | Settings |
| --- | --- |
| ![Add account modal](docs/screenshots/add-account.png) | ![Settings modal](docs/screenshots/settings.png) |

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+N` | Add account (Tokens / On PC) or import .maFile (Guard) |
| `Ctrl+F` / `Ctrl+K` | Focus search |
| `Ctrl+1` / `Ctrl+2` / `Ctrl+3` | Switch between **Tokens**, **On PC**, and **Guard** |
| `↑` / `↓`, `Enter` | Select and sign into account (Tokens & On PC) |
| `Shift+Enter` or `Shift+click` on Sign in | Keep Workshop subscriptions for this sign-in without changing saved preferences |
| `Right-click` / `Shift+F10` | Account context menu, including Pin account and Unpin account |

## How it works

- **Session injection:** closes Steam, updates `loginusers.vdf`, `config.vdf`, `localconfig.vdf`, sets `AutoLoginUser`, and writes the encrypted refresh token into `local.vdf` (`ConnectCache`) using Windows DPAPI (`CurrentUser` scope, account login as entropy) or Valve's AES-256 `SymmetricEncrypt` on Linux/macOS.
- **CS2 checks:** connects over `steam-user` with the refresh token (without setting Online persona), queries CS2 GC protobuf messages and GCPD matchmaking data, and surfaces only active CS2 flags on account badges.
- **Workshop subscriptions** — with auto-unsubscribe enabled, choose **Sign in and unsubscribe from all** in the account menu or click **Sign in**. After Steam launches, SteamDock verifies the account, sends a bulk request to Steam Community and checks the remaining subscription count. If Steam requires a game filter, SteamDock uses one bulk action per game. You can stop from any tab while SteamDock looks up subscriptions. Once the request is sent, it cannot be undone. The amber **Auto-unsubscribe** button opens Settings between sign-ins. Favorites, published items and followed creators are unaffected.

## Download

Prebuilt binaries are attached to [GitHub Releases](https://github.com/Belagum/SteamDock/releases):

- **Windows (x64):** `SteamDock-Setup-*.exe` (installer), `SteamDock-Portable-*.exe` (single-file portable), `SteamDock-*-win-x64.zip` (unpacked portable archive)
- **macOS 13 Ventura or later (arm64 / x64):** `.dmg` and `.zip`
- **Linux (x64):** `.AppImage`, `.deb`, and `.tar.gz`

In packaged builds, **Settings → Updates** checks stable GitHub releases and shows release notes. The Windows installer edition can run a verified update from the app. Other builds can save a matching package after SteamDock verifies its SHA-256 hash. Automatic checks, reminders, and version skips are managed from the same window.

## Build from source

Requires **Node.js** `>=22.12.0` and **pnpm** `>=10.0.0`. The project pins pnpm 10.33.0.

```bash
pnpm install
pnpm run dev        # run in development mode
pnpm run typecheck  # TypeScript check (main + renderer)
pnpm test           # run the test suite
pnpm run build      # build out/ bundles
pnpm run test:smoke # launch the built Electron app with a temporary profile
pnpm run verify     # typecheck, test, then build
pnpm run pack       # unpacked release/win-unpacked/
pnpm run dist       # installer & portable packages in release/
```

The layout test requires Chromium, Chrome, or Edge. Set `STEAMDOCK_TEST_BROWSER` to the executable path if detection fails. Without a browser, the test skips locally and fails in CI (`STEAMDOCK_REQUIRE_BROWSER=1`).

Run the Electron smoke test after `pnpm run build` in a desktop session. On headless Linux, use `xvfb-run -a pnpm run test:smoke` with Xvfb installed. The smoke test skips its encryption check if a secure OS key store is unavailable.

## Notes

- Built with Electron 45, React 19, Vite 6, TypeScript, `steam-user`, and `steam-session`.
- Electron 45 requires macOS 13 Ventura or later.
- All screenshots use dummy placeholder accounts and fake JWT values.
