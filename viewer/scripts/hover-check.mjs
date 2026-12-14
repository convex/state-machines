// Hover check: moves the pointer around the blog fixture the way a person does and fails on jank. Four
// flicker reports in one afternoon (20 Nov) came from a few kinds of thing, each checked here:
// - an element in the drawing swapped or re-inserted on hover (its fade-in restarts, or the pointer's
//   leave/enter fires under a still pointer);
// - a card that blinks off and on, or flashes a neighbour's card, as the pointer crosses a gap;
// - an open state closing under a pointer still on its arrow or pill, or opening and closing over and over
//   while the pointer rests;
// - the drawing moving when only an arrow or pill is hovered.
//
// Needs the dev server (`npm run dev`) and Playwright, which isn't a dependency here: point PLAYWRIGHT_FROM at
// any folder whose node_modules has it.
//   PLAYWRIGHT_FROM=/tmp taskpolicy -c utility node scripts/hover-check.mjs
import { createRequire } from "node:module";

const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ? `${process.env.PLAYWRIGHT_FROM}/` : import.meta.url)("playwright");

const base = process.env.VIEWER_URL ?? "http://localhost:5191";
const problems = [];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 1500 }, colorScheme: "dark" });

const open = async (hash) => {
  await page.goto(`${base}/#/fixture/postEmail${hash}`);
  await page.waitForTimeout(1500);
  // Per animation frame: which card shows, how many states are open, and where each state box is.
  await page.evaluate(() => {
    window.__frames = [];
    window.__added = [];
    const tick = () => {
      const card = document.querySelector(".mv-card.transition");
      const boxes = [...document.querySelectorAll(".mv-state")].map((el) => {
        const r = el.getBoundingClientRect();
        return `${Math.round(r.x)},${Math.round(r.y)}`;
      });
      window.__frames.push({ at: performance.now(), card: card ? card.innerText.split("\n")[0].slice(0, 24) : "-", open: document.querySelectorAll(".mv-state.open").length, boxes: boxes.join(" ") });
      requestAnimationFrame(tick);
    };
    tick();
    // A re-insert is an element taken out and put back in one update: the same kind of thing, same words. A
    // name newly shown (a faint arrow hovered: its name appears) is an insert, not a re-insert.
    const sign = (node) => `${node.getAttribute("class")}|${node.textContent}`;
    const watched = (node) => node.nodeType === 1 && node.matches?.(".mv-label-lines, .mv-state, .mv-edge");
    new MutationObserver((records) => {
      const removed = new Set(records.flatMap((record) => [...record.removedNodes].filter(watched).map(sign)));
      for (const record of records) for (const node of record.addedNodes) if (watched(node) && removed.has(sign(node))) window.__added.push(sign(node));
    }).observe(document.querySelector(".mv-map"), { subtree: true, childList: true });
  });
};
const reset = () => page.evaluate(() => ((window.__frames = []), (window.__added = [])));
const frames = () => page.evaluate(() => window.__frames);
const added = () => page.evaluate(() => window.__added);
const centres = (selector, pattern) =>
  page.locator(selector).evaluateAll(
    (els, source) =>
      els
        .filter((el) => new RegExp(source).test(el.textContent))
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { text: el.textContent, x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }),
    pattern,
  );
/** Runs of the same value in a list: [[value, frames], ...]. */
const runs = (values) => values.reduce((all, value) => (all.length && all.at(-1)[0] === value ? (all.at(-1)[1]++, all) : [...all, [value, 1]]), []);

// 1. Two states pinned: sweep slowly over every pill by them and back. No card flashes and none blinks out
//    between two, nothing in the drawing is re-inserted, and nothing moves. (Headless, each pointer step takes
//    50-70 ms, so the pointer can rest on a faint arrow long enough to light it and show its name: that's
//    meant, and not counted.)
await open("?s=creatingCampaign,contentSet");
{
  const pills = (await centres(".mv-label-pill", "Failed|Stuck|Cancel|Content set|Sending")).sort((p, q) => p.y - q.y || p.x - q.x);
  await page.mouse.move(pills[0].x, pills[0].y);
  await page.waitForTimeout(400);
  await reset();
  for (const pill of [...pills, ...pills.slice().reverse()]) {
    await page.mouse.move(pill.x, pill.y, { steps: 12 });
    await page.waitForTimeout(120);
  }
  const seen = await frames();
  // How long each card (or no card) showed, in ms. A card for under 80 ms is a flash of something the pointer
  // only passed over; no card for under 80 ms between two is a blink. Hover changes settle for 90 ms, so
  // either means a target was set without settling.
  const spells = [];
  for (const frame of seen) {
    if (spells.length && spells.at(-1).card === frame.card) spells.at(-1).end = frame.at;
    else spells.push({ card: frame.card, start: frame.at, end: frame.at });
  }
  const short = spells.filter((spell, i) => i > 0 && i < spells.length - 1 && spells[i + 1].start - spell.start < 80);
  if (short.length)
    problems.push(`sweeping pills, ${short.length} flash or blink: ${spells.map((spell, i) => `${spell.card} ${Math.round((spells[i + 1]?.start ?? spell.end) - spell.start)}ms`).join(" > ")}`);
  if (new Set(seen.map((frame) => frame.boxes)).size > 1) problems.push("sweeping pills moved the drawing");
  const re = await added();
  if (re.length) problems.push(`sweeping pills re-inserted ${re.length} drawing elements: ${[...new Set(re)].join(", ")}`);
}

// 2. Resting on a pill: one card the whole time.
{
  const [stuck] = await centres(".mv-label-pill", "^Stuck$");
  await page.mouse.move(stuck.x, stuck.y, { steps: 3 });
  await page.waitForTimeout(300);
  await reset();
  await page.waitForTimeout(1500);
  const shown = [...new Set((await frames()).map((frame) => frame.card))];
  if (shown.length !== 1 || shown[0] !== "STUCK") problems.push(`resting on the Stuck pill, the card went: ${shown.join(" > ")}`);
}

// 3. Nothing pinned: a state opened by hover stays open while the pointer is on its pill.
await open("");
{
  const [state] = await centres(".mv-state", "^Checking live");
  await page.mouse.move(state.x, state.y, { steps: 4 });
  // Its pills are where they'll stay once it's open and done gliding: measured mid-glide, the pointer aimed at
  // where a pill was and landed on the board.
  await page.waitForFunction(() => document.querySelector(".mv-state.open") && !document.querySelector(".mv-map.gliding"));
  await page.waitForTimeout(300);
  const [stuck] = await centres(".mv-label-pill", "^Stuck$");
  await page.mouse.move(stuck.x, stuck.y, { steps: 8 });
  await reset();
  await page.waitForTimeout(1200);
  if ((await frames()).some((frame) => frame.open === 0)) problems.push("Checking live closed while the pointer rested on its Stuck pill");
}

// 4. Nothing pinned: go down the column of states, resting on each. While rested on, it stays open: nothing
//    opens and closes over and over.
await open("");
{
  const names = (await centres(".mv-state", ".")).sort((p, q) => p.y - q.y).map((state) => state.text.trim().slice(0, 8));
  for (const name of names) {
    const [now] = await centres(".mv-state", `^${name}`);
    if (!now) continue;
    await page.mouse.move(now.x, now.y - 4, { steps: 6 });
    await page.waitForTimeout(250);
    await reset();
    await page.waitForTimeout(700);
    const opens = runs((await frames()).map((frame) => frame.open));
    if (opens.length > 1) problems.push(`resting on ${name}, open states went ${opens.map(([n, f]) => `${n}x${f}`).join(" > ")}`);
  }
}

// 5. Two states pinned: hovering a third opens it without the pinned ones' words blanking and wiping back in.
await open("?s=creatingCampaign,contentSet");
{
  await page.evaluate(() => {
    window.__clips = [];
    const tick = () => {
      for (const body of document.querySelectorAll(".mv-state.picked .mv-state-body")) window.__clips.push(getComputedStyle(body).clipPath);
      requestAnimationFrame(tick);
    };
    tick();
  });
  const [queued] = await centres(".mv-state", "^Queued");
  await page.mouse.move(queued.x, queued.y, { steps: 5 });
  await page.waitForTimeout(700);
  const clipped = (await page.evaluate(() => window.__clips)).filter((clip) => clip !== "none" && !/^inset\(0(px)?( 0(px)?)*\)$/.test(clip));
  if (clipped.length) problems.push(`opening Queued beside two pinned states, the pinned ones' words were clipped in ${clipped.length} frames (${clipped[0]})`);
}

// 6. Clicking a pill while states are pinned keeps them pinned.
{
  const [pill] = await centres(".mv-label-pill", "^Sending$");
  await page.mouse.click(pill.x, pill.y);
  await page.waitForTimeout(400);
  if (!page.url().includes("creatingCampaign") || !page.url().includes("contentSet")) problems.push(`clicking the Sending pill unpinned states (url ${page.url()})`);
}

// 7. Dragging the board from its background moves the drawing, and the dots with it. Passing over states on
//    the way opens none, and letting go keeps the pinned states pinned.
await open("?s=contentSet");
{
  await page.mouse.move(150, 700);
  await page.mouse.down();
  const [queued] = await centres(".mv-state", "^Queued");
  await page.mouse.move(queued.x, queued.y + 300, { steps: 20 });
  await page.waitForTimeout(500);
  const during = await page.evaluate(() => document.querySelectorAll(".mv-state.open").length);
  await page.mouse.up();
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => ({ moved: document.querySelector(".mv-drawing").style.translate, dots: getComputedStyle(document.querySelector(".mv-diagram"), "::before").backgroundPosition }));
  if (during !== 1) problems.push(`dragging the board over states opened them (${during} open)`);
  if (!after.moved || after.moved === "0px") problems.push("dragging the board didn't move the drawing");
  if (after.dots.startsWith("12px 12px")) problems.push("dragging the board left its dots behind");
  if (!page.url().includes("contentSet")) problems.push("letting go of a drag unpinned states");
}

// 8. With scroll bars that take room (as on Mike's Mac, 23 Nov): a state opened by hover, making the page scroll,
//    doesn't set the drawing flipping between two sizes. The scroll bar's 15 px counted as a resize and the
//    drawing re-fit the window with the state open, every frame. Headless hides scroll bars unless told not to.
{
  const scrolling = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
  const tab = await scrolling.newPage({ viewport: { width: 1540, height: 1281 }, colorScheme: "dark" });
  await tab.goto(`${base}/#/fixture/postEmail`);
  await tab.waitForTimeout(1500);
  // macOS overlay scroll bars take no space even without --hide-scrollbars. Reserve a real 15 px only on overflow.
  await tab.addStyleTag({ content: "::-webkit-scrollbar { width: 15px; height: 15px; background: #222 }" });
  const box = await tab.locator(".mv-state", { hasText: /^Cancelled/ }).first().boundingBox();
  // From before the hover: one change as it opens (it may widen for the open box), and none after it, as the
  // scroll bar comes (a cross-lab review found it shrank 15 px a frame later, every hover).
  const record = () =>
    tab.evaluate(() => {
      window.__w = [];
      const tick = () => (window.__w.push(Math.round(document.querySelector(".mv-map").getBoundingClientRect().width)), requestAnimationFrame(tick));
      tick();
    });
  const changes = async () => (await tab.evaluate(() => window.__w)).filter((value, i, all) => i && value !== all[i - 1]);
  await record();
  await tab.mouse.move(box.x + box.width / 2, box.y + 12, { steps: 3 });
  await tab.waitForTimeout(1600);
  const sizes = await changes();
  if (sizes.length > 1) problems.push(`with Cancelled opening under a scroll bar, the drawing changed size ${sizes.length} times: ${sizes.join(" / ")} px wide`);
  // That only means something if a scroll bar did show (headless hides them unless told not to).
  if (!(await tab.evaluate(() => innerWidth - document.documentElement.clientWidth > 0))) problems.push("no page scroll bar showed with Cancelled open: the scroll bar checks tested nothing");
  // A scroll bar wider than usual (a page zoomed out, or a styled one): the same.
  await tab.addStyleTag({ content: "::-webkit-scrollbar { width: 30px; height: 30px; background: #222 } ::-webkit-scrollbar-thumb { background: #555 }" });
  await tab.mouse.move(2, 2);
  await tab.waitForTimeout(900);
  await record();
  await tab.mouse.move(box.x + box.width / 2, box.y + 12, { steps: 3 });
  await tab.waitForTimeout(1600);
  const wide = await changes();
  if (wide.length > 1) problems.push(`with a 30 px scroll bar, Cancelled opening changed the drawing's size ${wide.length} times: ${wide.join(" / ")} px wide`);

  // From a cross-lab review of that fix (claude-2, 23 Nov):
  const size = () => tab.evaluate(() => { const r = document.querySelector(".mv-map").getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; });
  const setDir = (dir, detail = "quiet") => tab.evaluate(([d, e]) => localStorage.setItem("machines-viewer:settings:v1", JSON.stringify({ direction: d, detail: e })), [dir, detail]);
  const load = async (hash) => { await tab.goto(`${base}/#/fixture/postEmail${hash}`); await tab.reload(); await tab.waitForTimeout(1500); };
  const pin = async (name) => { const at = await tab.locator(".mv-state", { hasText: new RegExp(`^${name}`) }).first().boundingBox(); await tab.mouse.click(at.x + at.width / 2, at.y + 12); await tab.mouse.move(2, 2); await tab.waitForTimeout(900); };
  // - Loaded with Cancelled pinned, the drawing is the size it is when Cancelled is pinned after loading. (It
  //   saved the closed size before the width was known, and loaded about 10% bigger.)
  //   Detailed too, where names on every arrow stick out past the boxes.
  for (const detail of ["quiet", "detailed"]) {
    await setDir("vertical", detail);
    await load("?s=cancelled");
    const linked = await size();
    await load("");
    await pin("Cancelled");
    const clicked = await size();
    if (Math.abs(linked.w - clicked.w) > 1 || Math.abs(linked.h - clicked.h) > 1) problems.push(`${detail}, loaded with Cancelled pinned the drawing is ${linked.w}x${linked.h}, pinned after loading ${clicked.w}x${clicked.h}`);
  }
  await setDir("vertical");
  // - With Cancelled open, the frame narrowing by a scroll bar's 15 px (a page whose scroll bar isn't the
  //   window's) changes neither the word size nor, beyond those 15 px, the drawing.
  await load("?s=cancelled");
  const word = () => tab.evaluate(() => getComputedStyle(document.querySelector(".mv-state-name")).fontSize);
  const [w0, s0] = [await word(), await size()];
  await tab.setViewportSize({ width: 1540 - 15, height: 1281 });
  await tab.waitForTimeout(600);
  const [w1, s1] = [await word(), await size()];
  await tab.setViewportSize({ width: 1540, height: 1281 });
  if (w0 !== w1 || s0.w - s1.w > 16) problems.push(`15 px narrower with Cancelled open: words ${w0} to ${w1}, drawing ${s0.w} to ${s1.w} px wide`);
  // - Switching direction with Cancelled pinned gives the size that switching first, then pinning, does.
  await setDir("horizontal");
  await load("?s=cancelled");
  const switched = await size();
  await load("");
  await pin("Cancelled");
  const fresh = await size();
  if (Math.abs(switched.w - fresh.w) > 1 || Math.abs(switched.h - fresh.h) > 1) problems.push(`switched to horizontal with Cancelled pinned the drawing is ${switched.w}x${switched.h}, pinned after switching ${fresh.w}x${fresh.h}`);
  await setDir("vertical");
  // - Resting 2 px inside Cancelled's left and right edges, it stays open and the drawing stays put.
  for (const [name, edge] of [["Cancelled", "left"], ["Cancelled", "right"], ["Already emailed", "left"], ["Already emailed", "right"]]) {
    await load("");
    const at = await tab.locator(".mv-state", { hasText: new RegExp(`^${name}`) }).first().boundingBox();
    await tab.mouse.move(edge === "left" ? at.x + 2 : at.x + at.width - 2, at.y + 12, { steps: 3 });
    await tab.waitForTimeout(800);
    await tab.evaluate(() => {
      window.__s = [];
      const tick = () => (window.__s.push(`${document.querySelectorAll(".mv-state.open").length}@${Math.round(document.querySelector(".mv-map").getBoundingClientRect().x)}`), requestAnimationFrame(tick));
      tick();
    });
    await tab.waitForTimeout(2000);
    const seen = [...new Set(await tab.evaluate(() => window.__s))];
    if (seen.length > 1 || !seen[0]?.startsWith("1@")) problems.push(`resting inside ${name}'s ${edge} edge, open states @ drawing x went ${seen.join(" / ")}`);
  }
  // - A page that scrolls in an inner pane, not the window (its bar isn't the window's): Cancelled opening
  //   settles, rather than resizing every frame.
  await load("");
  await tab.addStyleTag({ content: "html, body { overflow: hidden } .mv-page { height: 100vh; overflow-y: auto; box-sizing: border-box }" });
  await tab.waitForTimeout(600);
  {
    const at = await tab.locator(".mv-state", { hasText: /^Cancelled/ }).first().boundingBox();
    await tab.mouse.move(at.x + at.width / 2, at.y + 12, { steps: 3 });
    await tab.waitForTimeout(1200);
    await record();
    await tab.waitForTimeout(800);
    const late = await changes();
    if (late.length) problems.push(`in an inner scrolling pane, with Cancelled open the drawing kept changing size: ${late.join(" / ")} px wide`);
  }
  // - Narrowing the window a pixel at a time, nothing open, horizontal (a wide drawing that fills its frame):
  //   the drawing is never wider than its frame.
  await setDir("horizontal");
  await load("");
  for (let step = 0; step < 30; step++) {
    await tab.setViewportSize({ width: 1540 - step, height: 1281 });
    await tab.waitForTimeout(60);
    const over = await tab.evaluate(() => document.querySelector(".mv-map").getBoundingClientRect().width - document.querySelector(".mv-diagram").clientWidth);
    if (over > 0.5) {
      problems.push(`narrowed to ${1540 - step} px, the drawing is ${Math.round(over)} px wider than its frame`);
      break;
    }
  }
  await tab.setViewportSize({ width: 1540, height: 1281 });
  await setDir("vertical");
  // - Beside a side panel, as a type's page draws it, a drawing that fits the window at rest leaves no page
  //   scroll bar: the page's padding under the panels counts, though the drawing isn't its last child.
  //   The same under an app's own 160 px header: the side panel's long list and the divider don't make it taller.
  for (const header of [0, 160])
    for (const height of [950, 1100, 1281]) {
      await tab.setViewportSize({ width: 1540, height });
      await tab.goto(`${base}/#/fixture-split/postEmail`);
      await tab.reload();
      if (header)
        await tab.evaluate((px) => {
          document.body.insertAdjacentHTML("afterbegin", `<div style="height:${px}px"></div>`);
          document.querySelector(".mv").style.minHeight = "0"; // the dev page's own full-window height, which an app's page doesn't have
          dispatchEvent(new Event("resize"));
        }, header);
      await tab.waitForTimeout(1200);
      // Where the drawing can't shrink enough to fit (FIT_DOWN), the page may scroll, but only as far as the drawing's column needs.
      const [over, fits] = await tab.evaluate(() => {
        const page = document.querySelector(".mv-page");
        const column = document.querySelector(".mv-main").getBoundingClientRect().bottom + scrollY + parseFloat(getComputedStyle(page).paddingBottom);
        return [document.documentElement.scrollHeight - Math.max(innerHeight, Math.ceil(column)), column <= innerHeight];
      });
      const past = await tab.evaluate(() => Math.round(document.querySelector(".mv-divider").getBoundingClientRect().bottom - document.querySelector(".mv-main").getBoundingClientRect().bottom));
      if (past > 1) problems.push(`beside the side panel at 1540x${height}${header ? ` under a ${header} px header` : ""}, the divider runs ${past} px past the drawing's column`);
      if (over > 0) problems.push(`beside the side panel at 1540x${height}${header ? ` under a ${header} px header` : ""}, nothing open, the side panel or divider makes the page ${over} px taller`);
      if (!fits && height > 1000) problems.push(`beside the side panel at 1540x${height}${header ? ` under a ${header} px header` : ""}, nothing open, the drawing doesn't fit the window`);
    }
  await tab.setViewportSize({ width: 1540, height: 1281 });
  await scrolling.close();
}

await browser.close();
if (problems.length) {
  console.error(`Hover check failed:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("Hover check passed.");
