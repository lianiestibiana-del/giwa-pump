/**
 * Read-only live check for GIWA PUMP. Sends NO transactions and needs no keys.
 * Prints the pinned SDK deployment catalog, reads the latest GIWA Sepolia
 * block, reads one existing Config (a read test only — NOT this project's
 * Config), and probes the Ammora Data API launch discovery endpoint.
 */
import {
  AmmoraDataApiClient,
  getAmmoraV4ConfigAtBlock,
  getAmmoraV4NextConfigId,
  giwaSepoliaAutoRouteDeployment as deployment,
} from "@ammora-protocol/sdk";
import { createPublicClient, http } from "viem";

const { chain, contracts } = deployment;
console.log("Pinned SDK deployment catalog (@ammora-protocol/sdk 0.4.4):");
console.log(`  chain: ${chain.name} (${chain.id}) rpc=${chain.rpcUrls[0]}`);
console.log(`  protocolVersion: ${contracts.launch.protocolVersion}`);
console.log(`  launch factory: ${contracts.launch.factory}`);
console.log(`  config registry: ${contracts.launch.configRegistry}`);
console.log(`  fee policy: ${contracts.launch.feePolicy}`);
console.log(`  WETH (wrapped native): ${contracts.tokens.wrappedNative}`);

if (chain.id !== 91342 || contracts.launch.protocolVersion !== 4) {
  console.error("FAIL: catalog does not match GIWA Sepolia / protocol v4 expectations.");
  process.exit(1);
}

const client = createPublicClient({
  transport: http(chain.rpcUrls[0], { timeout: 60_000, retryCount: 1 }),
});

let rpcOk = false;
try {
  const [blockNumber, chainId] = await Promise.all([client.getBlockNumber(), client.getChainId()]);
  console.log(`RPC read OK: chainId=${chainId} latestBlock=${blockNumber}`);
  const nextConfigId = await getAmmoraV4NextConfigId(client, contracts.launch.configRegistry, blockNumber);
  console.log(`RPC read OK: nextConfigId=${nextConfigId} (configs 0..${nextConfigId - 1n} may exist)`);

  // Read-test an existing Config. Config 0 may be invalid; try a few ids.
  let read = false;
  for (const id of [1n, 2n, 3n]) {
    if (id >= nextConfigId) break;
    try {
      const snapshot = await getAmmoraV4ConfigAtBlock(client, contracts.launch.configRegistry, id, blockNumber);
      console.log(
        `Config read OK (existing Config #${id}, read test only — not GIWA PUMP's): ` +
          `enabled=${snapshot.enabled} owner=${snapshot.identity.owner} ` +
          `cliffFeeBps=${snapshot.config.cliffFeeBps} ` +
          `creatorShareOfNonProtocolBps=${snapshot.config.creatorShareOfNonProtocolBps} ` +
          `quoteToken=${snapshot.config.quoteToken} poolCreationFee=${snapshot.config.poolCreationFee}`,
      );
      read = true;
      break;
    } catch (error) {
      console.log(`Config #${id} read failed: ${String(error.message ?? error).split("\n")[0]}`);
    }
  }
  if (!read) console.log("Config read: no readable sample Config found.");
  rpcOk = chainId === 91342;
} catch (error) {
  console.error(`RPC read FAILED: ${String(error.message ?? error).split("\n")[0]}`);
}

try {
  // Reusable-body fetcher: preserves the real HTTP status on error responses.
  const fetcher = async (input, init) => {
    const response = await fetch(input, init);
    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      json: async () => JSON.parse(text),
      text: async () => text,
    };
  };
  const api = new AmmoraDataApiClient(
    process.env.VITE_AMMORA_DATA_API_URL || "https://ammora-giwa-sepolia-data.fly.dev",
    fetcher,
  );
  const launches = await api.getLaunches({ chainId: 91342n });
  console.log(`Data API OK: getLaunches returned ${launches.items.length} launches, nextCursor=${launches.nextCursor}`);
  if (launches.items[0]) {
    const first = launches.items[0];
    console.log(`  first: token=${first.address} curve=${first.curveAddress} status=${first.status} configId=${first.configId}`);
  }
} catch (error) {
  console.log(`Data API FAILED (discovery only; on-chain reads unaffected): ${String(error.message ?? error).split("\n")[0]}`);
}

console.log(rpcOk ? "Live check done: RPC/catalog OK. No transactions were sent." : "Live check done with RPC failure. No transactions were sent.");
process.exit(rpcOk ? 0 : 1);
