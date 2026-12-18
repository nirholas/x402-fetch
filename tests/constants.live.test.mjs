// Read-only check that PINNED_USDC matches the deployed contracts' EIP-712
// name/version. Skipped unless LIVE_RPC=1 (public eth_calls).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicClient, http, parseAbi } from 'viem';
import { PINNED_USDC } from '../src/index.js';

const ABI = parseAbi(['function name() view returns (string)', 'function version() view returns (string)']);
const RPCS = {
	'eip155:8453': 'https://base-rpc.publicnode.com',
	'eip155:42161': 'https://arbitrum-one-rpc.publicnode.com',
	'eip155:1': 'https://ethereum-rpc.publicnode.com',
	'eip155:10': 'https://optimism-rpc.publicnode.com',
	'eip155:84532': 'https://base-sepolia-rpc.publicnode.com',
};

test('PINNED_USDC name/version match the chain', { skip: process.env.LIVE_RPC !== '1' && 'set LIVE_RPC=1' }, async () => {
	for (const [net, pin] of Object.entries(PINNED_USDC)) {
		const c = createPublicClient({ transport: http(RPCS[net]) });
		assert.equal(await c.readContract({ address: pin.address, abi: ABI, functionName: 'name' }), pin.name, net);
		assert.equal(await c.readContract({ address: pin.address, abi: ABI, functionName: 'version' }), pin.version, net);
	}
});
