# Fixtures — Harlow & Finch

A slice of one merchant's data, pulled from the five systems described in the
brief. Payload shapes are the real ones each vendor returns; the values are
synthetic.

This is a **sample**, not the whole account. Harlow & Finch runs 4,200 SKUs and
380k customers in production. Design for that. Debug against this.

## Files

| Path | Source | Notes |
|---|---|---|
| `shopify/products.json` | Shopify Admin API | Products with nested variants and images. |
| `shopify/inventory_levels.json` | Shopify Admin API | Per-location stock, keyed by `inventory_item_id`. |
| `shopify/locations.json` | Shopify Admin API | The merchant's stocking locations. |
| `shopify/customers.json` | Shopify Admin API | Customer records. |
| `shopify/orders.json` | Shopify Admin API | Recent orders with line items. |
| `shopify/policies.json` | Shopify Admin API | Store policy documents, as HTML. |
| `shopify/webhooks/` | Shopify webhooks | Two captured `orders/updated` deliveries, with their delivery metadata under `_delivery`. |
| `klaviyo/profiles.json` | Klaviyo API | JSON:API envelope. Ids are strings. |
| `klaviyo/events.json` | Klaviyo API | Engagement events, related to profiles by id. |
| `attentive/subscribers.json` | Attentive API | camelCase, cursor-paginated. |
| `yotpo/products.json` | Yotpo API | Yotpo's own product catalogue. |
| `yotpo/reviews.json` | Yotpo API | Product reviews. |
| `trustpilot/reviews.json` | Trustpilot API | Reviews of the business. |
| `trustpilot/business.json` | Trustpilot API | Business profile and score distribution. |
| `questions.json` | — | The questions your CLI must answer. |

## A note on shape

Each file is exactly what the vendor's endpoint returns, including its
envelope. We have not unwrapped, renamed, or reconciled anything for you. The
five vendors do not agree on casing, id types, pagination, or what a "product"
is, and we have left all of that intact.
