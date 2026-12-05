// Settings, wide windows: the half-width cards go into two columns, packed so both columns end at the
// same height — every split of the cards between the columns is tried (keeping their order) and the most
// even one wins; the last card of the shorter column is stretched so the bottoms line up. Cards keep
// their natural height otherwise, so there are no empty holes. Narrow windows: one column (CSS).
import { useEffect, type RefObject } from "react";

const WIDE = 1280;
const GAP = 22;
/** preferred reading order of the cards */
const ORDER = ["s-models", "s-defaults", "s-quota", "s-data", "s-look", "s-about", "s-dsh"];
const rank = (el: HTMLElement) => {
  const i = ORDER.findIndex((c) => el.classList.contains(c));
  return i < 0 ? ORDER.length : i;
};

/** Height of a card's content, whatever it is stretched to now. */
function natural(el: HTMLElement): number {
  const last = el.lastElementChild as HTMLElement | null;
  if (!last) return el.offsetHeight;
  const cs = getComputedStyle(el);
  const top = el.getBoundingClientRect().top;
  return Math.ceil(last.getBoundingClientRect().bottom - top + parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth));
}

function layout(grid: HTMLElement) {
  const cards = [...grid.children].filter((c): c is HTMLElement => c instanceof HTMLElement).sort((a, b) => rank(a) - rank(b));
  if (window.innerWidth < WIDE || cards.length < 2) {
    grid.classList.remove("masonry");
    for (const c of cards) c.style.removeProperty("grid-area");
    return;
  }
  const h = cards.map(natural);
  // first card stays left; try every split of the rest
  let best = 0;
  let bestScore = Infinity;
  const n = cards.length;
  for (let mask = 0; mask < 1 << (n - 1); mask++) {
    const col = [h[0], 0];
    const cnt = [1, 0];
    for (let i = 1; i < n; i++) {
      const c = (mask >> (i - 1)) & 1;
      col[c] += (cnt[c] ? GAP : 0) + h[i];
      cnt[c]++;
    }
    if (!cnt[1]) continue;
    const score = Math.max(...col) * 1000 + Math.abs(col[0] - col[1]);
    if (score < bestScore) {
      bestScore = score;
      best = mask;
    }
  }
  const colOf = (i: number) => (i === 0 ? 0 : (best >> (i - 1)) & 1);
  const pos = [1, 1];
  const lastIn: number[] = [-1, -1];
  const area: [number, number, number][] = [];
  cards.forEach((_, i) => {
    const c = colOf(i);
    const start = pos[c];
    area.push([c, start, h[i]]);
    pos[c] = start + h[i] + GAP;
    lastIn[c] = i;
  });
  const end = Math.max(pos[0], pos[1]) - GAP;
  for (const c of [0, 1]) {
    const i = lastIn[c];
    if (i >= 0) area[i][2] = end - area[i][1];
  }
  grid.classList.add("masonry");
  cards.forEach((el, i) => {
    const [c, start, span] = area[i];
    const v = `${start} / ${c + 1} / span ${Math.max(1, span)} / span 1`;
    if (el.style.gridArea !== v) el.style.gridArea = v;
  });
}

export function useMasonry(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    let raf = 0;
    const run = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => layout(grid));
    };
    const ro = new ResizeObserver(run);
    const watch = () => {
      ro.disconnect();
      for (const c of grid.children) {
        ro.observe(c);
        for (const k of c.children) ro.observe(k);
      }
    };
    watch();
    const mo = new MutationObserver(() => {
      watch();
      run();
    });
    mo.observe(grid, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    window.addEventListener("resize", run);
    run();
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", run);
    };
  }, [ref]);
}
