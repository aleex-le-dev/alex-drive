<?php
/**
 * AlexFlix — son des nouveaux films sans PC (publié sous ap-son.php par npm run deploy si SYNC_HEBERGEUR=true).
 *
 * L'hébergeur ne peut pas lancer FFmpeg : il lit le film sur la Freebox et en extrait seulement la piste Dolby ou DTS,
 * par étapes de quelques secondes. Un navigateur ouvert sur le site la convertit en AAC (client/src/lib/soundSync.ts), la
 * renvoie ici, et le catalogue pointe vers /son/<id>.m4a. Les vidéos d'origine ne sont jamais modifiées.
 */
declare(strict_types=1);

final class AsUnsupported extends RuntimeException {}

/**
 * Piste extraite, découpée en segments convertibles séparément. « Unité » = plus petit bloc décodable du format.
 * Chaque segment démarre un peu plus tôt (élan), sur une unité où le décodeur peut se lancer.
 */
abstract class AsReader
{
  /** format FFmpeg, échantillons par unité, unités d'élan minimum, trames AAC (1024) par segment */
  const CODECS = ['A_AC3' => ['ac3', 1536, 16, 28125], 'A_EAC3' => ['eac3', 1536, 16, 28125], 'A_DTS' => ['dts', 512, 48, 28125], 'A_TRUEHD' => ['truehd', 40, 512, 5625]];
  protected $out;
  public $st;

  public function __construct(?array $st)
  {
    $this->st = $st ?? ['pos' => 0, 'tc' => 0, 'track' => null, 'tracks' => [], 'first' => null, 'last' => 0, 'frames' => 0, 'bytes' => 0,
      'done' => false, 'size' => 0, 'rate' => 48000, 'segs' => [], 'sync' => null];
  }

  public static function perSegment(string $codec): int
  {
    return intdiv(self::CODECS[$codec][3] * 1024, self::CODECS[$codec][1]);
  }

  /** Français d'abord, puis piste par défaut ; à langue égale, une piste compressée plutôt que du TrueHD, 10 fois plus lourd. */
  protected function choose(array $tracks): array
  {
    if (!$tracks) throw new AsUnsupported('');
    $score = function ($t) { return (in_array($t['lang'], ['fre', 'fra', 'fr'], true) ? 2 : 0) + $t['def']; };
    usort($tracks, function ($a, $b) use ($score) { return $score($b) <=> $score($a); });
    $track = $tracks[0];
    if ($track['codec'] === 'A_TRUEHD') {
      foreach ($tracks as $other) if ($other['lang'] === $track['lang'] && in_array($other['codec'], ['A_AC3', 'A_EAC3'], true)) return $other;
    }
    if (!isset(self::CODECS[$track['codec']])) throw new AsUnsupported($track['codec']);
    return $track;
  }

  protected function emit(string $f): void
  {
    $codec = $this->st['track']['codec'];
    [, , $pre] = self::CODECS[$codec];
    $n = $this->st['frames'];
    $start = true;
    if ($codec === 'A_DTS') {
      if (substr($f, 0, 4) !== "\x7F\xFE\x80\x01") throw new AsUnsupported('DTS sans noyau');
      // DTS-HD : seul le noyau compatible est gardé, bien plus léger et suffisant pour de la stéréo.
      $f = substr($f, 0, (((ord($f[5]) & 3) << 12) | (ord($f[6]) << 4) | (ord($f[7]) >> 4)) + 1);
      if ($n === 0) $this->st['rate'] = [8 => 44100, 13 => 48000][(ord($f[8]) >> 2) & 15] ?? 0;
    } elseif ($codec === 'A_TRUEHD') {
      $start = substr($f, 4, 4) === "\xF8\x72\x6F\xBA";
      if ($start && $n === 0) $this->st['rate'] = [0 => 48000, 8 => 44100][ord($f[8]) >> 4] ?? 0;
    } elseif ($n === 0) $this->st['rate'] = [48000, 44100, 32000][ord($f[4]) >> 6] ?? 0;
    if ($this->st['rate'] === 0) throw new AsUnsupported('Fréquence');
    $per = self::perSegment($codec);
    $next = count($this->st['segs']) * $per;
    if ($start && ($n === 0 || $n <= $next - $pre)) $this->st['sync'] = [$this->st['bytes'], $n];
    // [début avec élan, début réel, unités d'élan]
    if ($n === $next) $this->st['segs'][] = [$this->st['sync'][0], $this->st['bytes'], $n - $this->st['sync'][1]];
    fwrite($this->out, $f);
    $this->st['frames']++;
    $this->st['bytes'] += strlen($f);
  }

  abstract protected function feed(string $data): void;

  /** Lit la vidéo pendant $budget secondes à partir de la dernière position enregistrée. */
  public function slice(string $url, string $file, float $budget): void
  {
    $this->out = fopen($file, 'c+');
    if ($this->out === false) throw new RuntimeException('Écriture impossible chez l’hébergeur.');
    ftruncate($this->out, $this->st['bytes']);
    fseek($this->out, $this->st['bytes']);
    $end = microtime(true) + $budget;
    $failure = null;
    $h = curl_init($url);
    curl_setopt_array($h, [CURLOPT_RANGE => $this->st['pos'] . '-', CURLOPT_CONNECTTIMEOUT => 8, CURLOPT_BUFFERSIZE => 262144,
      CURLOPT_HEADERFUNCTION => function ($h, $line) {
        if (preg_match('#^content-range:.*/(\d+)#i', $line, $m)) $this->st['size'] = (int)$m[1];
        return strlen($line);
      },
      CURLOPT_WRITEFUNCTION => function ($h, $data) use ($end, &$failure) {
        try {
          if (curl_getinfo($h, CURLINFO_RESPONSE_CODE) !== 206) return 0;
          $this->feed($data);
        } catch (Throwable $error) {
          $failure = $error;
          return 0;
        }
        return $this->st['done'] || microtime(true) > $end ? 0 : strlen($data);
      }]);
    curl_exec($h);
    $code = curl_getinfo($h, CURLINFO_RESPONSE_CODE);
    $error = curl_error($h);
    fclose($this->out);
    if ($failure) throw $failure;
    if ($code !== 206) throw new RuntimeException("Lecture de la vidéo impossible (HTTP $code $error)");
    if ($this->st['pos'] >= $this->st['size']) $this->st['done'] = true;
  }
}

/** Lecteur MKV minimal : une seule piste audio, reprise possible à n'importe quel élément. */
final class AsMkv extends AsReader {
  private $buf=''; private $o=0; private $skip=0;
  const DESC=[0x18538067=>1,0x1F43B675=>1,0xA0=>1]; const KEEP=[0x1654AE6B=>1,0xE7=>1,0xA3=>1,0xA1=>1];
  private static function vint(string $b,int $o,bool $id):?array { if($o>=strlen($b))return null; $f=ord($b[$o]); if($f===0) throw new RuntimeException('EBML invalide'); $n=1; for($m=0x80;!($f&$m);$m>>=1)$n++;
    if($o+$n>strlen($b))return null; $v=$id?$f:($f&($m-1)); $ones=!$id&&$v===$m-1; for($i=1;$i<$n;$i++){ $c=ord($b[$o+$i]); $v=($v<<8)|$c; if($c!==255)$ones=false; } return [$v,$n,$ones]; }
  private static function kids(string $b):array { $r=[]; for($o=0;$o<strlen($b);){ $i=self::vint($b,$o,true); $s=self::vint($b,$o+$i[1],false); $o+=$i[1]+$s[1]; $r[]=[$i[0],substr($b,$o,$s[0])]; $o+=$s[0]; } return $r; }
  private static function uint(string $b):int { $v=0; for($i=0;$i<strlen($b);$i++)$v=($v<<8)|ord($b[$i]); return $v; }
  private function tracks(string $b):void { foreach(self::kids($b) as [$id,$e]) if($id===0xAE){ $t=['n'=>0,'type'=>0,'codec'=>'','lang'=>'eng','def'=>1,'strip'=>'','algo'=>null];
      foreach(self::kids($e) as [$k,$v]) switch($k){ case 0xD7:$t['n']=self::uint($v);break; case 0x83:$t['type']=self::uint($v);break; case 0x86:$t['codec']=strtok(rtrim($v,"\0"),'/');break; case 0x22B59C:$t['lang']=rtrim($v,"\0");break; case 0x88:$t['def']=self::uint($v);break;
        case 0x6D80: foreach(self::kids($v) as [,$ce]) foreach(self::kids($ce) as [$q,$cc]) if($q===0x5034){ $t['algo']=0; foreach(self::kids($cc) as [$z,$zz]) { if($z===0x4254)$t['algo']=self::uint($zz); if($z===0x4255)$t['strip']=bin2hex($zz); } } break; }
      if($t['type']===2)$this->st['tracks'][]=$t; }
    $t=$this->choose($this->st['tracks']); if($t['algo']!==null&&$t['algo']!==3) throw new AsUnsupported('Compression MKV'); $this->st['track']=$t; }
  private function block(string $b):void { $n=self::vint($b,0,false); if($n[0]!==$this->st['track']['n'])return; $o=$n[1]; $rel=unpack('n',$b,$o)[1]; if($rel>32767)$rel-=65536; $fl=ord($b[$o+2]); $o+=3; $tc=$this->st['tc']+$rel;
    $this->st['first']??=$tc; $this->st['last']=$tc; $lace=($fl>>1)&3; $sizes=[]; if($lace){ $cnt=ord($b[$o++])+1; if($lace===2){ $sizes=array_fill(0,$cnt,intdiv(strlen($b)-$o,$cnt)); }
      elseif($lace===1){ for($i=0;$i<$cnt-1;$i++){ $z=0; do{$c=ord($b[$o++]);$z+=$c;}while($c===255); $sizes[]=$z; } $sizes[]=strlen($b)-$o-array_sum($sizes); }
      else { $v=self::vint($b,$o,false); $o+=$v[1]; $p=$v[0]; $sizes=[$p]; for($i=1;$i<$cnt-1;$i++){ $v=self::vint($b,$o,false); $o+=$v[1]; $p+=$v[0]-((1<<(7*$v[1]-1))-1); $sizes[]=$p; } $sizes[]=strlen($b)-$o-array_sum($sizes); } } else $sizes=[strlen($b)-$o];
    $s=hex2bin($this->st['track']['strip']); foreach($sizes as $z){ $f=$s.substr($b,$o,$z); $o+=$z; $this->emit($f); } }
  protected function feed(string $d):void { if($this->skip>0){ $k=min($this->skip,strlen($d)); $this->skip-=$k; if($k===strlen($d))return; $d=substr($d,$k); }
    $this->buf=$this->o?substr($this->buf,$this->o).$d:$this->buf.$d; $this->o=0;
    while(true){ $i=self::vint($this->buf,$this->o,true); if(!$i)return; $s=self::vint($this->buf,$this->o+$i[1],false); if(!$s)return; $h=$i[1]+$s[1]; $id=$i[0];
      if(isset(self::DESC[$id])){ $this->o+=$h; $this->st['pos']+=$h; continue; }
      if($s[2]) throw new RuntimeException('Taille inconnue inattendue');
      $av=strlen($this->buf)-$this->o-$h; $keep=isset(self::KEEP[$id]);
      if($keep&&($id===0xA3||$id===0xA1)){ if($av<4)return; $n=self::vint($this->buf,$this->o+$h,false); if($n&&$n[0]!==$this->st['track']['n'])$keep=false; }
      if($keep){ if($av<$s[0])return; $b=substr($this->buf,$this->o+$h,$s[0]); if($id===0x1654AE6B){ if(!$this->st['track'])$this->tracks($b);} elseif($id===0xE7)$this->st['tc']=self::uint($b); else $this->block($b); }
      $this->st['pos']+=$h+$s[0]; if($av>=$s[0])$this->o+=$h+$s[0]; else { $this->skip=$s[0]-$av; $this->buf=''; $this->o=0; return; } } }
}

/** MP4 : la table des morceaux (moov) est lue une fois, puis la piste est prélevée au fil du fichier. */
final class AsMp4 extends AsReader
{
  private $map = null;
  private $buf = '';

  private static function boxes(string $b, int $from, int $to): array
  {
    $out = [];
    while ($from + 8 <= $to) {
      $size = unpack('N', $b, $from)[1];
      $head = 8;
      if ($size === 1) { $size = unpack('J', $b, $from + 8)[1]; $head = 16; }
      if ($size === 0) $size = $to - $from;
      if ($size < $head || $from + $size > $to) break;
      $out[substr($b, $from + 4, 4)][] = [$from + $head, $from + $size];
      $from += $size;
    }
    return $out;
  }

  private static function path(string $b, array $box, array $names): ?array
  {
    foreach ($names as $name) if (!($box = self::boxes($b, $box[0], $box[1])[$name][0] ?? null)) return null;
    return $box;
  }

  private static function fetch(string $url, int $from, int $to): string
  {
    $r = apc_http([['url' => $url, 'headers' => ["Range: bytes=$from-$to"]]], 1, 40)[0];
    if ($r['status'] !== 206) throw new RuntimeException('Lecture de la vidéo impossible (HTTP ' . $r['status'] . ')');
    return $r['body'];
  }

  /** Écrit la table : morceaux [position, premier échantillon, nombre] puis tailles. */
  public function prepare(string $url, string $mapFile, int $size): void
  {
    if ($this->st['track']) return;
    for ($pos = 0, $moov = null; $moov === null; ) {
      if ($pos + 16 > $size) throw new AsUnsupported('MP4 sans index');
      $h = self::fetch($url, $pos, $pos + 15);
      $length = unpack('N', $h)[1];
      if ($length === 1) $length = unpack('J', $h, 8)[1];
      if ($length < 8 || $pos + $length > $size) throw new AsUnsupported('MP4 incomplet');
      if (substr($h, 4, 4) === 'moov') $moov = [$pos, $length];
      $pos += $length;
    }
    if ($moov[1] > 60000000) throw new AsUnsupported('Index MP4 trop gros');
    $b = self::fetch($url, $moov[0], $moov[0] + $moov[1] - 1);
    $top = self::boxes($b, 8, strlen($b));
    $movieScale = unpack('N', $b, $top['mvhd'][0][0] + (ord($b[$top['mvhd'][0][0]]) ? 20 : 12))[1];
    $codecs = ['ac-3' => 'A_AC3', 'ec-3' => 'A_EAC3'];
    $tracks = [];
    foreach ($top['trak'] ?? [] as $trak) {
      $hdlr = self::path($b, $trak, ['mdia', 'hdlr']);
      if (!$hdlr || substr($b, $hdlr[0] + 8, 4) !== 'soun') continue;
      $mdhd = self::path($b, $trak, ['mdia', 'mdhd'])[0];
      $l = unpack('n', $b, $mdhd + (ord($b[$mdhd]) ? 32 : 20))[1];
      $tkhd = self::path($b, $trak, ['tkhd']);
      $stbl = self::path($b, $trak, ['mdia', 'minf', 'stbl']);
      $kind = substr($b, self::path($b, $stbl, ['stsd'])[0] + 12, 4);
      $tracks[] = ['codec' => $codecs[$kind] ?? $kind, 'lang' => chr((($l >> 10) & 31) + 96) . chr((($l >> 5) & 31) + 96) . chr(($l & 31) + 96),
        'def' => ord($b[$tkhd[0] + 3]) & 1, 'trak' => $trak, 'stbl' => $stbl];
    }
    $track = $this->choose($tracks);
    $elst = self::path($b, $track['trak'], ['edts', 'elst']);
    $first = 0;
    if ($elst && ord($b[$elst[0]]) === 0 && unpack('N', $b, $elst[0] + 4)[1] > 0 && unpack('N', $b, $elst[0] + 12)[1] === 0xFFFFFFFF) {
      $first = (int)round(unpack('N', $b, $elst[0] + 8)[1] * 1000 / $movieScale); // la piste commence après l'image
    }
    $stbl = self::boxes($b, $track['stbl'][0], $track['stbl'][1]);
    $wide = isset($stbl['co64']);
    $co = ($wide ? $stbl['co64'] : $stbl['stco'])[0][0];
    $sc = $stbl['stsc'][0][0];
    $sz = $stbl['stsz'][0][0];
    $fixed = unpack('N', $b, $sz + 4)[1];
    $samples = unpack('N', $b, $sz + 8)[1];
    $chunks = unpack('N', $b, $co + 4)[1];
    $runs = unpack('N', $b, $sc + 4)[1];
    $table = '';
    $sample = 0;
    $previous = -1;
    for ($chunk = 0, $run = 0; $chunk < $chunks; $chunk++) {
      while ($run + 1 < $runs && unpack('N', $b, $sc + 8 + ($run + 1) * 12)[1] <= $chunk + 1) $run++;
      $count = unpack('N', $b, $sc + 12 + $run * 12)[1];
      $offset = $wide ? unpack('J', $b, $co + 8 + $chunk * 8)[1] : unpack('N', $b, $co + 8 + $chunk * 4)[1];
      if ($offset <= $previous) throw new AsUnsupported('MP4 désordonné');
      $previous = $offset;
      $table .= pack('JNN', $offset, $sample, $count);
      $sample += $count;
    }
    if ($sample !== $samples || $samples === 0) throw new AsUnsupported('Index MP4 incohérent');
    $sizes = $fixed ? str_repeat(pack('N', $fixed), $samples) : substr($b, $sz + 12, $samples * 4);
    if (@file_put_contents($mapFile, pack('N', $chunks) . $table . $sizes) === false) throw new RuntimeException('Écriture impossible chez l’hébergeur.');
    $this->st['track'] = ['codec' => $track['codec'], 'lang' => $track['lang'], 'def' => $track['def']];
    $this->st['first'] = $first;
    $this->st['total'] = $samples;
    $this->st['chunk'] = 0;
    $this->st['pos'] = unpack('J', $table)[1];
  }

  public function load(string $mapFile): void
  {
    $this->map = (string)file_get_contents($mapFile);
    if (strlen($this->map) < 24) throw new RuntimeException('Index perdu');
  }

  protected function feed(string $data): void
  {
    $this->buf .= $data;
    $chunks = unpack('N', $this->map)[1];
    $at = 0;
    while ($this->st['frames'] < $this->st['total']) {
      ['o' => $offset, 's' => $firstSample, 'c' => $count] = unpack('Jo/Ns/Nc', $this->map, 4 + $this->st['chunk'] * 16);
      $size = unpack('N', $this->map, 4 + $chunks * 16 + $this->st['frames'] * 4)[1];
      if ($this->st['frames'] === $firstSample && $this->st['pos'] < $offset) {
        $jump = min($offset - $this->st['pos'], strlen($this->buf) - $at);
        $at += $jump;
        $this->st['pos'] += $jump;
        if ($this->st['pos'] < $offset) break;
      }
      if (strlen($this->buf) - $at < $size) break;
      $this->emit(substr($this->buf, $at, $size));
      $at += $size;
      $this->st['pos'] += $size;
      if ($this->st['frames'] === $firstSample + $count) $this->st['chunk']++;
    }
    $this->buf = substr($this->buf, $at);
    if ($this->st['frames'] === $this->st['total']) {
      $this->st['last'] = $this->st['first'] + ($this->st['frames'] - 1) * 1536000 / $this->st['rate'];
      $this->st['done'] = true;
    }
  }
}

const AS_BUDGET = 12.0; // secondes de lecture par étape
const AS_CLAIM = 180; // un autre appareil peut reprendre le travail après ce silence

function as_file(string $id, string $ext): string
{
  return __DIR__ . "/.ap-son-$id.$ext";
}

function as_forget(string $id): void
{
  foreach (['json', 'dolby', 'map', 'm4a'] as $ext) @unlink(as_file($id, $ext));
}

function as_mark(string $id, string $result): void
{
  $all = apc_read_json('.ap-son.json', []);
  $all[$id] = ['result' => $result, 'tries' => ($all[$id]['tries'] ?? 0) + 1];
  apc_write_json('.ap-son.json', $all);
  if ($result !== 'retry') as_forget($id);
}

/** Vidéos sans piste son, les plus récentes d'abord. .ap-son-known.json : déjà jugées, id → native (lisible tel quel) ou failed. */
function as_pending(): array
{
  $known = apc_read_json('.ap-son-known.json', []);
  $seen = apc_read_json('.ap-son.json', []);
  $out = [];
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      if (!empty($file->audioUrl) || empty($file->downloadUrl) || !in_array($file->ext, ['.mkv', '.mp4', '.m4v'], true) || isset($known[$file->id])) continue;
      $mark = $seen[$file->id] ?? null;
      if ($mark && $mark['result'] !== 'done' && ($mark['result'] !== 'retry' || $mark['tries'] >= 3)) continue;
      $out[$file->id] = ['id' => $file->id, 'title' => $item->title, 'url' => $file->downloadUrl, 'ext' => $file->ext, 'size' => $file->size];
    }
  }
  return $out;
}

/** Résumé affiché dans Synchronisation : file d'attente, derniers films, sons impossibles. */
function as_summary(array $pending): array
{
  $known = apc_read_json('.ap-son-known.json', []);
  $seen = apc_read_json('.ap-son.json', []);
  $names = $added = $failed = [];
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      $episode = isset($file->season, $file->episode) ? sprintf(' S%02dE%02d', $file->season, $file->episode) : '';
      $names[$file->id] = $item->title . $episode;
      $added[$file->id] = (string)$file->addedAt;
      $result = $seen[$file->id]['result'] ?? $known[$file->id] ?? '';
      if (empty($file->audioUrl) && !isset($pending[$file->id]) && in_array($result, ['unsupported', 'retry', 'failed'], true)) $failed[$file->id] = true;
    }
  }
  arsort($added);
  $list = function (array $ids, int $max) use ($names): array {
    return array_map(function ($id) use ($names) { return $names[$id]; }, array_slice(array_map('strval', array_keys($ids)), 0, $max));
  };
  return ['queue' => $list($pending, 50), 'added' => $list($added, 5), 'failed' => $list($failed, 50)];
}

function as_job(array $job, string $who): array
{
  $name = basename(as_file($job['id'], 'json'));
  $state = apc_read_json($name, ['who' => $who, 'at' => 0, 'mkv' => null]);
  if ($state['who'] !== $who && $state['at'] > time() - AS_CLAIM) throw new RuntimeException('Conversion déjà en cours sur un autre appareil.');
  $state['who'] = $who;
  $state['at'] = time();
  apc_write_json($name, $state);
  return $state;
}

/** Retire les restes d'essais abandonnés et les sons qui ne correspondent plus à aucun film. */
function as_clean(): void
{
  foreach ((array)glob(__DIR__ . '/.ap-son-*.{json,dolby,map,m4a}', GLOB_BRACE) as $path) {
    if (basename((string)$path) !== '.ap-son-known.json' && (int)@filemtime((string)$path) < time() - 2 * 86400) @unlink((string)$path);
  }
  $used = [];
  foreach (apc_catalog()->items as $item) foreach ($item->files as $file) $used[basename((string)($file->audioUrl ?? ''))] = true;
  foreach ((array)glob(__DIR__ . '/son/*.m4a') as $path) {
    if (!isset($used[basename((string)$path)]) && (int)@filemtime((string)$path) < time() - 7 * 86400) @unlink((string)$path);
  }
}

function as_step(array $job, string $who): array
{
  $state = as_job($job, $who);
  $mkv = $job['ext'] === '.mkv' ? new AsMkv($state['mkv']) : new AsMp4($state['mkv']);
  if (!$mkv->st['done']) {
    try {
      if ($mkv instanceof AsMp4) {
        $mkv->prepare($job['url'], as_file($job['id'], 'map'), (int)$job['size']);
        $mkv->load(as_file($job['id'], 'map'));
      }
      $mkv->slice($job['url'], as_file($job['id'], 'dolby'), AS_BUDGET);
    } catch (AsUnsupported $error) {
      // AAC, MP3, Opus… : lisible tel quel. Le reste (PCM, fichier abîmé…) ne peut pas être converti ici.
      as_mark($job['id'], preg_match('/AAC|MPEG|OPUS|VORBIS|FLAC|mp4a|Opus|fLaC/', $error->getMessage()) ? 'native' : 'unsupported');
      return ['skipped' => true];
    }
    $state['mkv'] = $mkv->st;
    apc_write_json(basename(as_file($job['id'], 'json')), $state);
  }
  $st = $mkv->st;
  $codec = $st['track']['codec'] ?? 'A_AC3';
  [$format, $unit, , $frames] = AsReader::CODECS[$codec];
  $out = ['progress' => $st['size'] ? $st['pos'] / $st['size'] : 0, 'ready' => $st['done']];
  if (!$st['done']) return $out;
  // Trou dans la piste : le son se décalerait de l'image, mieux vaut s'abstenir.
  if ($st['frames'] < 100 || abs(($st['last'] - $st['first']) - ($st['frames'] - 1) * $unit * 1000 / $st['rate']) > 250) {
    as_mark($job['id'], 'unsupported');
    return ['skipped' => true];
  }
  return $out + ['format' => $format, 'segmentFrames' => $frames, 'delayFrames' => (int)round(max(0, $st['first']) * $st['rate'] / 1024000),
    'skips' => array_map(function ($segment) use ($unit) { return $segment[2] * $unit; }, $st['segs'])];
}

function as_segment(string $id, int $index): void
{
  $st = apc_read_json(basename(as_file($id, 'json')), [])['mkv'] ?? null;
  $count = $st && $st['done'] ? count($st['segs']) : 0;
  if ($index < 0 || $index >= $count) throw new RuntimeException('Segment inconnu');
  $from = $st['segs'][$index][0];
  $length = ($index + 1 < $count ? $st['segs'][$index + 1][1] : $st['bytes']) - $from;
  $handle = fopen(as_file($id, 'dolby'), 'rb');
  if ($handle === false) throw new RuntimeException('Piste absente');
  while (ob_get_level() > 0) ob_end_clean();
  header('Content-Type: application/octet-stream');
  header('Content-Length: ' . $length);
  fseek($handle, $from);
  for (; $length > 0 && !feof($handle); $length -= strlen($chunk)) echo $chunk = (string)fread($handle, min(262144, $length));
  fclose($handle);
}

function as_receive(string $id, int $offset): array
{
  $data = (string)file_get_contents('php://input');
  $path = as_file($id, 'm4a');
  if ($data === '' || strlen($data) > 5000000 || $offset < 0 || $offset + strlen($data) > 600000000) throw new RuntimeException('Envoi refusé');
  $handle = fopen($path, 'c+b');
  if ($handle === false || $offset > fstat($handle)['size']) throw new RuntimeException('Envoi incomplet, à recommencer');
  ftruncate($handle, $offset);
  fseek($handle, $offset);
  $written = fwrite($handle, $data);
  fclose($handle);
  if ($written !== strlen($data)) throw new RuntimeException('Espace disque insuffisant chez l’hébergeur.');
  return ['received' => $offset + $written];
}

function as_finish(string $id, int $size): array
{
  $path = as_file($id, 'm4a');
  clearstatcache();
  if (!is_file($path) || filesize($path) !== $size || $size < 10000 || substr((string)file_get_contents($path, false, null, 4, 4), 0, 4) !== 'ftyp') {
    throw new RuntimeException('Fichier son incomplet');
  }
  $lock = fopen(__DIR__ . '/.ap-cloud.lock', 'c'); // même verrou que la synchro : un seul écrit le catalogue
  if ($lock === false || !flock($lock, LOCK_EX)) throw new RuntimeException('Catalogue occupé');
  try {
    if (!is_dir(__DIR__ . '/son')) @mkdir(__DIR__ . '/son', 0755);
    if (!@rename($path, __DIR__ . "/son/$id.m4a")) throw new RuntimeException('Enregistrement du son impossible');
    $catalog = apc_catalog();
    foreach ($catalog->items as $item) foreach ($item->files as $file) if ($file->id === $id) $file->audioUrl = "/son/$id.m4a";
    apc_write_json('catalog.json', $catalog);
  } finally {
    flock($lock, LOCK_UN);
    fclose($lock);
  }
  as_mark($id, 'done');
  as_clean();
  return ['audioUrl' => "/son/$id.m4a"];
}

/** Sons encore chez l'hébergeur, en attente de rangement sur la Freebox. */
function as_waiting(): array
{
  $out = [];
  foreach (apc_catalog()->items as $item) {
    foreach ($item->files as $file) {
      if (strpos((string)($file->audioUrl ?? ''), '/son/') === 0 && is_file(__DIR__ . $file->audioUrl)) $out[$file->id] = basename($file->audioUrl);
    }
  }
  return $out;
}

/** Range un son dans .AlexFlix-audio sur la Freebox, avec les autres, puis libère l'hébergeur. */
function as_store(): array
{
  $waiting = as_waiting();
  $id = (string)array_key_first($waiting);
  if ($id === '') return ['toStore' => 0];
  @set_time_limit(300);
  ignore_user_abort(true);
  $name = $waiting[$id];
  $path = __DIR__ . "/son/$name";
  $freebox = new ApcFreebox(require __DIR__ . '/ap-cloud.php');
  $freebox->open();
  try {
    $freebox->uploadSound($path, $name);
    if (($freebox->sounds()[$name] ?? -1) !== filesize($path)) throw new RuntimeException('Son incomplet sur la Freebox, nouvel essai plus tard.');
    $lock = fopen(__DIR__ . '/.ap-cloud.lock', 'c'); // un seul crée des liens et écrit le catalogue
    if ($lock === false || !flock($lock, LOCK_EX)) throw new RuntimeException('Catalogue occupé');
    try {
      $url = $freebox->linkUrl(APC_SOUNDS . "/$name", $freebox->links());
      $catalog = apc_catalog();
      foreach ($catalog->items as $item) foreach ($item->files as $file) if ($file->id === $id) $file->audioUrl = $url;
      apc_write_json('catalog.json', $catalog);
    } finally {
      flock($lock, LOCK_UN);
      fclose($lock);
    }
  } finally {
    $freebox->close();
  }
  @unlink($path);
  return ['toStore' => count($waiting) - 1, 'id' => $id, 'audioUrl' => $url];
}

/** Point d'entrée de /__api/son ; null = réponse binaire déjà envoyée. */
function as_handle(string $method, array $query): ?array
{
  @set_time_limit(90);
  $type = strtolower((string)($_SERVER['CONTENT_TYPE'] ?? ''));
  $binary = strpos($type, 'application/octet-stream') === 0;
  if ($method === 'POST' && !$binary && strpos($type, 'application/json') !== 0) throw new RuntimeException('Requête invalide');
  $body = $method === 'POST' && !$binary ? (array)json_decode((string)file_get_contents('php://input'), true) : $query;
  $pending = as_pending();
  $id = (string)($body['id'] ?? '');
  if ($method === 'GET' && $id === '') {
    $first = reset($pending);
    return ['pending' => count($pending), 'next' => $first ? ['id' => $first['id'], 'title' => $first['title']] : null, 'toStore' => count(as_waiting())] + as_summary($pending);
  }
  $store = $method === 'POST' && ($body['action'] ?? '') === 'store';
  if (!$store && (!preg_match('/^[a-f0-9]{16}$/', $id) || !isset($pending[$id]))) throw new RuntimeException('Vidéo inconnue ou déjà traitée');
  if ($method === 'GET') {
    as_segment($id, (int)($query['seg'] ?? -1));
    return null;
  }
  $who = (string)($body['who'] ?? '');
  if (!preg_match('/^[a-z0-9]{8,40}$/', $who)) throw new RuntimeException('Requête invalide');
  $lock = fopen(__DIR__ . ($store ? '/.ap-store.lock' : '/.ap-son.lock'), 'c'); // le rangement ne gêne pas une conversion en cours
  if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) throw new RuntimeException('Conversion déjà en cours, réessayez dans un instant.');
  if ($store) return as_store();
  if ($binary) {
    as_job($pending[$id], $who);
    return as_receive($id, (int)($query['offset'] ?? -1));
  }
  switch ((string)($body['action'] ?? '')) {
    case 'step': return as_step($pending[$id], $who);
    case 'finish': as_job($pending[$id], $who); return as_finish($id, (int)($body['size'] ?? 0));
    case 'fail': as_job($pending[$id], $who); as_mark($id, 'retry'); return ['ok' => true];
  }
  throw new RuntimeException('Action inconnue');
}
