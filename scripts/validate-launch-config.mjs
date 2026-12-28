/**
 * Read-only validation of launch-config.json. Sends NO transactions, needs no keys.
 *
 * Checks:
 *  1. Document shape (schemaVersion/chainId/registry/configOwner) vs pinned catalog.
 *  2. SDK assertAmmoraV4Config + validateSegments (incl. graduation-reserve
 *     reconciliation against destination liquidity).
 *  3. Unsigned createConfig transaction via buildCreateAmmoraV4Config.
 *  4. planCreateAmmoraV4Config simulation + eth_call from the operator address
 *     at a pinned recent block, plus gas estimation.
 *  5. Graduation reserve arithmetic with SDK deltaBase/deltaQuote helpers.
 */
import { readFileSync } from "node:fs";
import {
  assertAmmoraV4Config,
  buildCreateAmmoraV4Config,
  deltaBase,
  deltaQuote,
  giwaSepoliaAutoRouteDeployment as deployment,
  maxBaseOutput,
  maxQuoteInput,
  planCreateAmmoraV4Config,
  previewAmmoraLaunchFeeDistribution,
  previewAmmoraLiquidityMigrationFee,
  requiredSegmentedTotalSupply,
  validateSegments,
} from "@ammora-protocol/sdk";
import { createPublicClient, formatEther, http } from "viem";

const doc = JSON.parse(readFileSync(new URL("../launch-config.json", import.meta.url), "utf8"));
const revive = (v) =>
  Array.isArray(v)
    ? v.map(revive)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)]))
      : typeof v === "string" && /^\d+$/.test(v)
        ? BigInt(v)
        : v;
const config = revive(doc.config);
const segments = revive(doc.segments);
const operator = doc.configOwner;

if (doc.schemaVersion !== 1) throw new Error("schemaVersion must be 1");
if (doc.chainId !== deployment.chain.id) throw new Error("chainId does not match pinned catalog");
if (doc.registry.toLowerCase() !== deployment.contracts.launch.configRegistry.toLowerCase())
  throw new Error("registry does not match pinned catalog");
if (config.quoteToken.toLowerCase() !== deployment.contracts.tokens.wrappedNative.toLowerCase())
  throw new Error("quoteToken is not the catalog WETH");
console.log("Document shape OK: schemaVersion=1 chainId=91342 registry/quoteToken match pinned catalog");

validateSegments(segments);
assertAmmoraV4Config(config, segments);
console.log("SDK validation OK: validateSegments + assertAmmoraV4Config (incl. graduation-reserve reconciliation)");

const built = buildCreateAmmoraV4Config(config, segments, operator);
console.log(
  `Unsigned createConfig tx: to=${deployment.contracts.launch.configRegistry} value=0 ` +
    `selector=${built.data.slice(0, 10)} calldataBytes=${(built.data.length - 2) / 2}`,
);

// Graduation reserve arithmetic (exact raw integers).
const migrationSqrtPrice = segments[segments.length - 1].upperSqrtPrice;
const curveBaseSold = maxBaseOutput(segments, config.startSqrtPrice);
const curveQuoteIn = maxQuoteInput(segments, config.startSqrtPrice);
const destQuote = deltaQuote(config.postMigrationSqrtMinPrice, migrationSqrtPrice, config.postMigrationLiquidity, true);
const destBase = deltaBase(migrationSqrtPrice, config.postMigrationSqrtMaxPrice, config.postMigrationLiquidity, true);
const migFee = previewAmmoraLiquidityMigrationFee(config.migrationQuoteThreshold);
console.log("Graduation reserves:");
console.log(`  curve sells at most ${curveBaseSold} raw base for ${curveQuoteIn} raw quote (threshold ${config.migrationQuoteThreshold})`);
console.log(`  requiredSegmentedTotalSupply=${requiredSegmentedTotalSupply(segments, config.startSqrtPrice)} <= totalSupply=${config.totalSupply}`);
console.log(`  base budget: sold ${curveBaseSold} + destination ${destBase} + locked 0 = ${curveBaseSold + destBase} <= supply ${config.totalSupply}`);
console.log(`  base reserve at migration = ${config.totalSupply - curveBaseSold} >= destination base ${destBase} (leftover ${config.totalSupply - curveBaseSold - destBase})`);
console.log(`  quote: threshold ${config.migrationQuoteThreshold} - protocol migration fee ${migFee.protocolFee} = ${migFee.amountAfterFee} vs destination quote ${destQuote}`);
console.log(`  migrationBaseThreshold=${config.migrationBaseThreshold} == destination base required: ${config.migrationBaseThreshold === destBase}`);

const fee = previewAmmoraLaunchFeeDistribution(15000000000000000n, config.creatorShareOfNonProtocolBps, false);
console.log(
  `Fee example (1 WETH trade, ${config.cliffFeeBps} bps): total=${formatEther(fee.totalFee)} protocol=${formatEther(fee.protocolFeeNet)} ` +
    `creator=${formatEther(fee.creatorFee)} partner/operator=${formatEther(fee.partnerFee)} WETH`,
);

const client = createPublicClient({
  transport: http(deployment.chain.rpcUrls[0], { timeout: 60_000, retryCount: 1 }),
});
const block = await client.getBlockNumber();
const plan = await planCreateAmmoraV4Config(
  client, deployment.contracts.launch.configRegistry, config, segments, operator, operator,
);
console.log(
  `planCreateAmmoraV4Config simulation OK at block ${block}: expectedConfigId=${plan.expectedConfigId} ` +
    `simulatedConfigId=${plan.simulatedConfigId} simulatedConfigHash=${plan.simulatedConfigHash} feePolicy=${plan.feePolicy}`,
);
const call = await client.call({ account: operator, to: plan.transaction.to, data: plan.transaction.data, value: 0n, blockNumber: block });
console.log(`eth_call from operator OK at block ${block}: return=${call.data}`);
const gas = await client.estimateGas({ account: operator, to: plan.transaction.to, data: plan.transaction.data, value: 0n, blockNumber: block });
const gasPrice = await client.getGasPrice();
const balance = await client.getBalance({ address: operator, blockNumber: block });
console.log(
  `estimateGas=${gas} gasPrice=${gasPrice} wei estimatedCost=${formatEther(gas * gasPrice)} ETH operatorBalance=${formatEther(balance)} ETH`,
);
console.log("Validation complete. No transaction was sent.");
