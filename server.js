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
// Colours for the fade and the sweep, shared with the page so a preset's swatches match the lights.
const { fadeColour, sweepColour, scaleChroma } = require('./public/fade-colour.js');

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

// A device runs one of four kinds of program:
//   - 'color' (Color): static, set by its colour picker.
//   - a colour program: a fixed colour, given to the device once when it's switched to the program.
//     Warm, White and Daylight are built in with the primary colours; others are user-made. Picking a
//     colour by hand drops back to Color.
//   - a Color fade: a loop that walks the hue wheel. "Color fade" is the first one; others are user-made.
//   - a Color sweep: a loop that blends from a start colour to an end colour and back again.
const DEFAULT_PROGRAM = 'color';
// Built-in colour presets. They're listed first in every picker and can't be renamed or deleted. The
// ones marked tunable also take a new colour from the wheel. Every preset can be switched on or off.
const BUILTIN_COLOUR_PROGRAMS = [
  { id: 'warm', name: 'Warm', type: 'color', rgb: { r: 255, g: 184, b: 123 }, tunable: true }, // about 3200K
  { id: 'white', name: 'White', type: 'color', rgb: { r: 255, g: 211, b: 175 }, tunable: true }, // about 4200K
  { id: 'daylight', name: 'Daylight', type: 'color', rgb: { r: 255, g: 232, b: 213 }, tunable: true }, // about 5200K
  { id: 'red', name: 'Red', type: 'color', rgb: { r: 255, g: 0, b: 0 } },
  { id: 'green', name: 'Green', type: 'color', rgb: { r: 0, g: 255, b: 0 } },
  { id: 'blue', name: 'Blue', type: 'color', rgb: { r: 0, g: 0, b: 255 } },
  { id: 'magenta', name: 'Magenta', type: 'color', rgb: { r: 255, g: 0, b: 255 } },
  { id: 'cyan', name: 'Cyan', type: 'color', rgb: { r: 0, g: 255, b: 255 } },
  { id: 'yellow', name: 'Yellow', type: 'color', rgb: { r: 255, g: 255, b: 0 } },
  { id: 'orange', name: 'Orange', type: 'color', rgb: { r: 255, g: 120, b: 0 } },
  { id: 'purple', name: 'Purple', type: 'color', rgb: { r: 140, g: 0, b: 255 } },
];
// Modifiers on a fade or sweep. Tremolo dims the brightness; chroma (saturation) shifts how coloured
// the light is. Both use the same three knobs, and a depth of 0 turns a modifier off.
const MODIFIER_FREQ_MIN = 0.05; // cycles per second
const MODIFIER_FREQ_MAX = 4;
const DEFAULT_MODIFIER = { frequency: 1, depth: 0, slope: 0 }; // depth and slope are 0-100
const FADE_SPEED_MIN = 1; // seconds per revolution, per sweep cycle, or per RGB cycle colour, fastest allowed
const FADE_SPEED_MAX = 600; // seconds per revolution (or per sweep cycle), slowest allowed
const DEFAULT_FADE_SETTINGS = { startHue: 0, speedSec: 20, brightness: 100, reverse: false };
// A Color sweep's colours by default: red to blue. Its speed and brightness default as a fade's do.
const DEFAULT_SWEEP_COLOURS = { startRgb: { r: 255, g: 0, b: 0 }, endRgb: { r: 0, g: 0, b: 255 } };
const FADE_TYPES = ['colorfade', 'colorsweep', 'colorcycle']; // programs that run a loop on the device
// An RGB cycle steps through these colours, holding each for its interval. They are fixed.
const CYCLE_COLOURS = [{ r: 255, g: 0, b: 0 }, { r: 0, g: 255, b: 0 }, { r: 0, g: 0, b: 255 }];
const DEFAULT_CYCLE_SETTINGS = { intervalSec: 2, brightness: 100 };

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

// An {r, g, b} colour from raw input, each channel clamped to 0-255. Missing channels fall back.
function clampRgb(raw, fallback) {
  if (!raw || typeof raw !== 'object') return { ...fallback };
  const byte = (x, d) => (Number.isFinite(Number(x)) ? Math.min(255, Math.max(0, Math.round(Number(x)))) : d);
  return { r: byte(raw.r, fallback.r), g: byte(raw.g, fallback.g), b: byte(raw.b, fallback.b) };
}

// A Color sweep keeps two colours, a speed and a brightness. It has no start hue and no reverse.
function clampSweepSettings(raw) {
  const { speedSec, brightness } = clampFadeSettings(raw);
  return {
    startRgb: clampRgb((raw || {}).startRgb, DEFAULT_SWEEP_COLOURS.startRgb),
    endRgb: clampRgb((raw || {}).endRgb, DEFAULT_SWEEP_COLOURS.endRgb),
    speedSec,
    brightness,
  };
}

// An RGB cycle keeps an interval (seconds per colour) and a brightness. It has no colours of its own.
function clampCycleSettings(raw) {
  const { brightness } = clampFadeSettings(raw);
  const intervalSec = Number((raw || {}).intervalSec);
  return {
    intervalSec: Number.isFinite(intervalSec)
      ? Math.min(FADE_SPEED_MAX, Math.max(FADE_SPEED_MIN, intervalSec))
      : DEFAULT_CYCLE_SETTINGS.intervalSec,
    brightness,
  };
}

// Both modifiers, as fresh objects. Used for new programs and for records saved without them.
function clampModulation(raw) {
  const r = raw || {};
  const modifier = (m) => {
    const src = m && typeof m === 'object' ? m : {};
    const f = Number(src.frequency);
    const d = Number(src.depth);
    const s = Number(src.slope);
    return {
      frequency: Number.isFinite(f) ? Math.min(MODIFIER_FREQ_MAX, Math.max(MODIFIER_FREQ_MIN, f)) : DEFAULT_MODIFIER.frequency,
      depth: Number.isFinite(d) ? Math.min(100, Math.max(0, Math.round(d))) : DEFAULT_MODIFIER.depth,
      slope: Number.isFinite(s) ? Math.min(100, Math.max(0, Math.round(s))) : DEFAULT_MODIFIER.slope,
    };
  };
  return { tremolo: modifier(r.tremolo), chroma: modifier(r.chroma) };
}

// Applies a partial update (any of frequency, depth, slope) to a modifier. Bad values are a 400.
function patchModifier(current, patch, name) {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, `${name} must be an object`);
  const next = { ...current };
  if (patch.frequency !== undefined) {
    const f = Number(patch.frequency);
    if (!Number.isFinite(f) || f < MODIFIER_FREQ_MIN || f > MODIFIER_FREQ_MAX) {
      throw new HttpError(400, `${name} frequency must be ${MODIFIER_FREQ_MIN}-${MODIFIER_FREQ_MAX} Hz`);
    }
    next.frequency = f;
  }
  for (const knob of ['depth', 'slope']) {
    if (patch[knob] === undefined) continue;
    const v = Number(patch[knob]);
    if (!Number.isInteger(v) || v < 0 || v > 100) throw new HttpError(400, `${name} ${knob} must be 0-100`);
    next[knob] = v;
  }
  return next;
}

// The colour a colour preset sets. null for Color and the fades and sweeps.
function colourProgramRgb(id) {
  const p = userPrograms.get(id);
  return p && p.type === 'color' ? p.rgb : null;
}

function isFadeProgram(id) {
  const p = userPrograms.get(id);
  return Boolean(p && FADE_TYPES.includes(p.type));
}

function isValidProgram(id) {
  return id === DEFAULT_PROGRAM || userPrograms.has(id);
}

// One entry in the list the pickers read. Colour presets carry their colour and flags.
function listItem(id, p) {
  if (p.type !== 'color') return { id, name: p.name, type: p.type, builtin: Boolean(p.builtin) };
  return {
    id,
    name: p.name,
    type: p.type,
    rgb: p.rgb,
    builtin: Boolean(p.builtin),
    fixed: Boolean(p.fixed),
    adjustable: Boolean(p.adjustable),
    enabled: p.enabled !== false,
  };
}

// The picker's order: Color (the device's own picker), then the built-in colour presets in their fixed
// order, then the admin's own colour presets, fades and sweeps in the order they were added.
function programList() {
  const builtins = BUILTIN_COLOUR_PROGRAMS.map((b) => listItem(b.id, userPrograms.get(b.id)));
  const others = [...userPrograms].filter(([, p]) => !p.builtin).map(([id, p]) => listItem(id, p));
  return [{ id: DEFAULT_PROGRAM, name: 'Color', type: 'color', builtin: true }, ...builtins, ...others];
}

// Next free name for a new program: the type's base name, then 2, 3, ... ("Color 2", "Color fade 2").
function nextProgramName(type) {
  const base = { color: 'Color', colorfade: 'Color fade', colorsweep: 'Color sweep', colorcycle: 'RGB cycle' }[type];
  const taken = new Set(programList().map((p) => p.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

function listFades() {
  return [...userPrograms].map(([id, p]) => ({ id, ...p }));
}

// Turns a stored program into its in-memory form. Records saved before colour programs existed
// have no type, and every one of them was a fade.
function loadProgram(p) {
  const name = p.name || 'Program';
  if (p.type === 'color') {
    const c = p.rgb || {};
    const byte = (x) => Math.min(255, Math.max(0, Math.round(Number(x) || 0)));
    return {
      type: 'color',
      name,
      rgb: { r: byte(c.r), g: byte(c.g), b: byte(c.b) },
      enabled: p.enabled !== false,
      adjustable: p.adjustable !== false,
    };
  }
  if (p.type === 'colorsweep') return { type: 'colorsweep', name, ...clampSweepSettings(p), ...clampModulation(p) };
  if (p.type === 'colorcycle') return { type: 'colorcycle', name, ...clampCycleSettings(p), ...clampModulation(p) };
  return { type: 'colorfade', name, ...clampFadeSettings(p), ...clampModulation(p) };
}

// Registry (saved to devices.json): { "<MAC>": { name, groups, ip, program }, "__groups__": [...],
// "__title__": "...", "__fades__": { <id>: { type: 'color', name, rgb }
//   or { type: 'colorfade', name, startHue, speedSec, brightness, reverse }
//   or { type: 'colorsweep', name, startRgb, endRgb, speedSec, brightness }
//   or { type: 'colorcycle', name, intervalSec, brightness } } }
let registry = {};
// Defined group names (devices can belong to any number of these).
let groupsList = [];
// Page title, shared across everyone viewing the page.
let pageTitle = DEFAULT_TITLE;
// Fade and sweep presets, keyed by a stable id (not the display name, since that can be
// renamed), plus colour programs - see loadProgram for each type's fields.
let userPrograms = new Map();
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
    fades = new Map(Object.entries(raw.__fades__).map(([fid, p]) => [fid, loadProgram(p)]));
  } else {
    // Migrate the old single shared colorfade settings (if any) into one preset, kept
    // at the same id so devices already set to it don't need any changes.
    const legacy = (raw.__programs__ || {}).colorfade || {};
    fades = new Map([['colorfade', { type: 'colorfade', name: 'Color fade', ...clampFadeSettings(legacy) }]]);
  }

  // Built-in colour presets are always there. A saved one keeps its colour (once tuned) and its on/off
  // state; the stock colour applies when nothing was saved. Their names are fixed.
  for (const b of BUILTIN_COLOUR_PROGRAMS) {
    const saved = fades.get(b.id);
    const kept = saved && saved.type === 'color' ? saved : null;
    fades.set(b.id, {
      type: 'color',
      name: b.name,
      rgb: kept ? kept.rgb : { ...b.rgb },
      enabled: kept ? kept.enabled !== false : true,
      builtin: true,
      fixed: b.tunable !== true,
      adjustable: b.tunable === true && (kept ? kept.adjustable !== false : true),
    });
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
    const program =
      rec.program === DEFAULT_PROGRAM || fades.has(rec.program) ? rec.program : DEFAULT_PROGRAM;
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
        __fades__: Object.fromEntries(userPrograms),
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
// 'color' is just "do nothing, the picker controls it". Each fade preset (Color fade or Color
// sweep) runs a loop here that moves its position on and pushes a colour frame to the device on
// a timer.

// How often a loop sends a frame. A preset with a modifier on has to be stepped more finely to
// follow it, so it ticks faster. That also bounds how fast a modifier can flicker.
const FADE_TICK_MS = 200;
const MODULATED_TICK_MS = 100;
// mac -> { timer, pos, tremPhase, chromaPhase, last, busy, stopped }: one loop per device running a
// fade preset. pos is where the loop
// is: a hue for Color fade, or a place in its start -> end -> start cycle (0 to 1) for Color sweep.
// The preset id itself lives in registry[mac].program; settings are re-read from userPrograms
// every tick, so live edits to speed, brightness, reverse and a sweep's colours take effect
// immediately - only a Color fade's startHue is "sticky" (applied at loop start and on sync).
const fadeLoops = new Map();
// Last power state we commanded, per mac (true/false; absent = never explicitly set,
// treated as on). A fade's tick checks this before sending a frame: this family of
// controllers turns itself back on when it receives *any* color command, so a fade left
// running would otherwise silently undo "Off" every 200ms, fighting it indefinitely.
const lastPowerOn = new Map();

// Where a fade loop starts, and where re-syncing puts it. A Color fade starts at its start hue.
// A Color sweep starts at the start colour, which is position 0 of its cycle.
function fadeStartPosition(p) {
  return p.type === 'colorfade' ? p.startHue : 0;
}

// The position after dtSec seconds. The time that actually passed is used rather than a fixed tick,
// so a late timer doesn't slow a fade down.
function advanceFade(p, pos, dtSec) {
  if (p.type === 'colorsweep') return (pos + dtSec / p.speedSec) % 1;
  // An RGB cycle has three colours, so one full pass of its position takes three intervals.
  if (p.type === 'colorcycle') return (pos + dtSec / (3 * p.intervalSec)) % 1;
  const step = ((360 * dtSec) / p.speedSec) * (p.reverse ? -1 : 1);
  return (pos + step + 360) % 360;
}

// The colour at a position, at full brightness and full chroma. Position 0 of a sweep is its start
// colour, 0.5 is its end colour, and 1 is back at the start.
function fadeBaseRgb(p, pos) {
  if (p.type === 'colorcycle') {
    const c = CYCLE_COLOURS[Math.floor(pos * 3) % 3];
    return [c.r, c.g, c.b];
  }
  if (p.type === 'colorsweep') {
    const t = pos < 0.5 ? pos * 2 : (1 - pos) * 2;
    return sweepColour(p.startRgb, p.endRgb, t, 1);
  }
  return fadeColour(pos, 1);
}

// A modifier's factor at a point in its cycle, from 1 - depth up to 1. Depth is how far it dims
// from full: 0 is off, 100 goes all the way to nothing. Slope is the shape: 0 is a smooth sine, which
// reads as a fade, and 100 is a hard square wave, which reads as a strobe.
function modulation(mod, phase) {
  const depth = mod.depth / 100;
  if (depth === 0) return 1;
  const x = Math.sin(2 * Math.PI * phase); // -1..1
  const square = Math.tanh(12 * x) / Math.tanh(12); // steep through 0, so it snaps between the two ends
  const shape = mod.slope / 100;
  const shaped = (1 - shape) * x + shape * square; // -1..1
  return 1 - depth * (1 - (shaped + 1) / 2);
}

// The colour a loop sends this tick: the base colour with its chroma modulated, then dimmed by the
// brightness and the tremolo.
function frameRgb(p, state) {
  const base = fadeBaseRgb(p, state.pos);
  const chroma = scaleChroma(base[0], base[1], base[2], modulation(p.chroma, state.chromaPhase));
  const level = (p.brightness / 100) * modulation(p.tremolo, state.tremPhase);
  return chroma.map((v) => Math.round(v * level));
}

// A loop ticks every MODULATED_TICK_MS while a modifier is on, and every FADE_TICK_MS otherwise.
function tickMs(p) {
  const modulated = p.tremolo.depth > 0 || p.chroma.depth > 0;
  return modulated ? MODULATED_TICK_MS : FADE_TICK_MS;
}

function startFade(mac) {
  if (fadeLoops.has(mac)) return;
  const program = (registry[mac] || {}).program;
  if (!isFadeProgram(program)) return; // Color and colour programs have no loop to run
  const preset = userPrograms.get(program);
  const state = {
    pos: fadeStartPosition(preset),
    tremPhase: 0,
    chromaPhase: 0,
    last: Date.now(),
    busy: false,
    stopped: false,
    timer: null,
  };
  const tick = () => {
    if (state.stopped) return;
    const p = userPrograms.get(program);
    if (!isFadeProgram(program)) {
      stopFade(mac); // preset was deleted out from under this loop
      return;
    }
    const now = Date.now();
    const dt = Math.min(0.5, (now - state.last) / 1000);
    state.last = now;
    // The phases keep advancing while the device is paused, so it resumes where it would be.
    state.pos = advanceFade(p, state.pos, dt);
    state.tremPhase = (state.tremPhase + dt * p.tremolo.frequency) % 1;
    state.chromaPhase = (state.chromaPhase + dt * p.chroma.frequency) % 1;
    // If the previous frame is still in flight, this tick is dropped rather than piling up
    // sends faster than the device can take them.
    if (lastPowerOn.get(mac) !== false && !state.busy) {
      const [r, g, b] = frameRgb(p, state);
      state.busy = true;
      sendToDevice(mac, colorFrame(r, g, b))
        .then(() => lastSentColor.set(mac, { r, g, b }))
        .catch(() => {})
        .finally(() => {
          state.busy = false;
        });
    }
    state.timer = setTimeout(tick, tickMs(p));
  };
  fadeLoops.set(mac, state);
  state.timer = setTimeout(tick, tickMs(preset));
}

function stopFade(mac) {
  const state = fadeLoops.get(mac);
  if (!state) return;
  state.stopped = true;
  clearTimeout(state.timer);
  fadeLoops.delete(mac);
}

// Jump a device running a fade preset back to that preset's configured start point.
function resyncFade(mac) {
  const program = (registry[mac] || {}).program;
  if (!isFadeProgram(program)) return;
  const preset = userPrograms.get(program);
  const state = fadeLoops.get(mac);
  if (state) {
    state.pos = fadeStartPosition(preset);
    state.tremPhase = 0;
    state.chromaPhase = 0;
  } else {
    startFade(mac);
  }
}

// Puts devices on a program. A fade starts its loop. A colour program sends its colour once, and the
// device then holds it until its colour picker, or another program, changes it.
async function switchProgram(macs, program) {
  for (const mac of macs) setDeviceProgram(mac, program);
  const rgb = colourProgramRgb(program);
  if (!rgb) return macs.map((mac) => ({ mac, ok: true }));
  const results = await applyToTargets(macs, colorFrame(rgb.r, rgb.g, rgb.b));
  for (const r of results) if (r.ok) lastSentColor.set(r.mac, rgb);
  return results;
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

// Validators shared by the fade and sweep updates. Each returns the cleaned value or throws a 400.
function checkSpeed(v, field = 'speedSec') {
  const s = Number(v);
  if (!Number.isFinite(s) || s < FADE_SPEED_MIN || s > FADE_SPEED_MAX) {
    throw new HttpError(400, `${field} must be ${FADE_SPEED_MIN}-${FADE_SPEED_MAX}`);
  }
  return s;
}

function checkBrightness(v) {
  const b = Number(v);
  if (!Number.isInteger(b) || b < 0 || b > 100) throw new HttpError(400, 'brightness must be 0-100');
  return b;
}

function parseRgb(v, field) {
  if (!v || typeof v !== 'object') throw new HttpError(400, `${field} must be {r, g, b}`);
  return { r: colorByte(v.r), g: colorByte(v.g), b: colorByte(v.b) };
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
    if (req.method === 'GET' && url.pathname === '/fade-colour.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return fs.createReadStream(path.join(__dirname, 'public', 'fade-colour.js')).pipe(res);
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

    if (req.method === 'POST' && url.pathname === '/api/restart') {
      json(res, 200, { restarting: true });
      setTimeout(() => {
        const { spawn } = require('child_process');
        const child = spawn(
          'systemd-run',
          ['--user', '--quiet', '--timer-property=AccuracySec=100ms', '--on-active=1',
            'systemctl', '--user', 'restart', 'led-server.service'],
          { stdio: 'ignore', detached: true }
        );
        child.on('error', (err) => console.error('restart could not be scheduled:', err.message));
        child.unref();
      }, 300);
      return;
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
        // A new program is a fade, a sweep or a colour. Its name is generated unless one is given.
        const type = body.type === undefined ? 'colorfade' : body.type;
        if (!['color', 'colorfade', 'colorsweep', 'colorcycle'].includes(type)) {
          throw new HttpError(400, 'type must be color, colorfade, colorsweep or colorcycle');
        }
        const name = body.name === undefined ? nextProgramName(type) : validFadeName(body.name);
        if (!name) throw new HttpError(400, 'invalid preset name');
        const fid = newFadeId();
        const fresh =
          type === 'color'
            ? { type, name, rgb: { r: 255, g: 255, b: 255 }, adjustable: true }
            : type === 'colorsweep'
              ? { type, name, ...clampSweepSettings({}), ...clampModulation({}) }
              : type === 'colorcycle'
                ? { type, name, ...clampCycleSettings({}), ...clampModulation({}) }
                : { type, name, ...DEFAULT_FADE_SETTINGS, ...clampModulation({}) };
        userPrograms.set(fid, fresh);
        saveRegistry();
        return json(res, 200, listFades());
      }
    }

    if (resource === 'fades' && id && !action) {
      const preset = userPrograms.get(id);
      if (!preset) throw new HttpError(404, 'unknown fade preset');

      if (req.method === 'DELETE') {
        if (preset.builtin) throw new HttpError(400, 'built-in presets cannot be deleted');
        userPrograms.delete(id);
        for (const mac of Object.keys(registry)) {
          if (registry[mac].program === id) setDeviceProgram(mac, DEFAULT_PROGRAM);
        }
        saveRegistry();
        return json(res, 200, listFades());
      }

      if (req.method === 'POST' && preset.type === 'color') {
        // A colour preset takes a name, a colour and an on/off flag. Fade settings don't apply to it.
        // Built-in presets keep their name. A colour changes only while the preset is adjustable, and the
        // primaries never change.
        if (['startHue', 'speedSec', 'brightness', 'reverse', 'tremolo', 'chroma'].some((k) => body[k] !== undefined)) {
          throw new HttpError(400, 'fade settings and modifiers do not apply to a colour program');
        }
        const next = { ...preset };
        if (body.name !== undefined) {
          if (preset.builtin) throw new HttpError(400, 'built-in presets cannot be renamed');
          const name = validFadeName(body.name);
          if (!name) throw new HttpError(400, 'invalid preset name');
          next.name = name;
        }
        if (body.rgb !== undefined) {
          if (preset.fixed) throw new HttpError(400, 'this built-in preset has a fixed colour');
          if (!preset.adjustable) throw new HttpError(400, 'this preset is not adjustable');
          if (!body.rgb || typeof body.rgb !== 'object') throw new HttpError(400, 'rgb must be {r, g, b}');
          next.rgb = { r: colorByte(body.rgb.r), g: colorByte(body.rgb.g), b: colorByte(body.rgb.b) };
        }
        if (body.enabled !== undefined) {
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false');
          next.enabled = body.enabled;
        }
        if (body.adjustable !== undefined) {
          if (preset.fixed) throw new HttpError(400, 'this built-in preset has a fixed colour');
          if (typeof body.adjustable !== 'boolean') throw new HttpError(400, 'adjustable must be true or false');
          next.adjustable = body.adjustable;
        }
        userPrograms.set(id, next);
        saveRegistry();
        if (body.rgb !== undefined) {
          // Every device running this program takes the new colour straight away.
          const macs = deviceList().filter((d) => d.online && d.program === id).map((d) => d.mac);
          const results = await applyToTargets(macs, colorFrame(next.rgb.r, next.rgb.g, next.rgb.b));
          for (const r of results) if (r.ok) lastSentColor.set(r.mac, next.rgb);
        }
        return json(res, 200, { id, ...next });
      }

      if (req.method === 'POST' && preset.type === 'colorcycle') {
        // An RGB cycle takes a name, an interval and a brightness, plus modifiers. Its colours are fixed.
        if (['speedSec', 'startHue', 'reverse'].some((k) => body[k] !== undefined)) {
          throw new HttpError(400, 'speedSec, start hue and reverse do not apply to an RGB cycle; use intervalSec');
        }
        const next = { ...preset };
        if (body.name !== undefined) {
          const name = validFadeName(body.name);
          if (!name) throw new HttpError(400, 'invalid preset name');
          next.name = name;
        }
        if (body.intervalSec !== undefined) next.intervalSec = checkSpeed(body.intervalSec, 'intervalSec');
        if (body.brightness !== undefined) next.brightness = checkBrightness(body.brightness);
        if (body.tremolo !== undefined) next.tremolo = patchModifier(next.tremolo, body.tremolo, 'tremolo');
        if (body.chroma !== undefined) next.chroma = patchModifier(next.chroma, body.chroma, 'chroma');
        userPrograms.set(id, next);
        saveRegistry();
        return json(res, 200, { id, ...next });
      }

      if (req.method === 'POST' && preset.type === 'colorsweep') {
        // A colour sweep takes a name, two colours, a speed and a brightness. Its colours apply
        // live to every device running it, like its speed and brightness do.
        if (['startHue', 'reverse'].some((k) => body[k] !== undefined)) {
          throw new HttpError(400, 'start hue and reverse do not apply to a colour sweep');
        }
        const next = { ...preset };
        if (body.name !== undefined) {
          const name = validFadeName(body.name);
          if (!name) throw new HttpError(400, 'invalid preset name');
          next.name = name;
        }
        if (body.startRgb !== undefined) next.startRgb = parseRgb(body.startRgb, 'startRgb');
        if (body.endRgb !== undefined) next.endRgb = parseRgb(body.endRgb, 'endRgb');
        if (body.speedSec !== undefined) next.speedSec = checkSpeed(body.speedSec);
        if (body.brightness !== undefined) next.brightness = checkBrightness(body.brightness);
        if (body.tremolo !== undefined) next.tremolo = patchModifier(next.tremolo, body.tremolo, 'tremolo');
        if (body.chroma !== undefined) next.chroma = patchModifier(next.chroma, body.chroma, 'chroma');
        userPrograms.set(id, next);
        saveRegistry();
        return json(res, 200, { id, ...next });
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
        if (body.speedSec !== undefined) next.speedSec = checkSpeed(body.speedSec);
        if (body.brightness !== undefined) next.brightness = checkBrightness(body.brightness);
        if (body.reverse !== undefined) next.reverse = Boolean(body.reverse);
        if (body.tremolo !== undefined) next.tremolo = patchModifier(next.tremolo, body.tremolo, 'tremolo');
        if (body.chroma !== undefined) next.chroma = patchModifier(next.chroma, body.chroma, 'chroma');
        userPrograms.set(id, next);
        saveRegistry();
        return json(res, 200, { id, ...next });
      }
    }

    if (resource === 'fades' && id && action === 'reload' && req.method === 'POST') {
      // The ↻ on a program: applies it again to the reachable devices running it. A colour preset resends
      // its colour to the ones that are on; a fade or sweep starts over from its beginning.
      const preset = userPrograms.get(id);
      if (!preset) throw new HttpError(404, 'unknown program');
      const macs = deviceList().filter((d) => d.online && d.program === id).map((d) => d.mac);
      if (preset.type === 'color') {
        const onMacs = macs.filter((mac) => lastPowerOn.get(mac) !== false);
        const results = await applyToTargets(onMacs, colorFrame(preset.rgb.r, preset.rgb.g, preset.rgb.b));
        for (const r of results) if (r.ok) lastSentColor.set(r.mac, preset.rgb);
        return json(res, 200, results);
      }
      for (const mac of macs) resyncFade(mac);
      return json(res, 200, macs.map((mac) => ({ mac, ok: true })));
    }

    if (resource === 'fades' && id && action === 'power' && req.method === 'POST') {
      // Power for every reachable controller running this preset. Power only: it leaves their
      // programs, group bindings and fade phases alone, same as the master control.
      if (!userPrograms.has(id)) throw new HttpError(404, 'unknown fade preset');
      if (typeof body.on !== 'boolean') throw new HttpError(400, 'on must be true or false');
      const macs = deviceList().filter((d) => d.online && d.program === id).map((d) => d.mac);
      for (const mac of macs) lastPowerOn.set(mac, body.on);
      return json(res, 200, await applyToTargets(macs, powerFrame(body.on), body.on));
    }

    if (resource === 'devices' && id) {
      const mac = normalizeMac(id);
      if (!mac) throw new HttpError(400, 'invalid MAC address');

      if (req.method === 'DELETE' && !action) {
        // Forget this controller: its name, groups, program and any fade loop. Discovery can list
        // it again later if it's still on the network - it comes back as Unassigned.
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        stopFade(mac);
        delete registry[mac];
        directory.delete(mac);
        liveness.delete(mac);
        lastSentColor.delete(mac);
        lastPowerOn.delete(mac);
        saveRegistry();
        return json(res, 200, { mac, removed: true });
      }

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
        // Picking a colour by hand leaves a named colour program (Warm, Daylight, or one of yours).
        if (colourProgramRgb((registry[mac] || {}).program)) setDeviceProgram(mac, DEFAULT_PROGRAM);
        const results = await applyToTargets([mac], colorFrame(r, g, b));
        if (results[0].ok) lastSentColor.set(mac, { r, g, b });
        setDeviceLastGroup(mac, null);
        saveRegistry();
        return json(res, 200, results);
      }

      if (req.method === 'POST' && action === 'program') {
        if (!registry[mac] && !directory.has(mac)) throw new HttpError(404, 'unknown device');
        if (!isValidProgram(body.program)) throw new HttpError(400, 'unknown program');
        await switchProgram([mac], body.program);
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
          await switchProgram([mac], intent.program);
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
        const results = await switchProgram(macs, body.program);
        for (const mac of macs) setDeviceLastGroup(mac, id);
        saveRegistry();
        return json(res, 200, results);
      }

      if (action === 'color') {
        const color = { r: colorByte(body.r), g: colorByte(body.g), b: colorByte(body.b) };
        setGroupIntentColor(id, color);
        // Picking a colour by hand leaves a named colour program (Warm, Daylight, or one of yours).
        if (colourProgramRgb(groupIntentFor(id).program)) setGroupIntentProgram(id, DEFAULT_PROGRAM);
        for (const mac of macs) {
          if (colourProgramRgb((registry[mac] || {}).program)) setDeviceProgram(mac, DEFAULT_PROGRAM);
        }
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
            await switchProgram(macs, intent.program);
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

({ devices: registry, groups: groupsList, title: pageTitle, fades: userPrograms, groupIntent } = loadRegistry());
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
