# Cashu 98 Wallet

A retro **Windows 98** edition of the open-source [Cashu.me](https://github.com/cashubtc/cashu.me) Chaumian ecash wallet—combining authentic 1998 desktop chrome with **100% of Cashu.me's protocol features**.

## Open Wallet & Add to Home Screen (PWA)

**[Open Cashu 98 Wallet](https://tnbassfishin.github.io/Cashu-98-Wallet/)**

Install Cashu 98 directly to your phone or desktop home screen as a Progressive Web App (no app store required):

- **iPhone / iPad (Safari):** Open [Cashu 98 Wallet](https://tnbassfishin.github.io/Cashu-98-Wallet/) in **Safari**, tap the **Share** button, and tap **Add to Home Screen**.
- **Android (Chrome / Brave):** Open [Cashu 98 Wallet](https://tnbassfishin.github.io/Cashu-98-Wallet/), tap the browser menu (`⋮`), and tap **Add to Home screen** or **Install app**.
- **Desktop (Chrome / Edge / Brave):** Open [Cashu 98 Wallet](https://tnbassfishin.github.io/Cashu-98-Wallet/) and click the **Install** icon in the address bar.

> **Important:** Ecash is a bearer asset stored locally in your browser's IndexedDB. Always write down your 12-word seed phrase backup and only hold small spending amounts.

## Features

### Windows 98 Experience

- Classic `#008080` teal desktop with pixel-art shortcut icons (`Cashu 98`, `Receive`, `Send`, `Mints`, `Backup`, `Control Panel`)
- Authentic beveled application window with `#000080 → #1084d0` title bar, Minimize/Maximize/Close controls, interactive `File / Edit / View / Tools / Help` menus, and sunken status bar
- Fixed bottom Windows 98 **Taskbar** with working **Start** button, vertical `Cashu98` Start Menu, active window tab, network tray icon, and live clock
- Retro `calc.exe`-styled numeric keypad, Windows 98 Setup Wizard onboarding, Property Sheet tabs, Explorer-style transaction history, and classic yellow tooltips
- Original Cashu.me themes remain selectable anytime in **Settings → Appearance**

### Full Cashu.me Protocol Parity

- **Send & Receive Ecash** — create, paste, scan, and redeem Cashu tokens, including animated QR codes (BC-UR / NUT-16) and offline ecash
- **Lightning Payments** — pay and create BOLT11 invoices, BOLT12 offers, and LNURL payments
- **On-chain Bitcoin** — deposit and withdraw on-chain where supported by the mint
- **Multi-Mint & Multinut (NUT-15)** — connect to multiple mints, swap between mints, discover mints via Nostr, inspect community ratings and mint audit data
- **Deterministic Backups (NUT-13)** — 12-word BIP39 seed phrase backup & restore, plus encrypted JSON export
- **Nostr Integration** — NIP-60 encrypted wallet backups, Nostr Wallet Connect (NWC), and `npub.cash` Lightning addresses
- **P2PK (NUT-11) & Payment Requests (NUT-18)** — lock ecash to public keys and request payments cleanly

## Local Development

```bash
npm ci
npm run dev
```

Run tests and production builds:

```bash
npm run test:ci
npm run build
npm run build:pwa
```

## Self-Hosting with Docker

Cashu 98 ships with a hardened, unprivileged Nginx container (`nginxinc/nginx-unprivileged`) with Content Security Policy and strict HTTP security headers:

```bash
docker compose up --build -d
```

## Security

See [SECURITY.md](./SECURITY.md) for vulnerability reporting, bearer-ecash safety guidance, and repository security controls.

## License & Attribution

Built on [cashubtc/cashu.me](https://github.com/cashubtc/cashu.me) and released under the [MIT License](./LICENSE.md).
