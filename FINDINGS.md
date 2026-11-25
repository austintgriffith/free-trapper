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
- **Not yet run in the box.** Checked on another computer with a stand-in for the node. To do here: `update`, see
  "proofs: your node", walk Home with the switch on and off, and see no stop at colibri-proof.tech or beaconcha.in.
  If the error shows, turn on Lighthouse's light client server on the node.
- Gnosis still uses Colibri's prover: no Gnosis node here.

## Open, in order

1. **A relay in the box**, so a send and its simulation can be tested end to end. Needs about $5 of ETH on
   mainnet sent to a key the box makes (Settings → Make my relay). Austin's call.
2. **Earn, Borrow, Stake locally**: built 11-25, **not yet run in the box**. run-local.sh clones and builds
   instant-wallet-apps and serves it at `https://local.instantwallet.io:4174`; the wallet's page may frame that
   address with the switch on. To check here: Update wallet, open Apps → Morpho, read Leaks and What broke. Still
   outside by design, and blocked with the switch on: Morpho's API, LI.FI (cbETH, rETH), ENS's index.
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
