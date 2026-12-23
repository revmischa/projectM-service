#!/bin/sh
# Downloads the pinned preset pack to data/presets and indexes it.
set -eu
commit=0180df21f5e0bd39b9060cc5de420ed2f1f9e509
dir=data/presets/pack

mkdir -p "$dir"
git -C "$dir" init -q
git -C "$dir" fetch -q --depth 1 \
  https://github.com/projectM-visualizer/presets-cream-of-the-crop.git "$commit"
git -C "$dir" checkout -q FETCH_HEAD
node scripts/index-presets.ts "$dir" data/presets/index.json
