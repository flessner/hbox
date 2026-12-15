# flessner/hbox

A herdr box as an image, `ghcr.io/flessner/hbox`, with `/home/hbox` on a volume.

## Variables

- `HBOX_SSH_KEY`: public keys, or a URL serving them, for SSH as `hbox`.
- `HBOX_SSH_PORT`: the port SSH listens on, 22 by default.
- `HBOX_SKILL`: skill sources, as `npx skills add` takes them.
- `HBOX_DISABLE_MEMORY`: `1` turns memory off in Claude, Codex and Antigravity, `0`
  turns it on, unset leaves each as it is.
- `CODEX_DISABLE_ASYNC_QUESTIONS`: `1` takes away the tool Codex asks questions with
  while it works, `0` gives it back, 1 by default.
- `HBOX_RUN`: a command run on every boot.
- `HBOX_IDLE`: seconds without a connection or a working agent before the box
  stops, `0` never.

`/etc/hbox/AGENTS.md` and `/etc/hbox/skills/` are a box's instructions and skills.
