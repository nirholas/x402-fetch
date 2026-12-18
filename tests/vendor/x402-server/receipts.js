// Vendored from nirholas/x402-server@d73d681 (src/receipts.js) for the end-to-end receipt test.
// npm 12 refuses git dependencies by default, so the seller is copied, not installed.
// Post-quantum signed receipts (and offers) for the x402 `offer-receipt`
// extension (coinbase/x402 specs/extensions/extension-offer-and-receipt.md).
//
// The extension allows `format: "jws"` with any `alg`. This module provides a
// JWS signer for the official @x402/extensions issuer that signs with
// ML-DSA-65 (FIPS 204, @noble/post-quantum), optionally in a hybrid with
// Ed25519 where BOTH signatures must verify, plus the matching verifier.
//
// What this does and does not protect (be exact, see docs/x402-correctness.md §7):
//   - The RECEIPT stays unforgeable after secp256k1/Ed25519 fall: a buyer can
//     keep it as proof that this seller acknowledged payment for a resource.
//   - The PAYMENT itself is NOT post-quantum. USDC transferWithAuthorization
//     checks secp256k1 ECDSA and Solana checks Ed25519; nothing here changes that.
//
// JWS details:
//   alg "ML-DSA-65"          signature = ML-DSA-65(signingInput)               (3309 bytes)
//   alg "ML-DSA-65+Ed25519"  signature = ML-DSA-65(signingInput) || Ed25519(signingInput)
//                            (3309 + 64 bytes). This hybrid label is local to this
//                            package, NOT an IANA-registered JOSE algorithm; only
//                            verifiers that know it (this package, @three-ws/x402-fetch)
//                            accept it. Both halves must verify.
//   signingInput = ASCII(base64url(header) + "." + base64url(JCS(payload)))  (RFC 7515)
//   header = { alg, kid } exactly as the extension requires (§3.3).

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ed25519 } from '@noble/curves/ed25519.js';

export const ALG_ML_DSA_65 = 'ML-DSA-65';
export const ALG_HYBRID = 'ML-DSA-65+Ed25519';

const ML_DSA_65_SIG_BYTES = 3309;
const ML_DSA_65_PUB_BYTES = 1952;
const ED25519_SIG_BYTES = 64;

/** base64url without padding (RFC 7515 §2). */
export function b64urlEncode(bytes) {
	return Buffer.from(bytes).toString('base64url');
}

/** Strict base64url decode: rejects padding and characters outside the alphabet. */
export function b64urlDecode(str) {
	if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) {
		throw new Error('invalid base64url');
	}
	return new Uint8Array(Buffer.from(str, 'base64url'));
}

/**
 * Generate a fresh receipt-signing key set. Keep `secretKey`/`edSecretKey` in a
 * secret store; publish `publicKey`/`edPublicKey` (see didDocument()).
 * @param {{ hybrid?: boolean, seed?: Uint8Array }} [opts]
 */
export function generateReceiptKeys({ hybrid = false, seed } = {}) {
	const ml = ml_dsa65.keygen(seed ?? globalThis.crypto.getRandomValues(new Uint8Array(32)));
	const out = { alg: hybrid ? ALG_HYBRID : ALG_ML_DSA_65, publicKey: ml.publicKey, secretKey: ml.secretKey };
	if (hybrid) {
		const edSecretKey = ed25519.utils.randomSecretKey();
		out.edSecretKey = edSecretKey;
		out.edPublicKey = ed25519.getPublicKey(edSecretKey);
	}
	return out;
}

/**
 * Build a JWSSigner (the interface @x402/extensions/offer-receipt expects:
 * `{ kid, format: "jws", algorithm, sign(signingInput) → base64url signature }`).
 *
 * @param {object} keys
 * @param {string} keys.kid  DID URL naming the key, e.g. "did:web:api.example.com#x402-receipts".
 * @param {Uint8Array} keys.secretKey  ML-DSA-65 secret key (4032 bytes).
 * @param {Uint8Array} [keys.edSecretKey]  Ed25519 secret key (32 bytes). Present → hybrid.
 */
export function createPqJwsSigner({ kid, secretKey, edSecretKey }) {
	if (typeof kid !== 'string' || !kid) throw new Error('createPqJwsSigner: `kid` (a DID URL) is required');
	if (!(secretKey instanceof Uint8Array)) throw new Error('createPqJwsSigner: `secretKey` (ML-DSA-65) is required');
	const hybrid = edSecretKey instanceof Uint8Array;
	return {
		kid,
		format: 'jws',
		algorithm: hybrid ? ALG_HYBRID : ALG_ML_DSA_65,
		async sign(signingInput) {
			const ml = ml_dsa65.sign(signingInput, secretKey);
			if (!hybrid) return b64urlEncode(ml);
			const ed = ed25519.sign(signingInput, edSecretKey);
			const both = new Uint8Array(ml.length + ed.length);
			both.set(ml, 0);
			both.set(ed, ml.length);
			return b64urlEncode(both);
		},
	};
}

/**
 * Verify a JWS compact string produced by createPqJwsSigner and return its
 * payload. Throws on any failure. Verifies the signature only; the caller must
 * still check signer authorization (spec §4.5.1) by resolving `kid` to a key it
 * trusts for the resource's origin — pass that key in `keys`.
 *
 * @param {string} jws
 * @param {{ publicKey: Uint8Array, edPublicKey?: Uint8Array, kid?: string }} keys
 * @param {{ allowedAlgs?: string[] }} [opts]
 */
export function verifyPqJws(jws, keys, { allowedAlgs = [ALG_ML_DSA_65, ALG_HYBRID] } = {}) {
	if (typeof jws !== 'string') throw new Error('JWS must be a string');
	const parts = jws.split('.');
	if (parts.length !== 3) throw new Error('JWS must have three parts');
	const [h, p, s] = parts;
	const header = JSON.parse(Buffer.from(b64urlDecode(h)).toString('utf8'));
	if (!header || typeof header !== 'object') throw new Error('JWS header is not an object');
	if (!allowedAlgs.includes(header.alg)) throw new Error(`JWS alg "${header.alg}" is not allowed`);
	if (typeof header.kid !== 'string' || !header.kid) throw new Error('JWS header has no kid');
	if (keys.kid && keys.kid !== header.kid) throw new Error(`JWS kid "${header.kid}" is not the expected "${keys.kid}"`);
	if (!(keys.publicKey instanceof Uint8Array) || keys.publicKey.length !== ML_DSA_65_PUB_BYTES) {
		throw new Error('verifyPqJws: an ML-DSA-65 publicKey (1952 bytes) is required');
	}
	const sig = b64urlDecode(s);
	const input = new TextEncoder().encode(`${h}.${p}`);
	if (header.alg === ALG_ML_DSA_65) {
		if (sig.length !== ML_DSA_65_SIG_BYTES) throw new Error('ML-DSA-65 signature has the wrong length');
		if (!ml_dsa65.verify(sig, input, keys.publicKey)) throw new Error('ML-DSA-65 signature does not verify');
	} else {
		if (!(keys.edPublicKey instanceof Uint8Array)) throw new Error('hybrid JWS needs edPublicKey');
		if (sig.length !== ML_DSA_65_SIG_BYTES + ED25519_SIG_BYTES) throw new Error('hybrid signature has the wrong length');
		const ml = sig.subarray(0, ML_DSA_65_SIG_BYTES);
		const ed = sig.subarray(ML_DSA_65_SIG_BYTES);
		const mlOk = ml_dsa65.verify(ml, input, keys.publicKey);
		const edOk = ed25519.verify(ed, input, keys.edPublicKey, { zip215: false });
		if (!mlOk || !edOk) throw new Error(`hybrid signature does not verify (ml-dsa=${mlOk}, ed25519=${edOk})`);
	}
	return { header, payload: JSON.parse(Buffer.from(b64urlDecode(p)).toString('utf8')) };
}

/**
 * A did:web DID document publishing the receipt keys, to serve at
 * `https://<host>/.well-known/did.json` so verifiers can resolve `kid` (spec
 * §4.5.1, DID document approach). ML-DSA keys use the JOSE "AKP" key type
 * (draft-ietf-cose-dilithium); the Ed25519 half of a hybrid is an OKP JWK.
 *
 * @param {{ did: string, fragment?: string, publicKey: Uint8Array, edPublicKey?: Uint8Array }} opts
 */
export function didDocument({ did, fragment = 'x402-receipts', publicKey, edPublicKey }) {
	if (!/^did:web:/.test(did)) throw new Error('didDocument: did must be a did:web identifier');
	const id = `${did}#${fragment}`;
	const methods = [
		{ id, type: 'JsonWebKey', controller: did, publicKeyJwk: { kty: 'AKP', alg: ALG_ML_DSA_65, pub: b64urlEncode(publicKey) } },
	];
	if (edPublicKey) {
		methods.push({ id: `${id}-ed25519`, type: 'JsonWebKey', controller: did, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: b64urlEncode(edPublicKey) } });
	}
	return {
		'@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
		id: did,
		verificationMethod: methods,
		assertionMethod: methods.map((m) => m.id),
	};
}
