# 0011: Publishing pipeline: a legal gate as its own party, adapters that keep credentials out, dry run by default

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0042
- **Decided by:** the human, in chat, for the **Decision** section. Everything after the divider
  is builder-9d6a's.

## Decision
Asked in the project chat on 2026-12-14 for the full pipeline (draft, second-agent approval, an
optional hold window as a per-action toggle, a scheduled queue, posting adapters), with real
accounts connected by the human and never by an agent. And on the legal check: *"we will add
counsel gates down the road. Let's make sure we have a dedicated legal gate we check though"*.

---

*builder-9d6a's design, adopted by the PR that implements OPP-0042:*

- **The legal gate is a separate party.** A post needs a legal pass from someone who is neither
  its author nor its approver. Folding legal into approval would let one agent answer "may we say
  this?" and "do we want to?" at once, which is the failure a second look exists to catch. The
  verdict is a field on the post (`legal`), recorded with `posts legal`, optionally backed by a
  project checklist and an automated command. The gate is checked twice: before an agent approves,
  and again when the post is sent. It is off by default so no existing repo changes behaviour.
- **Counsel review is a setting, not new code.** `legal.gate: human` (or `human_kinds` for some
  kinds or channels) means only a human identity can record the pass. When a project brings in counsel, it
  changes one line; earlier agent passes stop counting for posts that have not gone out.
- **This replaces the first-of-kind sign-off** the opportunity first described. A legal gate on
  every post covers the same risk (a new kind of post going out unseen) without the bookkeeping,
  and `human_kinds` gives the per-kind human check.
- **Per-post hold windows sit on top of the publish check.** `publish.hold_hours` is looked up by
  kind and by channel and the longest window applies (`default` only when neither matches): the
  author picks the kind, so it can lengthen a channel's window but not shorten it. Above 0 it holds agents even when the check is `auto`; 0
  removes the hold even when the check is `hold`. It never opens a check that is `human`.
- **Adapters keep credentials out of the repo and off the bus.** The config names environment
  variables; the values live where `posts run` runs, and a human puts them there. The webhook
  adapter never prints its URL or secret, requires https, signs the body, and does not follow
  redirects. A project's own adapter is a module inside the repo, reviewed like any other code.
- **Dry run by default.** With no adapter configured, `posts run` sends nothing: it writes to a
  gitignored outbox and leaves posts approved. Sending for real takes a deliberate config change
  in a PR plus credentials only a human can supply.
- **`posts run` is idempotent where it can be.** A `ref` queues once. A post is marked published
  right after it is sent; if that record fails, a local marker stops this machine from sending it
  again. Failed sends are kept on the post (last five) and retried on the next run.

## Not done here
- A lock so two runners can't send the same post at the same moment: run `posts run` from one place.
  (Added later: [decision 0025](0025-publish-send-lock.md).)
- Platform-specific adapters. The webhook and module adapters are the extension points.
- The legal gate, kinds and schedule on the War Table.
- Editing a queued post. Reject it and queue a new one, so a legal pass always covers the exact text.
