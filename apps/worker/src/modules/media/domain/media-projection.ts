import { parseUploadImageResponse } from 'shared/image-processing'
import type {
  ProcessedVariant,
  ProcessImageResult,
  UploadImageResponse,
  VariantId,
} from 'shared/image-processing'
import { invalidInputError, toMediaDomainError } from './media.errors'
import type { MediaDomainError } from './media.errors'
import type { MediaPublicOrigin } from './media.types'
import {
  resolveMediaObjectUrl,
  toPublicImageMetadata,
} from './media-url.policy'
import { err, fromThrowable, mapResult } from './result'
import type { Result } from './result'

function projectResultVariant<TVariant extends VariantId>(
  base: MediaPublicOrigin,
  result: ProcessImageResult,
  id: TVariant,
): Result<
  Omit<ProcessedVariant<TVariant>, 'r2Key'> & { url: string },
  MediaDomainError
> {
  const source = result.variants[id]
  return mapResult(toPublicImageMetadata(base, source), (publicImage) => ({
    ...publicImage,
    mimeType: source.mimeType,
    id: source.id,
    format: source.format,
  }))
}

export function projectUploadImageResponse(
  base: MediaPublicOrigin,
  result: ProcessImageResult,
  mediaId: number,
): Result<UploadImageResponse, MediaDomainError> {
  if (Object.keys(result.variants).length !== 7) {
    return err(invalidInputError('Expected seven image variants'))
  }

  const original = toPublicImageMetadata(base, result.original)
  if (!original.ok) {
    return original
  }

  const thumbnailURL = resolveMediaObjectUrl(
    base,
    result.variants.thumbnail.r2Key,
  )
  if (!thumbnailURL.ok) {
    return thumbnailURL
  }

  const thumbnail = projectResultVariant(base, result, 'thumbnail')
  if (!thumbnail.ok) return thumbnail

  const square = projectResultVariant(base, result, 'square')
  if (!square.ok) return square

  const small = projectResultVariant(base, result, 'small')
  if (!small.ok) return small

  const medium = projectResultVariant(base, result, 'medium')
  if (!medium.ok) return medium

  const large = projectResultVariant(base, result, 'large')
  if (!large.ok) return large

  const xlarge = projectResultVariant(base, result, 'xlarge')
  if (!xlarge.ok) return xlarge

  const og = projectResultVariant(base, result, 'og')
  if (!og.ok) return og

  return fromThrowable(
    () =>
      parseUploadImageResponse({
        ...original.value,
        mediaId,
        uploadId: result.uploadId,
        thumbnailURL: thumbnailURL.value,
        focalX: result.focalX,
        focalY: result.focalY,
        variants: {
          thumbnail: thumbnail.value,
          square: square.value,
          small: small.value,
          medium: medium.value,
          large: large.value,
          xlarge: xlarge.value,
          og: og.value,
        },
      }),
    (cause) =>
      toMediaDomainError(
        cause,
        'INVALID_INPUT',
        'Invalid upload image response.',
      ),
  )
}
