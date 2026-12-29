<?php
/**
 * AlexFlix — comptes Google, espaces par foyer et invitations (publié sous ap-acces.php par npm run deploy).
 *
 * Seule entrée du site : sans GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET et ADMIN_EMAIL, gate.php ferme le site.
 *
 * Tout est rangé dans .ap-state.json, sous « access » (profils et reprises restent au même endroit qu'avant) :
 *   adminProfile  profil d'Alex, impossible à supprimer
 *   spaces        un espace par foyer : propriétaire, réseaux confirmés, titres visibles ('all' ou liste)
 *   accounts      un compte = une identité Google, et ses profils
 *   profileSpace  profil → espace ; un profil sans compte attend d'être rattaché, il n'est jamais supprimé tout seul
 *   invites       liens à usage unique (seule leur empreinte est gardée)
 *   requests      demandes pour rejoindre un espace depuis son Wi-Fi
 */
declare(strict_types=1);

const AX_COOKIE = 'ap_compte';
const AX_FLOW = 'ap_google';
const AX_WAIT = 'ap_attente';
const AX_RETRY = 'La connexion n’est pas allée au bout. Réessayez.';
const AX_USED = 'Ce lien a déjà servi ou a expiré. Si vous l’avez déjà utilisé, connectez-vous avec le même compte Google. Sinon, demandez un nouveau lien.';
const AX_MAX_PROFILES = 5;
const AX_INVITE_TTL = 7 * 86400;
const AX_REQUEST_TTL = 7 * 86400;
const AX_RESERVE_TTL = 365 * 86400;

// ───────────── État ─────────────

/** Première ouverture avec Google : copie de sauvegarde, puis tous les profils existants entrent dans l'espace d'Alex. */
function ax_state(): array
{
  $state = ap_state_read();
  if (isset($state['access'])) return $state;
  return ap_state_update(function (array $state): array {
    if (isset($state['access'])) return $state;
    $backup = __DIR__ . '/.ap-state-avant-comptes.json';
    if (!is_file($backup) && @file_put_contents($backup, (string)json_encode($state, JSON_UNESCAPED_UNICODE)) === false) {
      http_response_code(500);
      exit('Sauvegarde des profils impossible.');
    }
    $ids = array_column($state['profiles'], 'id');
    $state['access'] = [
      'adminProfile' => in_array('alex', $ids, true) ? 'alex' : $ids[0],
      'spaces' => ['main' => ['name' => 'Alex', 'owner' => 'admin', 'nets' => [], 'catalog' => 'all', 'createdAt' => time()]],
      'accounts' => [],
      'profileSpace' => array_fill_keys($ids, 'main'),
      'invites' => [],
      'requests' => [],
      'avatars' => [],
    ];
    return $state;
  });
}

function ax_update(callable $mutate): array
{
  return ap_state_update(function (array $state) use ($mutate): array {
    $now = time();
    foreach ($state['access']['invites'] as $id => $invite) if ($invite['exp'] < $now) unset($state['access']['invites'][$id]);
    foreach ($state['access']['requests'] as $id => $request) if ($request['at'] + AX_REQUEST_TTL < $now) unset($state['access']['requests'][$id]);
    return $mutate($state);
  });
}

function ax_id(string $prefix): string
{
  return $prefix . bin2hex(random_bytes(8));
}

function ax_profile(array $state, string $id): ?array
{
  foreach ($state['profiles'] as $profile) if ($profile['id'] === $id) return $profile;
  return null;
}

function ax_space_profiles(array $state, string $space): array
{
  return array_keys(array_filter($state['access']['profileSpace'], function ($value) use ($space) { return $value === $space; }));
}

/** Profils Enfants de l'espace détenus par d'autres (ou par personne) : ouverts à tous ses membres, qui peuvent les modifier mais pas les supprimer. */
function ax_shared_kids(array $state, string $space, array $mine): array
{
  $ids = array_map('strval', array_diff(ax_space_profiles($state, $space), $mine));
  return array_values(array_filter($state['profiles'], function ($profile) use ($ids) { return !empty($profile['kids']) && in_array($profile['id'], $ids, true); }));
}

/** Reste-t-il une place ? Un lien pas encore utilisé garde la sienne : l'invité ne doit pas trouver l'espace plein. */
function ax_has_room(array $state, string $space): bool
{
  $waiting = $space !== 'main' ? 0 : count(array_filter($state['access']['invites'], function ($invite) { return $invite['kind'] === 'member' && $invite['exp'] >= time(); }));
  return count(ax_space_profiles($state, $space)) + $waiting < AX_MAX_PROFILES;
}

/** Compte qui détient un profil, ou null s'il attend d'être rattaché. */
function ax_holder(array $state, string $profile): ?string
{
  foreach ($state['access']['accounts'] as $id => $account) if (in_array($profile, $account['profiles'], true)) return (string)$id;
  return null;
}

function ax_name(string $name): string
{
  $name = trim((string)preg_replace('/[\p{C}\s]+/u', ' ', $name));
  return $name === '' ? 'Profil' : mb_substr($name, 0, 20);
}

/** Ajoute un profil neuf à l'espace ; null si l'espace est plein. */
function ax_new_profile(array &$state, string $space, string $name): ?string
{
  if (count(ax_space_profiles($state, $space)) >= AX_MAX_PROFILES) return null;
  $id = ax_id('p');
  $state['profiles'][] = ['id' => $id, 'name' => ax_name($name), 'avatar' => 'blue', 'kids' => false];
  $state['access']['profileSpace'][$id] = $space;
  return $id;
}

function ax_drop_profile(array &$state, string $id): void
{
  $state['profiles'] = array_values(array_filter($state['profiles'], function ($profile) use ($id) { return $profile['id'] !== $id; }));
  unset($state['data'][$id], $state['access']['profileSpace'][$id]);
  foreach ($state['access']['accounts'] as $key => $account) {
    $state['access']['accounts'][$key]['profiles'] = array_values(array_diff($account['profiles'], [$id]));
  }
}

// ───────────── Jetons signés et session ─────────────

function ax_b64(string $value): string
{
  return rtrim(strtr(base64_encode($value), '+/', '-_'), '=');
}

function ax_unb64(string $value): string
{
  return (string)base64_decode(strtr($value, '-_', '+/'), true);
}

function ax_seal(array $cfg, string $purpose, array $data, int $ttl): string
{
  $payload = ax_b64((string)json_encode($data + ['exp' => time() + $ttl], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE));
  return $payload . '.' . hash_hmac('sha256', $purpose . '|' . $payload, $cfg['session_secret']);
}

function ax_open(array $cfg, string $purpose, $token): ?array
{
  if (!is_string($token) || substr_count($token, '.') !== 1) return null;
  [$payload, $signature] = explode('.', $token);
  if (!hash_equals(hash_hmac('sha256', $purpose . '|' . $payload, $cfg['session_secret']), $signature)) return null;
  $data = json_decode(ax_unb64($payload), true);
  return is_array($data) && ($data['exp'] ?? 0) >= time() ? $data : null;
}

function ax_grant(array $cfg, string $account, string $epoch, bool $https): void
{
  $ttl = (int)$cfg['days'] * 86400;
  ap_set_cookie(AX_COOKIE, ax_seal($cfg, 'session', ['id' => $account, 'epoch' => $epoch], $ttl), time() + $ttl, $https);
  ap_set_cookie(AX_WAIT, '', time() - 3600, $https);
  ax_redirect('/');
}

function ax_redirect(string $url): void
{
  header('Cache-Control: no-store');
  header('Location: ' . $url, true, 302);
  exit;
}

/** Qui est connecté, et ce qu'il a le droit de voir. */
function ax_context(array $cfg, array $state): ?array
{
  $session = ax_open($cfg, 'session', $_COOKIE[AX_COOKIE] ?? null);
  if ($session === null) return null;
  $access = $state['access'];
  $account = $access['accounts'][$session['id']] ?? null;
  if ($account === null || $account['epoch'] !== $session['epoch'] || !isset($access['spaces'][$account['space']])) return null;
  $space = $access['spaces'][$account['space']];
  return ['id' => (string)$session['id'], 'admin' => $session['id'] === 'admin', 'owner' => $space['owner'] === $session['id'], 'space' => $account['space'],
    'profiles' => $account['profiles'], 'open' => array_merge($account['profiles'], array_column(ax_shared_kids($state, $account['space'], $account['profiles']), 'id')), 'full' => $space['catalog'] === 'all', 'name' => $account['name'], 'email' => $account['email']];
}

// ───────────── Réseau du foyer ─────────────

/** Un site ne voit jamais le nom du Wi-Fi : le réseau est reconnu à son adresse publique (IPv4 exacte ou préfixe IPv6 /64). */
function ax_net_rule(): ?string
{
  $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
  if (stripos($ip, '::ffff:') === 0 && strpos($ip, '.') !== false) $ip = substr($ip, 7);
  $packed = @inet_pton($ip);
  if ($packed === false) return null;
  return strlen($packed) === 4 ? $ip : inet_ntop(substr($packed, 0, 8) . str_repeat("\0", 8)) . '/64';
}

function ax_space_here(array $cfg, array $state): ?string
{
  if (ap_is_home($cfg)) return 'main';
  $rule = ax_net_rule();
  foreach ($state['access']['spaces'] as $id => $space) if ($rule !== null && in_array($rule, $space['nets'], true)) return (string)$id;
  return null;
}

// ───────────── Pages ─────────────

/** Petite salle de cinéma : rideau, faisceau du projecteur et fauteuils, en CSS et SVG seuls (aucun titre ni nom de la bibliothèque). */
function ax_page(string $title, string $html, int $status = 200): void
{
  http_response_code($status);
  header('Content-Type: text/html; charset=utf-8');
  header('Cache-Control: no-store');
  header("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'");
  $title = htmlspecialchars($title, ENT_QUOTES, 'UTF-8');
  echo <<<HTML
<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#0d0506">
<meta property="og:type" content="website">
<meta property="og:title" content="Alex Drive">
<meta property="og:description" content="Vidéothèque privée, sur invitation">
<title>Alex Drive</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Inter:wght@400;600&display=swap">
<style>
*{box-sizing:border-box}
html{background:#0d0506}
body{position:relative;display:flex;min-height:100vh;min-height:100svh;margin:0;overflow-x:hidden;color:#f3e9e4;font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.room{position:fixed;inset:0;overflow:hidden;background:radial-gradient(90% 62% at 50% 34%,#3b1d1a 0,#1d0c0c 46%,#0d0506 78%)}
.beam{position:absolute;inset:0;background:linear-gradient(#ffe9d621,#ffe9d608 62%,#ffe9d62e);clip-path:polygon(4% 0,96% 0,50.6% 100%,49.4% 100%);animation:lamp 5s steps(1) infinite}
.curtain{position:absolute;top:0;bottom:0;width:50.5%;background:linear-gradient(#0000 55%,#0009),repeating-linear-gradient(90deg,#3d0307 0,#8f0711 5%,#c20d19 8%,#7a060e 12%,#3d0307 16.66%);box-shadow:0 0 60px #000;animation:open 1.9s .25s cubic-bezier(.7,0,.16,1) both}
.curtain.l{left:0;transform-origin:left}
.curtain.r{right:0;transform-origin:right}
.seats{position:absolute;left:0;bottom:0;width:100%;height:clamp(90px,19vh,190px)}
main{position:relative;width:100%;max-width:560px;margin:auto;padding:32px 28px clamp(130px,24vh,230px);text-align:center;animation:rise .9s 1.15s cubic-bezier(.22,1,.36,1) both}
.logo{margin:0;font:400 clamp(76px,17vw,168px)/.84 'Bebas Neue',Impact,sans-serif;letter-spacing:.02em;white-space:nowrap;color:#e50914;text-shadow:0 0 42px #e5091480,0 0 3px #ff8a80}
h1{margin:clamp(22px,4vh,38px) 0 12px;font-size:clamp(23px,3.4vw,31px);font-weight:600;line-height:1.2;letter-spacing:-.01em;color:#fff;text-wrap:balance}
p{max-width:410px;margin:0 auto 26px;line-height:1.55;color:#d3c1bb;text-wrap:pretty;overflow-wrap:anywhere}
form{margin:0}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:14px;width:100%;max-width:380px;min-height:56px;padding:14px 22px;border:0;border-radius:4px;background:#fff;color:#1f1f1f;font:600 17px Inter,system-ui,sans-serif;text-decoration:none;cursor:pointer;box-shadow:0 14px 44px #0009,0 0 0 0 #ffe9d600;transition:transform .25s cubic-bezier(.22,1,.36,1),box-shadow .25s}
.btn:hover{transform:translateY(-2px);box-shadow:0 18px 50px #000b,0 0 46px #ffe9d659}
.btn:active{transform:none}
.btn:focus-visible,.link:focus-visible{outline:3px solid #ff4a55;outline-offset:4px}
.link{padding-bottom:3px;color:#d3c1bb;text-decoration:none;background:linear-gradient(#e50914,#e50914) no-repeat right bottom/0 2px,linear-gradient(#8a6f69,#8a6f69) no-repeat left bottom/100% 1px;transition:background-size .3s,color .2s}
.link:hover,.link:focus-visible{color:#fff;background-position:left bottom;background-size:100% 2px,100% 1px}
.err{padding:12px 16px;border-left:3px solid #ff9a3c;background:#2a1408e6;color:#ffc285;text-align:left}
@keyframes open{from{transform:none}to{transform:scaleX(.24)}}
@keyframes rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
@keyframes lamp{0%,100%{opacity:1}8%{opacity:.86}11%{opacity:1}54%{opacity:.92}57%{opacity:1}}
@media(max-width:760px){@keyframes open{from{transform:none}to{transform:scaleX(.09)}}}
</style>
</head>
<body>
<div class="room" aria-hidden="true">
<div class="beam"></div><div class="curtain l"></div><div class="curtain r"></div>
<svg class="seats"><defs>
<pattern id="b" width="92" height="190" patternUnits="userSpaceOnUse" x="46"><path fill="#2a0b0d" d="M6 190V34Q6 12 28 12H64Q86 12 86 34V190Z"/><path fill="none" stroke="#5d1a1c" stroke-width="2" d="M7 60V34Q7 13 28 13H64Q85 13 85 34V60"/></pattern>
<pattern id="f" width="138" height="190" patternUnits="userSpaceOnUse"><path fill="#0a0304" d="M8 190V84Q8 52 40 52H98Q130 52 130 84V190Z"/><path fill="none" stroke="#3a1012" stroke-width="2" d="M9 120V84Q9 53 40 53H98Q129 53 129 84V120"/></pattern>
</defs><rect width="100%" height="100%" fill="url(#b)"/><rect width="100%" height="100%" fill="url(#f)"/></svg>
</div>
<main><div class="logo">ALEX DRIVE</div><h1>{$title}</h1>{$html}</main>
</body>
</html>
HTML;
  exit;
}

function ax_google_button(string $invite = ''): string
{
  $query = $invite === '' ? '' : '?invitation=' . rawurlencode($invite);
  return '<a class="btn" href="/__google/start' . $query . '"><svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.2C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6C44.1 38 46.5 31.800 46.500 24.500z"/><path fill="#FBBC05" d="M10.500 28.600c-.5-1.500-.8-3-.8-4.600s.3-3.100.8-4.600l-7.900-6.200C.9 16.500 0 20.100 0 24s.9 7.500 2.600 10.800l7.900-6.200z"/><path fill="#34A853" d="M24 48c6.500 0 11.900-2.100 15.900-5.800l-7.700-6c-2.200 1.400-4.900 2.300-8.200 2.300-6.300 0-11.600-4.200-13.500-9.900l-7.900 6.200C6.500 42.600 14.600 48 24 48z"/></svg>Continuer avec Google</a>';
}

/** Google refuse la connexion dans le navigateur intégré de certaines applications : autant le dire avant. */
function ax_in_app_notice(): string
{
  return preg_match('#FBAN|FBAV|FB_IAB|Instagram|Messenger|Snapchat|TikTok|musical_ly|; wv\)#i', (string)($_SERVER['HTTP_USER_AGENT'] ?? '')) === 1
    ? '<p class="err" role="alert">Ouvrez ce lien dans Safari ou Chrome : Google bloque souvent la connexion depuis cette application.</p>' : '';
}

/** Page d'entrée : aucun nom ni avatar, un visiteur ne doit pas savoir qui a un espace ici. */
function ax_login_page(array $cfg, ?string $error = null, int $status = 200): void
{
  $message = $error === null ? '' : '<p class="err" role="alert">' . htmlspecialchars($error, ENT_QUOTES, 'UTF-8') . '</p>';
  ax_page('Installez-vous, la séance est privée.', $message . '<p>Vos films et vos séries vous attendent. On entre ici sur invitation, avec son compte Google.</p>' . ax_google_button(), $status);
}

/** Compte Google identifié mais sans espace : attente d'un accord, ou proposition de rejoindre l'espace du Wi-Fi. */
function ax_waiting_page(array $cfg, array $state, array $who, bool $https): void
{
  foreach ($state['access']['accounts'] as $id => $account) {
    if ($account['sub'] === $who['sub']) ax_grant($cfg, (string)$id, $account['epoch'], $https);
  }
  $email = htmlspecialchars((string)$who['email'], ENT_QUOTES, 'UTF-8');
  $other = '<p style="margin-top:24px"><a class="link" href="/__logout">Utiliser un autre compte</a></p>';
  foreach ($state['access']['requests'] as $request) {
    if ($request['sub'] !== $who['sub'] || $request['at'] + AX_REQUEST_TTL < time()) continue;
    if (!empty($request['refused'])) ax_page('Demande refusée', "<p>Le propriétaire de cet espace n’a pas accepté la demande de {$email}.</p>" . $other);
    ax_page('Demande envoyée', "<p>Le propriétaire de l’espace doit accepter {$email}. Revenez ensuite sur cette page.</p><a class=\"btn\" href=\"/\">Vérifier</a>" . $other);
  }
  if (ax_space_here($cfg, $state) !== null) {
    ax_page('Rejoindre l’espace de ce Wi-Fi ?', "<p>Un espace existe déjà sur ce réseau. Son propriétaire devra accepter {$email}, puis votre profil sera ajouté.</p>"
      . '<form method="post" action="/__rejoindre"><button class="btn" type="submit">Demander à rejoindre</button></form>' . $other);
  }
  ax_page('Invitation nécessaire', "<p>Aucun espace n’est lié à {$email}. Ouvrez le lien d’invitation que vous avez reçu, ou connectez-vous depuis le Wi-Fi d’un foyer qui a déjà un espace.</p>" . $other);
}

// ───────────── Connexion Google ─────────────

function ax_callback_url(array $cfg): string
{
  return $cfg['site'] . '/__google/retour';
}

function ax_google_start(array $cfg, bool $https): void
{
  $flow = ['state' => ax_b64(random_bytes(24)), 'nonce' => ax_b64(random_bytes(24)), 'verifier' => ax_b64(random_bytes(48))];
  $invite = $_GET['invitation'] ?? '';
  if (is_string($invite) && preg_match('/^[a-f0-9]{48}$/', $invite)) $flow['invite'] = $invite;
  ap_set_cookie(AX_FLOW, ax_seal($cfg, 'google', $flow, 3600), time() + 3600, $https);
  ax_redirect('https://accounts.google.com/o/oauth2/v2/auth?' . http_build_query([
    'client_id' => $cfg['google_id'], 'redirect_uri' => ax_callback_url($cfg), 'response_type' => 'code', 'scope' => 'openid email profile',
    'state' => $flow['state'], 'nonce' => $flow['nonce'], 'code_challenge' => ax_b64(hash('sha256', $flow['verifier'], true)),
    'code_challenge_method' => 'S256', 'prompt' => 'select_account',
  ]));
}

/** Échange le code contre l'identité. Le jeton vient de Google en HTTPS direct : ses champs suffisent, sans revérifier la signature. */
function ax_google_identity(array $cfg, array $flow, string $code): ?array
{
  $handle = curl_init($cfg['google_token_url']);
  curl_setopt_array($handle, [CURLOPT_POST => true, CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 8, CURLOPT_TIMEOUT => 20,
    CURLOPT_POSTFIELDS => http_build_query(['grant_type' => 'authorization_code', 'code' => $code, 'client_id' => $cfg['google_id'],
      'client_secret' => $cfg['google_secret'], 'redirect_uri' => ax_callback_url($cfg), 'code_verifier' => $flow['verifier']])]);
  $answer = json_decode((string)curl_exec($handle), true);
  $parts = explode('.', (string)($answer['id_token'] ?? ''));
  $claims = count($parts) === 3 ? json_decode(ax_unb64($parts[1]), true) : null;
  if (!is_array($claims)) return null;
  $valid = in_array($claims['iss'] ?? '', ['https://accounts.google.com', 'accounts.google.com'], true)
    && ($claims['aud'] ?? '') === $cfg['google_id'] && ($claims['exp'] ?? 0) > time()
    && hash_equals($flow['nonce'], (string)($claims['nonce'] ?? '')) && !empty($claims['sub']) && ($claims['email_verified'] ?? false) === true;
  if (!$valid) return null;
  return ['sub' => (string)$claims['sub'], 'email' => mb_strtolower((string)$claims['email']), 'name' => ax_name((string)($claims['given_name'] ?? $claims['name'] ?? ''))];
}

function ax_google_return(array $cfg, bool $https): void
{
  $flow = ax_open($cfg, 'google', $_COOKIE[AX_FLOW] ?? null);
  ap_set_cookie(AX_FLOW, '', time() - 3600, $https);
  $state = $_GET['state'] ?? '';
  $code = $_GET['code'] ?? '';
  $valid = $flow !== null && is_string($state) && is_string($code) && $code !== '' && hash_equals($flow['state'], $state);
  $who = $valid ? ax_google_identity($cfg, $flow, $code) : null;
  if ($who === null) {
    // Souvent un retour chargé deux fois : la page suivante voit si le premier a déjà connecté la personne. L'invitation reste sous la main.
    ax_redirect(isset($flow['invite']) ? '/__invitation/' . $flow['invite'] . '?reprise=1' : '/__google/echec');
  }
  ax_enter($cfg, $who, (string)($flow['invite'] ?? ''), $https);
}

/** Identité confirmée : retrouve le compte, sinon le crée grâce à l'invitation, sinon place en attente. */
function ax_enter(array $cfg, array $who, string $token, bool $https): void
{
  $granted = null;
  $problem = null;
  $state = ax_update(function (array $state) use ($cfg, $who, $token, &$granted, &$problem): array {
    $access = &$state['access'];
    foreach ($access['accounts'] as $id => $account) if ($account['sub'] === $who['sub']) $granted = (string)$id;
    $base = ['sub' => $who['sub'], 'email' => $who['email'], 'name' => $who['name'], 'epoch' => bin2hex(random_bytes(8)), 'createdAt' => time()];
    if ($granted === null && $who['email'] === $cfg['admin_email'] && !isset($access['accounts']['admin'])) {
      $access['accounts']['admin'] = $base + ['space' => 'main', 'profiles' => [$access['adminProfile']]];
      $granted = 'admin';
    }
    $key = $token === '' ? null : 'i' . hash('sha256', $token);
    if ($key === null && $granted === null) {
      // Profil réservé à cette adresse (confirmée par Google) : aucun lien à ouvrir.
      foreach ($access['invites'] as $id => $invite) if (($invite['email'] ?? '') === $who['email']) $key = (string)$id;
    }
    if ($key === null) return $state;
    $invite = $access['invites'][$key] ?? null;
    if ($invite === null) {
      if ($granted === null) $problem = AX_USED;
      return $state;
    }
    if ($invite['kind'] === 'profile') {
      // Profil déjà existant : il garde son identifiant, donc sa liste et ses reprises.
      $profile = $invite['profile'];
      $space = $access['profileSpace'][$profile] ?? null;
      if ($space === null || ax_holder($state, $profile) !== null) {
        if ($granted === null) $problem = 'Ce profil est déjà rattaché à un compte.';
        return $state;
      }
      if ($granted !== null && $access['accounts'][$granted]['space'] !== $space) {
        $problem = 'Ce compte Google a déjà un autre espace. Ouvrez le lien avec un autre compte.';
        return $state;
      }
      if ($granted === null) {
        $granted = ax_id('c');
        $access['accounts'][$granted] = $base + ['space' => $space, 'profiles' => []];
      }
      $access['accounts'][$granted]['profiles'][] = $profile;
      if ($access['spaces'][$space]['owner'] === null) $access['spaces'][$space]['owner'] = $granted;
      unset($access['invites'][$key]);
    } elseif ($granted === null && $invite['kind'] === 'member') {
      // Ami invité dans l'espace d'Alex : un profil neuf à côté des autres, sans demande à accepter.
      $profile = ax_new_profile($state, 'main', $who['name']);
      if ($profile === null) {
        $problem = 'Cet espace a déjà 5 profils. Prévenez la personne qui vous a invité.';
        return $state;
      }
      $granted = ax_id('c');
      $access['accounts'][$granted] = $base + ['space' => 'main', 'profiles' => [$profile]];
      unset($access['invites'][$key]);
    } elseif ($granted === null) {
      $space = ax_id('s');
      $granted = ax_id('c');
      $access['spaces'][$space] = ['name' => $who['name'], 'owner' => $granted, 'nets' => [], 'catalog' => [], 'createdAt' => time()];
      $access['accounts'][$granted] = $base + ['space' => $space, 'profiles' => [ax_new_profile($state, $space, $who['name'])]];
      unset($access['invites'][$key]);
    }
    foreach ($access['requests'] as $id => $request) if ($granted !== null && $request['sub'] === $who['sub']) unset($access['requests'][$id]);
    return $state;
  });
  if ($problem !== null) ax_login_page($cfg, $problem, 403);
  if ($granted !== null) ax_grant($cfg, $granted, $state['access']['accounts'][$granted]['epoch'], $https);
  ap_set_cookie(AX_WAIT, ax_seal($cfg, 'attente', $who, AX_REQUEST_TTL), time() + AX_REQUEST_TTL, $https);
  ax_redirect('/');
}

/** Demande pour rejoindre l'espace du Wi-Fi actuel ; rien n'est ouvert avant l'accord du propriétaire. */
function ax_join(array $cfg, bool $https): void
{
  $who = ax_open($cfg, 'attente', $_COOKIE[AX_WAIT] ?? null);
  if ($who === null || ($_SERVER['REQUEST_METHOD'] ?? 'GET') !== 'POST') ax_redirect('/');
  $space = ax_space_here($cfg, ax_state());
  if ($space !== null) {
    ax_update(function (array $state) use ($who, $space): array {
      $waiting = 0;
      foreach ($state['access']['requests'] as $request) {
        if ($request['sub'] === $who['sub']) return $state;
        if ($request['space'] === $space) $waiting++;
      }
      foreach ($state['access']['accounts'] as $account) if ($account['sub'] === $who['sub']) return $state;
      if ($waiting < 20) {
        $state['access']['requests'][ax_id('d')] = ['sub' => $who['sub'], 'email' => $who['email'], 'name' => $who['name'], 'space' => $space, 'at' => time()];
      }
      return $state;
    });
  }
  ax_redirect('/');
}

// ───────────── Ce que chacun reçoit ─────────────

/** Profils et reprises du compte connecté et des profils Enfants de l'espace ; des autres profils, seulement le nom et l'image. */
function ax_public_state(array $cfg, array $state, array $me): array
{
  $here = ax_space_here($cfg, $state);
  $requests = array_filter($state['access']['requests'], function ($request) use ($me) {
    return empty($request['refused']) && $request['at'] + AX_REQUEST_TTL >= time() && ($me['admin'] || ($me['owner'] && $request['space'] === $me['space']));
  });
  $shared = ax_shared_kids($state, $me['space'], $me['profiles']);
  $open = array_merge($me['profiles'], array_column($shared, 'id'));
  $others = [];
  foreach (array_diff(ax_space_profiles($state, $me['space']), $open) as $id) {
    $profile = ax_profile($state, (string)$id);
    if ($profile !== null) $others[] = ['name' => $profile['name'], 'avatar' => $profile['avatar'], 'kids' => !empty($profile['kids'])];
  }
  return [
    'others' => $others,
    'shared' => $shared,
    'profiles' => array_values(array_filter($state['profiles'], function ($profile) use ($me) { return in_array($profile['id'], $me['profiles'], true); })),
    'data' => (object)array_intersect_key($state['data'], array_flip($open)),
    'account' => ['name' => $me['name'], 'email' => $me['email'], 'admin' => $me['admin'], 'owner' => $me['owner'], 'sync' => $me['full'],
      'canAdd' => ax_has_room($state, $me['space']),
      'askNetwork' => $me['owner'] && $me['space'] !== 'main' && !$state['access']['spaces'][$me['space']]['nets'] && $here === null,
      'requests' => count($requests)],
  ];
}

/** Catalogue réduit aux titres choisis pour l'espace (les liens vidéo des autres titres ne sortent jamais du serveur). */
function ax_catalog(array $state, array $me): void
{
  $catalog = json_decode((string)@file_get_contents(__DIR__ . '/catalog.json'));
  if (!$catalog instanceof stdClass) {
    http_response_code(503);
    exit('{"error":"Catalogue indisponible"}');
  }
  $allowed = array_flip((array)$state['access']['spaces'][$me['space']]['catalog']);
  $catalog->items = array_values(array_filter($catalog->items, function ($item) use ($allowed) { return isset($allowed[$item->id]); }));
  $titles = array_flip(array_map(function ($item) { return $item->title; }, $catalog->items));
  $catalog->people = array_values(array_filter((array)($catalog->people ?? []), function ($person) use ($titles) { return isset($titles[$person->film]); }));
  $catalog->genres = [];
  $catalog->keywords = [];
  $catalog->moved = new stdClass();
  header('Content-Type: application/json; charset=utf-8');
  header('Cache-Control: private, no-cache');
  echo json_encode($catalog, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
}

/** Son hébergé sur le site : seulement pour un titre visible dans l'espace. */
function ax_sound_allowed(array $state, array $me, string $fileId): bool
{
  $catalog = json_decode((string)@file_get_contents(__DIR__ . '/catalog.json'), true);
  $allowed = array_flip((array)$state['access']['spaces'][$me['space']]['catalog']);
  foreach ($catalog['items'] ?? [] as $item) {
    if (isset($allowed[$item['id']]) && in_array($fileId, array_column($item['files'], 'id'), true)) return true;
  }
  return false;
}

// ───────────── Actions ─────────────

function ax_fail(string $message, int $status = 400): void
{
  http_response_code($status);
  echo json_encode(['error' => $message], JSON_UNESCAPED_UNICODE);
  exit;
}

/**
 * Enregistre les profils du compte et les profils Enfants de l'espace. Ceux des autres ne sont jamais touchés, même si la requête les cite.
 * Seuls les profils cités dans $removed sont supprimés : un appareil resté ouvert peut ignorer un profil ajouté ailleurs.
 */
function ax_save_profiles(array $me, $input, $removed): void
{
  $profiles = ap_clean_profiles($input);
  if ($profiles === null) ax_fail('Profils invalides (1 à 5, nom de 1 à 20 caractères)');
  $removed = array_filter((array)$removed, 'is_string');
  $error = null;
  ax_update(function (array $state) use ($me, $profiles, $removed, &$error): array {
    $before = $state;
    $wanted = array_column($profiles, null, 'id');
    $shared = array_column(ax_shared_kids($state, $me['space'], $me['profiles']), 'id');
    foreach (array_diff(array_intersect($me['profiles'], $removed), array_keys($wanted)) as $id) {
      if ($id === $state['access']['adminProfile']) {
        $error = 'Ce profil ne peut pas être supprimé.';
        return $before;
      }
      ax_drop_profile($state, $id);
    }
    foreach ($wanted as $id => $profile) {
      $id = (string)$id;
      if (in_array($id, $shared, true)) $profile['kids'] = true; // décocher la case le fermerait à tous sauf à son compte
      elseif (!in_array($id, $me['profiles'], true)) {
        if (ax_profile($state, $id) !== null || !ax_has_room($state, $me['space'])) {
          $error = 'Impossible d’ajouter ce profil (5 au maximum par espace, invitations en attente comprises).';
          return $before;
        }
        $state['profiles'][] = $profile;
        $state['access']['profileSpace'][$id] = $me['space'];
        $state['access']['accounts'][$me['id']]['profiles'][] = $id;
        continue;
      }
      foreach ($state['profiles'] as $index => $current) if ($current['id'] === $id) $state['profiles'][$index] = $profile;
    }
    return $state;
  });
  if ($error !== null) ax_fail($error, 409);
  echo '{"ok":true}';
}

/** Images importées par ce compte, ou utilisées par ses profils ; l'admin voit aussi celles d'avant les comptes. */
function ax_avatars(array $state, array $me): array
{
  $mine = [];
  foreach ($state['profiles'] as $profile) if (in_array($profile['id'], $me['profiles'], true)) $mine[] = $profile['avatar'];
  $files = (array)glob(__DIR__ . '/avatars/*.jpg');
  usort($files, function ($a, $b) { return (int)@filemtime((string)$b) <=> (int)@filemtime((string)$a); });
  $out = [];
  foreach ($files as $file) {
    if (preg_match('/^([a-f0-9]{16})\.jpg$/', basename((string)$file), $match) !== 1) continue;
    $avatar = 'custom:' . $match[1];
    $owners = $state['access']['avatars'][$avatar] ?? null;
    if (in_array($avatar, $mine, true) || ($owners === null ? $me['admin'] : in_array($me['id'], $owners, true))) $out[] = $avatar;
  }
  return $out;
}

/** Retire l'image de ce compte ; le fichier ne disparaît que si plus personne ne s'en sert. */
function ax_avatar_delete(array $me, string $avatar): void
{
  if (preg_match('/^custom:([a-f0-9]{16})$/', $avatar, $match) !== 1) ax_fail('Image inconnue');
  ax_update(function (array $state) use ($me, $avatar, $match): array {
    if (!in_array($avatar, ax_avatars($state, $me), true)) return $state;
    $owners = array_values(array_diff($state['access']['avatars'][$avatar] ?? [], [$me['id']]));
    $used = count($owners) > 0;
    foreach ($state['profiles'] as $index => $profile) {
      if ($profile['avatar'] !== $avatar) continue;
      if (in_array($profile['id'], $me['profiles'], true)) $state['profiles'][$index]['avatar'] = 'red';
      else $used = true;
    }
    $state['access']['avatars'][$avatar] = $owners;
    if (!$used) {
      unset($state['access']['avatars'][$avatar]);
      @unlink(__DIR__ . '/avatars/' . $match[1] . '.jpg');
    }
    return $state;
  });
  echo '{"ok":true}';
}

function ax_avatar_added(array $me, string $avatar): void
{
  ax_update(function (array $state) use ($me, $avatar): array {
    $owners = $state['access']['avatars'][$avatar] ?? [];
    if (!in_array($me['id'], $owners, true)) $owners[] = $me['id'];
    $state['access']['avatars'][$avatar] = $owners;
    return $state;
  });
}

/** Page « Accès » : l'admin voit tous les espaces, un propriétaire seulement le sien. */
function ax_overview(array $cfg, array $state, array $me): array
{
  if (!$me['admin'] && !$me['owner']) ax_fail('Réservé au propriétaire de l’espace.', 403);
  $access = $state['access'];
  $here = ax_space_here($cfg, $state);
  $spaces = [];
  foreach ($access['spaces'] as $id => $space) {
    $id = (string)$id;
    if (!$me['admin'] && $id !== $me['space']) continue;
    $name = function (string $profile) use ($state): string { return (string)(ax_profile($state, $profile)['name'] ?? ''); };
    $members = [];
    foreach ($access['accounts'] as $key => $account) {
      if ($account['space'] !== $id) continue;
      $members[] = ['id' => (string)$key, 'email' => $account['email'], 'owner' => $space['owner'] === $key, 'me' => $me['id'] === (string)$key,
        'profiles' => array_map($name, $account['profiles'])];
    }
    $free = [];
    foreach (ax_space_profiles($state, $id) as $profile) {
      $profile = (string)$profile;
      if (ax_holder($state, $profile) === null && $profile !== $access['adminProfile']) $free[] = ['id' => $profile, 'name' => $name($profile)];
    }
    $requests = [];
    foreach ($access['requests'] as $key => $request) {
      if ($request['space'] === $id && empty($request['refused']) && $request['at'] + AX_REQUEST_TTL >= time()) {
        $requests[] = ['id' => (string)$key, 'name' => $request['name'], 'email' => $request['email']];
      }
    }
    $entry = ['id' => $id, 'name' => $space['name'], 'mine' => $id === $me['space'], 'members' => $members, 'freeProfiles' => $free, 'requests' => $requests,
      'network' => $id === 'main' || count($space['nets']) > 0, 'networkHere' => $here === $id];
    if ($me['admin']) $entry += ['full' => $space['catalog'] === 'all', 'items' => $space['catalog'] === 'all' ? [] : $space['catalog']];
    $spaces[] = $entry;
  }
  $invites = [];
  if ($me['admin']) {
    foreach ($access['invites'] as $key => $invite) {
      if ($invite['exp'] < time()) continue;
      $invites[] = ['id' => (string)$key, 'expiresAt' => $invite['exp'], 'email' => $invite['email'] ?? null, 'member' => $invite['kind'] === 'member', 'profile' => $invite['kind'] === 'profile' ? (string)(ax_profile($state, $invite['profile'])['name'] ?? '') : null];
    }
  }
  return ['admin' => $me['admin'], 'spaces' => $spaces, 'invites' => $invites];
}

function ax_action(array $cfg, array $me, array $body): array
{
  if (!$me['admin'] && !$me['owner']) ax_fail('Réservé au propriétaire de l’espace.', 403);
  $action = (string)($body['action'] ?? '');
  $id = is_string($body['id'] ?? null) ? $body['id'] : '';
  $error = null;
  $url = null;
  if (in_array($action, ['invite-member', 'claim', 'keep', 'revoke'], true) && !$me['admin']) ax_fail('Réservé à l’administrateur.', 403);
  $manages = function (?string $space) use ($me): bool { return $space !== null && ($me['admin'] || $space === $me['space']); };
  $rule = ax_net_rule();
  $here = ax_space_here($cfg, ax_state());

  $state = ax_update(function (array $state) use ($cfg, $me, $body, $action, $id, $manages, $rule, $here, &$error, &$url): array {
    $access = &$state['access'];
    $isFree = function (string $profile) use ($state): bool {
      return isset($state['access']['profileSpace'][$profile]) && $profile !== $state['access']['adminProfile'] && ax_holder($state, $profile) === null;
    };
    switch ($action) {
      case 'invite-member':
      case 'claim':
        if ($action === 'invite-member') {
          if (!ax_has_room($state, 'main')) {
            $error = 'Plus de place dans votre espace (5 profils, liens en attente compris).';
            return $state;
          }
        }
        if ($action === 'claim' && !$isFree($id)) {
          $error = 'Ce profil est déjà rattaché à un compte.';
          return $state;
        }
        $email = $action === 'claim' && is_string($body['email'] ?? null) ? mb_strtolower(trim($body['email'])) : '';
        if ($email !== '') {
          $taken = in_array($email, array_column($access['accounts'], 'email'), true);
          foreach ($access['invites'] as $invite) if (($invite['email'] ?? '') === $email && $invite['profile'] !== $id) $taken = true;
          if ($taken || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
            $error = $taken ? 'Cette adresse a déjà un profil.' : 'Adresse e-mail invalide.';
            return $state;
          }
        }
        if ($action === 'claim') {
          foreach ($access['invites'] as $key => $invite) if (($invite['profile'] ?? '') === $id) unset($access['invites'][$key]);
        }
        $token = bin2hex(random_bytes(24));
        if ($email !== '') {
          $access['invites']['i' . hash('sha256', $token)] = ['exp' => time() + AX_RESERVE_TTL, 'kind' => 'profile', 'profile' => $id, 'email' => $email];
          return $state;
        }
        $access['invites']['i' . hash('sha256', $token)] = ['exp' => time() + AX_INVITE_TTL] + ($action === 'claim' ? ['kind' => 'profile', 'profile' => $id] : ['kind' => 'member']);
        $url = $cfg['site'] . '/__invitation/' . $token;
        return $state;
      case 'keep':
        if (!$isFree($id) || $access['profileSpace'][$id] !== 'main') $error = 'Ce profil ne peut pas être ajouté à votre compte.';
        else $access['accounts']['admin']['profiles'][] = $id;
        return $state;
      case 'revoke':
        unset($access['invites'][$id]);
        return $state;
      case 'accept':
      case 'refuse':
        $request = $access['requests'][$id] ?? null;
        if ($request === null || !$manages($request['space'])) {
          $error = 'Demande introuvable.';
          return $state;
        }
        if ($action === 'refuse') {
          $access['requests'][$id]['refused'] = true;
          return $state;
        }
        foreach ($access['accounts'] as $account) {
          if ($account['sub'] !== $request['sub']) continue;
          unset($access['requests'][$id]);
          $error = 'Cette personne a déjà un espace.';
          return $state;
        }
        $profile = ax_has_room($state, $request['space']) ? ax_new_profile($state, $request['space'], $request['name']) : null;
        if ($profile === null) {
          $error = 'Plus de place dans cet espace (5 profils, invitations en attente comprises).';
          return $state;
        }
        $access['accounts'][ax_id('c')] = ['sub' => $request['sub'], 'email' => $request['email'], 'name' => $request['name'], 'epoch' => bin2hex(random_bytes(8)),
          'createdAt' => time(), 'space' => $request['space'], 'profiles' => [$profile]];
        unset($access['requests'][$id]);
        return $state;
      case 'network':
        if (!$me['owner'] || $me['space'] === 'main') $error = 'Réseau déjà géré par le site.';
        elseif ($rule === null || ($here !== null && $here !== $me['space'])) $error = 'Ce réseau est déjà associé à un autre espace.';
        elseif ($here === null) $access['spaces'][$me['space']]['nets'] = array_slice(array_merge([$rule], $access['spaces'][$me['space']]['nets']), 0, 4);
        return $state;
      case 'remove':
        // Accès coupé tout de suite ; le profil reste en attente, avec sa liste et ses reprises.
        $account = $access['accounts'][$id] ?? null;
        if ($account === null || $id === 'admin' || $id === $me['id'] || !$manages($account['space'])) {
          $error = 'Ce compte ne peut pas être retiré.';
          return $state;
        }
        if ($access['spaces'][$account['space']]['owner'] === $id) $access['spaces'][$account['space']]['owner'] = null;
        unset($access['accounts'][$id]);
        return $state;
      case 'delete-profile':
        if (!$isFree($id) || !$manages($access['profileSpace'][$id])) {
          $error = 'Ce profil ne peut pas être supprimé.';
          return $state;
        }
        $space = $access['profileSpace'][$id];
        ax_drop_profile($state, $id);
        foreach ($access['invites'] as $key => $invite) if (($invite['profile'] ?? '') === $id) unset($access['invites'][$key]);
        if ($space !== 'main' && !ax_space_profiles($state, $space)) {
          unset($access['spaces'][$space]);
          foreach ($access['accounts'] as $key => $account) if ($account['space'] === $space) unset($access['accounts'][$key]);
          foreach ($access['requests'] as $key => $request) if ($request['space'] === $space) unset($access['requests'][$key]);
        }
        return $state;
    }
    $error = 'Action inconnue.';
    return $state;
  });
  if ($error !== null) ax_fail($error, 409);
  return ax_overview($cfg, $state, $me) + ($url === null ? [] : ['url' => $url]);
}

// ───────────── Aiguillage ─────────────

/** Pages d'accès, avant toute vérification de session. */
function ax_public_routes(array $cfg, string $path, bool $https): void
{
  if ($path === '/__google/start') ax_google_start($cfg, $https);
  if ($path === '/__google/retour') {
    ax_state();
    ax_google_return($cfg, $https);
  }
  if ($path === '/__google/echec') {
    if (ax_context($cfg, ax_state()) !== null) ax_redirect('/');
    ax_login_page($cfg, AX_RETRY . ' Si vous avez une invitation, rouvrez son lien dans Safari ou Chrome.', 400);
  }
  if ($path === '/__rejoindre') ax_join($cfg, $https);
  if (preg_match('#^/__invitation/([a-f0-9]{48})$#', $path, $match) === 1) {
    $state = ax_state();
    $invite = $state['access']['invites']['i' . hash('sha256', $match[1])] ?? null;
    $gone = $invite === null || $invite['exp'] < time();
    // Lien rouvert après usage, ou reprise d'une connexion déjà réussie : on entre.
    if (($gone || isset($_GET['reprise'])) && ax_context($cfg, $state) !== null) ax_redirect('/');
    if ($gone) ax_login_page($cfg, AX_USED, 410);
    $text = $invite['kind'] === 'profile'
      ? 'Connectez-vous une fois avec Google pour retrouver votre profil, avec votre liste et vos lectures en cours.'
      : ($invite['kind'] === 'member' ? 'Connectez-vous avec Google pour créer votre profil.' : 'Connectez-vous avec Google pour créer votre espace.');
    ax_page('Vous êtes invité', (isset($_GET['reprise']) ? '<p class="err" role="alert">' . AX_RETRY . '</p>' : '') . ax_in_app_notice() . "<p>{$text}</p>" . ax_google_button($match[1]));
  }
}
