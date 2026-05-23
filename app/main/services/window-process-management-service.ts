import {
  BrowserWindow,
  BrowserWindowConstructorOptions,
  Menu,
  Rectangle,
  Tray,
  app,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  screen,
  shell,
} from "electron";
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { errorcatching } from "@/base/error";
import { Eventable } from "@/base/event";
import { createDecorator } from "@/base/injection/injection";
import { Process } from "@/base/process-id";
import { WindowStorage } from "@/base/window-storage";
import {
  IPreferenceService,
  PreferenceService,
} from "@/main/services/preference-service";

interface WindowOptions extends BrowserWindowConstructorOptions {
  entry: string;
}

export enum APPTheme {
  System = "system",
  Light = "light",
  Dark = "dark",
}

export interface IWindowProcessManagementServiceState {
  serviceReady: string;
  requestPort: string;
  destroyed: string;
  rendererProcess: string;
  viewerOpenRequest: {
    fileURL: string;
    search: string;
    page?: number;
    requestedAt: number;
  } | null;
  readerNavigationRequest: {
    direction: "back" | "forward";
    requestedAt: number;
  } | null;
  [key: string]: any;
}

interface INativeReaderViewState {
  bounds: Rectangle;
  fileURL: string;
  search: string;
  page?: number;
  zoom?: number;
}

export const IWindowProcessManagementService = createDecorator(
  "windowProcessManagementService"
);

export class WindowProcessManagementService extends Eventable<IWindowProcessManagementServiceState> {
  public browserWindows: WindowStorage;
  private _tray?: Tray;
  private _isQuitting = false;
  private _nativeReaderWindow?: BrowserWindow;
  private _nativeReaderViewState?: INativeReaderViewState;
  private _nativeReaderURL = "";
  private _nativeReaderHighlightTimer?: ReturnType<typeof setTimeout>;
  private _nativeReaderHighlightCandidates: string[] = [];
  private _nativeReaderHighlightIndex = 0;
  private _nativeReaderFindRequestId = 0;
  private _nativeReaderHighlightAttempts = 0;
  private _nativeReaderHighlightWindow?: BrowserWindow;
  private _nativeReaderHighlightOverlayTimer?: ReturnType<typeof setTimeout>;

  constructor(
    @IPreferenceService private readonly _preferenceService: PreferenceService
  ) {
    super("windowProcessManagementService", {
      serviceReady: "",
      requestPort: "",
      destroyed: "",
      rendererProcess: "",
      viewerOpenRequest: null,
      readerNavigationRequest: null,
    });

    this.browserWindows = new WindowStorage();

    ipcMain.on("request-port", (event, senderID) => {
      this.fire({ requestPort: senderID });
    });

    app.on("before-quit", () => {
      this._isQuitting = true;
    });
  }

  public isQuitting(): boolean {
    return this._isQuitting;
  }

  private _isWindowAlive(win?: BrowserWindow | null): win is BrowserWindow {
    return !!win && !win.isDestroyed();
  }

  private _safeClose(win?: BrowserWindow | null) {
    if (!this._isWindowAlive(win)) return;
    try {
      win.close();
    } catch {
      // Ignore close races during shutdown.
    }
  }

  private _safeDestroy(win?: BrowserWindow | null) {
    if (!this._isWindowAlive(win)) return;
    try {
      win.destroy();
    } catch {
      // Ignore destroy races during shutdown.
    }
  }

  private _safeHide(win?: BrowserWindow | null) {
    if (!this._isWindowAlive(win)) return;
    try {
      win.hide();
    } catch {
      // Ignore hide races during shutdown.
    }
  }

  private _isManagedChildWindowId(id: string) {
    return id === Process.reader || id === Process.readerHighlight;
  }

  private _registerManagedWindow(id: string, win: BrowserWindow) {
    if (this.browserWindows.has(id)) {
      this.browserWindows.destroy(id);
    }

    this.browserWindows.set(id, win);
    win.on("closed", () => {
      this.browserWindows.remove(id);
      this.fire({ destroyed: id });
    });
  }

  /**
   * Create Process with a BrowserWindow
   * @param id - window id
   * @param options - window options
   * @param eventCallbacks - callbacks for events
   * @param additionalHeaders - additional response headers for the window
   */
  @errorcatching("Failed to create window.", true, "WinProcessManagement")
  create(
    id: string,
    options: WindowOptions,
    eventCallbacks?: Record<string, (win: BrowserWindow, event?: any) => void>,
    additionalHeaders?: Record<string, string>
  ) {
    if (this.browserWindows.has(id)) {
      this.browserWindows.destroy(id);
    }

    const { entry, ...windowOptions } = options;
    if (process.platform === "win32" && !windowOptions.icon) {
      const icon = this._getAppIcon();
      if (icon) {
        windowOptions.icon = icon;
      }
    }

    this.browserWindows.set(id, new BrowserWindow(windowOptions));
    const win = this.browserWindows.get(id);
    let didDestroy = false;
    win.on("closed", () => {
      if (didDestroy) {
        return;
      }
      didDestroy = true;
      this.browserWindows.remove(id);
      this.fire({ destroyed: id });
    });
    win.on("app-command", (event, command) => {
      this._handleReaderNavigationCommand(command, event);
    });

    win.webContents.on(
      "did-fail-load",
      (_event, code, description, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        const detail = `Window: ${id}\nCode: ${code}\nReason: ${description}\nURL: ${validatedURL}`;
        console.error("[Window] did-fail-load", detail);
        try {
          dialog.showErrorBox(`${app.getName()} Load Failed`, detail);
        } catch {}
      }
    );
    win.webContents.on("render-process-gone", (_event, details) => {
      const detail = `Window: ${id}\nReason: ${details.reason}\nExit code: ${details.exitCode}`;
      console.error("[Window] render-process-gone", detail);
      try {
        dialog.showErrorBox(`${app.getName()} Renderer Crashed`, detail);
      } catch {}
    });

    if (additionalHeaders) {
      win.webContents.session.webRequest.onHeadersReceived(
        (details, callback) => {
          callback({
            responseHeaders: {
              ...details.responseHeaders,
              ...additionalHeaders,
            },
          });
        }
      );
    }

    const entryURL = this._constructEntryURL(entry);
    if (entryURL.startsWith("http")) {
      win.loadURL(entryURL);
    } else {
      win.loadFile(entryURL);
    }

    // Make external links open with the browser, but keep the PDF viewer
    // windows inside the application.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (
        url.includes(process.env.VITE_DEV_SERVER_URL || "") &&
        process.env.NODE_ENV === "development"
      ) {
        return { action: "allow" };
      }

      if (this._isInternalViewerURL(url)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            title: `${app.getName()} PDF Viewer`,
            width: 980,
            height: 760,
            minWidth: 720,
            minHeight: 520,
            webPreferences: {
              webSecurity: false,
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
            },
          },
        };
      }

      if (url.startsWith("http")) {
        shell.openExternal(url);
      }
      return { action: "deny" };
    });
    win.webContents.on("will-navigate", (e, url) => {
      if (
        url.includes(process.env.VITE_DEV_SERVER_URL || "") &&
        process.env.NODE_ENV === "development"
      ) {
        return;
      }
      if (this._isInternalViewerURL(url)) {
        return;
      }
      e.preventDefault();
      shell.openExternal(url);
    });

    nativeTheme.themeSource = this._preferenceService.get("preferedTheme") as
      | "dark"
      | "light"
      | "system";

    this._setNonMacSpecificStyles(win);

    for (const eventName of [
      "ready-to-show",
      "blur",
      "focus",
      "close",
      "show",
      "minimize",
      "restore",
      "unmaximize",
      "maximize",
      "move",
      "resize",
    ]) {
      win.on(eventName as any, (e) => {
        this.fire({ [id]: eventName });

        if (eventCallbacks && eventCallbacks[eventName]) {
          eventCallbacks[eventName](win, e);
        }

        if (
          id === Process.renderer &&
          ["move", "resize", "maximize", "unmaximize"].includes(eventName)
        ) {
          this._layoutNativeReaderWindow();
        }
        if (id === Process.renderer && eventName === "minimize") {
          this._hideNativeReaderWindowForParentMinimize();
        }
        if (id === Process.renderer && ["show", "restore"].includes(eventName)) {
          this._restoreNativeReaderWindowAfterParentShow();
        }
      });
    }

    this.fire({ [id]: "created" });
  }

  private _handleReaderNavigationCommand(
    command: string,
    event?: { preventDefault?: () => void }
  ) {
    const direction =
      command === "browser-backward"
        ? "back"
        : command === "browser-forward"
          ? "forward"
          : null;
    if (!direction) {
      return false;
    }

    event?.preventDefault?.();
    this.fire({
      readerNavigationRequest: {
        direction,
        requestedAt: Date.now(),
      },
    });
    return true;
  }

  private _toPDFFileURL(value: string) {
    if (/^(?:file|https?):\/\//i.test(value)) {
      return encodeURI(value);
    }

    const normalized = value.replace(/\\/g, "/");
    if (/^[a-z]:\//i.test(normalized)) {
      return encodeURI(`file:///${normalized}`);
    }
    if (normalized.startsWith("/")) {
      return encodeURI(`file://${normalized}`);
    }
    return value;
  }

  private _nativeReaderViewURL(state: INativeReaderViewState) {
    const entryURL = this._constructEntryURL("index_reader.html");
    const readerURL = entryURL.startsWith("http")
      ? new URL(entryURL)
      : new URL(pathToFileURL(entryURL).href);
    const append = (key: string, value: string | number | undefined) => {
      if (value === undefined || value === "") {
        return;
      }
      readerURL.searchParams.set(key, `${value}`);
    };

    append("file", state.fileURL);
    append("page", state.page);
    append("zoom", state.zoom);
    append("search", state.search);

    return readerURL.href;
  }

  private _ensureNativeReaderWindow() {
    const parent = this.browserWindows.get(Process.renderer);
    if (!this._isWindowAlive(parent)) {
      return null;
    }

    const managedReaderWindow = this.browserWindows.get(Process.reader);
    if (this._isWindowAlive(managedReaderWindow)) {
      this._nativeReaderWindow = managedReaderWindow;
      return managedReaderWindow;
    }

    if (this._isWindowAlive(this._nativeReaderWindow)) {
      this._registerManagedWindow(Process.reader, this._nativeReaderWindow);
      return this._nativeReaderWindow;
    }

    const readerWindow = new BrowserWindow({
      parent,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: "#52525b",
      webPreferences: {
        webSecurity: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    this._registerManagedWindow(Process.reader, readerWindow);
    readerWindow.setMenu(null);
    readerWindow.on("closed", () => {
      this._nativeReaderWindow = undefined;
      this._nativeReaderURL = "";
      this._nativeReaderHighlightCandidates = [];
      this._nativeReaderFindRequestId = 0;
      this._hideNativeReaderHighlightOverlay();
    });
    readerWindow.on("app-command", (event, command) => {
      this._handleReaderNavigationCommand(command, event);
    });
    readerWindow.webContents.on("before-input-event", (event, input) => {
      if (
        input.key === "BrowserBack" ||
        input.key === "BrowserForward" ||
        (input.alt && (input.key === "ArrowLeft" || input.key === "ArrowRight"))
      ) {
        const direction =
          input.key === "BrowserBack" || input.key === "ArrowLeft"
            ? "browser-backward"
            : "browser-forward";
        if (this._handleReaderNavigationCommand(direction, event)) {
          event.preventDefault();
        }
      }
    });
    readerWindow.webContents.on("found-in-page", (_event, result) => {
      this._handleNativeReaderFindResult(result);
    });
    readerWindow.webContents.on("will-navigate", (event, url) => {
      if (!url.startsWith("papermind-reader://")) {
        return;
      }

      event.preventDefault();
      try {
        const parsed = new URL(url);
        if (parsed.hostname === "navigate") {
          this._handleReaderNavigationCommand(
            parsed.pathname.includes("forward")
              ? "browser-forward"
              : "browser-backward",
            event
          );
        }
      } catch {
        // Ignore malformed reader control URLs.
      }
    });
    readerWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith("papermind-reader://")) {
        try {
          const parsed = new URL(url);
          if (parsed.hostname === "navigate") {
            this._handleReaderNavigationCommand(
              parsed.pathname.includes("forward")
                ? "browser-forward"
                : "browser-backward"
            );
          }
        } catch {
          // Ignore malformed reader control URLs.
        }
        return { action: "deny" };
      }
      if (url.startsWith("http")) {
        shell.openExternal(url);
      }
      return { action: "deny" };
    });

    this._nativeReaderWindow = readerWindow;
    return readerWindow;
  }

  private _nativeReaderHighlightTexts(search: string) {
    const normalized = `${search || ""}`
      .replace(/\s+/g, " ")
      .trim();
    if (!normalized) {
      return [];
    }

    const candidates = [
      normalized,
      ...normalized.split(/(?<=[.!?。！？;；])\s+/g),
      normalized.slice(0, 180),
      normalized.slice(0, 120),
      normalized.slice(0, 80),
    ]
      .map((candidate) => candidate.replace(/\s+/g, " ").trim())
      .filter((candidate) => candidate.length >= 8);

    return Array.from(new Set(candidates));
  }

  private _scheduleNativeReaderHighlight(delay = 500) {
    if (this._nativeReaderHighlightTimer) {
      clearTimeout(this._nativeReaderHighlightTimer);
    }

    const search = `${this._nativeReaderViewState?.search || ""}`.trim();
    if (!search || !this._isWindowAlive(this._nativeReaderWindow)) {
      return;
    }

    this._nativeReaderHighlightTimer = setTimeout(() => {
      this._startNativeReaderHighlight(search);
    }, delay);
  }

  private _startNativeReaderHighlight(search: string) {
    const readerWindow = this._nativeReaderWindow;
    if (!this._isWindowAlive(readerWindow)) {
      return;
    }

    this._nativeReaderHighlightCandidates = this._nativeReaderHighlightTexts(search);
    this._nativeReaderHighlightIndex = 0;
    this._nativeReaderHighlightAttempts += 1;
    readerWindow.webContents.stopFindInPage("clearSelection");
    this._hideNativeReaderHighlightOverlay();
    this._findNextNativeReaderHighlightCandidate();
  }

  private _findNextNativeReaderHighlightCandidate() {
    const readerWindow = this._nativeReaderWindow;
    if (!this._isWindowAlive(readerWindow)) {
      return;
    }

    const candidate =
      this._nativeReaderHighlightCandidates[this._nativeReaderHighlightIndex];
    if (!candidate) {
      this._nativeReaderFindRequestId = 0;
      return;
    }

    this._nativeReaderFindRequestId = readerWindow.webContents.findInPage(
      candidate,
      {
        forward: true,
        findNext: false,
        matchCase: false,
      }
    );
  }

  private _handleNativeReaderFindResult(result: {
    requestId: number;
    matches: number;
    finalUpdate: boolean;
    selectionArea?: Rectangle;
  }) {
    if (
      !result.finalUpdate ||
      result.requestId !== this._nativeReaderFindRequestId ||
      !this._isWindowAlive(this._nativeReaderWindow)
    ) {
      return;
    }

    if (result.matches > 0) {
      if (result.selectionArea) {
        this._showNativeReaderHighlightOverlay(result.selectionArea);
      }
      return;
    }

    this._nativeReaderHighlightIndex += 1;
    if (
      this._nativeReaderHighlightIndex >=
      this._nativeReaderHighlightCandidates.length
    ) {
      this._nativeReaderWindow.webContents.stopFindInPage("clearSelection");
      if (this._nativeReaderHighlightAttempts < 4) {
        this._scheduleNativeReaderHighlight(900);
      }
      return;
    }

    this._findNextNativeReaderHighlightCandidate();
  }

  private _ensureNativeReaderHighlightWindow() {
    const readerWindow = this._nativeReaderWindow;
    if (!this._isWindowAlive(readerWindow)) {
      return null;
    }

    const managedOverlayWindow = this.browserWindows.get(
      Process.readerHighlight
    );
    if (this._isWindowAlive(managedOverlayWindow)) {
      this._nativeReaderHighlightWindow = managedOverlayWindow;
      return managedOverlayWindow;
    }

    if (this._isWindowAlive(this._nativeReaderHighlightWindow)) {
      this._registerManagedWindow(
        Process.readerHighlight,
        this._nativeReaderHighlightWindow
      );
      return this._nativeReaderHighlightWindow;
    }

    const overlayWindow = new BrowserWindow({
      parent: readerWindow,
      frame: false,
      show: false,
      transparent: true,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: "#00000000",
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });

    overlayWindow.setIgnoreMouseEvents(true, { forward: true });
    this._registerManagedWindow(Process.readerHighlight, overlayWindow);
    overlayWindow.setMenu(null);
    overlayWindow.on("closed", () => {
      this._nativeReaderHighlightWindow = undefined;
    });
    this._nativeReaderHighlightWindow = overlayWindow;
    return overlayWindow;
  }

  private _layoutNativeReaderHighlightWindow() {
    const readerWindow = this._nativeReaderWindow;
    const overlayWindow = this._nativeReaderHighlightWindow;
    if (!this._isWindowAlive(readerWindow) || !this._isWindowAlive(overlayWindow)) {
      return;
    }

    overlayWindow.setBounds(readerWindow.getBounds());
  }

  private _showNativeReaderHighlightOverlay(selectionArea: Rectangle) {
    if (selectionArea.width <= 0 || selectionArea.height <= 0) {
      return;
    }

    const overlayWindow = this._ensureNativeReaderHighlightWindow();
    if (!overlayWindow) {
      return;
    }

    this._layoutNativeReaderHighlightWindow();
    const html = this._nativeReaderHighlightOverlayHTML(selectionArea);
    overlayWindow.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
    );
    if (!overlayWindow.isVisible()) {
      overlayWindow.showInactive();
    }

    if (this._nativeReaderHighlightOverlayTimer) {
      clearTimeout(this._nativeReaderHighlightOverlayTimer);
    }
    this._nativeReaderHighlightOverlayTimer = setTimeout(() => {
      this._hideNativeReaderHighlightOverlay();
    }, 12000);
  }

  private _hideNativeReaderHighlightOverlay() {
    if (this._nativeReaderHighlightOverlayTimer) {
      clearTimeout(this._nativeReaderHighlightOverlayTimer);
      this._nativeReaderHighlightOverlayTimer = undefined;
    }
    if (this._isWindowAlive(this._nativeReaderHighlightWindow)) {
      this._nativeReaderHighlightWindow.hide();
    }
  }

  private _destroyNativeReaderWindows() {
    if (this._nativeReaderHighlightTimer) {
      clearTimeout(this._nativeReaderHighlightTimer);
      this._nativeReaderHighlightTimer = undefined;
    }
    if (this._nativeReaderHighlightOverlayTimer) {
      clearTimeout(this._nativeReaderHighlightOverlayTimer);
      this._nativeReaderHighlightOverlayTimer = undefined;
    }

    this._nativeReaderViewState = undefined;
    this._nativeReaderURL = "";
    this._nativeReaderHighlightCandidates = [];
    this._nativeReaderFindRequestId = 0;
    this._nativeReaderHighlightAttempts = 0;

    this.browserWindows.destroy(Process.readerHighlight);
    this._nativeReaderHighlightWindow = undefined;
    this.browserWindows.destroy(Process.reader);
    this._nativeReaderWindow = undefined;
  }

  private _nativeReaderHighlightOverlayHTML(selectionArea: Rectangle) {
    const x = Math.max(0, selectionArea.x);
    const y = Math.max(0, selectionArea.y);
    const width = Math.max(4, selectionArea.width);
    const height = Math.max(4, selectionArea.height);

    return `
<!doctype html>
<html>
  <head>
    <meta charset="UTF-8" />
    <style>
      html, body {
        width: 100%;
        height: 100%;
        margin: 0;
        overflow: hidden;
        background: transparent;
        pointer-events: none;
      }
      .highlight {
        position: absolute;
        left: ${x}px;
        top: ${y}px;
        width: ${width}px;
        height: ${height}px;
        border-radius: 2px;
        background: rgba(255, 214, 10, 0.42);
        outline: 2px solid rgba(245, 158, 11, 0.85);
        box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.24);
      }
    </style>
  </head>
  <body>
    <div class="highlight"></div>
  </body>
</html>`;
  }

  private _layoutNativeReaderWindow() {
    if (!this._nativeReaderViewState) {
      return;
    }

    const parent = this.browserWindows.get(Process.renderer);
    const readerWindow = this._nativeReaderWindow;
    if (!this._isWindowAlive(parent) || !this._isWindowAlive(readerWindow)) {
      return;
    }

    const parentBounds = parent.getContentBounds();
    const bounds = this._nativeReaderViewState.bounds;
    readerWindow.setBounds({
      x: Math.round(parentBounds.x + bounds.x),
      y: Math.round(parentBounds.y + bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height)),
    });
    this._layoutNativeReaderHighlightWindow();
  }

  private _hideNativeReaderWindowForParentMinimize() {
    if (this._isWindowAlive(this._nativeReaderWindow)) {
      this._nativeReaderWindow.hide();
    }
    this._hideNativeReaderHighlightOverlay();
  }

  private _restoreNativeReaderWindowAfterParentShow() {
    if (!this._nativeReaderViewState) {
      return;
    }

    const readerWindow = this._ensureNativeReaderWindow();
    if (!readerWindow) {
      return;
    }

    this._layoutNativeReaderWindow();
    readerWindow.showInactive();
    readerWindow.webContents.invalidate();

    setTimeout(() => {
      if (
        !this._nativeReaderViewState ||
        !this._isWindowAlive(this._nativeReaderWindow)
      ) {
        return;
      }

      this._layoutNativeReaderWindow();
      this._nativeReaderWindow.showInactive();
      this._nativeReaderWindow.webContents.invalidate();
    }, 80);
  }

  createMainRenderer() {
    const windowSize = this._preferenceService.get("windowSize") as {
      height: number;
      width: number;
    };
    return this.create(
      Process.renderer,
      {
        entry: "index.html",
        title: app.getName(),
        width: windowSize.width,
        height: windowSize.height,
        minWidth: 600,
        minHeight: 400,
        useContentSize: true,
        webPreferences: {
          preload: fileURLToPath(
            new URL("../preload/preload.mjs", import.meta.url)
          ),
          webSecurity: false,
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: false,
          enableBlinkFeatures: "CSSColorSchemeUARendering",
        },
        frame: false,
        backgroundColor: "#ffffff",
        vibrancy: "sidebar",
        visualEffectState: "active",
      },
      {
        close: (win: BrowserWindow, event?: any) => {
          const closeToTray = this._preferenceService.get("closeToTray");

          if (closeToTray && !this._isQuitting) {
            event?.preventDefault?.();
            this._hideNativeReaderWindowForParentMinimize();
            for (const [windowId, window] of Object.entries(
              this.browserWindows.all()
            )) {
              if (windowId !== Process.renderer) {
                this._safeHide(window);
              }
            }
            win.hide();
            this._ensureTray(win);
            return;
          }

          const winSize = win.getNormalBounds();
          if (winSize) {
            this._preferenceService.set({
              windowSize: {
                width: winSize.width,
                height: winSize.height,
              },
            });
          }

          for (const [windowId, window] of Object.entries(
            this.browserWindows.all()
          )) {
            if (windowId !== Process.renderer) {
              this._safeClose(window);
            }
          }
          this._destroyNativeReaderWindows();
          this._safeDestroy(this.browserWindows.get(Process.renderer));

          if (process.platform !== "darwin") app.quit();
        },
      }
    );
  }

  createQuickpasteRenderer() {
    const options: WindowOptions = {
      entry: "index_quickpaste.html",
      title: "Quickpaste",
      width: 600,
      height: 88,
      minWidth: 600,
      minHeight: 88,
      maxWidth: 600,
      maxHeight: 620,
      useContentSize: true,
      webPreferences: {
        preload: fileURLToPath(
          new URL("../preload/preload_quickpaste.mjs", import.meta.url)
        ),
        webSecurity: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
        enableBlinkFeatures: "CSSColorSchemeUARendering",
      },
      frame: false,
      vibrancy: "sidebar",
      visualEffectState: "active",
      show: false,
    };
    if (os.platform() === "darwin") {
      options["type"] = "panel";
    }

    this.create(Process.quickpaste, options, {
      blur: (win: BrowserWindow) => {
        win.setSize(600, 88);
        win.hide();
      },

      focus: (win: BrowserWindow) => {
        win.setSize(600, 88);
      },
      show: (win: BrowserWindow) => {
        win.setSize(600, 88);
      },
    });

    if (os.platform() === "darwin") {
      this.browserWindows
        .get(Process.quickpaste)
        .setVisibleOnAllWorkspaces(true);
    }
  }

  @errorcatching("Failed to open the PDF viewer.", true, "WinProcessManagement")
  openViewer(fileURL: string, search = "", page?: number) {
    if (!fileURL) {
      return;
    }
    this.fire({
      viewerOpenRequest: {
        fileURL,
        search: `${search || ""}`.trim(),
        page,
        requestedAt: Date.now(),
      },
    });

    const mainWindow = this.browserWindows.get(Process.renderer);
    if (this._isWindowAlive(mainWindow)) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  }

  showNativeReaderView(state: INativeReaderViewState) {
    if (!state.fileURL || state.bounds.width <= 0 || state.bounds.height <= 0) {
      this.hideNativeReaderView();
      return;
    }

    const readerWindow = this._ensureNativeReaderWindow();
    if (!readerWindow) {
      return;
    }

    this._nativeReaderViewState = {
      ...state,
      search: `${state.search || ""}`.trim(),
    };
    this._layoutNativeReaderWindow();

    const nextURL = this._nativeReaderViewURL(this._nativeReaderViewState);
    if (nextURL !== this._nativeReaderURL) {
      this._nativeReaderURL = nextURL;
      this._nativeReaderHighlightAttempts = 0;
      readerWindow.loadURL(nextURL);
    }

    if (!readerWindow.isVisible()) {
      readerWindow.showInactive();
    }
  }

  hideNativeReaderView() {
    this._nativeReaderViewState = undefined;
    if (this._nativeReaderHighlightTimer) {
      clearTimeout(this._nativeReaderHighlightTimer);
      this._nativeReaderHighlightTimer = undefined;
    }
    this._nativeReaderHighlightCandidates = [];
    this._nativeReaderFindRequestId = 0;
    this._nativeReaderHighlightAttempts = 0;
    this._hideNativeReaderHighlightOverlay();
    if (this._isWindowAlive(this._nativeReaderWindow)) {
      this._nativeReaderWindow.webContents.stopFindInPage("clearSelection");
      this._nativeReaderWindow.hide();
    }
  }

  /**
   * Destroy the window with the given id.
   * @param windowId - The id of the window to be destroyed
   */
  destroy(windowId: string) {
    this.browserWindows.destroy(windowId);
  }

  /**
   * Fire the serviceReady event. This event is fired when the service of the window is ready to be used by other processes.
   * @param windowId - The id of the window that fires the event
   */
  fireServiceReady(windowId: string) {
    this.fire({ serviceReady: windowId });
  }

  /**
   * Show the window with the given id.
   * @param windowId - The id of the window to be shown
   */
  show(windowId: string) {
    const win = this.browserWindows.get(windowId);
    if (this._isWindowAlive(win)) {
      win.show();
    }
  }

  /**
   * Hide the window with the given id.
   * @param windowId - The id of the window to be hidden
   */
  hide(windowId: string, restoreFocus = false) {
    const win = this.browserWindows.get(windowId);
    if (this._isWindowAlive(win)) {
      if (restoreFocus) {
        if (os.platform() === "darwin") {
          this._safeHide(win);
          app.hide();
        } else {
          win.minimize();
          this._safeHide(win);
        }
      } else {
        this._safeHide(win);
      }
    }
  }

  /**
   * Minimize the window with the given id.
   * @param windowId - The id of the window to be minimized
   */
  minimize(windowId: string) {
    if (windowId === Process.renderer) {
      const win = this.browserWindows.get(windowId);
      if (this._isWindowAlive(win)) {
        win.minimize();
      }

      for (const [windowId, win] of Object.entries(this.browserWindows.all())) {
        if (windowId !== Process.renderer) {
          if (
            os.platform() === "darwin" ||
            windowId === Process.quickpaste ||
            this._isManagedChildWindowId(windowId)
          ) {
            this._safeHide(win);
          } else {
            if (this._isWindowAlive(win)) {
              win.minimize();
            }
          }
        }
      }
    } else {
      const win = this.browserWindows.get(windowId);
      if (this._isWindowAlive(win)) {
        win.minimize();
      }
    }
  }

  /**
   * Unmaximize the window with the given id.
   * @param windowId - The id of the window to be unmaximized
   */
  unmaximize(windowId: string) {
    const win = this.browserWindows.get(windowId);
    if (win) {
      win.unmaximize();
    }
  }

  /**
   * Maximize the window with the given id.
   * @param windowId - The id of the window to be maximized
   */
  maximize(windowId: string) {
    const win = this.browserWindows.get(windowId);
    if (win) {
      win.maximize();
    }
  }

  /**
   * Close the window with the given id.
   * @param windowId - The id of the window to be closed
   */
  close(windowId: string) {
    if (os.platform() === "darwin") {
      if (windowId === Process.renderer) {
        for (const [, win] of Object.entries(this.browserWindows.all())) {
          this._safeHide(win);
        }
      } else {
        const win = this.browserWindows.get(windowId);
        this._safeHide(win);
      }
    } else {
      if (windowId === Process.renderer) {
        this._safeClose(this.browserWindows.get(Process.renderer));
        // Only quit the app when a real quit was requested (e.g. via tray Exit or before-quit).
        if (this._isQuitting && process.platform !== "darwin") {
          app.quit();
        }
      } else {
        const win = this.browserWindows.get(windowId);
        this._safeClose(win);
      }
    }
  }

  /**
   * Force close the window with the given id.
   * @param windowId - The id of the window to be force closed
   */
  forceClose(windowId: string) {
    if (windowId === Process.renderer) {
      for (const [, win] of Object.entries(this.browserWindows.all())) {
        this._safeClose(win);
      }
    } else {
      const win = this.browserWindows.get(windowId);
      this._safeClose(win);
    }
  }

  /**
   * Change the theme of the app.
   * @param theme - The theme to be changed to
   */
  @errorcatching("Failed to change theme.", true, "WinProcessManagement")
  changeTheme(theme: APPTheme) {
    nativeTheme.themeSource = theme;
  }

  /**
   * Check if the app is in dark mode.
   * @returns Whether the app is in dark mode
   */
  isDarkMode(): boolean {
    return nativeTheme.shouldUseDarkColors;
  }

  /**
   * Resize the window with the given id.
   * @param windowId - The id of the window to be resized
   * @param width - The width of the window
   * @param height - The height of the window
   */
  @errorcatching("Failed to resize window.", true, "WinProcessManagement")
  resize(windowId: string, width: number, height: number) {
    const win = this.browserWindows.get(windowId);
    if (this._isWindowAlive(win)) {
      win.setSize(width, height);
    }
  }

  /**
   * Get the size of the screen.
   * @returns The size of the screen
   */
  getScreenSize() {
    const { x, y } = screen.getCursorScreenPoint();
    const currentDisplay = screen.getDisplayNearestPoint({ x, y });
    const { width, height } = currentDisplay.workAreaSize;

    return { width, height };
  }

  private _ensureTray(mainWindow: BrowserWindow) {
    if (this._tray) {
      return;
    }

    const icon = this._getAppIcon();
    if (!icon) {
      return;
    }

    this._tray = new Tray(icon);
    this._tray.setToolTip(app.getName());
    this._tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: `Show ${app.getName()}`,
          click: () => {
            if (mainWindow.isMinimized()) {
              mainWindow.restore();
            }
            mainWindow.show();
            mainWindow.focus();
          },
        },
        {
          label: "Exit",
          click: () => {
            this._isQuitting = true;
            app.quit();
          },
        },
      ])
    );

    this._tray.on("double-click", () => {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    });
  }

  private _getAppIcon() {
    const iconPath = this._getAppIconPath();
    if (!iconPath) {
      return undefined;
    }

    const icon = nativeImage.createFromPath(iconPath);
    return icon.isEmpty() ? undefined : icon;
  }

  private _getAppIconPath() {
    if (process.platform !== "win32") {
      return undefined;
    }

    const iconName = "icon_v2.ico";
    const iconCandidates = [
      path.join(process.resourcesPath, iconName),
      path.join(process.cwd(), "build", iconName),
      path.join(app.getAppPath(), "build", iconName),
      path.join(process.resourcesPath, "app.asar.unpacked", "build", iconName),
    ];

    return iconCandidates.find((candidate) => {
      try {
        return !!candidate && existsSync(candidate);
      } catch {
        return false;
      }
    });
  }

  private _constructEntryURL(url: string) {
    // Is absolute path
    if (path.isAbsolute(url) || url.startsWith("http")) {
      return url;
    }

    if (app.isPackaged) {
      // Packaged layout: <app.asar>/dist/{main,renderer}
      // Resolve from app root to avoid chunk-relative path issues.
      return path.join(app.getAppPath(), "dist", "renderer", url);
    } else if (process.env.NODE_ENV === "test") {
      return fileURLToPath(new URL(url, import.meta.url));
    } else {
      const href = new URL(url, process.env.ELECTRON_RENDERER_URL).href;
      return href;
    }
  }

  private _isInternalViewerURL(url: string) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "file:") {
        return false;
      }
      const pathname = decodeURIComponent(parsed.pathname).replace(/\\/g, "/");
      return pathname.endsWith("/dist/renderer/viewer/viewer.html");
    } catch {
      return false;
    }
  }

  private _setNonMacSpecificStyles(win: BrowserWindow) {
    if (os.platform() !== "darwin") {
      win.webContents.insertCSS(`
  
  
  /* Track */
  ::-webkit-scrollbar-track {
    background: var(--q-bg-secondary);
    border-radius: 2px;
  }
  /* Handle */
  ::-webkit-scrollbar-thumb {
    background: #888;
    border-radius: 2px;
  }
  /* Handle on hover */
  ::-webkit-scrollbar-thumb:hover {
    background: #555;
  }
  ::-webkit-scrollbar {
    width: 4px;
    height: 4px;
  }
  
  ::-webkit-scrollbar-corner {
    background: transparent;
    width: 0 !important;
    height: 0 !important;
  }
  
  .sidebar-windows-bg {
    background-color: #efefef;
  }
  
  .splitpanes__splitter {
    background-color: #efefef;
  }
  
  @media (prefers-color-scheme: dark) {
    .sidebar-windows-bg {
      background-color: rgb(50, 50, 50);
    }
    .splitpanes__splitter {
      background-color: rgb(50, 50, 50);
    }
    .plugin-windows-bg {
      background-color: rgb(50, 50, 50);
    }
  }
  
  `);
    }
  }

  /**
   * Check if the window exists with the given id.
   * @param windowId - The id of the window to be checked
   * @returns Whether the window exists.
   */
  exist(windowId: string): boolean {
    return this.browserWindows.has(windowId);
  }

  /**
   * Focus the window with the given id.
   * @param windowId - The id of the window to be focused
   */
  focus(windowId: string): void {
    if (this.exist(windowId)) {
      this.browserWindows.get(windowId).focus();
    }
  }

  /**
   * Blur the window with the given id.
   * @param windowId - The id of the window to be blurred
   */
  blur(windowId: string): void {
    if (this.exist(windowId)) {
      this.browserWindows.get(windowId).blur();
    }
  }

  /**
   * Whether the window is focused.
   * @param windowId - The id of the window to be checked
   */
  isFocused(windowId: string): boolean {
    if (this.exist(windowId)) {
      return this.browserWindows.get(windowId).isFocused();
    }
    return false;
  }

  /**
   * Set parent as current window's parent window.
   * @param parentId - The id of the parent window
   * @param currentId - The id of the current window
   */
  setParentWindow(parentId: string | null, currentId: string) {
    if (this.exist(currentId)) {
      if (parentId === null) {
        const currentWindow = this.browserWindows.get(currentId);
        currentWindow.setParentWindow(null);
      } else if (this.exist(parentId)) {
        const parentWindow = this.browserWindows.get(parentId);
        const currentWindow = this.browserWindows.get(currentId);
        currentWindow.setParentWindow(parentWindow);
      }
    }
  }

  /**
   * Return the window's current bounds.
   * @param windowId - The id of the window to be checked
   */
  getBounds(windowId: string) {
    if (this.exist(windowId)) {
      const currentWindow = this.browserWindows.get(windowId);
      return currentWindow.getBounds();
    } else {
      return null;
    }
  }

  /**
   * Set the window's current bounds.
   * @param windowId - The id of the window to be set
   * @param bounds - The bounds of the window to be set
   */
  setBounds(windowId: string, bounds: Partial<Rectangle>) {
    if (this.exist(windowId)) {
      const currentWindow = this.browserWindows.get(windowId);
      return currentWindow.setBounds(bounds);
    }
  }

  /**
   * Return whether the window has a parent.
   * @param windowId - The id of the window to be checked
   */
  hasParentWindow(windowId: string) {
    if (this.exist(windowId)) {
      const currentWindow = this.browserWindows.get(windowId);
      return !!currentWindow.getParentWindow();
    }
    return false;
  }

  /**
   * Set whether the window should show always on top of other windows.
   * @param windowId - The id of the window to be set
   * @param flag - Whether the window should show always on top of other windows
   */
  setAlwaysOnTop(windowId: string, flag: boolean) {
    if (this.exist(windowId)) {
      const currentWindow = this.browserWindows.get(windowId);
      currentWindow.setAlwaysOnTop(flag);
    }
  }

  /**
   * Move the window to the center of the screen.
   * @param windowId - The id of the window to be set
   */
  center(windowId: string) {
    if (this.exist(windowId)) {
      const currentWindow = this.browserWindows.get(windowId);
      currentWindow.center();
    }
  }

  download(
    windowId: string,
    url: string,
    options = {},
    headers = {}
  ): Promise<string> {
    function registerListener(
      session,
      options,
      callback = (error?: Error, item?: any) => {}
    ) {
      const downloadItems = new Set();
      let receivedBytes = 0;
      let completedBytes = 0;
      let totalBytes = 0;
      const activeDownloadItems = () => downloadItems.size;

      const listener = (event, item, webContents) => {
        downloadItems.add(item);
        totalBytes += item.getTotalBytes();

        const window_ = BrowserWindow.fromWebContents(webContents);
        if (!window_) {
          throw new Error("Failed to get window from web contents.");
        }

        const filePath = options.targetPath;

        item.setSavePath(filePath);

        item.on("updated", () => {});

        item.on("done", (event, state) => {
          completedBytes += item.getTotalBytes();
          downloadItems.delete(item);

          if (!window_.isDestroyed() && !activeDownloadItems()) {
            window_.setProgressBar(-1);
            receivedBytes = 0;
            completedBytes = 0;
            totalBytes = 0;
          }

          if (options.unregisterWhenDone) {
            session.removeListener("will-download", listener);
          }

          if (state === "cancelled") {
            if (typeof options.onCancel === "function") {
              options.onCancel(item);
            }

            callback(new Error("Download was cancelled."));
          } else if (state === "interrupted") {
            callback(new Error("Download was interrupted."));
          } else if (state === "completed") {
            const savePath = item.getSavePath();
            callback(undefined, savePath);
          }
        });
      };

      session.on("will-download", listener);
    }

    return new Promise((resolve, reject) => {
      if (this.exist(windowId)) {
        const currentWindow = this.browserWindows.get(windowId);

        registerListener(
          currentWindow.webContents.session,
          { unregisterWhenDone: true, ...options },
          (error, item) => {
            if (error) {
              reject(error);
            } else {
              resolve(item);
            }
          }
        );
        currentWindow.webContents.downloadURL(url, { headers });
      } else {
        resolve("");
      }
    });
  }
}

