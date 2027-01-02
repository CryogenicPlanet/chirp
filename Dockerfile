# Immutable launcher and fixed privileged keepers; editable children use separate UIDs.
FROM oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6 AS build
WORKDIR /opt/comms
# Install clang + Blood toolchain in the build stage only to compile the native child-keeper binary (~216 KB, ~1.5 MB RSS).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates clang curl \
    && rm -rf /var/lib/apt/lists/* \
    && case "$(uname -m)" in \
         x86_64) ARCH=linux-x86_64; SHA=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab ;; \
         aarch64) ARCH=linux-arm64; SHA=db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387 ;; \
         *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "https://github.com/anomalyco/blood/releases/download/v0.0.30/blood-0.0.30-${ARCH}.tar.gz" -o /tmp/blood.tar.gz \
    && printf '%s  /tmp/blood.tar.gz\n' "$SHA" | sha256sum -c - \
    && mkdir -p /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood && rm /tmp/blood.tar.gz
ENV PATH="/opt/blood:${PATH}" BLOOD_CPU=generic
COPY package.json bun.lock ./
COPY patches ./patches
COPY packages/boot/package.json packages/boot/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/ui/package.json packages/ui/package.json
# Retain workspace metadata for frozen installs; landing source is never copied.
COPY packages/landing/package.json packages/landing/package.json
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.base.json tsconfig.json ./
COPY packages/boot packages/boot
COPY packages/protocol packages/protocol
COPY packages/storage packages/storage
COPY packages/server packages/server
COPY packages/ui packages/ui
RUN bun run build && test -x packages/boot/dist/child-keeper
# The commit this image is built from, written beside boot's bundle rather than set as ENV, so no runtime variable can
# change it. Boot reports it as revision in /health, /_boot/status and /.well-known/agent.json; an unset value reads as null.
ARG CHIRP_REVISION=""
RUN printf '%s' "$CHIRP_REVISION" > packages/boot/dist/revision

FROM oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6 AS dependencies
WORKDIR /opt/comms
COPY package.json bun.lock ./
COPY patches ./patches
COPY packages/boot/package.json packages/boot/package.json
COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/ui/package.json packages/ui/package.json
# Retain workspace metadata for frozen installs; landing source is never copied.
COPY packages/landing/package.json packages/landing/package.json
RUN bun install --production --frozen-lockfile --ignore-scripts
# Protocol is pure TypeScript; Bun resolves its source exports in the immutable image.
COPY packages/protocol/src packages/protocol/src
COPY packages/storage/src packages/storage/src
# Resolve workspace imports to immutable compiled entries, not absent src trees.
RUN sed -i 's|./src/index.ts|./dist/index.js|' packages/boot/package.json \
    && sed -i 's|./src/start.ts|./dist/start.js|' packages/server/package.json

FROM oven/bun:1.4.0@sha256:5ff609364c049b54eb0ff560ec96319729a972078ef2c755d758f0c6ef89c2d6 AS runtime
USER 0:0
WORKDIR /opt/comms
COPY --from=dependencies /opt/comms /opt/comms
COPY --from=build /opt/comms/packages/boot/dist packages/boot/dist
COPY --from=build /opt/comms/packages/server/dist packages/server/dist
RUN apt-get update && apt-get install -y --no-install-recommends sudo util-linux tini \
    && rm -rf /var/lib/apt/lists/* \
    && usermod --login boot bun \
    && groupadd --gid 1003 comms \
    && useradd --uid 1001 --no-create-home --shell /usr/sbin/nologin app \
    && useradd --uid 1002 --no-create-home --shell /usr/sbin/nologin build \
    && usermod --append --groups comms boot \
    && mkdir /data
COPY deployment /opt/comms/deployment
RUN chmod 0755 /opt/comms/deployment/entrypoint /opt/comms/deployment/child-keeper /opt/comms/deployment/preparation-keeper \
    && cp /opt/comms/deployment/sudoers /etc/sudoers.d/comms \
    && chmod 0440 /etc/sudoers.d/comms \
    && visudo --check
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATA_DIR=/data COMMS_ISOLATED=true
USER 0:0
# No VOLUME instruction: mount /data explicitly (docker run --volume, Railway volume). Railway rejects VOLUME.
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/opt/comms/deployment/entrypoint"]
