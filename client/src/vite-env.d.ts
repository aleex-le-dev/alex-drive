/// <reference types="vite/client" />

/** true dans la build « vitrine » publiée sur l'hébergeur (npm run deploy). */
declare const __VITRINE__: boolean;

declare module '@ffmpeg/core' {
  interface FFmpegCore {
    FS: {
      filesystems: { WORKERFS: unknown };
      analyzePath(path: string): { exists: boolean };
      mkdir(path: string): void;
      mount(type: unknown, options: { blobs: Array<{ name: string; data: Blob }> }, path: string): void;
      unmount(path: string): void;
      readFile(path: string): Uint8Array;
      unlink(path: string): void;
    };
    ret: number;
    exec(...args: string[]): number;
    reset(): void;
    setLogger(logger: (entry: { type: string; message: string }) => void): void;
  }
  export default function createFFmpegCore(options: { mainScriptUrlOrBlob: string }): Promise<FFmpegCore>;
}
