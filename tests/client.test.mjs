// x402-fetch tests. The seller is @three-ws/x402-server 1.x (official
// x402ResourceServer underneath) mounted as a fetch handler, so nothing touches
// the network; the facilitator is the official @x402/evm one over a simulated
// Base-mainnet USDC ledger (helpers/sim-facilitator.mjs). Buyer signatures are
// real secp256k1 signatures over the mainnet EIP-712 domain.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import {
	createX402Server, fetchAdapter, buildChallenge, generateReceiptKeys, createPqJwsSigner, didDocument,
} from './vendor/x402-server/index.js';
import {
	withX402, wrapFetchWithPayment, getPaymentReceipt, privateKeyToWallet, X402Error, X402SettlementPendingError, PINNED_USDC,
} from '../src/index.js';
import { createSimFacilitator } from './helpers/sim-facilitator.mjs';

const ORIGIN = 'https://api.example.test';
const newAccount = () => privateKeyToAccount(generatePrivateKey());
const PAY_TO = newAccount().address;

/** A seller as a fetch function: routes by path, records the raw requests it saw. */
function sellerFetch({ price = '10000', receipts, hooks, routeOpts = {}, extraRoutes = {} } = {}) {
	const sim = createSimFacilitator({ hooks });
	const seller = createX402Server({ facilitatorClient: sim.client, receipts });
	const seen = [];
	const route = seller.paid({ price, payTo: { base: PAY_TO }, publicOrigin: ORIGIN, adapter: fetchAdapter, ...routeOpts },
		async (req) => new Response(JSON.stringify({ ok: true, body: req.method === 'POST' ? await req.text() : null }), { headers: { 'content-type': 'application/json' } }));
	const f = async (input, init) => {
		const req = new Request(input, init);
		seen.push({ url: req.url, headers: Object.fromEntries(req.headers) });
		const path = new URL(req.url).pathname;
		if (extraRoutes[path]) return extraRoutes[path](req);
		if (path === '/free') return new Response('free');
		if (path === '/missing') return new Response('nope', { status: 404 });
		return route(req);
	};
	return { f, sim, seen };
}

/** Wallet wrapper that counts signatures. */
function counted(account) {
	const w = { address: account.address, calls: 0, signTypedData: async (td) => { w.calls++; return account.signTypedData(td); } };
	return w;
}

function fund(sim, account, amount = 5_000_000n) {
	sim.usdc.mint(account.address, amount);
	return account;
}

/** A hand-built 402 challenge returned by a fake seller. */
function fake402(accept, after) {
	let n = 0;
	return async (input, init) => {
		const req = new Request(input, init);
		if (n++ === 0 || !req.headers.get('payment-signature')) {
			const pr = { x402Version: 2, resource: { url: req.url, mimeType: 'application/json' }, accepts: [accept] };
			return new Response(JSON.stringify(pr), { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(pr), 'content-type': 'application/json' } });
		}
		return after(req);
	};
}

const baseAccept = (o = {}) => ({ ...buildChallenge({ price: '10000', payTo: { base: PAY_TO } }).accepts[0], ...o });

describe('paying a v2 seller', () => {
	test('pays with PAYMENT-SIGNATURE (v2), mainnet USDC domain, and the seller settles on the simulated chain', async () => {
		const { f, sim, seen } = sellerFetch();
		const buyer = fund(sim, newAccount());
		const pay = withX402(f, { wallet: buyer, maxPaymentUsd: 0.05 });
		const res = await pay(`${ORIGIN}/report`);
		assert.equal(res.status, 200);
		assert.deepEqual(await res.json(), { ok: true, body: null });
		const sent = seen[1].headers;
		assert.equal(sent['x-payment'], undefined, 'no v1 header');
		const payload = decodePaymentSignatureHeader(sent['payment-signature']);
		assert.equal(payload.x402Version, 2);
		assert.deepEqual(payload.accepted, baseAccept(), 'accepted echoes the offered requirement');
		assert.equal(payload.payload.authorization.to, PAY_TO);
		assert.equal(payload.payload.authorization.value, '10000');
		assert.equal(sim.usdc.balanceOf(PAY_TO), 10000n);
		const receipt = getPaymentReceipt(res);
		assert.equal(receipt.success, true);
		assert.match(receipt.transaction, /^0x[0-9a-f]{64}$/);
		assert.equal(pay.receipts.length, 1);
		assert.equal(pay.receipts[0].settlement.transaction, receipt.transaction);
		assert.equal(pay.budget.spentUsd(), 0.01);
	});

	test('fresh random 32-byte nonce per payment; validBefore within now + maxTimeoutSeconds', async () => {
		const { f, sim, seen } = sellerFetch();
		const pay = withX402(f, { wallet: fund(sim, newAccount()) });
		await pay(`${ORIGIN}/a`);
		await pay(`${ORIGIN}/b`);
		const auths = seen.filter((s) => s.headers['payment-signature']).map((s) => decodePaymentSignatureHeader(s.headers['payment-signature']).payload.authorization);
		assert.equal(auths.length, 2);
		assert.match(auths[0].nonce, /^0x[0-9a-f]{64}$/);
		assert.notEqual(auths[0].nonce, auths[1].nonce);
		const now = Math.floor(Date.now() / 1000);
		for (const a of auths) assert.ok(Number(a.validBefore) <= now + 60 + 5, `validBefore ${a.validBefore}`);
	});

	test('non-402 responses pass through untouched and nothing is signed', async () => {
		const { f } = sellerFetch();
		const w = counted(newAccount());
		const pay = withX402(f, w);
		assert.equal(await (await pay(`${ORIGIN}/free`)).text(), 'free');
		assert.equal((await pay(`${ORIGIN}/missing`)).status, 404);
		assert.equal(w.calls, 0);
		assert.equal(pay.receipts.length, 0);
	});

	test('POST bodies (string, Request object, stream) are sent again on the paid retry', async () => {
		const { f, sim } = sellerFetch();
		const pay = withX402(f, { wallet: fund(sim, newAccount()) });
		const a = await pay(`${ORIGIN}/p`, { method: 'POST', body: 'hello' });
		assert.equal((await a.json()).body, 'hello');
		const b = await pay(new Request(`${ORIGIN}/p`, { method: 'POST', body: 'from-request' }));
		assert.equal((await b.json()).body, 'from-request');
		const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('streamed')); c.close(); } });
		const c = await pay(`${ORIGIN}/p`, { method: 'POST', body: stream, duplex: 'half' });
		assert.equal((await c.json()).body, 'streamed');
	});
});

describe('limits enforced before signing', () => {
	test('maxPaymentUsd: a $5 challenge is refused and the wallet never signs', async () => {
		const { f } = sellerFetch({ price: '5000000' });
		const w = counted(newAccount());
		const pay = withX402(f, { wallet: w, maxPaymentUsd: 1 });
		await assert.rejects(pay(`${ORIGIN}/x`), (e) => e instanceof X402Error && /exceeds maxPaymentUsd|no acceptable|\$1/.test(e.message));
		assert.equal(w.calls, 0);
		assert.equal(pay.budget.spentUsd(), 0);
	});

	test('budget: the third $0.04 call against a $0.10 budget is refused before signing', async () => {
		const { f, sim } = sellerFetch({ price: '40000' });
		const w = counted(fund(sim, newAccount()));
		const pay = withX402(f, { wallet: w, maxPaymentUsd: 0.05, budget: { maxUsd: 0.1 } });
		assert.equal((await pay(`${ORIGIN}/1`)).status, 200);
		assert.equal((await pay(`${ORIGIN}/2`)).status, 200);
		await assert.rejects(pay(`${ORIGIN}/3`), (e) => /budget exhausted/.test(e.message));
		assert.equal(w.calls, 2);
	});

	test('budget: 6 concurrent calls with room for 2 → exactly 2 signatures', async () => {
		const { f, sim } = sellerFetch({ price: '40000' });
		const w = counted(fund(sim, newAccount()));
		const pay = withX402(f, { wallet: w, maxPaymentUsd: 0.05, budget: { maxUsd: 0.08 } });
		const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => pay(`${ORIGIN}/c${i}`)));
		assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
		assert.equal(w.calls, 2);
	});

	test('budget periodMs: spend rolls off after the window', async () => {
		const { createBudget } = await import('../src/index.js');
		let t = 0;
		const b = createBudget({ maxUsd: 0.05, periodMs: 1000, now: () => t });
		assert.ok(b.reserve(40000n) != null);
		assert.equal(b.reserve(40000n), null);
		t = 1500;
		assert.ok(b.reserve(40000n) != null);
	});

	test('allowedPayees: an unlisted payee is refused without signing', async () => {
		const { f } = sellerFetch();
		const w = counted(newAccount());
		const pay = withX402(f, { wallet: w, allowedPayees: [newAccount().address] });
		await assert.rejects(pay(`${ORIGIN}/x`), (e) => e.code === 'no_acceptable_requirement' && /allowedPayees/.test(e.message));
		assert.equal(w.calls, 0);
	});

	test('onPayment can veto; it sees amount, asset, network, payee and URL first', async () => {
		const { f, sim } = sellerFetch();
		const w = counted(fund(sim, newAccount()));
		let seen;
		const pay = withX402(f, { wallet: w, onPayment: (info) => { seen = info; return false; } });
		await assert.rejects(pay(`${ORIGIN}/v`), /declined by onPayment/);
		assert.equal(w.calls, 0);
		assert.deepEqual(seen, { amount: 0.01, atomic: '10000', asset: PINNED_USDC['eip155:8453'].address, network: 'eip155:8453', to: PAY_TO, requestUrl: `${ORIGIN}/v` });
		assert.equal(pay.budget.spentUsd(), 0, 'a vetoed payment does not count');
	});

	test('hostile challenges are refused: look-alike asset, wrong EIP-712 name, unknown network, other scheme, huge timeout', async () => {
		for (const [o, re] of [
			[{ asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02914' }, /not USDC/],
			[{ extra: { name: 'USDC', version: '2' } }, /EIP-712 domain/],
			[{ network: 'eip155:56', asset: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d' }, /not allowed|no acceptable/],
			[{ scheme: 'upto' }, /scheme|no acceptable/],
			[{ maxTimeoutSeconds: 31_536_000 }, /maxTimeoutSeconds/],
			[{ amount: '0' }, /amount|no acceptable/],
		]) {
			const w = counted(newAccount());
			const pay = withX402(fake402(baseAccept(o), () => new Response('should not get here')), { wallet: w });
			await assert.rejects(pay(`${ORIGIN}/h`), (e) => e instanceof X402Error && re.test(e.message), JSON.stringify(o));
			assert.equal(w.calls, 0, JSON.stringify(o));
		}
	});

	test('a hostile extra.decimals cannot shrink the price past the cap', async () => {
		const w = counted(newAccount());
		const pay = withX402(fake402(baseAccept({ amount: '5000000', extra: { name: 'USD Coin', version: '2', decimals: 18 } }), () => new Response('x')), { wallet: w, maxPaymentUsd: 1 });
		await assert.rejects(pay(`${ORIGIN}/d`), X402Error);
		assert.equal(w.calls, 0);
	});
});

describe('after signing', () => {
	test('settlement_pending → X402SettlementPendingError with the tx hash; the wallet signed exactly once', async () => {
		const tx = `0x${'cd'.repeat(32)}`;
		const w = counted(newAccount());
		const pay = withX402(fake402(baseAccept(), () => new Response('{}', {
			status: 402,
			headers: { 'PAYMENT-RESPONSE': encodePaymentResponseHeader({ success: false, errorReason: 'settlement_pending', transaction: tx, network: 'eip155:8453' }) },
		})), { wallet: w });
		await assert.rejects(pay(`${ORIGIN}/p`), (e) => e instanceof X402SettlementPendingError && e.transaction === tx);
		assert.equal(w.calls, 1);
		assert.equal(pay.budget.spentUsd(), 0.01, 'a pending payment still counts against the budget');
		assert.equal(pay.receipts[0].settlement.errorReason, 'settlement_pending');
	});

	test('a seller that still answers 402 after payment → payment_rejected, no second signature', async () => {
		const w = counted(newAccount());
		const pay = withX402(fake402(baseAccept(), () => new Response('{}', { status: 402 })), { wallet: w });
		await assert.rejects(pay(`${ORIGIN}/r`), (e) => e.code === 'payment_rejected');
		assert.equal(w.calls, 1);
		assert.equal(pay.budget.spentUsd(), 0.01);
	});

	test('a seller whose settle fails returns no content and the error carries its PAYMENT-RESPONSE', async () => {
		const { f, sim } = sellerFetch({ hooks: { settle: async () => ({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'eip155:8453' }) } });
		const pay = withX402(f, { wallet: fund(sim, newAccount()) });
		await assert.rejects(pay(`${ORIGIN}/s`), (e) => e.code === 'payment_rejected' && e.settlement.errorReason === 'insufficient_funds');
	});

	test('a rejected signature (user cancels in the wallet) releases the budget', async () => {
		const { f } = sellerFetch();
		const pay = withX402(f, { wallet: { address: newAccount().address, signTypedData: async () => { throw new Error('User rejected the request.'); } } });
		await assert.rejects(pay(`${ORIGIN}/u`), /user rejected/i);
		assert.equal(pay.budget.spentUsd(), 0);
	});
});

describe('wallet forms', () => {
	test('private key string, privateKeyToWallet, viem account and a WalletClient-like object all pay', async () => {
		const { f, sim } = sellerFetch();
		const pk = generatePrivateKey();
		const acct = privateKeyToAccount(pk);
		fund(sim, acct, 10_000_000n);
		for (const wallet of [pk, privateKeyToWallet(pk), acct, { account: acct, signTypedData: (a) => acct.signTypedData(a) }]) {
			const res = await withX402(f, { wallet })(`${ORIGIN}/w`);
			assert.equal(res.status, 200);
		}
	});

	test('EIP-1193 provider: eth_signTypedData_v4 JSON produces a signature the token accepts', async () => {
		const { f, sim } = sellerFetch();
		const acct = fund(sim, newAccount());
		const provider = {
			async request({ method, params }) {
				if (method === 'eth_requestAccounts') return [acct.address];
				if (method === 'eth_signTypedData_v4') {
					assert.equal(params[0], acct.address);
					const td = JSON.parse(params[1]);
					assert.deepEqual(td.types.EIP712Domain.map((x) => x.name), ['name', 'version', 'chainId', 'verifyingContract']);
					const { EIP712Domain, ...types } = td.types;
					return acct.signTypedData({ ...td, types });
				}
				throw new Error(`unexpected ${method}`);
			},
		};
		const res = await withX402(f, provider)(`${ORIGIN}/eip1193`);
		assert.equal(res.status, 200);
	});

	test('wrapFetchWithPayment(fetch, wallet, options) is the fetch-first alias', async () => {
		const { f, sim } = sellerFetch();
		const res = await wrapFetchWithPayment(f, fund(sim, newAccount()), { maxPaymentUsd: 0.02 })(`${ORIGIN}/alias`);
		assert.equal(res.status, 200);
	});
});

describe('post-quantum receipts from @three-ws/x402-server', () => {
	const KID = 'did:web:api.example.test#x402-receipts';

	async function run({ hybrid = false, clientKeys, require = false, didWeb = false } = {}) {
		const keys = generateReceiptKeys({ hybrid });
		const extraRoutes = { '/.well-known/did.json': () => Response.json(didDocument({ did: 'did:web:api.example.test', ...keys })) };
		const { f, sim } = sellerFetch({ receipts: { signer: createPqJwsSigner({ kid: KID, ...keys }) }, extraRoutes });
		const buyer = fund(sim, newAccount());
		const pay = withX402(f, {
			wallet: buyer,
			receipts: { trustedKeys: clientKeys === undefined ? { [KID]: keys } : clientKeys, require, didWeb },
		});
		return { pay, buyer, keys, res: await pay(`${ORIGIN}/report?q=1`) };
	}

	test('the seller signs an ML-DSA-65 receipt; the client verifies it and stores it in the log', async () => {
		const { pay, buyer, res } = await run();
		assert.equal(res.status, 200);
		const entry = pay.receipts[0];
		assert.equal(entry.receipt.verified, true, entry.receipt.reason);
		assert.equal(entry.receipt.alg, 'ML-DSA-65');
		assert.equal(entry.receipt.kid, KID);
		assert.deepEqual(Object.keys(entry.receipt.payload).sort(), ['issuedAt', 'network', 'payer', 'resourceUrl', 'version']);
		assert.equal(entry.receipt.payload.payer, buyer.address);
		assert.equal(entry.receipt.payload.resourceUrl, `${ORIGIN}/report?q=1`);
		assert.equal(getPaymentReceipt(res).offerReceipt.verified, true);
	});

	test('hybrid ML-DSA-65 + Ed25519 receipts verify', async () => {
		const { pay } = await run({ hybrid: true });
		assert.equal(pay.receipts[0].receipt.verified, true, pay.receipts[0].receipt.reason);
		assert.equal(pay.receipts[0].receipt.alg, 'ML-DSA-65+Ed25519');
	});

	test('a receipt signed by a key the client does not trust is recorded as unverified', async () => {
		const { pay } = await run({ clientKeys: { [KID]: generateReceiptKeys() } });
		assert.equal(pay.receipts[0].receipt.verified, false);
		assert.match(pay.receipts[0].receipt.reason, /does not verify/);
		const { pay: pay2 } = await run({ clientKeys: {} });
		assert.match(pay2.receipts[0].receipt.reason, /no trusted key/);
	});

	test('receipts.require turns an unverified receipt into an error (after payment, with the response attached)', async () => {
		await assert.rejects(run({ clientKeys: {}, require: true }), (e) => e.code === 'receipt_unverified' && e.response.status === 200);
	});

	test('did:web: the key is resolved from https://<resource host>/.well-known/did.json', async () => {
		const { pay } = await run({ clientKeys: {}, didWeb: true, hybrid: true });
		assert.equal(pay.receipts[0].receipt.verified, true, pay.receipts[0].receipt.reason);
	});
});
