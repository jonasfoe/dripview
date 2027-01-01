import {
  PLAYGROUND_SAMPLES,
  parseEmbedDiagramFlag,
  parseEmbedMode,
  parseEmbedTheme,
  type EmbedMode,
} from "./protocol";

export function applyEarlyEmbedState(
  win: Window = window,
  doc: Document = document
): EmbedMode | null {
  const params = new URLSearchParams(win.location.search);
  const embedMode = parseEmbedMode(params.get("embed"));
  const requestedTheme = parseEmbedTheme(params.get("theme"));
  const diagramFlag = parseEmbedDiagramFlag(params.get("diagram"));
  const root = doc.documentElement;

  const diagramEnabled =
    diagramFlag !== null ? diagramFlag : embedMode !== "table";
  if (!diagramEnabled) {
    root.classList.add("pg-no-diagram");
    root.dataset.diagram = "off";
  }

  if (embedMode) {
    root.classList.add("pg-embed", `pg-embed-${embedMode}`);
    root.dataset.embedMode = embedMode;

    const requestedSample = params.get("sample");
    const hasExplicitSource = Boolean(
      params.get("url")?.trim() ||
        (requestedSample &&
          PLAYGROUND_SAMPLES.some((s) => s.id === requestedSample))
    );
    if (!hasExplicitSource) {
      root.classList.add("pg-embed-idle");
    }

    root.dataset.theme =
      requestedTheme ??
      (typeof win.matchMedia === "function" &&
      win.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark");
  } else if (requestedTheme) {
    root.dataset.theme = requestedTheme;
  }

  return embedMode;
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  applyEarlyEmbedState();
}
