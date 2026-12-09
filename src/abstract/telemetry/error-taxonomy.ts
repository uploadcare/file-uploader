/** Where in the uploader an error happened: the first thing to group errors by. */
export type ErrorStage =
  | 'upload'
  | 'validation'
  | 'secure-signature'
  | 'secure-delivery'
  | 'camera'
  | 'editor'
  | 'thumbnail'
  | 'unknown';

/** What an error is, as `describeError` reports it. */
export type ErrorDescription = {
  errorClass: string;
  code: string | undefined;
  status: number | undefined;
  retryable: boolean;
  error: string;
  causeClass?: string;
  causeError?: string;
};

/** The parts of a thrown value that can describe it. Anything can be thrown, so each is checked before use. */
type ErrorLike = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  cause?: unknown;
  response?: { error?: { statusCode?: unknown } };
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * An error's message for telemetry: URLs and uuids replaced (they name files and projects' CDN hosts), at most 200
 * characters. A validator's own message can still name a file; the integrator writes it.
 */
export const redactErrorMessage = (message: string): string =>
  message
    .replace(/\bhttps?:\/\/\S+/g, '<url>')
    .replace(UUID, '<uuid>')
    .slice(0, 200);

/**
 * What an error is, so errors can be grouped and counted rather than read one by one:
 * - `errorClass`: its `name` — `UploadError`, `NetworkError`, `AuthTokenResolverError`, a `DOMException`'s
 *   (`NotAllowedError`, …), `Error`; for a thrown non-object, its type.
 * - `code`: the Upload API's error code (`SignatureExpirationError`, …), when it has one.
 * - `status`: the Upload API's HTTP status, when it answered.
 * - `retryable`: whether trying again can help: the network, throttling, or a server error.
 * - `error`: the message, redacted.
 * - `causeClass` / `causeError`: the same two for what it wraps (`cause`), when it wraps something: a wrapper such as
 *   "Something went wrong" says little on its own.
 */
export const describeError = (error: unknown): ErrorDescription => {
  // A thrown value is anything; `ErrorLike` only names what is read, and every read checks its type.
  const like = (typeof error === 'object' && error !== null ? error : {}) as ErrorLike;
  const errorClass = typeof like.name === 'string' ? like.name : typeof error;
  const code = typeof like.code === 'string' ? like.code : undefined;
  const statusCode = like.response?.error?.statusCode;
  const status = typeof statusCode === 'number' ? statusCode : undefined;
  const described: ErrorDescription = {
    errorClass,
    code,
    status,
    retryable: errorClass === 'NetworkError' || code === 'RequestThrottledError' || (status ?? 0) >= 500,
    error: redactErrorMessage(typeof like.message === 'string' ? like.message : String(error)),
  };
  if (like.cause !== undefined && like.cause !== null) {
    const cause = describeError(like.cause);
    described.causeClass = cause.errorClass;
    described.causeError = cause.error;
  }
  return described;
};
