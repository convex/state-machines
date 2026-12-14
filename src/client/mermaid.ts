import type { Manifest } from "./machine.js";

// Mermaid diagrams, drawn straight from manifests: the frozen rules each
// machine runs, read off its definition and its schema validator. One to one
// with the declared transitions: every arrow is a transition or a link in
// the definition, and nothing else is drawn. A self-loop always means the
// row stays in its state. The rules' descriptions say what it all means:
// each state's is a note beside it, and the transitions' are in words under
// the diagram, as a sentence on every arrow would make it unreadable.
//
//   drawStateDiagram(manifest, all?)  one machine: how a row is born (with the row's other machines), its states and transitions
//   drawLinkedDiagram(manifests)      an overview: every machine as a box, and the links and creates between them
//   explainTransitions(manifest)      one machine's transitions in words, as Markdown for under its diagram: why each one happens

type Transition = Manifest["transitions"][number];

const UNITS = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
  ["second", 1_000],
] as const;
/** 1209600000 is "14 days", 20000 is "20 seconds". */
export function formatDuration(ms: number) {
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

const timerOf = (machine: Manifest, item: Transition) => machine.states.find((state) => state.kind === item.from)?.timers.find((candidate) => candidate.event === item.event);
// A deadline the library fills from `after` reads as its duration, as one with no field does.
const when = (timer: Manifest["states"][number]["timers"][number]) => (timer.after !== undefined ? `after ${formatDuration(timer.after)}` : `at ${timer.at}`);

// Who sends it: a role or the server, with the payload's fields (`EDIT(prompt) (owner)`), a machine's link, or a timer.
function eventText(machine: Manifest, item: Transition) {
  const timer = timerOf(machine, item);
  const event = machine.events.find((candidate) => candidate.type === item.event);
  const from = event?.from ?? "";
  if (timer) return `${item.event} ${when(timer)}`;
  if (from === "server" || from in machine.callers) return `${item.event}${event?.fields.length ? `(${event.fields.join(", ")})` : ""} (${from})`;
  return `${item.event} from ${from}`;
}

// A birth names the row's other machines, born by the same event.
function transitionText(machine: Manifest, item: Transition, siblings: string[]) {
  let text = eventText(machine, item) + guardText(item);
  if (item.effect) text += ` / ${item.effect}`;
  const links = [
    ...(item.from === "start" && siblings.length ? [`born with ${siblings.join(" and ")}`] : []),
    ...item.creates.map((rule) => `creates 1+ ${rule.machine} by ${rule.event}`),
    ...item.sends.map((send) => `sends ${send.event} to ${send.machine} (${send.onRefused})`),
    ...(item.jobs ?? []).map((job) => `starts job ${job}`),
  ];
  return clean([text, ...links].join(", "));
}

// A note's lines, wrapped so a sentence doesn't stretch the diagram. A note
// is written as a block, where Mermaid keeps `;` and `:`, which a one-line
// note or a label would cut at. Only a line reading "end note" would end it early.
function note(kind: string, text: string, width = 40) {
  const lines: string[] = [];
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const last = lines.length - 1;
    if (last >= 0 && lines[last].length + word.length < width) lines[last] += ` ${word}`;
    else lines.push(word);
  }
  return [`  note right of ${kind}`, ...lines.map((line) => (/^end\s*note$/i.test(line) ? `${line}.` : line)), "  end note"];
}

/**
 * One machine, as a Mermaid stateDiagram-v2. Each state is named, with its
 * own data fields under it (`?` if optional), and its description as a note
 * beside it. Pass every manifest to mark a shared row's births.
 */
export function drawStateDiagram(machine: Manifest, all: Manifest[] = []): string {
  const siblings = all.filter((other) => other.table === machine.table && other.name !== machine.name).map((other) => other.name);
  const lines = ["stateDiagram-v2", "  direction LR"];
  for (const { kind, data, description } of machine.states)
    lines.push(`  state "${kind}" as ${kind}`, ...(data.length ? [`  ${kind} : ${clean(data.join(", "))}`] : []), ...(description?.trim() ? note(kind, description) : []));
  for (const item of machine.transitions) lines.push(`  ${item.from === "start" ? "[*]" : item.from} --> ${item.to ?? item.from} : ${transitionText(machine, item, siblings)}`);
  for (const state of machine.states) if (state.final) lines.push(`  ${state.kind} --> [*]`);
  return lines.join("\n");
}

/**
 * An overview: every machine as one box, and the links between them. A
 * solid arrow for each `creates`, labelled with the start event the rows are
 * born by, and a dotted one for each `sends`, with its event and what a
 * refusal does. Each machine's own diagram has its states and transitions.
 */
export function drawLinkedDiagram(machines: Manifest[]): string {
  const lines = ["flowchart LR"];
  for (const machine of machines) lines.push(`  ${machine.name}["${machine.name}<br/>${machine.table}.${machine.field}"]`);
  const seen = new Set<string>();
  const arrow = (line: string) => {
    if (!seen.has(line)) lines.push(line);
    seen.add(line);
  };
  for (const machine of machines)
    for (const item of machine.transitions) {
      for (const rule of item.creates) arrow(`  ${machine.name} -->|"${clean(`creates 1+ by ${rule.event}`)}"| ${rule.machine}`);
      for (const send of item.sends) arrow(`  ${machine.name} -.->|"${clean(`${send.event} (${send.onRefused})`)}"| ${send.machine}`);
    }
  return lines.join("\n");
}

/**
 * One machine's transitions in words, as Markdown for under its diagram:
 * how a row is born and each state's ways out, every transition with who
 * sends it and why it happens, and each timer with what it waits for. One
 * with no description is listed bare, so nothing the diagram draws goes
 * missing here. The machine's own description is the caller's to place,
 * under its heading.
 */
export function explainTransitions(machine: Manifest): string {
  const sentence = (text: string | undefined) => (text?.trim() ? `. ${text.trim().replace(/\s+/g, " ")}` : "");
  const bullet = (item: Transition) => {
    const to = item.to === null ? "stays put" : `→ \`${item.to}\``;
    return `- \`${eventText(machine, item)}\`${guardText(item)} ${to}${sentence(item.description)}`;
  };
  const section = (title: string, from: string, timers: Manifest["states"][number]["timers"]) => {
    const items = machine.transitions.filter((item) => item.from === from);
    if (!items.length) return [];
    return [title, "", ...timers.map((timer) => `- The clock sends \`${timer.event}\` ${when(timer)}${sentence(timer.description)}`), ...items.map(bullet), ""];
  };
  return [...section("How a row is born:", "start", []), ...machine.states.flatMap((state) => section(`From \`${state.kind}\`:`, state.kind, state.timers))].join("\n").trimEnd();
}
