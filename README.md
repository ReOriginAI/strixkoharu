# StrixKoharu

A fork of [Koharu](https://github.com/koharu-rs/koharu) focused on headless manga translation on AMD Strix Halo (gfx1151), based on Koharu 0.83.3. It supports native ROCm inference and the browser editor over plain HTTP.

## Setup

Requires Linux with AMD GPU drivers, `/dev/kfd`, `/dev/dri`, and containerd with nerdctl. The Compose configuration uses video GID 44 and render GID 993.

Clone this repository and start the published container.

```sh
git clone https://github.com/ReOriginAI/strixkoharu.git
cd strixkoharu
echo 'KOHARU_IMAGE=ghcr.io/reoriginai/strixkoharu:latest' > .env
sudo nerdctl compose pull
sudo nerdctl compose up -d --no-build
```

To build from source with BuildKit, run `sudo nerdctl compose up -d --build` from a fresh checkout.

Open `http://<server-ip>:4000` in your browser. HTTPS and browser flags are unnecessary. The first startup downloads runtime libraries, and models download as needed.

## Configuration

Set overrides in `.env`.

| Variable | Default |
| --- | --- |
| `KOHARU_PUBLISH_ADDRESS` | `0.0.0.0` |
| `KOHARU_PUBLISH_PORT` | `4000` |
| `KOHARU_BACKEND` | `rocm` |

ROCm accelerates OCR, text detection and LaMa. Select `vulkan` for Vulkan-supported models with CPU-based Torch inference, or `auto` for automatic backend selection.

Configure remote translation providers in the editor settings using URLs reachable from inside the container. Projects, models and settings persist in the `koharu-home` volume.

Use on a trusted LAN. Anyone who can reach the HTTP port can access the editor.

```sh
sudo nerdctl compose logs -f koharu
```

For ROCm, look for `LibTorch HIP kernel verified` in the startup logs.
