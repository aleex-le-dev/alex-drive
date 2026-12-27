import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'basic-ftp';
import { config, PROJECT_ROOT, validateConfig } from './config.js';
import { FreeboxClient, toFreeboxPath } from './lib/freebox.js';
import { imagesDir } from './lib/images.js';
import { buildWebImages, fetchHdBackdrops, webImagesDir } from './lib/webp.js';
import { loadAges } from './lib/ages.js';
import { idleStatus, Scanner } from './lib/scanner.js';
import { ensurePeople } from './lib/people.js';
import { CatalogStore } from './lib/store.js';
import { errorMessage } from './lib/utils.js';
import { cloudPhp, configPhp, gatePhp, htaccess, resolveHomeIps, vitrineSecrets } from './lib/vitrine.js';
import type { ItemDTO } from './types.js';

interface LinkRecord {
  token: string;
  url: string;
  expire: number;
  relPath: string;
}

const args = new Set(process.argv.slice(2));
const withScan = args.has('--scan');
const skipLinks = args.has('--no-links');
const distDir = path.join(PROJECT_ROOT, 'client', 'dist-vitrine');
const linksFile = path.join(config.dataDir, 'share-links.json');
const stageDir = path.join(config.dataDir, 'publish');
const log = (message: string): void => console.log(`[deploy] ${message}`);

const errors = validateConfig(withScan ? 'deploy-scan' : 'deploy');
if (!existsSync(path.join(distDir, 'index.html'))) {
  errors.push('client/dist-vitrine absent : lancez « npm run deploy » depuis la racine (il compile la vitrine).');
}
if (errors.length > 0) {
  console.error(`[AlexFlix] Configuration invalide :\n - ${errors.join('\n - ')}`);
  process.exit(1);
}

const store = new CatalogStore(config.dataDir);
await store.load();

if (withScan) {
  const scanner = new Scanner(store);
  log('Scan de la bibliothèque…');
  scanner.start();
  await scanner.wait();
  const status = scanner.getStatus();
  for (const message of status.errors) console.warn(`[deploy] ${message}`);
  if (status.phase === 'error') {
    console.warn(`[deploy] Scan impossible (${status.lastError}) → publication du catalogue déjà connu, sans modification.`);
  } else {
    log(`Scan terminé : ${status.itemsTotal} titres (${status.newFiles} nouveaux fichiers).`);
  }
}

const files = Object.values(store.data.files);
if (files.length === 0) {
  if (!skipLinks) {
    console.error('[deploy] Catalogue vide : lancez d’abord « npm run scan » (ou deploy.ps1 -SiteSeul pour publier l’interface seule).');
    process.exit(1);
  }
  log('Catalogue vide : publication de l’interface seule.');
}

let links: Record<string, LinkRecord> = {};
try {
  links = JSON.parse(await fs.readFile(linksFile, 'utf8')) as Record<string, LinkRecord>;
} catch {
  links = {};
}

if (!skipLinks) {
  const freebox = new FreeboxClient(log);
  await freebox.open();
  try {
    const domain = await freebox.resolveShareDomain();
    if (domain) {
      log(`Liens HTTPS servis par ${domain}.`);
    } else {
      console.warn(
        '\n[deploy] ⚠ Aucun domaine Freebox avec certificat valide : les vidéos ne pourront pas être lues dans le navigateur (lien http bloqué sur un site https).\n' +
          '          Freebox OS → Paramètres de la Freebox → Nom de domaine → Ajouter (ex : alexflix.freeboxos.fr), attendre le certificat, puis relancer le deploy.\n'
      );
    }
    const shareLinks = await freebox.listShareLinks();
    const remote = new Set(shareLinks.map((link) => link.token));
    const now = Math.floor(Date.now() / 1000);
    const expire = config.freeboxLinkDays > 0 ? now + config.freeboxLinkDays * 86400 : 0;
    const renewMargin = Math.max(1, Math.min(30, Math.floor(config.freeboxLinkDays / 4))) * 86400;
    let created = 0;
    let kept = 0;
    let failed = 0;
    let removed = 0;

    // Liens déjà créés par la synchro directe de l'hébergeur : repris au lieu d'en créer un second.
    const byPath = new Map(shareLinks.filter((link) => !link.expire || link.expire - now > renewMargin).map((link) => [link.path, link]));
    for (const file of files) {
      const existing = links[file.id] ? undefined : byPath.get(toFreeboxPath(`${config.freeboxMediaRoot}/${file.relPath}`));
      if (existing) links[file.id] = { token: existing.token, url: freebox.publicUrl(existing), expire: existing.expire ?? 0, relPath: file.relPath };
    }

    for (const [index, file] of files.entries()) {
      const previous = links[file.id];
      const stillValid =
        previous !== undefined &&
        previous.relPath === file.relPath &&
        remote.has(previous.token) &&
        (previous.expire === 0 || previous.expire - now > renewMargin);
      if (stillValid) {
        previous.url = freebox.shareUrl(previous.token, path.posix.basename(previous.relPath)) ?? previous.url;
        kept++;
      } else {
        try {
          const link = await freebox.createShareLink(`${config.freeboxMediaRoot}/${file.relPath}`, expire);
          if (previous && remote.has(previous.token) && previous.token !== link.token) {
            await freebox.deleteShareLink(previous.token).catch(() => undefined);
          }
          links[file.id] = { token: link.token, url: freebox.publicUrl(link), expire: link.expire ?? expire, relPath: file.relPath };
          created++;
        } catch (error) {
          failed++;
          if (previous) kept++;
          console.warn(
            `\n[deploy] Lien impossible pour « ${file.relPath} » : ${errorMessage(error)}${previous ? ' → ancien lien conservé (disque déconnecté ?)' : ''}`
          );
        }
      }
      process.stdout.write(`\r[deploy] Liens Freebox : ${index + 1}/${files.length}`);
    }

    for (const id of Object.keys(links)) {
      if (store.data.files[id]) continue;
      if (remote.has(links[id].token)) await freebox.deleteShareLink(links[id].token).catch(() => undefined);
      delete links[id];
      removed++;
    }
    process.stdout.write('\n');
    log(`Liens : ${created} créés, ${kept} conservés, ${removed} supprimés, ${failed} échec(s).`);
  } finally {
    await freebox.close();
  }
  await fs.mkdir(config.dataDir, { recursive: true });
  await fs.writeFile(linksFile, JSON.stringify(links, null, 2));
}

if (!store.data.baselineAt && store.baselineAt()) await store.save();

const { genres, keywords } = store.facets();
// Sons déjà convertis et rangés sur la Freebox (.AlexFlix-audio) ; les nouveaux sont faits par le site, dans /son/.
const audioTracks = JSON.parse(await fs.readFile(path.join(config.dataDir, 'audio-tracks.json'), 'utf8').catch(() => '{}')) as Record<
  string,
  { status: string; relPath: string; url?: string }
>;
// Le port d'accès distant de la Freebox peut changer : les sons suivent l'adresse à jour des liens vidéo.
const shareOrigins = new Map(Object.values(links).map((link) => [new URL(link.url).hostname, new URL(link.url).origin]));
const atCurrentOrigin = (value: string): string => {
  if (!value.startsWith('http')) return value; // son encore chez l'hébergeur : /son/<id>.m4a
  const url = new URL(value);
  return value.replace(url.origin, shareOrigins.get(url.hostname) ?? url.origin);
};
const audioUrlOf = (fileId: string): string | null => {
  const track = audioTracks[fileId];
  if (track?.status !== 'done' || !track.url || track.relPath !== store.data.files[fileId]?.relPath) return null;
  return atCurrentOrigin(track.url);
};
type PublishedFile = ItemDTO['files'][number] & { downloadUrl: string | null; audioUrl: string | null; width?: number };
// Largeurs réelles déjà mesurées (étiquette 4K) ; un fichier absent de la liste est jugé sur son nom.
const widths = JSON.parse(await fs.readFile(path.join(config.dataDir, 'video-widths.json'), 'utf8').catch(() => '{}')) as Record<string, number>;
// Âge conseillé (profil Enfants), classification TMDB mise en cache.
const ages = await loadAges(Object.values(store.data.items).filter((item) => item.fileIds.length > 0), log);
const items: Array<Omit<ItemDTO, 'files'> & { files: PublishedFile[]; age: number | null; ageUs: number | null }> = store
  .list()
  .map((item) => ({
    ...item,
    age: ages[item.id]?.fr ?? ages[item.id]?.us ?? ages[item.id]?.other ?? null,
    ageUs: ages[item.id]?.us ?? null,
    files: item.files.map((file) => ({ ...file, downloadUrl: links[file.id]?.url ?? null, audioUrl: audioUrlOf(file.id), width: widths[file.id] }))
  }));
log(`Pistes son AAC : ${items.reduce((count, item) => count + item.files.filter((file) => file.audioUrl).length, 0)} vidéo(s).`);

const imageNames = new Set<string>();
for (const item of items) {
  if (item.poster) imageNames.add(item.poster);
  if (item.backdrop) imageNames.add(item.backdrop);
  for (const season of Object.values(item.seasons)) {
    if (season.poster) imageNames.add(season.poster);
    for (const episode of Object.values(season.episodes)) if (episode.still) imageNames.add(episode.still);
  }
}

// Visages par saga : la liste publiée porte les sagas (collections = sous-dossiers du disque).
const people = await ensurePeople(items, log);
for (const person of people) imageNames.add(person.image);

// Images WebP (rangées, fiche, bannière HD) publiées dans /img/ ; les JPEG restent dans /images/.
await fetchHdBackdrops(Object.values(store.data.items).filter((item) => item.fileIds.length > 0), log);
const webImageNames = await buildWebImages(imageNames, log);

const catalog = {
  updatedAt: new Date().toISOString(),
  baselineAt: store.baselineAt(),
  moved: store.data.moved ?? {},
  people,
  items,
  genres,
  keywords,
  scan: idleStatus(),
  tmdbEnabled: false
};

await fs.rm(stageDir, { recursive: true, force: true });
await fs.mkdir(stageDir, { recursive: true });
await fs.writeFile(path.join(stageDir, 'catalog.json'), JSON.stringify(catalog));
const homeIps = await resolveHomeIps();
log(`Réseau de votre espace : ${homeIps.join(', ') || '(aucune IP détectée)'}`);
await fs.writeFile(path.join(stageDir, 'ap-config.php'), configPhp(vitrineSecrets(), homeIps));
await fs.writeFile(path.join(stageDir, 'gate.php'), gatePhp);
await fs.writeFile(path.join(stageDir, '.htaccess'), htaccess);
await fs.copyFile(new URL('./php/acces.php', import.meta.url), path.join(stageDir, 'ap-acces.php'));

/** Synchro directe : adresse HTTPS de la Freebox reprise des liens publiés, jeton d'application déjà autorisé. */
async function prepareCloudSync(): Promise<boolean> {
  if (!config.cloudSync) return false;
  const origins = Object.values(links).map((link) => new URL(link.url)).filter((url) => url.protocol === 'https:' && !url.hostname.endsWith('.fbxos.fr'));
  const saved = JSON.parse(await fs.readFile(path.join(config.dataDir, 'freebox-app.json'), 'utf8').catch(() => '{}')) as { app_token?: string };
  if (origins.length === 0 || !saved.app_token) {
    console.warn('[deploy] Synchro directe non activée : il faut un domaine Freebox avec certificat valide et une autorisation Freebox (lancez deploy.bat complet).');
    return false;
  }
  const lookups = Object.fromEntries(
    Object.entries(store.data.lookups)
      .filter(([, entry]) => entry.tmdbId !== null)
      .map(([key, entry]) => [key, [entry.type ?? key.split('|')[0], entry.tmdbId]])
  );
  await fs.writeFile(path.join(stageDir, 'ap-cloud.php'), cloudPhp(origins[origins.length - 1].origin, saved.app_token));
  await fs.writeFile(path.join(stageDir, '.ap-lookups.json'), JSON.stringify(lookups));
  await fs.copyFile(new URL('./php/cloud.php', import.meta.url), path.join(stageDir, 'ap-cloud-lib.php'));
  await fs.copyFile(new URL('./php/son.php', import.meta.url), path.join(stageDir, 'ap-son.php'));
  // Son déjà jugé lisible tel quel (ou vidéo abîmée) : inutile de réexaminer ces vidéos en ligne.
  const known = Object.entries(audioTracks).filter(([, track]) => track.status !== 'done').map(([id, track]) => [id, track.status]);
  await fs.writeFile(path.join(stageDir, '.ap-son-known.json'), JSON.stringify(Object.fromEntries(known)));
  return true;
}
const cloudFiles = ['.ap-lookups.json', '.ap-son-known.json', 'ap-son.php', 'ap-cloud-lib.php', 'ap-cloud.php'];
const cloudReady = await prepareCloudSync();

const remoteRoot = config.ftpRemoteDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
const remotePath = (name = ''): string => path.posix.join(remoteRoot, name);

const client = new Client(60000);

async function connect(): Promise<void> {
  client.close();
  await client.access({
    host: config.ftpHost,
    port: config.ftpPort,
    user: config.ftpUser,
    password: config.ftpPassword,
    secure: config.ftpSecure === 'implicit' ? 'implicit' : config.ftpSecure !== 'false',
    secureOptions: { rejectUnauthorized: !config.ftpTlsInsecure }
  });
}

async function withRetry<T>(label: string, task: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (client.closed) await connect();
      return await task();
    } catch (error) {
      if (attempt >= 5) throw error;
      console.warn(`\n[deploy] ${label} : ${errorMessage(error)} → reconnexion (${attempt}/4)`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      await connect().catch(() => undefined);
    }
  }
}

const upload = (local: string, remote: string): Promise<unknown> => withRetry(path.posix.basename(remote), () => client.uploadFrom(local, remote));

/** Fichier de la racine : envoyé sous un nom caché (jamais servi) puis renommé, un visiteur ne lit jamais un fichier à moitié écrit. */
const publish = (local: string, name: string): Promise<unknown> =>
  withRetry(name, async () => {
    const temporary = remotePath(`.ap-envoi-${name}`);
    await client.uploadFrom(local, temporary);
    await client.rename(temporary, remotePath(name));
  });

async function syncDir(localDir: string, remoteDir: string, names: string[] | null, label: string, prune = true): Promise<void> {
  await withRetry(label, () => client.ensureDir(remoteDir));
  const listing = await withRetry(label, () => client.list(remoteDir));
  const remoteFiles = new Map(listing.filter((entry) => entry.isFile).map((entry) => [entry.name, entry.size]));
  const localNames =
    names ?? (await fs.readdir(localDir, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => entry.name);
  const wanted = new Set(localNames);
  let uploaded = 0;
  let index = 0;
  for (const name of localNames) {
    index++;
    const local = path.join(localDir, name);
    const stat = await fs.stat(local).catch(() => null);
    if (!stat?.isFile()) continue;
    if (remoteFiles.get(name) === stat.size) continue;
    await upload(local, path.posix.join(remoteDir, name));
    uploaded++;
    process.stdout.write(`\r[deploy] ${label} : ${index}/${localNames.length}`);
  }
  let deleted = 0;
  for (const name of remoteFiles.keys()) {
    if (!prune || wanted.has(name)) continue;
    await withRetry(name, () => client.remove(path.posix.join(remoteDir, name))).catch(() => undefined);
    deleted++;
  }
  if (uploaded > 0) process.stdout.write('\n');
  log(`${label} : ${uploaded} envoyé(s), ${deleted} supprimé(s), ${localNames.length - uploaded} déjà à jour.`);
}

try {
  log(`Connexion FTP à l’hébergeur → ${remoteRoot}`);
  await connect();
  await withRetry('racine', () => client.ensureDir(remoteRoot));

  // .htaccess et module des comptes d'abord : le portail ne doit jamais s'activer sans eux.
  for (const name of ['.htaccess', 'ap-acces.php', 'gate.php', 'ap-config.php']) await publish(path.join(stageDir, name), name);
  log('Passerelle d’accès privée en place.');
  if (cloudReady) {
    for (const name of cloudFiles) await publish(path.join(stageDir, name), name);
    log('Synchro directe activée : le site peut se mettre à jour PC éteint.');
  } else if (!config.cloudSync) {
    // Option désactivée : le jeton Freebox ne reste pas chez l'hébergeur.
    for (const name of cloudFiles) await withRetry(name, () => client.remove(remotePath(name), true));
  }

  // Les anciens fichiers restent en place tant que l'index.html en ligne les utilise.
  await syncDir(path.join(distDir, 'assets'), remotePath('assets'), null, 'Interface', false);
  // Catalogue vide (nouveau PC) : ne jamais effacer les images ni les titres déjà en ligne.
  if (files.length > 0) {
    await syncDir(imagesDir, remotePath('images'), [...imageNames], 'Pochettes');
    await syncDir(webImagesDir, remotePath('img'), webImageNames, 'Images WebP');
  }

  const rootFiles = (await fs.readdir(distDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name !== 'index.html')
    .map((entry) => entry.name);
  for (const name of rootFiles) await publish(path.join(distDir, name), name);
  // Le site gère lui-même les sons et renouvelle les liens : ce qui est en ligne fait foi, le registre du PC n'est qu'un secours.
  const liveFile = path.join(stageDir, 'en-ligne.json');
  const published = (await withRetry('racine', () => client.list(remoteRoot))).some((entry) => entry.name === 'catalog.json');
  if (published) await withRetry('catalogue en ligne', () => client.downloadTo(liveFile, remotePath('catalog.json')));
  const live = published ? (JSON.parse(await fs.readFile(liveFile, 'utf8')) as typeof catalog) : { items: [] };
  await fs.rm(liveFile, { force: true });
  const online = new Map(live.items.flatMap((item) => item.files).map((file) => [file.id, file]));
  const previousIds = new Map(Object.entries(catalog.moved).map(([from, to]) => [to, from]));
  for (const file of items.flatMap((item) => item.files)) {
    const known = online.get(file.id) ?? online.get(previousIds.get(file.id) ?? '');
    if (!known) continue;
    file.audioUrl = known.audioUrl ? atCurrentOrigin(known.audioUrl) : null;
    if (known.size === file.size) file.width ??= known.width;
    if (skipLinks && known.id === file.id && known.downloadUrl) file.downloadUrl = known.downloadUrl;
  }
  await fs.writeFile(path.join(stageDir, 'catalog.json'), JSON.stringify(catalog));
  if (files.length > 0 || !published) await publish(path.join(stageDir, 'catalog.json'), 'catalog.json');
  await publish(path.join(distDir, 'index.html'), 'index.html');
  await syncDir(path.join(distDir, 'assets'), remotePath('assets'), null, 'Ancienne interface');

  log(`Publication terminée : ${items.length} titres, ${Object.keys(links).length} liens de téléchargement.`);
  const siteUrl = config.siteUrl.replace(/\/+$/, '');
  console.log(`\n[deploy] Site : ${siteUrl} — connexion Google, sur invitation.\n`);
} catch (error) {
  console.error(`[deploy] Échec FTP : ${errorMessage(error)}`);
  process.exitCode = 1;
} finally {
  client.close();
}
