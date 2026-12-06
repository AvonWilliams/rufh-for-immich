# The fork's server image: Immich's own image, built from server/Dockerfile unchanged, plus what the fork changes in
# it. rufh-release.yml builds the two in turn and passes the first one's tag as IMMICH_IMAGE.
ARG IMMICH_IMAGE
FROM ${IMMICH_IMAGE}

# The fork's icons (RUFH for Immich), under the same names as Immich's own. The web build copies web/static into
# /build/www unchanged, and the pages and the web manifest refer to these files by name.
COPY rufh/design/web-static/ /build/www/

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
