// guest.js — runs INSIDE the VM (started by server.js over `tart exec -i`).
// Keeps the local Instant Wallet, its browser and Trainspotter running, and talks
// to the host in JSON lines: events out on stdout, commands in on stdin.
//
// Out: {type:"stop"|"broke"|"req"|"frame"|"running"|"kit"|"status"|"reply", ...}
// In:  {cmd:"tap"|"type"|"key"|"scroll"|"goto"|"reload"|"back"|"eval"|"update"|"restart", ...}
//
// No proxy and no decryption here: Trainspotter reads packet headers inside, the
// host records the same traffic outside.
const fs = require("fs");
const path = require("path");
const http = require("http");
const readline = require("readline");
const { spawn, execSync, execFileSync } = require("child_process");
const { chromium } = require("playwright");

const HOME = process.env.HOME;
const LAB = path.join(HOME, "lab");
const IW = process.env.IW_DIR || path.join(HOME, "instant-wallet");
const DATA = path.join(HOME, ".instantwallet-local");
const PROFILE = path.join(LAB, "wallet-profile");
const CRED = path.join(PROFILE, "instant-passkey.json");
const SITE = "https://local.instantwallet.io";
const NODE_URL = process.env.IW_NODE_ENV || "";
const BEACON_URL = process.env.IW_BEACON_ENV || "";
const beacon = () => { try { return (fs.readFileSync(path.join(IW, "web/.env.local"), "utf8").match(/^BEACON_URL_1=(.+)$/m) || [])[1] || ""; } catch { return ""; } };

const out = (o) => process.stdout.write(JSON.stringify({ t: Date.now(), ...o }) + "\n");
const status = (text) => out({ type: "status", text });
const broke = (where, text, extra = {}) => out({ type: "broke", where, text: String(text).slice(0, 600), ...extra });
const sh = (c) => { try { return execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20000 }); } catch { return ""; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Trainspotter ───────────────────────────────────────────────────────
function trainspotter() {
  const bin = path.join(LAB, "live", "trainspotter");
  if (!fs.existsSync(bin)) return broke("lab", "no trainspotter binary in the VM");
  sh("echo admin | sudo -S pkill -x trainspotter");
  const p = spawn("sudo", ["-n", bin, "-no-open"], { stdio: ["ignore", "pipe", "pipe"] });
  p.stderr.on("data", (d) => broke("trainspotter", d.toString().trim()));
  p.on("exit", (c) => broke("trainspotter", `stopped (exit ${c})`));
  readline.createInterface({ input: p.stdout }).on("line", (l) => {
    const m = l.match(/^Map:\s+(\S+)/);
    if (!m) return;
    status("Trainspotter is watching");
    const follow = () => http.get(m[1] + "events", (res) => {
      readline.createInterface({ input: res }).on("line", (line) => {
        if (!line.startsWith("data: ")) return;
        try { out({ type: "stop", ev: JSON.parse(line.slice(6)) }); } catch {}
      });
      res.on("end", () => setTimeout(follow, 2000));
    }).on("error", () => setTimeout(follow, 2000));
    follow();
  });
}

// ── the wallet's own servers (run-local.sh) ────────────────────────────
let server = null;
const up = (url) => { try { execFileSync("curl", ["-sf", "-m", "4", "--noproxy", "*", url], { stdio: "ignore" }); return true; } catch { return false; } };

function stopWallet() {
  if (server) { try { process.kill(-server.pid); } catch {} server = null; }
  sh("pkill -f run-local.sh; pkill -f 'next-server'; pkill -f 'next start'; pkill -f iw-indexer; pkill -f iw-sim; pkill -f tools/serve.mjs; pkill -f local-ssl-proxy");
}

async function startWallet({ update = false } = {}) {
  stopWallet();
  if (update) {
    status("Updating the wallet's code (reaches GitHub)");
    const r = sh(`cd ${IW} && git pull --ff-only 2>&1 | tail -2`);
    status(`Wallet code: ${sh(`cd ${IW} && git log --oneline -1`).trim()} ${r.includes("Already") ? "(no change)" : ""}`);
  }
  const envFile = path.join(IW, "web/.env.local");
  let env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8").split("\n").filter((l) => l && !l.startsWith("RPC_URL_") && !l.startsWith("BEACON_URL_")).join("\n") + "\n" : "";
  if (NODE_URL) env += `RPC_URL_1=${NODE_URL}\n`;
  // the node's consensus side (its beacon API): with it the wallet's light client builds its own proofs from the
  // node and asks no prover. Not set: run-local.sh looks for it beside the node at each start.
  if (BEACON_URL) env += `BEACON_URL_1=${BEACON_URL}\n`;
  fs.writeFileSync(envFile, env, { mode: 0o600 });
  const log = fs.openSync(path.join(LAB, "out", "run-local.log"), "a");
  server = spawn("./run-local.sh", [], { cwd: IW, env: { ...process.env, NO_OPEN: "1" }, stdio: ["ignore", log, log], detached: true });
  const t0 = Date.now();
  for (;;) {
    if (up("http://127.0.0.1:3000/api/version")) break;
    const s = Math.round((Date.now() - t0) / 1000);
    if (s > 1500) { broke("wallet", "the local wallet did not start in 25 minutes; see run-local.log"); return false; }
    if (s % 20 < 3) status(`Starting the wallet (${s}s; a new version builds first)`);
    await sleep(3000);
  }
  status(`Wallet up: ${sh(`cd ${IW} && git log --oneline -1`).trim().slice(0, 70)}`);
  // proofs must come from the node, never from Colibri's prover
  if (!beacon()) broke("wallet", "no beacon API found beside the node (Lighthouse: --light-client-server, port 5052; or BEACON_URL in .env): the light client would ask Colibri's prover");
  return true;
}

// lines that look like trouble in the wallet's own logs
const files = { "run-local": path.join(LAB, "out", "run-local.log"), next: path.join(DATA, "next.log"), run: path.join(DATA, "run.log"),
  indexer: path.join(DATA, "indexer.log"), sim: path.join(DATA, "sim.log"), apps: path.join(DATA, "apps.log"), proxy: path.join(DATA, "proxy.log") };
function tailLogs() {
  const at = {};
  const bad = /error|No external traffic|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|unhandled|refused|timed? ?out|\b5\d\d\b/i;
  setInterval(() => {
    for (const [name, f] of Object.entries(files)) {
      let size; try { size = fs.statSync(f).size; } catch { continue; }
      if (at[name] === undefined) { at[name] = size; continue; }
      if (size < at[name]) at[name] = 0;
      if (size === at[name]) continue;
      const fd = fs.openSync(f, "r"); const buf = Buffer.alloc(Math.min(size - at[name], 64 << 10));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length); fs.closeSync(fd); at[name] = size;
      for (const line of buf.toString("utf8").split("\n")) if (bad.test(line)) broke(`server:${name}`, line.trim());
    }
  }, 2000);
}

// what is running in the box: listening ports and their programs
let rows = [];
function running() {
  rows = [];
  for (const l of sh("lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null").split("\n").slice(1)) {
    const f = l.trim().split(/\s+/); if (f.length < 9) continue;
    const port = (f[8] || "").split(":").pop();
    const cmd = sh(`ps -o command= -p ${f[1]}`).trim().replace(HOME, "~").slice(0, 110);
    if (!rows.some((r) => r.pid === f[1] && r.port === port)) rows.push({ name: f[0], pid: f[1], port, cmd });
  }
  out({ type: "running", rows, wallet: sh(`cd ${IW} && git log --oneline -1`).trim().slice(0, 80), node: NODE_URL, beacon: beacon(),
    noext: fs.existsSync(path.join(DATA, "no-external.json")) });
}


// ── the kit: each tool the wallet stands on, whether it is up, and how it is set ──
// Read only (Austin 11-23): the kit shows; the wallet is where a thing gets made or changed.
// a key in an address or a log line is never shown
const mask = (s) => String(s).replace(/\/v2\/[^\s/?#"']+/g, "/v2/…").replace(/((?:api[_-]?key|token|secret)=)[^\s&"']+/gi, "$1…");
const ask = (url, o = {}) => fetch(url, { ...o, signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
const rpc = (method, params = []) => !NODE_URL ? Promise.resolve(undefined) :
  ask(NODE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
    .then((j) => (j && "result" in j ? j.result : undefined));
const listens = (port) => rows.some((r) => r.port === String(port));
const commit = (dir) => sh(`git -C ${dir} log -1 --format='%h %cs' 2>/dev/null`).trim();
const size = (f) => { try { const b = fs.statSync(f).size; return b > 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`; } catch { return ""; } };
// the settings a running program was started with (its environment), by a word in its command line
function settings(pattern, keys) {
  const pid = sh(`pgrep -f '${pattern}' | head -1`).trim(); if (!pid) return {};
  const o = {}; for (const m of sh(`ps eww -o command= -p ${pid}`).matchAll(/(?:^|\s)([A-Z][A-Z0-9_]*)=(\S*)/g)) if (keys.test(m[1])) o[m[1]] = mask(m[2]);
  return o;
}
const hex = (h) => (typeof h === "string" ? parseInt(h, 16) : NaN);
const NETS = { 1: "Ethereum", 10: "Optimism", 100: "Gnosis", 8453: "Base", 42161: "Arbitrum" };

let slow = { at: 0 };   // what a node is doesn't change by the minute: asked every 5
async function nodeItem() {
  if (!NODE_URL) return { id: "node", name: "Node", what: "your own Ethereum node", state: "none", facts: [["Set", "no NODE_URL"]] };
  const [head, syncing, peers] = await Promise.all([rpc("eth_getBlockByNumber", ["latest", false]), rpc("eth_syncing"), rpc("net_peerCount")]);
  if (!head) return { id: "node", name: "Node", what: "your own Ethereum node, outside the box", state: "down", facts: [["Address", NODE_URL], ["Answer", "none from inside the box"]] };
  if (Date.now() - slow.at > 300000) {
    const [client, chain, trace, old] = await Promise.all([rpc("web3_clientVersion"), rpc("eth_chainId"),
      rpc("debug_traceCall", [{ to: "0x0000000000000000000000000000000000000000" }, "latest", { tracer: "callTracer" }]),
      rpc("eth_getBalance", ["0x0000000000000000000000000000000000000000", "0x1"])]);
    // a light client proves at a block a few behind the newest: the node must give proofs (eth_getProof) there too
    const proof = await rpc("eth_getProof", ["0x0000000000000000000000000000000000000000", [], "0x" + (hex(head.number) - 8).toString(16)]);
    slow = { at: Date.now(), client, chain: hex(chain), trace: trace !== undefined, old: old !== undefined, proof: proof !== undefined };
  }
  const age = Math.round(Date.now() / 1000 - hex(head.timestamp));
  const light = /helios|colibri|light/i.test(slow.client || "");
  return { id: "node", name: "Node", what: "your own Ethereum node, outside the box", state: age > 300 || syncing ? "behind" : "up", facts: [
    ["Address", NODE_URL], ["Program", slow.client || "won't say"], ["Kind", light ? "light client" : "full node"],
    ["Network", `${NETS[slow.chain] || "network"} (${slow.chain})`], ["Block", `${hex(head.number).toLocaleString("en-US")}, ${age}s old`],
    ["In step", syncing ? "no, still catching up" : "yes"], peers !== undefined && ["Peers", String(hex(peers))],
    ["Tracing (debug_traceCall)", slow.trace ? "on: the simulator can use it" : "OFF: the simulator can't use this node"],
    ["Old history", slow.old ? "kept (archive)" : "not kept: ETH moves in Activity need an archive node"],
    ["Proofs (eth_getProof)", slow.proof ? "on, 8 blocks back: the light client can use it" : `OFF past the newest block: the light client can't prove a balance${/reth/i.test(slow.client || "") ? " (reth: --rpc.eth-proof-window)" : ""}`]].filter(Boolean) };
}
// The relay pays the gas for a send. Its key is in the wallet's web/.env.local and stays there: a child process reads
// it and prints only the address. Its balance is read from your node, so looking at it reaches nobody else.
let relayAddr = "";
async function relayItem() {
  const base = { id: "relay", name: "Relay", what: "pays the gas for a send; each send's fee pays it back" };
  if (!relayAddr) relayAddr = sh(`cd ${path.join(IW, "web")} && node -e 'const k=(require("fs").readFileSync(".env.local","utf8").match(/^RELAYER_PRIVATE_KEY=[\\x22\\x27]?(0x[0-9a-fA-F]{64})/m)||[])[1]; if(k) console.log(require("viem/accounts").privateKeyToAccount(k).address)' 2>/dev/null`).trim();
  if (!relayAddr) return { ...base, state: "none", facts: [["Here", "not made yet. The wallet makes it: Settings → Your relay, or the first send asks."]] };
  const wei = await rpc("eth_getBalance", [relayAddr, "latest"]);
  const eth = wei === undefined ? null : Number(BigInt(wei)) / 1e18;
  return { ...base, state: eth === null ? "down" : eth > 0 ? "up" : "empty", log: "next", facts: [["Address", relayAddr],
    ["Ethereum", eth === null ? "your node didn't answer" : eth > 0 ? `${eth.toFixed(5)} ETH` : "0 ETH: send it about $5 of ETH and it can pay for sends"],
    ["Other networks", "not read: no node of yours there"], ["Key", "in the wallet's web/.env.local, in the box only"]] };
}
async function kit() {
  const [node, ixNode, ixStatus] = await Promise.all([nodeItem().catch(() => null), ask("http://127.0.0.1:4100/node"), ask("http://127.0.0.1:4100/status")]);
  const items = []; if (node) items.push(node);
  const noext = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA, "no-external.json"), "utf8")); } catch { return null; } })();
  const fact = (o) => Object.entries(o).map(([k, v]) => [k, v]);

  const w = settings("next-server|next start", /^(INDEXER_URL|SIM_URL|KV_FILE|CLEAR_\w+|WEDGIE_CLEAR_DIR)$/);
  items.push({ id: "wallet", name: "Wallet", what: "Instant Wallet, built and served in the box", state: listens(3000) ? "up" : "down", log: "next", facts: [
    ["Address", `${SITE} (:443 → :3000)`], ["Code", commit(IW)],
    ["No external traffic", noext ? `on; your nodes: ${Object.entries(noext.nodes || {}).map(([c, u]) => `${NETS[c] || c} ${mask(u)}`).join(", ") || "none"}` : "OFF: networks without a node go to Alchemy"],
    ...fact(w)] });

  const ix = settings("src/main.ts", /^(RPC_URL_\d+|LOGS_URL_\d+|MAX_WALLETS)$/);
  const wallets = (ixStatus?.chains || []).flatMap((c) => c.wallets.map((x) => ({ ...x, chain: c.name })));
  items.push({ id: "indexer", name: "Indexer", what: "balances, coins, prices and transfers, read from your node", state: ixStatus ? "up" : "down", log: "indexer", facts: [
    ["Address", "http://127.0.0.1:4100"], ["Code", commit(path.join(DATA, "iw-indexer"))],
    ixNode && ["Reads", Object.entries(ixNode.nodes || {}).map(([c, u]) => `${NETS[c] || c}: ${u}`).join(", ") || "no node"],
    ixStatus && ["Wallets watched", wallets.length ? wallets.map((x) => `${x.wallet.slice(0, 8)}… on ${x.chain}: ${x.done ? "history done" : `back to block ${x.backTo}`}`).join("; ") : "none yet"],
    ["Database", size(path.join(DATA, "indexer.db"))], ...fact(ix)].filter((f) => f && f[1]) });

  const sm = settings("node server.ts", /^(RPC_\d+|PRICES_URL|NO_EXTERNAL_FILE)$/);
  const simKey = sh("pgrep -f 'node server.ts' | head -1 | xargs -I{} ps eww -o command= -p {} | grep -c ALCHEMY_API_KEY=").trim() === "1";
  items.push({ id: "sim", name: "Simulator", what: "what a transaction moves, before you sign it", state: listens(8645) ? "up" : "down", log: "sim", facts: [
    ["Address", "http://127.0.0.1:8645"], ["Code", commit(path.join(DATA, "iw-sim"))], ...fact(sm),
    ["Alchemy key", !simKey ? "none" : sm.NO_EXTERNAL_FILE ? "has one; not used while No external traffic is on" : "has one, and nothing here stops it being used"]].filter((f) => f[1]) });

  items.push(await relayItem());
  const words = ["clear-signing-erc7730-registry", "clear-descriptors", "wedgie-clear"].map((d) => [d, sh(`git -C ${path.join(DATA, d)} log -1 --format=%cs 2>/dev/null`).trim()]);
  items.push({ id: "words", name: "Clear Signing", what: "what a transaction says in plain words, from your own copies", state: words.every((x) => x[1]) ? "up" : words.some((x) => x[1]) ? "behind" : "none",
    log: "run-local", facts: words.map(([d, when]) => [d, when ? `copy from ${when}` : "missing: read from GitHub instead"]) });

  const ts = sh("pgrep -x trainspotter | head -1").trim();
  items.push({ id: "trainspotter", name: "Trainspotter", what: "the watcher inside the box: every connection and the program that made it", state: ts ? "up" : "down", facts: [["Process", ts ? `pid ${ts}` : "not running"]] });

  // the wallet's light client (Colibri, in the browser). With the node's beacon API it builds its proofs from the node alone.
  const bc = beacon();
  items.push({ id: "light", name: "Light client", what: "checks the node's answers against proofs, in the wallet's browser", state: !bc ? "none" : slow.proof ? "up" : "behind", facts: [
    ["Starts from", bc ? `your node's beacon API: ${mask(bc)}` : "NOT your node: no beacon API found beside it, so Colibri's prover (colibri-proof.tech) would be asked"],
    bc && ["Proofs", slow.proof ? "built from your node" : "none yet: your node gives no proof past its newest block (see Node)"]].filter(Boolean) });
  // the wallet's own copy of the apps (run-local.sh builds instant-wallet-apps and serves it beside the wallet)
  const ap = settings("tools/serve.mjs", /^(PORT|FRAMED_BY|NO_EXTERNAL_FILE)$/);
  if (ap.PORT) items.push({ id: "apps", name: "Apps", what: "Earn, Borrow, Stake ETH, ENS, Morpho: your own copy", state: listens(ap.PORT) ? "up" : "down", log: "apps", facts: [
    ["Address", `${SITE}:${Number(ap.PORT) - 1} (→ :${ap.PORT})`], ["Code", commit(path.join(DATA, "instant-wallet-apps"))],
    ["Framed by", ap.FRAMED_BY || "anyone"], ["NO_EXTERNAL_FILE", ap.NO_EXTERNAL_FILE || ""],
    ["Still outside", `Morpho's API, LI.FI (cbETH, rETH), ENS's index${noext ? ": blocked now, No external traffic is on" : ""}`]].filter((f) => f[1]) });
  else items.push({ id: "apps", name: "Apps", what: "Earn, Borrow, Stake ETH, ENS, Morpho", state: "none", facts: [
    ["Here", "not local. They load from instant-wallet-apps.vercel.app. A newer wallet builds its own copy: Update wallet."]] });
  out({ type: "kit", items });
}

// ── the browser ────────────────────────────────────────────────────────
let ctx = null, page = null, cast = null, touchCdp = null, touchPage = null;
const isHome = (h) => /^(localhost|127\.|local\.instantwallet\.io$)/.test(h);

async function passkey(p) {
  const cdp = await ctx.newCDPSession(p);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });
  if (fs.existsSync(CRED)) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: JSON.parse(fs.readFileSync(CRED, "utf8")) });
  return { cdp, authenticatorId };
}

async function watch(p) {
  page = p;
  p.on("console", (m) => { if (m.type() === "error") broke("page", m.text(), { url: p.url() }); });
  p.on("pageerror", (e) => broke("page", e.message || String(e), { url: p.url() }));
  p.on("crash", () => broke("page", "the page crashed"));
  p.on("close", () => { const left = ctx.pages(); if (left.length) show(left[left.length - 1]); });
  await passkey(p).catch((e) => broke("lab", `passkey: ${e.message}`));
  await show(p);
}

// stream what the page looks like. Chromium gives a frame per change; at most 12 a second go to the host, and the
// newest one always goes. (It was every 2nd frame: when the page went still on an odd one, the picture stayed a
// frame behind, e.g. the balance grey and loading for good.)
let held = null, heldTimer = null, lastSent = 0;
const sendFrame = () => { heldTimer = null; if (!held) return; lastSent = Date.now(); out(held); held = null; };
async function show(p) {
  page = p;
  try { if (cast) await cast.send("Page.stopScreencast").catch(() => {}); } catch {}
  cast = await ctx.newCDPSession(p);
  cast.on("Page.screencastFrame", (f) => {
    cast.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
    held = { type: "frame", jpg: f.data, w: f.metadata.deviceWidth, h: f.metadata.deviceHeight, url: p.url() };
    if (!heldTimer) heldTimer = setTimeout(sendFrame, Math.max(0, 80 - (Date.now() - lastSent)));
  });
  await cast.send("Page.startScreencast", { format: "jpeg", quality: 55, everyNthFrame: 1 }).catch(() => {});
}

async function startBrowser() {
  if (ctx) await ctx.close().catch(() => {});
  fs.mkdirSync(PROFILE, { recursive: true });
  ctx = await chromium.launchPersistentContext(PROFILE, { headless: false,
    args: ["--no-first-run", "--no-default-browser-check"], viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  // every request the page makes: where to, and what it carried
  ctx.on("request", (r) => { try {
    const u = new URL(r.url()); if (!u.protocol.startsWith("http")) return;
    out({ type: "req", host: u.host, path: u.pathname + u.search.slice(0, 200), method: r.method(), kind: r.resourceType(),
      body: (r.postData() || "").slice(0, 400), home: isHome(u.hostname) });
  } catch {} });
  ctx.on("requestfailed", (r) => { try {
    const u = new URL(r.url()); const why = r.failure()?.errorText || "failed";
    if (why.includes("ERR_ABORTED")) return;
    broke(isHome(u.hostname) ? "request" : "blocked", `${r.method()} ${u.host}${u.pathname} ${why}`);
  } catch {} });
  ctx.on("response", (r) => { try {
    if (r.status() < 400) return; const u = new URL(r.url());
    broke("request", `${r.status()} ${r.request().method()} ${u.host}${u.pathname}`);
  } catch {} });
  ctx.on("page", (p) => watch(p).catch(() => {}));
  // one tab: a tab the browser brought back from last time (an old Trainspotter map) fills What broke with its own errors
  for (const old of ctx.pages().slice(1)) await old.close().catch(() => {});
  const p = ctx.pages()[0] || (await ctx.newPage());
  await watch(p);
  status("Opening the wallet");
  await p.goto(SITE, { waitUntil: "load", timeout: 90000 }).catch((e) => broke("page", `could not open ${SITE}: ${e.message.split("\n")[0]}`));
  const pick = p.getByRole("button", { name: "Select existing passkey" });
  const home = p.getByText("Deposit", { exact: true });
  await Promise.race([home.waitFor({ timeout: 60000 }), pick.waitFor({ timeout: 60000 })]).catch(() => {});
  if (await pick.isVisible().catch(() => false)) { status("Signing in with the saved passkey"); await pick.click().catch(() => {}); }
  await home.waitFor({ timeout: 60000 }).then(() => status("Wallet open")).catch(() => status("Wallet page is open, not signed in"));
}

// ── commands from the host ─────────────────────────────────────────────
// One kept session for touches and scrolls. Never detach a session from the wallet's page: Chromium then drops the
// page's virtual passkey, the next sign opens Chromium's own passkey box, which the picture doesn't show, and the send
// hangs (seen 12-01: one scroll, then every sign).
async function input() {
  if (!touchCdp || touchPage !== page) { touchCdp = await ctx.newCDPSession(page); touchPage = page; }
  return touchCdp;
}
const cmds = {
  async tap({ x, y }) { await page.touchscreen.tap(x, y); },
  // a real finger: start, move, end. So a drag in the lab page is a drag in the wallet (pull a sheet down, scroll a list)
  async touch({ phase, x, y }) {
    await (await input()).send("Input.dispatchTouchEvent", { type: phase === "start" ? "touchStart" : phase === "move" ? "touchMove" : "touchEnd",
      touchPoints: phase === "end" ? [] : [{ x, y }] });
  },
  async type({ text }) { await page.keyboard.insertText(text); },
  async key({ key }) { await page.keyboard.press(key); },
  async scroll({ x = 195, y = 420, dy = 300 }) {
    await (await input()).send("Input.synthesizeScrollGesture", { x, y, yDistance: -dy, speed: 1800 });
  },
  async goto({ url }) { await page.goto(url.startsWith("http") ? url : SITE + url, { waitUntil: "load", timeout: 60000 }); },
  async reload() { await page.reload({ waitUntil: "load", timeout: 60000 }); },
  async back() { await page.goBack({ timeout: 30000 }); },
  async eval({ js }) { return await page.evaluate(js); },
  async text() { return await page.evaluate(() => document.body.innerText.slice(0, 6000)); },
  async click({ name }) { await page.getByText(name, { exact: false }).first().click({ timeout: 10000 }); },
  async fill({ placeholder, text }) { await page.getByPlaceholder(placeholder).first().fill(text, { timeout: 10000 }); },
  async tabs() { return ctx.pages().map((p, i) => ({ i, url: p.url(), shown: p === page })); },
  async tab({ i }) { await show(ctx.pages()[i]); },
  async update() { if (await startWallet({ update: true })) await startBrowser(); },
  async restart() { if (await startWallet()) await startBrowser(); },
  async sh({ c }) { return sh(c).slice(0, 8000); },
  // the end of one of the kit's logs (names: the keys of `files`)
  async log({ name, lines = 200 }) {
    const f = files[name]; if (!f) throw new Error(`no log ${name}`);
    let size; try { size = fs.statSync(f).size; } catch { return ""; }
    const fd = fs.openSync(f, "r"); const buf = Buffer.alloc(Math.min(size, 128 << 10));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length); fs.closeSync(fd);
    return mask(buf.toString("utf8").split("\n").slice(-lines - 1).join("\n").replace(/\x1b\[[0-9;]*m/g, ""));
  },
};

// touches run one after another, in the order they came; the rest may overlap
let touches = Promise.resolve();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  const f = cmds[m.cmd];
  if (!f) return out({ type: "reply", id: m.id, error: `no command ${m.cmd}` });
  const run = async () => {
    try { out({ type: "reply", id: m.id, result: (await f(m)) ?? null }); }
    catch (e) { out({ type: "reply", id: m.id, error: String(e.message || e).split("\n")[0] }); }
  };
  if (m.cmd === "touch") touches = touches.then(run); else run();
});
process.stdin.on("end", () => { stopWallet(); process.exit(0); });
process.on("uncaughtException", (e) => broke("lab", `guest.js: ${e.message}`));
process.on("unhandledRejection", (e) => broke("lab", `guest.js: ${e && e.message || e}`));

(async () => {
  fs.mkdirSync(path.join(LAB, "out"), { recursive: true });
  status("Box is up");
  trainspotter();
  tailLogs();
  setInterval(running, 5000);
  const kitSafe = () => kit().catch((e) => broke("lab", `kit: ${e.message}`));
  setInterval(kitSafe, 15000); setTimeout(kitSafe, 3000);
  if (await startWallet({ update: process.env.IW_UPDATE === "1" })) await startBrowser();
  running();
})();
