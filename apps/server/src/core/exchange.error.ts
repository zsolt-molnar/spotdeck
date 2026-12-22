export class ExchangeError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryable: boolean;
  /** The order may exist on the exchange, so it must be looked up and never blindly resent. */
  readonly outcomeUnknown: boolean;

  constructor(
    message: string,
    options?: { code?: string; status?: number; retryable?: boolean; outcomeUnknown?: boolean },
  ) {
    super(message);
    this.name = 'ExchangeError';
    this.code = options?.code ?? 'EXCHANGE_ERROR';
    this.status = options?.status;
    this.retryable = options?.retryable ?? false;
    this.outcomeUnknown = options?.outcomeUnknown ?? false;
  }
}
