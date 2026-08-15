# DESIGN

<!--
Four pages max. The sections below are the ones we grade; add whatever else
the design needs. Delete this comment.

We care most about the parts that are specific to THESE five sources and THIS
consumer, and least about the parts that would be true of any pipeline. Assume
we know what a message queue is.
-->

**Loom:** <!-- link here, 5 minutes, hard cap -->

## Ingestion

| Source | How we get it | Why |
|---|---|---|
| Shopify | Webhooks for live changes, Admin API for the first load and repair sweeps | Only source that pushes |
| Yotpo | Polled, hourly | No webhooks at all; reviews trickle in |
| Trustpilot | Polled, daily | Tight quota, and the score moves over weeks |
| Klaviyo | Polled hourly, one cursor page at a time | No push, and the cursor is the only way through |
| Attentive | Polled hourly, one cursor page at a time | Same |

**They're not the same because we don't pick the transport — the vendor does.**
Shopify offers webhooks; Yotpo says outright it has none. After that the cadence
just follows how fast the data actually moves: stock changes every few seconds, a
TrustScore moves over weeks.

Two things fall out of that:

**Only Shopify can tell us what changed.** It has `updated_at`, so we can ask for
everything since the last sync. Yotpo and Trustpilot reviews only carry
`created_at` — a new review is easy to spot, an edited or deleted one isn't. Those
need an occasional full re-pull.

**Yotpo is the only first load we can split.** It returns `{page, per_page, total}`,
so we know how much there is up front. Klaviyo and Attentive just hand back a
cursor — page N+1 only exists after you've read page N. At 380k profiles that walk,
not the reviews, is the slow part of onboarding.

## The unified model

Fifteen vendor payloads collapse into six entities. `answer.js` never names a
vendor. Solid lines are keys that exist in the data; dashed ones don't.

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
        string tenant_id PK
        json   connected_sources
    }
    PRODUCT {
        string    id PK "shopify:7401234500002"
        string    title
        json      source_ids
        timestamp as_of
    }
    VARIANT {
        string id PK
        string product_id FK
        string inventory_item_id FK
        string title "Charcoal"
        string sku "not unique"
        string price
        string inventory_policy "deny | continue"
        string inventory_management "null means untracked"
    }
    AVAILABILITY {
        string    inventory_item_id PK
        string    location_id PK
        int       available
        bool      counts_online "active AND fulfills_online_orders"
        timestamp as_of
    }
    REVIEW {
        string    id PK "yotpo:55509"
        string    subject_type "product | brand"
        string    subject_id FK
        int       rating
        string    text
        json      topics "tagged at ingest"
        json      extra "vendor-only fields"
        timestamp created_at
    }
    POLICY {
        string    id PK "shopify:3301"
        string    handle "refund-policy"
        string    title
        string    body_text
        timestamp as_of
    }
    BRAND {
        string    id PK
        float     trust_score
        json      distribution
        timestamp as_of
    }
```

| Entity | One row is |
|---|---|
| Product | one product |
| Variant | one buyable variant |
| Availability | one variant **at one location** |
| Review | one review, about a product or the brand |
| Policy | one policy document |
| Brand | one merchant |

**Availability is keyed the way Shopify keys it.** `inventory_levels` and the
`inventory_levels/update` webhook are both `(inventory_item_id, location_id)`, so
a webhook is one row write with no lookup first — Variant carries the mapping. A
variant × channel rollup would turn a small sum into one read, but every webhook
becomes read-modify-write. That rollup is a derived view, rebuilt when a level
changes.

**`sellable_online` exists in no source.** `inventory_quantity` reads 4 for the
charcoal Marlow because it sums a retail location that doesn't ship; the real
number is 0. The join doesn't disappear, it moves to write time — which is why
`counts_online` sits on the row, carrying the decision rather than the raw flags
so a new condition is a one-place change. `inventory_policy` stays for the same
reason: zero means "no" under `deny` and "yes, on backorder" under `continue`.

**One Review, not one per source.** Yotpo reviews a product, Trustpilot reviews
the brand; the subject differs, the shape doesn't. That's what lets "reviews
mentioning returns" find Yotpo `55509` — a sizing complaint that also describes a
three-week refund.

**Brand, Policy and brand-level Reviews share no key.** Trustpilot's reviews carry
no `businessUnitId`, and nothing points at a Shopify policy. They're the same
merchant's because of whose credentials fetched them, so the tenant is stamped on
write. It can't be recovered later.

Keys are namespaced and tenant-prefixed, so a WooCommerce merchant is a data change
rather than a schema change. Ingestion also maintains the one index the read path
needs: product titles tokenised to ids, so `"marlow throw"` is a few lookups rather
than a catalogue scan. Variant matching uses the leftover words, which assumes
single-option products — all this pack has.

Not modelled: customers, orders, Klaviyo events, SMS consent. Nor Yotpo's
`product_score`, which disagrees with the mean of the reviews we hold — 4.2 against
4.0. Every entity draws from one source, so its `as_of` means one thing.

## Reconciliation

<!-- When two sources describe the same thing and disagree, what wins, and how
did you decide? -->

## Freshness

<!-- Not one number. Which data needs to be seconds old, which can be days old,
and what does each tier cost you? -->

## Failure

<!-- A credential dies. A source is six days stale and nobody noticed. A
backfill runs while live data arrives. What does the agent serve in each
case? -->

## What breaks first at 10×

<!-- Required. Name the component, not the category. -->

## Prediction

<!-- Required.

1. How many of the three questions do you expect to answer correctly against a
   DIFFERENT merchant's fixtures, in the same five formats? (0-3)
2. Which part of your design do you expect to be most wrong, and why?

We grade how close you are, separately from how well you do. -->

## What I cut

<!-- What you deliberately didn't build, and why that was the right call. -->
