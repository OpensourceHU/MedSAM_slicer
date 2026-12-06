// One 2D slice view (axial, coronal or sagittal) on its own canvas.
//
// The grey image and the mask come from the shared VolumeRenderer (WebGL2, the
// volume is on the GPU once). This view copies that picture onto its canvas and
// draws the crosshair, the click points and the orientation letters on top.
//
// Screen layout matches the backend's PNG slices (np.rot90):
//   axial:    columns = x (left to right), rows = y, highest y (anterior) at the top
//   coronal:  columns = x, rows = z, highest z (superior) at the top
//   sagittal: columns = y, rows = z, highest z at the top
// flipCol mirrors a view left-right (display convention, see config.js).
// The volume is in RAS orientation: x grows to the patient's Right, y to
// Anterior, z to Superior. That is what the orientation letters use.

const INCLUDE_COLOR = "#22c55e";
const EXCLUDE_COLOR = "#ef4444";

export class SliceView {
  constructor(canvas, plane, renderer, onResize) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.plane = plane;
    this.renderer = renderer;
    this.shape = null;
    this.spacing = null;
    this.flipCol = false;
    this.active = false; // false while the app shows PNG slices instead

    // Re-fit when the panel changes size
    new ResizeObserver(() => {
      if (this.active && this.resize()) onResize?.(this.plane);
    }).observe(canvas.parentElement);
  }

  setGeometry(shape, spacing, flipCol) {
    this.shape = shape;
    this.spacing = spacing;
    this.flipCol = flipCol;
    this.active = true;
    this.resize();
  }

  // Back to PNG mode: give the canvas back to the PNG code (natural size).
  deactivate() {
    this.active = false;
    this.canvas.style.width = "";
    this.canvas.style.height = "";
  }

  // Columns and rows of this view, in voxels and in mm per voxel.
  layout() {
    const [nx, ny, nz] = this.shape;
    const [sx, sy, sz] = this.spacing;
    if (this.plane === "axial") return { cols: nx, rows: ny, colMm: sx, rowMm: sy };
    if (this.plane === "coronal") return { cols: nx, rows: nz, colMm: sx, rowMm: sz };
    return { cols: ny, rows: nz, colMm: sy, rowMm: sz };
  }

  sliceIndex(v) {
    if (this.plane === "axial") return v.z;
    if (this.plane === "coronal") return v.y;
    return v.x;
  }

  // Voxel -> (column, row) on screen, and back. Must match the shader exactly.
  toScreen(v) {
    const [, ny, nz] = this.shape;
    const { cols } = this.layout();
    let col;
    let row;
    if (this.plane === "axial") [col, row] = [v.x, ny - 1 - v.y];
    else if (this.plane === "coronal") [col, row] = [v.x, nz - 1 - v.z];
    else [col, row] = [v.y, nz - 1 - v.z];
    if (this.flipCol) col = cols - 1 - col;
    return { col, row };
  }

  toVoxel(col, row, coords) {
    const [, ny, nz] = this.shape;
    const { cols } = this.layout();
    if (this.flipCol) col = cols - 1 - col;
    if (this.plane === "axial") return { x: col, y: ny - 1 - row, z: coords.z };
    if (this.plane === "coronal") return { x: col, y: coords.y, z: nz - 1 - row };
    return { x: coords.x, y: col, z: nz - 1 - row };
  }

  // Patient direction at the left, right, top and bottom edge of this view (RAS volume).
  edgeLetters() {
    let [left, right] = this.plane === "sagittal" ? ["P", "A"] : ["L", "R"];
    if (this.flipCol) [left, right] = [right, left];
    const [top, bottom] = this.plane === "axial" ? ["A", "P"] : ["S", "I"];
    return { left, right, top, bottom };
  }

  // Fill the panel while keeping the true proportions (voxels × spacing).
  // Returns true when the canvas size changed.
  resize() {
    const wrap = this.canvas.parentElement;
    const style = getComputedStyle(wrap);
    const availW = wrap.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const availH = wrap.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    if (availW <= 0 || availH <= 0) return false;

    const { cols, rows, colMm, rowMm } = this.layout();
    const widthMm = cols * colMm;
    const heightMm = rows * rowMm;
    const scale = Math.min(availW / widthMm, availH / heightMm);
    const cssW = Math.max(1, Math.floor(widthMm * scale));
    const cssH = Math.max(1, Math.floor(heightMm * scale));
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);

    const changed = this.canvas.width !== w || this.canvas.height !== h;
    this.canvas.style.width = `${cssW}px`;
    this.canvas.style.height = `${cssH}px`;
    if (changed) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    return changed;
  }

  // Draw the image (shared WebGL renderer), then the crosshair, points and letters.
  render(state) {
    if (!this.active) return;
    const { width: w, height: h } = this.canvas;
    this.renderer.draw(
      {
        plane: this.plane,
        index: this.sliceIndex(state.coords),
        flipCol: this.flipCol,
        window: state.window,
        level: state.level,
        opacity: state.maskOpacity,
      },
      w,
      h,
    );
    // The renderer drew into the bottom-left w×h of its canvas (WebGL's origin is bottom-left)
    const src = this.renderer.canvas;
    this.ctx.drawImage(src, 0, src.height - h, w, h, 0, 0, w, h);
    this.drawOverlay(state);
  }

  drawOverlay(state) {
    const ctx = this.ctx;
    const { width, height } = this.canvas;
    const { cols, rows } = this.layout();
    const px = (col) => ((col + 0.5) / cols) * width;
    const py = (row) => ((row + 0.5) / rows) * height;
    const dpr = window.devicePixelRatio || 1;

    // Crosshair
    const c = this.toScreen(state.coords);
    ctx.strokeStyle = "rgba(239, 68, 68, 0.85)";
    ctx.lineWidth = dpr;
    ctx.beginPath();
    ctx.moveTo(Math.round(px(c.col)) + 0.5, 0);
    ctx.lineTo(Math.round(px(c.col)) + 0.5, height);
    ctx.moveTo(0, Math.round(py(c.row)) + 0.5);
    ctx.lineTo(width, Math.round(py(c.row)) + 0.5);
    ctx.stroke();

    // Click points: placed on the axial view, shown on their own slice only
    if (this.plane === "axial") {
      for (const p of state.prompts ?? []) {
        if (p.z !== state.coords.z) continue;
        const s = this.toScreen(p);
        ctx.beginPath();
        ctx.arc(px(s.col), py(s.row), 5 * dpr, 0, 2 * Math.PI);
        ctx.fillStyle = p.label === 1 ? INCLUDE_COLOR : EXCLUDE_COLOR;
        ctx.fill();
        ctx.lineWidth = 1.5 * dpr;
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
      }
    }

    // Orientation letters at the edges (patient directions)
    const e = this.edgeLetters();
    const pad = 6 * dpr;
    ctx.font = `600 ${12 * dpr}px ui-monospace, Menlo, monospace`;
    ctx.fillStyle = "rgba(251, 191, 36, 0.95)";
    ctx.shadowColor = "rgba(0, 0, 0, 0.9)";
    ctx.shadowBlur = 3 * dpr;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(e.left, pad, height / 2);
    ctx.textAlign = "right";
    ctx.fillText(e.right, width - pad, height / 2);
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillText(e.top, width / 2, pad);
    ctx.textBaseline = "bottom";
    ctx.fillText(e.bottom, width / 2, height - pad);
    ctx.shadowBlur = 0;
  }

  // Mouse position -> voxel (x, y, z); the coordinate across the view stays as it is.
  eventToVoxel(event, coords) {
    const rect = this.canvas.getBoundingClientRect();
    const { cols, rows } = this.layout();
    const col = Math.min(cols - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * cols)));
    const row = Math.min(rows - 1, Math.max(0, Math.floor(((event.clientY - rect.top) / rect.height) * rows)));
    return this.toVoxel(col, row, coords);
  }
}
