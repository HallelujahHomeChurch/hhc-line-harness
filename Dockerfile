FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS build
WORKDIR /app
RUN npm install --global pnpm@11.25.0 --ignore-scripts
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY tests ./tests
RUN pnpm build && pnpm prune --prod --ignore-scripts && node --test dist/tests/extraction.test.js

FROM cgr.dev/chainguard/node:latest@sha256:7433beeb774f19e8b435f7028d2ceac9866b66b1b19ca90c433f39c44a7f531f AS node-runtime
FROM cgr.dev/chainguard/wolfi-base:latest@sha256:f451ed0bb366a673c00f8c785c525714aee443096c7e2376b7b98aa0b74c88d7 AS runtime-root
COPY --from=node-runtime / /runtime/
# Keep the installed-package database accurate while removing the shell and development tools.
RUN --network=none apk --root /runtime --no-network --no-scripts del busybox npm-12 node-gyp \
    && chroot /runtime /usr/bin/node -e 'const fs=require("node:fs"); if(process.version!=="v26.13.1" || ["/bin/sh","/bin/busybox","/usr/bin/npm","/usr/bin/node-gyp","/sbin/apk"].some(p=>fs.existsSync(p))) process.exit(1)'

FROM scratch
COPY --from=runtime-root /runtime/ /
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
COPY --from=build --chown=65532:65532 /app/node_modules ./node_modules
COPY --from=build --chown=65532:65532 /app/package.json ./package.json
COPY --from=build --chown=65532:65532 /app/dist/src ./dist/src
COPY --from=build --chown=65532:65532 /app/dist/web ./dist/web
COPY --chown=65532:65532 migrations ./migrations
COPY --chown=65532:65532 web/index.html web/liff.css ./web/
USER 65532:65532
EXPOSE 3000
ENTRYPOINT []
CMD ["node","dist/src/index.js"]
