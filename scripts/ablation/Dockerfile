ARG CELL=rsi-codex-cell:0.179.0
FROM $CELL
USER root
RUN apt-get update && apt-get install -y --no-install-recommends inotify-tools ripgrep python3 \
 && rm -rf /var/lib/apt/lists/* && npm install -g pnpm@9.15.0
WORKDIR /deps
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --fetch-retries 2
ENV PATH=/deps/node_modules/.bin:$PATH
USER 65532:65532
WORKDIR /work
