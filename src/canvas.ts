// Minimal Canvas REST client: auth, pagination, retries.

export class CanvasError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Canvas {
  base: string;
  token: string;
  requests = 0;

  constructor(base: string, token: string) {
    this.base = base.replace(/\/+$/, '');
    this.token = token;
  }

  private async request(url: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      this.requests++;
      let res: Response;
      try {
        res = await fetch(url, { headers: { Authorization: `Bearer ${this.token}` } });
      } catch (err) {
        if (attempt >= 3) throw err;
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return res;

      const body = await res.text();
      const throttled = res.status === 429 || (res.status === 403 && /rate limit/i.test(body));
      if ((throttled || res.status >= 500) && attempt < 3) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      let message = body.slice(0, 200);
      try {
        const j = JSON.parse(body);
        message = j.message ?? j.errors?.[0]?.message ?? message;
      } catch {}
      throw new CanvasError(res.status, message);
    }
  }

  private url(path: string): string {
    return path.startsWith('http') ? path : `${this.base}/api/v1${path}`;
  }

  /** GET a single object. */
  async get<T = any>(path: string): Promise<T> {
    return (await this.request(this.url(path))).json() as Promise<T>;
  }

  /** GET a list, following Link rel="next" until exhausted. */
  async list<T = any>(path: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | null = this.url(path + (path.includes('?') ? '&' : '?') + 'per_page=100');
    while (next) {
      const res = await this.request(next);
      out.push(...((await res.json()) as T[]));
      next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1] ?? null;
    }
    return out;
  }

  /** Download file bytes from a Canvas file URL (these carry their own verifier). */
  async download(url: string): Promise<Buffer> {
    let res = await fetch(url);
    if (!res.ok) res = await this.request(url);
    return Buffer.from(await res.arrayBuffer());
  }
}
