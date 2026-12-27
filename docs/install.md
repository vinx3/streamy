# Set up streamy on a new board and a new Mac

This puts streamy's firmware on a brand-new Guition ESP32-S3 4848S040 and runs the daemon on a Mac
that has never seen the project. You do not need ESP-IDF and you do not build any firmware: the
repo carries a ready image (`firmware/release/streamy-factory.bin`) and `streamy flash` writes it.

Supported board: Guition ESP32-S3 4848S040 only (ESP32-S3, 16 MB flash, 480 x 480 touch panel,
CH340 USB-serial). `streamy flash` checks the chip and flash size and stops on anything else.

## 1. Prerequisites

| Need | How |
| --- | --- |
| Homebrew | <https://brew.sh> |
| Node 22 | `brew install node@22` (or any Node 22 you already use) |
| pnpm 12 | `corepack enable` (the repo pins pnpm 12.23.0 in `package.json`, corepack fetches it; needs corepack 0.36 or newer) |
| esptool | either `brew install uv` (streamy then runs `uvx esptool`) or `brew install esptool` |
| Xcode command line tools | only for the calendar plugin (`xcode-select --install`) |

You also need a USB-C cable that carries data (a charge-only cable shows no serial port).

The board's USB-serial chip is a CH340. On macOS 26 (checked on 26.6.2) it works with the driver
that ships with macOS (`com.apple.DriverKit-AppleUSBCHCOM`): no vendor driver is installed. On an
older macOS, plug the board in and check that a device appears:

```sh
ls /dev/cu.usbserial-* /dev/cu.wchusbserial*
```

If one of them is listed, you are done. If nothing is listed, see "Troubleshooting".

## 2. Get the code

```sh
git clone <your streamy repo URL> streamy
cd streamy
pnpm install
```

## 3. Flash the board

Plug the board in, close anything that uses its serial port (`pnpm streamy up`, a serial monitor,
another flasher), and run:

```sh
pnpm streamy flash --backup stock.bin
```

What happens, in order:

1. It looks for esptool: `esptool`, then `esptool.py`, then `uvx esptool`. If none exists it
   prints the `brew install` line to run and stops.
2. It picks the board's port (the only `/dev/cu.usbserial-*` or `/dev/cu.wchusbserial*`
   device). With several candidates it lists them and you pass `--port /dev/cu.usbserial-XXXX`.
3. It stops if a streamy daemon is running or another process holds the port.
4. Pre-flight checklist: the chip must be an ESP32-S3 with 16 MB flash, secure boot and flash
   encryption must be off, and the image's sha256 must match `firmware/release/manifest.json`.
5. `--backup stock.bin` reads the board's entire 16 MB flash into `stock.bin` before anything is
   changed. It reads in 1 MiB pieces and retries a failing piece up to 6 times, because long reads
   over the CH340 are unreliable. On the tested board reads at 460800 baud failed every time and
   the backup stepped down to 230400 baud by itself, which takes about 48 s per MiB (roughly 13
   minutes in total: 799 s measured). It prints the sha256 of the backup when done.
   Keep `stock.bin`: it is your way back to the original firmware. It can contain the board's
   Wi-Fi credentials, so do not commit or share it. (`*.bin` is git-ignored except the release
   image.)
6. It asks `Continue? [y/N]`, because flashing overwrites the board. `--yes` skips the question.
7. It writes the image at 460800 baud (about 13 s) with hash verification by esptool. If that
   fails it retries at 230400 and then at 115200.
8. It resets the board, waits for streamy's firmware to answer and prints its version, then
   tells you the next step.

On success the last lines are:

```
  [ok]   streamy firmware 0.1.0 is running (link up at 115200 baud)

next: pnpm streamy up
```

Options:

```
streamy flash [--port <path>] [--image <file>] [--baud 460800] [--backup <file>] [--erase] [--yes]
streamy restore --image <backup.bin> [--port <path>] [--baud 460800] [--yes]
```

- `--erase` erases the whole flash before writing, which also removes everything stored on the
  board. Without it the image replaces the bootloader, partition table and app, and clears the
  settings area (NVS) that lies inside the image, so a re-flash resets saved device settings such
  as the screen rotation.
- `--image` flashes another image; if it has no `manifest.json` next to it the hash check is
  skipped and the command says so.
- A backup of a board that already runs streamy only contains streamy; the command tells you.

## 4. What the screen shows

After a successful flash the board boots to a "Waiting for host on USB" screen with a clock. That
is the expected state until the daemon connects. A blank screen right after flashing: unplug the
USB cable, plug it in again, and see "Troubleshooting".

## 5. Create the config and run the daemon

```sh
pnpm streamy init     # writes ~/.config/streamy/streamy.yaml for the apps installed on this Mac
pnpm streamy up       # foreground, Ctrl-C stops it
```

`streamy up` connects to the board, uploads the deck (a few seconds) and prints the editor URL
(`editor: http://127.0.0.1:47800/`). Add `--open` to open it in the browser, or paste the URL in a
browser. If it prints `the editor is not built yet`, run the command it names once
(`pnpm --filter @streamy/editor build`).

Keys that send hotkeys or type text need Accessibility and Automation permission for the terminal
app that runs `streamy up`. `pnpm streamy doctor` shows whether it is granted.

## 6. Moving a config between Macs

The deck lives in one file: `~/.config/streamy/streamy.yaml`. Copy it to the same path on the new
Mac (and the `plugins/` folder next to it if you wrote plugins). Do not copy the hidden `.streamy/`
folder: it holds the API token, caches and logs of that Mac.

```sh
mkdir -p ~/.config/streamy
scp old-mac:.config/streamy/streamy.yaml ~/.config/streamy/
pnpm streamy validate
```

Keys that launch or focus an app only work if that app is installed on the new Mac. A key for a
missing app does nothing useful, and a profile that follows an app (`when: [{ app: ... }]`)
never shows while the app is absent. Run `pnpm streamy init --force` on the new Mac to see which
apps it has, or edit the keys.

### Keeping the config in a dotfiles repo

`streamy.yaml` may be a symlink. The daemon saves through the link (the real file is rewritten,
the link stays) and reloads when the real file changes, for example after a `git pull`.

```sh
mkdir -p ~/.config/streamy
ln -sf ~/Projects/dotfiles/configs/streamy/streamy.yaml ~/.config/streamy/streamy.yaml
```

Link only the file, not the folder: `.streamy/` next to it holds that Mac's API token and caches
and must stay out of the repo. Uploaded backgrounds (`assets/backgrounds/`) and your own plugins
(`plugins/`) are not covered by the link; copy them if the config refers to them.

## 7. Restoring the stock firmware

With the backup from step 3:

```sh
pnpm streamy restore --image stock.bin
```

It runs the same safety checks, requires the file to be exactly 16 MiB, asks for confirmation
and writes the whole flash back. Unplug and replug the board afterwards. Streamy is removed by
this.

## 8. Troubleshooting

**No board found / port not found.** Check `ls /dev/cu.*`. Try another cable (it must carry
data) and another USB port, and avoid unpowered hubs. If the device never appears, the CH340
driver is not active: on macOS 26 it is built in; on older systems install the vendor's CH34x
driver and approve it in System Settings. Pass `--port` when you know the path.

**Several serial devices found.** Pass `--port /dev/cu.usbserial-XXXX`.

**The port is busy, or "a streamy daemon is running".** Stop `pnpm streamy up` with Ctrl-C. To see
who else has the port: `lsof /dev/cu.usbserial-*`.

**Permission denied on the port.** Close other terminal sessions and apps that opened it; the
port normally needs no special permission on macOS.

**A backup read fails.** The CH340 link loses data on long reads. The backup already retries 6
times per piece and steps down to 230400 and 115200 baud. If it still fails, use another cable
or USB port, plug the board directly into the Mac and run the command again. Nothing on the board
is changed until the backup is complete and you confirm.

**"Failed to connect" from esptool.** Unplug and replug the board and run again. The flasher
resets the board through the USB-serial chip's DTR/RTS lines; no button is needed.

**Writing fails at every speed.** Run the same command again (it is safe to repeat), then try
another cable. A half-written board can be rewritten at any time with `streamy flash`.

**The screen stays dark after flashing.** Unplug and replug the board. If `streamy flash` printed
`streamy firmware ... is running`, the firmware answers on the serial link, so run
`pnpm streamy up` and `pnpm streamy doctor`. If it reported that streamy did not answer, flash
again.

**Wrong board.** The command stops with the chip name or flash size it found. streamy only
supports the Guition ESP32-S3 4848S040 (ESP32-S3 with 16 MB flash). Secure boot or flash
encryption being on also stops it; flashing is refused there.

## 9. Maintainers: cutting a new firmware release

The release image is built on a machine with ESP-IDF v5.5.6 at `~/esp/esp-idf`:

```sh
# 1. bump SY_FW_VERSION in firmware/main/app.h (the device reports it, the manifest copies it)
pnpm fw:release
git add firmware/release/streamy-factory.bin firmware/release/manifest.json
```

`pnpm fw:release` builds the firmware, merges the bootloader (0x0), partition table (0x8000),
OTA data (0xf000) and app (0x20000) with `esptool merge_bin` using the flash settings of the
build (DIO, 80 MHz, 16 MB) into one image for offset 0x0, and writes
`firmware/release/manifest.json` (version, build time, ESP-IDF version, chip, flash size, board,
image size and sha256, and every part with offset, size and sha256). `streamy flash` checks the
image against that manifest before it writes anything, so commit both files together.

To check a release by hand, compare each part with the build outputs at its offset and run
`esptool image-info` on the app slice (bytes from 0x20000 on).
