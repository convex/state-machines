// Lays a machine out from its manifest alone, the same way every time: the
// happy path runs left to right along the middle, states that go wrong or
// end early drop below it, detours that come back sit above, and loops arc
// back over the top (or under, if that tangles much less). No layout engine:
// columns and lanes are worked out from the rules, so two machines with the
// same shape draw the same. Then it's made as untangled as it can be: states
// on one side of a column take the lanes in whichever order crosses least, a
// hub's arrows in or out (Suspend, Lift) go round the far side of the drawing
// when that crosses less than both buses sharing one gap,
// every arrow gets a track of its own (nudge), and doors sit where no other
// arrow runs. tangles.ts counts what's left; layout.test.ts keeps it from
// growing.
//
// Vertical is the same plan turned: the happy path runs top to bottom, so time
// flows down, and lanes sit beside it (going wrong to the right, detours to the
// left). It's worked out in the same terms, along the path ("main") and across
// it ("cross"), with boxes sized for a column of states, then the points are
// swapped to x and y at the end. Text is drawn upright on the boxes, so nothing
// is rotated.
import type { Manifest } from "./types";
import { cross, hitsRect, inset, tangles, textW } from "./tangles";
import { human, unhappy } from "./words";

export type Pt = { x: number; y: number };
export type Side = "left" | "right" | "top" | "bottom";
/** A state's box. `cy` is its name's row: a box with data under the name grows downward from there. */
export type Box = { kind: string; col: number; lane: number; x: number; y: number; w: number; h: number; cx: number; cy: number; final: boolean; spine: boolean };
export type Edge = {
  id: string; // "from>to": one arrow per pair of states, whatever events take it
  from: string; // a state, or "start"
  to: string;
  events: string[];
  /** The events that keep the row in its state: a small loop on the box. */
  stay: boolean;
  spine: boolean;
  /** The one arrow that ties a state off the happy path to the drawing: drawn faintly when nothing else is. */
  stem: boolean;
  /** The side of its source it leaves by. */
  side: Side;
  /** Its shape: along a lane, an arc over states, or a turn between lanes (into a side, or along the gap and in from above or below). */
  how: Raw["how"] | "loop";
  d: string;
  poly: Pt[];
  len: number;
  head: string;
};
export type Direction = "horizontal" | "vertical";
export type Layout = {
  dir: Direction;
  boxes: Record<string, Box>;
  kinds: string[];
  edges: Edge[];
  byId: Record<string, Edge>;
  start: Pt;
  spine: string[];
  /** The drawing's bounds, with room for doors and labels around it. */
  x: number;
  y: number;
  width: number;
  height: number;
};

export const H = 40;
const GAP = 140; // between columns: a door sits in it
const LANE = 118;
const START = 50; // the start dot, left of the first state
const CHANNEL = 22; // where arrows run between two lanes
// Vertical: the gap between one rank and the next (a door and a name fit on the arrow in it), and between
// two lanes side by side (room for the arrows that run down between them, and a door on one).
const RANK_GAP_V = 92;
const LANE_GAP_V = 104;

const unique = <T>(items: T[]) => [...new Set(items)];

/**
 * `round`: a hub's arrows in (`kind|in`) or out (`kind|out`) that go round the far side of the drawing,
 * past its right or left end, instead of through the gap beside the hub's lane. A hub's buses in and out
 * both in that gap cross each other once for every state they share: on opposite sides, they don't.
 */
export type Plan = ReturnType<typeof firstPlan> & { over: "top" | "bottom"; round: Record<string, "right" | "left"> };
const plans = new WeakMap<Manifest, Map<string, Plan>>();

/**
 * The happy path, and each state's column and lane. `path` overrides the happy path, as the app's config may.
 *
 * The first plan puts each state on its side of the path in the order the rules declare them. Then the
 * order that tangles least is chosen: the states off the path in one column and on one side swap lanes,
 * and the arcs along the path go over it or under it, whichever crosses and overlaps the fewest arrows,
 * both ways round. Over is kept unless under is clearly better. It's worked out once per machine, so a
 * row's page, its type's page and its thumbnail all draw it the same.
 */
export function plan(m: Manifest, path?: string[]): Plan {
  const key = JSON.stringify(path ?? null);
  const hit = plans.get(m)?.get(key);
  if (hit) return hit;
  const made = arrange(m, path);
  if (!plans.has(m)) plans.set(m, new Map());
  plans.get(m)!.set(key, made);
  return made;
}

function arrange(m: Manifest, path?: string[]): Plan {
  const first: Plan = { ...firstPlan(m, path), over: "top", round: {} };
  const score = (candidate: Plan) =>
    (["horizontal", "vertical"] as const).reduce((sum, dir) => {
      const knotted = tangles(compute(m, {}, path, dir, candidate, true));
      return sum + knotted.crossings * 10 + knotted.throughBoxes * 30 + knotted.overlaps * 6 + knotted.tight * 2;
      // A bus round the far side is a longer way: it has to untangle something to be worth it.
    }, Object.keys(candidate.round).length * 8);
  // The states that may trade lanes: off the path, in one column, on one side of it.
  const groups = new Map<string, string[]>();
  for (const kind of first.kinds) if (first.lane[kind] !== 0) groups.set(`${first.col[kind]}|${Math.sign(first.lane[kind])}`, [...(groups.get(`${first.col[kind]}|${Math.sign(first.lane[kind])}`) ?? []), kind]);
  const movable = [...groups.values()].filter((kinds) => kinds.length > 1);
  let best: Plan = first;
  let low = score(first);
  for (const over of ["top", "bottom"] as const) {
    // Under the path has to be clearly better: it's where things go wrong.
    let current: Plan = { ...best, over };
    let value = over === best.over ? low : score(current) + 15;
    const sweepLanes = () => {
      for (let sweep = 0; sweep < 2; sweep++) {
        let changed = false;
        for (const kinds of movable) {
          const lanes = kinds.map((kind) => current.lane[kind]).sort((p, q) => Math.abs(p) - Math.abs(q));
          const orders = kinds.length <= 4 ? permutations(kinds) : [kinds, ...kinds.slice(1).map((_, i) => kinds.map((kind, j) => kinds[j === i ? i + 1 : j === i + 1 ? i : j]))];
          for (const order of orders) {
            const lane = { ...current.lane };
            order.forEach((kind, index) => (lane[kind] = lanes[index]));
            if (order.every((kind) => lane[kind] === current.lane[kind])) continue;
            const candidate = { ...current, lane };
            const tried = score(candidate) + (over === "bottom" ? 15 : 0);
            if (tried < value - 1e-9) [current, value, changed] = [candidate, tried, true];
          }
        }
        if (!changed) break;
      }
    };
    sweepLanes();
    // Then each hub's arrows in, and its arrows out: through the gap by it, or round the far side past
    // either end, whichever tangles least. If one moved, the lanes are weighed again around it.
    let moved = false;
    for (let sweep = 0; sweep < 2; sweep++) {
      let changed = false;
      for (const key of current.hubs.flatMap((hub) => [`${hub}|in`, `${hub}|out`]))
        for (const end of [undefined, "right", "left"] as const) {
          if (current.round[key] === end) continue;
          const round = { ...current.round };
          if (end) round[key] = end;
          else delete round[key];
          const candidate = { ...current, round };
          const tried = score(candidate) + (over === "bottom" ? 15 : 0);
          if (tried < value - 1e-9) [current, value, changed, moved] = [candidate, tried, true, true];
        }
      if (!changed) break;
    }
    if (moved) sweepLanes();
    if (value < low - 1e-9) [best, low] = [current, value];
  }
  return best;
}

function firstPlan(m: Manifest, path?: string[]) {
  const kinds = m.states.map((state) => state.kind);
  const final = new Set(m.states.filter((state) => state.final).map((state) => state.kind));
  const succ: Record<string, string[]> = Object.fromEntries(kinds.map((kind) => [kind, []]));
  const preds: Record<string, string[]> = Object.fromEntries(kinds.map((kind) => [kind, []]));
  for (const item of m.transitions) {
    if (item.from === "start" || item.to === null || item.to === item.from || !succ[item.from] || !preds[item.to]) continue;
    if (!succ[item.from].includes(item.to)) succ[item.from].push(item.to);
    if (!preds[item.to].includes(item.from)) preds[item.to].push(item.from);
  }
  // A failure or a timer sending work for review can be longer than the
  // normal route. Keep every arrow, but only follow a pair on the happy
  // path if some event can take it without going through recovery.
  const ordinary = new Set<string>();
  const detours = new Set<string>();
  const timers = new Set(m.states.flatMap((state) => state.timers.map(({ event }) => `${state.kind}>${event}`)));
  for (const { from, to, event, order } of m.transitions) {
    if (!to || from === "start" || from === to) continue;
    const pair = `${from}>${to}`;
    // A timer fallback is a detour only if it can return to this state
    // and every other destination is already reachable in one step.
    // A required review on the way to a new destination stays on the path.
    const lastChoice = order && order.of > 1 && order.index === order.of;
    const isDetour = lastChoice && timers.has(`${from}>${event}`) && succ[to]?.includes(from)
      && succ[to].every((next) => next === from || succ[from].includes(next));
    if (isDetour) detours.add(pair);
    else if (!/\bfailed$/i.test(human(event))) ordinary.add(pair);
  }
  const starts = unique(m.transitions.filter((item) => item.from === "start" && item.to).map((item) => item.to!));
  const first = starts[0] ?? kinds[0];
  const good = (kind: string) => kind === first || !unhappy(kind);

  // The longest path from the first state through states that aren't a way
  // of going wrong, to `target` if there is one. Declared order breaks ties.
  const longest = (target?: string) => {
    let best: string[] = [];
    let budget = 20_000;
    const walk = (trail: string[]) => {
      const at = trail[trail.length - 1];
      if ((target === undefined || at === target) && trail.length > best.length) best = trail;
      if (at === target || budget-- < 0) return;
      for (const next of succ[at]) if (good(next) && ordinary.has(`${at}>${next}`) && !trail.includes(next)) walk([...trail, next]);
    };
    walk([first]);
    return best;
  };
  // Where the happy path ends: the first final state declared that isn't a failure, if it can be reached.
  const target = kinds.find((kind) => final.has(kind) && good(kind) && kind !== first && longest(kind).length);
  const given = path?.filter((kind) => kinds.includes(kind));
  const spine = given?.length ? given : longest(target);

  const col: Record<string, number> = Object.fromEntries(spine.map((kind, index) => [kind, index]));
  const onSpine = new Set(spine);
  // Off the path: one column past the last state on the path that leads to it, so time still flows right...
  for (const kind of kinds) {
    const from = preds[kind].filter((pred) => onSpine.has(pred));
    if (!(kind in col) && from.length) col[kind] = Math.max(...from.map((pred) => col[pred])) + 1;
  }
  // ...and a state only reached from off the path sits one past the nearest of those.
  for (let pass = 0; pass < kinds.length; pass++)
    for (const kind of kinds) {
      const from = preds[kind].filter((pred) => pred in col);
      if (!(kind in col) && from.length) col[kind] = Math.min(...from.map((pred) => col[pred])) + 1;
    }
  for (const kind of kinds) col[kind] ??= 0;

  // Lanes: the path on 0. Below it, what's final or a way of going wrong, and what only follows from those. Above, detours.
  const lane: Record<string, number> = Object.fromEntries(spine.map((kind) => [kind, 0]));
  const taken = new Set(spine.map((kind) => `${col[kind]}:0`));
  const rest = kinds.filter((kind) => !onSpine.has(kind)).sort((a, b) => col[a] - col[b] || kinds.indexOf(a) - kinds.indexOf(b));
  for (const kind of rest) {
    const off = preds[kind].filter((pred) => !onSpine.has(pred) && pred in lane);
    const isTimerDetour = preds[kind].some((pred) => onSpine.has(pred) && detours.has(`${pred}>${kind}`) && !ordinary.has(`${pred}>${kind}`));
    const below = isTimerDetour || final.has(kind) || unhappy(kind) || (!preds[kind].some((pred) => onSpine.has(pred)) && off.some((pred) => lane[pred] > 0)) || !preds[kind].length;
    const step = below ? 1 : -1;
    let at = step;
    while (taken.has(`${col[kind]}:${at}`)) at += step;
    lane[kind] = at;
    taken.add(`${col[kind]}:${at}`);
  }
  // Hubs: a state off the path with arrows in from two states or more and out to two or more (Suspended:
  // Suspend from five, Lift to six). Its arrows in and its arrows out may each go round the far side.
  const hubs = kinds.filter((kind) => lane[kind] !== 0 && preds[kind].length >= 2 && succ[kind].length >= 2);
  return { kinds, final, spine, col, lane, hubs, starts: starts.length ? starts : [first] };
}

export const widthOf = (m: Manifest) => Math.min(190, Math.max(100, ...m.states.map((state) => human(state.kind).length * 7.4 + 42)));

const cache = new WeakMap<Manifest, Map<string, Layout>>();
/**
 * More room for a state's box: the token's, which shows its data under its name. `alone`: only this box
 * is wider (a picked state, opened); the others in its column or lane keep their own width, centred in it.
 */
export type Extra = Record<string, { h?: number; w?: number; alone?: boolean }>;
/** The machine's drawing. `extra`: a bigger box for a state; a wider one widens its whole column. */
export function layout(m: Manifest, extra: Extra = {}, path?: string[], dir: Direction = "horizontal"): Layout {
  const key = JSON.stringify([extra, path, dir]);
  const hit = cache.get(m)?.get(key);
  if (hit) return hit;
  const made = compute(m, extra, path, dir);
  if (!cache.has(m)) cache.set(m, new Map());
  cache.get(m)!.set(key, made);
  return made;
}

type Raw = { id: string; from: string; to: string; events: string[]; s: Side; t: Side; how: "straight" | "arc" | "elbow" | "channel" | "round"; back: boolean };

// From here on, in the main/cross terms above: `x` is along the path and `y` across it. Horizontal, those
// are the page's x and y. Vertical, they're swapped at the end.
/** `given`: a plan to try instead of the machine's own. `rough`: without tracks, to weigh plans quickly. */
function compute(m: Manifest, extra: Extra, path: string[] | undefined, dir: Direction, given?: Plan, rough = false): Layout {
  const { kinds, final, spine, col, lane, starts, over, round } = given ?? plan(m, path);
  const vertical = dir === "vertical";
  const w = widthOf(m);
  const gap = vertical ? RANK_GAP_V : GAP;
  // Horizontal: every box in a column is as wide as the widest, and the columns after it move over to make
  // room. Vertical: a rank is as tall as its tallest box (the token's, with its data), and the ranks under it move down.
  const cols = Math.max(0, ...kinds.map((kind) => col[kind])) + 1;
  const colW = Array.from({ length: cols }, (_, c) =>
    vertical ? Math.max(H, ...kinds.filter((kind) => col[kind] === c).map((kind) => H + (extra[kind]?.h ?? 0))) : Math.max(w, ...kinds.filter((kind) => col[kind] === c).map((kind) => extra[kind]?.w ?? 0)),
  );
  const colX = colW.map((_, c) => colW.slice(0, c).reduce((sum, each) => sum + each + gap, 0));
  // A box made taller (the token's, with its data) pushes the lanes under it down by as much, so it
  // never grows into the state below it, or the arrows that turn between them.
  const lanes = kinds.map((kind) => lane[kind]);
  const grow = (l: number) => Math.max(0, ...kinds.filter((kind) => lane[kind] === l).map((kind) => extra[kind]?.h ?? 0));
  const laneY = (l: number) => {
    let y = l * LANE;
    for (let above = Math.min(0, ...lanes); above < l; above++) y += grow(above);
    return y;
  };
  // Vertical: a lane is a column of boxes, all as wide as its widest, centred on the path's lane at 0.
  const laneW = (l: number) => Math.max(w, ...kinds.filter((kind) => lane[kind] === l).map((kind) => extra[kind]?.w ?? 0));
  // A straight arrow between neighbours has nowhere else for its event
  // label. Reserve its width in just that gap, before placing the boxes.
  const gapsByLane = new Map<number, number>();
  if (vertical) {
    const inputs = new Set(m.events.filter((e) => e.fields.length).map((e) => e.type));
    for (const { from, to, event } of m.transitions) {
      if (!to || col[from] !== col[to] || Math.abs(lane[from] - lane[to]) !== 1) continue;
      const left = Math.min(lane[from], lane[to]);
      // Diagram scales text up to 1.25 and adds icons for timed,
      // input and blocked events. Leave 8px clear of each box.
      const timer = m.states.find((state) => state.kind === from)?.timers.some((item) => item.event === event);
      const icons = (timer ? 28 * 1.25 : 0) + (inputs.has(event) ? 16 : 0) + 17;
      const width = Math.ceil(36 + textW(human(event), 12 * 1.25) + icons) + 16;
      gapsByLane.set(left, Math.max(gapsByLane.get(left) ?? LANE_GAP_V, width));
    }
  }
  const laneGap = (left: number) => gapsByLane.get(left) ?? LANE_GAP_V;
  const laneStart = (l: number): number => (l === 0 ? -laneW(0) / 2 : l > 0 ? laneStart(l - 1) + laneW(l - 1) + laneGap(l - 1) : laneStart(l + 1) - laneGap(l) - laneW(l));
  /** Where a lane's boxes begin, across the path: what an arrow running in the gap before it keeps clear of. */
  const crossStart = (l: number) => (vertical ? laneStart(l) : laneY(l) - H / 2);
  // A box's width across its lane (vertical) or column: the widest of the others there, unless it grows alone.
  const own = (kind: string, room: number, group: (other: string) => boolean) =>
    extra[kind]?.alone ? room : Math.max(w, ...kinds.filter((other) => group(other) && !extra[other]?.alone).map((other) => extra[other]?.w ?? 0));
  const boxes: Record<string, Box> = {};
  for (const kind of kinds) {
    const x = colX[col[kind]];
    if (vertical) {
      // Its own height (only the token's grows), its name at the top of its rank, so names in a rank line up.
      const room = laneW(lane[kind]);
      const bh = own(kind, room, (other) => lane[other] === lane[kind]);
      const y = laneStart(lane[kind]) + (room - bh) / 2;
      boxes[kind] = { kind, col: col[kind], lane: lane[kind], x, y, w: H + (extra[kind]?.h ?? 0), h: bh, cx: x + H / 2, cy: y + bh / 2, final: final.has(kind), spine: spine.includes(kind) };
      continue;
    }
    const cy = laneY(lane[kind]);
    const bw = own(kind, colW[col[kind]], (other) => col[other] === col[kind]);
    const bx = x + (colW[col[kind]] - bw) / 2;
    boxes[kind] = { kind, col: col[kind], lane: lane[kind], x: bx, y: cy - H / 2, w: bw, h: H + (extra[kind]?.h ?? 0), cx: bx + bw / 2, cy, final: final.has(kind), spine: spine.includes(kind) };
  }
  const at = (c: number, l: number) => kinds.some((kind) => col[kind] === c && lane[kind] === l);
  const start: Pt = { x: -START, y: vertical ? 0 : laneY(0) };

  // A hub's arrow that goes round the far side (plan.round): out of the hub by the side toward the end it
  // goes past (or, with a state beyond it in its lane, by its outer side), along past that end, across
  // the far side of the drawing, and into the other state's far side. Only for a state on the path or
  // past it whose far side is open: nothing further out in its column.
  type Round = { hub: Box; out: boolean; end: 1 | -1; exit: Side; far: Side };
  const roundOf = (from: string, to: string): Round | undefined => {
    // A hub's arrow to the state next to it in its own column (Failed's Mark sent, to Sent beside it) is a
    // short straight hop that shares no bus: it stays one, not a trip round the whole drawing.
    if (route(boxes[from], boxes[to]).how === "straight") return;
    for (const [kind, other, out] of [[to, from, false], [from, to, true]] as const) {
      const end = round[`${kind}|${out ? "out" : "in"}`];
      if (!end) continue;
      const s = Math.sign(lane[kind]);
      if (!s || lane[other] * s > 0 || kinds.some((each) => col[each] === col[other] && lane[each] * s < lane[other] * s)) continue;
      const e = end === "right" ? 1 : -1;
      const clear = !kinds.some((each) => lane[each] === lane[kind] && (col[each] - col[kind]) * e > 0);
      const outer = !kinds.some((each) => col[each] === col[kind] && lane[each] * s > lane[kind] * s);
      if (!clear && !outer) continue;
      return { hub: boxes[kind], out, end: e, exit: clear ? (e > 0 ? "right" : "left") : s > 0 ? "bottom" : "top", far: s > 0 ? "top" : "bottom" };
    }
  };
  const rounds = new Map<string, Round>();

  // One arrow per pair of states, with every event that takes it.
  const pairs = new Map<string, Raw>();
  const stays = new Map<string, string[]>();
  for (const item of m.transitions) {
    if (item.from === "start" || !boxes[item.from]) continue;
    if (item.to === null || item.to === item.from) {
      if (!stays.get(item.from)?.includes(item.event)) stays.set(item.from, [...(stays.get(item.from) ?? []), item.event]);
      continue;
    }
    if (!boxes[item.to]) continue;
    const id = `${item.from}>${item.to}`;
    let pair = pairs.get(id);
    if (!pair) {
      pair = { id, from: item.from, to: item.to, events: [], ...route(boxes[item.from], boxes[item.to]) };
      const r = roundOf(item.from, item.to);
      if (r) {
        rounds.set(id, r);
        [pair.s, pair.t] = r.out ? [r.exit, r.far] : [r.far, r.exit];
        pair.how = "round";
      }
    }
    if (!pair.events.includes(item.event)) pair.events.push(item.event);
    pairs.set(id, pair);
  }

  // How an arrow gets from a to b: straight along a lane, an arc over the
  // states between, or a turn through the gap between two lanes.
  function route(a: Box, b: Box): Pick<Raw, "s" | "t" | "how" | "back"> {
    const [dc, dl] = [b.col - a.col, b.lane - a.lane];
    const between = (l: number) => {
      for (let c = Math.min(a.col, b.col) + 1; c < Math.max(a.col, b.col); c++) if (at(c, l)) return true;
      return false;
    };
    if (dl === 0) {
      if (dc > 0 && !between(a.lane)) return { s: "right", t: "left", how: "straight", back: false };
      const side = a.lane > 0 ? "bottom" : a.lane < 0 ? "top" : over;
      return { s: side, t: side, how: "arc", back: dc < 0 };
    }
    const s = dl > 0 ? "bottom" : "top";
    // Straight down (or up) the column, unless a state is in the way: then around it, through the gap beside the column.
    let inWay = false;
    for (let l = Math.min(a.lane, b.lane) + 1; l < Math.max(a.lane, b.lane); l++) inWay ||= at(a.col, l);
    if (dc === 0) return { s, t: dl > 0 ? "top" : "bottom", how: inWay ? "channel" : "straight", back: false };
    // Down (or up) the source's column and straight into the target's side, if nothing is in the way...
    let blocked = between(b.lane) || at(a.col, b.lane);
    for (let l = Math.min(a.lane, b.lane) + 1; l < Math.max(a.lane, b.lane); l++) blocked ||= at(a.col, l);
    if (!blocked) return { s, t: dc > 0 ? "left" : "right", how: "elbow", back: dc < 0 };
    // ...or else along the gap beside the target's lane, and in through its top or bottom.
    return { s, t: dl > 0 ? "top" : "bottom", how: "channel", back: dc < 0 };
  }

  // Arrows that turn through the gap above a lane run as buses: every arrow into one lower state from
  // above (Delete, from four states), or out of it upward (Lift, to seven), shares one trunk and one port
  // on that state, and meets the trunk like a junction. So two arrows never run along the same line
  // looking like one, and a hub's dozen arrows read as two. Buses in the same gap run a few px apart.
  const busOf = new Map<string, string>();
  const buses = new Map<string, { lower: Box; xs: number[] }>();
  for (const raw of pairs.values()) {
    if (raw.how !== "channel") continue;
    const down = boxes[raw.to].lane > boxes[raw.from].lane;
    const lower = boxes[down ? raw.to : raw.from];
    const key = `${lower.kind}|${down ? "in" : "out"}|${raw.back}`;
    busOf.set(raw.id, key);
    const bus = buses.get(key) ?? { lower, xs: [lower.cx] };
    bus.xs.push(boxes[down ? raw.from : raw.to].cx);
    buses.set(key, bus);
  }
  const trunk = new Map<string, number>();
  const gaps = new Map<number, string[]>();
  for (const [key, bus] of buses) gaps.set(bus.lower.lane, [...(gaps.get(bus.lower.lane) ?? []), key]);
  for (const [lane, keys] of gaps) {
    // The shortest bus runs nearest its lane, so short hops stay tight and long runs pass over them.
    const wide = (key: string) => Math.max(...buses.get(key)!.xs) - Math.min(...buses.get(key)!.xs);
    keys.sort((p, q) => wide(p) - wide(q));
    const step = Math.min(7, 36 / Math.max(1, keys.length - 1));
    keys.forEach((key, index) => trunk.set(key, crossStart(lane) - CHANNEL - index * step));
  }

  // Where each arrow meets a box: spread along the side, in the order of where they come from, so they don't cross.
  // A hub's arrows round the far side leave it by one port, as a bus; at the other end they turn toward the end they go past.
  type End = { raw: Raw; other: Box; end: "s" | "t"; bus?: string; way?: number };
  const ends: Record<string, End[]> = {};
  for (const raw of pairs.values()) {
    const r = rounds.get(raw.id);
    if (r) {
      const bus = `round|${r.hub.kind}|${r.out}`;
      const [hubEnd, farEnd] = r.out ? (["s", "t"] as const) : (["t", "s"] as const);
      const other = boxes[r.out ? raw.to : raw.from];
      (ends[`${r.hub.kind}|${r.exit}`] ??= []).push({ raw, other, end: hubEnd, bus, way: r.end });
      (ends[`${other.kind}|${r.far}`] ??= []).push({ raw, other: r.hub, end: farEnd, way: r.end });
      continue;
    }
    const bus = busOf.get(raw.id);
    const down = boxes[raw.to].lane > boxes[raw.from].lane;
    // Arrows that turn into the same side of a state from the same way (Cancel, from three states) each come
    // in at a point of their own. They used to join one run and share its port, and the names on that shared
    // run looked like every arrow's, with the rest unnamed (Mike, 23 Nov: "every arrow its own line").
    (ends[`${raw.from}|${raw.s}`] ??= []).push({ raw, other: boxes[raw.to], end: "s", bus: bus && !down ? bus : undefined });
    (ends[`${raw.to}|${raw.t}`] ??= []).push({ raw, other: boxes[raw.from], end: "t", bus: bus && down ? bus : undefined });
  }
  const offset = new Map<string, number>();
  for (const [key, list] of Object.entries(ends)) {
    const [kind, side] = key.split("|") as [string, Side];
    const box = boxes[kind];
    if (side === "left" || side === "right") {
      // An arrow along the lane stays on its centre line. The others step away from it, toward where they come
      // from: the nearest across first, and of those as near, the one from furthest along, so its run along the
      // lane passes beyond the others' drops into it rather than across them. With arrows from one way only and
      // none on the centre line, they spread over the whole side. Vertical, the side is a box's width: room to
      // set them a track apart.
      const room = box.h;
      const sides = [-1, 1].map((sign) => {
        const group = list
          .filter((item) => Math.sign(item.other.cy - box.cy) === sign)
          .sort((p, q) => Math.abs(p.other.cy - box.cy) - Math.abs(q.other.cy - box.cy) || Math.abs(q.other.cx - box.cx) - Math.abs(p.other.cx - box.cx));
        const slots: End[][] = [];
        for (const item of group) {
          const slot = item.bus ? slots.find((other) => other[0].bus === item.bus) : undefined;
          if (slot) slot.push(item);
          else slots.push([item]);
        }
        return { sign, slots };
      });
      const lone = !list.some((item) => Math.sign(item.other.cy - box.cy) === 0) && sides.filter(({ slots }) => slots.length).length === 1;
      const most = vertical ? TRACK + 4 : 9;
      for (const { sign, slots } of sides) {
        if (!slots.length) continue;
        if (lone) {
          const step = Math.min(most, (room * 0.7) / slots.length);
          // Centred on the side: the first (nearest across) furthest from where they come from.
          slots.forEach((slot, index) => slot.forEach((item) => offset.set(`${item.raw.id}|${item.end}`, -sign * ((slots.length - 1) / 2 - index) * step)));
          continue;
        }
        const step = Math.min(most, (room * 0.36) / slots.length);
        slots.forEach((slot, index) => slot.forEach((item) => offset.set(`${item.raw.id}|${item.end}`, sign * (index + 1) * step)));
      }
      continue;
    }
    // Along a top or bottom: those that turn left, then those that go straight on, then those that turn
    // right. Of two that turn the same way, the one that turns nearer the box is nearer the way it turns,
    // so neither crosses the other: an arc nested over another has its ends outside the other's. A bus
    // takes one place, where its nearest member would. (The tracks pass may still reorder them.)
    const way = (item: End) => item.way ?? Math.sign(item.other.cx - box.cx);
    const reach = (item: End) => (item.raw.how === "round" ? 1e4 : item.raw.how === "arc" ?Math.min(78, 28 + 11 * Math.abs(item.other.col - box.col)) : item.raw.how === "straight" ? Infinity : Math.abs(item.other.cy - box.cy));
    const slots: End[][] = [];
    for (const item of list) {
      const slot = item.bus ? slots.find((other) => other[0].bus === item.bus) : undefined;
      if (slot) slot.push(item);
      else slots.push([item]);
    }
    const lead = (slot: End[]) => slot.reduce((best, item) => (Math.abs(item.other.cx - box.cx) < Math.abs(best.other.cx - box.cx) ? item : best));
    slots.sort((p, q) => {
      const [a, b] = [lead(p), lead(q)];
      if (way(a) !== way(b)) return way(a) - way(b);
      // Equal reach (two arcs between the same states): by name, mirrored at the other end, so they nest.
      return (way(a) || 1) * (reach(b) - reach(a)) || (a.raw.id < b.raw.id ? -1 : 1) * (way(a) < 0 ? -1 : 1);
    });
    let step = Math.min(18, (box.w * 0.7) / slots.length);
    // A side with the state's loop on it (at its left corner, out to about 34px along) and an arrow round the far
    // side coming in keeps its ports past the loop. (Elsewhere the tracks pass weighs it.)
    let centre = 0;
    if (stays.has(kind) && side === (box.lane > 0 ? "bottom" : "top") && list.some((item) => item.raw.how === "round")) {
      const [lo, hi] = [box.x + 34 - box.cx, box.w / 2 - 5];
      const half = (slots.length - 1) / 2;
      if (hi >= lo) {
        step = Math.min(step, slots.length > 1 ? (hi - lo) / (slots.length - 1) : step);
        // A quarter along from the centre, where a wide box has room: the loop's name runs out to its right.
        centre = Math.min(hi - half * step, Math.max(lo + half * step, box.w / 4));
      }
    }
    slots.forEach((slot, index) => slot.forEach((item) => offset.set(`${item.raw.id}|${item.end}`, centre + (index - (slots.length - 1) / 2) * step)));
  }
  const port = (box: Box, side: Side, off: number): Pt =>
    side === "left" ? { x: box.x, y: box.cy + off } : side === "right" ? { x: box.x + box.w, y: box.cy + off } : side === "top" ? { x: box.cx + off, y: box.y } : { x: box.cx + off, y: box.y + box.h };

  const edges: Edge[] = [];
  const add = (id: string, from: string, to: string, events: string[], side: Side, shape: { d: string; poly: Pt[] }, how: Edge["how"] = "straight") => {
    const stay = how === "loop";
    const onSpine = !stay && (from === "start" ? to === spine[0] : spine.indexOf(to) === spine.indexOf(from) + 1 && spine.includes(from));
    edges.push({ id, from, to, events, stay, spine: onSpine, stem: false, side, how, ...shape, len: length(shape.poly), head: head(shape.poly) });
  };
  for (const raw of pairs.values()) {
    if (raw.how === "round") continue; // below, once the rest is drawn
    const [a, b] = [boxes[raw.from], boxes[raw.to]];
    const p0 = port(a, raw.s, offset.get(`${raw.id}|s`) ?? 0);
    const p1 = port(b, raw.t, offset.get(`${raw.id}|t`) ?? 0);
    if (raw.how === "arc") {
      const up = raw.s === "top" ? -1 : 1;
      // How high its top is: the curve's controls are a third higher again, so its top touches its frame.
      const lift = up * Math.min(78, 28 + 11 * Math.abs(b.col - a.col));
      // Drawn as a curve on its frame (up, across, down), which is laid out like any other arrow first.
      // Its top is level, past the further of its ends (the token's box is taller).
      const top = up < 0 ? Math.min(p0.y, p1.y) + lift : Math.max(p0.y, p1.y) + lift;
      add(raw.id, raw.from, raw.to, raw.events, raw.s, lines([p0, { x: p0.x, y: top }, { x: p1.x, y: top }, p1]), "arc");
    } else if (raw.how === "elbow") add(raw.id, raw.from, raw.to, raw.events, raw.s, lines([p0, { x: p0.x, y: p1.y }, p1]), "elbow");
    else if (raw.how === "channel") {
      const down = b.lane > a.lane;
      const [upper, lower] = down ? [a, b] : [b, a];
      const [pu, pl] = down ? [p0, p1] : [p1, p0];
      const y = trunk.get(busOf.get(raw.id)!)!;
      // The long run down (or up) is in the upper state's column. With a state in the way there, it
      // steps into the gap beside that column instead of passing behind the state's box.
      let blocked = false;
      for (let l = Math.min(a.lane, b.lane) + 1; l < Math.max(a.lane, b.lane); l++) blocked ||= at(upper.col, l);
      let pts: Pt[];
      if (!blocked) pts = Math.abs(pu.x - pl.x) < 14 ? [pu, { x: pu.x, y: pl.y }] : [pu, { x: pu.x, y }, { x: pl.x, y }, pl];
      else {
        const toward = Math.sign(lower.col - upper.col) || 1;
        // An arrow back up runs a little inside one going down, so the two don't share a line.
        const inside = down ? 0 : 7;
        const gx = (toward > 0 ? colX[upper.col] + colW[upper.col] + gap / 2 : colX[upper.col] - gap / 2) - toward * inside;
        const below = Math.max(...Object.values(boxes).filter((box) => box.lane === upper.lane).map((box) => box.y + box.h)) + CHANNEL + inside;
        pts = [pu, { x: pu.x, y: below }, { x: gx, y: below }, { x: gx, y }, { x: pl.x, y }, pl];
      }
      add(raw.id, raw.from, raw.to, raw.events, raw.s, lines(down ? pts : pts.reverse()), "channel");
    } else if (raw.s === "right") add(raw.id, raw.from, raw.to, raw.events, raw.s, lines([{ x: p0.x, y: a.cy }, { x: p1.x, y: b.cy }]));
    else add(raw.id, raw.from, raw.to, raw.events, raw.s, lines([p0, { x: p0.x, y: p1.y }]));
  }
  // The events that keep a row where it is: one small loop at the box's left corner, on the side away
  // from the happy path (below it, the bottom), where the buses don't run.
  for (const [kind, events] of stays) {
    const box = boxes[kind];
    const under = box.lane > 0;
    const [x, y, up] = [box.x + 14, under ? box.y + box.h : box.y, under ? 1 : -1];
    add(`${kind}>${kind}`, kind, kind, events, under ? "bottom" : "top", cubic({ x, y }, { x: x - 13, y: y + up * 25 }, { x: x + 27, y: y + up * 25 }, { x: x + 14, y }), "loop");
  }
  // How a row is born: from the start dot to each state a start event picks.
  for (const kind of starts) {
    const box = boxes[kind];
    if (!box) continue;
    const events = unique(m.transitions.filter((item) => item.from === "start" && item.to === kind).map((item) => item.event));
    const to = { x: box.x, y: box.cy };
    add(`start>${kind}`, "start", kind, events, "right", box.lane === 0 && box.col === 0 ? lines([{ x: start.x + 5, y: start.y }, to]) : lines([{ x: start.x, y: start.y + 5 * Math.sign(box.cy - start.y) }, { x: start.x, y: box.cy }, to]));
  }
  // The arrows round the far side, outside everything else: past the end, then along the far side with
  // room for a door or a name on the short run into each state (a name is wide, vertical).
  if (rounds.size) {
    const xs = [start.x, ...kinds.flatMap((kind) => [boxes[kind].x, boxes[kind].x + boxes[kind].w]), ...edges.flatMap((edge) => edge.poly.map((p) => p.x))];
    const ys = [start.y, ...kinds.flatMap((kind) => [boxes[kind].y, boxes[kind].y + boxes[kind].h]), ...edges.flatMap((edge) => edge.poly.map((p) => p.y))];
    const [past, far] = vertical ? [36, LANE_GAP_V] : [36, 48];
    for (const raw of pairs.values()) {
      const r = rounds.get(raw.id);
      if (!r) continue;
      const s = Math.sign(r.hub.lane);
      const other = boxes[r.out ? raw.to : raw.from];
      const ph = port(r.hub, r.exit, offset.get(`${raw.id}|${r.out ? "s" : "t"}`) ?? 0);
      const px = port(other, r.far, offset.get(`${raw.id}|${r.out ? "t" : "s"}`) ?? 0);
      const xEnd = r.end > 0 ? Math.max(...xs) + past : Math.min(...xs) - past;
      const yFar = s > 0 ? Math.min(...ys) - far : Math.max(...ys) + far;
      const yNear = s > 0 ? Math.max(...ys) + past : Math.min(...ys) - past;
      const around = r.exit === "top" || r.exit === "bottom" ? [ph, { x: ph.x, y: yNear }, { x: xEnd, y: yNear }] : [ph, { x: xEnd, y: ph.y }];
      const pts = [...around, { x: xEnd, y: yFar }, { x: px.x, y: yFar }, px];
      add(raw.id, raw.from, raw.to, raw.events, raw.s, lines(r.out ? pts : pts.reverse()), "round");
    }
  }

  // Arrows that would run along one line, or too close beside each other, get a track each, in the
  // order that crosses least; arrows leaving one side of a box are ordered the same way, so the port
  // nearest a turn is the arrow that turns there. An arc takes part by its frame: its ends and its
  // height, so arcs over one another nest.
  const fixed = (edge: Edge) => edge.stay || edge.from === "start" || (edge.how === "straight" && edge.side === "right");
  if (!rough) nudge(edges, boxes, fixed, vertical);
  for (const edge of edges) {
    if (edge.how !== "arc") continue;
    const [p0, c1, c2, p1] = edge.poly;
    Object.assign(edge, cubic(p0, { x: c1.x, y: p0.y + ((c1.y - p0.y) * 4) / 3 }, { x: c2.x, y: p1.y + ((c2.y - p1.y) * 4) / 3 }, p1));
    edge.len = length(edge.poly);
    edge.head = head(edge.poly);
  }

  // Each state off the happy path keeps one arrow in, drawn faintly when nothing else is, so no state floats
  // loose: from the last state on the path that leads to it (the shortest), else from the nearest state, else its birth.
  // A state whose arrows from the path all go round the far side (Suspended) is tied by a short one instead,
  // from a state that's tied itself, so it doesn't hang off a loop round the whole drawing, or float.
  const tied = new Set(spine);
  for (const kind of [...kinds].sort((p, q) => col[p] - col[q] || Math.abs(lane[p]) - Math.abs(lane[q]))) {
    if (spine.includes(kind)) continue;
    const into = edges.filter((edge) => edge.to === kind && !edge.stay);
    const pick = (list: Edge[]) => list.sort((p, q) => p.len - q.len)[0];
    const fromPath = into.filter((edge) => edge.from !== "start" && spine.includes(edge.from));
    const short = into.some((edge) => edge.how === "round") ? pick(into.filter((edge) => edge.how !== "round" && tied.has(edge.from))) : undefined;
    const stem = pick(fromPath.filter((edge) => edge.how !== "round")) ?? short ?? pick(fromPath) ?? pick(into.filter((edge) => edge.from !== "start")) ?? into[0];
    if (!stem) continue;
    stem.stem = true;
    if (tied.has(stem.from)) tied.add(kind);
  }

  if (vertical) {
    // Main and cross become y and x: each box, point and path is turned, and each side with it.
    const turn = (p: Pt): Pt => ({ x: p.y, y: p.x });
    const sides: Record<Side, Side> = { left: "top", right: "bottom", top: "left", bottom: "right" };
    for (const kind of kinds) {
      const b = boxes[kind];
      boxes[kind] = { ...b, x: b.y, y: b.x, w: b.h, h: b.w, cx: b.cy, cy: b.cx };
    }
    for (const edge of edges) {
      edge.poly = edge.poly.map(turn);
      // A path is pairs of numbers, "x,y", after M, L, Q and C: swapping each pair turns it.
      edge.d = edge.d.replace(/(-?\d*\.?\d+(?:e[-+]?\d+)?),(-?\d*\.?\d+(?:e[-+]?\d+)?)/g, "$2,$1");
      edge.head = head(edge.poly);
      edge.side = sides[edge.side];
    }
    Object.assign(start, turn(start));
  }
  // Room around it for doors and names: more across the path, where they sit beside the arrows.
  const [padX, padY] = vertical ? [46, 30] : [20, 46];
  const xs = [start.x, ...Object.values(boxes).flatMap((box) => [box.x, box.x + box.w]), ...edges.flatMap((edge) => edge.poly.map((p) => p.x))];
  const ys = [start.y, ...Object.values(boxes).flatMap((box) => [box.y, box.y + box.h]), ...edges.flatMap((edge) => edge.poly.map((p) => p.y))];
  const [x0, x1, y0, y1] = [Math.min(...xs) - padX, Math.max(...xs) + padX, Math.min(...ys) - padY, Math.max(...ys) + padY];
  return { dir, boxes, kinds, edges, byId: Object.fromEntries(edges.map((edge) => [edge.id, edge])), start, spine, x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// ------------------------------------------------------------------ Tracks

/** How far apart two arrows run side by side: far enough to tell apart, and to follow each. */
const TRACK = 12;
/** How far apart arrows into one long side of a state are set, at most, when the side has room. */
const SPREAD = 28;
/** One straight run of an arrow: constant in `axis`, from `lo` to `hi` along the other. A run from a port is held to its side. */
type Run = { edge: Edge; i: number; at: number; lo: number; hi: number; fixed: boolean; ports: { key: string; lo: number; hi: number }[] };

/**
 * Gives every run its own track. Runs of different arrows that would lie on one line, or closer than a
 * track apart, form a group, as do the runs that leave one side of a box. Each group's runs are set a
 * track apart, in whichever order crosses the fewest other arrows and runs behind the fewest boxes, so
 * the port nearest a turn is the arrow that turns there, and two arrows never share a line unless they
 * share a port (a bus, or a join, which is one line on purpose). Fixed arrows (the happy path, arcs,
 * loops) hold still, and the others are set around them. Runs along the path first (an arc's top, a
 * trunk), then across it (ports, drops), twice.
 */
function nudge(edges: Edge[], boxes: Record<string, Box>, fixed: (edge: Edge) => boolean, vertical = false) {
  const movable = edges.filter((edge) => !fixed(edge));
  // An arc's frame keeps its four points: it's turned back into a curve from them.
  for (const edge of movable) if (edge.how !== "arc") edge.poly = simplify(edge.poly);
  const list = Object.values(boxes);
  const near = (p: Pt, q: Pt) => Math.abs(p.x - q.x) < 0.5 && Math.abs(p.y - q.y) < 0.5;
  const sharePort = (a: Edge, b: Edge) => near(a.poly[0], b.poly[0]) || near(a.poly[a.poly.length - 1], b.poly[b.poly.length - 1]);
  // Up to three rounds, until a round moves nothing: spreading one group can bring it near another.
  let calm = 0;
  for (const axis of ["y", "x", "y", "x", "y", "x"] as const) {
    if (calm >= 2) break;
    calm++;
    const other = axis === "x" ? "y" : "x";
    const runs: Run[] = [];
    for (const edge of edges) {
      if (edge.stay) continue;
      const p = edge.poly;
      for (let i = 0; i < p.length - 1; i++) {
        const [a, b] = [p[i], p[i + 1]];
        if (Math.abs(a[axis] - b[axis]) > 0.5 || Math.abs(a[other] - b[other]) < 0.5) continue;
        const run: Run = { edge, i, at: a[axis], lo: Math.min(a[other], b[other]), hi: Math.max(a[other], b[other]), fixed: fixed(edge), ports: [] };
        for (const [box, pt] of [[i === 0 ? boxes[edge.from] : undefined, a], [i === p.length - 2 ? boxes[edge.to] : undefined, b]] as const) {
          if (!box) continue;
          // Along a top or bottom, anywhere but the corners. Along a left or right, near the name's row; vertical,
          // that side is the box's width across the page, so anywhere but its corners. (Held to ±15 px, arrows
          // into one side of a state ended up 7 px apart, one bundle: Mike, 23 Nov.) A short side (a box's
          // end, vertical) uses all of it but its rounded corners.
          const reach = vertical ? Math.max(15, box.h / 2 - 12) : 15;
          const [lo, hi] = axis === "x" ? (box.w < 60 ? [box.x + 5, box.x + box.w - 5] : [box.x + 10, box.x + box.w - 10]) : [box.cy - reach, box.cy + reach];
          const side = axis === "x" ? (pt.y < box.cy ? "top" : "bottom") : pt.x < box.cx ? "left" : "right";
          run.ports.push({ key: `${box.kind}|${side}`, lo, hi });
        }
        runs.push(run);
      }
    }
    // Runs that are one line on purpose (a bus's trunk, a join) move as one: a unit.
    const unitOf = runs.map((_, index) => index);
    const find = (parent: number[], i: number): number => (parent[i] === i ? i : (parent[i] = find(parent, parent[i])));
    const overlap = (r: Run, s: Run) => Math.min(r.hi, s.hi) - Math.max(r.lo, s.lo);
    for (let i = 0; i < runs.length; i++)
      for (let j = i + 1; j < runs.length; j++)
        if (Math.abs(runs[i].at - runs[j].at) < 0.5 && overlap(runs[i], runs[j]) > 0.5 && sharePort(runs[i].edge, runs[j].edge)) unitOf[find(unitOf, i)] = find(unitOf, j);
    // Units that are too close, or leave one side of a box, are a group.
    const groupOf = runs.map((_, index) => index);
    for (let i = 0; i < runs.length; i++)
      for (let j = i + 1; j < runs.length; j++) {
        if (find(unitOf, i) === find(unitOf, j) || runs[i].edge === runs[j].edge) continue;
        const close = Math.abs(runs[i].at - runs[j].at) < TRACK - 0.5 && overlap(runs[i], runs[j]) > 2;
        const side = runs[i].ports.some((port) => runs[j].ports.some((mine) => mine.key === port.key));
        if (close || side) groupOf[find(groupOf, find(unitOf, i))] = find(groupOf, find(unitOf, j));
      }
    const groups = new Map<number, Map<number, Run[]>>();
    runs.forEach((run, index) => {
      const units = groups.get(find(groupOf, find(unitOf, index))) ?? new Map<number, Run[]>();
      units.set(find(unitOf, index), [...(units.get(find(unitOf, index)) ?? []), run]);
      groups.set(find(groupOf, find(unitOf, index)), units);
    });
    for (const unitMap of groups.values()) {
      const units = [...unitMap.values()].sort((p, q) => p[0].at - q[0].at);
      if (units.length < 2 || units.every((unit) => unit.some((run) => run.fixed))) continue;
      // A track apart, closer if the runs on one side of a box need it to fit. Arcs further: their curves
      // lean in toward each other between their tops and their ends.
      let step = units.some((unit) => unit.some((run) => run.edge.how === "arc")) ? TRACK * 2 : TRACK;
      const sides = new Map<string, { n: number; room: number }>();
      for (const unit of units)
        for (const port of new Map(unit.flatMap((run) => run.ports.map((item) => [item.key, item] as const))).values()) {
          const seen = sides.get(port.key) ?? { n: 0, room: port.hi - port.lo };
          sides.set(port.key, { ...seen, n: seen.n + 1 });
        }
      for (const { n, room } of sides.values()) if (n > 1) step = Math.min(step, room / (n - 1));
      // Arrows that all come into (or leave) one long side, with nothing else in the group, spread out along it, up
      // to SPREAD apart, so each reads as its own arrow with room for its own name, not one bundle.
      const [only] = sides.size === 1 ? [...sides.values()] : [];
      if (only && only.n === units.length && only.room >= 60 && !units.some((unit) => unit.some((run) => run.fixed || run.edge.how === "arc"))) step = Math.min(SPREAD, only.room / (only.n - 1));
      const anchor = units.findIndex((unit) => unit.some((run) => run.fixed));
      const centre = units.reduce((sum, unit) => sum + unit[0].at, 0) / units.length;
      // Runs between boxes (not from a port) stay in the gap they run in: closer together if they must.
      let gap: [number, number] = [-Infinity, Infinity];
      if (!sides.size) {
        const [from, to] = [Math.min(...units.flat().map((run) => run.lo)), Math.max(...units.flat().map((run) => run.hi))];
        let inside = false;
        for (const box of list) {
          const [o0, o1] = other === "x" ? [box.x, box.x + box.w] : [box.y, box.y + box.h];
          if (o1 <= from + 1 || o0 >= to - 1) continue;
          const [b0, b1] = axis === "x" ? [box.x, box.x + box.w] : [box.y, box.y + box.h];
          if (b1 <= centre) gap[0] = Math.max(gap[0], b1 + 10);
          else if (b0 >= centre) gap[1] = Math.min(gap[1], b0 - 10);
          else inside = true;
        }
        if (inside) gap = [-Infinity, Infinity];
        else if (units.length > 1 && Number.isFinite(gap[1] - gap[0])) step = Math.max(5, Math.min(step, (gap[1] - gap[0]) / (units.length - 1)));
      }
      // What a move changes: each moving run and the runs either side of it. The rest stands still.
      const changing = new Map<Edge, Set<number>>();
      for (const unit of units)
        for (const run of unit) {
          if (run.fixed) continue;
          const set = changing.get(run.edge) ?? new Set<number>();
          for (const i of [run.i - 1, run.i, run.i + 1]) if (i >= 0 && i < run.edge.poly.length - 1) set.add(i);
          changing.set(run.edge, set);
        }
      const still = edges.flatMap((edge) => edge.poly.slice(1).flatMap((p, i) => (changing.get(edge)?.has(i) ? [] : [{ edge, seg: [edge.poly[i], p] as [Pt, Pt] }])));
      // Each changing run only meets what's near where it could go: the band the group's tracks span.
      const span = (units.length + 1) * step + 40;
      const band = [Math.min(...units.map((unit) => unit[0].at)) - span, Math.max(...units.map((unit) => unit[0].at)) + span];
      const live = [...changing].flatMap(([edge, set]) =>
        [...set].map((i) => {
          const [a, b] = [edge.poly[i], edge.poly[i + 1]];
          const box = { lo: Math.min(a[other], b[other]) - 1, hi: Math.max(a[other], b[other]) + 1, from: Math.min(band[0], a[axis], b[axis]), to: Math.max(band[1], a[axis], b[axis]) };
          const meets = (seg: [Pt, Pt]) => Math.max(seg[0][other], seg[1][other]) >= box.lo && Math.min(seg[0][other], seg[1][other]) <= box.hi && Math.max(seg[0][axis], seg[1][axis]) >= box.from && Math.min(seg[0][axis], seg[1][axis]) <= box.to;
          return { edge, i, still: still.filter((item) => item.edge !== edge && !sharePort(edge, item.edge) && meets(item.seg)), boxes: list.filter((item) => meets([{ x: item.x, y: item.y }, { x: item.x + item.w, y: item.y + item.h }])) };
        }),
      );
      const place = (order: Run[][]) => {
        let at: number[];
        if (anchor >= 0) {
          const k = order.indexOf(units[anchor]);
          at = order.map((_, index) => units[anchor][0].at + (index - k) * step);
        } else {
          at = order.map((_, index) => centre + (index - (order.length - 1) / 2) * step);
          // Slid as a whole to keep every port on its side.
          let [lo, hi] = [gap[0] - at[0], gap[1] - at[at.length - 1]];
          order.forEach((unit, index) => unit.forEach((run) => run.ports.forEach((port) => ([lo, hi] = [Math.max(lo, port.lo - at[index]), Math.min(hi, port.hi - at[index])]))));
          const shift = lo <= hi ? Math.min(hi, Math.max(lo, 0)) : (lo + hi) / 2;
          at = at.map((value) => value + shift);
        }
        return at;
      };
      const apply = (order: Run[][], at: number[]) =>
        order.forEach((unit, index) =>
          unit.forEach((run) => {
            if (run.fixed) return;
            run.edge.poly[run.i][axis] = at[index];
            run.edge.poly[run.i + 1][axis] = at[index];
          }),
        );
      const cost = (order: Run[][]) => {
        const at = place(order);
        apply(order, at);
        let [crossings, through] = [0, 0];
        live.forEach(({ edge, i, still: near, boxes: around }, index) => {
          const seg: [Pt, Pt] = [edge.poly[i], edge.poly[i + 1]];
          for (const other of near) if (cross(seg, other.seg)) crossings++;
          for (const other of live.slice(index + 1)) if (other.edge !== edge && !sharePort(edge, other.edge) && cross(seg, [other.edge.poly[other.i], other.edge.poly[other.i + 1]])) crossings++;
          for (const box of around) {
            const own = box.kind === edge.from || box.kind === edge.to;
            if (hitsRect(seg, inset({ l: box.x, t: box.y, r: box.x + box.w, b: box.y + box.h }, own ? 4 : 2))) through++;
          }
        });
        return crossings * 10 + through * 100 + order.reduce((sum, unit, index) => sum + Math.abs(at[index] - unit[0].at), 0) * 0.02;
      };
      const orders = units.length <= 5 ? permutations(units) : [units, [...units].reverse()];
      let best = units;
      let low = Infinity;
      for (const order of orders) {
        const value = cost(order);
        if (value < low - 1e-9) [best, low] = [order, value];
      }
      // A big group: from the best order, swap neighbours while that helps.
      for (let improved = units.length > 5; improved; ) {
        improved = false;
        for (let i = 0; i + 1 < best.length; i++) {
          const order = [...best];
          [order[i], order[i + 1]] = [order[i + 1], order[i]];
          const value = cost(order);
          if (value < low - 1e-9) [best, low, improved] = [order, value, true];
        }
      }
      const final = place(best);
      if (best.some((unit, index) => unit.some((run) => !run.fixed && Math.abs(run.at - final[index]) > 0.5))) calm = 0;
      apply(best, final);
      for (const unit of units) for (const run of unit) run.at = run.edge.poly[run.i][axis];
    }
  }
  for (const edge of movable) {
    if (edge.how === "arc") continue;
    Object.assign(edge, lines(edge.poly));
    edge.len = length(edge.poly);
    edge.head = head(edge.poly);
  }
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

/** A path without repeated points, or points in the middle of a straight run. */
function simplify(poly: Pt[]) {
  const out: Pt[] = [];
  for (const p of poly) {
    const q = { x: p.x, y: p.y };
    if (out.length && Math.abs(out[out.length - 1].x - q.x) < 0.5 && Math.abs(out[out.length - 1].y - q.y) < 0.5) continue;
    const [a, b] = [out[out.length - 2], out[out.length - 1]];
    if (a && b && ((Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - q.x) < 0.5) || (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - q.y) < 0.5))) out[out.length - 1] = q;
    else out.push(q);
  }
  return out;
}

// ------------------------------------------------------------------ Paths

const length = (poly: Pt[]) => poly.slice(1).reduce((sum, p, i) => sum + Math.hypot(p.x - poly[i].x, p.y - poly[i].y), 0);

/** The point `distance` along a path. */
export function along(poly: Pt[], distance: number): Pt {
  let left = Math.max(0, distance);
  for (let i = 1; i < poly.length; i++) {
    const size = Math.hypot(poly[i].x - poly[i - 1].x, poly[i].y - poly[i - 1].y);
    if (left <= size || i === poly.length - 1) {
      const f = size ? Math.min(1, left / size) : 0;
      return { x: poly[i - 1].x + (poly[i].x - poly[i - 1].x) * f, y: poly[i - 1].y + (poly[i].y - poly[i - 1].y) * f };
    }
    left -= size;
  }
  return poly[poly.length - 1];
}

// A chevron at the path's end, pointing the way it was going.
function head(poly: Pt[]) {
  const [a, b] = [poly[poly.length - 2], poly[poly.length - 1]];
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const wing = (turn: number) => `${(b.x - 7 * Math.cos(angle + turn)).toFixed(1)},${(b.y - 7 * Math.sin(angle + turn)).toFixed(1)}`;
  return `M${wing(-0.46)} L${b.x.toFixed(1)},${b.y.toFixed(1)} L${wing(0.46)}`;
}

// Straight runs with rounded corners.
function lines(pts: Pt[], r = 12) {
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [a, b, c] = [pts[i - 1], pts[i], pts[i + 1]];
    const [l1, l2] = [Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - b.x, c.y - b.y)];
    const rr = Math.min(r, l1 / 2, l2 / 2);
    if (!rr) continue;
    const q1 = { x: b.x - ((b.x - a.x) / l1) * rr, y: b.y - ((b.y - a.y) / l1) * rr };
    const q2 = { x: b.x + ((c.x - b.x) / l2) * rr, y: b.y + ((c.y - b.y) / l2) * rr };
    d += ` L${q1.x.toFixed(1)},${q1.y.toFixed(1)} Q${b.x},${b.y} ${q2.x.toFixed(1)},${q2.y.toFixed(1)}`;
  }
  const last = pts[pts.length - 1];
  return { d: `${d} L${last.x},${last.y}`, poly: pts };
}

function cubic(p0: Pt, c1: Pt, c2: Pt, p1: Pt) {
  const poly: Pt[] = [];
  for (let i = 0; i <= 20; i++) {
    const [t, u] = [i / 20, 1 - i / 20];
    poly.push({ x: u * u * u * p0.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * p1.x, y: u * u * u * p0.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * p1.y });
  }
  return { d: `M${p0.x},${p0.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p1.x},${p1.y}`, poly };
}

// ------------------------------------------------------------------ Doors

export const DOOR_H = 24;
/** A door to place: the arrow it's on, and how wide its pill is. */
export type DoorSpec = { key: string; edge: Edge; w: number };

/**
 * Where each door sits: on its own arrow, toward the state it leads to. On an
 * arrow along the lane, in the gap between the two states. On one that turns,
 * just past the turn, on the run toward its state. On an arc, at its top. A
 * door that would cover another moves further along its arrow.
 */
export function placeDoors(lay: Layout, kind: string, specs: DoorSpec[]): Record<string, Pt> {
  const box = lay.boxes[kind];
  const placed: Record<string, Pt> = {};
  if (!box) return placed;
  const rects: { x: number; y: number; w: number }[] = [];
  const hits = (at: Pt, w: number) => rects.some((other) => Math.abs(other.y - at.y) < DOOR_H + 4 && Math.abs(other.x - at.x) < (other.w + w) / 2 + 6);
  // Several events on one arrow line up along it, in the order the rules declare them.
  const seen = new Map<Edge, number>();
  let stayAt: Pt | undefined;
  for (const spec of specs) {
    const { edge, w } = spec;
    const nth = seen.get(edge) ?? 0;
    seen.set(edge, nth + 1);
    let at: Pt;
    if (edge.stay && lay.dir === "vertical") {
      // Vertical, its loop is on the box's side: the pills stack down beside it, their near ends in line.
      const out = edge.side === "left" ? -1 : 1;
      stayAt ??= { x: out < 0 ? box.x - 36 : box.x + box.w + 36, y: box.y + DOOR_H / 2 + 2 };
      at = { x: stayAt.x + (out * w) / 2, y: stayAt.y };
      for (let tries = 0; tries < 6 && hits(at, w); tries++) at = { x: at.x, y: at.y + DOOR_H + 6 };
      stayAt = { x: stayAt.x, y: at.y + DOOR_H + 6 };
    } else if (edge.stay) {
      // What keeps it where it is: a row of pills over (or under) its loop, left to right, wrapping when
      // the row gets long, so four of them don't climb a tower out of the drawing.
      const up = edge.side === "top" ? -1 : 1;
      const wrap = box.x + Math.max(box.w * 2.4, 340);
      stayAt ??= { x: box.x + 2, y: up < 0 ? box.y - 40 : box.y + box.h + 40 };
      if (stayAt.x + w > wrap && stayAt.x > box.x + 2) stayAt = { x: box.x + 2, y: stayAt.y + up * (DOOR_H + 6) };
      at = { x: stayAt.x + w / 2, y: stayAt.y };
      for (let tries = 0; tries < 6 && hits(at, w); tries++) at = { x: at.x, y: at.y + up * (DOOR_H + 6) };
      stayAt = { x: at.x + w / 2 + 6, y: at.y };
    } else {
      // Where it would like to be: just past the turn on an arrow that turns, else halfway. Then the
      // spots along its own arrow, nearest that first, and beside it; the one that covers no other
      // door, box or arrow wins, so a door never sits on a line that isn't its own.
      const poly = edge.poly;
      const first = Math.hypot(poly[1].x - poly[0].x, poly[1].y - poly[0].y);
      const turns = edge.how === "elbow" || edge.how === "channel" || edge.how === "round";
      const run = turns && poly.length > 2 ? Math.hypot(poly[2].x - poly[1].x, poly[2].y - poly[1].y) : 0;
      const want = turns ? first + Math.min(run / 2, 16 + w / 2) : edge.len / 2;
      const spots: { at: Pt; cost: number }[] = [];
      for (let d = 0; d < edge.len; d += 8)
        for (const sign of d ? [1, -1] : [1]) {
          const distance = want + sign * d;
          if (distance > 10 && distance < edge.len - 10) spots.push({ at: along(poly, distance), cost: d * 0.4 });
        }
      // A second door on a straight arrow or an arc may sit beside it: across it (vertical, to either
      // side; horizontal, above and below), or toward the lane an arc bridges. A first is always on it.
      const mid = along(poly, want);
      for (let k = 1; k <= (nth ? 3 : 0); k++) {
        if (edge.how === "arc") {
          const inward = lay.dir === "vertical" ? { x: 0, y: 1 } : { x: 0, y: edge.side === "top" ? 1 : -1 };
          spots.push({ at: { x: mid.x + inward.x * k * (DOOR_H + 5), y: mid.y + inward.y * k * (DOOR_H + 5) }, cost: 150 + 30 * k });
        } else if (edge.how === "straight")
          for (const sign of nth % 2 ? [-1, 1] : [1, -1])
            spots.push({ at: lay.dir === "vertical" && edge.side !== "bottom" && edge.side !== "top" ? { x: mid.x + sign * (w + 8) * k, y: mid.y } : { x: mid.x, y: mid.y + sign * (DOOR_H + 5) * k }, cost: 150 + 30 * k + (sign === (nth % 2 ? -1 : 1) ? 0 : 1) });
      }
      const others = lay.edges.filter((other) => other !== edge && !other.stay).map((other) => other.poly);
      const boxes = lay.kinds.map((other) => lay.boxes[other]);
      const score = ({ at: p, cost }: { at: Pt; cost: number }) => {
        const rect = { l: p.x - w / 2 + 1, t: p.y - DOOR_H / 2 + 1, r: p.x + w / 2 - 1, b: p.y + DOOR_H / 2 - 1 };
        // A clear spot further along a long arrow beats a nearby collision.
        let total = 100 * cost / (100 + cost) + (hits(p, w) ? 1000 : 0);
        for (const b of boxes) if (rect.l < b.x + b.w + 2 && b.x - 2 < rect.r && rect.t < b.y + b.h + 2 && b.y - 2 < rect.b) total += 300;
        for (const other of others) if (other.slice(1).some((q, i) => hitsRect([other[i], q], rect))) total += 100;
        return total;
      };
      at = spots.reduce((best, spot) => (score(spot) < score(best) ? spot : best), spots[0] ?? { at: mid, cost: 0 }).at;
    }
    rects.push({ ...at, w });
    placed[spec.key] = at;
  }
  return placed;
}
