# Free Trapper — orientation for Claude

`README.md` = what it is and how to run it. `FINDINGS.md` = what the wallet leaks, what's fixed, what's next.
`LOCAL.md` (not in git) = this deployment: which machine, the node, the page's address. Read all three first.

## The goal

A fully local Instant Wallet: same screens as instantwallet.io, your own node, nothing sent to anyone else.
CROPS: Censorship resistance, Open source, Privacy, Security. This repo is the box that shows how far the wallet
is from that, live.

## Rules (Austin, 11-23)

- **Fix the wallet, not the box.** A leak found here is fixed in Instant Wallet (or iw-indexer, iw-sim), by a
  local replacement. Not blocked in the sandbox.
- **Replace, don't turn off.** A feature that reaches out gets a local source (node, indexer, simulator). "Off" is
  the last answer, and a finding to write down.
- **A network with no node of yours** has three choices only: run a node, use Alchemy, or hide it. The wallet's
  Settings → No external traffic hides them. Focus is Ethereum first.
- **The kit is read only.** It shows what is there and how it is set. Making or changing a thing (a relay, a node)
  is the wallet's job, in the wallet's screens.
- Never a real wallet or real key in the box. The test wallet's passkey is virtual and lives only in the VM image.
- Leave the wallet on Home when you finish a test: Austin watches the same screen.
- Nothing machine-specific in git (addresses, host names, the page token): that goes in `LOCAL.md` and `.env`.

## How it works

```
host:  ./trapper up → tart VM → server.js ── tart exec -i (JSON lines) ──▶ guest.js (in the VM)
       server.js: tcpdump on the VM's bridge (outside view), the page on :8899
VM:    guest.js: run-local.sh (wallet :3000/:443, indexer :4100, simulator :8645), Chromium with the
       saved passkey, Trainspotter (inside view)
```

- `tart exec` is the only path to the VM. No ssh, no network path needed.
- A stop is a leak unless it is the node, the VM's own bridge, or macOS's own Apple traffic (`verdict` in
  `server.js`).
- Restarting `server.js` restarts `guest.js`, which restarts the wallet in the VM (about a minute; run-local.sh
  reaches GitHub and npm when it starts: a known leak).
- `page.html` is read on every request: a page-only change needs no restart.
- The wallet in the VM is its own git clone (`~/instant-wallet`). `update` pulls and rebuilds (about 5 minutes).

## Working on it

- Check JS: `node --check server.js guest.js`. Check the script: `bash -n trapper`.
- Test a change on the running box: copy the files to the host, `./trapper up` (it re-ships and restarts).
- Drive the wallet with `POST <url>cmd` (README). `eval` and `sh` run anything in the page or the VM.
- A walk of one screen: `clear`, do the thing, read `state`: new leaks and new errors are what it caused.

## Related repos

| Repo | What |
|---|---|
| `clawdbotatg/instant-wallet` | the wallet. `run-local.sh`, `docs/LOCAL-FULL.md`, `docs/CROPS.md`, `web/lib/noext.ts` |
| `clawdbotatg/iw-indexer` | balances, prices, transfers from your node |
| `clawdbotatg/iw-sim` | the simulator (`PRICES_URL`, `NO_EXTERNAL_FILE`) |
| `clawdbotatg/instant-wallet-apps` | Earn, Borrow, Stake (hosted on Vercel; not local yet) |
| `austintgriffith/trainspotter` | the watcher inside the VM |
| `austintgriffith/crops-lab` | the batch lab with a decrypting proxy; it builds the VM image |

Instant Wallet's own rules apply when you change it: read its `EXPECTATIONS.md` first, and work in a git
worktree (other sessions share that checkout).
