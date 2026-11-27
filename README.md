npx skills add https://github.com/cloudflare/skills

```bash
ln -s apps/worker/.agents/
ln -s apps/worker/AGENTS.md
```

## Image uploads

**Ephemeral In-Flight Lease** kết hợp D1 làm **Single Source of Truth (SSOT)** (hay State-by-Existence Lease Table).

```bash
pnpm install --frozen-lockfile
pnpm --config.verify-deps-before-run=false --filter shared run test
```
