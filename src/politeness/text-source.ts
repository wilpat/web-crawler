import { USER_AGENT } from '../user-agent.ts';

export type TextSource = (url: string) => Promise<string | null>;

export interface HttpTextSourceOptions {
  readonly timeoutMs?: number;
  readonly userAgent?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * It follows redirects, and `HttpFetcher` does not. A crawl must see a
 * redirect, because the target is a new URL to admit. A `robots.txt` redirect
 * has nothing to admit, so following it is how you read the file.
 */
export function httpTextSource(options: HttpTextSourceOptions = {}): TextSource {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = options.userAgent ?? USER_AGENT;

  return async (url) => {
    try {
      const response = await globalThis.fetch(url, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': userAgent, accept: 'text/plain,*/*;q=0.5' },
      });

      return response.ok ? await response.text() : null;
    } catch {
      // The port promises text or null, never a throw, and the caller gives
      // one answer to every failure.
      return null;
    }
  };
}
