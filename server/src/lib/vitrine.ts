import crypto from 'node:crypto';
import { config } from '../config.js';

export interface VitrineSecrets {
  /** Durée d'une connexion, en jours. */
  days: number;
  /** Signe les sessions Google. */
  sessionSecret: string;
}

async function publicIp(url: string): Promise<string | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return response.ok ? (await response.text()).trim() : null;
  } catch {
    return null;
  }
}

function ipv6Prefix60(ip: string): string | null {
  const groups = ip.split(':');
  if (ip.includes('::') || groups.length !== 8) {
    const [head, tail] = ip.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    groups.splice(0, groups.length, ...left, ...Array(8 - left.length - right.length).fill('0'), ...right);
  }
  if (groups.length !== 8) return null;
  return `${groups.slice(0, 4).join(':')}::/60`;
}

/** Règles IP « maison » (réseau de l'espace principal) : HOME_IPS=auto détecte l'IPv4 publique et le préfixe IPv6 /60 de la Freebox. */
export async function resolveHomeIps(): Promise<string[]> {
  const rules = new Set<string>();
  for (const entry of config.homeIps) {
    if (entry.toLowerCase() !== 'auto') {
      rules.add(entry);
      continue;
    }
    const v4 = await publicIp('https://api.ipify.org');
    if (v4 && /^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) rules.add(v4);
    const v6 = await publicIp('https://api6.ipify.org');
    const prefix = v6 && v6.includes(':') ? ipv6Prefix60(v6) : null;
    if (prefix) rules.add(prefix);
  }
  return [...rules];
}

export function vitrineSecrets(): VitrineSecrets {
  const sessionSecret = crypto.createHmac('sha256', config.jwtSecret).update('alexflix-comptes').digest('hex');
  return { days: config.vitrineSessionDays, sessionSecret };
}

export function configPhp(secrets: VitrineSecrets, homeIps: string[]): string {
  const home = homeIps.map((rule) => `'${rule.replace(/[^0-9a-fA-F:./]/g, '')}'`).join(', ');
  return `<?php
// AlexFlix — configuration de la vitrine (générée par npm run deploy, ne pas publier ailleurs)
return [
  'days' => ${secrets.days},
  'home' => [${home}],
  'session_secret' => '${secrets.sessionSecret}',
  'google_id' => ${phpString(config.googleClientId)},
  'google_secret' => ${phpString(config.googleClientSecret)},
  'google_token_url' => 'https://oauth2.googleapis.com/token',
  'admin_email' => ${phpString(config.adminEmail)},
  'site' => ${phpString(config.siteUrl.replace(/\/+$/, ''))},
];
`;
}

const phpString = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Réglages de la synchro directe (SYNC_HEBERGEUR=true) : contient le jeton Freebox et la clé TMDB, jamais servi par le site. */
export function cloudPhp(origin: string, appToken: string): string {
  const list = (values: string[]): string => `[${values.map(phpString).join(', ')}]`;
  return `<?php
// AlexFlix — synchro directe (générée par npm run deploy, contient des secrets : ne pas publier ailleurs)
return [
  'origin' => ${phpString(origin)},
  'app_id' => ${phpString(config.freeboxAppId)},
  'app_token' => ${phpString(appToken)},
  'media_root' => ${phpString(config.freeboxMediaRoot)},
  'movies_dir' => ${phpString(config.moviesDir)},
  'series_dir' => ${phpString(config.seriesDir)},
  'extensions' => ${list(config.videoExtensions)},
  'exclude' => ${list(config.scanExclude)},
  'link_days' => ${config.freeboxLinkDays},
  'tmdb_key' => ${phpString(config.tmdbApiKey)},
  'tmdb_language' => ${phpString(config.tmdbLanguage)},
  'tmdb_api' => 'https://api.themoviedb.org/3',
  'tmdb_images' => 'https://image.tmdb.org/t/p',
];
`;
}

export const htaccess = String.raw`# AlexFlix — vitrine privée (générée par npm run deploy)
Options -Indexes
DirectoryIndex gate.php
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /
  RewriteCond %{HTTPS} off
  RewriteCond %{HTTP:X-Forwarded-Proto} !https
  RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [L,R=301]
  RewriteRule ^gate\.php$ - [L]
  RewriteRule ^ gate.php [L,QSA]
</IfModule>
<FilesMatch "^(ap-config\.php|ap-cloud\.php|ap-cloud-lib\.php|ap-son\.php|ap-acces\.php|\.ap-.*)$">
  Require all denied
</FilesMatch>
`;

export const gatePhp = String.raw`<?php
/* AlexFlix — passerelle privée de la vitrine (générée par npm run deploy). */
declare(strict_types=1);

$cfg = require __DIR__ . '/ap-config.php';
$root = realpath(__DIR__);
$https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
  || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https')
  || ((string)($_SERVER['SERVER_PORT'] ?? '') === '443');

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: SAMEORIGIN');
header('Referrer-Policy: strict-origin-when-cross-origin');
if ($https) header('Strict-Transport-Security: max-age=31536000; includeSubDomains');
header('Permissions-Policy: camera=(), microphone=(), geolocation=()');
header('X-Robots-Tag: noindex, nofollow');

function ap_ip_match(string $ip, string $rule): bool
{
  $parts = explode('/', $rule, 2);
  $net = @inet_pton($parts[0]);
  $addr = @inet_pton($ip);
  if ($net === false || $addr === false || strlen($net) !== strlen($addr)) return false;
  $bits = isset($parts[1]) ? (int)$parts[1] : strlen($net) * 8;
  $bytes = intdiv($bits, 8);
  if (substr($net, 0, $bytes) !== substr($addr, 0, $bytes)) return false;
  $rest = $bits % 8;
  if ($rest === 0) return true;
  $mask = (0xFF << (8 - $rest)) & 0xFF;
  return (ord($net[$bytes]) & $mask) === (ord($addr[$bytes]) & $mask);
}

function ap_is_home(array $cfg): bool
{
  $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
  if (stripos($ip, '::ffff:') === 0 && strpos($ip, '.') !== false) $ip = substr($ip, 7);
  foreach (($cfg['home'] ?? []) as $rule) {
    if (ap_ip_match($ip, (string)$rule)) return true;
  }
  return false;
}

function ap_set_cookie(string $name, string $value, int $expires, bool $https): void
{
  setcookie($name, $value, ['expires' => $expires, 'path' => '/', 'secure' => $https, 'httponly' => true, 'samesite' => 'Lax']);
}

const AP_AVATARS = ['bounty', 'red', 'blue', 'yellow', 'green', 'purple', 'pink'];

function ap_default_state(): array
{
  return ['profiles' => [['id' => 'alex', 'name' => 'Alex', 'avatar' => 'bounty']], 'data' => new stdClass()];
}

function ap_state_file(): string
{
  return __DIR__ . '/.ap-state.json';
}

function ap_state_read(): array
{
  // Le fichier est remplacé d'un bloc (rename) : une lecture ne tombe jamais au milieu d'une écriture.
  $raw = is_file(ap_state_file()) ? @file_get_contents(ap_state_file()) : false;
  $state = $raw ? json_decode((string)$raw, true) : null;
  if (!is_array($state) || empty($state['profiles']) || !is_array($state['profiles'])) $state = ap_default_state();
  if (!isset($state['data']) || !is_array($state['data'])) $state['data'] = [];
  return $state;
}

function ap_state_fail(string $message): void
{
  http_response_code(500);
  exit(json_encode(['error' => $message], JSON_UNESCAPED_UNICODE));
}

/** Copie de la veille, une par jour, 14 jours : .ap-sauve-AAAA-MM-JJ.json (à remettre en .ap-state.json en cas de souci). */
function ap_state_backup(string $raw): void
{
  $file = __DIR__ . '/.ap-sauve-' . date('Y-m-d') . '.json';
  if (is_file($file) || @file_put_contents($file . '.tmp', $raw) !== strlen($raw)) return;
  @rename($file . '.tmp', $file);
  $all = (array)glob(__DIR__ . '/.ap-sauve-*.json');
  sort($all);
  foreach (array_slice($all, 0, -14) as $old) @unlink((string)$old);
}

function ap_state_update(callable $mutate): array
{
  $lock = fopen(__DIR__ . '/.ap-state.lock', 'c');
  if ($lock === false || !flock($lock, LOCK_EX)) ap_state_fail('Stockage indisponible');
  $raw = is_file(ap_state_file()) ? file_get_contents(ap_state_file()) : null;
  $state = $raw === null ? ap_default_state() : json_decode((string)$raw, true);
  // Fichier vide ou abîmé : ne surtout pas repartir d'un état neuf, qui effacerait tout le monde.
  if (!is_array($state) || empty($state['profiles'])) ap_state_fail('Profils illisibles');
  if (!isset($state['data']) || !is_array($state['data'])) $state['data'] = [];
  $state = $mutate($state);
  $json = json_encode($state, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
  if ($json === false) ap_state_fail('Données invalides, rien n’a été modifié');
  if ($raw !== null) ap_state_backup($raw);
  $next = ap_state_file() . '.tmp';
  if (@file_put_contents($next, $json) !== strlen($json) || !@rename($next, ap_state_file())) ap_state_fail('Enregistrement impossible, rien n’a été modifié');
  flock($lock, LOCK_UN);
  fclose($lock);
  return $state;
}

/** Nombre fini entre 0 et $max ; tout le reste vaut 0. */
function ap_number($value, float $max): float
{
  return is_numeric($value) && is_finite((float)$value) ? min($max, max(0.0, (float)$value)) : 0.0;
}

function ap_clean_profiles($input): ?array
{
  if (!is_array($input) || count($input) < 1 || count($input) > 5) return null;
  $out = [];
  $ids = [];
  foreach ($input as $profile) {
    if (!is_array($profile)) return null;
    $id = (string)($profile['id'] ?? '');
    $name = trim(preg_replace('/\s+/u', ' ', (string)($profile['name'] ?? '')));
    $avatar = (string)($profile['avatar'] ?? 'red');
    if (!preg_match('/^[a-z0-9-]{1,32}$/', $id) || isset($ids[$id])) return null;
    if ($name === '' || mb_strlen($name) > 20) return null;
    $custom = preg_match('/^custom:([a-f0-9]{16})$/', $avatar, $match) === 1 && is_file(__DIR__ . '/avatars/' . $match[1] . '.jpg');
    $film = preg_match('/^film:([a-z0-9-]+\.jpg)$/', $avatar, $match) === 1 && is_file(__DIR__ . '/images/' . $match[1]);
    if (!$custom && !$film && !in_array($avatar, AP_AVATARS, true)) $avatar = 'red';
    $ids[$id] = true;
    $out[] = ['id' => $id, 'name' => $name, 'avatar' => $avatar, 'kids' => !empty($profile['kids'])];
  }
  return $out;
}

$path = rawurldecode((string)(parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?? '/'));

// Comptes Google (server/src/php/acces.php) : seule entrée. Réglages incomplets = site fermé, jamais ouvert.
if (empty($cfg['google_id']) || empty($cfg['google_secret']) || empty($cfg['session_secret']) || empty($cfg['admin_email'])) {
  http_response_code(503);
  header('Content-Type: text/plain; charset=utf-8');
  header('Cache-Control: no-store');
  exit('Site fermé : connexion Google non configurée.');
}
require __DIR__ . '/ap-acces.php';
ax_public_routes($cfg, $path, $https);

if ($path === '/__logout') {
  ap_set_cookie(AX_COOKIE, '', time() - 3600, $https);
  ap_set_cookie(AX_WAIT, '', time() - 3600, $https);
  header('Location: /', true, 302);
  exit;
}

$public = ['/avatar.jpg', '/favicon.svg', '/robots.txt', '/og.png', '/apple-touch-icon.png', '/icon-512.png', '/manifest.webmanifest'];
$isPublic = in_array($path, $public, true);
$me = $isPublic ? null : ax_context($cfg, ax_state());
if (!$isPublic && $me === null) {
  $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));
  if (strpos($path, '/__api/') !== 0 && ($ext === '' || $ext === 'html')) {
    $who = ax_open($cfg, 'attente', $_COOKIE[AX_WAIT] ?? null);
    if ($who !== null) ax_waiting_page($cfg, ax_state(), $who, $https);
    ax_login_page($cfg);
  }
  http_response_code(401);
  header('Content-Type: application/json; charset=utf-8');
  header('Cache-Control: no-store');
  echo '{"error":"Session expirée ou absente."}';
  exit;
}

if (strpos($path, '/__api/') === 0) {
  header('Content-Type: application/json; charset=utf-8');
  header('Cache-Control: no-store');
  $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
  if ($path === '/__api/state' && $method === 'GET') {
    echo json_encode(ax_public_state($cfg, ap_state_read(), $me), JSON_UNESCAPED_UNICODE);
    exit;
  }
  if ($path === '/__api/access' && $method === 'GET') {
    echo json_encode(ax_overview($cfg, ap_state_read(), $me), JSON_UNESCAPED_UNICODE);
    exit;
  }
  // Synchro et sons citent les titres de toute la bibliothèque : réservés à ceux qui la voient en entier.
  if (!$me['full'] && ($path === '/__api/cloud' || $path === '/__api/son')) {
    echo $path === '/__api/cloud' ? '{"enabled":false}' : '{"pending":0,"toStore":0,"next":null}';
    exit;
  }
  // Synchro directe par l'hébergeur, PC éteint (server/src/php/cloud.php, option SYNC_HEBERGEUR).
  if ($path === '/__api/cloud') {
    if (!is_file(__DIR__ . '/ap-cloud.php') || !is_file(__DIR__ . '/ap-cloud-lib.php')) {
      echo '{"enabled":false}';
      exit;
    }
    $action = 'status';
    if ($method === 'POST') {
      if (stripos((string)($_SERVER['CONTENT_TYPE'] ?? ''), 'application/json') !== 0) {
        http_response_code(400);
        echo '{"error":"Requête invalide"}';
        exit;
      }
      $body = json_decode((string)file_get_contents('php://input'), true);
      $action = is_array($body) ? (string)($body['action'] ?? '') : '';
    }
    require __DIR__ . '/ap-cloud-lib.php';
    try {
      echo json_encode(apc_handle($action), JSON_UNESCAPED_UNICODE);
    } catch (Throwable $error) {
      http_response_code(502);
      echo json_encode(['error' => $error->getMessage()], JSON_UNESCAPED_UNICODE);
    }
    exit;
  }
  // Son des nouveaux films, converti par un navigateur ouvert sur le site (server/src/php/son.php).
  if ($path === '/__api/son') {
    if (!is_file(__DIR__ . '/ap-son.php') || !is_file(__DIR__ . '/ap-cloud-lib.php')) {
      echo '{"pending":0,"next":null}';
      exit;
    }
    require __DIR__ . '/ap-cloud-lib.php';
    require __DIR__ . '/ap-son.php';
    try {
      $result = as_handle($method, $_GET);
      // À la maison, donc en Wi-Fi : la conversion peut démarrer toute seule, même sur iPhone.
      if ($method === 'GET' && isset($result['pending'])) $result['home'] = ap_is_home($cfg);
      if ($result !== null) echo json_encode($result, JSON_UNESCAPED_UNICODE);
    } catch (Throwable $error) {
      http_response_code(502);
      echo json_encode(['error' => $error->getMessage()], JSON_UNESCAPED_UNICODE);
    }
    exit;
  }
  if ($path === '/__api/avatars' && $method === 'GET') {
    echo json_encode(['avatars' => ax_avatars(ap_state_read(), $me)]);
    exit;
  }
  if ($method !== 'POST' || stripos((string)($_SERVER['CONTENT_TYPE'] ?? ''), 'application/json') !== 0) {
    http_response_code(400);
    echo '{"error":"Requête invalide"}';
    exit;
  }
  $body = json_decode((string)file_get_contents('php://input'), true);
  if (!is_array($body)) {
    http_response_code(400);
    echo '{"error":"Corps JSON invalide"}';
    exit;
  }

  if ($path === '/__api/access') {
    echo json_encode(ax_action($cfg, $me, $body), JSON_UNESCAPED_UNICODE);
    exit;
  }

  if ($path === '/__api/profiles') {
    ax_save_profiles($me, $body['profiles'] ?? null, $body['removed'] ?? []);
    exit;
  }

  if ($path === '/__api/avatar-delete') {
    $avatar = (string)($body['avatar'] ?? '');
    if (preg_match('/^custom:([a-f0-9]{16})$/', $avatar, $match) !== 1) {
      http_response_code(400);
      echo '{"error":"Image inconnue"}';
      exit;
    }
    ax_avatar_delete($me, $avatar);
    exit;
  }

  if ($path === '/__api/avatar') {
    $data = (string)($body['image'] ?? '');
    if (!preg_match('#^data:image/jpeg;base64,([A-Za-z0-9+/=]+)$#', $data, $match) || strlen($match[1]) > 700000) {
      http_response_code(400);
      echo '{"error":"Image invalide ou trop lourde"}';
      exit;
    }
    $binary = base64_decode($match[1], true);
    $info = $binary !== false ? @getimagesizefromstring($binary) : false;
    if ($binary === false || $info === false || ($info['mime'] ?? '') !== 'image/jpeg' || $info[0] > 1024 || $info[1] > 1024) {
      http_response_code(400);
      echo '{"error":"Image JPEG invalide"}';
      exit;
    }
    if (function_exists('imagecreatefromstring') && function_exists('imagejpeg')) {
      $image = @imagecreatefromstring($binary);
      if ($image !== false) {
        ob_start();
        imagejpeg($image, null, 88);
        $binary = (string)ob_get_clean();
        imagedestroy($image);
      }
    }
    $hash = substr(hash('sha256', $binary), 0, 16);
    if (!is_dir(__DIR__ . '/avatars')) @mkdir(__DIR__ . '/avatars', 0755, true);
    if (@file_put_contents(__DIR__ . '/avatars/' . $hash . '.jpg', $binary, LOCK_EX) === false) {
      http_response_code(500);
      echo '{"error":"Enregistrement de l’image impossible"}';
      exit;
    }
    ax_avatar_added($me, 'custom:' . $hash);
    echo json_encode(['avatar' => 'custom:' . $hash]);
    exit;
  }

  $profileId = (string)($body['profile'] ?? '');
  if (!in_array($profileId, $me['profiles'], true)) {
    http_response_code(404);
    echo '{"error":"Profil inconnu"}';
    exit;
  }

  if ($path === '/__api/favorites') {
    $favorites = [];
    foreach ((array)($body['favorites'] ?? []) as $id) {
      if (is_string($id) && preg_match('/^[a-z0-9-]{1,64}$/', $id) && !in_array($id, $favorites, true)) $favorites[] = $id;
      if (count($favorites) >= 500) break;
    }
    ap_state_update(function (array $state) use ($profileId, $favorites): array {
      $state['data'][$profileId] = array_merge($state['data'][$profileId] ?? [], ['favorites' => $favorites]);
      return $state;
    });
    echo '{"ok":true}';
    exit;
  }

  if ($path === '/__api/progress') {
    $entries = [];
    foreach (array_slice((array)($body['entries'] ?? []), 0, 100) as $entry) {
      if (!is_array($entry)) continue;
      $fileId = (string)($entry['fileId'] ?? '');
      $itemId = (string)($entry['itemId'] ?? '');
      if (!preg_match('/^[a-f0-9]{16}$/', $fileId) || !preg_match('/^[a-z0-9-]{1,64}$/', $itemId)) continue;
      $entries[$fileId] = [
        'itemId' => $itemId,
        'fileId' => $fileId,
        'position' => ap_number($entry['position'] ?? 0, 1e6),
        'duration' => ap_number($entry['duration'] ?? 0, 1e6),
        'updatedAt' => (int)ap_number($entry['updatedAt'] ?? 0, (time() + 86400) * 1000.0),
      ];
    }
    ap_state_update(function (array $state) use ($profileId, $entries): array {
      $data = $state['data'][$profileId] ?? [];
      $progress = is_array($data['progress'] ?? null) ? $data['progress'] : [];
      foreach ($entries as $fileId => $entry) {
        if (!isset($progress[$fileId]) || (int)$progress[$fileId]['updatedAt'] <= $entry['updatedAt']) $progress[$fileId] = $entry;
      }
      uasort($progress, function ($a, $b) { return (int)$b['updatedAt'] <=> (int)$a['updatedAt']; });
      $data['progress'] = array_slice($progress, 0, 300, true);
      $state['data'][$profileId] = $data;
      return $state;
    });
    echo '{"ok":true}';
    exit;
  }

  http_response_code(404);
  echo '{"error":"Route inconnue"}';
  exit;
}

$rel = '/' . ltrim($path, '/');
if ($rel === '/') $rel = '/index.html';
foreach (explode('/', $rel) as $segment) {
  if ($segment !== '' && $segment[0] === '.') {
    http_response_code(404);
    exit;
  }
}
if (preg_match('/\.php$/i', $rel)) {
  http_response_code(404);
  exit;
}

if (!$isPublic && !$me['full']) {
  // Comparaison sur le vrai fichier : « /./catalog.json » ou une casse différente ne contournent pas le filtre.
  $real = strtolower(basename($rel));
  if ($real === 'catalog.json') {
    ax_catalog(ax_state(), $me);
    exit;
  }
  if (pathinfo($real, PATHINFO_EXTENSION) === 'json' || (pathinfo($real, PATHINFO_EXTENSION) === 'm4a' && !ax_sound_allowed(ax_state(), $me, basename($real, '.m4a')))) {
    http_response_code(404);
    exit;
  }
}

$target = realpath($root . $rel);
// Titre ajouté par la synchro directe : pas encore de WebP (créé par le PC), on sert le JPEG d'origine.
$fallback = false;
if ($target === false && preg_match('#^/img/([a-z0-9-]+)(?:\.sm|\.hd)?\.webp$#', $rel, $match) === 1) {
  $target = realpath($root . '/images/' . $match[1] . '.jpg');
  $fallback = $target !== false;
}
if ($target === false || strpos($target, $root . DIRECTORY_SEPARATOR) !== 0 || !is_file($target)) {
  if (pathinfo($rel, PATHINFO_EXTENSION) !== '') {
    http_response_code(404);
    header('Content-Type: text/plain; charset=utf-8');
    echo 'Introuvable';
    exit;
  }
  $target = $root . '/index.html';
}

$types = [
  'html' => 'text/html; charset=utf-8',
  'js' => 'text/javascript; charset=utf-8',
  'css' => 'text/css; charset=utf-8',
  'json' => 'application/json; charset=utf-8',
  'webmanifest' => 'application/manifest+json',
  'svg' => 'image/svg+xml',
  'jpg' => 'image/jpeg',
  'jpeg' => 'image/jpeg',
  'png' => 'image/png',
  'txt' => 'text/plain; charset=utf-8',
  'webp' => 'image/webp',
  'ico' => 'image/x-icon',
  'woff2' => 'font/woff2',
  'm4a' => 'audio/mp4',
  'wasm' => 'application/wasm',
];
$ext = strtolower(pathinfo($target, PATHINFO_EXTENSION));
header('Content-Type: ' . ($types[$ext] ?? 'application/octet-stream'));
$size = (int)filesize($target);
$start = 0;
$end = $size - 1;
// Lecture par morceaux : indispensable pour avancer dans une piste son.
if ($ext === 'm4a') {
  header('Accept-Ranges: bytes');
  if (preg_match('/^bytes=(\d*)-(\d*)$/', (string)($_SERVER['HTTP_RANGE'] ?? ''), $match) === 1 && $match[1] . $match[2] !== '') {
    $start = $match[1] === '' ? max(0, $size - (int)$match[2]) : (int)$match[1];
    if ($match[1] !== '' && $match[2] !== '') $end = min($end, (int)$match[2]);
    if ($start > $end) {
      http_response_code(416);
      header('Content-Range: bytes */' . $size);
      exit;
    }
    http_response_code(206);
    header("Content-Range: bytes $start-$end/$size");
  }
}
header('Content-Length: ' . (string)($end - $start + 1));
if ($ext === 'html') {
  // Seuls le site, les polices Google, les bandes-annonces YouTube et les vidéos en HTTPS (Freebox) sont autorisés.
  header("Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    . "font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' https: blob:; connect-src 'self' blob: data:; "
    . "frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'");
}
if ($ext === 'html' || $ext === 'webmanifest' || basename($target) === 'catalog.json') {
  header('Cache-Control: private, no-cache');
} elseif ($fallback) {
  header('Cache-Control: private, max-age=3600');
} elseif (strpos($rel, '/assets/') === 0) {
  header('Cache-Control: private, max-age=31536000, immutable');
} else {
  header('Cache-Control: private, max-age=2592000');
}
if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'HEAD') exit;
if ($ext !== 'm4a') {
  readfile($target);
  exit;
}
@set_time_limit(0);
while (ob_get_level() > 0) ob_end_clean();
$handle = fopen($target, 'rb');
fseek($handle, $start);
for ($left = $end - $start + 1; $left > 0 && !feof($handle) && !connection_aborted(); $left -= strlen($chunk)) {
  echo $chunk = (string)fread($handle, min(262144, $left));
  flush();
}
fclose($handle);
`;
