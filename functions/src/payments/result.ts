export type ErrorCode =
  | "UNAUTHENTICATED"
  | "PERMISSION_DENIED"
  | "INVALID_ARGUMENT"
  | "NOT_FOUND"
  | "FAILED_PRECONDITION"
  | "ALREADY_EXISTS";

export interface PaymentError {
  code: ErrorCode;
  reason: string;
  message: string;
}

export type Failure = { ok: false; error: PaymentError };
export type Result<T> = ({ ok: true } & T) | Failure;

export const fail = (code: ErrorCode, reason: string, message: string): Failure => ({
  ok: false,
  error: { code, reason, message },
});
