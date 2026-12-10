# token-santa/sandbox: installs dependencies and runs the charity's own tests.
# Never receives the Claude token; tests run with --network none.
FROM node:22-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && ln -sf /usr/bin/python3 /usr/local/bin/python

ENV HOME=/tmp \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    CI=true

COPY ts-apply /usr/local/bin/ts-apply
RUN chmod 0755 /usr/local/bin/ts-apply

WORKDIR /work
