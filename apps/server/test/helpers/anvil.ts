import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { vaultAbi, vaultDomain, BID_TYPES, type Bid } from '@sm/core';
import { Vault } from '../../src/chain/vault';

const CONTRACTS = fileURLToPath(new URL('../../../../contracts', import.meta.url));

export const mockUsdcAbi = parseAbi([
  'function mint(address to, uint256 amount)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address who) view returns (uint256)',
  'function setBlocked(address who, bool isBlocked)',
]);

// Anvil's well-known development keys.
const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9d86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
] as const;

function artifact(name: string): { abi: any; bytecode: Hex } {
  const path = `${CONTRACTS}/out/${name}.sol/${name}.json`;
  if (!existsSync(path)) execFileSync('forge', ['build', '--root', CONTRACTS], { stdio: 'ignore' });
  const json = JSON.parse(readFileSync(path, 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object };
}

/**
 * Starts anvil on a port it picks itself and resolves with that port once it is listening.
 * Asking the system for a free port first and handing it to anvil leaves a gap in which another
 * test file can be given the same one; its anvil then fails to start and the two files share a
 * chain.
 */
function startAnvil(): Promise<{ proc: ChildProcess; port: number }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('anvil', ['--port', '0'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error('anvil did not start within 30 seconds'));
    }, 30_000);
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`anvil exited before it was listening (code ${code})`));
    });
    proc.stdout!.on('data', (chunk: Buffer) => {
      // Keeps being read after start-up, so anvil never blocks on a full pipe.
      if (out === null) return;
      out += chunk.toString();
      const listening = /Listening on [^:\s]+:(\d+)/.exec(out);
      if (!listening) return;
      out = null as unknown as string;
      clearTimeout(timer);
      proc.removeAllListeners('exit');
      resolve({ proc, port: Number(listening[1]) });
    });
  });
}

export interface Chain {
  rpcUrl: string;
  chainId: number;
  publicClient: PublicClient;
  usdc: Hex;
  vaultAddress: Hex;
  vault: Vault;
  owner: PrivateKeyAccount;
  operator: PrivateKeyAccount;
  buyer: PrivateKeyAccount;
  seller: PrivateKeyAccount;
  other: PrivateKeyAccount;
  wallet(account: PrivateKeyAccount): WalletClient;
  /** Mints test USDC to `account` and deposits it into the vault. */
  fund(account: PrivateKeyAccount, micro: bigint): Promise<void>;
  usdcBalance(address: string): Promise<bigint>;
  signBid(account: PrivateKeyAccount, bid: Bid): Promise<Hex>;
  /** Unix seconds of the latest block. */
  chainNow(): Promise<bigint>;
  /** Mines `blocks` empty blocks, two seconds apart as on Base. */
  mine(blocks: number): Promise<void>;
  stop(): void;
}

/** Starts a private anvil node with MockUSDC and StardustVault deployed. */
export async function startChain(): Promise<Chain> {
  const { proc, port } = await startAnvil();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const transport = http(rpcUrl);
  // No caching of the block number. viem otherwise hands back a number up to `pollingInterval`
  // old, and a test that starts its mirror from "the current block" then starts a block or two
  // early and replays the end of the test before it.
  const publicClient = createPublicClient({ chain: foundry, transport, pollingInterval: 50, cacheTime: 0 }) as PublicClient;

  for (let i = 0; ; i++) {
    try {
      await publicClient.getBlockNumber();
      break;
    } catch (err) {
      if (i > 100) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const [owner, operator, buyer, seller, other] = KEYS.map((k) => privateKeyToAccount(k)) as [
    PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount, PrivateKeyAccount,
  ];
  const wallet = (account: PrivateKeyAccount) => createWalletClient({ account, chain: foundry, transport }) as WalletClient;
  // Give every test account gas money, whatever keys they are.
  for (const account of [owner, operator, buyer, seller, other]) {
    await publicClient.request({ method: 'anvil_setBalance' as any, params: [account.address, '0x56BC75E2D63100000'] as any });
  }

  async function deploy(name: string, args: unknown[]): Promise<Hex> {
    const { abi, bytecode } = artifact(name);
    const hash = await wallet(owner).deployContract({ abi, bytecode, args, account: owner, chain: foundry });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    return receipt.contractAddress!;
  }

  const usdc = await deploy('MockUSDC', []);
  const vaultAddress = await deploy('StardustVault', [
    usdc, owner.address, operator.address, owner.address, 2_000_000_000n, 50_000_000_000n, 10_000_000_000n,
  ]);

  async function send(account: PrivateKeyAccount, address: Hex, abi: any, functionName: string, args: unknown[]) {
    const hash = await wallet(account).writeContract({ address, abi, functionName, args, account, chain: foundry });
    await publicClient.waitForTransactionReceipt({ hash });
  }

  const vault = new Vault({ rpcUrl, address: vaultAddress, operatorKey: KEYS[1], chainId: foundry.id, confirmations: 0, startBlock: 0n });
  const domain = vaultDomain(foundry.id, vaultAddress);

  return {
    rpcUrl,
    chainId: foundry.id,
    publicClient,
    usdc,
    vaultAddress,
    vault,
    owner,
    operator,
    buyer,
    seller,
    other,
    wallet,
    async fund(account, micro) {
      await send(owner, usdc, mockUsdcAbi, 'mint', [account.address, micro]);
      await send(account, usdc, mockUsdcAbi, 'approve', [vaultAddress, micro]);
      await send(account, vaultAddress, vaultAbi, 'deposit', [micro]);
    },
    usdcBalance: (address) =>
      publicClient.readContract({ address: usdc, abi: mockUsdcAbi, functionName: 'balanceOf', args: [address as Hex] }),
    signBid: (account, bid) => account.signTypedData({ domain, types: BID_TYPES, primaryType: 'Bid', message: bid }),
    async chainNow() {
      return (await publicClient.getBlock()).timestamp;
    },
    async mine(blocks) {
      await publicClient.request({ method: 'anvil_mine' as any, params: [`0x${blocks.toString(16)}`, '0x2'] as any });
    },
    stop: () => void proc.kill(),
  };
}

export interface RpcLimits {
  /** Most blocks one eth_getLogs call may span. */
  maxLogRange?: bigint;
  /** How many blocks back from the tip the node still has contract state for. */
  stateDepth?: bigint;
  /** Fail this many of the next contract reads, then recover. */
  failReads?: number;
  /** eth_getLogs calls seen so far. */
  logQueries: number;
}

/**
 * A view of the chain's contract through a node that behaves like a hosted one: log queries
 * limited to a block range, and contract state kept only for recent blocks. Anvil itself allows
 * any range and keeps everything, so the limits are applied by a relay in front of it.
 */
export async function restrictedVault(
  chain: Chain,
  limits: Omit<RpcLimits, 'logQueries'>,
  opts: { confirmations?: number; logChunk?: number } = {},
): Promise<{ vault: Vault; rpc: RpcLimits; stop(): void }> {
  const rpc: RpcLimits = { ...limits, logQueries: 0 };
  const forward = async (body: unknown) =>
    (await fetch(chain.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();

  async function refusal(call: { method: string; params?: any[] }): Promise<string | undefined> {
    if (call.method === 'eth_getLogs') {
      rpc.logQueries++;
      const { fromBlock, toBlock } = call.params![0];
      if (rpc.maxLogRange !== undefined && BigInt(toBlock) - BigInt(fromBlock) + 1n > rpc.maxLogRange) {
        return `eth_getLogs is limited to a ${rpc.maxLogRange} block range`;
      }
    }
    if (call.method === 'eth_call') {
      if (rpc.failReads) {
        rpc.failReads--;
        return 'node unavailable';
      }
      const at = call.params![1];
      if (rpc.stateDepth !== undefined && typeof at === 'string' && at.startsWith('0x')) {
        const tip = BigInt(((await forward({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] })) as { result: string }).result);
        if (BigInt(at) + rpc.stateDepth < tip) return 'missing trie node: state is not available for this block';
      }
    }
    return undefined;
  }

  const server = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', async () => {
      const call = JSON.parse(raw);
      const message = await refusal(call);
      const answer = message ? { jsonrpc: '2.0', id: call.id, error: { code: -32000, message } } : await forward(call);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const vault = new Vault({
    rpcUrl: `http://127.0.0.1:${port}`, address: chain.vaultAddress, operatorKey: KEYS[1], chainId: chain.chainId, confirmations: 0, startBlock: 0n, ...opts,
  });
  return { vault, rpc, stop: () => void server.close() };
}
