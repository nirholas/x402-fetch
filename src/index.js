// @three-ws/x402-fetch — a guarded wallet layer over the official x402 v2 buyer.
//
// Payments are made by the official SDK: @x402/fetch's wrapFetchWithPayment,
// @x402/core's x402Client and @x402/evm's `exact` scheme (EIP-3009 USDC,
// PAYMENT-SIGNATURE header, random 32-byte nonce, validBefore from the
// requirement's maxTimeoutSeconds, EIP-712 domain from `extra`). This package
// adds what that client leaves to the caller:
//
//   - pinned assets: only native USDC at known addresses, with the known
//     EIP-712 domain, on networks you allow; anything else is refused;
//   - a per-call cap and a cumulative budget (per process or per rolling
//     window), both enforced BEFORE anything is signed, with atomic reservation;
//   - a payee allowlist and an onPayment hook that can veto a payment;
//   - settlement_pending surfaced as its own error with the tx hash (never
//     re-signed);
//   - a receipt log of every signed payment, with verification of x402
//     offer-receipt receipts signed with ML-DSA-65 (post-quantum) or the
//     ML-DSA-65 + Ed25519 hybrid from @three-ws/x402-server;
//   - wallet adapters: private key, EIP-1193 provider, viem account/client.

import { x402Client } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { wrapFetchWithPayment as sdkWrapFetch } from '@x402/fetch';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import { adaptWallet, privateKeyToWallet } from './wallet.js';
import { verifyOfferReceipt, didWebResolver } from './receipts.js';

export { privateKeyToWallet } from './wallet.js';
export { verifyOfferReceipt, verifyPqJws, didWebResolver, decodeJws, ALG_ML_DSA_65, ALG_HYBRID } from './receipts.js';

/**
 * Native USDC per network with its on-chain EIP-712 domain. Name/version were
 * read from the contracts (test/constants.live.test.mjs). Base Sepolia's USDC
 * is "USDC", the mainnets' are "USD Coin".
 */
export const PINNED_USDC = Object.freeze({
	'eip155:8453': { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', version: '2' },
	'eip155:42161': { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', name: 'USD Coin', version: '2' },
	'eip155:1': { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', name: 'USD Coin', version: '2' },
	'eip155:10': { address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', name: 'USD Coin', version: '2' },
	'eip155:84532': { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', name: 'USDC', version: '2' },
});
const USDC_DECIMALS = 6n;
const DEFAULT_MAX_PAYMENT_USD = 0.1;
const DEFAULT_BUDGET_USD = 1.0;
const DEFAULT_TIMEOUT_MS = 15_000;
const BASE = 'eip155:8453';

/** Error for every refusal or failed payment. `code` is stable. */
export class X402Error extends Error {
	constructor(message, { code = 'x402_error', cause, settlement, response, requirement } = {}) {
		super(message, cause ? { cause } : undefined);
		this.name = 'X402Error';
		this.code = code;
		if (settlement) this.settlement = settlement;
		if (response) this.response = response;
		if (requirement) this.requirement = requirement;
	}
}

/** The seller broadcast the payment but has not confirmed it. Do NOT pay again. */
export class X402SettlementPendingError extends X402Error {
	constructor(settlement, response) {
		super(`x402: settlement pending (tx ${settlement?.transaction}); do not sign again, check the transaction`, {
			code: 'settlement_pending', settlement, response,
		});
		this.name = 'X402SettlementPendingError';
		this.transaction = settlement?.transaction;
	}
}

function usdToAtomic(usd, label) {
	if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) throw new Error(`x402: ${label} must be a non-negative number of USD`);
	return BigInt(Math.round(usd * 1e6));
}
const atomicToUsd = (a) => Number(a) / 10 ** Number(USDC_DECIMALS);

/**
 * Cumulative spend budget. Reservations are synchronous, so two concurrent
 * calls cannot both pass the check. Every SIGNED payment counts, settled or
 * not: a seller that settles and then answers 402 must not reset the budget.
 */
export function createBudget({ maxUsd = DEFAULT_BUDGET_USD, periodMs = null, now = () => Date.now() } = {}) {
	const cap = usdToAtomic(maxUsd, 'budget.maxUsd');
	let entries = [];
	let id = 0;
	const prune = () => {
		if (periodMs) {
			const t = now() - periodMs;
			entries = entries.filter((e) => e.t > t);
		}
	};
	const used = () => entries.reduce((s, e) => s + e.atomic, 0n);
	return {
		reserve(atomic) {
			prune();
			if (used() + atomic > cap) return null;
			const e = { id: ++id, t: now(), atomic };
			entries.push(e);
			return e.id;
		},
		release(token) {
			entries = entries.filter((e) => e.id !== token);
		},
		spentUsd() {
			prune();
			return atomicToUsd(used());
		},
		get capUsd() {
			return atomicToUsd(cap);
		},
	};
}

/** In-memory receipt log. Pass your own `{ append(entry) }` to persist. */
export function createMemoryReceiptStore() {
	const entries = [];
	return {
		append(e) { entries.push(e); },
		get entries() { return entries.slice(); },
	};
}

const byResponse = new WeakMap();

/**
 * Decode the seller's settlement receipt (PAYMENT-RESPONSE, or v1
 * X-PAYMENT-RESPONSE). For a response that came through withX402 it also has
 * `offerReceipt`: the verification result of a signed offer-receipt receipt.
 */
export function getPaymentReceipt(response) {
	const h = response?.headers?.get?.('payment-response') || response?.headers?.get?.('x-payment-response');
	let settle = null;
	if (h) {
		try { settle = decodePaymentResponseHeader(h); } catch { settle = null; }
	}
	if (!settle || typeof settle !== 'object' || Array.isArray(settle)) return null;
	const entry = byResponse.get(response);
	return entry?.receipt ? { ...settle, offerReceipt: entry.receipt } : settle;
}

function normalizeArgs(arg1, arg2) {
	if (typeof arg1 === 'function') {
		if (arg2 && typeof arg2 === 'object' && 'wallet' in arg2) {
			const { wallet, ...options } = arg2;
			return { baseFetch: arg1, wallet, options };
		}
		return { baseFetch: arg1, wallet: arg2, options: {} };
	}
	return { baseFetch: globalThis.fetch?.bind(globalThis), wallet: arg1, options: arg2 && typeof arg2 === 'object' ? arg2 : {} };
}

function withTimeout(promise, ms, label) {
	if (!ms || ms <= 0) return promise;
	let t;
	return Promise.race([
		promise.finally(() => clearTimeout(t)),
		new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`x402: ${label} timed out after ${ms}ms`)), ms); }),
	]);
}

function requestUrlOf(input) {
	if (typeof input === 'string') return input;
	if (input instanceof URL) return input.toString();
	return input?.url ?? String(input);
}

/**
 * Wrap a wallet into a fetch that pays x402 v2 challenges within your limits.
 *
 *   withX402(wallet, options?)
 *   withX402(fetch, wallet)
 *   withX402(fetch, { wallet, ...options })
 *
 * @returns {typeof fetch & { receipts: object[], budget: ReturnType<typeof createBudget> }}
 */
export function withX402(arg1, arg2) {
	const { baseFetch, wallet, options } = normalizeArgs(arg1, arg2);
	if (typeof baseFetch !== 'function') throw new Error('x402: no fetch implementation available');
	if (wallet == null) throw new Error('x402: a wallet is required');

	const perCall = usdToAtomic(options.maxPaymentUsd ?? DEFAULT_MAX_PAYMENT_USD, 'maxPaymentUsd');
	const budget = options.budget && typeof options.budget.reserve === 'function'
		? options.budget
		: createBudget({ maxUsd: options.budget?.maxUsd ?? DEFAULT_BUDGET_USD, periodMs: options.budget?.periodMs ?? null });
	const networks = (options.networks ?? Object.keys(PINNED_USDC)).filter((n) => {
		if (!PINNED_USDC[n]) throw new Error(`x402: network ${n} has no pinned USDC; supported: ${Object.keys(PINNED_USDC).join(', ')}`);
		return true;
	});
	const prefer = options.network || options.preferNetwork || BASE;
	const allowedPayees = options.allowedPayees ? new Set(options.allowedPayees.map((a) => String(a).toLowerCase())) : null;
	const onPayment = typeof options.onPayment === 'function' ? options.onPayment : null;
	const timeout = Number.isFinite(options.timeout) ? options.timeout : DEFAULT_TIMEOUT_MS;
	const maxTimeout = Number.isFinite(options.maxTimeoutSeconds) ? options.maxTimeoutSeconds : 300;
	const store = options.receiptStore ?? createMemoryReceiptStore();
	const rOpts = options.receipts ?? {};
	const didWeb = rOpts.didWeb ? didWebResolver({ fetch: baseFetch }) : null;
	const resolveKey = async (kid) => {
		if (rOpts.trustedKeys?.[kid]) return rOpts.trustedKeys[kid];
		if (typeof rOpts.resolveKey === 'function') { const k = await rOpts.resolveKey(kid); if (k) return k; }
		return didWeb ? didWeb(kid) : null;
	};

	let signerPromise = null;
	const getSigner = () => (signerPromise ||= adaptWallet(wallet).then((s) => ({
		address: s.address,
		signTypedData: (td) => withTimeout(s.signTypedData(td), timeout, 'payment authorization'),
	})).catch((e) => { signerPromise = null; throw e; }));

	/** Why a requirement is unacceptable, or null when it is fine. */
	function refusal(r) {
		if (!r || r.scheme !== 'exact') return `scheme ${r?.scheme} is not supported (exact only)`;
		const pin = PINNED_USDC[r.network];
		if (!pin || !networks.includes(r.network)) return `network ${r.network} is not allowed`;
		if (String(r.asset).toLowerCase() !== pin.address.toLowerCase()) return `asset ${r.asset} is not USDC on ${r.network}`;
		if (r.extra?.assetTransferMethod && r.extra.assetTransferMethod !== 'eip3009') return `asset transfer method ${r.extra.assetTransferMethod} is not supported`;
		if (r.extra?.name !== pin.name || String(r.extra?.version) !== pin.version) {
			return `EIP-712 domain ${JSON.stringify(r.extra?.name)}/${JSON.stringify(r.extra?.version)} is not ${pin.name}/${pin.version} for USDC on ${r.network}`;
		}
		if (!/^[1-9]\d*$/.test(String(r.amount))) return `amount ${r.amount} is not a positive atomic integer`;
		if (!(Number(r.maxTimeoutSeconds) > 0 && Number(r.maxTimeoutSeconds) <= maxTimeout)) return `maxTimeoutSeconds ${r.maxTimeoutSeconds} is outside (0, ${maxTimeout}]: the authorization would stay spendable too long`;
		if (allowedPayees && !allowedPayees.has(String(r.payTo).toLowerCase())) return `payee ${r.payTo} is not in allowedPayees`;
		return null;
	}

	async function paidFetch(input, init) {
		const signer = await getSigner();
		const call = { url: requestUrlOf(input), selected: null, payload: null, reservation: null, refusals: [] };

		const client = new x402Client((_v, reqs) => reqs.find((r) => r.network === prefer) ?? reqs.find((r) => r.network === BASE) ?? reqs[0]);
		for (const n of networks) client.register(n, new ExactEvmScheme(signer));
		// The SDK cap stays as a second line. Asset pinning is ours (refusal()), so
		// the SDK's default-asset filter is opened to let our policy name the reason.
		client.setSpendControls({ maxAmountPerPayment: `$${atomicToUsd(perCall)}`, allowedAssets: true });
		client.registerPolicy((_v, reqs) => reqs.filter((r) => {
			const why = refusal(r);
			if (why) call.refusals.push(why);
			return !why;
		}));
		client.onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
			const why = refusal(r);
			if (why) return { abort: true, reason: why };
			const atomic = BigInt(r.amount);
			if (atomic > perCall) {
				return { abort: true, reason: `payment of $${atomicToUsd(atomic)} exceeds maxPaymentUsd $${atomicToUsd(perCall)}` };
			}
			if (onPayment) {
				let ok;
				try {
					ok = await onPayment({ amount: atomicToUsd(atomic), atomic: r.amount, asset: r.asset, network: r.network, to: r.payTo, requestUrl: call.url });
				} catch (err) {
					return { abort: true, reason: `onPayment threw: ${err?.message || err}` };
				}
				if (ok === false) return { abort: true, reason: 'declined by onPayment' };
			}
			const token = budget.reserve(atomic);
			if (token == null) {
				return { abort: true, reason: `budget exhausted: $${budget.spentUsd()} of $${budget.capUsd} spent, this call needs $${atomicToUsd(atomic)}` };
			}
			call.reservation = token;
			call.selected = r;
			return undefined;
		});
		client.onAfterPaymentCreation(async ({ paymentPayload }) => { call.payload = paymentPayload; });
		client.onPaymentCreationFailure(async () => {
			if (call.reservation != null) budget.release(call.reservation);
			call.reservation = null;
		});

		let res;
		try {
			res = await sdkWrapFetch(baseFetch, client)(input, init);
		} catch (err) {
			if (!call.payload && call.reservation != null) budget.release(call.reservation);
			const msg = String(err?.message || err);
			const reason = (err?.cause?.message || msg).replace(/^Failed to create payment payload: /, '');
			const noneAcceptable = !call.selected && /filtered out|rejected by spendControls|no (supported|matching)|not supported|No network/i.test(reason);
			const detail = call.refusals.length ? call.refusals.join('; ') : reason;
			throw new X402Error(
				noneAcceptable ? `x402: no acceptable payment option: ${detail}` : `x402: payment refused or failed: ${reason}`,
				{ code: noneAcceptable ? 'no_acceptable_requirement' : (call.payload ? 'payment_failed' : 'payment_refused'), cause: err },
			);
		}
		if (!call.payload) return res; // nothing was signed

		let settle = null;
		const h = res.headers.get('payment-response');
		if (h) { try { settle = decodePaymentResponseHeader(h); } catch { settle = null; } }
		const r = call.selected;
		const entry = {
			at: new Date().toISOString(),
			url: call.url,
			network: r.network,
			asset: r.asset,
			amount: r.amount,
			payTo: r.payTo,
			payer: signer.address,
			status: res.status,
			settlement: settle ? { success: settle.success, transaction: settle.transaction, network: settle.network, errorReason: settle.errorReason } : null,
			receipt: null,
		};
		const signed = settle?.extensions?.['offer-receipt']?.info?.receipt;
		if (signed) {
			entry.receipt = await verifyOfferReceipt(signed, {
				url: call.url, network: r.network, payer: signer.address, resolveKey, maxAgeSeconds: rOpts.maxAgeSeconds,
			});
		}
		try { await store.append(entry); } catch { /* a log failure must not hide the response */ }
		byResponse.set(res, entry);

		if (res.status === 402) {
			if (settle?.errorReason === 'settlement_pending' && settle.transaction) throw new X402SettlementPendingError(settle, res);
			throw new X402Error(
				`x402: payment submitted but the server still answered 402${settle?.errorReason ? ` (${settle.errorReason})` : ''}`,
				{ code: 'payment_rejected', settlement: settle ?? undefined, response: res, requirement: r },
			);
		}
		if (rOpts.require && !entry.receipt?.verified) {
			throw new X402Error(`x402: paid, but the seller's receipt did not verify: ${entry.receipt?.reason ?? 'no receipt'}`, {
				code: 'receipt_unverified', settlement: settle ?? undefined, response: res,
			});
		}
		return res;
	}

	Object.defineProperty(paidFetch, 'receipts', { get: () => (store.entries ?? []) });
	paidFetch.budget = budget;
	return paidFetch;
}

/** Fetch-first alias: wrapFetchWithPayment(fetch, wallet, options?). */
export function wrapFetchWithPayment(fetchFn, wallet, options) {
	return withX402(fetchFn, { wallet, ...(options || {}) });
}

export { adaptWallet };
export default withX402;
