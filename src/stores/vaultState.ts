// Lightweight break-cycle registry so stores like proofs, wallet, and nostr
// can check vault lock state without creating a circular module graph with vault.ts.
let vaultLockedChecker: (() => boolean) | null = null;

export function registerVaultLockedChecker(fn: () => boolean): void {
  vaultLockedChecker = fn;
}

export function isVaultLockedState(): boolean {
  try {
    return vaultLockedChecker ? vaultLockedChecker() : false;
  } catch {
    return false;
  }
}
