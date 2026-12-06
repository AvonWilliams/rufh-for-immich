# The fork's server image: Immich's own image, built from server/Dockerfile unchanged, plus what the fork changes in
# it. rufh-release.yml builds the two in turn and passes the first one's tag as IMMICH_IMAGE.
ARG IMMICH_IMAGE
FROM ${IMMICH_IMAGE}

# The fork's icons (RUFH for Immich), under the same names as Immich's own. The web build copies web/static into
# /build/www unchanged, and the pages and the web manifest refer to these files by name. It also writes compressed
# copies (.br, .gz) of some of them, which the server prefers when the browser accepts them, so each copy that exists is
# written again from the fork's file.
COPY rufh/design/web-static/ /tmp/rufh-web-static/
RUN node -e " \
  const fs = require('node:fs'); const zlib = require('node:zlib'); \
  for (const name of fs.readdirSync('/tmp/rufh-web-static')) { \
    const data = fs.readFileSync('/tmp/rufh-web-static/' + name); const target = '/build/www/' + name; \
    fs.writeFileSync(target, data); \
    if (fs.existsSync(target + '.gz')) fs.writeFileSync(target + '.gz', zlib.gzipSync(data, { level: 9 })); \
    if (fs.existsSync(target + '.br')) fs.writeFileSync(target + '.br', zlib.brotliCompressSync(data)); \
  }" \
  && rm -rf /tmp/rufh-web-static

# The links in the server's About page and version information name the fork's repository, not Immich's.
ARG BUILD_ID
ARG BUILD_SOURCE_COMMIT
ARG BUILD_REPOSITORY=immich-app/immich
ARG BUILD_URL=https://github.com/immich-app/immich/actions/runs/${BUILD_ID}
ARG BUILD_IMAGE_URL=https://github.com/immich-app/immich/pkgs/container/immich-server

ENV IMMICH_BUILD_URL=${BUILD_URL}
ENV IMMICH_BUILD_IMAGE_URL=${BUILD_IMAGE_URL}
ENV IMMICH_REPOSITORY=${BUILD_REPOSITORY}
ENV IMMICH_REPOSITORY_URL=https://github.com/${BUILD_REPOSITORY}
ENV IMMICH_SOURCE_URL=https://github.com/${BUILD_REPOSITORY}/commit/${BUILD_SOURCE_COMMIT}
