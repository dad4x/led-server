# LED controller server

Node.js server (Node 18+, no npm dependencies) that discovers Magic Home WiFi LED controllers
on the LAN by MAC address and serves a mobile control page.

## Files

- `server.js` - HTTP server, discovery, per-device command queue
- `public/index.html` - mobile control page
- `devices.json` - registry keyed by MAC (name, group, last known IP); edit or use the API to add devices

## Run

    LED_TOKEN=choose-a-secret PORT=8080 node server.js

Open `http://<server-ip>:8080` on your phone (same LAN). The page asks for the token once and stores it.
Without `LED_TOKEN`, anyone on the network can control the lights.

The server must be on the same subnet as the controllers, because discovery uses a LAN broadcast.

## API

- `GET /api/devices` - list devices (online state, current IP, model)
- `POST /api/discover` - rescan now
- `POST /api/devices/:mac/power` with `{"on": true}` or `{"on": false}`
- `POST /api/devices/:mac/color` with `{"r":255,"g":0,"b":0}`
- `POST /api/devices/:mac` with `{"name":"Desk","group":"living"}` - name or group a device
- `POST /api/groups/:group/power` and `/color` - `all` targets every registered device

Send the token as `Authorization: Bearer <token>` when `LED_TOKEN` is set.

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

Create `/etc/systemd/system/led-server.service`:

    [Unit]
    Description=LED controller server
    After=network-online.target
    Wants=network-online.target

    [Service]
    WorkingDirectory=/opt/led-server
    ExecStart=/usr/bin/node server.js
    Environment=PORT=8080
    Environment=LED_TOKEN=choose-a-secret
    Restart=on-failure

    [Install]
    WantedBy=multi-user.target

Then `sudo systemctl daemon-reload && sudo systemctl enable --now led-server`.
