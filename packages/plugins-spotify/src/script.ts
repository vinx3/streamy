/**
 * The AppleScript behind the plugin, based on Spotify's own scripting dictionary
 * (`sdef /Applications/Spotify.app`). Every script first checks `is running`: asking an app
 * that is not running to do something would launch it, and a poll must never do that.
 */

export const SPOTIFY_ID = 'com.spotify.client';
const APP = `application id "${SPOTIFY_ID}"`;

/** Field separator (ASCII unit separator): it does not occur in titles. */
export const FIELD_SEP = '\u001f';

/** The guard every script starts with. */
export const RUNNING_GUARD = `if ${APP} is not running then return "closed"`;

/** One line, fields: tag, state, position ms, duration, volume, shuffling, repeating, id, name,
 * artist, album, artwork url, spotify url. Numbers are integers, so no locale decimal commas. */
export const POLL_SCRIPT: readonly string[] = [
  'on txt(v)',
  '  try',
  '    if v is missing value then return ""',
  '    return v as text',
  '  on error',
  '    return ""',
  '  end try',
  'end txt',
  'set us to character id 31',
  RUNNING_GUARD,
  `tell ${APP}`,
  '  set vState to ""',
  '  set vPos to "0"',
  '  set vVol to "0"',
  '  set vShuf to "false"',
  '  set vRep to "false"',
  '  set vId to ""',
  '  set vName to ""',
  '  set vArtist to ""',
  '  set vAlbum to ""',
  '  set vDur to "0"',
  '  set vArt to ""',
  '  set vSpot to ""',
  '  try',
  '    set vState to my txt(player state)',
  '  end try',
  '  try',
  '    set vPos to my txt((player position * 1000) as integer)',
  '  end try',
  '  try',
  '    set vVol to my txt(sound volume)',
  '  end try',
  '  try',
  '    set vShuf to my txt(shuffling)',
  '  end try',
  '  try',
  '    set vRep to my txt(repeating)',
  '  end try',
  '  try',
  '    set vTrack to current track',
  '    set vId to my txt(id of vTrack)',
  '    set vName to my txt(name of vTrack)',
  '    set vArtist to my txt(artist of vTrack)',
  '    set vAlbum to my txt(album of vTrack)',
  '    set vDur to my txt(duration of vTrack)',
  '    set vArt to my txt(artwork url of vTrack)',
  '    set vSpot to my txt(spotify url of vTrack)',
  '  end try',
  'end tell',
  'return "ok" & us & vState & us & vPos & us & vDur & us & vVol & us & vShuf & us & vRep & us & vId & us & vName & us & vArtist & us & vAlbum & us & vArt & us & vSpot',
];

export type Command = 'playpause' | 'next' | 'previous' | 'shuffle' | 'repeat';

const COMMAND_BODY: Readonly<Record<Command, string>> = {
  playpause: 'playpause',
  next: 'next track',
  previous: 'previous track',
  shuffle: 'set shuffling to not shuffling',
  repeat: 'set repeating to not repeating',
};

/** A control command; answers `closed` without launching anything when Spotify is not running. */
export function commandScript(cmd: Command): readonly string[] {
  return [RUNNING_GUARD, `tell ${APP}`, `  ${COMMAND_BODY[cmd]}`, 'end tell', 'return "ok"'];
}

/** osascript argv: one `-e` per line. */
export function osascriptArgs(lines: readonly string[]): string[] {
  return ['/usr/bin/osascript', ...lines.flatMap((l) => ['-e', l])];
}
