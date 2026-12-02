/** Stable diagnostic fields shared by sync responses and persisted results. */
export function resultMetadata(r) {
  const {completion,resumable,resumeNote,elapsedMs,mode,stage,outcome,diagnostic,sendMethod,send}=r;
  return Object.fromEntries(Object.entries({completion,resumable,resumeNote,elapsedMs:elapsedMs??completion?.elapsedMs,mode,stage,outcome,diagnostic,sendMethod,send}).filter(([,v])=>v!==undefined));
}
