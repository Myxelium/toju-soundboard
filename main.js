/**
 * Toju Soundboard: a peer-to-peer soundboard for voice channels.
 *
 * How it works (see README.md for the long version):
 *  - A sound is named by the SHA-256 of its audio bytes. Nobody uploads it anywhere.
 *  - Playing a sound sends a tiny message with that name to the people in the voice channel.
 *    Every app plays it locally from its own cache, mixed at its own soundboard volume.
 *  - An app that does not have the audio yet asks the sender for it over the data channel,
 *    checks the hash, and keeps it. A sound travels once per person, ever.
 *  - The server board (names, emoji, who added what) and the server's rules (who may play and
 *    add) are small records that apps merge with each other whenever they meet. The last change
 *    wins; removals are kept as tombstones. Every app applies the rules to what it receives.
 */

const TOPIC = 'toju.soundboard/v1';
const DB_NAME = 'toju-soundboard';
const LIMITS = {
  seconds: 20,
  minSeconds: 0.1,
  bytes: 512 * 1024,
  importBytes: 40 * 1024 * 1024,
  importSeconds: 15 * 60,
  recordSeconds: 30,
  boardEntries: 300,
  nameLength: 32,
  cooldownMs: 500,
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
const ROLE_ADMIN = 'system-admin';
const ROLE_MODERATOR = 'system-moderator';
const ROLE_EVERYONE = 'system-everyone';
const AUDIENCES = ['everyone', 'roles', 'staff'];
const DEFAULT_RULES = {
  play: 'everyone', playRoles: [], add: 'everyone', addRoles: [],
  personal: true, entrance: true, seconds: 10, cooldown: 0, blocked: [], at: 0, by: ''
};

/** Sounds every app can make by itself, so they are never stored or sent. */
const BUILTINS = [
  { id: 'builtin:airhorn', name: 'Airhorn', emoji: '📣', ms: 1100 },
  { id: 'builtin:sad-horn', name: 'Sad horn', emoji: '🎺', ms: 2400 },
  { id: 'builtin:rimshot', name: 'Ba dum tss', emoji: '🥁', ms: 1300 },
  { id: 'builtin:quack', name: 'Quack', emoji: '🦆', ms: 350 },
  { id: 'builtin:crickets', name: 'Crickets', emoji: '🦗', ms: 2200 },
  { id: 'builtin:ding', name: 'Ding', emoji: '🔔', ms: 1200 }
];

const svg = (paths) => `<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICONS = {
  board: svg('<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>'),
  volume: svg('<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>'),
  muted: svg('<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/>'),
  settings: svg('<path d="M4 6h10"/><path d="M18 6h2"/><circle cx="16" cy="6" r="2"/><path d="M4 12h2"/><path d="M10 12h10"/><circle cx="8" cy="12" r="2"/><path d="M4 18h10"/><path d="M18 18h2"/><circle cx="16" cy="18" r="2"/>'),
  plus: svg('<path d="M12 5v14"/><path d="M5 12h14"/>'),
  mic: svg('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1"/><path d="M12 18v4"/>'),
  stop: svg('<rect x="6" y="6" width="12" height="12" rx="2"/>'),
  play: svg('<path d="m7 4 13 8-13 8z"/>'),
  back: svg('<path d="m15 18-6-6 6-6"/>'),
  more: svg('<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>'),
  star: svg('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z"/>'),
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>')
};
const VOICE_BUTTON = 'inline-flex h-10 w-10 items-center justify-center rounded-md border transition-colors';
const VOICE_BUTTON_IDLE = 'border-border bg-card text-foreground hover:bg-secondary/70';
const VOICE_BUTTON_OPEN = 'border-primary/20 bg-primary/10 text-primary hover:bg-primary/15';

let S = null;

export async function activate(context) {
  const { api } = context;

  S = {
    api,
    prefs: { volume: 0.6, muted: false, mutedUsers: [], entrance: null, favorites: [], notices: true },
    library: [],
    boards: new Map(),
    rules: new Map(),
    learned: new Map(),
    serverId: null,
    voiceKey: null,
    buffers: new Map(),
    pending: new Map(),
    buckets: new Map(),
    playing: [],
    lastPlayAt: 0,
    lastHelloAt: 0,
    ctx: null,
    gain: null,
    db: null,
    view: 'board',
    query: '',
    status: '',
    editor: null,
    pop: null,
    popMount: null,
    button: null,
    buttonMount: null,
    notices: null,
    hostButton: false,
    hostControl: null
  };

  Object.assign(S.prefs, await readJson(() => api.clientData.read('prefs')));
  S.library = sanitizeEntries(await readJson(() => api.clientData.read('library'), []));

  const style = document.createElement('style');

  style.textContent = STYLES;
  S.notices = el('div', { class: 'tsb-toasts', 'aria-live': 'polite' });

  context.subscriptions.push(
    api.ui.mountElement('styles', { target: 'head', element: style }),
    api.ui.mountElement('toasts', { target: themedRoot(), element: S.notices }),
    api.messageBus.subscribe({ topic: TOPIC, handler: (envelope) => void onMessage(envelope).catch(logError) }),
    api.ui.registerToolbarAction('open', { icon: '🔊', label: 'Soundboard', run: () => togglePopover(true) }),
    // On a person's profile card. Apps that do not show profile actions yet simply never call it.
    api.ui.registerProfileAction('mute', {
      icon: '🔇',
      label: 'Mute or unmute soundboard',
      run: (action) => toggleMutedUser(action?.targetUser)
    }),
    api.commands.register('soundboard', { name: 'soundboard', description: 'Open the soundboard', scope: 'server', run: () => togglePopover(true) }),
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
  const outside = (event) => {
    if (S.pop && !S.pop.contains(event.target) && !S.button?.contains(event.target)) {
      closePopover();
    }
  };
  const escape = (event) => event.key === 'Escape' && S.pop && (S.view === 'board' ? closePopover() : show('board'));
  // The voice controls come and go with the page: the button follows them.
  let queued = false;
  const observer = new MutationObserver(() => {
    if (!queued) {
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        S && ensureVoiceButton();
      });
    }
  });

  document.addEventListener('pointerdown', unlock, { capture: true });
  document.addEventListener('pointerdown', outside);
  document.addEventListener('keydown', escape);
  window.addEventListener('resize', placePopover);
  observer.observe(document.body, { childList: true, subtree: true });

  const timer = setInterval(() => void tick().catch(logError), 1000);

  context.subscriptions.push({
    dispose: () => {
      clearInterval(timer);
      observer.disconnect();
      document.removeEventListener('pointerdown', unlock, { capture: true });
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('resize', placePopover);
      closePopover();
      S.buttonMount?.dispose();
      stopAll();
      void S.ctx?.close().catch(() => undefined);
      void S.db?.then((opened) => opened.close()).catch(() => undefined);
      S = null;
    }
  });

  if (typeof api.ui.registerVoiceControl === 'function') {
    // The app draws the button itself, with its own look, wherever it shows voice controls.
    S.hostControl = api.ui.registerVoiceControl('open', {
      renderIcon: () => el('span', { html: ICONS.board }).firstChild,
      label: 'Soundboard',
      isActive: () => !!S?.pop,
      run: (control) => {
        S.button = control.anchor ?? null;
        togglePopover();
      }
    });
    context.subscriptions.push(S.hostControl);
    S.hostButton = true;
  }

  ensureVoiceButton();
  await tick();
}

export function ready(context) {
  context.api.logger.info('Soundboard ready');
}

/* ---------------------------------------------------------------- who, where and what they may do */

function me() {
  return S.api.users.getCurrent();
}

/**
 * Every id this person goes by in the open server. A server on another signal server knows them
 * under an id of its own there, which the app does not tell a plugin: the peers do (`you`).
 */
function selfIds() {
  const user = me();

  return [S.api.server.getCurrentMember?.()?.id, S.learned.get(S.serverId), user?.oderId, user?.id].filter(Boolean);
}

function myId() {
  return selfIds()[0] ?? '';
}

function isMe(userId) {
  return !!userId && selfIds().includes(userId);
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

function personName(userId) {
  if (isMe(userId)) {
    return 'You';
  }

  const server = S.api.server.getCurrent();
  const person = S.api.users.list().find((user) => user.oderId === userId || user.id === userId)
    ?? server?.members?.find((member) => member.oderId === userId || member.id === userId);

  return person?.displayName || person?.username || 'Someone';
}

function roleIdsOf(userId) {
  const ids = isMe(userId) ? selfIds() : [userId];

  return (S.api.server.getCurrent()?.roleAssignments ?? [])
    .filter((assignment) => ids.includes(assignment.userId) || ids.includes(assignment.oderId))
    .flatMap((assignment) => assignment.roleIds ?? []);
}

/** `owner`, `admin`, `moderator` or `member`, read from the server's own record. */
function levelOf(userId) {
  const server = S.api.server.getCurrent();

  if (!userId || !server) {
    return 'member';
  }

  if (server.hostId === userId || (isMe(userId) && selfIds().includes(server.hostId))) {
    return 'owner';
  }

  const roleIds = roleIdsOf(userId);
  const listed = isMe(userId) ? null : S.api.users.list().find((user) => user.oderId === userId || user.id === userId)?.role;

  if (roleIds.includes(ROLE_ADMIN) || listed === 'admin') {
    return 'admin';
  }

  return roleIds.includes(ROLE_MODERATOR) || listed === 'moderator' ? 'moderator' : 'member';
}

function rules() {
  return S.rules.get(S.serverId) ?? DEFAULT_RULES;
}

/** Whether the server's rules let this person `play` or `add`. Staff always may. */
function can(userId, what) {
  if (levelOf(userId) !== 'member') {
    return true;
  }

  const current = rules();
  const ids = isMe(userId) ? selfIds() : [userId];

  if (current.blocked.some((blocked) => ids.includes(blocked))) {
    return false;
  }

  return current[what] === 'everyone' || (current[what] === 'roles' && roleIdsOf(userId).some((roleId) => current[`${what}Roles`].includes(roleId)));
}

/** Removing other people's sounds and blocking members: the owner, admins and moderators. */
function canModerate(userId) {
  return levelOf(userId) !== 'member';
}

/** Changing the rules: the owner and admins. */
function canSetRules(userId) {
  return ['owner', 'admin'].includes(levelOf(userId));
}

function audienceText(what) {
  const current = rules();

  if (current[what] === 'everyone') {
    return 'everyone';
  }

  const roles = S.api.server.getCurrent()?.roles ?? [];
  const names = current[`${what}Roles`].map((roleId) => roles.find((role) => role.id === roleId)?.name).filter(Boolean);

  return current[what] === 'roles' && names.length ? `${names.join(', ')} and staff` : 'staff';
}

/* ---------------------------------------------------------------- the loop */

async function tick() {
  const serverId = S.api.server.getCurrent()?.id ?? null;

  if (serverId !== S.serverId) {
    S.serverId = serverId;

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

    if (joined && S.prefs.entrance && rules().entrance) {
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
    case 'you': return learnOwnId(payload);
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

  // The server's rules, applied here: what the sender's app thinks of them does not matter.
  if (!can(senderId, 'play') || (!isShared(entry.id) && !rules().personal && !canModerate(senderId))) {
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

  const seconds = await playLocal(entry.id);

  if (seconds) {
    announce(entry, senderId, seconds);
  }
}

/** A few in a row are fine; a flood from one person is not. The server can ask for more patience. */
function takeToken(senderId) {
  const now = Date.now();
  const slow = rules().cooldown * 1000;
  const burst = slow ? 1 : LIMITS.senderBurst;
  const bucket = S.buckets.get(senderId) ?? { tokens: burst, at: now };

  bucket.tokens = Math.min(burst, bucket.tokens + (now - bucket.at) / Math.max(slow * 0.9, LIMITS.senderRefillMs));
  bucket.at = now;
  S.buckets.set(senderId, bucket);

  if (bucket.tokens < 1) {
    return false;
  }

  bucket.tokens -= 1;

  return true;
}

async function onHello(envelope, payload) {
  if (payload.server !== S.serverId) {
    return;
  }

  if (payload.digest !== await digest(S.serverId)) {
    sendBoard(envelope.sourcePeerId, { wantBack: true, you: envelope.sourceUserId });
  } else {
    send({ t: 'you', server: S.serverId, you: envelope.sourceUserId }, envelope.sourcePeerId);
  }
}

/** A peer says under which id it knows this person. Taken only when the server lists such a member. */
function learnOwnId(payload) {
  const members = S.api.server.getCurrent()?.members ?? [];

  if (payload.server === S.serverId && typeof payload.you === 'string' && S.learned.get(S.serverId) !== payload.you
    && members.some((member) => member.id === payload.you || member.oderId === payload.you)) {
    S.learned.set(S.serverId, payload.you);
    refresh();
  }
}

async function onBoard(envelope, payload) {
  if (payload.server !== S.serverId || !Array.isArray(payload.entries)) {
    return;
  }

  learnOwnId(payload);

  const senderId = findSender(envelope)?.oderId || envelope.sourceUserId || '';
  let entries = sanitizeEntries(payload.entries.slice(0, LIMITS.boardEntries * 2));
  let incomingRules = payload.rules ? sanitizeRules(payload.rules) : null;

  // A change that comes straight from the person who made it carries the id the connection gives them.
  if (payload.fresh) {
    entries = entries.map((entry) => entry.del ? { ...entry, delBy: senderId } : { ...entry, by: senderId });
    incomingRules = incomingRules && { ...incomingRules, by: senderId };
  }

  if (incomingRules) {
    await mergeRules(S.serverId, incomingRules);
  }

  await merge(S.serverId, entries);

  if (payload.wantBack) {
    sendBoard(envelope.sourcePeerId, { you: envelope.sourceUserId });
  }

  // Fetch what is new now, one at a time, so that the first play is instant.
  for (const entry of entries) {
    if (!S || entry.del || !isShared(entry.id) || await hasAudio(entry.id)) {
      continue;
    }

    await fetchAudio(entry, envelope.sourcePeerId);
  }
}

function sendBoard(targetPeerId, options = {}) {
  const entries = options.entries ?? [...(S.boards.get(S.serverId)?.values() ?? [])];
  const withRules = options.rules ?? (options.entries ? null : rules());

  send({
    t: 'board',
    server: S.serverId,
    entries,
    ...withRules?.at ? { rules: withRules } : {},
    ...options.wantBack ? { wantBack: true } : {},
    ...options.fresh ? { fresh: true } : {},
    ...options.you ? { you: options.you } : {}
  }, targetPeerId);
}

/* ---------------------------------------------------------------- the server board and its rules */

async function board(serverId) {
  let entries = S.boards.get(serverId);

  if (!entries) {
    const stored = sanitizeEntries(await readJson(() => S.api.serverData.read('board'), []));
    const oldest = Date.now() - LIMITS.tombstoneMs;

    entries = new Map(stored.filter((entry) => !entry.del || entry.at > oldest).map((entry) => [entry.id, entry]));
    S.boards.set(serverId, entries);
    S.rules.set(serverId, sanitizeRules(await readJson(() => S.api.serverData.read('rules'), null)) ?? DEFAULT_RULES);
  }

  return entries;
}

/** Last change wins, per sound. Each change counts only from someone the rules let make it. */
async function merge(serverId, incoming) {
  const entries = await board(serverId);
  let changed = false;

  for (const entry of incoming) {
    const held = entries.get(entry.id);

    if ((held && held.at >= entry.at) || entry.id.startsWith('builtin:')) {
      continue;
    }

    if (entry.del) {
      if (held && !(entry.delBy && (entry.delBy === held.by || canModerate(entry.delBy)))) {
        continue;
      }
    } else if (!can(entry.by, 'add') || entry.ms > rules().seconds * 1000 + 500
      || (!held && [...entries.values()].filter((candidate) => !candidate.del).length >= LIMITS.boardEntries)) {
      continue;
    }

    entries.set(entry.id, entry);
    changed = true;
  }

  if (changed) {
    await S.api.serverData.write('board', [...entries.values()]);
    refresh();
  }

  return changed;
}

async function mergeRules(serverId, incoming) {
  await board(serverId);

  const current = rules();
  // A moderator may change who is blocked, and nothing else.
  const onlyBlocked = Object.keys(DEFAULT_RULES).every((key) =>
    ['blocked', 'at', 'by'].includes(key) || JSON.stringify(incoming?.[key]) === JSON.stringify(current[key]));

  if (!incoming || incoming.at <= current.at || !(canSetRules(incoming.by) || (onlyBlocked && canModerate(incoming.by)))) {
    return false;
  }

  S.rules.set(serverId, incoming);
  await S.api.serverData.write('rules', incoming);
  refresh(true);

  return true;
}

async function digest(serverId) {
  const entries = [...(await board(serverId)).values()].map((entry) => `${entry.id}:${entry.at}:${entry.del ? 1 : 0}`).sort();

  return sha256Hex(new TextEncoder().encode([`rules:${rules().at}`, ...entries].join('\n')));
}

async function changeBoard(entry) {
  if (!S.serverId) {
    return setStatus('Open a server first.');
  }

  if (await merge(S.serverId, [entry])) {
    sendBoard(undefined, { entries: [entry], fresh: true });
  }
}

async function changeRules(change) {
  const next = sanitizeRules({ ...rules(), ...change, at: Date.now(), by: myId() });

  if (await mergeRules(S.serverId, next)) {
    sendBoard(undefined, { entries: [], rules: next, fresh: true });
  }
}

function boardEntries() {
  return [...(S.boards.get(S.serverId)?.values() ?? [])].filter((entry) => !entry.del).sort((a, b) => a.name.localeCompare(b.name));
}

/** On this server's board, or built in: a sound everyone here has, as opposed to a personal one. */
function isShared(id) {
  return id.startsWith('builtin:') || !!S.boards.get(S.serverId)?.get(id) && !S.boards.get(S.serverId).get(id).del;
}

function findEntry(id) {
  return BUILTINS.find((entry) => entry.id === id) ?? boardEntries().find((entry) => entry.id === id) ?? S.library.find((entry) => entry.id === id) ?? null;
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

function sanitizeRules(raw) {
  if (!raw || typeof raw !== 'object' || !(raw.at > 0) || !(raw.at <= Date.now() + 5 * 60_000)) {
    return null;
  }

  const ids = (list) => Array.isArray(list) ? [...new Set(list.filter((id) => typeof id === 'string' && id.length <= 80))].slice(0, 200) : [];

  return {
    play: AUDIENCES.includes(raw.play) ? raw.play : 'everyone',
    playRoles: ids(raw.playRoles),
    add: AUDIENCES.includes(raw.add) ? raw.add : 'everyone',
    addRoles: ids(raw.addRoles),
    personal: raw.personal !== false,
    entrance: raw.entrance !== false,
    seconds: Math.max(3, Math.min(LIMITS.seconds, Math.floor(Number(raw.seconds) || 10))),
    cooldown: Math.max(0, Math.min(60, Math.floor(Number(raw.cooldown) || 0))),
    blocked: ids(raw.blocked),
    at: Math.floor(raw.at),
    by: typeof raw.by === 'string' ? raw.by.slice(0, 80) : ''
  };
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

/** Plays a sound on this device. Resolves to its length in seconds, or 0 when it is not here. */
async function playLocal(id, options = {}) {
  const decoded = options.buffer ?? await buffer(id);

  if (!decoded || !S) {
    return 0;
  }

  const { ctx, gain } = audio();
  const source = ctx.createBufferSource();
  const length = options.length ?? decoded.duration;

  await ctx.resume().catch(() => undefined);
  source.buffer = decoded;
  source.connect(gain);
  source.onended = () => {
    if (S) {
      S.playing = S.playing.filter((candidate) => candidate !== source);
      options.onEnded?.();
    }
  };
  S.playing.push(source);

  while (S.playing.length > LIMITS.voices) {
    S.playing.shift().stop();
  }

  source.start(0, options.offset ?? 0, length);

  return length;
}

function stopAll() {
  S?.playing.splice(0).forEach((source) => {
    try {
      source.stop();
    } catch {
      // It had ended already.
    }
  });
  document.querySelectorAll('.tsb-playing').forEach((node) => node.classList.remove('tsb-playing'));
}

/** Plays a sound here and, when this person is in a voice channel, for everyone in it. */
async function trigger(entry, options = {}) {
  const now = Date.now();

  if (now - S.lastPlayAt < LIMITS.cooldownMs) {
    return;
  }

  const voice = options.onlyMe ? null : myVoice();

  if (voice && !can(myId(), 'play')) {
    return setStatus(`Only ${audienceText('play')} can play sounds in this server.`);
  }

  if (voice && !isShared(entry.id) && !rules().personal && !canModerate(myId())) {
    return setStatus('This server only allows sounds from its own board.');
  }

  S.lastPlayAt = now;

  const seconds = await playLocal(entry.id);

  if (!seconds) {
    return setStatus(`"${entry.name}" is not on this device yet. It arrives when someone who has it is online.`);
  }

  if (!voice) {
    markPlaying(entry.id, seconds);

    return options.quiet || options.onlyMe ? undefined : setStatus('You are not in a voice channel, so only you heard that.');
  }

  const { id, name, emoji, bytes, ms, mime } = entry;

  send({ t: 'play', id, name, emoji, bytes, ms, mime, voice });
  announce(entry, myId(), seconds);
  S.status = '';
}

function playByName(text) {
  const wanted = text.trim().toLowerCase();
  const all = [...boardEntries(), ...S.library, ...BUILTINS];
  const entry = all.find((candidate) => candidate.name.toLowerCase() === wanted) ?? all.find((candidate) => candidate.name.toLowerCase().includes(wanted));

  if (!wanted || !entry) {
    return notice(`No sound called "${text.trim()}".`);
  }

  return trigger(entry);
}

function announce(entry, userId, seconds) {
  markPlaying(entry.id, seconds);

  if (S.prefs.notices) {
    notice(`${entry.emoji || '🔊'} ${personName(userId)} played ${entry.name}`);
  }
}

/** The tile fills up for as long as the sound lasts. */
function markPlaying(id, seconds) {
  S.pop?.querySelectorAll(`[data-sound="${CSS.escape(id)}"]`).forEach((tile) => {
    tile.classList.remove('tsb-playing');
    tile.style.setProperty('--tsb-length', `${seconds}s`);
    void tile.offsetWidth;
    tile.classList.add('tsb-playing');
    setTimeout(() => tile.classList.remove('tsb-playing'), seconds * 1000 + 80);
  });
}

/* ---------------------------------------------------------------- making a clip */

async function decodeFile(file) {
  if (file.size > LIMITS.importBytes) {
    throw new Error('That file is too large to open.');
  }

  const decoded = await audio().ctx.decodeAudioData(await file.arrayBuffer()).catch(() => null);

  if (!decoded) {
    throw new Error('That file is not audio this app can read.');
  }

  if (decoded.duration > LIMITS.importSeconds) {
    throw new Error(`Use a file under ${LIMITS.importSeconds / 60} minutes.`);
  }

  return decoded;
}

/** Cuts the chosen stretch out of a decoded file, with short fades and, if asked, even loudness. */
function cutClip(ctx, decoded, start, end, options) {
  const from = Math.max(0, Math.floor(start * decoded.sampleRate));
  const length = Math.max(1, Math.min(decoded.length - from, Math.floor((end - start) * decoded.sampleRate)));
  const channels = Math.min(2, decoded.numberOfChannels);
  const clip = ctx.createBuffer(channels, length, decoded.sampleRate);
  const fadeIn = Math.min(length / 2, Math.floor((options.fade ? 0.01 : 0.002) * decoded.sampleRate));
  const fadeOut = Math.min(length / 2, Math.floor((options.fade ? 0.06 : 0.004) * decoded.sampleRate));
  let peak = 0;

  for (let channel = 0; channel < channels; channel++) {
    const data = decoded.getChannelData(channel);

    for (let index = from; index < from + length; index++) {
      peak = Math.max(peak, Math.abs(data[index]));
    }
  }

  // Quiet clips come up, loud ones come down: nobody has to ride the volume slider per sound.
  const gain = options.normalize && peak > 0 ? Math.min(4, 0.89 / peak) : 1;

  for (let channel = 0; channel < channels; channel++) {
    const source = decoded.getChannelData(channel);
    const target = clip.getChannelData(channel);

    for (let index = 0; index < length; index++) {
      target[index] = Math.max(-1, Math.min(1, source[from + index] * gain)) * Math.min(1, (index + 1) / fadeIn, (length - index) / fadeOut);
    }
  }

  return clip;
}

/** Encodes a clip as Opus, stores it under its hash and returns its record. */
async function storeClip(clip, name, emoji) {
  const { ctx } = audio();
  const bytes = await encodeOpus(ctx, clip);

  if (!bytes) {
    throw new Error('This device cannot encode sounds. Add this one from a desktop app or browser.');
  }

  if (bytes.length > LIMITS.bytes) {
    throw new Error('That clip is too large. Pick a shorter stretch.');
  }

  const id = await sha256Hex(bytes);

  await dbPut({ id, mime: 'audio/webm', bytes: bytes.buffer });
  S.buffers.set(id, clip);

  return {
    id,
    name: name.trim().slice(0, LIMITS.nameLength) || 'Sound',
    emoji: [...emoji.trim()].slice(0, 4).join(''),
    bytes: bytes.length,
    ms: Math.round(clip.duration * 1000),
    mime: 'audio/webm',
    by: myId(),
    at: Date.now()
  };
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

async function dbRun(mode, work) {
  const opened = await db();

  return new Promise((resolve, reject) => {
    const transaction = opened.transaction('audio', mode);
    const request = work(transaction.objectStore('audio'));

    transaction.oncomplete = () => resolve(request?.result ?? null);
    transaction.onerror = () => reject(transaction.error);
  });
}

function dbGet(id) {
  return dbRun('readonly', (store) => store.get(id)).catch(() => null);
}

function dbPut(record) {
  return dbRun('readwrite', (store) => store.put(record));
}

/** Forgets cached audio that is on no board this app has open and not among this person's sounds. */
async function clearUnused() {
  const keep = new Set([...S.library, ...[...S.boards.values()].flatMap((entries) => [...entries.values()])].map((entry) => entry.id));
  const stored = await dbRun('readonly', (store) => store.getAllKeys()) ?? [];
  const unused = stored.filter((id) => !keep.has(id));

  await dbRun('readwrite', (store) => {
    unused.forEach((id) => store.delete(id));
  });
  unused.forEach((id) => S.buffers.delete(id));

  return unused.length;
}

async function readJson(read, fallback = {}) {
  try {
    return await read() ?? fallback;
  } catch {
    return fallback;
  }
}

/** Whether this person's sounds are played here. Only for this listener: nobody else is told. */
function setUserMuted(id, muted) {
  S.prefs.mutedUsers = muted ? [...new Set([...S.prefs.mutedUsers, id])] : S.prefs.mutedUsers.filter((other) => other !== id);
  savePrefs();
}

/** The profile card's action: the card's person, not the one who clicked. */
function toggleMutedUser(user) {
  const id = user?.oderId || user?.id;

  if (!S || !id) {
    return;
  }

  if (isMe(id)) {
    return notice('That is you. Mute the whole soundboard from its volume control instead.');
  }

  const muted = !S.prefs.mutedUsers.includes(id);
  const name = user.displayName || user.username || 'this person';

  setUserMuted(id, muted);
  notice(muted ? `You will not hear soundboard sounds from ${name}.` : `You hear soundboard sounds from ${name} again.`);
  refresh(true);
}

function savePrefs() {
  audio();
  void S.api.clientData.write('prefs', S.prefs).catch(logError);
}

function saveLibrary() {
  void S.api.clientData.write('library', S.library).catch(logError);
}

function keep(entry) {
  if (!S.library.some((candidate) => candidate.id === entry.id)) {
    S.library = [...S.library, { ...entry, at: Date.now() }];
    saveLibrary();
  }

  setStatus(`"${entry.name}" is in your sounds, on every server.`);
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

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function logError(error) {
  S?.api.logger.warn('Soundboard', String(error?.message ?? error));
}

/** `el('button', { class: 'x', onclick }, child, ...)`. `html` sets markup this file wrote itself (icons). */
function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);

  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) {
      node.addEventListener(name.slice(2), value);
    } else if (name === 'html') {
      node.innerHTML = value;
    } else if (['value', 'checked', 'disabled', 'selected'].includes(name)) {
      node[name] = value;
    } else if (value !== false && value != null) {
      node.setAttribute(name, value === true ? '' : value);
    }
  }

  node.append(...children.flat(Infinity).filter((child) => child != null && child !== false));

  return node;
}

function iconButton(icon, label, onclick, extra = {}) {
  return el('button', { type: 'button', class: 'tsb-icon', title: label, 'aria-label': label, html: ICONS[icon], onclick, ...extra });
}

/* ---------------------------------------------------------------- the button and its popover */

/**
 * Theme Studio sets its colours, radii and effects on the app's root element, not on the page.
 * What is mounted inside it follows the theme the moment it changes.
 */
function themedRoot() {
  return document.querySelector('[data-theme-key="appRoot"]') ?? document.body;
}

/** Puts the soundboard button with the microphone, headphones and camera buttons, wherever they are. */
function ensureVoiceButton() {
  if (S.hostButton) {
    S.button = S.button?.isConnected ? S.button : document.querySelector('[data-plugin-voice-control="toju.soundboard:open"]');

    return;
  }

  if (S.button?.isConnected) {
    return;
  }

  const hangUp = document.querySelector('app-voice-controls button:has(ng-icon[name="lucidePhoneOff"])');

  S.buttonMount?.dispose();
  S.buttonMount = null;
  S.button = null;

  if (!hangUp) {
    return;
  }

  S.button = el('button', {
    type: 'button',
    title: 'Soundboard',
    'aria-label': 'Soundboard',
    'aria-haspopup': 'dialog',
    'aria-expanded': String(!!S.pop),
    'data-testid': 'soundboard-button',
    html: ICONS.board,
    onclick: () => togglePopover()
  });
  paintVoiceButton();
  S.buttonMount = S.api.ui.mountElement('voice-button', { target: hangUp, element: S.button, position: 'beforebegin' });
}

function paintVoiceButton() {
  S.hostControl?.refresh?.();

  if (S.button && !S.hostButton) {
    S.button.className = `tsb-voice-button ${VOICE_BUTTON} ${S.pop ? VOICE_BUTTON_OPEN : VOICE_BUTTON_IDLE}`;
    S.button.setAttribute('aria-expanded', String(!!S.pop));
  }
}

function togglePopover(open = !S.pop) {
  if (!open) {
    return closePopover();
  }

  if (!S.pop) {
    S.pop = el('section', { class: 'tsb tsb-pop', role: 'dialog', 'aria-label': 'Soundboard' });
    S.popMount = S.api.ui.mountElement('popover', { target: themedRoot(), element: S.pop });
    S.status = '';
    paintVoiceButton();
  }

  show('board');
  S.pop.querySelector('.tsb-search')?.focus();
}

function closePopover() {
  if (!S?.pop) {
    return;
  }

  closeEditor();
  S.popMount?.dispose();
  S.pop = null;
  S.popMount = null;
  S.view = 'board';
  S.query = '';
  paintVoiceButton();
}

/** Above the button when there is room, and always inside the window. */
function placePopover() {
  if (!S?.pop) {
    return;
  }

  const anchor = (S.button?.offsetParent ? S.button : document.querySelector('app-voice-controls'))?.getBoundingClientRect();
  const width = Math.min(392, window.innerWidth - 16);
  const style = S.pop.style;

  style.width = `${width}px`;

  if (!anchor) {
    Object.assign(style, { left: `${(window.innerWidth - width) / 2}px`, bottom: '', top: '12vh', maxHeight: '76vh' });

    return;
  }

  style.left = `${clamp(anchor.left + anchor.width / 2 - width / 2, 8, window.innerWidth - width - 8)}px`;

  if (anchor.top > window.innerHeight / 2) {
    Object.assign(style, { top: '', bottom: `${window.innerHeight - anchor.top + 10}px`, maxHeight: `${anchor.top - 22}px` });
  } else {
    Object.assign(style, { bottom: '', top: `${anchor.bottom + 10}px`, maxHeight: `${window.innerHeight - anchor.bottom - 22}px` });
  }
}

function notice(text) {
  const anchor = S.button?.offsetParent ? S.button.getBoundingClientRect() : null;
  const node = el('div', { class: 'tsb-toast' }, text);

  const pop = S.pop?.getBoundingClientRect();

  // Above the button, or beside the popover while it is open: never on top of either.
  if (pop) {
    const right = pop.right + 220 < window.innerWidth;

    Object.assign(S.notices.style, {
      left: right ? `${pop.right + 8}px` : '',
      right: right ? '' : `${window.innerWidth - pop.left + 8}px`,
      bottom: `${window.innerHeight - pop.bottom}px`
    });
  } else {
    Object.assign(S.notices.style, {
      left: anchor ? `${Math.max(8, anchor.left - 40)}px` : '16px',
      right: '',
      bottom: anchor ? `${window.innerHeight - anchor.top + 10}px` : '16px'
    });
  }
  S.notices.append(node);
  setTimeout(() => node.remove(), 2600);
}

function setStatus(text) {
  S.status = text;

  const line = S.pop?.querySelector('.tsb-status');

  if (line) {
    line.textContent = text;
  }
}

function show(view) {
  if (S.view === 'editor' && view !== 'editor') {
    closeEditor();
  }

  S.view = view;
  S.pop.replaceChildren(...({ board: boardView, editor: editorView, settings: settingsView }[view])().flat().filter(Boolean));
  placePopover();
}

/**
 * Something changed. The list of sounds is drawn again in place; the other views only when the
 * change is theirs (`whole`), so that nobody loses what they were typing or trimming.
 */
function refresh(whole = false) {
  if (!S?.pop) {
    return;
  }

  if (S.view === 'board') {
    const list = S.pop.querySelector('.tsb-list');
    const top = list?.scrollTop ?? 0;

    list?.replaceChildren(...soundList());
    list && (list.scrollTop = top);
    S.pop.querySelector('.tsb-context')?.replaceChildren(contextLine());
  } else if (whole && S.view === 'settings') {
    const top = S.pop.querySelector('.tsb-scroll')?.scrollTop ?? 0;

    show('settings');
    S.pop.querySelector('.tsb-scroll').scrollTop = top;
  }
}

/* ---------------------------------------------------------------- the sounds */

function boardView() {
  const slider = volumeSlider();

  return [
    el('header', { class: 'tsb-head' },
      el('input', {
        type: 'search',
        class: 'tsb-input tsb-search',
        placeholder: 'Search sounds',
        'aria-label': 'Search sounds',
        value: S.query,
        oninput: (event) => {
          S.query = event.target.value;
          refresh();
        },
        onkeydown: (event) => {
          const first = event.key === 'Enter' && S.query && S.pop.querySelector('.tsb-tile:not([disabled])');

          first && first.click();
        }
      }),
      ...slider,
      iconButton('settings', 'Soundboard settings', () => show('settings'))),
    el('p', { class: 'tsb-context tsb-muted' }, contextLine()),
    el('div', { class: 'tsb-list tsb-scroll', ondragover: (event) => event.preventDefault(), ondrop: dropFile }, soundList()),
    el('footer', { class: 'tsb-foot' },
      el('label', { class: 'tsb-button tsb-primary' },
        el('span', { html: ICONS.plus }), 'Add sound',
        el('input', { type: 'file', accept: 'audio/*,video/webm,video/mp4', class: 'tsb-hidden', 'aria-label': 'Audio file', onchange: (event) => void openFile(event.target.files?.[0]) })),
      el('button', { type: 'button', class: 'tsb-button', onclick: () => void record() }, el('span', { html: ICONS.mic }), 'Record'),
      el('span', { class: 'tsb-status', role: 'status' }, S.status),
      iconButton('stop', 'Stop all sounds', stopAll))
  ];
}

function volumeSlider() {
  const mute = iconButton(S.prefs.muted ? 'muted' : 'volume', S.prefs.muted ? 'Unmute the soundboard' : 'Mute the soundboard', () => {
    S.prefs.muted = !S.prefs.muted;
    savePrefs();
    S.view === 'board' ? show('board') : refresh(true);
  }, { 'aria-pressed': String(S.prefs.muted) });

  return [
    mute,
    el('input', {
      type: 'range',
      class: 'tsb-range',
      min: '0',
      max: '100',
      value: String(Math.round(S.prefs.volume * 100)),
      disabled: S.prefs.muted,
      title: 'Soundboard volume, for you only',
      'aria-label': 'Soundboard volume',
      oninput: (event) => {
        S.prefs.volume = Number(event.target.value) / 100;
        savePrefs();
      }
    })
  ];
}

function contextLine() {
  if (!myVoice()) {
    return 'You are not in a voice channel: only you hear the sounds.';
  }

  return can(myId(), 'play') ? 'Plays to your voice channel. Shift-click to hear a sound yourself first.' : `Only ${audienceText('play')} can play sounds in this server.`;
}

function soundList() {
  const wanted = S.query.trim().toLowerCase();
  const match = (entries) => wanted ? entries.filter((entry) => entry.name.toLowerCase().includes(wanted)) : entries;
  const shared = boardEntries();
  const all = [...shared, ...S.library, ...BUILTINS];
  const favorites = S.prefs.favorites.map((id) => all.find((entry) => entry.id === id)).filter(Boolean);
  const serverName = S.api.server.getCurrent()?.name ?? 'This server';
  const sections = [
    ['Favourites', match(favorites), null],
    [serverName, match(shared), can(myId(), 'add') ? 'Nothing here yet. Add the first sound for everyone.' : `Nothing here yet. Only ${audienceText('add')} can add sounds.`],
    ['My sounds', match(S.library.filter((entry) => !shared.some((other) => other.id === entry.id))), wanted ? null : 'Sounds you keep here are yours on every server.'],
    ['Built in', match(BUILTINS), null]
  ];
  const drawn = sections.filter(([, entries, empty]) => entries.length || (empty && !wanted)).map(([title, entries, empty]) =>
    el('section', {},
      el('h3', {}, title, entries.length ? el('span', { class: 'tsb-count' }, String(entries.length)) : null),
      entries.length ? el('div', { class: 'tsb-grid' }, entries.map(tile)) : el('p', { class: 'tsb-muted tsb-empty' }, empty)));

  return drawn.length ? drawn : [el('p', { class: 'tsb-muted tsb-empty' }, `No sound matches "${S.query.trim()}".`)];
}

function tile(entry) {
  const favorite = S.prefs.favorites.includes(entry.id);
  const allowed = !myVoice() || (can(myId(), 'play') && (isShared(entry.id) || rules().personal || canModerate(myId())));

  return el('div', { class: 'tsb-cell' },
    el('button', {
      type: 'button',
      class: `tsb-tile${allowed ? '' : ' tsb-denied'}`,
      'data-sound': entry.id,
      title: `${entry.name} · ${(entry.ms / 1000).toFixed(1)} s${entry.by ? ` · added by ${personName(entry.by)}` : ''}`,
      onclick: (event) => void trigger(entry, { onlyMe: event.shiftKey || !allowed }).catch(logError),
      oncontextmenu: (event) => {
        event.preventDefault();
        openMenu(entry, event.currentTarget);
      }
    }, el('span', { class: 'tsb-emoji', 'aria-hidden': 'true' }, entry.emoji || '🔊'), el('span', { class: 'tsb-name' }, entry.name)),
    el('button', {
      type: 'button',
      class: `tsb-corner tsb-star${favorite ? ' tsb-on' : ''}`,
      title: favorite ? 'Remove from favourites' : 'Add to favourites',
      'aria-label': `${favorite ? 'Remove' : 'Add'} ${entry.name} ${favorite ? 'from' : 'to'} favourites`,
      'aria-pressed': String(favorite),
      html: ICONS.star,
      onclick: () => {
        S.prefs.favorites = favorite ? S.prefs.favorites.filter((id) => id !== entry.id) : [...S.prefs.favorites, entry.id];
        savePrefs();
        refresh();
      }
    }),
    el('button', {
      type: 'button',
      class: 'tsb-corner tsb-more',
      title: 'More',
      'aria-label': `More for ${entry.name}`,
      html: ICONS.more,
      onclick: (event) => openMenu(entry, event.currentTarget)
    }));
}

function openMenu(entry, anchor) {
  S.pop.querySelector('.tsb-menu')?.remove();

  const custom = HASH.test(entry.id);
  const shared = custom && isShared(entry.id);
  const mine = S.library.some((candidate) => candidate.id === entry.id);
  const isEntrance = S.prefs.entrance === entry.id;
  const item = (label, run, danger) => el('button', {
    type: 'button',
    role: 'menuitem',
    class: danger ? 'tsb-danger' : '',
    onclick: () => {
      menu.remove();
      run();
    }
  }, label);
  const menu = el('div', { class: 'tsb-menu', role: 'menu', 'aria-label': entry.name },
    item('Play for me only', () => void trigger(entry, { onlyMe: true })),
    item(isEntrance ? 'Stop using as my entrance sound' : 'Use as my entrance sound', () => {
      S.prefs.entrance = isEntrance ? null : entry.id;
      savePrefs();
      setStatus(isEntrance ? 'Entrance sound cleared.' : `"${entry.name}" plays when you join a voice channel.`);
    }),
    custom && !mine ? item('Save to my sounds', () => {
      keep(entry);
      refresh();
    }) : null,
    custom && !shared && can(myId(), 'add') ? item('Add to this server', () =>
      void changeBoard({ ...entry, by: myId(), at: Date.now() }).then(() => setStatus(`"${entry.name}" is on this server's board.`))) : null,
    shared && (isMe(entry.by) || canModerate(myId())) ? item('Remove from this server', () =>
      void changeBoard({ ...entry, at: Date.now(), del: true, delBy: myId() }).then(() => setStatus(`Removed "${entry.name}" for everyone.`)), true) : null,
    mine ? item('Remove from my sounds', () => {
      S.library = S.library.filter((candidate) => candidate.id !== entry.id);
      saveLibrary();
      refresh();
    }, true) : null);
  const box = S.pop.getBoundingClientRect();
  const at = anchor.getBoundingClientRect();

  S.pop.append(menu);
  menu.style.left = `${clamp(at.left - box.left, 8, box.width - menu.offsetWidth - 8)}px`;
  menu.style.top = `${clamp(at.bottom - box.top + 4, 8, box.height - menu.offsetHeight - 8)}px`;
  menu.querySelector('button')?.focus();
  setTimeout(() => document.addEventListener('pointerdown', (event) => menu.contains(event.target) || menu.remove(), { once: true, capture: true }));
}

/* ---------------------------------------------------------------- choosing the part of a file */

function dropFile(event) {
  event.preventDefault();
  void openFile(event.dataTransfer?.files?.[0]);
}

async function openFile(file) {
  if (!file) {
    return;
  }

  setStatus('Opening…');

  try {
    openEditor(await decodeFile(file), file.name.replace(/\.[^.]+$/, ''));
  } catch (error) {
    setStatus(error?.message ?? 'That file could not be opened.');
  }
}

/** Records the microphone, then opens what was said in the editor like any other file. */
async function record() {
  let stream;

  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
  } catch {
    return setStatus('The microphone is not available.');
  }

  const recorder = new MediaRecorder(stream);
  const parts = [];
  const startedAt = Date.now();
  const clock = el('strong', {}, '0.0 s');
  const timer = setInterval(() => {
    clock.textContent = `${((Date.now() - startedAt) / 1000).toFixed(1)} s`;
    Date.now() - startedAt > LIMITS.recordSeconds * 1000 && recorder.stop();
  }, 100);

  recorder.ondataavailable = (event) => parts.push(event.data);
  recorder.onstop = async () => {
    clearInterval(timer);
    stream.getTracks().forEach((track) => track.stop());

    if (!S?.pop || S.view !== 'recording') {
      return;
    }

    try {
      openEditor(await decodeFile(new Blob(parts)), 'Recording');
    } catch (error) {
      show('board');
      setStatus(error?.message ?? 'The recording could not be read.');
    }
  };
  recorder.start();
  S.view = 'recording';
  S.pop.replaceChildren(
    el('header', { class: 'tsb-head' }, el('h2', {}, 'Recording')),
    el('div', { class: 'tsb-recording' }, el('span', { class: 'tsb-dot' }), clock,
      el('p', { class: 'tsb-muted' }, `Up to ${LIMITS.recordSeconds} seconds. You choose the part to keep next.`)),
    el('footer', { class: 'tsb-foot' },
      el('button', { type: 'button', class: 'tsb-button tsb-primary', onclick: () => recorder.stop() }, el('span', { html: ICONS.stop }), 'Stop'),
      el('button', {
        type: 'button',
        class: 'tsb-button',
        onclick: () => {
          show('board');
          recorder.stop();
        }
      }, 'Cancel')));
  placePopover();
}

function openEditor(decoded, name) {
  const longest = Math.min(rules().seconds, LIMITS.seconds);

  S.editor = {
    decoded,
    name: name.slice(0, LIMITS.nameLength),
    emoji: '',
    start: 0,
    end: Math.min(decoded.duration, longest),
    from: 0,
    to: decoded.duration,
    normalize: true,
    fade: true,
    target: S.serverId && can(myId(), 'add') ? 'server' : 'mine',
    source: null,
    frame: 0,
    saving: false,
    waveform: null
  };
  S.status = '';
  show('editor');
}

/**
 * The app's own waveform, the one its audio player shows, with a selection the app lets the user
 * drag. Older apps do not offer it: the editor then draws its own.
 */
async function appWaveform(E, container) {
  E.waveform?.destroy();
  E.waveform = null;

  const waveform = await S.api.media.createWaveform({
    container,
    duration: E.decoded.duration,
    height: 94,
    peaks: [peaksOf(E.decoded)],
    selection: { start: E.start, end: E.end, minLength: LIMITS.minSeconds, maxLength: longestClip() },
    onSelectionChange: (selection) => S?.editor === E && setSelection(selection, null, true)
  });

  if (S?.editor !== E || !container.isConnected) {
    return waveform.destroy();
  }

  E.waveform = waveform;
  syncEditor(true);
}

/** The loudest sample of each short stretch: enough to draw from, small enough to hand over. */
function peaksOf(decoded) {
  const data = decoded.getChannelData(0);
  const count = Math.min(data.length, clamp(Math.ceil(decoded.duration * 400), 4000, 120_000));
  const peaks = new Float32Array(count);
  const size = data.length / count;

  for (let index = 0; index < count; index++) {
    const end = Math.min(data.length, Math.ceil((index + 1) * size));
    let peak = 0;

    for (let sample = Math.floor(index * size); sample < end; sample++) {
      peak = Math.max(peak, Math.abs(data[sample]));
    }

    peaks[index] = index % 2 ? -peak : peak;
  }

  return peaks;
}

function closeEditor() {
  if (S.editor) {
    stopPreview();
    S.editor.waveform?.destroy();
    S.editor = null;
  }
}

function longestClip() {
  return S.editor.target === 'server' ? Math.min(rules().seconds, LIMITS.seconds) : LIMITS.seconds;
}

function editorView() {
  const E = S.editor;
  const hosted = typeof S.api.media.createWaveform === 'function';
  const wave = hosted ? el('div', {
    class: 'tsb-wave tsb-wave-app',
    title: 'Drag the selection or its edges. Scroll to zoom.',
    onwheel: (event) => {
      event.preventDefault();
      zoom(event.deltaY < 0 ? 0.6 : 1.6, (S.editor.start + S.editor.end) / 2);
    }
  }) : el('div', {
    class: 'tsb-wave',
    title: 'Drag the edges or the selection. Drag elsewhere to select anew. Scroll to zoom.',
    onpointerdown: startDrag,
    onwheel: (event) => {
      event.preventDefault();
      zoom(event.deltaY < 0 ? 0.6 : 1.6, timeAt(event));
    }
  },
    el('div', { class: 'tsb-wave-bars', html: '<svg preserveAspectRatio="none" viewBox="0 0 400 100"><path/></svg>' }),
    el('div', { class: 'tsb-selection' },
      el('div', { class: 'tsb-handle tsb-handle-start', role: 'slider', tabindex: '0', 'aria-label': 'Start of the clip', onkeydown: (event) => nudge(event, 'start') }),
      el('div', { class: 'tsb-handle tsb-handle-end', role: 'slider', tabindex: '0', 'aria-label': 'End of the clip', onkeydown: (event) => nudge(event, 'end') })),
    el('div', { class: 'tsb-playhead' }));
  const time = (key, label) => el('label', { class: 'tsb-field' }, label, el('input', {
    type: 'number',
    class: 'tsb-input',
    step: '0.01',
    min: '0',
    'data-time': key,
    'aria-label': `${label} in seconds`,
    onchange: (event) => setSelection({ [key]: Number(event.target.value) || 0 }, key)
  }));
  const toggle = (key, label) => el('label', { class: 'tsb-check' }, el('input', {
    type: 'checkbox',
    checked: E[key],
    onchange: (event) => (E[key] = event.target.checked)
  }), label);
  const targets = [['server', S.api.server.getCurrent()?.name ?? 'This server', !!S.serverId && can(myId(), 'add')], ['mine', 'My sounds', true]];
  const view = [
    el('header', { class: 'tsb-head' },
      iconButton('back', 'Back to the sounds', () => show('board')),
      el('h2', {}, 'Choose the part to keep')),
    el('div', { class: 'tsb-scroll tsb-editor' },
      wave,
      el('div', { class: 'tsb-row' },
        el('button', { type: 'button', class: 'tsb-button', 'data-preview': '', onclick: togglePreview }, el('span', { html: ICONS.play }), 'Listen'),
        time('start', 'Start'), time('end', 'End')),
      el('div', { class: 'tsb-row' },
        el('button', { type: 'button', class: 'tsb-link', onclick: () => zoom(0, 0, true) }, 'Zoom to the selection'),
        el('button', { type: 'button', class: 'tsb-link', onclick: () => zoom(Infinity) }, 'Show the whole file'),
        el('span', { class: 'tsb-length', 'data-length': '' })),
      el('div', { class: 'tsb-row' },
        el('input', {
          type: 'text',
          class: 'tsb-input tsb-emoji-input',
          placeholder: '😀',
          maxlength: 8,
          'aria-label': 'Sound emoji',
          value: E.emoji,
          oninput: (event) => (E.emoji = event.target.value)
        }),
        el('input', {
          type: 'text',
          class: 'tsb-input',
          placeholder: 'Name',
          maxlength: LIMITS.nameLength,
          'aria-label': 'Sound name',
          value: E.name,
          oninput: (event) => (E.name = event.target.value)
        })),
      el('div', { class: 'tsb-row' }, toggle('normalize', 'Even out the loudness'), toggle('fade', 'Soft start and end')),
      el('div', { class: 'tsb-row tsb-segment', role: 'radiogroup', 'aria-label': 'Where the sound goes' }, targets.map(([id, label, allowed]) => el('button', {
        type: 'button',
        role: 'radio',
        class: `tsb-button${E.target === id ? ' tsb-active' : ''}`,
        'aria-checked': String(E.target === id),
        disabled: !allowed,
        title: allowed ? '' : `Only ${audienceText('add')} can add sounds to this server.`,
        onclick: () => {
          E.target = id;
          setSelection({});
          show('editor');
        }
      }, label)))),
    el('footer', { class: 'tsb-foot' },
      el('button', { type: 'button', class: 'tsb-button tsb-primary', 'data-save': '', onclick: () => void saveClip() }, 'Add sound'),
      el('span', { class: 'tsb-status', role: 'status' }, S.status))
  ];

  requestAnimationFrame(() => {
    if (S?.editor === E) {
      syncEditor(true);
      hosted && void appWaveform(E, wave).catch(logError);
    }
  });

  return view;
}

/** The moment in the file under the pointer. */
function timeAt(event) {
  const E = S.editor;
  const box = S.pop.querySelector('.tsb-wave').getBoundingClientRect();

  return E.from + clamp((event.clientX - box.left) / box.width, 0, 1) * (E.to - E.from);
}

/** Changes the selection, keeping it inside the file and within the longest clip allowed. */
function setSelection(change, moved, fromWaveform = false) {
  const E = S.editor;
  const longest = longestClip();
  let start = change.start ?? E.start;
  let end = change.end ?? E.end;

  start = clamp(start, 0, E.decoded.duration - LIMITS.minSeconds);
  end = clamp(end, LIMITS.minSeconds, E.decoded.duration);

  if (moved === 'start') {
    start = Math.min(start, end - LIMITS.minSeconds);
    end = Math.min(end, start + longest);
  } else {
    end = Math.max(end, start + LIMITS.minSeconds);
    start = Math.max(start, end - longest);
  }

  E.start = start;
  E.end = end;
  stopPreview();
  fromWaveform || E.waveform?.setSelection({ start, end });
  syncEditor();
}

function nudge(event, edge) {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];

  if (step) {
    event.preventDefault();
    setSelection({ [edge]: S.editor[edge] + step * (event.shiftKey ? 0.1 : 0.01) }, edge);
  }
}

function startDrag(event) {
  const E = S.editor;
  const wave = event.currentTarget;
  const grabbed = timeAt(event);
  const edge = event.target.classList.contains('tsb-handle-start') ? 'start' : event.target.classList.contains('tsb-handle-end') ? 'end' : null;
  const inside = !edge && grabbed > E.start && grabbed < E.end;
  const length = E.end - E.start;
  const offset = grabbed - E.start;
  const move = (moveEvent) => {
    const at = timeAt(moveEvent);

    if (edge) {
      setSelection({ [edge]: at }, edge);
    } else if (inside) {
      const start = clamp(at - offset, 0, E.decoded.duration - length);

      setSelection({ start, end: start + length });
    } else {
      // A drag on the bare waveform draws a new selection.
      setSelection({ start: Math.min(grabbed, at), end: Math.max(grabbed, at) }, at < grabbed ? 'start' : 'end');
    }
  };

  event.preventDefault();
  wave.setPointerCapture(event.pointerId);
  wave.addEventListener('pointermove', move);
  wave.addEventListener('pointerup', () => wave.removeEventListener('pointermove', move), { once: true });
}

/** `factor` below 1 zooms in around `center`; `fit` shows the selection with a little room. */
function zoom(factor, center = 0, fit = false) {
  const E = S.editor;
  const duration = E.decoded.duration;

  if (fit) {
    const room = Math.max(0.25, (E.end - E.start) * 0.3);

    E.from = Math.max(0, E.start - room);
    E.to = Math.min(duration, E.end + room);
  } else {
    const span = clamp((E.to - E.from) * factor, Math.min(duration, 0.5), duration);
    const ratio = (center - E.from) / (E.to - E.from || 1);

    E.from = clamp(center - span * ratio, 0, duration - span);
    E.to = E.from + span;
  }

  syncEditor(true);
}

/** Writes the editor's state into what is on screen. `wave` also draws the waveform again. */
function syncEditor(wave = false) {
  const E = S.editor;
  const pop = S.pop;
  const span = E.to - E.from;
  const selection = pop?.querySelector('.tsb-selection');

  if (!pop?.querySelector('[data-length]')) {
    return;
  }

  if (selection) {
    selection.style.left = `${((E.start - E.from) / span) * 100}%`;
    selection.style.width = `${((E.end - E.start) / span) * 100}%`;
  }

  pop.querySelector('[data-time="start"]').value = E.start.toFixed(2);
  pop.querySelector('[data-time="end"]').value = E.end.toFixed(2);
  pop.querySelector('[data-length]').textContent = `${(E.end - E.start).toFixed(2)} s of ${longestClip()} s`;

  if (wave && E.waveform) {
    const whole = span >= E.decoded.duration - 0.001;

    E.waveform.zoom(whole ? 0 : pop.querySelector('.tsb-wave').clientWidth / span);
    whole || E.waveform.scrollTo(E.from);
  } else if (wave && selection) {
    pop.querySelector('.tsb-wave-bars path').setAttribute('d', waveformPath(E.decoded, E.from, E.to));
  }
}

/** One vertical stroke per column, as tall as the loudest sample in it. Coloured by the theme, not here. */
function waveformPath(decoded, from, to) {
  const data = decoded.getChannelData(0);
  const first = Math.floor(from * decoded.sampleRate);
  const perColumn = Math.max(1, ((to - from) * decoded.sampleRate) / 400);
  const stride = Math.max(1, Math.floor(perColumn / 400));
  let path = '';

  for (let column = 0; column < 400; column++) {
    const start = first + Math.floor(column * perColumn);
    const end = Math.min(data.length, start + Math.ceil(perColumn));
    let peak = 0;

    for (let index = start; index < end; index += stride) {
      peak = Math.max(peak, Math.abs(data[index]));
    }

    const half = Math.max(0.6, peak * 46);

    path += `M${column + 0.5} ${(50 - half).toFixed(1)}V${(50 + half).toFixed(1)}`;
  }

  return path;
}

function togglePreview() {
  return S.editor.source ? stopPreview() : void startPreview();
}

async function startPreview() {
  const E = S.editor;
  const clip = cutClip(audio().ctx, E.decoded, E.start, E.end, E);
  const head = S.pop.querySelector('.tsb-playhead');
  const startedAt = performance.now();
  const step = () => {
    const at = E.start + (performance.now() - startedAt) / 1000;

    E.waveform ? E.waveform.setCursor(at) : head && (head.style.left = `${((at - E.from) / (E.to - E.from)) * 100}%`);
    E.frame = requestAnimationFrame(step);
  };

  await playLocal('', { buffer: clip, onEnded: () => S?.editor === E && stopPreview() });
  E.source = S.playing.at(-1);
  head?.classList.add('tsb-on');
  S.pop.querySelector('[data-preview]').lastChild.textContent = 'Stop';
  step();
}

function stopPreview() {
  const E = S.editor;

  cancelAnimationFrame(E.frame);

  if (E.source) {
    const source = E.source;

    E.source = null;

    try {
      source.stop();
    } catch {
      // It had ended already.
    }
  }

  S.pop?.querySelector('.tsb-playhead')?.classList.remove('tsb-on');
  E.waveform?.setCursor(null);

  const button = S.pop?.querySelector('[data-preview]');

  button && (button.lastChild.textContent = 'Listen');
}

async function saveClip() {
  const E = S.editor;

  if (E.saving) {
    return;
  }

  E.saving = true;
  stopPreview();
  S.pop.querySelector('[data-save]').disabled = true;
  setStatus('Preparing the sound…');

  try {
    const entry = await storeClip(cutClip(audio().ctx, E.decoded, E.start, E.end, E), E.name, E.emoji);

    if (E.target === 'server') {
      await changeBoard(entry);
    } else {
      keep(entry);
    }

    S.status = `Added "${entry.name}" (${Math.ceil(entry.bytes / 1024)} KB).`;
    show('board');
  } catch (error) {
    E.saving = false;
    S.pop.querySelector('[data-save]').disabled = false;
    setStatus(error?.message ?? 'That sound could not be added.');
  }
}

/* ---------------------------------------------------------------- settings and the server's rules */

function settingsView() {
  const people = S.api.users.list().filter((user) => !isMe(user.oderId || user.id));
  const check = (label, checked, onchange, disabled = false) => el('label', { class: 'tsb-check' },
    el('input', { type: 'checkbox', checked, disabled, onchange: (event) => onchange(event.target.checked) }), label);
  const all = [...boardEntries(), ...S.library, ...BUILTINS];
  const cache = el('span', { class: 'tsb-muted' }, '');

  return [
    el('header', { class: 'tsb-head' },
      iconButton('back', 'Back to the sounds', () => show('board')),
      el('h2', {}, 'Soundboard settings')),
    el('div', { class: 'tsb-scroll tsb-settings' },
      el('h3', {}, 'For you'),
      el('div', { class: 'tsb-row' }, ...volumeSlider(), el('span', { class: 'tsb-muted' }, 'Only the soundboard. Voices stay as they are.')),
      check('Show who played a sound', S.prefs.notices, (on) => {
        S.prefs.notices = on;
        savePrefs();
      }),
      el('label', { class: 'tsb-field tsb-wide' }, 'My entrance sound',
        el('select', {
          class: 'tsb-input',
          onchange: (event) => {
            S.prefs.entrance = event.target.value || null;
            savePrefs();
          }
        }, el('option', { value: '' }, 'None'), all.map((entry) => el('option', { value: entry.id, selected: entry.id === S.prefs.entrance }, `${entry.emoji || '🔊'} ${entry.name}`)))),
      rules().entrance ? null : el('p', { class: 'tsb-muted' }, 'This server has entrance sounds turned off.'),
      el('div', { class: 'tsb-row' },
        el('button', {
          type: 'button',
          class: 'tsb-button',
          onclick: async () => (cache.textContent = `Freed ${await clearUnused()} sounds.`)
        }, 'Free space'),
        cache),
      el('h3', {}, 'Do not play sounds from'),
      people.length ? people.map((user) => {
        const id = user.oderId || user.id;

        return check(user.displayName || user.username, S.prefs.mutedUsers.includes(id), (on) => {
          setUserMuted(id, on);
        });
      }) : el('p', { class: 'tsb-muted' }, 'Nobody else is here.'),
      rulesSection(check))
  ];
}

function rulesSection(check) {
  const current = rules();
  const editable = canSetRules(myId());
  const moderator = canModerate(myId());
  const server = S.api.server.getCurrent();
  const roles = (server?.roles ?? []).filter((role) => ![ROLE_EVERYONE, ROLE_ADMIN, ROLE_MODERATOR].includes(role.id));
  const members = (server?.members ?? []).filter((member) => !isMe(member.oderId || member.id) && levelOf(member.oderId || member.id) === 'member');
  const audience = (what, label) => [
    el('label', { class: 'tsb-field tsb-wide' }, label,
      el('select', { class: 'tsb-input', disabled: !editable, 'aria-label': label, onchange: (event) => void changeRules({ [what]: event.target.value }) },
        [['everyone', 'Everyone'], ['roles', 'Chosen roles and staff'], ['staff', 'Staff only']]
          .map(([value, text]) => el('option', { value, selected: current[what] === value }, text)))),
    current[what] === 'roles' ? el('div', { class: 'tsb-indent' }, roles.length ? roles.map((role) => {
      const key = `${what}Roles`;

      return check(role.name, current[key].includes(role.id), (on) =>
        void changeRules({ [key]: on ? [...current[key], role.id] : current[key].filter((id) => id !== role.id) }), !editable);
    }) : el('p', { class: 'tsb-muted' }, 'This server has no roles of its own yet.')) : null
  ];
  const number = (key, label, options) => el('label', { class: 'tsb-field tsb-wide' }, label,
    el('select', { class: 'tsb-input', disabled: !editable, 'aria-label': label, onchange: (event) => void changeRules({ [key]: Number(event.target.value) }) },
      options.map(([value, text]) => el('option', { value: String(value), selected: current[key] === value }, text))));

  return [
    el('h3', {}, `Rules of ${server?.name ?? 'this server'}`),
    el('p', { class: 'tsb-muted' }, editable
      ? 'They apply to everyone here. The owner, admins and moderators are staff and are never limited.'
      : 'Set by the owner and admins of the server.'),
    audience('play', 'Who can play sounds'),
    audience('add', 'Who can add sounds to the server'),
    check('Members can play their own sounds here, not only the server\'s', current.personal, (on) => void changeRules({ personal: on }), !editable),
    check('Entrance sounds', current.entrance, (on) => void changeRules({ entrance: on }), !editable),
    number('seconds', 'Longest sound', [5, 10, 15, 20].map((value) => [value, `${value} seconds`])),
    number('cooldown', 'Wait between sounds, per person', [[0, 'None'], [2, '2 seconds'], [5, '5 seconds'], [15, '15 seconds'], [60, '1 minute']]),
    moderator ? [
      el('h3', {}, 'Blocked from the soundboard'),
      members.length ? members.map((member) => {
        const id = member.oderId || member.id;

        return check(member.displayName || member.username, current.blocked.includes(id), (on) =>
          void changeBlocked(id, on));
      }) : el('p', { class: 'tsb-muted' }, 'There are no other members.')
    ] : null
  ];
}

function changeBlocked(userId, blocked) {
  const current = rules().blocked;

  return changeRules({ blocked: blocked ? [...current, userId] : current.filter((id) => id !== userId) });
}

const STYLES = `
.tsb { --tsb-radius: var(--radius, 0.5rem); color: hsl(var(--popover-foreground, var(--foreground, 0 0% 98%))); font-size: 13px; line-height: 1.35; }
.tsb h2 { font-size: 14px; font-weight: 600; margin: 0; flex: 1; }
.tsb h3 { display: flex; align-items: center; gap: 6px; margin: 0 0 6px; font-size: 11px; font-weight: 600; letter-spacing: .06em;
  text-transform: uppercase; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb p { margin: 0; }
.tsb svg { display: block; }
.tsb-voice-button svg { width: 20px; height: 20px; }
.tsb-pop { position: fixed; z-index: 9000; display: flex; flex-direction: column; min-height: 0; overflow: hidden;
  border-radius: calc(var(--tsb-radius) + 4px); border: 1px solid hsl(var(--border, 240 4% 16%));
  background: hsl(var(--popover, var(--card, 240 10% 4%)) / .97); backdrop-filter: var(--theme-effect-glass-blur, blur(14px));
  box-shadow: var(--theme-effect-soft-shadow, 0 14px 36px rgb(0 0 0 / .35)); animation: tsb-in .14s ease-out; }
@keyframes tsb-in { from { opacity: 0; transform: translateY(6px) scale(.98); } }
.tsb-head, .tsb-foot { display: flex; align-items: center; gap: 6px; padding: 10px 12px; flex: none; }
.tsb-head { border-bottom: 1px solid hsl(var(--border, 240 4% 16%)); }
.tsb-foot { border-top: 1px solid hsl(var(--border, 240 4% 16%)); }
.tsb-context { padding: 8px 12px 0; }
.tsb-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 12px; }
.tsb-muted { color: hsl(var(--muted-foreground, 240 5% 65%)); font-size: 12px; }
.tsb-empty { padding: 6px 0; }
.tsb-status { flex: 1; min-width: 0; font-size: 12px; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb-count { font-weight: 500; opacity: .7; }
.tsb-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tsb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(82px, 1fr)); gap: 6px; }
.tsb-cell { position: relative; }
.tsb-tile { position: relative; overflow: hidden; width: 100%; display: flex; flex-direction: column; align-items: center; gap: 3px;
  padding: 10px 4px 8px; cursor: pointer; border-radius: var(--tsb-radius); border: 1px solid hsl(var(--border, 240 4% 16%));
  background: hsl(var(--secondary, 240 4% 16%)); color: hsl(var(--secondary-foreground, var(--foreground, 0 0% 98%)));
  transition: transform .08s, background .12s, border-color .12s; }
.tsb-tile:hover, .tsb-tile:focus-visible { background: hsl(var(--accent, 240 4% 22%)); color: hsl(var(--accent-foreground, var(--foreground, 0 0% 98%)));
  border-color: hsl(var(--primary, 262 83% 58%) / .45); }
.tsb-tile:active { transform: scale(.95); }
.tsb-tile.tsb-denied { opacity: .5; }
.tsb-tile::after { content: ''; position: absolute; left: 0; bottom: 0; height: 3px; width: 0; background: hsl(var(--primary, 262 83% 58%)); }
.tsb-tile.tsb-playing { border-color: hsl(var(--primary, 262 83% 58%)); }
.tsb-tile.tsb-playing::after { animation: tsb-fill var(--tsb-length, 1s) linear forwards; }
@keyframes tsb-fill { from { width: 0; } to { width: 100%; } }
.tsb-emoji { font-size: 22px; line-height: 1; }
.tsb-name { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
.tsb-corner { position: absolute; top: 2px; display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; cursor: pointer;
  border-radius: 6px; background: transparent; color: hsl(var(--muted-foreground, 240 5% 65%)); opacity: 0; font-size: 12px; transition: opacity .1s; }
.tsb-cell:hover .tsb-corner, .tsb-corner:focus-visible, .tsb-star.tsb-on { opacity: 1; }
.tsb-corner:hover { background: hsl(var(--background, 240 10% 4%) / .6); color: hsl(var(--foreground, 0 0% 98%)); }
.tsb-star { right: 2px; }
.tsb-star.tsb-on { color: hsl(var(--primary, 262 83% 58%)); }
.tsb-star.tsb-on svg { fill: currentColor; }
.tsb-more { left: 2px; }
.tsb-input, .tsb-button { border-radius: calc(var(--tsb-radius) - 2px); border: 1px solid hsl(var(--input, var(--border, 240 4% 16%)));
  background: hsl(var(--background, 240 10% 4%)); color: inherit; padding: 6px 10px; font-size: 12px; font-family: inherit; min-width: 0; }
.tsb-input:focus-visible, .tsb-button:focus-visible, .tsb-icon:focus-visible, .tsb-tile:focus-visible, .tsb-handle:focus-visible {
  outline: 2px solid hsl(var(--ring, var(--primary, 262 83% 58%))); outline-offset: 1px; }
.tsb-search { flex: 1; }
.tsb-button { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; background: hsl(var(--secondary, 240 4% 16%)); white-space: nowrap; }
.tsb-button:hover:not(:disabled) { background: hsl(var(--accent, 240 4% 22%)); }
.tsb-button:disabled, .tsb-input:disabled, .tsb-range:disabled { opacity: .5; cursor: not-allowed; }
.tsb-primary, .tsb-button.tsb-active { background: hsl(var(--primary, 262 83% 58%)); color: hsl(var(--primary-foreground, 0 0% 100%)); border-color: transparent; }
.tsb-primary:hover:not(:disabled), .tsb-button.tsb-active:hover { background: hsl(var(--primary, 262 83% 58%) / .88); }
.tsb-icon { display: grid; place-items: center; flex: none; width: 28px; height: 28px; padding: 0; border: 0; cursor: pointer; font-size: 16px;
  border-radius: calc(var(--tsb-radius) - 2px); background: transparent; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb-icon:hover, .tsb-icon[aria-pressed="true"] { background: hsl(var(--secondary, 240 4% 16%)); color: hsl(var(--foreground, 0 0% 98%)); }
.tsb-range { width: 84px; accent-color: hsl(var(--primary, 262 83% 58%)); }
.tsb-link { background: none; border: 0; padding: 0; cursor: pointer; font-size: 12px; color: hsl(var(--primary, 262 83% 58%)); }
.tsb-link:hover { text-decoration: underline; }
.tsb-hidden { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.tsb-danger { color: hsl(var(--destructive, 0 72% 55%)) !important; }
.tsb-menu { position: absolute; z-index: 2; display: flex; flex-direction: column; min-width: 200px; padding: 4px;
  border-radius: var(--tsb-radius); border: 1px solid hsl(var(--border, 240 4% 16%)); background: hsl(var(--popover, var(--card, 240 10% 4%)));
  box-shadow: var(--theme-effect-soft-shadow, 0 14px 36px rgb(0 0 0 / .35)); }
.tsb-menu button { text-align: left; padding: 6px 10px; border: 0; border-radius: calc(var(--tsb-radius) - 4px); background: none; color: inherit;
  font-size: 12px; cursor: pointer; }
.tsb-menu button:hover, .tsb-menu button:focus-visible { background: hsl(var(--accent, 240 4% 22%)); outline: none; }
.tsb-wave { position: relative; height: 96px; border-radius: var(--tsb-radius); border: 1px solid hsl(var(--border, 240 4% 16%));
  background: hsl(var(--background, 240 10% 4%)); overflow: hidden; cursor: crosshair; touch-action: none; user-select: none; flex: none; }
.tsb-wave-app { cursor: default; overflow: visible; }
.tsb-wave-bars, .tsb-wave-bars svg { position: absolute; inset: 0; width: 100%; height: 100%; }
.tsb-wave-bars path { stroke: hsl(var(--muted-foreground, 240 5% 65%)); stroke-width: 1; vector-effect: non-scaling-stroke; }
.tsb-selection { position: absolute; top: 0; bottom: 0; background: hsl(var(--primary, 262 83% 58%) / .22); cursor: grab;
  border-inline: 2px solid hsl(var(--primary, 262 83% 58%)); }
.tsb-handle { position: absolute; top: 0; bottom: 0; width: 14px; cursor: ew-resize; }
.tsb-handle::after { content: ''; position: absolute; top: 50%; width: 6px; height: 26px; margin-top: -13px; border-radius: 3px;
  background: hsl(var(--primary, 262 83% 58%)); }
.tsb-handle-start { left: -8px; } .tsb-handle-start::after { left: 3px; }
.tsb-handle-end { right: -8px; } .tsb-handle-end::after { right: 3px; }
.tsb-playhead { position: absolute; top: 0; bottom: 0; width: 2px; background: hsl(var(--foreground, 0 0% 98%)); display: none; pointer-events: none; }
.tsb-playhead.tsb-on { display: block; }
.tsb-field { display: flex; align-items: center; gap: 6px; font-size: 12px; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb-field .tsb-input { width: 74px; color: hsl(var(--foreground, 0 0% 98%)); }
.tsb-wide { justify-content: space-between; color: inherit; } .tsb-wide .tsb-input { width: 190px; }
.tsb-length { margin-left: auto; font-size: 12px; font-variant-numeric: tabular-nums; color: hsl(var(--muted-foreground, 240 5% 65%)); }
.tsb-emoji-input { width: 52px; text-align: center; flex: none; } .tsb-editor .tsb-row > .tsb-input:not(.tsb-emoji-input) { flex: 1; }
.tsb-check { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
.tsb-check input { accent-color: hsl(var(--primary, 262 83% 58%)); }
.tsb-indent { display: flex; flex-direction: column; gap: 6px; padding-left: 14px; }
.tsb-segment .tsb-button { flex: 1; justify-content: center; }
.tsb-settings { gap: 8px; } .tsb-settings h3 { margin-top: 10px; }
.tsb-recording { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 22px 12px; font-size: 20px; font-variant-numeric: tabular-nums; }
.tsb-recording p { flex-basis: 100%; }
.tsb-dot { width: 10px; height: 10px; border-radius: 50%; background: hsl(var(--destructive, 0 72% 55%)); animation: tsb-pulse 1s infinite; }
@keyframes tsb-pulse { 50% { opacity: .3; } }
.tsb-toasts { position: fixed; z-index: 9001; display: flex; flex-direction: column-reverse; gap: 6px; pointer-events: none; }
.tsb-toast { padding: 6px 10px; border-radius: var(--theme-radius-pill, 999px); font-size: 12px; white-space: nowrap;
  color: hsl(var(--popover-foreground, var(--foreground, 0 0% 98%))); background: hsl(var(--popover, var(--card, 240 10% 4%)));
  border: 1px solid hsl(var(--border, 240 4% 16%)); box-shadow: var(--theme-effect-soft-shadow, 0 8px 20px rgb(0 0 0 / .3));
  animation: tsb-in .16s ease-out; }
@media (prefers-reduced-motion: reduce) { .tsb-pop, .tsb-toast { animation: none; } .tsb-tile { transition: none; } }
`;
