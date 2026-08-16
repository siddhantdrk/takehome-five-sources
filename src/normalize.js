/**
 * Topics are tagged once at ingest so the read path filters instead of re-reading
 * every review. Deliberately plain word matching: anything smarter than this does
 * not belong in a 200ms read path, and this is the part of the design most likely
 * to need work on another merchant's data. It misses reviews that describe a
 * returns experience without naming it — see DESIGN.md.
 *
 * An array rather than an object because the order is meaningful: a question is
 * routed by the first topic it matches, so the narrowest pattern comes first.
 */
const TOPIC_PATTERNS = [
	{
		topic: 'fit',
		pattern: /\b(fit|fits|fitted|size|sized|sizing|runs|small|large|big|tight|loose|roomy|boxy|snug|cut)\b/i,
	},
	{ topic: 'exchange', pattern: /\b(exchange|exchanged|exchanges)\b/i },
	{
		topic: 'refund',
		pattern: /\b(refund|refunds|refunded|return|returns|returned|restock|restocking)\b/i,
	},
]

/**
 * Splits text into lowercase word tokens. Exported because answer.js has to split
 * the shopper's question with exactly the same rule — two different tokenisers
 * would never match each other.
 *
 * match() returns null when nothing matches, which is a language quirk rather than
 * missing data, so it is handled here.
 */
export function tokenise(text) {
	return text.toLowerCase().match(/[a-z0-9]+/g) ?? []
}

function stripHtml(html) {
	return html
		.replace(/<[^>]+>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
}

/**
 * Exported so answer.js can run the same vocabulary over the shopper's question.
 * Two separate word lists would tag a review "fit" and read the question as
 * something else, and the two would never meet.
 */
export function topicsFor(title, text) {
	const haystack = `${title} ${text}`
	const found = []

	for (const { topic, pattern } of TOPIC_PATTERNS) {
		if (pattern.test(haystack)) {
			found.push(topic)
		}
	}

	return found
}

/**
 * Turns the five raw payloads into the unified model that answer.js reads.
 *
 * Six entities:
 *   products      Map    id -> product
 *   variants      Map    id -> variant
 *   availability  Map    inventory_item_id -> one row per location
 *   reviews       array  product- and brand-subject reviews in one shape
 *   policies      array
 *   brand         object
 *
 * One rollup, because the read path should not be doing arithmetic:
 *   onlineStock   Map    inventory_item_id -> { quantity, as_of, location_ids }
 *
 * Three indexes, because it should not be scanning either:
 *   productIndex       Map  token      -> Set of product ids
 *   variantsByProduct  Map  product id -> variants
 *   reviewsBySubject   Map  subject id -> reviews
 *
 * And the join's own paper trail:
 *   productSources     Map  product id -> the vendor records it was matched through
 *
 * The joins happen here rather than at read time: variant -> inventory item ->
 * location, and Yotpo review -> Yotpo product -> Shopify product.
 *
 * @param {ReturnType<import('./load.js').loadRaw>} raw
 * @returns {object} the unified model
 */
export function normalize(raw) {
	const products = new Map()
	const variants = new Map()
	const availability = new Map()

	// A location's stock only counts towards an online answer if the location is
	// both active and fulfils online orders. Store the decision, not the flags.
	const locationSellsOnline = new Map()
	for (const l of raw.shopify.locations.locations) {
		locationSellsOnline.set(l.id, l.active && l.fulfills_online_orders)
	}

	for (const p of raw.shopify.products.products) {
		const id = `shopify:${p.id}`

		products.set(id, {
			id,
			title: p.title,
			status: p.status,
			as_of: p.updated_at,
		})

		for (const v of p.variants) {
			const variantId = `shopify:${v.id}`

			variants.set(variantId, {
				id: variantId,
				product_id: id,
				inventory_item_id: `shopify:${v.inventory_item_id}`,
				title: v.title,
				sku: v.sku,
				price: v.price,
				inventory_policy: v.inventory_policy,
				inventory_management: v.inventory_management,
				as_of: v.updated_at,
			})
		}
	}

	// One row per (inventory item, location), which is how Shopify keys both the
	// API and the inventory_levels/update webhook. An unknown location is treated
	// as not sellable: understating stock is safer than overstating it.
	for (const lv of raw.shopify.inventoryLevels.inventory_levels) {
		const key = `shopify:${lv.inventory_item_id}`

		if (!availability.has(key)) {
			availability.set(key, [])
		}

		availability.get(key).push({
			inventory_item_id: key,
			location_id: `shopify:${lv.location_id}`,
			available: lv.available,
			counts_online: locationSellsOnline.get(lv.location_id) === true,
			as_of: lv.updated_at,
		})
	}

	// Yotpo keeps its own product catalogue, so a review points at a Yotpo id, not
	// a Shopify one. external_product_id is the bridge, and it is already a string.
	//
	// The bridge record is kept, not just used: it is the only thing that proves a
	// Yotpo review belongs to this Shopify product, so an answer resting on those
	// reviews has to be able to cite it.
	const yotpoToShopify = new Map()
	const productSources = new Map()
	for (const yp of raw.yotpo.products.products) {
		const shopifyId = `shopify:${yp.external_product_id}`
		yotpoToShopify.set(yp.id, shopifyId)

		if (!productSources.has(shopifyId)) {
			productSources.set(shopifyId, [])
		}
		productSources.get(shopifyId).push({
			source: 'yotpo',
			type: 'product',
			record_id: String(yp.id),
		})
	}

	const reviews = []

	for (const rv of raw.yotpo.reviews.reviews) {
		if (rv.deleted) continue

		const subjectId = yotpoToShopify.get(rv.product_id)
		if (!subjectId) continue

		reviews.push({
			id: `yotpo:${rv.id}`,
			source: 'yotpo',
			subject_type: 'product',
			subject_id: subjectId,
			rating: rv.score,
			title: rv.title,
			text: rv.content,
			topics: topicsFor(rv.title, rv.content),
			created_at: rv.created_at,
			extra: { verified_buyer: rv.verified_buyer },
		})
	}

	// Nothing in a Trustpilot review says which business it belongs to. The link is
	// asserted here because both came from this merchant's Trustpilot credentials.
	const brandId = `trustpilot:${raw.trustpilot.business.id}`

	for (const rv of raw.trustpilot.reviews.reviews) {
		const extra = {}
		if (rv.companyReply) {
			extra.companyReply = rv.companyReply
		}

		reviews.push({
			id: `trustpilot:${rv.id}`,
			source: 'trustpilot',
			subject_type: 'brand',
			subject_id: brandId,
			rating: rv.stars,
			title: rv.title,
			text: rv.text,
			topics: topicsFor(rv.title, rv.text),
			created_at: rv.createdAt,
			extra,
		})
	}

	const policies = raw.shopify.policies.policies.map((p) => ({
		id: `shopify:${p.id}`,
		handle: p.handle,
		title: p.title,
		body_text: stripHtml(p.body),
		as_of: p.updated_at,
	}))

	// trustScore, not stars: stars is Trustpilot's half-star display rounding.
	// business.json carries no timestamp, so as_of is unknown rather than invented —
	// in production ingestion would stamp the fetch time here.
	const brand = {
		id: brandId,
		trust_score: raw.trustpilot.business.trustScore,
		distribution: raw.trustpilot.business.numberOfReviews,
		as_of: null,
	}

	// The variant x channel rollup. Kept separate from Variant rather than folded
	// into it: stock moves on a different clock from price and title, so in
	// production this is the row a webhook rewrites while the catalogue sits still.
	// location_ids keeps every location considered, including the excluded ones —
	// citing those is what shows the filter ran rather than being skipped.
	const onlineStock = new Map()
	for (const [inventoryItemId, rows] of availability) {
		const online = rows.filter((r) => r.counts_online)
		const timestamps = online.map((r) => r.as_of).sort()

		onlineStock.set(inventoryItemId, {
			quantity: online.reduce((sum, r) => sum + r.available, 0),
			// the oldest contributing row: a total is only as fresh as its stalest part
			as_of: timestamps[0] ?? null,
			location_ids: rows.map((r) => r.location_id),
		})
	}

	// Three indexes, all built here so the read path is a lookup rather than a scan
	// over the catalogue or the review list.

	// token -> product ids, for resolving "marlow throw" to a product
	const productIndex = new Map()
	for (const p of products.values()) {
		for (const token of tokenise(p.title)) {
			if (!productIndex.has(token)) {
				productIndex.set(token, new Set())
			}
			productIndex.get(token).add(p.id)
		}
	}

	// product id -> its variants
	const variantsByProduct = new Map()
	for (const v of variants.values()) {
		if (!variantsByProduct.has(v.product_id)) {
			variantsByProduct.set(v.product_id, [])
		}
		variantsByProduct.get(v.product_id).push(v)
	}

	// product id or brand id -> its reviews
	const reviewsBySubject = new Map()
	for (const rv of reviews) {
		if (!reviewsBySubject.has(rv.subject_id)) {
			reviewsBySubject.set(rv.subject_id, [])
		}
		reviewsBySubject.get(rv.subject_id).push(rv)
	}

	return {
		products,
		variants,
		availability,
		reviews,
		policies,
		brand,
		onlineStock,
		productIndex,
		variantsByProduct,
		reviewsBySubject,
		productSources,
	}
}
