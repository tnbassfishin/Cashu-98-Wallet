import { sha256 } from "@noble/hashes/sha2.js";

// secp256k1 field prime P and curve order N
const SECP256K1_P =
  0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_EULER_EXP = (SECP256K1_P - 1n) >> 1n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  return value;
}

/**
 * Checks whether a 32-byte value is a valid secp256k1 private scalar (1 <= d < N).
 */
export function isValidSecp256k1PrivateKey(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const scalar = bytesToBigInt(bytes);
  return scalar >= 1n && scalar < SECP256K1_N;
}

/**
 * Verifies a 33-byte compressed secp256k1 public key (02/03 + 32-byte x)
 * actually lies on the secp256k1 curve (y^2 = x^3 + 7 mod P has a square root).
 */
export function isValidCompressedSecp256k1Pubkey(hex: string): boolean {
  if (typeof hex !== "string" || !/^0[23][0-9a-f]{64}$/i.test(hex)) {
    return false;
  }
  const x = BigInt("0x" + hex.slice(2));
  if (x >= SECP256K1_P) {
    return false;
  }
  const rhs = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
  // Euler's criterion: rhs is a quadratic residue mod P iff rhs^((P-1)/2) === 1 mod P
  return rhs !== 0n && modPow(rhs, SECP256K1_EULER_EXP, SECP256K1_P) === 1n;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockSize = 64;
  let keyBlock = key;
  if (keyBlock.length > blockSize) {
    keyBlock = sha256(keyBlock);
  }
  const paddedKey = new Uint8Array(blockSize);
  paddedKey.set(keyBlock);

  const oKeyPad = new Uint8Array(blockSize);
  const iKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    oKeyPad[i] = paddedKey[i] ^ 0x5c;
    iKeyPad[i] = paddedKey[i] ^ 0x36;
  }

  const innerInput = new Uint8Array(blockSize + data.length);
  innerInput.set(iKeyPad, 0);
  innerInput.set(data, blockSize);
  const innerHash = sha256(innerInput);

  const outerInput = new Uint8Array(blockSize + innerHash.length);
  outerInput.set(oKeyPad, 0);
  outerInput.set(innerHash, blockSize);
  return sha256(outerInput);
}

/**
 * RFC 5869 HKDF-SHA256 (extract + expand, 32-byte output) for domain-separated key derivation.
 */
export function hkdfSha256_32(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array
): Uint8Array {
  const actualSalt = salt.length > 0 ? salt : new Uint8Array(32);
  const prk = hmacSha256(actualSalt, ikm);
  const expandInput = new Uint8Array(info.length + 1);
  expandInput.set(info, 0);
  expandInput[info.length] = 1;
  return hmacSha256(prk, expandInput);
}

/**
 * Derives a valid domain-separated secp256k1 private key from a BIP-39 seed.
 */
export function deriveDomainSeparatedSecp256k1Key(
  seed: Uint8Array,
  domain: string
): Uint8Array {
  const encoder = new TextEncoder();
  const salt = encoder.encode("cashu-wallet-kdf-v1");
  for (let counter = 0; counter < 256; counter++) {
    const info = encoder.encode(
      counter === 0 ? domain : `${domain}:${counter}`
    );
    const candidate = hkdfSha256_32(seed, salt, info);
    if (isValidSecp256k1PrivateKey(candidate)) {
      return candidate;
    }
  }
  throw new Error("Failed to derive a valid secp256k1 private key");
}

/**
 * Cryptographically secure uniform random integer in [0, maxExclusive).
 */
export function secureRandomInt(maxExclusive: number): number {
  if (
    !Number.isInteger(maxExclusive) ||
    maxExclusive <= 0 ||
    maxExclusive > 0xffffffff
  ) {
    throw new Error("maxExclusive must be a positive 32-bit integer");
  }
  const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return buf[0] % maxExclusive;
    }
  }
}
