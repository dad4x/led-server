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
- `POST /api/devices/:mac/color` with `{"r":255,"g":0,"b":0}`
- `POST /api/devices/:mac` with `{"name":"Desk"}` - rename a device
- `GET /api/groups` - list group names; always starts with the built-in `all`
- `POST /api/groups` with `{"name":"living"}` - define a new group
- `DELETE /api/groups/:group` - delete a group (removes it from every device's membership); `all` can't be deleted
- `POST /api/devices/:mac/groups/:group` / `DELETE /api/devices/:mac/groups/:group` - add/remove a device from a group (a device can belong to several groups)
- `POST /api/groups/:group/power` and `/color` - `all` targets every registered device regardless of membership
- `GET /api/programs` - list available programs for the dropdown: `color` plus every fade preset (`id`, `name`)
- `POST /api/devices/:mac/program` and `POST /api/groups/:group/program` with `{"program":"<id>"}` - switch what a device (or every device in a group) is running; `<id>` is `color` or a fade preset's id
- `POST /api/groups/:group/sync` - jump every member currently running a fade back to that fade's configured start point
- `GET /api/fades` - list fade presets (`id, name, startHue, speedSec, brightness, reverse`)
- `POST /api/fades` with `{"name":"Porch fade"}` - create a new preset (defaults: hue 0, 5s/rev, 100% brightness, not reversed)
- `POST /api/fades/:id` with any of `{name, startHue, speedSec, brightness, reverse}` - update a preset; `startHue` (0-359) only takes effect for devices newly switched onto it or synced, not devices already fading
- `DELETE /api/fades/:id` - delete a preset; any device running it switches back to `color`

Send the token as `Authorization: Bearer <token>` when `LED_TOKEN` is set.

### Admin mode

The page has an Admin toggle (bottom of the page, next to Rescan). It's UI-only, backed by
the same shared token everyone has via the invite link below - it just shows/hides the
rename and group-management controls, it doesn't restrict the API. Good enough for a
household; don't rely on it if people outside the family have the token.

### Programs

Each device runs one program: `color` (static, controlled by its color picker) or one of
the named fade presets in the Programs section (above Devices). Anyone can create presets
(admin-gated `+`/rename/delete in the UI, same as groups) and tweak an existing preset's
sliders - those are operational, not structural, so they're open to everyone like on/off/color.

Each preset has:
- **Start** - a color picker; its hue is where the rotation begins. Shown at full
  saturation/brightness so the wheel position reads clearly regardless of the preset's own
  brightness setting. Only applied when a device is newly switched onto the preset, or on
  sync (below) - it doesn't retroactively move an already-running device.
- **Speed** - seconds per revolution, 1 (fast) to 10 (slow). Applies live to every device
  currently on the preset.
- **Brightness** - applies live, same as Speed.
- **Reverse** - rotates the hue backwards. Two presets with opposite Reverse settings (and
  different Start points) can be used to make two zones chase in opposite directions.

Multiple devices/groups can run different presets at once, each independently paced -
useful for e.g. a porch fade and a walkway fade offset 180° apart. A device's color picker
is disabled while it's running any fade preset, since the fade is what's driving the color.

Since every device keeps advancing its own phase once started, devices on the same (or
complementary) presets drift out of their intended relationship over time - whoever was
switched on first is further along. "All" on/off also re-syncs every currently-fading
device back to its own preset's start point, and the `all` group card has a dedicated sync
button (↻, in the slot that would otherwise be its delete button, since `all` can't be
deleted) for re-aligning without a power cycle.

The color swatches (for both devices and the `all`/named groups) try to show what the
light is actually doing right now: the server asks the controller for its live color
(falling back to the last color it sent if the query fails or the device is offline), and
the page polls for updates every few seconds without stomping on a swatch you currently
have open. A group's swatch only lights up when every member currently agrees on one
color - unsurprising, but worth flagging: **a device that's a member of more than one
group, with those groups set to different colors, has one real color and no good way for
a group swatch to represent "which group's setting is it following right now" - this is a
known rough edge, not yet resolved.**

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
- Known rough edge: a device in multiple groups with those groups set to different colors has
  one real color but no single group "owns" showing it - see Programs above.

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
