import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { media } from 'shared'
import {
  createObjectKeyPlan,
  DEFAULT_VARIANTS,
  VARIANT_IDS,
} from 'shared/image-processing'
import type {
  ProcessImageResult,
  ProcessedVariants,
  VariantId,
} from 'shared/image-processing'
import {
  assertOwnedMediaUrl,
  createD1MediaPersistence,
  decodeMediaRowToUploadResponse,
  encodeMediaInsertValues,
  parseMediaPublicBase,
  parseMediaPublicOrigin,
  projectUploadImageResponse,
  resolveMediaObjectUrl,
  unwrapOrThrow,
} from '../src/modules/media'

const uploadId = 'a8a73f4f-8d65-4b3a-a456-426614174000'
const publicBase = 'https://media.example.com'
const publicOrigin = unwrapOrThrow(parseMediaPublicBase(publicBase))

function fixture(): ProcessImageResult {
  const keys = createObjectKeyPlan(uploadId, 'image/jpeg')
  function variant<TVariant extends VariantId>(id: TVariant) {
    return {
      id,
      format: 'webp' as const,
      mimeType: 'image/webp' as const,
      filename: keys.variants[id].split('/').at(-1)!,
      r2Key: keys.variants[id],
      width: DEFAULT_VARIANTS[id].width,
      height: DEFAULT_VARIANTS[id].height,
      filesize: 100 + VARIANT_IDS.indexOf(id),
    }
  }
  const variants: ProcessedVariants = {
    thumbnail: variant('thumbnail'),
    square: variant('square'),
    small: variant('small'),
    medium: variant('medium'),
    large: variant('large'),
    xlarge: variant('xlarge'),
    og: variant('og'),
  }
  return {
    uploadId,
    focalX: 12.5,
    focalY: 0,
    original: {
      filename: keys.original.split('/').at(-1)!,
      r2Key: keys.original,
      mimeType: 'image/jpeg',
      width: 2400,
      height: 1600,
      filesize: 123456,
    },
    variants,
  }
}

function row(): typeof media.$inferSelect {
  return {
    ...unwrapOrThrow(encodeMediaInsertValues(publicOrigin, fixture())),
    id: 42,
    alt: null,
    caption: null,
    folderId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  } as typeof media.$inferSelect
}

test('maps all seven variants into all 42 flattened columns using numeric strings', () => {
  const input = fixture()
  const trailingBase = unwrapOrThrow(parseMediaPublicBase(`${publicBase}/`))
  const values = unwrapOrThrow(encodeMediaInsertValues(trailingBase, input))
  const columns = getTableColumns(media)
  assert.equal(columns.filesize.dataType, 'string numeric')
  assert.equal(columns.filesize.columnType, 'SQLiteNumeric')
  assert.equal(values.filename, input.original.filename)
  assert.equal(values.filesize, '123456')
  assert.equal(values.focalX, '12.5')
  assert.equal(values.focalY, '0')
  assert.equal(
    Object.keys(values).filter((key) => key.startsWith('sizes')).length,
    42,
  )
  for (const id of VARIANT_IDS) {
    const prefix = `sizes${id[0].toUpperCase()}${id.slice(1)}`
    const fields = values as Record<string, string>
    assert.equal(
      fields[`${prefix}Url`],
      `${publicBase}/${input.variants[id].r2Key}`,
    )
    assert.equal(fields[`${prefix}Filename`], input.variants[id].filename)
    assert.equal(fields[`${prefix}MimeType`], 'image/webp')
    assert.equal(fields[`${prefix}Width`], String(input.variants[id].width))
    assert.equal(fields[`${prefix}Height`], String(input.variants[id].height))
    assert.equal(
      fields[`${prefix}Filesize`],
      String(input.variants[id].filesize),
    )
  }
})

test('recovery round trips all measured metadata as numbers and excludes internal keys', () => {
  const response = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, fixture(), 42),
  )
  const recovered = unwrapOrThrow(
    decodeMediaRowToUploadResponse(publicOrigin, row(), uploadId),
  )
  assert.deepEqual(recovered, response)
  assert.equal(response.thumbnailURL, response.variants.thumbnail.url)
  assert.equal(response.variants.og.mimeType, 'image/webp')
  assert.equal(JSON.stringify(response).includes('r2Key'), false)
})

test('rejects incomplete, mismatched and unsafe metadata before persistence', () => {
  const result = fixture()
  result.variants.square.width = 501
  const badSquare = encodeMediaInsertValues(publicOrigin, result)
  assert.equal(badSquare.ok, false)

  result.variants.square.width = 500
  result.original.r2Key = '../outside.jpg'
  const badKey = encodeMediaInsertValues(publicOrigin, result)
  assert.equal(badKey.ok, false)

  const badBase = parseMediaPublicBase('https://user:pass@example.com')
  assert.equal(badBase.ok, false)
  assert.equal(badBase.error.code, 'INVALID_INPUT')

  const unconfiguredOrigin = parseMediaPublicOrigin('not-a-url')
  assert.equal(unconfiguredOrigin.ok, false)
  assert.equal(unconfiguredOrigin.error.code, 'INTERNAL_ERROR')
  assert.match(unconfiguredOrigin.error.message, /has not been configured/)

  const nonRootOrigin = parseMediaPublicOrigin(
    'https://media.example.com/subpath',
  )
  assert.equal(nonRootOrigin.ok, false)
  assert.equal(nonRootOrigin.error.code, 'INTERNAL_ERROR')
  assert.match(nonRootOrigin.error.message, /origin is invalid/)

  const incompleteRow = decodeMediaRowToUploadResponse(
    publicOrigin,
    { ...row(), sizesOgFilesize: null },
    uploadId,
  )
  assert.equal(incompleteRow.ok, false)

  const otherOrigin = unwrapOrThrow(
    parseMediaPublicBase('https://other.example.com'),
  )
  const unownedRow = decodeMediaRowToUploadResponse(
    otherOrigin,
    row(),
    uploadId,
  )
  assert.equal(unownedRow.ok, false)

  const mismatchedUploadId = decodeMediaRowToUploadResponse(
    publicOrigin,
    row(),
    'b8a73f4f-8d65-4b3a-a456-426614174000',
  )
  assert.equal(mismatchedUploadId.ok, false)
})

test('resolveMediaObjectUrl and assertOwnedMediaUrl validate and resolve clean URLs', () => {
  const resolved = resolveMediaObjectUrl(publicOrigin, 'media/photo.jpg')
  assert.equal(resolved.ok, true)
  assert.equal(resolved.value, `${publicBase}/media/photo.jpg`)

  const invalidKey = resolveMediaObjectUrl(publicOrigin, 'media/../hack.jpg')
  assert.equal(invalidKey.ok, false)
  assert.match(invalidKey.error.message, /Invalid media object key/)

  const unowned = assertOwnedMediaUrl(
    publicOrigin,
    'https://evil.com/media/photo.jpg',
  )
  assert.equal(unowned.ok, false)
  assert.match(unowned.error.message, /does not belong/)

  const missingUrl = assertOwnedMediaUrl(publicOrigin, null)
  assert.equal(missingUrl.ok, false)
  assert.match(missingUrl.error.message, /Incomplete media URL/)

  const malformedUrl = assertOwnedMediaUrl(publicOrigin, 'not-a-url')
  assert.equal(malformedUrl.ok, false)
  assert.match(malformedUrl.error.message, /Invalid media URL/)
})

/** D1 protocol stub: exercises Drizzle SQL/binding and result mapping without a Worker runtime. */
function database(
  insertId: number | null,
  stored: ReturnType<typeof row> | null,
) {
  const calls: Array<{ sql: string; params: unknown[] }> = []
  const binding = {
    prepare(sql: string) {
      const call = { sql, params: [] as unknown[] }
      calls.push(call)
      return {
        bind(...params: unknown[]) {
          call.params = params
          return this
        },
        async raw() {
          if (sql.startsWith('insert'))
            return insertId === null ? [] : [[insertId]]
          if (!stored) return []
          return [
            Object.keys(getTableColumns(media)).map((key) => {
              const value = stored[key as keyof typeof stored]
              return value instanceof Date ? value.getTime() : value
            }),
          ]
        },
      }
    },
  } as unknown as D1Database
  return { binding, calls }
}

test('persists and returns the inserted ID using a unique-filename conflict guard', async () => {
  const db = database(42, null)
  const persistence = createD1MediaPersistence(db.binding, publicOrigin)
  const persisted = await persistence.persist(fixture())
  assert.equal(persisted.ok, true)
  assert.deepEqual(
    persisted.value,
    unwrapOrThrow(projectUploadImageResponse(publicOrigin, fixture(), 42)),
  )
  assert.match(
    db.calls[0].sql,
    /on conflict \("media"\."filename"\) do nothing/,
  )
  assert.ok(db.calls[0].params.includes(fixture().original.filename))
})

test('duplicate insert recovers a committed row by unique original filename', async () => {
  const db = database(null, row())
  const persistence = createD1MediaPersistence(db.binding, publicOrigin)
  const response = unwrapOrThrow(await persistence.persist(fixture()))
  assert.equal(response.mediaId, 42)
  assert.match(db.calls[1].sql, /where "media"\."filename" = \?/)
  assert.deepEqual(db.calls[1].params, [fixture().original.filename])
  const found = await persistence.findByOriginalFilename(
    fixture().original.filename,
    uploadId,
  )
  assert.equal(found.ok, true)
  assert.deepEqual(found.value, response)
})

test('missing filename returns ok(null) and unresolved conflicts fail with PERSISTENCE_FAILED', async () => {
  const db = database(null, null)
  const persistence = createD1MediaPersistence(db.binding, publicOrigin)
  const missing = await persistence.findByOriginalFilename(
    fixture().original.filename,
    uploadId,
  )
  assert.equal(missing.ok, true)
  assert.equal(missing.value, null)

  const failed = await persistence.persist(fixture())
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'PERSISTENCE_FAILED')
  assert.match(failed.error.message, /could not be recovered/)
})

test('createD1MediaPersistence isolates distinct (binding, base) closures with zero shared mutable state', async () => {
  const dbA = database(1, null)
  const dbB = database(2, null)
  const otherOrigin = unwrapOrThrow(
    parseMediaPublicBase('https://cdn.example.com'),
  )

  const persistenceA1 = createD1MediaPersistence(dbA.binding, publicOrigin)
  const persistenceA2 = createD1MediaPersistence(dbA.binding, publicOrigin)
  const persistenceAOtherBase = createD1MediaPersistence(
    dbA.binding,
    otherOrigin,
  )
  const persistenceB = createD1MediaPersistence(dbB.binding, publicOrigin)

  assert.notEqual(persistenceA1, persistenceA2)
  assert.notEqual(persistenceA1, persistenceAOtherBase)
  assert.notEqual(persistenceA1, persistenceB)

  const resA = unwrapOrThrow(await persistenceA1.persist(fixture()))
  const resOtherBase = unwrapOrThrow(
    await persistenceAOtherBase.persist(fixture()),
  )
  const resB = unwrapOrThrow(await persistenceB.persist(fixture()))

  assert.equal(resA.mediaId, 1)
  assert.ok(resA.url.startsWith(`${publicBase}/`))
  assert.equal(resOtherBase.mediaId, 1)
  assert.ok(resOtherBase.url.startsWith('https://cdn.example.com/'))
  assert.equal(resB.mediaId, 2)
  assert.ok(resB.url.startsWith(`${publicBase}/`))
  assert.equal(dbA.calls.length, 2)
  assert.equal(dbB.calls.length, 1)
})
