# LED controller server

Node.js server (Node 18+, no npm dependencies) that discovers Magic Home WiFi LED controllers
on the LAN by MAC address and serves a mobile control page.

## Files

- `server.js` - HTTP server, discovery, per-device command queue
- `public/index.html` - mobile control page
- `devices.json` - registry keyed by MAC (name, groups, last known IP), plus a `__groups__` list of defined group names; edit or use the API

## Run

    LED_TOKEN=choose-a-secret PORT=8080 node server.js

Open `http://<server-ip>:8080` on your phone (same LAN). The page asks for the token once and stores it.
Without `LED_TOKEN`, anyone on the network can control the lights.

The server must be on the same subnet as the controllers, because discovery uses a LAN broadcast.

## API

- `GET /api/devices` - list devices (online state, current IP, model, group membership, program, current colour)
- `POST /api/discover` - rescan now
- `POST /api/devices/:mac/power` with `{"on": true}` or `{"on": false}`
- `POST /api/power` with `{"on": true}` or `{"on": false}` - turn every reachable controller on or off. Power only: group bindings, programs and fade phases are left alone (the per-device and per-group power actions do record what owns the device)
- `POST /api/fades/:id/power` with `{"on": true}` or `{"on": false}` - power every reachable controller running that preset. Power only, like `/api/power`
- `DELETE /api/devices/:mac` - forget a controller: removes its name, groups, program and any running fade. If it's still on the network, discovery lists it again as Unassigned
- `POST /api/devices/:mac/color` with `{"r":255,"g":0,"b":0}`
- `POST /api/devices/:mac` with `{"name":"Desk"}` - rename a device
- `GET /api/groups` - list group names; always starts with the built-in `all`
- `POST /api/groups` with `{"name":"living"}` - define a new group
- `DELETE /api/groups/:group` - delete a group (removes it from every device's membership); `all` can't be deleted
- `POST /api/devices/:mac/groups/:group` / `DELETE /api/devices/:mac/groups/:group` - add/remove a device from a group (a device can belong to several groups)
- `POST /api/groups/:group/power` and `/color` - `all` targets every registered device regardless of membership
- `GET /api/programs` - list the programs in picker order (`id`, `name`, `type`, `enabled`): `color` first, then the built-in colour presets (`warm`, `white`, `daylight`, then the primaries `red`, `green`, `blue`, `magenta`, `cyan`, `yellow`, `orange`, `purple`), then the admin's own colour presets, fades and sweeps. `type` is `color` (a fixed colour), `colorfade` or `colorsweep`. Colour presets also carry `rgb`, `builtin` (true for the built-in ones), `fixed` (true for the primaries) and `adjustable` (whether the colour can be changed from the wheel) and `enabled`; a preset with `enabled: false` is left out of the dropdown
- `POST /api/devices/:mac/program` and `POST /api/groups/:group/program` with `{"program":"<id>"}` - switch what a device (or every device in a group) is running; `<id>` is any id from `/api/programs`. A colour program (`warm`, `white`, `daylight`, or one you made) sends its colour once and the device then holds it; picking a colour by hand switches back to `color`
- `POST /api/groups/:group/sync` - jump every member currently running a fade back to that fade's configured start point
- `GET /api/group-intent` - every group's remembered program/color (what it was last told to do, shared across all browsers)
- `POST /api/devices/:mac/rebind` with `{"group":"garage"}` - apply one group's remembered program/color to just this device, and mark it as the group "owning" this device's state
- `POST /api/devices/:mac/sync` - reset this device's own fade phase (if running one) and break its group binding, without touching power state
- `GET /api/fades` - list user-made programs: `colorfade` programs (`id, type, name, startHue, speedSec, brightness, reverse, tremolo, chroma`), `colorsweep` programs (`id, type, name, startRgb, endRgb, speedSec, brightness, tremolo, chroma`), `colorcycle` programs (`id, type, name, intervalSec, brightness, tremolo, chroma`) and `color` presets (`id, type, name, rgb`). `tremolo` and `chroma` are each `{frequency, depth, slope}`
- `POST /api/fades` with `{"type":"colorfade"|"colorsweep"|"colorcycle"|"color"}` - create a program. `name` is optional: when omitted the server generates one ("Color 2", "Color fade 2", "Color sweep 2", "RGB cycle 2"). Fades start with the defaults (hue 0, 20s/rev, 100% brightness, not reversed); sweeps start red to blue, 20s, 100%; RGB cycles start at a 2s interval, 100%. All start with tremolo and chroma off. Speeds and intervals can be 1 to 600 seconds. Colour presets start white
- `POST /api/fades/:id` - update a program. A fade takes any of `{name, startHue, speedSec, brightness, reverse, tremolo, chroma}`; `startHue` (0-359) only takes effect for devices newly switched onto it or synced, not devices already fading. A sweep takes any of `{name, startRgb:{r,g,b}, endRgb:{r,g,b}, speedSec, brightness, tremolo, chroma}` (`startHue` and `reverse` are refused), and its colours apply live to devices running it. An RGB cycle takes any of `{name, intervalSec, brightness, tremolo, chroma}` (`speedSec`, `startHue` and `reverse` are refused). It steps red, green, blue, red, and so on, holding each colour for `intervalSec`; its colours are fixed. `tremolo` and `chroma` take any of `{frequency (0.05-4 Hz), depth (0-100), slope (0-100)}` and merge into the current values, so `{"tremolo":{"depth":50}}` changes only the depth. A colour preset takes `{name, rgb:{r,g,b}, enabled, adjustable}`. `rgb` pushes the new colour to every online device running it; `enabled` (true or false) decides whether it's offered in the dropdown. It refuses fade settings and modifiers. Built-in presets can't be renamed. `rgb` needs `adjustable` to be true, and the primaries (`fixed`) never change
- `DELETE /api/fades/:id` - delete a user-made program or preset; any device running it switches back to `color`. The built-in presets can't be deleted (400)
- `POST /api/fades/:id/reload` - the ↻ on each program: applies it again to the reachable devices running it. A colour preset resends its colour to those that are on; a fade or sweep starts over from its beginning. Unknown ids get 404
- `POST /api/restart` - restarts the server (the admin's **Server Restart** button). The reply goes out first, then a transient systemd user timer runs `systemctl --user restart led-server.service`

Send the token as `Authorization: Bearer <token>` when `LED_TOKEN` is set.

### Admin mode

The page has an Admin toggle (bottom of the page, next to "Find Controllers"). It's UI-only, backed by
the same shared token everyone has via the invite link below - it just shows/hides the
rename and group-management controls, it doesn't restrict the API. Good enough for a
household; don't rely on it if people outside the family have the token.

### Programs

The dropdown on each device and group lists **Color** (the device's own picker), then two groups:
**Presets** (colour presets) and **Programs** (fades and sweeps).

The page has four sections, in order: **Groups** (always shown, even when the page is collapsed),
**Effects** (the fades and sweeps), **Presets** (the colour presets) and **Devices**. Each one folds
with its own ▾ button, and the choice is remembered in the browser.

The **Presets** section holds the built-in colour presets and any the admin adds. A program is either a **Color fade** (loops around the hue wheel) or a **Color sweep**
(blends between two colours), or an **RGB cycle** (red, green and blue in turn, each held for its interval, for testing and debugging). Adding presets and programs, and renaming or deleting the
ones the admin made, is admin-gated (`+`/rename/delete, same as groups). Anyone can tweak an
existing program's sliders - those are operational, not structural, so they're open to everyone like on/off/color.

Built-in presets are `warm` (about 3200K), `white` (about 4200K) and `daylight` (about 5200K), which
take a new colour from the wheel, and the primaries `red`, `green`, `blue`, `magenta`, `cyan`, `yellow`,
`orange` (255, 120, 0) and `purple` (140, 0, 255), which are fixed. Every preset has an admin-only
**In picker** checkbox: switched off, it's left out of the dropdown, though a device already on it
still shows it. Every preset except the primaries has an admin-only **Adjustable** tick, which turns its wheel on or off. Every program has a ↻ that reloads it on the devices running it.

Each Color fade preset has:
- **Start** - a color picker (with its hue shown as degrees alongside it); the hue is where
  the rotation begins. Shown at full saturation/brightness so the wheel position reads
  clearly regardless of the preset's own brightness setting. Only applied when a device is
  newly switched onto the preset, or on sync (below) - it doesn't retroactively move an
  already-running device.
- **Speed** - seconds per revolution, 1 (fast) to 600/10min (slow). An RGB cycle has an **Interval** (seconds per colour) in the same 1 to 600 range. Applies live to every
  device currently on the preset.
- **Brightness** - applies live, same as Speed.
- **Reverse** - rotates the hue backwards. Two presets with opposite Reverse settings (and
  different Start points) can be used to make two zones chase in opposite directions.

A Color sweep preset has:
- **Start** and **End** - two colour pickers (the same wheel as a device's). The sweep runs from
  Start to End and back, through the colours in between. The blend is done in OKLab, the same
  perceptual space the fade uses, so the steps look even. Start and End apply live to every
  device running it, without restarting its cycle.
- **Speed** - seconds per cycle (Start to End and back to Start), 10 (fast) to 600 (slow).
  Applies live.
- **Brightness** - applies live, same as Speed.
- No Reverse: a sweep always starts at Start and moves toward End.
- A device running a sweep starts at Start when it's first switched on, or on sync.

Both fades and sweeps take two **modifiers**, under a collapsed "Modifiers" section on the card.
Each has the same three knobs:
- **Frequency** - cycles per second, 0.05 to 4 Hz.
- **Depth** - how far the modifier pulls the output from full, 0 to 100%. 0 is off.
- **Slope** - the shape, 0 to 100%. 0 is a smooth sine, which reads as a fade. 100 is a hard square
  wave, which reads as a strobe. Depth and slope together set whether it's a fade or a near-strobe.

The two modifiers are:
- **Tremolo** - modulates brightness. Depth 100 at slope 0 breathes from off to full. Depth 100
  at slope 100 flashes on and off.
- **Chroma** - modulates saturation (how coloured the light is), keeping lightness and hue. Depth
  100 takes the colour down to the grey of the same lightness and back.

A loop sends one frame per tick. Its tick is 200 ms normally and 100 ms while a modifier is on, so
a modifier is sampled only 10 times a second, so above about 2 Hz a strobe gets coarse. With several devices on
modulated programs, each sends about 10 frames a second, one TCP connection per frame.

Multiple devices/groups can run different presets at once, each independently paced -
useful for e.g. a porch fade and a walkway fade offset 180° apart. A device's color picker
is disabled while it's running any fade or sweep preset, since the preset is what's driving the color.

A fade's loop keeps ticking even after the device is turned off - these controllers turn
themselves back on upon receiving *any* color command, so a fade that kept sending frames
regardless of power state would silently undo "Off" every 200ms. The server tracks the
power state it last commanded and pauses sending (without losing the fade's phase) while
it believes the device is off, resuming on the next tick after it's turned back on.

Since every device keeps advancing its own phase once started, devices on the same (or
complementary) presets drift out of their intended relationship over time - whoever was
switched on first is further along. "All" on/off also re-syncs every currently-fading
device back to its own preset's start point.

Turning a group **on** also pushes that group's current program/color to its members
first - otherwise "on" would just show whatever the hardware last happened to have, which
could be left over from a different group's last action (e.g. group B left it orange, then
turning group A on should show group A's color, not that leftover orange).

**A group's displayed program and color are its own remembered intent, not something read
back from its members.** A device can belong to several groups (and always belongs to
`all`), so whichever group (or `all`) last acted on it wins - a device can easily be
running a program a group never told it to run, without that being a bug worth
reconciling. So a group's dropdown just shows whatever you last picked for *that group*,
and when that's a fade, the swatch samples a live color from whichever current member
happens to be running that exact program (not requiring the rest to agree) so it visibly
animates instead of sitting on a stale value. That intent is stored server-side
(`GET /api/group-intent`, set implicitly by `POST /api/groups/:group/program` and `/color`)
so every browser shows the same thing - not just whichever one last touched it.

Because devices drift away from a group's setting this way, every group card has a reapply
button (↻, in the slot that's otherwise its delete button) that re-pushes the group's
remembered program or color onto every current member and, for a fade, re-syncs their
phase too - use it to pull drifted devices back in line without re-picking the setting.
Admin mode swaps that slot to the delete button for named groups instead (`all` always
shows ↻, since it can't be deleted).

Each device also shows a chip per group it could follow - `All` (no checkbox; membership
in it isn't optional) plus every named group (checkbox, admin-only, purely structural
membership). A device is always a member of its checked groups, but is bound to at most
one at a time: whichever group's on/off, color, program, or sync most recently acted on it
is lit (a strong blue fill, not just a subtle background shift, since this is the one thing
telling you which group currently "owns" a device, and faint is easy to miss). Acting on
the device directly instead - its own on/off/color/program - clears the binding; none are
lit then. Click a chip's label (not its checkbox) to re-bind the device to that group's
current setting right now - this works regardless of membership, the same way `all` does.

A device's icon slot (same reserved spot as groups) holds rename in admin mode; otherwise
it's a sync button (↻) - resets the device's own fade phase if it's running one, and
breaks its group binding, without touching power state.

Each preset also shows a color chip at the end of the Start row - same line as the Start
picker, and the same right-edge column every device/group swatch sits in - so "configured
to begin at" and "actually showing right now" are directly comparable, in a position
that's consistent across the whole page. It samples whichever current device happens to be
running that preset - same idea as a group's swatch, just scoped to "running this preset"
instead of "member of this group" - and falls back to the preset's own Start color when
nothing's currently running it, so the chip is never just an empty gap.

Every device/group's program dropdown lists `Color` plus every fade preset grouped under a
"Fade" heading, so they stay visually distinct once there's more than one or two presets.
The page polls every second (skipped while a color picker is open) so a running fade reads
as smoothly animating instead of visibly stepping.

### Adding family phones without typing the token

On startup the server logs an invite link: `http://<lan-ip>:port/?token=<token>`.
Text that link, or paste it into any QR-code generator and let them scan it with their
camera. Opening it once saves the token to that phone's browser and cleans the token out
of the visible URL; after that the page just works like a bookmark/home-screen icon.

## Status

- Power on/off and colour: verified on controller `B4E842B3113C` (AK001-ZJ21412, 192.168.4.93) -
  confirmed by reading back the device's own status reply (see below) after setting both.
- Status query (`0x81 0x8A 0x8B` + checksum, 14-byte reply): byte 2 is power (0x23/0x24,
  matches the power frame), bytes 6/7/8 are current R/G/B, byte 13 is the checksum. Verified
  by round-tripping distinct colours through it on real hardware.
- Other controllers: they won't appear until they're powered and on the network. Rescan after adding them.

## Run as a service (systemd)

Runs well as a **user** service (no root needed) backed by `loginctl enable-linger <user>`
so it starts at boot and survives logout. Create `~/.config/systemd/user/led-server.service`:

    [Unit]
    Description=LED controller server
    After=network-online.target
    Wants=network-online.target

    [Service]
    WorkingDirectory=/home/<you>/src/led-server
    ExecStart=/usr/bin/node server.js
    Environment=PORT=8080
    Environment=LED_TOKEN=choose-a-secret
    Restart=on-failure

    [Install]
    WantedBy=default.target

Then:

    loginctl enable-linger $(whoami)   # once, if not already enabled - check with: loginctl show-user $(whoami)
    systemctl --user daemon-reload
    systemctl --user enable --now led-server

Logs: `journalctl --user -u led-server -f`. Status/restart: `systemctl --user status|restart led-server`.

(A system-wide unit under `/etc/systemd/system/` with `sudo systemctl enable --now` and
`WantedBy=multi-user.target` works too, if you'd rather it run as its own system user.)
