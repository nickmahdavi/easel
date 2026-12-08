// Accounts and sessions.
//
// Sign-in is Google's OpenID Connect, limited to one Google Workspace domain
// (case.edu). This stands in for CWRU SSO, which needs registration with
// university IT: CWRU accounts are Google accounts, so the same people can
// sign in and nobody else can. Swapping in real SSO means replacing the two
// Google functions below; sessions and everything else stay as they are.

import { rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Sql } from './db.ts';
import { randomToken, sha256 } from './secrets.ts';
import { blobPath } from './sync.ts';

export type User = { id: number; email: string; name: string | null; is_admin: boolean };

const COOKIE = 'easel_session';
const STATE_COOKIE = 'easel_oauth_state';
/** SRS Auth.Account.Logout: sessions end after 3 days without activity. */
const IDLE_DAYS = 3;

export const config = () => ({
  domain: process.env.EASEL_ALLOWED_DOMAIN ?? 'case.edu',
  googleId: process.env.GOOGLE_CLIENT_ID,
  googleSecret: process.env.GOOGLE_CLIENT_SECRET,
  /** Development and tests only: sign in as any address in the domain without Google. Never set in production. */
  devLogin: process.env.EASEL_DEV_LOGIN === '1',
  admins: (process.env.EASEL_ADMIN_EMAILS ?? '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  appUrl: process.env.EASEL_URL ?? `http://localhost:${process.env.PORT ?? 4317}`,
});

// ---- Cookies

export function readCookie(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

function cookie(name: string, value: string, maxAgeSeconds: number) {
  const secure = config().appUrl.startsWith('https://') ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

// ---- Sessions

export async function startSession(sql: Sql, res: ServerResponse, userId: number, req: IncomingMessage) {
  const token = randomToken();
  await sql`INSERT INTO sessions (token_hash, user_id, user_agent) VALUES (${sha256(token)}, ${userId}, ${(req.headers['user-agent'] ?? '').slice(0, 200)})`;
  await sql`UPDATE users SET last_login_at = now() WHERE id = ${userId}`;
  res.appendHeader('Set-Cookie', cookie(COOKIE, token, 30 * 86_400));
}

/**
 * The signed-in user for this request, or null. Also enforces the idle limit, which is about
 * the account, not one browser: when no session of the account has been used for 3 days,
 * all of them end. A session left idle on one device does not sign out a device still in use.
 */
export async function currentUser(sql: Sql, req: IncomingMessage): Promise<User | null> {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const hash = sha256(token);
  const [row] = await sql<(User & { idle: boolean; stale: boolean })[]>`
    SELECT u.id, u.email, u.name, u.is_admin,
           (SELECT max(o.last_seen_at) FROM sessions o WHERE o.user_id = u.id) < now() - make_interval(days => ${IDLE_DAYS}) AS idle,
           s.last_seen_at < now() - interval '1 minute' AS stale
    FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ${hash}`;
  if (!row) return null;
  if (row.idle) {
    // The account has been inactive: every session ends, as the SRS specifies.
    await sql`DELETE FROM sessions WHERE user_id = ${row.id}`;
    return null;
  }
  if (row.stale) await sql`UPDATE sessions SET last_seen_at = now() WHERE token_hash = ${hash}`;
  return { id: row.id, email: row.email, name: row.name, is_admin: row.is_admin };
}

export async function endSession(sql: Sql, req: IncomingMessage, res: ServerResponse, all: boolean, userId: number) {
  if (all) await sql`DELETE FROM sessions WHERE user_id = ${userId}`;
  else await sql`DELETE FROM sessions WHERE token_hash = ${sha256(readCookie(req, COOKIE) ?? '')}`;
  res.appendHeader('Set-Cookie', cookie(COOKIE, '', 0));
}

// ---- Accounts

async function upsertUser(sql: Sql, email: string, name: string | null, googleSub: string | null): Promise<number> {
  email = email.toLowerCase();
  const isAdmin = config().admins.includes(email);
  // One account per login (SRS Auth.Account.Create): matched by Google's id, else by address.
  const [existing] = await sql<{ id: number }[]>`SELECT id FROM users WHERE (${googleSub}::text IS NOT NULL AND google_sub = ${googleSub}) OR email = ${email} LIMIT 1`;
  if (existing) {
    await sql`UPDATE users SET email = ${email}, name = coalesce(${name}, name), google_sub = coalesce(${googleSub}, google_sub), is_admin = is_admin OR ${isAdmin} WHERE id = ${existing.id}`;
    return existing.id;
  }
  const [created] = await sql<{ id: number }[]>`INSERT INTO users (email, name, google_sub, is_admin) VALUES (${email}, ${name}, ${googleSub}, ${isAdmin}) RETURNING id`;
  return created.id;
}

/**
 * Deletes the account and everything stored for it (SRS Auth.Account.Delete).
 * Rows go through cascades. Three things are shared between users by content hash, so they
 * are removed only when this user was the last one holding them: downloaded files, their
 * converted text, and cached model answers.
 */
export async function deleteAccount(sql: Sql, userId: number) {
  const orphanedFiles = await sql.begin(async (tx) => {
    const files = await tx<{ sha: string }[]>`
      SELECT DISTINCT r.blob_sha AS sha FROM revisions r JOIN sources s ON s.id = r.source_id WHERE s.user_id = ${userId} AND r.blob_sha IS NOT NULL`;
    const answers = await tx<{ hash: string }[]>`
      SELECT DISTINCT unnest(x.prompt_hashes) AS hash FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id
      WHERE s.user_id = ${userId}`;
    await tx`DELETE FROM users WHERE id = ${userId}`;

    const shas = files.map((f) => f.sha);
    const hashes = answers.map((a) => a.hash);
    const orphaned = shas.length
      ? await tx<{ sha: string }[]>`SELECT sha FROM unnest(${shas}::text[]) AS t(sha) WHERE NOT EXISTS (SELECT 1 FROM revisions r WHERE r.blob_sha = t.sha)`
      : [];
    if (orphaned.length) await tx`DELETE FROM texts WHERE blob_sha = ANY(${orphaned.map((o) => o.sha)})`;
    if (hashes.length) {
      await tx`DELETE FROM extraction_cache c WHERE c.prompt_hash = ANY(${hashes}) AND NOT EXISTS (SELECT 1 FROM extraction_runs x WHERE c.prompt_hash = ANY(x.prompt_hashes))`;
    }
    return orphaned.map((o) => o.sha);
  });
  // Files are removed only after the database has committed to the deletion.
  for (const sha of orphanedFiles) rmSync(blobPath(sha), { force: true });
  return { files: orphanedFiles.length };
}

export class AuthError extends Error {}

// ---- Google sign-in

const redirectUri = () => `${config().appUrl}/auth/google/callback`;

/** Step 1: send the browser to Google. */
export function googleRedirect(res: ServerResponse) {
  const { googleId, domain } = config();
  if (!googleId) throw new AuthError('Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
  const state = randomToken(16);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: googleId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    hd: domain, // a hint only; the real check is on the returned token
    prompt: 'select_account',
  }).toString();
  res.appendHeader('Set-Cookie', cookie(STATE_COOKIE, state, 600));
  res.writeHead(302, { location: url.toString() });
  res.end();
}

/** Step 2: Google sends the browser back with a code. Returns the Easel user id. */
export async function googleCallback(sql: Sql, req: IncomingMessage, res: ServerResponse, query: URLSearchParams): Promise<number> {
  const { googleId, googleSecret, domain } = config();
  if (!googleId || !googleSecret) throw new AuthError('Google sign-in is not configured.');
  const state = query.get('state');
  if (!state || state !== readCookie(req, STATE_COOKIE)) throw new AuthError('Sign-in expired. Try again.');
  res.appendHeader('Set-Cookie', cookie(STATE_COOKIE, '', 0));
  const code = query.get('code');
  if (!code) throw new AuthError(query.get('error') === 'access_denied' ? 'Sign-in was cancelled.' : 'Google did not return a sign-in code.');

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: googleId, client_secret: googleSecret, redirect_uri: redirectUri(), grant_type: 'authorization_code' }),
  });
  if (!response.ok) throw new AuthError('Google rejected the sign-in. Try again.');
  const { id_token } = (await response.json()) as { id_token?: string };
  if (!id_token) throw new AuthError('Google did not return an identity.');

  // The token came straight from Google over TLS in exchange for our client
  // secret, so its claims can be read without checking the signature again.
  const claims = JSON.parse(Buffer.from(id_token.split('.')[1], 'base64url').toString('utf8'));
  if (claims.aud !== googleId || !['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss)) throw new AuthError('Google returned an identity for a different app.');
  if (claims.exp * 1000 < Date.now()) throw new AuthError('Sign-in expired. Try again.');
  // `hd` is the Workspace domain Google vouches for (SRS SE-4: CWRU only).
  if (!claims.email_verified || claims.hd !== domain) throw new AuthError(`Easel is only for ${domain} accounts. Sign in with your ${domain} address.`);
  return upsertUser(sql, claims.email, claims.name ?? null, claims.sub);
}

/** Development sign-in: any address in the allowed domain, no password. Refused unless EASEL_DEV_LOGIN=1. */
export async function devLogin(sql: Sql, email: unknown): Promise<number> {
  const { devLogin: on, domain } = config();
  if (!on) throw new AuthError('Development sign-in is switched off.');
  if (typeof email !== 'string' || !new RegExp(`^[a-z0-9._-]+@${domain.replaceAll('.', '\\.')}$`, 'i').test(email)) throw new AuthError(`Enter a ${domain} address.`);
  return upsertUser(sql, email, null, null);
}
