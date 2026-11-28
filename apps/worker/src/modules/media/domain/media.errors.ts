import { ImageProcessingError } from 'shared/image-processing'
import type { UploadErrorCode } from 'shared/image-processing'
import type { Result } from './result'

export interface MediaDomainError {
  readonly code: UploadErrorCode
  readonly message: string
  readonly cause?: unknown
}

export const mediaError = (
  code: UploadErrorCode,
  message: string,
  cause?: unknown,
): MediaDomainError => ({
  code,
  message,
  ...(cause !== undefined ? { cause } : {}),
})

export const invalidInputError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('INVALID_INPUT', message, cause)

export const unsupportedFormatError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('UNSUPPORTED_FORMAT', message, cause)

export const uploadTooLargeError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('UPLOAD_TOO_LARGE', message, cause)

export const unauthorizedError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('UNAUTHORIZED', message, cause)

export const forbiddenError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('FORBIDDEN', message, cause)

export const processorBusyError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('PROCESSOR_BUSY', message, cause)

export const containerStartFailedError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('CONTAINER_START_FAILED', message, cause)

export const processingTimeoutError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('PROCESSING_TIMEOUT', message, cause)

export const storageFailedError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('STORAGE_FAILED', message, cause)

export const persistenceFailedError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('PERSISTENCE_FAILED', message, cause)

export const internalMediaError = (
  message: string,
  cause?: unknown,
): MediaDomainError => mediaError('INTERNAL_ERROR', message, cause)

function isUploadErrorCode(value: unknown): value is UploadErrorCode {
  switch (value) {
    case 'INVALID_INPUT':
    case 'UNSUPPORTED_FORMAT':
    case 'UPLOAD_TOO_LARGE':
    case 'UNAUTHORIZED':
    case 'FORBIDDEN':
    case 'PROCESSOR_BUSY':
    case 'CONTAINER_START_FAILED':
    case 'PROCESSING_TIMEOUT':
    case 'STORAGE_FAILED':
    case 'PERSISTENCE_FAILED':
    case 'INTERNAL_ERROR':
      return true
    default:
      return false
  }
}

function isMediaDomainError(value: unknown): value is MediaDomainError {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return (
    isUploadErrorCode(candidate.code) && typeof candidate.message === 'string'
  )
}

export function toMediaDomainError(
  cause: unknown,
  fallbackCode: UploadErrorCode = 'INTERNAL_ERROR',
  fallbackMessage = 'The image upload could not be completed.',
): MediaDomainError {
  if (cause instanceof ImageProcessingError) {
    return mediaError(cause.code, cause.message, cause)
  }
  if (isMediaDomainError(cause)) {
    return cause
  }
  return mediaError(fallbackCode, fallbackMessage, cause)
}

export function toImageProcessingError(
  error: MediaDomainError,
): ImageProcessingError {
  return new ImageProcessingError(error.code, error.message)
}

/** Boundary helper for Cloudflare Workflow steps / DO RPC methods where throwing triggers platform retries. */
export function unwrapOrThrow<T>(result: Result<T, MediaDomainError>): T {
  if (!result.ok) {
    throw toImageProcessingError(result.error)
  }
  return result.value
}
