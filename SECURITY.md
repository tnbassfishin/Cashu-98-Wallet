# Security Policy — Cashu 98 Wallet

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, commit messages, or discussions.

1. **Cashu 98 Wallet vulnerabilities:** Use GitHub's **Private Vulnerability Reporting** under the **Security → Advisories** tab of this repository so fixes can be developed and coordinated privately.
2. **Upstream Cashu.me / Cashu protocol vulnerabilities:** Report directly to **cashu-security@pm.me** following upstream [cashubtc/cashu.me](https://github.com/cashubtc/cashu.me) coordinated disclosure practices.

Please include:

- A clear description of the vulnerability and its potential impact
- Affected versions or commit hashes
- Minimal reproduction steps or proof of concept
- Any suggested remediation

## Wallet Safety & Non-Custodial Model

- **Bearer asset warning:** Chaumian ecash proofs are stored locally on your device (IndexedDB). Clearing browser data or losing device access without a backup permanently loses unbacked funds.
- **Seed phrase backup:** Always back up your 12-word BIP39 recovery phrase offline. Never paste your seed phrase or wallet backup JSON into public chats, issues, or untrusted sites.
- **Mint trust model:** Cashu 98 Wallet is non-custodial client-side software and does not operate or endorse any mint. Only hold small spending amounts with mints you trust.

## Repository Security Controls

This repository enforces:

- Least-privilege GitHub Actions `GITHUB_TOKEN` permissions (`contents: read` by default, `persist-credentials: false`)
- Automated **CodeQL** static analysis (`security-extended`), **Dependency Review**, and **Dependabot** weekly security updates
- **Secret scanning** and **push protection** to block accidental credential commits
- **Branch protection** on `main` preventing force pushes and branch deletion
- Hardened unprivileged **Docker / Nginx** runtime with strict CSP, clickjacking, and MIME-sniffing protection headers
