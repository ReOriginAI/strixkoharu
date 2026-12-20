# syntax=docker/dockerfile:1
FROM rust:1.99-bookworm AS rust
FROM node:22-bookworm-slim AS node
FROM oven/bun:1.4.5 AS bun

FROM ubuntu:24.04 AS build
ENV CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:$PATH NEXT_TELEMETRY_DISABLED=1
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=node /usr/local /usr/local
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates clang cmake curl file git libayatana-appindicator3-dev \
    libasound2t64 libclang-dev libcups2t64 libdbus-1-dev libgtk-4-dev libnss3 librsvg2-dev libssl-dev libxdo-dev pkg-config python3 \
    xz-utils && rm -rf /var/lib/apt/lists/*
RUN rustup target add wasm32-unknown-unknown && cargo install tauri-cli --version '=3.0.0-alpha.1' --locked
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts
RUN bun x wasm-pack@0.15.0 build crates/koharu-canvas --release --target web \
    --out-dir /src/packages/bridge/src/wasm --out-name koharu_canvas --no-pack \
    && bun run --filter @koharu/app build && test -s packages/koharu/out/index.html
RUN cargo tauri build --bundles deb \
    --config '{"build":{"beforeBuildCommand":""},"bundle":{"createUpdaterArtifacts":false}}' \
    -- --locked && cp target/release/bundle/deb/*.deb /tmp/koharu.deb

FROM ubuntu:24.04
RUN --mount=type=bind,from=build,source=/tmp/koharu.deb,target=/tmp/koharu.deb \
    apt-get update && apt-get install -y --no-install-recommends \
    /tmp/koharu.deb ca-certificates curl fonts-dejavu-core fonts-noto-cjk libgtk-4-1\
    libasound2t64 libatomic1 libcups2t64 libdrm-amdgpu1 libgbm1 libgomp1 libnss3 libnuma1 libssl3t64 libvulkan1 \
    libxdo3 mesa-vulkan-drivers && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --create-home --user-group --shell /usr/sbin/nologin koharu \
    && (getent group 993 >/dev/null || groupadd -g 993 koharu-render) \
    && usermod -aG 44,993 koharu \
    && install -d -m 700 -o koharu -g koharu /home/koharu/.config /home/koharu/.koharu/credentials \
    && chown koharu:koharu /home/koharu/.koharu \
    && echo 'XDG_DOCUMENTS_DIR="$HOME/Documents"' > /home/koharu/.config/user-dirs.dirs
ENV HOME=/home/koharu KOHARU_BACKEND=rocm KOHARU_HOST=0.0.0.0 KOHARU_PORT=4000 \
    KOHARU_CREDENTIAL_DIR=/home/koharu/.koharu/credentials
WORKDIR /home/koharu
USER koharu
RUN koharu --headless --version
EXPOSE 4000
STOPSIGNAL SIGINT
HEALTHCHECK --interval=30s --timeout=5s --start-period=20m \
    CMD curl --noproxy '*' -fsS "http://${KOHARU_HOST}:${KOHARU_PORT}/index.html" -o /dev/null || exit 1
ENTRYPOINT ["koharu", "--headless"]
