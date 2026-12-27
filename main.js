/**
 * Toju Soundboard: a peer-to-peer soundboard for voice channels.
 *
 * How it works (see README.md for the long version):
 *  - A sound is named by the SHA-256 of its audio bytes. Nobody uploads it anywhere.
 *  - Playing a sound sends a tiny message with that name to the people in the voice channel.
 *    Every app plays it locally from its own cache, mixed at its own soundboard volume.
 *  - An app that does not have the audio yet asks the sender for it over the data channel,
 *    checks the hash, and keeps it. A sound travels once per person, ever.
 *  - The server board (names, emoji, who added what) is a small list that apps merge with
 *    each other whenever they meet. Last change wins; removals are kept as tombstones.
 */

const TOPIC = 'toju.soundboard/v1';
const DB_NAME = 'toju-soundboard';
const LIMITS = {
  seconds: 10,
  bytes: 512 * 1024,
  importBytes: 25 * 1024 * 1024,
  boardEntries: 300,
  nameLength: 32,
  cooldownMs: 600,
  senderBurst: 4,
  senderRefillMs: 1500,
  voices: 4,
  chunkBytes: 12 * 1024,
  fetchTimeoutMs: 10_000,
  lateMs: 4000,
  tombstoneMs: 30 * 24 * 60 * 60 * 1000,
  helloEveryMs: 60_000
};
const MIMES = ['audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/aac', 'audio/flac'];
const HASH = /^[0-9a-f]{64}$/;
const STAFF = ['host', 'admin', 'moderator'];

/** Sounds every app can make by itself, so they are never stored or sent. */
const BUILTINS = [
  { id: 'builtin:airhorn', name: 'Airhorn', emoji: '📣' },
  { id: 'builtin:sad-horn', name: 'Sad horn', emoji: '🎺' },
  { id: 'builtin:rimshot', name: 'Ba dum tss', emoji: '🥁' },
  { id: 'builtin:quack', name: 'Quack', emoji: '🦆' },
  { id: 'builtin:crickets', name: 'Crickets', emoji: '🦗' },
  { id: 'builtin:ding', name: 'Ding', emoji: '🔔' }
];

let S = null;

export async function activate(context) {
  const { api } = context;

  S = {
    api,
    prefs: { volume: 0.6, muted: false, mutedUsers: [], entrance: null },
    library: [],
    boards: new Map(),
    serverId: null,
    voiceKey: null,
    recent: [],
    buffers: new Map(),
    pending: new Map(),
    buckets: new Map(),
    playing: [],
    lastPlayAt: 0,
    lastHelloAt: 0,
    ctx: null,
    gain: null,
    db: null,
    tab: 'server',
    edit: false,
    selected: null,
    status: '',
    draft: { name: '', emoji: '' },
    overlay: null,
    toasts: null
  };

  Object.assign(S.prefs, await readJson(() => api.clientData.read('prefs')));
  S.library = sanitizeEntries(await readJson(() => api.clientData.read('library'), []));

  const style = document.createElement('style');

  style.textContent = CSS;
  S.toasts = el('div', { class: 'tsb-toasts', 'aria-live': 'polite' });

  context.subscriptions.push(
    api.ui.mountElement('styles', { target: 'head', element: style }),
    api.ui.mountElement('toasts', { target: 'body', element: S.toasts }),
    api.messageBus.subscribe({ topic: TOPIC, handler: (envelope) => void onMessage(envelope).catch(logError) }),
    api.ui.registerSidePanel('board', { label: 'Soundboard', order: 15, render: () => view('panel') }),
    api.ui.registerComposerAction('open', { icon: '🔊', label: 'Soundboard', run: openOverlay }),
    api.ui.registerToolbarAction('open', { icon: '🔊', label: 'Soundboard', run: openOverlay }),
    api.commands.register('soundboard', {
      name: 'soundboard',
      description: 'Open the soundboard',
      scope: 'server',
      run: openOverlay
    }),
    api.commands.register('sb', {
      name: 'sb',
      description: 'Play a sound to your voice channel by name',
      scope: 'server',
      options: [{ name: 'sound', type: 'rest', required: true }],
      run: (slash) => playByName(String(slash.args?.sound ?? slash.rawArgs ?? ''))
    })
  );

  // Browsers keep audio suspended until the person has touched the page.
  const unlock = () => void audio().ctx.resume().catch(() => undefined);

  document.addEventListener('pointerdown', unlock, { capture: true });

  const timer = setInterval(() => void tick().catch(logError), 1000);

  context.subscriptions.push({
    dispose: () => {
      clearInterval(timer);
      document.removeEventListener('pointerdown', unlock, { capture: true });
      closeOverlay();
      stopAll();
      void S?.ctx?.close().catch(() => undefined);
      void S?.db?.then((opened) => opened.close()).catch(() => undefined);
      S = null;
    }
  });

  await tick();
}

export function ready(context) {
  context.api.logger.info('Soundboard ready');
}

/* ---------------------------------------------------------------- who and where */

function me() {
  return S.api.users.getCurrent();
}

function myId() {
  const user = me();

  return user?.oderId || user?.id || '';
}

/** The voice channel this person is in, or null. Sounds are only ever sent to one. */
function myVoice() {
  const voice = me()?.voiceState;

  return voice?.isConnected && voice.roomId ? { channelId: voice.roomId, serverId: voice.serverId || S.serverId || '' } : null;
}

function findSender(envelope) {
  const ids = [envelope.sourceUserId, envelope.sourcePeerId].filter(Boolean);

  return S.api.users.list().find((user) => [user.oderId, user.id, user.peerId].some((id) => id && ids.includes(id))) ?? null;
}

function isStaff(userId) {
  const server = S.api.server.getCurrent();

  if (!userId || !server) {
    return false;
  }

  if (server.hostId === userId || (userId === myId() && server.hostId === me()?.id)) {
    return true;
  }

  const user = S.api.users.list().find((candidate) => candidate.oderId === userId || candidate.id === userId);

  return !!user && STAFF.includes(user.role);
}

/* ---------------------------------------------------------------- the loop */

async function tick() {
  const serverId = S.api.server.getCurrent()?.id ?? null;

  if (serverId !== S.serverId) {
    S.serverId = serverId;
    S.selected = null;

    if (serverId) {
      await board(serverId);
      S.lastHelloAt = 0;
    }

    refresh();
  }

  if (serverId && Date.now() - S.lastHelloAt > LIMITS.helloEveryMs) {
    S.lastHelloAt = Date.now();
    send({ t: 'hello', server: serverId, digest: await digest(serverId) });
  }

  const voice = myVoice();
  const voiceKey = voice ? `${voice.serverId}/${voice.channelId}` : null;

  if (voiceKey !== S.voiceKey) {
    const joined = !!voiceKey;

    S.voiceKey = voiceKey;
    refresh();

    if (joined && S.prefs.entrance) {
      const entry = findEntry(S.prefs.entrance);

      // Give the voice links a moment, so the others hear the entrance too.
      if (entry) {
        setTimeout(() => S && void trigger(entry, { quiet: true }), 1500);
      }
    }
  }
}

/* ---------------------------------------------------------------- messages */

function send(payload, targetPeerId) {
  try {
    S.api.messageBus.publish({ topic: TOPIC, payload, ...targetPeerId ? { targetPeerId } : {} });

    return true;
  } catch (error) {
    // No server is open: there is nobody to tell.
    S.api.logger.debug('Soundboard message not sent', String(error));

    return false;
  }
}

async function onMessage(envelope) {
  const payload = envelope.payload;

  if (!S || !payload || typeof payload !== 'object' || typeof payload.t !== 'string') {
    return;
  }

  switch (payload.t) {
    case 'play': return onPlay(envelope, payload);
    case 'want': return serve(envelope.sourcePeerId, payload.id);
    case 'chunk': return onChunk(envelope.sourcePeerId, payload);
    case 'none': return failFetch(payload.id, envelope.sourcePeerId);
    case 'hello': return onHello(envelope, payload);
    case 'board': return onBoard(envelope, payload);
  }
}

async function onPlay(envelope, payload) {
  const [entry] = sanitizeEntries([{ ...payload, at: Date.now() }]);
  const voice = myVoice();
  const sender = findSender(envelope);
  const senderId = sender?.oderId || sender?.id || envelope.sourceUserId;
  const senderVoice = sender?.voiceState;

  // Only someone who is in this very voice channel is heard, whatever the message says.
  if (!entry || !voice || !sender || !senderVoice?.isConnected || senderVoice.roomId !== voice.channelId
    || payload.voice?.channelId !== voice.channelId || (senderVoice.serverId && voice.serverId && senderVoice.serverId !== voice.serverId)) {
    return;
  }

  if (S.prefs.muted || me()?.voiceState?.isDeafened || S.prefs.mutedUsers.includes(senderId) || !takeToken(senderId)) {
    return;
  }

  const askedAt = Date.now();

  if (!await hasAudio(entry.id) && !await fetchAudio(entry, envelope.sourcePeerId)) {
    return;
  }

  if (Date.now() - askedAt > LIMITS.lateMs) {
    return;
  }

  await playLocal(entry.id);
  remember(entry, sender.displayName || sender.username || 'Someone', senderId);
}

/** A few in a row are fine; a flood from one person is not. */
function takeToken(senderId) {
  const now = Date.now();
  const bucket = S.buckets.get(senderId) ?? { tokens: LIMITS.senderBurst, at: now };

  bucket.tokens = Math.min(LIMITS.senderBurst, bucket.tokens + (now - bucket.at) / LIMITS.senderRefillMs);
  bucket.at = now;
  S.buckets.set(senderId, bucket);

  if (bucket.tokens < 1) {
    return false;
  }

  bucket.tokens -= 1;

  return true;
}

async function onHello(envelope, payload) {
  if (payload.server === S.serverId && payload.digest !== await digest(S.serverId)) {
    sendBoard(envelope.sourcePeerId, true);
  }
}

async function onBoard(envelope, payload) {
  if (payload.server !== S.serverId || !Array.isArray(payload.entries)) {
    return;
  }

  const entries = sanitizeEntries(payload.entries.slice(0, LIMITS.boardEntries * 2));

  await merge(S.serverId, entries);

  if (payload.wantBack) {
    sendBoard(envelope.sourcePeerId, false);
  }

  // Fetch what is new now, one at a time, so that the first play is instant.
  for (const entry of entries) {
    if (!S || entry.del || await hasAudio(entry.id)) {
      continue;
    }

    await fetchAudio(entry, envelope.sourcePeerId);
  }
}

function sendBoard(targetPeerId, wantBack, only) {
  const entries = only ?? [...(S.boards.get(S.serverId)?.values() ?? [])];

  send({ t: 'board', server: S.serverId, entries, wantBack }, targetPeerId);
}

/* ---------------------------------------------------------------- the server board */

async function board(serverId) {
  let entries = S.boards.get(serverId);

  if (!entries) {
    const stored = sanitizeEntries(await readJson(() => S.api.serverData.read('board'), []));
    const oldest = Date.now() - LIMITS.tombstoneMs;

    entries = new Map(stored.filter((entry) => !entry.del || entry.at > oldest).map((entry) => [entry.id, entry]));
    S.boards.set(serverId, entries);
  }

  return entries;
}

/** Last change wins, per sound. A removal counts only from the person who added it or from staff. */
async function merge(serverId, incoming) {
  const entries = await board(serverId);
  let changed = false;

  for (const entry of incoming) {
    const held = entries.get(entry.id);

    if (held && held.at >= entry.at) {
      continue;
    }

    if (entry.del && held && !(entry.delBy && (entry.delBy === held.by || isStaff(entry.delBy)))) {
      continue;
    }

    if (!held && !entry.del && [...entries.values()].filter((candidate) => !candidate.del).length >= LIMITS.boardEntries) {
      continue;
    }

    entries.set(entry.id, entry);
    changed = true;
  }

  if (changed) {
    await saveBoard(serverId);
    refresh();
  }

  return changed;
}

async function saveBoard(serverId) {
  if (serverId === S.serverId) {
    await S.api.serverData.write('board', [...S.boards.get(serverId).values()]);
  }
}

async function digest(serverId) {
  const entries = [...(await board(serverId)).values()].map((entry) => `${entry.id}:${entry.at}:${entry.del ? 1 : 0}`).sort();

  return sha256Hex(new TextEncoder().encode(entries.join('\n')));
}

async function changeBoard(entry) {
  if (!S.serverId) {
    return setStatus('Open a server first.');
  }

  await merge(S.serverId, [entry]);
  sendBoard(undefined, false, [entry]);
}

function boardEntries() {
  return [...(S.boards.get(S.serverId)?.values() ?? [])].filter((entry) => !entry.del).sort((a, b) => a.name.localeCompare(b.name));
}

function findEntry(id) {
  return BUILTINS.find((entry) => entry.id === id) ?? S.library.find((entry) => entry.id === id) ?? boardEntries().find((entry) => entry.id === id) ?? null;
}

function sanitizeEntries(list) {
  if (!Array.isArray(list)) {
    return [];
  }

  return list.flatMap((raw) => {
    const builtin = BUILTINS.find((entry) => entry.id === raw?.id);

    if (builtin) {
      return [{ ...builtin, at: Number(raw.at) || 0 }];
    }

    if (!raw || typeof raw !== 'object' || !HASH.test(raw.id) || typeof raw.name !== 'string' || !raw.name.trim()
      || !(raw.bytes > 0 && raw.bytes <= LIMITS.bytes) || !(raw.at <= Date.now() + 5 * 60_000)) {
      return [];
    }

    return [{
      id: raw.id,
      name: raw.name.trim().slice(0, LIMITS.nameLength),
      emoji: typeof raw.emoji === 'string' ? [...raw.emoji.trim()].slice(0, 4).join('') : '',
      bytes: Math.floor(raw.bytes),
      ms: Math.max(0, Math.min((LIMITS.seconds + 1) * 1000, Math.floor(Number(raw.ms) || 0))),
      mime: MIMES.includes(raw.mime) ? raw.mime : 'audio/webm',
      by: typeof raw.by === 'string' ? raw.by.slice(0, 80) : '',
      at: Math.floor(Number(raw.at) || 0),
      ...raw.del ? { del: true, delBy: typeof raw.delBy === 'string' ? raw.delBy.slice(0, 80) : '' } : {}
    }];
  });
}

/* ---------------------------------------------------------------- audio between peers */

async function serve(peerId, id) {
  const stored = HASH.test(id) && peerId ? await dbGet(id) : null;

  if (!stored) {
    send({ t: 'none', id }, peerId);

    return;
  }

  const bytes = new Uint8Array(stored.bytes);
  const total = Math.ceil(bytes.length / LIMITS.chunkBytes);

  for (let index = 0; index < total && S; index++) {
    send({ t: 'chunk', id, i: index, n: total, d: toBase64(bytes.subarray(index * LIMITS.chunkBytes, (index + 1) * LIMITS.chunkBytes)) }, peerId);
    await sleep(4);
  }
}

/** Asks one peer for a sound. Resolves true once it is stored here with a hash that checks out. */
function fetchAudio(entry, peerId) {
  const known = S.pending.get(entry.id);

  if (known) {
    return known.promise;
  }

  if (!peerId || !HASH.test(entry.id)) {
    return Promise.resolve(false);
  }

  const pending = { peerId, entry, parts: [], got: 0 };

  pending.promise = new Promise((resolve) => {
    pending.done = (ok) => {
      clearTimeout(pending.timer);
      S?.pending.delete(entry.id);
      resolve(ok);
    };
  });
  pending.timer = setTimeout(() => pending.done(false), LIMITS.fetchTimeoutMs);
  S.pending.set(entry.id, pending);
  send({ t: 'want', id: entry.id }, peerId);

  return pending.promise;
}

async function onChunk(peerId, payload) {
  const pending = S.pending.get(payload.id);
  const total = Math.ceil(LIMITS.bytes / LIMITS.chunkBytes);

  if (!pending || pending.peerId !== peerId || typeof payload.d !== 'string' || !(payload.n >= 1 && payload.n <= total)
    || !(payload.i >= 0 && payload.i < payload.n) || pending.parts[payload.i]) {
    return;
  }

  pending.parts[payload.i] = fromBase64(payload.d);
  pending.got += 1;

  if (pending.got < payload.n) {
    return;
  }

  const bytes = concat(pending.parts);

  // The name is the hash: audio that does not match it is not the sound that was asked for.
  if (bytes.length > LIMITS.bytes || await sha256Hex(bytes) !== payload.id) {
    return pending.done(false);
  }

  await dbPut({ id: payload.id, mime: pending.entry.mime, bytes: bytes.buffer });
  pending.done(true);
}

function failFetch(id, peerId) {
  const pending = S.pending.get(id);

  if (pending?.peerId === peerId) {
    pending.done(false);
  }
}

/* ---------------------------------------------------------------- playing */

function audio() {
  if (!S.ctx) {
    S.ctx = new AudioContext({ latencyHint: 'interactive' });
    S.gain = S.ctx.createGain();
    S.gain.connect(S.ctx.destination);
  }

  S.gain.gain.value = S.prefs.muted ? 0 : S.prefs.volume;

  return S;
}

async function hasAudio(id) {
  return id.startsWith('builtin:') || S.buffers.has(id) || !!await dbGet(id);
}

async function buffer(id) {
  let decoded = S.buffers.get(id);

  if (!decoded) {
    const { ctx } = audio();

    if (id.startsWith('builtin:')) {
      decoded = synthesize(ctx, id);
    } else {
      const stored = await dbGet(id);

      decoded = stored ? await ctx.decodeAudioData(stored.bytes.slice(0)) : null;
    }

    if (decoded) {
      S.buffers.set(id, decoded);

      if (S.buffers.size > 64) {
        S.buffers.delete(S.buffers.keys().next().value);
      }
    }
  }

  return decoded ?? null;
}

async function playLocal(id) {
  const decoded = await buffer(id);

  if (!decoded || !S) {
    return false;
  }

  const { ctx, gain } = audio();
  const source = ctx.createBufferSource();

  await ctx.resume().catch(() => undefined);
  source.buffer = decoded;
  source.connect(gain);
  source.onended = () => {
    if (S) {
      S.playing = S.playing.filter((candidate) => candidate !== source);
    }
  };
  S.playing.push(source);

  while (S.playing.length > LIMITS.voices) {
    S.playing.shift().stop();
  }

  source.start();

  return true;
}

function stopAll() {
  S?.playing.splice(0).forEach((source) => {
    try {
      source.stop();
    } catch {
      // It had ended already.
    }
  });
}

/** Plays a sound here and, when this person is in a voice channel, for everyone in it. */
async function trigger(entry, options = {}) {
  const now = Date.now();

  if (now - S.lastPlayAt < LIMITS.cooldownMs) {
    return;
  }

  S.lastPlayAt = now;

  const voice = myVoice();

  if (!await playLocal(entry.id)) {
    return setStatus(`"${entry.name}" is not on this device yet. It arrives when someone who has it is online.`);
  }

  if (!voice) {
    return options.quiet ? undefined : setStatus('You are not in a voice channel, so only you heard that.');
  }

  const { id, name, emoji, bytes, ms, mime } = entry;

  send({ t: 'play', id, name, emoji, bytes, ms, mime, voice });
  remember(entry, 'You', myId());

  if (!options.quiet) {
    setStatus(`Played "${entry.name}" to your voice channel.`);
  }
}

function playByName(text) {
  const wanted = text.trim().toLowerCase();
  const all = [...boardEntries(), ...S.library, ...BUILTINS];
  const entry = all.find((candidate) => candidate.name.toLowerCase() === wanted) ?? all.find((candidate) => candidate.name.toLowerCase().includes(wanted));

  if (!wanted || !entry) {
    return toast(`No sound called "${text.trim()}".`);
  }

  return trigger(entry);
}

function remember(entry, who, userId) {
  S.recent = [{ entry, who, userId, at: Date.now() }, ...S.recent.filter((item) => item.entry.id !== entry.id)].slice(0, 8);
  toast(`${entry.emoji || '🔊'} ${who} played ${entry.name}`);
  refresh();
}

/* ---------------------------------------------------------------- adding sounds */

/**
 * Turns any audio file into a soundboard clip: the first seconds, evened out in loudness, encoded
 * as Opus. A clip is a few kilobytes then, which is what makes sending it peer to peer painless.
 */
async function importFile(file, name, emoji) {
  if (file.size > LIMITS.importBytes) {
    throw new Error('That file is too large to open.');
  }

  const { ctx } = audio();
  const original = await file.arrayBuffer();
  const decoded = await ctx.decodeAudioData(original.slice(0)).catch(() => null);

  if (!decoded) {
    throw new Error('That file is not audio this app can read.');
  }

  const clip = trimAndNormalize(ctx, decoded);
  let bytes = await encodeOpus(ctx, clip).catch(() => null);
  let mime = 'audio/webm';

  if (!bytes || bytes.length > LIMITS.bytes) {
    // No Opus recorder here: keep the file as it is when it is already short and small.
    if (decoded.duration > LIMITS.seconds + 0.5 || original.byteLength > LIMITS.bytes) {
      throw new Error(`This device cannot shorten sounds. Use a clip under ${LIMITS.seconds} seconds and ${LIMITS.bytes / 1024} KB.`);
    }

    bytes = new Uint8Array(original);
    mime = MIMES.includes(file.type) ? file.type : 'audio/mpeg';
  }

  const id = await sha256Hex(bytes);

  await dbPut({ id, mime, bytes: bytes.buffer });
  S.buffers.set(id, clip);

  return {
    id,
    name: (name || file.name.replace(/\.[^.]+$/, '')).trim().slice(0, LIMITS.nameLength) || 'Sound',
    emoji: [...(emoji || '').trim()].slice(0, 4).join(''),
    bytes: bytes.length,
    ms: Math.round(clip.duration * 1000),
    mime,
    by: myId(),
    at: Date.now()
  };
}

function trimAndNormalize(ctx, decoded) {
  const length = Math.min(decoded.length, Math.floor(LIMITS.seconds * decoded.sampleRate));
  const channels = Math.min(2, decoded.numberOfChannels);
  const clip = ctx.createBuffer(channels, length, decoded.sampleRate);
  const fade = Math.min(length, Math.floor(0.03 * decoded.sampleRate));
  let peak = 0;

  for (let channel = 0; channel < channels; channel++) {
    const data = decoded.getChannelData(channel);

    for (let index = 0; index < length; index++) {
      peak = Math.max(peak, Math.abs(data[index]));
    }
  }

  // Quiet clips come up, loud ones come down: nobody has to ride the volume slider per sound.
  const gain = peak > 0 ? Math.min(4, 0.89 / peak) : 1;

  for (let channel = 0; channel < channels; channel++) {
    const from = decoded.getChannelData(channel);
    const to = clip.getChannelData(channel);

    for (let index = 0; index < length; index++) {
      to[index] = from[index] * gain * Math.min(1, (length - index) / fade);
    }
  }

  return clip;
}

async function encodeOpus(ctx, clip) {
  const type = 'audio/webm;codecs=opus';

  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported(type)) {
    return null;
  }

  await ctx.resume();

  const destination = ctx.createMediaStreamDestination();
  const source = ctx.createBufferSource();
  const recorder = new MediaRecorder(destination.stream, { mimeType: type, audioBitsPerSecond: 64_000 });
  const parts = [];
  const stopped = new Promise((resolve, reject) => {
    recorder.onstop = resolve;
    recorder.onerror = reject;
  });

  recorder.ondataavailable = (event) => parts.push(event.data);
  source.buffer = clip;
  source.connect(destination);
  source.onended = () => setTimeout(() => recorder.state !== 'inactive' && recorder.stop(), 150);
  recorder.start();
  source.start(ctx.currentTime + 0.05);
  await stopped;

  const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());

  // Make sure every app will be able to read what goes out.
  await ctx.decodeAudioData(bytes.buffer.slice(0));

  return bytes;
}

/** The built-in sounds, made from scratch. */
function synthesize(ctx, id) {
  const rate = ctx.sampleRate;
  const make = (seconds, sample) => {
    const clip = ctx.createBuffer(1, Math.floor(seconds * rate), rate);
    const data = clip.getChannelData(0);

    for (let index = 0; index < data.length; index++) {
      data[index] = Math.max(-1, Math.min(1, sample(index / rate, index)));
    }

    return clip;
  };
  const saw = (phase) => 2 * (phase - Math.floor(phase + 0.5));
  const fadeOut = (time, start, end) => time < start ? 1 : Math.max(0, 1 - (time - start) / (end - start));
  let seed = 1;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 1073741824) - 1;

  switch (id) {
    case 'builtin:airhorn':
      return make(1.1, (t) => 0.3 * (saw(t * 466) + saw(t * 470) + saw(t * 587)) * Math.min(1, t * 40) * fadeOut(t, 0.9, 1.1));
    case 'builtin:sad-horn':
      return make(2.4, (t) => {
        const note = Math.min(3, Math.floor(t / 0.55));
        const frequency = [293, 277, 261, 246][note] * (note === 3 ? 1 - 0.04 * Math.sin((t - 1.65) * 30) * (t - 1.65) : 1);
        const local = t - note * 0.55;

        return 0.4 * saw(t * frequency) * Math.min(1, local * 30) * (note === 3 ? fadeOut(t, 1.9, 2.4) : fadeOut(local, 0.4, 0.55));
      });
    case 'builtin:rimshot':
      return make(1.3, (t) => {
        const hit = (at, tone) => t < at ? 0 : Math.exp(-(t - at) * 18) * (0.6 * Math.sin((t - at) * tone * 6.283) + 0.3 * noise());
        const cymbal = t < 0.45 ? 0 : Math.exp(-(t - 0.45) * 4) * 0.45 * noise();

        return hit(0, 180) + hit(0.18, 140) + cymbal;
      });
    case 'builtin:quack':
      return make(0.35, (t) => 0.5 * saw(t * (520 - 900 * t)) * Math.sin(t * 6.283 * 38) ** 2 * fadeOut(t, 0.2, 0.35));
    case 'builtin:crickets':
      return make(2.2, (t) => 0.3 * Math.sin(t * 6.283 * 4300) * (Math.sin(t * 6.283 * 38) > 0.2 ? 1 : 0) * (t % 0.7 < 0.35 ? 1 : 0) * fadeOut(t, 1.9, 2.2));
    default:
      return make(1.2, (t) => 0.45 * (Math.sin(t * 6.283 * 1318) + 0.5 * Math.sin(t * 6.283 * 2637)) * Math.exp(-t * 4));
  }
}

/* ---------------------------------------------------------------- storage */

function db() {
  S.db ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => request.result.createObjectStore('audio', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return S.db;
}

async function dbGet(id) {
  const opened = await db();

  return new Promise((resolve) => {
    const request = opened.transaction('audio').objectStore('audio')
      .get(id);

    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => resolve(null);
  });
}

async function dbPut(record) {
  const opened = await db();

  return new Promise((resolve, reject) => {
    const transaction = opened.transaction('audio', 'readwrite');

    transaction.objectStore('audio').put(record);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
}

async function readJson(read, fallback = {}) {
  try {
    return await read() ?? fallback;
  } catch {
    return fallback;
  }
}

function savePrefs() {
  audio();
  void S.api.clientData.write('prefs', S.prefs).catch(logError);
}

function saveLibrary() {
  void S.api.clientData.write('library', S.library).catch(logError);
}

/* ---------------------------------------------------------------- small helpers */

async function sha256Hex(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes) {
  let text = '';

  for (let index = 0; index < bytes.length; index += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }

  return btoa(text);
}

function fromBase64(text) {
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    return new Uint8Array();
  }
}

function concat(parts) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;

  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }

  return bytes;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logError(error) {
  S?.api.logger.warn('Soundboard', String(error?.message ?? error));
}

/* ---------------------------------------------------------------- what the person sees */

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);

  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) {
      node.addEventListener(name.slice(2), value);
    } else if (value !== false && value != null) {
      node.setAttribute(name, value === true ? '' : value);
    }
  }

  node.append(...children.filter((child) => child != null && child !== false));

  return node;
}

function toast(text) {
  const node = el('div', { class: 'tsb-toast' }, text);

  S.toasts.append(node);
  setTimeout(() => node.remove(), 2600);
}

function setStatus(text) {
  S.status = text;
  refresh();
}

/** Every panel and the dialog are drawn from the same state, again after each change. */
function view(kind) {
  const root = el('section', { class: `tsb tsb-${kind}`, 'data-tsb-view': kind });

  draw(root);

  return root;
}

function refresh() {
  document.querySelectorAll('[data-tsb-view]').forEach((root) => draw(root));
}

function draw(root) {
  if (!S) {
    return;
  }

  const kind = root.getAttribute('data-tsb-view');

  root.replaceChildren(...(kind === 'panel' ? drawPanel() : drawDialog()).filter(Boolean));
}

function tile(entry) {
  const selected = S.edit && S.selected === entry.id;

  return el('button', {
    type: 'button',
    class: `tsb-tile${selected ? ' tsb-selected' : ''}`,
    title: entry.ms ? `${entry.name} · ${(entry.ms / 1000).toFixed(1)} s` : entry.name,
    'aria-pressed': S.edit ? String(selected) : null,
    onclick: () => {
      if (S.edit) {
        S.selected = selected ? null : entry.id;
        refresh();
      } else {
        void trigger(entry).catch(logError);
      }
    }
  }, el('span', { class: 'tsb-emoji', 'aria-hidden': 'true' }, entry.emoji || '🔊'), el('span', { class: 'tsb-name' }, entry.name));
}

function grid(entries, empty) {
  return entries.length ? el('div', { class: 'tsb-grid' }, ...entries.map(tile)) : el('p', { class: 'tsb-muted' }, empty);
}

function drawPanel() {
  const entries = [...boardEntries(), ...BUILTINS];

  return [
    grid(entries.slice(0, 12), 'No sounds yet.'),
    el('button', { type: 'button', class: 'tsb-link', onclick: openOverlay }, entries.length > 12 ? `All ${entries.length} sounds` : 'Add and manage sounds'),
    myVoice() ? null : el('p', { class: 'tsb-muted' }, 'Join a voice channel to play to others.')
  ];
}

function drawDialog() {
  const tabs = [['server', 'This server'], ['mine', 'My sounds'], ['settings', 'Settings']];

  return [
    el('header', { class: 'tsb-row' },
      el('h2', {}, 'Soundboard'),
      el('span', { class: 'tsb-muted' }, myVoice() ? 'Playing to your voice channel' : 'Not in voice: only you hear the sounds'),
      el('button', { type: 'button', class: 'tsb-link', 'aria-label': 'Close soundboard', onclick: closeOverlay }, '✕')),
    el('nav', { class: 'tsb-row', role: 'tablist' }, ...tabs.map(([id, label]) => el('button', {
      type: 'button',
      role: 'tab',
      class: `tsb-tab${S.tab === id ? ' tsb-active' : ''}`,
      'aria-selected': String(S.tab === id),
      onclick: () => {
        S.tab = id;
        S.selected = null;
        refresh();
      }
    }, label))),
    ...(S.tab === 'settings' ? drawSettings() : drawSounds()),
    el('p', { class: 'tsb-status', role: 'status' }, S.status)
  ];
}

function drawSounds() {
  const onServer = S.tab === 'server';
  const entries = onServer ? [...boardEntries(), ...BUILTINS] : S.library;
  const selected = S.edit && S.selected ? entries.find((entry) => entry.id === S.selected) : null;

  return [
    grid(entries, onServer ? 'Nothing here yet. Add the first sound below.' : 'Sounds you add here are yours on every server.'),
    el('div', { class: 'tsb-row' },
      el('button', { type: 'button', class: 'tsb-button', onclick: stopAll }, 'Stop all'),
      el('button', {
        type: 'button',
        class: `tsb-button${S.edit ? ' tsb-active' : ''}`,
        'aria-pressed': String(S.edit),
        onclick: () => {
          S.edit = !S.edit;
          S.selected = null;
          refresh();
        }
      }, S.edit ? 'Done' : 'Manage')),
    selected ? drawActions(selected, onServer) : null,
    drawUpload(onServer),
    onServer && S.recent.length ? el('div', {},
      el('h3', {}, 'Recently played'),
      ...S.recent.map((item) => el('div', { class: 'tsb-row tsb-recent' },
        el('span', {}, `${item.entry.emoji || '🔊'} ${item.entry.name}`),
        el('span', { class: 'tsb-muted' }, item.who),
        HASH.test(item.entry.id) && !S.library.some((entry) => entry.id === item.entry.id)
          ? el('button', { type: 'button', class: 'tsb-link', onclick: () => keep(item.entry) }, 'Save to my sounds')
          : null))) : null
  ];
}

function drawActions(entry, onServer) {
  const custom = HASH.test(entry.id);
  const mayRemove = !onServer || (custom && (entry.by === myId() || isStaff(myId())));
  const isEntrance = S.prefs.entrance === entry.id;

  return el('div', { class: 'tsb-row tsb-actions' },
    el('strong', {}, `${entry.emoji || '🔊'} ${entry.name}`),
    el('button', { type: 'button', class: 'tsb-button', onclick: () => void playLocal(entry.id) }, 'Preview'),
    el('button', {
      type: 'button',
      class: 'tsb-button',
      onclick: () => {
        S.prefs.entrance = isEntrance ? null : entry.id;
        savePrefs();
        setStatus(isEntrance ? 'Entrance sound cleared.' : `"${entry.name}" plays when you join a voice channel.`);
      }
    }, isEntrance ? 'Clear entrance sound' : 'Use as entrance sound'),
    custom && onServer ? el('button', { type: 'button', class: 'tsb-button', onclick: () => keep(entry) }, 'Save to my sounds') : null,
    custom && !onServer ? el('button', {
      type: 'button',
      class: 'tsb-button',
      onclick: () => void changeBoard({ ...entry, by: myId(), at: Date.now() }).then(() => setStatus(`"${entry.name}" is on this server's board.`))
    }, 'Add to this server') : null,
    mayRemove ? el('button', {
      type: 'button',
      class: 'tsb-button tsb-danger',
      onclick: () => {
        S.selected = null;

        if (onServer) {
          void changeBoard({ ...entry, at: Date.now(), del: true, delBy: myId() }).then(() => setStatus(`Removed "${entry.name}" for everyone.`));
        } else {
          S.library = S.library.filter((candidate) => candidate.id !== entry.id);
          saveLibrary();
          setStatus(`Removed "${entry.name}" from your sounds.`);
        }
      }
    }, 'Remove') : null);
}

function drawUpload(onServer) {
  const name = el('input', { type: 'text', class: 'tsb-input', placeholder: 'Name', maxlength: LIMITS.nameLength, 'aria-label': 'Sound name' });
  // The dialog is drawn again whenever something changes; what was typed stays.
  name.value = S.draft.name;
  name.addEventListener('input', () => (S.draft.name = name.value));
  const emoji = el('input', { type: 'text', class: 'tsb-input tsb-short', placeholder: '😀', maxlength: 8, 'aria-label': 'Sound emoji' });
  emoji.value = S.draft.emoji;
  emoji.addEventListener('input', () => (S.draft.emoji = emoji.value));
  const file = el('input', {
    type: 'file',
    accept: 'audio/*,video/webm,video/mp4',
    class: 'tsb-file',
    'aria-label': 'Audio file',
    onchange: async () => {
      const chosen = file.files?.[0];

      if (!chosen) {
        return;
      }

      setStatus('Preparing the sound…');

      try {
        const entry = await importFile(chosen, name.value, emoji.value);

        if (onServer) {
          await changeBoard(entry);
        } else {
          keep(entry);
        }

        S.draft = { name: '', emoji: '' };
        setStatus(`Added "${entry.name}" (${Math.ceil(entry.bytes / 1024)} KB).`);
      } catch (error) {
        setStatus(error?.message ?? 'That sound could not be added.');
      }
    }
  });

  return el('div', { class: 'tsb-row tsb-upload' },
    el('h3', {}, onServer ? 'Add a sound for everyone' : 'Add a sound of your own'),
    name, emoji, file,
    el('p', { class: 'tsb-muted' }, `Any audio file. The first ${LIMITS.seconds} seconds are kept.`));
}

function drawSettings() {
  const people = S.api.users.list().filter((user) => (user.oderId || user.id) !== myId());

  return [
    el('label', { class: 'tsb-row' }, 'Soundboard volume',
      el('input', {
        type: 'range',
        min: '0',
        max: '100',
        value: String(Math.round(S.prefs.volume * 100)),
        oninput: (event) => {
          S.prefs.volume = Number(event.target.value) / 100;
          savePrefs();
        }
      })),
    el('label', { class: 'tsb-row' },
      el('input', {
        type: 'checkbox',
        checked: S.prefs.muted,
        onchange: (event) => {
          S.prefs.muted = event.target.checked;
          savePrefs();
        }
      }), 'Mute the soundboard for me'),
    el('h3', {}, 'Mute sounds from'),
    people.length ? el('div', {}, ...people.map((user) => {
      const id = user.oderId || user.id;

      return el('label', { class: 'tsb-row' },
        el('input', {
          type: 'checkbox',
          checked: S.prefs.mutedUsers.includes(id),
          onchange: (event) => {
            S.prefs.mutedUsers = event.target.checked ? [...new Set([...S.prefs.mutedUsers, id])] : S.prefs.mutedUsers.filter((muted) => muted !== id);
            savePrefs();
          }
        }), user.displayName || user.username);
    })) : el('p', { class: 'tsb-muted' }, 'Nobody else is here.')
  ];
}

function keep(entry) {
  if (!S.library.some((candidate) => candidate.id === entry.id)) {
    S.library = [...S.library, { ...entry, at: Date.now() }];
    saveLibrary();
  }

  setStatus(`"${entry.name}" is in your sounds.`);
}

function openOverlay() {
  if (S.overlay) {
    return;
  }

  const dialog = view('dialog');

  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-label', 'Soundboard');

  const backdrop = el('div', {
    class: 'tsb-backdrop',
    onpointerdown: (event) => event.target === backdrop && closeOverlay(),
    onkeydown: (event) => event.key === 'Escape' && closeOverlay()
  }, dialog);

  S.status = '';
  S.overlay = S.api.ui.mountElement('dialog', { target: 'body', element: backdrop });
}

function closeOverlay() {
  S?.overlay?.dispose();

  if (S) {
    S.overlay = null;
    S.edit = false;
    S.selected = null;
  }
}

const CSS = `
.tsb { color: hsl(var(--foreground, 0 0% 98%)); font-size: 13px; display: flex; flex-direction: column; gap: 10px; }
.tsb h2 { font-size: 16px; font-weight: 600; margin: 0; }
.tsb h3 { font-size: 12px; font-weight: 600; margin: 6px 0 2px; width: 100%; }
.tsb p { margin: 0; }
.tsb-panel { padding: 8px; }
.tsb-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tsb-row > h2, .tsb-row > strong { margin-right: auto; }
.tsb-muted { color: hsl(var(--muted-foreground, 240 5% 65%)); font-size: 12px; }
.tsb-status { min-height: 16px; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(92px, 1fr)); gap: 6px; }
.tsb-panel .tsb-grid { grid-template-columns: repeat(auto-fill, minmax(64px, 1fr)); }
.tsb-tile { display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 8px 4px; cursor: pointer;
  border-radius: 8px; border: 1px solid hsl(var(--border, 240 4% 16%)); background: hsl(var(--secondary, 240 4% 16%));
  color: inherit; min-width: 0; transition: transform .08s, background .12s; }
.tsb-tile:hover { background: hsl(var(--accent, 240 4% 22%)); }
.tsb-tile:active { transform: scale(.94); }
.tsb-tile.tsb-selected { outline: 2px solid hsl(var(--primary, 262 83% 58%)); }
.tsb-emoji { font-size: 20px; line-height: 1; }
.tsb-name { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.tsb-button, .tsb-tab, .tsb-input { border-radius: 6px; border: 1px solid hsl(var(--border, 240 4% 16%));
  background: hsl(var(--secondary, 240 4% 16%)); color: inherit; padding: 5px 10px; font-size: 12px; }
.tsb-button, .tsb-tab, .tsb-link { cursor: pointer; }
.tsb-active { background: hsl(var(--primary, 262 83% 58%)); color: hsl(var(--primary-foreground, 0 0% 100%)); }
.tsb-danger { color: hsl(0 80% 65%); }
.tsb-link { align-self: flex-start; background: none; border: 0; color: hsl(var(--primary, 262 83% 58%)); padding: 2px 4px; font-size: 12px; }
.tsb-input { flex: 1 1 120px; min-width: 0; }
.tsb-short { flex: 0 0 56px; }
.tsb-file { flex: 1 1 100%; font-size: 12px; }
.tsb-upload, .tsb-actions { border-top: 1px solid hsl(var(--border, 240 4% 16%)); padding-top: 8px; }
.tsb-backdrop { position: fixed; inset: 0; z-index: 9000; display: grid; place-items: center; background: rgb(0 0 0 / .55); }
.tsb-dialog { width: min(560px, calc(100vw - 24px)); max-height: min(640px, calc(100vh - 24px)); overflow: auto; padding: 16px;
  border-radius: 12px; border: 1px solid hsl(var(--border, 240 4% 16%)); background: hsl(var(--card, 240 10% 4%)); }
.tsb-toasts { position: fixed; left: 16px; bottom: 16px; z-index: 9001; display: flex; flex-direction: column; gap: 6px; pointer-events: none; }
.tsb-toast { padding: 6px 10px; border-radius: 8px; font-size: 12px; color: hsl(var(--foreground, 0 0% 98%));
  background: hsl(var(--card, 240 10% 4%)); border: 1px solid hsl(var(--border, 240 4% 16%)); }
`;
