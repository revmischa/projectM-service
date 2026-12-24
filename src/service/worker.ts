import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { PresetCatalog } from '../presets/catalog.ts';
import { RenderError, type RenderInput, type RenderResult } from '../render/render.ts';
import { presetCount } from '../render/spec.ts';
import { type Storage, uploadKey, videoKey } from '../storage/storage.ts';
import { replacePresets, resolveSelection } from './selection.ts';
import type { Render, Store } from './store.ts';
import { tierFor } from './tiers.ts';

/** How often a video that came out black or frozen is tried with other presets. */
const PICTURE_TRIES = 3;
/** How often a render is started over when the process dies halfway. */
const MAX_ATTEMPTS = 2;

export interface WorkerOptions {
  store: Store;
  storage: Storage;
  catalog: PresetCatalog;
  render: (input: RenderInput) => Promise<RenderResult>;
  presetPath: (relative: string) => string;
  workDir: string;
  log: (message: string, details: Record<string, unknown>) => void;
  now?: () => number;
}

/** Takes renders off the queue one at a time. */
export class Worker {
  readonly #options: WorkerOptions;
  readonly #now: () => number;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** Call once at startup, before anything else claims work. */
  async recover(): Promise<void> {
    const { store, workDir } = this.#options;
    await rm(workDir, { recursive: true, force: true });
    for (const render of store.interruptedRenders()) {
      if (render.attempts < MAX_ATTEMPTS) store.requeueRender(render.id);
      else store.failRender(render, internalError, this.#now());
    }
  }

  /** Works until the signal fires, then finishes what it is doing. */
  async run(signal: AbortSignal, pollMs = 1000): Promise<void> {
    while (!signal.aborted) {
      if (await this.runOnce()) continue;
      await new Promise<void>((resolve) => {
        const stop = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', stop);
          resolve();
        };
        const timer = setTimeout(stop, pollMs);
        signal.addEventListener('abort', stop);
      });
    }
  }

  /** Returns false if there was nothing to do. */
  async runOnce(): Promise<boolean> {
    const { store, log } = this.#options;
    const render = store.claimRender();
    if (!render) return false;
    const { id } = render;
    try {
      const result = await this.#render(render);
      const now = this.#now();
      store.finishRender(id, now, now + tierFor(render.credits).keepVideoMs);
      log('render done', { id, ...result });
    } catch (error) {
      const known = error instanceof RenderError ? error : undefined;
      log('render failed', {
        ...{ id, code: known?.code ?? 'internal', error: String(error) },
        cause: String((error as Error).cause ?? ''),
      });
      const failure = known ? { code: known.code, message: messages[known.code] } : internalError;
      store.failRender(render, failure, this.#now());
    }
    return true;
  }

  async #render(render: Render): Promise<RenderResult> {
    const { storage, workDir } = this.#options;
    await mkdir(workDir, { recursive: true });
    const work = await mkdtemp(join(workDir, 'job-'));
    try {
      const audioPath = join(work, 'upload');
      const outputPath = join(work, 'video.mp4');
      await storage.fetch(uploadKey(render.uploadId), audioPath);
      const result = await this.#renderWithRetries(render, audioPath, outputPath);
      await storage.store(videoKey(render.id), outputPath);
      return result;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async #renderWithRetries(render: Render, audioPath: string, outputPath: string) {
    const { catalog, store } = this.#options;
    const { spec, selection } = render;
    let previous: string[] | null = null;

    for (let attempt = 1; ; attempt++) {
      const choosePresets = (durationSeconds: number) => {
        const presets: string[] | null = previous
          ? replacePresets(catalog, previous, () => false, selection.filter)
          : resolveSelection(catalog, selection, presetCount(durationSeconds, spec.presetSeconds));
        if (!presets) throw new RenderError('render_failed', 'No presets left to use');
        previous = presets;
        store.setPresets(render.id, presets, durationSeconds);
        return presets.map((id) => this.#options.presetPath(catalog.get(id)?.path ?? ''));
      };
      try {
        return await this.#options.render({
          ...{ audioPath, outputPath, spec, choosePresets },
          maxDurationSeconds: tierFor(render.credits).maxDurationSeconds,
        });
      } catch (error) {
        const badPicture = error instanceof RenderError && error.code === 'bad_picture';
        // Someone who asked for exact presets gets those or nothing.
        if (!badPicture || selection.mode === 'list' || attempt >= PICTURE_TRIES) throw error;
        this.#options.log('retrying with other presets', { id: render.id, reason: error.message });
      }
    }
  }
}

const internalError = {
  code: 'internal',
  message: 'Something went wrong on our side. Any credits were returned, please try again',
};

const messages: Record<RenderError['code'], string> = {
  bad_audio: 'We could not find any audio in that file',
  audio_too_long: 'The audio is too long for this kind of video',
  bad_picture: 'These presets came out black, white or frozen. Try others',
  timeout: 'Rendering took too long. Try other presets or a lower quality',
  render_failed: 'Rendering failed. Any credits were returned, please try again',
};
