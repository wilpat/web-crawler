export const FetchKind = {
  /** An HTML body. The only kind the parse stage can read. */
  Page: 'page',
  NotHtml: 'not-html',
  Redirect: 'redirect',
  /** The server answered, and the answer was a failure status. */
  HttpError: 'http-error',
  /** No answer at all. The name did not resolve, or the socket broke. */
  TransportError: 'transport-error',
} as const;

export type FetchKind = (typeof FetchKind)[keyof typeof FetchKind];

/**
 * The five shapes are separate types, so the compiler makes the fetch worker
 * handle each one. A worker that reads `body` must first prove the kind is
 * `Page`, so a PDF cannot reach the parser.
 */
export type FetchResult =
  | {
      readonly kind: typeof FetchKind.Page;
      readonly status: number;
      readonly contentType: string;
      readonly body: string;
    }
  | {
      readonly kind: typeof FetchKind.NotHtml;
      readonly status: number;
      readonly contentType: string;
    }
  | {
      readonly kind: typeof FetchKind.Redirect;
      readonly status: number;
      /** The `Location` header, exactly as the server wrote it. */
      readonly location: string;
    }
  | { readonly kind: typeof FetchKind.HttpError; readonly status: number }
  | { readonly kind: typeof FetchKind.TransportError; readonly error: string };

/**
 * Turns one URL into one response, or fails trying.
 *
 * An adapter never throws. A broken socket is a `TransportError` result,
 * because the fetch worker treats it as a case and not as a crash.
 */
export interface Fetcher {
  fetch(url: string): Promise<FetchResult>;
}
