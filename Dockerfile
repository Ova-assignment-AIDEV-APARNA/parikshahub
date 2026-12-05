# One image for every component, the simulators and the test tooling.
# `node dist/src/main.js <component>` picks what runs.
FROM node:22-alpine AS web
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# Dev dependencies are kept on purpose: the same image runs the test suite,
# the scenario runner and the load test (`docker compose run --rm tools ...`).
RUN npm ci
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY scenarios ./scenarios
COPY load ./load
COPY test ./test
RUN npx tsc -p tsconfig.json
COPY --from=web /app/web/dist ./web/dist
ENV NODE_ENV=production
ENTRYPOINT ["node", "dist/src/main.js"]
