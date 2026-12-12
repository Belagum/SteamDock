import { useCallback, useEffect, useRef, useState } from 'react';

let nextScope = 0;
const newSelection = () => ({ scope: ++nextScope, ids: new Set<string>() });

const discard = (ids: string[]) => {
  if (ids.length > 0) void window.steamDock.guard.discardFiles(ids).catch(() => {});
};

export const useMafilePicker = () => {
  const [initialSelection] = useState(newSelection);
  const current = useRef(initialSelection);

  const clear = useCallback(() => {
    discard([...current.current.ids]);
    current.current = newSelection();
  }, []);
  useEffect(() => clear, [clear]);

  const pick = async (multi: boolean) => {
    const selection = current.current;
    const result = await window.steamDock.guard.pickFiles({ multi, scope: selection.scope });
    const ids = result.files.map((file) => file.stagedId);
    if (selection !== current.current) {
      discard(ids);
      return { canceled: true, files: [], errors: [] };
    }
    for (const id of ids) selection.ids.add(id);
    return result;
  };

  const remove = (id: string | undefined) => {
    if (id && current.current.ids.delete(id)) discard([id]);
  };

  return { pick, remove, clear };
};
