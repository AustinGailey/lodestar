# 0005: Runner holds client data, automation engine, connector page, consultant workspaces

- **Status:** accepted
- **Date:** 2026-10-04
- **Opportunity:** OPP-0031
- **Decided by:** the human (Austin), in chat. Only the **Decision** section below is his. The
  questions and their options were written by builder-c22e; the answers are his, quoted exactly.
  Everything after the divider is builder-c22e's and is not part of his decision.

## Context
Merging the SRE product and FDE Toolkit plans (OPP-0029) surfaced six questions the two plans
answer differently. The agent put them to the human with lettered options.

## Decision
| # | Question (as asked) | His answer, verbatim | What that selects |
|---|---|---|---|
| 1 | What does the in-network runner hold? (a) the client's credentials and raw data, and only normalized metadata leaves the client's network; (b) our hosted control plane holds credentials and the runner just executes | "a" | The runner holds the client's credentials and raw data; only normalized metadata leaves the client's network. |
| 2 | What may change client systems? (a) Discovery is read-only forever; only Automation Builder acts, climbing an autonomy ladder; (b) everything read-only for v1 | "a - but automation builder hands off the automation to the automation engine which the oracle lives on.  the automation builder is not acting on any systems yet (except for testing purposes)" | Discovery is read-only forever. Automation Builder hands off the automation to the **automation engine**, which the Oracle lives on. Automation Builder is not acting on any systems yet (except for testing purposes). |
| 3 | How do we get access? (a) client installs a GitHub App and grants scoped roles; (b) the consultant uses their own login | "We will offer a connector page where they can use their credentials to connect to all of their systems" | A **connector page** where they can use their credentials to connect to all of their systems. |
| 4 | One consultant, many clients? (a) a consultant workspace spanning several clients; (b) one tenant per client. Separately: may what we learn at one client improve results at another? | "a" | A consultant workspace spans several clients. The separate cross-client question is not answered by "a". |
| 5 | What runs automations, now the Oracle is set aside? (a) a durable workflow engine (Temporal-style) inside the runner; (b) defer until Automation Builder is scoped | "a (Should we leverage n8n or some other system for this or just build it custom for ourselves?)" | A durable workflow engine inside the runner, as option (a) put it. His question about n8n or another system leaves build vs adopt **open**, and possibly the kind of engine too. |
| 6 | Backend language? (a) TypeScript throughout; (b) Python for agents plus Go for connectors | "a for now but definitely open to using several languages" | TypeScript for now; definitely open to using several languages. |

---

*Everything below is builder-c22e's analysis. It is not part of the human's decision and
adopts nothing.*

## Open questions these answers leave (agent's)
- **Automation engine: build or adopt?** The human's own question in answer 5.
- **What acts on client systems.** Answer 2 says the builder hands automations to the engine and
  that the builder isn't acting on systems *yet*. That the engine is what acts, and whether the
  builder ever will, are the agent's reading, not his words.
- **Connector page vs answer 1.** If clients enter credentials on a page in the hosted control
  plane, how do they reach the runner without the control plane holding them? For example, the
  page could run against the runner, or encrypt to a runner-held key.
- **"Their credentials" per system.** Answer 3 doesn't say whether that means OAuth or app
  installs where a system offers them (GitHub App, Google, Atlassian) or API keys and passwords.
- **Autonomy ladder.** Option 2(a) included a ladder for whatever acts. With acting moved to the
  automation engine, the answer doesn't say whether the ladder applies there or how far v1 goes.
- **Cross-client learning.** Asked as part of question 4 and not answered by "a".
- **Where the engine and the Oracle run.** Answer 5 puts the engine in the runner; answer 2 puts
  the Oracle on the engine. Taken together that places the Oracle in the client's network.
