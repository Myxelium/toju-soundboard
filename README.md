# Toju Soundboard

A soundboard for Toju voice channels that works peer to peer. It does what Discord's soundboard does, without
the parts Discord charges for.

Status: a first working sketch (`0.1.0`). See [Not done yet](#not-done-yet).

## What you get

| | Discord | This plugin |
|---|---|---|
| Sounds per server | 8, up to 48 with server boosts | 300 |
| Clip length | about 5 seconds | 10 seconds |
| File you can add | MP3, 512 KB | any audio your device can read; it is shortened and encoded for you |
| Your own sounds on other servers | Nitro | free: "My sounds" go with you to every server |
| Entrance sound when you join voice | Nitro | free |
| Built-in sounds | yes | six, made by the app itself |
| Your own soundboard volume, mute | yes | yes, plus muting sounds from one person |
| Who hears a sound | the voice channel | the voice channel |

Also: a `/sb <name>` command, "Save to my sounds" on anything you just heard, and "Stop all".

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
4. **Clips are made small on purpose.** A file you add is cut to 10 seconds, evened out in loudness and
   encoded as Opus. A typical clip is 10 to 60 KB.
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
- You can mute the soundboard, or one person. A deafened listener hears nothing.

## Trust

Plays are tied to the sender the connection names, so nobody can play as someone else. The board list is not
signed: members are trusted to pass it on honestly. A removal is accepted from the person who added the sound
or from the owner, an admin or a moderator, but a modified app could claim to be one of them when passing a
removal on. The worst outcome is a sound leaving the board; the audio stays on the devices that have it.

## Install

Add the plugin from a source that lists it, or point Toju at `toju-plugin.json` in this repository. It is a
server plugin: the server asks members to install it when they join.

Capabilities it asks for: read users and the server (who is in which voice channel, who is staff), play
audio, peer-to-peer plugin messages, local storage, the side panel, actions, DOM (the dialog) and commands.

## Files

- `toju-plugin.json`: the manifest
- `main.js`: the whole plugin, plain browser JavaScript, no build step
- `icon.svg`

## Not done yet

- Tested in Chromium with two people in one voice channel. Not tested in the desktop app, on Android or iOS.
- Sounds play on the default output device, not the one chosen in Toju's voice settings.
- No hotkeys, favourites or renaming.
- The audio cache on a device is never trimmed.
- Sounds reach an app only while the server is open in it; an app showing another server misses them.
