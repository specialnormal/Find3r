# Find3r's web server. Build from the repository root: bun run build:docker
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY shared shared
COPY server server
COPY client client
COPY app/web app/web
COPY app/api app/api
COPY cmd/build-web.bun.ts cmd/native.ts cmd/notice.bun.ts cmd/notice.ts cmd/page.ts cmd/
COPY deploy/notice deploy/notice
# The server looks for the bundle at ../../.build/web, so the image keeps the repository's layout.
RUN bun run build:web \
  && bun build app/api/main.bun.ts --target=bun --minify --keep-names --outfile=.build/api/main.js \
  && mkdir -p /out/app/api /out/.build /out/data \
  && cp .build/api/main.js /out/app/api/main.js \
  && cp -r .build/web /out/.build/web \
  && bun cmd/notice.bun.ts server /out/THIRD-PARTY-NOTICES.txt

FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645
COPY --from=build /out/app /opt/find3r/app
COPY --from=build /out/.build /opt/find3r/.build
COPY LICENSE /opt/find3r/LICENSE
COPY --from=build /out/THIRD-PARTY-NOTICES.txt /opt/find3r/THIRD-PARTY-NOTICES.txt
# A named volume copies this owner on first use. A bind mount must already belong to uid 1000.
COPY --from=build --chown=bun:bun --chmod=700 /out/data /data
ENV NODE_ENV=production FIND3R_HOST=0.0.0.0 FIND3R_PORT=8080 FIND3R_DATA_DIR=/data TZ=UTC
USER bun
WORKDIR /data
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --start-interval=1s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${FIND3R_PORT}/health" || exit 1
# Exec form without a shell, so a stop signal reaches the server. --no-env-file ignores any .env in the volume.
ENTRYPOINT ["bun", "--no-env-file", "/opt/find3r/app/api/main.js"]
