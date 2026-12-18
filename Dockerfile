FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server sudo git curl jq iproute2 ca-certificates python3 \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && mkdir -p /etc/hbox \
 && echo 'PATH="$HOME/.local/bin:$PATH"' > /etc/profile.d/hbox.sh \
 && useradd -m -u 1000 -s /bin/bash hbox \
 && echo 'hbox ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/hbox \
 && chmod 440 /etc/sudoers.d/hbox

COPY --from=node:24-trixie-slim /usr/local/bin/node /usr/local/bin/
COPY --from=node:24-trixie-slim /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

ENV CLAUDE_CODE_DISABLE_ARTIFACT=1 \
    CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000 \
    CLAUDE_CODE_SANDBOXED=1 \
    CODEX_DISABLE_ASYNC_QUESTIONS=1

COPY docker-entrypoint.sh /usr/local/bin/
COPY console.mjs /usr/local/lib/hbox/
EXPOSE 22 8080
ENTRYPOINT ["docker-entrypoint.sh"]
