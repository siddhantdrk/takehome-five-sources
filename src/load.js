import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Reads every raw payload off disk, exactly as the vendor returned it.
 *
 * This is the seam where the five real API clients go. Nothing here unwraps,
 * renames, or reconciles anything — that is your job, in normalize.js.
 *
 * Returns the payloads keyed by source and file, e.g.
 *   raw.shopify.products        -> the parsed shopify/products.json
 *   raw.yotpo.reviews           -> the parsed yotpo/reviews.json
 *   raw.shopify.webhooks        -> an array of the captured deliveries
 *
 * @param {string} fixturesDir
 */
export function loadRaw(fixturesDir) {
	const read = (rel) => {
		const path = join(fixturesDir, rel)
		if (!existsSync(path)) return null
		return JSON.parse(readFileSync(path, 'utf8'))
	}

	return {
		shopify: {
			products: read('shopify/products.json'),
			inventoryLevels: read('shopify/inventory_levels.json'),
			locations: read('shopify/locations.json'),
			customers: read('shopify/customers.json'),
			orders: read('shopify/orders.json'),
			policies: read('shopify/policies.json'),
			webhooks: [
				read('shopify/webhooks/orders_updated_a.json'),
				read('shopify/webhooks/orders_updated_b.json'),
			].filter(Boolean),
		},
		klaviyo: {
			profiles: read('klaviyo/profiles.json'),
			events: read('klaviyo/events.json'),
		},
		attentive: {
			subscribers: read('attentive/subscribers.json'),
		},
		yotpo: {
			products: read('yotpo/products.json'),
			reviews: read('yotpo/reviews.json'),
		},
		trustpilot: {
			reviews: read('trustpilot/reviews.json'),
			business: read('trustpilot/business.json'),
		},
	}
}

/**
 * The questions to answer. Read from the fixture pack, not hardcoded —
 * we run your CLI against a different pack.
 *
 * @param {string} fixturesDir
 */
export function loadQuestions(fixturesDir) {
	const { questions } = JSON.parse(
		readFileSync(join(fixturesDir, 'questions.json'), 'utf8')
	)
	return questions
}
