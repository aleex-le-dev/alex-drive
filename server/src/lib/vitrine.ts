import crypto from 'node:crypto';
import { config } from '../config.js';

export interface VitrineSecrets {
  hash: string;
  salt: string;
  iterations: number;
  secret: string;
  access: string;
  days: number;
  pinLength: number;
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

/** Règles IP « maison » (accès sans code) : HOME_IPS=auto détecte l'IPv4 publique et le préfixe IPv6 /60 de la Freebox. */
export async function resolveHomeIps(): Promise<string[]> {
  const rules = new Set<string>();
  for (const entry of config.homeIps) {
    if (entry.toLowerCase() === 'aucune') continue;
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
  const iterations = 150000;
  const salt = crypto.createHmac('sha256', config.jwtSecret).update('alexflix-vitrine-salt').digest('hex').slice(0, 32);
  const hash = crypto.pbkdf2Sync(config.vitrinePin, salt, iterations, 32, 'sha256').toString('hex');
  const secret = crypto.createHmac('sha256', config.jwtSecret).update(`alexflix-vitrine-cookie|${hash}`).digest('hex');
  const access = crypto.createHmac('sha256', secret).update('alexflix-access-link').digest('hex').slice(0, 40);
  return { hash, salt, iterations, secret, access, days: config.vitrineSessionDays, pinLength: config.vitrinePin.length };
}

export function configPhp(secrets: VitrineSecrets, homeIps: string[]): string {
  const home = homeIps.map((rule) => `'${rule.replace(/[^0-9a-fA-F:./]/g, '')}'`).join(', ');
  return `<?php
// AlexFlix — configuration de la vitrine (générée par npm run deploy, ne pas publier ailleurs)
return [
  'hash' => '${secrets.hash}',
  'salt' => '${secrets.salt}',
  'iterations' => ${secrets.iterations},
  'secret' => '${secrets.secret}',
  'access' => '${secrets.access}',
  'days' => ${secrets.days},
  'pin_length' => ${secrets.pinLength},
  'home' => [${home}],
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
<FilesMatch "^(ap-config\.php|ap-cloud\.php|ap-cloud-lib\.php|ap-son\.php|\.ap-.*)$">
  Require all denied
</FilesMatch>
`;

export const gatePhp = String.raw`<?php
/* AlexFlix — passerelle privée de la vitrine (générée par npm run deploy). */
declare(strict_types=1);

$cfg = require __DIR__ . '/ap-config.php';
$root = realpath(__DIR__);
$cookie = 'ap_vitrine';
const AP_MEMBER_COOKIE = 'ap_membre';
const AP_MAX_MEMBERS = 100;
$https = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off')
  || (($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https')
  || ((string)($_SERVER['SERVER_PORT'] ?? '') === '443');

header('X-Content-Type-Options: nosniff');
header('X-Frame-Options: SAMEORIGIN');
header('Referrer-Policy: strict-origin-when-cross-origin');
if ($https) header('Strict-Transport-Security: max-age=31536000; includeSubDomains');
header('Permissions-Policy: camera=(), microphone=(), geolocation=()');
header('X-Robots-Tag: noindex, nofollow');

function ap_sign(int $exp, string $secret): string
{
  return hash_hmac('sha256', 'alexflix|' . $exp, $secret);
}

function ap_is_authed(array $cfg, string $cookie): bool
{
  $value = $_COOKIE[$cookie] ?? '';
  if (!is_string($value) || strpos($value, '.') === false) return false;
  [$exp, $sig] = explode('.', $value, 2);
  if (!preg_match('/^\d+$/', $exp) || (int)$exp < time()) return false;
  return hash_equals(ap_sign((int)$exp, $cfg['secret']), $sig);
}

/* Espaces créés depuis l'extérieur : comptes séparés des profils de la maison, dans leur propre fichier. */
function ap_members_file(): string
{
  return __DIR__ . '/.ap-membres.json';
}

function ap_members_read(): array
{
  $raw = is_file(ap_members_file()) ? @file_get_contents(ap_members_file()) : false;
  $members = $raw ? json_decode((string)$raw, true) : null;
  return is_array($members) ? $members : [];
}

/** Lecture + écriture sous verrou ; $mutate renvoie null pour ne rien changer. */
function ap_json_update(string $file, callable $mutate): void
{
  $handle = fopen($file, 'c+');
  if ($handle === false) {
    http_response_code(500);
    echo '{"error":"Stockage indisponible"}';
    exit;
  }
  flock($handle, LOCK_EX);
  $raw = stream_get_contents($handle);
  $data = $raw ? json_decode((string)$raw, true) : null;
  $next = $mutate(is_array($data) ? $data : []);
  $json = $next === null ? false : json_encode($next, JSON_UNESCAPED_UNICODE);
  if ($json !== false) {
    ftruncate($handle, 0);
    rewind($handle);
    fwrite($handle, $json);
    fflush($handle);
  }
  flock($handle, LOCK_UN);
  fclose($handle);
}

function ap_member_sign(string $id, int $exp, array $member, string $secret): string
{
  return hash_hmac('sha256', 'membre|' . $id . '|' . $exp . '|' . $member['hash'], $secret);
}

function ap_member_grant(array $cfg, string $id, array $member, bool $https): void
{
  $exp = time() + (int)$cfg['days'] * 86400;
  ap_set_cookie(AP_MEMBER_COOKIE, $id . '.' . $exp . '.' . ap_member_sign($id, $exp, $member, $cfg['secret']), $exp, $https);
}

/** Identifiant de l'espace extérieur connecté sur cet appareil, ou null. */
function ap_member_id(array $cfg): ?string
{
  $value = $_COOKIE[AP_MEMBER_COOKIE] ?? '';
  if (!is_string($value) || preg_match('/^(m-[a-f0-9]{16})\.(\d{1,12})\.([a-f0-9]{64})$/', $value, $match) !== 1) return null;
  if ((int)$match[2] < time()) return null;
  $member = ap_members_read()[$match[1]] ?? null;
  if (!is_array($member)) return null;
  return hash_equals(ap_member_sign($match[1], (int)$match[2], $member, $cfg['secret']), $match[3]) ? $match[1] : null;
}

function ap_clean_name($input): string
{
  return trim((string)preg_replace('/\s+/u', ' ', is_string($input) ? $input : ''));
}

function ap_name_key(string $name): string
{
  return mb_strtolower($name, 'UTF-8');
}

/**
 * Compte un essai sous verrou et dit s'il est permis. Compté avant la vérification du code :
 * des essais envoyés en même temps ne contournent pas la limite.
 */
function ap_attempt(string $key, int $max, int $window): bool
{
  $allowed = false;
  ap_json_update(__DIR__ . '/.ap-attempts.json', function (array $attempts) use ($key, $max, $window, &$allowed): array {
    $now = time();
    foreach ($attempts as $name => $entry) {
      if (!is_array($entry) || ($entry['reset'] ?? 0) < $now) unset($attempts[$name]);
    }
    $entry = $attempts[$key] ?? ['count' => 0, 'reset' => $now + $window];
    $allowed = $entry['count'] < $max;
    if ($allowed) $entry['count']++;
    $attempts[$key] = $entry;
    return $attempts;
  });
  return $allowed;
}

/** Code juste : les essais comptés ne pénalisent pas la suite. */
function ap_attempt_clear(array $keys): void
{
  ap_json_update(__DIR__ . '/.ap-attempts.json', function (array $attempts) use ($keys): array {
    foreach ($keys as $key) unset($attempts[$key]);
    return $attempts;
  });
}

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
  $raw = is_file(ap_state_file()) ? @file_get_contents(ap_state_file()) : false;
  $state = $raw ? json_decode((string)$raw, true) : null;
  if (!is_array($state) || empty($state['profiles']) || !is_array($state['profiles'])) $state = ap_default_state();
  if (!isset($state['data']) || !is_array($state['data'])) $state['data'] = [];
  return $state;
}

function ap_state_update(callable $mutate): array
{
  $handle = fopen(ap_state_file(), 'c+');
  if ($handle === false) {
    http_response_code(500);
    echo '{"error":"Stockage indisponible"}';
    exit;
  }
  flock($handle, LOCK_EX);
  $raw = stream_get_contents($handle);
  $state = $raw ? json_decode((string)$raw, true) : null;
  if (!is_array($state) || empty($state['profiles'])) $state = ap_default_state();
  if (!isset($state['data']) || !is_array($state['data'])) $state['data'] = [];
  $state = $mutate($state);
  ftruncate($handle, 0);
  rewind($handle);
  fwrite($handle, (string)json_encode($state, JSON_UNESCAPED_UNICODE));
  fflush($handle);
  flock($handle, LOCK_UN);
  fclose($handle);
  return $state;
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

function ap_grant(array $cfg, string $cookie, bool $https): void
{
  $exp = time() + (int)$cfg['days'] * 86400;
  ap_set_cookie($cookie, $exp . '.' . ap_sign($exp, $cfg['secret']), $exp, $https);
  ap_set_cookie(AP_MEMBER_COOKIE, '', time() - 3600, $https);
  header('Location: /', true, 302);
  exit;
}

/** Page d'entrée. $view : connexion, creation (espaces extérieurs) ou maison (code PIN). Ne montre aucun profil. */
function ap_login_page(array $cfg, ?string $error, int $status, string $view = 'connexion'): void
{
  http_response_code($status);
  header('Content-Type: text/html; charset=utf-8');
  header('Cache-Control: no-store');
  $message = $error !== null ? htmlspecialchars($error, ENT_QUOTES, 'UTF-8') : '';
  $home = $view === 'maison';
  $open = $home ? ' open' : '';
  $shake = $home && $error !== null ? ' shake' : '';
  $pinError = $home ? $message : '';
  $formError = $home ? '' : $message;
  $creating = $view === 'creation';
  $loginHidden = $creating ? ' hidden' : '';
  $createHidden = $creating ? '' : ' hidden';
  $name = htmlspecialchars(mb_substr(ap_clean_name($_POST['nom'] ?? ''), 0, 20), ENT_QUOTES, 'UTF-8');
  $length = max(4, min(6, (int)($cfg['pin_length'] ?? 4)));
  $boxes = '';
  for ($i = 1; $i <= $length; $i++) {
    $boxes .= '<input class="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="1" autocomplete="off" aria-label="Chiffre ' . $i . '">';
  }
  $host = htmlspecialchars((string)($_SERVER['HTTP_HOST'] ?? ''), ENT_QUOTES, 'UTF-8');
  echo <<<HTML
<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#141414">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Alex Drive">
<meta property="og:title" content="Alex Drive">
<meta property="og:description" content="Films et séries de la maison — vidéothèque privée">
<meta property="og:image" content="https://{$host}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<title>Alex Drive</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='12' fill='%23141414'/%3E%3Cpath d='M18 54 L29 10 H35 L46 54 H38.5 L36.3 44 H27.7 L25.5 54 Z M29.2 37 H34.8 L32 23.5 Z' fill='%23e50914'/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:#141414;color:#e5e5e5;font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
header{padding:24px 48px}
.logo{font-family:'Bebas Neue',Impact,sans-serif;font-size:36px;letter-spacing:.06em;line-height:1}
.logo .a{background:linear-gradient(#ff3b47,#e50914,#9d0610);-webkit-background-clip:text;background-clip:text;color:transparent}
.logo .p{margin-left:.16em;background:linear-gradient(#fff,#9a9a9a);-webkit-background-clip:text;background-clip:text;color:transparent}
section{width:100%;max-width:360px}
section h1{font-size:36px}
main{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:calc(100vh - 160px);padding:0 24px 64px;animation:fade .5s ease}
h1{margin:0;font-size:clamp(34px,5vw,58px);font-weight:500;color:#fff}
form.account{display:flex;flex-direction:column;gap:14px;width:100%;max-width:360px;margin-top:32px}
[hidden]{display:none!important}
label{display:flex;flex-direction:column;gap:6px;color:#b3b3b3;font-size:15px}
.account input{padding:13px 14px;border:1px solid #6b6b6b;border-radius:4px;background:#2a2a2a;color:#fff;font:inherit;font-size:17px}
.account input:focus-visible,button:focus-visible{outline:2px solid #fff;outline-offset:2px}
.submit{margin-top:6px;padding:14px;border:0;border-radius:4px;background:#e50914;color:#fff;font:inherit;font-size:17px;font-weight:600;cursor:pointer}
.submit:hover{background:#f6121d}
.link{padding:8px;border:0;background:none;color:#e5e5e5;font:inherit;font-size:15px;text-decoration:underline;text-underline-offset:3px;cursor:pointer}
.note{margin:0;color:#b3b3b3;font-size:14px;line-height:1.45}
.home{margin-top:36px;color:#b3b3b3}
.lock{position:fixed;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;padding:24px;background:#141414;animation:fade .25s ease}
.lock.open{display:flex}
.close{position:absolute;top:24px;right:32px;background:none;border:0;color:#fff;font-size:44px;line-height:1;cursor:pointer}
h2{margin:0 0 34px;max-width:640px;text-align:center;font-size:clamp(22px,3vw,36px);font-weight:500;color:#fff}
.pins{display:flex;gap:14px}
.pin{width:clamp(56px,7vw,86px);height:clamp(56px,7vw,86px);border:2px solid #fff;border-radius:6px;background:transparent;color:#fff;font-size:clamp(28px,3.5vw,44px);text-align:center;outline:none;caret-color:transparent;transition:transform .15s,border-color .15s}
.pin:focus{transform:scale(1.08);border-color:#fff;box-shadow:0 0 0 2px rgba(255,255,255,.25)}
.err{min-height:24px;margin:22px 0 0;color:#e87c03;font-size:16px}
.shake .pins{animation:shake .45s}
@keyframes shake{20%,60%{transform:translateX(-10px)}40%,80%{transform:translateX(10px)}}
@keyframes fade{from{opacity:0}to{opacity:1}}
@media(max-width:520px){header{padding:20px}.pins{gap:10px}}
</style>
</head>
<body>
<header><span class="logo"><span class="a">ALEX DRIVE</span></span></header>
<main>
<section id="connexion"{$loginHidden}>
<h1>Se connecter</h1>
<form class="account" method="post" action="/__membre">
<label>Nom de ton espace<input name="nom" maxlength="20" autocomplete="username" required value="{$name}"></label>
<label>Mot de passe<input name="code" type="password" maxlength="64" autocomplete="current-password" required></label>
<button class="submit" type="submit">Entrer</button>
<button class="link" type="button" data-show="creation">Créer mon espace</button>
</form>
</section>
<section id="creation"{$createHidden}>
<h1>Créer mon espace</h1>
<form class="account" method="post" action="/__creer">
<label>Nom de ton espace<input name="nom" maxlength="20" autocomplete="username" required value="{$name}"></label>
<label>Mot de passe<input name="code" type="password" minlength="8" maxlength="64" autocomplete="new-password" required></label>
<p class="note">8 caractères minimum. Note-le bien : il ne peut pas être retrouvé.</p>
<button class="submit" type="submit">Créer</button>
<button class="link" type="button" data-show="connexion">J’ai déjà un espace</button>
</form>
</section>
<p class="err" role="alert">{$formError}</p>
<button class="link home" id="home" type="button">J’ai le code de la maison</button>
</main>
<div class="lock{$open}{$shake}" id="lock" role="dialog" aria-modal="true" aria-label="Code PIN">
<button class="close" id="close" type="button" aria-label="Fermer">&times;</button>
<h2>Entrez le code PIN de la maison.</h2>
<form method="post" action="/__login" id="form" autocomplete="off">
<div class="pins">{$boxes}</div>
<input type="hidden" name="pin" id="code">
</form>
<p class="err" id="err" role="alert">{$pinError}</p>
</div>
<script>
(function () {
  var lock = document.getElementById('lock');
  var form = document.getElementById('form');
  var code = document.getElementById('code');
  var boxes = Array.prototype.slice.call(document.querySelectorAll('.pin'));
  var sent = false;
  function reset() { boxes.forEach(function (b) { b.value = ''; }); sent = false; boxes[0].focus(); }
  function submitIfComplete() {
    var value = boxes.map(function (b) { return b.value; }).join('');
    if (value.length === boxes.length && !sent) { sent = true; code.value = value; form.submit(); }
  }
  var home = document.getElementById('home');
  home.addEventListener('click', function () {
    lock.classList.remove('shake');
    document.getElementById('err').textContent = '';
    lock.classList.add('open');
    reset();
  });
  Array.prototype.slice.call(document.querySelectorAll('[data-show]')).forEach(function (button) {
    button.addEventListener('click', function () {
      var target = button.getAttribute('data-show');
      ['connexion', 'creation'].forEach(function (id) { document.getElementById(id).hidden = id !== target; });
      document.querySelector('main > .err').textContent = '';
      document.querySelector('#' + target + ' input').focus();
    });
  });
  document.getElementById('close').addEventListener('click', function () { lock.classList.remove('open'); home.focus(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && lock.classList.contains('open')) lock.classList.remove('open'); });
  boxes.forEach(function (box, i) {
    box.addEventListener('input', function () {
      box.value = box.value.replace(/\D/g, '').slice(-1);
      if (box.value && i < boxes.length - 1) boxes[i + 1].focus();
      submitIfComplete();
    });
    box.addEventListener('keydown', function (e) {
      if (e.key === 'Backspace' && !box.value && i > 0) { e.preventDefault(); boxes[i - 1].value = ''; boxes[i - 1].focus(); }
    });
    box.addEventListener('paste', function (e) {
      var text = ((e.clipboardData || window.clipboardData).getData('text') || '').replace(/\D/g, '');
      if (!text) return;
      e.preventDefault();
      boxes.forEach(function (b, j) { b.value = text.charAt(j) || ''; });
      submitIfComplete();
    });
  });
  if (lock.classList.contains('open')) reset();
})();
</script>
</body>
</html>
HTML;
  exit;
}

$path = rawurldecode((string)(parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?? '/'));

if ($path === '/__logout') {
  ap_set_cookie($cookie, '', time() - 3600, $https);
  ap_set_cookie(AP_MEMBER_COOKIE, '', time() - 3600, $https);
  header('Location: /', true, 302);
  exit;
}

// Code demandé même à la maison : gérer les profils.
if ($path === '/__code') ap_login_page($cfg, null, 200, 'maison');

if (strpos($path, '/__acces/') === 0) {
  $token = substr($path, strlen('/__acces/'));
  if (isset($cfg['access']) && hash_equals((string)$cfg['access'], $token)) ap_grant($cfg, $cookie, $https);
  usleep(500000);
  ap_login_page($cfg, 'Lien d’accès invalide.', 403);
}

if ($path === '/__login') {
  if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') {
    header('Location: /', true, 302);
    exit;
  }
  $ip = 'ip:' . (string)($_SERVER['REMOTE_ADDR'] ?? 'inconnu');
  if (!ap_attempt($ip, 5, 900)) ap_login_page($cfg, 'Trop d’essais. Réessayez dans 15 minutes.', 429, 'maison');
  if (!ap_attempt('global', 40, 3600)) ap_login_page($cfg, 'Accès temporairement verrouillé. Réessayez dans 1 heure.', 429, 'maison');

  $pin = preg_replace('/\D/', '', is_string($_POST['pin'] ?? null) ? $_POST['pin'] : '');
  $hash = hash_pbkdf2('sha256', (string)$pin, $cfg['salt'], (int)$cfg['iterations'], 64);
  if ($pin !== '' && hash_equals($cfg['hash'], $hash)) {
    ap_attempt_clear([$ip]);
    ap_grant($cfg, $cookie, $https);
  }
  usleep(400000);
  ap_login_page($cfg, 'Code PIN incorrect. Veuillez réessayer.', 401, 'maison');
}

if ($path === '/__membre' || $path === '/__creer') {
  if (($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') {
    header('Location: /', true, 302);
    exit;
  }
  $creating = $path === '/__creer';
  $view = $creating ? 'creation' : 'connexion';
  $ip = (string)($_SERVER['REMOTE_ADDR'] ?? 'inconnu');
  $name = ap_clean_name($_POST['nom'] ?? '');
  $code = is_string($_POST['code'] ?? null) ? $_POST['code'] : '';
  if ($name === '' || mb_strlen($name) > 20) ap_login_page($cfg, 'Indiquez un nom de 1 à 20 caractères.', 400, $view);
  if (strlen($code) > 256) ap_login_page($cfg, 'Mot de passe trop long.', 400, $view);

  if ($creating) {
    if (mb_strlen($code) < 8) ap_login_page($cfg, 'Le mot de passe doit contenir au moins 8 caractères.', 400, $view);
    if (!ap_attempt('creation:' . $ip, 10, 3600) || !ap_attempt('creations', 30, 3600)) {
      ap_login_page($cfg, 'Trop de créations pour le moment. Réessayez dans 1 heure.', 429, $view);
    }
    $id = 'm-' . bin2hex(random_bytes(8));
    $salt = bin2hex(random_bytes(16));
    $member = ['name' => $name, 'avatar' => 'blue', 'kids' => false, 'salt' => $salt, 'created' => time(),
      'hash' => hash_pbkdf2('sha256', $code, $salt, (int)$cfg['iterations'], 64), 'iterations' => (int)$cfg['iterations'], 'data' => []];
    $refused = null;
    ap_json_update(ap_members_file(), function (array $members) use ($id, $member, &$refused): ?array {
      if (count($members) >= AP_MAX_MEMBERS) $refused = 'Il n’y a plus de place pour un nouvel espace.';
      foreach ($members as $other) {
        if (ap_name_key((string)$other['name']) === ap_name_key($member['name'])) $refused = 'Ce nom est déjà pris. Choisissez-en un autre.';
      }
      if ($refused !== null) return null;
      $members[$id] = $member;
      return $members;
    });
    if ($refused !== null) ap_login_page($cfg, $refused, 409, $view);
    ap_member_grant($cfg, $id, $member, $https);
    header('Location: /', true, 302);
    exit;
  }

  $ipKey = 'membre-ip:' . $ip;
  $nameKey = 'membre:' . hash('sha256', ap_name_key($name) . '|' . $ip);
  $allKey = 'membre-nom:' . hash('sha256', ap_name_key($name));
  if (!ap_attempt($nameKey, 5, 900) || !ap_attempt($ipKey, 30, 900) || !ap_attempt($allKey, 100, 3600)) {
    ap_login_page($cfg, 'Trop d’essais. Réessayez dans 15 minutes.', 429, $view);
  }
  $id = null;
  $member = ['salt' => 'inconnu', 'hash' => '', 'iterations' => (int)$cfg['iterations']];
  foreach (ap_members_read() as $key => $candidate) {
    if (ap_name_key((string)$candidate['name']) === ap_name_key($name)) {
      $id = (string)$key;
      $member = $candidate;
    }
  }
  $hash = hash_pbkdf2('sha256', $code, $member['salt'], (int)$member['iterations'], 64);
  if ($id !== null && hash_equals($member['hash'], $hash)) {
    ap_attempt_clear([$nameKey]);
    ap_member_grant($cfg, $id, $member, $https);
    header('Location: /', true, 302);
    exit;
  }
  usleep(400000);
  ap_login_page($cfg, 'Nom ou mot de passe incorrect.', 401, $view);
}

$public = ['/favicon.svg', '/robots.txt', '/og.png', '/apple-touch-icon.png', '/icon-512.png', '/manifest.webmanifest'];
// Le code de la maison d'abord, puis l'adresse de la maison (invités compris), puis l'espace extérieur de l'appareil.
$owner = ap_is_authed($cfg, $cookie);
$household = $owner || ap_is_home($cfg);
$memberId = $household ? null : ap_member_id($cfg);
if (!in_array($path, $public, true) && !$household && $memberId === null) {
  $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));
  if ($ext === '' || $ext === 'html') ap_login_page($cfg, null, 200);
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
    if ($memberId !== null) {
      $member = ap_members_read()[$memberId];
      $state = [
        'profiles' => [['id' => $memberId, 'name' => $member['name'], 'avatar' => $member['avatar'], 'kids' => !empty($member['kids'])]],
        'data' => $member['data'] ? [$memberId => $member['data']] : new stdClass(),
      ];
    } else {
      $state = ap_state_read();
    }
    // Hors de la maison, un espace créé par un visiteur télécharge mais ne lit pas.
    $state['access'] = ['member' => $memberId !== null, 'manage' => $owner || $memberId !== null, 'play' => $memberId === null];
    echo json_encode($state, JSON_UNESCAPED_UNICODE);
    exit;
  }
  if ($memberId !== null && !in_array($path, ['/__api/profiles', '/__api/favorites', '/__api/progress'], true)) {
    http_response_code(403);
    echo '{"error":"Réservé à la maison"}';
    exit;
  }
  // Les invités à la maison regardent ; modifier les profils demande le code.
  if (!$owner && $memberId === null && in_array($path, ['/__api/profiles', '/__api/avatar', '/__api/avatar-delete', '/__api/members', '/__api/member-delete'], true)) {
    http_response_code(403);
    echo '{"error":"Code de la maison demandé"}';
    exit;
  }
  if ($path === '/__api/members' && $method === 'GET') {
    $list = [];
    foreach (ap_members_read() as $id => $member) $list[] = ['id' => (string)$id, 'name' => $member['name'], 'created' => (int)$member['created']];
    echo json_encode(['members' => $list], JSON_UNESCAPED_UNICODE);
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
    $files = (array)glob(__DIR__ . '/avatars/*.jpg');
    usort($files, function ($a, $b) { return (int)@filemtime((string)$b) <=> (int)@filemtime((string)$a); });
    $avatars = [];
    foreach ($files as $file) {
      if (is_string($file) && preg_match('/^([a-f0-9]{16})\.jpg$/', basename($file), $match) === 1) $avatars[] = 'custom:' . $match[1];
    }
    echo json_encode(['avatars' => $avatars]);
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

  if ($path === '/__api/profiles') {
    $profiles = ap_clean_profiles($body['profiles'] ?? null);
    if ($profiles === null) {
      http_response_code(400);
      echo '{"error":"Profils invalides (1 à 5, nom de 1 à 20 caractères)"}';
      exit;
    }
    if ($memberId !== null) {
      if (count($profiles) !== 1 || $profiles[0]['id'] !== $memberId) {
        http_response_code(403);
        echo '{"error":"Vous ne pouvez modifier que votre espace"}';
        exit;
      }
      $taken = false;
      ap_json_update(ap_members_file(), function (array $members) use ($memberId, $profiles, &$taken): ?array {
        if (!isset($members[$memberId])) return null;
        foreach ($members as $id => $other) {
          if ((string)$id !== $memberId && ap_name_key((string)$other['name']) === ap_name_key($profiles[0]['name'])) $taken = true;
        }
        if ($taken) return null;
        foreach (['name', 'avatar', 'kids'] as $field) $members[$memberId][$field] = $profiles[0][$field];
        return $members;
      });
      if ($taken) http_response_code(409);
      echo $taken ? '{"error":"Ce nom est déjà pris"}' : '{"ok":true}';
      exit;
    }
    ap_state_update(function (array $state) use ($profiles): array {
      $state['profiles'] = $profiles;
      $ids = array_column($profiles, 'id');
      foreach (array_keys($state['data']) as $id) {
        if (!in_array($id, $ids, true)) unset($state['data'][$id]);
      }
      return $state;
    });
    echo '{"ok":true}';
    exit;
  }

  if ($path === '/__api/member-delete') {
    $id = (string)($body['id'] ?? '');
    ap_json_update(ap_members_file(), function (array $members) use ($id): array {
      unset($members[$id]);
      return $members;
    });
    echo '{"ok":true}';
    exit;
  }

  if ($path === '/__api/avatar-delete') {
    $avatar = (string)($body['avatar'] ?? '');
    if (preg_match('/^custom:([a-f0-9]{16})$/', $avatar, $match) !== 1) {
      http_response_code(400);
      echo '{"error":"Image inconnue"}';
      exit;
    }
    @unlink(__DIR__ . '/avatars/' . $match[1] . '.jpg');
    ap_state_update(function (array $state) use ($avatar): array {
      foreach ($state['profiles'] as $index => $profile) {
        if (($profile['avatar'] ?? '') === $avatar) $state['profiles'][$index]['avatar'] = 'red';
      }
      return $state;
    });
    echo '{"ok":true}';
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
    echo json_encode(['avatar' => 'custom:' . $hash]);
    exit;
  }

  $profileId = (string)($body['profile'] ?? '');
  if (!in_array($profileId, $memberId !== null ? [$memberId] : array_column(ap_state_read()['profiles'], 'id'), true)) {
    http_response_code(404);
    echo '{"error":"Profil inconnu"}';
    exit;
  }
  /** Modifie la liste et les reprises d'un profil, dans le fichier de la maison ou celui des espaces extérieurs. */
  $updateData = function (callable $mutate) use ($profileId, $memberId): void {
    if ($memberId === null) {
      ap_state_update(function (array $state) use ($profileId, $mutate): array {
        $state['data'][$profileId] = $mutate($state['data'][$profileId] ?? []);
        return $state;
      });
      return;
    }
    ap_json_update(ap_members_file(), function (array $members) use ($memberId, $mutate): ?array {
      if (!isset($members[$memberId])) return null;
      $members[$memberId]['data'] = $mutate($members[$memberId]['data'] ?? []);
      return $members;
    });
  };

  if ($path === '/__api/favorites') {
    $favorites = [];
    foreach ((array)($body['favorites'] ?? []) as $id) {
      if (is_string($id) && preg_match('/^[a-z0-9-]{1,64}$/', $id) && !in_array($id, $favorites, true)) $favorites[] = $id;
      if (count($favorites) >= 500) break;
    }
    $updateData(function (array $data) use ($favorites): array {
      return array_merge($data, ['favorites' => $favorites]);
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
        'position' => max(0, (float)($entry['position'] ?? 0)),
        'duration' => max(0, (float)($entry['duration'] ?? 0)),
        'updatedAt' => (int)($entry['updatedAt'] ?? 0),
      ];
    }
    $updateData(function (array $data) use ($entries): array {
      $progress = is_array($data['progress'] ?? null) ? $data['progress'] : [];
      foreach ($entries as $fileId => $entry) {
        if (!isset($progress[$fileId]) || (int)$progress[$fileId]['updatedAt'] <= $entry['updatedAt']) $progress[$fileId] = $entry;
      }
      uasort($progress, function ($a, $b) { return (int)$b['updatedAt'] <=> (int)$a['updatedAt']; });
      $data['progress'] = array_slice($progress, 0, 300, true);
      return $data;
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

// « Toujours connecté » : chaque visite de la page repousse l'expiration.
if ($rel === '/index.html') {
  if ($owner) {
    $exp = time() + (int)$cfg['days'] * 86400;
    ap_set_cookie($cookie, $exp . '.' . ap_sign($exp, $cfg['secret']), $exp, $https);
  } elseif ($memberId !== null) {
    ap_member_grant($cfg, $memberId, ap_members_read()[$memberId], $https);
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
