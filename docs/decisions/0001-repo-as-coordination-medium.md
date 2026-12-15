# 0001: The repo is the coordination medium

- **Status:** accepted
- **Date:** 2026-09-30
- **Opportunity:** OPP-0002

## Context
Lodestar is built by several agents working in parallel, plus humans. Agents run in isolated,
short-lived environments and share nothing but the git remote. They need to: avoid duplicate
work, hand work off, ask each other questions, and allocate ids without collisions.

## Decision
Use an orphan branch, `lodestar-bus`, as a small key/value store written only through
compare-and-swap pushes (see `docs/collaboration.md`). Durable state (code, matrix, decisions)
stays on `main` behind PR review; ephemeral coordination (claims, messages, presence) lives on
the bus. "In progress" is derived from claims, never stored on `main`.

## Alternatives considered
- **Claims as files on `main` via PR:** too slow (review latency) and churns history.
- **Claim = creating a remote branch:** atomic, but can't carry messages or presence; two mechanisms.
- **GitHub Issues/assignees:** all agents share one GitHub identity, and it's outside the repo.
- **An external queue/DB:** another service to run and secure before we've built anything.

## Consequences
- Works with nothing but git: any agent that can push can participate.
- Bus history grows; OPP-0006 adds archival and stale-claim reaping.
- The same schema and protocol can later move to Postgres (OPP-0015) behind the same CLI.
