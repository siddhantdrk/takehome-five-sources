# DESIGN

**Loom:** https://www.loom.com/share/6b449b354dfe49fda53ff61ff6560223

## The shape of it

```
 Shopify        Yotpo   Trustpilot  Klaviyo  Attentive
 webhooks+API    poll      poll      cursor   cursor
     └──────────────┴─────────┴─────────┴────────┘
                          ▼
     connectors   three pools — live · scheduled · backfill, never shared
                          ▼
     RAW          object storage, append-only, {merchant}/{source}/{date}/{batch}
                          ▼        normalisers — version guard, per-field owner
     CANONICAL    Postgres, six entities, real FKs
                          ▼        materialisers — recompute on change
     SERVING      derived tables, one key one lookup
                          ▼
     agent        2–4 reads a turn, no vendor call in the path
```

The layers are separate because different things write them at different rates: a
stock webhook rewrites one serving row and never touches the catalogue.

| Layer | Option | Buys | Costs |
|---|---|---|---|
| Canonical | **Postgres** ✅ | Real foreign keys and check constraints; a read sees the latest write | Inserts get expensive before storage does |
| Canonical | ClickHouse `ReplacingMergeTree` | The version guard becomes a table setting instead of code — `ORDER BY (merchant_id, id)`, version `updated_at`. Cheap ingest | No constraints, and dedup is eventual, so reads need `FINAL` or `argMax` |
| Serving | **Derived tables beside canonical** ✅ | One system, written in the same transaction, nothing to invalidate | ~1–5ms a read rather than sub-ms |
| Serving | A separate key-value store | Sub-ms, and read load never touches the write path | Another system to run, rebuild and invalidate |
| Serving | No serving layer, query canonical | Nothing to keep in sync | The join and the review scan land on every read — what the budget forbids |
| Resolution | **Token index** ✅ | Bounded and predictable: a few key lookups, no model in the path | Exact words only — "dark grey" won't find `Charcoal` |
| Resolution | Full-text search | Typos, stemming, ranking | Another system, and its latency varies in a way a key lookup doesn't |
| Resolution | Embeddings | Understands that "dark grey" means charcoal | Embedding the query is a model call, 50–300ms — the whole budget. It belongs in the agent, which is already doing that work |

```sql
serving_stock(merchant_id, inventory_item_id)    -> quantity, as_of, location_ids
serving_token(merchant_id, token)                -> product ids
serving_reviews(merchant_id, subject_id, topic)  -> review ids, count, mean
```

At 30 merchants the whole serving set is under a gigabyte, so the choice is about
the tail, not the size. A key-value store earns its place when p95 starts coming
from connection waits rather than from our work.

- **The materialiser is a worker, not a database feature.** It consumes change
  events, recomputes the affected rows and upserts them. Postgres materialised views
  refresh wholesale, which is the wrong shape.
- **Serving is materialised, not cached.** No TTL and no miss path — a missing key is
  a bug, not a cache miss, and that is what keeps the read predictable.
- **The CLI collapses all three** into one in-memory pass. Its printed timings
  measure that pass, not the read path above.

## The budget

| Constraint | Met? | Where it stands |
|---|---|---|
| **p95 < 200ms per read** | Yes, once review verdicts are materialised | Resolve, availability and brand are lookups and small arithmetic. `serving_reviews` is keyed by (subject, topic) so the fetch is bounded too — the verdict is what still reads the texts, and that is the piece in *What I cut* |
| **Inventory ≤ 60s stale** | In the happy path, not as a guarantee | The webhook gets there; a dropped one is silent until the sweep catches it |
| **30 merchants, no cross-merchant degradation** | Yes, until the materialiser saturates | Shopify's limit is per-shop, so they don't contend at the vendor. They contend on our workers |

- **What spends the 200ms isn't our work.** At a few million small rows a lookup is
  sub-millisecond; the tail comes from the network hop, connection-pool waits and GC.
  The design's job is to keep our share bounded and predictable, not to make it fast.
  I'd measure p95 per read type separately — one blended number hides which is
  drifting.
- **The unbounded step is the verdict, not the fetch.** Turning a product's review
  texts into "runs large" is the only work that grows with review count. Materialise
  it beside the count and mean and every read becomes a lookup.
- **60s needs the webhook.** Polling lands near 90s at best — the sweep arithmetic
  is under Freshness. If 60s has to be a hard guarantee rather than a target, a
  stale read must either call Shopify live, which spends the 200ms, or decline to
  answer. That is a product decision, not an engineering one.

## Ingestion

Only Shopify pushes. The rest are polled.

| Source | How we get it | Why |
|---|---|---|
| Shopify | Webhooks for live changes, Admin API for the first load and repair sweeps | Only source that pushes |
| Yotpo | Polled, hourly | No webhooks at all; reviews trickle in |
| Trustpilot | Polled, daily | Tight quota, and the score moves over weeks |
| Klaviyo | Polled hourly, one cursor page at a time | No push, and the cursor is the only way through |
| Attentive | Polled hourly, one cursor page at a time | Same |

**Why they differ:** the vendor decides how, the data decides how often, the
shopper decides how stale is OK.

- **Only Shopify can say what changed.** `updated_at` gives us "everything since
  last sync". The review sources carry only `created_at`, so edits and deletes
  need a periodic full re-pull.
- **Only Yotpo can size a backfill.** It returns `total`; the cursor sources don't.
  380k Klaviyo profiles is a strictly serial walk — that, not the reviews, is what
  makes onboarding slow.
- **Nothing says which merchant a payload belongs to,** so the merchant, credential
  and endpoint get stamped on at ingest or they're gone.
- **Webhooks are at-least-once and unordered.** The pack captures only
  `orders/updated`; in production the topics that matter are
  `inventory_levels/update` and `products/update`. Same mechanics, and a
  reconciliation problem rather than an ingestion one.

## The unified model

Eight of the fifteen vendor payloads become six entities; the rest are in *What I
cut*. `answer.js` never names a vendor.

Reading the diagram:

- `||--o{` one to many · `||--||` one to one
- solid `--` a key exists in the payloads · dashed `..` no key, asserted at ingest

```mermaid
erDiagram
    MERCHANT ||--o{ PRODUCT      : ""
    MERCHANT ||--|| BRAND        : ""
    MERCHANT ||--o{ POLICY       : ""
    PRODUCT  ||--o{ VARIANT      : "product_id"
    VARIANT  ||--o{ AVAILABILITY : "inventory_item_id, one row per location"
    PRODUCT  ||--o{ REVIEW       : "via Yotpo external_product_id"
    BRAND    ||..o{ REVIEW       : "no shared key"

    MERCHANT {
        string merchant_id PK
        json   connected_sources
    }
    PRODUCT {
        string    id PK "shopify:7401234500002"
        string    merchant_id FK
        string    title
        string    status "active | draft | archived"
        timestamp as_of
    }
    VARIANT {
        string    id PK
        string    merchant_id FK
        string    product_id FK
        string    inventory_item_id FK
        string    title "Charcoal"
        string    sku "not unique"
        string    price
        string    inventory_policy "deny | continue"
        string    inventory_management "null means untracked"
        timestamp as_of
    }
    AVAILABILITY {
        string    merchant_id PK
        string    inventory_item_id PK
        string    location_id PK
        int       available
        bool      counts_online "active AND fulfills_online_orders"
        timestamp as_of
    }
    REVIEW {
        string    id PK "yotpo:55509"
        string    merchant_id FK
        string    source "yotpo | trustpilot"
        string    subject_type "product | brand"
        string    subject_id FK
        int       rating
        string    title
        string    text
        json      topics "tagged at ingest"
        json      extra "vendor-only fields"
        timestamp created_at
    }
    POLICY {
        string    id PK "shopify:3301"
        string    merchant_id FK
        string    handle "refund-policy"
        string    title
        string    body_text
        timestamp as_of
    }
    BRAND {
        string    id PK
        string    merchant_id FK
        float     trust_score
        json      distribution
        timestamp as_of
    }
```

**MERCHANT is drawn but not built.** It is what makes Brand and Policy siblings
rather than relatives. `merchant_id` sits on every entity rather than being reached
through a join — vendor ids are only unique inside one shop, so two merchants can
hold the same Shopify inventory item id, and Availability keys on it. The CLI is
handed one merchant per run, so there is nothing to scope there.

Grain is the primary key: one row per product, variant, review and policy, one
brand per merchant, and one availability row per merchant, inventory item and
location.

| Decision | Chose | Instead of | Why |
|---|---|---|---|
| Stock rollup | precomputed per inventory item | summing the rows on each read | Reads outnumber writes, and a merchant with 40 locations shouldn't make reads slower |
| Review entity | one, with a `subject` | one per source | One shape and one tagger, and a third review platform adds no entity. `subject` is what keeps the analyses apart |
| Product identity | `shopify:7401234500002` | our own id with vendor ids beside it | Nowhere to persist ids in a stateless CLI — see *What I cut* |
| Denormalisation | the decision (`counts_online`) | the raw flags | A new condition stays a one-place change |

| Derived at ingest | Grain | Serves | Rebuilt when |
|---|---|---|---|
| `onlineStock` | inventory item | availability | a level changes |
| `productIndex` | token | resolution | catalogue changes |
| `variantsByProduct` | product | alternatives | catalogue changes |
| `reviewsBySubject` | subject | Q2 and Q3 | reviews change |
| `productSources` | product | citing the cross-vendor join | a vendor mapping changes |

- **Per-location rows aren't a choice.** A webhook reports one location; the total
  can only be assembled from the others. The rollup sits on top of them rather than
  replacing them.
- **`sellable_online` exists in no source.** `inventory_quantity` reads 4 for the
  charcoal Marlow because it sums a retail location that doesn't ship. The real
  number is 0.
- **`inventory_policy` stays on the variant.** Zero means "no" under `deny`, "yes,
  on backorder" under `continue`.
- **A statistic is always subject-filtered.** One Review entity makes it easy to
  pool product and brand reviews by accident, so Q3's split is computed over brand
  reviews only; product reviews that mention the topic are cited and named, not
  counted. Canonically that is one table with nullable typed foreign keys and a
  check constraint rather than a polymorphic `subject_id`, so the database still
  enforces that a review points at exactly one real thing.
- **Brand, Policy and brand-level Reviews share no key.** Trustpilot's reviews carry
  no `businessUnitId`. They belong together only because the same credentials
  fetched them, which is why ingestion stamps it.
- **Yotpo's `product_score` isn't stored.** It disagrees with the mean of the
  reviews we hold — 4.2 against 4.0 — and a number we can't reconcile isn't one to
  quote. Every entity draws from one source, so `as_of` means one thing.

## Reconciliation

These five overlap less than the framing suggests — Shopify owns the catalogue,
Yotpo product reviews, Trustpilot brand reviews. Where they could have disagreed I
checked rather than assumed: names match on 90 of 90 Shopify/Klaviyo pairs, event
prices on 166 of 166.

| Case | Resolution |
|---|---|
| Yotpo's title vs Shopify's — 1 of 22 matched products | **Shopify wins.** Yotpo receives titles, it doesn't originate them; the code reads only its `external_product_id` |
| `#1203` across `orders.json` and two `orders/updated` deliveries — paid, pending, paid | **Newest `payload.updated_at` wins.**<br>• dedupe on `payload.id` — the two deliveries carry different `webhook_id`s<br>• sequence on `updated_at`, never arrival — `_b` arrived two minutes *before* it was sent<br>• merge field by field — `_b` is a four-field partial<br>• ignore the snapshot's own clock — `#1203`'s `updated_at` predates its `created_at` |

**It gets hard when two systems do one job** — Judge.me beside Yotpo, Adobe beside
Shopify. With these five, ownership is mostly a formality.

## Freshness

| Data | Fresh to | How | What it costs |
|---|---|---|---|
| Stock | **seconds** | `inventory_levels/update` webhook | A receiver that has to stay up, and a 15-min sweep to catch what it drops |
| Catalogue | minutes | `products/update` webhook + hourly sweep | An hourly sweep — cheap, titles and prices rarely move |
| Product reviews | hours | Yotpo poll, hourly | An hourly poll, plus a full re-pull each week for edits and deletes |
| Brand reputation | days | Trustpilot poll, daily | One request a day |
| Policy | days | Shopify sweep, daily | One request a day |
| Which SKUs are hot | hours | Klaviyo poll, hourly | Nothing extra — it rides a poll we already run |

- **Only stock costs anything.** A merchant's ~12,600 inventory rows are ~51 calls
  at 250 a page, so ~26 seconds of the shop's rate limit — and a 60s polling cycle
  still lands near 90s worst case. The webhook does the work; the sweep only repairs
  it.
- **Stale data is visible, not hidden.** Every stock row carries `as_of`, and the
  agent hedges a *yes* harder than a *no*: a wrong "in stock" fails at checkout, a
  wrong "out of stock" just loses a sale.
- **Not every SKU needs the same sweep.** Klaviyo's view and add-to-cart events name
  the SKUs shoppers are actually looking at. Those get swept first. On a new
  merchant it's the only such signal — the agent has no history yet.
- **A location flag changes rarely but widely.** Flip one and `counts_online` is
  wrong on every row at that location, so they all have to be recomputed.

## Failure

| Scenario | What the agent serves | How we notice |
|---|---|---|
| A credential dies | Everything else as normal. That source stops updating and its `as_of` stops moving, so the agent hedges. Yotpo dying is fine for days; Shopify dying breaks stock in minutes | Auth errors on the poller. This is the easy one — it tells you |
| Six days stale and nobody noticed | The same, but nothing told us | Two checks, neither relying on the other: the sweep counting mismatches, and **silence** — nothing arriving for an hour when it normally arrives every few minutes |
| A backfill runs during live traffic | Reads carry on as normal | Ideally you don't. If reads slow down, the lanes weren't separate enough |

- **Old data can't overwrite new.** A late backfill row fails the same version check
  reconciliation uses, so it just does nothing.
- **Separate pools, not priorities.** Webhooks, scheduled polls and backfill run on
  different workers. A priority queue still lets a backfill eat the connections the
  live path needs.
- **Backfill writes and agent reads don't touch the same store.** The agent reads
  serving, backfill writes canonical, and they only meet at the materialiser — which
  we throttle. One database with read replicas would work too, but a big backfill
  pushes replication lag up, and that quietly spends the 60-second budget.
- **Anything can be replayed from raw.** Recovering a source means re-reading what we
  already saved, not going back to a vendor whose credential might still be dead.

## What breaks first at 10×

**The rollup materialiser** — the step that reads an inventory item's availability
rows and rewrites `onlineStock` after every inventory webhook.

It keeps up at 30 merchants. At 300 there are ten times the webhooks, and each one
costs a read plus a write. The rollup is what keeps reads to a single lookup; it is
also what makes every write cost twice.

When it falls behind, canonical is current and serving isn't — the agent answers
from stale stock and nothing errors. Same stale-and-nobody-noticed failure as
before, except this time we caused it, not a vendor.

Two fixes. If the same item changes ten times in a second, work the total out once
at the end instead of ten times (coalesce the burst). And split the work by
merchant, so one merchant's rush hour only slows that merchant (shard by merchant).

## Prediction

**Two of three — Q1 and Q3.** Both are joins and arithmetic, not language.

**Q2 is the miss. The part I'd bet against is turning review text into a claim.**

- **Seven fit reviews here, seven wordings** — "runs big", "Sized down", "Boxy",
  "one size smaller", "sleeves run long", "cut generously", "way too big". The
  phrase list matches all seven because it was written from them.
- **`55508` is titled "True to size if you like it loose"**; its body says "go down
  one". One review, two directions.
- **`tp_harlow-finch_0006` quotes both policy numbers and never says *refund*** — so
  the tagger skips the most policy-specific review in the file.

It falls back to a count and an average rather than inventing a verdict. Honest, but
not the answer.

## What I cut

| Cut | Why |
|---|---|
| **Klaviyo and Attentive as answers** | No stock, review or returns signal — `Placed Order` carries a campaign name and nothing else. Klaviyo's view and add-to-cart events stay, as the signal for which SKUs to sweep first; nothing else does |
| **A Person entity** | The three identity sources share no key: Klaviyo has no phone in 200 of 200 profiles, Attentive no email in 142 of 160, and neither carries a Shopify customer id. Shopify is the only bridge, and 108 of 160 Attentive numbers never cross it |
| **Orders** | No refund data at all, so they say nothing about returns |
| **Webhook processing** | The ordering rule is written but not run — a one-shot CLI has no stream to apply it to |
| **Persistence and merchant scoping** | Raw, canonical and serving collapse into one in-memory pass. Our own product identity goes with it: it needs somewhere to keep ids, and there is nowhere |
| **Write-time review enrichment** | Verdicts are computed per request. In production I'd materialise them per subject and topic — not for today's scan cost, but because better extraction can't live in a 200ms read path |

Assumptions the code makes:

- Citations carry an extra `type` beside `source` and `record_id` — the envelope
  ignores it, and it makes a bare id readable.
- The freshness note is computed against the clock, so the same fixture prints a
  different number on a different day. That is the honest reading.
- Size words are small, medium and large only.
- Only "fit" has a verdict rule; other topics get a count and an average.
- Refund is contrasted with exchange; no other pair is defined.
- The returns policy is found by its handle, which is a Shopify standard.
- A missing source file crashes rather than degrading — a broken pack should be
  loud, not quietly answer "no reviews".
