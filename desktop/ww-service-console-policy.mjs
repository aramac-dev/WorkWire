import path from "node:path";
import fs from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Electron-free decisions for the tray service console, so they are testable
// under plain Node.

const APP_BASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The service console has its own icon, distinct from the WorkWire desk, so
// the tray and taskbar tell the hidden file service apart from the desk.
export const WW_SERVICE_CONSOLE_ICON = Object.freeze({
  ico: path.join(APP_BASE_DIR, "desktop", "assets", "workwire-service", "icon.ico"),
  png: path.join(APP_BASE_DIR, "desktop", "assets", "workwire-service", "icon.png"),
});

// Windows loads the multi-size ICO so the shell picks the DPI-correct frame
// (16, 20, 24, 32 px...) for the notification area; other platforms use the PNG.
export function wwServiceConsoleIconCandidates({ platform = process.platform, existsSync = fs.existsSync } = {}) {
  const ordered = platform === "win32"
    ? [WW_SERVICE_CONSOLE_ICON.ico, WW_SERVICE_CONSOLE_ICON.png]
    : [WW_SERVICE_CONSOLE_ICON.png, WW_SERVICE_CONSOLE_ICON.ico];
  return ordered.filter((candidate) => existsSync(candidate));
}

// The console runs hidden in the tray. Only an explicit `--show` (on the
// launch or a relaunch) opens the panel: a scheduled-task relaunch, a missing
// tray icon or a restart never pops a window onto the desktop.
export function wwServiceConsoleWantsPanel(argv = []) {
  const values = Array.isArray(argv) ? argv.map(String) : [];
  return values.includes("--show") && !values.includes("--hide");
}
