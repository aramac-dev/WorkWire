import path from "node:path";
import fs from "node:fs";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, Menu, nativeImage, Tray } from "electron";
import { classifyWwServiceLine, createWwServiceSupervisor } from "../lib/ww-service-supervisor.mjs";
import { loadWwConfig } from "../lib/ww-config-store.mjs";

// The tray service console replaces the elevated cmd.exe window that used to
// host `ww serve` on Windows. WorkWire.exe is a GUI-subsystem process, so the
// scheduled task no longer opens a console at all. The panel is narrow, never
// always-on-top, created only while shown, and closes back to the tray.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_BASE_DIR = path.resolve(__dirname, "..");
const PANEL_HTML = path.join(APP_BASE_DIR, "desktop", "ww", "service-console.html");
const PRELOAD = path.join(APP_BASE_DIR, "desktop", "ww-service-console-preload.cjs");
const ICON_CANDIDATES = [
  path.join(APP_BASE_DIR, "desktop", "assets", "workwire", "icon.png"),
  path.join(APP_BASE_DIR, "desktop", "assets", "workwire", "icon.ico"),
];
const MAX_LINES = 300;
const STATUS_POLL_MS = 3_000;
const DISCOVER_TIMEOUT_MS = 1_500;
export const WW_SERVICE_CONSOLE_CHANNELS = Object.freeze({
  getState: "ww-service-console:get-state",
  update: "ww-service-console:update",
});

function resolveIcon() {
  const candidates = process.platform === "win32" ? [...ICON_CANDIDATES].reverse() : ICON_CANDIDATES;
  const iconPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!iconPath) return null;
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? null : image;
}

async function discoverLocalService(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/discover`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const service = payload?.service || {};
    return {
      name: String(service.name || ""),
      port: Number(service.port) || port,
      machineId: String(service.machineId || ""),
      version: String(service.versions?.app || ""),
      transferRateBytesPerSecond: Number(service.capabilities?.transferRateBytesPerSecond) || 0,
    };
  } catch {
    return null;
  }
}

export async function runWwServiceConsole({ flags = {}, argv = [] } = {}) {
  // A separate profile keeps this host's singleton lock and storage apart
  // from the WorkWire desk, which may run beside it.
  app.setName("WorkWire Service");
  app.setPath("userData", path.join(app.getPath("appData"), "WorkWire Service"));
  if (process.platform === "win32") app.setAppUserModelId("WorkWire.Service");
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  const wantsShow = (values = []) => values.includes("--show");
  const wantsHide = (values = []) => values.includes("--hide");
  const nodePath = String(flags.node || "").trim();
  const entryPath = path.resolve(String(flags.entry || path.join(APP_BASE_DIR, "ww.mjs")));
  const portalRoot = path.dirname(entryPath);
  let quitting = false;
  let panel = null;
  let tray = null;
  let lines = [];
  let lineSeq = 0;
  let service = null;
  let peer = null;
  let supervisorState = null;
  let configuredPort = 4851;

  const state = () => ({
    supervisor: supervisorState,
    service,
    peer,
    configuredPort,
    lines,
  });
  const publish = (payload) => {
    if (panel && !panel.isDestroyed()) panel.webContents.send(WW_SERVICE_CONSOLE_CHANNELS.update, payload);
  };

  const supervisor = createWwServiceSupervisor({
    command: nodePath || process.execPath,
    args: [entryPath, "serve"],
    cwd: portalRoot,
    env: {
      ...process.env,
      ...(nodePath ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || "32",
    },
    spawnImpl: spawn,
    onLine: ({ stream, text, at }) => {
      const classified = classifyWwServiceLine(text);
      if (!classified.text) return;
      const line = { id: ++lineSeq, at, stream, tone: stream === "stderr" && classified.tone === "info" ? "warn" : classified.tone, text: classified.text };
      lines = [...lines.slice(-(MAX_LINES - 1)), line];
      publish({ line });
    },
    onState: (snapshot) => {
      supervisorState = snapshot;
      publish({ supervisor: snapshot });
      updateTray();
    },
  });

  function updateTray() {
    if (!tray || tray.isDestroyed()) return;
    const name = service?.name || "WorkWire";
    const status = supervisorState?.state === "running" && service ? `serving on ${service.port}` : (supervisorState?.state || "starting");
    tray.setToolTip(`${name} service · ${status}`);
  }

  function showPanel() {
    if (panel && !panel.isDestroyed()) {
      if (panel.isMinimized()) panel.restore();
      panel.show();
      panel.focus();
      return;
    }
    const icon = resolveIcon();
    panel = new BrowserWindow({
      width: 432,
      height: 600,
      minWidth: 360,
      minHeight: 360,
      show: false,
      alwaysOnTop: false,
      autoHideMenuBar: true,
      backgroundColor: "#1e1f22",
      title: "WorkWire Service",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
      titleBarOverlay: process.platform === "darwin" ? false : { color: "#1e1f22", symbolColor: "#a8a8a8", height: 32 },
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    panel.webContents.on("will-navigate", (event) => event.preventDefault());
    // Closing sends the console back to the tray. The window is destroyed so
    // a hidden console costs no renderer; the log stays in this process.
    panel.on("close", () => {
      panel = null;
    });
    panel.once("ready-to-show", () => panel?.show());
    panel.loadFile(PANEL_HTML);
  }

  function hidePanel() {
    if (panel && !panel.isDestroyed()) panel.close();
  }

  function togglePanel() {
    if (panel && !panel.isDestroyed() && panel.isVisible()) hidePanel();
    else showPanel();
  }

  function openDesk() {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, app.isPackaged ? [] : [APP_BASE_DIR], {
      cwd: portalRoot,
      detached: true,
      stdio: "ignore",
      env,
    });
    child.unref();
  }

  async function refreshStatus() {
    try {
      const config = await loadWwConfig();
      configuredPort = Number(config?.service?.port) || 4851;
      peer = config?.peer?.host
        ? { label: String(config.peer.label || config.peer.host), host: String(config.peer.host), port: Number(config.peer.port) || 4851 }
        : null;
    } catch {}
    const discovered = await discoverLocalService(configuredPort);
    service = discovered;
    publish({ service, peer, configuredPort });
    updateTray();
  }

  ipcMain.handle(WW_SERVICE_CONSOLE_CHANNELS.getState, () => state());

  app.on("second-instance", (_event, secondArgv = []) => {
    if (wantsHide(secondArgv)) hidePanel();
    else showPanel();
  });
  // Closing the panel must never stop the file service.
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    supervisor.stop().finally(() => app.exit(0));
  });

  await app.whenReady();
  Menu.setApplicationMenu(null);
  const icon = resolveIcon();
  if (icon) {
    tray = new Tray(icon.resize({ width: process.platform === "win32" ? 16 : 22, height: process.platform === "win32" ? 16 : 22 }));
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "Show service console", click: showPanel },
      { label: "Open WorkWire", click: openDesk },
      { type: "separator" },
      { label: "Restart service", click: () => void supervisor.restart() },
    ]));
    tray.on("click", togglePanel);
    tray.on("double-click", showPanel);
  }
  supervisor.start();
  updateTray();
  void refreshStatus();
  setInterval(() => void refreshStatus(), STATUS_POLL_MS).unref?.();
  if (wantsShow(argv) || !tray) showPanel();
}
