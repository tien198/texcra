import type {
  UploadErrorCode,
  UploadErrorResponse,
} from 'shared/image-processing'
import { toMediaDomainError } from '../domain'
import type { MediaDomainError } from '../domain'

const ERROR_STATUS_MAP: Readonly<Record<UploadErrorCode, number>> = {
  INVALID_INPUT: 400,
  UNSUPPORTED_FORMAT: 415,
  UPLOAD_TOO_LARGE: 413,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  PROCESSOR_BUSY: 503,
  CONTAINER_START_FAILED: 503,
  PROCESSING_TIMEOUT: 504,
  STORAGE_FAILED: 502,
  PERSISTENCE_FAILED: 503,
  INTERNAL_ERROR: 500,
}

export function toImageJsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  })
}

export function toImageErrorResponse(
  error: MediaDomainError | unknown,
  uploadId?: string,
): Response {
  const domainError = toMediaDomainError(error)
  const status = ERROR_STATUS_MAP[domainError.code]
  const payload: UploadErrorResponse = {
    ...(uploadId ? { uploadId } : {}),
    error: {
      code: domainError.code,
      message: domainError.message,
      retryable: status >= 500,
    },
  }
  return Response.json(payload, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(status === 503 ? { 'Retry-After': '5' } : {}),
    },
  })
}
