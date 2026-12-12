# syntax=docker/dockerfile:1
# Single-replica image for "aurelia" — https://aurelia.amber.systems
#
# The build stage runs `npm run build` (tsc --noEmit && vite build).
# The runtime stage serves dist/ and runs the same entrypoint as `npm start`
# (`tsx server/index.ts`). It is invoked as `node --import tsx` so Node is
# PID 1 and SIGTERM reaches the app's graceful shutdown directly.
#
# .env* is excluded by .dockerignore. Only public browser settings are
# provided at build time; secrets arrive via the runtime environment.

# ---------- build ----------
FROM node:22-alpine AS build
WORKDIR /app

# Install all dependencies (devDependencies are required: tsc type-checks the
# whole project and vite builds the client).
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vite.config.ts *.html ./
COPY client ./client
COPY public ./public
COPY server ./server
COPY shared ./shared
COPY tests ./tests
COPY migrations ./migrations
ARG VITE_POSTHOG_PROJECT_TOKEN
ARG VITE_POSTHOG_HOST
RUN npm run build

# ---------- runtime ----------
FROM node:22-alpine AS runtime

# Non-root user.
RUN addgroup -S app && adduser -S app -G app

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

# Production dependencies only (tsx is a runtime dependency).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY server ./server
COPY shared ./shared
COPY migrations ./migrations

# PGlite fallback data directory (.data/db) when DATABASE_URL is unset.
# Mount a volume here if you run without compose/Postgres.
RUN mkdir -p .data && chown -R app:app /app

USER app
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--import", "tsx", "server/index.ts"]
