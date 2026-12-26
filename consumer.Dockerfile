# A consumer of the harness: it takes threads from the server and runs their agents here.
#
#   docker build -f consumer.Dockerfile -t harness-consumer .
#   docker run -e HARNESS_URL=wss://<server>/rpc -e HARNESS_TOKEN=<token> harness-consumer
#
# It needs no volume, no port and no model key: the server has the log, the agent's session and the
# key. Any other variable that you give it goes to the agent.
FROM oven/bun:1.5.0-slim

# Claude Code reads a project's history with git, and calls the model over TLS.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY tsconfig.json ./
COPY cmds cmds
COPY src src
COPY tinker tinker

# The folder that the agent works in. The agent is not root, and it can write only here.
RUN install -d -o bun -g bun /work
WORKDIR /work
USER bun
ENTRYPOINT ["bun", "/app/cmds/consumer-host.ts"]
