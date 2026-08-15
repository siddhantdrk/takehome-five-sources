# Kinect take-home — five sources, one truth

Kinect runs an AI shopping assistant on live storefronts. It answers real
shoppers, in real time, while they're deciding whether to buy — and it is only
ever as good as what it knows.

What it knows comes from five systems that disagree with each other. **Design
the backend that reconciles them.**

The full brief is the Notion page you were sent. This README is just how to run
the thing.

## Setup

There is no install step. Node 18 or newer, and:

```bash
node bin/answer.js
```

You should see three questions and three "not implemented yet" errors. That's
the starting line. If it doesn't get that far in under five minutes, email us —
that's our bug, not yours.

## What you're filling in

| File | Yours? | What it is |
|---|---|---|
| `src/load.js` | given | Reads the raw payloads off disk. This is the seam where five real API clients would go. |
| `src/normalize.js` | **yours** | Turn the raw payloads into your unified model. We have deliberately not given you a schema. |
| `src/answer.js` | **yours** | Answer the three shopper questions from your model. |
| `src/envelope.js` | given | Checks the shape of your output. Not the correctness. |
| `bin/answer.js` | given | The harness we grade with. |
| `DESIGN.md` | **yours** | The graded artifact. See the brief. |

`DESIGN.md` is what we're actually assessing. The code exists to prove the
design survives contact with real payloads — a schema that can't answer the
questions is a design finding, and writing that up honestly scores well.

## The fixtures

`fixtures/` holds real-shaped payloads from all five sources, with their
vendor envelopes intact. See `fixtures/README.md` for the file inventory.

It is a sample. The merchant runs 4,200 SKUs and 380k customers in production.
Design for that, debug against this.

**Read the fixtures before you design the schema.** They will not line up the
way you expect.

## The contract

`bin/answer.js` reads `fixtures/questions.json`, hands the questions to your
`answerQuestions()`, and expects back one entry per question:

```js
{
  id: 'q1',                      // the question's id, verbatim
  answer: 'Not right now — ...', // what the assistant should say. Plain prose.
  citations: [                   // the raw records this rests on
    { source: 'shopify', record_id: '7401234500001' }
  ]
}
```

Citations are how we check your joins without constraining your schema. Cite
the vendor's own record ids, from whichever sources actually support the claim.

If your model can't answer a question, say so in `answer` and return no
citations. **An honest miss scores above a fabricated answer** — we check
citations against the records that genuinely support the claim.

## How we run it

We run your CLI against **a different merchant's fixtures**, in the same five
formats, with the same three question shapes and different products:

```bash
node bin/answer.js --fixtures /path/to/other-merchant --json
```

So: read the questions from the pack, don't hardcode product names or ids.

### Using another language

Fine. Rewrite whatever you like. Two requirements:

1. One documented command that takes a fixtures directory and prints the same
   JSON envelope to stdout.
2. Put that command at the top of `DESIGN.md`.

If we can't run it against the second pack, we can't score the first criterion.

## On the timings the CLI prints

They measure your normalize-and-answer path over local JSON. That is **not** the
production read path, and it is not the p95 in the brief's budget. Don't cite it
as if it were. Argue the budget in `DESIGN.md` — where the serving layer sits,
what it costs, and what you'd measure.

## Questions

Email us. If something in the fixtures looks ambiguous, make a call, ship it,
and note the assumption. Asking a sharp scoping question is a point in your
favor, not against.
