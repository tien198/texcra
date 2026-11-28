import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { media } from 'shared'
import type {
  ProcessImageResult,
  UploadImageResponse,
} from 'shared/image-processing'
import {
  err,
  ok,
  persistenceFailedError,
  projectUploadImageResponse,
} from '../domain'
import type {
  MediaDomainError,
  MediaPersistence,
  MediaPublicOrigin,
  Result,
} from '../domain'
import {
  decodeMediaRowToUploadResponse,
  encodeMediaInsertValues,
} from './media-row.codec'
import type { MediaInsert, MediaRow } from './media-row.codec'

async function insertMediaRow(
  db: DrizzleD1Database,
  values: MediaInsert,
): Promise<Result<{ readonly id: number } | undefined, MediaDomainError>> {
  try {
    // Never replace a committed row: a retry recovers by the unique original filename.
    const row = (await db
      .insert(media)
      .values(values)
      .onConflictDoNothing({ target: media.filename })
      .returning({ id: media.id })
      .get()) as { readonly id: number } | undefined
    return ok(row)
  } catch (cause) {
    return err(persistenceFailedError('Failed to persist media record.', cause))
  }
}

export async function findMediaByOriginalFilename(
  db: DrizzleD1Database,
  base: MediaPublicOrigin,
  filename: string,
  uploadId: string,
): Promise<Result<UploadImageResponse | null, MediaDomainError>> {
  let row: MediaRow | undefined
  try {
    row = await db
      .select()
      .from(media)
      .where(eq(media.filename, filename))
      .get()
  } catch (cause) {
    return err(
      persistenceFailedError(
        'Failed to query media record by filename.',
        cause,
      ),
    )
  }

  if (!row) {
    return ok(null)
  }

  return decodeMediaRowToUploadResponse(base, row, uploadId)
}

export async function persistMediaRecord(
  db: DrizzleD1Database,
  base: MediaPublicOrigin,
  result: ProcessImageResult,
): Promise<Result<UploadImageResponse, MediaDomainError>> {
  const encoded = encodeMediaInsertValues(base, result)
  if (!encoded.ok) {
    return encoded
  }

  const inserted = await insertMediaRow(db, encoded.value)
  if (!inserted.ok) {
    return inserted
  }

  if (inserted.value !== undefined) {
    return projectUploadImageResponse(base, result, inserted.value.id)
  }

  const existing = await findMediaByOriginalFilename(
    db,
    base,
    result.original.filename,
    result.uploadId,
  )
  if (!existing.ok) {
    return existing
  }
  if (existing.value === null) {
    return err(persistenceFailedError('Media commit could not be recovered'))
  }

  return ok(existing.value)
}

export function createD1MediaPersistence(
  binding: D1Database,
  base: MediaPublicOrigin,
): MediaPersistence {
  const db = drizzle(binding)
  return {
    persist: (result) => persistMediaRecord(db, base, result),
    findByOriginalFilename: (filename, uploadId) =>
      findMediaByOriginalFilename(db, base, filename, uploadId),
  }
}
