import { getSql, newId, text } from "@/lib/db";

// Per-user Gmail OAuth token. The refresh token is AES-256-GCM encrypted
// (lib/gmail-crypto.ts) before it gets here; iv and authTag sit next to the
// ciphertext for decryption. Never log these.
export interface EncryptedToken {
  encryptedRefreshToken: string;
  iv: string;
  authTag: string;
}

export async function saveGmailToken(userId: string, token: EncryptedToken, googleEmail: string): Promise<void> {
  const now = new Date();
  await getSql()`
    INSERT INTO user_gmail
      (id, user_id, encrypted_refresh_token, iv, auth_tag, google_email, connected_at, updated_at)
    VALUES (${newId()}, ${userId}, ${token.encryptedRefreshToken}, ${token.iv}, ${token.authTag},
      ${text(googleEmail)}, ${now}, ${now})
    ON CONFLICT (user_id) DO UPDATE SET
      encrypted_refresh_token = excluded.encrypted_refresh_token, iv = excluded.iv, auth_tag = excluded.auth_tag,
      google_email = excluded.google_email, connected_at = excluded.connected_at, updated_at = excluded.updated_at`;
}

export async function getGmailToken(userId: string): Promise<EncryptedToken | null> {
  const [row] = await getSql()<EncryptedToken[]>`
    SELECT encrypted_refresh_token AS "encryptedRefreshToken", iv, auth_tag AS "authTag"
    FROM user_gmail WHERE user_id = ${userId}`;
  return row ?? null;
}

/** The connected account, without the encrypted fields. */
export async function getGmailAccount(userId: string): Promise<{ googleEmail: string; connectedAt: Date } | null> {
  const [row] = await getSql()<{ googleEmail: string; connectedAt: Date }[]>`
    SELECT google_email AS "googleEmail", connected_at AS "connectedAt" FROM user_gmail WHERE user_id = ${userId}`;
  return row ?? null;
}

export async function deleteGmailToken(userId: string): Promise<void> {
  await getSql()`DELETE FROM user_gmail WHERE user_id = ${userId}`;
}
