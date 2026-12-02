# The crawler, ready to run against the queue on Redis.
#
# Node 24 runs the TypeScript by stripping the types, so there is no build step
# and no compiler in this image. See README.md.
FROM node:24-alpine

WORKDIR /app

# The dependencies change far less often than the source. They get their own
# layer, so a rebuild after a code change installs nothing.
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json .oxlintrc.json ./
COPY src ./src
COPY test ./test

# The arguments a reader gives `docker compose run` land after this.
ENTRYPOINT ["node", "src/main.ts"]
