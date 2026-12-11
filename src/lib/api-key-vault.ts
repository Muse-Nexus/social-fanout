import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

/**
 * Reversible, owner-viewable copy of a plaintext API key. The SHA-256 hash and
 * HMAC fingerprint stay the auth/selection identity; this sealed copy exists
 * only so a signed-in owner can view and copy a key again from the dashboard.
 *
 * Format: `v1.<iv>.<tag>.<ciphertext>` (base64url), AES-256-GCM with the key
 * row id bound as additional data so a sealed value cannot be moved to
 * another row.
 */
export type ApiKeyVault = {
  seal(apiKey: string, keyId: string): string;
  /** Returns undefined when the value is malformed or fails authentication. */
  open(sealed: string, keyId: string): string | undefined;
};

const VERSION = "v1";
const MIN_SECRET_LENGTH = 32;

export function createApiKeyVault(
  secret: string | undefined,
): ApiKeyVault | undefined {
  const trimmed = secret?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `API_KEY_REVEAL_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      trimmed,
      "social-publisher-api-key-vault",
      VERSION,
      32,
    ),
  );

  return {
    seal(apiKey, keyId) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(additionalData(keyId));
      const ciphertext = Buffer.concat([
        cipher.update(apiKey, "utf8"),
        cipher.final(),
      ]);
      return [
        VERSION,
        iv.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
        ciphertext.toString("base64url"),
      ].join(".");
    },

    open(sealed, keyId) {
      const [version, iv, tag, ciphertext, extra] = sealed.split(".");
      if (version !== VERSION || !iv || !tag || !ciphertext || extra) {
        return undefined;
      }
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          Buffer.from(iv, "base64url"),
        );
        decipher.setAAD(additionalData(keyId));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([
          decipher.update(Buffer.from(ciphertext, "base64url")),
          decipher.final(),
        ]).toString("utf8");
      } catch {
        return undefined;
      }
    },
  };
}

function additionalData(keyId: string): Buffer {
  return Buffer.from(`api-key:${keyId}`, "utf8");
}
