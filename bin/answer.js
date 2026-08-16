#!/usr/bin/env node
// The harness we grade with. You should not need to change this file, but you
// may — if you do, keep the command and the output envelope identical, and say
// what you changed in DESIGN.md.
//
//   node bin/answer.js                          # uses ./fixtures
//   node bin/answer.js --fixtures ./other       # what we actually run
//   node bin/answer.js --json                   # envelope only, no commentary
//
// Exit codes: 0 answered, 1 your code threw, 2 the envelope was malformed.

import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { loadRaw, loadQuestions } from '../src/load.js'
import { normalize } from '../src/normalize.js'
import { answerQuestions } from '../src/answer.js'
import { validateEnvelope } from '../src/envelope.js'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
	const i = argv.indexOf(`--${name}`)
	return i === -1 ? fallback : argv[i + 1]
}
const has = (name) => argv.includes(`--${name}`)

const fixturesDir = resolve(flag('fixtures', './fixtures'))
const jsonOnly = has('json')
const say = (...a) => {
	if (!jsonOnly) console.error(...a)
}

if (!existsSync(fixturesDir)) {
	console.error(`No fixtures at ${fixturesDir}`)
	process.exit(2)
}

const t0 = performance.now()
const raw = loadRaw(fixturesDir)
const questions = loadQuestions(fixturesDir)
const tLoad = performance.now()

let model
try {
	model = normalize(raw)
} catch (err) {
	console.error(`\nnormalize() threw: ${err.message}\n`)
	if (!/not implemented/.test(err.message)) console.error(err.stack)
	process.exit(1)
}
const tNormalize = performance.now()

let answers
try {
	answers = answerQuestions(model, questions)
} catch (err) {
	console.error(`\nanswerQuestions() threw: ${err.message}\n`)
	if (!/not implemented/.test(err.message)) console.error(err.stack)
	process.exit(1)
}
const tAnswer = performance.now()

const problems = validateEnvelope(answers, questions)
if (problems.length) {
	console.error('\nThe returned envelope is malformed:\n')
	for (const p of problems) console.error(`  - ${p}`)
	console.error('\nSee the contract in src/answer.js.\n')
	process.exit(2)
}

const envelope = {
	fixtures: fixturesDir,
	answers,
	timings_ms: {
		load: +(tLoad - t0).toFixed(1),
		normalize: +(tNormalize - tLoad).toFixed(1),
		answer: +(tAnswer - tNormalize).toFixed(1),
	},
}

if (jsonOnly) {
	console.log(JSON.stringify(envelope, null, 2))
	process.exit(0)
}

say('')
for (const q of questions) {
	const a = answers.find((x) => x.id === q.id)
	say(`\x1b[1m${q.id}\x1b[0m  ${q.text}`)
	say(`      ${a.answer.replace(/\n/g, '\n      ')}`)
	if (a.citations.length) {
		const shown = a.citations
			.slice(0, 8)
			.map((c) => `${c.source}:${c.type}:${c.record_id}`)
			.join('  ')
		const more = a.citations.length > 8 ? `  (+${a.citations.length - 8} more)` : ''
		say(`      \x1b[2mcites ${shown}${more}\x1b[0m`)
	} else {
		say(`      \x1b[2mno citations\x1b[0m`)
	}
	say('')
}
say(
	`\x1b[2mload ${envelope.timings_ms.load}ms · normalize ${envelope.timings_ms.normalize}ms · answer ${envelope.timings_ms.answer}ms\x1b[0m`
)
say('')
