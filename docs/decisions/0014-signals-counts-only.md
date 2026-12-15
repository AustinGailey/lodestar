# 0014: Signals: counts only, declared names, own records on the bus

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0046
- **Decided by:** the builder's plan, approved with conditions by a reviewer agent on the bus
  (the plan check is `auto` at the autopilot level). The two open choices below were the
  reviewer's to settle.

## Context
Nothing a customer does in a product reached the backlog. Reports could measure code shipped but
not customers served. A product needs a way to send numbers here, and the bus they land on is a
public, permanent branch.

## Decision
- **A signal is one aggregate: a name, a period, a number, an optional unit from a closed list.**
  The schema is strict. Unknown keys are refused, so there is no field free text could ride in.
  Values are parsed strictly and never coerced; periods must be real days, ISO weeks or months.
- **Only names declared under `signals:` in `lodestar.yaml` are accepted.** The builder recommended
  accepting any valid slug. The reviewer chose the declared list: the realistic leak is a job that
  loops over customers and mints one name per customer, and a declared list puts every name
  through a reviewed PR and the privacy check. The cost is one small PR per new count.
- **Names shaped like an email address or an id are refused**, also with hyphens removed. This is a
  backstop. The closed shape and the declared list are the controls.
- **No refusal repeats what it refused**: not the name, the key or the value, on any path,
  including batches, the argument parser and malformed files skipped on read.
- **The value is bounded, because it is the one place a number shaped like an id could ride.** At
  most 999999 unless the declaration raises it with `max_value` (never past 9999999, seven digits),
  at most two decimal places, and whole above 999999, checked on the number itself so flags, batches
  and code share one rule. Review found that a phone number passed as a value, and then that a
  ceiling of nine digits let a nine-digit id through on a raised limit. So the ceiling is seven
  digits and a value never holds more than eight digits in all: nothing of nine digits or more
  fits. A number field cannot be fully closed (a short id is a number): the bound does not prove a
  small number is a count, names and limits are reviewed in `lodestar.yaml`, and the guide says so.
- **Record ids are deterministic and cannot clash**: stamp, agent, period, then the count of earlier
  writes of that name and period. Review found that random suffixes lost a record in a large batch.
  A write onto an existing path fails with nothing written.
- **Signals are their own records** at `signals/<name>/<stamp>-<agent>-<period>-<nnnn>.json`, not ops events.
  The event stream stays readable and intake gets a typed read. One `warning` event is logged when
  a signal turns flagged: once per crossing, not again on a correction.
- **A name keeps one period granularity** (that of its first record). The change in the report is
  only ever between like periods in the same unit; with one period it is absent, not zero.
- **Thresholds are optional and live with the declaration**: `min`, `max`, `drop_pct`, `rise_pct`.
  The assessment is a pure function, modelled on the channels monitor (decision 0012).

## Consequences
- A product can start reporting with one line in `lodestar.yaml` and one scheduled step.
- A determined caller can still spell a person into a declared slug; a reviewer reading the
  declaration is the last check. The guide says so.
- Old records are never pruned and a job that goes quiet is not noticed yet (OPP-0070).
- The counts step inside each product, the intake skill (OPP-0007) and any chart are separate work.
