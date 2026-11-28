'use strict';
// LED controller server for Magic Home / Flux-LED WiFi controllers.
// Uses only built-in Node modules (Node 18+). Devices are keyed by MAC address
// because their IPs come from a DHCP server we don't control.

const http = require('http');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const TOKEN = process.env.LED_TOKEN || ''; // set this; without it anyone on the LAN can control the lights
const REGISTRY_FILE = path.join(__dirname, 'devices.json');
const PAGE_FILE = path.join(__dirname, 'public', 'index.html');

const DISCOVERY_PORT = 48899;
const DISCOVERY_MESSAGE = Buffer.from('HF-A11ASSISTHREAD');
const CONTROL_PORT = 5577;
const DISCOVERY_EVERY_MS = 5 * 60 * 1000;
const GAP_BETWEEN_COMMANDS_MS = 150;

const ALL_GROUP = 'all'; // virtual group matching every registered device; not stored, can't be edited
const DEFAULT_TITLE = 'LED controllers';

// Registry (saved to devices.json): { "<MAC>": { name, groups, ip }, "__groups__": [...], "__title__": "..." }
let registry = {};
// Defined group names (devices can belong to any number of these).
let groupsList = [];
// Page title, shared across everyone viewing the page.
let pageTitle = DEFAULT_TITLE;
// Devices that answered the most recent discovery: MAC -> { ip, model, lastSeen }
const live = new Map();

function normalizeMac(s) {
  const hex = String(s || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.length === 12 ? hex : null;
}

function validGroupName(name) {
  const trimmed = typeof name === 'string' ? name.trim().slice(0, 40) : '';
  if (!trimmed || trimmed.toLowerCase() === ALL_GROUP) return null;
  return trimmed;
}

function loadRegistry() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
  } catch {
    raw = {};
  }
  const groups = Array.isArray(raw.__groups__) ? raw.__groups__.slice() : [];
  const title = typeof raw.__title__ === 'string' && raw.__title__.trim() ? raw.__title__.trim() : DEFAULT_TITLE;
  const devices = {};
  for (const [mac, rec] of Object.entries(raw)) {
    if (mac === '__groups__' || mac === '__title__') continue;
    // Older files stored a single `group` string; fold it into `groups` on load.
    const deviceGroups = Array.isArray(rec.groups) ? rec.groups.slice() : rec.group ? [rec.group] : [];
    for (const g of deviceGroups) if (!groups.includes(g)) groups.push(g);
    devices[mac] = { name: rec.name || null, groups: deviceGroups, ip: rec.ip || null };
  }
  return { devices, groups, title };
}

function saveRegistry() {
  fs.writeFileSync(
    REGISTRY_FILE,
    JSON.stringify({ ...registry, __groups__: groupsList, __title__: pageTitle }, null, 2)
  );
}

// ---- Discovery -------------------------------------------------------------
// Broadcast "HF-A11ASSISTHREAD" on UDP 48899; each controller replies "ip,mac,model[,id]".

function ipToInt(ip) {
  return ip.split('.').reduce((acc, p) => (acc << 8) | Number(p), 0) >>> 0;
}

function intToIp(n) {
  return [24, 16, 8, 0].map((s) => (n >>> s) & 0xff).join('.');
}

// On a host with multiple NICs on the same subnet, the kernel can't always route the
// limited broadcast (255.255.255.255) correctly, and some controllers only answer their
// own subnet's directed broadcast anyway. So broadcast to every local subnet directly.
function subnetBroadcastAddresses() {
  const addrs = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      addrs.add(intToIp(ipToInt(a.address) | ~ipToInt(a.netmask)));
    }
  }
  return [...addrs];
}

function discover(timeoutMs = 2000) {
  return new Promise((resolve) => {
    const found = new Map();
    const sock = dgram.createSocket('udp4');
    sock.on('error', (err) => console.error('discovery socket error:', err.message));
    sock.on('message', (msg, rinfo) => {
      const parts = msg.toString().trim().split(',');
      if (parts.length < 3) return;
      const mac = normalizeMac(parts[1]);
      if (!mac) return;
      found.set(mac, { ip: parts[0] || rinfo.address, model: parts[2] });
    });
    sock.bind(() => {
      sock.setBroadcast(true);
      for (const addr of subnetBroadcastAddresses()) {
        sock.send(DISCOVERY_MESSAGE, DISCOVERY_PORT, addr, (err) => {
          if (err) console.error(`discovery send to ${addr} failed:`, err.message);
        });
      }
    });
    setTimeout(() => {
      sock.close();
      resolve(found);
    }, timeoutMs);
  });
}

async function refreshDiscovery() {
  const found = await discover();
  const now = new Date().toISOString();
  live.clear();
  let changed = false;
  for (const [mac, info] of found) {
    live.set(mac, { ip: info.ip, model: info.model, lastSeen: now });
    if (registry[mac] && registry[mac].ip !== info.ip) {
      registry[mac].ip = info.ip;
      changed = true;
    }
  }
  if (changed) saveRegistry();
  console.log(`discovery: ${found.size} device(s) replied`);
  return found;
}

// ---- Control ---------------------------------------------------------------

// Commands to each controller go out one at a time, with a short gap between them.
const queues = new Map();
function enqueue(mac, task) {
  const prev = queues.get(mac) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(task)
    .finally(() => new Promise((r) => setTimeout(r, GAP_BETWEEN_COMMANDS_MS)));
  queues.set(mac, next);
  return next;
}

function frame(bytes) {
  const sum = bytes.reduce((a, b) => (a + b) & 0xff, 0);
  return Buffer.from([...bytes, sum]);
}

// Power on/off: verified against the controller on 192.168.4.93.
const powerFrame = (on) => frame([0x71, on ? 0x23 : 0x24, 0x0f]);
// Colour: byte layout is from the protocol notes and is NOT yet verified on hardware.
const colorFrame = (r, g, b, w = 0) => frame([0x31, r, g, b, w, 0x00, 0xf0, 0x0f]);

function sendRaw(ip, buf) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: ip, port: CONTROL_PORT });
    sock.setTimeout(3000);
    sock.once('connect', () => {
      sock.end(buf, () => {
        resolve();
        sock.destroy();
      });
    });
    sock.once('timeout', () => {
      sock.destroy();
      reject(new Error(`timeout talking to ${ip}`));
    });
    sock.once('error', reject);
  });
}

async function sendToDevice(mac, buf) {
  const ip = (live.get(mac) || {}).ip || (registry[mac] || {}).ip;
  if (!ip) throw new Error('device not seen yet; run a rescan');
  try {
    await sendRaw(ip, buf);
  } catch (firstErr) {
    // IP may have changed (DHCP): rediscover and retry once at the MAC's new address.
    const found = await discover();
    const hit = found.get(mac);
    if (!hit) throw firstErr;
    live.set(mac, { ...hit, lastSeen: new Date().toISOString() });
    if (registry[mac]) {
      registry[mac].ip = hit.ip;
      saveRegistry();
    }
    await sendRaw(hit.ip, buf);
  }
}

async function applyToTargets(macs, buf) {
  const results = await Promise.allSettled(macs.map((mac) => enqueue(mac, () => sendToDevice(mac, buf))));
  return macs.map((mac, i) => ({
    mac,
    ok: results[i].status === 'fulfilled',
    error: results[i].status === 'rejected' ? results[i].reason.message : undefined,
  }));
}

// ---- Device list -----------------------------------------------------------

function deviceList() {
  const macs = new Set([...Object.keys(registry), ...live.keys()]);
  return [...macs]
    .map((mac) => {
      const reg = registry[mac] || {};
      const l = live.get(mac) || {};
      return {
        mac,
        name: reg.name || `Unassigned ${mac.slice(-6)}`,
        groups: reg.groups || [],
        ip: l.ip || reg.ip || null,
        model: l.model || null,
        online: live.has(mac),
        lastSeen: l.lastSeen || null,
        registered: Boolean(registry[mac]),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- HTTP ------------------------------------------------------------------

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 10000) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function authorized(req) {
  if (!TOKEN) return true;
  return req.headers.authorization === `Bearer ${TOKEN}`;
}

function colorByte(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new HttpError(400, 'colour values must be integers 0-255');
  return n;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(PAGE_FILE).pipe(res);
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });

    const parts = url.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
    const [, resource, id, action, sub] = parts; // ['api', 'devices'|'groups'|..., id, action, sub]
    const body = req.method === 'POST' ? await readBody(req) : {};

    if (req.method === 'GET' && url.pathname === '/api/devices') {
      return json(res, 200, deviceList());
    }

    if (url.pathname === '/api/title') {
      if (req.method === 'GET') return json(res, 200, { title: pageTitle });
      if (req.method === 'POST') {
        const title = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : '';
        if (!title) throw new HttpError(400, 'invalid title');
        pageTitle = title;
        saveRegistry();
        return json(res, 200, { title: pageTitle });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/discover') {
      await refreshDiscovery();
      return json(res, 200, deviceList());
    }

    if (resource === 'devices' && id) {
      const mac = normalizeMac(id);
      if (!mac) throw new HttpError(400, 'invalid MAC address');

      if (req.method === 'POST' && action === 'power') {
        if (!registry[mac] && !live.has(mac)) throw new HttpError(404, 'unknown device');
        const results = await applyToTargets([mac], powerFrame(Boolean(body.on)));
        return json(res, 200, results);
      }

      if (req.method === 'POST' && action === 'color') {
        if (!registry[mac] && !live.has(mac)) throw new HttpError(404, 'unknown device');
        const buf = colorFrame(colorByte(body.r), colorByte(body.g), colorByte(body.b));
        const results = await applyToTargets([mac], buf);
        return json(res, 200, results);
      }

      if (action === 'groups' && sub) {
        if ((req.method === 'POST' || req.method === 'DELETE')) {
          if (!registry[mac] && !live.has(mac)) throw new HttpError(404, 'unknown device');
          if (!groupsList.includes(sub)) throw new HttpError(404, 'unknown group');
          if (!registry[mac]) registry[mac] = { name: null, groups: [], ip: (live.get(mac) || {}).ip || null };
          const groups = new Set(registry[mac].groups || []);
          if (req.method === 'POST') groups.add(sub);
          else groups.delete(sub);
          registry[mac].groups = [...groups];
          saveRegistry();
          return json(res, 200, deviceList().find((d) => d.mac === mac));
        }
      }

      if (req.method === 'POST' && !action) {
        // Rename a device (registers it if it was unassigned).
        const current = registry[mac] || { name: null, groups: [], ip: (live.get(mac) || {}).ip || null };
        registry[mac] = {
          ...current,
          name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 40) : current.name,
        };
        saveRegistry();
        return json(res, 200, deviceList().find((d) => d.mac === mac));
      }
    }

    if (resource === 'groups' && !id) {
      if (req.method === 'GET') return json(res, 200, [ALL_GROUP, ...groupsList]);
      if (req.method === 'POST') {
        const name = validGroupName(body.name);
        if (!name) throw new HttpError(400, 'invalid group name');
        if (groupsList.includes(name)) throw new HttpError(409, 'group already exists');
        groupsList.push(name);
        saveRegistry();
        return json(res, 200, [ALL_GROUP, ...groupsList]);
      }
    }

    if (resource === 'groups' && id && !action && req.method === 'DELETE') {
      if (id === ALL_GROUP) throw new HttpError(400, `"${ALL_GROUP}" can't be deleted`);
      if (!groupsList.includes(id)) throw new HttpError(404, 'unknown group');
      groupsList = groupsList.filter((g) => g !== id);
      for (const mac of Object.keys(registry)) {
        if (registry[mac].groups) registry[mac].groups = registry[mac].groups.filter((g) => g !== id);
      }
      saveRegistry();
      return json(res, 200, [ALL_GROUP, ...groupsList]);
    }

    if (resource === 'groups' && id && req.method === 'POST') {
      const macs = Object.keys(registry).filter((mac) => id === ALL_GROUP || (registry[mac].groups || []).includes(id));
      if (macs.length === 0) throw new HttpError(404, 'no devices in that group');
      let buf;
      if (action === 'power') buf = powerFrame(Boolean(body.on));
      else if (action === 'color') buf = colorFrame(colorByte(body.r), colorByte(body.g), colorByte(body.b));
      else throw new HttpError(404, 'unknown group action');
      return json(res, 200, await applyToTargets(macs, buf));
    }

    return json(res, 404, { error: 'not found' });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) json(res, status, { error: err.message });
  }
});

// ---- Start -----------------------------------------------------------------

function lanAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return 'localhost';
}

({ devices: registry, groups: groupsList, title: pageTitle } = loadRegistry());
server.listen(PORT, HOST, () => {
  console.log(`LED server listening on http://${HOST}:${PORT}`);
  if (TOKEN) {
    // Tap this link once (or scan a QR code made from it) to save the token on a phone.
    console.log(`Invite link (share with family, opens once then forgets the URL): http://${lanAddress()}:${PORT}/?token=${TOKEN}`);
  }
});
refreshDiscovery().catch((err) => console.error('initial discovery failed:', err.message));
setInterval(() => {
  refreshDiscovery().catch((err) => console.error('discovery failed:', err.message));
}, DISCOVERY_EVERY_MS);
