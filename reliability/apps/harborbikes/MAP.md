---
version: 1.4.0
updated: 2026-11-09
---
The Map for Harbor Bikes, a fictional sample app. The owner writes these strips; Lodestar fills in the scoreboard and
the live values (`bin/lodestar map harborbikes`).

## Goal

A rider books a bike for a day in under a minute, and the shop never has two riders for one bike.

## System

```mermaid
flowchart LR
  page[page: index.html + app.js] -->|api| server[server.py]
  server --> store[(bookings.json)]
  server --> mailer[mailer]
  mailer --> outbox[(outbox/ : stands in for the email provider)]
```

## Scoreboard

<!-- scoreboard:begin -->
<!-- scoreboard:end -->

## Lanes

Feature in flight: none · Parking lot: 1 · Lock: none

## Plan

### Phase 1: bookings
- [x] Book and see it confirmed `j.book-a-bike`
- [x] No double bookings `j.no-double-booking`
- [x] Cancel frees the bike `j.cancel-frees-bike` `j.my-bookings`

### Phase 2: confirmations
- [x] Confirmation queued on every booking `j.confirmation-queued`
- [ ] Confirmation proven to arrive in a real inbox `j.confirmation-delivered`

## Parking lot

| journey id | asked on | touches | unblocks when |
|---|---|---|---|
| `j.pay-deposit` | 2026-11-02 | server.py | a payment provider is chosen |

## Log

- 2026-11-09 Deposit parked until a provider is picked; nothing else waits on it.
- 2026-11-02 Phase 1 closed: all four booking journeys green on staging.
