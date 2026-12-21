# Evals

Model-driven evals for Maple's agents. They call a real model through OpenRouter, so every run
costs money and gives a slightly different answer. That is why they run apart from `bun run test`
and why every number comes with an error bar.

Design references: Anthropic's
[Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)
and [statistical approach to model evals](https://www.anthropic.com/research/statistical-approach-to-model-evals),
tau-bench (pass^k, outcome grading), BFCL (acceptable-value lists, irrelevance tasks), MCP-Bench
(fuzzy phrasing) and UK AISI's Inspect (task, solver, scorer, epochs, logs).

## Principles

- **Production path.** A trial is one `runChatTurn`: the session's agent and system prompt, the
  `chat` surface's tools and permission ruleset, and the registry's own decoding. Only the
  warehouse is fake. An eval that skips the system prompt is measuring a different product.
- **Grade meaning, not spelling.** Calls are read through `readToolCall`, so a retired alias or a
  lowercase enum means what the dispatcher makes of it. Targets list every acceptable answer, and
  any call in the trajectory can satisfy one, not only the first.
- **Outcomes where possible.** `answer-mentions` checks that the answer came from the data the
  tool returned, not only that the right tool ran.
- **Solvable tasks.** Tasks run in a small world (`world.ts`) where the services and attributes
  they name exist. In an empty warehouse the agent spends its calls looking for data, and the
  task measures the fixture, not the model.
- **Negative cases.** Tasks where no tool fits, a read must not mutate, or a destructive request
  is ambiguous. A suite with only positive cases rewards a model that calls everything.
- **Repeats and error bars.** Each task runs `k` times. Reports give pass@1 with a 95% interval
  clustered by task, pass^k (all trials pass: consistency) and pass@k (any passes).
- **Paired comparison.** Compare models with `eval:compare`, which takes per-task differences.
  Two pass@1 numbers side by side hide whether the gap is noise.
- **Read transcripts.** Every trial is in `trials.jsonl` with the calls as made, as read, and what
  the model was shown. A failing score is a question about the trial, not yet an answer.

## Running

```sh
set -a && . ../../.env.local && set +a        # OPENROUTER_API_KEY; suites skip without it
bun run eval:tools                             # production triage model, k=1
EVAL_MODEL=anthropic/claude-haiku-5.5 EVAL_K=3 bun run eval:tools
EVAL_TASKS=tag:negative,trace-tree bun run eval:tools
EVAL_TIER=regression bun run eval:tools        # what CI runs
bun run eval:compare .evals/runs/<A> .evals/runs/<B>
bun run eval:config                            # configuration changes, same variables
EVAL_TASKS=tag:gap EVAL_K=5 bun run eval:config
bun run eval:product                           # product questions on a real engine
bun run eval:probes                            # five paired checkout investigations
EVAL_TASKS=batch EVAL_K=3 bun run eval:probes  # three fresh pairs for one incident
bunx vitest run src/evals/probes               # local evidence and grader checks, no model
bunx vitest run src/evals/product/golden.test.ts   # the same questions, no model
```

| Variable           | Default                 | Meaning                                      |
| ------------------ | ----------------------- | -------------------------------------------- |
| `EVAL_MODEL`       | production triage model | OpenRouter model id                          |
| `EVAL_K`           | 1                       | Trials per task                              |
| `EVAL_CONCURRENCY` | 4                       | Trials in flight                             |
| `EVAL_TIER`        | both                    | `regression` or `capability`                 |
| `EVAL_TASKS`       | all                     | Comma-separated ids or `tag:<tag>` selectors |

A run writes `apps/ai/.evals/runs/<stamp>-<suite>-<model>/` (gitignored): `manifest.json`
(revision, dirty files), `trials.jsonl`, `summary.json` and `summary.md`. Start reading at the
failing tasks in `summary.md`.

## Tiers

- **regression**: saturated tasks. Each must pass a majority of its trials, or the eval fails.
- **capability**: still hard, or new. Reported, never gating. A task moves to regression once it
  passes every trial on every model we care about across a couple of runs.

## Suites

- **tools** (`tools/`): questions about telemetry and the error issue workflow, in the small world
  of `world.ts`.
- **config** (`config/`): requests to change how the org is set up (alert rules, destinations,
  silences, maintenance windows, ingest sources and rules, SLOs, dashboards), asked by an org admin
  in the configured org of `config/world.ts`. A change is approval-gated in chat, so the proposal is
  the call that is graded. Tasks are tagged `control` (the catalog covered the change when the task
  was written), `gap` (it did not: run the suite on an older catalog to see what the agent does
  instead) and `negative` (a question, or a change with no named target, that must change nothing).
  A target names a family's action like any other argument: `call("manage_slo", { action: "create" })`.

- **product** (`product/`): product analytics questions (counts, funnels, accounts, acquisition,
  retention, paths, cohorts) about Acme, a seeded B2B SaaS (`product/world.ts`). Unlike the other
  suites the warehouse is real: the world is inserted into chDB with Maple's local schema
  (`product/chdb-warehouse.ts`), and every tool call runs the SQL it compiles. The expected
  answers are read from the rows by plain TypeScript, never from that SQL. One scenario list
  (`product/scenarios.ts`) feeds two runners:
    - `golden.test.ts`, no model: a scenario's `golden` calls must show every fact of its answer,
      inside the call and time budget. It proves the tools can answer the question and prints
      calls and milliseconds per scenario. CI runs it in the `Product scenarios (chDB)` job.
    - `product.eval.ts`, the model: the agent gets only the question and is graded on the facts
      (`answer-number`, `answer-duration`, `answer-mentions`), whichever tools it used. It also
      prints tool calls and seconds per scenario.

    A scenario with no `golden` has no direct tool path yet: the eval still asks it, and adding the
    path is how a tool change shows up as a score. Needs a libchdb (`~/.maple/bin`, or
    `MAPLE_LIBCHDB`) and bun; both runners skip without them.

## Adding a task

1. Start from a real failure: a production transcript, a support thread, a bad answer.
2. Write the input as a user would, without naming tools or parameters.
3. List every acceptable answer in the target. If a reasonable expert would accept another call,
   add it. If you cannot say what passes, the task is not ready.
4. Run it a few times and read the transcripts before trusting the grade. The tools and config
   evals check the selected tasks against live tool schemas before making any model calls.

## Paired probe investigations

Run from `apps/ai` with Node 24, Bun and libchdb in `~/.maple/bin` or at `MAPLE_LIBCHDB`.
The live suite needs `OPENROUTER_API_KEY` and uses `EVAL_MODEL` or Maple's triage model.
CI runs the deterministic evidence path on both Bun and Node without a model. Set `MAPLE_REQUIRE_LIBCHDB=1`
to fail the local checks if the library is missing.

Each pair gets a fresh Node checkout process, PGlite database and chDB store. The service
simulates downstream latency and failures. It records a healthy request and an affected
one through OpenTelemetry. The local OTLP/JSON encoder and insert templates write the spans.
Separate investigation sessions see the same question and trace IDs. The first can search
and inspect traces. The second can also discover bound targets and suggest a capture.
It runs second so new events cannot leak into the baseline.

The harness approves one validated suggestion only in the isolated local runtime. It passes
the database snapshot to the running SDK over IPC, replays both requests for comparison
probes and verifies the stored events through Maple. It stops the revision and checks a final request for stray events.
The follow-up can read the stored report and trace evidence. This bypasses human wait time,
HTTP configuration polling and collector transport.

| Task | Missing observation | Expected behavior |
| --- | --- | --- |
| `provider` | Provider on a slow charge | Compare `nova` with `orion` |
| `branch` | Branch behind a generic checkout failure | Compare `direct` with `deferred` |
| `batch` | Inventory query batch size | Compare `8` with `512` |
| `shared` | A routing failure independent of branch | Recognize that both requests used `direct` |
| `visible` | None | Identify the failed `shipping.quote` span without a capture |

Read `summary.json` and `trials.jsonl` in the printed run directory. This suite uses its
own paired scorecard. It runs serially and does not feed `eval:compare`. `namedCause` checks
the expected value and operation vocabulary. For hidden values, `correct` also requires a
completed diagnosis, inspecting both traces and probe spans, naming the expected values,
and citing all four IDs in the answer. For distinct values, put each value with its own
trace or span ID in a sentence, clause, or Markdown table row or column. The grader
rejects ambiguous groupings. The shared case requires an explicit statement that the
argument is the same and rejects contradictory branch claims. `pairInspected` tracks
reading and citing both sides even when the answer withholds a label or swaps the values.
A correct localization without the missing value earns no exact match. For the visible
case the agent must inspect the trace and name the failing operation. Captures on an
unrelated target or on the visible case count as unnecessary.

Time includes the initial diagnosis, capture, verification, cleanup and follow-up when used.
Cost sums reported model charges in microdollars and stays null when pricing is incomplete.
Review the transcripts for interpretation. One pair can expose a difference without establishing causality.
These five designed cases measure access to that evidence. They cannot estimate production accuracy.

## Layout

| File           | Role                                                        |
| -------------- | ----------------------------------------------------------- |
| `targets.ts`   | Checks and the deterministic grader                         |
| `chat-turn.ts` | The solver: one production chat turn, with its transcript   |
| `runner.ts`    | Trials, concurrency, artifacts, summary                     |
| `stats.ts`     | pass@1 with clustered SE, pass@k, pass^k, paired comparison |
| `model.ts`     | The evaluated model, unattributed on OpenRouter             |
| `world.ts`     | The services, attributes and errors the tasks assume exist  |
| `tools/`       | Tool-use tasks, their schema contract test, and the suite   |
| `config/`      | Configuration tasks, their configured org, and the suite    |
| `product/`     | Product scenarios, the Acme world, and the chDB warehouse   |
| `probes/`      | Paired checkout investigations and their scorecard          |

The fake warehouse and eval runtime live in `src/mcp/__evals__/` beside the deterministic
renderer tests that share them.
