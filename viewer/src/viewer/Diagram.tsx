// One machine, drawn from its manifest. The same drawing serves three views:
// the rules alone, a type's rows counted on each state, and one real row,
// whose token sits on its state with its next moves as doors around it.
//
// What's quiet and what isn't: states away from the token are present but
// quiet, so the shape can be learned. Arrows are hidden unless they touch
// the token's state or the state under the pointer. An event's name appears
// once: on its door, or on its arrow when another state is hovered. Raw
// identifiers only appear in cards.
//
// That's Quiet, the default. Detailed (the settings) says more at rest: every
// arrow faintly with its event (and a shield with each guard's name), each
// state's timer and the names of its data, and every count, zeros too. Names
// that can't find a clear spot are left off, the longest arrows' first.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { Info, Ring, Spinner, timerLeft, useDismiss, useNow, useRoomBelow, useWidthBesideScrollbar } from "./bits";

// The most a small drawing is scaled up to fill its room: about 18px words at most.
const MAX_GROW = 1.45;
/** The most a drawing taller than the window shrinks to fit it, before the page scrolls instead. */
const FIT_DOWN = 0.8;
import { Icon } from "./icons";
import { DOOR_H, H, along, layout, placeDoors, widthOf, type Box, type Edge, type Extra, type Pt, type Side } from "./layout";
import { useSettings } from "./settings";
import type { Counts, Details, Field, HistoryEntry, Manifest, SendResult, Survey, SurveyedEvent, Timer, Transition } from "./types";
import { ago, brief, duration, fullTime, human, inWords, isTime, lower, span } from "./words";

export type Sender = "role" | "server" | "timer" | "link";
/** Who sends an event from a state: the state's own timer, the server, a role, or another machine. */
export function senderOf(m: Manifest, from: string, event: string): { sender: Sender; name: string; timer?: Manifest["states"][number]["timers"][number] } {
  const timer = m.states.find((state) => state.kind === from)?.timers.find((item) => item.event === event);
  if (timer) return { sender: "timer", name: "timer", timer };
  const group = m.events.find((item) => item.type === event)?.from ?? "server";
  return { sender: group === "server" ? "server" : group in m.callers ? "role" : "link", name: group };
}
/** The steps in another machine that send this one `event`: a link, or the create that bears its rows. */
export function causesOf(all: Manifest[], m: Manifest, sender: string, event: string) {
  const other = all.find((item) => item.name === sender);
  return (other?.transitions ?? []).filter((item) => [...item.sends, ...item.creates].some((link) => link.machine === m.name && link.event === event)).map((item) => ({ machine: other!, from: item.from, event: item.event }));
}

/** A row on the drawing: its survey, its history, and (when the app allows it) a way to send. */
export type RowOnDiagram = {
  survey: Survey;
  history: HistoryEntry[];
  since?: number;
  /** A row some state data or a link's door points at: its name, and where to open it. */
  ref: (table: string | undefined, id: string) => { label: string; href?: string };
  /** The table another machine's rows are on, for a link's door. */
  tableOf: (machine: string) => string | undefined;
  send?: (event: { type: string } & Record<string, unknown>) => Promise<SendResult>;
};
export type DiagramProps = {
  manifest: Manifest;
  /** Embedded examples can keep their text at its natural size. */
  maxGrow?: number;
  /** The height the drawing may grow into, in place of the window's height below it: a box sized by hand. */
  room?: number;
  /**
   * The width its word size is worked out for, in place of the width it has: a figure that starts wider than its
   * column keeps the column's words, and the whole drawing grows with it.
   */
  wordsFor?: number;
  /** Called when the count of opened (hovered or pinned) states changes. */
  onOpenChange?: (openCount: number) => void;
  all: Manifest[];
  details?: Details;
  /** The happy path, if the app's config names one. */
  path?: string[];
  counts?: Counts | null;
  /** The pinned states, kept open, any number. A page that keeps them (in its URL) passes both; else they're kept here. */
  pinned?: string[];
  onPin?: (kinds: string[]) => void;
  row?: RowOnDiagram;
  /**
   * Rows that just moved, for a page that shows many rows' moves on one drawing (a count on each state, no one
   * row's own): each one's arrow lights up for a moment, with a dot running along it. A new `key` plays it again.
   */
  taken?: { key: string; from: string; to: string }[];
};

// An arrow hovered, or one event of an arrow several take, by its name in the arrow's label.
type Hover = { on: "door"; event: string } | { on: "edge"; id: string; event?: string; pill?: Rect } | null;
/** Placed at (x, y) by a CSS translate, which glides when the drawing makes room for an open state. */
const moveTo = (x: number, y: number): CSSProperties => ({ transform: `translate(${x}px, ${y}px)` });
/** A path's shape as CSS too, so it can tween as the drawing makes room (where the browser can). */
const pathStyle = (d: string) => ({ d: `path("${d}")` }) as CSSProperties;
type Door = { key: string; event: SurveyedEvent; edge: Edge; to: string | null; sender: Sender; label: string; asks: boolean; timer?: Timer; total?: number; w: number; at: Pt; shut: boolean; can: boolean; href?: string };

// Text is measured, not guessed, so a pill or a label is always as wide as its words: nothing is cut off.
let pen: CanvasRenderingContext2D | null | undefined;
export const textWidth = (text: string, size = 12, weight = 500) => {
  pen ??= typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  if (!pen) return text.length * size * 0.56;
  pen.font = `${weight} ${size}px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif`;
  return pen.measureText(text).width;
};
/** Text cut to fit a width, with an ellipsis: for a value that can't have the room it wants. */
const fit = (text: string, size: number, width: number, weight = 500) => {
  if (textWidth(text, size, weight) <= width) return text;
  let [lo, hi] = [0, text.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (textWidth(`${text.slice(0, mid)}…`, size, weight) <= width) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo).trimEnd()}…`;
};
/** A rectangle by its edges, in the drawing's units or the page's. */
type Rect = { l: number; t: number; r: number; b: number };
const overlap = (p: Rect, q: Rect) => Math.max(0, Math.min(p.r, q.r) - Math.max(p.l, q.l)) * Math.max(0, Math.min(p.b, q.b) - Math.max(p.t, q.t));
const around = (at: Pt, w: number, h: number): Rect => ({ l: at.x - w / 2, t: at.y - h / 2, r: at.x + w / 2, b: at.y + h / 2 });
const boxRect = (box: Box, pad = 0): Rect => ({ l: box.x - pad, t: box.y - pad, r: box.x + box.w + pad, b: box.y + box.h + pad });
// An arrow's names are pills, one an event, so two events on one arrow read as two things (Mike picked
// this over a dot between them or icons, 20 Nov). A line is a pill and the gap under it.
const PILL_H = 18;
const PILL_PAD = 8;
const LABEL_LINE = PILL_H + 4;
/** An arrow as thin rectangles, one per run: what a name or a card shouldn't sit on. */
const runs = (edge: Edge, pad = 2): Rect[] => edge.poly.slice(1).map((p, i) => ({ l: Math.min(p.x, edge.poly[i].x) - pad, t: Math.min(p.y, edge.poly[i].y) - pad, r: Math.max(p.x, edge.poly[i].x) + pad, b: Math.max(p.y, edge.poly[i].y) + pad }));
/** How far a name keeps from an arrow's bend (its corner is rounded 12 out from the turn), and from its ends. */
const BEND_CLEAR = 16;
const END_CLEAR = 12;
/**
 * Where a name can sit on an arrow: on one of its straight runs, its whole length clear of the run's bends and
 * the arrow's ends, every `step` along it. A name on a bend hid the turn (Content set to Failed's "Failed / Stuck",
 * at the corner beside Failed, 20 Nov). Each with its distance along the arrow, and its run's middle and length,
 * so a caller can say which it likes best. An arc is many short runs, so few or none: the caller falls back.
 */
function straightSpots(edge: Edge, w: number, h: number, step = 7) {
  const spots: { d: number; at: Pt; mid: number; run: number }[] = [];
  // The arrow's runs: segments in one direction, merged (a sampled curve breaks into many short ones).
  const runs: { from: number; to: number; dx: number; dy: number }[] = [];
  let at = 0;
  for (let i = 1; i < edge.poly.length; i++) {
    const [a, b] = [edge.poly[i - 1], edge.poly[i]];
    const size = Math.hypot(b.x - a.x, b.y - a.y);
    if (!size) continue;
    const [dx, dy] = [(b.x - a.x) / size, (b.y - a.y) / size];
    const last = runs[runs.length - 1];
    if (last && last.dx * dx + last.dy * dy > 0.995) last.to = at + size;
    else runs.push({ from: at, to: at + size, dx, dy });
    at += size;
  }
  runs.forEach((run, index) => {
    // Along a level run a name takes up its width; along an upright one, its height.
    const half = Math.abs(run.dx) >= Math.abs(run.dy) ? w / 2 : h / 2;
    const lo = run.from + half + (index === 0 ? END_CLEAR : BEND_CLEAR);
    const hi = run.to - half - (index === runs.length - 1 ? END_CLEAR : BEND_CLEAR);
    if (lo > hi) return;
    const mid = (lo + hi) / 2;
    for (let d = mid; d >= lo; d -= step) spots.push({ d, at: along(edge.poly, d), mid, run: run.to - run.from });
    for (let d = mid + step; d <= hi; d += step) spots.push({ d, at: along(edge.poly, d), mid, run: run.to - run.from });
  });
  return spots;
}
/**
 * The spots for a name on its arrow, best first. On a straight run, never a bend: by `near` (a distance along the
 * arrow, for a name shared by arrows that meet by the hovered state), else the middle of the longest run first.
 * Only an arrow with no straight run long enough (an arc, a short hop) has its name anywhere along it, from `fallback`.
 */
/** The gap between a name's columns, at k = 1. */
const LABEL_GAP = 4;
/**
 * The widths of a name's columns, its events laid row by row: a name of many events beside a short hop goes in
 * two or three columns rather than one stack too tall to fit anywhere (Let's Build It's Live to Ended, 24 Nov).
 */
function columnsOf(lines: string[], cols: number, k: number) {
  return Array.from({ length: cols }, (_, col) => Math.max(0, ...lines.filter((_, index) => index % cols === col).map((text) => lineWidth(text, 11.5 * k) + 2 * PILL_PAD * k)));
}

/**
 * Spots beside an arrow's runs rather than on them, the pill's edge a few px off the line: for a name too tall
 * or wide for any run it has (five events on a short hop between two boxes), which would otherwise be left off.
 */
function besideSpots(edge: Edge, w: number, h: number, step = 10): Pt[] {
  const spots: Pt[] = [];
  let at = 0;
  for (let i = 1; i < edge.poly.length; i++) {
    const [a, b] = [edge.poly[i - 1], edge.poly[i]];
    const size = Math.hypot(b.x - a.x, b.y - a.y);
    if (size < 4) {
      at += size;
      continue;
    }
    const level = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
    for (let d = Math.min(size / 2, END_CLEAR); d <= size - Math.min(size / 2, END_CLEAR); d += step) {
      const p = along(edge.poly, at + d);
      for (const sign of [-1, 1]) spots.push(level ? { x: p.x, y: p.y + sign * (h / 2 + 5) } : { x: p.x + sign * (w / 2 + 7), y: p.y });
    }
    at += size;
  }
  return spots;
}

function spotsFor(edge: Edge, w: number, h: number, near: number | undefined, fallback: number, step = 14): Pt[] {
  const spots = straightSpots(edge, w, h);
  if (spots.length) {
    const order = near !== undefined ? (p: (typeof spots)[number], q: (typeof spots)[number]) => Math.abs(p.d - near) - Math.abs(q.d - near) : (p: (typeof spots)[number], q: (typeof spots)[number]) => q.run - p.run || Math.abs(p.d - p.mid) - Math.abs(q.d - q.mid);
    return spots.sort(order).map((spot) => spot.at);
  }
  const ds = [fallback];
  for (let d = step; d < edge.len; d += step) ds.push(fallback - d, fallback + d);
  const anywhere = ds.filter((d) => d > 12 && d < edge.len - 12).map((d) => along(edge.poly, d));
  return anywhere.length ? anywhere : [along(edge.poly, edge.len / 2)];
}
const DATA_LINE = 16;
const MAX_DATA = 4;
/** The widest a token's box grows to fit its data. Past it, a value is cut, and whole in its tooltip. */
const MAX_BOX = 300;
/** Detailed: a line under a label that's a guard's name starts with this, and is drawn with a shield. */
const GUARD = "\u2060";
const DETAIL_LINE = 14;
const MAX_DETAIL = 2;
/** The way out of a box on a side: what a loop on that side bulges toward. */
const outward = (side: Side): [number, number] => (side === "top" ? [0, -1] : side === "bottom" ? [0, 1] : side === "left" ? [-1, 0] : [1, 0]);
/** A label line's width: a guard's has its shield and is set a little smaller. */
const lineWidth = (text: string, fs: number) => (text.startsWith(GUARD) ? 13 + textWidth(text.slice(1), fs * 0.9) : textWidth(text, fs));

/** A described state's box, in Detailed: wide enough that its description reads as a few lines, not a column of words. */
const ABOUT_W = 196;
const MAX_ABOUT = 4;
/**
 * Words wrapped to a width, at most `max` lines. Past that the last line ends in an ellipsis (`cut`): the
 * whole sentence is in the state's card.
 */
function wrap(text: string, fs: number, width: number, max: number) {
  const lines: string[] = [];
  for (const word of text.trim().split(/\s+/)) {
    const last = lines.length - 1;
    if (last >= 0 && textWidth(`${lines[last]} ${word}`, fs, 400) <= width) lines[last] += ` ${word}`;
    else lines.push(word);
  }
  const cut = lines.length > max;
  const kept = lines.slice(0, max);
  if (cut) kept[max - 1] = fit(`${kept[max - 1]} ${lines[max]}`, fs, width, 400);
  return { lines: kept, cut };
}

/** An opened state's body starts this far under its box's top, below its name. */
const BODY_TOP = 32;

/** Detailed: what a state says under its name, besides the token's own data: its description, its timers, then its data's names, wrapped. */
function detailOf(state: Manifest["states"][number], kk: number, inner: number) {
  const about = state.description?.trim() ? wrap(state.description, 10.5 * kk, Math.max(inner, ABOUT_W - 26), MAX_ABOUT) : { lines: [], cut: false };
  const timer = state.timers.map((item) => (item.after !== undefined ? duration(item.after) : item.at ? human(item.at) : "")).filter(Boolean).join(" · ");
  const fs = 10.5 * kk;
  // A described state's box is wider (ABOUT_W): its data's names use the room too.
  const room = about.lines.length ? Math.max(inner, ABOUT_W - 26) : inner;
  const fits = (words: string[]) => textWidth(words.join(" · "), fs, 400) <= room;
  // Packed into lines as wide as the box, then the first MAX_DETAIL kept: the last says how many more.
  const packed: string[][] = [];
  // An optional field ("requestedBy?") is named as any other: the "?" is the rules' shorthand, not a word.
  for (const name of state.data.map((field) => lower(field.replace(/\?$/, "")))) {
    const last = packed[packed.length - 1];
    if (last && fits([...last, name])) last.push(name);
    else packed.push([name]);
  }
  const kept = packed.slice(0, MAX_DETAIL);
  if (packed.length > MAX_DETAIL) {
    const last = kept[kept.length - 1];
    const rest = () => state.data.length - kept.flat().length;
    while (last.length > 1 && !fits([...last, `+${rest()}`])) last.pop();
    last.push(`+${rest()}`);
  }
  const lines = kept.map((words) => words.join(" · "));
  return { about: about.lines, cut: about.cut, timer, lines, count: about.lines.length + lines.length + (timer ? 1 : 0) };
}

export function Diagram({ manifest, all, details, path, counts, pinned, onPin, row, taken, maxGrow = MAX_GROW, room: roomGiven, wordsFor, onOpenChange }: DiagramProps) {
  const { settings } = useSettings();
  const detailed = settings.detail === "detailed";
  const dir = settings.direction;
  const showIn = settings.arrowsIn === "on";
  const showOut = settings.arrowsOut === "on";
  // Sized as if the page's scroll bar is always showing, so one coming or going doesn't resize the drawing.
  const [frame, width, bar] = useWidthBesideScrollbar<HTMLDivElement>();
  // While a state is open, a width within a scroll bar of the one it opened at counts as the same: where the page
  // isn't what scrolls (an inner pane), or the box doesn't narrow by just the bar (a centred column, a share of a
  // grid), a bar coming or going still moves the width, and resizing with it looped (a cross-lab review, 23 Nov).
  const sameWidth = (other: number) => Math.abs(other - width) <= bar + 2;
  const roomBelow = useRoomBelow(frame);
  const room = roomGiven ?? roomBelow;
  /** How much a drawing is shrunk to fit: across, to the width it has; down, to the window, but by no more than FIT_DOWN. */
  const fitOf = (drawing: { width: number; height: number }, across = width) => Math.min(1, across / drawing.width, Math.max(FIT_DOWN, room / drawing.height));
  const [hover, setHoverNow] = useState<Hover>(null);
  // Arrows, pills and doors sit close together, with gaps between them that are background or another
  // arrow's line. Set on every enter and leave, the card blinked off and on, or flashed a neighbour's card,
  // as the pointer crossed a gap (Mike's fourth recording, 20 Nov). So every change waits HOVER_SETTLE: a
  // target the pointer only passes over never shows, and a gap between two never blanks the card.
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const setHover = (next: Hover) => {
    clearTimeout(settle.current);
    // From a pill onto its own arrow's line (the line runs under and past it): keep the pill's card, rather
    // than swap to the whole arrow's for a moment.
    if (next?.on === "edge" && !next.pill && hover?.on === "edge" && hover.pill && hover.id === next.id) return;
    // Going to nothing waits longer: a short trip over empty space between two targets keeps the card up.
    settle.current = setTimeout(() => setHoverNow(next), next ? HOVER_SETTLE : HOVER_SETTLE * 2.5);
  };
  useEffect(() => () => clearTimeout(settle.current), []);
  const [pending, setPending] = useState<string | null>(null);
  const [form, setForm] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ event: string; reasons: string[] } | null>(null);

  const token = row?.survey.kind;
  // The pinned states, as many as you like, each kept open in place to show its description, state and
  // timers. Kept by the page (the URL) when it passes `onPin`; else kept here. Never the token's state.
  const isState = (kind: string) => kind !== token && manifest.states.some((state) => state.kind === kind);
  const [ownPins, setOwnPins] = useState<string[]>([]);
  const pins = (onPin ? (pinned ?? []) : ownPins).filter((kind, index, list) => isState(kind) && list.indexOf(kind) === index);
  const setPins = (kinds: string[]) => (onPin ? onPin(kinds) : setOwnPins(kinds));
  const pinnedSet = new Set(pins);
  // The state under the pointer, once it has rested there (`OPEN_AFTER`): opened in place, as a pinned one is,
  // the pinned ones staying open beside it. It closes when the pointer leaves; they don't.
  const [peek, setPeek] = useState<string | null>(null);
  const hoverOn = useHoverIntent(peek, setPeek);
  // Escape lets every pinned state go, and the hovered one close.
  const unpinAll = useRef(() => {});
  unpinAll.current = () => {
    hoverOn.reset();
    setPeek(null);
    if (pins.length) setPins([]);
  };
  const anyOpen = pins.length > 0 || !!peek;
  useEffect(() => {
    if (!anyOpen) return;
    const key = (event: KeyboardEvent) => event.key === "Escape" && unpinAll.current();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [anyOpen]);
  // The open states: the pinned ones, and the hovered one. In the drawing's order, so a key of them is stable.
  const peeked = peek && isState(peek) ? peek : null;
  const want = manifest.states.map((state) => state.kind).filter((kind) => pinnedSet.has(kind) || kind === peeked);
  const openCount = want.length;
  useEffect(() => {
    onOpenChange?.(openCount);
  }, [openCount, onOpenChange]);
  // Each one's body is measured as the page sets it (natural size, before `k`), so its box is as big as its
  // words. Sizes are kept by state, so going back to one doesn't measure it twice.
  const measurers = useRef(new Map<string, HTMLDivElement>());
  const bodyKey = `${manifest.name}:${token ?? ""}`;
  const [bodies, setBodies] = useState<{ key: string; sizes: Record<string, { w: number; h: number }> }>({ key: bodyKey, sizes: {} });
  const sizes = bodies.key === bodyKey ? bodies.sizes : {};
  useLayoutEffect(() => {
    let next: typeof sizes | null = null;
    for (const kind of want) {
      const el = measurers.current.get(kind);
      if (!el) continue;
      const size = { w: Math.ceil(el.offsetWidth), h: Math.ceil(el.offsetHeight) };
      const had = sizes[kind];
      if (!had || had.w !== size.w || had.h !== size.h) (next ??= { ...sizes })[kind] = size;
    }
    if (next) setBodies({ key: bodyKey, sizes: next });
  });
  // The states laid out open. While one is still to be measured, the last ones stay open for the moment it's
  // measured in (before the page is painted), so the drawing doesn't close and reopen on its way.
  const lastLaid = useRef<string[]>([]);
  const laidList = want.every((kind) => sizes[kind]) ? want : lastLaid.current.filter((kind) => sizes[kind]);
  const laidSet = new Set(laidList);
  const laidKey = laidList.join(",");
  const opened = laidList.map((kind) => ({ kind, ...sizes[kind] }));
  // Which states were already open last render: only a newly opened one's words reveal as its box grows.
  // Every open body used to restart its reveal (blank, then wipe in) whenever any state opened or closed.
  const openBefore = useRef<Set<string>>(new Set());
  useEffect(() => {
    openBefore.current = new Set(laidList);
  });
  // The token's state shows its data: the fields this state has, with this row's values.
  const data = useMemo(() => (row ? Object.entries(row.survey.state).filter(([field]) => field !== "kind") : []), [row]);
  const shown = data.slice(0, data.length > MAX_DATA ? MAX_DATA - 1 : MAX_DATA);
  const lines = shown.length + (data.length > shown.length ? 1 : 0);
  // Drawn smaller to fit, its words stay near the size they'd be: `k` is how much bigger they're set, up to a
  // quarter. The token's box is as wide as its data needs at that size (key, then value), up to MAX_BOX, and
  // a wider box makes a wider drawing, so `k` is worked out twice: from the plain drawing, then from that.
  const texts = useMemo(() => (row && token ? shown.map(([field, value]) => dataText(value, details?.ids[token]?.[field], row.ref, Date.now()).text) : []), [row, token, shown, details]);
  // Detailed: every other state's timer and data names, under its name. Its box grows to hold them.
  const inner = widthOf(manifest) - 28;
  const detailsAt = (kk: number, open = laidSet) => Object.fromEntries(detailed ? manifest.states.filter((state) => state.kind !== token && !open.has(state.kind)).map((state) => [state.kind, detailOf(state, kk, inner)]) : []);
  // An open state's box holds its body, set `kk` times its natural size, under its name. Only it grows wider.
  // `rest`: as if none were open, for the word size, which mustn't change as states open and close.
  const grown = (kk: number, rest = false): Extra => ({
    ...Object.fromEntries(Object.entries(detailsAt(kk, rest ? new Set() : laidSet)).flatMap(([kind, said]) => (said.count ? [[kind, { h: Math.ceil(said.count * DETAIL_LINE * kk) + 6, ...(said.about.length ? { w: ABOUT_W } : {}) }]] : []))),
    ...(rest ? {} : Object.fromEntries(opened.map((open) => [open.kind, { h: BODY_TOP - H + Math.ceil(open.h * kk) + 2, w: Math.ceil((open.w * kk) / 8) * 8, alone: true }]))),
  });
  // The token's description, under its name: Detailed, as for any state. Quiet, only if it fits in two lines
  // of the box its data makes; else it's in the card when the token is hovered.
  const tokenAbout = (kk: number, dataW: number) => {
    const text = token ? manifest.states.find((state) => state.kind === token)?.description?.trim() : undefined;
    if (!text) return { lines: [] as string[], cut: false };
    const room = Math.max(widthOf(manifest), dataW, detailed ? ABOUT_W : 0) - 26;
    const said = wrap(text, 10.5 * kk, room, detailed ? MAX_ABOUT : 2);
    return !detailed && said.cut ? { lines: [] as string[], cut: true } : said;
  };
  const dataWOf = (kk: number) => (shown.length ? Math.min(MAX_BOX, Math.max(...shown.map(([field], index) => textWidth(human(field), 11 * kk, 400) + 18 + textWidth(texts[index], 11 * kk))) * 1.04 + 28) : 0);
  const sized = (kk: number, rest = false) => {
    const dataW = dataWOf(kk);
    const about = tokenAbout(kk, dataW).lines.length;
    const w = Math.max(dataW, about && detailed ? ABOUT_W : 0);
    return layout(manifest, { ...grown(kk, rest), ...(token && (lines || about) ? { [token]: { h: Math.ceil(lines * DATA_LINE * kk + about * DETAIL_LINE * kk) + 6, w: Math.ceil(w / 8) * 8 } } : {}) }, path, dir);
  };
  // The words grow by as much as the drawing is shrunk to fit (across, or down: `fitOf`), so they're read at the same size.
  const kOf = (drawing: { width: number; height: number }) => Math.round(Math.min(1.25, 1 / (width ? fitOf(drawing, Math.min(width, wordsFor ?? width)) : 1)) * 20) / 20;
  // The word size is the closed drawing's: opening a state moves the others aside, it doesn't zoom them.
  // The word size is held while a state is open, the same way, so a bar can't re-lay the drawing out.
  const kHeld = useRef<{ key: string; width: number; k: number } | null>(null);
  const kKey = `${manifest.name}|${dir}|${detailed}|${token ?? ""}|${room}|${lines}|${wordsFor ?? ""}`;
  let k = kOf(sized(kOf(layout(manifest, grown(1, true), path, dir)), true));
  if (want.length && kHeld.current?.key === kKey && sameWidth(kHeld.current.width)) k = kHeld.current.k;
  else if (width) kHeld.current = { key: kKey, width, k };
  // The drawing with nothing open, at this word size: where an opening state grows from, and (by its size) which
  // closed drawing a remembered scale was for.
  const lay = sized(k);
  const shut = laidList.length ? sized(k, true) : lay;
  const said = useMemo(() => detailsAt(k), [manifest, token, laidKey, detailed, k]);
  const ownAbout = tokenAbout(k, dataWOf(k));
  // Where the token's data starts: under its description, if that's shown.
  const dataTop = ownAbout.lines.length * DETAIL_LINE * k;
  // The token's next moves, one door per event the survey lists, each on the arrow to where it leads (or would).
  const doors = useMemo<Door[]>(() => {
    if (!row || !token || !lay.boxes[token]) return [];
    const list = row.survey.events.flatMap((event) => {
      const first = manifest.transitions.find((item) => item.from === token && item.event === event.event);
      const to = event.allowed === true ? event.to : (first?.to ?? null);
      const edge = lay.byId[`${token}>${to ?? token}`];
      if (!edge) return [];
      const { sender } = senderOf(manifest, token, event.event);
      const timer = sender === "timer" ? row.survey.timers.find((item) => item.event === event.event) : undefined;
      const label = human(event.event);
      const shut = event.allowed === false;
      // Its whole name, measured. One that asks for something first (it opens a form) has a small pencil after it.
      const asks = event.allowed === "needs_input" || event.fields.length > 0;
      const w = Math.round(36 + textWidth(label, 12 * k) + (asks ? 16 : 0) + (timer ? 28 * k : 0) + (shut ? 17 : 0));
      const total = manifest.states.find((state) => state.kind === token)?.timers.find((item) => item.event === event.event)?.after;
      const can = !!row.send && (sender === "role" || sender === "server");
      const href = sender === "link" && event.via ? row.ref(row.tableOf(event.from), event.via).href : undefined;
      return [{ key: event.event, event, edge, to, sender, label, asks, timer, total, w, at: { x: 0, y: 0 }, shut, can, href }];
    });
    const at = placeDoors(lay, token, list.map(({ key, edge, w }) => ({ key, edge, w }))); // prettier-ignore
    return list.map((door) => ({ ...door, at: at[door.key] ?? door.at }));
  }, [row, token, lay, manifest, k]);

  // Where it has been: each step in its history that moved it, oldest first, as the arrows it took.
  const trail = useMemo(() => {
    const steps = (row?.history ?? []).filter((fact) => fact.kind === "step" && fact.from !== fact.to).reverse();
    const taken: { edge: Edge; times: number; last: boolean }[] = [];
    steps.forEach((fact, index) => {
      const edge = lay.byId[`${fact.from}>${fact.to}`];
      if (!edge) return;
      const seen = taken.find((item) => item.edge === edge);
      for (const item of taken) item.last = false;
      if (seen) [seen.times, seen.last] = [seen.times + 1, index === steps.length - 1];
      else taken.push({ edge, times: 1, last: index === steps.length - 1 });
    });
    return taken;
  }, [row?.history, lay]);
  // A row whose history holds no move (it was in its state before history was kept): the way from its birth,
  // drawn quietly, so the start dot still joins its state. Not a claim that it went that way.
  const before = useMemo(() => {
    if (!row || !token || trail.length) return [];
    const births = lay.edges.filter((edge) => edge.from === "start");
    const direct = births.find((edge) => edge.to === token);
    if (direct) return [direct];
    for (const birth of births) {
      const steps = shortest(manifest, birth.to, token);
      if (steps.length) return [birth, ...steps.flatMap((step) => lay.byId[`${step.from}>${step.to}`] ?? [])];
    }
    return [];
  }, [row, token, trail.length, lay, manifest]);

  const hovered = peek && manifest.states.some((state) => state.kind === peek) ? peek : undefined;
  // The states whose ways out are drawn: every pinned one, and the one under the pointer. Open, a
  // state says what it is, so its lit arrows are explained (unexplained, Mike read them as noise).
  const focused = new Set([...pins, ...(hovered ? [hovered] : [])]);
  // The one a hub's names stack beside: the hovered state, else the last pinned.
  const focus = hovered ?? pins[pins.length - 1];
  // From the token to the hovered state: the fewest steps, as the events to send.
  const route = useMemo(() => (token && hovered && hovered !== token ? shortest(manifest, token, hovered) : []), [manifest, token, hovered]);
  const routeEdges = new Set(route.map((step) => `${step.from}>${step.to}`));
  const doorEdges = new Set(doors.map((door) => door.edge.id));
  const hoverDoor = hover?.on === "door" ? doors.find((door) => door.key === hover.event) : undefined;

  // Each arrow's part in the picture, or none: hidden.
  type Role = "faint" | "spine" | "door" | "shut" | "in" | "out" | "route" | "lit";
  const hotEdge = hover?.on === "edge" ? hover.id : hoverDoor?.edge.id;
  const hoveredEdge = hover?.on === "edge" ? lay.byId[hover.id] : undefined;
  // The start dot normally has no card. A job on a start needs one too, so you can see what creating the row queues.
  const hasStartJob = hover?.on === "edge" && hoveredEdge?.from === "start" && manifest.transitions.some(
    (item) => item.from === "start" && item.to === hoveredEdge.to && (!hover.event || item.event === hover.event) && item.jobs?.length,
  );
  const looks = lay.edges.flatMap((edge) => {
    let role: Role | undefined;
    // At rest every state is tied in: the happy path, and one faint arrow into each state off it.
    // At rest every arrow is drawn, faintly, so every way into a state can be seen (Mike, 20 Nov: Cancelled
    // has six ways in and only one showed). The happy path is drawn a little stronger, below.
    role = "faint";
    if (!row && edge.spine) role = "spine";
    const door = doors.filter((item) => item.edge === edge);
    if (door.length) role = door.every((item) => item.shut) ? "shut" : "door";
    // A focused state's ways in light blue and its ways out green, each one switched off or on in the settings
    // (Mike, 23 Nov: out only for a while, then he wanted the ways in back, with a switch for each).
    if (showIn && focused.has(edge.to) && !edge.stay) role = "in";
    if (showOut && focused.has(edge.from) && !(edge.from === token && doorEdges.has(edge.id))) role = "out";
    if (routeEdges.has(edge.id)) role = "route";
    // A hovered arrow is lit. One of the focused state's keeps its colour (and its name where it is), drawn bolder.
    const hot = hotEdge === edge.id;
    if (hot && role !== "in" && role !== "out") role = "lit";
    return role ? [{ edge, role, hot }] : [];
  });
  // A hovered arrow's card says where it goes in the arrow's own colour: green out of a focused state, blue into one.
  const hotRole = looks.find((look) => look.hot)?.role;
  const hotTone = hotRole === "in" || hotRole === "out" ? hotRole : undefined;
  // An arrow is named by its events, one per line. A name several arrows share (seven states all take
  // Suspend) is written once, where they meet: by the hovered state. A name of its own sits in the middle
  // of its arrow's longest straight run, and slides along its straight runs (never onto a bend, where it
  // hides the turn) until it's clear of every box, door and other name.
  // A hub (more than HUB names) whose names would collide has them stacked in a column beside it instead.
  // An arrow's name: its events, one per line. Detailed, each followed by its guards' names, by a shield.
  const linesOf = (edge: Edge) =>
    edge.events.flatMap((event) => {
      if (!detailed) return [human(event)];
      const guards = [...new Set(manifest.transitions.filter((item) => item.from === edge.from && item.event === event && (edge.stay ? item.to === null || item.to === item.from : item.to === edge.to)).flatMap((item) => item.guards))];
      return [human(event), ...guards.map((guard) => GUARD + human(guard))];
    });
  const named = looks.filter(({ edge, role }) => (role === "in" || role === "out" || (role === "lit" && hover?.on === "edge")) && !(edge.from === token && doorEdges.has(edge.id)));
  const labels = useMemo(() => {
    const fs = 11.5 * k;
    const line = LABEL_LINE * k;
    const blocks: Rect[] = [...lay.kinds.map((kind) => boxRect(lay.boxes[kind], 3)), ...doors.map((door) => around(door.at, door.w + 4, DOOR_H + 4))];
    const groups: { role: string; lines: string[]; edges: Edge[] }[] = [];
    // Arrows share a name only where they share a line: into the hovered state by one port (a bus: four
    // Deletes down one trunk), or out of it by one run (Lift to seven states). Arrows on lines of their own are
    // each named on their own line, or which is which can't be told: one "Cancel" stood for three arrows into
    // Cancelled and the other two had none (Mike, 23 Nov).
    const meet = (edge: Edge) => {
      const p = roleOf(edge) === "in" ? edge.poly[edge.poly.length - 1] : edge.poly[0];
      return `${Math.round(p.x)},${Math.round(p.y)}`;
    };
    const roleOf = (edge: Edge) => named.find((item) => item.edge === edge)?.role;
    for (const { edge, role } of named) {
      const lines = linesOf(edge);
      const same = groups.find((group) => group.role === role && group.lines.join("\n") === lines.join("\n") && meet(group.edges[0]) === meet(edge));
      if (same) same.edges.push(edge);
      else groups.push({ role, lines, edges: [edge] });
    }
    const size = (lines: string[], cols = 1) => {
      if (cols === 1) return { w: Math.max(...lines.map((text) => lineWidth(text, fs))) + 2 * PILL_PAD * k + 4, h: lines.length * line + 2 };
      return { w: columnsOf(lines, cols, k).reduce((sum, width) => sum + width, 0) + (cols - 1) * LABEL_GAP * k + 4, h: Math.ceil(lines.length / cols) * line + 2 };
    };
    // Names that belong to the hub's state, the one they'd stack beside.
    const touches = (group: { edges: Edge[] }) => !!focus && group.edges.some((edge) => edge.from === focus || edge.to === focus);
    const placed: Rect[] = [];
    const out: { key: string; role: string; lines: string[]; cols?: number; at: Pt; anchor: "middle" | "start" | "end"; rect: Rect }[] = [];
    // A name may sit over a faint arrow (its pill hides a little of it), not over a lit one or the happy path:
    // with every arrow drawn faintly, no spot was clear of them all, and names fell back to the middle of
    // their arrow, on a crossing with another lit arrow (23 Nov).
    const cost = (rect: Rect, own: Edge[] = []) =>
      [...blocks, ...placed, ...looks.filter(({ edge, role }) => role !== "faint" && !own.includes(edge)).flatMap(({ edge }) => runs(edge))].reduce((sum, other) => sum + overlap(rect, other), 0);

    // No hub column: a busy state's names used to stack in a list beside it, cut off from their arrows, and Mike
    // found it hard to follow (20 Nov). Each name goes on its own arrow, and one with no spot off every box, door
    // and other name is left off (the hovered arrow's first, so it's always named): fewer names, never a pile.
    // Its card still names it when the arrow is hovered.
    const several = true;
    // Placed in the same order whatever is hovered, so settling a hover never moves a name out from under the
    // pointer (a cross-lab review found that loop, 20 Nov). Only a hovered arrow that has no name of its own
    // ("lit") is added, last, into whatever room is left.
    const sure = (group: (typeof groups)[number]) => group.role === "lit";
    if (several) groups.sort((p, q) => Number(sure(p)) - Number(sure(q)));
    const solid = (rect: Rect) => [...blocks, ...placed].every((other) => overlap(rect, other) === 0);
    // Each name on its own arrow, off every box, door, other name and other arrow. Returns whether a name by the hovered state had nowhere clear to go.
    const onLines = (skip: (group: (typeof groups)[number]) => boolean) => {
      let crowded = false;
      for (const group of groups) {
        if (skip(group)) continue;
        const { w, h } = size(group.lines);
        const edge = group.edges[0];
        const shared = group.edges.length > 1;
        let candidates: Pt[];
        if (edge.stay) {
          const apex = edge.poly[10];
          const [ox, oy] = outward(edge.side);
          candidates = [0, 1, 2, 3, 4].map((step) => (oy ? { x: apex.x + w / 2 - 8 + step * 18, y: apex.y + oy * (h / 2 + 3) } : { x: apex.x + ox * (w / 2 + 3), y: apex.y + h / 2 - 8 + step * 14 }));
        } else {
          // On a straight run, never a bend: by the hovered state if shared (where the arrows meet), else the
          // middle of its longest run.
          const reach = Math.min(edge.len * 0.42, 40);
          const nearFocus = group.role === "in" ? edge.len - reach : reach;
          candidates = spotsFor(edge, w, h, shared && group.role !== "lit" ? nearFocus : undefined, edge.len / 2);
        }
        const clear = candidates.find((at) => cost(around(at, w, h), group.edges) === 0);
        if (!clear && touches(group)) crowded = true;
        // No spot clear of every line (two arrows running side by side, a name on one always covers the other):
        // of the spots off every box and name, the one that covers least, not the first. The first was often
        // on a crossing, beside another arrow's name (23 Nov).
        const least = (list: Pt[]) => (list.length ? list.reduce((p, q) => (cost(around(q, w, h), group.edges) < cost(around(p, w, h), group.edges) ? q : p)) : undefined);
        let best = clear ?? (several ? least(candidates.filter((at) => solid(around(at, w, h)))) : undefined) ?? least(candidates)!;
        let [cols, bw, bh] = [1, w, h];
        // Nowhere on its arrow off every box and name: beside it, then (several events, not Detailed) in two or
        // three columns, on it or beside it, before leaving it off.
        if (several && !clear && !solid(around(best, w, h)))
          for (const tryCols of [1, ...(!detailed && group.lines.length > 2 ? [2, 3] : [])]) {
            const { w: tw, h: th } = size(group.lines, tryCols);
            const spots = [...(tryCols > 1 ? spotsFor(edge, tw, th, undefined, edge.len / 2) : []), ...besideSpots(edge, tw, th)].filter((at) => solid(around(at, tw, th)));
            if (!spots.length) continue;
            best = spots.reduce((p, q) => (cost(around(q, tw, th), group.edges) < cost(around(p, tw, th), group.edges) ? q : p));
            [cols, bw, bh] = [tryCols, tw, th];
            break;
          }
        if (several && !clear && !sure(group) && !solid(around(best, bw, bh))) continue;
        placed.push(around(best, bw, bh));
        out.push({ key: `${group.role}:${edge.id}`, role: group.role, lines: group.lines, cols, at: best, anchor: "middle", rect: around(best, bw, bh) });
      }
      return crowded;
    };
    onLines(() => false);
    return out;
  }, [looks.map(({ edge, role }) => `${role}:${edge.id}`).join(","), lay, doors, k, focus, [...focused].join(","), hotEdge, detailed]);

  // Detailed: a name on every other arrow, at rest. Worked out once, not on every hover, so they hold still:
  // the shortest arrows' first, each on its own arrow where it covers no box, door or other name and crosses at
  // most a line, and left off if there's no such spot. A name that a hover's names would cover steps aside.
  const resting = useMemo(() => {
    if (!detailed) return [];
    const fs = 11.5 * k;
    const line = LABEL_LINE * k;
    const blocks: Rect[] = [...lay.kinds.map((kind) => boxRect(lay.boxes[kind], 3)), ...doors.map((door) => around(door.at, door.w + 4, DOOR_H + 4))];
    const drawn = lay.edges.map((edge) => ({ edge, runs: runs(edge, 1) }));
    const groups: { lines: string[]; edges: Edge[] }[] = [];
    const end = (edge: Edge) => `${Math.round(edge.poly[edge.poly.length - 1].x)},${Math.round(edge.poly[edge.poly.length - 1].y)}`;
    for (const edge of [...lay.edges].sort((p, q) => p.len - q.len)) {
      if (edge.from === token && (doorEdges.has(edge.id) || edge.stay)) continue;
      const lines = linesOf(edge);
      // Arrows into one state by one bus, with the same events, share a name, by where they arrive.
      const same = groups.find((group) => !edge.stay && !group.edges[0].stay && group.lines.join("\n") === lines.join("\n") && group.edges[0].to === edge.to && end(group.edges[0]) === end(edge));
      if (same) same.edges.push(edge);
      else groups.push({ lines, edges: [edge] });
    }
    const placed: Rect[] = [];
    const out: { key: string; edges: Edge[]; lines: string[]; at: Pt; rect: Rect }[] = [];
    for (const group of groups) {
      const w = Math.max(...group.lines.map((text) => lineWidth(text, fs))) + 2 * PILL_PAD * k + 4;
      const h = group.lines.length * line + 4;
      const edge = group.edges[0];
      let candidates: Pt[];
      if (edge.stay) {
        const apex = edge.poly[10];
        const [ox, oy] = outward(edge.side);
        candidates = [0, 1, 2, 3].map((step) => (oy ? { x: apex.x + w / 2 - 8 + step * 18, y: apex.y + oy * (h / 2 + 3) } : { x: apex.x + ox * (w / 2 + 3), y: apex.y + h / 2 - 8 + step * 14 }));
      } else {
        const shared = group.edges.length > 1 ? edge.len - Math.min(edge.len * 0.42, 40) : undefined;
        candidates = spotsFor(edge, w, h, shared, edge.len / 2, 12);
      }
      const clear = candidates.find((at) => {
        const rect = around(at, w, h);
        if ([...blocks, ...placed].some((other) => overlap(rect, other) > 0)) return false;
        return drawn.filter((each) => !group.edges.includes(each.edge)).reduce((sum, each) => sum + each.runs.reduce((part, run) => part + overlap(rect, run), 0), 0) <= 3 * h;
      });
      if (!clear) continue;
      placed.push(around(clear, w, h));
      out.push({ key: `rest:${edge.id}`, edges: group.edges, lines: group.lines, at: clear, rect: around(clear, w, h) });
    }
    return out;
  }, [detailed, lay, doors, k, token]);
  const hoverNamed = new Set(labels.flatMap((label) => (label.key.startsWith("hub:") ? [] : [label.key.slice(label.key.indexOf(":") + 1)])));
  const restShown = resting.filter((label) => !label.edges.some((edge) => hoverNamed.has(edge.id) || named.some((item) => item.edge === edge)) && !labels.some((other) => overlap(label.rect, other.rect) > 0));
  // A name's element is known by its arrow, not its role: hovering a pill makes its arrow "lit", and a key
  // that changed with the role swapped the pill's element out from under the pointer, which fired leave, then
  // enter, over and over (the flicker in Mike's third recording, 20 Nov).
  const steady = (key: string) => (key.startsWith("rest") ? key : `name:${key.slice(key.indexOf(":") + 1)}`);
  // In a steady order: placing puts the hovered arrow's name first, and React moving a name's element to the
  // front re-inserts it, which restarts its fade-in. Names flickered as the pointer crossed pills (20 Nov).
  const allLabels = [...labels, ...restShown.map((label) => ({ ...label, role: "rest", anchor: "middle" as const }))].sort((p, q) => (steady(p.key) < steady(q.key) ? -1 : steady(p.key) > steady(q.key) ? 1 : 0));

  async function fire(event: string, payload: Record<string, unknown> = {}) {
    if (!row?.send || pending) return;
    setPending(event);
    setRefusal(null);
    setForm(null);
    try {
      const result = await row.send({ type: event, ...payload });
      if (result.status === "rejected") setRefusal({ event, reasons: result.reasons });
    } catch (error) {
      setRefusal({ event, reasons: [messageOf(error)] });
    } finally {
      setPending(null);
    }
  }
  const press = (door: Door) => {
    if (!door.can || pending) return;
    if (door.event.fields.length) setForm(form === door.key ? null : door.key);
    else void fire(door.key);
  };

  // The drawing's bounds, grown to take in every door (four that keep it where it is, in a row over its box),
  // and Detailed, every name at rest (a loop's stack of events and guards). Not a hover's names: the drawing
  // would jump.
  const view = useMemo(() => {
    let [l, t, r, b] = [lay.x, lay.y, lay.x + lay.width, lay.y + lay.height];
    for (const door of doors) [l, t, r, b] = [Math.min(l, door.at.x - door.w / 2 - 10), Math.min(t, door.at.y - DOOR_H / 2 - (door.edge.stay ? 26 : 10)), Math.max(r, door.at.x + door.w / 2 + 10), Math.max(b, door.at.y + DOOR_H / 2 + 10)];
    for (const { rect } of resting) [l, t, r, b] = [Math.min(l, rect.l - 6), Math.min(t, rect.t - 6), Math.max(r, rect.r + 6), Math.max(b, rect.b + 6)];
    return { x: l, y: t, width: r - l, height: b - t };
  }, [lay, doors, resting]);
  // A big drawing shrinks to the width it has. A small one grows to fill the room it has (the card's
  // width and the window's height below it) up to MAX_GROW, so its words stay readable rather than
  // huge: a machine is the point of the page, and shouldn't sit in a thin strip on a big screen.
  const fitWidth = width ? width / view.width : 1;
  /** The scale for the drawing closed, `w` by `h`: grown to fill the room, or shrunk to fit it (by no more than FIT_DOWN down). */
  const closedScale = (w: number, h: number) => {
    if (!width) return 1;
    const grow = Math.min(width / w, room / h, maxGrow);
    return grow > 1 ? grow : fitOf({ width: w, height: h });
  };
  // With a state open, the drawing keeps the scale it has closed (it grows taller, not smaller), unless it would
  // no longer fit across. Then it's held at the smallest it took while states are open, so moving from one to the
  // next doesn't zoom out and in again. The closed scale is the one last drawn closed, for the same closed drawing
  // (its layout's size: another machine, direction, detail or row's data is another drawing) at the same width
  // and room. Fitted to the drawing with a state open, it flipped between two sizes every frame (Mike, 23 Nov).
  // Only with no closed scale to go by (a link that opens with states pinned, or a setting changed while they
  // are) is it worked out from the closed layout, with the open drawing's room for doors and names.
  const restKey = `${manifest.name}|${dir}|${detailed}|${token ?? ""}|${Math.round(shut.width)}x${Math.round(shut.height)}|${room}`;
  const restScale = useRef<{ key: string; width: number; closed: number; held: number } | null>(null);
  const rest = restScale.current?.key === restKey && sameWidth(restScale.current.width) ? restScale.current : null;
  // `fitted`: the drawing's own size on its board. Zooming draws it bigger or smaller than that (`scale`), while
  // its place on the board (and so the page around it) keeps the fitted size.
  let fitted: number;
  if (!laidList.length) {
    fitted = closedScale(view.width, view.height);
    if (width) restScale.current = { key: restKey, width, closed: fitted, held: fitted };
  } else if (rest) fitted = rest.held = Math.min(rest.held, rest.closed, fitWidth);
  else {
    const closed = closedScale(shut.width + view.width - lay.width, shut.height + view.height - lay.height);
    fitted = Math.min(closed, fitWidth);
    if (width) restScale.current = { key: restKey, width, closed, held: fitted };
  }
  // The drawing sits on a dotted board and drags around it like a canvas (Mike, 23 Nov): a drag that starts on
  // the background moves the whole drawing, cards and all, and the dots with it. A press that doesn't move is
  // still a click. The wheel or a pinch over the board zooms it, about the pointer or the fingers. Pan and zoom
  // are kept per machine; a new one starts in the middle at its fitted size.
  const [pan, setPan] = useState({ of: manifest.name, x: 0, y: 0, z: 1 });
  const moved = pan.of === manifest.name ? pan : { of: manifest.name, x: 0, y: 0, z: 1 };
  /**
   * How far it zooms, as shares of its fitted size: out to half, or until its words are about 7px (a drawing
   * already shrunk to fit a phone doesn't zoom out), and in to three times, or until its words are about 40px.
   */
  const zoomLeast = Math.min(1, Math.max(MIN_ZOOM, MIN_WORDS / (k * fitted)));
  const zoomMost = Math.max(1, Math.min(MAX_ZOOM, MAX_WORDS / (k * fitted)));
  const zoomIn = (z: number) => Math.max(zoomLeast, Math.min(zoomMost, z));
  const zoom = zoomIn(moved.z);
  const scale = fitted * zoom;

  // The states at the other end of a focused state's lit arrows stay clear: where it can go, and (with arrows in
  // on) where it can be reached from.
  const neighbours = new Set(lay.edges.flatMap((edge) => [...(showOut && focused.has(edge.from) ? [edge.to] : []), ...(showIn && focused.has(edge.to) ? [edge.from] : [])]));
  const leadsTo = new Set(doors.filter((door) => !door.shut && door.to).map((door) => door.to!));
  const formDoor = doors.find((door) => door.key === form);
  const refusedDoor = doors.find((door) => door.key === refusal?.event);
  const tokenBox = token ? lay.boxes[token] : undefined;
  // What a floating card mustn't cover, in the page's pixels: the doors and the token most, then states and names.
  const toPx = (rect: Rect): Rect => ({ l: (rect.l - view.x) * scale, t: (rect.t - view.y) * scale, r: (rect.r - view.x) * scale, b: (rect.b - view.y) * scale });
  const doorRect = (door: Door) => toPx(around(door.at, door.w, DOOR_H));
  const avoid = [
    ...doors.map((door) => ({ rect: doorRect(door), weight: 8 })),
    ...(tokenBox ? [{ rect: toPx(boxRect(tokenBox)), weight: 8 }] : []),
    ...laidList.flatMap((kind) => (lay.boxes[kind] ? [{ rect: toPx(boxRect(lay.boxes[kind])), weight: 8 }] : [])),
    ...lay.kinds.map((kind) => ({ rect: toPx(boxRect(lay.boxes[kind])), weight: 1.5 })),
    ...allLabels.map((label) => ({ rect: toPx(label.rect), weight: label.role === "rest" ? 2 : 14 })),
    ...looks.flatMap(({ edge }) => runs(edge).map((rect) => ({ rect: toPx(rect), weight: 3 }))),
  ];
  const bounds = { w: view.width * scale, h: view.height * scale };
  /** The drawing's place on the board, at its fitted size: what the page lays out around, whatever the zoom. */
  const home = { w: view.width * fitted, h: view.height * fitted };
  /** Where that place starts across the board: a vertical drawing's is centred. */
  const homeLeft = dir === "vertical" ? Math.max(0, (width - home.w) / 2) : 0;
  const drag = useRef<{ id: number; x: number; y: number; from: { x: number; y: number }; on: boolean } | null>(null);
  const [panning, setPanning] = useState(false);
  // A drag ends in a click on the background, which mustn't also let the pinned states go.
  const dragged = useRef(false);
  /** A pan and zoom, held so the zoom is in its range and at least `KEEP` px of the drawing stays on the board. */
  const held = (x: number, y: number, z: number) => {
    const at = zoomIn(z);
    const [w, h] = [view.width * fitted * at, view.height * fitted * at];
    const [kx, ky] = [Math.min(KEEP, w), Math.min(KEEP, h)];
    return { of: manifest.name, x: Math.max(kx - homeLeft - w, Math.min(width - kx - homeLeft, x)), y: Math.max(ky - h, Math.min(home.h - ky, y)), z: at };
  };
  // The latest pan and zoom, ahead of the render while a wheel or a pinch is under way: its moves come faster
  // than frames, and are drawn once a frame.
  const live = useRef(moved);
  const nextFrame = useRef(0);
  if (!nextFrame.current) live.current = moved;
  useEffect(() => () => cancelAnimationFrame(nextFrame.current), []);
  const show = (next: typeof moved) => {
    live.current = next;
    cancelAnimationFrame(nextFrame.current);
    nextFrame.current = 0;
    setPan(next);
  };
  const panTo = (x: number, y: number) => show(held(x, y, zoom));
  // If the user panned or zoomed the board and then opens a state whose expanded box would clip off the edge,
  // nudge pan.x just enough to keep the opened state fully in view (Mike, 1 Dec).
  const panCheckedFor = useRef("");
  useLayoutEffect(() => {
    if (!laidList.length || !width || panning || (moved.x === 0 && zoom === 1)) {
      panCheckedFor.current = laidKey;
      return;
    }
    if (laidKey !== want.join(",") || panCheckedFor.current === laidKey) return;
    panCheckedFor.current = laidKey;
    const focusKind = peeked && lay.boxes[peeked] ? peeked : laidList[laidList.length - 1];
    const box = lay.boxes[focusKind];
    if (!box) return;
    const pad = 12;
    const leftPx = homeLeft + (box.x - view.x) * scale + moved.x;
    const rightPx = homeLeft + (box.x + box.w - view.x) * scale + moved.x;
    let dx = 0;
    if (rightPx > width - pad) dx = width - pad - rightPx;
    if (leftPx + dx < pad) dx = pad - leftPx;
    if (Math.abs(dx) > 1) panTo(moved.x + dx, moved.y);
  });
  // Zooming. A long page is scrolled with the wheel, and figures pass under a pointer that isn't moving, so a
  // plain wheel zooms only once the pointer has really moved over the board since the page last scrolled (it's
  // "armed"); else it's left to scroll the page. A pinch always zooms: a trackpad's (a wheel with ctrlKey, or
  // Safari's gesture events) and two fingers on a touch screen, which also move the drawing as they go. One
  // finger still scrolls the page.
  const drawingRef = useRef<HTMLDivElement>(null);
  const armed = useRef(false);
  /** While a wheel or a pinch zooms, and while the drawing eases back from a zoom: either way the drawing's offset jumps rather than eases. */
  const [still, setStill] = useState<"zoom" | "back" | null>(null);
  const stillTimer = useRef(0);
  useEffect(() => () => clearTimeout(stillTimer.current), []);
  const holdStill = (why: "zoom" | "back", ms: number) => {
    setStill(why);
    clearTimeout(stillTimer.current);
    stillTimer.current = window.setTimeout(() => setStill(null), ms);
  };
  /**
   * Zooms by `factor`, keeping the point of the drawing that was under `from` (in the window's pixels) under `to`:
   * the same point for the wheel, the fingers' new middle for a pinch.
   */
  const zoomAt = (from: Pt, to: Pt, factor: number) => {
    const [board, box] = [frame.current, drawingRef.current];
    if (!board || !box) return;
    const at = board.getBoundingClientRect();
    // The drawing's place on the board (its layout, before its pan), in the window's pixels.
    const [ox, oy] = [at.left + board.clientLeft + box.offsetLeft, at.top + board.clientTop + box.offsetTop];
    const now = live.current.of === manifest.name ? live.current : moved;
    const was = zoomIn(now.z);
    const next = zoomIn(was * factor);
    live.current = held(to.x - ox - (from.x - ox - now.x) * (next / was), to.y - oy - (from.y - oy - now.y) * (next / was), next);
    holdStill("zoom", ZOOM_SETTLE);
    nextFrame.current ||= requestAnimationFrame(() => {
      nextFrame.current = 0;
      setPan(live.current);
    });
  };
  const zoomer = useRef(zoomAt);
  zoomer.current = zoomAt;
  useEffect(() => {
    const board = frame.current;
    if (!board) return;
    trackPointer();
    const disarm = () => (armed.current = false);
    // Two fingers on the board: their middle and how far apart they are, at their last move.
    let pinch: { mid: Pt; apart: number } | null = null;
    // A Safari gesture's scale at its last change, while one is under way.
    let gesture: number | null = null;
    let fingers = 0;
    const onBoard = (event: TouchEvent) => [...event.touches].filter((touch) => board.contains(touch.target as Node));
    const pair = ([a, b]: Touch[]) => ({ mid: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }, apart: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) });
    const wheel = (event: WheelEvent) => {
      if (gesture !== null) return void (event.ctrlKey && event.preventDefault());
      // A plain wheel zooms only while armed, and only up and down: a sideways swipe is the browser's.
      if (!event.ctrlKey && (!armed.current || Math.abs(event.deltaY) <= Math.abs(event.deltaX))) return;
      // Swallowed even at a limit, so the page doesn't take over mid-zoom.
      event.preventDefault();
      const per = event.deltaMode === 1 ? 0.05 : event.deltaMode === 2 ? 1 : 0.002;
      const factor = 2 ** Math.max(-1, Math.min(1, -event.deltaY * per * (event.ctrlKey ? 10 : 1)));
      const at = { x: event.clientX, y: event.clientY };
      zoomer.current(at, at, factor);
    };
    const touchStart = (event: TouchEvent) => {
      const on = onBoard(event);
      fingers = on.length;
      if (on.length < 2) return;
      if (event.cancelable) event.preventDefault();
      pinch = pair(on);
    };
    const touchMove = (event: TouchEvent) => {
      if (!pinch) return;
      const on = onBoard(event);
      if (on.length < 2) return void (pinch = null);
      if (event.cancelable) event.preventDefault();
      const next = pair(on);
      zoomer.current(pinch.mid, next.mid, next.apart / pinch.apart);
      pinch = next;
    };
    // A finger lifted: two or more left carry on the pinch from where they are; one left is no pinch (and no drag).
    const touchEnd = (event: TouchEvent) => {
      const on = onBoard(event);
      fingers = on.length;
      pinch = on.length >= 2 ? pair(on) : null;
    };
    // Safari's own pinch, on a trackpad. On a touch screen it fires as well, for a pinch the touches already zoom.
    type Gesture = Event & { scale?: number; clientX?: number; clientY?: number };
    const gestureStart = (event: Event) => {
      event.preventDefault();
      gesture = fingers >= 2 ? null : 1;
    };
    const gestureChange = (event: Gesture) => {
      event.preventDefault();
      if (gesture === null || fingers >= 2 || !event.scale) return;
      const box = board.getBoundingClientRect();
      const at = event.clientX !== undefined && event.clientY !== undefined ? { x: event.clientX, y: event.clientY } : { x: box.left + box.width / 2, y: box.top + box.height / 2 };
      zoomer.current(at, at, event.scale / gesture);
      gesture = event.scale;
    };
    const gestureEnd = (event: Event) => {
      event.preventDefault();
      gesture = null;
    };
    const active = { passive: false };
    board.addEventListener("wheel", wheel, active);
    board.addEventListener("touchstart", touchStart, active);
    board.addEventListener("touchmove", touchMove, active);
    board.addEventListener("touchend", touchEnd);
    board.addEventListener("touchcancel", touchEnd);
    board.addEventListener("gesturestart", gestureStart, active);
    board.addEventListener("gesturechange", gestureChange, active);
    board.addEventListener("gestureend", gestureEnd, active);
    // Any scroll, of the page or a pane the board is in, disarms the wheel until the pointer moves again.
    document.addEventListener("scroll", disarm, { capture: true, passive: true });
    return () => {
      board.removeEventListener("wheel", wheel);
      board.removeEventListener("touchstart", touchStart);
      board.removeEventListener("touchmove", touchMove);
      board.removeEventListener("touchend", touchEnd);
      board.removeEventListener("touchcancel", touchEnd);
      board.removeEventListener("gesturestart", gestureStart);
      board.removeEventListener("gesturechange", gestureChange);
      board.removeEventListener("gestureend", gestureEnd);
      document.removeEventListener("scroll", disarm, { capture: true });
    };
  }, [frame]);
  // Back to the middle, and to the fitted size. From a zoom, the drawing eases back by its scale, then is drawn
  // sharp at its own size.
  const easeFrom = useRef<DOMRect | null>(null);
  const recentre = () => {
    if (zoom !== 1) {
      if (!stillPlease()) easeFrom.current = svgRef.current?.getBoundingClientRect() ?? null;
      holdStill("back", EASE_BACK + 40);
    }
    show(held(0, 0, 1));
  };
  useLayoutEffect(() => {
    const from = easeFrom.current;
    easeFrom.current = null;
    const [svg, box] = [svgRef.current, drawingRef.current];
    if (!from || !svg || !box) return;
    const to = svg.getBoundingClientRect();
    if (!to.width) return;
    box.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})` }, { transform: "none" }], { duration: EASE_BACK, easing: GLIDE_EASE });
  });
  // The board's dots stay with the drawing: spaced by its zoom, and offset by its pan and where it sits.
  const homeTop = useRef(0);
  useLayoutEffect(() => {
    homeTop.current = drawingRef.current?.offsetTop ?? 0;
  });
  const dots = { x: 16 + homeLeft * (1 - zoom) + moved.x - 4 * zoom, y: 4 + homeTop.current * (1 - zoom) + moved.y + 8 * zoom };
  // Where a floating card may go, in the drawing's pixels: the drawing and a little around it, or zoomed, the
  // part of the board that shows.
  const cardRoom: Rect = zoom === 1 ? { l: -12, t: -12, r: bounds.w + 12, b: bounds.h + 12 } : { l: 6 - homeLeft - moved.x, t: 6 - moved.y, r: width - 6 - homeLeft - moved.x, b: home.h - 6 - moved.y };
  const onBackground = (target: EventTarget) => !(target as Element).closest(".mv-state, .mv-edge, .mv-label-pill, .mv-door, .mv-float, .mv-recentre");
  // A drag ends wherever the button comes up: over the drawing, anywhere else on the page, or outside the window.
  // The pointer is captured from the press, so its moves and its release come here even when the first move
  // already leaves the drawing; the window's own release, a lost capture, the window losing focus, and a move
  // with no button held (the release happened where the page couldn't see it) all end it too.
  const unlisten = useRef<() => void>(undefined);
  /** Ends the drag. `released`: by the button coming up, so the click that follows doesn't let the pins go. */
  const endDrag = (released: boolean) => {
    const now = drag.current;
    if (!now) return;
    drag.current = null;
    dragged.current = released && now.on;
    unlisten.current?.();
    unlisten.current = undefined;
    const el = frame.current;
    if (el?.hasPointerCapture?.(now.id)) el.releasePointerCapture(now.id);
    setPanning(false);
  };
  useEffect(() => () => unlisten.current?.(), []);
  const pointerDown = (event: PointerEvent<HTMLDivElement>) => {
    dragged.current = false;
    if (event.button !== 0 || event.pointerType === "touch" || !onBackground(event.target)) return;
    // No text selection as it drags.
    event.preventDefault();
    endDrag(false);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, from: moved, on: false };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer that's already gone can't be captured; the window's listeners still end the drag.
    }
    const id = event.pointerId;
    const up = (e: globalThis.PointerEvent) => e.pointerId === id && endDrag(true);
    const lost = () => endDrag(false);
    addEventListener("pointerup", up, true);
    addEventListener("pointercancel", lost, true);
    addEventListener("blur", lost);
    unlisten.current = () => {
      removeEventListener("pointerup", up, true);
      removeEventListener("pointercancel", lost, true);
      removeEventListener("blur", lost);
    };
  };
  const dragMove = (event: PointerEvent<HTMLDivElement>) => {
    const now = drag.current;
    if (!now || now.id !== event.pointerId) return false;
    // No button held: it came up somewhere the page didn't hear it. This move is a hover, not a drag.
    if (event.buttons === 0) {
      endDrag(false);
      return false;
    }
    const [dx, dy] = [event.clientX - now.x, event.clientY - now.y];
    if (!now.on) {
      if (Math.hypot(dx, dy) < DRAG_FROM) return true;
      // Off it goes: whatever was hovered lets go, and nothing under the pointer opens on the way.
      now.on = true;
      setPanning(true);
      clearTimeout(settle.current);
      setHoverNow(null);
      hoverOn.leave();
    }
    panTo(now.from.x + dx, now.from.y + dy);
    return true;
  };
  const pointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    endDrag(event.type === "pointerup");
  };
  // A click on the drawing's background lets every pinned state go.
  const background = (event: MouseEvent) => {
    if (dragged.current) return void (dragged.current = false);
    if (pins.length && onBackground(event.target)) setPins([]);
  };
  // A click on a state (or its pin) pins it, at once, beside any others; on a pinned one, lets it go (it stays
  // open while hovered).
  const toggle = (kind: string) => {
    if (kind === token) return;
    hoverOn.settle(kind);
    setPins(pinnedSet.has(kind) ? pins.filter((other) => other !== kind) : [...pins, kind]);
  };
  // Where the pointer really is: a state's box (an open one's whole box, pin and all), or one of the open
  // state's arrows, which keep it open so its arrows' cards can be read.
  const pointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    // A move the pointer really made, not one the browser sends as the page scrolls under a still pointer.
    if (pointerAt.real) armed.current = true;
    if (dragMove(event)) return;
    const target = event.target as Element;
    const kind = (target.closest?.(".mv-state") as SVGElement | null)?.dataset.kind;
    // An arrow's line or its name's pill: the pill sits over the line, and leaving the open state for it closed
    // the state, the drawing moved, the pill went out from under the pointer, and it all flickered (20 Nov).
    const edge = lay.byId[(target.closest?.(".mv-edge, .mv-label-pill[data-edge]") as SVGElement | null)?.dataset.edge ?? ""];
    hoverOn.move(event.clientX, event.clientY, kind, !!edge && !!peek && (edge.from === peek || edge.to === peek));
  };
  const routeTo = (kind: string) => (token && kind !== token ? shortest(manifest, token, kind) : []);
  /** A state's box's width with none open: where an opening one grows from. */
  const closedW = (kind: string) => shut.boxes[kind]?.w;

  // Opening and closing a state glides: the boxes slide to their new places (a CSS transition on each one's
  // translate, while the drawing has `gliding`), the open one grows, an arrow whose route keeps its shape
  // tweens its path, and one that changes shape fades out as its new route fades in. The drawing's own origin
  // and size jump, so the whole of it starts offset by as much (`root`) and eases back, and nothing jumps.
  const svgRef = useRef<SVGSVGElement>(null);
  const rootRef = useRef<SVGGElement>(null);
  const ghostRef = useRef<SVGGElement>(null);
  const shape = `${manifest.name}|${dir}|${detailed}|${k}|${token ?? ""}`;
  const snap = useRef<{ shape: string; laid: string; left: number; top: number; vx: number; vy: number; scale: number; height: number; edges: Map<string, { d: string; head: string; role: string }>; painted: boolean } | null>(null);
  const [glideOn, setGlideOn] = useState(false);
  // The states closing as the drawing glides: their words stay for the glide, clipped to their shrinking boxes, fading.
  const [leaving, setLeaving] = useState<string[]>([]);
  const glideTimer = useRef(0);
  const gliding = glideOn || (!!snap.current?.painted && snap.current.shape === shape && snap.current.laid !== laidKey && !stillPlease());
  useEffect(() => () => clearTimeout(glideTimer.current), []);
  useLayoutEffect(() => {
    // Mid-measure: the next render, a moment from now, has the states to open.
    if (laidKey !== want.join(",")) return;
    const [svg, root, ghosts, base] = [svgRef.current, rootRef.current, ghostRef.current, frame.current];
    if (!svg || !root || !ghosts || !base) return;
    const at = svg.getBoundingClientRect();
    const origin = base.getBoundingClientRect();
    const now = { shape, laid: laidKey, left: at.left - origin.left, top: at.top - origin.top, vx: view.x, vy: view.y, scale, height: view.height * scale, edges: new Map(looks.map(({ edge, role }) => [edge.id, { d: edge.d, head: edge.head, role }])), painted: false };
    const was = snap.current;
    snap.current = now;
    lastLaid.current = laidList;
    setTimeout(() => (now.painted = true), 0);
    if (!was?.painted || was.shape !== shape || was.laid === laidKey || stillPlease()) return;
    setGlideOn(true);
    setLeaving(was.laid ? was.laid.split(",").filter((kind) => !laidSet.has(kind)) : []);
    clearTimeout(glideTimer.current);
    glideTimer.current = window.setTimeout(() => {
      setGlideOn(false);
      setLeaving([]);
    }, GLIDE + 120);
    // The whole drawing, from where it was on the page (mid-glide, where it is now) back to its place.
    const m = matrixOf(root);
    for (const each of root.getAnimations()) each.cancel();
    const ratio = was.scale / scale;
    const sx = m.a * ratio;
    const tx = (was.left - now.left) / scale + view.x + (m.e - was.vx) * ratio;
    const ty = (was.top - now.top) / scale + view.y + (m.f - was.vy) * ratio;
    if (Math.abs(sx - 1) > 0.001 || Math.abs(tx) > 0.3 || Math.abs(ty) > 0.3) root.animate([{ transform: `matrix(${sx}, 0, 0, ${sx}, ${tx}, ${ty})` }, { transform: "matrix(1, 0, 0, 1, 0, 0)" }], { duration: GLIDE, easing: GLIDE_EASE });
    // Arrows that can't tween: the old route fades out as the new one fades in.
    for (const [id, old] of was.edges) {
      const next = now.edges.get(id);
      if (next && next.d === old.d) continue;
      if (next && shapeOf(next.d) === shapeOf(old.d) && shapeOf(next.head) === shapeOf(old.head)) continue;
      const ghost = document.createElementNS("http://www.w3.org/2000/svg", "g");
      ghost.setAttribute("class", `mv-edge ${old.role} mv-ghost`);
      for (const [className, d] of [["mv-edge-line", old.d], ["mv-edge-head", old.head]]) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("class", className);
        path.setAttribute("d", d);
        ghost.appendChild(path);
      }
      ghosts.appendChild(ghost);
      ghost.animate([{ opacity: 0 }], { duration: GLIDE * 0.6, easing: "ease-out", fill: "forwards" }).finished.then(() => ghost.remove(), () => ghost.remove());
      if (next) for (const path of svg.querySelectorAll(`.mv-edges [data-edge="${CSS.escape(id)}"] :is(.mv-edge-line, .mv-edge-head)`)) path.animate([{ opacity: 0 }, { opacity: 1 }], { duration: GLIDE, easing: "ease-in" });
    }
  });

  // A state's arrows grow out of it when it's focused: out arrows draw from it to where they go, in arrows
  // from it back to where they come from (Mike, 20 Nov). Only arrows newly lit draw; the rest stay put.
  const drawnFrom = useRef<Set<string>>(new Set());
  useLayoutEffect(() => {
    const svg = svgRef.current;
    const lit = new Set(looks.filter(({ role }) => role === "in" || role === "out").map(({ edge, role }) => `${role}:${edge.id}`));
    const fresh = [...lit].filter((key) => !drawnFrom.current.has(key));
    drawnFrom.current = lit;
    if (!svg || !fresh.length || stillPlease()) return;
    for (const key of fresh) {
      const [role, id] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      const group = svg.querySelector(`.mv-edges [data-edge="${CSS.escape(id)}"]`);
      const line = group?.querySelector<SVGPathElement>(".mv-edge-line");
      const head = group?.querySelector<SVGPathElement>(".mv-edge-head");
      if (!line) continue;
      // Measured on the arrow's final route: while the drawing glides, the line itself is still on its old one.
      const probe = document.createElementNS("http://www.w3.org/2000/svg", "path");
      probe.setAttribute("d", line.getAttribute("d") ?? "");
      svg.appendChild(probe);
      const length = probe.getTotalLength();
      probe.remove();
      // One dash, then a gap far longer than any arrow: while the drawing glides the line is briefly longer than
      // its final route, and a gap of just its length would show a stray piece at the far end.
      const dash = `${length} ${length + 100000}`;
      line.animate([{ strokeDasharray: dash, strokeDashoffset: role === "out" ? length : -length }, { strokeDasharray: dash, strokeDashoffset: 0 }], { duration: DRAW, easing: GLIDE_EASE });
      // An out arrow's head lands as its line arrives; an in arrow's is at the state, so it's there from the start.
      if (head && role === "out") head.animate([{ opacity: 0 }, { opacity: 0, offset: 0.7 }, { opacity: 1 }], { duration: DRAW });
    }
  });

  return (
    <div
      className={`mv-diagram ${pins.length ? "has-pins" : ""} ${panning ? "panning" : ""} ${still === "zoom" ? "zooming" : still === "back" ? "zooming-back" : ""}`}
      ref={frame}
      style={{ "--pan-x": `${moved.x}px`, "--pan-y": `${moved.y}px`, "--dots-x": `${dots.x}px`, "--dots-y": `${dots.y}px`, "--dots": `${24 * zoom}px` } as CSSProperties}
      onClick={background}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={pointerUp}
      onLostPointerCapture={(event) => drag.current?.id === event.pointerId && endDrag(false)}
      onPointerLeave={() => {
        armed.current = false;
        if (drag.current?.on) return;
        hoverOn.leave();
        setHover(null);
      }}
    >
      {/* Back to the middle once dragged or zoomed: kept in view under the panel's name as a tall drawing scrolls. */}
      <div className="mv-recentre-at">
        {!!(moved.x || moved.y || zoom !== 1) && (
          <button className="mv-iconbtn mv-recentre" aria-label="Back to the middle" title="Back to the middle" onClick={recentre}>
            <Icon name="recentre" size={15} />
          </button>
        )}
      </div>
      {want.map((kind) => (
        <div
          key={kind}
          ref={(el) => {
            if (el) measurers.current.set(kind, el);
            else measurers.current.delete(kind);
          }}
          className="mv-state-body mv-measure"
          aria-hidden
        >
          <StateSections manifest={manifest} kind={kind} about whole>
            <RouteSection manifest={manifest} all={all} route={routeTo(kind)} />
          </StateSections>
        </div>
      ))}
      {/* What floats is placed in the drawing's own pixels, so it shares this box with the drawing. Vertical, the box is centred: a tall, narrow drawing. */}
      {/* Its box keeps the fitted size as it zooms, so nothing around it moves; the board clips what spills past. */}
      <div ref={drawingRef} className={`mv-drawing ${dir} ${gliding ? "gliding" : ""}`} style={{ height: home.h, ...(dir === "vertical" ? { width: home.w } : {}), translate: `${moved.x}px ${moved.y}px` }}>
        <svg ref={svgRef} className={`mv-map ${focused.size ? "focusing" : ""} ${gliding ? "gliding" : ""}`} width={view.width * scale} height={view.height * scale} viewBox={`${view.x} ${view.y} ${view.width} ${view.height}`} style={{ "--k": k } as CSSProperties}>
          <g ref={rootRef}>
          {/* History under everything: the arrows this row took, warm. */}
          <g className="mv-trails">
            {before.map((edge) => (
              <path key={`before:${edge.id}`} className="mv-trail before" d={edge.d} style={pathStyle(edge.d)}>
                <title>Already in this state when its history begins</title>
              </path>
            ))}
            {trail.map(({ edge, times, last }, index) => (
              <path key={`${edge.id}:${times}`} className={`mv-trail ${last ? "last" : ""}`} d={edge.d} pathLength={1} style={{ ...pathStyle(edge.d), animationDelay: `${Math.min(index * 90, 900)}ms` }} />
            ))}
          </g>
          <circle className="mv-start mv-move" r={4} style={moveTo(lay.start.x, lay.start.y)} />
          {/* Arrows on their way out, as a state opens or closes (drawn here by the glide, not by React). */}
          <g ref={ghostRef} className="mv-ghosts" />
          <g className="mv-edges">
            {looks.map(({ edge, role, hot }) => (
              <g key={edge.id} className={`mv-edge ${role} ${hot ? "hot" : ""}`} data-edge={edge.id} onMouseEnter={() => setHover({ on: "edge", id: edge.id })} onMouseLeave={() => setHover(null)}>
                <path className="mv-edge-hit" d={edge.d} />
                <path className="mv-edge-line" d={edge.d} style={pathStyle(edge.d)} />
                <path className="mv-edge-head" d={edge.head} style={pathStyle(edge.head)} />
              </g>
            ))}
          </g>
          {taken && (
            <g className="mv-moves">
              {taken.map((move) => {
                const edge = lay.byId[`${move.from}>${move.to}`];
                return edge ? <MovedAlong key={move.key} edge={edge} /> : null;
              })}
            </g>
          )}
          {lay.kinds.map((kind) => {
            const box = lay.boxes[kind];
            // Everything in a state is drawn from its own top left, so the state moves as one piece; what
            // sits by its middle or its right side moves with those as the box grows.
            const own: Box = { ...box, x: 0, y: 0, cx: box.w / 2, cy: H / 2 };
            const lit = kind === token || focused.has(kind) || hoverDoor?.to === kind || neighbours.has(kind) || routeEdges.has(`${route.find((step) => step.to === kind)?.from}>${kind}`);
            const near = !lit && leadsTo.has(kind);
            // While states are pinned or hovered, only they, the states they connect to, and the way there from the row stay clear; the rest fade.
            const related = focused.has(kind) || neighbours.has(kind) || kind === token || route.some((step) => step.to === kind);
            const open = laidSet.has(kind);
            const count = counts?.counts[kind];
            return (
              <g
                key={kind}
                data-kind={kind}
                className={`mv-state ${kind === token ? "token" : "can"} ${lit ? "lit" : near ? "near" : ""} ${box.final ? "final" : ""} ${pinnedSet.has(kind) ? "picked" : ""} ${open ? "open" : ""} ${related ? "related" : ""}`}
                style={moveTo(box.x, box.y)}
                onClick={() => toggle(kind)}
              >
                <rect className="mv-state-box" width={box.w} height={box.h} rx={10} style={{ width: box.w, height: box.h }} />
                {box.final && <rect className="mv-state-inner" x={3} y={3} width={box.w - 6} height={box.h - 6} rx={7.5} style={{ width: box.w - 6, height: box.h - 6 }} />}
                <g className="mv-move" style={moveTo(own.cx, 0)}>
                  <text className="mv-state-name" x={0} y={own.cy + 4.5}>
                    {human(kind)}
                  </text>
                </g>
                {open && (
                  // Open: its description, state and timers (and the way there from the row), in the box under its name, at the drawing's word size.
                  <>
                    <foreignObject className="mv-state-open" x={0} y={BODY_TOP} width={box.w} height={box.h - BODY_TOP}>
                      {/* Gliding open, it's revealed from its closed box's width, as its box grows, so its words never spill past it. */}
                      <div className={`mv-state-body ${openBefore.current.has(kind) ? "" : "opening"}`} style={{ width: box.w / k, transform: `scale(${k})`, "--reveal-w": `${(closedW(kind) ?? box.w) / k}px` } as CSSProperties}>
                        <StateSections manifest={manifest} kind={kind} about whole>
                          <RouteSection manifest={manifest} all={all} route={routeTo(kind)} />
                        </StateSections>
                      </div>
                    </foreignObject>
                    <Pin x={box.w - 24 - (H - 24) / 2} on={pinnedSet.has(kind)} toggle={() => toggle(kind)} />
                  </>
                )}
                {leaving.includes(kind) && !open && sizes[kind] && (
                  <foreignObject className="mv-state-open" x={0} y={BODY_TOP} width={Math.ceil((sizes[kind].w * k) / 8) * 8} height={Math.ceil(sizes[kind].h * k) + 2} aria-hidden>
                    <div className="mv-state-body leaving" style={{ width: Math.ceil((sizes[kind].w * k) / 8) * 8 / k, transform: `scale(${k})`, "--reveal-w": `${box.w / k}px` } as CSSProperties}>
                      <StateSections manifest={manifest} kind={kind} about whole>
                        <RouteSection manifest={manifest} all={all} route={routeTo(kind)} />
                      </StateSections>
                    </div>
                  </foreignObject>
                )}
                {kind === token && ownAbout.lines.length > 0 && (
                  <g className="mv-detail">
                    {ownAbout.lines.map((text, index) => (
                      <text key={index} className="mv-detail-about" x={own.cx} y={own.cy + H / 2 + 6 + index * DETAIL_LINE * k}>
                        {text}
                      </text>
                    ))}
                  </g>
                )}
                {kind === token &&
                  shown.map(([field, value], index) => (
                    <DataLine key={field} box={own} index={index} top={dataTop} k={k} field={field} value={value} table={details?.ids[kind]?.[field]} refOf={row!.ref} />
                  ))}
                {kind === token && data.length > shown.length && (
                  <text className="mv-data-key" x={13} y={own.cy + H / 2 + 8 + dataTop + shown.length * DATA_LINE * k}>
                    +{data.length - shown.length}
                  </text>
                )}
                {kind !== token && said[kind]?.count > 0 && <StateDetail box={own} k={k} said={said[kind]} names={manifest.states.find((state) => state.kind === kind)?.data ?? []} />}
                {counts && (!!count || detailed) && <CountBadge box={own} text={countText(count ?? 0, counts)} zero={!count} />}
              </g>
            );
          })}
          <g className="mv-labels">
            {/* A name of two lines or more sits on a card of the panel's colour, so no line runs between its lines. */}
            {allLabels.map(({ key, lines, rect }) => lines.length > 1 && <rect key={`bg:${steady(key)}`} className="mv-label-bg mv-move" style={moveTo(rect.l, rect.t)} width={rect.r - rect.l} height={rect.b - rect.t} rx={4} />)}
            {allLabels.map(({ key, role, at, lines, anchor, ...label }) => (
              // Drawn from its own middle, so it glides along with its arrow.
              <g key={steady(key)} className={`mv-label-lines ${role} mv-move`} style={moveTo(at.x, at.y)}>
                {lines.map((text, index) => {
                  const cols = ("cols" in label && label.cols) || 1;
                  const [row, col, rows] = [Math.floor(index / cols), index % cols, Math.ceil(lines.length / cols)];
                  const y = 4 - ((rows - 1) * LABEL_LINE * k) / 2 + row * LABEL_LINE * k;
                  // In columns, each pill sits in the middle of its column.
                  const widths = cols > 1 ? columnsOf(lines, cols, k) : [];
                  const across = widths.reduce((sum, width) => sum + width, 0) + (cols - 1) * LABEL_GAP * k;
                  const cx = cols > 1 ? -across / 2 + widths.slice(0, col).reduce((sum, width) => sum + width + LABEL_GAP * k, 0) + widths[col] / 2 : 0;
                  if (!text.startsWith(GUARD))
                    return (
                      (() => {
                        // On an arrow several events take (Failed, Stuck), each pill can be hovered for that event's card alone.
                        const edge = lay.byId[key.slice(key.indexOf(":") + 1)];
                        const event = edge && edge.events.length > 1 ? edge.events.find((item) => human(item) === text) : undefined;
                        const w = lineWidth(text, 11.5 * k) + 2 * PILL_PAD * k;
                        const left = anchor === "middle" ? cx - w / 2 : anchor === "start" ? 0 : -w;
                        return (
                          <g
                            key={index}
                            data-edge={edge?.id}
                            // Every pill is hoverable for its arrow's card (it sits over the line, so it would otherwise block it);
                            // on an arrow several events take, for its own event's card.
                            className={`mv-label-pill ${role} ${edge ? "pick" : ""} ${edge && hover?.on === "edge" && hover.id === edge.id && hover.pill && (!event || hover.event === event) ? "picked" : ""}`}
                            onMouseEnter={edge ? () => setHover({ on: "edge", id: edge.id, ...(event ? { event } : {}), pill: { l: at.x + left, t: at.y + y - 4 * k - (PILL_H * k) / 2, r: at.x + left + w, b: at.y + y - 4 * k + (PILL_H * k) / 2 } }) : undefined}
                            onMouseLeave={edge ? () => setHover(null) : undefined}
                          >
                            <rect x={left} y={y - 4 * k - (PILL_H * k) / 2} width={w} height={PILL_H * k} rx={(PILL_H * k) / 2} />
                            <text className={`mv-label ${role}`} x={left + w / 2} y={y} style={{ textAnchor: "middle" }}>
                              {text}
                            </text>
                          </g>
                        );
                      })()
                    );
                  // A guard: its shield, then its name, set as one piece wherever the label is anchored.
                  const w = lineWidth(text, 11.5 * k);
                  const left = anchor === "middle" ? -w / 2 : anchor === "start" ? 0 : -w;
                  return (
                    <g key={index} className="mv-label-guard">
                      <Icon name="guard" x={left} y={y - 9 * k} size={10.5 * k} />
                      <text className={`mv-label guard ${role}`} x={left + 13} y={y} style={{ textAnchor: "start" }}>
                        {text.slice(1)}
                      </text>
                    </g>
                  );
                })}
              </g>
            ))}
          </g>
          {/* The token: one mark, on the row's state. It moves when the row does. */}
          {tokenBox && <circle className="mv-token" r={4.5} style={{ transform: `translate(${tokenBox.x + 14}px, ${tokenBox.cy}px)` }} />}
          <g className={`mv-doors ${hover?.on === "edge" || hovered ? "back" : ""}`}>
            {/* Doors that keep the row where it is (a rename, a new number) sit in a row by its loop. Without a
                word they read as stray buttons, so the row says what they share: it stays in this state. */}
            {(() => {
              const stays = doors.filter((door) => door.edge.stay);
              if (!stays.length || !token) return null;
              const left = Math.min(...stays.map((door) => door.at.x - door.w / 2));
              const top = Math.min(...stays.map((door) => door.at.y - DOOR_H / 2));
              return (
                <text className="mv-stays-caption mv-move" x={4} y={-6} style={moveTo(left, top)}>
                  {`Without leaving ${human(token)}`}
                </text>
              );
            })()}
            {doors.map((door) => {
              const busy = pending === door.key;
              const Tag = door.href ? "a" : "g";
              return (
                <Tag
                  key={`${token}:${door.key}`}
                  href={door.href}
                  className={`mv-door ${door.sender} ${door.shut ? "shut" : ""} ${door.can ? "can" : ""} ${door.href ? "goes" : ""} ${busy ? "busy" : ""} ${pending && !busy ? "wait" : ""} ${hoverDoor === door || route[0]?.event === door.key ? "hover" : ""}`}
                  style={moveTo(door.at.x - door.w / 2, door.at.y - DOOR_H / 2)}
                  onMouseEnter={() => setHover({ on: "door", event: door.key })}
                  onMouseLeave={() => setHover(null)}
                  onClick={() => press(door)}
                  role={door.can ? "button" : undefined}
                  aria-disabled={door.can && !!pending}
                >
                  <rect className="mv-door-bg" width={door.w} height={DOOR_H} rx={DOOR_H / 2} />
                  {busy ? <SvgSpinner cx={14} cy={12} /> : door.timer ? <DoorRing timer={door.timer} total={door.total} since={row?.since} /> : <Icon name={door.sender} x={7} y={5} size={14} />}
                  <text className="mv-door-name" x={25} y={16}>
                    {door.label}
                  </text>
                  {door.asks && <Icon name="input" x={25 + textWidth(door.label, 12 * k) + 3} y={6} size={12} className="mv-door-asks" />}
                  {door.timer && <DoorLeft timer={door.timer} x={door.w - 10} />}
                  {door.shut && <Icon name="lock" x={door.w - 21} y={5.5} size={13} className="mv-door-lock" />}
                </Tag>
              );
            })}
          </g>
          </g>
        </svg>

        {/* A door's card waits while its refusal is up: the refusal says the same, and the two would stack. */}
        {hover?.on === "door" && hoverDoor && !form && refusal?.event !== hoverDoor.key && (
          <Floating key={`door:${hoverDoor.key}`} anchor={doorRect(hoverDoor)} avoid={avoid} room={cardRoom}>
            <TransitionCard manifest={manifest} all={all} from={token!} events={[hoverDoor.key]} surveyed={hoverDoor.event} tone="out" via={hoverDoor.event.via ? row!.ref(row!.tableOf(hoverDoor.event.from), hoverDoor.event.via).label : undefined} />
          </Floating>
        )}
        {hover?.on === "edge" && hoveredEdge && (hoveredEdge.from !== "start" || hasStartJob) && !(hoveredEdge.from === token && doorEdges.has(hover.id)) && (
          <Floating
            key="edge"
            // Beside the pill that was hovered, so it's plain which arrow it's about (Mike, 20 Nov: it used to sit
            // by the arrow's middle, sometimes far from its name).
            anchor={toPx(hover.pill ?? allLabels.find((label) => label.key.endsWith(`:${hover.id}`))?.rect ?? around(along(hoveredEdge.poly, hoveredEdge.len / 2), 12, 12))}
            avoid={avoid}
            room={hasStartJob && zoom === 1 ? { ...cardRoom, t: 6 } : cardRoom}
            beside
          >
            <TransitionCard manifest={manifest} all={all} from={hoveredEdge.from} events={hover.event ? [hover.event] : hoveredEdge.events} to={hoveredEdge.stay ? null : hoveredEdge.to} tone={hotTone} />
          </Floating>
        )}
        {hovered && hovered === token && ownAbout.cut && lay.boxes[token] && (
          // The token's box holds its row's data, so it doesn't open: a description it had no room for is in a card.
          <Floating key={`state:${token}`} anchor={toPx(boxRect(lay.boxes[token]))} avoid={avoid} room={cardRoom}>
            <StateCard manifest={manifest} kind={token} />
          </Floating>
        )}
        {formDoor && (
          <Floating key={`form:${formDoor.key}`} anchor={doorRect(formDoor)} avoid={avoid} room={cardRoom} solid>
            <PayloadForm fields={details?.payloads[formDoor.key] ?? formDoor.event.fields.map((name) => ({ name: name.replace(/\?$/, ""), type: "string" as const, optional: name.endsWith("?") }))} busy={!!pending} onSend={(payload) => void fire(formDoor.key, payload)} onClose={() => setForm(null)} />
          </Floating>
        )}
        {refusal && (
          <Floating key="refusal" anchor={refusedDoor ? doorRect(refusedDoor) : tokenBox ? toPx(boxRect(tokenBox)) : { l: 0, t: 0, r: 0, b: 0 }} avoid={avoid} room={cardRoom} solid>
            <button className="mv-refusal" onClick={() => setRefusal(null)}>
              <Icon name="lock" size={13} />
              <span>{refusal.reasons.join(" ") || "Refused."}</span>
            </button>
          </Floating>
        )}
      </div>
    </div>
  );
}

/** How long a moved row's dot takes along its arrow. */
const MOVE_RUN = 650;
/**
 * An arrow a row just took: lit for a moment, with a dot running along it to the state it went to (none where the
 * reader asks for less motion: the arrow lights up and fades, and that's all).
 */
function MovedAlong({ edge }: { edge: Edge }) {
  const line = useRef<SVGPathElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  useLayoutEffect(() => {
    const [path, mark] = [line.current, dot.current];
    if (!path || !mark || stillPlease() || typeof mark.animate !== "function") return;
    const length = path.getTotalLength();
    // Points along the arrow as it's drawn, its rounded corners too.
    const frames = Array.from({ length: 25 }, (_, i) => {
      const at = path.getPointAtLength((length * i) / 24);
      return { transform: `translate(${at.x}px, ${at.y}px)` };
    });
    const run = mark.animate(frames, { duration: MOVE_RUN, easing: "cubic-bezier(0.45, 0, 0.35, 1)", fill: "forwards" });
    const show = mark.animate([{ opacity: 1 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }], { duration: MOVE_RUN + 350, fill: "forwards" });
    return () => {
      run.cancel();
      show.cancel();
    };
  }, []);
  return (
    <g className="mv-moved" data-edge={edge.id}>
      <path ref={line} className="mv-moved-line" d={edge.d} pathLength={1} />
      <path className="mv-moved-head" d={edge.head} />
      <circle ref={dot} className="mv-moved-dot" r={5} />
    </g>
  );
}

// How many rows are in a state, on its corner.
function CountBadge({ box, text, zero }: { box: Box; text: string; zero?: boolean }) {
  const w = Math.max(22, textWidth(text, 11.5) + 14);
  return (
    <g className={`mv-count mv-move ${zero ? "zero" : ""}`} style={moveTo(box.x + box.w - w + 8, box.y - 11)}>
      <rect width={w} height={20} rx={10} />
      <text x={w / 2} y={14}>
        {text}
      </text>
    </g>
  );
}
const countText = (count: number, counts: Counts) => (counts.capped && count >= counts.limit ? `${count}+` : String(count));
const messageOf = (error: unknown) => {
  const data = (error as { data?: { message?: string } })?.data;
  return data?.message ?? (error instanceof Error ? error.message : String(error));
};

/** The fewest steps from one state to another, as transitions. Empty if there's no way. */
export function shortest(m: Manifest, from: string, to: string): Transition[] {
  const came = new Map<string, Transition>();
  const queue = [from];
  for (let head = 0; head < queue.length; head++)
    for (const item of m.transitions) {
      if (item.from !== queue[head] || item.to === null || item.to === from || came.has(item.to)) continue;
      came.set(item.to, item);
      queue.push(item.to);
    }
  const steps: Transition[] = [];
  for (let at = to; came.has(at); at = came.get(at)!.from) steps.unshift(came.get(at)!);
  return steps;
}

/** A value from a state's data, as a few words: a time as how long ago, a row as its name, an object in brief. */
function dataText(value: unknown, table: string | undefined, refOf: RowOnDiagram["ref"], now: number): { text: string; title?: string; href?: string } {
  if (table && typeof value === "string") {
    const ref = refOf(table, value);
    return { text: ref.label, href: ref.href };
  }
  if (isTime(value)) return { text: value > now ? `in ${span(value - now)}` : `${ago(value, now)}${now - value < 5_000 ? "" : " ago"}`, title: fullTime(value) };
  if (typeof value === "string") return { text: value, title: value };
  const text = brief(value);
  return { text, title: typeof value === "object" && value !== null ? JSON.stringify(value, null, 1) : undefined };
}

// One line of the token's data: the key on the left, the value on the right, the value cut (never the two
// overlapping) when the box can't grow any more.
function DataLine({ box, index, top = 0, k, field, value, table, refOf }: { box: Box; index: number; top?: number; k: number; field: string; value: unknown; table?: string; refOf: RowOnDiagram["ref"] }) {
  const now = useNow();
  const y = box.cy + H / 2 + 8 + top + index * DATA_LINE * k;
  const { text, title, href } = dataText(value, table, refOf, now);
  const inner = box.w - 26;
  const keyText = fit(human(field), 11 * k, inner * 0.55, 400);
  const room = inner - textWidth(keyText, 11 * k, 400) - 10;
  const body = (
    <text className={`mv-data-value ${href ? "ref" : ""}`} x={box.x + box.w - 13} y={y}>
      {(title || text !== fit(text, 11 * k, room)) && <title>{title ?? text}</title>}
      {fit(text, 11 * k, room)}
    </text>
  );
  return (
    <>
      <text className="mv-data-key" x={box.x + 13} y={y}>
        {keyText}
      </text>
      {href ? <a href={href}>{body}</a> : body}
    </>
  );
}

// Detailed: under a state's name, its timer (a clock and how long) and the names of its data, centred.
function StateDetail({ box, k, said, names }: { box: Box; k: number; said: ReturnType<typeof detailOf>; names: string[] }) {
  const top = box.cy + H / 2 + 6;
  const fs = 10.5 * k;
  const timerW = said.timer ? 14 * k + textWidth(said.timer, fs, 500) : 0;
  // Its description first, then its timer, then its data's names.
  const timerY = top + said.about.length * DETAIL_LINE * k;
  const dataY = timerY + (said.timer ? DETAIL_LINE * k : 0);
  return (
    <g className="mv-detail">
      {said.about.map((text, index) => (
        <text key={`a${index}`} className="mv-detail-about" x={box.cx} y={top + index * DETAIL_LINE * k}>
          {text}
        </text>
      ))}
      {said.timer && (
        <g className="mv-detail-timer">
          <Icon name="timer" x={box.cx - timerW / 2} y={timerY - 9.5 * k} size={11 * k} />
          <text x={box.cx - timerW / 2 + 14 * k} y={timerY}>
            {said.timer}
          </text>
        </g>
      )}
      {said.lines.map((text, index) => (
        <text key={index} className="mv-detail-data" x={box.cx} y={dataY + index * DETAIL_LINE * k}>
          {index === 0 && <title>{names.join(", ")}</title>}
          {text}
        </text>
      ))}
    </g>
  );
}

// A timer's door: its ring empties toward the real due time, and says what's left.
function DoorRing({ timer, total, since }: { timer: Timer; total?: number; since?: number }) {
  return <Ring cx={14} cy={12} left={timerLeft(timer, useNow(), total, since)} />;
}
function DoorLeft({ timer, x }: { timer: Timer; x: number }) {
  const left = timer.dueAt - useNow();
  return (
    <text className="mv-door-left" x={x} y={16}>
      {left > 0 ? span(left) : "due"}
    </text>
  );
}
const SvgSpinner = ({ cx, cy }: { cx: number; cy: number }) => (
  <path className="mv-door-spin" d={`M${cx},${cy - 5.5} a5.5,5.5 0 1 1 -5.5,5.5`}>
    <animateTransform attributeName="transform" type="rotate" from={`0 ${cx} ${cy}`} to={`360 ${cx} ${cy}`} dur="0.8s" repeatCount="indefinite" />
  </path>
);

/** How long the pointer rests on a state before it opens; less when moving on from an open one. */
const OPEN_AFTER = 120;
const SWITCH_AFTER = 80;
/** How long an open state waits after the pointer leaves it, so the pointer can cross a gap or reach its pin. */
const CLOSE_AFTER = 180;
/** How long the drawing takes to make room for an open state, and to give it back. */
const GLIDE = 130;
/** How long a card waits before switching to another target, or going: longer than a pointer takes to cross a gap. */
const HOVER_SETTLE = 90;
/** How far a press on the background moves, in px, before it's a drag rather than a click. */
const DRAG_FROM = 4;
/** How much of a dragged drawing stays on the board, in px. */
const KEEP = 120;
/** How far a drawing zooms out and in, as shares of its fitted size, and how small and big its words get (as `k` times its scale). */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const MIN_WORDS = 0.6;
const MAX_WORDS = 3.2;
/** How long after a wheel's or a pinch's last move the drawing's offset eases again; how long it eases back from a zoom. */
const ZOOM_SETTLE = 160;
const EASE_BACK = 220;
/**
 * Where the pointer last was on the screen, and whether its last move went anywhere: the browser also sends a
 * move, from where the pointer already was, as the page scrolls under it. One listener for the page.
 */
const pointerAt = { x: NaN, y: NaN, real: false };
let tracking = false;
function trackPointer() {
  if (tracking || typeof window === "undefined") return;
  tracking = true;
  window.addEventListener(
    "pointermove",
    (event) => {
      pointerAt.real = event.screenX !== pointerAt.x || event.screenY !== pointerAt.y;
      [pointerAt.x, pointerAt.y] = [event.screenX, event.screenY];
    },
    { capture: true, passive: true },
  );
}
/** How long a focused state's arrows take to grow out of it. */
const DRAW = 180;
const GLIDE_EASE = "cubic-bezier(0.33, 1, 0.68, 1)";
const stillPlease = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Which state the pointer means, from where it really moves. A state opens once the pointer rests on it, and
 * closes a little after it leaves (and not while it's on one of its arrows). Only real movement counts: when
 * the drawing makes room, boxes slide under a pointer that hasn't moved, and that mustn't open or close
 * anything, or a state would open, slide away, close, slide back.
 */
function useHoverIntent(peek: string | null, setPeek: (kind: string | null) => void) {
  const now = useRef(peek);
  now.current = peek;
  const t = useRef<{ intent: { kind: string; timer: number } | null; close: number; last: { x: number; y: number } | null }>({ intent: null, close: 0, last: null });
  const cancelIntent = () => {
    if (t.current.intent) clearTimeout(t.current.intent.timer);
    t.current.intent = null;
  };
  const cancelClose = () => {
    clearTimeout(t.current.close);
    t.current.close = 0;
  };
  const closeSoon = () => {
    if (!now.current || t.current.close) return;
    t.current.close = window.setTimeout(() => {
      t.current.close = 0;
      setPeek(null);
    }, CLOSE_AFTER);
  };
  useEffect(() => () => {
    cancelIntent();
    cancelClose();
  }, []);
  return {
    /** The pointer is at (x, y), over `kind`'s box or none; `keep`: on something of the open state's own (an arrow). */
    move(x: number, y: number, kind: string | undefined, keep: boolean) {
      const last = t.current.last;
      t.current.last = { x, y };
      if (last && last.x === x && last.y === y) return;
      if (kind) {
        cancelClose();
        if (kind === now.current) return cancelIntent();
        if (t.current.intent?.kind === kind) return;
        cancelIntent();
        const timer = window.setTimeout(() => {
          t.current.intent = null;
          setPeek(kind);
        }, now.current ? SWITCH_AFTER : OPEN_AFTER);
        t.current.intent = { kind, timer };
        return;
      }
      cancelIntent();
      if (keep) cancelClose();
      else closeSoon();
    },
    /** The pointer left the drawing. */
    leave() {
      t.current.last = null;
      cancelIntent();
      closeSoon();
    },
    /** A click on a state: it's meant now, no waiting. */
    settle(kind: string) {
      cancelIntent();
      cancelClose();
      setPeek(kind);
    },
    reset() {
      cancelIntent();
      cancelClose();
    },
  };
}

/**
 * An open state's pin, top right: click it (or the state) to keep the state open, again to let it close. Off,
 * it's an outline leaning over, quiet, the usual "can pin" look; pinned, it stands up, fills and darkens, so
 * which states are kept reads at a glance (Mike, 20 Nov: "it should rotate around").
 */
function Pin({ x, on, toggle }: { x: number; on: boolean; toggle: () => void }) {
  const label = on ? "Unpin" : "Keep open";
  return (
    <g
      className={`mv-pin ${on ? "on" : ""}`}
      style={{ transform: `translate(${x}px, ${(H - 24) / 2}px)` }}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-pressed={on}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggle();
      }}
    >
      <title>{label}</title>
      <rect className="mv-pin-hit" width={24} height={24} rx={6} />
      <g className="mv-pin-glyph">
        <Icon name="pin" x={5} y={5} size={14} />
      </g>
    </g>
  );
}

/** The current CSS transform of an element mid-animation, as a matrix (none: the identity). */
function matrixOf(el: Element) {
  const text = getComputedStyle(el).transform;
  return text && text !== "none" ? new DOMMatrix(text) : new DOMMatrix();
}
/** A path's commands without their numbers: two paths alike in this can be tweened, point by point. */
const shapeOf = (d: string) => d.replace(/-?[\d.]+(e-?\d+)?/g, "#").replace(/[\s,]+/g, "");

/**
 * Something floating over the drawing (a card, a form), beside what it's about. It measures itself, then
 * takes the spot next to its anchor that covers the least of what matters: doors and the token most,
 * then states and names. Below first, then above, right, left; kept inside the panel. `solid` takes the
 * pointer (a form).
 */
/**
 * A card by what it's about. `beside`: to its right or left, not above or below, where it would sit on the
 * arrow and cover the names stacked with the one hovered (Mike, 20 Nov).
 */
/** A card over the drawing, by `anchor` and clear of what it should `avoid`, inside `room`: all in the drawing's pixels. */
function Floating({ anchor, avoid, room, solid, beside, children }: { anchor: Rect; avoid: { rect: Rect; weight: number }[]; room: Rect; solid?: boolean; beside?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const size = { w: el.offsetWidth, h: el.offsetHeight };
    const next = spot(anchor, size, avoid, room, beside, beside ? 14 : 8);
    if (!at || Math.abs(at.left - next.left) > 0.5 || Math.abs(at.top - next.top) > 0.5 || at.w !== size.w || at.h !== size.h) setAt({ ...next, ...size });
  });
  return (
    <div ref={ref} className={`mv-float ${solid ? "solid" : ""}`} style={at ? { left: at.left, top: at.top } : { left: 0, top: 0, visibility: "hidden" }}>
      {children}
    </div>
  );
}

function spot(a: Rect, size: { w: number; h: number }, avoid: { rect: Rect; weight: number }[], frame: Rect, beside = false, gap = 8) {
  if (beside) return besideSpot(a, size, avoid, frame, gap);
  const inX = (x: number) => Math.max(frame.l, Math.min(frame.r - size.w, x));
  const xs = [(a.l + a.r) / 2 - size.w / 2, a.l, a.r - size.w, ...avoid.flatMap(({ rect }) => [rect.r + 8, rect.l - size.w - 8])].map(inX);
  const ys = [(a.t + a.b) / 2 - size.h / 2, a.t, a.b - size.h, ...avoid.flatMap(({ rect }) => [rect.b + 8, rect.t - size.h - 8])];
  // Next to the anchor, not drifted off along the drawing.
  const nearX = (x: number) => x < a.r + 24 && x + size.w > a.l - 24;
  const nearY = (y: number) => y < a.b + 24 && y + size.h > a.t - 24;
  // Below or above, it may also slide a little further off, past a name or a door in the way.
  const downs = [a.b + gap, ...avoid.flatMap(({ rect }) => (rect.b > a.b && rect.b < a.b + 110 ? [rect.b + 6] : []))];
  const ups = [a.t - gap - size.h, ...avoid.flatMap(({ rect }) => (rect.t < a.t && rect.t > a.t - 110 ? [rect.t - 6 - size.h] : []))];
  const sides = [
    ...xs.filter(nearX).flatMap((x) => downs.map((y) => ({ x, y, side: 0 }))),
    ...xs.filter(nearX).flatMap((x) => ups.map((y) => ({ x, y, side: 1 }))),
    ...ys.filter(nearY).map((y) => ({ x: a.r + gap, y, side: 2 })),
    ...ys.filter(nearY).map((y) => ({ x: a.l - gap - size.w, y, side: 3 })),
  ];
  const score = ({ x, y, side }: { x: number; y: number; side: number }) => {
    const rect = { l: x, t: y, r: x + size.w, b: y + size.h };
    // Covering any of a door, the token or a name at all costs a lot, not just by how much: a name cut by
    // a card's edge reads as a different word.
    const covered = avoid.reduce((sum, { rect: other, weight }) => {
      const area = overlap(rect, other);
      return sum + area * weight + (area > 0 && weight >= 8 ? 3000 : 0);
    }, 0) + overlap(rect, a) * 50;
    const outside = size.w * size.h - overlap(rect, frame);
    const order = side * 40;
    return covered + outside * 6 + order + Math.hypot(x + size.w / 2 - (a.l + a.r) / 2, y + size.h / 2 - (a.t + a.b) / 2) * 0.5;
  };
  const best = sides.reduce((p, q) => (score(q) < score(p) ? q : p), sides[0] ?? { x: a.l, y: a.b + gap, side: 0 });
  return { left: best.x, top: best.y };
}

/**
 * A card to the right or left of what it's about, level with it: the anchor sits near the card's top, its
 * middle, or near its bottom, whichever fits. Never above or below (it would sit on the arrow), and never slid
 * off along the drawing: cards that opened hundreds of pixels up from their pill read as about something else.
 * It may cover a state box; it avoids names and doors.
 */
function besideSpot(a: Rect, size: { w: number; h: number }, avoid: { rect: Rect; weight: number }[], frame: Rect, gap: number) {
  const top = (y: number) => Math.max(frame.t, Math.min(frame.b - size.h, y));
  const ys = [a.t - 14, (a.t + a.b) / 2 - size.h / 2, a.b + 14 - size.h].map(top);
  // Kept on the drawing: in a narrow one, a side with no room slides in, over the pill only if nothing else fits.
  const left = (x: number) => Math.max(frame.l, Math.min(frame.r - size.w, x));
  const spots = [a.r + gap, a.l - gap - size.w].map(left).flatMap((x, side) => ys.map((y) => ({ x, y, side })));
  const score = ({ x, y, side }: { x: number; y: number; side: number }) => {
    const rect = { l: x, t: y, r: x + size.w, b: y + size.h };
    const covered = avoid.reduce((sum, { rect: other, weight }) => sum + (weight >= 8 ? overlap(rect, other) * weight : 0), 0);
    const outside = size.w * size.h - overlap(rect, frame);
    return covered + outside * 50 + overlap(rect, a) * 400 + side * 30 + Math.abs(y + size.h / 2 - (a.t + a.b) / 2) * 0.3;
  };
  const best = spots.reduce((p, q) => (score(q) < score(p) ? q : p));
  return { left: best.x, top: best.y };
}

/** A sentence from the rules, with what it puts in backticks (`sendAt`) set as code, as the card sets every real name. */
const Prose = ({ text }: { text: string }) => (
  <>
    {text
      .trim()
      .split(/`([^`]+)`/)
      .map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part))}
  </>
);
/** A section of a card: a small muted label, then what it says. A rule above every one but the first. */
const Section = ({ label, className, children }: { label: ReactNode; className?: string; children: ReactNode }) => (
  <section className={`mv-card-section ${className ?? ""}`}>
    <h4 className="mv-card-label">{label}</h4>
    {children}
  </section>
);

/** An object as code: its tag first if it has one (`kind: "queued"`), then each field, `name?: type`. A state, or an event's payload. */
function CodeObject({ tag, fields }: { tag?: [string, string]; fields: { name: string; optional: boolean; type?: string }[] }) {
  const items: ReactNode[] = [
    ...(tag
      ? [
          <>
            <span className="key">{tag[0]}</span>: <span className="lit">"{tag[1]}"</span>
          </>,
        ]
      : []),
    ...fields.map((field) => (
      <>
        <span className="key">{field.name}</span>
        {field.optional ? "?" : ""}
        {field.type !== undefined && (
          <>
            : <span className="type">{field.type}</span>
          </>
        )}
      </>
    )),
  ];
  return (
    <pre className="mv-card-object">
      {"{\n"}
      {items.map((item, index) => (
        <Fragment key={index}>
          {"  "}
          {item}
          {index < items.length - 1 ? ",\n" : "\n"}
        </Fragment>
      ))}
      {"}"}
    </pre>
  );
}
/** A name from the rules ("sendAt?") as a field: its name, and whether it's optional. Its type, if the manifest is new enough to say. */
const asField = (name: string) => ({ name: name.replace(/\?$/, ""), optional: name.endsWith("?"), type: undefined as string | undefined });

/** Who sends an event, in words: the icon alone was a glyph Mike had to decode. */
function SentBy({ manifest, all, sender, name, event, via }: { manifest: Manifest; all: Manifest[]; sender: Sender; name: string; event: string; via?: string }) {
  const causes = sender === "link" ? [...new Set(causesOf(all, manifest, name, event).map((cause) => cause.event))] : [];
  return (
    <p className="mv-card-who">
      <Icon name={sender} size={13} />
      <span>
        {sender === "server" && "Sent by the server"}
        {sender === "timer" && "Sent by a timer"}
        {sender === "role" && (
          <>
            Sent by the role <code>{name}</code>
          </>
        )}
        {sender === "link" && (
          <>
            Sent by the <code>{name}</code> machine
            {causes.length > 0 && (
              <>
                , on{" "}
                {causes.map((cause, index) => (
                  <Fragment key={cause}>
                    {index > 0 && ", "}
                    <code>{cause}</code>
                  </Fragment>
                ))}
              </>
            )}
          </>
        )}
        {via && <>, from {via}</>}
      </span>
    </p>
  );
}

/** A guard: its name as code, whether it passes for this row (when known), and what it says when it fails. */
function GuardLine({ manifest, guard, surveyed }: { manifest: Manifest; guard: string; surveyed?: SurveyedEvent }) {
  const ran = surveyed?.guards.find((each) => each.guard === guard);
  const why = manifest.guards[guard]?.trim();
  return (
    <div className={`mv-card-guard ${ran ? (ran.passed ? "passed" : "failed") : ""}`}>
      <p>
        <code>{guard}</code>
        {ran && (
          <span className="mv-card-ran">
            <Icon name={ran.passed ? "check" : "cross"} size={11} />
            {ran.passed ? "passes" : "fails"}
          </span>
        )}
      </p>
      {why && <p className="why">If it fails: <Prose text={why} /></p>}
    </div>
  );
}

/** Where a way goes: the state, coloured as its arrow is (green out of the focused state, blue into it), or that it stays. */
function Target({ manifest, from, to, tone }: { manifest: Manifest; from: string; to: string | null; tone?: "in" | "out" }) {
  if (to === null || to === from) return <span className="mv-card-target stays">Stays in {human(from)}</span>;
  const final = manifest.states.find((state) => state.kind === to)?.final;
  return <span className={`mv-card-target ${tone ?? ""}`}>{human(to)}{final ? <em> (final)</em> : null}</span>;
}

/**
 * A door's or an arrow's card, in labelled sections as a state's is: what it means, the event and who sends
 * it, its guards (and how they went for this row), the effect it runs, what it creates or tells, and its
 * payload as code. Not where it goes: the arrow it's on shows that (Mike, 20 Nov), except for a list of ways
 * tried in order, where which way each guard leads is the point. An arrow several events take has a block for each, its event first so it's clear
 * which block is which. A list tried in order has its ways numbered, each with its own guards and effect.
 * `tone`: the arrow's colour, if it's into or out of the focused state.
 */
function TransitionCard({ manifest, all, from, events, to, surveyed, via, tone }: { manifest: Manifest; all: Manifest[]; from: string; events: string[]; to?: string | null; surveyed?: SurveyedEvent; via?: string; tone?: "in" | "out" }) {
  const many = events.length > 1;
  return (
    <div className="mv-card transition">
      {/* One line, several events: Mike read the two blocks as two arrows on top of each other (20 Nov). */}
      {many && (
        <p className="mv-card-many">
          {events.length} events take this arrow. Hover a name on it for just that one.
        </p>
      )}
      {events.map((event) => {
        const items = manifest.transitions.filter((item) => item.from === from && item.event === event && (to === undefined || item.to === to || (to === null && item.to === from)));
        const { sender, name, timer } = senderOf(manifest, from, event);
        const declared = manifest.events.find((item) => item.type === event);
        const payload = declared?.payload ?? (declared?.fields ?? []).map(asField);
        // A reason the survey gave that no guard explains (the state itself refusing) is said on its own.
        const explained = new Set(items.flatMap((item) => item.guards.filter((guard) => surveyed?.guards.some((ran) => ran.guard === guard && !ran.passed)).map((guard) => manifest.guards[guard])));
        const other = (surveyed?.reasons ?? []).filter((reason) => !explained.has(reason));
        // What it means, in the rules' own words. A list whose ways say different things has each said with its way.
        const abouts = [...new Set(items.flatMap((item) => (item.description?.trim() ? [item.description.trim()] : [])))];
        const one = items.length === 1 ? items[0] : undefined;
        // The event's name, then when it happens, in English (Mike, 20 Nov: "Sent by a timer, 1h after entering"
        // and the timer's own notes read as in the weeds). A timer's is the wait; anything else's is its
        // description, which says the situation it's sent in. Who sends it sits under that, small.
        const when =
          sender === "timer" ? (
            timer?.after !== undefined ? (
              <>
                It's still in {human(from)} {inWords(timer.after)} after getting there.
              </>
            ) : (
              <>
                <code>{timer?.at}</code> comes.
              </>
            )
          ) : abouts.length === 1 ? (
            <Prose text={abouts[0]} />
          ) : undefined;
        const description = sender === "timer" && abouts.length === 1 && (
          <Section label="What it means" key="about">
            <p className="mv-card-about"><Prose text={abouts[0]} /></p>
          </Section>
        );
        const head = (
          <Fragment key="event">
            <p className="mv-card-event-name">
              <code>{event}</code>
            </p>
            <Section label="Happens when">
              {when && <p className="mv-card-about">{when}</p>}
              <SentBy manifest={manifest} all={all} sender={sender} name={name} event={event} via={via} />
            </Section>
          </Fragment>
        );
        return (
          <div className="mv-card-block" key={event}>
            {[head, description]}
            {one ? (
              <>
                {one.guards.length > 0 && (
                  <Section label={one.guards.length > 1 ? "Guards" : "Guard"}>
                    {one.guards.map((guard) => (
                      <GuardLine key={guard} manifest={manifest} guard={guard} surveyed={surveyed} />
                    ))}
                  </Section>
                )}
                {one.effect && (
                  // The effect is code that runs as it moves, so it reads as a call.
                  <Section label="Runs">
                    <p>
                      <code>{`${one.effect}()`}</code>
                    </p>
                  </Section>
                )}
                <Links item={one} />
              </>
            ) : (
              items.length > 1 && (
                // Tried in order: the first whose guards pass is the one taken.
                <Section label="Goes to, the first whose guards pass">
                  {items.map((item, index) => (
                    <div className="mv-card-way" key={index}>
                      <p>
                        <span className="mv-card-order">{item.order?.index ?? index + 1}</span>
                        <Target manifest={manifest} from={from} to={item.to} tone={tone} />
                      </p>
                      <div className="mv-card-way-body">
                        {abouts.length > 1 && item.description?.trim() && <p className="mv-card-about way"><Prose text={item.description} /></p>}
                        {item.guards.map((guard) => (
                          <GuardLine key={guard} manifest={manifest} guard={guard} surveyed={surveyed} />
                        ))}
                        {!item.guards.length && index > 0 && <p className="why">Otherwise</p>}
                        {item.effect && (
                          <p className="mv-card-kv">
                            <span>Runs</span>
                            <code>{`${item.effect}()`}</code>
                          </p>
                        )}
                        <Links item={item} inline />
                      </div>
                    </div>
                  ))}
                </Section>
              )
            )}
            {payload.length > 0 && (
              <Section label="Payload">
                <CodeObject fields={payload} />
              </Section>
            )}
            {other.length > 0 && (
              <Section label="Refused" className="refused">
                {other.map((reason) => (
                  <p key={reason}>{reason}</p>
                ))}
              </Section>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** What a step does outside its state: rows it creates, machines it tells, and background jobs it starts. */
function Links({ item, inline }: { item: Transition; inline?: boolean }) {
  const creates = item.creates.map((rule) => (
    <p key={`c${rule.machine}${rule.event}`}>
      A new <code>{rule.machine}</code> by <code>{rule.event}</code>
    </p>
  ));
  const tells = item.sends.map((send) => (
    <p key={`s${send.machine}${send.event}`}>
      <code>{send.machine}</code> <code>{send.event}</code>
      <em>{send.onRefused === "rollback" ? ", undone if it refuses" : ", kept if it refuses"}</em>
    </p>
  ));
  const jobs = (item.jobs ?? []).map((name) => (
    <p key={`j${name}`}>
      <code>{`${name}()`}</code>
    </p>
  ));
  if (inline)
    return (
      <>
        {creates.length > 0 && <div className="mv-card-kv"><span>Creates</span><div>{creates}</div></div>}
        {tells.length > 0 && <div className="mv-card-kv"><span>Tells</span><div>{tells}</div></div>}
        {jobs.length > 0 && <div className="mv-card-kv"><span>Jobs</span><div>{jobs}</div></div>}
      </>
    ); // prettier-ignore
  return (
    <>
      {creates.length > 0 && <Section label="Creates">{creates}</Section>}
      {tells.length > 0 && <Section label="Tells">{tells}</Section>}
      {jobs.length > 0 && <Section label="Jobs">{jobs}</Section>}
    </>
  );
}

/** The token's card: what its state means, when its box (which holds the row's data) had no room to say it. */
function StateCard({ manifest, kind }: { manifest: Manifest; kind: string }) {
  if (!manifest.states.find((item) => item.kind === kind)?.description?.trim()) return null;
  return (
    <div className="mv-card state about">
      <StateSections manifest={manifest} kind={kind} about only />
    </div>
  );
}

/** The doors that would bring the row from where it is now to a state, in order, named as the doors are. */
function RouteSection({ manifest, all, route }: { manifest: Manifest; all: Manifest[]; route: Transition[] }) {
  if (!route.length) return null;
  return (
    <Section label="To get here">
      <p className="mv-route">
        {route.map((step, index) => {
          const { sender, name } = senderOf(manifest, step.from, step.event);
          const cause = sender === "link" ? causesOf(all, manifest, name, step.event)[0] : undefined;
          return (
            <span key={index} className="mv-route-step">
              {index > 0 && <Icon name="chevron" size={11} className="mv-route-then" />}
              <span className="mv-chip">{cause ? `${human(cause.machine.name)}: ${lower(cause.event)}` : human(step.event)}</span>
            </span>
          );
        })}
      </p>
    </Section>
  );
}

/**
 * What a state is, in labelled sections: Description, State (the object on the row), Timer. In a hovered
 * state's card (`children` after its description: the way there), and in the picked state's own box, which
 * draws its object even with no fields (`whole`), so an opened box is never empty.
 */
function StateSections({ manifest, kind, about, only, whole, children }: { manifest: Manifest; kind: string; about?: boolean; only?: boolean; whole?: boolean; children?: ReactNode }) {
  const state = manifest.states.find((item) => item.kind === kind);
  if (!state) return null;
  const meaning = about ? state.description?.trim() : undefined;
  return (
    <>
      {meaning && (
        <Section label="Description">
          <p className="mv-card-about"><Prose text={meaning} /></p>
        </Section>
      )}
      {children}
      {!only && (whole || (state.fields ?? state.data).length > 0) && (
        // The state as it sits on the row: an object with its kind and its own fields, names and types as the
        // code writes them. Mike picked this over labelled columns, a table, or code comments (review, 20 Nov).
        <section className="mv-card-section">
          <h4 className="mv-card-label">State</h4>
          <CodeObject tag={["kind", kind]} fields={state.fields ?? state.data.map(asField)} />
        </section>
      )}
      {!only && state.timers.length > 0 && (
        // Each timer says when, where it leads, and why it's there: "Stuck after 1h" alone told Mike nothing.
        <section className="mv-card-section">
          <h4 className="mv-card-label">{state.timers.length > 1 ? "Timers" : "Timer"}</h4>
          {state.timers.map((timer) => {
            const tos = [...new Set(manifest.transitions.filter((item) => item.from === kind && item.event === timer.event).map((item) => item.to ?? kind))];
            return (
              <div className="mv-card-timer" key={timer.event}>
                {/* A sentence, not "1h → Failed": Mike had to ask what that meant (20 Nov). */}
                <p>
                  <Icon name="timer" size={13} title="Timer" />
                  <span>
                    {timer.after !== undefined ? (
                      <>If it's still here after {inWords(timer.after)}, it moves to </>
                    ) : (
                      <>
                        When <code>{timer.at}</code> comes, it moves to{" "}
                      </>
                    )}
                    <span className="out">{tos.length ? tos.map((to) => human(to)).join(" or ") : "where its rules say"}</span>.
                  </span>
                </p>
                {/* No note under it: the sentence says it, and the arrow it fires says why (Mike, 20 Nov). */}
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}

/** An event's payload, as a small form. Text unless the app's validator says otherwise. */
export function PayloadForm({ fields, busy, onSend, onClose, children }: { fields: Field[]; busy: boolean; onSend: (payload: Record<string, unknown>) => void; onClose: () => void; children?: ReactNode }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const ref = useDismiss(true, onClose);
  const ready = fields.every((field) => field.optional || field.type === "boolean" || (values[field.name] ?? "") !== "");
  const submit = () => {
    const payload: Record<string, unknown> = {};
    for (const field of fields) {
      const text = values[field.name] ?? "";
      if (field.type === "boolean") payload[field.name] = text === "true";
      else if (text === "") continue;
      else if (field.type === "number") payload[field.name] = Number(text);
      else if (field.type === "json") {
        try {
          payload[field.name] = JSON.parse(text);
        } catch {
          payload[field.name] = text;
        }
      } else payload[field.name] = text;
    }
    onSend(payload);
  };
  return (
    <div className="mv-pop mv-form" ref={ref}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy) submit();
        }}
      >
        {children}
        {fields.map((field, index) => (
          <FieldInput key={field.name} field={field} value={values[field.name] ?? ""} focus={index === 0} onChange={(value) => setValues({ ...values, [field.name]: value })} />
        ))}
        <button className="mv-btn go" type="submit" disabled={!ready || busy}>
          {busy ? <Spinner size={13} /> : <Icon name="send" size={13} />}
          Send
        </button>
      </form>
    </div>
  );
}

export function FieldInput({ field, value, focus, onChange, options }: { field: Field; value: string; focus?: boolean; onChange: (value: string) => void; options?: { value: string; label: string }[] }) {
  const choices = options ?? field.options?.map((option) => ({ value: option, label: human(option) }));
  return (
    <label className="mv-field">
      {/* Its name as the code writes it, and its type: it's the event's payload, or the row's own fields. */}
      <span>
        <code>{field.name}</code>
        {field.optional ? "?" : ""}
        <span className="type">: {field.type === "id" && field.table ? `Id<"${field.table}">` : field.type === "choice" && field.options ? field.options.map((option) => JSON.stringify(option)).join(" | ") : field.type === "json" ? "object" : field.type}</span>
      </span>
      {choices ? (
        <select value={value} onChange={(event) => onChange(event.target.value)} autoFocus={focus}>
          <option value="" />
          {choices.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
      ) : field.type === "boolean" ? (
        <input type="checkbox" checked={value === "true"} onChange={(event) => onChange(String(event.target.checked))} />
      ) : (
        <input type={field.type === "number" ? "number" : "text"} value={value} autoFocus={focus} onChange={(event) => onChange(event.target.value)} spellCheck={false} />
      )}
    </label>
  );
}

/** A short line in an arrow's colour, for the legend. */
const Swatch = ({ tone }: { tone: "in" | "out" | "trail" | "no" }) => (
  <svg className={`mv-swatch ${tone}`} width="20" height="10" viewBox="0 0 20 10" aria-hidden>
    <path d="M1 5h18" />
  </svg>
);

/** What the drawing's marks mean, for the ⓘ beside it: in labelled sections, as the cards are, its colours drawn rather than named. */
export function Legend({ row, send }: { row?: boolean; send?: boolean }) {
  const { settings } = useSettings();
  return (
    <Info>
      <div className="mv-legend">
        <Section label="The drawing">
          <p>
            Drawn from the rules the code runs, the happy path {settings.direction === "vertical" ? "top to bottom" : "left to right"}. A double border is a final state.{row && " The dot is this row."}
          </p>
        </Section>
        <Section label="Colours">
          <ul>
            {settings.arrowsIn === "on" && (
              <li>
                <Swatch tone="in" /> Ways into the hovered or pinned state
              </li>
            )}
            {settings.arrowsOut === "on" && (
              <li>
                <Swatch tone="out" /> Where the hovered or pinned state can go
              </li>
            )}
            {row && (
              <>
                <li>
                  <Swatch tone="trail" /> Where this row has been
                </li>
                <li>
                  <Swatch tone="no" /> Refused right now
                </li>
              </>
            )}
          </ul>
        </Section>
        {row && (
          <Section label="Next moves">
            <p>Each pill is something that can happen next, on the arrow to where it leads{send ? ". Click one to send it for real." : "."}</p>
            <ul className="mv-legend-who">
              <li>
                <Icon name="role" size={12} /> A person
              </li>
              <li>
                <Icon name="server" size={12} /> The server
              </li>
              <li>
                <Icon name="timer" size={12} /> A timer
              </li>
              <li>
                <Icon name="link" size={12} /> Another machine
              </li>
            </ul>
          </Section>
        )}
        {settings.detail === "detailed" && (
          <Section label="Detailed">
            <ul>
              <li>
                <Icon name="guard" size={12} /> A guard the event must pass
              </li>
              <li>
                <Icon name="timer" size={12} /> A state's timer
              </li>
              <li>The small words under a state's name: the data a row there holds</li>
            </ul>
          </Section>
        )}
        <Section label="Hover and click">
          <p>
            {row ? "Hover an arrow or a pill for what it means, and a state to open it in place, with the way there from here." : "Hover an arrow for what it means, and a state to open it in place."} Click a state, or its pin, to keep it open; click it again, or press Escape, to let it close.
          </p>
        </Section>
      </div>
    </Info>
  );
}
