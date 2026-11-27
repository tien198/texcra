1. **Reusable** 'components/texcra-ui/relationship-multi-select/drawers'

2. **Fuzzy Search**

- uFuzzy: Cực kỳ nhanh, sinh ra cho tập dữ liệu cực lớn, tối ưu hóa bộ nhớ (nhanh hơn Fuse.js hàng chục lần).

3. **Refactor the redux store**
   in `/home/tien/Documents/code/texcra/src/lexical/editor-RTK/editorSlice.ts` setPostId() :43

   Make the Redux Slice tree-shakable

4. **Refactor the editor workspace**
   - split the editor workspace into smaller components apply the Redux Selection in each component to avoid unnecessary re-renders

5. Implement full **Lease Heartbeats & Renewal** so a crashed worker or sidecar frees its slot within ~45s instead of waiting 5.9 minutes:

---

## Why the TTL Is Currently Unsafe

| Phase                                              | Bounded by                                                                                               | Worst case today | Worst case after fix                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------- |
| Sidecar processing                                 | `startupMs + processingMs` deadlines in `ContainerSidecarDO`                                             | 150 s            | 150 s                                   |
| Saga steps (verify, persist, finalize, compensate) | **No `timeout` set**, so Cloudflare's default of **10 min per attempt** applies × (`limit` + 1) attempts | **hours**        | **249 s** (15 s/attempt + backoff)      |
| `LEASE_TTL_MS`                                     | `30 s + 120 s + 15 s`                                                                                    | **165 s**        | **429 s** (150 s + 249 s + 30 s margin) |

Because both `CoordinatorShardDO` and `ContainerSidecarDO` use `ticket.expiresAt` for their alarms, making `LEASE_TTL_MS` cover the entire attempt prevents:

- **Coordinator race:** `expireLeases` deleting an active lease while its saga is still running, which would allow a retry with the same deterministic `uploadId` to overwrite in-use R2 keys.
- **Sidecar race:** `ContainerSidecarDO.alarm()` firing after `verify-r2-objects` but before `persist-d1-metadata` and deleting the R2 objects right before D1 commits a row pointing to them.

---

6. **Thundering Herd** và Giải pháp Jitter (exponential backoff - workflow)
