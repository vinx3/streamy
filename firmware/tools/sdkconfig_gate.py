#!/usr/bin/env python3
"""Fail unless the resolved LVGL allocator/OS symbols are the ones spec 3.8 requires.

Usage: python firmware/tools/sdkconfig_gate.py firmware/sdkconfig
"""
import sys

REQUIRED = {
    "CONFIG_LV_USE_STDLIB_MALLOC": "255",
    "CONFIG_LV_USE_STDLIB_STRING": "1",
    "CONFIG_LV_USE_STDLIB_SPRINTF": "1",
    "CONFIG_LV_USE_OS": "0",
    "CONFIG_LV_OS_NONE": "y",
    # symbols the rest of the design depends on
    "CONFIG_SPIRAM_FETCH_INSTRUCTIONS": "y",
    "CONFIG_SPIRAM_RODATA": "y",
    "CONFIG_ESP32S3_DATA_CACHE_LINE_64B": "y",
    "CONFIG_LCD_RGB_ISR_IRAM_SAFE": "y",
    "CONFIG_ESP_CONSOLE_UART_DEFAULT": "y",
    "CONFIG_ESP_CONSOLE_SECONDARY_NONE": "y",
}


def main(path: str) -> int:
    values = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("CONFIG_") and "=" in line:
                k, v = line.split("=", 1)
                values[k] = v.strip('"')
    bad = 0
    for k, want in REQUIRED.items():
        got = values.get(k)
        status = "ok " if got == want else "BAD"
        if got != want:
            bad += 1
        print(f"{status} {k} = {got!r} (want {want!r})")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "firmware/sdkconfig"))
