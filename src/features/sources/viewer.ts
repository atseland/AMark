// Contract for M5c: opening the source viewer (implemented by stream C3; C2 calls it from citations).

export interface ViewerRequest {
  sourceId: string;
  /** Quote to highlight and scroll to. */
  quote?: string;
  /** Footnote label of the citation that was clicked, for the viewer's header. */
  label?: string;
}

type Opener = (req: ViewerRequest) => void;
let opener: Opener | null = null;

/** C3 registers the real implementation at start-up. */
export function registerSourceViewer(fn: Opener): void {
  opener = fn;
}

/** Shows the source viewer in the browser panel area. A no-op until C3 has registered. */
export function openSourceViewer(req: ViewerRequest): void {
  opener?.(req);
}
