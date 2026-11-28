import { invalidInputError } from './media.errors'
import type { MediaDomainError } from './media.errors'
import type { SidecarNodeState } from './media.types'
import { err, ok } from './result'
import type { Result } from './result'

export function rankSidecarNodesFillFirst(
  nodes: readonly SidecarNodeState[],
  weight = 1,
): Result<SidecarNodeState[], MediaDomainError> {
  if (!Number.isFinite(weight) || weight <= 0) {
    return err(invalidInputError('weight must be a positive finite number.'))
  }

  const ranked = nodes
    .filter(
      (node) =>
        Number.isFinite(node.activeLoad) &&
        Number.isFinite(node.maxCapacity) &&
        node.activeLoad >= 0 &&
        node.maxCapacity > 0 &&
        node.activeLoad + weight <= node.maxCapacity,
    )
    .sort((a, b) => {
      if (a.isWarm !== b.isWarm) {
        return a.isWarm ? -1 : 1
      }
      if (b.activeLoad !== a.activeLoad) {
        return b.activeLoad - a.activeLoad
      }
      return a.nodeId.localeCompare(b.nodeId)
    })

  return ok(ranked)
}
