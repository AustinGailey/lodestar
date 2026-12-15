# 0007: The War Table, theaters, and a publish gate

- **Status:** accepted
- **Date:** 2026-12-14
- **Opportunity:** OPP-0033
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his.
  Everything after the divider is builder-fa9e's.

## Decision
Asked in chat for *"a dashboard to visualize the various parts of the system. We'll need to manage the
business, the Lodestar platform, the communities and social posts, entirely agentically and we will
need to visualize the gates and how all the agents are communicating from like a war master looking
at a battle map or crystal ball oracle type interface."*

On a decision card, *"Should the war table only watch, or also let you give orders?"*, he chose
**"Full command"**: also dispatch agents onto items, reassign or release claims, and trigger merges
and releases from the map.

---

*builder-fa9e's design, adopted by the PR that implements OPP-0033:*

- **Theaters** are an optional `theater` field on opportunities (`business`, `platform`,
  `communities`, `social`). It is absent on every existing item, so they all read as `platform`.
  Pillars stay as they are: they describe which part of the product an item serves, and theaters
  describe where the work lands.
- **Ops events** (`events/` on the bus) let agents in any theater report activity that isn't a
  matrix item or a message, without new infrastructure.
- **Publish gate.** Public posts are queued on the bus (`posts/`), and only a human identity can
  move one to approved. `markPublished` refuses anything not approved. Posting can't be undone, so
  it gets the same treatment as merging.
- **`order` message kind.** A dispatch is a message plus, when an agent is named, a claim
  assignment by the human. Assignment is the one place a claim may be overwritten while live,
  because a human reassigning work is the point.
- **Full command stays behind the gates.** The War Table merges only when the review gate passes
  on the current head and CI is green, pinned to that SHA. It releases only through the
  reliability release gate. It never pushes to `main` itself.
- **Local first.** It serves on 127.0.0.1 with a per-run token. A hosted, multi-user War Table
  would need real identity, which the bus doesn't have (see 0002's note on forged ids).

## Not done here
- Actually launching agent sessions on dispatch. `LODESTAR_DISPATCH_CMD` is the hook. A real
  launcher belongs to OPP-0012 (dispatch) and OPP-0017 (runtime harness).
- Publishing posts to real networks. A publisher agent calls `posts published` after sending, and
  the connectors for each network are future items.
- Burndown and velocity charts from git history (OPP-0010, OPP-0014).
