// Type definitions for @three-ws/x402-fetch/wallet
export function privateKeyToWallet(pk: string | Uint8Array): { address: `0x${string}`; signTypedData(td: unknown): Promise<`0x${string}`> };
export function adaptWallet(wallet: unknown): Promise<{ address: `0x${string}`; signTypedData(td: unknown): Promise<`0x${string}`> }>;
