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

- `GET /api/devices` - list devices (online state, current IP, model, group membership)
- `POST /api/discover` - rescan now
- `POST /api/devices/:mac/power` with `{"on": true}` or `{"on": false}`
- `POST /api/devices/:mac/color` with `{"r":255,"g":0,"b":0}`
- `POST /api/devices/:mac` with `{"name":"Desk"}` - rename a device
- `GET /api/groups` - list group names; always starts with the built-in `all`
- `POST /api/groups` with `{"name":"living"}` - define a new group
- `DELETE /api/groups/:group` - delete a group (removes it from every device's membership); `all` can't be deleted
- `POST /api/devices/:mac/groups/:group` / `DELETE /api/devices/:mac/groups/:group` - add/remove a device from a group (a device can belong to several groups)
- `POST /api/groups/:group/power` and `/color` - `all` targets every registered device regardless of membership

Send the token as `Authorization: Bearer <token>` when `LED_TOKEN` is set.

### Admin mode

The page has an Admin toggle (top right). It's UI-only, backed by the same shared token
everyone has via the invite link below - it just shows/hides the rename button and group
management controls, it doesn't restrict the API. Good enough for a household; don't rely
on it if people outside the family have the token.

### Adding family phones without typing the token

On startup the server logs an invite link: `http://<lan-ip>:port/?token=<token>`.
Text that link, or paste it into any QR-code generator and let them scan it with their
camera. Opening it once saves the token to that phone's browser and cleans the token out
of the visible URL; after that the page just works like a bookmark/home-screen icon.

## Status

- Power on/off: verified on controller `B4E842B3113C` (AK001-ZJ21412, 192.168.4.93).
- Colour: the byte layout (`0x31 r g b w 0x00 0xF0 0x0F` plus checksum) is not yet verified. Test it on the device before relying on it.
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
