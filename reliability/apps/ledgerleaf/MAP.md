---
version: 0.9.2
updated: 2026-11-09
---
The Map for Ledgerleaf, a fictional sample app.

## Goal

An invoice that is right to the cent, sent once, and exportable without waiting on anyone.

## System

```mermaid
flowchart LR
  page[page: index.html + app.js] -->|api| server[server.py]
  server --> ledger[(ledger.json)]
  server -->|export job| q[[queue]]
  q --> worker[worker thread]
  worker --> files[(exports/*.csv)]
  server --> outbox[(outbox/ : stands in for the email provider)]
```

## Scoreboard

<!-- scoreboard:begin -->
<!-- scoreboard:end -->

## Lanes

Feature in flight: none · Parking lot: 1 · Lock: none

## Plan

### Phase 1: invoices
- [x] Totals are exact `j.invoice-total`
- [x] Send emails the customer once `j.send-invoice`

### Phase 2: export
- [x] CSV export through the worker `j.export-csv` `backend.queue-drains`
- [ ] CSV proven to open in a spreadsheet `j.csv-opens`

## Parking lot

| journey id | asked on | touches | unblocks when |
|---|---|---|---|
| `j.recurring-invoices` | 2026-10-20 | server.py | there is a scheduler to run it |

## Log

- 2026-11-09 Export journeys kept out of the release gate on purpose: a stalled worker should page, not block a fix.
