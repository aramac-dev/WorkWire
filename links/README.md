# WorkWire links

Keyboard, mouse, clipboard, audio and volume shared by the two paired PCs. Part of WorkWire: `ww links`.

Shares HINOKI's keyboard, mouse and audio with Sakura (the Windows PC to its left) over the 30 cm direct cable.
It works like Synergy or a KVM switch.

## Use
- To switch, push the pointer off HINOKI's left edge or Sakura's right edge. Cross by moving 100 raw mouse counts outward, or by pushing steadily for 400 ms. Scroll Lock also switches.
- Finish a drag or release held keys before crossing. Only outward movement counts. Reversing or pausing for over 200 ms resets the push. A 150 ms pause after crossing prevents an immediate bounce back.
- Both PCs check the input link every 400 ms. A closed connection releases control immediately. After two seconds of silence, HINOKI takes control back and Sakura releases held keys and buttons. Unplugging a device also returns control to HINOKI.
- Sakura has no mouse of its own. Mouse Keys stays on so Windows draws its pointer, and `workwire-input-agent` swaps every system cursor for a transparent one while HINOKI has control, then reloads the cursor scheme when control crosses to Sakura. HINOKI's pointer hides too: the GNOME Shell extension in `gnome-extension/` (`workwire-pointer@aramac.dev`, linked into `~/.local/share/gnome-shell/extensions`) inhibits cursor visibility in the compositor while Sakura has control, so no app reloads its cursors, and it shows the pointer again if `workwire-input` leaves the session bus. The same extension keeps GNOME's yellow "screen shared" pill off when the pointer crosses: Mutter reports the edge (an InputCapture session, no picture) as remote access. Real screen sharing and recording still show it. A new or changed extension loads at the next login. Write `off` to `~/.config/workwire/links/hide_cursor` to disable.
- Num Lock and Caps Lock are shared, and the keyboard LEDs show the real state. Ctrl+Alt+Del works on Sakura.
- Sound from both PCs comes out of whichever PC has the speaker. `workwire-audio` reads HINOKI's "Line Out Jack" every second:
  - Plugged into HINOKI: the default output becomes HINOKI's own card, and Sakura's sound (WASAPI loopback of its default output) is streamed back and played here.
  - Not plugged into HINOKI: the default output becomes "Sakura Speakers", which plays through Sakura mixed with Sakura's own sound.
- Both PCs share one volume and one mute. Changing either PC's volume (slider, keys or an app) changes the other's in under 0.2 s,
  whichever PC has the speaker. HINOKI holds the level: both sides exchange `VOL` packets (`src/volume.rs`) on UDP 4871, and HINOKI
  repeats its level every second. Only the PC with the speaker applies it to the sound: HINOKI captures Sakura's sound before Sakura's
  volume, and the `sakura_speakers` sink has `monitor.channel-volumes = false`. Boost above 100 % on HINOKI shows as 100 % on Sakura.
- Turned on by agents, Sakura keeps its display off until someone uses it: HINOKI sends `DARK` instead of `AWAKE` while `~/.local/state/workwire/sakura-dark` exists, and Sakura answers `USED` after any input (`src/dark.rs`).
- Sakura's display follows HINOKI. `workwire-audio` sends `AWAKE` every second, and `workwire-audio-agent` holds a Windows display request while they arrive. When logind announces a shutdown or sleep, HINOKI sends `OFF` and Sakura's display goes off at once. If HINOKI just disappears (crash, power cut), it goes off after 10 s unless Sakura is in use. Input turns it back on, and the normal timeout (15 min) then applies. Only the display goes off, Sakura keeps running. To check, run `powercfg /requests` on Sakura.
- HINOKI sends newly copied text to Sakura when you switch. Sakura sends text back when you copy there while connected. Line endings are converted, and text is capped at 8 MB.
  On HINOKI this uses Xwayland's X11 CLIPBOARD selection (x11rb + XFixes). Mutter bridges it to Wayland apps both ways,
  so there is no RemoteDesktop session and no GNOME "screen shared" pill. To turn sharing off, write `off` to `~/.config/workwire/links/clipboard`.
- Files and folders can be copied and pasted between Files (Nautilus) and Explorer.
  - From HINOKI: they are uploaded in the background when you cross to Sakura, then placed on Sakura's clipboard.
  - From Sakura: they are downloaded as soon as you copy them in Explorer. A final clipboard check can finish after the pointer returns to HINOKI, so a slow application won't hold up the switch.
    The agent runs as SYSTEM, and to SYSTEM the clipboard of an OLE source (Explorer, Office, browsers) shows only the "DataObject" format.
    So on each Sakura copy the agent starts `workwire-input-agent.exe clipread` with the signed-in user's token (WTSQueryUserToken) and reads the files or text over a pipe.
    This is why the exe grants Users read and execute. Every clipboard event is logged to `agent.log`.
  - Test the HINOKI half with `WORKWIRE_CLIP_FILES=/path/a:/path/b workwire-input --clip-test`, which offers those files for 20 s.
  - Transfers use TCP 4872, with a 20 GB cap per copy. Each machine keeps only the last 3 copies, in `~/.cache/workwire/clip` on HINOKI and `C:\ProgramData\WorkWire\clip` on Sakura.
  - Dragging across the edge isn't possible, because GNOME on Wayland doesn't expose drags to other programs.
- WorkWire uses keyboards and mice under `/dev/input/by-id`, including companion USB keyboard interfaces labeled Consumer Control for media keys. A newly plugged device is picked up within 2 s.

## Parts
| Machine | Piece | Runs as |
|---|---|---|
| HINOKI | `workwire-input` (evdev grab, Mutter InputCapture edge, uinput lock sync) | user unit `workwire-input.service` |
| HINOKI | `workwire-audio` (jack watcher; pw-record of `sakura_speakers` or pw-play of Sakura's sound, UDP 4871) | user unit `workwire-audio.service` |
| HINOKI | null sink `sakura_speakers` | `~/.config/pipewire/pipewire.conf.d/50-sakura-speakers.conf` |
| Sakura | `C:\ProgramData\WorkWire\links\workwire-input-agent.exe` (SYSTEM supervisor that starts an agent in the console session, TCP 4870, SendInput) | task `WorkWire Input` (at boot) |
| Sakura | `C:\ProgramData\WorkWire\links\workwire-audio-agent.exe` (cpal/WASAPI, about 40 ms adaptive buffer; sends loopback while HINOKI asks with `WANT`) | task `WorkWire Audio` (at logon) |

## Settings
- HINOKI `~/.config/workwire/links/`:
  - `token`: shared with Sakura's `token`.
  - `side`: `left`.
  - `push`: 100.
  - `clipboard`: absent means on; `off` disables sharing.
  - `push_ms`: 400.
  - `return_dy`: 54 px, the downward shift when landing back on HINOKI.
- Sakura `C:\ProgramData\WorkWire\links\ymap`: `250 1233`. HINOKI's top maps to Sakura y=250, and HINOKI's full height spans 1233 of Sakura's pixels.
- Logs: `journalctl --user -u workwire-input -u workwire-audio`, and `C:\ProgramData\WorkWire\links\*.log` on Sakura.

## Checks and updates

Run `workwire-input --check` on HINOKI to verify the input and clipboard endpoints on Sakura. It reads the pointer position without moving it, taking control or changing either clipboard. The timings include connection setup. Audio travels separately over UDP. The sender keeps 100 ms of silence after a sound so short alerts can drain through the playback buffer.

Run `cargo test --release --bin workwire-input --bin workwire-audio` for local checks.

Install the Windows receiver first. The updated Linux sender expects heartbeat replies on TCP 4870 and sends text and files in the background over TCP 4872. Apply updates while control is on HINOKI and no file copy is running.

## Build and install
`ww links` shows the state of every link. `ww links install` builds both sides, installs Sakura's receivers first, then
HINOKI's programs, units and sink, and restarts only what changed. `ww links restart` restarts HINOKI's two units.
Build output goes to `~/.cache/workwire-links/target` (`.cargo/config.toml`), never into this mirrored checkout.
