# token-santa/worker: clones the charity repo, runs Claude Code headlessly with
# file tools only, and collects the resulting changes. Never runs charity code.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code \
 && npm cache clean --force

ENV HOME=/tmp \
    DISABLE_AUTOUPDATER=1 \
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    GIT_TERMINAL_PROMPT=0

COPY ts-clone ts-agent ts-collect /usr/local/bin/
RUN chmod 0755 /usr/local/bin/ts-clone /usr/local/bin/ts-agent /usr/local/bin/ts-collect

WORKDIR /work
