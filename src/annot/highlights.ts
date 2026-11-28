// CSS Custom Highlight API で描画し、本文の DOM を書き換えない（§6.1）。
// 赤入れが増えても重くならないよう、表示中のページとその前後だけの範囲を登録する。
// 全件を登録すると、ページ送りのたびの再描画とタップ判定が件数に比例して重くなる（特に iOS Safari）。
import type { LogicalRange } from '../model/types';
import { offsetsToRange } from '../reader/domMap';
import type { ReaderEngine } from '../reader/engine';
import type { Annotation, AnnotationKind } from './types';

// 確定注釈同士の重なり順を固定する（修正指定 > 疑問 > 残したい）。仮表示は最前面。
const PRIORITY: Record<AnnotationKind, number> = { keep: 1, question: 2, revise: 3 };
const NAMES = { question: 'ann-question', keep: 'ann-keep', revise: 'ann-revise', preview: 'ann-preview' } as const;
type Slot = keyof typeof NAMES;
const SLOTS: Slot[] = ['question', 'keep', 'revise', 'preview'];

interface HighlightLike {
  priority: number;
  add(r: Range): unknown;
  clear(): void;
}
type HighlightCtor = new (...ranges: Range[]) => HighlightLike;
const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> } }).CSS?.highlights;
const HighlightImpl = (globalThis as { Highlight?: HighlightCtor }).Highlight;

export const highlightSupported = !!registry && !!HighlightImpl;

/** 表示対象の本文窓（セクション番号と、その中の [lo, hi)） */
interface Window {
  si: number;
  lo: number;
  hi: number;
}

/** 論理範囲を、各セクションとの交差部分ごとの DOM Range に分ける。win を渡すとその窓の中だけにする。 */
export function domRanges(engine: ReaderEngine, r: LogicalRange, win?: Window): Range[] {
  const bt = engine.text;
  const si = bt.indexOf(r.start.section);
  const ei = bt.indexOf(r.end.section);
  if (si < 0 || ei < 0) return [];
  const from = win ? Math.max(si, win.si) : si;
  const to = win ? Math.min(ei, win.si) : ei;
  const out: Range[] = [];
  for (let i = from; i <= to; i++) {
    const rs = engine.list[i]!;
    let s = i === si ? r.start.offset : 0;
    let e = i === ei ? r.end.offset : rs.section.text.length;
    if (win) {
      s = Math.max(s, win.lo);
      e = Math.min(e, win.hi);
    }
    const range = offsetsToRange(rs, s, e);
    if (range) out.push(range);
  }
  return out;
}

/** 現在のページと前後 1 ページを含む本文窓。ページ境界の誤差で端が欠けないよう広めに取る。 */
function visibleWindow(engine: ReaderEngine): Window {
  const { si, pi } = engine.current;
  const pages = engine.pagesOf(si);
  const len = engine.list[si]!.section.text.length;
  let lo = 0;
  for (let i = pi - 1; i >= 0; i--) {
    const o = pages[i]!.offset;
    if (o !== null) {
      lo = o;
      break;
    }
  }
  let hi = len;
  for (let i = pi + 2; i < pages.length; i++) {
    const o = pages[i]!.offset;
    if (o !== null) {
      hi = o;
      break;
    }
  }
  return { si, lo, hi };
}

function overlaps(engine: ReaderEngine, r: LogicalRange, win: Window): boolean {
  const bt = engine.text;
  const si = bt.indexOf(r.start.section);
  const ei = bt.indexOf(r.end.section);
  if (si < 0 || ei < 0 || win.si < si || win.si > ei) return false;
  const s = win.si === si ? r.start.offset : 0;
  const e = win.si === ei ? r.end.offset : Number.POSITIVE_INFINITY;
  return s < win.hi && e > win.lo;
}

/**
 * 1 つのリーダー（engine）に付く描画係。赤入れ一覧と仮表示を受け取り、ページが変わるたびに
 * 表示窓の中の範囲だけを Highlight に入れ直す。Highlight オブジェクトは作り直さず使い回す。
 */
export class HighlightPainter {
  private list: Annotation[] = [];
  private hidden = false;
  private preview: LogicalRange | null = null;
  /** セクション番号 → そのセクションにかかる確定注釈 */
  private bySection = new Map<number, Annotation[]>();
  /** 表示窓にある確定注釈と、その DOM Range（タップ判定に使う） */
  private shown: { a: Annotation; ranges: Range[] }[] = [];
  private hs: Partial<Record<Slot, HighlightLike>> = {};
  private offs: (() => void)[] = [];

  constructor(private readonly engine: ReaderEngine) {
    if (registry && HighlightImpl) {
      for (const slot of SLOTS) {
        const h = new HighlightImpl();
        h.priority = slot === 'preview' ? 10 : PRIORITY[slot];
        registry.set(NAMES[slot], h);
        this.hs[slot] = h;
      }
    }
    this.offs.push(engine.subscribe(() => this.paint()));
    this.offs.push(engine.onLayout(() => this.paint()));
  }

  destroy(): void {
    for (const off of this.offs) off();
    this.offs = [];
    for (const slot of SLOTS) {
      const h = this.hs[slot];
      h?.clear();
      // 次のリーダーが同じ名前で登録し直していれば、それは消さない
      if (h && registry?.get(NAMES[slot]) === h) registry.delete(NAMES[slot]);
    }
    this.shown = [];
  }

  setAnnotations(list: Annotation[], hidden: boolean): void {
    if (list !== this.list) {
      this.list = list;
      this.bySection.clear();
      const bt = this.engine.text;
      for (const a of list) {
        if (!a.range) continue;
        const si = bt.indexOf(a.range.start.section);
        const ei = bt.indexOf(a.range.end.section);
        if (si < 0 || ei < 0) continue;
        for (let i = si; i <= ei; i++) {
          let arr = this.bySection.get(i);
          if (!arr) this.bySection.set(i, (arr = []));
          arr.push(a);
        }
      }
    }
    this.hidden = hidden;
    this.paint();
  }

  /** 操作中の仮表示。確定ハイライトの非表示設定の影響を受けない。 */
  setPreview(range: LogicalRange | null): void {
    this.preview = range;
    this.paint();
  }

  paint(): void {
    const win = visibleWindow(this.engine);
    const shown: { a: Annotation; ranges: Range[] }[] = [];
    for (const a of this.bySection.get(win.si) ?? []) {
      if (!overlaps(this.engine, a.range!, win)) continue;
      const ranges = domRanges(this.engine, a.range!, win);
      if (ranges.length) shown.push({ a, ranges });
    }
    this.shown = shown;
    if (!registry || !HighlightImpl) return;
    for (const slot of SLOTS) this.hs[slot]!.clear();
    if (!this.hidden) for (const { a, ranges } of shown) for (const r of ranges) this.hs[a.kind]!.add(r);
    if (this.preview && overlaps(this.engine, this.preview, win)) {
      for (const r of domRanges(this.engine, this.preview, win)) this.hs.preview!.add(r);
    }
  }

  /** 画面上の点に重なる確定注釈（表示中のページの文字に限る）。重なり順の前面から返す。 */
  annotationsAt(x: number, y: number, slop = 3): Annotation[] {
    const hits = this.shown
      .filter(({ ranges }) =>
        ranges.some((r) =>
          Array.from(r.getClientRects()).some((b) => x >= b.left - slop && x <= b.right + slop && y >= b.top - slop && y <= b.bottom + slop),
        ),
      )
      .map(({ a }) => a);
    return hits.sort((a, b) => PRIORITY[b.kind] - PRIORITY[a.kind]);
  }
}
