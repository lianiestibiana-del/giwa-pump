import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AmmoraV4LaunchCurveClient,
  buildCreateAmmoraV4Launch,
  classifyAmmoraV4ExactInputFill,
  getAmmoraV4ConfigAtBlock,
  parseAmmoraV4ConfigCreatedReceipt,
  parseAmmoraV4LaunchCreatedReceipt,
  parseAmmoraV4MigratedReceipt,
  parseAmmoraV4SwapReceipt,
  planCreateAmmoraV4Config,
  planERC20Approvals,
  previewAmmoraLaunchFeeDistribution,
  previewAmmoraPoolCreationFeeDistribution,
  type AmmoraLaunchSummary,
  type AmmoraV4ConfigSnapshot,
  type AmmoraV4ExactInputFill,
  type AmmoraV4ExactInputQuote,
  type AmmoraV4LaunchCurveState,
} from "@ammora-protocol/sdk";
import {
  createWalletClient,
  custom,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  isAddress,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type Hex,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import {
  configRegistry,
  dataApi,
  deployment,
  deploymentError,
  errorMessage,
  explorerAddressUrl,
  explorerTxUrl,
  feePolicy,
  giwaSepoliaChain,
  launchFactory,
  publicClient,
  shortAddress,
  wrappedNative,
} from "./lib/ammora";
import { bpsToPercent, evaluateFeeSelection, PREFERRED_OWNER_FEE_BPS } from "./lib/fee";
import { configOwner, launchConfig, launchConfigDoc, launchSegments } from "./lib/launchConfig";

/* ------------------------------------------------------------------ types */

interface TxPlan {
  to: Address;
  data: Hex;
  value?: bigint;
}

interface Preview {
  title: string;
  tx: TxPlan;
  rows: Array<[string, string]>;
}

type ApprovalPlan = Awaited<ReturnType<typeof planERC20Approvals>>[number];

interface TradeBundle {
  side: "buy" | "sell";
  amountIn: bigint;
  inputSymbol: string;
  inputDecimals: number;
  outputSymbol: string;
  outputDecimals: number;
  quote: AmmoraV4ExactInputQuote;
  fill: AmmoraV4ExactInputFill;
  minimumAmountOut: bigint | null;
  deadline: bigint | null;
  planTx: TxPlan | null;
  approvalPlans: readonly ApprovalPlan[];
  planNote: string | null;
  priceImpactPct: number | null;
}

interface CurveBundle {
  curve: Address;
  state: AmmoraV4LaunchCurveState;
  progress: { ready: boolean; migrated: boolean; current: bigint; target: bigint; progressBps: number; canonicalPool: Address; asOfBlock: bigint };
  config: AmmoraV4ConfigSnapshot | null;
  baseSymbol: string;
  baseDecimals: number | null;
  quoteSymbol: string;
  quoteDecimals: number | null;
}

interface RegistrationPreview {
  tx: TxPlan;
  expectedConfigId: bigint;
  simulatedConfigId: bigint;
  simulatedConfigHash: Hex;
  feePolicy: Address;
  asOfBlock: bigint;
  gas: bigint;
  gasPrice: bigint;
  operatorBalance: bigint;
  account: Address;
  chainId: number;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const CONFIG_ID_STORAGE_KEY = "giwa-pump:config-id";

function getInjectedProvider(): EIP1193Provider | null {
  const eth = (window as { ethereum?: EIP1193Provider }).ethereum;
  return eth ?? null;
}

function fmt(value: bigint, decimals: number | null): string {
  if (decimals === null) return `${value.toString()} (raw units)`;
  const text = formatUnits(value, decimals);
  const [whole, frac = ""] = text.split(".");
  const trimmed = frac.replace(/0+$/, "").slice(0, 8);
  return trimmed ? `${whole}.${trimmed}` : whole;
}

function curveStatusLabel(status: number): string {
  // SDK docs/v4-graduation-lifecycle.md state machine.
  if (status === 1) return "Trading (bonding curve open)";
  if (status === 2) return "ReadyToMigrate (final fill done, migration pending)";
  if (status === 3) return "Migrated (graduated to canonical pool)";
  return `Status ${status}`;
}

/* ------------------------------------------------------------- components */

function Section(props: { title: string; subtitle?: string; children: ReactNode; wide?: boolean }) {
  return (
    <section className={`card${props.wide ? " card-wide" : ""}`}>
      <h2>{props.title}</h2>
      {props.subtitle ? <p className="muted">{props.subtitle}</p> : null}
      {props.children}
    </section>
  );
}

function Rows({ rows }: { rows: Array<[string, string]> }) {
  return (
    <dl className="rows">
      {rows.map(([k, v]) => (
        <div key={k} className="row">
          <dt>{k}</dt>
          <dd title={v}>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Notice({ kind, children }: { kind: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  return <div className={`notice notice-${kind}`}>{children}</div>;
}

function TxPreviewBox({
  preview,
  confirmLabel,
  onConfirm,
  onCancel,
  busy,
  disabledReason,
}: {
  preview: Preview;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  busy: boolean;
  disabledReason: string | null;
}) {
  return (
    <div className="preview">
      <h3>{preview.title} — preview only, nothing sent yet</h3>
      <Rows
        rows={[
          ...preview.rows,
          ["Target (to)", preview.tx.to],
          ["Value", `${fmt(preview.tx.value ?? 0n, 18)} ETH (${(preview.tx.value ?? 0n).toString()} wei)`],
          ["Calldata", `${preview.tx.data.slice(0, 42)}… (${(preview.tx.data.length - 2) / 2} bytes)`],
        ]}
      />
      {disabledReason ? <Notice kind="warn">{disabledReason}</Notice> : null}
      <div className="actions">
        <button className="btn btn-primary" disabled={busy || disabledReason !== null} onClick={onConfirm}>
          {busy ? "Waiting…" : confirmLabel}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>
          Discard preview
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------- app */

export default function App() {
  /* wallet */
  const [account, setAccount] = useState<Address | null>(null);
  const [walletChainId, setWalletChainId] = useState<number | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const walletClientRef = useRef<WalletClient | null>(null);

  /* operator config + fee */
  const [configIdInput, setConfigIdInput] = useState<string>(() => {
    const fromEnv = (import.meta.env.VITE_AMMORA_CONFIG_ID as string | undefined)?.trim();
    if (fromEnv) return fromEnv;
    try {
      return localStorage.getItem(CONFIG_ID_STORAGE_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [configSnapshot, setConfigSnapshot] = useState<AmmoraV4ConfigSnapshot | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [selectedFeeBps, setSelectedFeeBps] = useState<number | null>(null);

  /* operator-only Config registration */
  const [registrationPreview, setRegistrationPreview] = useState<RegistrationPreview | null>(null);
  const [registrationUnderstood, setRegistrationUnderstood] = useState(false);
  const [registrationResult, setRegistrationResult] = useState<Array<[string, string]> | null>(null);
  const [registrationError, setRegistrationError] = useState<string | null>(null);

  /* discover */
  const [launches, setLaunches] = useState<AmmoraLaunchSummary[] | null>(null);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);

  /* selected market */
  const [tokenInput, setTokenInput] = useState("");
  const [curveInput, setCurveInput] = useState("");
  const [curveBundle, setCurveBundle] = useState<CurveBundle | null>(null);
  const [curveError, setCurveError] = useState<string | null>(null);

  /* create token */
  const [tokenName, setTokenName] = useState("");
  const [tokenSymbol, setTokenSymbol] = useState("");
  const [metadataUri, setMetadataUri] = useState("");
  const [createPreview, setCreatePreview] = useState<Preview | null>(null);
  const [createResult, setCreateResult] = useState<Array<[string, string]> | null>(null);

  /* trade */
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amountInput, setAmountInput] = useState("");
  const [slippagePct, setSlippagePct] = useState("1");
  const [tradeBundle, setTradeBundle] = useState<TradeBundle | null>(null);
  const [tradeError, setTradeError] = useState<string | null>(null);
  const [tradeResult, setTradeResult] = useState<Array<[string, string]> | null>(null);
  const [wrapInput, setWrapInput] = useState("0.02");
  const [wrapPreview, setWrapPreview] = useState<Preview | null>(null);
  const [wrapError, setWrapError] = useState<string | null>(null);
  const [wrapResult, setWrapResult] = useState<Array<[string, string]> | null>(null);
  const [wethBalance, setWethBalance] = useState<bigint | null>(null);

  /* graduation */
  const [migratePreview, setMigratePreview] = useState<Preview | null>(null);
  const [migrateResult, setMigrateResult] = useState<Array<[string, string]> | null>(null);

  const [busy, setBusy] = useState<string | null>(null);

  const feeState = useMemo(
    () => evaluateFeeSelection(configSnapshot?.config.cliffFeeBps ?? null, selectedFeeBps),
    [configSnapshot, selectedFeeBps],
  );

  const onCorrectChain = walletChainId === giwaSepoliaChain.id;
  const walletReadyReason =
    deploymentError ??
    (!account
      ? "Connect a wallet first."
      : !onCorrectChain
        ? `Wallet is on chain ${walletChainId ?? "unknown"}; switch to GIWA Sepolia (${giwaSepoliaChain.id}).`
        : null);

  const isConfigOwner = account !== null && account.toLowerCase() === configOwner.toLowerCase();

  // A registration preview is only valid for the exact account/chain it was
  // simulated under; any wallet change invalidates it.
  useEffect(() => {
    setRegistrationPreview(null);
    setRegistrationUnderstood(false);
  }, [account, walletChainId]);

  /* ---------------------------------------------------------- wallet flow */

  const refreshWalletState = useCallback(async (provider: EIP1193Provider) => {
    const accounts = (await provider.request({ method: "eth_accounts" })) as string[];
    const chainHex = (await provider.request({ method: "eth_chainId" })) as string;
    setAccount(accounts[0] && isAddress(accounts[0]) ? (accounts[0] as Address) : null);
    setWalletChainId(Number.parseInt(chainHex, 16));
  }, []);

  useEffect(() => {
    const provider = getInjectedProvider();
    if (!provider) return;
    walletClientRef.current = createWalletClient({ chain: giwaSepoliaChain, transport: custom(provider) });
    void refreshWalletState(provider).catch(() => undefined);
    const onAccounts = (accounts: string[]) => {
      setAccount(accounts[0] && isAddress(accounts[0]) ? (accounts[0] as Address) : null);
    };
    const onChain = (chainHex: string) => setWalletChainId(Number.parseInt(chainHex, 16));
    provider.on?.("accountsChanged", onAccounts);
    provider.on?.("chainChanged", onChain);
    return () => {
      provider.removeListener?.("accountsChanged", onAccounts);
      provider.removeListener?.("chainChanged", onChain);
    };
  }, [refreshWalletState]);

  async function connectWallet() {
    setWalletError(null);
    const provider = getInjectedProvider();
    if (!provider) {
      setWalletError("No injected EIP-1193 wallet found. Install a browser wallet (e.g. MetaMask or OKX Wallet) and reload.");
      return;
    }
    try {
      walletClientRef.current = createWalletClient({ chain: giwaSepoliaChain, transport: custom(provider) });
      await provider.request({ method: "eth_requestAccounts" });
      await refreshWalletState(provider);
    } catch (error) {
      setWalletError(errorMessage(error));
    }
  }

  function disconnectWallet() {
    // Injected wallets cannot be force-disconnected by a dapp; clear local state.
    setAccount(null);
    setWalletError(null);
  }

  async function switchToGiwa() {
    setWalletError(null);
    const provider = getInjectedProvider();
    if (!provider) return;
    const chainIdHex = `0x${giwaSepoliaChain.id.toString(16)}`;
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chainIdHex }] });
    } catch (error) {
      const code = (error as { code?: number }).code;
      if (code === 4902) {
        try {
          await provider.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: chainIdHex,
                chainName: deployment.chain.name,
                nativeCurrency: { ...deployment.chain.nativeCurrency },
                rpcUrls: [...deployment.chain.rpcUrls],
                blockExplorerUrls: [deployment.chain.blockExplorerUrl],
              },
            ],
          });
        } catch (addError) {
          setWalletError(errorMessage(addError));
          return;
        }
      } else {
        setWalletError(errorMessage(error));
        return;
      }
    }
    await refreshWalletState(provider).catch(() => undefined);
  }

  /** Send one previewed transaction after explicit user confirmation. */
  async function sendPreviewed(tx: TxPlan): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
    if (walletReadyReason) throw new Error(walletReadyReason);
    const walletClient = walletClientRef.current;
    if (!walletClient || !account) throw new Error("Wallet not connected.");
    const hash = await walletClient.sendTransaction({
      account,
      chain: giwaSepoliaChain,
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error(`Transaction reverted: ${hash}`);
    return { hash, receipt };
  }

  /* ------------------------------------------------------- operator config */

  const loadConfig = useCallback(async (rawId: string, minBlock?: bigint) => {
    const trimmed = rawId.trim();
    if (!/^\d+$/.test(trimmed)) {
      setConfigError("Config ID must be a non-negative integer (the ID returned when the operator registered the Config).");
      setConfigSnapshot(null);
      return;
    }
    setBusy("config");
    setConfigError(null);
    try {
      // The public RPC can lag a just-mined registration: reading the new
      // Config at a stale block reverts (getCurve/configHash) even though
      // registration succeeded. Retry with a fresh block, never below the
      // receipt block when known.
      let snapshot: Awaited<ReturnType<typeof getAmmoraV4ConfigAtBlock>> | null = null;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 6 && snapshot === null; attempt++) {
        try {
          const head = await publicClient.getBlockNumber();
          const blockNumber = minBlock !== undefined && head < minBlock ? minBlock : head;
          snapshot = await getAmmoraV4ConfigAtBlock(publicClient, configRegistry, BigInt(trimmed), blockNumber);
        } catch (error) {
          lastError = error;
          if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
      if (snapshot === null) throw lastError ?? new Error("Config read failed.");
      setConfigSnapshot(snapshot);
      // Fee choice resets per Config: preferred fee auto-resolves only when
      // the Config actually encodes it; otherwise explicit choice is required.
      setSelectedFeeBps(snapshot.config.cliffFeeBps === PREFERRED_OWNER_FEE_BPS ? PREFERRED_OWNER_FEE_BPS : null);
      setCreatePreview(null);
      try {
        localStorage.setItem(CONFIG_ID_STORAGE_KEY, trimmed);
      } catch {
        /* storage unavailable */
      }
    } catch (error) {
      setConfigSnapshot(null);
      setConfigError(`Could not read Config ${trimmed} from registry ${configRegistry}: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    if (configIdInput.trim()) void loadConfig(configIdInput);
    // Load once on mount from env/localStorage default.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ------------------------------------------- operator Config registration */

  const registrationBlockReason =
    deploymentError ??
    (!account
      ? "Connect the operator wallet first."
      : !onCorrectChain
        ? `Wallet is on chain ${walletChainId ?? "unknown"}; switch to GIWA Sepolia (${giwaSepoliaChain.id}).`
        : !isConfigOwner
          ? `Only the Config owner wallet (${configOwner}) can register this Config. Connected: ${account}.`
          : registrationPreview === null
            ? "Run “Preview registration” first — signing is only enabled from a fresh simulation."
            : configSnapshot !== null && configSnapshot.configHash === registrationPreview.simulatedConfigHash
              ? `This exact Config is already registered as Config ID ${configSnapshot.configId.toString()} (same hash). Signing again would create a duplicate.`
              : !registrationUnderstood
                ? "Tick the confirmation box to acknowledge the Config is immutable once registered."
                : null);

  async function previewRegistration() {
    setRegistrationError(null);
    setRegistrationResult(null);
    setRegistrationUnderstood(false);
    if (launchConfigDoc.chainId !== giwaSepoliaChain.id) {
      setRegistrationError("Embedded launch-config.json chainId does not match GIWA Sepolia. Refusing to preview.");
      return;
    }
    if (launchConfigDoc.registry.toLowerCase() !== configRegistry.toLowerCase()) {
      setRegistrationError("Embedded launch-config.json registry does not match the pinned SDK catalog. Refusing to preview.");
      return;
    }
    setBusy("register-preview");
    try {
      const plan = await planCreateAmmoraV4Config(
        publicClient,
        configRegistry,
        launchConfig,
        launchSegments,
        configOwner,
        configOwner,
      );
      const blockNumber = plan.asOfBlock;
      // Independent eth_call + gas estimate from the operator at the same block.
      await publicClient.call({
        account: configOwner,
        to: plan.transaction.to,
        data: plan.transaction.data,
        value: plan.transaction.value ?? 0n,
        blockNumber,
      });
      const [gas, gasPrice, operatorBalance] = await Promise.all([
        publicClient.estimateGas({
          account: configOwner,
          to: plan.transaction.to,
          data: plan.transaction.data,
          value: plan.transaction.value ?? 0n,
          blockNumber,
        }),
        publicClient.getGasPrice(),
        publicClient.getBalance({ address: configOwner, blockNumber }),
      ]);
      setRegistrationPreview({
        tx: { to: plan.transaction.to, data: plan.transaction.data, value: plan.transaction.value ?? 0n },
        expectedConfigId: plan.expectedConfigId,
        simulatedConfigId: plan.simulatedConfigId,
        simulatedConfigHash: plan.simulatedConfigHash,
        feePolicy: plan.feePolicy,
        asOfBlock: blockNumber,
        gas,
        gasPrice,
        operatorBalance,
        account: account ?? configOwner,
        chainId: walletChainId ?? giwaSepoliaChain.id,
      });
    } catch (error) {
      setRegistrationPreview(null);
      setRegistrationError(
        `Registration simulation failed — do not sign anything. ${errorMessage(error)} ` +
          "If this Config was already registered, load its ID in section 1 instead of registering a duplicate.",
      );
    } finally {
      setBusy(null);
    }
  }

  async function confirmRegistration() {
    if (!registrationPreview || registrationBlockReason) return;
    const walletClient = walletClientRef.current;
    if (!walletClient || !account) return;
    setBusy("register");
    setRegistrationError(null);
    let hash: Hex | null = null;
    try {
      hash = await walletClient.sendTransaction({
        account,
        chain: giwaSepoliaChain,
        to: registrationPreview.tx.to,
        data: registrationPreview.tx.data,
        value: registrationPreview.tx.value ?? 0n,
      });
    } catch (error) {
      // No hash: the wallet rejected or the request never left the wallet.
      setRegistrationError(`Registration was not sent: ${errorMessage(error)}`);
      setBusy(null);
      return;
    }
    try {
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") {
        setRegistrationResult([
          ["Transaction", hash],
          ["Explorer", explorerTxUrl(hash)],
          ["Outcome", "REVERTED on-chain. No Config was created. Re-run the preview before any retry."],
        ]);
        setRegistrationPreview(null);
        return;
      }
      const parsed = parseAmmoraV4ConfigCreatedReceipt(receipt, configRegistry);
      const idText = parsed.configId.toString();
      try {
        localStorage.setItem(CONFIG_ID_STORAGE_KEY, idText);
      } catch {
        /* storage unavailable */
      }
      setConfigIdInput(idText);
      setRegistrationResult([
        ["Transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
        ["Config ID (final, from receipt)", idText],
        ["Config hash", parsed.configHash],
        ["Owner", parsed.owner],
        ["Fee claimer", parsed.feeClaimer],
        ["Quote token", parsed.quoteToken],
        ["Receipt block", parsed.receiptBlockNumber.toString()],
      ]);
      setRegistrationPreview(null);
      setRegistrationUnderstood(false);
      await loadConfig(idText, parsed.receiptBlockNumber);
    } catch (error) {
      // Hash exists but outcome is unknown: never auto-resend.
      setRegistrationResult([
        ["Transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
        [
          "Outcome UNKNOWN",
          `The transaction was submitted but its receipt could not be confirmed (${errorMessage(error)}). ` +
            "Do NOT send it again. Open the explorer link, reconcile whether the Config was created, " +
            "and only then decide. If it succeeded, enter the Config ID from the receipt in section 1.",
        ],
      ]);
      setRegistrationPreview(null);
      setRegistrationUnderstood(false);
    } finally {
      setBusy(null);
    }
  }

  /* -------------------------------------------------------------- discover */

  const loadLaunches = useCallback(async () => {
    setDiscoverLoading(true);
    setDiscoverError(null);
    try {
      const page = await dataApi.getLaunches({ chainId: BigInt(giwaSepoliaChain.id) });
      setLaunches(page.items);
    } catch (error) {
      setLaunches(null);
      setDiscoverError(
        `Launch discovery unavailable from the Ammora Data API (${errorMessage(error)}). No mock data is shown — use the manual token/curve inputs below, or retry.`,
      );
    } finally {
      setDiscoverLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLaunches();
  }, [loadLaunches]);

  /* ---------------------------------------------------------- curve market */

  const loadCurve = useCallback(async (curveAddress: string, tokenAddress?: string, minBlock?: bigint) => {
    const curve = curveAddress.trim();
    if (!isAddress(curve)) {
      setCurveError("Curve address must be a valid 0x address.");
      return;
    }
    setBusy("curve");
    setCurveError(null);
    setTradeBundle(null);
    setMigratePreview(null);
    try {
      const client = new AmmoraV4LaunchCurveClient(publicClient, curve as Address, {
        launchFactory,
        feePolicy,
      });
      // Same RPC-lag guard as loadConfig: right after token creation the
      // public RPC head can lag the creation block, so configId() on the
      // fresh curve returns no data. Retry at a fresh block, never below
      // the creation receipt block when known.
      let state: Awaited<ReturnType<typeof client.getStateAtBlock>> | null = null;
      let progress: Awaited<ReturnType<typeof client.getMigrationProgressAtBlock>> | null = null;
      let blockNumber = 0n;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 6 && state === null; attempt++) {
        try {
          const head = await publicClient.getBlockNumber();
          blockNumber = minBlock !== undefined && head < minBlock ? minBlock : head;
          [state, progress] = await Promise.all([
            client.getStateAtBlock(blockNumber),
            client.getMigrationProgressAtBlock(blockNumber),
          ]);
        } catch (error) {
          lastError = error;
          state = null;
          progress = null;
          if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
      if (state === null || progress === null) throw lastError ?? new Error("Curve read failed.");
      let config: AmmoraV4ConfigSnapshot | null = null;
      try {
        config = await getAmmoraV4ConfigAtBlock(publicClient, configRegistry, state.configId, blockNumber);
      } catch {
        config = null; // fee split preview will say so; curve state still shown
      }
      const readMeta = async (token: Address) => {
        try {
          const [symbol, decimals] = await Promise.all([
            publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol", blockNumber }),
            publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals", blockNumber }),
          ]);
          return { symbol: String(symbol), decimals: Number(decimals) };
        } catch {
          return { symbol: shortAddress(token), decimals: null as number | null };
        }
      };
      const [baseMeta, quoteMeta] = await Promise.all([readMeta(state.baseToken), readMeta(state.quoteToken)]);
      setCurveBundle({
        curve: curve as Address,
        state,
        progress,
        config,
        baseSymbol: baseMeta.symbol,
        baseDecimals: baseMeta.decimals,
        quoteSymbol: quoteMeta.symbol,
        quoteDecimals: quoteMeta.decimals,
      });
      setCurveInput(curve);
      setTokenInput(tokenAddress?.trim() || state.baseToken);
    } catch (error) {
      setCurveBundle(null);
      setCurveError(`Could not read curve ${curve}: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }, []);

  /* ----------------------------------------------------------- create token */

  const createBlockReason =
    walletReadyReason ??
    (!configSnapshot
      ? "Load the operator's registered Config first (section 1)."
      : !configSnapshot.enabled
        ? "This Config is disabled on-chain; the Config owner must enable it before launches."
        : !feeState.canCreate
          ? feeState.notice
          : !tokenName.trim() || !tokenSymbol.trim()
            ? "Enter a token name and symbol."
            : null);

  function previewCreate() {
    if (!configSnapshot) return;
    const { config } = configSnapshot;
    const built = buildCreateAmmoraV4Launch(
      {
        name: tokenName.trim(),
        symbol: tokenSymbol.trim(),
        metadataURI: metadataUri.trim(),
        creatorMetadataURI: "",
        tokenDecimals: config.tokenDecimals,
      },
      configSnapshot.configId,
      config.poolCreationFee,
    );
    const feeSplit = previewAmmoraPoolCreationFeeDistribution(config.poolCreationFee);
    setCreateResult(null);
    setCreatePreview({
      title: `Create token ${tokenSymbol.trim()}`,
      tx: { to: launchFactory, data: built.data, value: built.value },
      rows: [
        ["Config ID", configSnapshot.configId.toString()],
        ["Config hash", configSnapshot.configHash],
        ["Owner (trade) fee encoded in Config", `${bpsToPercent(config.cliffFeeBps)} (${config.cliffFeeBps} bps)`],
        ["Token decimals (from Config)", String(config.tokenDecimals)],
        ["Total supply (from Config)", fmt(config.totalSupply, config.tokenDecimals)],
        ["Quote token", config.quoteToken],
        ["Creation fee (poolCreationFee)", `${fmt(config.poolCreationFee, 18)} ETH`],
        ["  of which protocol share", `${fmt(feeSplit.protocolFee, 18)} ETH`],
        ["  of which partner share", `${fmt(feeSplit.partnerFee, 18)} ETH`],
        ["Plus network gas", "paid in test ETH, estimated by your wallet"],
      ],
    });
  }

  async function confirmCreate() {
    if (!createPreview) return;
    setBusy("create");
    try {
      const { hash, receipt } = await sendPreviewed(createPreview.tx);
      const parsed = parseAmmoraV4LaunchCreatedReceipt(receipt, launchFactory);
      setCreateResult([
        ["Transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
        ["Token", parsed.token],
        ["Bonding curve", parsed.curve],
        ["Creator", parsed.creator],
        ["Config ID", parsed.configId.toString()],
      ]);
      setCreatePreview(null);
      setTokenInput(parsed.token);
      setCurveInput(parsed.curve);
      await loadCurve(parsed.curve, parsed.token, receipt.blockNumber);
    } catch (error) {
      setCreateResult([["Error", errorMessage(error)]]);
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------------------------------------------- wrap ETH */

  const refreshWethBalance = useCallback(async () => {
    if (!account) {
      setWethBalance(null);
      return;
    }
    try {
      const balance = await publicClient.readContract({
        address: wrappedNative,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account],
      });
      setWethBalance(balance);
    } catch {
      setWethBalance(null);
    }
  }, [account]);

  useEffect(() => {
    void refreshWethBalance();
  }, [refreshWethBalance, curveBundle]);

  function previewWrap() {
    setWrapError(null);
    setWrapResult(null);
    let amount: bigint;
    try {
      amount = parseUnits(wrapInput.trim(), 18);
    } catch {
      setWrapError("Wrap amount must be a decimal ETH amount, e.g. 0.02.");
      return;
    }
    if (amount <= 0n) {
      setWrapError("Wrap amount must be greater than zero.");
      return;
    }
    setWrapPreview({
      title: "Wrap test ETH into WETH (buys are quoted in WETH)",
      tx: {
        to: wrappedNative,
        data: encodeFunctionData({
          abi: [{ type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] }] as const,
          functionName: "deposit",
        }),
        value: amount,
      },
      rows: [
        ["You wrap", `${fmt(amount, 18)} test ETH`],
        ["You receive", `${fmt(amount, 18)} WETH (1:1, unwrap anytime via WETH withdraw)`],
        ["WETH contract", wrappedNative],
      ],
    });
  }

  async function confirmWrap() {
    if (!wrapPreview) return;
    setBusy("wrap");
    setWrapError(null);
    try {
      const { hash } = await sendPreviewed(wrapPreview.tx);
      setWrapResult([
        ["Wrap transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
      ]);
      setWrapPreview(null);
      await refreshWethBalance();
    } catch (error) {
      setWrapError(`Wrap failed: ${errorMessage(error)}`);
    } finally {
      setBusy(null);
    }
  }

  /* ----------------------------------------------------------------- trade */

  async function quoteTrade() {
    setTradeError(null);
    setTradeResult(null);
    if (!curveBundle) {
      setTradeError("Load a curve first (Discover or manual address).");
      return;
    }
    const { state } = curveBundle;
    if (state.status !== 1) {
      setTradeError(`Curve is not trading: ${curveStatusLabel(state.status)}.`);
      return;
    }
    const inputDecimals = side === "buy" ? curveBundle.quoteDecimals : curveBundle.baseDecimals;
    const outputDecimals = side === "buy" ? curveBundle.baseDecimals : curveBundle.quoteDecimals;
    if (inputDecimals === null || outputDecimals === null) {
      setTradeError("Token decimals could not be read on-chain, so amounts cannot be parsed safely.");
      return;
    }
    let amountIn: bigint;
    try {
      amountIn = parseUnits(amountInput.trim(), inputDecimals);
    } catch {
      setTradeError("Enter a valid amount.");
      return;
    }
    if (amountIn <= 0n) {
      setTradeError("Amount must be greater than zero.");
      return;
    }
    const slippageBps = Math.round(Number(slippagePct) * 100);
    if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 5000) {
      setTradeError("Slippage must be between 0% and 50%.");
      return;
    }
    setBusy("quote");
    try {
      const client = new AmmoraV4LaunchCurveClient(publicClient, curveBundle.curve, {
        launchFactory,
        feePolicy,
      });
      const blockNumber = await publicClient.getBlockNumber();
      const baseForQuote = side === "sell";
      const quote = await client.quoteExactInputAtBlock(amountIn, baseForQuote, blockNumber);
      const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote);

      let planTx: TxPlan | null = null;
      let minimumAmountOut: bigint | null = null;
      let deadline: bigint | null = null;
      let approvalPlans: readonly ApprovalPlan[] = [];
      let planNote: string | null = null;

      if (fill.kind === "terminal-dust") {
        planNote =
          "Blocked: this buy would produce zero output at the graduation boundary (terminal-dust). Do not sign it — the curve is transitioning to migration.";
      } else if (!account) {
        planNote = "Quote only: connect a wallet to build the transaction plan (recipient = your account).";
      } else {
        deadline = BigInt(Math.floor(Date.now() / 1000) + 20 * 60);
        try {
          const plan = await client.planSwapExactInput({
            includedAmountIn: amountIn,
            baseForQuote,
            allowPartialFill: fill.allowPartialFill,
            slippageBps,
            recipient: account,
            deadline,
          });
          planTx = plan.transaction;
          minimumAmountOut = plan.quote.minimumAmountOut;
          approvalPlans = await planERC20Approvals(publicClient, account, plan.approvalRequirements);
        } catch (error) {
          planNote = `Transaction plan could not be built: ${errorMessage(error)}`;
        }
      }

      let priceImpactPct: number | null = null;
      if (state.sqrtPrice > 0n && quote.nextSqrtPrice > 0n) {
        const ratio = Number(quote.nextSqrtPrice) / Number(state.sqrtPrice);
        priceImpactPct = Math.abs(ratio * ratio - 1) * 100;
      }

      setTradeBundle({
        side,
        amountIn,
        inputSymbol: side === "buy" ? curveBundle.quoteSymbol : curveBundle.baseSymbol,
        inputDecimals,
        outputSymbol: side === "buy" ? curveBundle.baseSymbol : curveBundle.quoteSymbol,
        outputDecimals,
        quote,
        fill,
        minimumAmountOut,
        deadline,
        planTx,
        approvalPlans,
        planNote,
        priceImpactPct,
      });
    } catch (error) {
      setTradeError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  const approvalTxs = useMemo(
    () => (tradeBundle ? tradeBundle.approvalPlans.flatMap((p) => p.transactions) : []),
    [tradeBundle],
  );

  async function confirmApprovals() {
    if (!tradeBundle || approvalTxs.length === 0) return;
    setBusy("approve");
    try {
      for (const tx of approvalTxs) {
        await sendPreviewed(tx);
      }
      // Re-quote / re-plan against fresh state after approvals confirm.
      await quoteTrade();
    } catch (error) {
      setTradeError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function confirmSwap() {
    if (!tradeBundle?.planTx || !curveBundle || !account) return;
    setBusy("swap");
    try {
      const { hash, receipt } = await sendPreviewed(tradeBundle.planTx);
      const parsed = parseAmmoraV4SwapReceipt(receipt, curveBundle.curve, {
        trader: account,
        recipient: account,
        baseForQuote: tradeBundle.side === "sell",
        requestedAmountIn: tradeBundle.amountIn,
        minimumAmountOut: tradeBundle.minimumAmountOut ?? undefined,
      });
      setTradeResult([
        ["Transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
        ["Consumed input", `${fmt(parsed.consumedAmountIn, tradeBundle.inputDecimals)} ${tradeBundle.inputSymbol}`],
        ["Returned / unfilled input", `${fmt(parsed.amountLeft, tradeBundle.inputDecimals)} ${tradeBundle.inputSymbol}`],
        ["Received output", `${fmt(parsed.amountOut, tradeBundle.outputDecimals)} ${tradeBundle.outputSymbol}`],
        ["Fee paid (raw)", parsed.fee.toString()],
      ]);
      setTradeBundle(null);
      await loadCurve(curveBundle.curve, curveBundle.state.baseToken);
    } catch (error) {
      setTradeError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  /* ------------------------------------------------------------ graduation */

  async function previewMigrate() {
    if (!curveBundle) return;
    setBusy("migrate-preview");
    setMigrateResult(null);
    try {
      const client = new AmmoraV4LaunchCurveClient(publicClient, curveBundle.curve, {
        launchFactory,
        feePolicy,
      });
      const blockNumber = await publicClient.getBlockNumber();
      const plan = await client.planMigrateAtBlock(blockNumber);
      setMigratePreview({
        title: "Graduate: migrate curve to canonical pool",
        tx: plan.transaction,
        rows: [
          ["Curve", curveBundle.curve],
          ["Planned at block", plan.asOfBlock.toString()],
          ["Quote reserve", `${fmt(curveBundle.state.quoteReserve, curveBundle.quoteDecimals)} ${curveBundle.quoteSymbol}`],
          ["Graduation threshold", `${fmt(curveBundle.state.migrationQuoteThreshold, curveBundle.quoteDecimals)} ${curveBundle.quoteSymbol}`],
          ["Note", "Migration is permissionless and separate from the final buy. It creates the canonical pool."],
        ],
      });
    } catch (error) {
      setMigrateResult([["Error", errorMessage(error)]]);
    } finally {
      setBusy(null);
    }
  }

  async function confirmMigrate() {
    if (!migratePreview || !curveBundle) return;
    setBusy("migrate");
    try {
      const { hash, receipt } = await sendPreviewed(migratePreview.tx);
      const parsed = parseAmmoraV4MigratedReceipt(receipt, curveBundle.curve);
      setMigratePreview(null);
      await loadCurve(curveBundle.curve, curveBundle.state.baseToken);
      setMigrateResult([
        ["Transaction", hash],
        ["Explorer", explorerTxUrl(hash)],
        ["Canonical pool (from receipt)", parsed.canonicalPool],
        ["Base amount migrated (raw)", parsed.baseAmount.toString()],
        ["Quote amount migrated (raw)", parsed.quoteAmount.toString()],
      ]);
    } catch (error) {
      setMigrateResult([["Error", errorMessage(error)]]);
    } finally {
      setBusy(null);
    }
  }

  /* ---------------------------------------------------------------- render */

  const cfg = configSnapshot?.config;
  const tradeFeeBreakdown =
    tradeBundle && curveBundle?.config
      ? previewAmmoraLaunchFeeDistribution(
          tradeBundle.quote.fee,
          curveBundle.config.config.creatorShareOfNonProtocolBps,
          false,
        )
      : null;
  const feeDecimals =
    curveBundle?.config == null
      ? null
      : curveBundle.config.config.collectFeeMode === 0
        ? curveBundle.quoteDecimals
        : tradeBundle?.side === "buy"
          ? curveBundle.baseDecimals
          : curveBundle.quoteDecimals;

  return (
    <div className="page">
      <header className="header">
        <div className="brand">
          <div className="logo" aria-hidden>▲</div>
          <div>
            <h1>GIWA PUMP</h1>
            <p>Launch &amp; trade memecoins on GIWA · Powered by Ammora</p>
          </div>
          <span className="badge">GIWA Sepolia testnet · chain {giwaSepoliaChain.id}</span>
        </div>
        <div className="wallet">
          {account ? (
            <>
              <span className={onCorrectChain ? "dot dot-ok" : "dot dot-bad"} />
              <span title={account}>{shortAddress(account)}</span>
              <span className="muted">chain {walletChainId ?? "?"}</span>
              {!onCorrectChain ? (
                <button className="btn btn-primary" onClick={() => void switchToGiwa()}>
                  Switch to GIWA Sepolia
                </button>
              ) : null}
              <button className="btn" onClick={disconnectWallet}>Disconnect</button>
            </>
          ) : (
            <button className="btn btn-primary" onClick={() => void connectWallet()}>
              Connect wallet
            </button>
          )}
        </div>
      </header>

      {deploymentError ? <Notice kind="error">{deploymentError}</Notice> : null}
      {walletError ? <Notice kind="error">{walletError}</Notice> : null}
      <Notice kind="warn">
        Testnet beta software. Use test ETH only — never real funds, and never enter a seed phrase or private key
        anywhere in this app. Every transaction stays in preview until you explicitly confirm it.
      </Notice>

      <div className="grid">
        <Section
          title="0 · Operator only: register the GIWA PUMP Config"
          subtitle="One-time registration of the final approved launch Config embedded in this app. Only the Config owner wallet can sign; everyone else sees this section read-only."
          wide
        >
          <Rows
            rows={[
              ["Config owner / partner recipient", configOwner],
              ["Liquidity partner / leftover receiver", `${launchConfig.liquidityDistribution.partner} / ${launchConfig.leftoverReceiver}`],
              ["Registry (pinned catalog)", configRegistry],
              ["Quote token", `${launchConfig.quoteToken} (WETH)`],
              ["Supply per token", `${fmt(launchConfig.totalSupply, launchConfig.tokenDecimals)} tokens (${launchConfig.tokenDecimals} decimals)`],
              ["Trade fee (cliffFeeBps)", `${bpsToPercent(launchConfig.cliffFeeBps)} (${launchConfig.cliffFeeBps} bps)`],
              [
                "Fee split",
                `Protocol 20% of fee; remaining split creator ${bpsToPercent(launchConfig.creatorShareOfNonProtocolBps)} / operator ${bpsToPercent(10000 - launchConfig.creatorShareOfNonProtocolBps)} (operator effective 0.60% of volume)`,
              ],
              ["Graduation threshold", `${fmt(launchConfig.migrationQuoteThreshold, 18)} WETH quote reserve`],
              ["Creation fee per token", `${fmt(launchConfig.poolCreationFee, 18)} ETH`],
              ["Post-migration pool fee", `${bpsToPercent(launchConfig.postMigrationFeeBps)} (${launchConfig.postMigrationFeeBps} bps)`],
              ["Connected wallet", account ? `${account}${isConfigOwner ? " (Config owner ✓)" : " (not the Config owner)"}` : "not connected"],
            ]}
          />
          <Notice kind="warn">
            A registered Config is immutable: fee, split, curve, graduation threshold and recipients are locked
            forever for tokens using it. Preview re-simulates registration at the latest block; nothing is sent
            until you explicitly confirm and sign in your wallet.
          </Notice>
          <div className="actions">
            <button
              className="btn"
              disabled={busy === "register-preview" || deploymentError !== null}
              onClick={() => void previewRegistration()}
            >
              {busy === "register-preview" ? "Simulating…" : "Preview registration"}
            </button>
          </div>
          {registrationError ? <Notice kind="error">{registrationError}</Notice> : null}
          {registrationPreview ? (
            <div className="preview">
              <h3>Register Config — preview only, nothing sent yet</h3>
              <Rows
                rows={[
                  ["Target registry (to)", registrationPreview.tx.to],
                  ["Value", `${fmt(registrationPreview.tx.value ?? 0n, 18)} ETH (${(registrationPreview.tx.value ?? 0n).toString()} wei)`],
                  ["Calldata", `${registrationPreview.tx.data.slice(0, 42)}… (${(registrationPreview.tx.data.length - 2) / 2} bytes)`],
                  ["Expected Config ID (optimistic)", registrationPreview.expectedConfigId.toString()],
                  ["Simulated Config ID", registrationPreview.simulatedConfigId.toString()],
                  ["Simulated Config hash", registrationPreview.simulatedConfigHash],
                  ["Fee policy", registrationPreview.feePolicy],
                  ["Simulated at block", registrationPreview.asOfBlock.toString()],
                  ["Estimated gas", registrationPreview.gas.toString()],
                  ["Estimated gas cost", `${fmt(registrationPreview.gas * registrationPreview.gasPrice, 18)} ETH`],
                  ["Operator balance", `${fmt(registrationPreview.operatorBalance, 18)} test ETH`],
                  ["Note", "Final Config ID/hash come from the mined receipt, not this simulation."],
                ]}
              />
              <label className="field">
                <span>
                  <input
                    type="checkbox"
                    checked={registrationUnderstood}
                    onChange={(e) => setRegistrationUnderstood(e.target.checked)}
                  />{" "}
                  I understand this Config is immutable once registered and I am signing as the Config owner.
                </span>
              </label>
              {registrationBlockReason ? <Notice kind="warn">{registrationBlockReason}</Notice> : null}
              <div className="actions">
                <button
                  className="btn btn-primary"
                  disabled={busy === "register" || registrationBlockReason !== null}
                  onClick={() => void confirmRegistration()}
                >
                  {busy === "register" ? "Waiting for wallet / receipt…" : "Confirm & sign registration"}
                </button>
                <button
                  className="btn"
                  disabled={busy === "register"}
                  onClick={() => {
                    setRegistrationPreview(null);
                    setRegistrationUnderstood(false);
                  }}
                >
                  Discard preview
                </button>
              </div>
            </div>
          ) : registrationBlockReason ? (
            <Notice kind="info">{registrationBlockReason}</Notice>
          ) : null}
          {registrationResult ? <Rows rows={registrationResult} /> : null}
        </Section>

        <Section
          title="1 · Operator Config & owner fee"
          subtitle="The operator registers the embedded Config once in section 0 with their own wallet; this panel reads it on-chain and only transacts under the fee it actually supports."
        >
          <label className="field">
            <span>Registered Config ID</span>
            <div className="inline">
              <input
                value={configIdInput}
                onChange={(e) => setConfigIdInput(e.target.value)}
                placeholder="e.g. 42 (from your Config registration receipt)"
                inputMode="numeric"
              />
              <button className="btn btn-primary" disabled={busy === "config"} onClick={() => void loadConfig(configIdInput)}>
                {busy === "config" ? "Reading…" : "Read Config on-chain"}
              </button>
            </div>
          </label>
          {configError ? <Notice kind="error">{configError}</Notice> : null}

          <div className="fee-presets" role="group" aria-label="Owner fee presets">
            {feeState.options.map((option) => (
              <button
                key={option.bps}
                className={`preset${option.supported ? " preset-supported" : ""}${selectedFeeBps === option.bps ? " preset-selected" : ""}`}
                disabled={!option.supported}
                onClick={() => setSelectedFeeBps(option.bps)}
                title={
                  option.supported
                    ? "Supported by the registered Config"
                    : "Requires registering a new Config encoding this fee"
                }
              >
                <strong>{option.label}</strong>
                <small>
                  {option.preferred ? "preferred · " : ""}
                  {option.fromConfig ? "Config fee · " : ""}
                  {option.supported ? "supported by Config" : "requires a new Config"}
                </small>
              </button>
            ))}
          </div>
          <Notice kind={feeState.canCreate ? "ok" : "warn"}>{feeState.notice}</Notice>

          {configSnapshot && cfg ? (
            <Rows
              rows={[
                ["Config ID / hash", `${configSnapshot.configId.toString()} · ${configSnapshot.configHash}`],
                ["Enabled", configSnapshot.enabled ? "yes" : "NO — launches blocked"],
                ["Config owner", configSnapshot.identity.owner],
                ["Fee claimer", configSnapshot.identity.feeClaimer],
                ["Partner recipient (operator fee)", cfg.partnerRecipient],
                ["Liquidity partner", cfg.liquidityDistribution.partner],
                ["Leftover receiver", cfg.leftoverReceiver],
                ["Quote token", cfg.quoteToken === wrappedNative ? `${cfg.quoteToken} (WETH)` : cfg.quoteToken],
                ["Creation fee", `${fmt(cfg.poolCreationFee, 18)} ETH`],
                ["Initial trade fee (cliffFeeBps)", `${bpsToPercent(cfg.cliffFeeBps)} (${cfg.cliffFeeBps} bps)`],
                ["Creator share of non-protocol fee", `${bpsToPercent(cfg.creatorShareOfNonProtocolBps)} (${cfg.creatorShareOfNonProtocolBps} bps)`],
                ["Fee scheduler", `mode ${cfg.feeSchedulerMode}, ${cfg.feeNumberOfPeriods} periods, reduction ${cfg.feeReductionFactorBps} bps`],
                ["Rate limiter / dynamic fee", `${cfg.rateLimiterEnabled ? "on" : "off"} / ${cfg.dynamicFeeEnabled ? "on" : "off"}`],
                ["Collect fee mode", cfg.collectFeeMode === 0 ? "quote token" : "output token"],
                ["Post-migration fee", `${bpsToPercent(cfg.postMigrationFeeBps)} (${cfg.postMigrationFeeBps} bps)`],
                ["Graduation threshold (quote)", `${fmt(cfg.migrationQuoteThreshold, 18)} (quote-token units, 18dp shown)`],
                ["Token decimals / total supply", `${cfg.tokenDecimals} / ${fmt(cfg.totalSupply, cfg.tokenDecimals)}`],
                ["Read at block", configSnapshot.asOfBlock.toString()],
                ["Registry / factory (pinned catalog)", `${configRegistry} / ${launchFactory}`],
              ]}
            />
          ) : (
            <p className="muted">
              No Config loaded. If you are the operator and have not registered one yet, use section 0 above — the
              embedded Config already encodes the 1.5% fee and 50/50 creator/operator split; after registration its
              ID is loaded here automatically.
            </p>
          )}
        </Section>

        <Section
          title="2 · Create a token"
          subtitle="Builds the unsigned launch transaction with the Ammora SDK. You review the full plan and expected fees before any wallet signature."
        >
          <label className="field"><span>Token name</span>
            <input value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="e.g. Antboy Coin" />
          </label>
          <label className="field"><span>Symbol</span>
            <input value={tokenSymbol} onChange={(e) => setTokenSymbol(e.target.value)} placeholder="e.g. ANT" />
          </label>
          <label className="field"><span>Metadata URI (optional, https:// or ipfs://)</span>
            <input value={metadataUri} onChange={(e) => setMetadataUri(e.target.value)} placeholder="ipfs://…" />
          </label>
          {createBlockReason ? <Notice kind="warn">{createBlockReason}</Notice> : null}
          <div className="actions">
            <button className="btn" disabled={!configSnapshot || !tokenName.trim() || !tokenSymbol.trim()} onClick={previewCreate}>
              Preview creation transaction
            </button>
          </div>
          {createPreview ? (
            <TxPreviewBox
              preview={createPreview}
              confirmLabel="Confirm & sign creation"
              onConfirm={() => void confirmCreate()}
              onCancel={() => setCreatePreview(null)}
              busy={busy === "create"}
              disabledReason={createBlockReason}
            />
          ) : null}
          {createResult ? <Rows rows={createResult} /> : null}
        </Section>

        <Section
          title="3 · Discover launches"
          subtitle="Live from the Ammora Data API for GIWA Sepolia. If discovery is down, this says so — no placeholder tokens are ever shown as live."
        >
          <div className="actions">
            <button className="btn" disabled={discoverLoading} onClick={() => void loadLaunches()}>
              {discoverLoading ? "Loading…" : "Refresh launches"}
            </button>
          </div>
          {discoverError ? <Notice kind="error">{discoverError}</Notice> : null}
          {launches !== null && launches.length === 0 ? (
            <Notice kind="info">The Data API returned no launches for chain {giwaSepoliaChain.id}.</Notice>
          ) : null}
          {launches && launches.length > 0 ? (
            <ul className="launch-list">
              {launches.slice(0, 25).map((launch) => (
                <li key={`${launch.chainId}-${launch.address}`}>
                  <button
                    className="launch-item"
                    onClick={() => void loadCurve(launch.curveAddress, launch.address)}
                  >
                    <span>
                      <strong>{shortAddress(launch.address)}</strong>
                      <small> curve {shortAddress(launch.curveAddress)} · config {launch.configId}</small>
                    </span>
                    <span className="badge badge-soft">{launch.status}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          <label className="field"><span>Token address (manual)</span>
            <input value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} placeholder="0x…" />
          </label>
          <label className="field"><span>Bonding curve address (manual)</span>
            <input value={curveInput} onChange={(e) => setCurveInput(e.target.value)} placeholder="0x…" />
          </label>
          <div className="actions">
            <button className="btn btn-primary" disabled={busy === "curve"} onClick={() => void loadCurve(curveInput, tokenInput)}>
              {busy === "curve" ? "Reading curve…" : "Load curve on-chain"}
            </button>
          </div>
          {curveError ? <Notice kind="error">{curveError}</Notice> : null}
          {curveBundle ? (
            <Rows
              rows={[
                ["Token", `${curveBundle.state.baseToken} (${curveBundle.baseSymbol})`],
                ["Curve", curveBundle.curve],
                ["Quote token", `${curveBundle.state.quoteToken} (${curveBundle.quoteSymbol})`],
                ["Creator", curveBundle.state.creator],
                ["Partner recipient", curveBundle.state.partnerRecipient],
                ["Config ID", curveBundle.state.configId.toString()],
                ["Status", curveStatusLabel(curveBundle.state.status)],
                ["Current fee", `${bpsToPercent(curveBundle.state.currentFeeBps)} (${curveBundle.state.currentFeeBps} bps, dynamic +${curveBundle.state.currentDynamicFeeBps} bps)`],
                ["Base reserve", `${fmt(curveBundle.state.baseReserve, curveBundle.baseDecimals)} ${curveBundle.baseSymbol}`],
                ["Quote reserve", `${fmt(curveBundle.state.quoteReserve, curveBundle.quoteDecimals)} ${curveBundle.quoteSymbol}`],
                ["Read at block", curveBundle.state.asOfBlock.toString()],
              ]}
            />
          ) : null}
        </Section>

        <Section
          title="4 · Trade the bonding curve"
          subtitle="Quote first, review expected output, minimum output, fees and the exact transaction plan — approval and swap are separate explicit confirmations."
        >
          <Notice kind="info">
            Buys are paid in WETH. Your WETH balance: {wethBalance !== null ? `${fmt(wethBalance, 18)} WETH` : account ? "reading…" : "connect wallet to see"}. Wrap test ETH first if it is zero.
          </Notice>
          <label className="field"><span>Wrap test ETH → WETH (amount)</span>
            <input value={wrapInput} onChange={(e) => setWrapInput(e.target.value)} inputMode="decimal" />
          </label>
          <div className="actions">
            <button className="btn" disabled={busy !== null} onClick={previewWrap}>Preview wrap</button>
          </div>
          {wrapError ? <Notice kind="error">{wrapError}</Notice> : null}
          {wrapPreview ? (
            <TxPreviewBox
              preview={wrapPreview}
              confirmLabel="Confirm & sign wrap"
              onConfirm={() => void confirmWrap()}
              onCancel={() => setWrapPreview(null)}
              busy={busy === "wrap"}
              disabledReason={walletReadyReason}
            />
          ) : null}
          {wrapResult ? <Rows rows={wrapResult} /> : null}
          <div className="inline" role="group" aria-label="Trade side">
            <button className={`btn${side === "buy" ? " btn-primary" : ""}`} onClick={() => setSide("buy")}>
              Buy{curveBundle ? ` (${curveBundle.quoteSymbol} → ${curveBundle.baseSymbol})` : ""}
            </button>
            <button className={`btn${side === "sell" ? " btn-primary" : ""}`} onClick={() => setSide("sell")}>
              Sell{curveBundle ? ` (${curveBundle.baseSymbol} → ${curveBundle.quoteSymbol})` : ""}
            </button>
          </div>
          <label className="field"><span>Amount in{curveBundle ? ` (${side === "buy" ? curveBundle.quoteSymbol : curveBundle.baseSymbol})` : ""}</span>
            <input value={amountInput} onChange={(e) => setAmountInput(e.target.value)} placeholder="0.01" inputMode="decimal" />
          </label>
          <label className="field"><span>Slippage tolerance (%)</span>
            <input value={slippagePct} onChange={(e) => setSlippagePct(e.target.value)} inputMode="decimal" />
          </label>
          <div className="actions">
            <button className="btn btn-primary" disabled={busy === "quote" || !curveBundle} onClick={() => void quoteTrade()}>
              {busy === "quote" ? "Quoting…" : "Get quote & transaction plan"}
            </button>
          </div>
          {!curveBundle ? <Notice kind="info">Load a curve in section 3 to enable quoting.</Notice> : null}
          {tradeError ? <Notice kind="error">{tradeError}</Notice> : null}

          {tradeBundle ? (
            <div className="preview">
              <h3>Quote at block {tradeBundle.quote.asOfBlock.toString()} — preview only</h3>
              <Rows
                rows={[
                  ["You pay (max)", `${fmt(tradeBundle.amountIn, tradeBundle.inputDecimals)} ${tradeBundle.inputSymbol}`],
                  ["Consumed by curve", `${fmt(tradeBundle.fill.consumedAmountIn, tradeBundle.inputDecimals)} ${tradeBundle.inputSymbol}`],
                  ["Refunded / unfilled", `${fmt(tradeBundle.fill.refundableAmountIn, tradeBundle.inputDecimals)} ${tradeBundle.inputSymbol}`],
                  ["Expected output", `${fmt(tradeBundle.quote.amountOut, tradeBundle.outputDecimals)} ${tradeBundle.outputSymbol}`],
                  ["Minimum output (slippage)", tradeBundle.minimumAmountOut !== null ? `${fmt(tradeBundle.minimumAmountOut, tradeBundle.outputDecimals)} ${tradeBundle.outputSymbol}` : "connect wallet to plan"],
                  ["Fill classification", tradeBundle.fill.kind],
                  ["Price impact (approx, sqrt-price move)", tradeBundle.priceImpactPct !== null ? `${tradeBundle.priceImpactPct.toFixed(3)}%` : "unavailable"],
                  ["Expected total fee", feeDecimals !== null ? fmt(tradeBundle.quote.fee, feeDecimals) : `${tradeBundle.quote.fee.toString()} (raw units)`],
                  ...(tradeFeeBreakdown
                    ? ([
                        ["  protocol share", feeDecimals !== null ? fmt(tradeFeeBreakdown.protocolFeeNet, feeDecimals) : tradeFeeBreakdown.protocolFeeNet.toString()],
                        ["  creator share", feeDecimals !== null ? fmt(tradeFeeBreakdown.creatorFee, feeDecimals) : tradeFeeBreakdown.creatorFee.toString()],
                        ["  partner (operator) share", feeDecimals !== null ? fmt(tradeFeeBreakdown.partnerFee, feeDecimals) : tradeFeeBreakdown.partnerFee.toString()],
                      ] as Array<[string, string]>)
                    : ([["Fee split", "curve Config could not be read; split unavailable"]] as Array<[string, string]>)),
                  ["Recipient", account ?? "—"],
                  ["Deadline", tradeBundle.deadline ? new Date(Number(tradeBundle.deadline) * 1000).toLocaleString() : "—"],
                ]}
              />
              {tradeBundle.planNote ? <Notice kind="warn">{tradeBundle.planNote}</Notice> : null}

              {approvalTxs.length > 0 ? (
                <div className="preview">
                  <h3>Step 1 · ERC-20 approval required (exact amount)</h3>
                  <Rows
                    rows={tradeBundle.approvalPlans.flatMap((plan) => [
                      ["Token", plan.requirement.token] as [string, string],
                      ["Spender", plan.requirement.spender] as [string, string],
                      ["Current allowance (raw)", plan.currentAllowance.toString()] as [string, string],
                      ["Required allowance (raw)", plan.requirement.amount.toString()] as [string, string],
                    ])}
                  />
                  <div className="actions">
                    <button className="btn btn-primary" disabled={busy !== null || walletReadyReason !== null} onClick={() => void confirmApprovals()}>
                      {busy === "approve" ? "Approving…" : `Confirm approval (${approvalTxs.length} tx)`}
                    </button>
                  </div>
                  <p className="muted">After approval confirms, the quote and plan are rebuilt automatically. The swap itself still needs its own confirmation.</p>
                </div>
              ) : null}

              {tradeBundle.planTx ? (
                <TxPreviewBox
                  preview={{
                    title: `Step ${approvalTxs.length > 0 ? "2" : "1"} · ${tradeBundle.side === "buy" ? "Buy" : "Sell"} swap`,
                    tx: tradeBundle.planTx,
                    rows: [
                      ["Curve", curveBundle?.curve ?? ""],
                      ["Minimum output", tradeBundle.minimumAmountOut !== null ? `${fmt(tradeBundle.minimumAmountOut, tradeBundle.outputDecimals)} ${tradeBundle.outputSymbol}` : ""],
                    ],
                  }}
                  confirmLabel="Confirm & sign swap"
                  onConfirm={() => void confirmSwap()}
                  onCancel={() => setTradeBundle(null)}
                  busy={busy === "swap"}
                  disabledReason={walletReadyReason ?? (approvalTxs.length > 0 ? "Complete the approval step first, then re-quote." : null)}
                />
              ) : null}
            </div>
          ) : null}
          {tradeResult ? <Rows rows={tradeResult} /> : null}
        </Section>

        <Section
          title="5 · Graduation"
          subtitle="When the final buy fills the curve it becomes ReadyToMigrate; a separate permissionless migrate() transaction then creates the canonical pool."
          wide
        >
          {!curveBundle ? (
            <Notice kind="info">Load a curve in section 3 to see its graduation progress.</Notice>
          ) : (
            <>
              <Rows
                rows={[
                  ["Status", curveStatusLabel(curveBundle.state.status)],
                  ["Quote reserve", `${fmt(curveBundle.progress.current, curveBundle.quoteDecimals)} ${curveBundle.quoteSymbol}`],
                  ["Graduation threshold", `${fmt(curveBundle.progress.target, curveBundle.quoteDecimals)} ${curveBundle.quoteSymbol}`],
                  ["Canonical pool", curveBundle.state.canonicalPool === ZERO_ADDRESS ? "not migrated yet" : curveBundle.state.canonicalPool],
                ]}
              />
              <div className="progress" aria-label="Graduation progress">
                <div
                  className="progress-bar"
                  style={{ width: `${Math.min(100, curveBundle.progress.progressBps / 100)}%` }}
                />
              </div>
              <p className="muted">{(curveBundle.progress.progressBps / 100).toFixed(2)}% of the graduation threshold</p>
              {curveBundle.state.canonicalPool !== ZERO_ADDRESS ? (
                <p>
                  Graduated pool:{" "}
                  <a href={explorerAddressUrl(curveBundle.state.canonicalPool)} target="_blank" rel="noreferrer">
                    {curveBundle.state.canonicalPool}
                  </a>{" "}
                  — trade there, not on the curve.
                </p>
              ) : null}
              {curveBundle.state.status === 2 ? (
                <div className="actions">
                  <button className="btn" disabled={busy === "migrate-preview"} onClick={() => void previewMigrate()}>
                    {busy === "migrate-preview" ? "Planning…" : "Preview migrate() transaction"}
                  </button>
                </div>
              ) : null}
              {migratePreview ? (
                <TxPreviewBox
                  preview={migratePreview}
                  confirmLabel="Confirm & sign migrate()"
                  onConfirm={() => void confirmMigrate()}
                  onCancel={() => setMigratePreview(null)}
                  busy={busy === "migrate"}
                  disabledReason={walletReadyReason}
                />
              ) : null}
              {migrateResult ? <Rows rows={migrateResult} /> : null}
            </>
          )}
        </Section>
      </div>

      <footer className="footer">
        <p>
          GIWA PUMP · GIWA Sepolia testnet (chain {giwaSepoliaChain.id}) · Ammora SDK 0.4.4 pinned deployment
          catalog · Registry {shortAddress(configRegistry)} · Factory {shortAddress(launchFactory)} · WETH{" "}
          {shortAddress(wrappedNative)}
        </p>
        <p className="muted">
          Testnet walkthrough, Config registration prerequisite and Builder Program next steps (custom domain +
          public active X account; review/rewards not guaranteed) are in the project README. Verify every preview
          before signing.
        </p>
      </footer>
    </div>
  );
}
