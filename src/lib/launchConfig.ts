import type { AmmoraV4Config, AmmoraV4Segment } from "@ammora-protocol/sdk";
import type { Address } from "viem";
import launchConfigDocument from "../../launch-config.json";

/**
 * The final, user-approved launch Config document, embedded into the bundle.
 * It contains only public parameters (operator address, fees, curve) — no
 * secrets. Integer strings are revived to bigint exactly as
 * scripts/validate-launch-config.mjs does, so the app registers precisely
 * the document that was validated read-only.
 */
function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]));
  }
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : value;
}

export const launchConfigDoc = launchConfigDocument;
export const launchConfig = revive(launchConfigDocument.config) as AmmoraV4Config;
export const launchSegments = revive(launchConfigDocument.segments) as AmmoraV4Segment[];
export const configOwner = launchConfigDocument.configOwner as Address;
