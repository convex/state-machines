import type { Manifest } from "./machine";

// Mermaid diagrams, drawn straight from manifests, which are read straight
// off each machine's rules and its schema validator.
//
//   stateDiagram(manifest)   one machine: its states, groups and transitions
//   linkedDiagram(manifests) every machine, and the declared links between them

type Transition = Manifest["transitions"][number];

const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1_000],
] as const;
/** 1209600000 is "14 days", 20000 is "20 seconds". */
export function duration(ms: number) {
  for (const [unit, size] of UNITS) if (ms >= size && ms % size === 0) return `${ms / size} ${unit}${ms === size ? "" : "s"}`;
  return `${ms} ms`;
}
// Mermaid treats a few characters in labels as syntax.
const clean = (text: string) => text.replace(/[:;#"{}]/g, " ").replace(/\s+/g, " ").trim();
const statesOf = (machine: Manifest, item: Transition) =>
  item.group ? machine.groups.find((group) => group.name === item.from)!.states : [item.from];
// A node has one parent, so a state is drawn inside its first group only. A
// group that shares a state with an earlier one isn't a box: its transitions
// are drawn from each of its states instead.
function boxesOf(machine: Manifest) {
  const boxed = new Set<string>();
  return machine.groups.filter((group) => {
    if (group.states.some((kind) => boxed.has(kind))) return false;
    for (const kind of group.states) boxed.add(kind);
    return true;
  });
}
// The states a transition is drawn from: its group's box, or each state.
const sourcesOf = (machine: Manifest, item: Transition, boxes: Manifest["groups"]) =>
  !item.group || boxes.some((group) => group.name === item.from) ? [item.from] : statesOf(machine, item);

function transitionText(machine: Manifest, item: Transition) {
  const timer = machine.states
    .filter((state) => statesOf(machine, item).includes(state.kind))
    .flatMap((state) => state.timers)
    .find((candidate) => candidate.event === item.event);
  const from = machine.events.find((event) => event.type === item.event)?.from;
  let text = timer
    ? `${item.event} ${timer.at ? `at ${timer.at}` : `after ${duration(timer.after!)}`}`
    : from === "server"
      ? `${item.event} (server)`
      : from && from !== "public"
        ? `${item.event} from ${from}`
        : item.event;
  if (item.guards.length) text += ` [${item.guards.join(", ")}]`;
  if (item.effect) text += ` / ${item.effect}`;
  const links = [
    ...item.creates.map((name) => `creates a ${name}`),
    ...item.sends.map((send) => `sends ${send.split(".")[1]} to ${send.split(".")[0]}`),
  ];
  return clean([text, ...links].join(", "));
}

/** One machine, as a Mermaid stateDiagram-v2. Under each state are its own data fields. */
export function stateDiagram(machine: Manifest): string {
  const lines = ["stateDiagram-v2", "  direction LR"];
  const boxes = boxesOf(machine);
  const boxed = new Set(boxes.flatMap((group) => group.states));
  const declare = (kind: string, indent: string) => {
    const state = machine.states.find((item) => item.kind === kind)!;
    lines.push(`${indent}state "${clean(state.label)}" as ${kind}`);
    if (state.data.length) lines.push(`${indent}${kind} : ${clean(state.data.join(", "))}`);
  };
  for (const state of machine.states) if (!boxed.has(state.kind)) declare(state.kind, "  ");
  for (const group of boxes) {
    lines.push(`  state ${group.name} {`);
    for (const kind of group.states) declare(kind, "    ");
    lines.push("  }", `  note right of ${group.name} : ${clean(group.label)}`);
  }
  for (const kind of machine.initial) lines.push(`  [*] --> ${kind}`);
  for (const item of machine.transitions) {
    const sources = sourcesOf(machine, item, boxes);
    // Drawn from each of a group's states: say which group.
    const group = sources[0] === item.from ? "" : ` (${clean(machine.groups.find((g) => g.name === item.from)!.label)})`;
    for (const source of sources) lines.push(`  ${source} --> ${item.to ?? source} : ${transitionText(machine, item)}${group}`);
  }
  for (const state of machine.states) if (state.final) lines.push(`  ${state.kind} --> [*]`);
  return lines.join("\n");
}

/**
 * Every machine, with the declared links between them as labelled dotted
 * arrows: a `creates` to the created machine's start states, a `sends` to
 * the machine it tells (its own diagram shows which states handle it).
 */
export function linkedDiagram(machines: Manifest[]): string {
  const lines = ["flowchart TB"];
  const node = (machine: string, id: string) => `${machine}_${id}`;
  for (const machine of machines) {
    lines.push(`  subgraph ${machine.name}["${machine.name} machine, on ${machine.table}.${machine.field}"]`, "    direction LR");
    for (const kind of machine.initial) lines.push(`    ${node(machine.name, "start")}(( )) --> ${node(machine.name, kind)}`);
    const boxes = boxesOf(machine);
    const declare = (kind: string, indent: string) => {
      const state = machine.states.find((item) => item.kind === kind)!;
      lines.push(`${indent}${node(machine.name, kind)}${state.final ? `(["${clean(state.label)}"])` : `["${clean(state.label)}"]`}`);
    };
    for (const state of machine.states)
      if (!boxes.some((group) => group.states.includes(state.kind))) declare(state.kind, "    ");
    for (const group of boxes) {
      lines.push(`    subgraph ${node(machine.name, group.name)}["${clean(group.label)}"]`);
      for (const kind of group.states) declare(kind, "      ");
      lines.push("    end");
    }
    const drawn = new Set<string>();
    for (const item of machine.transitions)
      for (const source of sourcesOf(machine, item, boxes)) {
        const edge = `    ${node(machine.name, source)} --> ${node(machine.name, item.to ?? source)}`;
        if (item.to !== null && !drawn.has(edge)) lines.push(edge);
        drawn.add(edge);
      }
    lines.push("  end");
  }
  const seen = new Set<string>();
  const link = (from: string, to: string, text: string) => {
    const line = `  ${from} -.->|${clean(text)}| ${to}`;
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  };
  for (const machine of machines)
    for (const item of machine.transitions) {
      const entered = node(machine.name, item.to ?? item.from);
      for (const name of item.creates)
        for (const kind of machines.find((other) => other.name === name)?.initial ?? [])
          link(entered, node(name, kind), `creates a ${name}`);
      for (const send of item.sends) {
        const [target, event] = send.split(".");
        if (machines.some((other) => other.name === target)) link(entered, target, `sends ${event}`);
      }
    }
  return lines.join("\n");
}
