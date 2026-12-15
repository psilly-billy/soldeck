/** The errors an Operation request can end with: the API answers them as 400, 404 and 400/409. */
export class InvalidOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOperationError';
  }
}

export class OperationNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationNotFound';
  }
}

export class OperationConfirmationError extends Error {
  readonly reason: 'mismatch' | 'invalid_state';

  constructor(message: string, reason: 'mismatch' | 'invalid_state' = 'mismatch') {
    super(message);
    this.name = 'OperationConfirmationError';
    this.reason = reason;
  }
}
