import { randomUUID } from 'node:crypto';
import type { MafileSource, PickedMafileItem } from '@shared/types';
import { m } from '../i18n';
import { previewGuardInput } from './mafile';

const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 128;
export const MAX_MAFILE_BYTES = 512 * 1024;

interface StagedEntry {
  file: PickedMafileItem;
  content: string;
  scope: number | undefined;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  busy: boolean;
}

export const stagedMafileUnavailable = () =>
  m('Выбранный .maFile недоступен. Выберите файл снова.', 'The selected .maFile is unavailable. Select it again.');

class StagedMafiles {
  private readonly entries = new Map<string, StagedEntry>();
  generation = 0;

  discard(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  clear(): void {
    this.generation++;
    for (const id of this.entries.keys()) this.discard(id);
  }

  stage(name: string, content: string, scope?: number): PickedMafileItem {
    if (Buffer.byteLength(content) > MAX_MAFILE_BYTES) {
      throw new Error(m('Файл слишком большой (> 512 КБ)', 'File is too large (> 512 KB)'));
    }
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.discard(id);
      } else if (scope !== undefined && entry.scope === scope &&
                 name === entry.file.name && content === entry.content) {
        return entry.file;
      }
    }
    if (this.entries.size >= MAX_ENTRIES) {
      throw new Error(m('Достигнут лимит выбранных .maFile (128)', 'The limit of 128 selected .maFiles was reached'));
    }
    const stagedId = randomUUID();
    const file = { name, stagedId, preview: previewGuardInput(content) };
    const timer = setTimeout(() => this.discard(stagedId), TTL_MS);
    timer.unref();
    this.entries.set(stagedId, { file, content, scope, expiresAt: Date.now() + TTL_MS, timer, busy: false });
    return file;
  }

  private find(id: string): StagedEntry | undefined {
    const entry = this.entries.get(id);
    if (entry && Date.now() >= entry.expiresAt) {
      this.discard(id);
      return;
    }
    return entry;
  }

  preview(id: string) {
    return this.find(id)?.file.preview;
  }

  acquire(id: string) {
    const entry = this.find(id);
    if (!entry || entry.busy) return;
    entry.busy = true;
    return {
      name: entry.file.name,
      content: entry.content,
      finish: (committed: boolean) => {
        if (committed) this.discard(id);
        else entry.busy = false;
      },
    };
  }
}

export const stagedMafiles = new StagedMafiles();

export const resolveMafileItems = <T extends MafileSource & { name?: string }>(items: T[]) => {
  const resolved: (Omit<T, 'stagedId' | 'content'> & { content: string })[] = [];
  const acquired: ((committed: boolean) => void)[] = [];
  const errors: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const { stagedId, content, ...metadata } = item;
    if (stagedId === undefined) {
      resolved.push({ ...metadata, content: typeof content === 'string' ? content : '' });
      continue;
    }
    const file = typeof stagedId === 'string' ? stagedMafiles.acquire(stagedId) : undefined;
    if (!file) {
      errors.push(item.name ? item.name + '. ' + stagedMafileUnavailable() : stagedMafileUnavailable());
      continue;
    }
    acquired.push(file.finish);
    resolved.push({ ...metadata, name: file.name, content: file.content });
  }
  return {
    items: resolved,
    errors,
    finish: (committed: boolean) => { for (const finish of acquired) finish(committed); },
  };
};
