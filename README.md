# flessner/hbox

A herdr box as an image, `ghcr.io/flessner/hbox`, with `/home/hbox` on a volume.

## Variables

- `HBOX_CLAUDE`, `HBOX_CODEX`, `HBOX_AGY`: `1` installs that harness, `0` removes it.
- `HBOX_SSH_KEY`: public keys, or a URL serving them, for SSH as `hbox`.
- `HBOX_SSH_PORT`: the port SSH listens on, 22 by default.
- `HBOX_SKILL`: skill sources, as `npx skills add` takes them.
- `HBOX_RUN`: a command run on every boot.
- `HBOX_IDLE`: seconds without a connection or a working agent before the box
  stops, `0` never.

`/etc/hbox/AGENTS.md` and `/etc/hbox/skills/` are a box's instructions and skills.
