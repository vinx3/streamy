#!/usr/bin/env python3
"""Talk to the board's '!' console without resetting it.

Opens the port with DTR/RTS untouched (pyserial default), sends commands, prints every line
received for the given time. Never leaves anything running.

  uv run --with pyserial firmware/tools/sercmd.py [--secs N] [--port P] [--baud B] [cmd ...]
  e.g. sercmd.py --secs 3 '!stat'      sercmd.py --secs 15 '!touch'
With no commands it just listens. Use --reset-listen to catch a boot: it clears DTR and RTS in
one step then pulses RTS (EN) on purpose (this DOES reset the board).
"""
import argparse
import sys
import time

import serial


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("cmds", nargs="*")
    ap.add_argument("--port", default="/dev/cu.usbserial-110")
    ap.add_argument("--baud", type=int, default=115200)
    ap.add_argument("--secs", type=float, default=3.0)
    ap.add_argument("--reset-listen", action="store_true")
    a = ap.parse_args()

    s = serial.Serial(a.port, a.baud, timeout=0.1)  # default open: no reset (bringup.md 7)
    if a.reset_listen:
        s.dtr = False  # DTR is low already or high; EN follows RTS through the CH340 circuit
        s.rts = True
        time.sleep(0.1)
        s.rts = False
    else:
        s.reset_input_buffer()
    for c in a.cmds:
        s.write((c + "\n").encode())
        time.sleep(0.15)
    end = time.time() + a.secs
    buf = b""
    while time.time() < end:
        buf += s.read(4096)
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            sys.stdout.write(line.decode(errors="replace").rstrip("\r") + "\n")
            sys.stdout.flush()
    s.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
