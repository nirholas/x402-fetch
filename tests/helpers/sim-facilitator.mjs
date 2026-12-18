// Test double: the OFFICIAL @x402/evm `exact` facilitator running against a
// simulated USDC contract instead of a real chain.
//
// What is real: the facilitator code (@x402/core x402Facilitator + @x402/evm
// ExactEvmScheme), the buyer signatures (viem, secp256k1), and the token's
// EIP-712 domain, which is Base MAINNET USDC's: name "USD Coin", version "2",
// chainId 8453, verifyingContract 0x8335…2913. A signature made with any other
// domain (e.g. the testnet name "USDC") fails here exactly as it would on chain.
//
// What is simulated: balances, nonce state and transaction hashes. Nothing here
// talks to a network. The fork test (test/fork.test.js) runs the same flow
// against a real Base mainnet fork when FORK_RPC_URL/ANVIL is available.

import http from 'node:http';
import {
	decodeFunctionData,
	encodeFunctionResult,
	keccak256,
	parseAbi,
	recoverTypedDataAddress,
	verifyTypedData,
	encodePacked,
	serializeSignature,
	getAddress,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { x402Facilitator } from '@x402/core/facilitator';
import { ExactEvmScheme } from '@x402/evm/exact/facilitator';

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const BASE_USDC_DOMAIN = { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: BASE_USDC };
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const TOKEN_ABI = parseAbi([
	'function balanceOf(address) view returns (uint256)',
	'function name() view returns (string)',
	'function version() view returns (string)',
	'function authorizationState(address,bytes32) view returns (bool)',
	'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)',
	'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)',
]);

const TRANSFER_TYPES = {
	TransferWithAuthorization: [
		{ name: 'from', type: 'address' },
		{ name: 'to', type: 'address' },
		{ name: 'value', type: 'uint256' },
		{ name: 'validAfter', type: 'uint256' },
		{ name: 'validBefore', type: 'uint256' },
		{ name: 'nonce', type: 'bytes32' },
	],
};

/** A simulated USDC (EIP-3009) ledger. */
export function createSimUsdc({ now = () => Math.floor(Date.now() / 1000) } = {}) {
	const balances = new Map();
	const usedNonces = new Set();
	const txs = [];

	async function checkTransfer(args) {
		const [from, to, value, validAfter, validBefore, nonce, ...sigParts] = args;
		const signature = sigParts.length === 1
			? sigParts[0]
			: serializeSignature({ v: BigInt(sigParts[0]), r: sigParts[1], s: sigParts[2] });
		const signer = await recoverTypedDataAddress({
			domain: BASE_USDC_DOMAIN, types: TRANSFER_TYPES, primaryType: 'TransferWithAuthorization',
			message: { from, to, value, validAfter, validBefore, nonce }, signature,
		});
		if (getAddress(signer) !== getAddress(from)) throw new Error('FiatTokenV2: invalid signature');
		const t = BigInt(now());
		if (t <= BigInt(validAfter)) throw new Error('FiatTokenV2: authorization is not yet valid');
		if (t >= BigInt(validBefore)) throw new Error('FiatTokenV2: authorization is expired');
		const key = `${getAddress(from)}:${nonce}`;
		if (usedNonces.has(key)) throw new Error('FiatTokenV2: authorization is used or canceled');
		if ((balances.get(getAddress(from)) ?? 0n) < BigInt(value)) throw new Error('ERC20: transfer amount exceeds balance');
		return { from: getAddress(from), to: getAddress(to), value: BigInt(value), key };
	}

	function read(functionName, args) {
		switch (functionName) {
			case 'balanceOf': return balances.get(getAddress(args[0])) ?? 0n;
			case 'name': return BASE_USDC_DOMAIN.name;
			case 'version': return BASE_USDC_DOMAIN.version;
			case 'authorizationState': return usedNonces.has(`${getAddress(args[0])}:${args[1]}`);
			default: throw new Error(`sim: unsupported read ${functionName}`);
		}
	}

	const facilitatorAccount = privateKeyToAccount(generatePrivateKey());

	const signer = {
		getAddresses: () => [facilitatorAccount.address],
		async readContract({ address, functionName, args = [] }) {
			if (getAddress(address) === getAddress(MULTICALL3) && functionName === 'tryAggregate') {
				const [, calls] = args;
				const out = [];
				for (const c of calls) {
					try {
						const d = decodeFunctionData({ abi: TOKEN_ABI, data: c.callData });
						let result;
						if (d.functionName === 'transferWithAuthorization') {
							await checkTransfer(d.args);
							out.push({ success: true, returnData: '0x' });
							continue;
						}
						result = read(d.functionName, d.args ?? []);
						out.push({ success: true, returnData: encodeFunctionResult({ abi: TOKEN_ABI, functionName: d.functionName, result }) });
					} catch {
						out.push({ success: false, returnData: '0x' });
					}
				}
				return out;
			}
			if (getAddress(address) !== getAddress(BASE_USDC)) throw new Error(`sim: no contract at ${address}`);
			if (functionName === 'transferWithAuthorization') {
				await checkTransfer(args); // eth_call simulation: no state change
				return undefined;
			}
			return read(functionName, args);
		},
		verifyTypedData: (a) => verifyTypedData(a),
		async writeContract({ address, functionName, args }) {
			if (getAddress(address) !== getAddress(BASE_USDC) || functionName !== 'transferWithAuthorization') {
				throw new Error(`sim: unsupported write ${functionName}`);
			}
			const t = await checkTransfer(args);
			usedNonces.add(t.key);
			balances.set(t.from, balances.get(t.from) - t.value);
			balances.set(t.to, (balances.get(t.to) ?? 0n) + t.value);
			const hash = keccak256(encodePacked(['string', 'uint256'], [t.key, BigInt(txs.length)]));
			txs.push({ hash, ...t });
			return hash;
		},
		async sendTransaction() { throw new Error('sim: sendTransaction not supported'); },
		async waitForTransactionReceipt() { return { status: 'success' }; },
		async getCode({ address }) { return getAddress(address) === getAddress(BASE_USDC) ? '0x6080604052' : '0x'; },
	};

	return {
		signer,
		txs,
		mint(addr, amount) { balances.set(getAddress(addr), (balances.get(getAddress(addr)) ?? 0n) + BigInt(amount)); },
		balanceOf(addr) { return balances.get(getAddress(addr)) ?? 0n; },
	};
}

/**
 * An in-process FacilitatorClient made of the official x402Facilitator over the
 * simulated USDC. `hooks` lets a test make settle fail, hang or go pending.
 */
export function createSimFacilitator({ now, hooks = {} } = {}) {
	const usdc = createSimUsdc({ now });
	const facilitator = new x402Facilitator();
	facilitator.register('eip155:8453', new ExactEvmScheme(usdc.signer));
	const calls = { verify: 0, settle: 0 };
	const client = {
		async getSupported() {
			const s = await facilitator.getSupported();
			return hooks.supported ? hooks.supported(s) : s;
		},
		async verify(payload, req) {
			calls.verify++;
			if (hooks.verify) return hooks.verify(payload, req, () => facilitator.verify(payload, req));
			return facilitator.verify(payload, req);
		},
		async settle(payload, req) {
			calls.settle++;
			if (hooks.settle) return hooks.settle(payload, req, () => facilitator.settle(payload, req));
			return facilitator.settle(payload, req);
		},
	};
	return { client, usdc, calls, facilitator };
}

/** Serve a FacilitatorClient over HTTP (/verify, /settle, /supported) for HTTPFacilitatorClient tests. */
export async function serveFacilitator(client) {
	const server = http.createServer(async (req, res) => {
		try {
			let body = '';
			for await (const c of req) body += c;
			let out;
			if (req.url === '/supported') out = await client.getSupported();
			else if (req.url === '/verify') { const b = JSON.parse(body); out = await client.verify(b.paymentPayload, b.paymentRequirements); }
			else if (req.url === '/settle') { const b = JSON.parse(body); out = await client.settle(b.paymentPayload, b.paymentRequirements); }
			else { res.statusCode = 404; return res.end('{}'); }
			res.setHeader('content-type', 'application/json');
			res.end(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
		} catch (err) {
			res.statusCode = 500;
			res.end(JSON.stringify({ error: String(err?.message || err) }));
		}
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
