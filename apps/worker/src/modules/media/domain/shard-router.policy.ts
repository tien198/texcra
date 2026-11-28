import { invalidInputError } from './media.errors'
import type { MediaDomainError } from './media.errors'
import type { ShardConfig } from './media.types'
import { err, ok } from './result'
import type { Result } from './result'

const HEX_PREFIX_PATTERN = /^[0-9a-fA-F]{8,}$/

export const DEFAULT_SHARD_CONFIG = {
  shardCount: 5,
  prefix: 'coordinator-shard',
} as const satisfies ShardConfig

export function parseShardConfig(
  shardCount: number = DEFAULT_SHARD_CONFIG.shardCount,
  prefix: string = DEFAULT_SHARD_CONFIG.prefix,
): Result<ShardConfig, MediaDomainError> {
  if (!Number.isSafeInteger(shardCount) || shardCount <= 0) {
    return err(invalidInputError('shardCount must be a positive safe integer.'))
  }
  if (prefix.trim().length === 0) {
    return err(invalidInputError('prefix must be a non-empty string.'))
  }
  return ok({ shardCount, prefix })
}

export function resolveCoordinatorShard(
  semanticHash: string,
  config: ShardConfig = DEFAULT_SHARD_CONFIG,
): Result<string, MediaDomainError> {
  const validatedConfig = parseShardConfig(config.shardCount, config.prefix)
  if (!validatedConfig.ok) {
    return validatedConfig
  }

  const normalized = semanticHash.trim()
  if (!HEX_PREFIX_PATTERN.test(normalized)) {
    return err(
      invalidInputError(
        'semanticHash must be a valid hex string of at least 8 characters.',
      ),
    )
  }

  const head = Number.parseInt(normalized.slice(0, 8), 16) >>> 0
  const shardIndex = head % validatedConfig.value.shardCount
  return ok(`${validatedConfig.value.prefix}-${shardIndex}`)
}
