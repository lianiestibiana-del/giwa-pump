import { describe, expect, it } from "vitest";
import { bpsToPercent, evaluateFeeSelection, PREFERRED_OWNER_FEE_BPS } from "./fee";

describe("bpsToPercent", () => {
  it("formats presets", () => {
    expect(bpsToPercent(100)).toBe("1%");
    expect(bpsToPercent(150)).toBe("1.5%");
    expect(bpsToPercent(200)).toBe("2%");
    expect(bpsToPercent(125)).toBe("1.25%");
  });
});

describe("evaluateFeeSelection", () => {
  it("blocks creation when no Config has been read", () => {
    const s = evaluateFeeSelection(null, null);
    expect(s.configRead).toBe(false);
    expect(s.canCreate).toBe(false);
    expect(s.resolvedFeeBps).toBeNull();
    expect(s.options.map((o) => o.bps)).toEqual([100, 150, 200]);
    expect(s.options.every((o) => !o.supported)).toBe(true);
  });

  it("resolves the preferred 1.5% when the Config encodes 150 bps", () => {
    const s = evaluateFeeSelection(PREFERRED_OWNER_FEE_BPS, null);
    expect(s.preferredSupported).toBe(true);
    expect(s.requiresExplicitChoice).toBe(false);
    expect(s.resolvedFeeBps).toBe(150);
    expect(s.canCreate).toBe(true);
    // Only the Config fee is selectable for transactions.
    expect(s.options.filter((o) => o.supported).map((o) => o.bps)).toEqual([150]);
  });

  it("requires an explicit choice when the Config fee differs from preferred", () => {
    const s = evaluateFeeSelection(125, null);
    expect(s.preferredSupported).toBe(false);
    expect(s.requiresExplicitChoice).toBe(true);
    expect(s.canCreate).toBe(false);
    expect(s.resolvedFeeBps).toBeNull();
    // Config fee is added to the preset list and is the only supported one.
    expect(s.options.map((o) => o.bps)).toEqual([100, 125, 150, 200]);
    expect(s.options.filter((o) => o.supported).map((o) => o.bps)).toEqual([125]);
    expect(s.options.find((o) => o.bps === 125)?.fromConfig).toBe(true);
    expect(s.notice).toContain("NOT supported");
  });

  it("resolves after the operator explicitly chooses the supported Config fee", () => {
    const s = evaluateFeeSelection(125, 125);
    expect(s.requiresExplicitChoice).toBe(false);
    expect(s.resolvedFeeBps).toBe(125);
    expect(s.canCreate).toBe(true);
  });

  it("never resolves an unsupported preset choice", () => {
    for (const choice of [100, 150, 200]) {
      const s = evaluateFeeSelection(125, choice);
      expect(s.canCreate).toBe(false);
      expect(s.resolvedFeeBps).toBeNull();
    }
    // Even the preferred preset cannot override a 200 bps Config.
    const s = evaluateFeeSelection(200, 150);
    expect(s.canCreate).toBe(false);
    expect(evaluateFeeSelection(200, 200).canCreate).toBe(true);
  });

  it("treats a standard preset Config fee as supported without duplicating it", () => {
    const s = evaluateFeeSelection(100, null);
    expect(s.options.map((o) => o.bps)).toEqual([100, 150, 200]);
    expect(s.options.find((o) => o.bps === 100)?.supported).toBe(true);
    expect(s.options.find((o) => o.bps === 100)?.fromConfig).toBe(false);
    expect(s.requiresExplicitChoice).toBe(true);
  });
});
