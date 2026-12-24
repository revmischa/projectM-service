# syntax=docker/dockerfile:1
# Rendering tools only: GStreamer, the projectM plugin and ffmpeg. There is no
# service code or credential in here, because this is where untrusted uploads
# get decoded. The worker runs it with no network and a read-only root.
#
# Upstream sources are pinned by commit. Bump them deliberately and rerun
# `pnpm test:render`.

FROM ubuntu:24.04 AS build
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential ca-certificates cmake git ninja-build pkg-config \
      libgl-dev libgles-dev libegl-dev \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev

# Fetches one commit instead of a branch head, so builds are repeatable.
RUN printf '%s\n' '#!/bin/sh' 'set -eu' \
      'git init -q "$3" && cd "$3"' \
      'git fetch -q --depth 1 "https://github.com/$1.git" "$2"' \
      'git checkout -q FETCH_HEAD' \
      'git submodule update -q --init --recursive --depth 1' \
      > /usr/local/bin/fetch-commit && chmod +x /usr/local/bin/fetch-commit

# Needs projectM master: 4.1.x has no projectm_set_frame_time and has a shuffle
# off-by-one that can stop preset switches.
ARG PROJECTM_COMMIT=666e06826a44817cf593e86b6a18e9b66394a566
# Presets that blur draw part of their first frame to the default framebuffer,
# which doesn't exist when rendering offscreen. Until this is merged and released:
# https://github.com/projectM-visualizer/projectm/pull/1099
COPY patches/projectm-blur-framebuffer.patch /src/
RUN fetch-commit projectM-visualizer/projectm "$PROJECTM_COMMIT" /src/projectm \
 && git -C /src/projectm apply /src/projectm-blur-framebuffer.patch \
 && cmake -S /src/projectm -B /build/projectm -G Ninja \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/opt/projectm \
      -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_TESTING=OFF -DENABLE_SDL_UI=OFF \
 && cmake --build /build/projectm && cmake --install /build/projectm

# Head of the plugin's preset-order branch, the top of a stack of open pull
# requests ending in https://github.com/projectM-visualizer/gst-projectm/pull/36.
# They make single presets, exact frame rates, sorted preset directories and
# rendering without an X server work. Move to a master commit once they merge.
ARG GST_PROJECTM_COMMIT=8dbb8ed2e39f86d8d7408947f742879dcae7ce4e
RUN fetch-commit projectM-visualizer/gst-projectm "$GST_PROJECTM_COMMIT" /src/gst-projectm \
 && cmake -S /src/gst-projectm -B /build/gst-projectm -G Ninja \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/opt/projectm \
      -DCMAKE_INSTALL_RPATH=/opt/projectm/lib -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON \
 && cmake --build /build/gst-projectm \
 && install -D /build/gst-projectm/libgstprojectm.so /opt/projectm/gstreamer/libgstprojectm.so

ARG TEXTURES_COMMIT=6368812f27bc747b517218fbf89d21d59afce4d9
RUN fetch-commit projectM-visualizer/presets-milkdrop-texture-pack "$TEXTURES_COMMIT" /src/textures \
 && cp -r /src/textures/textures /opt/projectm/textures

FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ffmpeg \
      gstreamer1.0-tools gstreamer1.0-gl gstreamer1.0-libav \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
      libgl1-mesa-dri libglx-mesa0 libegl1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/projectm /opt/projectm
# Tells OpenGL about NVIDIA's driver. The driver comes from the host, but not every host brings this
# file along, and without it everything is drawn on the CPU.
COPY nvidia-egl.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json
ENV GST_PLUGIN_PATH=/opt/projectm/gstreamer \
    HOME=/tmp XDG_RUNTIME_DIR=/tmp \
    GST_GL_API=opengl3 GST_GL_PLATFORM=egl GST_GL_WINDOW=surfaceless
# Fail the build, not the first job, if a plugin can't load.
RUN gst-inspect-1.0 projectm >/dev/null && gst-inspect-1.0 x264enc >/dev/null \
 && rm -rf /tmp/.cache
USER 65534:65534
