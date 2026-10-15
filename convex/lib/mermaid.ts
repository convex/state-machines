import { TIMER_EVENT, type Manifest } from "./machine";

// Mermaid diagrams drawn straight from manifests, which are read straight
// off each machine's rules and its schema validator. Nothing is probed.
//
//   stateDiagram(manifest)   one machine: its states, groups and transitions
//   linkedDiagram(manifests) every machine, plus the declared links between them

type Transition = Manifest["transitions"][number];

const seconds = (ms: number) => (ms % 1_000 === 0 ? `${ms / 1_000} s` : `${ms} ms`);
// Mermaid treats a few characters in labels as syntax.
const clean = (text: string) => text.replace(/[:;#"{}]/g, " ").replace(/\s+/g, " ").trim();

function eventText(machine: Manifest, item: Transition) {
  if (item.event === TIMER_EVENT) return `after ${seconds(item.delayMs!)}`;
  const from = machine.receives.find((received) => received.event === item.event)?.from;
  return from ? `${item.event} from ${from}` : item.event;
}

function transitionText(machine: Manifest, item: Transition) {
  const parts = [eventText(machine, item)];
  if (item.guards.length) parts.push(`[${item.guards.map((guard) => guard.name).join(", ")}]`);
  if (item.effect) parts.push(`/ ${item.effect.name}`);
  const links = [
    ...item.starts.map((machineId) => `starts a ${machineId}`),
    ...item.sends.map((send) => `sends ${send.event} to ${send.machine}`),
  ];
  return clean([parts.join(" "), ...links].join(", "));
}

/** One machine, as a Mermaid stateDiagram-v2. */
export function stateDiagram(machine: Manifest): string {
  const lines = ["stateDiagram-v2", "  direction LR"];
  const grouped = new Set(machine.groups.flatMap((group) => group.states));
  const declare = (state: Manifest["states"][number], indent: string) => {
    lines.push(`${indent}state "${clean(state.label)}" as ${state.id}`);
    const data = [...state.data, ...(state.timed ? ["timer"] : [])];
    if (data.length) lines.push(`${indent}${state.id} : ${clean(data.join(", "))}`);
  };
  for (const state of machine.states) if (!grouped.has(state.id)) declare(state, "  ");
  for (const group of machine.groups) {
    lines.push(`  state ${group.id} {`);
    for (const id of group.states) declare(machine.states.find((state) => state.id === id)!, "    ");
    lines.push("  }");
    lines.push(`  note right of ${group.id} : ${clean(group.label)}`);
  }
  lines.push(`  [*] --> ${machine.initial}`);
  for (const item of machine.transitions)
    lines.push(`  ${item.source} --> ${item.to ?? item.source} : ${transitionText(machine, item)}`);
  for (const state of machine.states) if (state.final) lines.push(`  ${state.id} --> [*]`);
  return lines.join("\n");
}

/**
 * Every machine, with the declared links between them as labelled dotted
 * arrows. Each machine's own transitions are plain arrows without labels
 * here; its stateDiagram has those.
 */
export function linkedDiagram(machines: Manifest[]): string {
  const lines = ["flowchart TB"];
  const node = (machine: string, id: string) => `${machine}_${id}`;
  for (const machine of machines) {
    const where = machine.field ? `${machine.table}.${machine.field}` : machine.table;
    lines.push(`  subgraph ${machine.id}["${machine.id} machine, on ${where}"]`);
    lines.push("    direction LR");
    lines.push(`    ${node(machine.id, "start")}(( )) --> ${node(machine.id, machine.initial)}`);
    const grouped = new Set(machine.groups.flatMap((group) => group.states));
    const declare = (state: Manifest["states"][number], indent: string) =>
      lines.push(
        `${indent}${node(machine.id, state.id)}${state.final ? "([" : "["}"${clean(state.label)}"${state.final ? "])" : "]"}`,
      );
    for (const state of machine.states) if (!grouped.has(state.id)) declare(state, "    ");
    for (const group of machine.groups) {
      lines.push(`    subgraph ${node(machine.id, group.id)}["${clean(group.label)}"]`);
      for (const id of group.states) declare(machine.states.find((state) => state.id === id)!, "      ");
      lines.push("    end");
    }
    const drawn = new Set<string>();
    for (const item of machine.transitions) {
      const edge = `    ${node(machine.id, item.source)} --> ${node(machine.id, item.to ?? item.source)}`;
      if (!drawn.has(edge) && item.to !== null) lines.push(edge);
      drawn.add(edge);
    }
    lines.push("  end");
  }

  // The links, one arrow per declared link, from the state the step enters:
  // a start to the started machine's initial state, a send to the machine it
  // tells (its own diagram shows which of its states handle the event).
  const seen = new Set<string>();
  const link = (from: string, to: string, text: string) => {
    const line = `  ${from} -.->|${clean(text)}| ${to}`;
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  };
  for (const machine of machines)
    for (const item of machine.transitions) {
      const entered = node(machine.id, item.to ?? item.source);
      for (const started of item.starts) {
        const target = machines.find((other) => other.id === started);
        if (target) link(entered, node(target.id, target.initial), `starts a ${started}`);
      }
      for (const send of item.sends)
        if (machines.some((other) => other.id === send.machine))
          link(entered, send.machine, `sends ${send.event}`);
    }
  return lines.join("\n");
}
