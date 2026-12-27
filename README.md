# Toju Soundboard

A soundboard for Toju voice channels that works peer to peer. It does what Discord's soundboard does, without
the parts Discord charges for.

Status: `0.3.0`, tested in a browser with two people. See [Not done yet](#not-done-yet).

## What you get

A soundboard button sits with the microphone, headphones and camera buttons while you are in a voice channel.
It opens a popover next to itself: search, your volume, the sounds, and "Add sound".

| | Discord | This plugin |
|---|---|---|
| Sounds per server | 8, up to 48 with server boosts | 300 |
| Clip length | about 5 seconds | up to 20 seconds, the server decides (10 by default) |
| File you can add | MP3, 512 KB | any audio your device can read, or a recording from your microphone |
| Which part of the file | from the start | any stretch: drag it on the waveform, zoom, or type the times |
| Your own sounds on other servers | Nitro | free: "My sounds" go with you to every server |
| Entrance sound when you join voice | Nitro | free |
| Who may play and add sounds | one permission | everyone, chosen roles or staff, separately for playing and adding |
| Your own soundboard volume and mute | yes | yes, plus muting sounds from one person |
| Favourites, search, play for yourself only | partly | yes |

### Shared or personal?

Both, and the popover shows them as separate groups.

- **The server's sounds** are shared: everyone in the server sees the same board, and what one person adds or
  removes changes it for all.
- **My sounds** are yours: they are kept on your device and can be played on any server that allows it. Other
  people get such a sound when you play it, and can keep it with "Save to my sounds".
- **Favourites, volume, mute, muted people and your entrance sound** are yours and never leave your device.

### Rules a server can set

The owner and admins set them in the popover's settings; they reach every member and each app applies them
to what it receives, so a changed app on the sending side gains nothing.

- who can play sounds and who can add sounds to the server: everyone, chosen roles, or staff only
- whether members may play their own sounds, or only the server's
- whether entrance sounds are allowed
- the longest sound, and a wait between sounds per person
- people blocked from the soundboard (moderators can do this too)

The owner, admins and moderators are staff: they are not limited, and they can remove any sound.

### Look

The popover is drawn with the colours, corner radius, shadow and blur of the active Theme Studio theme, and
changes with it at once. On a Toju that has `api.ui.registerVoiceControl`, the app draws the button itself;
on an older one the plugin places it next to the hang-up button.
The waveform in the trim editor is the app's own (`api.media.createWaveform`, the one its audio player
shows) where the app offers it; otherwise the plugin draws a simpler one.

## How it works

Discord does not mix a sound into anyone's microphone. The app sends "play sound X", and every app in the
voice channel fetches X from Discord's servers and plays it locally. This plugin keeps that idea and replaces
the servers with the people in the room.

1. **A sound's name is the SHA-256 of its audio.** Nothing is uploaded. The same clip has the same name on
   every device, so it is stored once and can never be swapped for another.
2. **Playing sends about 200 bytes.** The message says which sound and which voice channel. Every app plays
   it from its own cache through its own soundboard volume, so it is never run through anyone's noise
   suppression and each listener decides how loud it is.
3. **Missing audio comes from whoever has it.** An app that does not hold the clip asks the sender over the
   data channel, checks the hash and keeps it. A clip travels once per person.
4. **Clips are made small on purpose.** The stretch you choose is evened out in loudness, given a soft start
   and end, and encoded as Opus. A typical clip is 10 to 60 KB.
5. **The server board is a list the apps merge.** Names, emoji and who added what. Apps compare a digest of
   the list when they meet and exchange it only when it differs. The last change to a sound wins, and a
   removal is kept as a marker for 30 days so it reaches people who were away. New clips are fetched in the
   background, so the first play is instant.
6. **Built-in sounds are computed, not stored.** Every app makes the same six from a few lines of maths.

The signal server is not involved beyond what Toju already uses it for.

## What replaces the paywall

Limits exist to keep a voice channel bearable, and every one is checked by the app that would play the sound:

- A play counts only from someone who is in your voice channel right now, as the connection itself says.
- One person can play four sounds in a row, then one every 1.5 seconds.
- At most four sounds at once.
- A clip larger than 512 KB, or whose audio does not match its name, is dropped.
- You can mute the soundboard, or one person: in the soundboard's settings, or with **Mute or unmute soundboard** on that person's profile card (in Toju versions that show plugin actions there). A deafened listener hears nothing.

## Trust

Plays are tied to the sender the connection names, so nobody can play as someone else, and the rules are
checked against that sender. A sound or a rule that arrives straight from the person who changed it carries
the id the connection gives them. The board and the rules are not signed, though: a copy passed on by a third
member is taken on trust, so a member with a modified app could pass on rules or a removal that the owner
never made. The worst outcome is a wrong board or wrong rules until staff set them again; audio already on a
device stays there.

## Install

Add the plugin from a source that lists it, or point Toju at `toju-plugin.json` in this repository. It is a
server plugin: the server asks members to install it when they join.

Capabilities it asks for: read users and the server (who is in which voice channel, who is staff), play
audio, peer-to-peer plugin messages, local storage, actions, DOM (the popover) and commands.

## Files

- `toju-plugin.json`: the manifest
- `main.js`: the whole plugin, plain browser JavaScript, no build step
- `icon.svg`

## Not done yet

- Tested in Chromium with two people in one voice channel. Not tested in the desktop app, on Android or iOS.
- Sounds play on the default output device, not the one chosen in Toju's voice settings.
- No hotkeys and no renaming of a sound.
- Adding a sound needs a device that can encode Opus (desktop apps and browsers can).
- Sounds reach an app only while the server is open in it.
