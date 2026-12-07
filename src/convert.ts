// Stage 2: turn stored file bytes into plain text, once per distinct file.
// Page and slide boundaries are kept as "[page N]" / "[slide N]" markers so a
// later quote can be traced back to where it came from.

import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { strFromU8, unzipSync } from 'fflate';
import { extractText } from 'unpdf';
import { blobPath } from './sync.ts';

type Converted = { text: string | null; method: string; pages?: number };

const xmlText = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

/** Text of every <tag>…</tag> run, one line per enclosing paragraph element. */
function paragraphs(xml: string, para: string, run: string): string {
  const lines: string[] = [];
  for (const p of xml.split(`</${para}>`)) {
    const text = [...p.matchAll(new RegExp(`<${run}(?: [^>]*)?>([^<]*)</${run}>`, 'g'))].map((m) => m[1]).join('');
    if (text.trim()) lines.push(xmlText(text));
  }
  return lines.join('\n');
}

function numbered(files: Record<string, Uint8Array>, pattern: RegExp) {
  return Object.entries(files)
    .map(([name, data]) => ({ n: Number(pattern.exec(name)?.[1]), data }))
    .filter((f) => !Number.isNaN(f.n))
    .sort((a, b) => a.n - b.n);
}

export async function convert(bytes: Buffer, contentType: string, name: string): Promise<Converted> {
  const head = bytes.subarray(0, 4).toString('latin1');
  const ext = name.toLowerCase().split('.').pop() ?? '';

  if (head === '%PDF' || contentType === 'application/pdf') {
    const { totalPages, text } = await extractText(new Uint8Array(bytes), { mergePages: false });
    const body = text.map((t, i) => `[page ${i + 1}]\n${t.trim()}`).join('\n\n');
    // A scan has pages but no text layer.
    return { text: text.some((t) => t.trim()) ? body : '', method: 'pdf', pages: totalPages };
  }

  if (head === 'PK\u0003\u0004') {
    if (contentType.includes('presentation') || ext === 'pptx') {
      const slides = numbered(unzipSync(bytes, { filter: (f) => /^ppt\/slides\/slide\d+\.xml$/.test(f.name) }), /slide(\d+)\.xml$/);
      const body = slides.map((s) => `[slide ${s.n}]\n${paragraphs(strFromU8(s.data), 'a:p', 'a:t')}`).join('\n\n');
      return { text: body, method: 'pptx', pages: slides.length };
    }
    if (contentType.includes('wordprocessing') || ext === 'docx') {
      const doc = unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' })['word/document.xml'];
      return { text: doc ? paragraphs(strFromU8(doc), 'w:p', 'w:t') : '', method: 'docx' };
    }
    if (contentType.includes('spreadsheet') || ext === 'xlsx') {
      const strings = unzipSync(bytes, { filter: (f) => f.name === 'xl/sharedStrings.xml' })['xl/sharedStrings.xml'];
      return { text: strings ? paragraphs(strFromU8(strings), 'si', 't') : '', method: 'xlsx' };
    }
    return { text: null, method: 'unsupported' }; // plain zip archive
  }

  if (contentType.startsWith('text/') || ['txt', 'md', 'c', 'h', 'm', 'py', 'java', 'csv'].includes(ext)) {
    return { text: bytes.toString('utf8'), method: 'plain' };
  }
  return { text: null, method: 'unsupported' };
}

/** Convert every stored file that has not been converted yet. */
export async function convertAll(db: DatabaseSync, log = console.log) {
  const todo = db
    .prepare(
      `SELECT DISTINCT r.blob_sha AS sha, json_extract(r.content, '$.content_type') AS type, json_extract(r.content, '$.name') AS name
       FROM revisions r WHERE r.blob_sha IS NOT NULL AND r.blob_sha NOT IN (SELECT blob_sha FROM texts)`,
    )
    .all() as { sha: string; type: string; name: string }[];
  const insert = db.prepare('INSERT OR REPLACE INTO texts (blob_sha, text, method, pages, error, converted_at) VALUES (?, ?, ?, ?, ?, ?)');

  const tally: Record<string, number> = {};
  for (const f of todo) {
    let out: Converted;
    let error: string | null = null;
    try {
      out = await convert(readFileSync(blobPath(f.sha)), f.type ?? '', f.name ?? '');
    } catch (err) {
      out = { text: null, method: 'failed' };
      error = (err as Error).message;
      log(`  failed: ${f.name}: ${error}`);
    }
    const label = out.text === '' ? `${out.method} (no text)` : out.method;
    tally[label] = (tally[label] ?? 0) + 1;
    insert.run(f.sha, out.text, out.method, out.pages ?? null, error, new Date().toISOString());
  }
  return { converted: todo.length, tally };
}
