import "dotenv/config";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  TextChannel,
} from "discord.js";
import Database from "better-sqlite3";
import cron from "node-cron";

const token = process.env.DISCORD_TOKEN!;
const clientId = process.env.DISCORD_CLIENT_ID!;
const guildId = process.env.DISCORD_GUILD_ID!;
const braveApiKey = process.env.BRAVE_API_KEY!;
const channelId = process.env.DISCORD_CHANNEL_ID!;
const subjectsEnv = process.env.VEILLE_SUBJECTS ?? ""; // optionnel: seed
const digestCron = process.env.DIGEST_CRON ?? "0 9 * * *";
const tz = process.env.TZ ?? "Europe/Paris";

const ollamaHost = process.env.OLLAMA_HOST ?? "http://localhost:11434";
const ollamaModel = process.env.OLLAMA_MODEL ?? "llama3.1";
const ollamaMaxItems = Number(process.env.OLLAMA_MAX_ITEMS ?? "6");

if (!token || !clientId) throw new Error("Ajoute DISCORD_TOKEN et DISCORD_CLIENT_ID dans .env");
if (!guildId) throw new Error("Ajoute DISCORD_GUILD_ID dans .env");
if (!braveApiKey) throw new Error("Ajoute BRAVE_API_KEY dans .env");
if (!channelId) throw new Error("Ajoute DISCORD_CHANNEL_ID dans .env");

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// ======================
// SQLite
// ======================
const db = new Database("veille.db");

// liens déjà vus
db.prepare(`
  CREATE TABLE IF NOT EXISTS seen_links (
    url TEXT PRIMARY KEY,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).run();

// ✅ sujets dynamiques
db.prepare(`
  CREATE TABLE IF NOT EXISTS subjects (
    name TEXT PRIMARY KEY,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`).run();

function seedSubjectsFromEnv() {
  const subjects = subjectsEnv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (subjects.length === 0) return;

  const stmt = db.prepare(`INSERT OR IGNORE INTO subjects (name) VALUES (?)`);
  const tx = db.transaction((items: string[]) => {
    for (const s of items) stmt.run(s);
  });

  tx(subjects);
  console.log(`🌱 Seed subjects depuis .env: ${subjects.length}`);
}

function addSubject(name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  const info = db.prepare(`INSERT OR IGNORE INTO subjects (name) VALUES (?)`).run(n);
  return info.changes > 0;
}

function removeSubject(name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  const info = db.prepare(`DELETE FROM subjects WHERE name = ?`).run(n);
  return info.changes > 0;
}

function listSubjects(): string[] {
  const rows = db.prepare(`SELECT name FROM subjects ORDER BY created_at DESC`).all() as { name: string }[];
  return rows.map((r) => r.name);
}

// reset articles vus
function resetSeenLinks(): number {
  const info = db.prepare("DELETE FROM seen_links").run();
  return info.changes;
}

// ======================
// Slash commands
// ======================
const commands = [
  new SlashCommandBuilder().setName("ping").setDescription("Test du bot"),
  new SlashCommandBuilder()
    .setName("veille")
    .setDescription("Veille techno Rails/Ruby")
    .addSubcommand((sub) =>
      sub
        .setName("run")
        .setDescription("Rubrique de veille sur un sujet (one-shot)")
        .addStringOption((opt) =>
          opt.setName("sujet").setDescription("Ex: solidus, heroku, hotwire").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("add")
        .setDescription("Ajoute un sujet au digest quotidien")
        .addStringOption((opt) =>
          opt.setName("sujet").setDescription("Ex: hotwire, rails 8, heroku").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("remove")
        .setDescription("Supprime un sujet du digest")
        .addStringOption((opt) =>
          opt.setName("sujet").setDescription("Sujet à supprimer").setRequired(true)
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("list")
        .setDescription("Liste les sujets du digest")
    )
    .addSubcommand((sub) =>
      sub
        .setName("digest")
        .setDescription("Lance le digest maintenant (tests)")
        .addStringOption((opt) =>
          opt
            .setName("mode")
            .setDescription("now")
            .setRequired(true)
            .addChoices({ name: "now", value: "now" })
        )
    )
    .addSubcommand((sub) =>
      sub
        .setName("reset")
        .setDescription("⚠️ Supprime l'historique des articles déjà vus (SQLite)")
        .addBooleanOption((opt) =>
          opt.setName("confirm").setDescription("Confirmer la suppression (OBLIGATOIRE)").setRequired(true)
        )
    ),
].map((cmd) => cmd.toJSON());

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: commands });
  console.log("✅ Slash commands enregistrées (GUILD)");
}

// ======================
// Helpers réseau / search
// ======================
type SearchHit = {
  title: string;
  link: string;
  description?: string;
  source: string;
  age?: string;
};

async function fetchWithTimeout(url: string, options: any, ms = 12000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function braveSearch(query: string, count = 20): Promise<SearchHit[]> {
  const endpoint = "https://api.search.brave.com/res/v1/web/search";
  const params = new URLSearchParams({
    q: query,
    count: String(Math.min(Math.max(count, 1), 20)),
    safesearch: "moderate",
  });

  const url = `${endpoint}?${params.toString()}`;

  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": braveApiKey,
      },
    },
    12000
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("Brave Search API error:", res.status, body.slice(0, 800));
    return [];
  }

  const json: any = await res.json();
  const results = json?.web?.results ?? [];

  return results
    .slice(0, count)
    .map((r: any) => ({
      title: r?.title ?? "Sans titre",
      link: r?.url ?? "",
      description: r?.description ?? "",
      age: r?.page_age ?? r?.age ?? "",
      source: "Brave",
    }))
    .filter((x: SearchHit) => !!x.link);
}

function filterNewLinks(hits: SearchHit[]): SearchHit[] {
  const stmtCheck = db.prepare("SELECT 1 FROM seen_links WHERE url = ?");
  const stmtInsert = db.prepare("INSERT INTO seen_links (url) VALUES (?)");

  const fresh: SearchHit[] = [];
  for (const h of hits) {
    const exists = stmtCheck.get(h.link);
    if (!exists) {
      fresh.push(h);
      try {
        stmtInsert.run(h.link);
      } catch {
        // ignore
      }
    }
  }
  return fresh;
}

function chunkMessage(lines: string[], limit = 1900): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const line of lines) {
    if ((current + "\n" + line).length > limit) {
      if (current.trim()) chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

async function getOutputChannel(): Promise<TextChannel> {
  const ch = await client.channels.fetch(channelId);
  if (!ch || !ch.isTextBased()) throw new Error("DISCORD_CHANNEL_ID ne pointe pas vers un salon texte valide");
  return ch as TextChannel;
}

// ======================
// Ollama
// ======================
async function ollamaGenerate(prompt: string): Promise<string> {
  const url = `${ollamaHost}/api/generate`;

  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: ollamaModel,
        prompt,
        stream: false,
        options: {
          temperature: 0.2,
          num_predict: 1200,
        },
      }),
    },
    45000
  );

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Ollama error ${res.status}: ${body.slice(0, 500)}`);
  }

  const json: any = await res.json();
  return (json?.response ?? "").trim();
}

async function summarizeSubject(sujet: string, hits: SearchHit[]): Promise<string> {
  const context = hits
    .map((h, i) => {
      const desc = (h.description ?? "").trim();
      return `Source ${i + 1}
Titre: ${h.title}
Extrait: ${desc || "(pas d'extrait)"}
Lien: ${h.link}`;
    })
    .join("\n\n");

  const prompt = `Tu es journaliste tech et tu écris une rubrique de veille pour une équipe de développeurs.

Objectif:
Produire un mini-article lisible et fluide (pas une fiche, pas un plan de cours).

Style:
- Français naturel, ton "journal interne" (pro, mais vivant)
- Tu développes et tu expliques les implications
- Tu évites les évidences (ex: "X est un framework Rails")
- Tu regroupes les infos communes, tu n'énumères pas lien par lien
- Si l'info est incertaine (extraits faibles), tu le dis clairement

Structure EXACTE:
**Titre (court, accrocheur)**
_Chapeau_ (2–3 phrases: de quoi on parle + pourquoi ça compte)
Corps de l'article (2 à 4 paragraphes, 4 à 7 lignes chacun)
**Ce que ça change pour nous**
- 2 à 4 actions/reco max (courtes et concrètes)
**Niveau de confiance**
Une phrase: Fort / Moyen / Faible + pourquoi (ex: sources redondantes, extraits vagues, etc.)

Sujet: ${sujet}

Sources (titres + extraits):
${context}`;

  return await ollamaGenerate(prompt);
}

function formatSources(hits: SearchHit[], limit = 8): string[] {
  const used = hits.slice(0, Math.max(1, Math.min(limit, hits.length)));
  const lines = used.map((h) => `- [${h.title}](${h.link})`);
  return ["**Sources**", ...lines];
}

// ======================
// Digest
// ======================
async function runOneSubject(sujet: string): Promise<{ sujet: string; newHits: SearchHit[] }> {
  const query = `${sujet} Ruby on Rails OR rails OR ruby`;
  const hitsRaw = await braveSearch(query, 20);
  const newHits = filterNewLinks(hitsRaw);
  return { sujet, newHits };
}

async function runDigest() {
  const sujets = listSubjects();
  if (sujets.length === 0) {
    console.log("⚠️ DIGEST: aucun sujet en DB. Utilise /veille add");
    return;
  }

  const channel = await getOutputChannel();
  const now = new Date();
  await channel.send(`🗞️ **Digest veille** (${now.toLocaleDateString("fr-FR", { timeZone: tz })})`);

  for (const sujet of sujets) {
    try {
      const { newHits } = await runOneSubject(sujet);

      if (newHits.length === 0) {
        await channel.send(`**${sujet}**: rien de nouveau.`);
        continue;
      }

      const used = newHits.slice(0, Math.max(1, Math.min(ollamaMaxItems, 10)));

      const article = await summarizeSubject(sujet, used).catch((e) => {
        console.error("💥 Ollama article KO:", e);
        return `**${sujet}**\n(Article indisponible: Ollama a bugué.)`;
      });

      const lines: string[] = [
        `🗞️ **Rubrique veille – ${sujet}**`,
        `*(Brave + SQLite + Ollama: ${ollamaModel}, ${newHits.length} nouveau(x))*`,
        "",
        article,
        "",
        ...formatSources(used, 8),
      ];

      const chunks = chunkMessage(lines, 1900);
      for (const c of chunks) await channel.send(c);
    } catch (e) {
      console.error("💥 DIGEST crash sujet:", sujet, e);
      await channel.send(`💥 **${sujet}**: erreur pendant la recherche/résumé (check logs).`);
    }
  }
}

// ======================
// Discord handlers
// ======================
client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "ping") {
    await interaction.reply("pong ✅");
    return;
  }

  if (interaction.commandName !== "veille") return;

  const sub = interaction.options.getSubcommand();

  // /veille add
  if (sub === "add") {
    const sujet = interaction.options.getString("sujet", true).trim();
    const ok = addSubject(sujet);
    await interaction.reply({
      content: ok
        ? `✅ Sujet ajouté: **${sujet}**`
        : `ℹ️ Sujet déjà présent (ou vide): **${sujet}**`,
      ephemeral: true,
    });
    return;
  }

  // /veille remove
  if (sub === "remove") {
    const sujet = interaction.options.getString("sujet", true).trim();
    const ok = removeSubject(sujet);
    await interaction.reply({
      content: ok
        ? `🗑️ Sujet supprimé: **${sujet}**`
        : `ℹ️ Sujet introuvable: **${sujet}**`,
      ephemeral: true,
    });
    return;
  }

  // /veille list
  if (sub === "list") {
    const sujets = listSubjects();
    const msg =
      sujets.length === 0
        ? "Aucun sujet en DB. Ajoute-en avec `/veille add`."
        : `📚 Sujets (${sujets.length})\n` + sujets.map((s) => `- ${s}`).join("\n");

    await interaction.reply({ content: msg.slice(0, 1900), ephemeral: true });
    return;
  }

  // /veille digest now
  if (sub === "digest") {
    await interaction.deferReply({ ephemeral: true });
    try {
      await interaction.editReply("🗞️ Digest en cours… je poste dans le channel configuré.");
      await runDigest();
      await interaction.editReply("✅ Digest envoyé.");
    } catch (e) {
      console.error("💥 /veille digest now:", e);
      await interaction.editReply("💥 Digest KO. Check la console.");
    }
    return;
  }

  // /veille reset
  if (sub === "reset") {
    const confirm = interaction.options.getBoolean("confirm", true);
    if (!confirm) {
      await interaction.reply({
        content: "❌ Reset annulé. Mets `confirm:true` si tu veux vraiment purger l’historique.",
        ephemeral: true,
      });
      return;
    }
    const deleted = resetSeenLinks();
    await interaction.reply({
      content: `🧹 Historique réinitialisé. **${deleted}** lien(s) supprimé(s).`,
      ephemeral: true,
    });
    return;
  }

  // /veille run (one-shot)
  if (sub === "run") {
    const sujet = interaction.options.getString("sujet", true).trim();
    await interaction.deferReply({ ephemeral: true });

    try {
      await interaction.editReply(`🗞️ Je prépare une rubrique de veille sur **${sujet}**...`);

      const { newHits } = await runOneSubject(sujet);

      if (newHits.length === 0) {
        await interaction.editReply(`Rien de nouveau pour **${sujet}**. (Tout a déjà été vu récemment.)`);
        return;
      }

      const used = newHits.slice(0, Math.max(1, Math.min(ollamaMaxItems, 10)));
      const article = await summarizeSubject(sujet, used);

      const lines: string[] = [
        `🗞️ **Rubrique veille – ${sujet}**`,
        `*(Brave + SQLite + Ollama: ${ollamaModel}, ${newHits.length} nouveau(x))*`,
        "",
        article,
        "",
        ...formatSources(used, 8),
      ];

      const chunks = chunkMessage(lines, 1900);
      await interaction.editReply(chunks[0]);
      for (let i = 1; i < chunks.length; i++) {
        await interaction.followUp({ content: chunks[i], ephemeral: true });
      }
    } catch (err) {
      console.error("💥 Erreur /veille run:", err);
      await interaction.editReply("💥 J’ai planté (Brave/Ollama). Check la console.");
    }
  }
});

// ======================
// Ready + cron
// ======================
client.once("ready", async () => {
  console.log(`🤖 Connecté en tant que ${client.user?.tag}`);

  // seed optionnel depuis .env
  seedSubjectsFromEnv();

  const guild = await client.guilds.fetch(guildId).catch(() => null);
  console.log("🏠 Guild trouvée:", guild?.name ?? "NON TROUVÉE");

  console.log(`⏰ Digest cron: "${digestCron}" TZ=${tz}`);
  cron.schedule(
    digestCron,
    async () => {
      console.log("🗞️ DIGEST: lancement");
      try {
        await runDigest();
        console.log("✅ DIGEST: terminé");
      } catch (e) {
        console.error("💥 DIGEST global crash:", e);
      }
    },
    { timezone: tz }
  );
});

registerCommands()
  .then(() => client.login(token))
  .catch(console.error);
