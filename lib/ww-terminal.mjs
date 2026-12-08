// WorkWire's foreground service console follows the ARAMAC master shell
// language without importing a GUI renderer or a terminal UI dependency.

const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ANSI = "\u001b[";
const ERASE_LINE = `${ANSI}2K\r`;

export const WW_TERMINAL_PALETTE = Object.freeze({
  coral: 210,
  lavender: 183,
  error: 203,
  text: 252,
  muted: 246,
});

export const WW_TERMINAL_COLORS = Object.freeze({
  coral: `${ANSI}38;5;${WW_TERMINAL_PALETTE.coral}m`,
  lavender: `${ANSI}38;5;${WW_TERMINAL_PALETTE.lavender}m`,
  error: `${ANSI}38;5;${WW_TERMINAL_PALETTE.error}m`,
  text: `${ANSI}38;5;${WW_TERMINAL_PALETTE.text}m`,
  muted: `${ANSI}38;5;${WW_TERMINAL_PALETTE.muted}m`,
  reset: `${ANSI}0m`,
});

const UNICODE_GLYPHS = Object.freeze({
  topLeft: "╭",
  topRight: "╮",
  bottomLeft: "╰",
  bottomRight: "╯",
  doubleTopLeft: "╔",
  doubleTopRight: "╗",
  doubleBottomLeft: "╚",
  doubleBottomRight: "╝",
  horizontal: "─",
  doubleHorizontal: "═",
  vertical: "│",
  doubleVertical: "║",
  ready: "✓",
  info: "→",
  error: "✖",
  bullet: "•",
});

const ASCII_GLYPHS = Object.freeze({
  topLeft: "+",
  topRight: "+",
  bottomLeft: "+",
  bottomRight: "+",
  doubleTopLeft: "+",
  doubleTopRight: "+",
  doubleBottomLeft: "+",
  doubleBottomRight: "+",
  horizontal: "-",
  doubleHorizontal: "=",
  vertical: "|",
  doubleVertical: "|",
  ready: "[OK]",
  info: ">",
  error: "[ERR]",
  bullet: "*",
});

const ASCII_ANIMATION_REPLACEMENTS = Object.freeze({
  "·": ".",
  "✢": "+",
  "✶": "*",
  "✻": "*",
  "✽": "*",
  "✦": "*",
  "✧": ".",
  "↻": "<",
  "⟳": ">",
  "⇄": "<->",
  "⇆": "<->",
  "◌": "o",
  "◎": "O",
  "◉": "O",
  "○": "o",
  "◍": "o",
  "●": "O",
  "◐": "/",
  "◓": "\\",
  "◑": "\\",
  "◒": "/",
  "▏": "|",
  "▎": "|",
  "▍": "|",
  "▋": "#",
  "▊": "#",
  "▉": "#",
  "█": "#",
  "—": "-",
  "▐": "#",
  "▛": "#",
  "▜": "#",
  "▟": "#",
  "▙": "#",
  "▘": "#",
  "▝": "#",
  "▖": "#",
  "▗": "#",
});

// The NEXUS/Hinokode motion vocabulary. The cell widths are deliberately
// stable; capability-specific safe frames are supplied below instead of
// flattening the whole panel when a glyph is unsafe on classic CMD.
export const WW_TERMINAL_ASTERISK_STAGES = Object.freeze(["·", "✢", "*", "✶", "✻", "✽"]);
const THINKER_FRAMES = Object.freeze([
  ...WW_TERMINAL_ASTERISK_STAGES,
  ...[...WW_TERMINAL_ASTERISK_STAGES].reverse(),
]);
// Preserve the original Nexus asterisk cadence in safe CMD. The rich stages
// remain the source of truth; ASCII only replaces unsafe glyphs one-for-one
// so the animation keeps its light-to-star rhythm instead of becoming a new
// blocky spinner.
const THINKER_ASCII_FRAMES = Object.freeze([
  ".",
  "+",
  "*",
  "*",
  "*",
  "*",
  "*",
  "*",
  "*",
  "*",
  "*",
  "*",
  "+",
  ".",
]);
const IDLE_SHIMMER_FRAMES = Object.freeze([
  "○····",
  "·○···",
  "··◌··",
  "···◉·",
  "····◉",
  "···◉·",
  "··◌··",
  "·○···",
]);
const IDLE_SHIMMER_ASCII_FRAMES = Object.freeze([
  "+......",
  ".+.....",
  "..+....",
  "...+...",
  "....+..",
  ".....+.",
  "......+",
  ".....+.",
  "....+..",
  "...+...",
  "..+....",
  ".+.....",
]);
const QUADRANT_FRAMES = Object.freeze(["◐", "◓", "◑", "◒"]);
const BRIDGE_FRAMES = Object.freeze(["·|·", "·/·", "·—·", "·\\·"]);
const NEXY_FRAMES = Object.freeze([
  " ▐▛███▜▌ ▝▜   ▛▘",
  " ▐▟███▟▌ ▝▜   ▛▘",
  " ▐▙███▙▌ ▝▜   ▛▘",
  "▗▟▛███▜▙▖  ▜   ▛ ",
]);

const IDLE_SHIMMER_DEFINITION = Object.freeze({
  frames: IDLE_SHIMMER_FRAMES,
  asciiFrames: IDLE_SHIMMER_ASCII_FRAMES,
  durationMs: 1_280,
  frameMs: 160,
  loop: true,
});

const ACTIVE_THINKER_DEFINITION = Object.freeze({
  frames: THINKER_FRAMES,
  asciiFrames: THINKER_ASCII_FRAMES,
  durationMs: 1_296,
  frameMs: 144,
  loop: true,
});

const ACTIVE_TREE_DEFINITION = Object.freeze({
  frames: THINKER_FRAMES,
  asciiFrames: THINKER_ASCII_FRAMES,
  durationMs: 0,
  frameMs: 144,
  loop: true,
  tree: true,
});

const ANIMATION_DEFINITIONS = Object.freeze({
  idleShimmer: IDLE_SHIMMER_DEFINITION,
  "idle-shimmer": IDLE_SHIMMER_DEFINITION,
  activeThinker: ACTIVE_THINKER_DEFINITION,
  "active-thinker": ACTIVE_THINKER_DEFINITION,
  activeTree: ACTIVE_TREE_DEFINITION,
  "active-tree": ACTIVE_TREE_DEFINITION,
  startup: Object.freeze({
    frames: THINKER_FRAMES,
    asciiFrames: THINKER_ASCII_FRAMES,
    durationMs: 480,
    frameMs: 100,
    loop: false,
  }),
  sparkle: Object.freeze({
    frames: Object.freeze(["✦", "✧", "·", "✧"]),
    durationMs: 640,
    frameMs: 120,
    loop: true,
  }),
  twinkle: Object.freeze({
    frames: Object.freeze(["✧", "✦", "✧", "·", ...THINKER_FRAMES.slice(0, 4)]),
    durationMs: 640,
    frameMs: 120,
    loop: true,
  }),
  refresh: Object.freeze({
    frames: Object.freeze(["↻", "⟳", "↻", "⟳"]),
    durationMs: 720,
    frameMs: 120,
    loop: true,
  }),
  sync: Object.freeze({
    frames: Object.freeze(["⇄", "⇆", "⇄", "⇆"]),
    durationMs: 720,
    frameMs: 120,
    loop: true,
  }),
  bot: Object.freeze({
    frames: Object.freeze(["◌", "◎", "◉", "◎"]),
    durationMs: 720,
    frameMs: 140,
    loop: true,
  }),
  assistant: Object.freeze({
    frames: Object.freeze(["◌", "◎", "◌", "◎"]),
    durationMs: 720,
    frameMs: 140,
    loop: true,
  }),
  thinking: Object.freeze({
    frames: Object.freeze(["·  ", "·· ", "···", " ··", "  ·"]),
    durationMs: 720,
    frameMs: 140,
    loop: true,
  }),
  scan: Object.freeze({
    frames: Object.freeze(["▏", "▎", "▍", "▋", "▊", "▉", "█"]),
    durationMs: 840,
    frameMs: 100,
    loop: false,
  }),
  pulse: Object.freeze({
    frames: Object.freeze(["○", "◌", "◍", "●", "◍", "◌", ...QUADRANT_FRAMES]),
    durationMs: 720,
    frameMs: 120,
    loop: true,
  }),
  "status-ready": Object.freeze({
    frames: Object.freeze(["✓", "✓"]),
    durationMs: 240,
    frameMs: 120,
    loop: false,
  }),
  "status-error": Object.freeze({
    frames: Object.freeze(["✖", "✖"]),
    durationMs: 240,
    frameMs: 120,
    loop: false,
  }),
  success: Object.freeze({
    frames: Object.freeze(["·", "✦", "✓"]),
    durationMs: 360,
    frameMs: 120,
    loop: false,
  }),
  failure: Object.freeze({
    frames: Object.freeze(["·", "!", "✖"]),
    durationMs: 360,
    frameMs: 120,
    loop: false,
  }),
  asterisk: Object.freeze({
    ...ACTIVE_THINKER_DEFINITION,
    durationMs: 1_152,
  }),
  quadrant: Object.freeze({
    frames: QUADRANT_FRAMES,
    durationMs: 400,
    frameMs: 100,
    loop: true,
  }),
  bridge: Object.freeze({
    frames: BRIDGE_FRAMES,
    durationMs: 600,
    frameMs: 150,
    loop: true,
  }),
  nexy: Object.freeze({
    frames: NEXY_FRAMES,
    durationMs: 720,
    frameMs: 60,
    loop: true,
  }),
  blink: Object.freeze({ frames: Object.freeze(["●", "·", "●"]), durationMs: 300, frameMs: 100, loop: false }),
  twist: Object.freeze({ frames: Object.freeze(["✻", "✶", "✽", "✶", "✻"]), durationMs: 700, frameMs: 140, loop: false }),
  draw: Object.freeze({ frames: Object.freeze(["·", "▏", "▎", "▍", "▋", "█"]), durationMs: 550, frameMs: 100, loop: false }),
  "pop-in": Object.freeze({ frames: Object.freeze(["○", "◌", "●"]), durationMs: 550, frameMs: 110, loop: false }),
  sway: Object.freeze({ frames: Object.freeze(["/", "|", "\\", "|"]), durationMs: 750, frameMs: 125, loop: false }),
  flash: Object.freeze({ frames: Object.freeze(["●", "·", "●"]), durationMs: 360, frameMs: 120, loop: false }),
  pop: Object.freeze({ frames: Object.freeze(["○", "●", "○"]), durationMs: 360, frameMs: 120, loop: false }),
  write: Object.freeze({ frames: Object.freeze(["▏", "▎", "▍", "▋", "█"]), durationMs: 650, frameMs: 130, loop: false }),
  turn: Object.freeze({ frames: QUADRANT_FRAMES, durationMs: 800, frameMs: 200, loop: false }),
  spin: Object.freeze({ frames: Object.freeze(["◴", "◷", "◶", "◵"]), durationMs: 900, frameMs: 225, loop: false }),
  grow: Object.freeze({ frames: Object.freeze(["-", "=", "≡"]), durationMs: 300, frameMs: 100, loop: false }),
  lid: Object.freeze({ frames: Object.freeze(["⌜", "╱", "⌝"]), durationMs: 400, frameMs: 130, loop: false }),
  drop: Object.freeze({ frames: Object.freeze(["•", "·", " "]), durationMs: 300, frameMs: 100, loop: false }),
});

export const WW_TERMINAL_ANIMATIONS = ANIMATION_DEFINITIONS;

function stripAnsi(value = "") {
  return String(value).replace(ANSI_ESCAPE_RE, "");
}

function characterWidth(character) {
  if (!character || character === "\u200d" || /[\u0000-\u001f\u007f]/u.test(character)) {
    return 0;
  }
  if (/\p{Mark}/u.test(character)) {
    return 0;
  }
  return /[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u.test(character)
    ? 2
    : 1;
}

export function visibleWwTerminalWidth(value = "") {
  let width = 0;
  for (const character of stripAnsi(value)) {
    width += characterWidth(character);
  }
  return width;
}

function repeat(character, count) {
  return String(character).repeat(Math.max(0, Number(count) || 0));
}

function truncate(value, width) {
  const source = String(value);
  const limit = Math.max(0, Number(width) || 0);
  let result = "";
  let used = 0;
  let index = 0;
  while (index < source.length) {
    const escape = source.slice(index).match(/^\u001b\[[0-?]*[ -/]*[@-~]/u);
    if (escape) {
      result += escape[0];
      index += escape[0].length;
      continue;
    }
    const character = Array.from(source.slice(index))[0];
    const cells = characterWidth(character);
    if (used + cells > limit) break;
    result += character;
    used += cells;
    index += character.length;
  }
  return result;
}

function streamIsTty(stream) {
  return Boolean(stream?.isTTY);
}

function terminalColumns(stream, env) {
  const candidates = [stream?.columns, env?.COLUMNS];
  for (const candidate of candidates) {
    const width = Number(candidate);
    if (Number.isInteger(width) && width >= 8) return width;
  }
  return 80;
}

function hasNoColor(env = {}) {
  return Object.prototype.hasOwnProperty.call(env || {}, "NO_COLOR");
}

function isDumbTerminal(env = {}) {
  return String(env?.TERM || "").toLowerCase() === "dumb";
}

function capabilitySetting(env, ...names) {
  for (const name of names) {
    const value = String(env?.[name] ?? "").trim().toLowerCase();
    if (value) return value;
  }
  return "";
}

function capabilityIsAscii(value) {
  return value === "0" || value === "ascii" || value === "safe" || value === "off";
}

function capabilityIsUnicode(value) {
  return value === "1" || value === "unicode" || value === "rich" || value === "on";
}

export function resolveWwTerminalMode({ stream, env = process.env } = {}) {
  const interactive = streamIsTty(stream);
  const noColor = hasNoColor(env);
  const dumb = isDumbTerminal(env);
  const windowsConsole = String(env?.WW_TERMINAL_PLATFORM || process.platform).toLowerCase() === "win32";
  const legacyAsciiGlyphs = String(env?.WW_UNICODE || "").trim() === "0";
  const allGlyphs = capabilitySetting(env, "WW_TERMINAL_GLYPHS");
  const borderSetting = capabilitySetting(env, "WW_TERMINAL_BORDERS");
  const statusSetting = capabilitySetting(env, "WW_TERMINAL_STATUS_GLYPHS", "WW_TERMINAL_STATUS");
  const animationGlyphSetting = capabilitySetting(env, "WW_TERMINAL_ANIMATION_GLYPHS", "WW_TERMINAL_ANIMATION");

  // CMD's UTF-8 code page is good enough for the known-good box frame, but
  // the status and motion glyph classes are still font/code-page dependent.
  // Keep those decisions separate so WW_UNICODE=0 remains a targeted safety
  // switch instead of flattening borders, spacing, and colour together.
  const borderUnicode = interactive && !dumb && !capabilityIsAscii(borderSetting);
  const statusUnicode = interactive && !dumb
    && !legacyAsciiGlyphs
    && !capabilityIsAscii(allGlyphs)
    && (capabilityIsUnicode(statusSetting) || (!windowsConsole && !statusSetting));
  const animationUnicode = interactive && !dumb
    && !legacyAsciiGlyphs
    && !capabilityIsAscii(allGlyphs)
    && (capabilityIsUnicode(animationGlyphSetting) || (!windowsConsole && !animationGlyphSetting));
  const unicode = borderUnicode && statusUnicode && animationUnicode;
  const colorSetting = capabilitySetting(env, "WW_TERMINAL_COLOR", "WW_COLOR");
  const animationSetting = String(env?.WW_ANIMATION || "auto").trim().toLowerCase();
  const animation = interactive
    && !dumb
    && !capabilityIsAscii(capabilitySetting(env, "WW_REDUCED_OUTPUT"))
    && animationSetting !== "off";
  return Object.freeze({
    interactive,
    windowsConsole,
    borderUnicode,
    statusUnicode,
    animationUnicode,
    color: interactive && !noColor && !dumb && !capabilityIsAscii(colorSetting),
    unicode,
    animation,
    animationSetting: animationSetting === "on" || animationSetting === "off" ? animationSetting : "auto",
  });
}

export function sanitiseWwTerminalText(value = "") {
  return stripAnsi(String(value))
    .replace(/[\r\n]+/gu, " ")
    .replace(/\b(token|password|passphrase|secret|authorization|bearer)\b\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/giu, "$1=[REDACTED]")
    .trim();
}

// Shared tone grammar for one service log line: the console panel uses the
// same classification as the terminal frame.
export function classifyWwTerminalMessage(message = "") {
  return messageTone(message).icon;
}

function messageTone(message) {
  const lower = String(message).toLowerCase();
  if (/\b(error|failed|failure|unable|unavailable|busy|mismatch|drift)\b/u.test(lower)) {
    return { icon: "error", iconColor: "error" };
  }
  if (/\b(ready|online|success|refreshed|activated)\b/u.test(lower)) {
    return { icon: "ready", iconColor: "coral" };
  }
  return { icon: "info", iconColor: "lavender" };
}

function normaliseTitle(title = "SERVICE") {
  const cleaned = sanitiseWwTerminalText(title).replace(/[^A-Za-z0-9 _-]/gu, " ").replace(/\s+/gu, " ").trim();
  return (cleaned || "SERVICE").toUpperCase();
}

function style(value, color, enabled) {
  return enabled ? `${WW_TERMINAL_COLORS[color]}${value}${WW_TERMINAL_COLORS.reset}` : value;
}

function animationDefinition(name) {
  const key = String(name || "").trim().toLowerCase();
  const aliases = {
    idleshimmer: "idleShimmer",
    "idle-shimmer": "idleShimmer",
    activethinker: "activeThinker",
    "active-thinker": "activeThinker",
    activetree: "activeTree",
    "active-tree": "activeTree",
  };
  return ANIMATION_DEFINITIONS[aliases[key] || key] || ANIMATION_DEFINITIONS.pulse;
}

function asciiAnimationFrame(value) {
  return [...String(value ?? "")].map((character) => {
    if (Object.prototype.hasOwnProperty.call(ASCII_ANIMATION_REPLACEMENTS, character)) {
      return ASCII_ANIMATION_REPLACEMENTS[character];
    }
    return character.codePointAt(0) <= 0x7f ? character : "*";
  }).join("");
}

function animationFrames(definition, unicode = true) {
  if (unicode) return definition.frames;
  if (definition.asciiFrames?.length) return definition.asciiFrames;
  return definition.frames.map(asciiAnimationFrame);
}

function animationFrame(definition, index, label, width, unicode = true) {
  const frames = animationFrames(definition, unicode);
  const source = frames[index % frames.length];
  const frame = String(source ?? "");
  const content = `${frame} ${sanitiseWwTerminalText(label)}`.trim();
  return truncate(content, Math.max(1, width));
}

export function createWwTerminalAnimator({
  stream,
  env = process.env,
  columns,
  renderFrame,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  nowImpl = Date.now,
} = {}) {
  const mode = resolveWwTerminalMode({ stream, env });
  const width = Math.max(8, Number(columns) || terminalColumns(stream, env));
  let timer = null;
  let finishTimer = null;
  let active = false;
  let rendered = false;
  let frameIndex = 0;
  let resolveRun = null;
  let boundProcess = null;
  let signalHandler = null;
  let treeState = null;
  let treeRenderer = null;
  let treeRenderedRows = 0;
  const treeTimers = new Map();
  let generation = 0;

  const write = (value) => {
    if (mode.animation && typeof stream?.write === "function") stream.write(value);
  };

  const clearTree = () => {
    if (treeRenderedRows <= 0) return;
    let output = treeRenderedRows > 1 ? `${ANSI}${treeRenderedRows - 1}A\r` : "\r";
    for (let index = 0; index < treeRenderedRows; index += 1) {
      output += `${ERASE_LINE}${index < treeRenderedRows - 1 ? "\n" : "\r"}`;
    }
    write(output);
    treeRenderedRows = 0;
  };

  const clearFrame = () => {
    if (treeRenderedRows > 0) clearTree();
    if (!rendered) return;
    write(ERASE_LINE);
    rendered = false;
  };

  const renderTreeLines = (lines = []) => {
    if (rendered) clearFrame();
    const safeLines = lines.map((line) => String(line ?? ""));
    if (safeLines.length === 0) return;
    let output = treeRenderedRows > 0 ? `${ANSI}${treeRenderedRows - 1}A\r` : "";
    for (let index = 0; index < safeLines.length; index += 1) {
      output += `${ERASE_LINE}${safeLines[index]}${index < safeLines.length - 1 ? "\n" : ""}`;
    }
    write(output);
    treeRenderedRows = safeLines.length;
  };

  const unbindSignals = () => {
    if (!boundProcess || !signalHandler || typeof boundProcess.removeListener !== "function") {
      boundProcess = null;
      signalHandler = null;
      return;
    }
    boundProcess.removeListener("SIGINT", signalHandler);
    boundProcess.removeListener("SIGTERM", signalHandler);
    boundProcess = null;
    signalHandler = null;
  };

  const stop = ({ clear = true, unbindSignals: shouldUnbindSignals = true } = {}) => {
    if (timer !== null) {
      clearTimeoutImpl(timer);
      timer = null;
    }
    if (finishTimer !== null) {
      clearTimeoutImpl(finishTimer);
      finishTimer = null;
    }
    for (const pendingTimer of treeTimers.values()) clearTimeoutImpl(pendingTimer);
    treeTimers.clear();
    const wasActive = active;
    active = false;
    generation += 1;
    if (clear) clearFrame();
    treeState = null;
    treeRenderer = null;
    if (shouldUnbindSignals) unbindSignals();
    if (resolveRun) {
      const resolve = resolveRun;
      resolveRun = null;
      resolve({ completed: false, stopped: true, active: wasActive });
    }
    return wasActive;
  };

  const start = (name, { label = "", durationMs, loop } = {}) => {
    // Replacing one frame sequence must not detach the SIGINT/SIGTERM guard
    // that owns the whole console session.
    stop({ unbindSignals: false });
    if (!mode.animation) return false;
    const definition = animationDefinition(name);
    const maxDuration = Math.max(0, Number(durationMs ?? definition.durationMs) || 0);
    const shouldLoop = loop ?? definition.loop;
    const startedAt = nowImpl();
    const runGeneration = generation;
    frameIndex = 0;
    active = true;

    const tick = () => {
      if (!active || runGeneration !== generation || treeState) return;
      if (!shouldLoop && nowImpl() - startedAt >= maxDuration) {
        stop();
        return;
      }
      clearFrame();
      const renderedFrame = typeof renderFrame === "function"
        ? renderFrame(definition, frameIndex, label, width)
        : animationFrame(definition, frameIndex, label, width, mode.animationUnicode);
      write(`${ERASE_LINE}${renderedFrame}`);
      rendered = true;
      frameIndex += 1;
      timer = setTimeoutImpl(tick, Math.max(20, Number(definition.frameMs) || 100));
    };

    tick();
    return true;
  };

  const treeNode = (input = {}, index = 0, root = false, previous = null) => {
    const definition = input.definition?.frames
      ? input.definition
      : animationDefinition(input.animation || "activeThinker");
    const node = previous || {};
    node.id = String(input.id || (root ? "root" : `branch-${index}`));
    node.label = sanitiseWwTerminalText(input.label || "");
    node.verb = sanitiseWwTerminalText(input.verb || "");
    node.definition = definition;
    node.frameMs = Number(input.frameMs ?? definition.frameMs) || definition.frameMs;
    node.stallMs = Math.max(0, Number(input.stallMs) || 0);
    node.frameIndex = previous ? node.frameIndex : Math.max(0, Number(input.frameIndex) || 0);
    node.timer = previous?.timer || null;
    return node;
  };

  const treeSnapshot = (node) => {
    const frames = animationFrames(node.definition, mode.animationUnicode);
    const frame = String(frames[node.frameIndex % frames.length] ?? "");
    return Object.freeze({
      id: node.id,
      label: node.label,
      verb: node.verb,
      frame,
      frameIndex: node.frameIndex,
      frames,
      stallMs: node.stallMs,
      stalled: node.stallMs >= 3_000,
    });
  };

  const renderTree = () => {
    if (!active || !treeState) return;
    const snapshot = {
      root: treeSnapshot(treeState.root),
      branches: treeState.branches.map(treeSnapshot),
      unicode: mode.animationUnicode,
    };
    const lines = typeof treeRenderer === "function"
      ? treeRenderer(snapshot)
      : [
        `${snapshot.root.frame} ${snapshot.root.verb || snapshot.root.label}`.trim(),
        ...snapshot.branches.map((branch) => `${branch.frame} ${branch.verb || branch.label}`.trim()),
      ];
    renderTreeLines(Array.isArray(lines) ? lines : [lines]);
  };

  const scheduleTreeNode = (node, runGeneration) => {
    if (!active || !treeState || runGeneration !== generation) return;
    const delay = Math.max(20, Number(node.frameMs) || 100);
    const pendingTimer = setTimeoutImpl(() => {
      treeTimers.delete(node.id);
      node.timer = null;
      if (!active || !treeState || runGeneration !== generation) return;
      const frames = animationFrames(node.definition, mode.animationUnicode);
      node.frameIndex = (node.frameIndex + 1) % frames.length;
      renderTree();
      scheduleTreeNode(node, runGeneration);
    }, delay);
    node.timer = pendingTimer;
    treeTimers.set(node.id, pendingTimer);
  };

  const startTree = ({ root = {}, branches = [], renderTree: renderTreeImpl } = {}) => {
    stop({ unbindSignals: false });
    if (!mode.animation) return false;
    const runGeneration = generation;
    const rootNode = treeNode(root, 0, true);
    const branchNodes = branches.map((branch, index) => treeNode(branch, index, false));
    treeState = { root: rootNode, branches: branchNodes };
    treeRenderer = renderTreeImpl;
    active = true;
    renderTree();
    scheduleTreeNode(rootNode, runGeneration);
    for (const branch of branchNodes) scheduleTreeNode(branch, runGeneration);
    return true;
  };

  const updateTree = ({ root = {}, branches = [] } = {}) => {
    if (!active || !treeState) return false;
    const previous = new Map([
      [treeState.root.id, treeState.root],
      ...treeState.branches.map((branch) => [branch.id, branch]),
    ]);
    const nextRoot = treeNode(root, 0, true, previous.get(String(root.id || "root")));
    const nextBranches = branches.map((branch, index) => treeNode(
      branch,
      index,
      false,
      previous.get(String(branch.id || `branch-${index}`)),
    ));
    const retained = new Set([nextRoot.id, ...nextBranches.map((branch) => branch.id)]);
    for (const [id, pendingTimer] of treeTimers) {
      if (!retained.has(id)) {
        clearTimeoutImpl(pendingTimer);
        treeTimers.delete(id);
      }
    }
    treeState = { root: nextRoot, branches: nextBranches };
    renderTree();
    if (!nextRoot.timer) scheduleTreeNode(nextRoot, generation);
    for (const branch of nextBranches) {
      if (!branch.timer) scheduleTreeNode(branch, generation);
    }
    return true;
  };

  const run = (name, options = {}) => {
    if (!mode.animation) return Promise.resolve({ completed: false, disabled: true });
    const definition = animationDefinition(name);
    const durationMs = Math.max(0, Number(options.durationMs ?? definition.durationMs) || 0);
    stop({ unbindSignals: false });
    return new Promise((resolve) => {
      start(name, { ...options, durationMs, loop: true });
      resolveRun = resolve;
      finishTimer = setTimeoutImpl(() => {
        if (!active) return;
        const complete = resolveRun;
        resolveRun = null;
        stop();
        complete?.({ completed: true, stopped: false, disabled: false });
      }, durationMs + Math.max(20, Number(definition.frameMs) || 100));
    });
  };

  const bindSignals = (processLike = process) => {
    if (!mode.animation || !processLike || typeof processLike.once !== "function") return false;
    unbindSignals();
    signalHandler = () => stop();
    processLike.once("SIGINT", signalHandler);
    processLike.once("SIGTERM", signalHandler);
    boundProcess = processLike;
    return true;
  };

  return {
    get enabled() { return mode.animation; },
    get active() { return active; },
    get mode() { return mode; },
    start,
    startTree,
    updateTree,
    run,
    stop,
    bindSignals,
    unbindSignals,
  };
}

export function createWwTerminalFormatter({
  stream,
  title = "SERVICE",
  version = "0.0.0",
  env = process.env,
  maxWidth = 120,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  nowImpl = Date.now,
} = {}) {
  const mode = resolveWwTerminalMode({ stream, env });
  const columns = terminalColumns(stream, env || {});
  // The master UI reserves three cells of breathing room on either side.
  // Keep the remaining space even so the frame is genuinely centered on odd
  // terminal widths too (a one-cell drift is especially visible in a narrow
  // service window).
  const requestedPanelWidth = Math.max(7, Math.min(Number(maxWidth) || 120, columns - 6));
  const maximumPanelWidth = Math.min(Number(maxWidth) || 120, columns);
  let panelWidth = requestedPanelWidth;
  if ((columns - panelWidth) % 2 !== 0) {
    panelWidth = panelWidth < maximumPanelWidth ? panelWidth + 1 : panelWidth - 1;
  }
  panelWidth = Math.max(7, panelWidth);
  const margin = repeat(" ", Math.max(0, (columns - panelWidth) / 2));
  const borderGlyphs = mode.borderUnicode ? UNICODE_GLYPHS : ASCII_GLYPHS;
  const glyphs = Object.freeze({
    ...borderGlyphs,
    ready: mode.statusUnicode ? UNICODE_GLYPHS.ready : ASCII_GLYPHS.ready,
    info: mode.statusUnicode ? UNICODE_GLYPHS.info : ASCII_GLYPHS.info,
    error: mode.statusUnicode ? UNICODE_GLYPHS.error : ASCII_GLYPHS.error,
    bullet: mode.statusUnicode ? UNICODE_GLYPHS.bullet : ASCII_GLYPHS.bullet,
  });
  const panelTitle = normaliseTitle(title);
  const panelVersion = sanitiseWwTerminalText(version).replace(/\s+/gu, " ").trim() || "0.0.0";
  let headerPrinted = false;

  const border = (character) => style(character, "lavender", mode.color);
  const headerRow = (content) => {
    const contentWidth = Math.max(1, panelWidth - 6);
    const clipped = truncate(content, contentWidth);
    const padding = repeat(" ", Math.max(0, contentWidth - visibleWwTerminalWidth(clipped)));
    return `${margin}${border(glyphs.doubleVertical)}  ${clipped}${padding}  ${border(glyphs.doubleVertical)}`;
  };
  const outputRow = (message) => {
    const tone = messageTone(message);
    const icon = glyphs[tone.icon];
    const iconWidth = visibleWwTerminalWidth(icon);
    const contentWidth = Math.max(1, panelWidth - 6);
    const messageWidth = Math.max(1, contentWidth - iconWidth - 1);
    const clippedMessage = truncate(message, messageWidth);
    const rendered = `${style(icon, tone.iconColor, mode.color)} ${style(clippedMessage, "text", mode.color)}`;
    const padding = repeat(" ", Math.max(0, contentWidth - visibleWwTerminalWidth(rendered)));
    return `${margin}${border(glyphs.vertical)}  ${rendered}${padding}  ${border(glyphs.vertical)}`;
  };

  const animationRow = (definition, index, label) => {
    const contentWidth = Math.max(1, panelWidth - 6);
    const sourceFrames = animationFrames(definition, mode.animationUnicode);
    const frames = sourceFrames.length > 0 ? sourceFrames : [""];
    const rawFrame = String(frames[index % frames.length] ?? "");
    const maximumFrameWidth = Math.max(1, ...frames.map((frame) => visibleWwTerminalWidth(frame)));
    const frameSlotWidth = Math.min(maximumFrameWidth, Math.max(1, contentWidth - 2));
    const frame = truncate(rawFrame, frameSlotWidth);
    const framePadding = repeat(" ", Math.max(0, frameSlotWidth - visibleWwTerminalWidth(frame)));
    const labelWidth = Math.max(0, contentWidth - frameSlotWidth - 1);
    const clippedLabel = truncate(sanitiseWwTerminalText(label), labelWidth);
    const motion = `${frame}${framePadding}`;
    const labelContent = labelWidth > 0 ? ` ${clippedLabel}` : "";
    const content = `${style(motion, "coral", mode.color)}${style(labelContent, "text", mode.color)}`;
    const padding = repeat(" ", Math.max(0, contentWidth - visibleWwTerminalWidth(content)));
    return `${margin}${border(glyphs.vertical)}  ${style(content, "text", mode.color)}${padding}  ${border(glyphs.vertical)}`;
  };

  const animationTreeRows = ({ root, branches = [] } = {}) => {
    const nodes = [root, ...branches].filter(Boolean);
    const contentWidth = Math.max(1, panelWidth - 6);
    const frameSlotWidth = Math.min(
      Math.max(1, ...nodes.flatMap((node) => (node.frames || [node.frame]).map(visibleWwTerminalWidth))),
      Math.max(1, contentWidth - 2),
    );
    const connectorFor = (index) => {
      if (mode.animationUnicode) return index === branches.length - 1 ? "└─ " : "├─ ";
      return index === branches.length - 1 ? "\\-- " : "|-- ";
    };
    const renderNode = (node, prefix) => {
      const frame = truncate(node.frame, frameSlotWidth);
      const framePadding = repeat(" ", Math.max(0, frameSlotWidth - visibleWwTerminalWidth(frame)));
      const label = node.verb && node.label ? `${node.verb} ${node.label}` : (node.verb || node.label || "");
      const labelWidth = Math.max(0, contentWidth - visibleWwTerminalWidth(prefix) - frameSlotWidth - 1);
      const clippedLabel = truncate(label, labelWidth);
      const content = `${prefix}${frame}${framePadding}${labelWidth > 0 ? ` ${clippedLabel}` : ""}`;
      const clipped = truncate(content, contentWidth);
      const padding = repeat(" ", Math.max(0, contentWidth - visibleWwTerminalWidth(clipped)));
      return `${margin}${border(glyphs.vertical)}  ${style(clipped, "text", mode.color)}${padding}  ${border(glyphs.vertical)}`;
    };
    return [
      renderNode(root, ""),
      ...branches.map((branch, index) => renderNode(branch, connectorFor(index))),
    ];
  };

  const animator = createWwTerminalAnimator({
    stream,
    env,
    columns,
    renderFrame: animationRow,
    setTimeoutImpl,
    clearTimeoutImpl,
    nowImpl,
  });

  return {
    get interactive() { return mode.interactive; },
    get color() { return mode.color; },
    get unicode() { return mode.unicode; },
    get borders() { return mode.borderUnicode; },
    get statusGlyphs() { return mode.statusUnicode; },
    get animationGlyphs() { return mode.animationUnicode; },
    get animationEnabled() { return animator.enabled; },
    get columns() { return columns; },
    get panelWidth() { return panelWidth; },
    get innerWidth() { return panelWidth; },
    get machine() { return panelTitle; },

    format(message = "") {
      const cleanMessage = sanitiseWwTerminalText(message);
      animator.stop();
      if (!mode.interactive) return cleanMessage;

      const lines = [];
      if (!headerPrinted) {
        const rule = repeat(glyphs.doubleHorizontal, Math.max(1, panelWidth - 2));
        lines.push(`${margin}${border(glyphs.doubleTopLeft)}${border(rule)}${border(glyphs.doubleTopRight)}`);
        const heading = `${style("ARAMAC", "coral", mode.color)} ${style("-", "muted", mode.color)} ${style("WORKWIRE", "lavender", mode.color)} ${style("-", "muted", mode.color)} ${style(`v${panelVersion}`, "coral", mode.color)}`;
        lines.push(headerRow(heading));
        lines.push(headerRow(`${panelTitle} ${style("SERVICE CONSOLE", "text", mode.color)}`));
        lines.push(`${margin}${border(glyphs.doubleBottomLeft)}${border(rule)}${border(glyphs.doubleBottomRight)}`);
        headerPrinted = true;
      }
      lines.push(outputRow(cleanMessage));
      return lines.join("\n");
    },

    animate(name, options = {}) {
      return animator.start(name, options);
    },

    animateTree(options = {}) {
      return animator.startTree({ ...options, renderTree: animationTreeRows });
    },

    updateAnimationTree(options = {}) {
      return animator.updateTree(options);
    },

    runAnimation(name, options = {}) {
      return animator.run(name, options);
    },

    stopAnimation(options = {}) {
      return animator.stop(options);
    },

    bindAnimationSignals(processLike = process) {
      return animator.bindSignals(processLike);
    },

    close() {
      animator.stop();
      if (!mode.interactive || !headerPrinted) return "";
      const rule = repeat(glyphs.horizontal, Math.max(1, panelWidth - 2));
      headerPrinted = false;
      return `${margin}${border(glyphs.bottomLeft)}${border(rule)}${border(glyphs.bottomRight)}`;
    },
  };
}
