# Brainige Dashboard Design

## Scope

The Phase 1a frontend is a local, five-screen React demo: Status, Console, Messages, Admin, and Review. Every person, message, log line, metric, and review entry is synthetic and labelled as sample data. No live bot data, credentials, private files, real mutations, analytics, CDN assets, or external runtime requests are part of this surface.

## Product direction

The dashboard is an Operate surface for the bot owner. It should answer the operational question first and make the next useful action easy to find. The signature is the product-specific message-route field on Status, not a generic particle background or a KPI template.

## Colour roles

All colour values live in `src/dashboard/web/src/styles/tokens.css` and are consumed through semantic tokens.

- **Graphite ground and pale ink:** calm focus during repeated local work.
- **Solar amber:** action, attention, warnings, and the owner's own message. It is not a general selection colour.
- **Cool blue:** selected controls, information, links, and informational log lines.
- **Green:** healthy services and successful automated replies.
- **Red:** errors and destructive confirmation only.
- **Neutral surfaces:** elevation comes from small lightness steps and restrained rules, not glow, glass, gradients, or resting shadows.

Text and control contrast must remain at WCAG AA levels. Status is never carried by colour alone; visible words and shapes repeat the meaning.

## Type and layout

- Host Grotesk Variable is the display and reading face.
- Atkinson Hyperlegible Mono is reserved for commands, timestamps, identifiers, and compact measurements. Large service-status values use Host Grotesk with tabular numerals so they match the dashboard's reading face.
- The content container is capped; wide monitors grow the outer margins rather than the measure or grids.
- Working pages use compact page titles and one shared panel edge. Status is the only large hero composition.
- At 900px and below, primary navigation moves to a five-item bottom bar and multi-pane views become one region at a time.
- Small screens keep 44px minimum control targets, native horizontal scrollers, and no horizontal page overflow. Real content moves ahead of decorative spacing where possible.
- Fixed header, shared containers, Status, and the mobile bottom bar account for safe-area insets. Header and content offsets use `--header-total`, so a notch never covers controls or adds an extra blank scroll region.

## Motion system

- **Route field:** one `requestAnimationFrame` draw per live frame, only while the Status route region is visible and motion is allowed. Other screens draw the same routes as a faded, non-interactive static field. Static, paused, off-screen, hidden-tab, and reduced-motion states do not run a continuous loop. Native scrolling in a static state is coalesced into one redraw per frame so the canvas remains aligned with its node buttons.
- **Canvas cost:** scene nodes and their lookup map are cached. Coordinates update only when the region moves. Device-pixel-ratio changes rebuild the backing store. No React state update occurs per animation frame.
- **Wheel scrolling:** Lenis 1.3.26 uses `autoRaf: false`, `lerp: 0.12`, `smoothWheel: true`, `wheelMultiplier: 0.9`, `respectReducedMotion: true`, and `stopInertiaOnNavigate: true`. Its `virtual-scroll` event starts one requestAnimationFrame driver only for an eligible vertical wheel gesture outside a native scroll region, then stops after Lenis clears its smooth-scrolling state. Quiet pages have no idle scrolling loop. Touch and nested regions schedule no Lenis frames. Nested logs, message histories, dialogs, inputs, and other marked native regions keep their own scrolling.
- **General buttons:** a left-to-right solid-fill wipe, small icon nudge, and quick press feedback. Disabled controls do not animate.
- **Status hero action:** a separate right-to-left fill, subtle inner frame, and four-pixel arrow travel. There is no magnetic tracking, GSAP, pointer-follow movement, or layout read.
- **Rows and loading:** arrivals use short opacity/transform transitions. Skeleton pulses stop after three iterations instead of running forever.
- **Reduced motion:** spatial travel, smoothing, persistent canvas movement, and press movement are removed. Content stays visible and state remains understandable. Colour feedback may remain.
- **Performance budget:** motion uses compositor-friendly transform/opacity wherever possible. In a 60Hz-or-better browser environment, every measured motion family must deliver at least 60 FPS (one-frame rounding tolerance), no more than 2% isolated missed frames, and p95 frame-task cost below the display's frame interval. Claims name the actual display ceiling; a 60Hz display cannot prove 100 FPS.

## Controls and states

Every route has one `h1`, route title, visible keyboard focus, and a route-level error boundary. Route nodes support pointer, Tab, arrow, Home, and End navigation. Loading, empty, error, retry, selected, pressed, disabled, and zero-result states are explicit.

Confirmations use the native `<dialog>` element. A single native close listener covers Cancel, Escape, and programmatic closes, restores body scrolling, clears pending content, and allows reopening. Opening a dialog stops Lenis and cancels backdrop wheel input without blocking the dialog's own native overflow. Closing restarts normal scrolling. The dialog owns its vertical overflow so its actions remain reachable on short screens.

Admin previews never execute commands. Review batch actions change only local sample rows. Every changing demo action says that the bot and its data remain unchanged.

## Verification contract

- `npm run test:dashboard:frontend` runs 47 pure helper and source regressions.
- `npm run test:dashboard:browser` builds the app and runs 26 production-browser regressions on an isolated loopback server.
- `npm test` runs those checks with all bot suites and boot verification. The final run passed 665 numeric checks plus boot exit 0, with zero failures.
- `npm run test:dashboard:performance` runs 18 production-browser checks covering actual canvas draws, rAF cadence, long tasks, real button/navigation/route-node/filter hover states, canvas fades, smooth/nested scrolling, skeleton/row arrivals, reduced motion, and draw ownership. It is separate from the default test chain because cadence is hardware-dependent.
- Final acceptance includes all five routes at 320, 390, 740x360, 768, 900, 1024, 1089, 1281, 1440, and 1920 widths; short dialogs; reduced motion; local-only network behavior; 200%-equivalent reflow; and real 2x page scaling.

## Verified finish

- All 18 performance scenarios passed at the measured 100 Hz headless-Chromium cadence, including the DPR-2 and 4× CPU-throttled canvas runs. Native nested scrolling scheduled zero redundant application frames. This does not claim a physical display can exceed its own refresh ceiling.
- Hallmark finished with 0 failures and 0 warnings. Taste finished with 0 failures; the intentional exceptions are mono timestamps/compact measurements and Console's 12px mobile metadata. Console log messages and controls remain 14px. Host Grotesk stays pinned instead of the stale generic font suggestion.
- Every taste screenshot was reviewed, and all five screens plus both hover treatments were captured and reviewed at 1920×1080 in `.taste-skill/final-1920/`. The captures reported no horizontal overflow, console errors, or external requests.
- Independent specification and quality findings were fixed. The final targeted reviewer returned APPROVED after the disabled-hover regression was closed.
- The local `sharp` native binary is missing in this worktree, so the boot test reports its known embedding-model warning and uses the lexical fallback. Boot still exits 0; this environment issue is unrelated to the frontend and does not affect the browser or rendering results.
