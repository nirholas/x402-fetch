// Verify x402 `offer-receipt` receipts (extensions/extension-offer-and-receipt.md)
// signed as JWS with ML-DSA-65, or with the ML-DSA-65 + Ed25519 hybrid used by
// @three-ws/x402-server (alg "ML-DSA-65+Ed25519": ML-DSA sig ‖ Ed25519 sig, both
// over the JWS signing input; both must verify).
//
// Spec §5.5 (JWS): parse, read kid, check payload.version, resolve kid to a key,
// verify the signature, confirm the key is authorized for payload.resourceUrl
// (§4.5.1), check issuedAt against policy. Authorization here is either an
// explicit trusted key for that kid, or a did:web kid whose domain is the
// resource's host (the DID-document approach in §4.5.1).

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ed25519 } from '@noble/curves/ed25519.js';

export const ALG_ML_DSA_65 = 'ML-DSA-65';
export const ALG_HYBRID = 'ML-DSA-65+Ed25519';
const ML_SIG = 3309;
const ML_PUB = 1952;
const ED_SIG = 64;

const te = new TextEncoder();
const td = new TextDecoder();

function b64u(str) {
	if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('invalid base64url');
	const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/** Decode a JWS compact string without verifying it. */
export function decodeJws(jws) {
	if (typeof jws !== 'string') throw new Error('JWS must be a string');
	const parts = jws.split('.');
	if (parts.length !== 3) throw new Error('JWS must have three parts');
	return {
		header: JSON.parse(td.decode(b64u(parts[0]))),
		payload: JSON.parse(td.decode(b64u(parts[1]))),
		signingInput: te.encode(`${parts[0]}.${parts[1]}`),
		signature: b64u(parts[2]),
	};
}

/**
 * Verify a JWS against ML-DSA-65 (+ Ed25519) public keys. Throws on failure.
 * @param {string} jws
 * @param {{ publicKey: Uint8Array, edPublicKey?: Uint8Array }} keys
 */
export function verifyPqJws(jws, keys) {
	const d = decodeJws(jws);
	const { alg, kid } = d.header ?? {};
	if (typeof kid !== 'string' || !kid) throw new Error('JWS header has no kid');
	if (!(keys?.publicKey instanceof Uint8Array) || keys.publicKey.length !== ML_PUB) throw new Error('an ML-DSA-65 public key (1952 bytes) is required');
	if (alg === ALG_ML_DSA_65) {
		if (d.signature.length !== ML_SIG || !ml_dsa65.verify(d.signature, d.signingInput, keys.publicKey)) {
			throw new Error('ML-DSA-65 signature does not verify');
		}
	} else if (alg === ALG_HYBRID) {
		if (!(keys.edPublicKey instanceof Uint8Array)) throw new Error('hybrid JWS needs an Ed25519 public key');
		if (d.signature.length !== ML_SIG + ED_SIG) throw new Error('hybrid signature has the wrong length');
		const ml = ml_dsa65.verify(d.signature.subarray(0, ML_SIG), d.signingInput, keys.publicKey);
		const ed = ed25519.verify(d.signature.subarray(ML_SIG), d.signingInput, keys.edPublicKey, { zip215: false });
		if (!ml || !ed) throw new Error(`hybrid signature does not verify (ml-dsa=${ml}, ed25519=${ed})`);
	} else {
		throw new Error(`unsupported JWS alg "${alg}"`);
	}
	return { header: d.header, payload: d.payload };
}

/** Parse a did:web DID URL ("did:web:api.example.com#key") into host + DID. */
export function parseDidWeb(kid) {
	const m = /^did:web:([^#:]+)(?::[^#]*)?#(.+)$/.exec(kid ?? '');
	if (!m) return null;
	return { host: decodeURIComponent(m[1]), did: kid.split('#')[0], fragment: m[2] };
}

/**
 * Resolve did:web kids from https://<host>/.well-known/did.json. Returns
 * { publicKey, edPublicKey? } for the kid (and kid + "-ed25519" for the hybrid half).
 */
export function didWebResolver({ fetch: f = globalThis.fetch } = {}) {
	const cache = new Map();
	return async (kid) => {
		const p = parseDidWeb(kid);
		if (!p) return null;
		if (!cache.has(p.host)) {
			cache.set(p.host, f(`https://${p.host}/.well-known/did.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
		}
		const doc = await cache.get(p.host);
		if (!doc || doc.id !== p.did) return null;
		const vm = (id) => (doc.verificationMethod ?? []).find((m) => m.id === id);
		const ml = vm(kid)?.publicKeyJwk;
		if (!ml || ml.kty !== 'AKP' || ml.alg !== ALG_ML_DSA_65) return null;
		const ed = vm(`${kid}-ed25519`)?.publicKeyJwk;
		return { publicKey: b64u(ml.pub), ...(ed?.crv === 'Ed25519' ? { edPublicKey: b64u(ed.x) } : {}), didWeb: true };
	};
}

/**
 * Check a receipt from a PAYMENT-RESPONSE against the request that paid for it.
 * Never throws: returns { verified, reason?, alg?, kid?, payload? }.
 *
 * @param {object} receipt  extensions["offer-receipt"].info.receipt
 * @param {object} ctx
 * @param {string} ctx.url        the URL this client requested
 * @param {string} ctx.network    the network it paid on
 * @param {string} ctx.payer      the address it paid from
 * @param {(kid: string) => any} ctx.resolveKey  kid → { publicKey, edPublicKey?, didWeb? } | null
 * @param {number} [ctx.maxAgeSeconds=300]
 * @param {number} [ctx.nowSeconds]
 */
export async function verifyOfferReceipt(receipt, ctx) {
	try {
		if (!receipt || receipt.format !== 'jws' || typeof receipt.signature !== 'string') {
			return { verified: false, reason: 'not a JWS receipt' };
		}
		const { header, payload } = decodeJws(receipt.signature);
		const base = { alg: header.alg, kid: header.kid, payload };
		if (payload?.version !== 1) return { ...base, verified: false, reason: `unsupported receipt version ${payload?.version}` };
		const keys = await ctx.resolveKey(header.kid);
		if (!keys) return { ...base, verified: false, reason: `no trusted key for kid ${header.kid}` };
		verifyPqJws(receipt.signature, keys);
		// Authorization (§4.5.1): a did:web key must belong to the resource's host.
		const resHost = new URL(payload.resourceUrl).host;
		if (keys.didWeb && parseDidWeb(header.kid)?.host !== resHost) {
			return { ...base, verified: false, reason: 'did:web key is not for the resource host' };
		}
		const want = new URL(ctx.url);
		if (resHost !== want.host) return { ...base, verified: false, reason: `receipt is for ${resHost}, request went to ${want.host}` };
		if (payload.network !== ctx.network) return { ...base, verified: false, reason: 'receipt network differs from the paid network' };
		if (String(payload.payer).toLowerCase() !== String(ctx.payer).toLowerCase()) return { ...base, verified: false, reason: 'receipt payer is not this wallet' };
		const now = ctx.nowSeconds ?? Math.floor(Date.now() / 1000);
		const maxAge = ctx.maxAgeSeconds ?? 300;
		if (!Number.isInteger(payload.issuedAt) || Math.abs(now - payload.issuedAt) > maxAge) {
			return { ...base, verified: false, reason: 'issuedAt is outside the accepted window' };
		}
		return { ...base, verified: true };
	} catch (err) {
		return { verified: false, reason: String(err?.message || err) };
	}
}
