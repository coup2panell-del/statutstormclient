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
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  MessageFlags,
} from 'discord.js';

const TOKEN = process.env.DISCORD_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const WRITE_TOKEN = process.env.WRITE_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || './data';
const PANEL_IMAGE = process.env.PANEL_IMAGE || '';

const STATUS_FILE = path.join(DATA_DIR, 'status.json');
const PANEL_FILE = path.join(DATA_DIR, 'panel.json');

const STATES = {
  operational: { label: 'Opérationnel', icon: '🟢' },
  maintenance: { label: 'Maintenance', icon: '🟡' },
  undetected: { label: 'Indétectable', icon: '🔵' },
};

if (!TOKEN || !CHANNEL_ID || !WRITE_TOKEN) {
  console.error('DISCORD_TOKEN, CHANNEL_ID et WRITE_TOKEN sont obligatoires.');
  process.exit(1);
}

// ---------- stockage ----------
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

// ---------- rendu du panel ----------
function renderPanel(status) {
  const container = new ContainerBuilder().setAccentColor(0x7dd3fc);

  const header = new SectionBuilder().addTextDisplayComponents(
    new TextDisplayBuilder().setContent('## ⚡ STORM — Statut des jeux'),
    new TextDisplayBuilder().setContent('Suivi du loader et des détections en temps réel.'),
  );
  if (PANEL_IMAGE) header.setThumbnailAccessory(new ThumbnailBuilder().setURL(PANEL_IMAGE));
  container.addSectionComponents(header);

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  const lines = status.games.map((g) => {
    const s = STATES[g.state] ?? STATES.operational;
    return `${s.icon} ${g.emoji} **${g.name}** — ${s.label}`;
  });
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(lines.join('\n') || 'Aucun jeu configuré.'),
  );

  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );

  const ts = Math.floor(new Date(status.updatedAt).getTime() / 1000);
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(`-# Dernière mise à jour : <t:${ts}:R>`),
  );

  const select = new StringSelectMenuBuilder()
    .setCustomId('pick')
    .setPlaceholder('Choisir un jeu à modifier')
    .addOptions(
      status.games.map((g) => ({ label: g.name, value: g.slug, emoji: g.emoji })),
    );

  const row1 = new ActionRowBuilder().addComponents(select);
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('set:operational')
      .setLabel('Opérationnel')
      .setEmoji('🟢')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId('set:maintenance')
      .setLabel('Maintenance')
      .setEmoji('🟡')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('set:undetected')
      .setLabel('Indétectable')
      .setEmoji('🔵')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('panel:refresh')
      .setLabel('Rafraîchir')
      .setEmoji('🔄')
      .setStyle(ButtonStyle.Secondary),
  );

  container.addActionRowComponents(row1, row2);
  return container;
}

// ---------- publication / édition ----------
let status = await loadStatus();
let panelMsgId = (await loadPanel()).messageId ?? null;

async function publishPanel(channel) {
  const msg = await channel.send({
    components: [renderPanel(status)],
    flags: MessageFlags.IsComponentsV2,
  });
  panelMsgId = msg.id;
  await savePanel({ channelId: channel.id, messageId: msg.id });
}

async function refreshPanel() {
  const channel = await client.channels.fetch(CHANNEL_ID).catch(() => null);
  if (!channel) return;
  if (!panelMsgId) return publishPanel(channel);
  const msg = await channel.messages.fetch(panelMsgId).catch(() => null);
  if (!msg) return publishPanel(channel);
  await msg.edit({
    components: [renderPanel(status)],
    flags: MessageFlags.IsComponentsV2,
  });
}

// ---------- bot ----------
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const selectedGame = new Map();

client.once(Events.ClientReady, async (c) => {
  console.log(`Connecté en tant que ${c.user.tag}`);
  await refreshPanel();
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isStringSelectMenu() && !interaction.isButton()) return;

  const ephemeral = (text) =>
    interaction.reply({
      components: [new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(text))],
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
    });

  if (interaction.customId === 'pick') {
    const slug = interaction.values[0];
    selectedGame.set(interaction.user.id, slug);
    const g = status.games.find((x) => x.slug === slug);
    return ephemeral(`Jeu sélectionné : ${g?.emoji ?? ''} **${g?.name ?? slug}**. Choisis maintenant un état.`);
  }

  if (interaction.customId === 'panel:refresh') {
    await interaction.update({ components: [renderPanel(status)], flags: MessageFlags.IsComponentsV2 });
    return;
  }

  if (interaction.customId.startsWith('set:')) {
    const state = interaction.customId.split(':')[1];
    const slug = selectedGame.get(interaction.user.id);
    if (!slug) return ephemeral('Sélectionne d\'abord un jeu dans le menu déroulant.');
    if (!STATES[state]) return ephemeral('État inconnu.');

    const g = status.games.find((x) => x.slug === slug);
    if (!g) return ephemeral('Jeu introuvable.');
    g.state = state;
    await saveStatus(status);
    await refreshPanel();
    return interaction.update({ components: [renderPanel(status)], flags: MessageFlags.IsComponentsV2 });
  }
});

client.on('error', (e) => console.error('Erreur client :', e));

// ---------- API ----------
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
    const clean = games.filter((g) => g?.slug && STATES[g?.state]);
    if (!clean.length) return res.status(400).json({ error: 'aucun jeu valide' });
    status.games = status.games.map((g) => {
      const hit = clean.find((c) => c.slug === g.slug);
      return hit ? { ...g, state: hit.state } : g;
    });
  } else {
    if (!STATES[state]) return res.status(400).json({ error: 'state invalide' });
    const g = status.games.find((x) => x.slug === slug);
    if (!g) return res.status(404).json({ error: 'jeu introuvable' });
    g.state = state;
  }

  await saveStatus(status);
  await refreshPanel().catch((e) => console.error('refresh :', e));
  res.json({ ok: true, updatedAt: status.updatedAt });
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`API sur :${PORT}`));

await client.login(TOKEN);
