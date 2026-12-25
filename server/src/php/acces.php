<?php
/**
 * AlexFlix — comptes Google, espaces par foyer et invitations (publié sous ap-acces.php par npm run deploy).
 *
 * Actif seulement si GOOGLE_CLIENT_ID et GOOGLE_CLIENT_SECRET sont renseignés ; sinon gate.php garde l'accès par code PIN.
 *
 * Tout est rangé dans .ap-state.json, sous « access » (profils et reprises restent au même endroit qu'avant) :
 *   adminProfile  profil d'Alex, le seul que le code de secours ouvre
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

function ax_pin_epoch(array $cfg, array $state): string
{
  return 'pin' . substr((string)$cfg['hash'], 0, 24) . ($state['access']['pinEpoch'] ?? '');
}

/** Ferme toutes les sessions du compte, celle-ci comprise ; pour l'admin, aussi celles ouvertes avec le code de secours. */
function ax_logout_all(array $me): void
{
  if ($me['id'] === 'pin') ax_fail('Connectez-vous avec Google pour déconnecter vos appareils.', 403);
  ax_update(function (array $state) use ($me): array {
    if (isset($state['access']['accounts'][$me['id']])) $state['access']['accounts'][$me['id']]['epoch'] = bin2hex(random_bytes(8));
    if ($me['admin']) $state['access']['pinEpoch'] = bin2hex(random_bytes(8));
    return $state;
  });
  echo '{"ok":true}';
}

/** Qui est connecté, et ce qu'il a le droit de voir. Le code de secours donne le seul profil d'Alex, sans droits de gestion. */
function ax_context(array $cfg, array $state): ?array
{
  $session = ax_open($cfg, 'session', $_COOKIE[AX_COOKIE] ?? null);
  if ($session === null) return null;
  $access = $state['access'];
  if ($session['id'] === 'pin') {
    if ($cfg['hash'] === '' || $session['epoch'] !== ax_pin_epoch($cfg, $state)) return null;
    return ['id' => 'pin', 'admin' => false, 'owner' => false, 'space' => 'main', 'profiles' => [$access['adminProfile']], 'full' => true, 'name' => 'Alex', 'email' => ''];
  }
  $account = $access['accounts'][$session['id']] ?? null;
  if ($account === null || $account['epoch'] !== $session['epoch'] || !isset($access['spaces'][$account['space']])) return null;
  $space = $access['spaces'][$account['space']];
  return ['id' => (string)$session['id'], 'admin' => $session['id'] === 'admin', 'owner' => $space['owner'] === $session['id'], 'space' => $account['space'],
    'profiles' => $account['profiles'], 'full' => $space['catalog'] === 'all', 'name' => $account['name'], 'email' => $account['email']];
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

function ax_page(string $title, string $html, int $status = 200): void
{
  http_response_code($status);
  header('Content-Type: text/html; charset=utf-8');
  header('Cache-Control: no-store');
  header("Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'");
  $title = htmlspecialchars($title, ENT_QUOTES, 'UTF-8');
  echo <<<HTML
<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="theme-color" content="#141414">
<title>Alex Drive</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#141414;color:#e5e5e5;font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
header{padding:24px;font:700 28px Impact,sans-serif;letter-spacing:.06em;color:#e50914}
main{max-width:460px;margin:0 auto;padding:10vh 24px 64px;text-align:center}
h1{margin:0 0 14px;font-size:clamp(28px,5vw,40px);font-weight:500;color:#fff}
p{margin:0 0 24px;line-height:1.55;color:#b3b3b3}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:12px;width:100%;padding:14px 20px;border:0;border-radius:6px;background:#fff;color:#1f1f1f;font:600 16px Inter,system-ui,sans-serif;text-decoration:none;cursor:pointer}
.btn:hover{background:#ddd}
.btn:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid #e50914;outline-offset:3px}
.link{padding-bottom:3px;color:#b3b3b3;text-decoration:none;background:linear-gradient(#e50914,#e50914) no-repeat right bottom/0 2px,linear-gradient(#555,#555) no-repeat left bottom/100% 1px;transition:background-size .3s,color .2s}
.link:hover,.link:focus-visible{color:#fff;background-position:left bottom;background-size:100% 2px,100% 1px}
details{margin-top:40px;color:#8c8c8c}
summary{cursor:pointer}
form.pin{display:flex;gap:10px;margin-top:16px}
input{flex:1;min-width:0;padding:12px;border:1px solid #666;border-radius:6px;background:#222;color:#fff;font-size:20px;text-align:center;letter-spacing:.3em}
.pin .btn{width:auto}
.err{color:#ff9a3c}
</style>
</head>
<body><header>ALEX DRIVE</header><main><h1>{$title}</h1>{$html}</main></body>
</html>
HTML;
  exit;
}

function ax_google_button(string $invite = ''): string
{
  $query = $invite === '' ? '' : '?invitation=' . rawurlencode($invite);
  return '<a class="btn" href="/__google/start' . $query . '"><svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.2C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6C44.1 38 46.5 31.800 46.500 24.500z"/><path fill="#FBBC05" d="M10.500 28.600c-.5-1.500-.8-3-.8-4.600s.3-3.100.8-4.600l-7.900-6.200C.9 16.500 0 20.100 0 24s.9 7.500 2.600 10.800l7.900-6.200z"/><path fill="#34A853" d="M24 48c6.500 0 11.900-2.100 15.900-5.800l-7.700-6c-2.200 1.400-4.900 2.300-8.200 2.300-6.300 0-11.600-4.200-13.500-9.900l-7.900 6.200C6.500 42.600 14.600 48 24 48z"/></svg>Continuer avec Google</a>';
}

/** Page d'entrée : aucun nom ni avatar, un visiteur ne doit pas savoir qui a un espace ici. */
function ax_login_page(array $cfg, ?string $error = null, int $status = 200): void
{
  $message = $error === null ? '' : '<p class="err" role="alert">' . htmlspecialchars($error, ENT_QUOTES, 'UTF-8') . '</p>';
  $pin = $cfg['hash'] === '' ? '' : '<details' . ($status === 200 ? '' : ' open') . '><summary>Code de secours</summary><form class="pin" method="post" action="/__login" autocomplete="off">'
    . '<input type="password" name="pin" inputmode="numeric" maxlength="6" aria-label="Code de secours" required><button class="btn" type="submit">Valider</button></form></details>';
  ax_page('Se connecter', $message . '<p>Vidéothèque privée, sur invitation.</p>' . ax_google_button() . $pin, $status);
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
  ap_set_cookie(AX_FLOW, ax_seal($cfg, 'google', $flow, 900), time() + 900, $https);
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
  if ($flow === null || !is_string($state) || !is_string($code) || $code === '' || !hash_equals($flow['state'], $state)) {
    ax_login_page($cfg, 'Connexion interrompue. Réessayez.', 400);
  }
  $who = ax_google_identity($cfg, $flow, $code);
  if ($who === null) ax_login_page($cfg, 'Google n’a pas confirmé ce compte. Réessayez.', 502);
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
      if ($granted === null) $problem = 'Cette invitation a expiré ou a déjà servi. Demandez-en une nouvelle.';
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

/** Profils et reprises du seul compte connecté. */
function ax_public_state(array $cfg, array $state, array $me): array
{
  $here = ax_space_here($cfg, $state);
  $requests = array_filter($state['access']['requests'], function ($request) use ($me) {
    return empty($request['refused']) && $request['at'] + AX_REQUEST_TTL >= time() && ($me['admin'] || ($me['owner'] && $request['space'] === $me['space']));
  });
  return [
    'profiles' => array_values(array_filter($state['profiles'], function ($profile) use ($me) { return in_array($profile['id'], $me['profiles'], true); })),
    'data' => (object)array_intersect_key($state['data'], array_flip($me['profiles'])),
    'account' => ['name' => $me['name'], 'email' => $me['email'], 'admin' => $me['admin'], 'owner' => $me['owner'], 'sync' => $me['full'],
      'canAdd' => $me['id'] !== 'pin' && count(ax_space_profiles($state, $me['space'])) < AX_MAX_PROFILES,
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

/** Enregistre les profils du compte. Ceux des autres ne sont jamais lus ni touchés, même si la requête les cite. */
function ax_save_profiles(array $me, $input): void
{
  $profiles = ap_clean_profiles($input);
  if ($profiles === null) ax_fail('Profils invalides (1 à 5, nom de 1 à 20 caractères)');
  $error = null;
  ax_update(function (array $state) use ($me, $profiles, &$error): array {
    $before = $state;
    $wanted = array_column($profiles, null, 'id');
    foreach (array_diff($me['profiles'], array_keys($wanted)) as $id) {
      if ($me['id'] === 'pin' || $id === $state['access']['adminProfile']) {
        $error = 'Ce profil ne peut pas être supprimé.';
        return $before;
      }
      ax_drop_profile($state, $id);
    }
    foreach ($wanted as $id => $profile) {
      $id = (string)$id;
      if (!in_array($id, $me['profiles'], true)) {
        if ($me['id'] === 'pin' || ax_profile($state, $id) !== null || count(ax_space_profiles($state, $me['space'])) >= AX_MAX_PROFILES) {
          $error = 'Impossible d’ajouter ce profil (5 au maximum par espace).';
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

/** Le code de secours agit pour Alex : ses images sont rangées avec les siennes. */
function ax_avatar_owner(array $me): string
{
  return $me['id'] === 'pin' ? 'admin' : $me['id'];
}

/** Images importées par ce compte, ou utilisées par ses profils ; l'admin voit aussi celles d'avant les comptes. */
function ax_avatars(array $state, array $me): array
{
  $owner = ax_avatar_owner($me);
  $mine = [];
  foreach ($state['profiles'] as $profile) if (in_array($profile['id'], $me['profiles'], true)) $mine[] = $profile['avatar'];
  $files = (array)glob(__DIR__ . '/avatars/*.jpg');
  usort($files, function ($a, $b) { return (int)@filemtime((string)$b) <=> (int)@filemtime((string)$a); });
  $out = [];
  foreach ($files as $file) {
    if (preg_match('/^([a-f0-9]{16})\.jpg$/', basename((string)$file), $match) !== 1) continue;
    $avatar = 'custom:' . $match[1];
    $owners = $state['access']['avatars'][$avatar] ?? null;
    if (in_array($avatar, $mine, true) || ($owners === null ? $me['admin'] : in_array($owner, $owners, true))) $out[] = $avatar;
  }
  return $out;
}

/** Retire l'image de ce compte ; le fichier ne disparaît que si plus personne ne s'en sert. */
function ax_avatar_delete(array $me, string $avatar): void
{
  if (preg_match('/^custom:([a-f0-9]{16})$/', $avatar, $match) !== 1) ax_fail('Image inconnue');
  ax_update(function (array $state) use ($me, $avatar, $match): array {
    if (!in_array($avatar, ax_avatars($state, $me), true)) return $state;
    $owners = array_values(array_diff($state['access']['avatars'][$avatar] ?? [], [ax_avatar_owner($me)]));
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
    if (!in_array(ax_avatar_owner($me), $owners, true)) $owners[] = ax_avatar_owner($me);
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
  if (in_array($action, ['invite', 'invite-member', 'claim', 'keep', 'revoke', 'catalog'], true) && !$me['admin']) ax_fail('Réservé à l’administrateur.', 403);
  $manages = function (?string $space) use ($me): bool { return $space !== null && ($me['admin'] || $space === $me['space']); };
  $rule = ax_net_rule();
  $here = ax_space_here($cfg, ax_state());

  $state = ax_update(function (array $state) use ($cfg, $me, $body, $action, $id, $manages, $rule, $here, &$error, &$url): array {
    $access = &$state['access'];
    $isFree = function (string $profile) use ($state): bool {
      return isset($state['access']['profileSpace'][$profile]) && $profile !== $state['access']['adminProfile'] && ax_holder($state, $profile) === null;
    };
    switch ($action) {
      case 'invite':
      case 'invite-member':
      case 'claim':
        if ($action === 'invite-member') {
          // Une place par lien en attente : aucun invité ne doit trouver l'espace plein.
          $waiting = count(array_filter($access['invites'], function ($invite) { return $invite['kind'] === 'member'; }));
          if (count(ax_space_profiles($state, 'main')) + $waiting >= AX_MAX_PROFILES) {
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
        $access['invites']['i' . hash('sha256', $token)] = ['exp' => time() + AX_INVITE_TTL] + ($action === 'claim' ? ['kind' => 'profile', 'profile' => $id] : ['kind' => $action === 'invite-member' ? 'member' : 'space']);
        $url = $cfg['site'] . '/__invitation/' . $token;
        return $state;
      case 'keep':
        if (!$isFree($id) || $access['profileSpace'][$id] !== 'main') $error = 'Ce profil ne peut pas être ajouté à votre compte.';
        else $access['accounts']['admin']['profiles'][] = $id;
        return $state;
      case 'revoke':
        unset($access['invites'][$id]);
        return $state;
      case 'catalog':
        if (!isset($access['spaces'][$id]) || $id === 'main') {
          $error = 'Espace inconnu.';
          return $state;
        }
        $items = [];
        foreach ((array)($body['items'] ?? []) as $item) if (is_string($item) && preg_match('/^[a-z0-9-]{1,64}$/', $item)) $items[$item] = true;
        $access['spaces'][$id]['catalog'] = ($body['full'] ?? false) === true ? 'all' : array_map('strval', array_keys($items));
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
        $profile = ax_new_profile($state, $request['space'], $request['name']);
        if ($profile === null) {
          $error = 'Cet espace a déjà 5 profils.';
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
      case 'forget-network':
        if ($me['owner']) $access['spaces'][$me['space']]['nets'] = [];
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
  if ($path === '/__rejoindre') ax_join($cfg, $https);
  if (preg_match('#^/__invitation/([a-f0-9]{48})$#', $path, $match) === 1) {
    $invite = ax_state()['access']['invites']['i' . hash('sha256', $match[1])] ?? null;
    if ($invite === null || $invite['exp'] < time()) ax_login_page($cfg, 'Cette invitation a expiré ou a déjà servi. Demandez-en une nouvelle.', 410);
    $text = $invite['kind'] === 'profile'
      ? 'Connectez-vous une fois avec Google pour retrouver votre profil, avec votre liste et vos lectures en cours.'
      : ($invite['kind'] === 'member' ? 'Connectez-vous avec Google pour créer votre profil.' : 'Connectez-vous avec Google pour créer votre espace.');
    ax_page('Vous êtes invité', "<p>{$text}</p>" . ax_google_button($match[1]));
  }
}
