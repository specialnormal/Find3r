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
RUN bun run build:web \
  && bun build --compile --aot --minify --keep-names \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    app/api/main.bun.ts --outfile=/out/find3r-server \
  && mkdir -p /out/data \
  && cp -r .build/web /out/web \
  && cp .build/web.map /out/web.map \
  && cp -L /usr/lib/libstdc++.so.6 /out/libstdc++.so.6 \
  && cp -L /usr/lib/libgcc_s.so.1 /out/libgcc_s.so.1 \
  && bun cmd/notice.bun.ts server /out/THIRD-PARTY-NOTICES.txt

FROM alpine:3@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
# The build stage runs the Alpine bun, so --compile emits a musl executable for the image's own processor.
# The compiled server links the C++ runtime that Bun carries; the runtime copies only those two libraries.
# The server resolves web assets beside itself: /opt/find3r/web and /opt/find3r/web.map.
COPY --from=build /out/libstdc++.so.6 /out/libgcc_s.so.1 /usr/lib/
RUN addgroup -g 1000 bun && adduser -u 1000 -G bun -s /bin/sh -D bun
COPY --from=build /out/find3r-server /opt/find3r/find3r-server
COPY --from=build /out/web /opt/find3r/web
COPY --from=build /out/web.map /opt/find3r/web.map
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
# Exec form without a shell, so a stop signal reaches the server. The standalone binary never reads a .env in the volume.
ENTRYPOINT ["/opt/find3r/find3r-server"]
