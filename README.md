# GIWA PUMP

A token launchpad for **GIWA Sepolia testnet (chain ID 91342)** built with the
**Ammora TypeScript SDK 0.4.4** (pinned exactly). Preferred owner fee: **1.5%**.

> ⚠️ **Testnet beta software.** Ammora has not announced a mainnet deployment
> or a completed independent security audit. Use test ETH only — never real
> funds. Never enter a seed phrase or private key into this app or any
> `.env` file; signing happens only in your own wallet, and every transaction
> stays in preview until you explicitly confirm it.

**Live (testnet):** https://lianiestibiana-del.github.io/giwa-pump/
**Registered Config:** ID **282** on GIWA Sepolia — 1.5% trade fee, creator/operator
split 50/50 of the non-protocol fee, operator `0x6E53105c2Ca9eD56d26304c86Be84B686b91a192`,
config hash `0xcfbbc49a2801d6cb97126c93ec8ae40012db3c85a12ccd79ab30806445c7ebf9`,
registration tx `0x2e4ba83e5adf3d53310567d1a1353d6466a17e0e164c7905478ed52d3232d5f7`.
**Demo token:** Antboy Coin (ANT) `0x27aF3Aae04c27f4c6b08e854ADb1FDe43c9AC21A` launched,
bought, sold, graduated and migrated to canonical pool
`0xC3C8f162c8B967037d1c7051e39F669771110AdD` on GIWA Sepolia
(create `0x97d799995f469ec959d6e968b7811af04d1e085848ba15988bfe7c34441f3b93`,
buy `0x23f99ef3c0751af04b77e0d22a70b492a66b797426e03af392cc33e604ce1531`,
sell `0x5b8aca3505caf967c53c335b1ce412c239969f52ecd53bb2a3b28ca47184d03d`,
graduation buy `0xa0c195c8c0b6605c0c22b9f574db9ddb7918569d1c0ac0b257bcfd1ee555f7c4`,
migrate `0x1363bd42b13dc27f3b2d7619da64af98e0a34b074cd689a32bbabfb5c16f8c7d`).

## Local setup

Requirements: **Node 24** and npm.

```sh
npm install          # installs the exact pinned SDK 0.4.4 + viem 2.55.18
cp .env.example .env # optional; edit values as needed
npm run dev          # http://127.0.0.1:5173
```

Other scripts:

```sh
npm run build        # typecheck + production build into dist/
npm run build:single # typecheck + self-contained dist-single/index.html
                     # (all JS/CSS inlined, no external asset references;
                     #  for temporary static hosting / mobile wallet browsers)
npm run preview      # serve the production build locally
npm run typecheck    # tsc --noEmit
npm test             # vitest unit tests (owner-fee selection logic)
npm run check:live   # read-only live check: pinned catalog, RPC block,
                     # one existing Config read, Data API probe. Sends nothing.
```

### Environment variables

| Variable | Purpose |
| --- | --- |
| `VITE_AMMORA_CONFIG_ID` | Registered Config ID for this launchpad (default loaded in the UI; also editable in the UI and persisted to `localStorage`). Leave empty until the operator registers a Config. |
| `VITE_AMMORA_DATA_API_URL` | Ammora Data API base URL for launch discovery. Default `https://ammora-giwa-sepolia-data.fly.dev`. |
| `VITE_GIWA_RPC_URL` | Optional GIWA Sepolia RPC override. Default: the RPC from the SDK's pinned deployment catalog (`https://sepolia-rpc.giwa.io`). |

No secrets belong in these variables. There is no WalletConnect project ID and
no server component: wallet connection uses an injected EIP-1193 provider
(e.g. MetaMask, OKX Wallet) via viem.

## Architecture & SDK usage

Vite + React + TypeScript single-page app.

- `src/lib/ammora.ts` — derives **all** addresses/RPC/chain metadata from the
  SDK's pinned deployment catalog (`giwaSepoliaAutoRouteDeployment`): launch
  factory, Config registry, fee policy, WETH, chain ID, RPC, explorer. Asserts
  chain `91342` and `protocolVersion === 4` at startup and refuses to transact
  otherwise. Also builds the public client and the Data API client (with a
  reusable-body fetcher so real HTTP error statuses are reported honestly).
- `src/lib/fee.ts` — owner-fee preset logic (unit-tested in `fee.test.ts`).
- `src/lib/launchConfig.ts` — embeds the final approved `launch-config.json`
  (public parameters only, no secrets) and revives its integer strings to
  `bigint` exactly as `scripts/validate-launch-config.mjs` does.
- `src/App.tsx` — wallet connection (connect/disconnect state, account + chain
  display, switch/add GIWA Sepolia, `accountsChanged`/`chainChanged`
  listeners), operator-only Config registration (section 0), Config panel,
  token creation, discovery, trading and
  graduation views. Every write follows **preview → explicit confirm → sign →
  receipt**, never auto-sending.
- `scripts/live-check.mjs` — read-only verification against the live testnet.

SDK surface used (0.4.4 types are authoritative; the docs site still labels
guides as 0.4.3):

- `getAmmoraV4ConfigAtBlock` — read the registered Config at a pinned block.
- `planCreateAmmoraV4Config` + `parseAmmoraV4ConfigCreatedReceipt` —
  operator-only registration of the embedded final Config: simulate at the
  latest block (plus independent `eth_call`/gas estimate), preview, explicit
  confirm, sign with the Config-owner wallet only, parse the receipt.
- `buildCreateAmmoraV4Launch` + `parseAmmoraV4LaunchCreatedReceipt` — token
  creation under the Config.
- `AmmoraV4LaunchCurveClient` — `getStateAtBlock`,
  `quoteExactInputAtBlock`, `planSwapExactInput` (returns the swap transaction
  plus ERC-20 approval requirements), `getMigrationProgressAtBlock`,
  `planMigrateAtBlock`.
- `classifyAmmoraV4ExactInputFill` — full / graduation-boundary /
  terminal-dust / partial classification. Zero-output terminal-dust buys are
  blocked with an explanation; partial fill is enabled only for the
  graduation-boundary case.
- `planERC20Approvals` — exact-amount approval planning; approvals are their
  own preview + explicit-confirm step, after which the quote/plan is rebuilt.
- `previewAmmoraLaunchFeeDistribution` /
  `previewAmmoraPoolCreationFeeDistribution` — expected fee splits shown
  before signing (protocol / creator / partner).
- `AmmoraDataApiClient.getLaunches({ chainId: 91342n })` — discovery. Loading,
  error and empty states are honest; mock data is never presented as live.
- `parseAmmoraV4SwapReceipt` / `parseAmmoraV4MigratedReceipt` — receipt
  verification after swaps and migration.

### Owner-fee rule (important)

A registered Config encodes exactly one initial trade fee (`cliffFeeBps`).
The UI shows the 1% / 1.5% / 2% presets plus the Config's actual fee if
different, but **only the fee the on-chain Config supports is selectable for
transactions**; other presets are labeled "requires registering a new
Config". If the Config does not encode the preferred 1.5% (150 bps), token
creation stays disabled until the operator explicitly chooses the supported
Config fee. Note the trade fee is then split: the Ammora protocol takes its
share (20% in the current fee policy examples) and the remainder is split
between creator and partner (operator) by `creatorShareOfNonProtocolBps` —
the exact split is previewed before every trade.

## Testnet walkthrough

### 0. Operator only: register the embedded Config (once)

Before anyone can launch tokens on GIWA PUMP, the operator registers the
final approved launch Config **inside this app** (section 0). The embedded
document (`launch-config.json`, validated read-only by
`node scripts/validate-launch-config.mjs`) encodes: 1B supply / 9 decimals,
WETH quote, **trade fee 1.5% (`cliffFeeBps = 150`)**, creator/operator split
**50/50** of the non-protocol remainder (`creatorShareOfNonProtocolBps =
5000`; operator effective 0.60% of volume), graduation threshold 0.01 WETH,
creation fee 0.0001 ETH, and the operator wallet as owner / partner
recipient / liquidity partner / leftover receiver. The app never holds keys.

1. Open the app (normal build, or the single-file `dist-single/index.html`
   hosted temporarily) in a browser with the operator wallet available —
   e.g. the OKX Wallet in-app browser. **Connect wallet** and switch to
   **GIWA Sepolia (chain 91342)**. The signing button only enables when the
   connected account is exactly the Config owner.
2. Section 0 → **Preview registration**. This re-simulates registration at
   the latest block and shows the target registry, value 0, expected Config
   ID, simulated Config hash and estimated gas cost. Nothing is sent.
   Changing account or chain discards the preview.
3. Read the summary, tick the immutability confirmation, then
   **Confirm & sign registration** and approve in the wallet. A registered
   Config is immutable; changing fee/split/curve later means a new Config.
4. After the receipt confirms, the app shows the final **Config ID + hash
   from the receipt** (not the simulation), saves the ID to `localStorage`,
   and loads it into section 1 automatically. If the outcome is ever
   unknown after submitting, do **not** resend — reconcile via the explorer
   link first. Background: [Build a launchpad](https://docs.ammora.org/guides/launchpad),
   [fee sharing](https://docs.ammora.org/guides/fee-sharing).

### 1. Get test ETH and connect

- Request GIWA Sepolia test ETH from the faucet: <https://faucet.giwa.io>
  (gas + creation fee are paid in native test ETH; buys spend WETH, the quote
  token — wrap test ETH to WETH in your wallet if needed).
- Open the app, **Connect wallet**, and switch/add **GIWA Sepolia
  (chain 91342)** when prompted.

### 2. Load the Config and confirm the fee

- Section 1: enter the Config ID and **Read Config on-chain**. Verify owner,
  partner recipient, quote token, enabled = yes, creation fee, graduation
  threshold and the fee schedule.
- If the Config encodes 1.5%, it is selected automatically. If it encodes a
  different fee, explicitly choose the supported fee (or register a new
  Config) — creation is blocked until you do.

### 3. Create a token

- Section 2: name, symbol, optional metadata URI → **Preview creation
  transaction**. Check target factory, value (creation fee), Config ID/hash
  and expected fee split → **Confirm & sign creation**.
- After the receipt, the app shows the token and bonding-curve addresses and
  loads the curve automatically.

### 4. Buy and sell on the bonding curve

- Section 3: pick a launch from discovery (or paste token/curve addresses) and
  load the curve on-chain.
- Section 4: choose Buy (WETH → token) or Sell (token → WETH), amount and
  slippage → **Get quote & transaction plan**. Review expected/minimum output,
  consumed vs refunded input, price impact and the fee split.
- If an ERC-20 approval is needed, confirm that exact-amount approval first;
  the quote/plan is then rebuilt. Finally **Confirm & sign swap** and verify
  the receipt summary (consumed, returned, received, fee).

### 5. Graduation / migration

- Section 5 shows curve status and reserve progress toward the graduation
  threshold. A terminal buy that fills the curve moves it to
  `ReadyToMigrate` (any unfilled input is returned); a zero-output
  terminal-dust buy is blocked instead of signed.
- When ready, **Preview migrate()** → review → **Confirm & sign migrate()**.
  The app parses the migration receipt and verifies the canonical pool
  address; afterwards the token trades on that pool, not the curve.

### 6. Fee claims

Creator and partner (operator) fees accrue per the Config split and are
claimed by the entitled wallets through Ammora's FeeVault flow — see the
[fee-sharing guide](https://docs.ammora.org/guides/fee-sharing). Verify the
vault, token and beneficiary before claiming; this app previews the split but
does not submit claims.

## Builder Program next steps

Building the app is only the first step toward Ammora SDK Builder Program
qualification (<https://ammora.org/builders>):

1. Deploy GIWA PUMP on a **custom domain your team owns** (this repo is not
   deployed anywhere yet).
2. Maintain an **active, public project account on X** for GIWA PUMP.
3. Register your Config (above), run real testnet launches/trades, and apply
   for review. Spotlight placement, follow-mission placement and performance
   rewards (including any token airdrop) are **review-based and not
   guaranteed**; they factor in trading activity, tokens launched and active
   users.

## Security notes

- Testnet only; no real funds; beta software without a completed independent
  audit. Verify every preview (target, value, recipients, minimum output,
  deadline) in your wallet before signing.
- Approvals requested by this app are for the exact planned amount, never
  unlimited.
- The app never asks for or handles private keys or seed phrases. Anyone who
  does is scamming you.
- If discovery or RPC reads fail, the UI says so and blocks dependent actions
  rather than showing placeholder data.
