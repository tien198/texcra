import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { media } from 'shared'
import {
  createObjectKeyPlan,
  decodeImageMetadata,
  DEFAULT_VARIANTS,
  encodeImageMetadata,
  IMAGE_PROCESSING_LIMITS,
  ImageProcessingError,
  VARIANT_IDS,
} from 'shared/image-processing'
import type {
  ProcessImageMetadata,
  ProcessImageResult,
} from 'shared/image-processing'
import type {
  AcquireLeaseInput,
  IdempotencyRow,
  LeaseTicket,
  SidecarPoolRow,
} from '../src/cloudflare/durable-objects/coordinator-shard.do'
import {
  createUploadAuthMiddleware,
  handleImageUpload,
  IDEMPOTENCY_KEY_HEADER,
  LEASE_TICKET_HEADER,
  Route,
  uploadAuthMiddleware,
} from '../src/routes/api/upload'
import {
  encodeMediaInsertValues,
  hasUploadBindings,
  parseIncomingUploadMetadata,
  parseMediaPublicBase,
  processorBusyError,
  projectUploadImageResponse,
  readBoundedJson,
  toImageErrorResponse,
  toImageJsonResponse,
  unwrapOrThrow,
  validateUploadRequestOrigin,
  validateUploadTransportHeaders,
  wrapBoundedByteStream,
} from '../src/modules/media'
import {
  SAGA_STEP_POLICY,
  SAGA_WORST_CASE_MS,
  STEP_TIMEOUT_MS,
  stepWorstCaseMs,
} from '../src/cloudflare/workflows/image-upload.policy'
import type { WorkflowStepRunner } from '../src/cloudflare/workflows/image-upload.workflow'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      }
    }
    return nextResolve(specifier, context)
  },
})

const { executeSagaSteps } =
  await import('../src/cloudflare/workflows/image-upload.workflow')
const { CoordinatorShardDO, deriveUploadId, LEASE_TTL_MS } =
  await import('../src/cloudflare/durable-objects/coordinator-shard.do')
const { ContainerSidecarDO } =
  await import('../src/cloudflare/durable-objects/container-sidecar.do')

const uploadId = 'a8a73f4f-8d65-4b3a-a456-426614174000'
const draftId = 'draft-article-42'
const publicBase = 'https://images.example.com'
const publicOrigin = unwrapOrThrow(parseMediaPublicBase(publicBase))

function createSampleProcessMetadata(id = uploadId): ProcessImageMetadata {
  return {
    uploadId: id,
    filename: 'photo.png',
    mimeType: 'image/png',
    filesize: 4,
    objectKeys: createObjectKeyPlan(id, 'image/png'),
  }
}

function createSampleProcessResult(id = uploadId): ProcessImageResult {
  const keys = createObjectKeyPlan(id, 'image/png')
  return {
    uploadId: id,
    original: {
      r2Key: keys.original,
      filename: keys.original.split('/').at(-1)!,
      mimeType: 'image/png',
      filesize: 4,
      width: 1600,
      height: 900,
    },
    focalX: 50,
    focalY: 50,
    variants: Object.fromEntries(
      VARIANT_IDS.map((variant) => [
        variant,
        {
          id: variant,
          format: 'webp',
          r2Key: keys.variants[variant],
          filename: keys.variants[variant].split('/').at(-1)!,
          mimeType: 'image/webp',
          filesize: 2,
          width: DEFAULT_VARIANTS[variant].width,
          height: DEFAULT_VARIANTS[variant].height,
        },
      ]),
    ) as ProcessImageResult['variants'],
  }
}

function createSampleTicket(shardName = 'coordinator-shard-0'): LeaseTicket {
  return {
    ticketId: '11111111-1111-4111-8111-111111111111',
    attemptId: '22222222-2222-4222-8222-222222222222',
    idempotencyKey: uploadId,
    uploadId,
    draftId,
    semanticHash: 'a'.repeat(64),
    shardName,
    sidecarName: 'container-sidecar-0',
    expiresAt: Date.now() + 60_000,
  }
}

test('handleImageUpload orchestrates RFC 8785 semantic sharding, lease ticket handoff, streaming to sidecar, and synchronous workflow completion', async () => {
  const expectedResult = createSampleProcessResult()
  const expectedResponse = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, expectedResult, 12),
  )
  let capturedAcquireInput: AcquireLeaseInput | undefined
  let capturedSidecarHeaders: Headers | undefined
  let capturedSidecarBody = ''
  let workflowCreatedId = ''

  const env: Env = {
    MEDIA_PUBLIC_BASE_URL: publicBase,
    COORDINATOR_SHARD: {
      getByName: (name: string) => ({
        acquireLease: async (input: AcquireLeaseInput) => {
          capturedAcquireInput = input
          const assignedId = input.uploadId ?? uploadId
          const processMetadata = {
            ...input.metadata,
            uploadId: assignedId,
            objectKeys: createObjectKeyPlan(
              assignedId,
              input.metadata.mimeType,
            ),
          }
          return {
            status: 'LEASED',
            ticket: {
              ...createSampleTicket(name),
              uploadId: assignedId,
              semanticHash: input.semanticHash,
            },
            metadata: processMetadata,
          }
        },
        completeLease: async () => undefined,
        failLease: async () => undefined,
      }),
    },
    CONTAINER_SIDECAR: {
      getByName: (sidecarName: string) => {
        assert.equal(sidecarName, 'container-sidecar-0')
        return {
          fetch: async (_url: any, init?: any) => {
            capturedSidecarHeaders = new Headers(init?.headers)
            capturedSidecarBody = await new Response(init?.body).text()
            return Response.json(expectedResult)
          },
        }
      },
    },
    IMAGE_UPLOAD_WORKFLOW: {
      create: async ({ id, params }: any) => {
        workflowCreatedId = id
        assert.equal(params.result.uploadId, uploadId)
        return {
          id,
          status: async () => ({
            status: 'complete',
            output: expectedResponse,
          }),
        }
      },
    },
  } as unknown as Env

  const request = new Request('https://texcra.example.com/api/upload', {
    method: 'POST',
    headers: {
      Origin: 'https://texcra.example.com',
      'Content-Type': 'image/png',
      'Content-Length': '4',
      [IDEMPOTENCY_KEY_HEADER]: uploadId,
      'x-image-metadata': encodeImageMetadata({
        uploadId,
        draft_id: draftId,
        filename: 'photo.png',
        mimeType: 'image/png',
        filesize: 4,
      }),
    },
    body: 'abcd',
  })

  const response = await handleImageUpload(request, env)
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.deepEqual(payload, expectedResponse)

  assert.ok(capturedAcquireInput)
  assert.equal(capturedAcquireInput.idempotencyKey, uploadId)
  assert.equal(capturedAcquireInput.draftId, draftId)
  assert.match(capturedAcquireInput.semanticHash, /^[0-9a-f]{64}$/)

  // Verify draft_id was stripped from ProcessImageMetadata forwarded to the container sidecar
  assert.ok(capturedSidecarHeaders)
  const rawMetadataHeader = capturedSidecarHeaders.get('x-image-metadata')
  assert.ok(rawMetadataHeader)
  const forwardedMetadata = decodeImageMetadata(rawMetadataHeader) as Record<
    string,
    unknown
  >
  assert.equal('draft_id' in forwardedMetadata, false)
  assert.ok(capturedSidecarHeaders.get(LEASE_TICKET_HEADER))
  assert.equal(capturedSidecarBody, 'abcd')
  assert.equal(workflowCreatedId, 'upload-11111111-1111-4111-8111-111111111111')
})

test('handleImageUpload short-circuits immediately when CoordinatorShardDO returns COMPLETED idempotent response', async () => {
  const expectedResult = createSampleProcessResult()
  const expectedResponse = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, expectedResult, 9),
  )
  let sidecarCalled = false

  const env: Env = {
    MEDIA_PUBLIC_BASE_URL: publicBase,
    COORDINATOR_SHARD: {
      getByName: () => ({
        acquireLease: async () => ({
          status: 'COMPLETED',
          response: expectedResponse,
        }),
        completeLease: async () => undefined,
        failLease: async () => undefined,
      }),
    },
    CONTAINER_SIDECAR: {
      getByName: () => ({
        fetch: async () => {
          sidecarCalled = true
          return new Response(null, { status: 500 })
        },
      }),
    },
    IMAGE_UPLOAD_WORKFLOW: {
      create: async () => {
        throw new Error('Workflow should not be created on idempotent replay')
      },
    },
  } as unknown as Env

  const request = new Request('https://texcra.example.com/api/upload', {
    method: 'POST',
    headers: {
      Origin: 'https://texcra.example.com',
      'Content-Type': 'image/png',
      'Content-Length': '4',
      [IDEMPOTENCY_KEY_HEADER]: uploadId,
      'x-image-metadata': encodeImageMetadata({
        uploadId,
        draft_id: draftId,
        filename: 'photo.png',
        mimeType: 'image/png',
        filesize: 4,
      }),
    },
    body: 'abcd',
  })

  const response = await handleImageUpload(request, env)
  assert.equal(response.status, 200)
  assert.equal(sidecarCalled, false)
  assert.deepEqual(await response.json(), expectedResponse)
})

test('handleImageUpload releases lease via failLease when ContainerSidecarDO fails', async () => {
  let failedLeaseTicketId: string | undefined

  const env: Env = {
    MEDIA_PUBLIC_BASE_URL: publicBase,
    COORDINATOR_SHARD: {
      getByName: (name: string) => ({
        acquireLease: async (input: AcquireLeaseInput) => ({
          status: 'LEASED',
          ticket: createSampleTicket(name),
          metadata: {
            ...input.metadata,
            uploadId,
            objectKeys: createObjectKeyPlan(uploadId, input.metadata.mimeType),
          },
        }),
        completeLease: async () => undefined,
        failLease: async (ticketId: string) => {
          failedLeaseTicketId = ticketId
        },
      }),
    },
    CONTAINER_SIDECAR: {
      getByName: () => ({
        fetch: async () =>
          Response.json(
            {
              uploadId,
              error: {
                code: 'PROCESSOR_BUSY',
                message: 'Container busy.',
                retryable: true,
              },
            },
            { status: 503 },
          ),
      }),
    },
    IMAGE_UPLOAD_WORKFLOW: {
      create: async () => {
        throw new Error('Should not be reached')
      },
    },
  } as unknown as Env

  const makeRequest = () =>
    new Request('https://texcra.example.com/api/upload', {
      method: 'POST',
      headers: {
        Origin: 'https://texcra.example.com',
        'Content-Type': 'image/png',
        'Content-Length': '4',
        'x-image-metadata': encodeImageMetadata({
          uploadId,
          draft_id: draftId,
          filename: 'photo.png',
          mimeType: 'image/png',
          filesize: 4,
        }),
      },
      body: 'abcd',
    })

  const busyResponse = await handleImageUpload(makeRequest(), env)
  assert.equal(busyResponse.status, 503)
  assert.equal(failedLeaseTicketId, '11111111-1111-4111-8111-111111111111')
})

test('hasUploadBindings checks required Cloudflare RPC bindings and handleImageUpload returns 503 when unconfigured', async () => {
  const fullBindings = {
    COORDINATOR_SHARD: {} as Env['COORDINATOR_SHARD'],
    CONTAINER_SIDECAR: {} as Env['CONTAINER_SIDECAR'],
    IMAGE_UPLOAD_WORKFLOW: {} as Env['IMAGE_UPLOAD_WORKFLOW'],
  }

  assert.equal(hasUploadBindings(undefined), false)
  assert.equal(hasUploadBindings({}), false)
  assert.equal(
    hasUploadBindings({
      CONTAINER_SIDECAR: fullBindings.CONTAINER_SIDECAR,
      IMAGE_UPLOAD_WORKFLOW: fullBindings.IMAGE_UPLOAD_WORKFLOW,
    }),
    false,
  )
  assert.equal(
    hasUploadBindings({
      COORDINATOR_SHARD: fullBindings.COORDINATOR_SHARD,
      IMAGE_UPLOAD_WORKFLOW: fullBindings.IMAGE_UPLOAD_WORKFLOW,
    }),
    false,
  )
  assert.equal(
    hasUploadBindings({
      COORDINATOR_SHARD: fullBindings.COORDINATOR_SHARD,
      CONTAINER_SIDECAR: fullBindings.CONTAINER_SIDECAR,
    }),
    false,
  )
  assert.equal(hasUploadBindings(fullBindings), true)

  const makeRequest = () =>
    new Request('https://texcra.example.com/api/upload', {
      method: 'POST',
      headers: { Origin: 'https://texcra.example.com' },
      body: 'abcd',
    })

  for (const candidateEnv of [
    undefined,
    {} as Env,
    { COORDINATOR_SHARD: fullBindings.COORDINATOR_SHARD } as unknown as Env,
  ]) {
    const response = await handleImageUpload(makeRequest(), candidateEnv)
    assert.equal(response.status, 503)
    const payload = await response.json<{
      error: { code: string; message: string; retryable: boolean }
    }>()
    assert.equal(payload.error.code, 'CONTAINER_START_FAILED')
    assert.equal(payload.error.retryable, true)
  }
})

test('executeSagaSteps compensates by deleting 8 R2 objects and failing lease when R2 verification fails and D1 has no committed row', async () => {
  const metadata = createSampleProcessMetadata()
  const result = createSampleProcessResult()
  const ticket = createSampleTicket()
  const deletedBatches: string[][] = []
  let releasedAttemptId = ''
  let failedTicketId = ''

  const stepRunner: WorkflowStepRunner = {
    do: async (
      _name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => {
      const fn = (
        typeof configOrCallback === 'function'
          ? configOrCallback
          : maybeCallback
      ) as () => Promise<any>
      return await fn()
    },
  }

  await assert.rejects(
    executeSagaSteps(
      {
        MEDIA_PUBLIC_BASE_URL: publicBase,
        MEDIA_BUCKET: {
          head: async () => null, // Simulate missing R2 object
          delete: async (keys: string | string[]) => {
            deletedBatches.push(Array.isArray(keys) ? keys : [keys])
          },
        } as unknown as R2Bucket,
        DB: {
          prepare: () => ({
            bind: () => ({
              raw: async () => [],
            }),
          }),
        } as unknown as D1Database,
        CONTAINER_SIDECAR: {
          getByName: () => ({
            releaseSlot: async (attemptId: string) => {
              releasedAttemptId = attemptId
              return { isWarm: true }
            },
          }),
        } as unknown as Env['CONTAINER_SIDECAR'],
        COORDINATOR_SHARD: {
          getByName: () => ({
            completeLease: async () => undefined,
            failLease: async (ticketId: string) => {
              failedTicketId = ticketId
            },
          }),
        } as unknown as Env['COORDINATOR_SHARD'],
      },
      { ticket, metadata, result },
      stepRunner,
    ),
  )

  assert.equal(deletedBatches.length, 1)
  assert.equal(deletedBatches[0].length, 8)
  assert.equal(releasedAttemptId, ticket.attemptId)
  assert.equal(failedTicketId, ticket.ticketId)
})

test('wrapBoundedByteStream, readBoundedJson, and HTTP response builders enforce boundaries and map errors', async () => {
  const source = new Response('abcd').body!
  const text = await new Response(wrapBoundedByteStream(source, 4)).text()
  assert.equal(text, 'abcd')

  await assert.rejects(
    new Response(wrapBoundedByteStream(new Response('abc').body!, 4)).text(),
    ImageProcessingError,
  )
  await assert.rejects(
    new Response(wrapBoundedByteStream(new Response('abcde').body!, 4)).text(),
    ImageProcessingError,
  )

  const parsedJson = await readBoundedJson(Response.json({ hello: 'world' }))
  assert.equal(parsedJson.ok, true)
  assert.deepEqual(parsedJson.value, { hello: 'world' })

  const oversizedJson = await readBoundedJson(
    new Response(JSON.stringify({ data: 'x'.repeat(200) })),
    32,
  )
  assert.equal(oversizedJson.ok, false)
  assert.equal(oversizedJson.error.code, 'INTERNAL_ERROR')
  assert.match(oversizedJson.error.message, /too large/)

  const emptyJson = await readBoundedJson(new Response(null))
  assert.equal(emptyJson.ok, false)
  assert.equal(emptyJson.error.code, 'INTERNAL_ERROR')
  assert.match(emptyJson.error.message, /empty response/)

  const okResp = toImageJsonResponse({ ok: true })
  assert.equal(okResp.status, 200)
  assert.equal(okResp.headers.get('Cache-Control'), 'no-store')

  const errFromClass = toImageErrorResponse(
    new ImageProcessingError('PROCESSOR_BUSY', 'Busy'),
    uploadId,
  )
  assert.equal(errFromClass.status, 503)
  assert.equal(errFromClass.headers.get('Retry-After'), '5')
  assert.equal(errFromClass.headers.get('Cache-Control'), 'no-store')

  const errFromDomain = toImageErrorResponse(
    processorBusyError('Busy'),
    uploadId,
  )
  assert.equal(errFromDomain.status, 503)
  assert.equal(errFromDomain.headers.get('Retry-After'), '5')
  assert.equal(errFromDomain.headers.get('Cache-Control'), 'no-store')
  assert.deepEqual(await errFromDomain.json(), await errFromClass.json())
})

test('pure upload request policies validate origins, metadata headers, and transport headers', () => {
  const sameOrigin = validateUploadRequestOrigin(
    'https://texcra.example.com/api/upload',
    'https://texcra.example.com',
    'same-origin',
  )
  assert.equal(sameOrigin.ok, true)

  const crossOrigin = validateUploadRequestOrigin(
    'https://texcra.example.com/api/upload',
    'https://evil.example.com',
    null,
  )
  assert.equal(crossOrigin.ok, false)
  assert.equal(crossOrigin.error.code, 'FORBIDDEN')

  const crossSite = validateUploadRequestOrigin(
    'https://texcra.example.com/api/upload',
    null,
    'cross-site',
  )
  assert.equal(crossSite.ok, false)
  assert.equal(crossSite.error.code, 'FORBIDDEN')

  const encodedHeader = encodeImageMetadata({
    uploadId,
    draft_id: draftId,
    filename: 'photo.png',
    mimeType: 'image/png',
    filesize: 4,
  })
  const parsed = parseIncomingUploadMetadata(encodedHeader)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.value.draft_id, draftId)
  assert.equal(parsed.value.metadata.uploadId, uploadId)

  const badDraftHeader = encodeImageMetadata({
    uploadId,
    draft_id: 'bad\ndraft',
    filename: 'photo.png',
    mimeType: 'image/png',
    filesize: 4,
  })
  const badDraft = parseIncomingUploadMetadata(badDraftHeader)
  assert.equal(badDraft.ok, false)
  assert.equal(badDraft.error.code, 'INVALID_INPUT')

  const validTransport = validateUploadTransportHeaders(
    {
      idempotencyKey: null,
      contentType: 'image/png; charset=utf-8',
      contentLength: '4',
    },
    parsed.value.metadata,
  )
  assert.deepEqual(validTransport, {
    ok: true,
    value: { idempotencyKey: uploadId },
  })

  const octetTransport = validateUploadTransportHeaders(
    {
      idempotencyKey: 'explicit-key',
      contentType: 'application/octet-stream',
      contentLength: '4',
    },
    parsed.value.metadata,
  )
  assert.deepEqual(octetTransport, {
    ok: true,
    value: { idempotencyKey: 'explicit-key' },
  })

  const badType = validateUploadTransportHeaders(
    {
      idempotencyKey: null,
      contentType: 'image/jpeg',
      contentLength: '4',
    },
    parsed.value.metadata,
  )
  assert.equal(badType.ok, false)
  assert.equal(badType.error.code, 'UNSUPPORTED_FORMAT')

  const tooLarge = validateUploadTransportHeaders(
    {
      idempotencyKey: null,
      contentType: 'image/png',
      contentLength: null,
    },
    {
      ...parsed.value.metadata,
      filesize: IMAGE_PROCESSING_LIMITS.maxInputBytes + 1,
    },
  )
  assert.equal(tooLarge.ok, false)
  assert.equal(tooLarge.error.code, 'UPLOAD_TOO_LARGE')

  const badLength = validateUploadTransportHeaders(
    {
      idempotencyKey: null,
      contentType: 'image/png',
      contentLength: '999',
    },
    parsed.value.metadata,
  )
  assert.equal(badLength.ok, false)
  assert.equal(badLength.error.code, 'INVALID_INPUT')
})

test('ContainerSidecarDO enforces slot reservation and R2 write-lease fencing', () => {
  const kv = new Map<string, string>()
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      if (query.startsWith('SELECT value FROM sidecar_state')) {
        const val = kv.get(String(params[0]))
        return { toArray: () => (val ? [{ value: val }] : []) }
      }
      if (query.startsWith('INSERT INTO sidecar_state')) {
        kv.set(String(params[0]), String(params[1]))
        return { toArray: () => [] }
      }
      if (query.startsWith('DELETE FROM sidecar_state')) {
        kv.delete(String(params[0]))
        return { toArray: () => [] }
      }
      return { toArray: () => [] }
    },
  } as unknown as SqlStorage

  const ctx = {
    id: { toString: () => 'sidecar-do-id' },
    storage: {
      sql,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
    container: {
      running: true,
      setInactivityTimeout: async () => undefined,
    },
    waitUntil: () => undefined,
  } as unknown as DurableObjectState

  const sidecar = new ContainerSidecarDO(ctx, {} as Env)
  const metadata = createSampleProcessMetadata()
  const ticket = createSampleTicket()

  const firstReserve = sidecar.tryReserveSlot(ticket, metadata)
  assert.deepEqual(firstReserve, {
    reserved: true,
    isWarm: true,
    activeLoad: 1,
  })

  // Second reservation while slot is active must fail
  const secondReserve = sidecar.tryReserveSlot(
    { ...ticket, ticketId: 'other-ticket', attemptId: 'other-attempt' },
    metadata,
  )
  assert.equal(secondReserve.reserved, false)

  // Transition active job to processing and test R2 write fencing
  const stateJson = kv.get('active')
  assert.ok(stateJson)
  const parsedState = JSON.parse(stateJson) as Record<string, unknown>
  kv.set('active', JSON.stringify({ ...parsedState, stage: 'processing' }))

  const token = sidecar.beginObjectWrite(
    ticket.attemptId,
    metadata.objectKeys.original,
    metadata.filesize,
    metadata.mimeType,
  )
  assert.match(token, /^[0-9a-f-]{36}$/)

  // Duplicate write to the same key must be rejected
  assert.throws(() =>
    sidecar.beginObjectWrite(
      ticket.attemptId,
      metadata.objectKeys.original,
      metadata.filesize,
      metadata.mimeType,
    ),
  )

  sidecar.finishObjectWrite(
    ticket.attemptId,
    metadata.objectKeys.original,
    token,
    true,
  )

  const release = sidecar.releaseSlot(ticket.attemptId)
  assert.equal(release.isWarm, true)
  assert.equal(kv.has('active'), false)
})

function createMockCoordinatorStorage(
  options: {
    d1Rows?: Map<string, Record<string, unknown>>
    legacyColumns?: string[]
  } = {},
) {
  const idempotencyMap = new Map<string, IdempotencyRow>()
  const poolMap = new Map<string, SidecarPoolRow>()
  const executedSql: string[] = []
  let tableColumns = options.legacyColumns ? [...options.legacyColumns] : []

  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const normalized = query.trim()
      executedSql.push(normalized)
      if (normalized === "PRAGMA table_info('idempotency_records')") {
        return { toArray: () => tableColumns.map((name) => ({ name })) }
      }
      if (normalized === 'DROP TABLE idempotency_records') {
        idempotencyMap.clear()
        tableColumns = []
        return { toArray: () => [] }
      }
      if (
        normalized.includes('CREATE TABLE IF NOT EXISTS idempotency_records')
      ) {
        if (tableColumns.length === 0) {
          tableColumns = [
            'idempotency_key',
            'semantic_hash',
            'upload_id',
            'metadata_json',
            'ticket_json',
            'expires_at',
            'updated_at',
          ]
        }
        return { toArray: () => [] }
      }
      if (
        normalized.startsWith('INSERT INTO sidecar_pool') &&
        params.length === 2
      ) {
        const nodeId = String(params[0])
        if (!poolMap.has(nodeId)) {
          poolMap.set(nodeId, {
            node_id: nodeId,
            active_load: 0,
            max_capacity: 1,
            is_warm: nodeId === 'container-sidecar-2' ? 1 : 0,
            updated_at: Number(params[1]),
          })
        }
        return { toArray: () => [] }
      }
      if (normalized.startsWith('SELECT * FROM sidecar_pool')) {
        return { toArray: () => Array.from(poolMap.values()) }
      }
      if (normalized.startsWith('UPDATE sidecar_pool')) {
        if (params.length === 4) {
          const nodeId = String(params[3])
          const existing = poolMap.get(nodeId)
          if (existing) {
            existing.active_load = Number(params[0])
            existing.is_warm = Number(params[1])
            existing.updated_at = Number(params[2])
          }
        } else if (params.length === 3) {
          const nodeId = String(params[2])
          const existing = poolMap.get(nodeId)
          if (existing) {
            existing.active_load = 0
            existing.is_warm = Number(params[0])
            existing.updated_at = Number(params[1])
          }
        } else if (params.length === 2) {
          const nodeId = String(params[1])
          const existing = poolMap.get(nodeId)
          if (existing) {
            existing.active_load = 0
            existing.updated_at = Number(params[0])
          }
        }
        return { toArray: () => [] }
      }
      if (
        normalized.startsWith(
          'SELECT * FROM idempotency_records WHERE idempotency_key = ?',
        )
      ) {
        const row = idempotencyMap.get(String(params[0]))
        return { toArray: () => (row ? [row] : []) }
      }
      if (
        normalized.includes('FROM idempotency_records WHERE semantic_hash = ?')
      ) {
        const hash = params[0]
        const nowParam = Number(params[1])
        const rows = Array.from(idempotencyMap.values()).filter(
          (r) => r.semantic_hash === hash && Number(r.expires_at) > nowParam,
        )
        return { toArray: () => rows.slice(0, 1) }
      }
      if (normalized.includes('FROM idempotency_records WHERE expires_at <=')) {
        const nowParam = Number(params[0])
        const expired = Array.from(idempotencyMap.values()).filter(
          (r) => Number(r.expires_at) <= nowParam,
        )
        return { toArray: () => expired }
      }
      if (normalized.startsWith('SELECT * FROM idempotency_records')) {
        return { toArray: () => Array.from(idempotencyMap.values()) }
      }
      if (normalized.startsWith('INSERT INTO idempotency_records')) {
        const key = String(params[0])
        idempotencyMap.set(key, {
          idempotency_key: key,
          semantic_hash: String(params[1]),
          upload_id: String(params[2]),
          metadata_json: String(params[3]),
          ticket_json: String(params[4]),
          expires_at: Number(params[5]),
          updated_at: Number(params[6]),
        })
        return { toArray: () => [] }
      }
      if (normalized.startsWith('DELETE FROM idempotency_records')) {
        const key = String(params[0])
        idempotencyMap.delete(key)
        return { toArray: () => [] }
      }
      if (normalized.startsWith('SELECT MIN(expires_at)')) {
        return { toArray: () => [{ next_expiry: null }] }
      }
      return { toArray: () => [] }
    },
  } as unknown as SqlStorage

  const ctx = {
    storage: {
      sql,
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  } as unknown as DurableObjectState

  const env: Env = {
    MEDIA_PUBLIC_BASE_URL: publicBase,
    DB: {
      prepare: () => {
        let boundParams: unknown[] = []
        return {
          bind: (...params: unknown[]) => {
            boundParams = params
            return {
              raw: async () => {
                if (!options.d1Rows) return []
                const filenameParam = boundParams[0] as string | undefined
                const row = filenameParam
                  ? options.d1Rows.get(filenameParam)
                  : undefined
                if (!row) return []
                return [
                  Object.keys(getTableColumns(media)).map((key) => {
                    const value = row[key]
                    return value instanceof Date ? value.getTime() : value
                  }),
                ]
              },
            }
          },
        }
      },
    } as unknown as D1Database,
    CONTAINER_SIDECAR: {
      getByName: () => ({
        tryReserveSlot: async () => ({
          reserved: true,
          isWarm: true,
          activeLoad: 1,
        }),
      }),
    },
  } as unknown as Env

  return { idempotencyMap, poolMap, executedSql, ctx, env }
}

test('CoordinatorShardDO prevents conflicting idempotency keys and allocates from the shared 5-sidecar pool', async () => {
  const { ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)
  const metadata = createSampleProcessMetadata()

  const leaseOutcome = await shard.acquireLease({
    idempotencyKey: uploadId,
    uploadId,
    draftId,
    semanticHash: 'c'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata,
  })

  assert.equal(leaseOutcome.status, 'LEASED')
  // container-sidecar-2 was marked warm in the pool, so rankSidecarNodesFillFirst selects it first!
  assert.equal(leaseOutcome.ticket.sidecarName, 'container-sidecar-2')

  // Reusing the same idempotencyKey with a different semanticHash must throw INVALID_INPUT
  await assert.rejects(
    shard.acquireLease({
      idempotencyKey: uploadId,
      uploadId,
      draftId: 'different-draft',
      semanticHash: 'd'.repeat(64),
      shardName: 'coordinator-shard-0',
      metadata,
    }),
    /idempotency key was already used/,
  )
})

test('CoordinatorShardDO generates server uploadId when client metadata omits uploadId', async () => {
  const { ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)

  const leaseOutcome = await shard.acquireLease({
    idempotencyKey: 'transport-key-1',
    semanticHash: 'e'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'sample.png',
      mimeType: 'image/png',
      filesize: 10,
    },
  })

  assert.equal(leaseOutcome.status, 'LEASED')
  assert.equal(leaseOutcome.ticket.uploadId, deriveUploadId('e'.repeat(64)))
  assert.match(leaseOutcome.ticket.uploadId, /^[0-9a-f-]{36}$/)
  assert.equal(leaseOutcome.metadata.uploadId, leaseOutcome.ticket.uploadId)
  assert.ok(
    leaseOutcome.metadata.objectKeys.original.includes(
      leaseOutcome.ticket.uploadId,
    ),
  )
})

test('CoordinatorShardDO returns COMPLETED on semantic deduplication hit when committed in D1', async () => {
  const semanticHash = 'f'.repeat(64)
  const canonicalUploadId = deriveUploadId(semanticHash)
  const expectedOriginalFilename = createObjectKeyPlan(
    canonicalUploadId,
    'image/png',
  )
    .original.split('/')
    .at(-1)!

  const sampleResult = createSampleProcessResult(canonicalUploadId)
  const cachedResponse = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, sampleResult, 99),
  )
  const d1Row = {
    ...unwrapOrThrow(encodeMediaInsertValues(publicOrigin, sampleResult)),
    id: 99,
    alt: null,
    caption: null,
    folderId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
  const d1Rows = new Map([[expectedOriginalFilename, d1Row]])

  const { idempotencyMap, ctx, env } = createMockCoordinatorStorage({ d1Rows })
  const shard = new CoordinatorShardDO(ctx, env)

  // Second upload with a DIFFERENT idempotencyKey but identical semantic hash
  const dedupOutcome = await shard.acquireLease({
    idempotencyKey: 'second-key',
    semanticHash,
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(dedupOutcome.status, 'COMPLETED')
  assert.deepEqual(dedupOutcome.response, cachedResponse)
  // Ephemeral lease: completed records are not retained in DO SQLite
  assert.equal(idempotencyMap.size, 0)
})

test('CoordinatorShardDO failLease deletes ephemeral lease and retry derives identical upload_id', async () => {
  const { idempotencyMap, ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)

  const firstOutcome = await shard.acquireLease({
    idempotencyKey: 'retry-test-key',
    semanticHash: '1'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(firstOutcome.status, 'LEASED')
  const originalUploadId = firstOutcome.ticket.uploadId
  assert.equal(originalUploadId, deriveUploadId('1'.repeat(64)))
  assert.ok(idempotencyMap.has('retry-test-key'))

  // Fail the lease
  await shard.failLease(
    firstOutcome.ticket.ticketId,
    firstOutcome.ticket.attemptId,
  )

  // Ephemeral lease: record deleted on failure to free up storage
  assert.equal(idempotencyMap.has('retry-test-key'), false)

  // Retry with the same idempotency key: must deterministically derive identical upload_id
  const retryOutcome = await shard.acquireLease({
    idempotencyKey: 'retry-test-key',
    semanticHash: '1'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(retryOutcome.status, 'LEASED')
  assert.equal(retryOutcome.ticket.uploadId, originalUploadId)
  assert.equal(retryOutcome.metadata.uploadId, originalUploadId)
  assert.ok(idempotencyMap.has('retry-test-key'))
})

test('CoordinatorShardDO completeLease deletes ephemeral lease row and resets pool node load', async () => {
  const { idempotencyMap, poolMap, ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)

  const leaseOutcome = await shard.acquireLease({
    idempotencyKey: 'complete-test-key',
    semanticHash: '3'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(leaseOutcome.status, 'LEASED')
  assert.ok(idempotencyMap.has('complete-test-key'))
  const sidecarNode = poolMap.get(leaseOutcome.ticket.sidecarName)
  assert.ok(sidecarNode)
  assert.equal(sidecarNode.active_load, 1)

  const sampleResult = createSampleProcessResult(leaseOutcome.ticket.uploadId)
  const response = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, sampleResult, 100),
  )

  await shard.completeLease(
    leaseOutcome.ticket.ticketId,
    leaseOutcome.ticket.attemptId,
    response,
    true,
  )

  // Ephemeral lease row deleted to free up storage
  assert.equal(idempotencyMap.has('complete-test-key'), false)
  // Pool node load reset to 0
  assert.equal(sidecarNode.active_load, 0)
  assert.equal(sidecarNode.is_warm, 1)
})

test('CoordinatorShardDO expireLeases deletes expired rows and retry reuses upload_id', async () => {
  const { idempotencyMap, ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)

  const firstOutcome = await shard.acquireLease({
    idempotencyKey: 'expiry-test-key',
    semanticHash: '2'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(firstOutcome.status, 'LEASED')
  const originalUploadId = firstOutcome.ticket.uploadId
  assert.equal(originalUploadId, deriveUploadId('2'.repeat(64)))

  // Manually expire the record
  const leasedRow = idempotencyMap.get('expiry-test-key')!
  leasedRow.expires_at = Date.now() - 5000

  // Trigger alarm / expiry sweeper
  await shard.alarm()

  // Ephemeral lease: expired row deleted
  assert.equal(idempotencyMap.has('expiry-test-key'), false)

  // Retry upload reuses the deterministic uploadId
  const retryOutcome = await shard.acquireLease({
    idempotencyKey: 'expiry-test-key',
    semanticHash: '2'.repeat(64),
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })

  assert.equal(retryOutcome.status, 'LEASED')
  assert.equal(retryOutcome.ticket.uploadId, originalUploadId)
})

test('CoordinatorShardDO drops legacy idempotency_records schema containing status column during initSchema', () => {
  const { executedSql, ctx, env } = createMockCoordinatorStorage({
    legacyColumns: [
      'idempotency_key',
      'semantic_hash',
      'upload_id',
      'draft_id',
      'metadata_json',
      'status',
      'ticket_json',
      'response_json',
      'expires_at',
      'updated_at',
    ],
  })

  new CoordinatorShardDO(ctx, env)

  assert.ok(executedSql.includes("PRAGMA table_info('idempotency_records')"))
  const dropIndex = executedSql.indexOf('DROP TABLE idempotency_records')
  const createIndex = executedSql.findIndex((q) =>
    q.includes('CREATE TABLE IF NOT EXISTS idempotency_records'),
  )
  assert.ok(dropIndex !== -1, 'expected legacy table to be dropped')
  assert.ok(
    createIndex > dropIndex,
    'expected minimized table to be created after dropping legacy table',
  )
})

test('CoordinatorShardDO stale completeLease and failLease cannot delete a newer active lease sharing the same uploadId', async () => {
  const { idempotencyMap, poolMap, ctx, env } = createMockCoordinatorStorage()
  const shard = new CoordinatorShardDO(ctx, env)
  const semanticHash = '4'.repeat(64)

  const attemptA = await shard.acquireLease({
    idempotencyKey: 'stale-callback-key',
    semanticHash,
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })
  assert.equal(attemptA.status, 'LEASED')

  // Simulate Attempt A timing out and being swept by alarm
  idempotencyMap.get('stale-callback-key')!.expires_at = Date.now() - 5000
  await shard.alarm()
  assert.equal(idempotencyMap.has('stale-callback-key'), false)

  // Client retries and gets Attempt B with the exact same uploadId
  const attemptB = await shard.acquireLease({
    idempotencyKey: 'stale-callback-key',
    semanticHash,
    shardName: 'coordinator-shard-0',
    metadata: {
      filename: 'photo.png',
      mimeType: 'image/png',
      filesize: 4,
    },
  })
  assert.equal(attemptB.status, 'LEASED')
  assert.equal(attemptB.ticket.uploadId, attemptA.ticket.uploadId)
  assert.notEqual(attemptB.ticket.ticketId, attemptA.ticket.ticketId)
  assert.notEqual(attemptB.ticket.attemptId, attemptA.ticket.attemptId)

  const sidecarB = poolMap.get(attemptB.ticket.sidecarName)!
  assert.equal(sidecarB.active_load, 1)

  const sampleResult = createSampleProcessResult(attemptA.ticket.uploadId)
  const response = unwrapOrThrow(
    projectUploadImageResponse(publicOrigin, sampleResult, 101),
  )

  // Stale completeLease from Attempt A must NOT delete Attempt B's lease or reset its load
  await shard.completeLease(
    attemptA.ticket.ticketId,
    attemptA.ticket.attemptId,
    response,
    true,
  )
  assert.ok(idempotencyMap.has('stale-callback-key'))
  const storedTicketAfterComplete = JSON.parse(
    idempotencyMap.get('stale-callback-key')!.ticket_json,
  ) as LeaseTicket
  assert.equal(storedTicketAfterComplete.ticketId, attemptB.ticket.ticketId)
  assert.equal(sidecarB.active_load, 1)

  // Stale failLease with recoveredResponse from Attempt A also delegates to completeLease and must NOT touch Attempt B
  await shard.failLease(
    attemptA.ticket.ticketId,
    attemptA.ticket.attemptId,
    response,
    false,
  )
  assert.ok(idempotencyMap.has('stale-callback-key'))
  assert.equal(sidecarB.active_load, 1)
})

test('LEASE_TTL_MS covers sidecar phase plus SAGA_WORST_CASE_MS (15s step timeout)', () => {
  assert.equal(STEP_TIMEOUT_MS, 15_000)
  assert.equal(stepWorstCaseMs(SAGA_STEP_POLICY.verifyR2Objects), 48_000)
  assert.equal(stepWorstCaseMs(SAGA_STEP_POLICY.persistD1Metadata), 67_000)
  assert.equal(stepWorstCaseMs(SAGA_STEP_POLICY.finalizeLease), 67_000)
  assert.equal(stepWorstCaseMs(SAGA_STEP_POLICY.compensate), 67_000)
  assert.equal(SAGA_WORST_CASE_MS, 249_000)
  assert.equal(LEASE_TTL_MS, 429_000)
  assert.ok(
    LEASE_TTL_MS >=
      IMAGE_PROCESSING_LIMITS.startupMs +
        IMAGE_PROCESSING_LIMITS.processingMs +
        SAGA_WORST_CASE_MS,
  )
})

test('executeSagaSteps passes SAGA_STEP_POLICY (15s timeout) to every step.do call', async () => {
  const metadata = createSampleProcessMetadata()
  const result = createSampleProcessResult()
  const ticket = createSampleTicket()

  const recordedHappyConfigs: Array<{ name: string; config: unknown }> = []
  const makeStepRunner = (
    sink: Array<{ name: string; config: unknown }>,
  ): WorkflowStepRunner => ({
    do: async (
      name: string,
      configOrCallback: unknown,
      maybeCallback?: unknown,
    ) => {
      if (typeof configOrCallback === 'function') {
        sink.push({ name, config: undefined })
        return await (configOrCallback as () => Promise<any>)()
      }
      sink.push({ name, config: configOrCallback })
      return await (maybeCallback as () => Promise<any>)()
    },
  })

  const d1Row = {
    ...unwrapOrThrow(encodeMediaInsertValues(publicOrigin, result)),
    id: 42,
    alt: null,
    caption: null,
    folderId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }
  const objectSizes = new Map<string, number>([
    [result.original.r2Key, result.original.filesize],
    ...Object.values(result.variants).map(
      (v) => [v.r2Key, v.filesize] as const,
    ),
  ])

  await executeSagaSteps(
    {
      MEDIA_PUBLIC_BASE_URL: publicBase,
      MEDIA_BUCKET: {
        head: async (key: string) => {
          const size = objectSizes.get(key)
          return size !== undefined ? ({ size } as R2Object) : null
        },
        delete: async () => undefined,
      } as unknown as R2Bucket,
      DB: {
        prepare: () => ({
          bind: () => ({
            raw: async () => [
              Object.keys(getTableColumns(media)).map((key) => {
                const value = d1Row[key as keyof typeof d1Row]
                return value instanceof Date ? value.getTime() : value
              }),
            ],
          }),
        }),
      } as unknown as D1Database,
      CONTAINER_SIDECAR: {
        getByName: () => ({
          releaseSlot: async () => ({ isWarm: true }),
        }),
      } as unknown as Env['CONTAINER_SIDECAR'],
      COORDINATOR_SHARD: {
        getByName: () => ({
          completeLease: async () => undefined,
          failLease: async () => undefined,
        }),
      } as unknown as Env['COORDINATOR_SHARD'],
    },
    { ticket, metadata, result },
    makeStepRunner(recordedHappyConfigs),
  )

  assert.deepEqual(recordedHappyConfigs, [
    { name: 'verify-r2-objects', config: SAGA_STEP_POLICY.verifyR2Objects },
    { name: 'persist-d1-metadata', config: SAGA_STEP_POLICY.persistD1Metadata },
    {
      name: 'finalize-lease-and-idempotency',
      config: SAGA_STEP_POLICY.finalizeLease,
    },
  ])

  const recordedFailureConfigs: Array<{ name: string; config: unknown }> = []
  await assert.rejects(
    executeSagaSteps(
      {
        MEDIA_PUBLIC_BASE_URL: publicBase,
        MEDIA_BUCKET: {
          head: async () => null,
          delete: async () => undefined,
        } as unknown as R2Bucket,
        DB: {
          prepare: () => ({
            bind: () => ({
              raw: async () => [],
            }),
          }),
        } as unknown as D1Database,
        CONTAINER_SIDECAR: {
          getByName: () => ({
            releaseSlot: async () => ({ isWarm: true }),
          }),
        } as unknown as Env['CONTAINER_SIDECAR'],
        COORDINATOR_SHARD: {
          getByName: () => ({
            completeLease: async () => undefined,
            failLease: async () => undefined,
          }),
        } as unknown as Env['COORDINATOR_SHARD'],
      },
      { ticket, metadata, result },
      makeStepRunner(recordedFailureConfigs),
    ),
  )

  assert.deepEqual(recordedFailureConfigs, [
    { name: 'verify-r2-objects', config: SAGA_STEP_POLICY.verifyR2Objects },
    {
      name: 'compensate-r2-and-release-lease',
      config: SAGA_STEP_POLICY.compensate,
    },
  ])
})

async function runMiddleware(
  mw: ReturnType<typeof createUploadAuthMiddleware>,
  request: Request,
) {
  let nextArgs: unknown
  let nextCalled = false
  const serverFn = mw.options.server
  assert.ok(serverFn, 'server middleware function must be defined')
  const result = await serverFn({
    request,
    pathname: '/api/upload',
    context: undefined,
    handlerType: 'router',
    next: (async (args?: unknown) => {
      nextCalled = true
      nextArgs = args
      return {
        request,
        pathname: '/api/upload',
        context: {},
        response: new Response(null, { status: 204 }),
      }
    }) as never,
  } as never)
  return { result, nextCalled, nextArgs }
}

test('Route /api/upload has uploadAuthMiddleware attached at the route level', () => {
  const middleware = Route.options.server?.middleware
  assert.ok(
    Array.isArray(middleware),
    'Route server.middleware must be an array',
  )
  assert.ok(
    middleware.includes(uploadAuthMiddleware),
    'uploadAuthMiddleware must be registered on /api/upload Route',
  )
})

test('createUploadAuthMiddleware constructs a valid TanStack request middleware', () => {
  const mw = createUploadAuthMiddleware()
  assert.equal(typeof mw.options.server, 'function')
})

test('uploadAuthMiddleware authorizes caller with placeholder identity and passes context.auth to next()', async () => {
  const req = new Request('https://texcra.example.com/api/upload', {
    method: 'POST',
  })
  const { result, nextCalled, nextArgs } = await runMiddleware(
    uploadAuthMiddleware,
    req,
  )

  assert.equal(nextCalled, true)
  assert.deepEqual(nextArgs, {
    context: {
      auth: {
        authenticated: true,
      },
    },
  })
  const nextResult = result as { response?: Response }
  assert.ok(nextResult.response instanceof Response)
  assert.equal(nextResult.response.status, 204)
})
