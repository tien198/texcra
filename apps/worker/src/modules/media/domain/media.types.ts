import type {
  CropData,
  FocalPoint,
  ImageMimeType,
  ProcessImageResult,
  UploadImageResponse,
  UploadMetadata,
} from 'shared/image-processing'
import type { MediaDomainError } from './media.errors'
import type { Result } from './result'

declare const MEDIA_PUBLIC_ORIGIN_BRAND: unique symbol

export interface MediaPublicOrigin {
  readonly [MEDIA_PUBLIC_ORIGIN_BRAND]: true
  readonly origin: string
  readonly normalizedBaseHref: string
  readonly normalizedPathPrefix: string
}

export type SemanticHash = string & { readonly __brand: 'SemanticHash' }

export interface SemanticUploadPayload {
  readonly draft_id?: string
  readonly filename: string
  readonly mimeType: ImageMimeType
  readonly filesize: number
  readonly contentHash?: string
  readonly crop?: CropData
  readonly focalPoint?: FocalPoint
}

export interface ShardConfig {
  readonly shardCount: number
  readonly prefix: string
}

export interface SidecarNodeState {
  readonly nodeId: string
  readonly activeLoad: number
  readonly maxCapacity: number
  readonly isWarm: boolean
}

export interface IncomingUploadMetadata {
  readonly metadata: UploadMetadata
  readonly draft_id?: string
}

export interface UploadTransportHeaderInput {
  readonly idempotencyKey?: string | null
  readonly contentType?: string | null
  readonly contentLength?: string | null
}

export type RankSidecarNodesFn = (
  nodes: readonly SidecarNodeState[],
  weight?: number,
) => Result<SidecarNodeState[], MediaDomainError>

export type PersistMediaFn = (
  result: ProcessImageResult,
) => Promise<Result<UploadImageResponse, MediaDomainError>>

export type FindMediaByFilenameFn = (
  filename: string,
  uploadId: string,
) => Promise<Result<UploadImageResponse | null, MediaDomainError>>

export interface MediaPersistence {
  readonly persist: PersistMediaFn
  readonly findByOriginalFilename: FindMediaByFilenameFn
}
