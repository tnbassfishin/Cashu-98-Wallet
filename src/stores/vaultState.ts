// Lightweight break-cycle registry so stores like proofs, wallet, and nostr
// can check vault lock state and mark encrypted vault envelopes dirty on
// secret mutations without creating a circular module graph with vault.ts.
const VAULT_ENVELOPE_FRESH_KEY = "cashu.vault.envelopeFresh";

let vaultLockedChecker: (() => boolean) | null = null;
let vaultMutationGeneration = 0;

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

export function getVaultMutationGeneration(): number {
  return vaultMutationGeneration;
}

export function markVaultEnvelopeDirty(): void {
  vaultMutationGeneration += 1;
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(VAULT_ENVELOPE_FRESH_KEY);
  }
}
