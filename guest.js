// guest.js — runs INSIDE the VM (started by server.js over `tart exec -i`).
// Keeps the local Instant Wallet, its browser and Trainspotter running, and talks
// to the host in JSON lines: events out on stdout, commands in on stdin.
//
// Out: {type:"stop"|"broke"|"req"|"frame"|"running"|"status"|"reply", ...}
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
const IW = path.join(HOME, "instant-wallet");
const DATA = path.join(HOME, ".instantwallet-local");
const PROFILE = path.join(LAB, "wallet-profile");
const CRED = path.join(PROFILE, "instant-passkey.json");
const SITE = "https://local.instantwallet.io";
const NODE_URL = process.env.IW_NODE_ENV || "";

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
  sh("pkill -f run-local.sh; pkill -f 'next-server'; pkill -f 'next start'; pkill -f iw-indexer; pkill -f iw-sim; pkill -f local-ssl-proxy");
}

async function startWallet({ update = false } = {}) {
  stopWallet();
  if (update) {
    status("Updating the wallet's code (reaches GitHub)");
    const r = sh(`cd ${IW} && git pull --ff-only 2>&1 | tail -2`);
    status(`Wallet code: ${sh(`cd ${IW} && git log --oneline -1`).trim()} ${r.includes("Already") ? "(no change)" : ""}`);
  }
  const envFile = path.join(IW, "web/.env.local");
  let env = fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8").split("\n").filter((l) => l && !l.startsWith("RPC_URL_")).join("\n") + "\n" : "";
  if (NODE_URL) env += `RPC_URL_1=${NODE_URL}\n`;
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
  return true;
}

// lines that look like trouble in the wallet's own logs
function tailLogs() {
  const files = { "run-local": path.join(LAB, "out", "run-local.log"), next: path.join(DATA, "next.log"), run: path.join(DATA, "run.log"),
    indexer: path.join(DATA, "indexer.log"), sim: path.join(DATA, "sim.log"), proxy: path.join(DATA, "proxy.log") };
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
function running() {
  const rows = [];
  for (const l of sh("lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null").split("\n").slice(1)) {
    const f = l.trim().split(/\s+/); if (f.length < 9) continue;
    const port = (f[8] || "").split(":").pop();
    const cmd = sh(`ps -o command= -p ${f[1]}`).trim().replace(HOME, "~").slice(0, 110);
    if (!rows.some((r) => r.pid === f[1] && r.port === port)) rows.push({ name: f[0], pid: f[1], port, cmd });
  }
  out({ type: "running", rows, wallet: sh(`cd ${IW} && git log --oneline -1`).trim().slice(0, 80), node: NODE_URL,
    noext: fs.existsSync(path.join(DATA, "no-external.json")) });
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

// stream what the page looks like; only changed frames are sent
async function show(p) {
  page = p;
  try { if (cast) await cast.send("Page.stopScreencast").catch(() => {}); } catch {}
  cast = await ctx.newCDPSession(p);
  cast.on("Page.screencastFrame", (f) => {
    out({ type: "frame", jpg: f.data, w: f.metadata.deviceWidth, h: f.metadata.deviceHeight, url: p.url() });
    cast.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
  });
  await cast.send("Page.startScreencast", { format: "jpeg", quality: 55, everyNthFrame: 2 }).catch(() => {});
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
const cmds = {
  async tap({ x, y }) { await page.touchscreen.tap(x, y); },
  // a real finger: start, move, end. So a drag in the lab page is a drag in the wallet (pull a sheet down, scroll a list)
  async touch({ phase, x, y }) {
    if (!touchCdp || touchPage !== page) { touchCdp = await ctx.newCDPSession(page); touchPage = page; }
    await touchCdp.send("Input.dispatchTouchEvent", { type: phase === "start" ? "touchStart" : phase === "move" ? "touchMove" : "touchEnd",
      touchPoints: phase === "end" ? [] : [{ x, y }] });
  },
  async type({ text }) { await page.keyboard.insertText(text); },
  async key({ key }) { await page.keyboard.press(key); },
  async scroll({ x = 195, y = 420, dy = 300 }) {
    const c = await ctx.newCDPSession(page);
    await c.send("Input.synthesizeScrollGesture", { x, y, yDistance: -dy, speed: 1800 }); await c.detach().catch(() => {});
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
  if (await startWallet({ update: process.env.IW_UPDATE === "1" })) await startBrowser();
  running();
})();
