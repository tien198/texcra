import type {
  PublicImageMetadata,
  StoredImageMetadata,
} from 'shared/image-processing'
import { internalMediaError, invalidInputError } from './media.errors'
import type { MediaDomainError } from './media.errors'
import type { MediaPublicOrigin } from './media.types'
import { err, mapResult, ok } from './result'
import type { Result } from './result'

function toMediaPublicOrigin(url: URL): MediaPublicOrigin {
  return {
    origin: url.origin,
    normalizedBaseHref: url.href.replace(/\/$/, ''),
    normalizedPathPrefix: `${url.pathname.replace(/\/$/, '')}/`,
  } as MediaPublicOrigin
}

function hasControlOrBackslash(part: string): boolean {
  if (part.includes('\\')) return true
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i)
    if (code <= 31 || code === 127) return true
  }
  return false
}

export function parseMediaPublicOrigin(
  value: string,
): Result<MediaPublicOrigin, MediaDomainError> {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    return err(
      internalMediaError(
        'The public media origin has not been configured.',
        cause,
      ),
    )
  }

  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.pathname !== '/'
  ) {
    return err(internalMediaError('The public media origin is invalid.'))
  }

  return ok(toMediaPublicOrigin(url))
}

export function parseMediaPublicBase(
  value: string,
): Result<MediaPublicOrigin, MediaDomainError> {
  let base: URL
  try {
    base = new URL(value)
  } catch (cause) {
    return err(invalidInputError('Invalid media public base URL', cause))
  }

  if (
    (base.protocol !== 'http:' && base.protocol !== 'https:') ||
    base.username !== '' ||
    base.password !== '' ||
    base.search !== '' ||
    base.hash !== ''
  ) {
    return err(invalidInputError('Invalid media public base URL'))
  }

  return ok(toMediaPublicOrigin(base))
}

export function resolveMediaObjectUrl(
  base: MediaPublicOrigin,
  r2Key: string,
): Result<string, MediaDomainError> {
  const parts = r2Key.split('/')
  if (
    parts.some(
      (part) =>
        part.length === 0 ||
        part === '.' ||
        part === '..' ||
        hasControlOrBackslash(part),
    )
  ) {
    return err(invalidInputError('Invalid media object key'))
  }

  return ok(
    `${base.normalizedBaseHref}/${parts.map(encodeURIComponent).join('/')}`,
  )
}

export function assertOwnedMediaUrl(
  base: MediaPublicOrigin,
  value: string | null,
): Result<string, MediaDomainError> {
  if (!value) {
    return err(invalidInputError('Incomplete media URL'))
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch (cause) {
    return err(invalidInputError('Invalid media URL', cause))
  }

  if (
    parsed.origin !== base.origin ||
    !parsed.pathname.startsWith(base.normalizedPathPrefix)
  ) {
    return err(
      invalidInputError(
        'Media URL does not belong to the configured public base',
      ),
    )
  }

  return ok(value)
}

export function toPublicImageMetadata(
  base: MediaPublicOrigin,
  image: StoredImageMetadata,
): Result<PublicImageMetadata, MediaDomainError> {
  return mapResult(resolveMediaObjectUrl(base, image.r2Key), (url) => ({
    filename: image.filename,
    mimeType: image.mimeType,
    filesize: image.filesize,
    width: image.width,
    height: image.height,
    url,
  }))
}
