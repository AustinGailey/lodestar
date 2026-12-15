# 0012: Channels: a registry on main, readings on the bus, one adapter

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0056
- **Decided by:** the human, in the project chat. Only the **Decision** section below is his.
  Everything after the divider is the builders'.

## Decision
Asked in the project chat on 2026-12-14: *"fan agents to build the ability to create and monitor
new social media channels"*.

Lodestar could queue and gate posts (decision 0007), but it did not know which channels a project
has, could not prepare a new one, and could not tell whether a channel is healthy.

---

*The builders' design, adopted by the PR that implements OPP-0056:*

- **The registry is a yaml file on `main`; readings are bus records.** `channels.yaml` at the repo
  root lists each channel (id, platform, handle, url, purpose, owner, status, adapter, notes). It
  is durable, changes by PR and is checked by `lodestar validate`. Each reading is one immutable
  snapshot on the bus at `channels/<channel-id>/<snapshot-id>.json`. This is the split from
  decision 0001: what future agents must know is on `main`, what churns is on the bus.
- **One adapter interface, with optional `read` and `publish`.** `publish` has the same shape as
  the publishing pipeline's posting adapter (OPP-0042, in review as this is written), so one module per platform can serve both. Making them one type is OPP-0058
  (done: see the update at the end).
  A project's adapter is a module inside its own repo.
- **No account creation, by agents or by any adapter method.** The interface has no such method,
  on purpose. The human signs up and authorizes. That is the one human step in the flow. Adapters
  name environment variables for credentials; values are never in the repo, on the bus or printed.
- **Not connected means `unknown`, never invented numbers.** A channel with no adapter shows "not
  connected". The built-in `mock` adapter is explicit: it must be named in `channels.yaml`, its
  numbers are labelled mock data, and it sends nothing.
- **Health rules are code, with fixed thresholds for now.** Snapshots become ok, watch, trouble or
  unknown with a plain reason (the table is in `docs/channels.md`). A channel turning to trouble
  logs a `warning` event in the social theater, so it reaches the War Table and `lodestar report`.
- **The launch kit is deterministic scaffolding.** The CLI has no model. `channels new` fills the
  kit from the platform's rules and the brief (handle options, three bio drafts, an assets
  checklist, a seven-day plan), and the agent refines it. Platform limits were checked on
  2026-12-14 and the kit tells the human to confirm them at sign-up.

## Consequences
- The human's part of a new channel is one short step: sign up, authorize, set the channel `ready`.
- A dead or unanswered channel shows in the morning report instead of being found by a customer.
- A platform is added by writing one module. The same module can later post through the publish
  gate; nothing in this change posts.
- Until a human connects an adapter, a channel is `unknown`. That is honest, and it means
  monitoring is only as good as the adapters each project writes.
- Fixed thresholds will be wrong for some channels: a newsletter that goes out monthly trips the
  "no post for 21 days" rule.
- Real names of private ventures stay out of public repos: each project's `channels.yaml` lives in
  that project's own repo.
- Whether a handle is free cannot be checked by the CLI. Only a person sees that at sign-up.

## Not done here
- Per-project or per-channel thresholds.
- Built-in adapters for real platforms. Only `mock` ships.
- Posting from a channel: that is the publishing pipeline (OPP-0042) and the publish gate.
- Answering replies. Monitoring counts what is waiting; it does not reply.
- A scheduler. `channels check` runs when something runs it, for example cron next to the morning
  report.

## Update: one adapter type (OPP-0058)

- **The interface lives in one file.** `ChannelAdapter` in `src/channels/types.ts` is the only
  adapter interface. The publishing pipeline's `PostingAdapter` is no longer a second interface: it
  is `ChannelAdapter` with `publish` required, derived in the same file. `AdapterConfig`,
  `AdapterContext` and the entry schema are shared the same way, so an entry under
  `publish.adapters` has the shape of a channel's `adapter:`.
- **One module loader.** A project's module is found, confined to the repo and checked by one
  function in `src/channels/adapters.ts`, used by `channels check` and `posts run`. A module path is
  recognised the same way in both files.
- **A channel names its posting adapter only when `lodestar.yaml` says so.** `use: channel` under
  `publish.adapters` sends a channel's posts through the adapter it names in `channels.yaml`.
  Connecting a channel for reading does not by itself make anything post: without that entry the
  channel's posts stay a dry run, as before. The rejected alternative was to fall back to the
  channel's adapter whenever `publish.adapters` had no entry; that would have turned existing
  read-only setups into posting ones on upgrade.
- **Built-in adapters are not merged.** The `linkedin` reader (`src/channels/linkedin.ts`) and the
  `linkedin` poster (`src/publish/linkedin.ts`) stay two built-ins with different settings and
  scopes; both are typed by the one interface.
