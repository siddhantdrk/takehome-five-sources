const SOURCES = new Set(['shopify', 'klaviyo', 'attentive', 'yotpo', 'trustpilot'])

/**
 * Checks the SHAPE of what answerQuestions() returned. It says nothing about
 * whether your answers are correct — that is our job, not the harness's.
 *
 * @returns {string[]} problems, empty if the envelope is well formed
 */
export function validateEnvelope(answers, questions) {
	const problems = []

	if (!Array.isArray(answers)) {
		return ['answerQuestions() must return an array']
	}

	for (const q of questions) {
		const matches = answers.filter((a) => a && a.id === q.id)
		if (matches.length === 0) problems.push(`no answer for question "${q.id}"`)
		if (matches.length > 1) problems.push(`${matches.length} answers for question "${q.id}"`)
	}

	for (const [i, a] of answers.entries()) {
		const at = `answers[${i}]`
		if (!a || typeof a !== 'object') {
			problems.push(`${at} is not an object`)
			continue
		}
		if (!questions.some((q) => q.id === a.id)) {
			problems.push(`${at}.id "${a.id}" is not one of the asked questions`)
		}
		if (typeof a.answer !== 'string' || a.answer.trim() === '') {
			problems.push(`${at}.answer must be a non-empty string`)
		}
		if (!Array.isArray(a.citations)) {
			problems.push(`${at}.citations must be an array (empty is allowed)`)
			continue
		}
		for (const [j, c] of a.citations.entries()) {
			const ct = `${at}.citations[${j}]`
			if (!c || typeof c !== 'object') {
				problems.push(`${ct} is not an object`)
				continue
			}
			if (!SOURCES.has(c.source)) {
				problems.push(
					`${ct}.source "${c.source}" must be one of: ${[...SOURCES].join(', ')}`
				)
			}
			if (c.record_id === undefined || c.record_id === null || c.record_id === '') {
				problems.push(`${ct}.record_id is required`)
			}
		}
	}

	return problems
}
