import {
  encodeImageMetadata,
  IMAGE_METADATA_HEADER,
  IMAGE_PROCESSING_LIMITS,
  parseProcessImageResult,
  parseUploadErrorResponse,
  parseUploadImageResponse,
} from 'shared/image-processing'
import type {
  ImageMimeType,
  ProcessImageMetadata,
  ProcessImageResult,
  UploadImageResponse,
} from 'shared/image-processing'
import {
  computeUploadSemanticHash,
  containerStartFailedError,
  err,
  fromThrowable,
  IDEMPOTENCY_KEY_HEADER,
  invalidInputError,
  LEASE_TICKET_HEADER,
  mediaError,
  ok,
  parseIncomingUploadMetadata,
  parseMediaPublicOrigin,
  persistenceFailedError,
  processingTimeoutError,
  resolveCoordinatorShard,
  toMediaDomainError,
  validateUploadRequestOrigin,
  validateUploadTransportHeaders,
} from '../domain'
import type { MediaDomainError, Result } from '../domain'
import {
  readBoundedJson,
  toImageErrorResponse,
  toImageJsonResponse,
  wrapBoundedByteStream,
} from '../http'

type CoordinatorStub = ReturnType<Env['COORDINATOR_SHARD']['getByName']>
type LeaseRequest = Parameters<CoordinatorStub['acquireLease']>[0]
type LeaseOutcome = Awaited<ReturnType<CoordinatorStub['acquireLease']>>
type LeasedOutcome = Extract<LeaseOutcome, { status: 'LEASED' }>

export function hasUploadBindings(env?: Partial<Env>): env is Env {
  return Boolean(
    env?.COORDINATOR_SHARD &&
    env.CONTAINER_SIDECAR &&
    env.IMAGE_UPLOAD_WORKFLOW,
  )
}

async function acquireUploadLease(
  coordinator: CoordinatorStub,
  input: LeaseRequest,
): Promise<Result<LeaseOutcome, MediaDomainError>> {
  try {
    return ok(await coordinator.acquireLease(input))
  } catch (cause) {
    return err(toMediaDomainError(cause))
  }
}

export interface StreamImageToSidecarInput {
  readonly env: Env
  readonly coordinator: CoordinatorStub
  readonly ticket: LeasedOutcome['ticket']
  readonly processMetadata: ProcessImageMetadata
  readonly mimeType: ImageMimeType
  readonly filesize: number
  readonly body: ReadableStream<Uint8Array>
  readonly signal: AbortSignal
}

async function sendImageToSidecar(
  input: StreamImageToSidecarInput,
): Promise<Result<ProcessImageResult, MediaDomainError>> {
  const encodedMetadata = fromThrowable(
    () => encodeImageMetadata(input.processMetadata),
    (cause) =>
      toMediaDomainError(
        cause,
        'INVALID_INPUT',
        'Image metadata must be JSON serializable.',
      ),
  )
  if (!encodedMetadata.ok) {
    return encodedMetadata
  }

  const sidecar = input.env.CONTAINER_SIDECAR.getByName(
    input.ticket.sidecarName,
  )

  let sidecarResponse: Response
  try {
    // Forward only the image contract and fenced lease ticket; browser cookies and authorization stay at the edge.
    sidecarResponse = await sidecar.fetch('http://container-sidecar/process', {
      method: 'POST',
      headers: {
        'Content-Type': input.mimeType,
        [IMAGE_METADATA_HEADER]: encodedMetadata.value,
        [LEASE_TICKET_HEADER]: JSON.stringify(input.ticket),
      },
      body: wrapBoundedByteStream(input.body, input.filesize),
      signal: input.signal,
    })
  } catch (cause) {
    return err(toMediaDomainError(cause))
  }

  const sidecarPayload = await readBoundedJson(sidecarResponse)
  if (!sidecarPayload.ok) {
    return sidecarPayload
  }

  if (!sidecarResponse.ok) {
    const failure = fromThrowable(
      () => parseUploadErrorResponse(sidecarPayload.value),
      (cause) =>
        toMediaDomainError(
          cause,
          'INTERNAL_ERROR',
          'The image processor returned an invalid error response.',
        ),
    )
    if (!failure.ok) {
      return failure
    }
    return err(
      mediaError(failure.value.error.code, failure.value.error.message),
    )
  }

  return fromThrowable(
    () => parseProcessImageResult(sidecarPayload.value, input.processMetadata),
    (cause) =>
      toMediaDomainError(
        cause,
        'INTERNAL_ERROR',
        'The image processor returned an invalid result.',
      ),
  )
}

export async function streamImageToSidecar(
  input: StreamImageToSidecarInput,
): Promise<Result<ProcessImageResult, MediaDomainError>> {
  const result = await sendImageToSidecar(input)
  if (!result.ok) {
    await input.coordinator
      .failLease(input.ticket.ticketId, input.ticket.attemptId, null, false)
      .catch(() => undefined)
  }
  return result
}

export async function awaitWorkflowCompletion(
  instance: WorkflowInstance,
  signal: AbortSignal,
  pollIntervalMs = 25,
): Promise<Result<UploadImageResponse, MediaDomainError>> {
  const deadline = Date.now() + IMAGE_PROCESSING_LIMITS.processingMs
  for (;;) {
    if (signal.aborted) {
      return err(toMediaDomainError(signal.reason))
    }

    let state: InstanceStatus
    try {
      state = await instance.status()
    } catch (cause) {
      return err(toMediaDomainError(cause))
    }

    if (state.status === 'complete') {
      return fromThrowable(
        () => parseUploadImageResponse(state.output),
        (cause) =>
          toMediaDomainError(
            cause,
            'INTERNAL_ERROR',
            'The image upload workflow returned an invalid response.',
          ),
      )
    }

    if (state.status === 'errored' || state.status === 'terminated') {
      const message =
        typeof state.error === 'string'
          ? state.error
          : (state.error?.message ?? 'The image upload workflow failed.')
      return err(persistenceFailedError(message))
    }

    if (Date.now() >= deadline) {
      return err(processingTimeoutError('The image upload workflow timed out.'))
    }

    // Polling delay while awaiting Cloudflare Workflow step completion
    await new Promise<void>((resolve) => setTimeout(resolve, pollIntervalMs))
  }
}

async function runPersistenceWorkflow(input: {
  readonly workflow: Env['IMAGE_UPLOAD_WORKFLOW']
  readonly ticket: LeasedOutcome['ticket']
  readonly processMetadata: ProcessImageMetadata
  readonly processedResult: ProcessImageResult
  readonly signal: AbortSignal
}): Promise<Result<UploadImageResponse, MediaDomainError>> {
  let workflowInstance: WorkflowInstance
  try {
    workflowInstance = await input.workflow.create({
      id: `upload-${input.ticket.ticketId}`,
      params: {
        ticket: input.ticket,
        metadata: input.processMetadata,
        result: input.processedResult,
      },
    })
  } catch (cause) {
    return err(toMediaDomainError(cause))
  }

  return awaitWorkflowCompletion(workflowInstance, input.signal)
}

export async function handleImageUpload(
  request: Request,
  env?: Env,
): Promise<Response> {
  if (!hasUploadBindings(env)) {
    return toImageErrorResponse(
      containerStartFailedError(
        'Image processing is not configured for this deployment.',
      ),
    )
  }

  const originCheck = validateUploadRequestOrigin(
    request.url,
    request.headers.get('Origin'),
    request.headers.get('Sec-Fetch-Site'),
  )
  if (!originCheck.ok) {
    return toImageErrorResponse(originCheck.error)
  }

  const publicOrigin = parseMediaPublicOrigin(env.MEDIA_PUBLIC_BASE_URL)
  if (!publicOrigin.ok) {
    return toImageErrorResponse(publicOrigin.error)
  }

  if (request.method !== 'POST' || !request.body) {
    return toImageErrorResponse(invalidInputError('An image body is required.'))
  }

  const incoming = parseIncomingUploadMetadata(
    request.headers.get(IMAGE_METADATA_HEADER) ?? '',
  )
  if (!incoming.ok) {
    return toImageErrorResponse(incoming.error)
  }

  const { metadata, draft_id } = incoming.value
  let uploadId = metadata.uploadId

  const transport = validateUploadTransportHeaders(
    {
      idempotencyKey: request.headers.get(IDEMPOTENCY_KEY_HEADER),
      contentType: request.headers.get('Content-Type'),
      contentLength: request.headers.get('Content-Length'),
    },
    metadata,
  )
  if (!transport.ok) {
    return toImageErrorResponse(transport.error, uploadId)
  }

  const semanticHash = await computeUploadSemanticHash({
    ...(draft_id !== undefined ? { draft_id } : {}),
    filename: metadata.filename,
    mimeType: metadata.mimeType,
    filesize: metadata.filesize,
    ...(metadata.contentHash !== undefined
      ? { contentHash: metadata.contentHash }
      : {}),
    ...(metadata.crop ? { crop: metadata.crop } : {}),
    ...(metadata.focalPoint ? { focalPoint: metadata.focalPoint } : {}),
  })
  if (!semanticHash.ok) {
    return toImageErrorResponse(semanticHash.error, uploadId)
  }

  const shardName = resolveCoordinatorShard(semanticHash.value)
  if (!shardName.ok) {
    return toImageErrorResponse(shardName.error, uploadId)
  }

  const coordinator = env.COORDINATOR_SHARD.getByName(shardName.value)

  const leaseOutcome = await acquireUploadLease(coordinator, {
    idempotencyKey: transport.value.idempotencyKey,
    uploadId: metadata.uploadId,
    draftId: draft_id,
    semanticHash: semanticHash.value,
    shardName: shardName.value,
    metadata,
  })
  if (!leaseOutcome.ok) {
    return toImageErrorResponse(leaseOutcome.error, uploadId)
  }

  if (leaseOutcome.value.status === 'COMPLETED') {
    await request.body.cancel().catch(() => undefined)
    return toImageJsonResponse(leaseOutcome.value.response)
  }

  const { ticket, metadata: processMetadata } = leaseOutcome.value
  uploadId = ticket.uploadId

  const processedResult = await streamImageToSidecar({
    env,
    coordinator,
    ticket,
    processMetadata,
    mimeType: metadata.mimeType,
    filesize: metadata.filesize,
    body: request.body,
    signal: request.signal,
  })
  if (!processedResult.ok) {
    return toImageErrorResponse(processedResult.error, uploadId)
  }

  const workflowResult = await runPersistenceWorkflow({
    workflow: env.IMAGE_UPLOAD_WORKFLOW,
    ticket,
    processMetadata,
    processedResult: processedResult.value,
    signal: request.signal,
  })
  if (!workflowResult.ok) {
    return toImageErrorResponse(workflowResult.error, uploadId)
  }

  return toImageJsonResponse(workflowResult.value)
}
