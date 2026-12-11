FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install --no-install-recommends -y ca-certificates git tmux python3 curl \
  && install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli.gpg \
  && echo "deb [signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install --no-install-recommends -y gh \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack install --global pnpm@11.7.0 \
  && npm install --global @deepseek-ai/dsh@0.2.1-alpha.2

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

COPY docker/entrypoint.sh /usr/local/bin/dsh-superagent-entrypoint
RUN chmod 0755 /usr/local/bin/dsh-superagent-entrypoint

ENV DSH_HOME=/data/dsh
ENV GH_CONFIG_DIR=/data/dsh/gh
ENV DSH_SUPERAGENT_PROFILE=superagent
ENV DSH_SUPERAGENT_STATE_DIR=/data/state
EXPOSE 3082
VOLUME ["/data/dsh", "/data/state"]
ENTRYPOINT ["/usr/local/bin/dsh-superagent-entrypoint"]
