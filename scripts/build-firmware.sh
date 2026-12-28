#!/bin/sh
# Compiles the ESP32 sketch and puts the files the website flashes into public/firmware.
# Needs arduino-cli, the esp32:esp32 core and the SparkFun MAX3010x library.
set -eu
cd "$(dirname "$0")/.."
CLI="${ARDUINO_CLI:-arduino-cli}"
FQBN=esp32:esp32:esp32
SKETCH=esp32/AstroPulse_ESP32
BUILD="$(mktemp -d)"
"$CLI" compile --fqbn "$FQBN" --output-dir "$BUILD" "$SKETCH"
CORE="$("$CLI" compile --fqbn "$FQBN" --show-properties "$SKETCH" | sed -n 's/^runtime\.platform\.path=//p')"
OUT=public/firmware
mkdir -p "$OUT"
cp "$BUILD/AstroPulse_ESP32.ino.bootloader.bin" "$OUT/bootloader.bin"
cp "$BUILD/AstroPulse_ESP32.ino.partitions.bin" "$OUT/partitions.bin"
cp "$CORE/tools/partitions/boot_app0.bin" "$OUT/boot_app0.bin"
cp "$BUILD/AstroPulse_ESP32.ino.bin" "$OUT/app.bin"
# Separate parts (not one merged image) so the saved Wi-Fi settings at 0x9000 are not wiped.
cat > "$OUT/manifest.json" <<JSON
{"chip":"ESP32","parts":[
  {"file":"bootloader.bin","address":4096},
  {"file":"partitions.bin","address":32768},
  {"file":"boot_app0.bin","address":57344},
  {"file":"app.bin","address":65536}
]}
JSON
rm -rf "$BUILD"
echo "Firmware written to $OUT"
