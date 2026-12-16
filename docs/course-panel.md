# The Course panel

The place in the [Observatory](observatory.md) where a human sets the course: the
[heading](autonomy.md#the-heading), the [automation level](autonomy.md#the-dial) with its per-check
modes, and the hold windows. It shows what applies now, where it came from, and what agents will
pick next.

```bash
npx lodestar hello --role human --id <your-id>   # once: register your identity as a human
npx lodestar observatory --as <your-id>              # then press Course
```

Or open `http://127.0.0.1:4680/settings` for the panel on a page by itself.

## How it fits together

```mermaid
flowchart LR
  page["Observatory page<br/>&lt;lodestar-course&gt;"] -->|"GET, POST + x-war-token"| api["/api/settings"]
  api --> gate{"human identity?"}
  gate -->|"no: 403, panel is read-only"| page
  gate -->|yes| mods["heading module<br/>policy module"]
  mods -->|"same records as the CLI"| bus[("lodestar-bus")]
  bus -->|"lodestar next,<br/>autonomy check"| agents["Agents"]
```

The panel holds no rules. It reads and writes through the same heading and policy modules as the
CLI, so `lodestar heading set`, `lodestar autonomy set` and the panel write exactly the same bus
records, and the newest one from a human identity wins whichever way it was written.

## What is in the panel

| Section | What it shows | What you can change |
|---|---|---|
| **Heading** | The effective heading in one line, whether it comes from `lodestar.yaml` or the bus, who set it and when, and whether it selects work at the current level | Note, pillars, theaters, types, milestones, max effort, include (picked first, in order) and exclude. Clear goes back to the heading in `lodestar.yaml` |
| **Next picks** | Up to 8 items agents pick next, each with why (`selected`, `pinned`, `heading`, `any`), and how many ready scored items are off course | Nothing directly: it redraws as you edit the heading, before you save |
| **Automation level** | The level, each check's mode, and whether it comes from the default, the file or the bus | The level (`manual` to `full`) and a mode per check (`human`, `hold`, `auto`) on top of it |
| **Hold windows** | The hours for `plan`, `merge` and `publish` | Each window, up to 336 hours. A window only matters for a check on `hold` |

Saving a heading replaces the whole heading, as `lodestar heading set` does. Include or exclude
ids that are not in the matrix are listed as unknown. The preview writes nothing.

## Who can change things

Only a human identity. Register one with `npx lodestar hello --role human --id <id>` and start
the Observatory with `--as <id>`. An agent, or any identity that is not a human, gets the same
panel read-only, with the reason shown, and the server refuses its changes with 403.

What [never changes at any level](autonomy.md#what-never-changes-at-any-level) is not on the
panel: the review gate, the human veto and the release gate's journeys have no setting.

## API

All routes answer on localhost only, with the same checks as the Observatory's command route.

| Route | Body | Returns |
|---|---|---|
| `GET /api/settings` | | The whole view: `me`, `canSet`, `heading`, `picks`, `offCourse`, `autonomy`, `options`, `demo`. In verified mode with a decisions issue it reads GitHub once per request and shows the heading the checks read (decision 0069): source `github`, or source `none` with `heading.headingUnknown` and only human-selected picks when it can't be read. Previews, saves and demo mode don't read GitHub |
| `POST /api/settings/preview` | `{ heading }` | `{ ok, picks, offCourse, line, unknown }`. No write |
| `POST /api/settings/heading` | `{ heading }`, a heading object or `null` to clear | `{ ok, message, settings }` |
| `POST /api/settings/autonomy` | `{ level, checks?, hold_hours? }` | `{ ok, message, settings }` |
| `GET /settings` | | The panel on a page by itself |
| `GET /settings/panel.js` | | The `<lodestar-course>` element |

Every POST needs the headers `x-war-token: <token>` and `content-type: application/json`,
the preview included. Errors are `{ ok: false, message }`:

| Status | Meaning |
|---|---|
| 400 | Invalid heading or settings |
| 403 | Wrong or missing token, or not a human identity |
| 409 | The bus refused the write |
| 413 | Body too large |
| 415 | Not JSON |

## Embedding it in another page

The panel is one custom element with no dependencies and no external assets. A page served by the
Observatory adds one script tag carrying the page's nonce:

```html
<script nonce="PAGE_NONCE" src="/settings/panel.js"></script>
```

Then either open it as a slide-over drawer from your own button:

```js
LodestarCourse.open();   // creates or reuses one <lodestar-course> on document.body
```

or place it in the page flow:

```html
<lodestar-course inline></lodestar-course>
```

| Attribute | Default | Use |
|---|---|---|
| `token` | `window.__WAR__?.token` | The Observatory's token sent as `x-war-token` |
| `api` | `''` (same origin) | Base URL in front of `/api/settings` |
| `inline` | off | Render in the page flow instead of as a drawer |

The element also has `open()`, `close()` and `refresh()` methods. It uses a shadow DOM, so the
host page's styles do not leak in.

## Demo mode

`npx lodestar observatory --demo` gives you the full panel against the simulation. Changes
are kept in memory only: nothing is written to the bus, and they are gone when the server stops.
