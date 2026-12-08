// The file store: bytes downloaded from Canvas, kept on disk under their SHA-256.
// Content-addressed, so the same file is stored once however many users have it.
// Who may read a file is decided by the caller from the database, never here.

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sha256 } from './secrets.ts';

/** Where local data is kept. EASEL_DATA_DIR moves it, so tests never touch real data. */
export const DATA_DIR = process.env.EASEL_DATA_DIR ? resolve(process.env.EASEL_DATA_DIR) : resolve(import.meta.dirname, '..', 'data');
export const BLOB_DIR = join(DATA_DIR, 'blobs');

export const blobPath = (sha: string) => join(BLOB_DIR, sha.slice(0, 2), sha);
export const hasBlob = (sha: string) => existsSync(blobPath(sha));

/** Stores the bytes if they are not already there; returns their hash. */
export function saveBlob(bytes: Buffer): string {
  const sha = sha256(bytes);
  const path = blobPath(sha);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  return sha;
}

export const removeBlob = (sha: string) => rmSync(blobPath(sha), { force: true });
