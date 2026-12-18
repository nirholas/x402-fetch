// Wallet adapter: turns every accepted wallet form into the ClientEvmSigner the
// official @x402/evm `exact` client signs with ({ address, signTypedData }).
//
// Accepted inputs:
//   1. a 0x-hex private key string (Node) → viem LocalAccount
//   2. an EIP-1193 provider (window.ethereum) → eth_signTypedData_v4
//   3. a signer object: a viem LocalAccount, a viem WalletClient with an
//      account, or any { address, signTypedData(typedData) }

import { privateKeyToAccount } from 'viem/accounts';
import { bytesToHex } from 'viem';

/**
 * Build a signer from a raw private key with viem (audited secp256k1).
 * @param {string} pk 0x-prefixed 32-byte hex
 */
export function privateKeyToWallet(pk) {
	if (pk instanceof Uint8Array) pk = bytesToHex(pk);
	if (typeof pk !== 'string') throw new Error('x402: private key must be a 0x-hex string');
	const hex = pk.startsWith('0x') ? pk : `0x${pk}`;
	if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error('x402: private key must be 32 bytes of hex');
	return privateKeyToAccount(hex);
}

function isEip1193(w) {
	return !!w && typeof w === 'object' && typeof w.request === 'function';
}

const USER_REJECTED = /user rejected|user denied|rejected the request|cancell?ed|\b4001\b/i;

function eip712DomainType(domain) {
	const fields = [];
	if (domain.name !== undefined) fields.push({ name: 'name', type: 'string' });
	if (domain.version !== undefined) fields.push({ name: 'version', type: 'string' });
	if (domain.chainId !== undefined) fields.push({ name: 'chainId', type: 'uint256' });
	if (domain.verifyingContract !== undefined) fields.push({ name: 'verifyingContract', type: 'address' });
	if (domain.salt !== undefined) fields.push({ name: 'salt', type: 'bytes32' });
	return fields;
}

const jsonSafe = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/**
 * Resolve a wallet into a ClientEvmSigner. Async because an EIP-1193 provider
 * has to be asked for its account.
 * @returns {Promise<{ address: `0x${string}`, signTypedData: (td: any) => Promise<`0x${string}`> }>}
 */
export async function adaptWallet(wallet) {
	if (wallet == null) throw new Error('x402: a wallet is required');
	let signer;
	if (typeof wallet === 'string' || wallet instanceof Uint8Array) {
		signer = privateKeyToWallet(wallet);
	} else if (isEip1193(wallet) && typeof wallet.signTypedData !== 'function') {
		const accounts = await wallet.request({ method: 'eth_requestAccounts' });
		const address = Array.isArray(accounts) ? accounts[0] : null;
		if (!address) throw new Error('x402: wallet returned no account');
		signer = {
			address,
			signTypedData: (td) => wallet.request({
				method: 'eth_signTypedData_v4',
				params: [address, jsonSafe({ ...td, types: { EIP712Domain: eip712DomainType(td.domain), ...td.types } })],
			}),
		};
	} else if (typeof wallet.signTypedData === 'function') {
		const address = wallet.address ?? wallet.account?.address;
		if (!address) throw new Error('x402: wallet object must expose an `address`');
		// viem WalletClient needs the account passed explicitly; a LocalAccount ignores it.
		signer = wallet.account && !wallet.address
			? { address, signTypedData: (td) => wallet.signTypedData({ account: wallet.account, ...td }) }
			: wallet;
	} else {
		throw new Error('x402: unsupported wallet (pass a private key, an EIP-1193 provider, or { address, signTypedData })');
	}
	return {
		address: signer.address,
		async signTypedData(td) {
			try {
				return await signer.signTypedData(td);
			} catch (err) {
				if (USER_REJECTED.test(err?.message || String(err))) throw new Error('x402: user rejected payment');
				throw err;
			}
		},
	};
}
