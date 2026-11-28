export type Result<TValue, TError> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly error: TError }

export const ok = <TValue>(value: TValue): Result<TValue, never> => ({
  ok: true,
  value,
})

export const err = <TError>(error: TError): Result<never, TError> => ({
  ok: false,
  error,
})

export function mapResult<TValue, TNext, TError>(
  result: Result<TValue, TError>,
  fn: (value: TValue) => TNext,
): Result<TNext, TError> {
  return result.ok ? ok(fn(result.value)) : result
}

export function flatMapResult<TValue, TNext, TError>(
  result: Result<TValue, TError>,
  fn: (value: TValue) => Result<TNext, TError>,
): Result<TNext, TError> {
  return result.ok ? fn(result.value) : result
}

export function mapError<TValue, TError, TNextError>(
  result: Result<TValue, TError>,
  fn: (error: TError) => TNextError,
): Result<TValue, TNextError> {
  return result.ok ? result : err(fn(result.error))
}

export function fromThrowable<TValue, TError>(
  fn: () => TValue,
  mapErr: (cause: unknown) => TError,
): Result<TValue, TError> {
  try {
    return ok(fn())
  } catch (cause) {
    return err(mapErr(cause))
  }
}
