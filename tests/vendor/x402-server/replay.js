// Vendored from nirholas/x402-server@d73d681 (src/replay.js) for the end-to-end receipt test.
// npm 12 refuses git dependencies by default, so the seller is copied, not installed.
// One payment, one response (docs/x402-correctness.md §3.4).
//
// Concurrent requests carrying the same payment must yield exactly one success,
// and a payment that already bought a response must not buy a second one. The
// facilitator's own checks (EIP-3009 nonce state, Solana signature dedupe) stop
// a second SETTLEMENT, but not a second run of your handler while the first
// settlement is still in flight. A reservation keyed by the payment closes that
// window: it is taken before verify, kept after a successful (or uncertain)
// settlement, and released only when no money can have moved.
//
// The default store is in-process memory. Behind a load balancer with several
// instances, pass a shared store (Redis SET NX PX, a Durable Object, a DB row
// with a unique key) implementing the same two methods.

import { createHash } from 'node:crypto';

/**
 * @typedef {object} ReplayStore
 * @property {(key: string, ttlMs: number) => Promise<boolean> | boolean} reserve
 *   Atomically claim `key` for `ttlMs`. Return false when it is already held.
 * @property {(key: string) => Promise<void> | void} release
 *   Drop a claim (only called when the payment provably did not settle).
 */

/** In-memory ReplayStore with lazy expiry. Single process only. */
export function createMemoryReplayStore({ now = () => Date.now(), maxEntries = 100_000 } = {}) {
	const held = new Map();
	function sweep() {
		const t = now();
		for (const [k, exp] of held) if (exp <= t) held.delete(k);
	}
	return {
		reserve(key, ttlMs) {
			const t = now();
			const exp = held.get(key);
			if (exp !== undefined && exp > t) return false;
			if (held.size >= maxEntries) sweep();
			if (held.size >= maxEntries) return false; // fail closed rather than forget a live claim
			held.set(key, t + ttlMs);
			return true;
		},
		release(key) {
			held.delete(key);
		},
		get size() {
			return held.size;
		},
	};
}

/**
 * Derive the replay key for a v2 PaymentPayload.
 *  - EVM exact (EIP-3009 and Permit2): (network, from, nonce). A second
 *    signature over the same nonce is the same payment.
 *  - SVM exact: SHA-256 of the signed transaction bytes.
 *  - Anything else: SHA-256 of the scheme payload.
 */
export function replayKey(paymentPayload) {
	const network = paymentPayload?.accepted?.network ?? 'unknown';
	const inner = paymentPayload?.payload ?? {};
	const auth = inner.authorization ?? inner.permit2Authorization;
	if (auth && typeof auth.from === 'string' && auth.nonce != null) {
		return `evm:${network}:${auth.from.toLowerCase()}:${String(auth.nonce).toLowerCase()}`;
	}
	if (typeof inner.transaction === 'string') {
		return `svm:${network}:${sha256(inner.transaction)}`;
	}
	return `raw:${network}:${sha256(JSON.stringify(inner))}`;
}

function sha256(s) {
	return createHash('sha256').update(String(s)).digest('hex');
}
