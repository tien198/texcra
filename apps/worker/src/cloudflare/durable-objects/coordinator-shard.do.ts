import { DurableObject } from 'cloudflare:workers'
import type { UploadImageResponse } from 'shared/image-processing'
import {
  createD1MediaPersistence,
  parseMediaPublicOrigin,
  rankSidecarNodesFillFirst,
  unwrapOrThrow,
} from '#/modules/media'
import type { MediaPersistence } from '#/modules/media'
import {
  acquireCoordinatorLease,
  completeCoordinatorLease,
  expireLeases,
  failCoordinatorLease,
} from './coordinator-shard.functions'
import { CoordinatorShardStorage } from './coordinator-shard.storage'
import { SHARED_SIDECAR_POOL_NAMES } from './coordinator-shard.constants'
import type {
  AcquireLeaseInput,
  AcquireLeaseResult,
  CoordinatorLeaseDeps,
} from './coordinator-shard.types'

export {
  type AcquireLeaseInput,
  type AcquireLeaseResult,
  type IdempotencyRow,
  type LeaseTicket,
  type SidecarPoolRow,
} from './coordinator-shard.types'
export {
  LEASE_TTL_MS,
  SHARED_SIDECAR_POOL_NAMES,
} from './coordinator-shard.constants'
export {
  deriveUploadId,
  expireLeases,
  sameDomainMetadata,
  UPLOAD_ID_UUID_NAMESPACE,
} from './coordinator-shard.functions'
export { CoordinatorShardStorage } from './coordinator-shard.storage'

export class CoordinatorShardDO extends DurableObject<Env> {
  private readonly storage: CoordinatorShardStorage
  private readonly deps: CoordinatorLeaseDeps
  private mediaPersistence?: MediaPersistence

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.storage = new CoordinatorShardStorage(ctx.storage.sql)
    this.storage.initSchema(SHARED_SIDECAR_POOL_NAMES)
    this.deps = {
      storage: this.storage,
      rankNodes: rankSidecarNodesFillFirst,
      getMediaPersistence: () => this.getMediaPersistence(),
      sidecarNamespace: this.env.CONTAINER_SIDECAR,
      scheduleNextExpiryAlarm: () => this.scheduleNextExpiryAlarm(),
    }
  }

  public async acquireLease(
    input: AcquireLeaseInput,
  ): Promise<AcquireLeaseResult> {
    return await acquireCoordinatorLease(this.deps, input)
  }

  public async completeLease(
    ticketId: string,
    attemptId: string,
    response: UploadImageResponse,
    sidecarWarm = true,
  ): Promise<void> {
    await completeCoordinatorLease(
      this.deps,
      ticketId,
      attemptId,
      response,
      sidecarWarm,
    )
  }

  public async failLease(
    ticketId: string,
    attemptId: string,
    recoveredResponse: UploadImageResponse | null = null,
    sidecarWarm = false,
  ): Promise<void> {
    await failCoordinatorLease(
      this.deps,
      ticketId,
      attemptId,
      recoveredResponse,
      sidecarWarm,
    )
  }

  override async alarm(): Promise<void> {
    expireLeases(this.storage, Date.now())
    await this.scheduleNextExpiryAlarm()
  }

  private async scheduleNextExpiryAlarm(): Promise<void> {
    const nextExpiry = this.storage.getNextExpiryTimestamp()
    if (nextExpiry !== null) {
      await this.ctx.storage.setAlarm(nextExpiry)
    } else {
      await this.ctx.storage.deleteAlarm()
    }
  }

  private getMediaPersistence(): MediaPersistence {
    this.mediaPersistence ??= createD1MediaPersistence(
      this.env.DB,
      unwrapOrThrow(parseMediaPublicOrigin(this.env.MEDIA_PUBLIC_BASE_URL)),
    )
    return this.mediaPersistence
  }
}
