import { v5 as uuidv5 } from 'uuid'
import {
  createObjectKeyPlan,
  ImageProcessingError,
} from 'shared/image-processing'
import type {
  ProcessImageMetadata,
  UploadImageResponse,
  UploadMetadata,
} from 'shared/image-processing'
import { unwrapOrThrow } from '#/modules/media'
import type { MediaPersistence } from '#/modules/media'
import type { CoordinatorShardStorage } from './coordinator-shard.storage'
import { LEASE_TTL_MS } from './coordinator-shard.constants'
import type {
  AcquireLeaseInput,
  AcquireLeaseResult,
  CoordinatorLeaseDeps,
  LeaseTicket,
} from './coordinator-shard.types'

export const UPLOAD_ID_UUID_NAMESPACE = '6ba7b811-9dad-11d1-80b4-00c04fd430c8'

export function deriveUploadId(semanticHash: string): string {
  const normalized = semanticHash.trim().toLowerCase()
  // check valid SHA-256 hex digest (64 characters, lowercase)
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new ImageProcessingError(
      'INVALID_INPUT',
      'semanticHash must be a 64-character lowercase SHA-256 hex digest.',
    )
  }
  return uuidv5(normalized, UPLOAD_ID_UUID_NAMESPACE)
}

export function sameDomainMetadata(
  leftJson: string,
  right: UploadMetadata,
): boolean {
  try {
    const left = JSON.parse(leftJson) as UploadMetadata
    return (
      left.filename === right.filename &&
      left.mimeType === right.mimeType &&
      left.filesize === right.filesize &&
      (left.contentHash ?? null) === (right.contentHash ?? null) &&
      JSON.stringify(left.crop ?? null) ===
        JSON.stringify(right.crop ?? null) &&
      JSON.stringify(left.focalPoint ?? null) ===
        JSON.stringify(right.focalPoint ?? null)
    )
  } catch {
    return false
  }
}

/**
 * TTL sweeper (not a reconciler): deletes leases past expires_at and frees their pool slot.
 * Safe because LEASE_TTL_MS >= the longest possible attempt (sidecar + saga incl. retries),
 * so an expired lease can no longer have a running attempt.
 */
export function expireLeases(
  storage: CoordinatorShardStorage,
  now: number,
): void {
  const expired = storage.findExpiredLeases(now)

  for (const row of expired) {
    const ticket = row.ticket_json
      ? (JSON.parse(row.ticket_json) as LeaseTicket)
      : null
    storage.deleteByKey(row.idempotency_key)
    if (ticket) {
      storage.resetPoolNodeLoad(ticket.sidecarName, now)
    }
  }
}

export async function findCommittedInD1(
  mediaPersistence: MediaPersistence,
  metadata: ProcessImageMetadata,
  uploadId: string,
): Promise<UploadImageResponse | null> {
  const filename = metadata.objectKeys.original.split('/').at(-1)!
  const found = await mediaPersistence.findByOriginalFilename(
    filename,
    uploadId,
  )
  if (!found.ok) {
    throw new ImageProcessingError(
      'PERSISTENCE_FAILED',
      'The upload commit could not be verified.',
    )
  }
  return found.value
}

export async function acquireCoordinatorLease(
  deps: CoordinatorLeaseDeps,
  input: AcquireLeaseInput,
): Promise<AcquireLeaseResult> {
  const now = Date.now()
  expireLeases(deps.storage, now)

  const byKey = deps.storage.findByKey(input.idempotencyKey)

  if (byKey) {
    if (
      byKey.semantic_hash !== input.semanticHash ||
      !sameDomainMetadata(byKey.metadata_json, input.metadata)
    ) {
      throw new ImageProcessingError(
        'INVALID_INPUT',
        'The idempotency key was already used with different upload parameters.',
      )
    }
    throw new ImageProcessingError(
      'PROCESSOR_BUSY',
      'An identical upload is currently in progress. Retry shortly.',
    )
  }

  const byHashLeased = deps.storage.findActiveLeaseBySemanticHash(
    input.semanticHash,
    now,
  )

  if (byHashLeased) {
    throw new ImageProcessingError(
      'PROCESSOR_BUSY',
      'An identical upload is currently in progress. Retry shortly.',
    )
  }

  const uploadId = input.uploadId ?? deriveUploadId(input.semanticHash)
  const processMetadata: ProcessImageMetadata = {
    ...input.metadata,
    uploadId,
    objectKeys: createObjectKeyPlan(uploadId, input.metadata.mimeType),
  }

  const committed = await findCommittedInD1(
    deps.getMediaPersistence(),
    processMetadata,
    uploadId,
  )
  if (committed) {
    return { status: 'COMPLETED', response: committed }
  }

  const poolNodes = deps.storage.listPoolNodes()
  const ranked = unwrapOrThrow(deps.rankNodes(poolNodes, 1))
  const rankedIds = new Set(ranked.map((node) => node.nodeId))
  const fallbackNodes = poolNodes.filter((node) => !rankedIds.has(node.nodeId))
  const candidates = [...ranked, ...fallbackNodes]

  for (const candidate of candidates) {
    const ticket: LeaseTicket = {
      ticketId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      idempotencyKey: input.idempotencyKey,
      uploadId,
      ...(input.draftId !== undefined ? { draftId: input.draftId } : {}),
      semanticHash: input.semanticHash,
      shardName: input.shardName,
      sidecarName: candidate.nodeId,
      expiresAt: Date.now() + LEASE_TTL_MS,
    }
    const sidecar = deps.sidecarNamespace.getByName(candidate.nodeId)
    const reservation = await sidecar.tryReserveSlot(ticket, processMetadata)
    const updatedAt = Date.now()
    deps.storage.updatePoolNodeLoadAndWarmth(
      candidate.nodeId,
      reservation.activeLoad,
      reservation.isWarm,
      updatedAt,
    )
    if (reservation.reserved) {
      deps.storage.upsertLeasedRecord({
        idempotencyKey: input.idempotencyKey,
        semanticHash: input.semanticHash,
        uploadId,
        metadataJson: JSON.stringify(input.metadata),
        ticket,
        now: updatedAt,
      })
      await deps.scheduleNextExpiryAlarm()
      return { status: 'LEASED', ticket, metadata: processMetadata }
    }
  }

  throw new ImageProcessingError(
    'PROCESSOR_BUSY',
    'All image processing containers are currently busy. Retry shortly.',
  )
}

export async function completeCoordinatorLease(
  deps: CoordinatorLeaseDeps,
  ticketId: string,
  attemptId: string,
  _response: UploadImageResponse,
  sidecarWarm = true,
): Promise<void> {
  const now = Date.now()
  const row = deps.storage.findMatchingLeaseRow(ticketId, attemptId)
  if (row) {
    const ticket = row.ticket_json
      ? (JSON.parse(row.ticket_json) as LeaseTicket)
      : null
    deps.storage.deleteByKey(row.idempotency_key)
    if (ticket) {
      deps.storage.resetPoolNodeLoad(ticket.sidecarName, now, sidecarWarm)
    }
  }
  await deps.scheduleNextExpiryAlarm()
}

export async function failCoordinatorLease(
  deps: CoordinatorLeaseDeps,
  ticketId: string,
  attemptId: string,
  recoveredResponse: UploadImageResponse | null = null,
  sidecarWarm = false,
): Promise<void> {
  if (recoveredResponse) {
    await completeCoordinatorLease(
      deps,
      ticketId,
      attemptId,
      recoveredResponse,
      sidecarWarm,
    )
    return
  }
  const now = Date.now()
  const row = deps.storage.findMatchingLeaseRow(ticketId, attemptId)
  if (row) {
    const ticket = row.ticket_json
      ? (JSON.parse(row.ticket_json) as LeaseTicket)
      : null
    deps.storage.deleteByKey(row.idempotency_key)
    if (ticket) {
      deps.storage.resetPoolNodeLoad(ticket.sidecarName, now, sidecarWarm)
    }
  }
  await deps.scheduleNextExpiryAlarm()
}
