import type { Manifest } from "./machine";

// Mermaid diagrams, drawn straight from manifests, which are read straight
// off each machine's rules and its schema validator. Every arrow is a
// transition or a link in the definition, and nothing else is drawn.
//
//   stateDiagram(manifest)   one machine: how a row is born, its states and transitions
//   linkedDiagram(manifests) every machine as a box, and the links and creates between them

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

// A list is tried in order, so its items say where they are: [1. guard],
// [2. guard], and the last, unguarded one [else].
function guardText(item: Transition) {
  if (item.order && !item.guards.length) return " [else]";
  if (item.order) return ` [${item.order.index}. ${item.guards.join(", ")}]`;
  return item.guards.length ? ` [${item.guards.join(", ")}]` : "";
}

function transitionText(machine: Manifest, item: Transition) {
  const timer = machine.states.find((state) => state.kind === item.from)?.timers.find((candidate) => candidate.event === item.event);
  const from = machine.events.find((event) => event.type === item.event)?.from ?? "";
  let text = timer
    ? `${item.event} ${timer.at ? `at ${timer.at}` : `after ${duration(timer.after!)}`}`
    : from === "server" || from in machine.roles
      ? `${item.event} (${from})`
      : `${item.event} from ${from}`;
  text += guardText(item);
  if (item.effect) text += ` / ${item.effect}`;
  const links = [
    ...item.creates.map((rule) => `creates a ${rule.machine} by ${rule.event}`),
    ...item.sends.map((send) => `sends ${send.event} to ${send.machine} (${send.onRefused})`),
  ];
  return clean([text, ...links].join(", "));
}

/** One machine, as a Mermaid stateDiagram-v2. Under each state are its own data fields. */
export function stateDiagram(machine: Manifest): string {
  const lines = ["stateDiagram-v2", "  direction LR"];
  for (const state of machine.states) {
    lines.push(`  state "${clean(state.label)}" as ${state.kind}`);
    if (state.data.length) lines.push(`  ${state.kind} : ${clean(state.data.join(", "))}`);
  }
  for (const item of machine.transitions) {
    const from = item.from === "start" ? "[*]" : item.from;
    lines.push(`  ${from} --> ${item.to ?? item.from} : ${transitionText(machine, item)}`);
  }
  for (const state of machine.states) if (state.final) lines.push(`  ${state.kind} --> [*]`);
  return lines.join("\n");
}

/**
 * Every machine as one box, and the links between them: a solid arrow for
 * each `creates`, labelled with the start event the row is born by, and a
 * dotted one for each `sends`, with its event and what a refusal does. Each
 * machine's own diagram has its states and transitions.
 */
export function linkedDiagram(machines: Manifest[]): string {
  const lines = ["flowchart LR"];
  for (const machine of machines) lines.push(`  ${machine.name}["${machine.name}<br/>${machine.table}.${machine.field}"]`);
  const seen = new Set<string>();
  const arrow = (line: string) => {
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  };
  for (const machine of machines)
    for (const item of machine.transitions) {
      for (const rule of item.creates) arrow(`  ${machine.name} -->|"${clean(`creates by ${rule.event}`)}"| ${rule.machine}`);
      for (const send of item.sends) arrow(`  ${machine.name} -.->|"${clean(`${send.event} (${send.onRefused})`)}"| ${send.machine}`);
    }
  return lines.join("\n");
}
