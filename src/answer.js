import { tokenise, topicsFor } from './normalize.js'

/**
 * Turns fit reviews into a single verdict. Checked in order, and the order is the
 * point: a review titled "True to size if you like it loose" goes on to say "cut
 * generously, go down one". Advice to change size is a stronger signal than the
 * words "true to size", so it is tested first.
 *
 * This is plain word matching and it is the part of the design most likely to need
 * work on another merchant's reviews — see DESIGN.md.
 */
const FIT_VERDICTS = [
	{
		verdict: 'runs large',
		pattern: /\b(runs? big|runs? large|too big|enormous|roomy|boxy|sized? down|one size smaller|generous(ly)?|loose|baggy)\b/i,
	},
	{
		verdict: 'runs small',
		pattern: /\b(runs? small|too small|tight|sized? up|snug)\b/i,
	},
	{
		// phrased as a verb so every verdict reads as "The X <verdict>"
		verdict: 'runs true to size',
		pattern: /\b(true to size|runs? true|fits true|as expected|accurate)\b/i,
	},
]

function fitVerdict(reviews) {
	const tally = new Map()

	for (const r of reviews) {
		const match = FIT_VERDICTS.find((v) => v.pattern.test(`${r.title} ${r.text}`))
		if (match) {
			tally.set(match.verdict, (tally.get(match.verdict) ?? 0) + 1)
		}
	}

	if (tally.size === 0) return null

	const ranked = [...tally].sort((a, b) => b[1] - a[1])
	const [verdict, count] = ranked[0]
	const runnerUp = ranked[1]

	return {
		verdict,
		count,
		// A tie means reviewers genuinely disagree. Picking one and reporting it as
		// the answer would hide that, so the caller says so instead.
		split: runnerUp && runnerUp[1] === count ? { verdict: runnerUp[0], count: runnerUp[1] } : null,
	}
}

/**
 * Words that describe what is being asked rather than what it is about. The
 * second group matters more than it looks: without it a merchant selling a
 * "Stockholm Lamp" would match the "in stock" in an availability question.
 */
const STOPWORDS = new Set([
	'a', 'an', 'the', 'is', 'are', 'do', 'does', 'you', 'your', 'i', 'my', 'we',
	'it', 'this', 'that', 'what', 'how', 'any', 'have', 'has', 'got', 'about',
	'for', 'of', 'in', 'on', 'to', 'and', 'or', 'me', 'people', 'say', 'says',
	'actually', 'really', 'right', 'now', 'good', 'bad',

	'stock', 'available', 'availability', 'left', 'sold', 'out',
	'review', 'reviews', 'feedback', 'fit', 'fits', 'sizing', 'size', 'quality',
	'return', 'returns', 'refund', 'refunds', 'exchange', 'brand',
])

/**
 * Finds the product a question is about, scoring each candidate by how many of
 * the shopper's words its title contains.
 *
 * Ties are broken towards the title with the fewest words the shopper did not
 * say: "Ridgeline shirt" matches both "Ridgeline Flannel Shirt" and "Ridgeline
 * Flannel Shirt Jacket", and the unmatched "jacket" is evidence they meant the
 * other one. The runners-up come back too, so the answer can name what it chose.
 *
 * @returns {{product: object, alternatives: object[], leftover: string[]}|null}
 */
function resolveProduct(model, text) {
	const queryTokens = tokenise(text).filter((t) => !STOPWORDS.has(t))

	// Deduped: a word the shopper repeats shouldn't score a product twice.
	const scores = new Map()
	for (const token of new Set(queryTokens)) {
		for (const id of model.productIndex.get(token) ?? []) {
			scores.set(id, (scores.get(id) ?? 0) + 1)
		}
	}

	if (scores.size === 0) return null

	const best = Math.max(...scores.values())
	const asked = new Set(queryTokens)

	// Fewest title words the shopper didn't say wins. Counted once per candidate
	// rather than on every comparison.
	const tied = [...scores]
		.filter(([, score]) => score === best)
		.map(([id]) => model.products.get(id))
		.map((product) => ({
			product,
			extras: tokenise(product.title).filter((t) => !asked.has(t)).length,
		}))
		.sort((a, b) => a.extras - b.extras)

	const chosen = tied[0].product
	const chosenTokens = new Set(tokenise(chosen.title))

	return {
		product: chosen,
		alternatives: tied.slice(1).map((t) => t.product),
		leftover: queryTokens.filter((t) => !chosenTokens.has(t)),
	}
}

/** "shopify:42101234500001" -> "42101234500001": citations carry the vendor's own id. */
function vendorId(namespacedId) {
	return namespacedId.slice(namespacedId.indexOf(':') + 1)
}

/**
 * "shopify:42101234500001" -> "shopify". Read off the key rather than assumed,
 * which is the whole point of prefixing it in the first place.
 */
function sourceOf(namespacedId) {
	return namespacedId.slice(0, namespacedId.indexOf(':'))
}

/** Shopify names a single-variant product's only variant "Default Title". Never show it. */
function describeVariant(product, variant) {
	return variant.title === 'Default Title'
		? product.title
		: `${product.title} in ${variant.title}`
}

/** ["Oatmeal", "Sage"] -> "Oatmeal and Sage" */
function listOf(items) {
	if (items.length <= 1) return items[0] ?? ''
	return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

/** Shoppers say "medium", Shopify stores "M". */
const SIZE_WORDS = { small: 's', medium: 'm', large: 'l' }

/**
 * Picks the variant a question is about from the words left over after the product
 * title was matched.
 *
 * Scored rather than first-match, because a two-option variant is titled
 * "Slate / M": matching on "slate" alone would happily return "Slate / S" and
 * answer a question nobody asked. A tie means the shopper narrowed it down but not
 * far enough, so it returns null and the caller lists the options instead.
 */
function pickVariant(siblings, leftover) {
	if (leftover.length === 0) {
		return siblings.length === 1 ? siblings[0] : null
	}

	const wanted = new Set(leftover.flatMap((t) => [t, SIZE_WORDS[t]].filter(Boolean)))

	const scored = siblings.map((v) => ({
		variant: v,
		score: tokenise(v.title).filter((t) => wanted.has(t)).length,
	}))

	const best = Math.max(...scored.map((s) => s.score))
	if (best === 0) return null

	const winners = scored.filter((s) => s.score === best)
	return winners.length === 1 ? winners[0].variant : null
}

/**
 * A stale "yes, in stock" can fail at checkout; a stale "no" only costs a sale.
 * So only positive answers carry this note.
 */
function freshnessNote(asOf) {
	if (!asOf) return ''
	const days = Math.floor((Date.now() - new Date(asOf)) / 86400000)
	return days >= 1 ? ` Stock was last checked ${days} day${days > 1 ? 's' : ''} ago.` : ''
}

/**
 * Q1 retrieval: is this variant buyable online right now?
 *
 * What comes back here is what a `get_availability` tool call would return — facts
 * and provenance, no prose. Guard order matters twice. Product status is checked
 * before stock, because an archived product can still hold inventory it will never
 * sell. Tracking is reported separately from quantity, because Shopify keeps no
 * levels for untracked variants and treats them as always available; reading 0
 * there would invert the answer.
 */
function retrieveAvailability(model, question) {
	const hit = resolveProduct(model, question.text)
	if (!hit) {
		return { found: false, reason: 'no_product', citations: [] }
	}

	const { product, leftover } = hit

	if (product.status !== 'active') {
		return { found: false, reason: 'discontinued', product, citations: [] }
	}

	const siblings = model.variantsByProduct.get(product.id) ?? []
	const variant = pickVariant(siblings, leftover)

	if (!variant) {
		return {
			found: false,
			reason: 'variant_unclear',
			product,
			options: siblings.map((v) => v.title).filter((t) => t !== 'Default Title'),
			citations: [],
		}
	}

	const stock = model.onlineStock.get(variant.inventory_item_id) ?? {
		quantity: 0,
		as_of: null,
		location_ids: [],
	}

	const tracked = variant.inventory_management !== null
	const backorderable = variant.inventory_policy === 'continue'

	// Siblings are only worth gathering when this variant is a flat no. Anywhere else
	// they go unmentioned, and a citation for something the answer never claimed is
	// noise rather than evidence.
	const offerSiblings = tracked && !backorderable && stock.quantity === 0
	const inStock = offerSiblings
		? siblings
				.filter((v) => v.id !== variant.id)
				.filter((v) => (model.onlineStock.get(v.inventory_item_id)?.quantity ?? 0) > 0)
		: []

	return {
		found: true,
		product,
		variant,
		tracked,
		backorderable,
		sellable_online: stock.quantity,
		as_of: stock.as_of,
		alternatives: inStock.map((v) => v.title),
		// Product, variant, the item the variant stocks against, then every location
		// weighed. Shopify's levels carry no id of their own — they are keyed by
		// (item, location), so the pair is what points at the quantity, and citing the
		// location alone would only evidence which ones ship.
		citations: [
			{ source: sourceOf(product.id), type: 'product', record_id: vendorId(product.id) },
			{ source: sourceOf(variant.id), type: 'variant', record_id: vendorId(variant.id) },
			{
				source: sourceOf(variant.inventory_item_id),
				type: 'inventory_item',
				record_id: vendorId(variant.inventory_item_id),
			},
			...stock.location_ids.map((id) => ({
				source: sourceOf(id),
				type: 'location',
				record_id: vendorId(id),
			})),
			...inStock.map((v) => ({
				source: sourceOf(v.id),
				type: 'variant',
				record_id: vendorId(v.id),
			})),
		],
	}
}

/** Reads facts only. If this ever needs the model, the seam is in the wrong place. */
function composeAvailability(f) {
	if (!f.found) {
		if (f.reason === 'no_product') {
			return "I couldn't find that in the catalogue."
		}
		if (f.reason === 'discontinued') {
			// An archived product was sold once; a draft was never on the storefront,
			// so "any more" would be untrue of it.
			return f.product.status === 'archived'
				? `We don't carry the ${f.product.title} any more.`
				: `The ${f.product.title} isn't available.`
		}
		return f.options.length
			? `The ${f.product.title} comes in ${listOf(f.options)}. Which one did you mean?`
			: `I couldn't work out which ${f.product.title} you meant.`
	}

	const name = describeVariant(f.product, f.variant)

	if (!f.tracked) return `Yes — the ${name} is available.`
	if (f.sellable_online > 0) return `Yes — the ${name} is in stock.${freshnessNote(f.as_of)}`
	if (f.backorderable) {
		return `The ${name} is out of stock, but you can order it now and it ships when it's back.`
	}

	const suffix = f.alternatives.length
		? ` The ${listOf(f.alternatives)} ${f.alternatives.length > 1 ? 'are' : 'is'} available.`
		: ''

	return `Not right now — the ${name} is out of stock online.${suffix}`
}

function answerAvailability(model, question) {
	const facts = retrieveAvailability(model, question)
	return { id: question.id, answer: composeAvailability(facts), citations: facts.citations }
}

function average(reviews) {
	return (reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)
}

function plural(n, word) {
	return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * Q2 retrieval: what do reviewers say about one attribute of a product?
 *
 * The stock rollup is precomputed in normalize because summing settled numbers is
 * safe to bake in. The verdict deliberately is not: those rules are the part of the
 * design most likely to be wrong, and logic you expect to change is the worst thing
 * to materialise — every improvement would mean reprocessing every review.
 */
function retrieveProductReviews(model, question) {
	const hit = resolveProduct(model, question.text)
	if (!hit) {
		return { found: false, reason: 'no_product', citations: [] }
	}

	const { product, alternatives } = hit
	const reviews = model.reviewsBySubject.get(product.id) ?? []

	if (reviews.length === 0) {
		return { found: false, reason: 'no_reviews', product, citations: [] }
	}

	const topic = topicsFor(question.text, '')[0] ?? null
	const relevant = topic ? reviews.filter((r) => r.topics.includes(topic)) : reviews

	if (relevant.length === 0) {
		return {
			found: false,
			reason: 'topic_unmentioned',
			product,
			topic,
			total: reviews.length,
			citations: [],
		}
	}

	return {
		found: true,
		product,
		topic,
		total: reviews.length,
		matching: relevant.length,
		mean: average(relevant),
		verdict: topic === 'fit' ? fitVerdict(relevant) : null,
		alternatives: alternatives.map((p) => p.title),
		// The product, the vendor record the reviews were matched through, the product
		// named as an alternative, then the reviews themselves — the whole path, so the
		// join can be checked rather than taken on trust.
		citations: [
			{ source: sourceOf(product.id), type: 'product', record_id: vendorId(product.id) },
			...(model.productSources.get(product.id) ?? []),
			...alternatives.map((p) => ({
				source: sourceOf(p.id),
				type: 'product',
				record_id: vendorId(p.id),
			})),
			...relevant.map((r) => ({
				source: r.source,
				type: 'review',
				record_id: vendorId(r.id),
			})),
		],
	}
}

function composeProductReviews(f) {
	if (!f.found) {
		if (f.reason === 'no_product') return "I couldn't find that in the catalogue."
		if (f.reason === 'no_reviews') return `There aren't any reviews for the ${f.product.title} yet.`
		return `None of the ${f.total} reviews for the ${f.product.title} mention ${f.topic}.`
	}

	const aside = f.alternatives.length
		? ` There's also a ${listOf(f.alternatives)}, if you meant that.`
		: ''

	if (f.verdict?.split) {
		return (
			`Opinion is split on the ${f.product.title} — ${f.verdict.count} of the ` +
			`${f.matching} reviews that mention fit say it ${f.verdict.verdict}, and ` +
			`${f.verdict.split.count} say it ${f.verdict.split.verdict}.${aside}`
		)
	}

	if (f.verdict) {
		// One review is thin evidence, and saying so is more use than hiding it.
		const agreement =
			f.matching === 1
				? 'the only review that mentions fit says so'
				: f.verdict.count === f.matching
					? `all ${f.matching} reviews that mention fit say so`
					: `${f.verdict.count} of the ${f.matching} reviews that mention fit say so`

		return `The ${f.product.title} ${f.verdict.verdict} — ${agreement}.${aside}`
	}

	// No verdict rule for this topic. Report what the reviews are rather than
	// inventing a summary for them.
	const summary = f.topic
		? `${f.matching} of the ${f.total} reviews for the ${f.product.title} mention ${f.topic}, averaging ${f.mean} out of 5.`
		: `The ${plural(f.total, 'review')} for the ${f.product.title} average ${f.mean} out of 5.`

	return `${summary}${aside}`
}

function answerProductReviews(model, question) {
	const facts = retrieveProductReviews(model, question)
	return { id: question.id, answer: composeProductReviews(facts), citations: facts.citations }
}

/** The policy whose handle names the topic: "refund" -> "refund-policy". */
function findPolicy(model, topic) {
	return model.policies.find((p) => p.handle.includes(topic)) ?? null
}

/**
 * Pulls the stated terms out of the policy text. Anything a merchant words
 * differently comes back null and its clause is simply left out of the answer.
 */
function policyTerms(policy) {
	// "N days" only when the words are adjacent, which skips "10 business days" —
	// that is how long a refund takes to process, not how long you have to send it back.
	return {
		window: policy.body_text.match(/\b(\d+) days\b/i)?.[1] ?? null,
		fee: policy.body_text.match(/\$\s?([\d.]+)\s+return/i)?.[1] ?? null,
	}
}

/** Returns split two ways in this data: exchanges go fine, refunds don't. */
const CONTRASTING_TOPICS = { refund: 'exchange' }

/**
 * Q3: is the merchant good at some part of its service?
 *
 * The comparison is drawn across brand reviews so both sides of it are the same
 * kind of thing, but the citations include any review that supports the claim —
 * a product review complaining about a slow refund is still evidence about refunds.
 */
function retrieveBrandReputation(model, question) {
	const topic = topicsFor(question.text, '')[0] ?? null
	if (!topic) {
		return { found: false, reason: 'no_topic', citations: [] }
	}

	const brandReviews = model.reviewsBySubject.get(model.brand.id) ?? []

	// Anything that speaks to the topic, from any source. This is what gets cited.
	const evidence = model.reviews.filter((r) => r.topics.includes(topic))
	if (evidence.length === 0) {
		return { found: false, reason: 'topic_unmentioned', topic, citations: [] }
	}

	// The comparison is brand reviews against brand reviews, so both sides are the
	// same kind of thing. A product review is evidence, not a comparable.
	const brandOnTopic = brandReviews.filter((r) => r.topics.includes(topic))
	const brandRest = brandReviews.filter((r) => !r.topics.includes(topic))

	const policy = findPolicy(model, topic)
	const terms = policy ? policyTerms(policy) : null
	const hasTerms = Boolean(terms && (terms.window || terms.fee))

	const contrastTopic = CONTRASTING_TOPICS[topic] ?? null
	const contrast = contrastTopic
		? model.reviews.filter((r) => r.topics.includes(contrastTopic))
		: []

	const asCitation = (r) => ({ source: r.source, type: 'review', record_id: vendorId(r.id) })

	// A review tagged with both the topic and its contrast lands in both lists, so
	// the citation list is deduped before it goes out.
	const seen = new Set()
	const citations = [
		...(hasTerms
			? [{ source: sourceOf(policy.id), type: 'policy', record_id: vendorId(policy.id) }]
			: []),
		...contrast.map(asCitation),
		...evidence.map(asCitation),
	].filter((c) => {
		const key = `${c.source}:${c.record_id}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})

	return {
		found: true,
		topic,
		terms: hasTerms ? terms : null,
		mentioning: brandOnTopic.length
			? { count: brandOnTopic.length, mean: average(brandOnTopic) }
			: null,
		// every brand review can mention the topic, which leaves nothing to compare against
		others: brandRest.length ? { mean: average(brandRest) } : null,
		// corroboration from the product side — cited and named, but never pooled into
		// the brand statistic, which would be comparing two different populations
		fromProducts: evidence.filter((r) => r.subject_type === 'product').length,
		contrast: contrast.length ? { topic: contrastTopic, mean: average(contrast) } : null,
		citations,
	}
}

function composeBrandReputation(f) {
	if (!f.found) {
		return f.reason === 'no_topic'
			? "I'm not sure which part of the service you mean."
			: `No reviews mention ${f.topic}.`
	}

	const parts = []

	if (f.terms) {
		const stated = [
			f.terms.window && `${f.terms.window} days to return`,
			f.terms.fee && `a $${f.terms.fee} fee on each refund`,
		].filter(Boolean)
		parts.push(`The published policy sets ${listOf(stated)}.`)
	}

	if (f.mentioning && f.others) {
		parts.push(
			`Across the brand's own reviews, the ${f.mentioning.count} that mention ` +
				`${f.topic}s average ${f.mentioning.mean} out of 5, against ${f.others.mean} ` +
				`for the rest.`
		)
	} else if (f.mentioning) {
		parts.push(
			`All ${f.mentioning.count} of the brand's reviews mention ${f.topic}s; they ` +
				`average ${f.mentioning.mean} out of 5.`
		)
	}

	if (f.fromProducts) {
		parts.push(
			f.fromProducts === 1
				? 'One product review mentions it too.'
				: `${f.fromProducts} product reviews mention it too.`
		)
	}

	// Stated plainly rather than judged: on another merchant the contrast could run
	// the other way, and the two numbers side by side already make the point.
	if (f.contrast) {
		parts.push(`Reviews mentioning ${f.contrast.topic}s average ${f.contrast.mean}.`)
	}

	// Only product reviews mentioned it and there is no policy, so there is nothing
	// to say at the brand level — but the envelope still needs a sentence.
	if (parts.length === 0) {
		return `I can't say much about ${f.topic}s — nothing at the brand level mentions them.`
	}

	return parts.join(' ')
}

function answerBrand(model, question) {
	const facts = retrieveBrandReputation(model, question)
	return { id: question.id, answer: composeBrandReputation(facts), citations: facts.citations }
}

/**
 * The three question shapes the brief describes, matched in order with the most
 * specific first — a broad "say|reviews" pattern would otherwise swallow
 * "do you have". Matching on the shape of the question rather than on product
 * names is what lets this run against a different merchant's catalogue.
 */
const INTENTS = [
	{ kind: 'availability', pattern: /\b(in stock|do you have|have any|available|left|sold out)\b/i },
	{ kind: 'brand', pattern: /\b(this brand|the brand|you guys|your (returns|shipping|service))\b/i },
	{ kind: 'product-reviews', pattern: /\b(say|says|reviews?|feedback|fits?|sizing|quality)\b/i },
]

function classify(text) {
	for (const intent of INTENTS) {
		if (intent.pattern.test(text)) {
			return intent.kind
		}
	}
	return 'unknown'
}

/** An honest miss: say what we can't do, and cite nothing. */
function cannotAnswer(question, reason) {
	return { id: question.id, answer: reason, citations: [] }
}

/**
 * Answers each shopper question from the unified model.
 *
 * The three questions live at different grains — a variant's stock, a product's
 * reviews, the merchant's reputation — so each gets its own handler. What they
 * share (resolving a product, building citations, admitting a miss) is factored
 * out rather than duplicated.
 *
 * @param {ReturnType<import('./normalize.js').normalize>} model
 * @param {{id: string, text: string}[]} questions
 * @returns {{id: string, answer: string, citations: {source: string, record_id: string}[]}[]}
 */
export function answerQuestions(model, questions) {
	return questions.map((question) => {
		const kind = classify(question.text)

		switch (kind) {
			case 'availability':
				return answerAvailability(model, question)
			case 'product-reviews':
				return answerProductReviews(model, question)
			case 'brand':
				return answerBrand(model, question)
			default:
				return cannotAnswer(question, "I'm not sure what's being asked here.")
		}
	})
}
