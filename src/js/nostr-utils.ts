import NDK, {
  type NDKConstructorParams,
  type NDKEvent,
  type NostrEvent,
} from "@nostr-dev-kit/ndk";
import { verifyEvent } from "nostr-tools";

/**
 * Creates an NDK instance with strict 100% synchronous signature verification
 * (disabling NDK's default 10% probabilistic validation floor).
 */
export function createVerifiedNdk(opts: NDKConstructorParams = {}): NDK {
  return new NDK({
    ...opts,
    initialValidationRatio: 1,
    lowestValidationRatio: 1,
  });
}

/**
 * Explicitly verifies a Nostr/NDK event's ID hash and Schnorr signature client-side.
 */
export function verifyNdkEventSignature(
  event: NDKEvent | NostrEvent | null | undefined
): boolean {
  if (!event) return false;
  try {
    const raw =
      typeof (event as NDKEvent).rawEvent === "function"
        ? (event as NDKEvent).rawEvent()
        : (event as NostrEvent);
    if (
      !raw ||
      typeof raw.id !== "string" ||
      typeof raw.pubkey !== "string" ||
      typeof raw.sig !== "string" ||
      typeof raw.kind !== "number" ||
      typeof raw.created_at !== "number" ||
      typeof raw.content !== "string" ||
      !Array.isArray(raw.tags)
    ) {
      return false;
    }
    // Construct a fresh plain object so nostr-tools' cached verifiedSymbol
    // property cannot bypass real hash + Schnorr signature verification.
    return verifyEvent({
      id: raw.id,
      pubkey: raw.pubkey,
      created_at: raw.created_at,
      kind: raw.kind,
      tags: raw.tags,
      content: raw.content,
      sig: raw.sig,
    });
  } catch {
    return false;
  }
}
