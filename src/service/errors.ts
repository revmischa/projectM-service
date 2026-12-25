const STATUS = {
  invalid_request: 400,
  unauthorized: 401,
  sign_in_failed: 401,
  insufficient_credits: 402,
  wrong_origin: 403,
  confirm_first: 403,
  website_only: 403,
  not_found: 404,
  conflict: 409,
  other_account: 409,
  idempotency_key_reused: 409,
  upload_missing: 409,
  upload_too_large: 413,
  rate_limited: 429,
  busy: 503,
  payments_unavailable: 503,
} as const;

export type ServiceErrorCode = keyof typeof STATUS;

/** Something the caller can act on. The message says how. */
export class ServiceError extends Error {
  override name = 'ServiceError';
  readonly code: ServiceErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ServiceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }

  get status() {
    return STATUS[this.code];
  }
}
