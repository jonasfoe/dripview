import type { WebviewIncomingMessage } from "../shared/types";
import type { HostBridge } from "../webview/bridge";
import {
  PLAYGROUND_SAMPLES,
  type PlaygroundToWorkerMessage,
  type WorkerToPlaygroundMessage,
} from "./protocol";

const HISTORY_STORAGE_KEY = "dripview.playground.history";
const THEME_STORAGE_KEY = "dripview.playground.theme";
const LOCAL_FILE_OPTION_VALUE = "__local__";

type ThemeMode = "dark" | "light";

export interface PlaygroundWorkerLike {
  postMessage(
    msg: PlaygroundToWorkerMessage,
    transfer?: Transferable[]
  ): void;
  addEventListener(
    type: "message",
    listener: (ev: MessageEvent<WorkerToPlaygroundMessage>) => void
  ): void;
  terminate?(): void;
}

export interface PlaygroundBootOptions {
  worker?: PlaygroundWorkerLike;
  fetchImpl?: typeof fetch;
  wasmUrl?: string;
}

function readStoredHistory(): string[] {
  try {
    const raw = window.localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function writeStoredHistory(history: string[]): void {
  try {
    window.localStorage.setItem(
      HISTORY_STORAGE_KEY,
      JSON.stringify(history.slice(0, 50))
    );
  } catch {
    // Ignore storage quota or private-browsing errors.
  }
}

function resolveInitialTheme(): ThemeMode {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark") {
      return stored;
    }
  } catch {
    // Ignore storage errors.
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
  ) {
    return "light";
  }
  return "dark";
}

function applyTheme(theme: ThemeMode): void {
  document.documentElement.dataset.theme = theme;
  if (document.body) {
    document.body.classList.toggle("vscode-dark", theme === "dark");
    document.body.classList.toggle("vscode-light", theme === "light");
  }
  const btn = document.getElementById("playground-theme-btn");
  if (btn) {
    const nextLabel = theme === "dark" ? "light" : "dark";
    btn.setAttribute("title", `Switch to ${nextLabel} theme`);
    btn.setAttribute("aria-label", `Switch to ${nextLabel} theme`);
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors.
  }
}

function triggerBrowserDownload(
  format: "csv" | "parquet" | "json",
  defaultFileName: string,
  bytes: Uint8Array
): void {
  const mime =
    format === "csv"
      ? "text/csv;charset=utf-8"
      : format === "json"
        ? "application/json;charset=utf-8"
        : "application/octet-stream";
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = defaultFileName;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let toastTimer: number | null = null;
function showToast(
  level: "info" | "warn" | "error",
  message: string
): void {
  const el = document.getElementById("playground-toast");
  if (!el) return;
  el.textContent = message;
  el.dataset.level = level;
  el.classList.add("visible");
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
  }
  toastTimer = window.setTimeout(() => {
    el.classList.remove("visible");
    toastTimer = null;
  }, 3600);
}

function updateActiveFileLabels(fileName: string): void {
  document.title = `DripView Playground: ${fileName}`;
  const dbNameEl = document.querySelector(".sidebar-footer .db-name");
  if (dbNameEl) {
    dbNameEl.textContent = fileName;
    dbNameEl.setAttribute("title", `${fileName} (local in-browser DuckDB-Wasm)`);
  }
}

function setLocalOption(select: HTMLSelectElement | null, fileName: string): void {
  if (!select) return;
  let opt = select.querySelector(
    `option[value="${LOCAL_FILE_OPTION_VALUE}"]`
  ) as HTMLOptionElement | null;
  if (!opt) {
    opt = document.createElement("option");
    opt.value = LOCAL_FILE_OPTION_VALUE;
    select.appendChild(opt);
  }
  opt.textContent = `Local: ${fileName}`;
  select.value = LOCAL_FILE_OPTION_VALUE;
}

function removeLocalOption(select: HTMLSelectElement | null): void {
  if (!select) return;
  const opt = select.querySelector(`option[value="${LOCAL_FILE_OPTION_VALUE}"]`);
  opt?.remove();
}

function resolveInitialSampleId(): string {
  const params = new URLSearchParams(window.location.search);
  const requested = params.get("sample");
  if (requested && PLAYGROUND_SAMPLES.some((s) => s.id === requested)) {
    return requested;
  }
  return PLAYGROUND_SAMPLES[0].id;
}

export function initPlayground(opts: PlaygroundBootOptions = {}): {
  bridge: HostBridge;
  worker: PlaygroundWorkerLike;
} {
  const fetchFn = opts.fetchImpl ?? window.fetch.bind(window);
  const worker: PlaygroundWorkerLike =
    opts.worker ?? new Worker("./worker.js");
  const wasmUrl =
    opts.wasmUrl ??
    new URL("./wasm/duckdb-eh.wasm", window.location.href).href;

  const uiHandlers = new Set<(msg: WebviewIncomingMessage) => void>();
  let activeSource:
    | { kind: "sample"; id: string }
    | { kind: "local"; fileName: string; bytes: Uint8Array } = {
    kind: "sample",
    id: resolveInitialSampleId(),
  };

  const bridge: HostBridge = {
    postMessage(msg) {
      worker.postMessage({ kind: "uiMessage", msg });
    },
    onMessage(handler) {
      uiHandlers.add(handler);
      return () => {
        uiHandlers.delete(handler);
      };
    },
  };
  window.__DRIPVIEW_BRIDGE__ = bridge;

  // Apply theme immediately to avoid a flash of the wrong palette.
  let currentTheme = resolveInitialTheme();
  applyTheme(currentTheme);

  const sendOpenFile = (fileName: string, bytes: Uint8Array) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    updateActiveFileLabels(fileName);
    worker.postMessage(
      {
        kind: "openFile",
        fileName,
        bytes: copy,
        history: readStoredHistory(),
      },
      [copy.buffer]
    );
  };

  const sendAttachFile = (fileName: string, bytes: Uint8Array) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    worker.postMessage(
      { kind: "attachFile", fileName, bytes: copy },
      [copy.buffer]
    );
  };

  const loadSample = async (sampleId: string, updateUrl = true) => {
    const sample =
      PLAYGROUND_SAMPLES.find((s) => s.id === sampleId) ?? PLAYGROUND_SAMPLES[0];
    const sampleSelect = document.getElementById(
      "playground-sample-select"
    ) as HTMLSelectElement | null;
    removeLocalOption(sampleSelect);
    if (sampleSelect) {
      sampleSelect.value = sample.id;
    }
    activeSource = { kind: "sample", id: sample.id };
    if (updateUrl && typeof window.history?.replaceState === "function") {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("sample", sample.id);
      window.history.replaceState(null, "", nextUrl.toString());
    }
    try {
      const resp = await fetchFn(`./samples/${sample.fileName}`);
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} loading ${sample.fileName}`);
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      sendOpenFile(sample.fileName, bytes);
    } catch (err) {
      const msg = `Failed to load sample ${sample.fileName}: ${err instanceof Error ? err.message : String(err)}`;
      showToast("error", msg);
      for (const h of uiHandlers) {
        h({ type: "error", message: msg });
      }
    }
  };

  const loadLocalFile = async (file: File, mode: "open" | "attach") => {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (mode === "attach") {
        sendAttachFile(file.name, bytes);
        showToast("info", `Attached ${file.name} locally`);
      } else {
        const cached = new Uint8Array(bytes.byteLength);
        cached.set(bytes);
        activeSource = { kind: "local", fileName: file.name, bytes: cached };
        const sampleSelect = document.getElementById(
          "playground-sample-select"
        ) as HTMLSelectElement | null;
        setLocalOption(sampleSelect, file.name);
        sendOpenFile(file.name, bytes);
      }
    } catch (err) {
      showToast(
        "error",
        `Failed to read ${file.name}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  worker.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    switch (data.kind) {
      case "uiMessage":
        for (const handler of uiHandlers) {
          handler(data.msg);
        }
        break;
      case "saveExport":
        triggerBrowserDownload(data.format, data.defaultFileName, data.bytes);
        break;
      case "writeClipboard":
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(data.text).catch(() => {
            showToast("warn", "Clipboard access blocked by browser");
          });
        }
        break;
      case "saveHistory":
        writeStoredHistory(data.history);
        break;
      case "requestAttachFile": {
        const attachInput = document.getElementById(
          "playground-attach-input"
        ) as HTMLInputElement | null;
        if (attachInput) {
          attachInput.value = "";
          attachInput.click();
        }
        break;
      }
      case "requestReload":
        if (activeSource.kind === "local") {
          const copy = new Uint8Array(activeSource.bytes.byteLength);
          copy.set(activeSource.bytes);
          worker.postMessage(
            {
              kind: "reloadFile",
              fileName: activeSource.fileName,
              bytes: copy,
            },
            [copy.buffer]
          );
        } else {
          void loadSample(activeSource.id, false);
        }
        break;
      case "notify":
        showToast(data.level, data.message);
        break;
      case "fileOpened":
        updateActiveFileLabels(data.fileName);
        break;
    }
  });

  worker.postMessage({ kind: "initWasm", wasmUrl });

  const wireDom = () => {
    applyTheme(currentTheme);

    const sampleSelect = document.getElementById(
      "playground-sample-select"
    ) as HTMLSelectElement | null;
    if (sampleSelect) {
      sampleSelect.addEventListener("change", () => {
        if (sampleSelect.value === LOCAL_FILE_OPTION_VALUE) return;
        void loadSample(sampleSelect.value, true);
      });
    }

    const openBtn = document.getElementById("playground-open-btn");
    const openInput = document.getElementById(
      "playground-open-input"
    ) as HTMLInputElement | null;
    if (openBtn && openInput) {
      openBtn.addEventListener("click", () => {
        openInput.value = "";
        openInput.click();
      });
      openInput.addEventListener("change", () => {
        const file = openInput.files?.[0];
        if (file) void loadLocalFile(file, "open");
      });
    }

    const attachInput = document.getElementById(
      "playground-attach-input"
    ) as HTMLInputElement | null;
    if (attachInput) {
      attachInput.addEventListener("change", () => {
        const file = attachInput.files?.[0];
        if (file) void loadLocalFile(file, "attach");
      });
    }

    const themeBtn = document.getElementById("playground-theme-btn");
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        currentTheme = currentTheme === "dark" ? "light" : "dark";
        applyTheme(currentTheme);
      });
    }

    // Full-window drag & drop overlay (Shift+Drop attaches to active session)
    const overlay = document.getElementById("playground-drop-overlay");
    let dragDepth = 0;
    const hasFiles = (ev: DragEvent) =>
      Array.from(ev.dataTransfer?.types ?? []).includes("Files");

    window.addEventListener("dragenter", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      dragDepth += 1;
      overlay?.classList.add("active");
    });
    window.addEventListener("dragover", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) {
        ev.dataTransfer.dropEffect = "copy";
      }
    });
    window.addEventListener("dragleave", (ev) => {
      if (!hasFiles(ev)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        overlay?.classList.remove("active");
      }
    });
    window.addEventListener("drop", (ev) => {
      if (!hasFiles(ev)) return;
      ev.preventDefault();
      dragDepth = 0;
      overlay?.classList.remove("active");
      const file = ev.dataTransfer?.files?.[0];
      if (file) {
        void loadLocalFile(file, ev.shiftKey ? "attach" : "open");
      }
    });

    if (activeSource.kind === "sample") {
      void loadSample(activeSource.id, false);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", wireDom, { once: true });
  } else {
    wireDom();
  }

  return { bridge, worker };
}

if (typeof window !== "undefined" && !window.__DRIPVIEW_BRIDGE__) {
  initPlayground();
}
