# Findings

What the box has shown about the local Instant Wallet. Newest first. Each line says how it was seen.

## 2026-11-23, first day (wallet 6097b7d, Ethereum node only)

### With "No external traffic" OFF, idle on Home for 67 minutes

- **Alchemy, nonstop, from the wallet's server.** 13 networks, 310 to 370 calls each. Cause: the page reads all 14
  networks by design: balances every 10 s when idle, "is my Safe on this network?" once a minute. Only Ethereum
  had a node, so the rest went to Alchemy. A wallet deployed on Ethereum only still does this.
- **A bug on top:** a network Alchemy refuses (403) is retried 4 times a minute, forever. Not fixed.
- Alchemy's price API: 63 calls. GitHub and npm at every start (run-local.sh). Google Fonts from the server once,
  during the build.
- The page itself made no outside request. Every wallet leak came from its server.
- Not the wallet: macOS calling Apple; the test Chromium calling Google.

### With "No external traffic" ON

- Idle on Home, 3 minutes: no Alchemy. Only the node was asked. One Coinbase price call went out right as the
  switch was flipped: probably timing, **not rechecked**.
- Walked with the switch on, no wallet leak on any:

| Screen | Result |
|---|---|
| Home, balances, prices | works, from the node and the indexer |
| Send, to the review screen | works; an ENS name resolved from the node |
| Signing a send | **blocked**: "Make your relay". A passkey can't pay gas and a local copy has no relay until one is made and funded |
| Simulation | the local simulator answers again (was a 404). **Not seen on a real review yet**: the send stops at the relay step first |
| Swap | opens. No amount entered, so no quote tested |
| Earn | **broken**: loads from instant-wallet-apps.vercel.app, blocked by the page's Content-Security-Policy. Borrow and Stake load the same way (not tried) |
| Revoke | **broken**: "Safe's service didn't answer" (it asks Safe's server) |
| Avatars | missing (404 from /api/avatar) |

### Fixed today

- **Simulation with the switch on.** It was off because iw-sim asked Alchemy for prices. Now: iw-indexer serves
  `/prices` from the chain (419d30d), iw-sim asks it first and stays local when the switch is on (0b5d26d), and
  the wallet keeps the local simulator on (6097b7d). Checked in the box: the indexer priced ETH and USDC from the
  node; the simulator runs with `PRICES_URL` and `NO_EXTERNAL_FILE` set.

## 2026-11-25, proofs from the node (wallet b21761e)

- The wallet's light client used Colibri's prover (colibri-proof.tech) and a checkpoint from beaconcha.in. Now a
  local copy that finds its node's beacon API builds the proofs in the browser from the node alone.
- The box says so on its top line ("proofs: your node") and shows an error when the beacon API isn't found.
- Run in the box on 11-30: see above.
- Gnosis still uses Colibri's prover: no Gnosis node here.

## 2026-11-30, the newest wallet in the box (wallet 35b6b75, apps 56ffeb0, switch ON)

Seen in the box, on the real node (reth 2.5.0 + Lighthouse 8.2.2).

- **No stop at colibri-proof.tech or beaconcha.in.** The top line says "proofs: your node". The light client asked
  only the node's beacon API, through the wallet's server.
- **Balances are proven from the node, after one fix.** Both rows on Home were faded at first. Two causes:
  1. **The node gave no proof past its newest block.** `eth_getProof` one block back: "distance to target block
     exceeds maximum proof window". reth's default. The light client proves a few blocks back, so every proof
     failed. **Fixed the same day:** the node now runs with `--rpc.eth-proof-window 128`, through a new `--proofs`
     flag in buidlguidl-client (PR 72). Seen after: both rows full within 20 s, nothing asked but the node. A proof
     8 blocks back took 0.24 s; 64 back, 7 s the first time. The kit's Node row shows the setting.
  2. **A wallet bug: stuck on a checkpoint the node can't serve.** Colibri takes the newest finalized checkpoint
     and saves it (browser Cache "colibri-storage", `states_1`). When that epoch's first slot had no block,
     Lighthouse answers 404 for its bootstrap, for good. Colibri asks for the same one again on every load and never
     takes a newer one. Seen: epoch 492807, three reloads over 7 minutes. Deleting the saved entry by hand fixed it
     (the sync committee loaded). To fix in the wallet (`web/lib/safe/light.ts`): drop a saved checkpoint the node
     can't serve. **Not fixed.**
- **Earn, Borrow, Stake ETH, ENS, Morpho: all load from the box's own copy** (`local.instantwallet.io:4174`). No
  wallet leak on any. Rates for Aave, Compound, Spark, Lido, cbETH and rETH came from the node. Blocked, as meant:
  Morpho's API (its vaults show no rate) and ENS's index.
- **Revoke: still broken.** "Safe's service didn't answer" (502 from `/api/safe/svc`).
- One UDP connection to a Google address each time an app opens, seen outside only. The page made no outside
  request: the test Chromium. Not explained further.
- At start, as before: GitHub, npm, Google Fonts (during the build).
- An old Trainspotter tab the browser brought back filled What broke with its own errors. The box now closes extra
  tabs when it starts.
- Not walked today: Send, Swap, the switch OFF.

## Open, in order

0. **The wallet's stuck checkpoint** (above). Proven balances work until it happens again: about one epoch in a
   hundred starts with a missed slot.
1. **A relay in the box**, so a send and its simulation can be tested end to end. Needs about $5 of ETH on
   mainnet sent to a key the box makes (Settings → Make my relay). Austin's call.
2. **Earn, Borrow, Stake locally**: done, seen in the box 11-30. Still outside by design, and blocked with the
   switch on: Morpho's API, LI.FI, ENS's index. Next: Morpho's rates from the node.
3. **Revoke from the node**, without Safe's server.
4. **Sealed mode**: the VM can reach only the node; any other attempt fails the run. Not built. (pf inside the VM,
   or on the host.)
5. Swap with an amount: is the quote from Uniswap on the node only?
6. The 403 retry bug. Recheck the Coinbase call. Avatars locally.
7. GitHub and npm at start: ship them in the image, update only when asked.
8. Other networks: each needs its own node. Base is the first one worth it (about 2 TB).
9. Later, after the infra is clean: a privacy protocol (Kohaku), fresh addresses per payment (like Fluidkey).

## The lab's own limits

- No decryption: what a request carried is known only for the page's own requests, not the server's. crops-lab's
  proxy shows those.
- About a dozen single connections were seen only from outside, with no name and no program. Not explained.
- A connection the wallet refuses by itself sends no packet, so it shows only as an error line, if at all.
- The page's taps were tested by script, and a sheet's pull-down. Typing from a phone's keyboard was not.
