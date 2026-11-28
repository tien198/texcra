import { internalMediaError, invalidInputError } from './media.errors'
import type { MediaDomainError } from './media.errors'
import type { SemanticHash, SemanticUploadPayload } from './media.types'
import { err, ok } from './result'
import type { Result } from './result'

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

export function canonicalizeRfc8785(
  value: unknown,
): Result<string, MediaDomainError> {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return ok(JSON.stringify(value))
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return err(
        invalidInputError(
          'RFC 8785 canonicalization does not allow NaN or Infinity.',
        ),
      )
    }
    if (Object.is(value, -0)) {
      return ok('0')
    }
    return ok(JSON.stringify(value))
  }

  if (Array.isArray(value)) {
    const elements: string[] = []
    for (const item of value) {
      const canonicalItem = canonicalizeRfc8785(
        item === undefined ? null : item,
      )
      if (!canonicalItem.ok) {
        return canonicalItem
      }
      elements.push(canonicalItem.value)
    }
    return ok(`[${elements.join(',')}]`)
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(compareUtf16CodeUnits)

    const members: string[] = []
    for (const key of keys) {
      const canonicalMember = canonicalizeRfc8785(record[key])
      if (!canonicalMember.ok) {
        return canonicalMember
      }
      members.push(`${JSON.stringify(key)}:${canonicalMember.value}`)
    }
    return ok(`{${members.join(',')}}`)
  }

  return err(
    invalidInputError(
      `Unsupported type for RFC 8785 canonicalization: ${typeof value}`,
    ),
  )
}

export async function computeUploadSemanticHash(
  payload: SemanticUploadPayload,
): Promise<Result<SemanticHash, MediaDomainError>> {
  const normalizedPayload: Record<string, unknown> = {
    ...(payload.draft_id !== undefined ? { draft_id: payload.draft_id } : {}),
    filename: payload.filename,
    mimeType: payload.mimeType,
    filesize: payload.filesize,
    ...(payload.contentHash !== undefined
      ? { contentHash: payload.contentHash }
      : {}),
    ...(payload.crop !== undefined ? { crop: payload.crop } : {}),
    ...(payload.focalPoint !== undefined
      ? { focalPoint: payload.focalPoint }
      : {}),
  }

  const canonical = canonicalizeRfc8785(normalizedPayload)
  if (!canonical.ok) {
    return canonical
  }

  try {
    const encoded = new TextEncoder().encode(canonical.value)
    const digestBuffer = await crypto.subtle.digest('SHA-256', encoded)
    const hashBytes = new Uint8Array(digestBuffer)

    let hex = ''
    for (const byte of hashBytes) {
      hex += byte.toString(16).padStart(2, '0')
    }
    return ok(hex as SemanticHash)
  } catch (cause) {
    return err(
      internalMediaError('Failed to compute upload semantic hash.', cause),
    )
  }
}
