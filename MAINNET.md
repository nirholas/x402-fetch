# Going live on mainnet

`@three-ws/x402-fetch` is a buyer library; it holds no service of its own. Going
live means a buyer with a funded wallet paying a real seller. Not done yet: the
first real payment waits for the owner's OK and should be recorded below.

## Needs

| Item | Value |
|---|---|
| Buyer key | `BUYER_KEY`: a fresh EVM key used only for this, from a keystore or env, never in code. |
| Funding | About $1 of native USDC on Base (`0x8335…2913`). No ETH needed: the seller's facilitator pays gas. |
| Limits | `maxPaymentUsd` and `budget.maxUsd` set to what the owner is willing to lose. |
| Seller | Any x402 v2 seller on Base, e.g. a `@three-ws/x402-server` deployment or `https://three.ws/api/x402/market-global` ($0.001). |

## First real payment (after the owner's OK)

```bash
PRIVATE_KEY=0x… node examples/paid-call.mjs
```

Check the printed transaction on basescan, and that `pay.receipts` holds one
entry with `settlement.success: true`. If the seller signs receipts, also check
`receipt.verified`.

## Record

| Date | Seller | Tx | Notes |
|---|---|---|---|
| | | | |
