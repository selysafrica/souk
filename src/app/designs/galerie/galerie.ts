import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Basket } from '../../core/basket';
import type { CatalogData, Product } from '../../core/catalog.model';
import { Showcase } from '../../core/showcase';
import { Sound } from '../../core/sound';
import { Icon } from '../../shared/icon';
import { ScreenViewer } from '../../shared/screen-viewer';
import { SiteFooter } from '../../shared/site-footer';
import { SiteHeader } from '../../shared/site-header';
import type { HallScene, Rect } from '../../three/hall-scene';
import { type GalaRun, playGala } from './gala-burst';
import { Salon } from './salon';

type Sheet = 'fiche' | 'liste' | 'salon';

const SMALL = '(max-width: 819px), (orientation: portrait) and (max-width: 1100px), (orientation: landscape) and (max-height: 500px)';
const reduced = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Le souk: after the entrance film and the gala opening, a ring-shaped passage in teal night with one painting per
 * solution hung on both walls. The visitor scrolls or drags to walk round, touches a painting to step up to it,
 * and touches it again to open its page. The basket slides in from the right; the salon takes the demo request.
 * Everything the visitor reads lives in the DOM, rendered on the server: without WebGL the list of solutions remains.
 */
@Component({
  selector: 'app-galerie',
  imports: [SiteHeader, SiteFooter, Icon, ScreenViewer, Salon],
  providers: [Showcase],
  host: { '[class.is-covered]': '!!sheet()', '[class.is-night]': "intro() !== 'landed' && !sheet()" },
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './galerie.html',
  styleUrl: './galerie.scss',
})
export class Galerie {
  readonly catalog = input.required<CatalogData>();
  protected readonly showcase = inject(Showcase);
  protected readonly basket = inject(Basket);
  private readonly sound = inject(Sound);
  private readonly injector = inject(Injector);
  private readonly destroy = inject(DestroyRef);
  private readonly canvas = viewChild<ElementRef<HTMLCanvasElement>>('canvas');
  private readonly film = viewChild<ElementRef<HTMLVideoElement>>('film');
  private readonly burst = viewChild<ElementRef<HTMLCanvasElement>>('burst');
  private readonly pill = viewChild<ElementRef<HTMLElement>>('pill');
  private readonly ficheEl = viewChild<ElementRef<HTMLElement>>('fiche');
  private readonly ficheImg = viewChild<ElementRef<HTMLElement>>('ficheImg');
  private readonly headline = viewChild<ElementRef<HTMLElement>>('headline');
  private readonly hrow = viewChild<ElementRef<HTMLElement>>('hrow');
  private readonly enterLink = viewChild<ElementRef<HTMLElement>>('enterLink');
  private readonly viewer = viewChild(ScreenViewer);

  protected readonly ready = signal(false);
  protected readonly failed = signal(false);
  /**
   * The page opens on the entrance film. When it ends, or at the visitor's first scroll, the gala opening bursts
   * onto the souk ("boom"), and the visitor stands in the passage ("landed"). The logo brings the film back.
   */
  protected readonly intro = signal<'film' | 'boom' | 'landed'>('film');
  /** The boom has gone off: the film is gone behind the flash. */
  protected readonly burstOut = signal(false);
  /** The page covering the passage, if any. */
  protected readonly sheet = signal<Sheet | null>(null);
  /** Product shown on the product page. */
  protected readonly current = signal(0);
  /** The product page's details fade in a moment after the painting lands. */
  protected readonly details = signal(false);
  /** The painting is flying to the product page: its picture there waits for it. */
  protected readonly flying = signal(false);
  /** The visitor stands in front of a painting. */
  protected readonly focusing = signal(false);
  /** The painting the visitor is walking past. */
  protected readonly near = signal(0);
  protected readonly drawer = signal(false);
  /** Last solution added, so its line rises into the basket. */
  protected readonly fresh = signal<string | null>(null);
  protected readonly flash = signal<string | null>(null);
  /** Each solution's painting, as an image the pages can show (painted in the browser). */
  protected readonly arts = signal<string[]>([]);

  protected readonly products = computed(() => this.showcase.products());
  protected readonly ficheProduct = computed(() => this.products()[this.current()] ?? null);
  protected readonly nearProduct = computed(() => this.products()[this.near()] ?? null);
  /** The collection band: the solutions that follow, the current one aside. */
  protected readonly others = computed(() => {
    const all = this.products();
    const n = all.length;
    const out: { p: Product; i: number }[] = [];
    for (let k = 1; k < n && out.length < 4; k++) {
      const i = (this.current() + k) % n;
      out.push({ p: all[i], i });
    }
    return out;
  });
  protected readonly basketItems = computed(() => {
    const bySlug = new Map(this.products().map((p) => [p.slug, p]));
    return this.basket.slugs().map((s) => bySlug.get(s)).filter((p): p is Product => !!p);
  });
  /** The passage's controls answer only while the passage is on show. */
  protected readonly hallLive = computed(() => this.intro() === 'landed' && !this.sheet() && !this.failed() && this.ready());

  private scene: HallScene | null = null;
  private gala: GalaRun | null = null;
  private flashTimer = 0;
  private detailsTimer = 0;
  private freshTimer = 0;
  /** The painting last opened, so going back to the passage puts the visitor in front of it. */
  private lastOpened: number | null = null;
  private urls: string[] = [];

  constructor() {
    effect(() => untracked(() => this.showcase.init(this.catalog().products)));

    afterNextRender(() => {
      this.basket.keepOnly(this.products().map((p) => p.slug));
      // The souk fills the screen; its pages scroll on their own.
      document.documentElement.classList.add('souk-locked');
      this.destroy.onDestroy(() => document.documentElement.classList.remove('souk-locked'));

      this.near.set(this.showcase.index());
      this.listen();
      const onHome = () => this.replay();
      addEventListener('souk:home', onHome);
      const onResize = () => this.placeEnter();
      addEventListener('resize', onResize);
      this.destroy.onDestroy(() => {
        removeEventListener('souk:home', onHome);
        removeEventListener('resize', onResize);
      });
      void document.fonts?.ready.then(() => this.placeEnter());
      this.placeEnter();
      void this.startScene();
    });

    // The film plays only while it can be seen, and never for visitors who prefer less motion.
    effect(() => {
      const v = this.film()?.nativeElement;
      const on = this.intro() === 'film';
      if (!v || typeof matchMedia === 'undefined') return;
      if (on && !reduced()) void v.play()?.catch(() => undefined);
      else v.pause();
    });

    // A page over the passage: the room stops drawing.
    effect(() => {
      const covered = this.sheet() !== null || this.intro() === 'film';
      untracked(() => this.scene?.setCovered(covered));
    });

    this.destroy.onDestroy(() => {
      clearTimeout(this.flashTimer);
      clearTimeout(this.detailsTimer);
      clearTimeout(this.freshTimer);
      this.gala?.cancel();
      this.scene?.dispose();
      this.urls.forEach((u) => URL.revokeObjectURL(u));
    });
  }

  // ---------------------------------------------------------------- scene

  private async startScene() {
    const products = this.products();
    if (!products.length) return this.fail();
    try {
      const [{ HallScene, loadImage }, { paintArtwork }, { fontsReady }] = await Promise.all([
        import('../../three/hall-scene'),
        import('../../three/artwork'),
        import('../../three/stage'),
      ]);
      await fontsReady();
      const logos = await Promise.all(products.map((p) => (p.logoUrl ? loadImage(p.logoUrl) : Promise.resolve(undefined))));
      const arts: HTMLCanvasElement[] = [];
      for (let i = 0; i < products.length; i++) {
        arts.push(paintArtwork(products[i], logos[i]));
        // One canvas at a time, so the page never freezes.
        await new Promise((r) => setTimeout(r));
      }
      const canvas = this.canvas()?.nativeElement;
      const pill = this.pill()?.nativeElement;
      if (!canvas || !pill) return;
      this.scene = new HallScene(canvas, products, pill, {
        near: (i) => this.near.set(i),
        focus: (i) => {
          this.focusing.set(i !== null);
          if (i !== null) this.showcase.select(i);
        },
        open: (i, rect) => this.openFiche(i, rect),
      });
      this.scene.build(arts);
      this.scene.setCovered(this.sheet() !== null || this.intro() === 'film');
      this.ready.set(true);
      // The pages show the same paintings, as images.
      void Promise.all(
        arts.map((a) => new Promise<string>((res) => a.toBlob((b) => res(b ? URL.createObjectURL(b) : ''), 'image/jpeg', 0.9))),
      ).then((urls) => {
        this.urls = urls;
        this.arts.set(urls);
      });

      // A shared link to a painting opens the souk in front of it.
      const slug = new URLSearchParams(location.search).get('produit');
      const i = slug ? products.findIndex((p) => p.slug === slug) : -1;
      if (i >= 0) {
        this.land();
        this.scene.focusProduct(i, true);
      }
    } catch (e) {
      console.warn('Scène 3D indisponible, affichage simplifié.', e);
      this.fail();
    }
  }

  /** Without WebGL, the souk is its list of solutions. */
  private fail() {
    this.failed.set(true);
    this.scene?.dispose();
    this.scene = null;
    if (this.intro() !== 'film') this.sheet.set('liste');
  }

  // ---------------------------------------------------------------- entrance

  private canOpen() {
    return !!this.scene && this.intro() === 'film' && !reduced();
  }

  /** Wheel, swipe and keys: at the film they open the souk; in the passage they walk. */
  private listen() {
    const onWheel = (e: WheelEvent) => {
      if (this.intro() === 'film') {
        if (e.deltaY > 0) {
          e.preventDefault();
          this.enter();
        }
        return;
      }
      if (this.intro() === 'boom') {
        e.preventDefault();
        return this.hurry();
      }
      if (!this.hallLive() || this.drawer()) return;
      e.preventDefault();
      this.scene?.wheel(e.deltaY, e.deltaMode);
    };
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable], dialog')) return;
      if (e.key === 'Escape') {
        if (this.drawer()) return this.drawer.set(false);
        if (this.sheet() && !this.failed()) return this.toHall();
        return this.scene?.stepBack();
      }
      if (this.intro() === 'film') {
        if (!['ArrowDown', 'PageDown', ' ', 'End'].includes(e.key)) return;
        if (e.key === ' ' && target?.closest?.('button, a')) return;
        e.preventDefault();
        return this.enter();
      }
      if (this.intro() === 'boom') {
        e.preventDefault();
        return this.hurry();
      }
      if (!this.hallLive() || this.drawer()) return;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') this.step(1);
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') this.step(-1);
      else if (e.key === 'Enter' && !target?.closest?.('button, a')) this.scene?.enter();
      else return;
      e.preventDefault();
    };
    let touchY = 0;
    const onTouchStart = (e: TouchEvent) => (touchY = e.touches[0]?.clientY ?? 0);
    const onTouchMove = (e: TouchEvent) => {
      if (this.intro() === 'film' && (e.touches[0]?.clientY ?? 0) < touchY - 8) this.enter();
      else if (this.intro() === 'boom') this.hurry();
    };
    addEventListener('wheel', onWheel, { passive: false });
    addEventListener('keydown', onKey);
    addEventListener('touchstart', onTouchStart, { passive: true });
    addEventListener('touchmove', onTouchMove, { passive: true });
    this.destroy.onDestroy(() => {
      removeEventListener('wheel', onWheel);
      removeEventListener('keydown', onKey);
      removeEventListener('touchstart', onTouchStart);
      removeEventListener('touchmove', onTouchMove);
    });
  }

  /** « Commencer la promenade », the first scroll, or the film's end: the opening if it can play, else straight in. */
  protected enter() {
    if (this.intro() === 'boom') return this.hurry();
    if (this.intro() !== 'film') return;
    if (this.canOpen()) this.openSouk();
    else this.land();
  }

  protected filmEnded() {
    if (this.canOpen()) this.openSouk();
    else if (this.intro() === 'film') {
      // The passage is not ready yet: the film plays again meanwhile.
      const v = this.film()?.nativeElement;
      if (v) {
        v.currentTime = 0;
        void v.play()?.catch(() => undefined);
      }
    }
  }

  /** The gala opening: a jump through the stars, the boom, and the passage appears behind the glitter. */
  private openSouk() {
    const scene = this.scene;
    const canvas = this.burst()?.nativeElement;
    if (!scene || !canvas) return this.land();
    this.burstOut.set(false);
    this.intro.set('boom');
    this.sound.play('open');
    let landed = 0;
    const done = () => {
      if (++landed < 2) return;
      this.gala = null;
      this.land();
    };
    this.gala = playGala(canvas, () => {
      this.burstOut.set(true);
      scene.setCovered(false);
      scene.playIntro(done);
    });
    void this.gala.done.then(done);
  }

  private hurry() {
    this.gala?.hurry();
    this.scene?.skipIntro();
  }

  /** The visitor stands in the passage: its words rise into view. */
  private land() {
    if (this.intro() === 'landed') return;
    this.intro.set('landed');
    if (this.failed()) {
      this.sheet.set('liste');
      return;
    }
    afterNextRender(() => this.riseText(), { injector: this.injector });
  }

  private riseText() {
    this.placeEnter();
    if (reduced()) return;
    const ease = 'cubic-bezier(.2,.7,.2,1)';
    document.querySelectorAll<HTMLElement>('.gui .m > .r').forEach((el, k) =>
      el.animate([{ transform: 'translateY(105%)' }, { transform: 'translateY(0)' }], { duration: 1000, delay: 250 + k * 60, easing: ease, fill: 'backwards' }),
    );
  }

  /** The logo: back to the opening film; the next scroll opens the souk again. */
  protected replay() {
    this.sound.play('tap');
    this.gala?.cancel();
    this.gala = null;
    this.drawer.set(false);
    this.sheet.set(null);
    this.scene?.stepBack();
    this.burstOut.set(false);
    this.intro.set(this.failed() ? 'landed' : 'film');
    if (this.failed()) this.sheet.set('liste');
    const v = this.film()?.nativeElement;
    if (v) v.currentTime = 0;
  }

  /** « Toutes les solutions » sits just after the headline, which is measured once its font has loaded. */
  private placeEnter() {
    const link = this.enterLink()?.nativeElement;
    const h = this.headline()?.nativeElement;
    const row = this.hrow()?.nativeElement;
    if (!link || !h || !row) return;
    if (matchMedia(SMALL).matches) {
      link.style.left = '';
      return;
    }
    const u = Math.min(innerWidth / 1440, innerHeight / 900);
    link.style.left = `${h.getBoundingClientRect().right - row.getBoundingClientRect().left + 26 * u}px`;
  }

  // ---------------------------------------------------------------- passage

  protected step(d: number) {
    this.scene?.stepBy(d);
  }

  /** Back to the passage, in front of the painting last opened. */
  protected toHall() {
    if (this.failed()) return this.sheet.set('liste');
    const from = this.sheet();
    this.sheet.set(null);
    if (this.intro() !== 'landed') this.land();
    if (from && this.lastOpened !== null) this.scene?.focusProduct(this.lastOpened);
  }

  protected openList() {
    this.sound.play('tap');
    if (this.intro() !== 'landed') this.land();
    this.sheet.set('liste');
    this.scrollTop('.sheet--liste');
  }

  protected openSalon() {
    this.sound.play('tap');
    this.drawer.set(false);
    if (this.intro() !== 'landed') this.land();
    this.sheet.set('salon');
    this.scrollTop('.sheet--salon');
  }

  /** Header links and in-page links: the souk answers without leaving the page. */
  protected go(e: Event, where: 'couloir' | Sheet) {
    e.preventDefault();
    if (where === 'couloir') this.toHall();
    else if (where === 'liste') this.openList();
    else if (where === 'salon') this.openSalon();
  }

  private scrollTop(selector: string) {
    afterNextRender(() => document.querySelector(selector)?.scrollTo({ top: 0 }), { injector: this.injector });
  }

  // ---------------------------------------------------------------- product page

  /** Opens a solution's page; its painting flies from where it was (the wall, or a card) into place. */
  protected openFiche(i: number, from?: Rect) {
    const wasOpen = this.sheet() === 'fiche';
    this.lastOpened = i;
    this.current.set(i);
    this.showcase.select(i);
    if (this.intro() !== 'landed') this.land();
    this.sheet.set('fiche');
    this.sound.play('open');
    this.details.set(false);
    clearTimeout(this.detailsTimer);
    this.detailsTimer = window.setTimeout(() => this.details.set(true), reduced() ? 0 : 1000);
    this.flying.set(!!from && !reduced());
    afterNextRender(
      () => {
        const page = this.ficheEl()?.nativeElement;
        const img = this.ficheImg()?.nativeElement;
        if (!page || !img) return this.flying.set(false);
        // Where the picture sits once the page is back at its top.
        const prev = page.scrollTop;
        page.scrollTop = 0;
        const to = img.getBoundingClientRect();
        page.scrollTop = prev;
        if (wasOpen && prev > 0) page.scrollTo({ top: 0, behavior: reduced() ? 'auto' : 'smooth' });
        else page.scrollTop = 0;
        if (from && this.flying()) this.fly(i, from, to);
      },
      { injector: this.injector },
    );
  }

  protected openCard(e: Event, i: number) {
    e.preventDefault();
    const img = (e.currentTarget as HTMLElement).querySelector('.ci');
    this.openFiche(i, img?.getBoundingClientRect());
  }

  private fly(i: number, from: Rect, to: DOMRect) {
    const url = this.arts()[i];
    if (!url || !from.width || !to.width) return this.flying.set(false);
    const f = document.createElement('div');
    f.className = 'souk-flyer';
    Object.assign(f.style, {
      left: `${to.left}px`,
      top: `${to.top}px`,
      width: `${to.width}px`,
      height: `${to.height}px`,
      backgroundImage: `url("${url}")`,
    });
    document.body.append(f);
    const a = f.animate(
      [
        { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
        { transform: 'none' },
      ],
      { duration: 300, easing: 'cubic-bezier(.25,.75,.25,1)', fill: 'forwards' },
    );
    const end = () => {
      this.flying.set(false);
      f.remove();
    };
    a.onfinish = end;
    a.oncancel = end;
  }

  protected zoom(p: Product) {
    this.viewer()?.open(p);
  }

  /** The product page's main button: in the basket (and the basket opens), or out of it. */
  protected toggleBasket(p: Product) {
    const added = this.basket.toggle(p.slug);
    this.sound.play(added ? 'open' : 'close');
    if (added) {
      this.fresh.set(p.slug);
      clearTimeout(this.freshTimer);
      this.freshTimer = window.setTimeout(() => this.fresh.set(null), 1600);
      this.drawer.set(true);
    } else this.say(`${p.name} a quitté votre panier.`);
  }

  /** « Demander une démo »: the solution goes in the basket, and the salon opens. */
  protected askDemo(p: Product) {
    if (!this.basket.has(p.slug)) this.basket.toggle(p.slug);
    this.openSalon();
  }

  protected removeItem(p: Product) {
    this.basket.remove(p.slug);
    this.sound.play('close');
  }

  protected toggleDrawer() {
    this.drawer.update((v) => !v);
    this.sound.play(this.drawer() ? 'open' : 'close');
  }

  private say(text: string) {
    clearTimeout(this.flashTimer);
    this.flash.set(text);
    this.flashTimer = window.setTimeout(() => this.flash.set(null), 2600);
  }

  protected shareLink(p: Product) {
    return `/?produit=${p.slug}`;
  }
}
