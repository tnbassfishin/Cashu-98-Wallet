// Lightweight break-cycle registry so stores like proofs, wallet, and nostr
// can check vault lock state, mark encrypted vault envelopes dirty on
// secret mutations, and coordinate critical write barriers without creating
// a circular module graph with vault.ts.
const VAULT_ENVELOPE_FRESH_KEY = "cashu.vault.envelopeFresh";

let vaultLockedChecker: (() => boolean) | null = null;
let vaultMutationGeneration = 0;
let activeCriticalWrites = 0;
const criticalWriteWaiters = new Set<() => void>();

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

export function beginCriticalWalletWrite(): void {
  activeCriticalWrites += 1;
}

export function endCriticalWalletWrite(): void {
  activeCriticalWrites = Math.max(0, activeCriticalWrites - 1);
  if (activeCriticalWrites === 0 && criticalWriteWaiters.size > 0) {
    const waiters = Array.from(criticalWriteWaiters);
    criticalWriteWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  }
}

export async function waitForCriticalWalletWrites(
  timeoutMs = 5000
): Promise<void> {
  if (activeCriticalWrites === 0) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      criticalWriteWaiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    criticalWriteWaiters.add(done);
  });
}
