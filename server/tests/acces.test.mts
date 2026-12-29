// @ts-nocheck
/**
 * Portail de la vitrine (gate.php + acces.php) testé avec un vrai PHP, un faux Google et des adresses IP simulées.
 * npm test · PHP_BIN : chemin de php s'il n'est pas dans le PATH · PHP_INI : php.ini avec curl, mbstring, openssl et gd.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { configPhp, gatePhp, vitrineSecrets } from '../src/lib/vitrine.js';

const PHP = process.env.PHP_BIN || 'php';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alexflix-test-'));
const G = root + '/google',
  FERME = root + '/ferme';
const PORTS = [8091];
const FERME_PORT = 8092;
Object.assign(config, {
  siteUrl: 'https://test.example',
  adminEmail: 'alex@test.example',
  jwtSecret: '0123456789'.repeat(4),
  googleClientSecret: 'sec'
});

function stage(out, googleId) {
  config.googleClientId = googleId;
  fs.mkdirSync(out + '/images', { recursive: true });
  fs.mkdirSync(out + '/avatars');
  fs.writeFileSync(out + '/index.html', '<!doctype html><title>app</title>');
  fs.writeFileSync(out + '/gate.php', gatePhp);
  fs.copyFileSync(fileURLToPath(new URL('../src/php/acces.php', import.meta.url)), out + '/ap-acces.php');
  fs.writeFileSync(
    out + '/ap-config.php',
    configPhp(vitrineSecrets(), ['9.9.9.9']).replace('https://oauth2.googleapis.com/token', 'http://127.0.0.1:8099/token')
  );
  fs.writeFileSync(
    out + '/router.php',
    `<?php if(isset($_SERVER['HTTP_X_TEST_IP'])) $_SERVER['REMOTE_ADDR']=$_SERVER['HTTP_X_TEST_IP']; require __DIR__.'/gate.php';`
  );
  const items = ['a', 'b'].map((k, i) => ({
    id: 'movie-' + (i + 1),
    type: 'movie',
    title: 'Film ' + k.toUpperCase(),
    originalTitle: '',
    year: 2020,
    overview: '',
    tagline: '',
    poster: null,
    backdrop: null,
    rating: 5,
    voteCount: 1,
    runtime: 90,
    genres: ['Drame'],
    categories: ['Drame'],
    keywords: [],
    cast: [],
    directors: [],
    trailer: null,
    seasons: {},
    addedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    files: [
      {
        id: k.repeat(16),
        name: k + '.mp4',
        ext: '.mp4',
        size: 1,
        season: null,
        episode: null,
        addedAt: '2026-01-01T00:00:00Z',
        downloadUrl: 'https://box/share/SECRET' + k,
        audioUrl: null
      }
    ]
  }));
  fs.writeFileSync(
    out + '/catalog.json',
    JSON.stringify({
      updatedAt: 'x',
      baselineAt: null,
      moved: {},
      people: [{ image: 'p.jpg', name: 'X', character: '', film: 'Film B' }],
      items,
      genres: [{ name: 'Drame', count: 2 }],
      keywords: [],
      scan: { running: false, phase: 'idle', errors: [] },
      tmdbEnabled: false
    })
  );
  const P = (id, name) => ({ id, name, avatar: 'red', kids: false });
  const pr = (f) => ({ [f]: { itemId: 'movie-1', fileId: f, position: 42, duration: 90, updatedAt: 5 } });
  fs.writeFileSync(
    out + '/.ap-state.json',
    JSON.stringify({
      profiles: [P('alex', 'Alex'), P('lea-1', 'Léa'), P('kids-2', 'Petits')],
      data: {
        alex: { favorites: ['movie-1'], progress: pr('a'.repeat(16)) },
        'lea-1': { favorites: ['movie-2'], progress: pr('b'.repeat(16)) },
        'kids-2': { favorites: [], progress: {} }
      }
    })
  );
}
stage(G, 'cid');
stage(FERME, '');

let bad = 0,
  n = 0;
const ok = (c, m) => {
  n++;
  if (!c) {
    bad++;
    console.log('ÉCHEC', m);
  }
};
let sent = null;
const google = http
  .createServer((q, r) => {
    let b = '';
    q.on('data', (d) => (b += d)).on('end', () => {
      sent = new URLSearchParams(b);
      const c = JSON.parse(Buffer.from(sent.get('code'), 'base64url').toString());
      r.end(
        JSON.stringify({
          id_token:
            'h.' +
            Buffer.from(
              JSON.stringify({ iss: 'https://accounts.google.com', aud: 'cid', exp: Date.now() / 1000 + 99, email_verified: true, ...c })
            ).toString('base64url') +
            '.s'
        })
      );
    });
  })
  .listen(8099);
const serve = (dir, port) =>
  spawn(PHP, [...(process.env.PHP_INI ? ['-c', process.env.PHP_INI] : []), '-S', '127.0.0.1:' + port, '-t', dir, dir + '/router.php'], {
    stdio: 'ignore'
  });
const servers = [...PORTS.map((p) => serve(G, p)), serve(FERME, FERME_PORT)];
servers.forEach((p) =>
  p.on('error', (e) => {
    console.error('PHP introuvable (PHP_BIN) :', e.message);
    process.exit(1);
  })
);
await new Promise((r) => setTimeout(r, 1500));

/** Un visiteur : son adresse IP et ses cookies. */
class U {
  constructor(ip, port = 8091) {
    this.ip = ip;
    this.port = port;
    this.c = {};
  }
  async r(path, o = {}) {
    const res = await fetch(`http://127.0.0.1:${this.port}${path}`, {
      redirect: 'manual',
      ...o,
      headers: {
        'x-test-ip': this.ip,
        'x-forwarded-proto': 'https',
        cookie: Object.entries(this.c)
          .map(([k, v]) => k + '=' + v)
          .join('; '),
        ...(o.headers || {})
      }
    });
    for (const s of res.headers.getSetCookie()) {
      const [k, v] = s.split(';')[0].split('=');
      if (/01.Jan.1970|Max-Age=0/i.test(s) || v === 'deleted' || !v) delete this.c[k];
      else this.c[k] = v;
    }
    const t = await res.text();
    if (/<b>(Warning|Notice|Fatal|Deprecated)|(Warning|Notice|Fatal error|Deprecated):/.test(t)) {
      ok(false, 'erreur PHP ' + path + ' ' + t.slice(0, 300));
    }
    let j = null;
    try {
      j = JSON.parse(t);
    } catch {}
    return { s: res.status, t, j, l: res.headers.get('location') };
  }
  post(p, b) {
    return this.r(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  }
  form(p, b = {}) {
    return this.r(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(b) });
  }
  async google(who, inv, over = {}) {
    const a = await this.r('/__google/start' + (inv ? '?invitation=' + inv : ''));
    const u = new URL(a.l);
    const code = Buffer.from(
      JSON.stringify({ sub: who, email: who + '@test.example', given_name: who, nonce: u.searchParams.get('nonce'), ...over })
    ).toString('base64url');
    return this.r('/__google/retour?code=' + code + '&state=' + (over.st ?? u.searchParams.get('state')));
  }
  state() {
    return this.r('/__api/state');
  }
  act(b) {
    return this.post('/__api/access', b);
  }
}
const T = (u) => u.split('/').pop();
/** Plus aucun écran ne crée un second foyer : le test l'écrit dans l'état, le cloisonnement doit tenir. */
const edit = (change) => {
  const s = JSON.parse(fs.readFileSync(G + '/.ap-state.json', 'utf8'));
  change(s.access);
  fs.writeFileSync(G + '/.ap-state.json', JSON.stringify(s));
};
try {
  // Google non configuré : site fermé, même à la maison
  let x;
  for (const ip of ['9.9.9.9', '1.1.1.1'])
    for (const p of ['/', '/catalog.json', '/__api/state', '/index.html'])
      ok((await new U(ip, FERME_PORT).r(p)).s === 503, 'fermé ' + ip + ' ' + p);
  // Entrée
  const v = new U('1.1.1.1');
  x = await v.r('/');
  ok(x.s === 200 && /Continuer avec Google/.test(x.t) && !/Léa|Petits/.test(x.t), 'page sans noms');
  for (const p of ['/catalog.json', '/__api/state', '/__api/access', '/index.html.json', '/avatars/0000000000000000.jpg'])
    ok((await v.r(p)).s === 401, 'anonyme ' + p);
  const home = new U('9.9.9.9');
  ok((await home.r('/catalog.json')).s === 401, 'maison sans compte bloquée');
  x = await v.form('/__login', { pin: '1234' });
  ok(!v.c.ap_compte && !v.c.ap_vitrine && !/Code PIN/.test(x.t) && (await v.state()).s === 401, 'plus aucun code');
  // Admin
  const A = new U('5.5.5.5');
  x = await A.google('alex');
  ok(x.l === '/', 'admin entre');
  ok(
    sent.get('code_verifier') && sent.get('client_secret') === 'sec' && sent.get('redirect_uri') === 'https://test.example/__google/retour',
    'échange OAuth'
  );
  x = (await A.state()).j;
  ok(
    x.account.admin &&
      x.profiles.length === 1 &&
      x.profiles[0].id === 'alex' &&
      x.data.alex.favorites[0] === 'movie-1' &&
      !x.access &&
      !x.data['lea-1'],
    'admin ne reçoit que alex'
  );
  ok(fs.existsSync(G + '/.ap-state-avant-comptes.json'), 'sauvegarde');
  let o = (await A.r('/__api/access')).j;
  ok(o.spaces[0].freeProfiles.length === 2, 'deux profils à rattacher');
  // Mauvais retours Google
  const z = new U('2.2.2.2');
  x = await z.google('zed', null, { st: 'faux' });
  ok(x.l === '/__google/echec' && !z.c.ap_compte, 'state faux');
  x = await z.r('/__google/echec');
  ok(x.s === 400 && /pas allée au bout/.test(x.t) && (await z.state()).s === 401, 'échec: page');
  ok((await z.google('zed', null, { nonce: 'x' })).l === '/__google/echec' && (await z.state()).s === 401, 'nonce faux');
  ok((await z.google('zed', null, { aud: 'autre' })).l === '/__google/echec' && (await z.state()).s === 401, 'aud faux');
  ok((await z.google('zed', null, { email: 'alex@test.example', email_verified: false })).l === '/__google/echec' && (await z.state()).s === 401, 'email non vérifié');
  ok((await z.google('zed', null, { email: 'alex@test.example' })).l === '/' && (await z.state()).s === 401, 'second compte même email ≠ admin');
  // Profil existant rattaché
  x = await A.act({ action: 'claim', id: 'lea-1' });
  const lt = T(x.j.url);
  const L = new U('3.3.3.3');
  ok(/retrouver votre profil/.test((await L.r('/__invitation/' + lt)).t), 'page invitation');
  await L.r('/__invitation/' + lt);
  ok((await L.google('lea', lt)).l === '/', 'léa entre');
  x = (await L.state()).j;
  ok(
    x.profiles.length === 1 &&
      x.profiles[0].id === 'lea-1' &&
      x.data['lea-1'].favorites[0] === 'movie-2' &&
      x.data['lea-1'].progress['b'.repeat(16)].position === 42 &&
      !x.data.alex,
    'léa garde tout, ne voit qu’elle'
  );
  ok((await L.r('/catalog.json')).j.items.length === 2, 'léa garde le catalogue');
  ok((await z.google('zed', lt)).s === 403, 'lien unique');
  ok((await L.r('/__api/access')).s === 403 && (await L.act({ action: 'invite-member' })).s === 403, 'léa sans gestion');
  ok(
    (await L.post('/__api/favorites', { profile: 'alex', favorites: [] })).s === 404 &&
      (await L.post('/__api/progress', { profile: 'alex', entries: [] })).s === 404,
    'léa n’écrit pas chez alex'
  );
  ok(
    (
      await L.post('/__api/profiles', {
        profiles: [
          { id: 'lea-1', name: 'Léa2', avatar: 'red' },
          { id: 'alex', name: 'Pirate', avatar: 'red' }
        ]
      })
    ).s === 409,
    'léa ne vole pas alex'
  );
  ok((await A.state()).j.profiles[0].name === 'Alex' && (await L.state()).j.profiles[0].name === 'Léa', 'aucun changement après refus');
  ok(
    (await L.post('/__api/profiles', { profiles: [{ id: 'lea-1', name: 'Léa2', avatar: 'blue' }] })).s === 200 &&
      (await L.state()).j.profiles[0].name === 'Léa2',
    'léa se renomme'
  );
  const R = 'audrey@test.example';
  ok((await L.act({ action: 'claim', id: 'kids-2', email: R })).s === 403, 'réserver: admin seul');
  ok((await A.act({ action: 'claim', id: 'kids-2', email: 'nul' })).s === 409, 'e-mail invalide');
  ok((await A.act({ action: 'claim', id: 'kids-2', email: 'lea@test.example' })).s === 409, 'e-mail déjà pris');
  x = await A.act({ action: 'claim', id: 'kids-2', email: ' Audrey@test.example ' });
  ok(x.s === 200 && !x.j.url && x.j.invites.some((i) => i.email === R), 'réservé sans lien');
  const au = new U('4.4.4.4');
  ok((await au.google('audrey', null, { email_verified: false })).l === '/__google/echec' && (await au.state()).s === 401, 'réservé: non vérifié refusé');
  const im = new U('4.4.4.5');
  await im.google('autre');
  ok((await im.state()).s === 401, 'réservé: autre adresse refusée');
  await au.google('audrey');
  x = (await au.state()).j;
  ok(x.profiles?.length === 1 && x.profiles[0].id === 'kids-2' && !x.account.admin && x.account.sync, 'audrey entre dans son profil');
  ok((await au.r('/catalog.json')).j.items.length === 2, 'audrey catalogue complet');
  ok(!(await A.r('/__api/access')).j.invites.length, 'réservation consommée');
  // Ami dans l'espace d'Alex
  ok((await L.act({ action: 'invite-member' })).s === 403, 'ami: admin seul');
  x = await A.act({ action: 'invite-member' });
  const at = T(x.j.url);
  ok(
    x.j.invites.some((i) => i.member),
    'ami: lien créé'
  );
  const at2 = T((await A.act({ action: 'invite-member' })).j.url);
  ok((await A.act({ action: 'invite-member' })).s === 409, 'ami: plus de place');
  const am = new U('6.6.6.6');
  ok(/créer votre profil/.test((await am.r('/__invitation/' + at)).t), 'ami: page');
  // Connexion coupée : l'invitation n'est ni perdue ni consommée
  x = await am.google('tom', at, { st: 'faux' });
  ok(x.l === '/__invitation/' + at + '?reprise=1', 'ami: coupure, invitation gardée');
  x = await am.r(x.l);
  ok(x.s === 200 && /pas allée au bout/.test(x.t) && x.t.includes('?invitation=' + at), 'ami: peut réessayer');
  ok((await am.google('tom', at)).l === '/', 'ami: entre');
  // Code Google refusé (déjà utilisé par le premier chargement) : pas d'erreur sans issue
  const dup = new U('6.6.6.9');
  ok((await dup.google('dup', at2, { nonce: 'faux' })).l === '/__invitation/' + at2 + '?reprise=1' && !dup.c.ap_compte, 'ami: code refusé, reprise');
  // Navigateur intégré d'une application
  const ua = async (agent) => (await dup.r('/__invitation/' + at2, { headers: { 'user-agent': agent } })).t;
  ok(/dans Safari ou Chrome/.test(await ua('Mozilla/5.0 (iPhone) [FBAN/MessengerForiOS;FBAV/500]')) && !/dans Safari ou Chrome/.test(await ua('Mozilla/5.0 (iPhone) Version/26.0 Safari/604.1')), 'ami: avertissement application');
  // Retour de Google chargé deux fois, ou lien rouvert : déjà connecté, on entre
  x = await am.r('/__google/retour?code=x&state=y');
  ok(x.l === '/__google/echec' && (await am.r(x.l)).l === '/', 'ami: double retour');
  ok((await am.r('/__invitation/' + at)).l === '/', 'ami: lien rouvert');
  ok((await new U('6.6.6.8').r('/__invitation/' + at)).s === 410, 'ami: lien usé pour un autre');
  x = (await am.state()).j;
  ok(
    x.profiles.length === 1 && x.profiles[0].name === 'tom' && !x.data.alex && !x.account.admin && !x.account.owner && !x.account.askNetwork,
    'ami: son seul profil'
  );
  ok(
    x.others.some((p) => p.name === 'Alex') && x.others.every((p) => Object.keys(p).sort().join() === 'avatar,kids,name'),
    'ami: les autres à côté, nom et image seulement'
  );
  ok((await A.state()).j.others.some((p) => p.name === 'tom'), 'ami: visible par alex');
  ok((await am.post('/__api/favorites', { profile: 'alex', favorites: [] })).s === 404, 'ami: n’écrit pas chez alex');
  ok((await am.r('/catalog.json')).j.items.length === 2, 'ami: toute la bibliothèque');
  ok((await am.r('/__api/access')).s === 403, 'ami: pas de gestion');
  // Profil Enfants : ouvert et modifiable par tout l'espace, supprimé par son seul compte
  const petits = (kids) => au.post('/__api/profiles', { profiles: [{ id: 'kids-2', name: 'Petits', avatar: 'red', kids }] });
  const liste = () => am.post('/__api/favorites', { profile: 'kids-2', favorites: ['movie-1'] });
  ok((await liste()).s === 404 && !(await am.state()).j.shared.length, 'enfants: fermé tant que la case n’est pas cochée');
  await petits(true);
  ok((await liste()).s === 200, 'enfants: ouvert à l’ami');
  x = (await am.state()).j;
  ok(
    x.shared.length === 1 && x.shared[0].id === 'kids-2' && x.data['kids-2'].favorites[0] === 'movie-1' && x.profiles.length === 1 && !x.others.some((p) => p.name === 'Petits') && !x.data.alex,
    'enfants: reçu avec sa liste, sans cadenas'
  );
  ok((await am.post('/__api/profiles', { profiles: [{ ...x.shared[0], name: 'Minis', kids: false }] })).s === 200, 'enfants: l’ami le renomme');
  const minis = (await au.state()).j.profiles[0];
  ok(minis.name === 'Minis' && minis.kids && (await am.state()).j.profiles.length === 1, 'enfants: renommé pour tous, toujours enfants, toujours à audrey');
  ok((await am.post('/__api/profiles', { profiles: [{ id: 'alex', name: 'Pirate', avatar: 'red', kids: true }] })).s === 409, 'enfants: l’ami ne modifie pas un adulte');
  await am.post('/__api/profiles', { profiles: x.profiles, removed: ['kids-2'] });
  ok((await au.state()).j.profiles[0]?.name === 'Minis', 'enfants: l’ami ne le supprime pas');
  o = (await A.r('/__api/access')).j;
  ok(o.spaces.length === 1 && o.spaces[0].members.some((m) => m.email === 'tom@test.example'), 'ami: membre de mon espace');
  const a3 = new U('6.6.6.7');
  ok((await a3.google('eve', at)).s === 403, 'ami: lien unique');
  ok((await am.google('tom', at2)).l === '/' && (await A.r('/__api/access')).j.invites.some((i) => i.member), 'ami: déjà inscrit, lien gardé');
  const full = (await A.state()).j.profiles;
  ok(
    (await A.post('/__api/profiles', { profiles: [...full, { id: 'plein-1', name: 'Plein', avatar: 'red' }] })).s === 409 && !(await am.state()).j.account.canAdd,
    'ami: place gardée pour le lien envoyé'
  );
  ok((await a3.state()).s === 401, 'ami: eve toujours dehors');
  // Nouvel espace
  for (const action of ['invite', 'catalog', 'forget-network']) ok((await A.act({ action, id: 'main' })).s === 409, 'action retirée ' + action);
  const nt = 'ab'.repeat(24);
  edit((a) => (a.invites['i' + crypto.createHash('sha256').update(nt).digest('hex')] = { exp: Math.floor(Date.now() / 1000) + 999, kind: 'space' }));
  const N = new U('7.7.7.7');
  ok((await N.google('nina', nt)).l === '/', 'nina entre');
  x = (await N.state()).j;
  ok(x.account.askNetwork && x.account.owner && x.profiles.length === 1 && !x.account.sync, 'nina: question wifi');
  ok(x.others.length === 0 && x.shared.length === 0, 'nina: ne voit pas les autres espaces');
  ok((await N.post('/__api/favorites', { profile: 'kids-2', favorites: [] })).s === 404, 'enfants: fermé aux autres espaces');
  ok((await N.post('/__api/profiles', { profiles: [{ id: 'kids-2', name: 'Pirate', avatar: 'red', kids: true }] })).s === 409, 'enfants: non modifiable d’un autre espace');
  await petits(false);
  ok((await liste()).s === 404, 'enfants: refermé si la case est décochée');
  let c = await N.r('/catalog.json');
  ok(c.j.items.length === 0 && !/SECRET|Film/.test(c.t), 'catalogue vide');
  for (const p of ['//catalog.json', '/x/../catalog.json', '/catalog.json?a=1', '/catalog%2Ejson'])
    ok(!/SECRET/.test((await N.r(p)).t), 'contournement ' + p);
  o = (await A.r('/__api/access')).j;
  const ns = o.spaces.find((s) => !s.mine).id;
  edit((a) => (a.spaces[ns].catalog = ['movie-1']));
  c = await N.r('/catalog.json');
  ok(c.j.items.length === 1 && /SECRETa/.test(c.t) && !/SECRETb|Film B/.test(c.t), 'un seul titre');
  ok((await N.r('/__api/cloud')).j.enabled === false, 'synchro cachée');
  // Wi-Fi
  const M = new U('7.7.7.7');
  await M.google('max');
  ok(/Invitation nécessaire/.test((await M.r('/')).t), 'wifi non confirmé');
  N.ip = '9.9.9.9';
  ok((await N.act({ action: 'network' })).s === 409, 'wifi d’alex non volable');
  N.ip = '7.7.7.7';
  ok((await N.act({ action: 'network' })).s === 200 && !(await N.state()).j.account.askNetwork, 'wifi confirmé');
  x = await M.r('/');
  ok(/Rejoindre l’espace/.test(x.t) && !/nina/.test(x.t), 'propose de rejoindre sans nom');
  await M.form('/__rejoindre');
  ok(/Demande envoyée/.test((await M.r('/')).t) && (await M.state()).s === 401, 'attend l’accord');
  o = (await N.r('/__api/access')).j;
  ok(
    o.spaces.length === 1 && o.spaces[0].requests.length === 1 && !o.invites.length && !/alex|lea/.test(JSON.stringify(o)),
    'nina voit sa demande seulement'
  );
  const H = new U('9.9.9.9');
  await H.google('hugo');
  await H.form('/__rejoindre');
  o = (await A.r('/__api/access')).j;
  const hr = o.spaces.find((s) => s.mine).requests[0].id;
  ok((await N.act({ action: 'accept', id: hr })).s === 409, 'nina n’accepte pas chez alex');
  await A.act({ action: 'refuse', id: hr });
  ok(/refusée/.test((await H.r('/')).t), 'refus');
  const mr = (await N.r('/__api/access')).j.spaces[0].requests[0].id;
  ok((await N.act({ action: 'accept', id: mr })).s === 200, 'accepte');
  ok(
    (await M.r('/')).l === '/' && (await M.state()).j.profiles.length === 1 && (await M.r('/catalog.json')).j.items.length === 1,
    'max entre, même catalogue'
  );
  // Coupure puis rattachement
  await M.post('/__api/favorites', { profile: (await M.state()).j.profiles[0].id, favorites: ['movie-1'] });
  const mid = (await N.r('/__api/access')).j.spaces[0].members.find((m) => !m.me).id;
  ok((await N.act({ action: 'remove', id: 'admin' })).s === 409, 'nina ne coupe pas alex');
  ok((await N.act({ action: 'remove', id: mid })).s === 200 && (await M.state()).s === 401, 'accès coupé');
  const fp = (await A.r('/__api/access')).j.spaces.find((s) => s.id === ns).freeProfiles[0].id;
  x = await A.act({ action: 'claim', id: fp });
  const M2 = new U('8.8.8.8');
  await M2.google('max2', T(x.j.url));
  ok((await M2.state()).j.data[fp].favorites[0] === 'movie-1', 'profil conservé après coupure');
  // 5 profils max
  const own = (await N.state()).j.profiles;
  const add = (k) => [...own, ...Array.from({ length: k }, (_, i) => ({ id: 'n-' + i, name: 'N' + i, avatar: 'red' }))];
  ok((await N.post('/__api/profiles', { profiles: add(4) })).s === 409 && (await N.state()).j.profiles.length === 1, 'max 5');
  ok((await N.post('/__api/profiles', { profiles: add(3) })).s === 200 && !(await N.state()).j.account.canAdd, 'espace plein');
  // Appareil resté ouvert avec une ancienne liste : rien n'est supprimé sans être cité
  ok((await N.post('/__api/profiles', { profiles: own })).s === 200 && (await N.state()).j.profiles.length === 4, 'ancienne liste: aucun profil perdu');
  ok((await N.post('/__api/profiles', { profiles: add(2), removed: ['n-2', 'alex'] })).s === 200 && (await N.state()).j.profiles.length === 3, 'profil cité supprimé');
  ok((await A.state()).j.profiles.length === 1, 'supprimer: jamais celui d’un autre');
  // Valeurs piégées, sauvegarde du jour, fichier abîmé
  const F = G + '/.ap-state.json',
    size = () => fs.statSync(F).size;
  for (const bad of ['1e999', '-1e999', '"x"', '[]', 'null'])
    await A.r('/__api/progress', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"profile":"alex","entries":[{"fileId":"${'c'.repeat(16)}","itemId":"movie-1","position":${bad},"duration":${bad},"updatedAt":${bad}}]}`
    });
  ok(size() > 500 && (await A.state()).j.data.alex.progress['c'.repeat(16)].position === 0, 'valeur piégée neutralisée');
  const daily = () => fs.readdirSync(G).filter((n) => /^\.ap-sauve-\d{4}-\d\d-\d\d\.json$/.test(n));
  ok(daily().length === 1 && JSON.parse(fs.readFileSync(G + '/' + daily()[0], 'utf8')).profiles.length === 3, 'sauvegarde du jour');
  const good = fs.readFileSync(F, 'utf8');
  for (const broken of ['', '{"profiles":']) {
    fs.writeFileSync(F, broken);
    await A.post('/__api/favorites', { profile: 'alex', favorites: [] });
    await new U('4.4.4.9').google('intrus');
    ok(fs.readFileSync(F, 'utf8') === broken, 'fichier abîmé jamais remplacé');
  }
  fs.writeFileSync(F, good);
  ok((await A.state()).s === 200, 'restauration');
  fs.unlinkSync(G + '/' + daily()[0]);
  for (let i = 10; i < 28; i++) fs.writeFileSync(G + `/.ap-sauve-2020-01-${i}.json`, '{}');
  await A.post('/__api/favorites', { profile: 'alex', favorites: ['movie-1'] });
  ok(daily().length === 14, '14 jours gardés');
  // Se déconnecter ne ferme que l'appareil utilisé
  const A2 = new U('5.5.5.9');
  await A2.google('alex');
  ok((await A2.state()).s === 200, 'second appareil');
  await A2.r('/__logout');
  ok((await A2.state()).s === 401 && (await A.state()).s === 200, 'les autres appareils restent connectés');
  // En-têtes
  const csp = async (u, p) =>
    (await fetch('http://127.0.0.1:8091' + p, { headers: { 'x-test-ip': u.ip, cookie: 'ap_compte=' + (u.c.ap_compte ?? '') } })).headers.get(
      'content-security-policy'
    ) ?? '';
  ok(/default-src 'none'/.test(await csp(new U('1.1.1.1'), '/')) && /youtube-nocookie/.test(await csp(A, '/')), 'CSP');
  // Cookie falsifié, IPv6, déconnexion
  const f = new U('1.2.3.4');
  f.c.ap_compte = N.c.ap_compte.slice(0, -1) + (N.c.ap_compte.endsWith('0') ? '1' : '0');
  ok((await f.state()).s === 401, 'cookie falsifié');
  N.ip = '2a01:1:2:3::5';
  await N.act({ action: 'network' });
  const K = new U('2a01:1:2:3:9::7');
  await K.google('kim');
  ok(/Rejoindre/.test((await K.r('/')).t), 'IPv6 même foyer');
  const K2 = new U('2a01:1:2:4::7');
  await K2.google('kim2');
  ok(/Invitation/.test((await K2.r('/')).t), 'IPv6 autre foyer');
  await L.r('/__logout');
  ok((await L.state()).s === 401, 'déconnexion');
  ok((await L.google('lea')).l === '/' && (await L.state()).j.data['lea-1'].favorites[0] === 'movie-2', 'léa revient sans lien');
  const d = JSON.parse(fs.readFileSync(G + '/.ap-state.json'));
  ok(d.data.alex.favorites[0] === 'movie-1' && !JSON.stringify(d).includes(nt), 'état final sain');
} catch (err) {
  bad++;
  console.log('EXCEPTION', err);
} finally {
  servers.forEach((p) => p.kill());
  google.close();
  google.closeAllConnections();
  await new Promise((r) => setTimeout(r, 400));
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(`${n - bad}/${n} vérifications réussies`);
process.exit(bad ? 1 : 0);
