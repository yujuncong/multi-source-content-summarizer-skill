export interface AppErrorOptions {
  code: string;
  retryable: boolean;
  publicMessage: string;
  cause?: unknown;
  retryAfterMs?: number;
}

export class AppError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly publicMessage: string;
  readonly retryAfterMs?: number;

  constructor(options: AppErrorOptions) {
    super(options.publicMessage, { cause: options.cause });
    this.name = "AppError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.publicMessage = options.publicMessage;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}
