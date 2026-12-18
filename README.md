# @three-ws/x402-fetch

<!-- three.ws:badges -->
[![GitHub stars](https://img.shields.io/github/stars/nirholas/x402-fetch?style=flat&logo=github)](https://github.com/nirholas/x402-fetch/stargazers) [![License](https://img.shields.io/github/license/nirholas/x402-fetch?style=flat)](https://github.com/nirholas/x402-fetch/blob/HEAD/LICENSE) [![Last commit](https://img.shields.io/github/last-commit/nirholas/x402-fetch?style=flat)](https://github.com/nirholas/x402-fetch/commits) [![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat)](https://github.com/nirholas/x402-fetch/pulls) [![AI agent friendly](https://img.shields.io/badge/AI%20agents-AGENTS.md%20%2B%20llms.txt-6d5dfc?style=flat)](https://github.com/nirholas/x402-fetch/blob/HEAD/AGENTS.md)
<!-- /three.ws:badges -->


A guarded wallet for [x402](https://x402.org) v2: a `fetch` that pays `402 Payment
Required` challenges with USDC, but only within limits you set, and keeps a
receipt for every payment it signs.

```bash
npm install @three-ws/x402-fetch
```

## What it is, and what it adds

The payment itself is made by the **official** x402 client: `@x402/fetch`'s
`wrapFetchWithPayment`, `@x402/core`'s `x402Client` and `@x402/evm`'s `exact`
scheme (EIP-3009 `transferWithAuthorization`, `PAYMENT-SIGNATURE` header,
random 32-byte nonce, EIP-712 domain read from the challenge). If you only need
that, use `@x402/fetch` directly. This package adds the controls an agent or app
needs before letting code spend:

| | `@x402/fetch` | `@three-ws/x402-fetch` |
|---|---|---|
| Per-payment cap | yes (`$1` default) | yes (`maxPaymentUsd`, default `$0.10`) |
| Cumulative budget (per process or rolling window) | no | yes (default `$1`), reserved atomically before signing |
| Assets | SDK default-asset table | native USDC only, at pinned addresses, and the challenge's EIP-712 `name`/`version` must match the token's real domain |
| Payee allowlist | no | `allowedPayees` |
| Veto hook before signing | no | `onPayment` (return `false`) |
| Long-lived authorizations | allowed | `maxTimeoutSeconds` above 300 refused |
| `settlement_pending` | returns the 402 | throws `X402SettlementPendingError` with the tx hash; never signs again |
| Receipt log | no | every signed payment, with the settlement result |
| Signed receipts (offer-receipt) | no | verifies ML-DSA-65 and ML-DSA-65 + Ed25519 JWS receipts (post-quantum), by pinned key or did:web |
| Wallet forms | viem signer | private key, EIP-1193 provider (`window.ethereum`), viem account or WalletClient |

## Quick start

```js
import { withX402 } from '@three-ws/x402-fetch';

const pay = withX402(process.env.BUYER_KEY, {   // or window.ethereum, or a viem account
  maxPaymentUsd: 0.05,                           // per call
  budget: { maxUsd: 2, periodMs: 86_400_000 },   // per rolling day
  networks: ['eip155:8453'],                     // Base only
});

const res = await pay('https://api.example.com/report');
console.log(await res.json(), pay.receipts.at(-1));
```

Checks run in this order before anything is signed: network allowed and USDC
pinned for it, EIP-712 domain matches, amount and timeout sane, payee allowed,
`maxPaymentUsd`, `onPayment`, budget reservation. A refusal throws `X402Error`
and the wallet is never asked to sign.

## Options

| Option | Default | |
|---|---|---|
| `maxPaymentUsd` | `0.10` | Refuse a single payment above this. |
| `budget` | `{ maxUsd: 1 }` | Cumulative cap for this wrapper. `periodMs` makes it a rolling window. Pass a shared `createBudget()` to share one budget between wrappers. Every **signed** payment counts, even if the seller then fails to settle, so a seller cannot reset your budget by answering 402. |
| `networks` | all of `PINNED_USDC` | Base, Arbitrum, Ethereum, Optimism mainnets and Base Sepolia. |
| `network` | `eip155:8453` | Preferred network when several are offered. |
| `allowedPayees` | any | Only pay these `payTo` addresses. |
| `maxTimeoutSeconds` | `300` | Refuse challenges that want a longer-lived authorization. |
| `onPayment(info)` | — | `{ amount, atomic, asset, network, to, requestUrl }` before signing; return `false` to refuse. |
| `timeout` | `15000` | ms to wait for the wallet to sign. |
| `receipts` | — | `{ trustedKeys: { [kid]: { publicKey, edPublicKey? } }, resolveKey, didWeb, maxAgeSeconds, require }`. |
| `receiptStore` | in memory | `{ append(entry) }`, e.g. to write JSON lines. Read the default with `pay.receipts`. |

## Errors

All refusals and failures are `X402Error` with a stable `code`:

| `code` | Meaning | Money moved? |
|---|---|---|
| `no_acceptable_requirement` | Nothing offered passes your policy (asset, network, domain, payee, timeout). | No |
| `payment_refused` | Cap, budget or `onPayment` refused; or the wallet declined. | No |
| `payment_rejected` | You signed, the seller answered 402 again. `err.settlement` has its `PAYMENT-RESPONSE`. | Usually not; check `err.settlement` |
| `settlement_pending` (`X402SettlementPendingError`) | The seller broadcast but has not confirmed. `err.transaction` is the hash. **Do not pay again**; watch the transaction. | Probably |
| `receipt_unverified` | With `receipts.require`: you paid, but the seller's signed receipt is missing or does not verify. `err.response` holds the paid response. | Yes |

## Signed receipts (post-quantum)

Sellers using [`@three-ws/x402-server`](https://github.com/nirholas/x402-server)
can sign every receipt with ML-DSA-65 (FIPS 204), optionally hybrid with
Ed25519, using the x402 `offer-receipt` extension. This client checks the
signature, that the key is one you trust for that `kid` (or, with `didWeb: true`,
that it is published at `https://<resource host>/.well-known/did.json`), and
that the receipt names the URL host you called, the network you paid on, your
address, and a recent `issuedAt`. The result is in `pay.receipts[i].receipt` and
`getPaymentReceipt(res).offerReceipt`.

A verified receipt is evidence the seller acknowledged your payment, and it
stays unforgeable if secp256k1 and Ed25519 are broken. **Your payment itself is
not post-quantum**: USDC authorizations are secp256k1 ECDSA signatures.

## Wallet forms

```js
withX402('0x…private key');                  // Node; viem signs
withX402(window.ethereum);                    // browser; eth_signTypedData_v4
withX402(privateKeyToAccount(key));           // viem LocalAccount
withX402(walletClient);                       // viem WalletClient with an account
withX402(fetch, { wallet, ...options });      // custom base fetch
wrapFetchWithPayment(fetch, wallet, options); // fetch-first alias
```

Keys belong in the environment or a keystore, never in code or logs.

## What it does not do

- Solana, Permit2 and the `upto`/`batch-settlement` schemes are not offered
  here (EVM `exact` with EIP-3009 only). Use `@x402/fetch` with the relevant
  scheme if you need them.
- x402 v1 sellers (`X-PAYMENT`) are not supported.
- It cannot judge what a seller returns for your money. Keep caps small.

## Upgrading from 1.x

1.x signed with an inlined secp256k1 implementation and sent the payment in the
v1 `X-PAYMENT` header, which official x402 v2 sellers ignore, so it could not
pay them. 2.0 sends `PAYMENT-SIGNATURE` through the official client, ships as
ESM only (Node 22.20+ can `require()` it), adds the default `$1` budget, and
throws `X402Error` subclasses. `onPayment` can now veto.

## Tests

```bash
npm test             # 24 tests, offline: a real x402-server seller and the official
                     # facilitator over a simulated Base USDC ledger, real signatures
LIVE_RPC=1 npm test  # + read every pinned USDC name/version from its chain
```

## Examples

[`examples/discover.mjs`](./examples/discover.mjs) prints a live 402 challenge
without paying. [`examples/paid-call.mjs`](./examples/paid-call.mjs) makes a real
$0.001 payment on Base (needs a funded key).

## License

Apache-2.0. See [LICENSE](./LICENSE).

<!-- three.ws:growth -->
## Support the project

If x402-fetch saves you time, **[star it on GitHub](https://github.com/nirholas/x402-fetch)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-fetch%3A%20Drop-in%20fetch%20wrapper%20that%20automatically%20pays%20x402%20payment%20challenges%20with%20USDC%20on%20Base&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-fetch) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-fetch%3A%20Drop-in%20fetch%20wrapper%20that%20automatically%20pays%20x402%20payment%20challenges%20with%20USDC%20on%20Base%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-fetch) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-fetch) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-fetch&t=x402-fetch%3A%20Drop-in%20fetch%20wrapper%20that%20automatically%20pays%20x402%20payment%20challenges%20with%20USDC%20on%20Base) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-fetch&title=x402-fetch%3A%20Drop-in%20fetch%20wrapper%20that%20automatically%20pays%20x402%20payment%20challenges%20with%20USDC%20on%20Base)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-fetch` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-fetch/issues) or [start a discussion](https://github.com/nirholas/x402-fetch/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-fetch)](https://github.com/nirholas/x402-fetch/graphs/contributors)

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-fetch&type=Date)](https://www.star-history.com/#nirholas/x402-fetch&Date)

<!-- /three.ws:growth -->

<!-- three.ws:ecosystem -->
## Part of three.ws

[three.ws](https://three.ws) is a platform for 3D AI agents with Solana wallets: avatars, a skill marketplace, x402 payments and more than seventy MCP servers. `@three-ws/x402-fetch` is one package from it.

- Documentation site: https://nirholas.github.io/x402-fetch/
- npm: https://www.npmjs.com/package/@three-ws/x402-fetch
- Upstream: https://github.com/nirholas/three.ws `packages/x402-fetch` (1.x). Since 2.0.0 this repository is ahead of it; it is no longer a byte-for-byte mirror.
- Agent-readable summary: [llms.txt](./llms.txt) and [AGENTS.md](./AGENTS.md)
- Issues and ideas: https://github.com/nirholas/x402-fetch/issues
<!-- /three.ws:ecosystem -->
