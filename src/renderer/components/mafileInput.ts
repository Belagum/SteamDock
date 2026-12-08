import type { GuardPreviewInfo, PickedMafileItem } from '@shared/types';

export interface MafilePreview {
  raw: string;
  info: GuardPreviewInfo;
}

export const previewForText = (preview: MafilePreview | null, text: string) =>
  preview && preview.raw === text.trim() ? preview.info : null;

export type LocalMafile = PickedMafileItem & { id: number };

let nextFileId = 0;

export const identifyMafiles = (files: PickedMafileItem[]): LocalMafile[] =>
  files.map((file) => ({ ...file, id: ++nextFileId }));

export const mergeMafiles = (existing: LocalMafile[], incoming: LocalMafile[]): LocalMafile[] => {
  const merged: LocalMafile[] = [];
  const seen = new Map<string, Set<string>>();
  for (const file of [...existing, ...incoming]) {
    const contents = seen.get(file.name) ?? new Set<string>();
    if (contents.has(file.content)) continue;
    contents.add(file.content);
    seen.set(file.name, contents);
    merged.push(file);
  }
  return merged;
};
