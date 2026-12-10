// Encryption of stored secrets (Canvas tokens, personal API keys, feed tokens).
// AES-256-GCM with a key derived from EASEL_SECRET. Losing EASEL_SECRET makes
// stored secrets unreadable; users would re-enter their tokens.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

function key(): Buffer {
  const secret = process.env.EASEL_SECRET;
  if (!secret || secret.length < 32) throw new Error('EASEL_SECRET must be set to at least 32 characters (try: openssl rand -hex 32)');
  return createHash('sha256').update(secret).digest();
}

/** Throws, with a message fit to show an operator, unless EASEL_SECRET is set and long enough. Called when the server starts. */
export const checkSecret = (): void => void key();

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((b) => b.toString('base64url')).join('.');
}

export function decrypt(stored: string): string {
  const [iv, tag, body] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
