// server.js — runs on the HOST. Holds the pipe to the VM (guest.js),
// records the VM's traffic from outside (tcpdump on the bridge), and serves one
// page: the wallet (live, clickable), every stop it reaches, and what broke.
//
//   VM=free-trapper GUEST_IP=… NODE_URL=http://<your node>:8545 node server.js   (./trapper up does this)
//
// Page: http://<this machine>:8899/<token>/   (token in out/token)
const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const readline = require("readline");
const { spawn } = require("child_process");

const VM = process.env.VM || "free-trapper";
const GUEST_IP = process.env.GUEST_IP || "";
const NODE_URL = process.env.NODE_URL || "";
const NODE_IP = (NODE_URL.match(/^https?:\/\/([^/:]+)/) || [])[1] || "";
const PORT = Number(process.env.PORT || 8899);
const OUT = path.join(__dirname, "out");
fs.mkdirSync(OUT, { recursive: true });
const tokenFile = path.join(OUT, "token");
if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(12).toString("hex"), { mode: 0o600 });
const TOKEN = fs.readFileSync(tokenFile, "utf8").trim();
const logf = fs.createWriteStream(path.join(OUT, "events.jsonl"), { flags: "a" });

// ── state ──────────────────────────────────────────────────────────────
const S = { status: "Starting", since: Date.now(), stops: {}, broke: [], reqs: {}, running: null, kit: null, frame: null, vm: VM, node: NODE_URL };
const subs = new Set();
const send = (o) => { const b = `data: ${JSON.stringify(o)}\n\n`; for (const r of subs) r.write(b); };

// Who a stop is: your node, this box's own network, or a leak.
function verdict(ip, host, proc) {
  if (NODE_IP && ip === NODE_IP) return "node";
  if (/^192\.168\.64\./.test(ip)) return "box";           // the VM's own bridge (its DNS and gateway)
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|f[cd])/i.test(ip)) return "home";
  if (/\.local$/.test(host || "")) return "home";
  // macOS's own chatter (Apple, certificate checks, iCloud Private Relay's apple-relay.* hosts): the Mac, not the wallet
  if (!proc && (/^17\./.test(ip) || /(^|\.)(apple\.com|icloud\.com|apple-cloudkit\.com|mzstatic\.com|aaplimg\.com|cdn-apple\.com|apple\.news)$/.test(host || "") || /^ocsp\d*\./.test(host || "") || /^apple-relay\./.test(host || ""))) return "os";
  return "leak";
}

function stop(ev, outsideOnly = false) {
  const key = `${ev.kind || "conn"}|${ev.host || ev.ip}|${ev.port || 0}|${ev.proc || ""}`;
  let s = S.stops[key];
  if (!s) s = S.stops[key] = { key, kind: ev.kind || "conn", host: ev.host || "", ip: ev.ip, port: ev.port, proto: ev.proto, proc: ev.proc || "",
    actor: ev.actor || "", cat: ev.cat || "", named_by: ev.named_by || "", n: 0, first: ev.t || Date.now(), inside: !outsideOnly, outside: outsideOnly,
    verdict: verdict(ev.ip || "", ev.host, ev.proc) };
  s.n++; s.last = ev.t || Date.now();
  if (!outsideOnly) s.inside = true;
  send({ type: "stop", s });
  return s;
}

// ── outside the VM: every new connection leaving it, straight off the bridge ──
const outsideSeen = new Map();   // "ip|port" -> last time
function outside() {
  if (!GUEST_IP) return;
  const p = spawn("sudo", ["-n", "/usr/sbin/tcpdump", "-Z", process.env.USER, "-i", "bridge100", "-l", "-n", "-q", "-t",
    `src host ${GUEST_IP} and ((tcp[tcpflags] & (tcp-syn|tcp-ack) = tcp-syn) or udp)`], { stdio: ["ignore", "pipe", "pipe"] });
  let ok = false;
  p.stderr.on("data", (d) => { if (/listening on/.test(d)) { ok = true; S.outside = true; send({ type: "outside", on: true }); } });
  p.on("exit", () => { S.outside = false; if (!ok) addBroke({ where: "lab", text: "no outside recording: tcpdump did not start on this host" }); });
  readline.createInterface({ input: p.stdout }).on("line", (l) => {
    const m = l.match(/^IP \S+ > (\d+\.\d+\.\d+\.\d+)\.(\d+): (tcp|UDP)/i);
    if (!m) return;
    const [, ip, port, proto] = m; const k = `${ip}|${port}`;
    if (/^(224\.|239\.|255\.)/.test(ip) || ip.endsWith(".255")) return;
    const first = !outsideSeen.has(k); outsideSeen.set(k, Date.now());
    if (!first) return;
    // give Trainspotter a few seconds to report the same connection
    setTimeout(() => {
      const hit = Object.values(S.stops).filter((s) => s.kind === "conn" && s.ip === ip && String(s.port) === port);
      if (hit.length) { for (const s of hit) { s.outside = true; send({ type: "stop", s }); } }
      else stop({ kind: "conn", ip, port: Number(port), proto: proto.toLowerCase(), t: Date.now() }, true);
    }, 5000);
  });
  process.on("exit", () => { try { p.kill("SIGINT"); } catch {} });
}

function addBroke(b) {
  const last = S.broke[S.broke.length - 1];
  if (last && last.where === b.where && last.text === b.text) { last.n = (last.n || 1) + 1; last.t = b.t || Date.now(); return send({ type: "broke", b: last, again: true }); }
  b.t = b.t || Date.now(); b.id = S.broke.length; S.broke.push(b);
  if (S.broke.length > 500) S.broke.shift();
  send({ type: "broke", b });
}

// ── the pipe to the VM ─────────────────────────────────────────────────
let guest = null, nextId = 1; const waiting = new Map();
function connect() {
  const env = `export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin; export IW_NODE_ENV='${NODE_URL}' IW_BEACON_ENV='${process.env.BEACON_URL || ""}' IW_UPDATE='${process.env.IW_UPDATE || ""}'; cd ~/lab && exec node live/guest.js`;
  guest = spawn("tart", ["exec", "-i", VM, "bash", "-c", env], { stdio: ["pipe", "pipe", "pipe"] });
  guest.stderr.on("data", (d) => addBroke({ where: "lab", text: `vm: ${d.toString().trim().slice(0, 300)}` }));
  guest.on("exit", (c) => { S.status = `Lost the box (exit ${c}). Retrying.`; send({ type: "status", text: S.status }); setTimeout(connect, 10000); });
  readline.createInterface({ input: guest.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.type === "frame") { S.frame = m; return send({ type: "frame", jpg: m.jpg, w: m.w, h: m.h, url: m.url }); }
    if (m.type === "kit") { S.kit = m.items; return send({ type: "kit", items: m.items }); }
    if (m.type !== "running") logf.write(line + "\n");
    if (m.type === "stop") return stop({ ...m.ev });
    if (m.type === "broke") return addBroke(m);
    if (m.type === "status") { S.status = m.text; return send({ type: "status", text: m.text }); }
    if (m.type === "running") { S.running = m; return send({ type: "running", r: m }); }
    if (m.type === "req" && !m.home) {            // page requests that left the box: keep what they carried
      const r = S.reqs[m.host] || (S.reqs[m.host] = { host: m.host, n: 0, samples: [] });
      r.n++; if (r.samples.length < 5) r.samples.push({ method: m.method, path: m.path, body: m.body });
      return send({ type: "req", r });
    }
    if (m.type === "reply") { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } }
  });
}
function cmd(c, wait = 120000) {
  return new Promise((res) => {
    if (!guest || guest.exitCode !== null) return res({ error: "the box is not connected" });
    const id = nextId++; waiting.set(id, res);
    guest.stdin.write(JSON.stringify({ ...c, id }) + "\n");
    setTimeout(() => { if (waiting.delete(id)) res({ error: "no answer from the box" }); }, wait);
  });
}

// ── the page ───────────────────────────────────────────────────────────
http.createServer(async (req, res) => {
  const [tok, ...rest] = req.url.split("?")[0].replace(/^\//, "").split("/");
  if (tok !== TOKEN) { res.writeHead(404); return res.end(); }
  const what = rest.join("/");
  if (what === "") { res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }); return res.end(fs.readFileSync(path.join(__dirname, "page.html"))); }
  if (what === "events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(`data: ${JSON.stringify({ type: "hello", S: { ...S, frame: undefined } })}\n\n`);
    if (S.frame) res.write(`data: ${JSON.stringify({ type: "frame", jpg: S.frame.jpg, w: S.frame.w, h: S.frame.h, url: S.frame.url })}\n\n`);
    subs.add(res); req.on("close", () => subs.delete(res)); return;
  }
  if (what === "state") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ...S, frame: undefined, stops: Object.values(S.stops), reqs: Object.values(S.reqs) })); }
  if (what === "frame.jpg") { if (!S.frame) { res.writeHead(404); return res.end(); } res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" }); return res.end(Buffer.from(S.frame.jpg, "base64")); }
  if (what === "cmd" && req.method === "POST") {
    let b = ""; for await (const c of req) b += c;
    let c; try { c = JSON.parse(b); } catch { res.writeHead(400); return res.end(); }
    let r;
    if (c.cmd === "clear") { S.stops = {}; S.reqs = {}; S.broke = []; S.since = Date.now(); outsideSeen.clear(); send({ type: "hello", S: { ...S, frame: undefined } }); r = { result: "cleared" }; }
    else r = await cmd(c, c.cmd === "update" || c.cmd === "restart" ? 1800000 : 120000);
    res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(r));
  }
  res.writeHead(404); res.end();
}).listen(PORT, "0.0.0.0", () => console.log(`page: http://${require("os").hostname()}:${PORT}/${TOKEN}/`));

setInterval(() => { for (const r of subs) r.write(": ping\n\n"); }, 20000);
outside();
connect();
