import { USER_AGENT } from '../user-agent.ts';
import { FetchKind } from './fetcher.ts';
import type { FetchResult, Fetcher } from './fetcher.ts';

export interface HttpFetcherOptions {
  readonly timeoutMs?: number;
  readonly userAgent?: string;
  /** A body bigger than this is not worth parsing. */
  readonly maxBytes?: number;
}

const DEFAULTS = {
  timeoutMs: 10_000,
  userAgent: USER_AGENT,
  maxBytes: 5_000_000,
};

const HTML_TYPES = ['text/html', 'application/xhtml+xml'];

/**
 * Two choices are worth naming.
 *
 * `redirect: 'manual'` stops `fetch` following a `Location` header. The crawler
 * must see the redirect: the target is a new URL the frontier must admit, and
 * a redirect costs a hop.
 *
 * The body is read only when the content type is HTML, so a PDF costs one set
 * of headers and nothing more.
 */
export class HttpFetcher implements Fetcher {
  readonly #timeoutMs: number;
  readonly #userAgent: string;
  readonly #maxBytes: number;

  constructor(options: HttpFetcherOptions = {}) {
    this.#timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
    this.#userAgent = options.userAgent ?? DEFAULTS.userAgent;
    this.#maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  }

  async fetch(url: string): Promise<FetchResult> {
    try {
      const response = await globalThis.fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
        headers: { 'user-agent': this.#userAgent, accept: 'text/html,*/*;q=0.5' },
      });

      return await this.#toFetchResult(response);
    } catch (cause) {
      // The port promises a result, not a throw. A name that does not resolve
      // is a case the fetch worker handles, like a 500.
      return { kind: FetchKind.TransportError, error: transportErrorOf(cause) };
    }
  }

  async #toFetchResult(response: Response): Promise<FetchResult> {
    const status = response.status;

    if (status >= 300 && status < 400) {
      const location = response.headers.get('location');
      // A redirect with no target is a broken server, not a redirect.
      if (location === null) return { kind: FetchKind.HttpError, status };
      return { kind: FetchKind.Redirect, status, location };
    }

    if (!response.ok) return { kind: FetchKind.HttpError, status };

    const contentType = response.headers.get('content-type') ?? '';
    if (!isHtml(contentType) || this.#serverSaysTooBig(response)) {
      return { kind: FetchKind.NotHtml, status, contentType };
    }

    return { kind: FetchKind.Page, status, contentType, body: await response.text() };
  }

  /**
   * A server that sends no `Content-Length` gets past this, so the cap is a
   * guard and not a promise. A streaming cap is the full answer. See CONTEXT.md.
   */
  #serverSaysTooBig(response: Response): boolean {
    const length = Number(response.headers.get('content-length'));
    return Number.isFinite(length) && length > this.#maxBytes;
  }
}

function isHtml(contentType: string): boolean {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return HTML_TYPES.includes(type);
}

function transportErrorOf(cause: unknown): string {
  if (cause instanceof Error) {
    // `fetch` wraps the real reason, and the real reason is the useful one.
    const inner = cause.cause;
    if (inner instanceof Error) return `${cause.message}: ${inner.message}`;
    return cause.message;
  }
  return String(cause);
}
