import createFFmpegCore from '@ffmpeg/core';
import wasmURL from '@ffmpeg/core/wasm?url';

/** Dolby ou DTS → AAC (ADTS) d'un segment, ou assemblage final des segments en .m4a. */
export type SoundTask =
  | { kind: 'encode'; blob: Blob; format: string; trimSamples: number; dropFrames: number; keepFrames: number; delayFrames: number }
  | { kind: 'mux'; blob: Blob };
export type SoundReply = { out: Blob } | { error: string };

const core = createFFmpegCore({
  mainScriptUrlOrBlob: `x#${btoa(JSON.stringify({ wasmURL: new URL(wasmURL, self.location.href).href, workerURL: '' }))}`
});
let lastLog = '';

/** Garde les trames [drop, drop + keep[ : l'élan du codeur est jeté, les segments se raccordent à la trame près. */
function cutAdts(data: Uint8Array, drop: number, keep: number): Uint8Array {
  let position = 0;
  let from = 0;
  for (let frame = 0; frame < drop + keep && position + 7 <= data.length; frame++) {
    if (frame === drop) from = position;
    position += ((data[position + 3] & 3) << 11) | (data[position + 4] << 3) | (data[position + 5] >> 5);
  }
  return data.subarray(from, position);
}

async function run(task: SoundTask): Promise<Blob> {
  const ffmpeg = await core;
  ffmpeg.setLogger(({ message }) => {
    lastLog = message;
  });
  if (!ffmpeg.FS.analyzePath('/in').exists) ffmpeg.FS.mkdir('/in');
  const output = task.kind === 'mux' ? '/out.m4a' : '/out.aac';
  ffmpeg.FS.mount(ffmpeg.FS.filesystems.WORKERFS, { blobs: [{ name: 'a', data: task.blob }] }, '/in');
  try {
    if (task.kind === 'mux') ffmpeg.exec('-f', 'aac', '-i', '/in/a', '-c', 'copy', '-movflags', '+faststart', output);
    else {
      const filters = [
        ...(task.trimSamples > 0 ? [`atrim=start_sample=${task.trimSamples}`, 'asetpts=PTS-STARTPTS'] : []),
        ...(task.delayFrames > 0 ? [`adelay=${task.delayFrames * 1024}S:all=1`] : [])
      ];
      const filter = filters.length > 0 ? ['-af', filters.join(',')] : [];
      ffmpeg.exec('-f', task.format, '-i', '/in/a', ...filter, '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-f', 'adts', output);
    }
    const code = ffmpeg.ret;
    ffmpeg.reset();
    if (code !== 0) throw new Error(`Conversion impossible : ${lastLog}`);
    const data = ffmpeg.FS.readFile(output);
    return new Blob([(task.kind === 'mux' ? data : cutAdts(data, task.dropFrames, task.keepFrames)) as Uint8Array<ArrayBuffer>], { type: 'audio/mp4' });
  } finally {
    ffmpeg.FS.unmount('/in');
    if (ffmpeg.FS.analyzePath(output).exists) ffmpeg.FS.unlink(output);
  }
}

self.onmessage = (event: MessageEvent<SoundTask>): void => {
  run(event.data).then(
    (out) => self.postMessage({ out } satisfies SoundReply),
    (error: unknown) => self.postMessage({ error: error instanceof Error ? error.message : String(error) } satisfies SoundReply)
  );
};
