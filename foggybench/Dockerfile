# The four harnesses in one image. Versions are pinned so they cannot change
# in the middle of a cup. Build with ./build.sh (Antigravity has no npm package: its program is copied from the host).
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git ripgrep jq less procps \
      python3 python3-venv python3-pip build-essential \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0 \
 && npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.9.0 && npm cache clean --force
COPY agy /usr/local/bin/agy
COPY codex-models.json /etc/codex-models.json
ENV DISABLE_AUTOUPDATER=1 PIP_BREAK_SYSTEM_PACKAGES=1 PIP_USER=1 NPM_CONFIG_PREFIX=/home/player/.npm-global \
    PATH=/home/player/.local/bin:/home/player/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
WORKDIR /workspace
