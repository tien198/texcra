import { IMAGE_PROCESSING_LIMITS } from 'shared/image-processing'
import { SAGA_WORST_CASE_MS } from '#/cloudflare/workflows/image-upload.policy'

export const SHARED_SIDECAR_POOL_NAMES = [
  'container-sidecar-0',
  'container-sidecar-1',
  'container-sidecar-2',
  'container-sidecar-3',
  'container-sidecar-4',
] as const

const SIDECAR_PHASE_MS =
  IMAGE_PROCESSING_LIMITS.startupMs + IMAGE_PROCESSING_LIMITS.processingMs
// Slack for workflow scheduling and RPC latency between phases.
const LEASE_SAFETY_MARGIN_MS = 30_000

/** A lease must outlive the longest possible attempt (150s + 249s + 30s = 429s) so an expired lease guarantees no attempt is still running. */
export const LEASE_TTL_MS =
  SIDECAR_PHASE_MS + SAGA_WORST_CASE_MS + LEASE_SAFETY_MARGIN_MS
