// @ts-nocheck
/**
 * Synchro de l'hébergeur (cloud.php) face à une fausse Freebox, scan du PC, favoris, et règles de noms :
 * noms.json est lu par parser.ts/store.ts et par cloud.php, qui doivent donner le même résultat.
 * npm test · PHP_BIN et PHP_INI : voir acces.test.mts.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alexflix-cloud-'));
// Avant le chargement de la configuration : ni les données ni les services réels ne sont touchés.
Object.assign(process.env, { DATA_DIR: root + '/data', TMDB_API_KEY: '', SCAN_SOURCE: 'freebox', SCAN_EXCLUDE: '', MOVIES_DIR: 'Films', SERIES_DIR: 'Séries', FREEBOX_MEDIA_ROOT: '/Disque/Vidéos', FREEBOX_LINK_DAYS: '30' });
const { config } = await import('../src/config.js');
const { cloudPhp } = await import('../src/lib/vitrine.js');
const { parseMediaPath, lookupKeyOf } = await import('../src/lib/parser.js');
const { CatalogStore, emptyCatalog } = await import('../src/lib/store.js');
const { FreeboxClient } = await import('../src/lib/freebox.js');
const { Scanner } = await import('../src/lib/scanner.js');
const { fileIdFor } = await import('../src/lib/utils.js');

let bad = 0,
  n = 0;
const same = (got, want, label) => {
  n++;
  if (JSON.stringify(got) === JSON.stringify(want)) return;
  bad++;
  console.log('ÉCHEC', label, '\n  obtenu ', JSON.stringify(got), '\n  attendu', JSON.stringify(want));
};
const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const read = (file) => JSON.parse(fs.readFileSync(`${root}/${file}`, 'utf8'));
const write = (file, data) => fs.writeFileSync(`${root}/${file}`, JSON.stringify(data));
const php = async (...args) => {
  const ini = process.env.PHP_INI ? ['-c', process.env.PHP_INI] : [];
  const { stdout } = await promisify(execFile)(process.env.PHP_BIN || 'php', [...ini, root + '/run.php', ...args]);
  return JSON.parse(stdout);
};

const base64 = (value) => Buffer.from(value).toString('base64');
const soon = Math.floor(Date.now() / 1000) + 20 * 86400;
let disk = [],
  sounds = [],
  shared = [];
const freebox = http.createServer((request, response) => {
  const reply = (result) => response.end(JSON.stringify({ success: true, result }));
  const url = decodeURIComponent(request.url);
  if (url.startsWith('/tmdb/')) {
    if (url.includes('en-US')) return response.writeHead(404).end('{}');
    const film = { id: 7, title: 'Delta', original_title: 'Delta', release_date: '2004-01-01', overview: '' };
    return response.end(JSON.stringify(url.includes('/movie/7?') ? film : { results: url.includes('/search/') ? [film] : [] }));
  }
  if (url === '/api_version') return response.end(JSON.stringify({ api_base_url: '/api/', api_version: '8.0' }));
  if (url.endsWith('/login/')) return reply({ challenge: 'x' });
  if (url.endsWith('/login/session/')) return reply({ session_token: 's', permissions: { explorer: true } });
  if (url.endsWith('/share_link/')) return reply(request.method === 'GET' ? shared : { token: 'NEUF' });
  if (url.includes('/fs/ls/' + base64('/Disque/Vidéos/.AlexFlix-audio'))) return reply(sounds.map((name) => ({ name, type: 'file', size: 1 })));
  if (url.includes('/fs/ls/')) return reply(disk.map((name) => ({ name, type: 'file', size: 1 })));
  return reply(null);
});
await new Promise((resolve) => freebox.listen(0, '127.0.0.1', resolve));

try {
  fs.copyFileSync(here('../src/php/cloud.php'), root + '/ap-cloud-lib.php');
  fs.writeFileSync(root + '/ap-cloud.php', cloudPhp(`http://127.0.0.1:${freebox.address().port}`, 'jeton'));
  fs.writeFileSync(
    root + '/run.php',
    `<?php require __DIR__ . '/ap-cloud-lib.php';
if ($argv[1] !== 'noms') exit(json_encode(apc_handle($argv[1])));
$cfg = require __DIR__ . '/ap-cloud.php';
echo json_encode(array_map(function ($path) use ($cfg) {
  $p = apc_parse($path, 'Films', 'Séries');
  $item = (object)['type' => $p['type'], 'genres' => [], 'keywords' => []];
  $top = apc_top($path, 'Films');
  return [$p['type'], $p['title'], $p['year'], $p['season'], $p['episode'], apc_file_id($path), $p['type'] . '|' . apc_key($p['title']) . '|' . $p['year'],
    apc_place($cfg, $path, $item, $p['type'] === 'movie' && $top !== null ? [$top] : [])];
}, json_decode(file_get_contents(__DIR__ . '/noms.json'))));`
  );

  // Noms de fichiers : résultat attendu, puis même réponse des deux versions
  const cases = JSON.parse(fs.readFileSync(here('./noms.json'), 'utf8'));
  const paths = Object.keys(cases);
  write('noms.json', paths);
  const fromPhp = await php('noms');
  paths.forEach((relPath, index) => {
    const parsed = parseMediaPath(relPath, 'Films', 'Séries');
    const { type, title, year, season, episode } = parsed;
    same([type, title, year, season, episode], cases[relPath], relPath);
    const store = new CatalogStore(root);
    const id = fileIdFor(relPath);
    const item = { id: 'x', type, genres: [], keywords: [], fileIds: [id], addedAt: '' };
    store.replace({ ...emptyCatalog(), items: { x: item }, files: { [id]: { id, relPath, itemId: 'x', season, episode } } });
    const { categories, collections } = store.toDTO(item);
    same(fromPhp[index], [type, title, year, season, episode, id, lookupKeyOf(parsed), [categories[0], collections[0] ?? '']], 'PHP ≠ PC : ' + relPath);
  });

  // Synchro interrompue après l'ajout d'un film renommé : la reprise et le son suivent quand même
  const [before, after] = ['Vieux Nom 2001.mkv', 'Nouveau Nom 2001.mkv'];
  const file = (name, extra) => ({ id: fileIdFor(name), name, ext: '.mkv', size: 1, season: null, episode: null, addedAt: '2026', downloadUrl: `https://box/share/T/${encodeURIComponent(name)}`, audioUrl: null, ...extra });
  const sound = `https://box/share/S/${fileIdFor(before)}.m4a`;
  write('catalog.json', { items: [{ id: 'movie-1', type: 'movie', title: 'Film', genres: [], keywords: [], categories: [], collections: [], addedAt: '2026', files: [file(before, { audioUrl: sound }), file(after)] }] });
  write('.ap-cloud.json', { state: 'running', doneIds: [fileIdFor(after)], queue: [], removed: {} });
  disk = [after];
  sounds = [`${fileIdFor(before)}.m4a`];
  shared = [
    { token: 'T', path: base64('/Disque/Vidéos/' + after), expire: soon },
    { token: 'S', path: base64('/Disque/Vidéos/.AlexFlix-audio/' + sounds[0]), expire: soon }
  ];
  same((await php('start')).state, 'running', 'reprise de la synchro');
  same(read('.ap-cloud.json').renew, [], 'liens de 30 jours : pas tous recréés à 20 jours de la fin');
  same((await php('step')).state, 'done', 'synchro finie');
  const catalog = read('catalog.json');
  same(catalog.moved, { [fileIdFor(before)]: fileIdFor(after) }, 'renommage reconnu');
  same(catalog.items[0].files.map((entry) => [entry.name, entry.audioUrl]), [[after, sound]], 'le son suit');
  await php('start');
  same(read('.ap-cloud.json').doneIds, [], 'nouvelle synchro : liste neuve');

  // Résumé anglais indisponible : le film est ajouté quand même, sans résumé
  const settings = fs.readFileSync(root + '/ap-cloud.php', 'utf8');
  fs.writeFileSync(root + '/ap-cloud.php', settings.replace("'tmdb_key' => ''", "'tmdb_key' => 'k'").replace('https://api.themoviedb.org/3', `http://127.0.0.1:${freebox.address().port}/tmdb`));
  disk = [after, 'Delta 2004.mkv'];
  await php('start');
  same((await php('step')).errors, [], 'ajout sans erreur');
  same(read('catalog.json').items.find((entry) => entry.id === 'movie-7')?.overview, '', 'film ajouté sans résumé');

  // Scan du PC : un dossier illisible ne retire rien, un vrai retrait fonctionne toujours
  let folder = ['Alpha 2001.mkv', 'Beta 2002.mkv'];
  FreeboxClient.prototype.open = FreeboxClient.prototype.close = async () => {};
  FreeboxClient.prototype.listDir = async (where) => {
    if (where !== 'SF') return [{ name: 'SF', type: 'dir', path: 'SF' }, { name: 'Gamma 2003.mkv', type: 'file', size: 1 }];
    if (!folder) throw new Error('délai dépassé');
    return folder.map((name) => ({ name, type: 'file', size: 1 }));
  };
  const store = new CatalogStore(config.dataDir);
  await store.load();
  const scanner = new Scanner(store);
  const scan = async (full = false) => {
    scanner.start(full);
    await scanner.wait();
    return [scanner.getStatus().phase, Object.keys(store.data.files).length];
  };
  same(await scan(), ['done', 3], 'premier scan');
  folder = null;
  same(await scan(), ['done', 3], 'dossier illisible : rien retiré');
  same(await scan(true), ['error', 3], 'scan complet refusé si un dossier est illisible');
  folder = ['Alpha 2001.mkv'];
  same(await scan(), ['done', 2], 'vrai retrait');

  // Favoris : changer de profil et revenir ne remet pas l'ancienne liste
  const memory = new Map();
  const storage = { getItem: (key) => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value), removeItem: (key) => memory.delete(key), key: () => null, length: 0 };
  const page = Object.assign(new EventTarget(), { setTimeout, clearTimeout });
  Object.assign(globalThis, { __VITRINE__: true, window: page, document: new EventTarget(), localStorage: storage, sessionStorage: storage });
  globalThis.fetch = async () => new Response(JSON.stringify({ profiles: [{ id: 'a' }, { id: 'b' }], data: { a: { favorites: ['movie-1'] } } }));
  const profiles = await import('../../client/src/lib/profiles.ts');
  const { getFavorites, toggleFavorite } = await import('../../client/src/lib/storage.ts');
  await profiles.loadProfiles();
  profiles.activateProfile('a');
  toggleFavorite('movie-2');
  profiles.activateProfile('b');
  same(getFavorites(), [], 'favoris de l’autre profil');
  profiles.activateProfile('a');
  same(getFavorites(), ['movie-2', 'movie-1'], 'favoris gardés au retour');
} catch (error) {
  bad++;
  console.log('EXCEPTION', error);
} finally {
  freebox.close();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`${n - bad}/${n} vérifications réussies`);
process.exit(bad ? 1 : 0);
