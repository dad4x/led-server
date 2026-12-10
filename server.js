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

// A device runs 'color' (static, controlled by its color picker) or the id of one of
// the color-fade presets below. Presets are user-defined, named, and listed - more
// program *types* than "color fade" may show up here over time, but for now every
// non-color program is a fade preset.
const DEFAULT_PROGRAM = 'color';
const FADE_SPEED_MIN = 10; // seconds per revolution, fastest allowed
const FADE_SPEED_MAX = 600; // seconds per revolution, slowest allowed
const DEFAULT_FADE_SETTINGS = { startHue: 0, speedSec: 20, brightness: 100, reverse: false };

function clampFadeSettings(raw) {
  const speedSec = Number((raw || {}).speedSec);
  const brightness = Number((raw || {}).brightness);
  const startHue = Number((raw || {}).startHue);
  return {
    startHue: Number.isFinite(startHue) ? ((startHue % 360) + 360) % 360 : DEFAULT_FADE_SETTINGS.startHue,
    speedSec: Number.isFinite(speedSec)
      ? Math.min(FADE_SPEED_MAX, Math.max(FADE_SPEED_MIN, speedSec))
      : DEFAULT_FADE_SETTINGS.speedSec,
    brightness: Number.isFinite(brightness) ? Math.min(100, Math.max(0, Math.round(brightness))) : DEFAULT_FADE_SETTINGS.brightness,
    reverse: Boolean((raw || {}).reverse),
  };
}

function isValidProgram(id) {
  return id === DEFAULT_PROGRAM || fadePresets.has(id);
}

function programList() {
  return [{ id: DEFAULT_PROGRAM, name: 'Color' }, ...[...fadePresets].map(([id, p]) => ({ id, name: p.name }))];
}

function listFades() {
  return [...fadePresets].map(([id, p]) => ({ id, ...p }));
}

// Registry (saved to devices.json): { "<MAC>": { name, groups, ip, program }, "__groups__": [...],
// "__title__": "...", "__fades__": { <id>: { name, startHue, speedSec, brightness, reverse } } }
let registry = {};
// Defined group names (devices can belong to any number of these).
let groupsList = [];
// Page title, shared across everyone viewing the page.
let pageTitle = DEFAULT_TITLE;
// Color-fade presets, keyed by a stable id (not the display name, since that can be
// renamed) - id -> { name, startHue, speedSec, brightness, reverse }.
let fadePresets = new Map();
// What each group was last told to do - its own remembered intent, not read back from any
// device (a device can be in several groups and the last one to act on it wins, so members
// can legitimately disagree with this). Shared across every browser/session, unlike a
// per-device program or color which lives on the device itself.
// group name -> { color: {r,g,b}|null, program: id|null }
let groupIntent = new Map();
// Discovery directory: every controller a discovery scan has heard from, MAC -> { ip, model, lastSeen }.
// Scans add and refresh entries but never remove them, so a controller that misses one scan
// keeps its last known address. This answers "where is it" and "is there a new one".
const directory = new Map();
// Liveness: MAC -> { online, checkedAt }, set from the controller's own replies (a status
// check, or the result of a command). Discovery doesn't touch this.
const liveness = new Map();

function normalizeMac(s) {
  const hex = String(s || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.length === 12 ? hex : null;
}

function trimmedName(name, maxLen = 40) {
  const t = typeof name === 'string' ? name.trim().slice(0, maxLen) : '';
  return t || null;
}

function validGroupName(name) {
  const t = trimmedName(name);
  if (!t || t.toLowerCase() === ALL_GROUP) return null;
  return t;
}

function validFadeName(name) {
  const t = trimmedName(name);
  if (!t || t.toLowerCase() === DEFAULT_PROGRAM) return null;
  return t;
}

function newFadeId() {
  return 'f' + Math.random().toString(36).slice(2, 10);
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

  let fades;
  if (raw.__fades__ && typeof raw.__fades__ === 'object') {
    // Clamp on load too, not just on write - covers presets saved under a since-narrowed
    // range (e.g. speedSec below the current FADE_SPEED_MIN) and hand-edited files.
    fades = new Map(Object.entries(raw.__fades__).map(([fid, p]) => [fid, { name: p.name || 'Fade', ...clampFadeSettings(p) }]));
  } else {
    // Migrate the old single shared colorfade settings (if any) into one preset, kept
    // at the same id so devices already set to it don't need any changes.
    const legacy = (raw.__programs__ || {}).colorfade || {};
    fades = new Map([['colorfade', { name: 'Color fade', ...clampFadeSettings(legacy) }]]);
  }

  const groupIntentRaw = raw.__groupIntent__ && typeof raw.__groupIntent__ === 'object' ? raw.__groupIntent__ : {};
  const groupIntent = new Map(
    Object.entries(groupIntentRaw).map(([name, v]) => [
      name,
      { color: v && v.color ? v.color : null, program: v && typeof v.program === 'string' ? v.program : null },
    ])
  );

  const devices = {};
  for (const [mac, rec] of Object.entries(raw)) {
    if (
      mac === '__groups__' ||
      mac === '__title__' ||
      mac === '__programs__' ||
      mac === '__fades__' ||
      mac === '__groupIntent__'
    ) {
      continue;
    }
    // Older files stored a single `group` string; fold it into `groups` on load.
    const deviceGroups = Array.isArray(rec.groups) ? rec.groups.slice() : rec.group ? [rec.group] : [];
    for (const g of deviceGroups) if (!groups.includes(g)) groups.push(g);
    const program = rec.program === DEFAULT_PROGRAM || fades.has(rec.program) ? rec.program : DEFAULT_PROGRAM;
    const lastGroup = typeof rec.lastGroup === 'string' ? rec.lastGroup : null;
    devices[mac] = { name: rec.name || null, groups: deviceGroups, ip: rec.ip || null, program, lastGroup };
  }
  return { devices, groups, title, fades, groupIntent };
}

function saveRegistry() {
  fs.writeFileSync(
    REGISTRY_FILE,
    JSON.stringify(
      {
        ...registry,
        __groups__: groupsList,
        __title__: pageTitle,
        __fades__: Object.fromEntries(fadePresets),
        __groupIntent__: Object.fromEntries(groupIntent),
      },
      null,
      2
    )
  );
}

function groupIntentFor(name) {
  return groupIntent.get(name) || { color: null, program: null };
}

function setGroupIntentColor(name, color) {
  groupIntent.set(name, { ...groupIntentFor(name), color });
  saveRegistry();
}

function setGroupIntentProgram(name, program) {
  groupIntent.set(name, { ...groupIntentFor(name), program });
  saveRegistry();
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
  let changed = false;
  for (const [mac, info] of found) {
    directory.set(mac, { ip: info.ip, model: info.model, lastSeen: now });
    if (registry[mac] && registry[mac].ip !== info.ip) {
      registry[mac].ip = info.ip;
      changed = true;
    }
  }
  if (changed) saveRegistry();
  console.log(`discovery: ${found.size} device(s) replied`);
  // Check on everything we know about, including anything this scan just found.
  await probeAll();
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

// Power on/off and colour: verified against the controller on 192.168.4.93 (power byte and
// R/G/B byte order confirmed by round-tripping through the status query below).
const powerFrame = (on) => frame([0x71, on ? 0x23 : 0x24, 0x0f]);
const colorFrame = (r, g, b, w = 0) => frame([0x31, r, g, b, w, 0x00, 0xf0, 0x0f]);
// Status query: the controller replies with a 14-byte status frame. Byte 2 is power
// (0x23/0x24, matching powerFrame above), bytes 6/7/8 are the current R/G/B, byte 13 is
// the same sum-mod-256 checksum used everywhere else here. Verified on real hardware.
const QUERY_FRAME = frame([0x81, 0x8a, 0x8b]);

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

function queryRaw(ip, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const sock = net.createConnection({ host: ip, port: CONTROL_PORT });
    sock.setTimeout(timeoutMs);
    const chunks = [];
    sock.once('connect', () => sock.write(QUERY_FRAME));
    sock.on('data', (chunk) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length >= 14) {
        sock.destroy();
        done(resolve, Buffer.concat(chunks));
      }
    });
    sock.once('timeout', () => {
      sock.destroy();
      done(reject, new Error(`timeout querying ${ip}`));
    });
    sock.once('error', (err) => done(reject, err));
    sock.once('close', () => done(reject, new Error(`no response from ${ip}`)));
  });
}

// ---- Liveness --------------------------------------------------------------
// Whether a controller is working right now comes from talking to it: a read-only status
// query every PROBE_EVERY_MS, plus the result of every command. Discovery only supplies
// addresses; it never decides online/offline.
const PROBE_EVERY_MS = 30 * 1000;
const PROBE_TIMEOUT_MS = 1500;

function addressFor(mac) {
  return (directory.get(mac) || {}).ip || (registry[mac] || {}).ip || null;
}

// power: true/false from the controller's own status reply; undefined keeps the last known value.
function setLiveness(mac, online, power) {
  const prev = (liveness.get(mac) || {}).power ?? null;
  liveness.set(mac, {
    online,
    power: online ? (power === undefined ? prev : power) : null,
    checkedAt: new Date().toISOString(),
  });
}

// Byte 2 of the status reply is power: 0x23 on, 0x24 off (the same codes powerFrame sends).
const POWER_ON_BYTE = 0x23;

async function probeDevice(mac) {
  const ip = addressFor(mac);
  if (!ip) return setLiveness(mac, false);
  try {
    const buf = await queryRaw(ip, PROBE_TIMEOUT_MS);
    setLiveness(mac, true, buf[2] === POWER_ON_BYTE);
  } catch {
    setLiveness(mac, false);
  }
}

// Probe every controller we know of, in parallel. Anything new that discovery found gets
// its first check here; until then it shows as offline.
function probeAll() {
  const macs = new Set([...Object.keys(registry), ...directory.keys()]);
  return Promise.allSettled([...macs].map(probeDevice));
}

// Devices we've sent a colour to, used as a fallback when a live query fails (offline,
// slow, or mid-command) - updated on every manual colour set and every fade tick.
const lastSentColor = new Map();

async function queryDeviceColor(mac) {
  const ip = addressFor(mac);
  if (!ip) return null;
  try {
    const buf = await queryRaw(ip);
    if (buf.length < 9) return null;
    setLiveness(mac, true, buf[2] === POWER_ON_BYTE);
    const color = { r: buf[6], g: buf[7], b: buf[8] };
    lastSentColor.set(mac, color);
    return color;
  } catch {
    return null;
  }
}

async function sendToDevice(mac, buf) {
  const ip = addressFor(mac);
  if (!ip) throw new Error('device not seen yet; run a rescan');
  try {
    await sendRaw(ip, buf);
  } catch (firstErr) {
    // IP may have changed (DHCP): rediscover and retry once at the MAC's new address.
    const found = await discover();
    const hit = found.get(mac);
    if (!hit) throw firstErr;
    directory.set(mac, { ...hit, lastSeen: new Date().toISOString() });
    if (registry[mac]) {
      registry[mac].ip = hit.ip;
      saveRegistry();
    }
    await sendRaw(hit.ip, buf);
  }
}

// powerAfter: for a power command, the state it asks for (so the reported state updates at once).
async function applyToTargets(macs, buf, powerAfter) {
  const results = await Promise.allSettled(macs.map((mac) => enqueue(mac, () => sendToDevice(mac, buf))));
  return macs.map((mac, i) => {
    const ok = results[i].status === 'fulfilled';
    setLiveness(mac, ok, powerAfter); // a command's outcome is also a liveness check
    return {
      mac,
      ok,
      error: results[i].status === 'rejected' ? results[i].reason.message : undefined,
    };
  });
}

// ---- Programs ----------------------------------------------------------------
// 'color' is just "do nothing, the picker controls it". Each fade preset runs a loop
// here that walks the hue wheel and pushes a color frame to the device on a timer.

function hsvToRgb(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r1, g1, b1] =
    h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [r1, g1, b1].map((n) => Math.round((n + m) * 255));
}

const FADE_TICK_MS = 200;
// mac -> { timer, hue, busy }: one hue-cycling loop per device running a fade preset.
// The preset id itself lives in registry[mac].program; settings are re-read from
// fadePresets every tick, so live edits to speed/brightness/reverse take effect
// immediately - only startHue is "sticky" (applied at loop start and on sync).
const fadeLoops = new Map();
// Last power state we commanded, per mac (true/false; absent = never explicitly set,
// treated as on). A fade's tick checks this before sending a frame: this family of
// controllers turns itself back on when it receives *any* color command, so a fade left
// running would otherwise silently undo "Off" every 200ms, fighting it indefinitely.
const lastPowerOn = new Map();

function startFade(mac) {
  if (fadeLoops.has(mac)) return;
  const program = (registry[mac] || {}).program;
  const preset = fadePresets.get(program);
  if (!preset) return; // not actually assigned to a fade preset; nothing to run
  const state = { hue: preset.startHue, busy: false };
  state.timer = setInterval(() => {
    // If the previous frame is still in flight, drop this tick rather than piling up
    // sends faster than the device can take them.
    if (state.busy) return;
    const p = fadePresets.get(program);
    if (!p) {
      stopFade(mac); // preset was deleted out from under this loop
      return;
    }
    const step = ((360 * FADE_TICK_MS) / 1000 / p.speedSec) * (p.reverse ? -1 : 1);
    state.hue = (state.hue + step + 360) % 360; // phase keeps advancing even while paused
    if (lastPowerOn.get(mac) === false) return; // we turned it off; don't fight that
    const [r, g, b] = hsvToRgb(state.hue, 1, p.brightness / 100);
    state.busy = true;
    sendToDevice(mac, colorFrame(r, g, b))
      .then(() => lastSentColor.set(mac, { r, g, b }))
      .catch(() => {})
      .finally(() => {
        state.busy = false;
      });
  }, FADE_TICK_MS);
  fadeLoops.set(mac, state);
}

function stopFade(mac) {
  const state = fadeLoops.get(mac);
  if (!state) return;
  clearInterval(state.timer);
  fadeLoops.delete(mac);
}

// Jump a device running a fade preset back to that preset's configured start point.
function resyncFade(mac) {
  const preset = fadePresets.get((registry[mac] || {}).program);
  if (!preset) return;
  const state = fadeLoops.get(mac);
  if (state) state.hue = preset.startHue;
  else startFade(mac);
}

function setDeviceProgram(mac, program) {
  if (!registry[mac]) registry[mac] = { name: null, groups: [], ip: addressFor(mac) };
  registry[mac].program = program;
  saveRegistry();
  stopFade(mac); // always restart cleanly, including when switching between two fade presets
  if (program !== DEFAULT_PROGRAM) startFade(mac);
}

// Which group (if any) last actually pushed its setting to this device - shown as a lit
// chip in the device's membership row. A direct device-level action clears it (nothing
// "owns" this device's current state but the device itself); a group-level action
// attributes it to that group, including 'all'.
function setDeviceLastGroup(mac, group) {
  if (!registry[mac]) registry[mac] = { name: null, groups: [], ip: addressFor(mac) };
  registry[mac].lastGroup = group;
}

// ---- Device list -----------------------------------------------------------

function deviceList() {
  const macs = new Set([...Object.keys(registry), ...directory.keys()]);
  return [...macs]
    .map((mac) => {
      const reg = registry[mac] || {};
      const found = directory.get(mac) || {};
      const status = liveness.get(mac) || {};
      return {
        mac,
        name: reg.name || `Unassigned ${mac.slice(-6)}`,
        groups: reg.groups || [],
        program: reg.program || DEFAULT_PROGRAM,
        lastGroup: reg.lastGroup || null,
        color: lastSentColor.get(mac) || null,
        ip: found.ip || reg.ip || null,
        model: found.model || null,
        online: status.online === true,
        power: status.power ?? null, // true = on, false = off, null = not known (offline)
        checkedAt: status.checkedAt || null,
        lastSeen: found.lastSeen || null, // last heard from in a discovery scan
        registered: Boolean(registry[mac]),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Same as deviceList(), but asks each online device for its actual current colour
// instead of relying on what we last sent (catches changes made outside this server,
// e.g. the stock Magic Home app). Falls back to the last colour we sent if the device
// doesn't answer in time.
async function deviceListWithLiveColor() {
  const list = deviceList();
  await Promise.all(
    list.map(async (d) => {
      if (!d.online) return;
      const queried = await queryDeviceColor(d.mac);
      if (queried) d.color = queried;
    })
  );
  return list;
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
      return json(res, 200, await deviceListWithLiveColor());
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
      return json(res, 200, await deviceListWithLiveColor());
    }

    if (req.method === 'POST' && url.pathname === '/api/power') {
      // Master on/off for every controller that's reachable right now. Power only: it leaves
      // group bindings, programs and fade phases exactly as they are (unlike the per-device
      // and per-group power actions, which also record what owns the device).
      if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
      const macs = deviceList().filter((d) => d.online).map((d) => d.mac);
      for (const mac of macs) lastPowerOn.set(mac, body.on);
      return json(res, 200, await applyToTargets(macs, powerFrame(body.on), body.on));
    }

    if (resource === 'programs' && !id && req.method === 'GET') {
      return json(res, 200, programList());
    }

    if (resource === 'fades' && !id) {
      if (req.method === 'GET') return json(res, 200, listFades());
      if (req.method === 'POST') {
        const name = validFadeName(body.name);
        if (!name) throw new HttpError(400, 'invalid preset name');
        const fid = newFadeId();
        fadePresets.set(fid, { name, ...DEFAULT_FADE_SETTINGS });
        saveRegistry();
        return json(res, 200, listFades());
      }
    }

    if (resource === 'fades' && id && !action) {
      const preset = fadePresets.get(id);
      if (!preset) throw new HttpError(404, 'unknown fade preset');

      if (req.method === 'DELETE') {
        fadePresets.delete(id);
        for (const mac of Object.keys(registry)) {
          if (registry[mac].program === id) setDeviceProgram(mac, DEFAULT_PROGRAM);
        }
        saveRegistry();
        return json(res, 200, listFades());
      }

      if (req.method === 'POST') {
        const next = { ...preset };
        if (body.name !== undefined) {
          const name = validFadeName(body.name);
          if (!name) throw new HttpError(400, 'invalid preset name');
          next.name = name;
        }
        if (body.startHue !== undefined) {
          const h = Number(body.startHue);
          if (!Number.isFinite(h) || h < 0 || h >= 360) throw new HttpError(400, 'startHue must be 0-359');
          next.startHue = h;
        }
        if (body.speedSec !== undefined) {
          const s = Number(body.speedSec);
          if (!Number.isFinite(s) || s < FADE_SPEED_MIN || s > FADE_SPEED_MAX) {
            throw new HttpError(400, `speedSec must be ${FADE_SPEED_MIN}-${FADE_SPEED_MAX}`);
          }
          next.speedSec = s;
        }
        if (body.brightness !== undefined) {
          const b = Number(body.brightness);
          if (!Number.isInteger(b) || b < 0 || b > 100) throw new HttpError(400, 'brightness must be 0-100');
          next.brightness = b;
        }
        if (body.reverse !== undefined) next.reverse = Boolean(body.reverse);
        fadePresets.set(id, next);
        saveRegistry();
        return json(res, 200, { id, ...next });
      }
    }

    if (resource === 'devices' && id) {
      const mac = normalizeMac(id);
      if (!mac) throw new HttpError(400, 'invalid MAC address');

      if (req.method === 'POST' && action === 'power') {
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        const on = Boolean(body.on);
        // Set this *before* sending: a fade tick can fire while the power command is still
        // in flight (TCP connect + the 150ms inter-command gap), and if it still sees the
        // old power state it'll send a frame that undoes an "Off" that hasn't landed yet -
        // that's the "takes two clicks" symptom, fixed by closing this race.
        lastPowerOn.set(mac, on);
        const results = await applyToTargets([mac], powerFrame(on), on);
        setDeviceLastGroup(mac, null); // a direct device action means no group "owns" this anymore
        saveRegistry();
        return json(res, 200, results);
      }

      if (req.method === 'POST' && action === 'color') {
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        const r = colorByte(body.r);
        const g = colorByte(body.g);
        const b = colorByte(body.b);
        const results = await applyToTargets([mac], colorFrame(r, g, b));
        if (results[0].ok) lastSentColor.set(mac, { r, g, b });
        setDeviceLastGroup(mac, null);
        saveRegistry();
        return json(res, 200, results);
      }

      if (req.method === 'POST' && action === 'program') {
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        if (!isValidProgram(body.program)) throw new HttpError(400, 'unknown program');
        setDeviceProgram(mac, body.program);
        setDeviceLastGroup(mac, null);
        saveRegistry();
        return json(res, 200, deviceList().find((d) => d.mac === mac));
      }

      if (req.method === 'POST' && action === 'rebind') {
        // Apply one specific group's remembered setting to just this device, and mark it
        // as the one "owning" this device's current state - same recipe as the group's own
        // reapply button, but targeted at a single device instead of every member.
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        const group = body.group === ALL_GROUP || groupsList.includes(body.group) ? body.group : null;
        if (!group) throw new HttpError(400, 'unknown group');
        const intent = groupIntentFor(group);
        if (intent.program && intent.program !== DEFAULT_PROGRAM) {
          setDeviceProgram(mac, intent.program);
        } else if (intent.color) {
          const results = await applyToTargets([mac], colorFrame(intent.color.r, intent.color.g, intent.color.b));
          if (results[0].ok) lastSentColor.set(mac, intent.color);
        }
        setDeviceLastGroup(mac, group);
        saveRegistry();
        return json(res, 200, deviceList().find((d) => d.mac === mac));
      }

      if (req.method === 'POST' && action === 'sync') {
        // Reset this device's own fade phase (if it's running one) and break any group
        // binding, without touching power state - the device-level equivalent of a
        // group's reapply/sync button, but pointed only at itself.
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        resyncFade(mac);
        setDeviceLastGroup(mac, null);
        saveRegistry();
        return json(res, 200, deviceList().find((d) => d.mac === mac));
      }

      if (action === 'groups' && sub) {
        if ((req.method === 'POST' || req.method === 'DELETE')) {
          if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
          if (!groupsList.includes(sub)) throw new HttpError(404, 'unknown group');
          if (!registry[mac]) registry[mac] = { name: null, groups: [], ip: addressFor(mac) };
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
        const current = registry[mac] || { name: null, groups: [], ip: addressFor(mac) };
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
        if (registry[mac].lastGroup === id) registry[mac].lastGroup = null;
      }
      groupIntent.delete(id);
      saveRegistry();
      return json(res, 200, [ALL_GROUP, ...groupsList]);
    }

    if (resource === 'group-intent' && !id && req.method === 'GET') {
      // Every group's remembered program/color, keyed by name - lets every browser show
      // the same thing instead of each one only knowing what it personally last picked.
      const out = {};
      for (const name of [ALL_GROUP, ...groupsList]) out[name] = groupIntentFor(name);
      return json(res, 200, out);
    }

    if (resource === 'groups' && id && req.method === 'POST') {
      const macs = Object.keys(registry).filter((mac) => id === ALL_GROUP || (registry[mac].groups || []).includes(id));

      // program/color record the group's intent regardless of current membership - it's
      // the group's own remembered setting, not something that requires a device to exist
      // right now, and it needs to be visible to every browser, not just the one that set it.
      if (action === 'program') {
        if (!isValidProgram(body.program)) throw new HttpError(400, 'unknown program');
        setGroupIntentProgram(id, body.program);
        for (const mac of macs) {
          setDeviceProgram(mac, body.program);
          setDeviceLastGroup(mac, id);
        }
        saveRegistry();
        return json(res, 200, macs.map((mac) => ({ mac, ok: true })));
      }

      if (action === 'color') {
        const color = { r: colorByte(body.r), g: colorByte(body.g), b: colorByte(body.b) };
        setGroupIntentColor(id, color);
        const results = await applyToTargets(macs, colorFrame(color.r, color.g, color.b));
        for (const r of results) {
          if (r.ok) {
            lastSentColor.set(r.mac, color);
            setDeviceLastGroup(r.mac, id);
          }
        }
        saveRegistry();
        return json(res, 200, results);
      }

      if (macs.length === 0) throw new HttpError(404, 'no devices in that group');

      if (action === 'sync') {
        for (const mac of macs) {
          resyncFade(mac);
          setDeviceLastGroup(mac, id);
        }
        saveRegistry();
        return json(res, 200, macs.map((mac) => ({ mac, ok: true })));
      }

      if (action === 'power') {
        const on = Boolean(body.on);
        for (const mac of macs) {
          lastPowerOn.set(mac, on); // before sending - see device route for why
          setDeviceLastGroup(mac, id); // on/off is an order too - this group now owns these devices
        }
        saveRegistry();
        const results = await applyToTargets(macs, powerFrame(on), on);
        if (on) {
          // Powering on via a group should bring its devices to *that group's* current
          // state - otherwise "on" just shows whatever color the hardware last happened to
          // have, which could be left over from a completely different group's last action.
          const intent = groupIntentFor(id);
          if (intent.program && intent.program !== DEFAULT_PROGRAM) {
            for (const mac of macs) setDeviceProgram(mac, intent.program);
          } else if (intent.color) {
            const colorResults = await applyToTargets(macs, colorFrame(intent.color.r, intent.color.g, intent.color.b));
            for (const r of colorResults) if (r.ok) lastSentColor.set(r.mac, intent.color);
          }
        }
        // "All" on/off is also a natural moment to re-align every fade to its configured start.
        if (id === ALL_GROUP) for (const mac of macs) resyncFade(mac);
        return json(res, 200, results);
      }

      throw new HttpError(404, 'unknown group action');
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

({ devices: registry, groups: groupsList, title: pageTitle, fades: fadePresets, groupIntent } = loadRegistry());
for (const [mac, rec] of Object.entries(registry)) {
  if (rec.program && rec.program !== DEFAULT_PROGRAM) startFade(mac);
}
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
setInterval(probeAll, PROBE_EVERY_MS);
