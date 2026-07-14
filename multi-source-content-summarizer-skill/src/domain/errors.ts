export interface AppErrorOptions {
  code: string;
  retryable: boolean;
  publicMessage: string;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly publicMessage: string;

  constructor(options: AppErrorOptions) {
    super(options.publicMessage, { cause: options.cause });
    this.name = "AppError";
    this.code = options.code;
    this.retryable = options.retryable;
    this.publicMessage = options.publicMessage;
  }
}
