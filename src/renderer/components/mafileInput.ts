import type { GuardPreviewInfo, MafileSource } from '@shared/types';

export interface MafilePreview {
  raw: string;
  info: GuardPreviewInfo;
}

export const previewForText = (preview: MafilePreview | null, text: string) =>
  preview && preview.raw === text.trim() ? preview.info : null;

export type MafileSelection = MafileSource & { name: string; preview: GuardPreviewInfo };
export type LocalMafile = MafileSelection & { id: number };

let nextFileId = 0;

export const identifyMafiles = (files: MafileSelection[]): LocalMafile[] =>
  files.map((file) => ({ ...file, id: ++nextFileId }));

export const mergeMafiles = (existing: LocalMafile[], incoming: LocalMafile[]): LocalMafile[] => {
  const merged: LocalMafile[] = [];
  const seen = new Map<string, Set<string>>();
  const stagedIds = new Set<string>();
  for (const file of [...existing, ...incoming]) {
    if (file.stagedId !== undefined) {
      if (stagedIds.has(file.stagedId)) continue;
      stagedIds.add(file.stagedId);
      merged.push(file);
      continue;
    }
    const contents = seen.get(file.name) ?? new Set<string>();
    if (contents.has(file.content)) continue;
    contents.add(file.content);
    seen.set(file.name, contents);
    merged.push(file);
  }
  return merged;
};

export const mafileSource = (file: MafileSelection): MafileSource =>
  file.stagedId === undefined ? { content: file.content } : { stagedId: file.stagedId };
