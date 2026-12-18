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
- `HBOX_CONSOLE`: `1` serves the console on port 8080: the box's herdr
  workspaces in a browser, with a terminal into each of them and their files.
- `HBOX_CONSOLE_PASSWORD`: the console's password, which it needs. It is kept
  out of the box's environment and herdr's terminals.

`/etc/hbox/AGENTS.md` and `/etc/hbox/skills/` are a box's instructions and skills.
