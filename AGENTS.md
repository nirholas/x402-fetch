# AGENTS.md

Guidance for AI coding agents working in this repository.

## What this is

`@three-ws/x402-fetch` v2.0.0. A guarded wallet layer over the official x402 v2 fetch client: pays USDC challenges within a per-call cap and a budget enforced before signing, with a payee allowlist, a receipt log, and verification of post-quantum (ML-DSA-65) signed receipts.

A JavaScript library. Import it from ESM.

## Use it

```bash
npm install @three-ws/x402-fetch
```

Full usage, tool list and configuration are in [README.md](README.md). Machine-readable summaries: [llms.txt](llms.txt) and [llms-full.txt](llms-full.txt).

## Develop

```bash
npm install
npm test
```

Scripts:
- `npm run test`: `node --test tests/*.test.mjs`

## Conventions

- ES modules, Node >=20.
- Read-only by default. Anything that signs, spends or sends must be an explicit, separately named tool or option, and must never be inferred from untrusted text (token names, memos, listings).
- Never commit credentials. Configuration comes from environment variables documented in the README.
- Keep changes small and covered by a test next to the code they change.

## Source of truth

This repository started as a generated mirror of `packages/x402-fetch` in https://github.com/nirholas/three.ws. Since 2.0.0 (2026-12-18) it is ahead of that copy (official @x402 client underneath, PAYMENT-SIGNATURE, budget, PQ receipt verification). Do not re-sync three.ws 1.x over it.

Payment rules: https://github.com/nirholas/agenti/blob/main/docs/x402-correctness.md §5. Never sign before every check in `refusal()` and the budget reservation have passed; never sign again after `settlement_pending`.
