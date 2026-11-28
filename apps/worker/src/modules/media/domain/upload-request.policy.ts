import {
  decodeImageMetadata,
  IMAGE_PROCESSING_LIMITS,
  parseUploadMetadata,
} from 'shared/image-processing'
import type { UploadMetadata } from 'shared/image-processing'
import {
  forbiddenError,
  invalidInputError,
  toMediaDomainError,
  unsupportedFormatError,
  uploadTooLargeError,
} from './media.errors'
import type { MediaDomainError } from './media.errors'
import type {
  IncomingUploadMetadata,
  UploadTransportHeaderInput,
} from './media.types'
import { err, fromThrowable, ok } from './result'
import type { Result } from './result'

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key'
export const LEASE_TICKET_HEADER = 'x-lease-ticket'

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 31 || code === 127) return true
  }
  return false
}

export function validateIdentifier(
  value: unknown,
  label: string,
): Result<string, MediaDomainError> {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > 256 ||
    value.trim() !== value ||
    hasControlChars(value)
  ) {
    return err(
      invalidInputError(
        `${label} must be a non-empty string without control characters.`,
      ),
    )
  }
  return ok(value)
}

export function parseIncomingUploadMetadata(
  rawHeader: string,
): Result<IncomingUploadMetadata, MediaDomainError> {
  const decoded = fromThrowable(
    () => decodeImageMetadata(rawHeader),
    (cause) =>
      toMediaDomainError(
        cause,
        'INVALID_INPUT',
        'The x-image-metadata header must contain valid encoded JSON.',
      ),
  )
  if (!decoded.ok) {
    return decoded
  }

  if (
    typeof decoded.value !== 'object' ||
    decoded.value === null ||
    Array.isArray(decoded.value)
  ) {
    return err(invalidInputError('Upload metadata must be a JSON object.'))
  }

  const record = { ...(decoded.value as Record<string, unknown>) }
  const rawDraftId = record.draft_id
  delete record.draft_id

  const metadata = fromThrowable(
    () => parseUploadMetadata(record),
    (cause) =>
      toMediaDomainError(cause, 'INVALID_INPUT', 'Upload metadata is invalid.'),
  )
  if (!metadata.ok) {
    return metadata
  }

  if (rawDraftId !== undefined) {
    const validatedDraftId = validateIdentifier(rawDraftId, 'draft_id')
    if (!validatedDraftId.ok) {
      return validatedDraftId
    }
    return ok({ metadata: metadata.value, draft_id: validatedDraftId.value })
  }

  return ok({ metadata: metadata.value, draft_id: undefined })
}

export function validateUploadRequestOrigin(
  requestUrl: string,
  originHeader: string | null,
  secFetchSiteHeader: string | null,
): Result<void, MediaDomainError> {
  if (secFetchSiteHeader === 'cross-site') {
    return err(forbiddenError('Cross-origin image uploads are not allowed.'))
  }

  if (originHeader) {
    let requestOrigin: string
    try {
      requestOrigin = new URL(requestUrl).origin
    } catch (cause) {
      return err(invalidInputError('Invalid upload request URL.', cause))
    }

    if (originHeader !== requestOrigin) {
      return err(forbiddenError('Cross-origin image uploads are not allowed.'))
    }
  }

  return ok(undefined)
}

export function validateUploadTransportHeaders(
  input: UploadTransportHeaderInput,
  metadata: UploadMetadata,
  generateId: () => string = () => crypto.randomUUID(),
): Result<{ readonly idempotencyKey: string }, MediaDomainError> {
  let idempotencyKey: string
  if (input.idempotencyKey !== null && input.idempotencyKey !== undefined) {
    const validatedKey = validateIdentifier(
      input.idempotencyKey,
      IDEMPOTENCY_KEY_HEADER,
    )
    if (!validatedKey.ok) {
      return validatedKey
    }
    idempotencyKey = validatedKey.value
  } else {
    idempotencyKey = metadata.uploadId ?? generateId()
  }

  const contentType = input.contentType
    ? input.contentType.split(';', 1)[0].trim()
    : undefined
  if (
    contentType !== metadata.mimeType &&
    contentType !== 'application/octet-stream'
  ) {
    return err(
      unsupportedFormatError(
        'The upload content type does not match its metadata.',
      ),
    )
  }

  if (metadata.filesize > IMAGE_PROCESSING_LIMITS.maxInputBytes) {
    return err(uploadTooLargeError('The maximum image upload size is 20 MiB.'))
  }

  if (
    input.contentLength !== null &&
    input.contentLength !== undefined &&
    (!/^\d+$/.test(input.contentLength) ||
      Number(input.contentLength) !== metadata.filesize)
  ) {
    return err(
      invalidInputError(
        'The upload content length does not match its metadata.',
      ),
    )
  }

  return ok({ idempotencyKey })
}
