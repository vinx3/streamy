#!/usr/bin/env python3
"""Fail when the app image exceeds the XIP budget of spec 3.7 (1,441,792 B)."""
import os
import sys

LIMIT = 1_441_792


def main(path: str) -> int:
    size = os.path.getsize(path)
    print(f"{path}: {size} B (limit {LIMIT} B, {100 * size / LIMIT:.1f}%)")
    return 0 if size <= LIMIT else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else "firmware/build/streamy.bin"))
