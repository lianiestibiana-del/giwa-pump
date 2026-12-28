/**
 * Owner-fee preset logic for GIWA PUMP.
 *
 * The operator's preferred owner (trade) fee is 1.5% = 150 bps. A registered
 * Ammora Config encodes exactly one initial trade fee (`cliffFeeBps`); this
 * app may only transact under the fee the on-chain Config actually supports.
 * Presets that differ from the Config fee require registering a new Config
 * and are never selectable for transactions.
 */

export const PREFERRED_OWNER_FEE_BPS = 150;
export const OWNER_FEE_PRESETS_BPS: readonly number[] = [100, 150, 200];

export interface FeePresetOption {
  bps: number;
  /** True only when this preset equals the fee read from the on-chain Config. */
  supported: boolean;
  /** True when this preset is the operator's preferred 1.5%. */
  preferred: boolean;
  /** True when this entry came from the Config and is not a standard preset. */
  fromConfig: boolean;
  label: string;
}

export interface FeeSelectionState {
  /** Preset buttons to render (standard presets + Config fee if different). */
  options: FeePresetOption[];
  /** Whether a Config has been read from chain at all. */
  configRead: boolean;
  /** The Config's actual initial trade fee, when read. */
  configFeeBps: number | null;
  /** Whether the preferred 1.5% is the Config's fee. */
  preferredSupported: boolean;
  /**
   * True when the preferred fee is unsupported and the operator must
   * explicitly choose the supported Config fee before creating tokens.
   */
  requiresExplicitChoice: boolean;
  /** The fee currently resolved for transaction use, if any. */
  resolvedFeeBps: number | null;
  /** Whether token creation may proceed from the fee standpoint. */
  canCreate: boolean;
  /** Human-readable explanation for the UI. */
  notice: string;
}

export function bpsToPercent(bps: number): string {
  const pct = bps / 100;
  return `${Number.isInteger(pct) ? pct.toFixed(0) : pct.toString()}%`;
}

/**
 * Evaluate fee selection.
 *
 * @param configFeeBps `cliffFeeBps` read from the registered Config, or null
 *   when no Config has been read yet.
 * @param selectedFeeBps the operator's explicit preset choice, or null when
 *   they have not chosen yet.
 */
export function evaluateFeeSelection(
  configFeeBps: number | null,
  selectedFeeBps: number | null,
): FeeSelectionState {
  const presetBps = [...OWNER_FEE_PRESETS_BPS];
  if (configFeeBps !== null && !presetBps.includes(configFeeBps)) {
    presetBps.push(configFeeBps);
    presetBps.sort((a, b) => a - b);
  }

  const options: FeePresetOption[] = presetBps.map((bps) => ({
    bps,
    supported: configFeeBps !== null && bps === configFeeBps,
    preferred: bps === PREFERRED_OWNER_FEE_BPS,
    fromConfig: configFeeBps !== null && bps === configFeeBps && !OWNER_FEE_PRESETS_BPS.includes(bps),
    label: bpsToPercent(bps),
  }));

  if (configFeeBps === null) {
    return {
      options,
      configRead: false,
      configFeeBps: null,
      preferredSupported: false,
      requiresExplicitChoice: false,
      resolvedFeeBps: null,
      canCreate: false,
      notice:
        "No registered Config has been read yet. Token creation stays disabled until the operator registers a Config (encoding the owner fee) and its ID is loaded here.",
    };
  }

  const preferredSupported = configFeeBps === PREFERRED_OWNER_FEE_BPS;

  if (preferredSupported) {
    // Preferred fee is exactly what the Config supports: resolved by default,
    // and only that fee is selectable.
    const resolved = selectedFeeBps === configFeeBps || selectedFeeBps === null ? configFeeBps : null;
    return {
      options,
      configRead: true,
      configFeeBps,
      preferredSupported: true,
      requiresExplicitChoice: false,
      resolvedFeeBps: resolved,
      canCreate: resolved !== null,
      notice: `The registered Config supports the preferred ${bpsToPercent(PREFERRED_OWNER_FEE_BPS)} owner fee (${configFeeBps} bps). Other presets would require registering a new Config.`,
    };
  }

  // Preferred fee unsupported: operator must explicitly choose the supported
  // Config fee. Selecting any other preset never resolves.
  const resolved = selectedFeeBps === configFeeBps ? configFeeBps : null;
  return {
    options,
    configRead: true,
    configFeeBps,
    preferredSupported: false,
    requiresExplicitChoice: resolved === null,
    resolvedFeeBps: resolved,
    canCreate: resolved !== null,
    notice:
      resolved === null
        ? `The preferred ${bpsToPercent(PREFERRED_OWNER_FEE_BPS)} owner fee is NOT supported by this Config, which encodes ${bpsToPercent(configFeeBps)} (${configFeeBps} bps). Explicitly choose the supported ${bpsToPercent(configFeeBps)} fee to continue, or register a new Config encoding 1.5%.`
        : `Using the Config-supported ${bpsToPercent(configFeeBps)} owner fee (${configFeeBps} bps). The preferred 1.5% would require registering a new Config.`,
  };
}
