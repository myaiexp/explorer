# Design System — Wander

A minimal dark-mode UI designed for tool-like apps: data-dense, keyboard-friendly, no decorative chrome.

---

## Fonts

Self-hosted. `index.html` links `fonts/fonts.css?v=__COMMIT__`. The files (`fonts.css`, `dm-sans.woff2`, `jetbrains-mono.woff2`) are generated from `fonts.json` by `helm/scripts/webfonts`: DM Sans 400 and 700, JetBrains Mono 400. The CSP `font-src` is `'self'` only, so a Google Fonts stylesheet would be blocked.

- **UI font**: `DM Sans` — clean, slightly geometric sans. Used for all body text, labels, buttons.
- **Mono font**: `JetBrains Mono` — for coordinates, codes, data values.
- Base size: `14px`, antialiased (`-webkit-font-smoothing: antialiased`)

---

## Color Tokens

```css
:root {
    --bg: #1a1a1a;           /* main background */
    --bg-deep: #0f0f0f;      /* deepest bg — top bar, page background */
    --surface: #252525;      /* cards, inputs, raised elements */
    --border: #333;          /* all borders */
    --text: #e5e5e5;         /* primary text */
    --text-secondary: #888;  /* labels, hints, secondary info */
    --accent: #3b82f6;       /* primary blue — buttons, focus rings, links */
    --accent-hover: #2563eb; /* darker blue on hover */
    --success: #22c55e;      /* green — confirmations, "visited" state */
    --error: #ef4444;        /* red — errors, destructive/active toggle */
    --radius: 6px;           /* default border-radius */
    --font: 'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    --mono: 'JetBrains Mono', 'Courier New', monospace;
}
```

Tinted backgrounds for status indicators use low-opacity versions of semantic colors:

- Error bg: `rgba(239, 68, 68, 0.15)` with `rgba(239, 68, 68, 0.3)` border
- Badge backgrounds: the badge's own colour at `0.15` (see Badges)

### Route color

Walk polylines are **not** CSS custom properties. Both outbound and return legs share one user-picked color from `ROUTE_COLORS` in `map-view.js` (Wong/Tol-derived, colorblind-safe). Default is Coral. Applied via `drawRoutePair` / `drawRouteGlow`; persisted as `walk_route_color`. The prefs modal (`#prefsModal` / `#routeColorSwatches`) is the picker — see Color Swatches below.

| Name    | Hex       | Notes   |
| ------- | --------- | ------- |
| Coral   | `#E66100` | default |
| Sky     | `#56B4E9` |         |
| Teal    | `#009E73` |         |
| Magenta | `#CC79A7` |         |
| Gold    | `#F0E442` |         |

---

## Layout

### App Shell

Full-viewport column layout with a fixed top bar and a flex content area below:

```
┌─────────────────────────────────┐  ← top-bar (40px, border-bottom)
│                                 │
│  ┌──────────┐  ┌─────────────┐  │  ← main (flex-row on desktop)
│  │  panel   │  │   content   │  │
│  │  (360px) │  │   (flex: 1) │  │
│  └──────────┘  └─────────────┘  │
└─────────────────────────────────┘
```

On mobile (`< 768px`): panel moves below content, capped at `45vh`, scrollable.
On desktop (`≥ 768px`): panel is a left sidebar, `360px` wide, full height.

```css
/* Mobile-first: panel below */
.main { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.panel { flex-shrink: 0; max-height: 45vh; border-top: 1px solid var(--border); }

@media (min-width: 768px) {
    .main { flex-direction: row; }
    .panel { order: -1; width: 360px; max-height: none; border-top: none; border-right: 1px solid var(--border); }
}
```

### Top Bar

Height `40px`, `padding: 0 12px`. Brand name on the left, actions on the right.
Background: `--bg-deep`. Always use `flex-shrink: 0` and `z-index: 1100` so the bar covers Leaflet map controls.

Stacking scale (must stay in this order — a restyle that drops the top bar back to 100 puts it under the toast and the map zoom buttons):

| Layer          | z-index | Notes                                      |
| -------------- | ------- | ------------------------------------------ |
| Overflow menu  | 200     | `position: absolute` inside the top bar    |
| Consent toast  | 1000    | fixed bottom; sits below the top bar       |
| Top bar        | 1100    | covers map controls along the top edge     |
| Modal overlay  | 10000   | FIT export / prefs; above everything else  |

---

## Typography

| Use             | Size    | Weight                     | Color              | Notes                                                 |
| --------------- | ------- | -------------------------- | ------------------ | ----------------------------------------------------- |
| Brand name      | 15px    | 600                        | `--text`           | `letter-spacing: -0.01em`                             |
| Body / inputs   | 14px    | 400                        | `--text`           |                                                       |
| Buttons         | 14px    | 600 (primary), 500 (ghost) | —                  |                                                       |
| Form labels     | 12px    | 500                        | `--text-secondary` | `text-transform: uppercase`, `letter-spacing: 0.04em` |
| Section headers | 11px    | 600                        | `--text-secondary` | `text-transform: uppercase`, `letter-spacing: 0.06em` |
| Small/secondary | 12–13px | 500                        | `--text-secondary` |                                                       |
| Monospace data  | 13px    | 400                        | `--text`           | JetBrains Mono                                        |

---

## Components

### Inputs

```css
input[type="text"],
input[type="number"] {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 8px 10px;
    font-size: 14px;
    color: var(--text);
    outline: none;
    transition: border-color 0.15s;
    width: 100%;
}
input:focus { border-color: var(--accent); }
input::placeholder { color: #555; }
```

Inputs sit inside `.input-group` (flex column, `gap: 6px`) with a `<label>` above.

### Buttons

**Primary** — filled blue, full-width in action rows:

```css
.btn-primary {
    padding: 10px 16px;
    background: var(--accent);
    color: #fff;
    border: none;
    border-radius: var(--radius);
    font-size: 14px;
    font-weight: 600;
    transition: background 0.15s;
}
.btn-primary:hover { background: var(--accent-hover); }
.btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
/* Active/destructive toggle state: */
.btn-primary.active { background: var(--error); }
```

**Ghost** — transparent with border:

```css
.btn-ghost {
    padding: 10px 16px;
    background: none;
    color: var(--text-secondary);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    font-size: 14px;
    font-weight: 500;
    transition: color 0.15s, border-color 0.15s;
}
.btn-ghost:hover { color: var(--text); border-color: var(--text-secondary); }
```

**Icon button** — square, 28–36px, no fill:

```css
.icon-btn {
    display: flex; align-items: center; justify-content: center;
    width: 36px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text-secondary);
    transition: color 0.15s, border-color 0.15s;
}
.icon-btn:hover { color: var(--accent); border-color: var(--accent); }
```

**Action row** — primary + ghost side by side:

```html
<div class="action-row"> <!-- display:flex; gap:8px -->
    <button class="btn-primary" style="flex:1">Primary</button>
    <button class="btn-ghost">Secondary</button>
</div>
```

> **Important:** Never use `<label>` styled as a button — browsers apply inconsistent UA styles. Always use real `<button>` elements.

### Pill Toggle (Radio Group)

Segmented control from hidden radio inputs:

```css
.radio-group {
    display: flex;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
}
.radio-option {
    flex: 1; display: flex; align-items: center; justify-content: center;
    padding: 7px 12px; font-size: 13px; color: var(--text-secondary);
    cursor: pointer; transition: background 0.15s, color 0.15s;
}
.radio-option + .radio-option { border-left: 1px solid var(--border); }
.radio-option input[type="radio"] { position: absolute; opacity: 0; width: 0; height: 0; }
.radio-option:has(input:checked) { background: var(--accent); color: #fff; font-weight: 500; }
.radio-option:hover:not(:has(input:checked)) { background: rgba(255,255,255,0.04); color: var(--text); }
```

### Slider

Custom-styled range input, `4px` track, `14px` accent-colored thumb:

```css
input[type="range"] {
    flex: 1; height: 4px;
    -webkit-appearance: none; appearance: none;
    background: var(--border); border-radius: 2px;
    outline: none; cursor: pointer;
}
input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 14px; height: 14px; border-radius: 50%;
    background: var(--accent); border: none;
}
```

Wrap in a `.slider-row` (flex, `gap: 6px`) with small text labels on each end.

### Cards / Surfaces

```css
.result-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px;
}
```

Section header inside card:

```css
.result-header {
    font-size: 11px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.06em;
    color: var(--text-secondary);
    margin-bottom: 8px;
}
```

Monospace data block inside card:

```css
.coordinates {
    font-family: var(--mono); font-size: 13px;
    padding: 6px 8px;
    background: rgba(255,255,255,0.04);
    border-radius: 4px;
}
```

### Badges

Small inline pill indicators in a `.badges-row` (flex, `gap: 6px`, wraps). One variant per result metric (`style-result.css`):

```css
.badge {
    font-size: 12px; font-weight: 500;
    padding: 4px 8px; border-radius: 4px;
}
.badge-dist { background: rgba(59,130,246,0.15); color: var(--accent); }   /* distance */
.badge-time { background: rgba(34,197,94,0.15);  color: var(--success); }  /* walk time */
.badge-bike { background: rgba(251,191,36,0.15); color: #fbbf24; }         /* bike time */
.badge-car  { background: rgba(167,139,250,0.15); color: #a78bfa; }        /* car time */
```

Amber `#fbbf24` and violet `#a78bfa` are literals, not tokens. Amber is also the favorite button's hover and active colour (`.btn-favorite`).

### Dropdown Menu

Attached to an icon button in the top bar:

```css
.overflow-menu {
    position: absolute; top: 100%; right: 0; margin-top: 4px;
    background: var(--surface); border: 1px solid var(--border);
    border-radius: var(--radius); padding: 4px;
    min-width: 160px; box-shadow: 0 8px 24px rgba(0,0,0,0.4);
}
.overflow-menu button {
    display: block; width: 100%; text-align: left;
    padding: 8px 12px; background: none; border: none;
    color: var(--text); font-size: 13px; border-radius: 4px;
    transition: background 0.1s;
}
.overflow-menu button:hover { background: rgba(255,255,255,0.06); }
```

Toggle with a `.open` class (or `display: none` / `display: block`).

### Color Swatches (Preferences)

The preferences modal (`#prefsModal`, z-index 10000 with the FIT modal) hosts a route-color picker. `#routeColorSwatches` is a `.swatch-grid` filled at open time by `renderRouteColorSwatches()` (`prefs-modal.js`). Each `.swatch` is a 36px circular button; `.active` marks the current `ROUTE_COLORS` pick.

```css
.swatch-grid {
    display: flex;
    gap: 12px;
    flex-wrap: wrap;
}
.swatch {
    width: 36px; height: 36px; border-radius: 50%;
    border: 2px solid transparent;
    cursor: pointer; padding: 0;
    background-clip: content-box;
    box-shadow: 0 0 0 2px var(--bg) inset;
    transition: transform 0.1s, border-color 0.15s;
}
.swatch:hover { transform: scale(1.08); }
.swatch.active { border-color: var(--text); }
```

### Loading State

Pulsing dot + message:

```css
.loading-pulse {
    width: 8px; height: 8px; border-radius: 50%;
    background: var(--accent);
    animation: pulse 1.2s ease-in-out infinite;
}
@keyframes pulse {
    0%, 100% { opacity: 0.3; transform: scale(0.8); }
    50%       { opacity: 1;   transform: scale(1.2); }
}
```

### Notifications (Error, Success, Warning)

`.notification` is hidden until `.active` is added, then slides in. The stylesheet carries the error look:

```css
.notification {
    display: none;
    padding: 8px 10px; border-radius: var(--radius); font-size: 13px;
    background: rgba(239,68,68,0.15);
    color: #fca5a5;
    border: 1px solid rgba(239,68,68,0.3);
}
.notification.active { display: block; animation: slideDownFade 0.18s ease-out both; }
```

`showToast` (`toast.js`) applies the other two variants to the same element as inline styles from `TOAST_VARIANTS`, and clears them when the toast hides:

| Variant | Text      | Background                 | Border                    | Shown for |
| ------- | --------- | -------------------------- | ------------------------- | --------- |
| Error   | `#fca5a5` | `rgba(239, 68, 68, 0.15)`  | `rgba(239, 68, 68, 0.3)`  | 5 s       |
| Success | `#86efac` | `rgba(34, 197, 94, 0.15)`  | `rgba(34, 197, 94, 0.3)`  | 4 s       |
| Warning | `#fcd34d` | `rgba(245, 158, 11, 0.15)` | `rgba(245, 158, 11, 0.3)` | 5 s       |

### Scrollbar

Thin, unobtrusive, on the panel's scroll container:

```css
.panel-scroll::-webkit-scrollbar       { width: 4px; }
.panel-scroll::-webkit-scrollbar-track { background: transparent; }
.panel-scroll::-webkit-scrollbar-thumb { background: var(--border); border-radius: 2px; }
```

---

## Spacing & Sizing Reference

| Token                     | Value                                                               |
| ------------------------- | ------------------------------------------------------------------- |
| Panel padding             | `14–16px`                                                           |
| Gap between form sections | `12–14px`                                                           |
| Gap within input group    | `6px`                                                               |
| Gap in action rows        | `8px`                                                               |
| Border radius             | `6px` (components), `4px` (inner elements like badges, mono blocks) |
| Top bar height            | `40px`                                                              |
| Transition duration       | `0.15s` (most), `0.1s` (hover bg fills)                             |

---

## Design Principles

1. **Dark but not heavy** — `#1a1a1a` bg with `#252525` surfaces creates clear layering without high contrast fatigue.
2. **Borders over shadows** — `1px solid #333` everywhere instead of drop shadows. Shadows only for floating menus (`box-shadow: 0 8px 24px rgba(0,0,0,0.4)`).
3. **Accent sparingly** — blue accent only on primary CTA, focused inputs, and active states. Don't scatter it.
4. **Uppercase labels** — small `12px` uppercase labels with wide tracking identify form fields without taking space.
5. **No spinners on number inputs** — hide native browser spinners, replace with custom `+`/`-` buttons if needed, or leave clean.
6. **Semantic color for state** — success green for confirmations/completed actions, error red for destructive/active-cancel states.
