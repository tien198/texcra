import type { WorkflowStepConfig } from 'cloudflare:workers'

export const STEP_TIMEOUT_MS = 15_000
export const RETRY_DELAY_MS = 1_000

const policy = (limit: number) =>
  ({
    retries: { limit, delay: RETRY_DELAY_MS, backoff: 'exponential' },
    timeout: STEP_TIMEOUT_MS,
  }) as const satisfies WorkflowStepConfig

/** Retry and timeout policy per saga step; shared between WorkflowStep.do and LEASE_TTL_MS so both never drift. */
export const SAGA_STEP_POLICY = {
  verifyR2Objects: policy(2),
  persistD1Metadata: policy(3),
  finalizeLease: policy(3),
  compensate: policy(3),
} as const

/** Compute worst-case duration for one step when every attempt times out with exponential backoff between retries. */
export function stepWorstCaseMs({
  retries,
  timeout,
}: ReturnType<typeof policy>): number {
  return (
    // geometric series sum of delays (exponential backoff): d * (2^n - 1) / (2 - 1) = d * (2^n - 1)
    (retries.limit + 1) * timeout + retries.delay * (2 ** retries.limit - 1)
  )
}

/** Upper bound across all saga steps, including compensation (48s + 67s + 67s + 67s = 249s). */
export const SAGA_WORST_CASE_MS = Object.values(SAGA_STEP_POLICY).reduce(
  (total, step) => total + stepWorstCaseMs(step),
  0,
)
