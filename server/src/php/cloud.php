<?php
/**
 * AlexFlix — synchro directe, PC éteint (publié sous ap-cloud-lib.php par npm run deploy si SYNC_HEBERGEUR=true).
 *
 * L'hébergeur interroge la Freebox à distance (API Freebox OS en HTTPS), reconnaît les nouveaux fichiers via TMDB,
 * crée leurs liens de partage et complète catalog.json. Travail découpé en étapes courtes (limite de temps PHP) :
 * la page Synchronisation rappelle « step » jusqu'à la fin. Ne modifie ni ne supprime aucun fichier vidéo.
 * Reprend les règles de parser.ts, tmdb.ts, scanner.ts et store.ts : toute évolution là-bas est à reporter ici.
 * Compatible PHP 7.4+.
 */
declare(strict_types=1);

const APC_BUDGET = 12.0; // secondes de travail par étape
const APC_SOUNDS = '.AlexFlix-audio'; // dossier unique des sons sur le disque de la Freebox, masqué par le point
const APC_IGNORED = ['$recycle.bin', 'system volume information', '@eadir', '#recycle', 'lost+found', '.trash', 'sample', 'samples',
  'extras', 'featurettes', 'found.000', 'musiques', 'musique', 'photos', 'enregistrements'];
const APC_STRONG = ['2160p', '1440p', '1080p', '1080i', '720p', '576p', '480p', '360p', '4k', '8k', 'uhd',
  'hdr', 'hdr10', 'hdr10+', 'dv', 'dovi', 'sdr', 'bluray', 'blu-ray', 'bdrip', 'brrip', 'bdremux', 'remux', 'webdl', 'web-dl',
  'webrip', 'hdtv', 'hdrip', 'dvdrip', 'dvd', 'dvdscr', 'dvd5', 'dvd9', 'hdcam', 'tvrip', 'pdtv',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1', 'xvid', 'divx', 'vc1', '10bit', '10-bit', '8bit',
  'aac', 'aac2', 'ac3', 'eac3', 'dd', 'ddp', 'dd5', 'ddp5', 'dd2', 'dts', 'dts-hd', 'dtshd', 'truehd', 'atmos', 'flac', 'mp3', 'opus',
  'nf', 'amzn', 'dsnp', 'hmax', 'atvp', 'pmtp', 'hulu', 'cr'];
const APC_WEAK = ['multi', 'multi-vf', 'multi-vff', 'vff', 'vfq', 'vfi', 'vf', 'vf2', 'vo', 'vost', 'vostfr', 'subfrench', 'french',
  'truefrench', 'english', 'fr', 'en', 'proper', 'repack', 'extended', 'unrated', 'remastered', 'imax', 'uncut', 'custom',
  'integrale', 'intégrale', 'complete', 'directors', 'dc', 'theatrical', 'hybrid', 'limited', 'internal', 'dubbed',
  'light', 'mhd', 'hdlight', '4klight', 'fhd', 'hd'];
const APC_SEASON_DIR = '/^(?:saison|season|series|s)\s*0*(\d{1,2})(?:\s.*)?$/i';
const APC_GENRES = ['Adventure' => 'Aventure', 'War' => 'Guerre', 'Politics' => 'Politique', 'Kids' => 'Enfants', 'News' => 'Actualités',
  'Reality' => 'Téléréalité', 'Soap' => 'Feuilleton', 'Talk' => 'Talk-show', 'Sci-Fi' => 'Science-Fiction', 'Fantasy' => 'Fantastique'];
const APC_US_AGES = ['G' => 0, 'PG' => 10, 'PG-13' => 12, 'R' => 16, 'NC-17' => 18,
  'TV-Y' => 0, 'TV-Y7' => 7, 'TV-G' => 0, 'TV-PG' => 10, 'TV-14' => 12, 'TV-MA' => 16];
const APC_GENRE_FOLDERS = ['science fiction' => ['sf'], 'science fiction fantastique' => ['sf', 'fantastique'], 'fantastique' => ['fantastique'],
  'action aventure' => ['action', 'aventure'], 'action' => ['action'], 'aventure' => ['aventure'], 'comedie' => ['comedie'], 'drame' => ['drame'],
  'feuilleton' => ['drame'], 'mystere' => ['thriller'], 'crime' => ['thriller'], 'thriller' => ['thriller'], 'animation' => ['animation'],
  'musique' => ['dance - musique'], 'guerre' => ['histoire vraie'], 'guerre politique' => ['histoire vraie'], 'histoire' => ['histoire vraie'],
  'documentaire' => ['histoire vraie']];

/* ───────────── Texte ───────────── */

function apc_accents(): array
{
  static $map = null;
  if ($map !== null) return $map;
  $map = [];
  $marks = ["\u{0300}" => 'àèìòùÀÈÌÒÙ|aeiouAEIOU', "\u{0301}" => 'áéíóúýÁÉÍÓÚÝ|aeiouyAEIOUY', "\u{0302}" => 'âêîôûÂÊÎÔÛ|aeiouAEIOU',
    "\u{0303}" => 'ãñõÃÑÕ|anoANO', "\u{0308}" => 'äëïöüÿÄËÏÖÜŸ|aeiouyAEIOUY', "\u{0327}" => 'çÇ|cC', "\u{030A}" => 'åÅ|aA'];
  foreach ($marks as $mark => $pair) {
    [$composed, $base] = explode('|', $pair);
    foreach (preg_split('//u', $composed, -1, PREG_SPLIT_NO_EMPTY) as $i => $char) $map[$char] = $base[$i] . $mark;
  }
  return $map;
}

function apc_nfc(string $value): string
{
  if (class_exists('Normalizer')) {
    $normalized = Normalizer::normalize($value, Normalizer::FORM_C);
    return is_string($normalized) ? $normalized : $value;
  }
  return strtr($value, array_flip(apc_accents()));
}

function apc_key(string $value): string
{
  if (class_exists('Normalizer')) {
    $normalized = Normalizer::normalize($value, Normalizer::FORM_D);
    if (is_string($normalized)) $value = $normalized;
  } else {
    $value = strtr($value, apc_accents());
  }
  $value = (string)preg_replace('/[\x{0300}-\x{036f}]/u', '', $value);
  return trim((string)preg_replace('/[^a-z0-9]+/', ' ', mb_strtolower($value, 'UTF-8')));
}

function apc_file_id(string $relPath): string
{
  return substr(sha1(apc_nfc($relPath)), 0, 16);
}

function apc_now(): string
{
  return gmdate('Y-m-d\TH:i:s') . '.000Z';
}

/* ───────────── Réseau ───────────── */

/** Requêtes en parallèle. Entrée : [clé => ['url'=>…, 'method'=>…, 'headers'=>[], 'body'=>…]] ; sortie : [clé => ['status','body','errno','error']]. */
function apc_http(array $requests, int $parallel = 6, int $timeout = 20): array
{
  if (!function_exists('curl_multi_init')) throw new RuntimeException('Extension PHP cURL absente chez l’hébergeur.');
  $out = [];
  $multi = curl_multi_init();
  $active = [];
  $keys = array_keys($requests);
  $next = 0;
  do {
    while (count($active) < $parallel && $next < count($keys)) {
      $key = $keys[$next++];
      $request = $requests[$key];
      $handle = curl_init($request['url']);
      curl_setopt_array($handle, [
        CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 8, CURLOPT_TIMEOUT => $timeout, CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_CUSTOMREQUEST => $request['method'] ?? 'GET', CURLOPT_HTTPHEADER => $request['headers'] ?? [],
      ]);
      if (isset($request['body'])) curl_setopt($handle, CURLOPT_POSTFIELDS, $request['body']);
      curl_multi_add_handle($multi, $handle);
      $active[(int)$handle] = [$key, $handle];
    }
    curl_multi_exec($multi, $running);
    while ($info = curl_multi_info_read($multi)) {
      $handle = $info['handle'];
      $key = $active[(int)$handle][0];
      $out[$key] = ['status' => (int)curl_getinfo($handle, CURLINFO_RESPONSE_CODE), 'body' => (string)curl_multi_getcontent($handle),
        'errno' => (int)$info['result'], 'error' => curl_strerror((int)$info['result'])];
      unset($active[(int)$handle]);
      curl_multi_remove_handle($multi, $handle);
      curl_close($handle);
    }
    if ($active) curl_multi_select($multi, 0.2);
  } while ($active || $next < count($keys));
  curl_multi_close($multi);
  return $out;
}

/* ───────────── Freebox ───────────── */

final class ApcFreebox
{
  private $cfg;
  private $base = '';
  private $session = '';

  public function __construct(array $cfg)
  {
    $this->cfg = $cfg;
  }

  private function build(string $method, string $endpoint, $body = null): array
  {
    $headers = ['Accept: application/json'];
    if ($this->session !== '') $headers[] = 'X-Fbx-App-Auth: ' . $this->session;
    $request = ['url' => $this->base . $endpoint, 'method' => $method, 'headers' => $headers];
    if ($body !== null) {
      $request['headers'][] = 'Content-Type: application/json';
      $request['body'] = json_encode($body);
    }
    return $request;
  }

  private function read(array $response)
  {
    if ($response['errno'] !== 0) {
      $port = parse_url($this->cfg['origin'], PHP_URL_PORT) ?: 443;
      if (in_array($response['errno'], [6, 7, 28], true)) {
        throw new RuntimeException("Freebox injoignable depuis l’hébergeur (port $port) : box hors ligne, accès distant désactivé ou port bloqué par l’hébergeur.");
      }
      throw new RuntimeException('Connexion à la Freebox impossible : ' . $response['error']);
    }
    $data = json_decode($response['body'], true);
    if (!is_array($data)) throw new RuntimeException('Réponse Freebox illisible (HTTP ' . $response['status'] . ').');
    if (empty($data['success'])) {
      if (($data['error_code'] ?? '') === 'invalid_token') throw new RuntimeException('Autorisation Freebox révoquée : relancez deploy.bat sur le PC.');
      throw new RuntimeException('Freebox ' . ($data['error_code'] ?? $response['status']) . ' : ' . ($data['msg'] ?? 'erreur inconnue'));
    }
    return $data['result'] ?? null;
  }

  private function call(string $method, string $endpoint, $body = null)
  {
    return $this->read(apc_http([$this->build($method, $endpoint, $body)])[0]);
  }

  public function open(): void
  {
    $response = apc_http([['url' => $this->cfg['origin'] . '/api_version']])[0];
    $info = json_decode($response['body'], true);
    if ($response['errno'] !== 0) $this->read($response);
    if (!is_array($info) || empty($info['api_version'])) throw new RuntimeException('API Freebox indisponible à distance (HTTP ' . $response['status'] . ').');
    $this->base = $this->cfg['origin'] . ($info['api_base_url'] ?? '/api/') . 'v' . (int)$info['api_version'];
    $login = $this->call('GET', '/login/');
    $session = $this->call('POST', '/login/session/', [
      'app_id' => $this->cfg['app_id'], 'password' => hash_hmac('sha1', (string)$login['challenge'], $this->cfg['app_token'])]);
    $this->session = (string)$session['session_token'];
    if (empty($session['permissions']['explorer'])) throw new RuntimeException('Permission « gestionnaire de fichiers » manquante pour AlexFlix sur la Freebox.');
  }

  public function close(): void
  {
    if ($this->session === '') return;
    try {
      $this->call('POST', '/login/logout/');
    } catch (Throwable $error) {
      // session fermée d'elle-même
    }
    $this->session = '';
  }

  /** Contenu de plusieurs dossiers : [[rel => entrées], [rel => erreur]]. Les lectures ratées sont reprises 3 fois, de moins en moins vite. */
  private function listDirs(array $level): array
  {
    $lists = [];
    $errors = [];
    foreach ([6, 3, 1, 1] as $attempt => $parallel) {
      if ($attempt > 0) {
        usleep(400000 * $attempt);
        if (strpos(implode(' ', $errors), 'auth_required') !== false) {
          $this->session = '';
          $this->open();
        }
      }
      $errors = [];
      $requests = [];
      foreach ($level as $rel => $path) $requests[$rel] = $this->build('GET', '/fs/ls/' . rawurlencode($path) . '?removeHidden=1&countSubFolder=0');
      foreach (apc_http($requests, $parallel, 10) as $rel => $response) {
        try {
          $entries = $this->read($response);
          $lists[$rel] = ($entries['entries'] ?? $entries) ?: [];
          unset($level[$rel]);
        } catch (Throwable $error) {
          $errors[$rel] = $error->getMessage();
        }
      }
      if (!$level) break;
    }
    return [$lists, $errors];
  }

  /** Toutes les vidéos du dossier : ['files' => [id => ['relPath','size']], 'complete' => bool, 'errors' => [dossier => cause]]. */
  public function walk(): array
  {
    $files = [];
    $failed = [];
    $level = ['' => base64_encode($this->cfg['media_root'])];
    while ($level) {
      [$lists, $errors] = $this->listDirs($level);
      if (isset($errors[''])) throw new RuntimeException('Dossier des films illisible (disque débranché ?) : ' . $errors['']);
      $failed += $errors;
      $level = [];
      foreach ($lists as $rel => $entries) {
        $rel = (string)$rel;
        foreach ($entries as $entry) {
          $name = (string)$entry['name'];
          $lower = mb_strtolower($name, 'UTF-8');
          if ($name === '' || $name[0] === '.' || !empty($entry['hidden'])) continue;
          if (in_array($lower, APC_IGNORED, true) || in_array($lower, $this->cfg['exclude'], true)) continue;
          $relPath = $rel === '' ? $name : "$rel/$name";
          if ($entry['type'] === 'dir') {
            $level[$relPath] = !empty($entry['path']) ? $entry['path'] : base64_encode($this->cfg['media_root'] . '/' . $relPath);
            continue;
          }
          $ext = apc_ext($name);
          if (!in_array($ext, $this->cfg['extensions'], true) || preg_match('/(^|[\s._-])sample([\s._-]|$)/i', $name)) continue;
          $files[apc_file_id($relPath)] = ['relPath' => $relPath, 'size' => (int)($entry['size'] ?? 0)];
        }
      }
    }
    return ['files' => $files, 'complete' => !$failed, 'errors' => $failed];
  }

  /** Liens existants loin de leur expiration (30 jours, ou un quart de leur durée ; même règle dans deploy-cli.ts) : [chemin base64 => token]. */
  public function links(): array
  {
    $result = $this->call('GET', '/share_link/');
    $margin = max(1, min(30, intdiv($this->cfg['link_days'], 4))) * 86400;
    $out = [];
    foreach (($result['entries'] ?? $result) ?: [] as $link) {
      $expire = (int)($link['expire'] ?? 0);
      if ($expire === 0 || $expire > time() + $margin) $out[(string)$link['path']] = (string)$link['token'];
    }
    return $out;
  }

  /** Crée des liens un par un ([clé => chemin base64] → [clé => token]) : des créations simultanées font planter l'API de la Freebox. */
  public function createLinks(array $paths): array
  {
    $expire = $this->cfg['link_days'] > 0 ? time() + $this->cfg['link_days'] * 86400 : 0;
    $out = [];
    foreach ($paths as $key => $path) {
      for ($attempt = 1; $attempt <= 3 && !isset($out[$key]); $attempt++) {
        try {
          $out[$key] = (string)$this->call('POST', '/share_link/', ['path' => $path, 'expire' => $expire, 'fullurl' => ''])['token'];
        } catch (Throwable $error) {
          usleep(700000 * $attempt);
          if (strpos($error->getMessage(), 'auth_required') === false) continue;
          try {
            $this->session = '';
            $this->open();
          } catch (Throwable $offline) {
            // nouvel essai, puis à la prochaine synchro
          }
        }
      }
    }
    return $out;
  }

  /** Sons présents dans .AlexFlix-audio : [nom => taille]. */
  public function sounds(): array
  {
    [$lists, $errors] = $this->listDirs(['sons' => base64_encode($this->cfg['media_root'] . '/' . APC_SOUNDS)]);
    if ($errors) throw new RuntimeException('Dossier des sons illisible : ' . reset($errors));
    $out = [];
    foreach ($lists['sons'] as $entry) if ($entry['type'] !== 'dir') $out[(string)$entry['name']] = (int)($entry['size'] ?? 0);
    return $out;
  }

  /** Dépose un son dans .AlexFlix-audio (API WebSocket /ws/upload : chaque bloc est acquitté avant le suivant). */
  public function uploadSound(string $local, string $name): void
  {
    $url = parse_url($this->base);
    $host = $url['host'];
    $port = $url['port'] ?? 443;
    $socket = @stream_socket_client("ssl://$host:$port", $errno, $message, 10);
    $file = fopen($local, 'rb');
    if ($socket === false || $file === false) throw new RuntimeException("Envoi vers la Freebox impossible : $message");
    try {
      stream_set_timeout($socket, 30);
      fwrite($socket, "GET {$url['path']}/ws/upload HTTP/1.1\r\nHost: $host:$port\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        . 'Sec-WebSocket-Key: ' . base64_encode(random_bytes(16)) . "\r\nSec-WebSocket-Version: 13\r\nX-Fbx-App-Auth: {$this->session}\r\n\r\n");
      $status = (string)fgets($socket);
      while (($line = fgets($socket)) !== false && trim($line) !== '');
      if (strpos($status, ' 101') === false) throw new RuntimeException('Envoi refusé par la Freebox (' . trim($status) . ').');
      $this->frame($socket, 1, json_encode(['action' => 'upload_start', 'request_id' => 1, 'size' => filesize($local),
        'dirname' => base64_encode($this->cfg['media_root'] . '/' . APC_SOUNDS), 'filename' => $name, 'force' => 'overwrite']));
      $this->reply($socket);
      while (($chunk = (string)fread($file, 1048576)) !== '') {
        $this->frame($socket, 2, $chunk);
        $this->reply($socket);
      }
      $this->frame($socket, 1, json_encode(['action' => 'upload_finalize', 'request_id' => 1]));
      $this->reply($socket);
    } finally {
      fclose($file);
      fclose($socket);
    }
  }

  private function frame($socket, int $opcode, string $data): void
  {
    $length = strlen($data);
    $mask = random_bytes(4);
    $out = chr(0x80 | $opcode) . ($length < 126 ? chr(0x80 | $length) : ($length < 65536 ? chr(0xFE) . pack('n', $length) : chr(0xFF) . pack('J', $length)))
      . $mask . ($data ^ str_repeat($mask, intdiv($length, 4) + 1));
    for ($sent = 0; $sent < strlen($out); $sent += $count) {
      $count = fwrite($socket, $sent === 0 ? $out : substr($out, $sent));
      if (!$count) throw new RuntimeException('Connexion à la Freebox coupée pendant l’envoi du son.');
    }
  }

  private function bytes($socket, int $length): string
  {
    $data = '';
    while (strlen($data) < $length) {
      $part = fread($socket, $length - strlen($data));
      if ($part === false || $part === '') throw new RuntimeException('La Freebox ne répond plus pendant l’envoi du son.');
      $data .= $part;
    }
    return $data;
  }

  private function reply($socket): void
  {
    for (;;) {
      $head = $this->bytes($socket, 2);
      $length = ord($head[1]) & 127;
      if ($length === 126) $length = unpack('n', $this->bytes($socket, 2))[1];
      elseif ($length === 127) $length = unpack('J', $this->bytes($socket, 8))[1];
      $data = $length > 0 ? $this->bytes($socket, $length) : '';
      $opcode = ord($head[0]) & 15;
      if ($opcode === 9) $this->frame($socket, 10, $data);
      if ($opcode === 8) throw new RuntimeException('La Freebox a interrompu l’envoi du son.');
      if ($opcode !== 1) continue;
      $message = (array)json_decode($data, true);
      if (empty($message['success'])) throw new RuntimeException('Freebox ' . ($message['error_code'] ?? '') . ' : ' . ($message['msg'] ?? 'envoi du son refusé'));
      return;
    }
  }

  public function linkUrl(string $relPath, array $links): string
  {
    $path = base64_encode($this->cfg['media_root'] . '/' . $relPath);
    $token = $links[$path] ?? null;
    if ($token === null) {
      $expire = $this->cfg['link_days'] > 0 ? time() + $this->cfg['link_days'] * 86400 : 0;
      $token = (string)$this->call('POST', '/share_link/', ['path' => $path, 'expire' => $expire, 'fullurl' => ''])['token'];
    }
    return $this->cfg['origin'] . '/share/' . $token . '/' . rawurlencode(basename($relPath));
  }
}

/* ───────────── Nom de fichier → titre (parser.ts) ───────────── */

function apc_ext(string $name): string
{
  $dot = strrpos($name, '.');
  return $dot === false || $dot === 0 ? '' : strtolower(substr($name, $dot));
}

function apc_in(array $set, string $token): bool
{
  return in_array($token, $set, true) || in_array(explode('-', $token)[0], $set, true);
}

function apc_clean_title(string $raw): array
{
  $value = apc_nfc($raw);
  $value = preg_replace('/\[[^\]]*\]|\{[^}]*\}/', ' ', $value);
  $value = preg_replace('/\((\d{4})\)/', ' $1 ', $value);
  $value = preg_replace('/\([^)]*\)/', ' ', $value);
  $value = preg_replace('/\b([hx])[ .]?(26[45])\b/i', '$1$2', $value);
  $value = preg_replace('/[._]+/', ' ', $value);
  $value = preg_replace('/\s[-–—]+\s/u', ' ', $value);
  $tokens = [];
  foreach (preg_split('/\s+/u', $value) as $token) {
    $token = preg_replace('/^[-–—,;:]+|[-–—,;:]+$/u', '', $token);
    if ($token !== '') $tokens[] = $token;
  }
  $lower = array_map(function ($token) { return mb_strtolower($token, 'UTF-8'); }, $tokens);
  $count = count($tokens);
  $strong = $count;
  for ($i = 1; $i < $count; $i++) if (apc_in(APC_STRONG, $lower[$i])) { $strong = $i; break; }
  $yearIndex = -1;
  for ($i = 1; $i < $strong; $i++) if (preg_match('/^(19\d{2}|20\d{2})$/', $tokens[$i]) && (int)$tokens[$i] <= (int)date('Y') + 1) $yearIndex = $i;
  $cut = $strong;
  if ($yearIndex >= 0) $cut = $yearIndex;
  else for ($i = 1; $i < $strong; $i++) if (apc_in(APC_WEAK, $lower[$i])) { $cut = $i; break; }
  $title = array_slice($tokens, 0, $cut);
  while (count($title) > 1 && apc_in(APC_WEAK, mb_strtolower(end($title), 'UTF-8'))) array_pop($title);
  if (count($title) > 1 && end($title) === '1') array_pop($title);
  $text = trim(implode(' ', $title));
  return ['title' => $text !== '' ? $text : trim(implode(' ', $tokens)), 'year' => $yearIndex >= 0 ? (int)$tokens[$yearIndex] : null];
}

function apc_spaced(string $value): string
{
  return trim((string)preg_replace('/[._]+/', ' ', $value));
}

function apc_parse(string $relPath, string $moviesDir, string $seriesDir): array
{
  $parts = explode('/', $relPath);
  $fileName = end($parts);
  $base = substr($fileName, 0, strlen($fileName) - strlen(apc_ext($fileName)));
  $spaced = apc_spaced($base);
  $top = count($parts) > 1 ? apc_key($parts[0]) : '';
  $inSeries = $top !== '' && $top === apc_key($seriesDir);
  $inMovies = $top !== '' && $top === apc_key($moviesDir);
  $dirs = array_slice($parts, $inSeries || $inMovies ? 1 : 0, -1);
  $se = preg_match('/\bS(\d{1,2})\s?(?:E|É|é)(\d{1,3})/i', $spaced, $found, PREG_OFFSET_CAPTURE)
    || preg_match('/\b(\d{1,2})x(\d{2,3})\b/i', $spaced, $found, PREG_OFFSET_CAPTURE) ? $found : null;
  $seasonDir = null;
  $showDirs = [];
  foreach ($dirs as $dir) {
    if (preg_match(APC_SEASON_DIR, apc_spaced($dir), $match)) $seasonDir = $seasonDir ?? (int)$match[1];
    else $showDirs[] = $dir;
  }

  if ($se || $inSeries || ($seasonDir !== null && !$inMovies)) {
    $season = $se ? (int)$se[1][0] : $seasonDir;
    $episode = $se ? (int)$se[2][0] : null;
    if ($episode === null && (preg_match('/\b(?:e|ep|episode|épisode)\s?(\d{1,3})\b/i', $spaced, $match) || preg_match('/^(\d{1,3})(?:\s|-|$)/', $spaced, $match))) {
      $episode = (int)$match[1];
    }
    if ($inSeries && $showDirs) $source = $showDirs[0];
    elseif ($se && $se[0][1] > 0) $source = substr($spaced, 0, $se[0][1]);
    elseif ($showDirs) $source = end($showDirs);
    else $source = $spaced;
    $clean = apc_clean_title($source);
    $title = $clean['title'] !== '' ? $clean['title'] : (apc_clean_title($spaced)['title'] ?: $base);
    return ['type' => 'tv', 'title' => $title, 'year' => $clean['year'], 'season' => $episode !== null ? ($season ?? 1) : $season, 'episode' => $episode];
  }

  $inSaga = count($dirs) >= ($inMovies ? 1 : 2);
  $own = apc_clean_title($inSaga ? (string)preg_replace('/^\d{1,2}[\s._-]+(?=\D)/', '', $base) : $base);
  if ($dirs && $own['year'] === null) {
    $parent = apc_clean_title(end($dirs));
    if ($parent['year'] !== null) return ['type' => 'movie', 'title' => $parent['title'], 'year' => $parent['year'], 'season' => null, 'episode' => null];
  }
  return ['type' => 'movie', 'title' => $own['title'] !== '' ? $own['title'] : $base, 'year' => $own['year'], 'season' => null, 'episode' => null];
}

/* ───────────── TMDB (tmdb.ts, metadata.ts, ages.ts) ───────────── */

function apc_tmdb(array $cfg, string $endpoint, array $params = []): array
{
  $headers = ['Accept: application/json'];
  if (strpos($cfg['tmdb_key'], 'eyJ') === 0) $headers[] = 'Authorization: Bearer ' . $cfg['tmdb_key'];
  else $params['api_key'] = $cfg['tmdb_key'];
  $params += ['language' => $cfg['tmdb_language']];
  $url = $cfg['tmdb_api'] . $endpoint . '?' . http_build_query(array_filter($params, function ($value) { return $value !== null && $value !== ''; }));
  for ($attempt = 0; ; $attempt++) {
    $response = apc_http([['url' => $url, 'headers' => $headers]], 1, 15)[0];
    $retry = $response['errno'] !== 0 || $response['status'] === 429 || $response['status'] >= 500;
    if ($retry && $attempt < 2) {
      sleep(1);
      continue;
    }
    $data = json_decode($response['body'], true);
    if ($response['status'] !== 200 || !is_array($data)) throw new RuntimeException('TMDB indisponible (' . ($response['status'] ?: $response['error']) . ')');
    return $data;
  }
}

function apc_result_names(array $result): array
{
  $names = [];
  foreach (['title', 'name', 'original_title', 'original_name'] as $field) if (!empty($result[$field])) $names[] = apc_key($result[$field]);
  return $names;
}

function apc_result_year(array $result): int
{
  return (int)substr((string)($result['release_date'] ?? $result['first_air_date'] ?? ''), 0, 4);
}

function apc_search(array $cfg, string $type, string $title, ?int $year): ?int
{
  $attempts = [];
  $add = function (string $query, ?int $attemptYear, bool $strict) use (&$attempts): void {
    $query = trim((string)preg_replace('/\s+/', ' ', $query));
    $key = apc_key($query) . '|' . $attemptYear;
    if (mb_strlen($query, 'UTF-8') >= 2 && !isset($attempts[$key])) $attempts[$key] = [$query, $attemptYear, $strict];
  };
  // « Thor 1 (2011) » : le premier film d'une saga ne porte pas de numéro chez TMDB.
  $unnumbered = (string)preg_replace('/\s+1$/', '', $title);
  if ($year && $unnumbered !== $title) $add($unnumbered, $year, true);
  if ($year) {
    $add($title, $year, false);
    $add("$title $year", null, false);
  }
  $add($title, null, false);
  $bare = trim((string)preg_replace('/\s+/', ' ', (string)preg_replace('/\b\d{1,4}\b/', ' ', $title)));
  if ($bare !== '' && $bare !== $title) {
    if ($year) $add($bare, $year, false);
    $add($bare, null, true);
  }
  $words = array_values(array_filter(explode(' ', $bare !== '' ? $bare : $title), 'strlen'));
  for ($length = count($words) - 1; $length >= 2; $length--) {
    $prefix = implode(' ', array_slice($words, 0, $length));
    if ($year) $add($prefix, $year, true);
    elseif ($length >= 3) $add($prefix, null, true);
  }
  if ($year && $words && mb_strlen($words[0], 'UTF-8') >= 6) $add($words[0], $year, true);

  foreach (array_slice($attempts, 0, 12) as [$query, $attemptYear, $strict]) {
    $data = apc_tmdb($cfg, $type === 'movie' ? '/search/movie' : '/search/tv',
      ['query' => $query, ($type === 'movie' ? 'year' : 'first_air_date_year') => $attemptYear, 'include_adult' => 'false']);
    $target = apc_key($query);
    $candidates = [];
    foreach ($data['results'] ?? [] as $result) {
      $resultYear = apc_result_year($result);
      if ($year && $type === 'movie' && $resultYear && abs($resultYear - $year) > 1) continue;
      if ($strict && $attemptYear && $resultYear !== $attemptYear) continue;
      if ($strict) {
        $ok = false;
        foreach (apc_result_names($result) as $name) {
          if (strpos($name, $target) !== false || (substr_count($name, ' ') >= 1 && strpos($target, $name) !== false)) $ok = true;
        }
        if (!$ok) continue;
      }
      $candidates[] = $result;
    }
    $best = null;
    $bestScore = -INF;
    foreach (array_slice($candidates, 0, 8) as $index => $result) {
      // Le nombre de votes évite qu'un making-of ou un homonyme confidentiel passe devant le vrai film.
      $score = -$index * 0.5 + min(($result['popularity'] ?? 0) / 50, 3) + log10(1 + ($result['vote_count'] ?? 0)) * 1.5;
      if (in_array($target, apc_result_names($result), true)) $score += 10;
      $gap = $year ? abs(apc_result_year($result) - $year) : 9;
      $score += $gap === 0 ? 5 : ($gap === 1 ? 2 : 0);
      if ($score > $bestScore) {
        $bestScore = $score;
        $best = (int)$result['id'];
      }
    }
    if ($best !== null) return $best;
  }
  return null;
}

/** Télécharge les affiches manquantes dans /images/ : [nom sans extension => [taille, chemin TMDB]] → [nom => fichier|null]. */
function apc_images(array $cfg, array $wanted): array
{
  $dir = __DIR__ . '/images';
  if (!is_dir($dir)) @mkdir($dir, 0755, true);
  $out = [];
  $requests = [];
  foreach ($wanted as $name => [$size, $path]) {
    $out[$name] = null;
    if (!$path) continue;
    if (is_file("$dir/$name.jpg")) $out[$name] = "$name.jpg";
    else $requests[$name] = ['url' => $cfg['tmdb_images'] . "/$size$path"];
  }
  foreach (apc_http($requests, 8, 30) as $name => $response) {
    if ($response['status'] !== 200 || strncmp($response['body'], "\xFF\xD8", 2) !== 0) continue;
    if (@file_put_contents("$dir/$name.jpg", $response['body'], LOCK_EX) !== false) $out[$name] = "$name.jpg";
  }
  return $out;
}

function apc_genres(array $cfg, array $genres): array
{
  $french = stripos($cfg['tmdb_language'], 'fr') === 0;
  $out = [];
  foreach ($genres as $genre) {
    foreach (preg_split('/\s*&\s*/', (string)$genre['name']) as $part) {
      $part = trim($part);
      if ($french) $part = APC_GENRES[$part] ?? $part;
      if ($part !== '' && !in_array($part, $out, true)) $out[] = $part;
    }
  }
  return $out;
}

function apc_trailer(array $videos): ?string
{
  $rules = [['Trailer', true, true], ['Trailer', true, false], ['Trailer', false, true], ['Trailer', false, false], ['Teaser', false, false]];
  foreach ($rules as [$type, $french, $official]) {
    foreach ($videos as $video) {
      if (($video['site'] ?? '') !== 'YouTube' || ($video['type'] ?? '') !== $type) continue;
      if (($french && ($video['iso_639_1'] ?? '') !== 'fr') || ($official && empty($video['official']))) continue;
      return (string)$video['key'];
    }
  }
  return null;
}

function apc_french_age(string $label): ?int
{
  $label = mb_strtoupper(trim($label), 'UTF-8');
  if (in_array($label, ['U', 'TP', 'TOUS PUBLICS', 'ALL', '0'], true)) return 0;
  $digits = preg_replace('/\D/', '', $label);
  return $digits === '' ? null : (int)$digits;
}

/** Pays consultés quand ni la France ni les États-Unis n'ont classé le titre. */
const APC_OTHER_COUNTRIES = ['DE', 'ES', 'GB', 'NL', 'CH', 'SE'];

/** [âge conseillé (France, sinon États-Unis, sinon pays voisins), âge américain converti] — sert au profil Enfants ; null = inconnu. */
function apc_ages(array $cfg, string $type, int $tmdbId): array
{
  $labels = array_fill_keys(array_merge(['FR', 'US'], APC_OTHER_COUNTRIES), []);
  $data = apc_tmdb($cfg, $type === 'movie' ? "/movie/$tmdbId/release_dates" : "/tv/$tmdbId/content_ratings");
  foreach ($data['results'] ?? [] as $entry) {
    $country = $entry['iso_3166_1'] ?? '';
    if (!isset($labels[$country])) continue;
    $labels[$country] = $type === 'movie' ? array_column($entry['release_dates'] ?? [], 'certification') : [(string)($entry['rating'] ?? '')];
  }
  $keep = function ($age) { return $age !== null; };
  $strictest = function (array $list) use ($keep) {
    $known = array_filter(array_map('apc_french_age', $list), $keep);
    return $known ? max($known) : null;
  };
  $us = array_filter(array_map(function ($label) { return APC_US_AGES[$label] ?? null; }, $labels['US']), $keep);
  $us = $us ? max($us) : null;
  $others = array_merge(...array_map(function ($country) use ($labels) { return $labels[$country]; }, APC_OTHER_COUNTRIES));
  return [$strictest($labels['FR']) ?? $us ?? $strictest($others), $us];
}

function apc_new_item(array $cfg, string $itemId, array $parsed, ?int $tmdbId): stdClass
{
  $type = $parsed['type'];
  $item = ['id' => $itemId, 'type' => $type, 'tmdbId' => $tmdbId, 'title' => $parsed['title'], 'originalTitle' => $parsed['title'], 'year' => $parsed['year'],
    'overview' => '', 'tagline' => '', 'poster' => null, 'backdrop' => null, 'rating' => 0, 'voteCount' => 0, 'runtime' => null, 'genres' => [],
    'keywords' => [], 'cast' => [], 'directors' => [], 'trailer' => null, 'updatedAt' => apc_now()];
  $ages = [null, null];
  if ($tmdbId !== null) {
    $movie = $type === 'movie';
    $data = apc_tmdb($cfg, "/$type/$tmdbId", ['append_to_response' => ($movie ? 'credits' : 'aggregate_credits') . ',keywords,videos', 'include_video_language' => 'fr,en,null']);
    $ages = apc_ages($cfg, $type, $tmdbId);
    $overview = (string)($data['overview'] ?? '');
    if ($overview === '') {
      try {
        $overview = (string)(apc_tmdb($cfg, "/$type/$tmdbId", ['language' => 'en-US'])['overview'] ?? '');
      } catch (Throwable $error) {
        // le film est ajouté sans résumé
      }
    }
    $images = apc_images($cfg, ["$itemId-poster" => ['w500', $data['poster_path'] ?? null], "$itemId-backdrop" => ['w1280', $data['backdrop_path'] ?? null]]);
    $year = (int)substr((string)($data[$movie ? 'release_date' : 'first_air_date'] ?? ''), 0, 4);
    $directors = $movie
      ? array_filter($data['credits']['crew'] ?? [], function ($person) { return ($person['job'] ?? '') === 'Director'; })
      : ($data['created_by'] ?? []);
    $runtime = $movie ? ($data['runtime'] ?? null) : ($data['episode_run_time'][0] ?? $data['last_episode_to_air']['runtime'] ?? null);
    $item = array_merge($item, [
      'title' => (string)$data[$movie ? 'title' : 'name'], 'originalTitle' => (string)$data[$movie ? 'original_title' : 'original_name'],
      'year' => $year > 1800 ? $year : null, 'overview' => $overview, 'tagline' => (string)($data['tagline'] ?? ''),
      'poster' => $images["$itemId-poster"], 'backdrop' => $images["$itemId-backdrop"],
      'rating' => round((float)($data['vote_average'] ?? 0), 1), 'voteCount' => (int)($data['vote_count'] ?? 0), 'runtime' => $runtime ?: null,
      'genres' => apc_genres($cfg, $data['genres'] ?? []),
      'keywords' => array_slice(array_column($data['keywords'][$movie ? 'keywords' : 'results'] ?? [], 'name'), 0, 15),
      'cast' => array_slice(array_column($data[$movie ? 'credits' : 'aggregate_credits']['cast'] ?? [], 'name'), 0, 12),
      'directors' => array_slice(array_column($directors, 'name'), 0, 3), 'trailer' => apc_trailer($data['videos']['results'] ?? []),
    ]);
  }
  return (object)($item + ['seasons' => new stdClass(), 'addedAt' => '', 'categories' => [], 'collections' => [],
    'age' => $ages[0], 'ageUs' => $ages[1], 'files' => []]);
}

function apc_season(array $cfg, stdClass $item, int $season): stdClass
{
  $data = apc_tmdb($cfg, "/tv/{$item->tmdbId}/season/$season");
  $wanted = ["{$item->id}-season$season" => ['w500', $data['poster_path'] ?? null]];
  foreach ($data['episodes'] ?? [] as $episode) $wanted["{$item->id}-s{$season}e{$episode['episode_number']}"] = ['w300', $episode['still_path'] ?? null];
  $images = apc_images($cfg, $wanted);
  $episodes = new stdClass();
  foreach ($data['episodes'] ?? [] as $episode) {
    $number = (string)$episode['episode_number'];
    $episodes->{$number} = ['name' => (string)$episode['name'], 'overview' => (string)($episode['overview'] ?? ''),
      'still' => $images["{$item->id}-s{$season}e$number"], 'airDate' => $episode['air_date'] ?? null, 'runtime' => $episode['runtime'] ?? null];
  }
  return (object)['name' => (string)$data['name'], 'overview' => (string)($data['overview'] ?? ''), 'poster' => $images["{$item->id}-season$season"], 'episodes' => $episodes];
}

/* ───────────── Catégories et sagas (store.ts) ───────────── */

function apc_pretty(string $name): string
{
  $emoji = '/[\x{A9}\x{AE}\x{203C}\x{2049}\x{2122}\x{2139}\x{2194}-\x{2199}\x{21A9}\x{21AA}\x{231A}-\x{23FF}\x{25AA}-\x{25FE}\x{2600}-\x{27BF}\x{2934}\x{2935}\x{2B05}-\x{2B55}\x{1F000}-\x{1FAFF}\x{FE0F}]/u';
  $clean = trim((string)preg_replace('/\s+/u', ' ', (string)preg_replace($emoji, '', $name)));
  if (mb_strlen($clean, 'UTF-8') <= 3) return mb_strtoupper($clean, 'UTF-8');
  if ($clean !== mb_strtoupper($clean, 'UTF-8')) return $clean;
  $lower = mb_strtolower($clean, 'UTF-8');
  return mb_strtoupper(mb_substr($lower, 0, 1, 'UTF-8'), 'UTF-8') . mb_substr($lower, 1, null, 'UTF-8');
}

function apc_top(string $relPath, string $moviesDir): ?string
{
  $parts = explode('/', $relPath);
  if (count($parts) < 2) return null;
  return apc_key($parts[0]) === apc_key($moviesDir) && count($parts) > 2 ? $parts[1] : $parts[0];
}

function apc_collection(string $relPath, string $moviesDir): string
{
  $parts = array_slice(explode('/', $relPath), 0, -1);
  if ($parts && apc_key($parts[0]) === apc_key($moviesDir)) array_shift($parts);
  $small = ['a', 'à', 'au', 'aux', 'de', 'des', 'du', 'et', 'la', 'le', 'les', 'l', 'd', 'and', 'of', 'the', 'en'];
  $names = [];
  foreach (array_slice($parts, 1) as $part) {
    if (preg_match('/^(saison|season|s)\s*\d+$/i', trim($part))) continue;
    $clean = trim((string)preg_replace('/\s+/u', ' ', (string)preg_replace('/^\s*\d+\s*[-–.]\s*/u', '', $part)));
    if ($clean !== '' && $clean === mb_strtoupper($clean, 'UTF-8')) {
      $clean = preg_replace_callback('/[\p{L}\p{N}]+(?:[\'’][\p{L}\p{N}]+)*/u', function ($match) use ($small) {
        [$word, $offset] = $match[0];
        if (in_array($word, ['dc', 'dceu', 'mcu', 'sf', 'usa', 'fbi', 'cia'], true)) return strtoupper($word);
        if ($offset > 0 && in_array($word, $small, true)) return $word;
        return mb_strtoupper(mb_substr($word, 0, 1, 'UTF-8'), 'UTF-8') . mb_substr($word, 1, null, 'UTF-8');
      }, mb_strtolower($clean, 'UTF-8'), -1, $count, PREG_OFFSET_CAPTURE);
    }
    if ($clean !== '') $names[] = $clean;
  }
  return implode(' · ', $names);
}

/** [catégorie, saga] d'un fichier ; $folders = dossiers de premier niveau contenant au moins un film. */
function apc_place(array $cfg, string $relPath, stdClass $item, array $folders): array
{
  $top = apc_top($relPath, $cfg['movies_dir']);
  if ($top === null) return ['Nouveautés', ''];
  $series = apc_key($top) === apc_key($cfg['series_dir']);
  if ($item->type === 'tv' && !in_array($top, $folders, true)) {
    $byKey = [];
    foreach ($folders as $folder) $byKey[apc_key($folder)] = $folder;
    $inferred = null;
    $keywords = implode(' | ', $item->keywords);
    foreach ([['/marvel cinematic universe|based on marvel comics/i', 'Marvel · Séries'], ['/dc universe|dc extended universe|based on dc comics/i', 'DC Comics · Séries']] as [$test, $name]) {
      if ($inferred === null && isset($byKey['fantastique']) && preg_match($test, $keywords)) $inferred = [apc_pretty($byKey['fantastique']), $name];
    }
    foreach ($item->genres as $genre) {
      foreach (APC_GENRE_FOLDERS[apc_key($genre)] ?? [$genre] as $target) {
        if ($inferred === null && isset($byKey[apc_key($target)])) $inferred = [apc_pretty($byKey[apc_key($target)]), ''];
      }
    }
    return [$series ? 'Autres séries' : ($inferred[0] ?? 'Autres séries'), $inferred[1] ?? ''];
  }
  return [$series ? 'Autres séries' : apc_pretty($top), apc_collection($relPath, $cfg['movies_dir'])];
}

/* ───────────── Synchro par étapes ───────────── */

function apc_read_json(string $name, $fallback, bool $assoc = true)
{
  $raw = @file_get_contents(__DIR__ . '/' . $name);
  $data = $raw !== false ? json_decode($raw, $assoc) : null;
  return $data ?? $fallback;
}

function apc_write_json(string $name, $data): void
{
  $json = json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
  $target = __DIR__ . '/' . $name;
  $tmp = __DIR__ . '/.ap-tmp-' . bin2hex(random_bytes(4));
  if ($json === false || @file_put_contents($tmp, $json) !== strlen($json) || !@rename($tmp, $target)) {
    @unlink($tmp);
    throw new RuntimeException("Écriture de $name impossible chez l’hébergeur (droits ou espace disque).");
  }
}

function apc_catalog(): stdClass
{
  $catalog = apc_read_json('catalog.json', null, false);
  if (!$catalog instanceof stdClass || !is_array($catalog->items ?? null)) throw new RuntimeException('Catalogue du site absent ou illisible : relancez deploy.bat sur le PC.');
  return $catalog;
}

/** Liens du catalogue bientôt expirés ou disparus : [[id du fichier, champ, chemin base64]]. */
function apc_expiring(array $cfg, array $files, array $valid): array
{
  $tokens = array_flip($valid);
  $out = [];
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      if (!isset($files[$file->id])) continue;
      foreach (['downloadUrl' => $files[$file->id]['relPath'], 'audioUrl' => ''] as $field => $relPath) {
        if (!preg_match('#^https://[^/]+/share/([^/]+)/([^/]+)$#', (string)($file->{$field} ?? ''), $match) || isset($tokens[$match[1]])) continue;
        if ($field === 'audioUrl') $relPath = APC_SOUNDS . '/' . rawurldecode($match[2]); // un film renommé garde l'ancien nom de son
        $out[] = [$file->id, $field, base64_encode($cfg['media_root'] . '/' . $relPath)];
      }
    }
  }
  return $out;
}

/** Vidéos dont le son a disparu de la Freebox : lien retiré, le site le refera. Garde-fou : une liste douteuse ne change rien. */
function apc_lost_sounds(array $sounds): array
{
  $lost = [];
  $total = 0;
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      if (strpos((string)($file->audioUrl ?? ''), '/share/') === false) continue;
      $total++;
      if (!isset($sounds[rawurldecode(basename($file->audioUrl))])) $lost[] = $file->id;
    }
  }
  return count($lost) > $total * 0.2 ? [] : $lost;
}

/** Remplace une partie des liens expirants dans le catalogue ; rend le nombre de liens changés. */
function apc_renew(array $cfg, ApcFreebox $freebox, stdClass $catalog, array &$state, array $valid, float $deadline): int
{
  $changed = 0;
  while ($state['renew'] && microtime(true) < $deadline) {
    $batch = array_splice($state['renew'], 0, 10);
    $missing = [];
    foreach ($batch as $index => [, , $path]) if (!isset($valid[$path])) $missing[$index] = $path;
    $created = $freebox->createLinks($missing);
    $tokens = [];
    foreach ($batch as $index => [$id, $field, $path]) {
      $token = $valid[$path] ?? $created[$index] ?? null;
      if ($token !== null) $tokens[$id][$field] = $token;
      else $state['notRenewed'] = ($state['notRenewed'] ?? 0) + 1;
    }
    foreach ($catalog->items as $item) {
      foreach ($item->files as $file) {
        foreach ($tokens[$file->id] ?? [] as $field => $token) {
          $file->{$field} = $cfg['origin'] . '/share/' . $token . '/' . basename((string)$file->{$field});
          $changed++;
        }
      }
    }
  }
  return $changed;
}

/** Compare le disque au catalogue publié. */
function apc_compare(array $cfg, ApcFreebox $freebox): array
{
  $walk = $freebox->walk();
  $known = [];
  $folders = [];
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      $known[$file->id] = $file->name;
      $found = $walk['files'][$file->id] ?? null;
      $top = $found && $item->type === 'movie' ? apc_top($found['relPath'], $cfg['movies_dir']) : null;
      if ($top !== null) $folders[$top] = true;
    }
  }
  $total = count($known);
  if (!$walk['complete'] && count($walk['files']) < $total * 0.8) {
    throw new RuntimeException(count($walk['errors']) . ' dossier(s) illisible(s) depuis l’hébergeur, réessayez dans un instant. Cause : ' . reset($walk['errors']) . ' Rien n’a été modifié.');
  }
  if ($total >= 20 && count($walk['files']) < $total * 0.8) {
    throw new RuntimeException('Protection : ' . count($walk['files']) . " vidéos trouvées sur $total connues. Disque débranché ? Rien n’a été modifié.");
  }
  $added = [];
  foreach (array_diff_key($walk['files'], $known) as $id => $file) $added[] = ['id' => (string)$id] + $file;
  // Un dossier illisible ne doit jamais faire disparaître ses films du site.
  $removed = $walk['complete'] ? array_diff_key($known, $walk['files']) : [];
  return ['files' => $walk['files'], 'added' => $added, 'removed' => $removed, 'folders' => array_map('strval', array_keys($folders))];
}

function apc_add_file(array $cfg, ApcFreebox $freebox, stdClass $catalog, array $file, array $links, array &$state): void
{
  $parsed = apc_parse($file['relPath'], $cfg['movies_dir'], $cfg['series_dir']);
  $lookupKey = $parsed['type'] . '|' . apc_key($parsed['title']) . '|' . $parsed['year'];
  $match = apc_read_json('.ap-lookups.json', [])[$lookupKey] ?? null; // corrections manuelles et titres déjà reconnus
  if ($match) [$parsed['type'], $tmdbId] = [$match[0], (int)$match[1]];
  else $tmdbId = $cfg['tmdb_key'] !== '' ? apc_search($cfg, $parsed['type'], $parsed['title'], $parsed['year']) : null;
  $itemId = $tmdbId !== null ? "{$parsed['type']}-$tmdbId"
    : "local-{$parsed['type']}-" . substr(sha1(apc_key($parsed['title']) . '|' . $parsed['year']), 0, 10);

  $item = null;
  foreach ($catalog->items as $candidate) if ($candidate->id === $itemId) $item = $candidate;
  $isNew = $item === null;
  if ($isNew) $item = apc_new_item($cfg, $itemId, $parsed, $tmdbId);
  $season = $parsed['season'];
  if ($item->type === 'tv' && $item->tmdbId !== null && $season !== null) {
    $meta = $item->seasons->{(string)$season} ?? null;
    if ($meta === null || ($parsed['episode'] !== null && !isset(((array)$meta->episodes)[$parsed['episode']]))) {
      try {
        $item->seasons->{(string)$season} = apc_season($cfg, $item, $season);
      } catch (Throwable $error) {
        $state['errors'][] = "Saison $season de « {$item->title} » : " . $error->getMessage();
      }
    }
  }
  $url = $freebox->linkUrl($file['relPath'], $links);
  $now = apc_now();
  if ($item->type === 'movie') {
    $top = apc_top($file['relPath'], $cfg['movies_dir']);
    if ($top !== null && !in_array($top, $state['folders'], true)) $state['folders'][] = $top;
  }
  [$category, $collection] = apc_place($cfg, $file['relPath'], $item, $state['folders']);
  if (!in_array($category, $item->categories, true)) $item->categories[] = $category;
  if ($collection !== '' && !in_array($collection, $item->collections, true)) $item->collections[] = $collection;
  $item->files[] = (object)['id' => $file['id'], 'name' => basename($file['relPath']), 'ext' => apc_ext($file['relPath']), 'size' => $file['size'],
    'season' => $season, 'episode' => $parsed['episode'], 'addedAt' => $now, 'downloadUrl' => $url,
    // Film déjà converti autrefois : son retrouvé sur la Freebox.
    'audioUrl' => isset($state['sounds'][$file['id'] . '.m4a']) ? $freebox->linkUrl(APC_SOUNDS . "/{$file['id']}.m4a", $links) : null];
  usort($item->files, function ($a, $b) {
    return [(int)$a->season, (int)$a->episode, $a->name] <=> [(int)$b->season, (int)$b->episode, $b->name];
  });
  $item->addedAt = $now;
  if ($isNew) $catalog->items[] = $item;
}

/** Retire les fichiers disparus ; un fichier renommé garde sa reprise de lecture et sa piste son. */
function apc_finish(stdClass $catalog, array $state): void
{
  $fresh = [];
  foreach ($catalog->items as $item) foreach ($item->files as $file) if (in_array($file->id, $state['doneIds'], true)) $fresh[] = [$item->id, $file];
  $moved = (array)($catalog->moved ?? []);
  foreach ($catalog->items as $item) {
    $kept = [];
    foreach ($item->files as $file) {
      if (!isset($state['removed'][$file->id])) {
        $kept[] = $file;
        continue;
      }
      foreach ($fresh as $index => [$freshItem, $target]) {
        if ($freshItem !== $item->id || $target->season !== $file->season || $target->episode !== $file->episode) continue;
        foreach ($moved as $from => $to) if ($to === $file->id) $moved[$from] = $target->id;
        $moved[$file->id] = $target->id;
        $target->audioUrl = $file->audioUrl ?? null;
        if (isset($file->width) && $file->size === $target->size) $target->width = $file->width;
        unset($fresh[$index]);
        break;
      }
    }
    $item->files = $kept;
  }
  $catalog->moved = (object)$moved;
  $catalog->items = array_values(array_filter($catalog->items, function ($item) { return count($item->files) > 0; }));
}

function apc_save_catalog(stdClass $catalog): void
{
  usort($catalog->items, function ($a, $b) { return strcmp($b->addedAt, $a->addedAt); });
  foreach (['genres' => 1, 'keywords' => 2] as $field => $minimum) {
    $counts = [];
    foreach ($catalog->items as $item) foreach ($item->{$field} as $name) $counts[$name] = ($counts[$name] ?? 0) + 1;
    $facets = [];
    foreach ($counts as $name => $count) if ($count >= $minimum) $facets[] = ['name' => (string)$name, 'count' => $count];
    usort($facets, function ($a, $b) { return $b['count'] <=> $a['count'] ?: strcmp(apc_key($a['name']), apc_key($b['name'])); });
    $catalog->{$field} = $field === 'keywords' ? array_slice($facets, 0, 60) : $facets;
  }
  $catalog->updatedAt = apc_now();
  apc_write_json('catalog.json', $catalog);
}

function apc_public(array $state): array
{
  return ['enabled' => true, 'state' => $state['state'] ?? 'idle', 'total' => $state['total'] ?? 0, 'done' => ($state['total'] ?? 0) - count($state['queue'] ?? []),
    'addedNames' => $state['addedNames'] ?? [], 'removedCount' => count($state['removed'] ?? []), 'errors' => array_slice($state['errors'] ?? [], 0, 8),
    'finishedAt' => $state['finishedAt'] ?? null, 'error' => $state['error'] ?? null];
}

/** Actions : status · start (prépare) · step (avance ~12 s). */
function apc_handle(string $action): array
{
  $cfg = require __DIR__ . '/ap-cloud.php';
  if ($action === 'status') return apc_public(apc_read_json('.ap-cloud.json', []));
  if (!in_array($action, ['start', 'step'], true)) throw new RuntimeException('Action inconnue');
  @set_time_limit(90);
  ignore_user_abort(true);
  $lock = fopen(__DIR__ . '/.ap-cloud.lock', 'c');
  if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) throw new RuntimeException('Une synchronisation est déjà en cours, réessayez dans un instant.');

  $freebox = new ApcFreebox($cfg);
  $state = apc_read_json('.ap-cloud.json', []);
  try {
    if ($action === 'step' && ($state['state'] ?? '') !== 'running') return apc_public($state);
    $freebox->open();
    if ($action === 'start') {
      $diff = apc_compare($cfg, $freebox);
      $sounds = $freebox->sounds();
      // Synchro interrompue : ses ajouts restent connus, pour reconnaître les fichiers renommés à la fin.
      $doneIds = ($state['state'] ?? '') === 'running' ? $state['doneIds'] : [];
      $state = ['state' => 'running', 'sounds' => $diff['added'] ? $sounds : [], 'lostSounds' => apc_lost_sounds($sounds), 'queue' => $diff['added'], 'total' => count($diff['added']), 'removed' => $diff['removed'],
        'folders' => $diff['folders'], 'renew' => apc_expiring($cfg, $diff['files'], $freebox->links()), 'doneIds' => $doneIds, 'addedNames' => [], 'errors' => [], 'finishedAt' => null];
      apc_write_json('.ap-cloud.json', $state);
      return apc_public($state);
    }

    $catalog = apc_catalog();
    $state['renew'] = $state['renew'] ?? [];
    $links = $state['queue'] || $state['renew'] ? $freebox->links() : [];
    $deadline = microtime(true) + APC_BUDGET;
    while ($state['queue'] && microtime(true) < $deadline) {
      $file = array_shift($state['queue']);
      $name = basename($file['relPath']);
      try {
        apc_add_file($cfg, $freebox, $catalog, $file, $links, $state);
        $state['doneIds'][] = $file['id'];
        $state['addedNames'][] = $name;
      } catch (Throwable $error) {
        $state['errors'][] = "$name : " . $error->getMessage();
      }
    }
    $renewed = $state['queue'] ? 0 : apc_renew($cfg, $freebox, $catalog, $state, $links, $deadline);
    if (!$state['queue'] && !$state['renew']) {
      if (!empty($state['notRenewed'])) $state['errors'][] = $state['notRenewed'] . ' lien(s) à renouveler : nouvel essai à la prochaine synchro.';
      $lost = array_flip($state['lostSounds'] ?? []);
      foreach ($catalog->items as $item) foreach ($item->files as $file) if (isset($lost[$file->id])) $file->audioUrl = null;
      apc_finish($catalog, $state);
      $state['state'] = 'done';
      $state['finishedAt'] = apc_now();
    }
    if ($state['doneIds'] || $state['removed'] || !empty($state['lostSounds']) || $renewed) apc_save_catalog($catalog);
    apc_write_json('.ap-cloud.json', $state);
    return apc_public($state);
  } finally {
    $freebox->close();
    flock($lock, LOCK_UN);
    fclose($lock);
  }
}
