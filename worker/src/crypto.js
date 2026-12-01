/* ==========================================================================
   Web Crypto Security Primitives (Cloudflare Workers Native)
   - PBKDF2-SHA256 password hashing (100,000 iterations, 16-byte random salt)
   - Constant-time comparison to prevent timing attacks
   - SHA-256 token hashing for sessions & password resets (raw tokens never DB-stored)
   ========================================================================== */

const PBKDF2_ITERATIONS = 100000;
const HASH_LENGTH_BITS = 256;

function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Constant-time string comparison.
 */
export function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const bufA = enc.encode(String(a || ''));
  const bufB = enc.encode(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i += 1) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

/**
 * Generates a cryptographically strong random hex token.
 */
export function generateRandomToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Computes SHA-256 hex digest (used to hash session & reset tokens before D1 storage).
 */
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Hashes a plaintext password using PBKDF2-SHA256 with a fresh 16-byte salt.
 */
export async function hashPassword(password) {
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const saltHex = bytesToHex(saltBytes);

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    HASH_LENGTH_BITS
  );

  return {
    hash: bytesToHex(new Uint8Array(derived)),
    salt: saltHex,
  };
}

/**
 * Verifies a plaintext password against a stored PBKDF2 hash and salt.
 */
export async function verifyPassword(password, storedHash, storedSalt) {
  if (!password || !storedHash || !storedSalt) return false;

  const saltBytes = hexToBytes(storedSalt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    HASH_LENGTH_BITS
  );

  const computedHex = bytesToHex(new Uint8Array(derived));
  return timingSafeEqual(computedHex, storedHash);
}
