# 🦫 Free Trapper

🧔 Named for the free trappers: mountain men who worked for no company and carried everything they needed. 🏔️

The local [Instant Wallet](https://github.com/clawdbotatg/instant-wallet) in a macOS VM that stays up. One page
shows the wallet (you can tap it), every host it reaches, and what broke. It's how we find what the wallet leaks
and fix it in the wallet.

CROPS: Censorship resistance, Open source, Privacy, Security.

```
./trapper up        start the box and the page (IW_UPDATE=1 pulls the wallet's newest code first)
./trapper url       the page's address
./trapper down      stop it (the box's disk is kept)
./trapper reset     delete the box; the next up starts clean
./trapper log       follow the server's log
```

The page is on port 8899, home network only, with a token in the address.

## 🪤 What watches

- 🛖 **Inside:** [Trainspotter](https://github.com/austintgriffith/trainspotter). The host name and the program that
  made each connection.
- 🏔️ **Outside:** tcpdump on the VM's bridge. A connection Trainspotter missed shows as "seen outside only".
- 🦫 **The page's requests:** the browser reports each one with its path and body, so a leak shows what it carried.
- 🪓 **What broke:** page errors, failed and blocked requests, and error lines from the wallet's own logs.

No proxy and no decryption. For the full body of every request, use
[crops-lab](https://github.com/austintgriffith/crops-lab).

## 🧔 Your kit

The top of the page lists each tool the wallet stands on, whether it is up, and how it is set:

- **Node:** its program, network, newest block, peers, and whether it traces, keeps old history and gives proofs.
- **Wallet, Indexer, Simulator:** address, code version, settings, and a Log button.
- **Relay:** its address and its ETH, read from your node.
- **Clear Signing, Trainspotter, the outside watcher.**
- **Apps:** the wallet's own copy of Earn, Borrow, Stake ETH, ENS and Morpho, when the wallet built one.
- **Light client:** the wallet's own, in its browser. Whether it starts from your node, and whether your node gives it proofs.

Keys in addresses and log lines are hidden. The kit is read only: it shows, and the wallet is where a thing gets made or changed.
Looking at the kit asks only your node and the box itself.

## 🦫 The lists

- 🪤 **Leaks:** anything that is not your node, the box, or macOS's own Apple traffic.
- 🛖 **Allowed:** your node (`NODE_URL`) and the box's own network.
- 🧔 **The Mac itself:** macOS calling Apple. Not the wallet.

Clear empties the lists, so you can do one thing and see only what it caused.

## 🪓 Driving it without the page

```
URL=$(./trapper url)
curl -s ${URL}state                                   # everything as JSON
curl -s ${URL}frame.jpg > shot.jpg                    # what the wallet shows
curl -s -X POST ${URL}cmd -d '{"cmd":"click","name":"Apps"}'
```

Commands: `tap {x,y}`, `touch {phase,x,y}`, `click {name}`, `fill {placeholder,text}`, `type {text}`, `key {key}`,
`scroll {dy}`, `goto {url}`, `back`, `reload`, `text`, `eval {js}`, `tabs`, `tab {i}`, `sh {c}`, `log {name}`,
`restart`, `update`, `clear`.

## 🛖 What it needs

- A Mac with [tart](https://tart.run) and passwordless tcpdump:
  `echo "$USER ALL=(root) NOPASSWD: /usr/sbin/tcpdump" | sudo tee /etc/sudoers.d/crops-tcpdump`
- The VM image `crops-warm-instant-local`: a macOS VM with the wallet built in it and a test passkey. crops-lab
  makes it (`WALLET=instant ./lab warm`, then the local copy built inside).
- A Trainspotter binary beside `trapper`:
  `GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -o trainspotter ./cmd/trainspotter` in its repo.
- Your own Ethereum node, with `debug_traceCall` on for the simulator. Put it in `.env` beside the script:
  `NODE_URL=http://<your node>:8545`
- Its beacon API with light client data on (Lighthouse: `--light-client-server`), so the wallet proves balances and
  the signing preview from your node, with no prover. Found by itself on the usual ports; elsewhere, add
  `BEACON_URL=http://<your node>:5052`. Not found: an error line on the page, and the top line says "NOT your node".
- Proofs for blocks a few behind the newest (`eth_getProof`), or no balance is ever proven. reth gives none by
  default: start it with `--rpc.eth-proof-window 128` (buidlguidl-client: `--proofs`).

## 🧔 Files

| File | Runs | Does |
|---|---|---|
| `trapper` | host | starts the VM, ships the files, starts the server |
| `server.js` | host | the pipe to the VM, the outside recording, the page |
| `guest.js` | VM | the wallet's servers, the browser, Trainspotter |
| `page.html` | your browser | the wallet, the lists |

## 🏔️ Not built yet

- Sealed mode: the box can reach only your node, and any other attempt fails.

The wallet in the box is a test wallet with a virtual passkey. Never a real one.
