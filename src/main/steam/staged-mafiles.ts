import { randomUUID } from 'node:crypto';
import type { MafileImportRequestItem, MafileItemResult, MafileSource, PickedMafileItem } from '@shared/types';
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

export const invalidMafileInput = () => m('Некорректные данные .maFile', 'Invalid .maFile input');

export const isMafileContent = (value: unknown): value is string =>
  typeof value === 'string' && Buffer.byteLength(value) <= MAX_MAFILE_BYTES;

export const isMafileSource = (input: unknown): input is MafileSource => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { stagedId, content } = input as Partial<MafileSource>;
  return stagedId === undefined ? isMafileContent(content)
    : typeof stagedId === 'string' && stagedId.trim().length > 0 && content === undefined;
};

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

  private expirationTimer(id: string) {
    const timer = setTimeout(() => this.discard(id), TTL_MS);
    timer.unref();
    return timer;
  }

  stage(name: string, content: string, scope?: number): PickedMafileItem {
    if (Buffer.byteLength(content) > MAX_MAFILE_BYTES) {
      throw new Error(m('Файл слишком большой (> 512 КБ)', 'File is too large (> 512 KB)'));
    }
    const now = Date.now();
    for (const [id, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.discard(id);
      } else if (entry.scope === scope &&
                 name === entry.file.name && content === entry.content) {
        clearTimeout(entry.timer);
        entry.expiresAt = now + TTL_MS;
        entry.timer = this.expirationTimer(id);
        return entry.file;
      }
    }
    if (this.entries.size >= MAX_ENTRIES) {
      throw new Error(m('Достигнут лимит выбранных .maFile (128)', 'The limit of 128 selected .maFiles was reached'));
    }
    const stagedId = randomUUID();
    const file = { name, stagedId, preview: previewGuardInput(content) };
    const timer = this.expirationTimer(stagedId);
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

const validMetadata = (item: MafileImportRequestItem, kind: 'guard' | 'bulk') => {
  if (item.name !== undefined && typeof item.name !== 'string') return false;
  const target = [item.targetAccountId, item.targetLogin, item.targetSteamId, item.targetLabel];
  if (kind === 'bulk') {
    // Native selections supply their own file name. Dropped files must supply it for matching.
    return (item.stagedId !== undefined || Boolean(item.name?.trim())) &&
      item.mode === undefined && target.every((value) => value === undefined);
  }
  return target.every((value) => value === undefined || typeof value === 'string') &&
    (item.targetAccountId === undefined || item.targetAccountId.trim().length > 0) &&
    (item.mode === undefined || ['auto', 'standalone', 'replace'].includes(item.mode));
};

export const resolveMafileItems = <T extends MafileImportRequestItem>(items: T[], kind: 'guard' | 'bulk' = 'guard') => {
  const failure = (errors: string[]) => ({ ok: false as const, errors });
  if (!Array.isArray(items)) return failure([invalidMafileInput()]);

  const errors: string[] = [];
  for (const [index, item] of items.entries()) {
    const label = typeof item?.name === 'string' && item.name ? item.name : m('Запись ', 'Item ') + (index + 1);
    const hasStagedId = item?.stagedId !== undefined;
    if (!isMafileSource(item)) {
      errors.push(`${label}. ${hasStagedId ? stagedMafileUnavailable() : invalidMafileInput()}`);
    } else if (!validMetadata(item, kind)) {
      errors.push(`${label}. ${invalidMafileInput()}`);
    }
  }
  if (errors.length) return failure(errors);

  const resolved: (Omit<T, 'stagedId' | 'content'> & { content: string })[] = [];
  const acquired = new Map<string, {
    file: NonNullable<ReturnType<StagedMafiles['acquire']>>;
    indices: Set<number>;
  }>();
  const seen = new Map<string, number>();
  const originalIndices: number[] = [];
  const finish = (results: readonly MafileItemResult[] = []) => {
    for (const { file, indices } of acquired.values()) {
      file.finish([...indices].some((index) => results[index]?.ok));
    }
    acquired.clear();
  };

  try {
    for (const { stagedId, content, ...metadata } of items) {
      let lease = stagedId === undefined ? undefined : acquired.get(stagedId);
      if (stagedId !== undefined && !lease) {
        const file = stagedMafiles.acquire(stagedId);
        if (!file) {
          finish();
          return failure([metadata.name ? `${metadata.name}. ${stagedMafileUnavailable()}` : stagedMafileUnavailable()]);
        }
        lease = { file, indices: new Set() };
        acquired.set(stagedId, lease);
      }
      const name = lease?.file.name ?? metadata.name;
      // File.text() strips the UTF-8 BOM, while Buffer.toString() preserves it.
      const source = (lease?.file.content ?? content!).replace(/^\uFEFF/, '');
      const key = JSON.stringify([name, source, metadata.targetAccountId, metadata.targetLogin,
        metadata.targetSteamId, metadata.targetLabel, metadata.mode ?? 'auto']);
      let index = seen.get(key);
      if (index === undefined) {
        index = resolved.length;
        seen.set(key, index);
        resolved.push({ ...metadata, name, content: source });
      }
      originalIndices.push(index);
      lease?.indices.add(index);
    }
  } catch (err) {
    finish();
    throw err;
  }
  return {
    ok: true as const,
    items: resolved,
    finish,
    resultsForRequest: (results: readonly MafileItemResult[]) => originalIndices.map((index) => results[index]!),
  };
};
