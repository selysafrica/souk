import * as THREE from 'three';
import type { Product } from '../core/catalog.model';
import { ART_H, ART_W } from './artwork';
import { Stage } from './stage';

const FONT = '"Montserrat Variable", Montserrat, system-ui, sans-serif';

/** The ring, in metres: outer wall, inner pillar, height. */
const R = 18;
const RIN = 12.2;
const H = 6.2;
/** A hung painting (4:5 canvas) and the height of its centre. */
const PW = 1.36;
const PH = (PW * ART_H) / ART_W;
const PY = 1.95;
const TAU = Math.PI * 2;
/** Length of the camera's glide towards a painting, and back. */
const GLIDE_MS = 950;
/** Time constant of the walk: the camera follows the visitor's scroll with a soft tail. */
const WALK_LAG = 0.36;

/** Phones and small tablets: the same breakpoint as the page's layout. */
export const SMALL_QUERY = '(max-width: 819px), (orientation: portrait) and (max-width: 1100px), (orientation: landscape) and (max-height: 500px)';

interface Pose {
  th: number;
  r: number;
  yaw: number;
  y: number;
  pitch: number;
}

interface Spot {
  product: number;
  angle: number;
  wall: 'outer' | 'inner';
  mesh: THREE.Mesh;
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HallEvents {
  /** The painting the visitor is walking past changed. */
  near(product: number): void;
  /** The visitor stepped up to a painting (its product), or stepped back (null). */
  focus(product: number | null): void;
  /** The visitor touched the painting in front of them: its product and where it sits on screen. */
  open(product: number, rect: Rect): void;
}

const e4 = (t: number) => 1 - Math.pow(1 - t, 4);
const e3 = (t: number) => 1 - Math.pow(1 - t, 3);
const e2 = (t: number) => 1 - Math.pow(1 - t, 2);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const mixPose = (a: Pose, b: Pose, t: number): Pose => ({
  th: lerp(a.th, b.th, e4(t)),
  yaw: lerp(a.yaw, b.yaw, e2(t)),
  r: lerp(a.r, b.r, e3(t)),
  y: lerp(a.y, b.y, e3(t)),
  pitch: lerp(a.pitch, b.pitch, e3(t)),
});

function texture(c: HTMLCanvasElement) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function canvas(w: number, h: number, draw: (c: CanvasRenderingContext2D) => void) {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  draw(el.getContext('2d')!);
  return el;
}

function verticalGradient(stops: [number, string][]) {
  return texture(
    canvas(4, 256, (c) => {
      const g = c.createLinearGradient(0, 0, 0, 256);
      stops.forEach(([o, col]) => g.addColorStop(o, col));
      c.fillStyle = g;
      c.fillRect(0, 0, 4, 256);
    }),
  );
}

export function loadImage(url: string): Promise<HTMLImageElement | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    // A logo hosted elsewhere must allow CORS, or it would taint the canvas; without it, the fallback is used.
    if (/^https?:/.test(url)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(undefined);
    img.src = url;
  });
}

/**
 * Le souk: a ring-shaped passage in teal night, one painting per solution hung on both walls,
 * each lit from above by a turquoise halo. The visitor scrolls or drags to walk round the curve,
 * touches a painting to step up to it, and touches it again to open its page.
 * Only the camera moves; nothing in the room moves on its own.
 */
export class HallScene extends Stage {
  private readonly n: number;
  private readonly outerSlots: number;
  private readonly innerSlots: number;
  private readonly step: number;
  private readonly spots: Spot[] = [];
  private readonly outer: Spot[] = [];
  private readonly mq = matchMedia(SMALL_QUERY);
  private readonly ray = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private walkTarget: number;
  private pose: Pose;
  private shown: Pose;
  private mode: 'walk' | 'glide' | 'focus' = 'walk';
  private glide: { from: Pose; to: Pose; t0: number; dur: number; toMode: 'walk' | 'focus' } | null = null;
  private focused: (Spot & { th: number }) | null = null;
  private intro: { t: number; seconds: number; speed: number; onDone: () => void } | null = null;
  private drag: { x: number; y: number; start: number; moved: boolean; dead: boolean } | null = null;
  private nearProduct = -1;
  private coverTimer = 0;
  private covered = false;
  private readonly unbind: (() => void)[] = [];

  constructor(
    canvasEl: HTMLCanvasElement,
    private readonly products: Product[],
    private readonly pill: HTMLElement,
    private readonly on: HallEvents,
  ) {
    super(canvasEl, 56);
    this.n = products.length;
    // As many slots as fit round the ring, in whole runs of the catalogue, so the sequence never breaks.
    this.outerSlots = this.n * Math.max(1, Math.round(36 / this.n));
    this.innerSlots = this.n * Math.max(1, Math.round(24 / this.n));
    this.step = TAU / this.outerSlots;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.camera.near = 0.05;
    this.camera.far = 100;
    this.walkTarget = this.offset();
    this.pose = { th: this.walkTarget, ...this.walkValues() };
    this.shown = { ...this.pose };
  }

  // ---------------------------------------------------------------- building

  /** Builds the room around the painted canvases (one per product, in catalogue order), then starts. */
  build(arts: HTMLCanvasElement[]) {
    const s = this.scene;
    s.background = new THREE.Color('#E8F6F5');
    s.fog = new THREE.Fog('#E8F6F5', 12, 52);

    const wall = new THREE.Mesh(
      new THREE.CylinderGeometry(R, R, H, 160, 1, true),
      new THREE.MeshBasicMaterial({
        map: verticalGradient([[0, '#CFE9E7'], [0.2, '#F1FAF9'], [0.6, '#F4FBFA'], [0.86, '#E2F2F1'], [1, '#C3DFDD']]),
        side: THREE.BackSide,
      }),
    );
    wall.position.y = H / 2;
    const pillar = new THREE.Mesh(
      new THREE.CylinderGeometry(RIN, RIN, H, 120, 1, true),
      new THREE.MeshBasicMaterial({ map: verticalGradient([[0, '#CBE6E4'], [0.3, '#F7FCFC'], [0.8, '#EEF8F7'], [1, '#C1DDDB']]) }),
    );
    pillar.position.y = H / 2;
    const floorTex = texture(
      canvas(1024, 1024, (c) => {
        c.fillStyle = '#D5ECEA';
        c.fillRect(0, 0, 1024, 1024);
        const g = c.createRadialGradient(512, 512, (512 * RIN) / R, 512, 512, 512);
        g.addColorStop(0, '#D5ECEA');
        g.addColorStop(0.55, '#EAF6F5');
        g.addColorStop(1, '#D0E8E6');
        c.fillStyle = g;
        c.fillRect(0, 0, 1024, 1024);
      }),
    );
    const floor = new THREE.Mesh(new THREE.CircleGeometry(R, 160), new THREE.MeshBasicMaterial({ map: floorTex }));
    floor.rotation.x = -Math.PI / 2;
    const ceiling = new THREE.Mesh(new THREE.CircleGeometry(R, 160), new THREE.MeshBasicMaterial({ color: '#E3F3F2', side: THREE.BackSide }));
    ceiling.rotation.x = -Math.PI / 2;
    ceiling.position.y = H;
    s.add(wall, pillar, floor, ceiling);

    const aniso = this.renderer.capabilities.getMaxAnisotropy();
    const artMats = arts.map((a) => {
      const t = texture(a);
      t.anisotropy = aniso;
      return new THREE.MeshBasicMaterial({ map: t });
    });
    const frameMats = this.products.map((p) => new THREE.MeshBasicMaterial({ color: p.accent }));
    const labelMats = this.products.map((p, i) => {
      const t = texture(this.label(p, i));
      t.anisotropy = aniso;
      return new THREE.MeshBasicMaterial({ map: t, transparent: true, depthWrite: false });
    });
    const shared = {
      glowOuter: this.glowGeometry(1, R - 0.02),
      glowInner: this.glowGeometry(-1, RIN + 0.02),
      glow: new THREE.MeshBasicMaterial({ map: this.glowTexture(), transparent: true, depthWrite: false }),
      shadowGeo: new THREE.PlaneGeometry(1.25 * PW, 1.18 * PH),
      shadow: new THREE.MeshBasicMaterial({ map: this.shadowTexture(), transparent: true, depthWrite: false }),
      frameGeo: new THREE.BoxGeometry(PW + 0.07, PH + 0.07, 0.06),
      artGeo: new THREE.PlaneGeometry(PW, PH),
      labelGeo: new THREE.PlaneGeometry(0.92, (0.92 * 260) / 640),
    };

    const hang = (product: number, angle: number, wallName: 'outer' | 'inner') => {
      const g = new THREE.Group();
      const isOuter = wallName === 'outer';
      const glow = new THREE.Mesh(isOuter ? shared.glowOuter : shared.glowInner, shared.glow);
      glow.renderOrder = 1;
      const shadow = new THREE.Mesh(shared.shadowGeo, shared.shadow);
      shadow.position.set(0.05, PY - 0.06, 0.01);
      shadow.renderOrder = 2;
      const frame = new THREE.Mesh(shared.frameGeo, frameMats[product]);
      frame.position.set(0, PY, 0.045);
      const art = new THREE.Mesh(shared.artGeo, artMats[product]);
      art.position.set(0, PY, 0.077);
      const label = new THREE.Mesh(shared.labelGeo, labelMats[product]);
      label.position.set(-PW / 2 + 0.46, PY - PH / 2 - 0.42, 0.02);
      label.renderOrder = 3;
      g.add(glow, shadow, frame, art, label);
      const rr = isOuter ? R - 0.02 : RIN + 0.02;
      g.position.set(rr * Math.cos(angle), 0, rr * Math.sin(angle));
      // Outer paintings face the centre; those on the pillar face outwards.
      if (isOuter) g.lookAt(0, 0, 0);
      else g.lookAt(2 * g.position.x, 0, 2 * g.position.z);
      const spot: Spot = { product, angle, wall: wallName, mesh: art };
      art.userData['spot'] = spot;
      this.spots.push(spot);
      s.add(g);
      return spot;
    };
    for (let k = 0; k < this.outerSlots; k++) this.outer.push(hang(k % this.n, k * this.step, 'outer'));
    const shift = Math.floor(this.n / 2);
    for (let k = 0; k < this.innerSlots; k++) hang((k + shift) % this.n, ((k + 0.5) * TAU) / this.innerSlots, 'inner');
    s.updateMatrixWorld(true);

    this.bindPointer();
    this.start();
  }

  /** Light from above only: a turquoise halo that pours down over the frame and never rings its sides. */
  private glowTexture() {
    return texture(
      canvas(256, 512, (c) => {
        c.save();
        c.translate(128, 186);
        c.scale(1, 1.3);
        const g = c.createRadialGradient(0, 0, 0, 0, 0, 128);
        g.addColorStop(0, 'rgba(67,224,208,0.62)');
        g.addColorStop(0.32, 'rgba(67,224,208,0.38)');
        g.addColorStop(0.66, 'rgba(67,224,208,0.12)');
        g.addColorStop(1, 'rgba(67,224,208,0)');
        c.fillStyle = g;
        c.fillRect(-128, -186 / 1.3, 256, 512 / 1.3);
        c.restore();
        c.globalCompositeOperation = 'destination-in';
        const m = c.createLinearGradient(0, 0, 0, 512);
        m.addColorStop(0, 'rgba(0,0,0,1)');
        m.addColorStop(0.4, 'rgba(0,0,0,1)');
        m.addColorStop(0.7, 'rgba(0,0,0,0.16)');
        m.addColorStop(0.9, 'rgba(0,0,0,0)');
        m.addColorStop(1, 'rgba(0,0,0,0)');
        c.fillStyle = m;
        c.fillRect(0, 0, 256, 512);
      }),
    );
  }

  private shadowTexture() {
    return texture(
      canvas(256, 256, (c) => {
        const g = c.createRadialGradient(128, 128, 0, 128, 128, 128);
        g.addColorStop(0, 'rgba(2,63,66,0.32)');
        g.addColorStop(0.25, 'rgba(2,63,66,0.3)');
        g.addColorStop(1, 'rgba(2,63,66,0)');
        c.fillStyle = g;
        c.fillRect(0, 0, 256, 256);
      }),
    );
  }

  /** The halo's plane, bent to the wall's own curve so it lies flush on the concave wall and on the convex pillar. */
  private glowGeometry(sign: number, rr: number) {
    const g = new THREE.PlaneGeometry(1.75 * PW, 1.6 * PH, 32, 1);
    const pos = g.attributes['position'] as THREE.BufferAttribute;
    for (let k = 0; k < pos.count; k++) {
      const x = pos.getX(k);
      pos.setXYZ(k, x, pos.getY(k) + PY + 0.276 * PH, 0.005 + sign * (rr - Math.sqrt(rr * rr - x * x)));
    }
    return g;
  }

  /** The wall label under each painting: name, trade, and place in the visit. */
  private label(p: Product, i: number) {
    return canvas(640, 260, (c) => {
      c.fillStyle = p.accent;
      c.fillRect(30, 34, 10, 56);
      c.fillStyle = '#023F42';
      c.font = `900 56px ${FONT}`;
      c.fillText(p.name, 56, 84, 560);
      c.fillStyle = '#047A7F';
      c.font = `600 34px ${FONT}`;
      c.fillText(p.metier, 30, 148, 590);
      c.fillStyle = '#2F4A4E';
      c.globalAlpha = 0.85;
      c.font = `500 26px ${FONT}`;
      c.fillText(`Tableau ${i + 1} sur ${this.n} · ${p.price ?? 'Tarif sur demande'}`, 30, 214, 590);
    });
  }

  // ---------------------------------------------------------------- camera poses

  private small() {
    return this.mq.matches;
  }

  private portrait() {
    return this.mq.matches && innerWidth < innerHeight;
  }

  /** Walking, the visitor keeps the next painting just ahead on the right. */
  private offset() {
    return this.portrait() ? 0.14 + 0.9 * this.step : 0.14;
  }

  private walkValues() {
    return this.portrait() ? { r: 15.4, yaw: -0.42, y: 1.9, pitch: -0.1 } : { r: 15.6, yaw: -0.3, y: 1.92, pitch: -0.12 };
  }

  private focusPose(spot: Spot, th: number): Pose {
    const far = this.portrait() ? 5.2 : 4.26;
    const o = spot.wall === 'outer';
    return { th, r: o ? R - far : RIN + far, yaw: o ? Math.PI / 2 : -Math.PI / 2, y: PY - (this.portrait() ? 1.05 : 0.52), pitch: 0 };
  }

  /** Camera on the ring at angle th; forward along the passage is the tangent, so the pillar is always on the left. */
  private apply(p: Pose) {
    const px = p.r * Math.cos(p.th);
    const pz = p.r * Math.sin(p.th);
    const cy = Math.cos(p.yaw);
    const sy = Math.sin(p.yaw);
    const dx = cy * Math.sin(p.th) + sy * Math.cos(p.th);
    const dz = -cy * Math.cos(p.th) + sy * Math.sin(p.th);
    this.camera.position.set(px, p.y, pz);
    this.camera.lookAt(px + dx, p.y + p.pitch, pz + dz);
    this.camera.updateMatrixWorld();
  }

  protected override onResize() {
    this.camera.fov = this.width >= this.height ? 56 : 70;
    this.camera.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------- moves

  focusing() {
    return this.mode === 'focus' || (this.mode === 'glide' && this.glide?.toMode === 'focus');
  }

  private startGlide(to: Pose, toMode: 'walk' | 'focus') {
    if (this.intro) this.finishIntro();
    this.glide = { from: { ...this.shown }, to, t0: performance.now(), dur: this.reduced ? 0 : GLIDE_MS, toMode };
    this.mode = 'glide';
  }

  private focusSpot(spot: Spot) {
    // The copy of the angle within half a turn: the camera goes the short way round.
    const th = spot.angle + TAU * Math.round((this.shown.th - spot.angle) / TAU);
    this.focused = { ...spot, th };
    this.startGlide(this.focusPose(spot, th), 'focus');
    this.on.focus(spot.product);
  }

  stepBack() {
    if (!this.focusing()) return;
    this.walkTarget = this.shown.th + this.offset();
    this.startGlide({ th: this.walkTarget, ...this.walkValues() }, 'walk');
    this.focused = null;
    this.pillOff();
    this.on.focus(null);
  }

  /** Scroll wheel: down walks forward. */
  wheel(deltaY: number, deltaMode: number) {
    if (this.focusing()) return this.stepBack();
    if (this.mode !== 'walk') return;
    this.walkTarget += -deltaY * (deltaMode === 1 ? 33 : 1) * 0.0016;
  }

  /** Arrows: to the next (+1) or previous (-1) slot along the passage. */
  stepBy(d: number) {
    if (this.focusing()) return this.stepBack();
    if (this.mode !== 'walk') return;
    const D = this.offset();
    this.walkTarget = (Math.round((this.walkTarget - D) / this.step) - d) * this.step + D;
  }

  /** Keyboard Enter: steps up to the painting ahead, or opens the one in front. */
  enter() {
    if (this.focused) {
      this.on.open(this.focused.product, this.rectOf(this.focused.mesh));
      return;
    }
    const k = Math.round((this.shown.th - this.offset()) / this.step);
    this.focusSpot(this.outer[((k % this.outerSlots) + this.outerSlots) % this.outerSlots]);
  }

  /** Puts the visitor in front of the outer copy of a product nearest to where they stand, and steps up to it. */
  focusProduct(product: number, instant = false) {
    let best: Spot | null = null;
    let bestTh = 0;
    for (const s of this.outer) {
      if (s.product !== product) continue;
      const a = s.angle + TAU * Math.round((this.shown.th - s.angle) / TAU);
      if (!best || Math.abs(a - this.shown.th) < Math.abs(bestTh - this.shown.th)) {
        best = s;
        bestTh = a;
      }
    }
    if (!best) return;
    this.intro = null;
    this.walkTarget = bestTh + this.offset();
    this.pose = { th: this.walkTarget, ...this.walkValues() };
    this.shown = { ...this.pose };
    this.mode = 'walk';
    this.focusSpot(best);
    if (instant && this.glide) this.glide.dur = 0;
  }

  /** The entrance: a gentle step forward into the passage, from slightly behind and above. */
  playIntro(onDone: () => void, seconds = 2.2) {
    if (this.reduced) return onDone();
    this.intro = { t: 0, seconds, speed: 1, onDone };
  }

  /** The visitor is impatient: the step ends quickly instead of cutting. */
  skipIntro() {
    if (this.intro) this.intro.speed = 5;
  }

  private finishIntro() {
    const done = this.intro?.onDone;
    this.intro = null;
    done?.();
  }

  /** A page covers the room: the scene stops drawing once the page has faded in. */
  setCovered(on: boolean) {
    if (on === this.covered) return;
    this.covered = on;
    clearTimeout(this.coverTimer);
    this.pillOff();
    if (on) this.coverTimer = window.setTimeout(() => (this.sleeping = true), 340);
    else this.sleeping = false;
  }

  // ---------------------------------------------------------------- frame

  protected update(dt: number) {
    const now = performance.now();
    if (this.mode === 'walk') {
      const k = this.reduced ? 1 : 1 - Math.exp(-dt / WALK_LAG);
      this.pose = { th: this.pose.th + (this.walkTarget - this.pose.th) * k, ...this.walkValues() };
      this.shown = { ...this.pose };
      if (this.intro) {
        this.intro.t = Math.min(1, this.intro.t + (dt * this.intro.speed) / this.intro.seconds);
        const e = this.intro.t >= 1 ? 1 : 1 - Math.pow(2, -10 * this.intro.t);
        this.shown.th += 0.3 * (1 - e);
        this.shown.r -= 0.6 * (1 - e);
        this.shown.y += 0.35 * (1 - e);
        if (this.intro.t >= 1) this.finishIntro();
      }
    } else if (this.mode === 'glide' && this.glide) {
      const g = this.glide;
      const t = g.dur ? Math.min(1, (now - g.t0) / g.dur) : 1;
      this.pose = mixPose(g.from, g.to, t);
      if (t >= 1) {
        this.mode = g.toMode;
        if (this.mode === 'walk') this.pose.th = this.walkTarget;
        this.glide = null;
      }
      this.shown = { ...this.pose };
    } else if (this.mode === 'focus' && this.focused) {
      this.pose = this.focusPose(this.focused, this.focused.th);
      this.shown = { ...this.pose };
    }
    this.apply(this.shown);

    // The painting the visitor is walking past.
    const k = Math.round((this.shown.th - this.offset()) / this.step);
    const near = this.focused ? this.focused.product : this.outer[((k % this.outerSlots) + this.outerSlots) % this.outerSlots].product;
    if (near !== this.nearProduct) {
      this.nearProduct = near;
      this.on.near(near);
    }

    // On a phone, the « open » pill sits on the painting by itself.
    if (this.small() && this.mode === 'focus' && this.focused && !this.covered) {
      const r = this.rectOf(this.focused.mesh);
      this.pillAt(r.left + r.width / 2, r.top + r.height * 0.55);
    } else if (this.small()) this.pillOff();
  }

  // ---------------------------------------------------------------- pointer

  private pillAt(x: number, y: number) {
    this.pill.style.left = `${x}px`;
    this.pill.style.top = `${y}px`;
    this.pill.classList.add('is-on');
  }

  private pillOff() {
    this.pill.classList.remove('is-on');
  }

  private pick(x: number, y: number): Spot | null {
    const r = this.canvas.getBoundingClientRect();
    this.ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    const hit = this.ray.intersectObjects(
      this.spots.map((s) => s.mesh),
      false,
    )[0];
    return (hit?.object.userData['spot'] as Spot | undefined) ?? null;
  }

  /** Where a painting sits on screen: the box round its four projected corners. */
  rectOf(mesh: THREE.Mesh): Rect {
    const v = new THREE.Vector3();
    const c = this.canvas.getBoundingClientRect();
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const [x, y] of [[-PW / 2, -PH / 2], [PW / 2, -PH / 2], [-PW / 2, PH / 2], [PW / 2, PH / 2]]) {
      v.set(x, y, 0).applyMatrix4(mesh.matrixWorld).project(this.camera);
      const sx = c.left + ((v.x + 1) / 2) * c.width;
      const sy = c.top + ((1 - v.y) / 2) * c.height;
      x0 = Math.min(x0, sx);
      x1 = Math.max(x1, sx);
      y0 = Math.min(y0, sy);
      y1 = Math.max(y1, sy);
    }
    return { left: x0, top: y0, width: x1 - x0, height: y1 - y0 };
  }

  private bindPointer() {
    const el = this.canvas;
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || this.covered) return;
      this.drag = { x: e.clientX, y: e.clientY, start: this.walkTarget, moved: false, dead: false };
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (this.covered) return;
      const d = this.drag;
      if (d) {
        const dx = e.clientX - d.x;
        const dy = e.clientY - d.y;
        if (!d.moved && Math.hypot(dx, dy) > 6) {
          d.moved = true;
          el.classList.add('is-dragging');
          el.classList.remove('is-over');
          this.pillOff();
          // A drag in front of a painting first steps back.
          if (this.focusing()) {
            this.stepBack();
            d.dead = true;
          } else if (this.mode !== 'walk') d.dead = true;
        }
        if (d.moved && !d.dead && this.mode === 'walk') {
          // Dragging left or swiping up walks forward.
          const k = this.small() ? 0.0042 : 0.0022;
          this.walkTarget = d.start + (Math.abs(dx) > Math.abs(dy) ? dx : dy) * k;
        }
        return;
      }
      if (e.pointerType === 'touch') return;
      const spot = this.pick(e.clientX, e.clientY);
      el.classList.toggle('is-over', !!spot);
      if (this.small()) return;
      if (this.mode === 'focus' && this.focused && spot?.mesh === this.focused.mesh) this.pillAt(e.clientX, e.clientY);
      else this.pillOff();
    };
    const up = (e: PointerEvent) => {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      el.classList.remove('is-dragging');
      if (d.moved || e.type !== 'pointerup') return;
      const spot = this.pick(e.clientX, e.clientY);
      if (!spot) return this.stepBack();
      if (this.focused && spot.mesh === this.focused.mesh) {
        this.on.open(spot.product, this.rectOf(spot.mesh));
        return;
      }
      this.focusSpot(spot);
    };
    const leave = () => {
      el.classList.remove('is-over');
      if (!this.small()) this.pillOff();
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', leave);
    this.unbind.push(() => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('pointerleave', leave);
    });
  }

  override dispose() {
    clearTimeout(this.coverTimer);
    this.unbind.forEach((f) => f());
    super.dispose();
  }
}
