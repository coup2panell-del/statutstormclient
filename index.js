import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  Client,
  Events,
  GatewayIntentBits,
  ContainerBuilder,
  SectionBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ThumbnailBuilder,
  MessageFlags,
} from 'discord.js';

const TOKEN = process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const WRITE_TOKEN = process.env.WRITE_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || './data';
const PANEL_IMAGE = process.env.PANEL_IMAGE || '';
const PREFIX = process.env.PREFIX || '!';
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID || '';

const STATUS_FILE = path.join(DATA_DIR, 'status.json');
const PANEL_FILE = path.join(DATA_DIR, 'panel.json');

const STATES = {
  operational: { label: 'Opérationnel', icon: '🟢', aliases: ['ok', 'op', 'operationnel', 'up'] },
  maintenance: { label: 'Maintenance', icon: '🟡', aliases: ['maint', 'maintenance', 'down'] },
  undetected: { label: 'Indétectable', icon: '🔵', aliases: ['ud', 'indetectable', 'undetected'] },
};

function resolveState(input) {
  const v = String(input || '').toLowerCase();
  if (STATES[v]) return v;
  return Object.keys(STATES).find((k) => STATES[k].aliases.includes(v)) || null;
}

if (!TOKEN || !CHANNEL_ID || !WRITE_TOKEN) {
  console.error('DISCORD_TOKEN, CHANNEL_ID et WRITE_TOKEN sont obligatoires.');
  process.exit(1);
}

await fs.mkdir(DATA_DIR, { recursive: true });

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function loadStatus() {
  const status = await readJson(STATUS_FILE, null);
  if (status?.games?.length) return status;
  const seed = await readJson(path.join(process.cwd(), 'status.json'), { games: [], updatedAt: new Date().toISOString() });
  await fs.writeFile(STATUS_FILE, JSON.stringify(seed, null, 2));
  return seed;
}

async function saveStatus(status) {
  status.updatedAt = new Date().toISOString();
  await fs.writeFile(STATUS_FILE, JSON.stringify(status, null, 2));
}

async function loadPanel() {
  return readJson(PANEL_FILE, {});
}

async function savePanel(panel) {
  await fs.writeFile(PANEL_FILE, JSON.stringify(panel, null, 2));
}

function renderPanel(status) {
  const container = new ContainerBuilder().setAccentColor(0x7dd3fc);

  const header = new SectionBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent('## ⚡ STORM — Statut des jeux'),
    new TextDisplayBuilder().setContent('Suivi du loader et des détections en temps réel.'),
  );
  if (PANEL_IMAGE) header.setThumbnailAccessory(new ThumbnailBuilder().setURL(PANEL_IMAGE));
  container.addSectionComponents(header);

  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));

  const lines = status.games.map((g) => {
    const s = STATES[g.state] ?? STATES.operational;
    return `${s.icon} ${g.emoji} **${g.name}** — ${s.label}`;
  });
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(lines.join('\n') || 'Aucun jeu configuré.'),
  );

  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));

  const ts = Math.floor(new Date(status.updatedAt).getTime() / 1000);
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# Mise à jour : <t:${ts}:R> · \`${PREFIX}set <jeu> <état>\``),
  );

  return container;
}

let status = await loadStatus();
let panelMsgId = (await loadPanel()).messageId ?? null;

async function publishPanel(channel) {
  const msg = await channel.send({ components: [renderPanel(status)], flags: MessageFlags.IsComponentsV2 });
  panelMsgId = msg.id;
  await savePanel({ channelId: channel.id, messageId: msg.id });
}

async function refreshPanel() {
  const channel = await client.channels.fetch(CHANNEL_ID).catch(() => null);
  if (!channel) return;
  if (!panelMsgId) return publishPanel(channel);
  const msg = await channel.messages.fetch(panelMsgId).catch(() => null);
  if (!msg) return publishPanel(channel);
  await msg.edit({ components: [renderPanel(status)], flags: MessageFlags.IsComponentsV2 });
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once(Events.ClientReady, async (c) => {
  console.log(`Connecté en tant que ${c.user.tag} · prefix ${PREFIX}`);
  await refreshPanel();
});

client.on('error', (e) => console.error('Erreur client :', e));

client.on('messageCreate', async (m) => {
  if (m.author.bot || !m.content.startsWith(PREFIX)) return;

  const [rawCmd, ...args] = m.content.slice(PREFIX.length).trim().split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();

  const isStaff = !ADMIN_ROLE_ID
    || m.member?.roles?.cache?.has(ADMIN_ROLE_ID)
    || m.member?.permissions?.has('ManageGuild');

  if (cmd === 'list') {
    return m.reply({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `**Jeux**\n${status.games.map((g) => `\`${g.slug}\` — ${g.name}`).join('\n')}`,
      ))],
      flags: MessageFlags.IsComponentsV2,
    });
  }

  if (cmd === 'status') {
    await refreshPanel();
    return m.reply({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent('Panel actualisé.'))],
      flags: MessageFlags.IsComponentsV2,
    });
  }

  if (cmd === 'all') {
    if (!isStaff) return m.react('🔒');
    const state = resolveState(args[0]);
    if (!state) return m.reply(`État inconnu. Usage : \`${PREFIX}all <operational|maintenance|undetected>\``);
    status.games.forEach((g) => { g.state = state; });
    await saveStatus(status);
    await refreshPanel();
    return m.react('✅');
  }

  if (cmd === 'set') {
    if (!isStaff) return m.react('🔒');
    const [slug, rawState] = args;
    const g = status.games.find((x) => x.slug === String(slug || '').toLowerCase());
    const state = resolveState(rawState);
    if (!g) return m.reply(`Jeu inconnu. Voir \`${PREFIX}list\`.`);
    if (!state) return m.reply(`État invalide. Usage : \`${PREFIX}set ${g.slug} <operational|maintenance|undetected>\``);
    g.state = state;
    await saveStatus(status);
    await refreshPanel();
    return m.reply(`✅ **${g.name}** → ${STATES[state].label}`);
  }
});

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/api/status', (req, res) => {
  res.json({ updatedAt: status.updatedAt, games: status.games.map(({ slug, name, state }) => ({ slug, name, state })) });
});

app.post('/api/status', async (req, res) => {
  if (req.headers['x-token'] !== WRITE_TOKEN) return res.status(401).json({ error: 'token invalide' });
  const { slug, state, games } = req.body ?? {};

  if (Array.isArray(games)) {
    const clean = games.filter((g) => g?.slug && resolveState(g?.state));
    if (!clean.length) return res.status(400).json({ error: 'aucun jeu valide' });
    status.games = status.games.map((g) => {
      const hit = clean.find((c) => c.slug === g.slug);
      return hit ? { ...g, state: resolveState(hit.state) } : g;
    });
  } else {
    const s = resolveState(state);
    if (!s) return res.status(400).json({ error: 'state invalide' });
    const g = status.games.find((x) => x.slug === slug);
    if (!g) return res.status(404).json({ error: 'jeu introuvable' });
    g.state = s;
  }

  await saveStatus(status);
  await refreshPanel().catch((e) => console.error('refresh :', e));
  res.json({ ok: true, updatedAt: status.updatedAt });
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`API sur :${PORT}`));

await client.login(TOKEN);
