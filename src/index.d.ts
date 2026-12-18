// Type definitions for @three-ws/x402-fetch 2.x

export interface EIP1193Provider {
	request(args: { method: string; params?: unknown[] | object }): Promise<unknown>;
}
export interface TypedDataSigner {
	address?: string;
	account?: { address: string };
	signTypedData(typedData: unknown): Promise<string>;
}
/** A 0x private key, an EIP-1193 provider, or a signer such as a viem account. */
export type Wallet = string | Uint8Array | EIP1193Provider | TypedDataSigner;

export interface X402PaymentInfo {
	/** USD (USDC) about to be authorized. */
	amount: number;
	/** The same amount in atomic units. */
	atomic: string;
	asset: string;
	network: string;
	/** Payee (payTo). */
	to: string;
	requestUrl: string;
}

export interface Budget {
	reserve(atomic: bigint): number | null;
	release(token: number): void;
	spentUsd(): number;
	readonly capUsd: number;
}

export interface ReceiptKeys { publicKey: Uint8Array; edPublicKey?: Uint8Array }

export interface OfferReceiptCheck {
	verified: boolean;
	reason?: string;
	alg?: string;
	kid?: string;
	payload?: { version: number; network: string; resourceUrl: string; payer: string; issuedAt: number; transaction?: string };
}

export interface ReceiptEntry {
	at: string;
	url: string;
	network: string;
	asset: string;
	amount: string;
	payTo: string;
	payer: string;
	status: number;
	settlement: { success: boolean; transaction?: string; network?: string; errorReason?: string } | null;
	receipt: OfferReceiptCheck | null;
}

export interface X402Options {
	/** Refuse any single payment above this many USD. Default 0.10. */
	maxPaymentUsd?: number;
	/** Cumulative cap. Default { maxUsd: 1 } for the life of the wrapper; periodMs makes it a rolling window. */
	budget?: { maxUsd?: number; periodMs?: number } | Budget;
	/** CAIP-2 networks you will pay on. Default: every network in PINNED_USDC. */
	networks?: string[];
	/** Preferred network when several are offered. Default eip155:8453 (Base). */
	network?: string;
	preferNetwork?: string;
	/** Only pay these payTo addresses. */
	allowedPayees?: string[];
	/** Refuse requirements whose maxTimeoutSeconds exceeds this. Default 300. */
	maxTimeoutSeconds?: number;
	/** Called before signing; return false to refuse. */
	onPayment?: (info: X402PaymentInfo) => boolean | void | Promise<boolean | void>;
	/** ms to wait for the wallet to sign. Default 15000. */
	timeout?: number;
	/** Signed-receipt verification (offer-receipt extension). */
	receipts?: {
		trustedKeys?: Record<string, ReceiptKeys>;
		resolveKey?: (kid: string) => ReceiptKeys | null | Promise<ReceiptKeys | null>;
		/** Resolve did:web kids from https://<host>/.well-known/did.json. */
		didWeb?: boolean;
		/** Accepted |now − issuedAt| in seconds. Default 300. */
		maxAgeSeconds?: number;
		/** Throw receipt_unverified (after paying) when a receipt is missing or bad. */
		require?: boolean;
	};
	/** Where to log signed payments. Default: in memory, readable as paidFetch.receipts. */
	receiptStore?: { append(entry: ReceiptEntry): void | Promise<void>; readonly entries?: ReceiptEntry[] };
}

export type PaidFetch = typeof fetch & { readonly receipts: ReceiptEntry[]; budget: Budget };

export function withX402(wallet: Wallet, options?: X402Options): PaidFetch;
export function withX402(baseFetch: typeof fetch, wallet: Wallet | ({ wallet: Wallet } & X402Options)): PaidFetch;
export function wrapFetchWithPayment(fetchFn: typeof fetch, wallet: Wallet, options?: X402Options): PaidFetch;

export declare class X402Error extends Error {
	code: 'no_acceptable_requirement' | 'payment_refused' | 'payment_failed' | 'payment_rejected' | 'settlement_pending' | 'receipt_unverified' | string;
	settlement?: Record<string, unknown>;
	response?: Response;
	requirement?: Record<string, unknown>;
}
export declare class X402SettlementPendingError extends X402Error {
	transaction?: string;
}

export interface X402PaymentReceipt {
	success?: boolean;
	transaction?: string;
	network?: string;
	payer?: string;
	errorReason?: string;
	extensions?: Record<string, unknown>;
	offerReceipt?: OfferReceiptCheck;
	[key: string]: unknown;
}
export function getPaymentReceipt(response: Response): X402PaymentReceipt | null;

export declare const PINNED_USDC: Readonly<Record<string, { address: string; name: string; version: string }>>;
export function createBudget(opts?: { maxUsd?: number; periodMs?: number | null; now?: () => number }): Budget;
export function createMemoryReceiptStore(): { append(e: ReceiptEntry): void; readonly entries: ReceiptEntry[] };
export function privateKeyToWallet(pk: string | Uint8Array): { address: `0x${string}`; signTypedData(td: unknown): Promise<`0x${string}`> };
export function adaptWallet(wallet: Wallet): Promise<{ address: `0x${string}`; signTypedData(td: unknown): Promise<`0x${string}`> }>;

export declare const ALG_ML_DSA_65: 'ML-DSA-65';
export declare const ALG_HYBRID: 'ML-DSA-65+Ed25519';
export function verifyPqJws(jws: string, keys: ReceiptKeys): { header: { alg: string; kid: string }; payload: Record<string, unknown> };
export function decodeJws(jws: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: Uint8Array; signature: Uint8Array };
export function verifyOfferReceipt(
	receipt: unknown,
	ctx: { url: string; network: string; payer: string; resolveKey: (kid: string) => ReceiptKeys | null | Promise<ReceiptKeys | null>; maxAgeSeconds?: number; nowSeconds?: number },
): Promise<OfferReceiptCheck>;
export function didWebResolver(opts?: { fetch?: typeof fetch }): (kid: string) => Promise<(ReceiptKeys & { didWeb: true }) | null>;

export default withX402;
