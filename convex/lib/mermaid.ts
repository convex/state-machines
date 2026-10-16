import type { Manifest } from "./machine";

// Mermaid diagrams, drawn straight from manifests, which are read straight
// off each machine's rules and its schema validator. Every arrow is a
// transition or a link in the definition, and nothing else is drawn.
//
//   stateDiagram(manifest)   one machine: how a row is born, its states and transitions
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

function transitionText(machine: Manifest, item: Transition) {
  const timer = machine.states.find((state) => state.kind === item.from)?.timers.find((candidate) => candidate.event === item.event);
  const from = machine.events.find((event) => event.type === item.event)?.from ?? "";
  let text = timer
    ? `${item.event} ${timer.at ? `at ${timer.at}` : `after ${duration(timer.after!)}`}`
    : from === "server" || from in machine.roles
      ? `${item.event} (${from})`
      : `${item.event} from ${from}`;
  if (item.guards.length) text += ` [${item.guards.join(", ")}]`;
  if (item.effect) text += ` / ${item.effect}`;
  const links = [
    ...item.creates.map((name) => `creates a ${name}`),
    ...item.sends.map((send) => `sends ${send.event} to ${send.machine}${send.onRefused === "ignore" ? " (a refusal is ignored)" : ""}`),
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
 * Every machine, with the declared links between them as labelled dotted
 * arrows: a `creates` to the states the created machine starts in, a
 * `sends` to the machine it tells (its own diagram shows which states take it).
 */
export function linkedDiagram(machines: Manifest[]): string {
  const lines = ["flowchart TB"];
  const node = (machine: string, id: string) => `${machine}_${id}`;
  for (const machine of machines) {
    lines.push(`  subgraph ${machine.name}["${machine.name} machine, on ${machine.table}.${machine.field}"]`, "    direction LR");
    for (const state of machine.states)
      lines.push(`    ${node(machine.name, state.kind)}${state.final ? `(["${clean(state.label)}"])` : `["${clean(state.label)}"]`}`);
    const drawn = new Set<string>();
    for (const item of machine.transitions) {
      const edge = `    ${node(machine.name, item.from)}${item.from === "start" ? "(( ))" : ""} --> ${node(machine.name, item.to ?? item.from)}`;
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
        for (const created of machines.filter((other) => other.name === name))
          for (const start of created.transitions)
            if (start.from === "start" && created.events.some((event) => event.type === start.event && event.from === machine.name))
              link(entered, node(name, start.to!), `creates a ${name}`);
      for (const send of item.sends) link(entered, send.machine, `sends ${send.event}`);
    }
  return lines.join("\n");
}
