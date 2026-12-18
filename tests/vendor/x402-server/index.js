// Vendored from nirholas/x402-server@d73d681 (src/index.js) for the end-to-end receipt test.
// npm 12 refuses git dependencies by default, so the seller is copied, not installed.
// @three-ws/x402-server — the SELLER half of x402 v2.
//
// Framework-agnostic merchant middleware + primitives built on the official
// x402 SDK (@x402/core x402ResourceServer, @x402/evm and @x402/svm `exact`
// schemes, @x402/extensions offer-receipt). The SDK does the protocol work:
// matching the buyer's `accepted` against requirements this server built,
// calling the facilitator's /verify and /settle, and the settlement_pending
// retry. This package adds what the SDK leaves to each seller:
//
//   - one `paid(options, handler)` wrapper for Node (Express/Connect/Vercel/
//     http) and fetch-style (Workers/Deno/Bun/Hono) handlers;
//   - verify → run the work (buffered) → settle → release, with NO content on
//     any failure path, and no settlement when the handler errors or answers ≥ 400;
//   - one payment, one response: a replay reservation keyed by the payment so
//     concurrent duplicates cannot each get the paid response;
//   - a seller-side `validBefore` window check (§3.5 of the checklist);
//   - USDC on Solana, Base and Arbitrum (+ testnets) with the correct per-chain
//     EIP-712 domain, $THREE on Solana, and a platform fee that is either an
//     atomic on-chain split (Solana, split-capable facilitator) or a ledger
//     entry (everything else) — never presented as something it is not;
//   - optional post-quantum signed receipts (offer-receipt, JWS ML-DSA-65).
//
// Wire format is x402 v2 only: PAYMENT-REQUIRED / PAYMENT-SIGNATURE /
// PAYMENT-RESPONSE, CAIP-2 networks. A v1 `X-PAYMENT` request is refused with
// `invalid_x402_version`. See README.md and docs/x402-correctness.md in
// nirholas/agenti for the checklist this file is tested against.

import { x402ResourceServer, HTTPFacilitatorClient } from '@x402/core/server';
import {
	encodePaymentRequiredHeader,
	encodePaymentResponseHeader,
} from '@x402/core/http';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import {
	OFFER_RECEIPT,
	createOfferReceiptExtension,
	createJWSOfferReceiptIssuer,
} from '@x402/extensions/offer-receipt';

import { ThreeWsError } from './http.js';
import { createMemoryReplayStore, replayKey } from './replay.js';

export { ThreeWsError, PaymentRequiredError } from './http.js';
export { createMemoryReplayStore, replayKey } from './replay.js';
export {
	ALG_ML_DSA_65,
	ALG_HYBRID,
	generateReceiptKeys,
	createPqJwsSigner,
	verifyPqJws,
	didDocument,
} from './receipts.js';

export const X402_VERSION = 2;

// CAIP-2 network ids.
export const NETWORK_SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const NETWORK_SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const NETWORK_BASE_MAINNET = 'eip155:8453';
export const NETWORK_BASE_SEPOLIA = 'eip155:84532';
export const NETWORK_ARBITRUM_MAINNET = 'eip155:42161';

// PayAI's public facilitator (Solana + Base). Override with `facilitator`.
export const DEFAULT_FACILITATOR_URL = 'https://facilitator.payai.network';

// Ceiling on the platform fee so a fat-fingered config can't take an absurd cut.
export const MAX_FEE_BPS = 1000; // 10%

// Largest PAYMENT-SIGNATURE header accepted, in bytes (attack A2).
export const MAX_PAYMENT_HEADER_BYTES = 16 * 1024;

// Slack added to maxTimeoutSeconds when bounding an EIP-3009 validBefore.
const VALID_BEFORE_SLACK_SECONDS = 30;
// Solana blockhashes live ~60-90 s; the SVM spec asks for a 120 s dedupe window.
const MIN_REPLAY_TTL_SECONDS = 120;

// Per-lane facts. `usdc` carries the EIP-712 domain the token contract really
// uses: Base/Arbitrum/Ethereum mainnet USDC is "USD Coin"/"2", Base Sepolia is
// "USDC"/"2" (both read from chain 2026-12-18). A wrong name produces a
// signature the token contract rejects, so it is never guessed.
const LANES = {
	solana: { network: NETWORK_SOLANA_MAINNET, kind: 'svm', usdc: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' } },
	'solana-devnet': { network: NETWORK_SOLANA_DEVNET, kind: 'svm', usdc: { address: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' } },
	base: { network: NETWORK_BASE_MAINNET, kind: 'evm', usdc: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', name: 'USD Coin', version: '2' } },
	'base-sepolia': { network: NETWORK_BASE_SEPOLIA, kind: 'evm', usdc: { address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', name: 'USDC', version: '2' } },
	arbitrum: { network: NETWORK_ARBITRUM_MAINNET, kind: 'evm', usdc: { address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', name: 'USD Coin', version: '2' } },
};
const LANE_ORDER = ['solana', 'solana-devnet', 'base', 'arbitrum', 'base-sepolia'];
const LANE_BY_NETWORK = Object.fromEntries(Object.entries(LANES).map(([k, v]) => [v.network, k]));

// $THREE, the three.ws platform token. Solana-only SPL mint, 6 decimals.
const THREE_MINT = 'FeMbDoX7R1Psc4GEcvJdsbNbZA3bfztcyDCatJVJpump';

// ── server factory ─────────────────────────────────────────────────────────

/**
 * Create a seller bound to one facilitator, one replay store and (optionally)
 * one receipt signer.
 *
 * @param {object} [options]
 * @param {string} [options.facilitator]  facilitator base URL (default PayAI).
 * @param {import('@x402/core/server').FacilitatorClient} [options.facilitatorClient]  a ready client (tests, a local facilitator).
 * @param {string} [options.apiKey]  bearer token sent to the facilitator.
 * @param {number} [options.facilitatorTimeoutMs]  per-request facilitator timeout (default 30 s).
 * @param {import('./replay.js').ReplayStore} [options.replayStore]  shared store for multi-instance deployments.
 * @param {object} [options.receipts]  opt-in signed receipts (offer-receipt extension).
 * @param {object} options.receipts.signer  a JWS signer, e.g. createPqJwsSigner(...).
 * @param {boolean} [options.receipts.includeTxHash=false]  put the transaction hash in the receipt (less private, more verifiable).
 * @param {boolean} [options.receipts.signOffers=false]  also sign each accepts[] entry in the 402 (large headers with ML-DSA).
 * @param {number} [options.receipts.offerValiditySeconds]
 * @param {() => number} [options.now]  clock in ms (tests).
 */
export function createX402Server(options = {}) {
	const facilitatorClient = options.facilitatorClient ?? new HTTPFacilitatorClient({
		url: (options.facilitator || options.baseUrl || DEFAULT_FACILITATOR_URL).replace(/\/+$/, ''),
		timeoutMs: options.facilitatorTimeoutMs ?? 30_000,
		...(options.apiKey
			? { createAuthHeaders: async () => {
				const h = { Authorization: `Bearer ${options.apiKey}` };
				return { verify: h, settle: h, supported: h };
			} }
			: {}),
	});
	const now = options.now ?? (() => Date.now());

	const resourceServer = new x402ResourceServer(facilitatorClient);
	for (const lane of Object.values(LANES)) {
		resourceServer.register(lane.network, lane.kind === 'evm' ? new ExactEvmScheme() : new ExactSvmScheme());
	}

	const receipts = options.receipts ? normalizeReceipts(options.receipts) : null;
	if (receipts) {
		resourceServer.registerExtension(
			createOfferReceiptExtension(createJWSOfferReceiptIssuer(receipts.signer.kid, receipts.signer)),
		);
	}
	const replayStore = options.replayStore ?? createMemoryReplayStore({ now });

	// Lazily cached /supported, used for the Solana fee payer and split capability.
	let supportedPromise = null;
	function getSupported() {
		supportedPromise ||= facilitatorClient.getSupported().catch((err) => {
			supportedPromise = null;
			throw err;
		});
		return supportedPromise;
	}
	async function supportedKind(network) {
		const s = await getSupported();
		return s?.kinds?.find((k) => k.x402Version === X402_VERSION && k.scheme === 'exact' && k.network === network) ?? null;
	}

	function declaredExtensions(includeOffers) {
		if (!receipts) return {};
		return {
			[OFFER_RECEIPT]: {
				includeTxHash: receipts.includeTxHash,
				...(includeOffers && receipts.offerValiditySeconds ? { offerValiditySeconds: receipts.offerValiditySeconds } : {}),
			},
		};
	}

	/** Build the v2 PaymentRequired object (sync, no offers). */
	function buildChallenge(opts = {}) {
		return buildChallengeEnvelope(opts);
	}

	/**
	 * Build the v2 PaymentRequired through the SDK, which attaches signed offers
	 * when receipts.signOffers is on.
	 */
	async function buildChallengeAsync(opts = {}) {
		const env = buildChallengeEnvelope(opts);
		if (!receipts?.signOffers) return env;
		const pr = await resourceServer.createPaymentRequiredResponse(
			env.accepts, env.resource, env.error, { ...env.extensions, ...declaredExtensions(true) },
			transportFor(env.resource.url),
		);
		return pr;
	}

	/**
	 * Decode, version-check, match and verify a PAYMENT-SIGNATURE header against
	 * requirements THIS server built. Stateless: it does not reserve the payment
	 * against replay (paid() does). Returns `{ ok: true, payer, accept,
	 * paymentPayload, requirement, raw }` or `{ ok: false, status, code, reason }`.
	 */
	async function verifyPayment(args = {}, expected) {
		let header;
		let requirements;
		if (typeof args === 'string') {
			header = args;
			requirements = expectedToRequirements(expected);
		} else {
			header = args.paymentHeader ?? args.paymentSignature;
			requirements = expectedToRequirements(args.requirements ?? expected);
		}
		if (!requirements.length) {
			throw new ThreeWsError('verifyPayment() needs the `requirements` (your accepts[]) to match against.', { code: 'invalid_input' });
		}
		const decoded = decodePaymentSignature(header);
		if (!decoded.ok) return decoded;
		const paymentPayload = decoded.paymentPayload;

		const requirement = resourceServer.findMatchingRequirements(requirements, paymentPayload);
		if (!requirement) {
			return fail(402, 'invalid_payment_requirements', 'the payment does not match any requirement this resource offers (scheme, network, asset, payTo, amount and timeout must all be equal)');
		}
		const windowErr = checkAuthorizationWindow(paymentPayload, requirement, Math.floor(now() / 1000));
		if (windowErr) return windowErr;

		let result;
		try {
			result = await resourceServer.verifyPayment(paymentPayload, requirement);
		} catch (err) {
			// Facilitator down/timeout/5xx: no funds moved; fail closed with 503.
			return fail(503, 'facilitator_unavailable', `facilitator /verify failed: ${err?.message || err}`);
		}
		if (!result || result.isValid !== true) {
			return fail(402, result?.invalidReason || 'invalid_payment', result?.invalidMessage || result?.invalidReason || 'payment rejected by facilitator');
		}
		return {
			ok: true,
			payer: result.payer || payerOf(paymentPayload) || null,
			network: requirement.network,
			amount: requirement.amount,
			accept: requirement,
			paymentPayload,
			requirement,
			raw: result,
		};
	}

	/**
	 * Settle a verified payment through the facilitator. Returns the
	 * SettleResponse (what goes base64 into PAYMENT-RESPONSE), including a signed
	 * receipt under extensions["offer-receipt"] when receipts are on. Throws a
	 * ThreeWsError on failure:
	 *   - code `settle_failed`       the facilitator says it did not settle (no money moved)
	 *   - code `settlement_pending`  broadcast, not confirmed; `body.transaction` has the hash
	 *   - code `settle_uncertain`    the facilitator errored after being called; check chain
	 * `err.body` is the SettleResponse to send back so the buyer does not re-sign.
	 */
	async function settlePayment(args = {}) {
		const verified = args.verified || args;
		const paymentPayload = verified?.paymentPayload;
		const requirement = verified?.requirement || verified?.accept;
		if (!paymentPayload || !requirement) {
			throw new ThreeWsError('settlePayment() requires the object returned by verifyPayment().', { code: 'invalid_input' });
		}
		const resourceUrl = args.resourceUrl ?? paymentPayload?.resource?.url ?? null;
		let result;
		try {
			result = await resourceServer.settlePayment(
				paymentPayload, requirement, declaredExtensions(false), transportFor(resourceUrl),
			);
		} catch (err) {
			const reason = err?.errorReason || err?.response?.errorReason;
			const tx = err?.transaction || err?.response?.transaction || '';
			if (reason === 'settlement_pending' && tx) {
				throw new ThreeWsError(`settlement pending: ${tx}`, {
					code: 'settlement_pending', status: 402,
					body: { success: false, errorReason: 'settlement_pending', transaction: tx, network: requirement.network },
				});
			}
			// A facilitator that answered 4xx with a reason refused to settle: no
			// money moved. A 5xx (even with a reason) may have broadcast: uncertain.
			const status = err?.statusCode ?? 0;
			if (reason && status > 0 && status < 500) {
				throw new ThreeWsError(`settle failed: ${reason}`, {
					code: 'settle_failed', status: 402,
					body: { success: false, errorReason: reason, transaction: tx, network: requirement.network },
				});
			}
			throw new ThreeWsError(`facilitator /settle failed: ${err?.message || err}`, {
				code: 'settle_uncertain', status: 503,
				body: { success: false, errorReason: 'settle_uncertain', transaction: tx, network: requirement.network },
			});
		}
		if (!result || result.success !== true) {
			const pending = result?.errorReason === 'settlement_pending' && result?.transaction;
			throw new ThreeWsError(`${pending ? 'settlement pending' : 'settle failed'}: ${result?.errorReason || 'unknown reason'}`, {
				code: pending ? 'settlement_pending' : 'settle_failed', status: 402,
				body: { network: requirement.network, transaction: '', ...result, success: false },
			});
		}
		// Defense in depth: the facilitator must report the network we asked for
		// and a transaction. A "success" without one is not a settlement.
		if (result.network && result.network !== requirement.network) {
			throw new ThreeWsError(`facilitator /settle network mismatch: requested ${requirement.network}, got ${result.network}`, {
				code: 'settle_uncertain', status: 503, body: { ...result, success: false, errorReason: 'facilitator_bad_response' },
			});
		}
		if (!result.transaction) {
			throw new ThreeWsError('facilitator /settle reported success without a transaction', {
				code: 'settle_uncertain', status: 503, body: { ...result, success: false, errorReason: 'facilitator_bad_response' },
			});
		}
		return result;
	}

	/** Wrap a handler so it requires payment. See README "paid()". */
	function paid(opts, handler) {
		return buildPaidHandler({
			buildChallengeAsync, verifyPayment, settlePayment, replayStore, supportedKind, now, receipts,
		}, opts, handler);
	}

	return { buildChallenge, buildChallengeAsync, verifyPayment, settlePayment, paid, resourceServer, replayStore };
}

function normalizeReceipts(r) {
	const signer = r.signer;
	if (!signer || signer.format !== 'jws' || typeof signer.sign !== 'function' || !signer.kid || !signer.algorithm) {
		throw new ThreeWsError('receipts.signer must be a JWS signer { kid, format: "jws", algorithm, sign } (see createPqJwsSigner).', { code: 'invalid_input' });
	}
	return {
		signer,
		includeTxHash: r.includeTxHash === true,
		signOffers: r.signOffers === true,
		offerValiditySeconds: Number.isInteger(r.offerValiditySeconds) && r.offerValiditySeconds > 0 ? r.offerValiditySeconds : undefined,
	};
}

// The offer-receipt extension reads the resource URL from the transport
// context the way the SDK's HTTP adapters expose it.
function transportFor(url) {
	return { request: { adapter: { getUrl: () => url } } };
}

// A lazily-created shared server backs the zero-config functions.
let shared = null;
function defaultServer() {
	return (shared ||= createX402Server());
}
/** Build the v2 402 challenge (sync). */
export function buildChallenge(opts) { return defaultServer().buildChallenge(opts); }
/** Verify a PAYMENT-SIGNATURE header against the offered requirements. */
export function verifyPayment(args, expected) { return defaultServer().verifyPayment(args, expected); }
/** Settle a verified payment and return the SettleResponse. */
export function settlePayment(args) { return defaultServer().settlePayment(args); }
/** Wrap a handler so it demands payment. */
export function paid(opts, handler) { return defaultServer().paid(opts, handler); }

// ── challenge construction ─────────────────────────────────────────────────

function resolveLane(name) {
	if (LANES[name]) return name;
	if (LANE_BY_NETWORK[name]) return LANE_BY_NETWORK[name];
	throw new ThreeWsError(`Unknown network "${name}". Expected one of: ${LANE_ORDER.join(', ')} (or their CAIP-2 ids).`, { code: 'invalid_input' });
}

function payToFor(payTo, lane) {
	if (payTo[lane]) return payTo[lane];
	const network = LANES[lane].network;
	return payTo[network] ?? null;
}

function buildAccepts({ price, asset = 'usdc', payTo, network, feePayer, maxTimeoutSeconds, acceptThree, threeAmount, fee }) {
	const amount = atomicString(price, 'price');
	if (!payTo || typeof payTo !== 'object') {
		throw new ThreeWsError('buildChallenge() needs `payTo` with at least one lane, e.g. { base: "0x…" }.', { code: 'invalid_input' });
	}
	const requested = network
		? (Array.isArray(network) ? network : [network]).map(resolveLane)
		: LANE_ORDER.filter((l) => payToFor(payTo, l));
	const lanes = [...new Set(requested)];
	const timeout = Number.isInteger(maxTimeoutSeconds) && maxTimeoutSeconds > 0 ? maxTimeoutSeconds : 60;
	const threeAmt = acceptThree ? atomicString(threeAmount ?? amount, 'threeAmount') : null;

	const out = [];
	for (const lane of lanes) {
		const to = payToFor(payTo, lane);
		if (!to) throw new ThreeWsError(`network includes "${lane}" but payTo.${lane} is not set.`, { code: 'invalid_input' });
		out.push(buildAccept({ lane, amount, asset, payTo: to, feePayer, timeout, fee }));
		if (LANES[lane].kind === 'svm' && acceptThree && lane === 'solana') {
			out.push(buildAccept({ lane, amount: threeAmt, asset: 'three', payTo: to, feePayer, timeout, fee }));
		}
	}
	if (!out.length) throw new ThreeWsError('No payable lanes: set payTo for solana, base and/or arbitrum.', { code: 'invalid_input' });
	return out;
}

/**
 * Resolve the Solana sponsor account: explicit `feePayer`, else the
 * X402_FEE_PAYER_SOLANA env var. It must be the facilitator's fee payer.
 */
export function resolveFeePayer(feePayer) {
	if (typeof feePayer === 'string' && feePayer.trim()) return feePayer.trim();
	const env = typeof process !== 'undefined' && process.env ? process.env.X402_FEE_PAYER_SOLANA : null;
	return typeof env === 'string' && env.trim() ? env.trim() : null;
}

function buildAccept({ lane, amount, asset, payTo, feePayer, timeout, fee }) {
	const info = LANES[lane];
	const accept = { scheme: 'exact', network: info.network, amount, asset: null, payTo, maxTimeoutSeconds: timeout };
	if (info.kind === 'svm') {
		const fp = resolveFeePayer(feePayer);
		if (!fp) {
			throw new ThreeWsError('Solana accepts need the facilitator fee payer: pass `feePayer` or set X402_FEE_PAYER_SOLANA.', { code: 'missing_fee_payer' });
		}
		accept.asset = resolveSvmAsset(asset, lane);
		accept.extra = { feePayer: fp };
		if (fee && fee.mode === 'split') {
			// SVM `exact` split terms (@x402/svm ≥ 2.30): the buyer's one transaction
			// carries a TransferChecked per leg; payTo receives amount − fee.
			const split = feeSplit(amount, fee.bps, fee.to);
			if (split) accept.extra.splits = [{ payTo: fee.to, amount: split.fee }];
		}
	} else {
		if (asset === 'three') throw new ThreeWsError(`$THREE is Solana-only; lane "${lane}" can't advertise it.`, { code: 'invalid_input' });
		const a = resolveEvmAsset(asset, lane);
		accept.asset = a.address;
		accept.extra = { name: a.name, version: a.version };
	}
	return accept;
}

function resolveSvmAsset(asset, lane) {
	if (asset === 'three') {
		if (lane !== 'solana') throw new ThreeWsError('$THREE exists on Solana mainnet only.', { code: 'invalid_input' });
		return THREE_MINT;
	}
	if (!asset || asset === 'usdc') return LANES[lane].usdc.address;
	if (typeof asset === 'object') {
		const pinned = asset[lane] ?? asset[LANES[lane].network];
		if (!pinned) return LANES[lane].usdc.address;
		return typeof pinned === 'string' ? pinned : pinned.address;
	}
	if (typeof asset === 'string') return asset;
	return LANES[lane].usdc.address;
}

function resolveEvmAsset(asset, lane) {
	if (!asset || asset === 'usdc') return LANES[lane].usdc;
	const pinned = typeof asset === 'object' ? (asset[lane] ?? asset[LANES[lane].network]) : asset;
	if (!pinned) return LANES[lane].usdc;
	// A custom EVM token must name its EIP-712 domain: a guessed name yields
	// signatures the token rejects.
	if (typeof pinned !== 'object' || !pinned.address || !pinned.name || !pinned.version) {
		throw new ThreeWsError(`A custom EVM asset on "${lane}" must be { address, name, version } (its EIP-712 domain).`, { code: 'invalid_input' });
	}
	return pinned;
}

function atomicString(v, label) {
	if (v === undefined || v === null || String(v) === '') {
		throw new ThreeWsError(`buildChallenge() needs a \`${label}\` in atomic units.`, { code: 'invalid_input' });
	}
	const s = String(v);
	if (!/^[1-9]\d*$/.test(s)) {
		throw new ThreeWsError(`${label} must be a positive whole atomic amount string, got "${s}".`, { code: 'invalid_input' });
	}
	return s;
}

function buildChallengeEnvelope({
	price, asset, payTo, network, feePayer, acceptThree, threeAmount, accepts, maxTimeoutSeconds,
	resourceUrl, description, mimeType = 'application/json', error = 'Payment required', extensions, fee,
} = {}) {
	const list = Array.isArray(accepts) && accepts.length
		? accepts
		: buildAccepts({ price, asset, payTo, network, feePayer, maxTimeoutSeconds, acceptThree, threeAmount, fee });
	const resource = { url: resourceUrl ?? '', mimeType };
	if (typeof description === 'string' && description.length) resource.description = description;
	return {
		x402Version: X402_VERSION,
		error,
		resource,
		accepts: list,
		...(extensions && Object.keys(extensions).length ? { extensions: { ...extensions } } : {}),
	};
}

// ── fee split ──────────────────────────────────────────────────────────────

/**
 * Split a platform fee OUT of the listed price: fee = floor(price × bps / 10 000),
 * net = price − fee. The buyer never pays more than `price`. Returns null when no
 * fee applies (rate 0, no recipient, or a sub-atomic fee). bps is clamped to
 * [0, MAX_FEE_BPS]. This is arithmetic only; whether the fee moves on chain
 * depends on the route's feeMode (see README "Platform fee").
 */
export function feeSplit(priceAtomics, bps, recipient) {
	const clamped = clampBps(bps);
	if (clamped <= 0 || !recipient) return null;
	let price;
	try {
		price = BigInt(String(priceAtomics ?? '0'));
	} catch {
		return null;
	}
	if (price <= 0n) return null;
	const fee = (price * BigInt(clamped)) / 10_000n;
	if (fee <= 0n) return null;
	return { price: price.toString(), net: (price - fee).toString(), fee: fee.toString(), bps: clamped, recipient };
}

function clampBps(bps) {
	const n = Number(bps);
	if (!Number.isFinite(n) || n < 0) return 0;
	return Math.min(Math.floor(n), MAX_FEE_BPS);
}

// ── decoding and local checks ──────────────────────────────────────────────

function fail(status, code, reason) {
	return { ok: false, status, code, reason };
}

/** Decode a PAYMENT-SIGNATURE header into a v2 PaymentPayload, or a failure. */
export function decodePaymentSignature(header) {
	if (header == null || header === '') return fail(402, 'payment_required', 'PAYMENT-SIGNATURE header is required');
	const raw = String(header);
	if (raw.length > MAX_PAYMENT_HEADER_BYTES) return fail(400, 'invalid_payload', `payment header exceeds ${MAX_PAYMENT_HEADER_BYTES} bytes`);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return fail(400, 'invalid_payload', 'payment header is not base64');
	let payload;
	try {
		payload = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
	} catch {
		return fail(400, 'invalid_payload', 'payment header is not base64 JSON');
	}
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(400, 'invalid_payload', 'payment payload must be a JSON object');
	if (payload.x402Version !== X402_VERSION) {
		return fail(402, 'invalid_x402_version', `x402Version ${JSON.stringify(payload.x402Version)} is not supported; this resource speaks x402 v2 only`);
	}
	if (!payload.accepted || typeof payload.accepted !== 'object' || !payload.payload || typeof payload.payload !== 'object') {
		return fail(400, 'invalid_payload', 'payment payload needs `accepted` and `payload` objects');
	}
	return { ok: true, paymentPayload: payload };
}

/**
 * Seller-side EIP-3009 window check (checklist §3.5, attack A8): reject a
 * not-yet-valid authorization, an expired one, and one valid for longer than
 * maxTimeoutSeconds (+30 s slack). The facilitator re-checks on chain.
 */
function checkAuthorizationWindow(paymentPayload, requirement, nowSec) {
	const auth = paymentPayload?.payload?.authorization;
	if (!auth || !requirement.network.startsWith('eip155:')) return null;
	let validAfter;
	let validBefore;
	try {
		validAfter = BigInt(auth.validAfter ?? 0);
		validBefore = BigInt(auth.validBefore);
	} catch {
		return fail(400, 'invalid_payload', 'authorization validAfter/validBefore are not integers');
	}
	const t = BigInt(nowSec);
	if (validAfter > t) return fail(402, 'invalid_exact_evm_payload_authorization_valid_after', 'authorization is not valid yet');
	if (validBefore <= t) return fail(402, 'invalid_exact_evm_payload_authorization_valid_before', 'authorization has expired');
	const maxEnd = t + BigInt(requirement.maxTimeoutSeconds ?? 60) + BigInt(VALID_BEFORE_SLACK_SECONDS);
	if (validBefore > maxEnd) {
		return fail(402, 'invalid_exact_evm_payload_authorization_valid_before', 'authorization validBefore is further out than maxTimeoutSeconds allows');
	}
	return null;
}

function payerOf(paymentPayload) {
	const p = paymentPayload?.payload ?? {};
	return p.authorization?.from ?? p.permit2Authorization?.from ?? null;
}

function expectedToRequirements(expected) {
	if (!expected) return [];
	if (Array.isArray(expected)) return expected.filter(Boolean);
	if (Array.isArray(expected.accepts)) return expected.accepts;
	if (Array.isArray(expected.requirements)) return expected.requirements;
	return [expected];
}

// ── paid() ─────────────────────────────────────────────────────────────────

const EXPOSE_HEADERS = 'PAYMENT-REQUIRED, PAYMENT-RESPONSE';

function buildPaidHandler(deps, opts = {}, handler) {
	const { buildChallengeAsync, verifyPayment, settlePayment, replayStore, supportedKind, now, receipts } = deps;
	if (typeof handler !== 'function') {
		throw new ThreeWsError('paid(options, handler) needs a handler function.', { code: 'invalid_input' });
	}
	const {
		price, asset = 'usdc', payTo, network, feeBps = 0, feeTo, feeMode, feePayer, maxTimeoutSeconds,
		description, mimeType, acceptThree, threeAmount, onSettled, streaming = false, adapter = nodeAdapter,
		resourceUrl: fixedResourceUrl, publicOrigin, extensions,
	} = opts;

	if (opts.facilitator || opts.facilitatorClient) {
		throw new ThreeWsError('Pass the facilitator to createX402Server({ facilitator }), then call server.paid(...). A per-route facilitator would bypass the shared replay store.', { code: 'invalid_input' });
	}
	if (feeBps > 0 && !feeTo) {
		throw new ThreeWsError('feeBps > 0 requires feeTo (the fee recipient).', { code: 'invalid_input' });
	}
	const mode = feeBps > 0 ? (feeMode ?? 'ledger') : null;
	if (mode && mode !== 'ledger' && mode !== 'split') {
		throw new ThreeWsError('feeMode must be "ledger" or "split".', { code: 'invalid_input' });
	}
	const fee = mode ? { mode, bps: feeBps, to: feeTo } : null;

	// Fail fast on config: build once with a placeholder URL.
	const probe = buildChallengeEnvelope({ price, asset, payTo, network, feePayer, maxTimeoutSeconds, acceptThree, threeAmount, fee });
	if (mode === 'split' && probe.accepts.some((a) => !a.network.startsWith('solana:'))) {
		throw new ThreeWsError('feeMode "split" works on Solana lanes only: EVM `exact` has one payTo, so an EVM fee can only be a ledger entry (feeMode "ledger").', { code: 'invalid_input' });
	}
	if (receipts && !fixedResourceUrl && !publicOrigin) {
		// A signed receipt names the resource URL. Building it from the request's
		// Host header would let anyone get our signature over a URL of their choosing.
		throw new ThreeWsError('Signed receipts need a trusted resource URL: pass `resourceUrl` or `publicOrigin` to paid().', { code: 'invalid_input' });
	}
	const ttlMs = Math.max(probe.accepts.reduce((m, a) => Math.max(m, a.maxTimeoutSeconds), 0) + VALID_BEFORE_SLACK_SECONDS, MIN_REPLAY_TTL_SECONDS) * 1000;

	let splitChecked = mode !== 'split';
	async function assertSplitSupported() {
		if (splitChecked) return;
		for (const a of probe.accepts) {
			const kind = await supportedKind(a.network);
			const max = kind?.extra?.maxSplits;
			if (!(Number.isInteger(max) && max >= 1)) {
				throw new ThreeWsError(`feeMode "split": the facilitator does not advertise split support (extra.maxSplits) for ${a.network}. Use feeMode "ledger" or a split-capable facilitator.`, { code: 'split_unsupported', status: 500 });
			}
		}
		splitChecked = true;
	}

	function resourceUrlFor(ctx) {
		if (fixedResourceUrl) return fixedResourceUrl;
		if (publicOrigin) return new URL(ctx.path || '/', publicOrigin).toString();
		return ctx.url;
	}

	return async function paidHandler(...args) {
		const ctx = adapter.read(...args);
		let challenge;
		try {
			await assertSplitSupported();
			challenge = await buildChallengeAsync({
				price, asset, payTo, network, feePayer, maxTimeoutSeconds, acceptThree, threeAmount, fee,
				resourceUrl: resourceUrlFor(ctx), description, mimeType, extensions,
			});
		} catch (err) {
			return adapter.fail(ctx, err, args);
		}
		const accepts = challenge.accepts;
		const deny = (status, code, reason, settleBody) =>
			adapter.challenge(ctx, { ...challenge, error: code }, status, settleBody, reason);

		const header = ctx.header('payment-signature');
		if (!header) {
			if (ctx.header('x-payment')) return deny(402, 'invalid_x402_version', 'X-PAYMENT is x402 v1; send PAYMENT-SIGNATURE (v2)');
			return deny(402, 'payment_required', 'payment required');
		}

		// Decode + version check first so the replay key comes from a real payload.
		const decoded = decodePaymentSignature(header);
		if (!decoded.ok) return deny(decoded.status, decoded.code, decoded.reason);

		const key = replayKey(decoded.paymentPayload);
		if (!(await replayStore.reserve(key, ttlMs))) {
			return deny(402, 'duplicate_payment', 'this payment was already used or is being processed');
		}
		let keep = false; // keep the reservation when money may have moved
		try {
			const verified = await verifyPayment({ paymentHeader: header, requirements: accepts });
			if (!verified.ok) return deny(verified.status, verified.code, verified.reason);

			const split = fee ? feeSplit(verified.amount, fee.bps, fee.to) : null;
			const payment = {
				payer: verified.payer,
				network: verified.network,
				amount: verified.amount,
				asset: verified.accept.asset,
				accept: verified.accept,
				...(split ? { fee: { ...split, mode: fee.mode } } : {}),
			};
			const resourceUrl = resourceUrlFor(ctx);

			if (streaming && typeof adapter.stream === 'function') {
				// Settle-then-stream: the buyer is charged before the handler runs, so a
				// handler failure after this point is NOT refunded. Opt-in only.
				let settled;
				try {
					settled = await settlePayment({ verified, resourceUrl });
				} catch (err) {
					keep = err?.code !== 'settle_failed';
					return deny(err?.status === 503 ? 503 : 402, err?.code || 'settle_failed', err?.message, err?.body);
				}
				keep = true;
				fire(onSettled, { ...settled, ...(payment.fee ? { fee: payment.fee } : {}) });
				return adapter.stream(ctx, handler, payment, settled, args);
			}

			let dispatched;
			try {
				dispatched = await adapter.dispatch(ctx, handler, payment, args);
			} catch (err) {
				return adapter.fail(ctx, err, args);
			}
			if (dispatched.status >= 400) {
				// The handler answered with an error: do not charge for it.
				return adapter.release(ctx, dispatched, args);
			}

			let settled;
			try {
				settled = await settlePayment({ verified, resourceUrl });
			} catch (err) {
				keep = err?.code !== 'settle_failed';
				adapter.discard(ctx, dispatched);
				return deny(err?.status === 503 ? 503 : 402, err?.code || 'settle_failed', err?.message, err?.body);
			}
			keep = true;
			fire(onSettled, { ...settled, ...(payment.fee ? { fee: payment.fee } : {}) });
			return adapter.respond(ctx, dispatched, settled, args);
		} finally {
			if (!keep) await replayStore.release(key);
		}
	};
}

function fire(cb, receipt) {
	if (typeof cb !== 'function') return;
	try {
		const r = cb(receipt);
		if (r && typeof r.catch === 'function') r.catch(() => {});
	} catch {
		/* a webhook/log error must not unsettle a paid call */
	}
}

// ── adapters ───────────────────────────────────────────────────────────────

// Node / Express / Vercel: (req, res). The handler's writes are buffered so
// nothing reaches the buyer before settlement.
export const nodeAdapter = {
	read(req, res) {
		return { req, res, url: absoluteUrl(req), path: pathOf(req), header: (name) => headerOf(req, name) };
	},
	challenge(ctx, body, status, settleBody) {
		const { res } = ctx;
		if (res.headersSent || res.writableEnded) return undefined;
		res.statusCode = status;
		setHeader(res, 'content-type', 'application/json; charset=utf-8');
		setHeader(res, 'cache-control', 'no-store');
		setHeader(res, 'access-control-expose-headers', EXPOSE_HEADERS);
		setHeader(res, 'PAYMENT-REQUIRED', encodePaymentRequiredHeader(body));
		if (settleBody) setHeader(res, 'PAYMENT-RESPONSE', encodePaymentResponseHeader(settleBody));
		res.end(JSON.stringify(body));
		return undefined;
	},
	async dispatch(ctx, handler, payment) {
		const buffer = bufferNodeResponse(ctx.res);
		ctx._buffer = buffer;
		let value;
		try {
			value = await handler(ctx.req, ctx.res, payment);
		} catch (err) {
			buffer.restore();
			throw err;
		}
		return { value, status: ctx.res.statusCode || 200 };
	},
	release(ctx, dispatched) {
		const buffer = ctx._buffer;
		if (buffer.ended) {
			buffer.flush({});
		} else {
			buffer.restore();
			ctx.res.end(serialise(dispatched.value));
		}
		return undefined;
	},
	discard(ctx) {
		const buffer = ctx._buffer;
		if (buffer) buffer.restore();
		// Drop anything the handler queued; the 402 that follows replaces it.
		try { for (const h of ctx.res.getHeaderNames?.() ?? []) ctx.res.removeHeader(h); } catch { /* ignore */ }
		ctx.res.statusCode = 402;
	},
	respond(ctx, dispatched, settled) {
		const { res } = ctx;
		const buffer = ctx._buffer;
		const extra = {
			'PAYMENT-RESPONSE': encodePaymentResponseHeader(settled),
			'access-control-expose-headers': EXPOSE_HEADERS,
		};
		if (buffer.ended) {
			buffer.flush(extra);
			return settled;
		}
		buffer.restore();
		for (const [k, v] of Object.entries(extra)) setHeader(res, k, v);
		if (!res.statusCode) res.statusCode = 200;
		setHeader(res, 'content-type', 'application/json; charset=utf-8');
		res.end(serialise(dispatched.value));
		return settled;
	},
	async stream(ctx, handler, payment, settled) {
		const { res } = ctx;
		setHeader(res, 'PAYMENT-RESPONSE', encodePaymentResponseHeader(settled));
		setHeader(res, 'access-control-expose-headers', EXPOSE_HEADERS);
		await handler(ctx.req, ctx.res, payment);
		return settled;
	},
	fail(ctx, err) {
		const { res } = ctx;
		if (ctx._buffer) ctx._buffer.restore();
		if (res && !res.writableEnded && !res.headersSent) {
			res.statusCode = err?.status >= 400 && err.status < 600 ? err.status : 500;
			setHeader(res, 'content-type', 'application/json; charset=utf-8');
			res.end(JSON.stringify({ error: err?.code || 'handler_error', message: err?.message || 'the paid work failed; payment was not settled' }));
		}
		return undefined;
	},
};

function serialise(value) {
	if (value === undefined) return JSON.stringify({ ok: true });
	if (typeof value === 'string' || value instanceof Uint8Array) return value;
	return JSON.stringify(value);
}

function setHeader(res, k, v) {
	try { res.setHeader?.(k, v); } catch { /* headers already sent */ }
}

// Capture a ServerResponse's writes instead of sending them.
function bufferNodeResponse(res) {
	const orig = { write: res.write, end: res.end, writeHead: res.writeHead };
	const chunks = [];
	const state = { ended: false, cb: null };
	res.write = function bufferedWrite(chunk, enc, cb) {
		if (chunk) chunks.push(toBuffer(chunk, typeof enc === 'string' ? enc : undefined));
		const done = typeof enc === 'function' ? enc : cb;
		if (typeof done === 'function') done();
		return true;
	};
	res.end = function bufferedEnd(chunk, enc, cb) {
		if (chunk && typeof chunk !== 'function') chunks.push(toBuffer(chunk, typeof enc === 'string' ? enc : undefined));
		state.ended = true;
		state.cb = typeof chunk === 'function' ? chunk : typeof enc === 'function' ? enc : typeof cb === 'function' ? cb : null;
		return res;
	};
	res.writeHead = function bufferedWriteHead(status, ...rest) {
		if (typeof status === 'number') res.statusCode = status;
		const map = rest.find((r) => r && typeof r === 'object' && !Array.isArray(r));
		if (map) for (const [k, v] of Object.entries(map)) setHeader(res, k, v);
		return res;
	};
	function restore() {
		res.write = orig.write;
		res.end = orig.end;
		res.writeHead = orig.writeHead;
	}
	return {
		get ended() { return state.ended; },
		restore,
		flush(extraHeaders) {
			restore();
			for (const [k, v] of Object.entries(extraHeaders || {})) setHeader(res, k, v);
			orig.end.call(res, chunks.length ? Buffer.concat(chunks) : undefined);
			if (state.cb) { try { state.cb(); } catch { /* not ours */ } }
		},
	};
}

function toBuffer(chunk, enc) {
	if (Buffer.isBuffer(chunk)) return chunk;
	if (chunk instanceof Uint8Array) return Buffer.from(chunk);
	return Buffer.from(String(chunk), enc || 'utf8');
}

// Fetch-style: (Request) → Response. The handler gets (request, payment) and
// returns a Response or a JSON-able value.
export const fetchAdapter = {
	read(request) {
		let path = '/';
		try { const u = new URL(request.url); path = u.pathname + u.search; } catch { /* keep "/" */ }
		return { request, url: request?.url || '', path, header: (name) => request?.headers?.get?.(name) ?? null };
	},
	challenge(_ctx, body, status, settleBody) {
		const headers = {
			'cache-control': 'no-store',
			'access-control-expose-headers': EXPOSE_HEADERS,
			'PAYMENT-REQUIRED': encodePaymentRequiredHeader(body),
		};
		if (settleBody) headers['PAYMENT-RESPONSE'] = encodePaymentResponseHeader(settleBody);
		return jsonResponse(body, status, headers);
	},
	async dispatch(ctx, handler, payment) {
		const value = await handler(ctx.request, payment);
		const status = value instanceof Response ? value.status : 200;
		return { value, status };
	},
	release(_ctx, dispatched) {
		return dispatched.value instanceof Response ? dispatched.value : jsonResponse(dispatched.value ?? {}, dispatched.status);
	},
	discard(_ctx, dispatched) {
		if (dispatched?.value instanceof Response) dispatched.value.body?.cancel?.().catch?.(() => {});
	},
	respond(_ctx, dispatched, settled) {
		const value = dispatched.value;
		const add = {
			'PAYMENT-RESPONSE': encodePaymentResponseHeader(settled),
			'access-control-expose-headers': EXPOSE_HEADERS,
		};
		if (value instanceof Response) {
			const res = new Response(value.body, value);
			for (const [k, v] of Object.entries(add)) res.headers.set(k, v);
			return res;
		}
		return jsonResponse(value ?? { ok: true }, 200, add);
	},
	fail(_ctx, err) {
		const status = err?.status >= 400 && err.status < 600 ? err.status : 500;
		return jsonResponse({ error: err?.code || 'handler_error', message: err?.message || 'the paid work failed; payment was not settled' }, status);
	},
};

function headerOf(req, name) {
	const h = req?.headers;
	if (!h) return null;
	if (typeof h.get === 'function') return h.get(name) ?? null;
	const v = h[name] ?? h[name.toLowerCase()];
	return Array.isArray(v) ? v[0] : v ?? null;
}

function pathOf(req) {
	const u = req?.originalUrl || req?.url || '/';
	if (/^https?:\/\//.test(u)) { try { const x = new URL(u); return x.pathname + x.search; } catch { return '/'; } }
	return u;
}

// Used only when neither resourceUrl nor publicOrigin is configured (no
// receipts): the URL shown in the challenge. Host comes from the request.
function absoluteUrl(req) {
	if (typeof req?.url === 'string' && /^https?:\/\//.test(req.url)) return req.url;
	const host = headerOf(req, 'host') || 'localhost';
	const proto = headerOf(req, 'x-forwarded-proto') || 'https';
	return `${proto}://${host}${pathOf(req)}`;
}

function jsonResponse(body, status, headers = {}) {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}
