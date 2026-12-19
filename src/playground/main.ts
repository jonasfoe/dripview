import type { WebviewIncomingMessage } from "../shared/types";
import {
  PUBLIC_REMOTE_DATASETS,
  isRemoteDatasetUri,
  parseRemoteDatasetUri,
} from "../remoteDatasetUri";
import type { HostBridge } from "../webview/bridge";
import {
  PLAYGROUND_SAMPLES,
  type PlaygroundToWorkerMessage,
  type WorkerToPlaygroundMessage,
} from "./protocol";

const HISTORY_STORAGE_KEY = "dripview.playground.history";
const THEME_STORAGE_KEY = "dripview.playground.theme";
const LOCAL_FILE_OPTION_VALUE = "__local__";
const CUSTOM_URL_OPTION_VALUE = "__url__";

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

function triggerBrowserBlobDownload(
  mime: string,
  defaultFileName: string,
  bytes: Uint8Array
): void {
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
  triggerBrowserBlobDownload(mime, defaultFileName, bytes);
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

function updateActiveFileLabels(fileName: string, tooltip?: string): void {
  document.title = `DripView Playground: ${fileName}`;
  const dbNameEl = document.querySelector(".sidebar-footer .db-name");
  if (dbNameEl) {
    dbNameEl.textContent = fileName;
    dbNameEl.setAttribute(
      "title",
      tooltip || `${fileName} (local in-browser DuckDB-Wasm)`
    );
  }
}

function setEphemeralOption(
  select: HTMLSelectElement | null,
  value: string,
  label: string
): void {
  if (!select) return;
  removeEphemeralOptions(select);
  const opt = document.createElement("option");
  opt.value = value;
  opt.textContent = label;
  select.appendChild(opt);
  select.value = value;
}

function removeEphemeralOptions(select: HTMLSelectElement | null): void {
  if (!select) return;
  select.querySelector(`option[value="${LOCAL_FILE_OPTION_VALUE}"]`)?.remove();
  select.querySelector(`option[value="${CUSTOM_URL_OPTION_VALUE}"]`)?.remove();
}

function resolveInitialSource():
  | { kind: "sample"; id: string }
  | { kind: "remote"; rawUri: string } {
  const params = new URLSearchParams(window.location.search);
  const requestedUrl = params.get("url")?.trim();
  if (requestedUrl) {
    return { kind: "remote", rawUri: requestedUrl };
  }
  const requestedSample = params.get("sample");
  if (
    requestedSample &&
    PLAYGROUND_SAMPLES.some((s) => s.id === requestedSample)
  ) {
    return { kind: "sample", id: requestedSample };
  }
  return { kind: "sample", id: PLAYGROUND_SAMPLES[0].id };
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
  let urlModalMode: "open" | "attach" = "open";
  let openUrlModalRef: ((mode: "open" | "attach") => void) | null = null;
  let activeSource:
    | { kind: "sample"; id: string }
    | { kind: "local"; fileName: string; bytes: Uint8Array }
    | { kind: "remote"; rawUri: string } = resolveInitialSource();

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
    removeEphemeralOptions(sampleSelect);
    if (sampleSelect) {
      const prefixed = sampleSelect.querySelector(
        `option[value="sample:${sample.id}"]`
      );
      sampleSelect.value = prefixed ? `sample:${sample.id}` : sample.id;
    }
    activeSource = { kind: "sample", id: sample.id };
    if (updateUrl && typeof window.history?.replaceState === "function") {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete("url");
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

  const loadRemoteUrl = (rawUri: string, updateUrl = true) => {
    const trimmed = rawUri.trim();
    if (!trimmed) return false;
    if (!isRemoteDatasetUri(trimmed)) {
      showToast(
        "error",
        "URI must start with hf://, s3://, gs://, https://, or http://"
      );
      return false;
    }
    let displayLabel = trimmed;
    try {
      const parsed = parseRemoteDatasetUri(trimmed);
      displayLabel = parsed.displayLabel;
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
      return false;
    }

    activeSource = { kind: "remote", rawUri: trimmed };
    const sampleSelect = document.getElementById(
      "playground-sample-select"
    ) as HTMLSelectElement | null;
    const preset = PUBLIC_REMOTE_DATASETS.find((p) => p.uri === trimmed);
    if (preset && sampleSelect?.querySelector(`option[value="remote:${preset.id}"]`)) {
      removeEphemeralOptions(sampleSelect);
      sampleSelect.value = `remote:${preset.id}`;
    } else {
      setEphemeralOption(
        sampleSelect,
        CUSTOM_URL_OPTION_VALUE,
        `URL: ${displayLabel}`
      );
    }

    if (updateUrl && typeof window.history?.replaceState === "function") {
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.delete("sample");
      nextUrl.searchParams.set("url", trimmed);
      window.history.replaceState(null, "", nextUrl.toString());
    }

    updateActiveFileLabels(displayLabel, trimmed);
    worker.postMessage({
      kind: "openRemoteUrl",
      rawUri: trimmed,
      history: readStoredHistory(),
    });
    return true;
  };

  const attachRemoteUrl = (rawUri: string) => {
    const trimmed = rawUri.trim();
    if (!trimmed) return false;
    if (!isRemoteDatasetUri(trimmed)) {
      showToast(
        "error",
        "URI must start with hf://, s3://, gs://, https://, or http://"
      );
      return false;
    }
    try {
      parseRemoteDatasetUri(trimmed);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
      return false;
    }
    worker.postMessage({
      kind: "attachRemoteUrl",
      rawUri: trimmed,
    });
    return true;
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
        setEphemeralOption(
          sampleSelect,
          LOCAL_FILE_OPTION_VALUE,
          `Local: ${file.name}`
        );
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
      case "saveImage":
        triggerBrowserBlobDownload(data.mime, data.defaultFileName, data.bytes);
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
        if (openUrlModalRef && document.getElementById("playground-url-modal")) {
          openUrlModalRef("attach");
          break;
        }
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
        } else if (activeSource.kind === "remote") {
          loadRemoteUrl(activeSource.rawUri, false);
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
      case "wasmReady": {
        const loadingMsg = document.getElementById("loading-message");
        if (loadingMsg && loadingMsg.style.display !== "none") {
          const titleEl = document.getElementById("loading-title");
          const subtitleEl = document.getElementById("loading-subtitle");
          if (titleEl) titleEl.textContent = "Loading dataset…";
          if (subtitleEl) {
            subtitleEl.textContent = "DuckDB-Wasm ready — opening file…";
          }
        }
        break;
      }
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
        const val = sampleSelect.value;
        if (
          val === LOCAL_FILE_OPTION_VALUE ||
          val === CUSTOM_URL_OPTION_VALUE
        ) {
          return;
        }
        if (val.startsWith("remote:")) {
          const id = val.slice("remote:".length);
          const preset = PUBLIC_REMOTE_DATASETS.find((p) => p.id === id);
          if (preset) {
            loadRemoteUrl(preset.uri, true);
          }
          return;
        }
        const sampleId = val.startsWith("sample:")
          ? val.slice("sample:".length)
          : val;
        void loadSample(sampleId, true);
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

    // Remote URL modal (shared for Open Remote Dataset and + Attach Data Source)
    const urlBtn = document.getElementById("playground-url-btn");
    const urlModal = document.getElementById("playground-url-modal");
    const urlModalTitle = document.getElementById("playground-url-modal-title");
    const urlSubmitBtn = document.getElementById("playground-url-submit-btn");
    const attachLocalRow = document.getElementById(
      "playground-attach-local-row"
    );
    const attachLocalBtn = document.getElementById(
      "playground-attach-local-btn"
    );
    const urlCloseBtn = document.getElementById("playground-url-close-btn");
    const urlForm = document.getElementById(
      "playground-url-form"
    ) as HTMLFormElement | null;
    const urlInput = document.getElementById(
      "playground-url-input"
    ) as HTMLInputElement | null;

    const closeUrlModal = () => {
      urlModal?.classList.remove("open");
      urlModal?.setAttribute("aria-hidden", "true");
    };
    const openUrlModal = (mode: "open" | "attach" = "open") => {
      if (!urlModal) return;
      urlModalMode = mode;
      if (urlModalTitle) {
        urlModalTitle.textContent =
          mode === "attach" ? "Attach Data Source" : "Open Remote Dataset";
      }
      if (urlSubmitBtn) {
        urlSubmitBtn.textContent = mode === "attach" ? "Attach" : "Open";
      }
      if (attachLocalRow) {
        attachLocalRow.hidden = mode !== "attach";
      }
      urlModal.classList.add("open");
      urlModal.setAttribute("aria-hidden", "false");
      if (urlInput) {
        urlInput.value =
          mode === "open" && activeSource.kind === "remote"
            ? activeSource.rawUri
            : "";
        window.setTimeout(() => urlInput.focus(), 0);
      }
    };
    openUrlModalRef = openUrlModal;

    urlBtn?.addEventListener("click", () => openUrlModal("open"));
    attachLocalBtn?.addEventListener("click", () => {
      closeUrlModal();
      if (attachInput) {
        attachInput.value = "";
        attachInput.click();
      }
    });
    urlCloseBtn?.addEventListener("click", closeUrlModal);
    urlModal?.addEventListener("click", (ev) => {
      if (ev.target === urlModal) closeUrlModal();
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && urlModal?.classList.contains("open")) {
        closeUrlModal();
      }
    });
    urlForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      if (!urlInput) return;
      const ok =
        urlModalMode === "attach"
          ? attachRemoteUrl(urlInput.value)
          : loadRemoteUrl(urlInput.value, true);
      if (ok) {
        closeUrlModal();
      }
    });
    urlModal
      ?.querySelectorAll<HTMLButtonElement>("[data-remote-uri]")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          const uri = btn.getAttribute("data-remote-uri");
          if (!uri) return;
          const ok =
            urlModalMode === "attach"
              ? attachRemoteUrl(uri)
              : loadRemoteUrl(uri, true);
          if (ok) {
            closeUrlModal();
          }
        });
      });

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

    if (activeSource.kind === "remote") {
      loadRemoteUrl(activeSource.rawUri, false);
    } else if (activeSource.kind === "sample") {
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
