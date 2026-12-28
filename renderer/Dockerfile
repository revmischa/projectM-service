# syntax=docker/dockerfile:1
# Rendering tools only: GStreamer, the projectM plugin and ffmpeg. There is no
# service code or credential in here, because this is where untrusted uploads
# get decoded. The worker runs it with no network and a read-only root.
#
# Upstream sources are pinned by commit. Bump them deliberately and rerun
# `pnpm test:render`.

# Opens what people upload, so it only knows common audio formats, and it is newer than Ubuntu's, which
# gets few fixes. No assembly: a little slower, and one thing less to trust.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS ffmpeg
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl xz-utils
ARG FFMPEG_VERSION=9.0.3
ARG FFMPEG_SHA256=ca9648b3add91f598ae8fecdddc18d8e58adc210efff22fd14a3ed39664aa7da
RUN curl -fsSLo /ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" \
 && echo "$FFMPEG_SHA256  /ffmpeg.tar.xz" | sha256sum -c \
 && mkdir /src && tar -xJf /ffmpeg.tar.xz -C /src --strip-components=1 && cd /src \
 && ./configure --disable-everything --disable-autodetect --disable-network --disable-doc \
      --disable-ffplay --disable-ffprobe --disable-asm --disable-debug \
      --extra-cflags='-fstack-protector-strong -D_FORTIFY_SOURCE=3 -fPIE' \
      --extra-ldflags='-pie -Wl,-z,relro,-z,now' \
      --enable-protocol=file \
      --enable-demuxer=aac,aiff,flac,matroska,mov,mp3,ogg,wav \
      --enable-parser=aac,flac,mpegaudio,opus,vorbis \
      --enable-decoder=aac,alac,flac,mp3float,opus,vorbis,pcm_u8,pcm_s16le,pcm_s24le,pcm_s32le \
      --enable-decoder=pcm_f32le,pcm_f64le,pcm_s16be,pcm_s24be,pcm_s32be,pcm_alaw,pcm_mulaw \
      --enable-filter=aformat,anull,aresample,atrim \
      --enable-encoder=pcm_s16le --enable-muxer=wav \
 && make -j"$(nproc)" ffmpeg && install -D ffmpeg /out/ffmpeg-audio

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS build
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

# Needs the plugin's master: single presets, exact frame rates, sorted preset directories and
# rendering without an X server aren't in a release yet. This commit is master and a fix for frames that
# get slower the longer the song. Until it is merged:
# https://github.com/projectM-visualizer/gst-projectm/pull/48
ARG GST_PROJECTM_COMMIT=1b740fad783533e2046ebbd237082475888dd62b
RUN fetch-commit projectM-visualizer/gst-projectm "$GST_PROJECTM_COMMIT" /src/gst-projectm \
 && cmake -S /src/gst-projectm -B /build/gst-projectm -G Ninja \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=/opt/projectm \
      -DCMAKE_INSTALL_RPATH=/opt/projectm/lib -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON \
 && cmake --build /build/gst-projectm \
 && install -D /build/gst-projectm/libgstprojectm.so /opt/projectm/gstreamer/libgstprojectm.so

ARG TEXTURES_COMMIT=6368812f27bc747b517218fbf89d21d59afce4d9
RUN fetch-commit projectM-visualizer/presets-milkdrop-texture-pack "$TEXTURES_COMMIT" /src/textures \
 && cp -r /src/textures/textures /opt/projectm/textures

FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ffmpeg \
      gstreamer1.0-tools gstreamer1.0-gl gstreamer1.0-libav \
      gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
      gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly \
      libgl1-mesa-dri libglx-mesa0 libegl1 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/projectm /opt/projectm
COPY --from=ffmpeg /out/ffmpeg-audio /usr/local/bin/
# Tells OpenGL about NVIDIA's driver. The driver comes from the host, but not every host brings this
# file along, and without it everything is drawn on the CPU.
COPY nvidia-egl.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json
ENV GST_PLUGIN_PATH=/opt/projectm/gstreamer \
    HOME=/tmp XDG_RUNTIME_DIR=/tmp \
    GST_GL_PLATFORM=egl GST_GL_WINDOW=surfaceless
# Every job starts with an empty /tmp. Without a saved list, GStreamer looks at all of its plugins
# each time. NVIDIA's plugin isn't on the list: there is no GPU here, so it would be listed without
# its encoders. GStreamer looks at it when a job starts, and without the fork it loads it only once.
ENV GST_REGISTRY=/opt/projectm/gstreamer-plugins.bin GST_REGISTRY_FORK=no
# Fail the build, not the first job, if a plugin can't load.
RUN nvcodec="$(find /usr/lib -name libgstnvcodec.so)" && test -n "$nvcodec" \
 && mv "$nvcodec" /root/ \
 && gst-inspect-1.0 projectm >/dev/null && gst-inspect-1.0 x264enc >/dev/null \
 && mv /root/libgstnvcodec.so "$nvcodec" \
 && chmod 644 "$GST_REGISTRY" && rm -rf /tmp/.cache
USER 65534:65534
