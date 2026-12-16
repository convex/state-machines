# The docs site

Traditional step-by-step documentation for `@convex-dev/state-machines`, styled
as a chalkboard, with inline statecharts drawn by the real viewer (page 1's with
made-up orders moving through it), reference pages, and a live playground.

- `src/guide/`: six numbered guide pages (`01-overview.mdx` through `06-viewer.mdx`),
  shared `DocsLayout.tsx`, `Guide.tsx`, and inline `Figure.tsx` components drawn by
  the real viewer: the `overview` and `orders` figures on page 1 (`orders` is
  `LiveOrders.tsx`, its made-up crowd `orderCrowd.ts`), the `viewer` figure on page 6.
  Page 2 has `OrderStory.tsx` and the migrations `Video.tsx` (its poster is
  `migrations-poster.jpg`; nothing loads from YouTube until it's played), page 3
  `ChalkNotes.tsx`. The Examples pages use the `machine` figure.
- Code boxes (`Pre` in `src/Chalk.tsx`): a block whose first line is a file-name comment (`// convex/order.ts`,
  optionally then `: a note` or ` (a note)`) shows it as a header row, the name in the code font, the note beside it in
  chalk hand, and the copy button at its right; the comment, and a blank line after it, are not in the code or the copy.
  `src/codeFileName.ts` does that at build time, a rehype step after Shiki in `vite.config.ts`, so the sources (the README,
  the guide, the Examples) keep the comment. Its test lists every block on the site that gets a header.
- `src/reference/*.mdx`: written from the root README by `node site/scripts/reference.mjs`.
  Edit the README, then run it. A link to the tea example's README goes to its Examples page; any other link into
  `examples/` goes to the file or folder on GitHub.
- `src/data/tea.json`: the tea example's order machine, from `npx tsx site/scripts/manifests.ts`, which also writes `src/data/examples.json`. Rerun when the
  machine changes. Every figure, and the made-up orders' moves, draw from these.
- `src/examples/`: the Examples pages (4 Dec 2026). `scenarios.ts` is the list of examples shown, with each card's
  line and tags, and the GitHub base every link uses. `Gallery.tsx` is `/examples` (`CardPicture.tsx` draws a card's
  machine small), `Examples.tsx` routes `/examples/<id>` to its page in `pages/*.mdx`, and `Machines.tsx` draws an
  example's live figures. The pages are written by `npx tsx site/scripts/examples.ts` from each example's README
  (its "It shows:" and "Files" lists) and its machines' files: edit those, then run it. `src/data/examples.json`
  holds the shown machines, from `scripts/manifests.ts`. `scripts/examples.test.ts` checks the machines, the files,
  that the pages are current, and that every GitHub link points at something in the repo.
- `src/intro/`: the loading intro (4 Dec 2026), two erasers clapping chalk dust over the page each time the
  site loads (a refresh plays it again; moving between pages doesn't). `timeline.ts` is where everything is when
  (unit-tested), `dust.ts` the dust, `Intro.tsx` the overlay, mounted in `main.tsx`. It never plays with reduced motion.
- `src/Playground.tsx` uses the tea example's viewer. [The playground app](../examples/playground/convex)
  mounts [Static Hosting](https://github.com/convex/static-hosting) at `/` and runs the tea
  machine on the same deployment. It exports just the functions the demo uses, so the shop's
  own `orders.ts` mutations stay out of the playground.
- `src/PlaygroundControls.tsx`: the playground's buttons, above the viewer. They call the
  example's `convex/playground.ts` (place, next move, skip a wait, remove, clear finished, start
  again), which act only where `DEMO_RESET` is on. `src/openOrder.ts` reads the order open in the
  viewer from its hash.

## Run locally

From the repo root, install the library, viewer and site dependencies. The site imports the viewer source.

```sh
taskpolicy -b npm ci
taskpolicy -b npm ci --prefix viewer
taskpolicy -b npm ci --prefix site
npm run dev --prefix site
```

Open http://localhost:5193. The guide works without a Convex deployment. For the interactive playground and the
browser check, set `VITE_CONVEX_URL` in `site/.env.local` to your demo deployment's
`.convex.cloud` URL before starting Vite. The browser check creates and removes an order there.

## Host the docs and playground together

Use one dedicated **DevX** project for the public demo. Anyone can move the made-up orders
or reset the shop. Never point it at customer data.

1. From `examples/playground`, run `npx convex dev --configure --once` and select the DevX
   team and the docs project. This pushes the backend to development. Check the team and
   project in the dashboard before continuing.
2. On each deployment that will serve the demo, set `MACHINES_VIEWER_MAX_ROWS=200`,
   `DEMO_RESET=1`, `MACHINES_VIEWER=1` and `MACHINES_VIEWER_SEND=1`. The cap counts
   the eleven seed orders. The hourly reset keeps a day of history.
3. To check the dev site, run `npx static-hosting upload --build --dist ../../site/dist --build-command "npm --prefix ../../site run build"`
   from `examples/playground`. Run `npx convex run seed:seed` there to populate an empty shop.
4. For production, run `npm run deploy` from `site`. This runs Static Hosting from
   `examples/playground`, using that project's production deployment for both the backend
   and the site build. From `examples/playground`, run `npx convex run --prod seed:seed` once.
   Open `/guide/rules` directly, then visit `/playground` and try **New order** and **Skip a wait**.

Static Hosting passes the target deployment's `VITE_CONVEX_URL` to Vite. The site and
its link previews use `https://<deployment>.convex.site`. For a custom domain, set
`VITE_DOCS_ORIGIN` to the public origin without a trailing slash when building.

## Checks

Narrow checks, from the repo root:

```sh
taskpolicy -b npm run typecheck -w examples/playground
taskpolicy -b npx vitest run --project playground --no-file-parallelism
taskpolicy -b npm test --prefix site
taskpolicy -b npm run build --prefix site
PLAYWRIGHT_FROM=/folder/with/playwright taskpolicy -c utility node site/scripts/docs-check.mjs
```

The browser check verifies all six guide pages, visible step numbers at every
width (320/390/1280/1440/2400px), Previous/Next navigation, legacy URL redirects,
reference pages, the loading intro (over the page from its first frame, gone within 2.5s, ended by any press that still does its job, on every load and never on moving between pages, none with reduced motion, 390px, WebKit, and screenshots of its moments named `intro-*`), page 1's made-up orders (they move, pause, wait off screen and in a
hidden tab, step one move a click with reduced motion, and never shift the page), page
2's tea-order sketch and video (nothing from YouTube before it's played), page 3's chalk
notes (each on the source line it names), code boxes' file-name headers (name and note, kept out of the code
and the copy, the copy button clear of the code, none without a file name, nothing off the side at 320/390px), panning, zooming, opening states and the resize grip on diagram figures, the
Examples (the nav entry, five drawn cards that are one link each and open their pages, each page's diagrams, rules
and GitHub links, nothing off the side at 390/320px, WebKit), the playground and its buttons (net zero on the shared shop: one order placed and removed, Start
again never pressed, failures faked in the browser), and chalkboard-theme isolation against light system/saved preferences.
`DOCS_URL` and `DOCS_SHOTS` override the URL and screenshot folder.
