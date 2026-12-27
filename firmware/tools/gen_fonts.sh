#!/bin/sh
# Generate the five LVGL fonts of spec 3.7 into components/sy_fonts/.
# Needs node + network on first run (installs lv_font_conv and @fontsource/* into tools/fontwork).
# Usage: tools/gen_fonts.sh
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/../components/sy_fonts"
W="$HERE/fontwork"
mkdir -p "$OUT"
[ -d "$W/node_modules/lv_font_conv" ] || (cd "$W" && npm install)
INTER="node_modules/@fontsource/inter/files/inter-latin-600-normal.woff"
JB="node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin"
CONV="./node_modules/.bin/lv_font_conv"

UI_RANGE='0x20-0x7E,0xA0-0xFF,0x2013,0x2014,0x2022,0x2026'
NUM_SYMS=' %+,-./0123456789:°'

gen() { # name size bpp font range|symbols
  name="$1"; size="$2"; bpp="$3"; font="$4"; shift 4
  # Run from fontwork with relative font paths: lv_font_conv copies --font into the file header.
  (cd "$W" && "$CONV" --no-kerning --no-compress --format lvgl --lv-include lvgl.h \
    --size "$size" --bpp "$bpp" --font "$font" "$@" \
    --lv-font-name "$name" -o "../../components/sy_fonts/$name.c")
}

gen sy_font_ui16 16 4 "$INTER" -r "$UI_RANGE"
gen sy_font_ui18 18 4 "$INTER" -r "$UI_RANGE"
gen sy_font_num32 32 4 "$JB-500-normal.woff" --symbols "$NUM_SYMS"
gen sy_font_num56 56 4 "$JB-300-normal.woff" --symbols "$NUM_SYMS"
gen sy_font_num112 112 2 "$JB-200-normal.woff" --symbols '0123456789:'
echo "fonts written to $OUT"
