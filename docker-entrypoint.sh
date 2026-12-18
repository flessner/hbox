#!/bin/bash
set -u

home=/home/hbox
for name in $(compgen -e); do
  [[ $name == HBOX_* ]] || continue
  case $name in
    HBOX_IDLE)
      [[ ${!name} =~ ^[0-9]+$ ]] || { echo "hbox: $name is '${!name}', not a number of seconds" >&2; exit 1; } ;;
    HBOX_SSH_PORT)
      [[ ${!name} =~ ^[0-9]+$ ]] || { echo "hbox: $name is '${!name}', not a port" >&2; exit 1; } ;;
    HBOX_DISABLE_MEMORY|HBOX_CONSOLE)
      [[ ${!name} =~ ^[01]?$ ]] || { echo "hbox: $name is '${!name}', not 0 or 1" >&2; exit 1; } ;;
    HBOX_SSH_KEY|HBOX_SKILL|HBOX_RUN|HBOX_CONSOLE_PASSWORD) ;;
    *) echo "hbox: $name is not a variable hbox knows" >&2; exit 1 ;;
  esac
done

[ "${HBOX_CONSOLE:-}" = 1 ] && [ -z "${HBOX_CONSOLE_PASSWORD:-}" ] && { echo "hbox: HBOX_CONSOLE is 1, and HBOX_CONSOLE_PASSWORD is not set" >&2; exit 1; }
# Only the console gets its password: not the box's environment, and not herdr's terminals.
unset console_password
console_password=${HBOX_CONSOLE_PASSWORD:-}
unset HBOX_CONSOLE_PASSWORD

[[ ${CODEX_DISABLE_ASYNC_QUESTIONS:-} =~ ^[01]?$ ]] || { echo "hbox: CODEX_DISABLE_ASYNC_QUESTIONS is '$CODEX_DISABLE_ASYNC_QUESTIONS', not 0 or 1" >&2; exit 1; }
enabled=(true false)

[ -n "${HBOX_DISABLE_MEMORY:-}" ] && export CLAUDE_CODE_DISABLE_AUTO_MEMORY="${CLAUDE_CODE_DISABLE_AUTO_MEMORY:-$HBOX_DISABLE_MEMORY}"

codex_config=$(
  [ -n "${HBOX_DISABLE_MEMORY:-}" ] && printf '[features]\nmemories = %s\n' "${enabled[$HBOX_DISABLE_MEMORY]}"
  [ -n "${CODEX_DISABLE_ASYNC_QUESTIONS:-}" ] && printf '[tools.experimental_request_user_input]\nenabled = %s\n' "${enabled[$CODEX_DISABLE_ASYNC_QUESTIONS]}"
)
[ -n "$codex_config" ] && mkdir -p /etc/codex && echo "$codex_config" > /etc/codex/config.toml

hbox_path=$home/.local/bin:$PATH
{
  for name in $(compgen -e); do
    case $name in HOME|PATH|PWD|SHLVL|TERM|USER|LOGNAME|SHELL|MAIL|_|cgroup_enable) continue ;; esac
    [[ ${!name} == *$'\n'* ]] || echo "$name=${!name}"
  done
  echo "PATH=$hbox_path"
  echo "NPM_CONFIG_PREFIX=$home/.local"
} >> /etc/environment

as_hbox() { (cd "$home" && runuser -u hbox -- env HOME="$home" PATH="$hbox_path" NPM_CONFIG_PREFIX="$home/.local" "$@"); }

[ "$(stat -c %U "$home")" = hbox ] || chown -R hbox:hbox "$home"

as_hbox bash -c 'if [ -x ~/.local/bin/herdr ]; then herdr update; else curl -fsSL https://herdr.dev/install.sh | sh; fi'
as_hbox bash -c '[ -e ~/.local/bin/claude ] || curl -fsSL https://claude.ai/install.sh | bash'
as_hbox mkdir -p "$home/.claude"
as_hbox herdr integration install claude >/dev/null 2>&1
[ -f /etc/hbox/AGENTS.md ] && as_hbox ln -sfT /etc/hbox/AGENTS.md "$home/.claude/CLAUDE.md"
as_hbox npm install -g @openai/codex@latest
as_hbox mkdir -p "$home/.codex"
as_hbox herdr integration install codex >/dev/null 2>&1
[ -f /etc/hbox/AGENTS.md ] && as_hbox ln -sfT /etc/hbox/AGENTS.md "$home/.codex/AGENTS.md"
as_hbox bash -c '[ -e ~/.local/bin/agy ] || curl -fsSL https://antigravity.google/cli/install.sh | bash'
as_hbox mkdir -p "$home/.gemini/config"
as_hbox herdr integration install antigravity-cli >/dev/null 2>&1
[ -f /etc/hbox/AGENTS.md ] && as_hbox ln -sfT /etc/hbox/AGENTS.md "$home/.gemini/config/AGENTS.md"
[ -n "${HBOX_DISABLE_MEMORY:-}" ] && as_hbox bash -c '
  config=~/.gemini/config/config.json
  [ -s $config ] || echo "{}" > $config
  merged=$(jq ".userSettings.nativeMemoryEnabled = $1" $config) && echo "$merged" > $config
' _ "${enabled[$HBOX_DISABLE_MEMORY]}"

as_hbox rm -rf "$home/.agents/skills" "$home/.agents/.skill-lock.json" "$home/.claude/skills" "$home/.gemini/config/skills"
read -ra sources <<< "${HBOX_SKILL:-}"
[ -d /etc/hbox/skills ] && sources+=(/etc/hbox/skills)
for entry in "${sources[@]}"; do
  source=$entry
  names=('*')
  if [[ ${entry##*/} == *@?* ]]; then
    source=${entry%@*}
    IFS=, read -ra names <<< "${entry##*@}"
  fi
  as_hbox npx -y skills add "${source/#\~/$home}" -g -y -s "${names[@]}" -a claude-code codex antigravity-cli
done

as_hbox setsid herdr server </dev/null >/dev/null 2>&1 &
if [ "${HBOX_CONSOLE:-}" = 1 ]; then
  as_hbox mkdir -p "$home/.local/state/hbox"
  HBOX_CONSOLE_PASSWORD=$console_password as_hbox bash -c 'exec node /usr/local/lib/hbox/console.mjs > ~/.local/state/hbox/console.log 2>&1' &
fi
stop() { as_hbox timeout 10 herdr server stop >/dev/null 2>&1; exit 0; }
trap stop TERM INT

ssh_port=$(( 10#${HBOX_SSH_PORT:-22} ))
if [ -n "${HBOX_SSH_KEY:-}" ]; then
  host_key=$home/.ssh/ssh_host_ed25519_key
  as_hbox mkdir -p "$home/.ssh"
  chmod 700 "$home/.ssh"
  [ -f "$host_key" ] || as_hbox ssh-keygen -q -t ed25519 -N '' -f "$host_key"
  if [[ $HBOX_SSH_KEY == https://* ]]; then
    keys=(-o AuthorizedKeysFile=none -o AuthorizedKeysCommandUser=nobody
      -o "AuthorizedKeysCommand=/usr/bin/curl -fsSL --max-time 10 $HBOX_SSH_KEY")
  else
    echo "$HBOX_SSH_KEY" > /etc/ssh/authorized_keys
    keys=(-o AuthorizedKeysFile=/etc/ssh/authorized_keys)
  fi
  mkdir -p /run/sshd
  /usr/sbin/sshd -p "$ssh_port" -h "$host_key" -o AllowUsers=hbox -o PermitRootLogin=no \
    -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o ClientAliveInterval=60 "${keys[@]}"
fi

if [ -n "${HBOX_RUN:-}" ]; then
  for _ in $(seq 30); do as_hbox herdr workspace list >/dev/null 2>&1 && break; sleep 1; done
  as_hbox mkdir -p "$home/.local/state/hbox"
  as_hbox bash -c "exec > ~/.local/state/hbox/run.log 2>&1; $HBOX_RUN" &
fi

idle=$(( 10#${HBOX_IDLE:-0} ))
if [ "$idle" -eq 0 ]; then
  while :; do sleep 3600 & wait $!; done
fi

idle_since=$(date +%s)
while :; do
  sleep 10 & wait $!
  working=$(as_hbox timeout 10 herdr agent list 2>/dev/null | jq '[.result.agents[] | select(.agent_status == "working")] | length' 2>/dev/null)
  connections=$(ss -Htn state established "( sport = :$ssh_port or sport = :22 or sport = :8080 )" | wc -l)
  if [ "$connections" -gt 0 ] || [ "${working:-1}" -gt 0 ]; then
    idle_since=$(date +%s)
  elif [ $(( $(date +%s) - idle_since )) -ge "$idle" ]; then
    stop
  fi
done
