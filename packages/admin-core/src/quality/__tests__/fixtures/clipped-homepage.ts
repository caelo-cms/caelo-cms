// SPDX-License-Identifier: MPL-2.0

/**
 * The feature grid of the homepage the real-AI suite's AI built and
 * published on 2026-12-02 (run 46929755720, chat f9fadadc): the theme
 * tokens it set, and the Feature Grid and Feature Card modules' CSS as
 * staged, after its own two layout fixes (`minmax(0, 1fr)` columns,
 * `min-width: 0` on the card). Their one-line command pills keep
 * `white-space: nowrap; overflow-x: auto` in 302px boxes at 1280px:
 * "pricing-refresh" runs past the pill's padding edge, where it is cut;
 * "--sandbox" only into the right padding, where it still shows.
 */

/** The card module's id on that page (every card is one module, three content instances). */
export const CARD_MODULE_ID = "23d8a45e-c17f-4861-9b48-f8f41091490b";
/** The grid module's id on that page. */
export const GRID_MODULE_ID = "8a639a85-9f99-4d3c-a620-58a085934565";

const THEME = `:root{--color-card:#ffffff;--color-ring:#2347d9;--color-muted:#eef2fb;--color-accent:#12b5a5;--color-border:#d9e1f4;--color-primary:#2347d9;--color-ink-deep:#0a1230;--color-background:#ffffff;--color-foreground:#0b1530;--color-surface-alt:#f1f5fd;--color-muted-foreground:#4a5678;--radius-lg:0.75rem;--radius-md:0.5rem;--radius-sm:0.25rem;--shadow-md:0 4px 6px -1px rgba(0, 0, 0, 0.1);--shadow-xl:0px 24px 48px -12px rgba(10,18,48,0.22);--spacing-lg:1.5rem;--spacing-md:1rem;--spacing-sm:0.5rem;--spacing-xl:2rem;--spacing-xs:0.25rem;--spacing-2xl:3rem;--spacing-section:4rem;--spacing-section-lg:5.5rem;--gradient-subtle:linear-gradient(180deg, #f1f5fd 0%, #ffffff 100%);--font-body:Inter, system-ui, sans-serif;--leading-body:1.6;--font-mono:JetBrains Mono, ui-monospace, Menlo, Consolas, monospace;--text-mono:0.875rem;--font-heading:Space Grotesk, Inter, system-ui, sans-serif;}
body{margin:0;font-family:var(--font-body);color:var(--color-foreground)}`;

const GRID_CSS = `.feature-grid { background: var(--gradient-subtle); background-color: var(--color-surface-alt); padding: var(--spacing-section) var(--spacing-lg); scroll-margin-top: 4rem; }
.feature-grid .feature-grid__inner { max-width: 72rem; margin: 0 auto; }
.feature-grid .feature-grid__head { max-width: 40rem; margin: 0 0 var(--spacing-2xl); }
.feature-grid .feature-grid__title { margin: 0 0 var(--spacing-md); font-family: var(--font-heading); font-weight: 700; font-size: clamp(1.75rem, 4vw, 2.5rem); line-height: 1.15; letter-spacing: -0.02em; color: var(--color-foreground); text-wrap: balance; }
.feature-grid .feature-grid__intro { margin: 0; font-size: 1.125rem; line-height: 1.6; color: var(--color-muted-foreground); }
.feature-grid .feature-grid__cards { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--spacing-lg); }
@media (min-width: 48rem) { .feature-grid .feature-grid__cards { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (min-width: 60rem) { .feature-grid { padding: var(--spacing-section-lg) var(--spacing-lg); } }`;

/** The Feature Card module's CSS as published (the failing state). */
export const CARD_CSS = `.feature-card { position: relative; min-width: 0; height: 100%; display: flex; flex-direction: column; gap: var(--spacing-sm); padding: var(--spacing-xl); background: var(--color-card); border: 1px solid var(--color-border); border-top: 3px solid var(--color-primary); border-radius: var(--radius-lg); box-shadow: var(--shadow-md); scroll-margin-top: 6rem; transition: transform .2s, box-shadow .2s; }
.feature-card:hover { transform: translateY(-3px); box-shadow: var(--shadow-xl); }
.feature-card .feature-card__label { margin: 0; font-family: var(--font-mono); font-size: var(--text-mono); font-weight: 500; letter-spacing: 0.06em; text-transform: uppercase; color: var(--color-primary); }
.feature-card .feature-card__title { margin: 0; font-family: var(--font-heading); font-size: 1.5rem; line-height: 1.2; letter-spacing: -0.01em; color: var(--color-foreground); }
.feature-card .feature-card__text { margin: 0; color: var(--color-muted-foreground); line-height: var(--leading-body); }
.feature-card .feature-card__code { margin: auto 0 0; padding-top: var(--spacing-md); }
.feature-card .feature-card__code code { display: block; padding: var(--spacing-sm) var(--spacing-md); background: var(--color-ink-deep); color: #c9f5ef; font-family: var(--font-mono); font-size: 0.8125rem; border-radius: var(--radius-md); overflow-x: auto; white-space: nowrap; }`;

/** The fix the design-quality skill teaches: the pill wraps. */
export const WRAPPED_CODE_CSS =
  ".feature-card .feature-card__code code { white-space: normal; overflow-wrap: anywhere; }";

const CARDS = [
  {
    anchor: "branched-edits",
    label: "01 · Branched edits",
    title: "Every change starts on a branch",
    text: "Let AI and your team rewrite pages, modules and themes in isolation. Review the result on a preview, then merge only what you trust. Nothing touches the live site until you say so.",
    code: "$ caelo branch create pricing-refresh",
  },
  {
    anchor: "plugin-sandbox",
    label: "02 · Plugin sandbox",
    title: "Plugins run in a sandbox",
    text: "Extend Caelo with plugins that only get the permissions you grant. Each one runs isolated from your content, your data and from every other plugin.",
    code: "$ caelo plugin install seo --sandbox",
  },
  {
    anchor: "snapshot-revert",
    label: "03 · Snapshot revert",
    title: "Undo anything with a snapshot",
    text: "Every write is snapshotted. Spot a bad edit, a broken layout or a risky deploy, and roll the page or the whole site back to a known-good state in one step.",
    code: "$ caelo snapshot revert 4f2a9c1",
  },
];

/** The card markup as the module's template renders it (HTML only, no page frame). */
export function cardHtml(card: (typeof CARDS)[number]): string {
  return `<article class="feature-card" id="${card.anchor}" data-caelo-module-id="${CARD_MODULE_ID}">
  <p class="feature-card__label">${card.label}</p>
  <h3 class="feature-card__title">${card.title}</h3>
  <p class="feature-card__text">${card.text}</p>
  <p class="feature-card__code"><code>${card.code}</code></p>
</article>`;
}

/** The section's markup (grid module with its three cards). */
export function featureGridHtml(): string {
  return `<section class="feature-grid" id="features" data-caelo-module-id="${GRID_MODULE_ID}">
  <div class="feature-grid__inner">
    <header class="feature-grid__head">
      <h2 class="feature-grid__title">Built so AI edits are safe to ship</h2>
      <p class="feature-grid__intro">Three guardrails that turn fast, AI-assisted changes into production you can trust.</p>
    </header>
    <div class="feature-grid__cards">${CARDS.map(cardHtml).join("")}</div>
  </div>
</section>`;
}

/**
 * A whole page with the section.
 *
 * @param extraCss - appended after the modules' CSS (a fix to try).
 */
export function clippedHomepage(extraCss = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Caelo</title><style>${THEME}
${GRID_CSS}
${CARD_CSS}
${extraCss}</style></head><body>${featureGridHtml()}</body></html>`;
}
