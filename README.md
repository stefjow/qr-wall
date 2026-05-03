# Pinnwand

A small message wall for an apartment building entrance — a screen on the wall shows handwritten-looking notes from neighbors. Anyone scans the QR code on the screen, leaves a message on their phone, and it appears as a paper note pinned to a corkboard. Each note has its own QR code so people can scan it to reply, and replies show up as small taped slips attached to the parent note.

The aesthetic is a noticeboard: cork background, pastel paper notes with masking tape, handwritten-looking display type (Caveat) over a warm serif body (Fraunces). Designed to read at a glance from across a hallway and to feel inviting to neighbors who don't think of themselves as "tech people."

## How it works

- **Display ("the wall")** — a Raspberry Pi 4 wired to an HDMI monitor in the entrance, running Chromium in kiosk mode pointed at the wall page. The wall page authenticates with a secret stored in `localStorage` and periodically asks the server for short-lived tokens that get embedded into every QR code on the screen.
- **Visitor flow** — someone scans a QR. They land on a small form (`/submit` for a fresh thread, `/reply/:id` to reply to an existing note). They write a message; the server checks the wall token attached to the form, accepts the post, broadcasts via Server-Sent Events to all wall displays, and redirects the visitor back to the wall URL.
- **Token mechanics** — wall tokens have a short TTL (3 minutes) and are single-use per IP, so a single QR scan grants exactly one post from one device. After posting, the visitor needs to scan again to leave another note. This both prevents spam and keeps the screen feeling like a physical noticeboard rather than a chat app.
- **Rate limit** — additional belt-and-braces, per-IP: one post every 5 seconds, max 30 per hour.

## Stack

- **Server**: Node 22, Express, better-sqlite3, qrcode. Single file (`server.js`), single SQLite database (`messages.db`).
- **Display**: vanilla HTML/CSS/JS. No build step. Caveat + Fraunces from Google Fonts.
- **Transport**: SSE for live updates from server → wall page.

## Repository layout

```
server.js                  Express server (HTTP API + SSE + QR generation)
public/
  index.html               The wall display + view-only fallback
  submit.html              Form to start a new thread
  reply.html               Form to reply to an existing thread
  admin.html               Admin page (delete messages, requires admin token)
deploy/
  qr-wall.service          Reference systemd unit for the server
  labwc-autostart          Reference Chromium kiosk autostart for the Pi (labwc)
  chromium-no-translate.json   Reference Chromium policy (disables translate UI)
package.json
```

## Local development

```bash
npm install
node server.js
```

Server listens on `0.0.0.0:5105`. On first run it creates `messages.db` and writes a fresh `.admin-token` and `.wall-secret` (chmod 600) into the working directory. Visit `http://localhost:5105/` to see the wall.

To unlock wall mode in the browser (so the corner QR appears and the page can mint tokens), open the URL with `?wall=<secret>` once. The secret is stored in `localStorage` and the URL is rewritten clean. Subsequent loads pick the secret up from there.

```
http://localhost:5105/?wall=$(cat .wall-secret)
```

## Deployment

### Server

Reference systemd unit at `deploy/qr-wall.service`. Adjust `User`, `Group`, `WorkingDirectory`, and `ExecStart` (Node binary path) to your environment. Then:

```bash
sudo cp deploy/qr-wall.service /etc/systemd/system/qr-wall.service
sudo systemctl daemon-reload
sudo systemctl enable --now qr-wall
```

The server runs on port 5105 by default. Front it with nginx (or whatever) for HTTPS at your domain.

Useful operations:

```bash
sudo systemctl restart qr-wall      # after code changes
sudo systemctl status qr-wall       # health check
journalctl -u qr-wall -f            # live logs
```

### Display (Raspberry Pi 4 kiosk)

A Pi 4 with Raspberry Pi OS Bookworm (with desktop, labwc compositor) makes a clean kiosk:

1. Flash Raspberry Pi OS with the imager. Pre-configure wifi, SSH, hostname, and an autologin user.
2. After first boot:
   ```bash
   sudo apt update && sudo apt full-upgrade -y
   sudo apt install -y chromium-browser wtype
   sudo raspi-config           # System Options → Desktop Autologin
                               # Display Options → Screen Blanking → No
   ```
3. **Suppress the translate UI** (Chromium pops it on `<html lang="de">` pages):
   ```bash
   sudo mkdir -p /etc/chromium/policies/managed
   sudo cp deploy/chromium-no-translate.json /etc/chromium/policies/managed/no_translate.json
   ```
4. **Hide the cursor**: labwc has a native `HideCursor` action; we bind it to a chord and fake-press the chord at startup. Copy the system `rc.xml` and add the keybind:
   ```bash
   mkdir -p ~/.config/labwc
   cp /etc/xdg/labwc-pi/rc.xml ~/.config/labwc/rc.xml
   sed -i 's|</keyboard>|  <keybind key="A-W-h"><action name="HideCursor"/></keybind>\n</keyboard>|' ~/.config/labwc/rc.xml
   ```
   (Adjust the path if your image stores the default elsewhere.)
5. **Autostart Chromium in kiosk mode with a watchdog loop.** Take `deploy/labwc-autostart`, replace `YOUR.HOST` and `YOUR_WALL_SECRET`, save it as `~/.config/labwc/autostart`, and `chmod +x` it. The `while true` loop relaunches Chromium 5 seconds after any crash.
6. Reboot. Chromium opens fullscreen on the wall URL and stays there.

The wall page also schedules a **nightly browser reload around 4 AM** (with ~1 minute of jitter) to flush long-running browser state. Combined with the Chromium watchdog and the `Restart=always` on the server unit, the entire stack self-heals from any common failure.

## Operating

### Secrets

Two secrets are auto-generated on first server start (chmod 600):

- `.wall-secret` — authorizes a browser as a wall display, used to mint short-lived per-scan tokens. Safe to share with all your physical displays; **don't put it in screenshots or commits**.
- `.admin-token` — authorizes the admin page and admin API (delete messages, clear all). Keep private.

Both can be overridden via env vars (`WALL_SECRET`, `ADMIN_TOKEN`) if you'd rather manage them externally.

### Admin

```
https://your.host/admin?token=<admin-token>
```

The admin page lists messages and lets you delete individual messages or clear the entire wall. Deleting a thread root deletes all of its replies.

### Backups

The whole system state is in `messages.db` (with WAL files). Either back it up while the server is running (SQLite + WAL is consistent if you copy the `.db`, `-shm`, `-wal` together; or use `sqlite3 messages.db ".backup target.db"`) or stop the server and copy.

## Customization

The most likely things you'll want to change:

- **Address card** in `public/index.html` — the bottom-left "Pinnwand / Argentinierstraße 50" markup. Replace with your building name or street.
- **Wall instructions** — the H1 inside `.stage h1` and the corner QR card heading.
- **Paper palette** — the `NOTE_PALETTE` array in `public/index.html` defines the seven pastel paper colors and matching tape colors. Add or swap entries to taste.
- **Maximum threads** and **maximum replies visible** — `MAX_THREADS` (default 10) and `MAX_REPLIES_VISIBLE` (default 5) constants in the wall page script.
- **Token TTL / rate limits** — constants near the top of `server.js`.

## License

No license file included. Add one if you intend to make the repository public-friendly.
