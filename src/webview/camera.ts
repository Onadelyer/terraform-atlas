export interface View { x: number; y: number; k: number }

const MIN = 0.08, MAX = 2;
const clamp = (k: number) => Math.min(MAX, Math.max(MIN, k));

/** Pan and zoom. Scrolling moves the canvas; Ctrl/⌘ + scroll or a pinch zooms. */
export class Camera {
  view: View = { x: 0, y: 0, k: 1 };
  /** The person positioned the camera themselves, so it must not be moved without need. */
  touched = false;
  private readonly stage: HTMLElement;
  private readonly world: HTMLElement;

  constructor(stage: HTMLElement, world: HTMLElement) {
    this.stage = stage;
    this.world = world;
    stage.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.touched = true;
      if (e.ctrlKey || e.metaKey) this.zoomAt(Math.exp(-e.deltaY * 0.01), e);
      else this.move({ ...this.view, x: this.view.x - (e.shiftKey ? e.deltaY : e.deltaX), y: this.view.y - (e.shiftKey ? 0 : e.deltaY) });
    }, { passive: false });
    this.enableDrag();
  }

  private enableDrag(): void {
    let from: { x: number; y: number; view: View } | undefined;
    this.stage.addEventListener("pointerdown", (e) => {
      if (e.button > 1 || (e.target as Element).closest("button, .card")) return;
      from = { x: e.clientX, y: e.clientY, view: this.view };
    });
    this.stage.addEventListener("pointermove", (e) => {
      if (!from) return;
      const dx = e.clientX - from.x, dy = e.clientY - from.y;
      // We capture the pointer only after a real movement, so as not to swallow the click.
      if (!this.stage.hasPointerCapture(e.pointerId)) { if (Math.hypot(dx, dy) < 4) return; this.stage.setPointerCapture(e.pointerId); this.touched = true; }
      this.move({ ...from.view, x: from.view.x + dx, y: from.view.y + dy });
    });
    const stop = () => { from = undefined; };
    this.stage.addEventListener("pointerup", stop);
    this.stage.addEventListener("pointercancel", stop);
  }

  move(view: View, animate = false): void {
    this.view = view;
    this.world.classList.toggle("glide", animate);
    this.world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    this.stage.classList.toggle("far", view.k < 0.6);
    this.stage.style.setProperty("--k", String(view.k));
    this.stage.style.setProperty("--x", `${view.x}px`);
    this.stage.style.setProperty("--y", `${view.y}px`);
  }

  private zoomAt(factor: number, e: { clientX: number; clientY: number }): void {
    const r = this.stage.getBoundingClientRect();
    this.zoomTo(this.view.k * factor, e.clientX - r.left, e.clientY - r.top);
  }

  zoomTo(k: number, x = this.stage.clientWidth / 2, y = this.stage.clientHeight / 2, animate = false): void {
    this.touched = true;
    const next = clamp(k), f = next / this.view.k;
    this.move({ k: next, x: x - (x - this.view.x) * f, y: y - (y - this.view.y) * f }, animate);
  }

  /** Fit a rectangle. `max` keeps a single card from filling the whole screen. */
  fit(b: { x: number; y: number; w: number; h: number }, max = 1, animate = true): void {
    const W = this.stage.clientWidth, H = this.stage.clientHeight;
    if (!W || !H || !b.w || !b.h) return;
    const k = clamp(Math.min(max, (W - 32) / b.w, (H - 32) / b.h));
    this.move({ k, x: (W - b.w * k) / 2 - b.x * k, y: (H - b.h * k) / 2 - b.y * k }, animate);
  }
}
