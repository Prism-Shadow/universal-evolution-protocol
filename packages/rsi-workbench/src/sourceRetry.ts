import type { Source } from './contract';

export type SourceRequest =
  | {kind:'preview' | 'import'; source:Source}
  | {kind:'workspace'; source?:never};

// A global scan can import newly discovered Skills. Only repeat it when the
// scan itself failed; a failed import must go back through user confirmation.
export function retrySourceRead(
  request: SourceRequest | undefined,
  sources: Source[],
  actions: {preview:(source:Source) => void; chooseWorkspace:() => void; scanSkills?:() => void},
) {
  if (!request) return actions.scanSkills?.();
  if (request.kind === 'workspace') return actions.chooseWorkspace();
  if (request.kind === 'preview') {
    const source = sources.find(s => s.source_id === request.source.source_id && s.driver === request.source.driver);
    if (source) actions.preview(source);
  }
}
