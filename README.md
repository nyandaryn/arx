# Arx

**English** · [Українська](README.uk.md)

Arx is an open-source password manager you host on your own computer or server. It comes with a web vault
and a Chrome extension. Your device encrypts each vault item before syncing it to the server.

[Website](https://nyandaryn.github.io/arx/) · [Install with AI](https://nyandaryn.github.io/arx/#ai) · [Manual setup](https://nyandaryn.github.io/arx/#setup) · [Deployment guide](docs/DEPLOY.md)

## Get started

**With an AI assistant** — [copy the installation prompt](https://nyandaryn.github.io/arx/#ai) into a coding
assistant with terminal access. It can follow the [installation instructions](docs/install.txt) to set up
and check Arx. Keep your invite code and master password out of the chat.

**On your own computer** — for a fresh installation on Linux or macOS, you need Git and
[Bun](https://bun.sh/) 1.4.3 or later. Run these commands in a terminal.

```bash
umask 077
git clone https://github.com/nyandaryn/arx.git
cd arx
bun install --frozen-lockfile
bun run build:web
bun run start
```

Leave the server running. In a second terminal, open the same `arx` directory and generate a one-time
invite valid for 24 hours.

```bash
bun run admin invite --days 1
```

Open [your local vault](http://127.0.0.1:4090/), select **Регистрация** (Register) and enter the invite,
your email address and a unique master password. The vault and extension currently use Russian.

Arx stores its database and server key in `data/` by default. Keep this directory safe. To restart the server,
run `bun run start` from the same directory as before. For access from other devices, follow the
[HTTPS deployment guide](docs/DEPLOY.md).

### Connect Chrome

1. Open the [extension page](http://127.0.0.1:4090/#/extension) on your local server. For a remote server,
   open `/#/extension` on its HTTPS address.
2. Download the archive and extract it to a permanent folder.
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder
   containing `manifest.json`.
4. Open Arx, enter your server address (`http://127.0.0.1:4090` for a local install), sign in and reload
   any tabs that were already open.

## Features

- **Passwords and notes.** Generate passwords, review password history and save logins for multiple sites
  with custom matching rules. Organize entries with folders, favorites, custom fields and trash.
- **Chrome extension.** Fill credentials from a menu inside a form field, save passwords after sign-in
  and use passkeys and verification codes.
- **Two-factor codes (TOTP).** View codes in a vault entry or on a separate screen. Add a secret from an
  `otpauth://` link, a QR image or a QR code on the current tab. Arx supports Steam Guard, SHA-256 and SHA-512.
- **Passkeys.** The extension acts as a WebAuthn authenticator. Save passkeys in the vault and sync them
  across devices.
- **SSH keys and servers.** Generate Ed25519 keys or store existing key pairs, fingerprints and passphrases.
  Link a key to server records with an address, port, username and account password. Copy an `ssh user@host`
  command and see which servers use each key. Arx does not run an SSH agent, so export the key before use.
- **Import and export.** Preview imports from Chrome, Edge, Firefox, Safari, Bitwarden or Arx and skip
  duplicates. For Chrome, export a CSV from `chrome://password-manager/settings`. Export your vault as an
  encrypted backup, JSON or Chrome-compatible CSV.
- **Account controls.** Enable two-factor sign-in with a single-use recovery code, review and revoke sessions,
  change your master password, rotate the vault encryption key and restrict registration to invitees.
- **Multi-server sync.** Run peer servers on different domains. Clients discover the other servers from
  one address and switch automatically if a server goes offline, without asking you to sign in again.

## Security and recovery

- Your master password stays on your device. The server receives a derived `authKey` and stores its Argon2id hash.
- **A forgotten master password cannot be recovered**, even by the server administrator. Keep a safe offline
  copy and make regular encrypted exports. The two-factor recovery code only replaces the second factor.
- The extension fills credentials only when you request it and only in frames whose URLs match the entry.

## Development

First stop any local Arx server using port 4090. From the repository root, install dependencies and create
a local configuration for development.
This example enables open registration on the local development server and keeps test data in `data/dev`.

```bash
bun install --frozen-lockfile
test -e apps/server/dev.env || printf 'ARX_PORT=4090\nARX_DATA_DIR=./data/dev\nARX_SIGNUP=open\n' > apps/server/dev.env
bun run dev
```

Run `bun run dev:web` in a separate terminal. The web vault at `http://127.0.0.1:4091` forwards `/api`
to `http://127.0.0.1:4090`.

Run `bun run build:extension` and load `apps/extension/dist` in Chrome. To enable the archive download
at `/#/extension` in development, run `bun run build:web` at least once.

For manual extension tests, run `bun e2e/rp-site.ts` and open [the login form](http://localhost:4092/login)
or [the passkey demo](http://localhost:4092/passkeys).

### Commands

| Command                   | Purpose                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------- |
| `bun run dev`             | Restart the API server on changes using `apps/server/dev.env`.                        |
| `bun run dev:web`         | Serve the web vault with hot reload.                                                  |
| `bun run build`           | Build the web vault and bundle the extension as a downloadable archive.               |
| `bun run start`           | Start the production server.                                                          |
| `bun run admin <command>` | Manage invites, users and cluster nodes with the [admin CLI](apps/server/src/cli.ts). |
| `bun run check`           | Run type checks, Biome, unit tests and server tests.                                  |
| `bun run test:e2e`        | Test the extension in Chromium with Playwright.                                       |

## Technical documentation

The following guides are in Russian.

- [Architecture](docs/ARCHITECTURE.md) covers packages, synchronization and the extension’s trust model.
- [Cryptography](docs/CRYPTO.md) covers the key hierarchy, data formats, passkeys and threat model.
- [HTTP API](docs/API.md) describes the server endpoints.
- [Deployment](docs/DEPLOY.md) covers systemd, reverse proxies, the first account, clustering, backups
  and extension installation.

## License

[MIT](LICENSE)
