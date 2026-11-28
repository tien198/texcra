import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canonicalizeRfc8785,
  computeUploadSemanticHash,
  parseShardConfig,
  rankSidecarNodesFillFirst,
  resolveCoordinatorShard,
} from '../src/modules/media'
import type { SidecarNodeState } from '../src/modules/media'

test('canonicalizeRfc8785 canonicalizes keys in UTF-16 code unit order, normalizes -0, and rejects invalid values', () => {
  const canonical = canonicalizeRfc8785({
    z: 1,
    a: -0,
    nested: {
      b: true,
      a: null,
      ignored: undefined,
    },
    list: [1, undefined, 'x'],
  })

  assert.equal(canonical.ok, true)
  assert.equal(
    canonical.value,
    '{"a":0,"list":[1,null,"x"],"nested":{"a":null,"b":true},"z":1}',
  )

  const nanResult = canonicalizeRfc8785(Number.NaN)
  assert.equal(nanResult.ok, false)
  assert.equal(nanResult.error.code, 'INVALID_INPUT')

  const infResult = canonicalizeRfc8785(Number.POSITIVE_INFINITY)
  assert.equal(infResult.ok, false)
  assert.equal(infResult.error.code, 'INVALID_INPUT')

  const undefinedResult = canonicalizeRfc8785(undefined)
  assert.equal(undefinedResult.ok, false)
  assert.equal(undefinedResult.error.code, 'INVALID_INPUT')
})

test('computeUploadSemanticHash produces identical SHA-256 semantic hashes regardless of property insertion order and distinguishes draft_id', async () => {
  const hashA = await computeUploadSemanticHash({
    draft_id: 'draft-100',
    filename: 'hero.png',
    mimeType: 'image/png',
    filesize: 4096,
    crop: { x: 10, y: 20, width: 50, height: 50, unit: '%', rotation: 0 },
    focalPoint: { x: 50, y: 50 },
  })

  const hashB = await computeUploadSemanticHash({
    focalPoint: { y: 50, x: 50 },
    filesize: 4096,
    mimeType: 'image/png',
    filename: 'hero.png',
    draft_id: 'draft-100',
    crop: { unit: '%', width: 50, height: 50, y: 20, x: 10, rotation: 0 },
  })

  const hashNoDraft = await computeUploadSemanticHash({
    filename: 'hero.png',
    mimeType: 'image/png',
    filesize: 4096,
    crop: { x: 10, y: 20, width: 50, height: 50, unit: '%', rotation: 0 },
    focalPoint: { x: 50, y: 50 },
  })

  const hashDifferentDraft = await computeUploadSemanticHash({
    draft_id: 'draft-200',
    filename: 'hero.png',
    mimeType: 'image/png',
    filesize: 4096,
    crop: { x: 10, y: 20, width: 50, height: 50, unit: '%', rotation: 0 },
    focalPoint: { x: 50, y: 50 },
  })

  assert.equal(hashA.ok, true)
  assert.equal(hashB.ok, true)
  assert.equal(hashNoDraft.ok, true)
  assert.equal(hashDifferentDraft.ok, true)
  assert.match(hashA.value, /^[0-9a-f]{64}$/)
  assert.equal(hashA.value, hashB.value)
  assert.notEqual(hashA.value, hashDifferentDraft.value)
  assert.notEqual(hashA.value, hashNoDraft.value)
})

test('computeUploadSemanticHash produces distinct hashes for different contentHash values even with identical filename, mimeType, and filesize', async () => {
  const hashA = await computeUploadSemanticHash({
    filename: 'identical.png',
    mimeType: 'image/png',
    filesize: 1024,
    contentHash: '11'.repeat(32),
  })

  const hashB = await computeUploadSemanticHash({
    filename: 'identical.png',
    mimeType: 'image/png',
    filesize: 1024,
    contentHash: '22'.repeat(32),
  })

  const hashNoContentHash = await computeUploadSemanticHash({
    filename: 'identical.png',
    mimeType: 'image/png',
    filesize: 1024,
  })

  assert.equal(hashA.ok, true)
  assert.equal(hashB.ok, true)
  assert.equal(hashNoContentHash.ok, true)
  assert.match(hashA.value, /^[0-9a-f]{64}$/)
  assert.match(hashB.value, /^[0-9a-f]{64}$/)
  assert.notEqual(hashA.value, hashB.value)
  assert.notEqual(hashA.value, hashNoContentHash.value)
})

test('parseShardConfig and resolveCoordinatorShard deterministically route SHA-256 hashes across coordinator shards', () => {
  const config = parseShardConfig(5, 'coordinator-shard')
  assert.equal(config.ok, true)

  const hash0 = '00000005' + 'a'.repeat(56) // 5 % 5 === 0
  const hash3 = '00000008' + 'b'.repeat(56) // 8 % 5 === 3

  const shard0 = resolveCoordinatorShard(hash0, config.value)
  const shard3 = resolveCoordinatorShard(hash3, config.value)
  assert.equal(shard0.ok, true)
  assert.equal(shard3.ok, true)
  assert.equal(shard0.value, 'coordinator-shard-0')
  assert.equal(shard3.value, 'coordinator-shard-3')

  const invalidHash = resolveCoordinatorShard('not-a-hex-hash', config.value)
  assert.equal(invalidHash.ok, false)
  assert.equal(invalidHash.error.code, 'INVALID_INPUT')

  const invalidCount = parseShardConfig(0)
  assert.equal(invalidCount.ok, false)
  assert.equal(invalidCount.error.code, 'INVALID_INPUT')

  const invalidPrefix = parseShardConfig(5, '   ')
  assert.equal(invalidPrefix.ok, false)
  assert.equal(invalidPrefix.error.code, 'INVALID_INPUT')
})

test('rankSidecarNodesFillFirst prioritizes warm nodes, highest activeLoad, then nodeId', () => {
  const pool: SidecarNodeState[] = [
    {
      nodeId: 'container-sidecar-0',
      activeLoad: 1,
      maxCapacity: 1,
      isWarm: true,
    }, // Full
    {
      nodeId: 'container-sidecar-1',
      activeLoad: 0,
      maxCapacity: 1,
      isWarm: false,
    }, // Cold idle
    {
      nodeId: 'container-sidecar-2',
      activeLoad: 0,
      maxCapacity: 1,
      isWarm: true,
    }, // Warm idle
    {
      nodeId: 'container-sidecar-3',
      activeLoad: 0,
      maxCapacity: 1,
      isWarm: true,
    }, // Warm idle (higher index)
    {
      nodeId: 'container-sidecar-4',
      activeLoad: 0,
      maxCapacity: 1,
      isWarm: false,
    }, // Cold idle
  ]

  const ranked = rankSidecarNodesFillFirst(pool, 1)
  assert.equal(ranked.ok, true)
  assert.deepEqual(
    ranked.value.map((n) => n.nodeId),
    [
      'container-sidecar-2',
      'container-sidecar-3',
      'container-sidecar-1',
      'container-sidecar-4',
    ],
  )

  // Multi-capacity fill-first verification: packs partially-filled warm bin before empty warm bin
  const multiCapPool: SidecarNodeState[] = [
    {
      nodeId: 'container-sidecar-0',
      activeLoad: 1,
      maxCapacity: 4,
      isWarm: true,
    },
    {
      nodeId: 'container-sidecar-1',
      activeLoad: 3,
      maxCapacity: 4,
      isWarm: true,
    },
    {
      nodeId: 'container-sidecar-2',
      activeLoad: 4,
      maxCapacity: 4,
      isWarm: true,
    },
  ]
  const multiRanked = rankSidecarNodesFillFirst(multiCapPool, 1)
  assert.equal(multiRanked.ok, true)
  assert.deepEqual(
    multiRanked.value.map((n) => n.nodeId),
    ['container-sidecar-1', 'container-sidecar-0'],
  )

  const invalidWeight = rankSidecarNodesFillFirst(pool, 0)
  assert.equal(invalidWeight.ok, false)
  assert.equal(invalidWeight.error.code, 'INVALID_INPUT')
})
