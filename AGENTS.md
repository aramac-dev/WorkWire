# WorkWire agent identity rules

Read [docs/AGENT-OPERATIONS.md](docs/AGENT-OPERATIONS.md) completely before
operating either machine. It is the canonical fleet contract.

## Physical-machine identity (mandatory)

- The workspace `/home/hinoki/WorkWire` and the active local shell are on the
  physical machine **HINOKI**.
- **Sakura is a separate physical Dell OptiPlex 990 reached over the LAN.** A
  request mentioning "Sakura", "Sakura's disk", or "the secondary disk on
  Sakura" is remote work on that machine. It never means a local HINOKI disk,
  `/mnt/sakura`, or a similarly named local directory unless the user explicitly
  says that a verified Sakura network share has already been mounted there.
- Identify physical machines by stable hardware/service identity. Sakura's NIC
  MAC is `18:03:73:2e:3f:42`. Its IP address, operating system, hostname, boot
  environment, and recovery-agent session may change.
- Before any disk or partition operation, prove both the physical host and the
  target disk from live remote inventory. Never infer that a disk is absent
  from HINOKI's local `lsblk` when the request names Sakura.
- Sakura is dual-boot and may appear as Windows, Fedora, or a PXE/recovery Linux
  environment with a transient hostname such as `debian`. Those observations do
  not change its physical identity.
- Never select or write Sakura's Windows partition when the user specifies its
  secondary/non-Windows disk. Record filesystem, label, UUID, size, model,
  serial, and mount state before creating data there.


## Shared storage (owner, 2026-12-13)

Sakura's `D:\WorkWire-Data` is mounted on HINOKI at `/mnt/workwire-data` over SMB3 on the wired LAN
(fstab automount, no mirroring; Sakura sees the same files at `D:\WorkWire-Data`). General-purpose shared disk: use it for
anything both machines need or that is bulky and not latency-sensitive; keep active source, toolchains and caches local. Details, speed and rules: `~/ΛRΛMΛC/registry/disks.toml`.

## Sakura desktop without its own mouse (2026-12-17)

Sakura has no physical mouse or keyboard; HINOKI's drive it through WorkWire, and Windows hides
the pointer when no mouse is present. Fixed: `EnableCursorSuppression=0`
(HKLM Policies\System) and Mouse Keys on for user `SAKURA\Sakura` (forces the pointer to show).
Windows 11 is blocked: WindowsUpdate policy `TargetReleaseVersion=1`, `Windows 10`, `22H2`;
SCOOBE and "get ready" prompts are off (CloudContent policy, UserProfileEngagement,
ContentDeliveryManager). Per-user changes need a job in the user's session: a scheduled task
with principal `SAKURA\Sakura`, LogonType Interactive, removed afterwards. Fix Sakura desktop
problems this way yourself; never hand them back to the owner.

## Sakura off is still ours (owner, 2026-12-24)

`hk-pair wake` turns Sakura on from full shutdown, hibernation or sleep and waits until it answers; `hk-pair exec`, `ps`
and `hash` do it by themselves. Turned on by agents it works with its display off, as if it were off, until someone uses its
mouse or keyboard. Leave it on for the next agent. `hk-pair off` shuts it down when nobody is using it. A shutdown is the
normal way off for people too. How and why: "Power" in `docs/AGENT-OPERATIONS.md`.

## Links: keyboard, mouse, clipboard, audio and volume (owner, 2026-12-21)

Everything HINOKI and Sakura share belongs to WorkWire; a new kind of link goes here, never into a separate project. Source
and behavior: `links/README.md` (Rust). State and install: `ww links [install|restart]` (`hk-pair links` is the same); `hk-pair status`
includes `links`. HINOKI units: `workwire-input`, `workwire-audio`. Sakura tasks: `WorkWire Input`, `WorkWire Audio`.
Restarting `workwire-input` drops the shared keyboard for a moment: do it only while the pointer is on HINOKI.
Build output never goes inside this checkout, because the mirror would copy it to Sakura.
