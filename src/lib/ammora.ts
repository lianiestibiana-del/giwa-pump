import {
  AmmoraDataApiClient,
  giwaSepoliaAutoRouteDeployment,
} from "@ammora-protocol/sdk";
import {
  createPublicClient,
  defineChain,
  http,
  type Address,
  type PublicClient,
} from "viem";

/**
 * Pinned deployment catalog from the Ammora SDK 0.4.4. Every address, RPC and
 * chain field used by this app is derived from this catalog — nothing is
 * hard-coded elsewhere.
 */
export const deployment = giwaSepoliaAutoRouteDeployment;

export const EXPECTED_CHAIN_ID = 91342;
export const EXPECTED_PROTOCOL_VERSION = 4;

/** Startup assertion: surface a clear error instead of transacting blind. */
export const deploymentError: string | null =
  deployment.chain.id !== EXPECTED_CHAIN_ID
    ? `Pinned SDK deployment chain ID is ${deployment.chain.id}, expected GIWA Sepolia ${EXPECTED_CHAIN_ID}. Refusing to transact.`
    : deployment.contracts.launch.protocolVersion !== EXPECTED_PROTOCOL_VERSION
      ? `Pinned SDK deployment protocol version is ${deployment.contracts.launch.protocolVersion}, expected ${EXPECTED_PROTOCOL_VERSION}. Refusing to transact.`
      : null;

const rpcUrl =
  (import.meta.env.VITE_GIWA_RPC_URL as string | undefined)?.trim() ||
  deployment.chain.rpcUrls[0];

export const giwaSepoliaChain = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: { ...deployment.chain.nativeCurrency },
  rpcUrls: { default: { http: [rpcUrl] } },
  blockExplorers: {
    default: { name: "GIWA Sepolia Explorer", url: deployment.chain.blockExplorerUrl },
  },
  testnet: true,
});

export const publicClient: PublicClient = createPublicClient({
  chain: giwaSepoliaChain,
  // GIWA Sepolia's public RPC can be slow; give reads room instead of failing.
  transport: http(rpcUrl, { timeout: 30_000, retryCount: 2 }),
});

export const launchFactory: Address = deployment.contracts.launch.factory;
export const configRegistry: Address = deployment.contracts.launch.configRegistry;
export const feePolicy: Address = deployment.contracts.launch.feePolicy;
export const wrappedNative: Address = deployment.contracts.tokens.wrappedNative;
export const explorerUrl = deployment.chain.blockExplorerUrl;

export const DATA_API_URL =
  (import.meta.env.VITE_AMMORA_DATA_API_URL as string | undefined)?.trim() ||
  "https://ammora-giwa-sepolia-data.fly.dev";

/**
 * Data API client with a reusable-body fetcher. The SDK's default fetcher
 * reads the response body twice on error responses, which throws
 * "Body is unusable" in some runtimes and hides the real HTTP status
 * (observed live: the API returning HTTP 503). Reading the text once and
 * serving json()/text() from it preserves honest error reporting.
 */
export const dataApi = new AmmoraDataApiClient(DATA_API_URL, async (input, init) => {
  const response = await fetch(input, init);
  const text = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
});

export function explorerTxUrl(hash: string): string {
  return `${explorerUrl}/tx/${hash}`;
}

export function explorerAddressUrl(address: string): string {
  return `${explorerUrl}/address/${address}`;
}

export function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const short = (error as { shortMessage?: string }).shortMessage;
    return short ? `${short} (${error.message.split("\n")[0]})` : error.message.split("\n").slice(0, 3).join(" ");
  }
  return String(error);
}
