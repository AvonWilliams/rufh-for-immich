# The fork's server image: Immich's own image, built from server/Dockerfile unchanged, plus what the fork changes in
# it. rufh-release.yml builds the two in turn and passes the first one's tag as IMMICH_IMAGE.
ARG IMMICH_IMAGE
FROM ${IMMICH_IMAGE}

# The fork's web and app icons are in Immich's own files (web/static and the mobile icon resources), replaced in
# the source tree, so this layer has nothing to copy for them.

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
