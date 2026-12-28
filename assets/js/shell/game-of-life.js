/* game-of-life.js — Full-bleed Conway's Game of Life (B3/S23, toroidal) for the empty editor area.
 *
 * Starts with a randomly chosen verified repeating oscillator centered in the viewport.
 * Click/tap or drag anywhere on the grid to make cells alive (starting on a dead cell)
 * or dead (starting on a live cell). Pauses automatically when hidden or tabbed away.
 */

export const TICK_MS = 160;
export const REDUCED_MOTION_TICK_MS = 500;
const RESUME_AFTER_EDIT_MS = 350;

/**
 * Curated Conway's Game of Life oscillators (B3/S23).
 * Every pattern has an exact, verified repeat period and safe padding margin.
 */
export const PATTERNS = Object.freeze([
  {
    id: "pulsar",
    name: "Pulsar",
    period: 3,
    rows: [
      "..###...###..",
      ".............",
      "#....#.#....#",
      "#....#.#....#",
      "#....#.#....#",
      "..###...###..",
      ".............",
      "..###...###..",
      "#....#.#....#",
      "#....#.#....#",
      "#....#.#....#",
      ".............",
      "..###...###..",
    ],
  },
  {
    id: "pentadecathlon",
    name: "Pentadecathlon",
    period: 15,
    rows: [
      "..#....#..",
      "##.####.##",
      "..#....#..",
    ],
  },
  {
    id: "koks-galaxy",
    name: "Kok's Galaxy",
    period: 8,
    rows: [
      "######.##",
      "######.##",
      ".......##",
      "##.....##",
      "##.....##",
      "##.....##",
      "##.......",
      "##.######",
      "##.######",
    ],
  },
  {
    id: "octagon-2",
    name: "Octagon 2",
    period: 5,
    rows: [
      "...##...",
      "..#..#..",
      ".#....#.",
      "#......#",
      "#......#",
      ".#....#.",
      "..#..#..",
      "...##...",
    ],
  },
  {
    id: "figure-eight",
    name: "Figure Eight",
    period: 8,
    rows: [
      "###...",
      "###...",
      "###...",
      "...###",
      "...###",
      "...###",
    ],
  },
  {
    id: "tumbler",
    name: "Tumbler",
    period: 14,
    rows: [
      ".##.##.",
      ".##.##.",
      "..#.#..",
      "#.#.#.#",
      "#.#.#.#",
      "##...##",
    ],
  },
  {
    id: "queen-bee-shuttle",
    name: "Queen Bee Shuttle",
    period: 30,
    rows: [
      ".........#............",
      ".......#.#............",
      "......#.#.............",
      "##...#..#...........##",
      "##....#.#...........##",
      ".......#.#............",
      ".........#............",
    ],
  },
  {
    id: "cross",
    name: "Cross",
    period: 3,
    rows: [
      "..####..",
      "..#..#..",
      "###..###",
      "#......#",
      "#......#",
      "###..###",
      "..#..#..",
      "..####..",
    ],
  },
  {
    id: "caterer",
    name: "Caterer",
    period: 3,
    rows: [
      "..#.....",
      "#...####",
      "#...#...",
      "#.......",
      "...#....",
      ".##.....",
    ],
  },
  {
    id: "beacon-quad",
    name: "Beacon Quad",
    period: 2,
    rows: [
      "##.....##",
      "#.......#",
      "...#.#...",
      "..##.##..",
      ".........",
      "..##.##..",
      "...#.#...",
      "#.......#",
      "##.....##",
    ],
  },
]);

export function createGrid(cols, rows) {
  return new Uint8Array(cols * rows);
}

/** Rotates an ASCII pattern 90 degrees clockwise. */
export function rotateRows(rows) {
  const h = rows.length;
  const w = rows[0]?.length ?? 0;
  const out = [];
  for (let x = 0; x < w; x++) {
    let line = "";
    for (let y = h - 1; y >= 0; y--) line += rows[y][x];
    out.push(line);
  }
  return out;
}

/** Stamps an ASCII pattern centered into `grid`. Rotates 90° when portrait fits better. */
export function stampPattern(grid, cols, rows, pattern, { allowRotate = true } = {}) {
  let shape = pattern.rows;
  let w = shape[0]?.length ?? 0;
  let h = shape.length;
  if (allowRotate && w > h && rows > cols && h + 6 <= cols && w + 6 <= rows) {
    shape = rotateRows(shape);
    w = shape[0].length;
    h = shape.length;
  }
  const ox = Math.floor((cols - w) / 2);
  const oy = Math.floor((rows - h) / 2);
  for (let y = 0; y < h; y++) {
    const gy = ((oy + y) % rows + rows) % rows;
    const rowStr = shape[y];
    for (let x = 0; x < w; x++) {
      if (rowStr[x] !== "#") continue;
      const gx = ((ox + x) % cols + cols) % cols;
      grid[gy * cols + gx] = 1;
    }
  }
}

/** Chooses a random repeating pattern that comfortably fits in `cols × rows`. */
export function pickRepeatingPattern(cols, rows, rng = Math.random) {
  const margin = 6;
  const fitting = PATTERNS.filter((p) => {
    const w = p.rows[0].length;
    const h = p.rows.length;
    return (w + margin <= cols && h + margin <= rows) || (h + margin <= cols && w + margin <= rows);
  });
  const pool = fitting.length ? fitting : PATTERNS;
  const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * pool.length);
  return pool[idx];
}

/** Advances one generation under standard Conway's Game of Life rules (B3/S23) on a toroidal grid. */
export function stepGrid(grid, cols, rows, out = new Uint8Array(cols * rows)) {
  for (let y = 0; y < rows; y++) {
    const ym = ((y - 1 + rows) % rows) * cols;
    const y0 = y * cols;
    const yp = ((y + 1) % rows) * cols;
    for (let x = 0; x < cols; x++) {
      const xm = (x - 1 + cols) % cols;
      const xp = (x + 1) % cols;
      const neighbors =
        grid[ym + xm] + grid[ym + x] + grid[ym + xp] +
        grid[y0 + xm] +                grid[y0 + xp] +
        grid[yp + xm] + grid[yp + x] + grid[yp + xp];
      out[y0 + x] = (neighbors === 3 || (neighbors === 2 && grid[y0 + x])) ? 1 : 0;
    }
  }
  return out;
}

/** Copies live cells centered into a newly sized grid so resizing doesn't reset the board. */
export function resizeGrid(oldGrid, oldCols, oldRows, newCols, newRows) {
  const next = createGrid(newCols, newRows);
  const dx = Math.floor((newCols - oldCols) / 2);
  const dy = Math.floor((newRows - oldRows) / 2);
  for (let y = 0; y < oldRows; y++) {
    const ny = y + dy;
    if (ny < 0 || ny >= newRows) continue;
    for (let x = 0; x < oldCols; x++) {
      const nx = x + dx;
      if (nx < 0 || nx >= newCols) continue;
      next[ny * newCols + nx] = oldGrid[y * oldCols + x];
    }
  }
  return next;
}

/** Applies `value` (0 or 1) along the discrete line between (x0, y0) and (x1, y1). */
export function paintLine(grid, cols, rows, x0, y0, x1, y1, value) {
  const v = value ? 1 : 0;
  let cx = x0;
  let cy = y0;
  const dx = Math.abs(x1 - x0);
  const dy = Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx - dy;
  while (true) {
    if (cx >= 0 && cx < cols && cy >= 0 && cy < rows) {
      grid[cy * cols + cx] = v;
    }
    if (cx === x1 && cy === y1) break;
    const e2 = 2 * err;
    if (e2 > -dy) { err -= dy; cx += sx; }
    if (e2 < dx) { err += dx; cy += sy; }
  }
}

function readPalette() {
  const rootEl = typeof document !== "undefined" ? document.documentElement : null;
  const dark = !!rootEl && (rootEl.classList.contains("dark-mode") || rootEl.dataset?.theme === "dark");
  const cs = rootEl && typeof getComputedStyle === "function" ? getComputedStyle(rootEl) : null;
  const token = (name, fallback) => {
    const val = cs?.getPropertyValue(name)?.trim();
    return val || fallback;
  };
  return {
    bg: token("--bg", dark ? "#23262e" : "#f6f6f7"),
    grid: token("--border-subtle", token("--border", dark ? "#2e323d" : "#ebecef")),
    cell: token("--text-muted", dark ? "#b4b9c6" : "#4f545f"),
    cellAlpha: dark ? 0.24 : 0.22,
    hover: token("--text", dark ? "#eceef3" : "#1a1c20"),
    hoverAlpha: dark ? 0.1 : 0.08,
  };
}

/**
 * Mounts an interactive full-bleed Conway's Game of Life simulation inside `container`.
 * Returns `{ dispose, step, getState, seed }`.
 */
export function mountGameOfLife(container, { rng = Math.random } = {}) {
  if (!container) return { dispose() {}, step() {}, getState: () => null, seed() {} };

  const canvas = document.createElement("canvas");
  canvas.className = "life-canvas";
  canvas.setAttribute("aria-label", "Conway's Game of Life simulation. Click or drag to toggle cells alive or dead.");
  container.replaceChildren(canvas);

  const ctx = canvas.getContext?.("2d") ?? null;
  let width = 0;
  let height = 0;
  let cols = 0;
  let rows = 0;
  let grid = new Uint8Array(0);
  let scratch = new Uint8Array(0);
  let seeded = false;
  let pattern = null;
  let palette = readPalette();
  let hoverCell = null;
  let drawing = null; // { pointerId, value, lastX, lastY }
  let timer = null;
  let disposed = false;

  const isReducedMotion = () =>
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;

  const isVisible = () =>
    !disposed
    && !container.hidden
    && (typeof document === "undefined" || document.visibilityState !== "hidden")
    && container.clientWidth > 0
    && container.clientHeight > 0;

  function stopLoop() {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext(delayMs) {
    stopLoop();
    if (!isVisible() || drawing || !cols || !rows) return;
    const ms = delayMs ?? (isReducedMotion() ? REDUCED_MOTION_TICK_MS : TICK_MS);
    timer = setTimeout(() => {
      timer = null;
      if (!isVisible() || drawing) return;
      stepOnce();
      scheduleNext();
    }, ms);
  }

  function stepOnce() {
    if (!cols || !rows) return;
    stepGrid(grid, cols, rows, scratch);
    const tmp = grid;
    grid = scratch;
    scratch = tmp;
    draw();
  }

  function seed(chosenPattern) {
    if (!cols || !rows) return null;
    grid.fill(0);
    pattern = chosenPattern ?? pickRepeatingPattern(cols, rows, rng);
    stampPattern(grid, cols, rows, pattern);
    seeded = true;
    draw();
    return pattern;
  }

  function draw() {
    if (!ctx || !cols || !rows || !width || !height) return;
    const cellW = width / cols;
    const cellH = height / rows;

    // Precompute exact integer pixel edges so cells sit flush against the 1px grid lines with zero gaps
    // while keeping adjacent live cells individually separated by that 1px grid line.
    const xEdges = new Int32Array(cols + 1);
    for (let x = 0; x <= cols; x++) xEdges[x] = Math.round(x * cellW);
    const yEdges = new Int32Array(rows + 1);
    for (let y = 0; y <= rows; y++) yEdges[y] = Math.round(y * cellH);

    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, width, height);

    // 1px editorial hairline grid
    ctx.fillStyle = palette.grid;
    for (let x = 1; x < cols; x++) {
      ctx.fillRect(xEdges[x], 0, 1, height);
    }
    for (let y = 1; y < rows; y++) {
      ctx.fillRect(0, yEdges[y], width, 1);
    }

    // Hover hint snapped flush to cell interior
    if (hoverCell && hoverCell.x >= 0 && hoverCell.x < cols && hoverCell.y >= 0 && hoverCell.y < rows) {
      const hx0 = hoverCell.x === 0 ? 0 : xEdges[hoverCell.x] + 1;
      const hy0 = hoverCell.y === 0 ? 0 : yEdges[hoverCell.y] + 1;
      ctx.save();
      ctx.globalAlpha = palette.hoverAlpha;
      ctx.fillStyle = palette.hover;
      ctx.fillRect(hx0, hy0, Math.max(1, xEdges[hoverCell.x + 1] - hx0), Math.max(1, yEdges[hoverCell.y + 1] - hy0));
      ctx.restore();
    }

    // Live cells — restrained ink wash flush to grid lines, keeping the 1px hairline visible between cells
    ctx.save();
    ctx.globalAlpha = palette.cellAlpha;
    ctx.fillStyle = palette.cell;
    for (let y = 0; y < rows; y++) {
      const yOff = y * cols;
      const py0 = y === 0 ? 0 : yEdges[y] + 1;
      const ch = Math.max(1, yEdges[y + 1] - py0);
      for (let x = 0; x < cols; x++) {
        if (!grid[yOff + x]) continue;
        const px0 = x === 0 ? 0 : xEdges[x] + 1;
        ctx.fillRect(px0, py0, Math.max(1, xEdges[x + 1] - px0), ch);
      }
    }
    ctx.restore();
  }

  function syncSize() {
    if (disposed) return;
    const nextW = container.clientWidth;
    const nextH = container.clientHeight;
    if (nextW <= 0 || nextH <= 0) {
      stopLoop();
      return;
    }

    const targetCell = nextW < 600 ? 15 : 18;
    const nextCols = Math.max(12, Math.round(nextW / targetCell));
    const nextRows = Math.max(12, Math.round(nextH / targetCell));
    const dpr = Math.min(typeof window !== "undefined" ? (window.devicePixelRatio || 1) : 1, 2);

    const dimsChanged = nextW !== width || nextH !== height;
    const gridChanged = nextCols !== cols || nextRows !== rows;

    width = nextW;
    height = nextH;

    if (dimsChanged) {
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    if (gridChanged) {
      if (seeded && cols > 0 && rows > 0) {
        grid = resizeGrid(grid, cols, rows, nextCols, nextRows);
      } else {
        grid = createGrid(nextCols, nextRows);
      }
      scratch = createGrid(nextCols, nextRows);
      cols = nextCols;
      rows = nextRows;
    }

    if (!seeded) {
      seed();
    } else if (dimsChanged || gridChanged) {
      draw();
    }

    if (isVisible() && timer == null && !drawing) {
      scheduleNext();
    }
  }

  function cellFromEvent(e) {
    if (!cols || !rows) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * cols);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * rows);
    return {
      x: Math.max(0, Math.min(cols - 1, x)),
      y: Math.max(0, Math.min(rows - 1, y)),
    };
  }

  function onPointerDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!cols || !rows) syncSize();
    const cell = cellFromEvent(e);
    if (!cell) return;
    e.preventDefault();
    const value = grid[cell.y * cols + cell.x] ? 0 : 1;
    drawing = { pointerId: e.pointerId, value, lastX: cell.x, lastY: cell.y };
    stopLoop();
    canvas.setPointerCapture?.(e.pointerId);
    grid[cell.y * cols + cell.x] = value;
    hoverCell = e.pointerType === "mouse" ? cell : null;
    draw();
  }

  function onPointerMove(e) {
    const cell = cellFromEvent(e);
    if (!cell) return;
    if (drawing && e.pointerId === drawing.pointerId) {
      e.preventDefault();
      if (cell.x !== drawing.lastX || cell.y !== drawing.lastY) {
        paintLine(grid, cols, rows, drawing.lastX, drawing.lastY, cell.x, cell.y, drawing.value);
        drawing.lastX = cell.x;
        drawing.lastY = cell.y;
        hoverCell = e.pointerType === "mouse" ? cell : null;
        draw();
      }
      return;
    }
    if (e.pointerType === "mouse") {
      if (!hoverCell || hoverCell.x !== cell.x || hoverCell.y !== cell.y) {
        hoverCell = cell;
        draw();
      }
    }
  }

  function finishDrawing(e) {
    if (!drawing || e.pointerId !== drawing.pointerId) return;
    try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
    drawing = null;
    scheduleNext(RESUME_AFTER_EDIT_MS);
  }

  function onPointerLeave() {
    if (hoverCell) {
      hoverCell = null;
      draw();
    }
  }

  function onVisibilityChange() {
    if (isVisible()) {
      syncSize();
      scheduleNext();
    } else {
      stopLoop();
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", finishDrawing);
  canvas.addEventListener("pointercancel", finishDrawing);
  canvas.addEventListener("pointerleave", onPointerLeave);
  document.addEventListener("visibilitychange", onVisibilityChange);

  let resizeObserver = null;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => syncSize());
    resizeObserver.observe(container);
  }
  const onWindowResize = () => syncSize();
  if (typeof window !== "undefined") window.addEventListener("resize", onWindowResize);

  let visibilityObserver = null;
  let themeObserver = null;
  if (typeof MutationObserver === "function") {
    visibilityObserver = new MutationObserver(() => {
      if (container.hidden) {
        stopLoop();
      } else {
        syncSize();
        scheduleNext();
      }
    });
    visibilityObserver.observe(container, { attributes: true, attributeFilter: ["hidden"] });

    themeObserver = new MutationObserver(() => {
      palette = readPalette();
      draw();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });
  }

  syncSize();

  return {
    step: stepOnce,
    seed,
    getState() {
      return { cols, rows, grid, pattern, seeded };
    },
    dispose() {
      disposed = true;
      stopLoop();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", finishDrawing);
      canvas.removeEventListener("pointercancel", finishDrawing);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (typeof window !== "undefined") window.removeEventListener("resize", onWindowResize);
      resizeObserver?.disconnect();
      visibilityObserver?.disconnect();
      themeObserver?.disconnect();
      canvas.remove();
    },
  };
}
