import type { media } from 'shared'
import { parseUploadImageResponse } from 'shared/image-processing'
import type {
  ProcessImageResult,
  UploadImageResponse,
  VariantId,
} from 'shared/image-processing'
import {
  assertOwnedMediaUrl,
  err,
  fromThrowable,
  invalidInputError,
  mapResult,
  ok,
  projectUploadImageResponse,
  toMediaDomainError,
} from '../domain'
import type { MediaDomainError, MediaPublicOrigin, Result } from '../domain'

export type MediaRow = typeof media.$inferSelect
export type MediaInsert = typeof media.$inferInsert

function parseRequiredNumber(
  value: string | number | null,
): Result<number, MediaDomainError> {
  if (value === null || value === '') {
    return err(invalidInputError('Incomplete media metadata'))
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    return err(invalidInputError('Invalid media number'))
  }
  return ok(parsed)
}

interface DecodedRowVariant {
  readonly id: VariantId
  readonly format: 'webp'
  readonly url: string
  readonly filename: string | null
  readonly mimeType: string | null
  readonly width: number
  readonly height: number
  readonly filesize: number
}

function decodeRowVariant(
  base: MediaPublicOrigin,
  id: VariantId,
  url: string | null,
  filename: string | null,
  mimeType: string | null,
  width: string | null,
  height: string | null,
  filesize: string | null,
): Result<DecodedRowVariant, MediaDomainError> {
  const ownedUrl = assertOwnedMediaUrl(base, url)
  if (!ownedUrl.ok) return ownedUrl

  const parsedWidth = parseRequiredNumber(width)
  if (!parsedWidth.ok) return parsedWidth

  const parsedHeight = parseRequiredNumber(height)
  if (!parsedHeight.ok) return parsedHeight

  const parsedFilesize = parseRequiredNumber(filesize)
  if (!parsedFilesize.ok) return parsedFilesize

  return ok({
    id,
    format: 'webp',
    url: ownedUrl.value,
    filename,
    mimeType,
    width: parsedWidth.value,
    height: parsedHeight.value,
    filesize: parsedFilesize.value,
  })
}

export function encodeMediaInsertValues(
  base: MediaPublicOrigin,
  result: ProcessImageResult,
): Result<MediaInsert, MediaDomainError> {
  // Validate the complete response before writing; the actual ID comes from D1.
  return mapResult(projectUploadImageResponse(base, result, 1), (response) => {
    const { thumbnail, square, small, medium, large, xlarge, og } =
      response.variants

    return {
      url: response.url,
      thumbnailURL: response.thumbnailURL,
      filename: response.filename,
      mimeType: response.mimeType,
      filesize: String(response.filesize),
      width: String(response.width),
      height: String(response.height),
      focalX: String(response.focalX),
      focalY: String(response.focalY),
      sizesThumbnailUrl: thumbnail.url,
      sizesThumbnailWidth: String(thumbnail.width),
      sizesThumbnailHeight: String(thumbnail.height),
      sizesThumbnailMimeType: thumbnail.mimeType,
      sizesThumbnailFilesize: String(thumbnail.filesize),
      sizesThumbnailFilename: thumbnail.filename,
      sizesSquareUrl: square.url,
      sizesSquareWidth: String(square.width),
      sizesSquareHeight: String(square.height),
      sizesSquareMimeType: square.mimeType,
      sizesSquareFilesize: String(square.filesize),
      sizesSquareFilename: square.filename,
      sizesSmallUrl: small.url,
      sizesSmallWidth: String(small.width),
      sizesSmallHeight: String(small.height),
      sizesSmallMimeType: small.mimeType,
      sizesSmallFilesize: String(small.filesize),
      sizesSmallFilename: small.filename,
      sizesMediumUrl: medium.url,
      sizesMediumWidth: String(medium.width),
      sizesMediumHeight: String(medium.height),
      sizesMediumMimeType: medium.mimeType,
      sizesMediumFilesize: String(medium.filesize),
      sizesMediumFilename: medium.filename,
      sizesLargeUrl: large.url,
      sizesLargeWidth: String(large.width),
      sizesLargeHeight: String(large.height),
      sizesLargeMimeType: large.mimeType,
      sizesLargeFilesize: String(large.filesize),
      sizesLargeFilename: large.filename,
      sizesXlargeUrl: xlarge.url,
      sizesXlargeWidth: String(xlarge.width),
      sizesXlargeHeight: String(xlarge.height),
      sizesXlargeMimeType: xlarge.mimeType,
      sizesXlargeFilesize: String(xlarge.filesize),
      sizesXlargeFilename: xlarge.filename,
      sizesOgUrl: og.url,
      sizesOgWidth: String(og.width),
      sizesOgHeight: String(og.height),
      sizesOgMimeType: og.mimeType,
      sizesOgFilesize: String(og.filesize),
      sizesOgFilename: og.filename,
    } satisfies MediaInsert
  })
}

/** Recover the committed public response without inferring object keys from filenames. */
export function decodeMediaRowToUploadResponse(
  base: MediaPublicOrigin,
  row: MediaRow,
  uploadId: string,
): Result<UploadImageResponse, MediaDomainError> {
  const url = assertOwnedMediaUrl(base, row.url)
  if (!url.ok) return url

  const thumbnailURL = assertOwnedMediaUrl(base, row.thumbnailURL)
  if (!thumbnailURL.ok) return thumbnailURL

  const filesize = parseRequiredNumber(row.filesize)
  if (!filesize.ok) return filesize

  const width = parseRequiredNumber(row.width)
  if (!width.ok) return width

  const height = parseRequiredNumber(row.height)
  if (!height.ok) return height

  const focalX = parseRequiredNumber(row.focalX)
  if (!focalX.ok) return focalX

  const focalY = parseRequiredNumber(row.focalY)
  if (!focalY.ok) return focalY

  const thumbnail = decodeRowVariant(
    base,
    'thumbnail',
    row.sizesThumbnailUrl,
    row.sizesThumbnailFilename,
    row.sizesThumbnailMimeType,
    row.sizesThumbnailWidth,
    row.sizesThumbnailHeight,
    row.sizesThumbnailFilesize,
  )
  if (!thumbnail.ok) return thumbnail

  const square = decodeRowVariant(
    base,
    'square',
    row.sizesSquareUrl,
    row.sizesSquareFilename,
    row.sizesSquareMimeType,
    row.sizesSquareWidth,
    row.sizesSquareHeight,
    row.sizesSquareFilesize,
  )
  if (!square.ok) return square

  const small = decodeRowVariant(
    base,
    'small',
    row.sizesSmallUrl,
    row.sizesSmallFilename,
    row.sizesSmallMimeType,
    row.sizesSmallWidth,
    row.sizesSmallHeight,
    row.sizesSmallFilesize,
  )
  if (!small.ok) return small

  const medium = decodeRowVariant(
    base,
    'medium',
    row.sizesMediumUrl,
    row.sizesMediumFilename,
    row.sizesMediumMimeType,
    row.sizesMediumWidth,
    row.sizesMediumHeight,
    row.sizesMediumFilesize,
  )
  if (!medium.ok) return medium

  const large = decodeRowVariant(
    base,
    'large',
    row.sizesLargeUrl,
    row.sizesLargeFilename,
    row.sizesLargeMimeType,
    row.sizesLargeWidth,
    row.sizesLargeHeight,
    row.sizesLargeFilesize,
  )
  if (!large.ok) return large

  const xlarge = decodeRowVariant(
    base,
    'xlarge',
    row.sizesXlargeUrl,
    row.sizesXlargeFilename,
    row.sizesXlargeMimeType,
    row.sizesXlargeWidth,
    row.sizesXlargeHeight,
    row.sizesXlargeFilesize,
  )
  if (!xlarge.ok) return xlarge

  const og = decodeRowVariant(
    base,
    'og',
    row.sizesOgUrl,
    row.sizesOgFilename,
    row.sizesOgMimeType,
    row.sizesOgWidth,
    row.sizesOgHeight,
    row.sizesOgFilesize,
  )
  if (!og.ok) return og

  return fromThrowable(
    () =>
      parseUploadImageResponse({
        mediaId: row.id,
        uploadId,
        url: url.value,
        thumbnailURL: thumbnailURL.value,
        filename: row.filename,
        mimeType: row.mimeType,
        filesize: filesize.value,
        width: width.value,
        height: height.value,
        focalX: focalX.value,
        focalY: focalY.value,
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
      toMediaDomainError(cause, 'INVALID_INPUT', 'Invalid media record.'),
  )
}
