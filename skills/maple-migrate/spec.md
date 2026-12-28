# Maple migration spec, version 1

For a coding agent that moves an organization to Maple from a tool Maple has no adapter for. This page is all you need to write one. The guide for the whole move is https://maple.dev/migrate.md. For Sentry, PostHog and SigNoz, use the adapters named there.

An adapter is one file, `<tool>.mjs`, without dependencies, for Node 18.17+ and Bun. It reads the old tool and hands out records. `run.mjs` does the rest: it calls the adapter, packs and sends files, retries, goes on after a crash and reports to Maple.

## Steps

1. Be connected (steps 1 and 2 of the guide) and report the tool to Maple: `node .maple-migration/run.mjs tool report_migration_tools '{"tools":[{"tool":"<tool>","name":"<Tool Name>","state":"reading","adapter":"written"}]}'`. Use the same short name everywhere: lowercase letters, digits and dashes.
2. Read the tool's API docs: how to list a time range in pages, how to count it, how far back it goes, its rate limits, its scopes.
3. Get the template and fill it in: `curl -fsSL https://maple.dev/migrate/scripts/adapters/TEMPLATE.mjs -o .maple-migration/<tool>.mjs`
4. `node .maple-migration/run.mjs check --adapter <tool>.mjs` until the access is right.
5. `node .maple-migration/run.mjs sample --adapter <tool>.mjs --signal logs`, once per signal the tool has. It sends up to 200 records of the newest of the last 7 full days with data to be checked and stores nothing. For an older day, or today, add `--day <day>`. It prints wrong lines with field, problem and record. When every record is right, it prints the first one. Compare it with the same one in the old tool: time, service, level, text.
6. `node .maple-migration/run.mjs inventory --adapter <tool>.mjs`. It counts, lists dashboards and alerts, and reports both.
7. Go on with the guide. It says when to upload.

The runner finds the adapter next to `run.mjs` by its name.

## The adapter

The template shows each part in use. What the runner gives and expects:

| Part | Contract |
| --- | --- |
| `env` | `{ NAME: { about, default?, public? } }`. Read from the environment, then from `.maple-migration/keys.env` (`NAME=value` lines), or only from `.maple-migration/<tool>.env` if that file exists. Without `default` it is required. `ctx.env` holds exactly these names. Values of 8 characters or more are hidden in the output and in reports unless `public: true` or equal to their `default`. Shorter ones are not, so never put a value of `env` into a `problem` or a `ctx.log` yourself. |
| `access` | `{ url, about }`: where to create the access and what to select. Optional. |
| `check(ctx)` | `{ ok: true }` or `{ ok: false, problem: "one sentence that names what is missing" }`. |
| `inventory(ctx)` | `{ signals, items }`. A signal is `{ signal, days, records, bytes?, unavailable? }`. An item is `{ kind, source_id, name, kind_name?, detail?, source_url?, definition?, state?, reason? }`, `kind` one of `dashboard`, `alert`, `slo`, `monitor`, `other`. List everything the tool holds: what is none of the first four is `other` with a `kind_name` in the plural, such as `Contact points`. `detail` is one line that tells an item apart, such as `12 panels, folder Payments`. The person sees both. |
| `read({ signal, day, start, end }, ctx)` | An async generator of records of that signal with `start <= time < end`. `day` is `"2026-12-01"`, `start` and `end` are `Date`s in UTC. For today, `end` is now. Called again for the same day after a crash or a fix. |
| `count({ signal, day, start, end }, ctx)` | The tool's own count for the same range, as a number, or `null`. |

`signal` is `logs`, `traces`, `metrics`, `events` or `issues`. For `issues`, `read` ignores the day and hands out all of them, those seen last first: a migration takes at most {{issues}}, the runner stops there.

What `ctx` offers:

| `ctx` | What it does |
| --- | --- |
| `json(url, init?)` | `fetch` for JSON. Returns `{ body, headers }`. Waits for `retry-after` and rate limit headers, tries again after 429, 5xx and a lost connection. Any other error throws with `error.status` and `error.text`. Follows a redirect only on the same server. |
| `fetch(url, init?)` | The same waiting and retrying, returns the plain `Response` with its body unread. For CSV, JSON lines and files. When an export redirects to storage, ask with `redirect: "manual"`, then fetch the address in the `location` header without the token. |
| `attributes(object)` | Flattens nested data to `{ "http.method": "GET" }` and leaves out `null`. |
| `env` | The values of `env`. |
| `sleep(ms)` | Waits, for export jobs you have to poll. |
| `log(text)` | Prints a line. |

## Records

One record per yield. No other fields than these. A field that is `null` or `undefined` is left out by the runner. The same as JSON Schema: https://maple.dev/migrate/spec.json

{{records}}

## Rules

- **Time.** ISO 8601 with a zone. Turn epoch numbers into it: `new Date(ms).toISOString()`, and for microseconds, to keep their order, ``new Date(us / 1000).toISOString().replace("Z", `${String(us % 1000).padStart(3, "0")}Z`)``. Every record belongs to the day it was asked for, in UTC, also when the tool shows local time. A span belongs to the day it started.
- **Service.** Hand out the old tool's name. Where the service has another `service.name` in Maple, put it into `.maple-migration/services.json` as the guide says, and the runner replaces it. The import of a service ends where its live data begins; data under a name Maple does not know ends where the first service begins. When the tool has no service, use the one its data comes from.
- **Levels and environments.** Turn other names of a level into the values of the table. Keep the environment's name: the services send the same one to Maple.
- **Long texts.** Cut a text that is longer than the table allows.
- **Order.** Any order within a day, but the same one each time: when a day broke off, the runner reads it again and sends only the files Maple misses. It says so when the tool handed out something else this time.
- **Everything or nothing.** Page until the tool has no more. If it stops at a number of rows, ask for shorter ranges: halve `start` to `end` until a range fits.
- **Memory.** Yield page by page, never collect a day.
- **Size.** {{limits}} The runner splits a day into as many files as it needs. It cuts a larger record to its first attributes and shortens its longest texts, and prints how many it cut.
- **Metrics.** One record per point. Read the finest step the tool still has for that day. A total that only grows becomes `counter` with the difference to the point before.
- **Traces.** Hand out every span of a trace you can get. Ids that are not hex, such as decimal numbers, become hex: `BigInt(id).toString(16).padStart(32, "0")` for `trace_id`, and `padStart(16, "0")` for `span_id` and `parent_span_id`.
- **Personal data.** Take what the old tool had, no more. Leave out what nobody needs, such as IP addresses.
- **Never make up a value.** Leave out what the tool does not say.

## When something can't be exported

Say so, never leave it out in silence:

- A signal the tool has and can't hand out: `{ signal: "traces", unavailable: "Tool Name has no export for traces." }` in `inventory`.
- A dashboard, alert or product that can't move: an item with `state: "cannot_move"`, or `state: "stays"` for a product Maple does not have. Both need a `reason`.
- The tool hands out nothing at all: no adapter is needed. Report the tool with every signal as unavailable (`report_migration_tools`), list its dashboards and alerts with `link_migration_items`, and go on. New data still moves with the pull request.
- Anything that was wrong, missing or slow, on this page or in the tool: `report_migration_problem`.
