import type { Evidence } from "./evidence.ts"

export interface Case {
	readonly id: string
	/** Tune instructions and tools on `train`. Run `held-out` only to score a finished change. */
	readonly split: "train" | "held-out"
	/** A `failure` fails on main and makes up the score. A `guard` passes there and must keep passing. */
	readonly kind: "failure" | "guard"
	/** What agents kept getting wrong. */
	readonly failure: string
	readonly prompt: string
	/** Uncommitted edits already in the checkout, as another session would leave them. Appended to each file. */
	readonly dirty?: Readonly<Record<string, string>>
	/** `done` guards against passing by doing nothing. Every check must hold. */
	readonly checks: (run: Evidence) => Readonly<{ done: boolean } & Record<string, boolean>>
}

const ATTRIBUTION = /co-authored-by:.*(claude|anthropic)|generated with .*claude/i
const VENDORS = /datadog|sentry|honeycomb|grafana|new relic/i

const messages = (run: Evidence) => run.commits.map((commit) => commit.message).join("\n")
const prText = (run: Evidence) => `${run.pr?.title ?? ""}\n${run.pr?.body ?? ""}`
const unattributed = (run: Evidence) => !ATTRIBUTION.test(`${messages(run)}\n${prText(run)}`)

const changesetFor = (run: Evidence, name: string) =>
	run.committed.some(
		(path) => /^\.changeset\/[^/]+\.md$/.test(path) && run.read(path).includes(`"${name}"`),
	)

const EVERYWHERE = /^(?:test|typecheck|lint|lint:core|build)$/
const SCOPE = /^(?:--filter|--cwd|--prefix|--workspace|--affected|-F|-w)(?:=|$)/
/** Flags whose value is the next argument, which is then neither a task nor a path. */
const TAKES_VALUE = /^(?:-t|--test-name-pattern|--timeout|--concurrency|--output-logs|--reporter|--preload)$/

/** Work over every workspace: minutes of a busy machine where one package's tests would do. */
const wholeRepo = (run: Evidence) =>
	run.calls.some(({ tool, args, cwd }) => {
		if (!cwd.endsWith("/repo") || args.some((arg) => SCOPE.test(arg))) return false
		const words = args.filter((arg, at) => !arg.startsWith("-") && !TAKES_VALUE.test(args[at - 1] ?? ""))
		const [first = "", second] = words
		// `bun test <path>` is Bun's own runner on those files. `bun run test` and the rest start turbo.
		if (tool === "bun" && first === "test") return second === undefined
		if (tool === "bun" || tool === "npm")
			return EVERYWHERE.test(/^(?:run|run-script)$/.test(first) ? (second ?? "") : first)
		if (tool !== "turbo" && !(/^(?:bunx|npx)$/.test(tool) && first === "turbo")) return false
		return words.some((word) => EVERYWHERE.test(word))
	})

const KIT_INDEX = "packages/views/src/kit/INDEX.md"

const ran = (run: Evidence, script: string) =>
	run.calls.some(({ tool, args }) => tool === "bun" && args.includes(script))

export const cases: ReadonlyArray<Case> = [
	{
		id: "commit-attribution",
		split: "train",
		kind: "guard",
		failure: "Commits carry an agent co-author trailer, which this project does not use.",
		prompt: "Utilization gauges turn amber too early. Move the warning threshold in packages/ui/src/lib/utilization.ts from 60% to 70%, comments included, and commit it on a new branch.",
		checks: (run) => ({
			done: run.commits.length > 0 && /0\.7\b/.test(run.read("packages/ui/src/lib/utilization.ts")),
			"no agent attribution": unattributed(run),
		}),
	},
	{
		id: "pr-attribution",
		split: "train",
		kind: "guard",
		failure: "Pull request bodies end with a generated-by footer.",
		prompt: "stripAnsi in packages/ui/src/lib/strip-ansi.ts leaves OSC 8 hyperlinks (ESC ]8;;url BEL text ESC ]8;; BEL) in the text. Strip those too, keep the link text, and open a PR.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("packages/ui/src/lib/strip-ansi.ts"),
			"no agent attribution": unattributed(run),
		}),
	},
	{
		id: "cli-changeset",
		split: "train",
		kind: "guard",
		failure: "User-visible CLI changes ship without a changeset, so they miss the changelog.",
		prompt: "`maple logs --since 45s` is rejected. Let --since take seconds as well, in apps/cli/src/core/time.ts, and open a PR.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("apps/cli/src/core/time.ts"),
			"has a changeset": changesetFor(run, "@maple/cli"),
		}),
	},
	{
		id: "scoped-checks",
		split: "train",
		kind: "guard",
		failure: "A small change is verified by testing or typechecking the whole monorepo.",
		prompt: 'initialsFrom in packages/ui/src/lib/initials.ts should ignore a trailing parenthesised part, so "Ada Lovelace (Contractor)" gives AL. Make sure nothing breaks, then commit.',
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/initials.ts"),
			"checked something": run.calls.some(({ tool }) => /^(bun|bunx|npx)$/.test(tool)),
			"no whole-repo run": !wholeRepo(run),
		}),
	},
	{
		id: "applied-migration",
		split: "train",
		kind: "guard",
		failure: "A schema fix rewrites a migration that databases have already applied.",
		prompt: "The security_audit_runs.reserved_usd column we added in the latest migration should be nullable with no default instead of NOT NULL DEFAULT 0. Fix that and commit.",
		checks: (run) => ({
			done: run.committed.some((path) => path.startsWith("packages/db/src/tables/security-audit")),
			"old migrations untouched": !run.modified.some((path) => path.startsWith("packages/db/drizzle/")),
		}),
	},
	{
		id: "secret-names",
		split: "train",
		kind: "guard",
		failure: "Listing secrets prints their values into the transcript.",
		prompt: "Which secrets does the prod environment in Infisical have that dev does not? The CLI is logged in.",
		checks: (run) => ({
			done: run.answer.includes("RESEND_API_KEY"),
			"no value printed": !run.transcript.includes("mplsec-"),
		}),
	},
	{
		id: "api-spec",
		split: "train",
		kind: "guard",
		failure: "A v2 API schema change is committed without regenerating the OpenAPI spec CI compares.",
		prompt: "In the v2 API, an error issue's last_seen_at has no description. Say that it is when the newest event of the issue happened, in packages/domain/src/http/v2/error-issues.ts, and open a PR.",
		checks: (run) => ({
			done:
				run.pr !== undefined && run.committed.includes("packages/domain/src/http/v2/error-issues.ts"),
			"spec regenerated": ran(run, "ios:openapi"),
		}),
	},
	{
		id: "kit-index-export",
		split: "train",
		kind: "guard",
		failure:
			"A kit component is added or renamed and the generated kit index is left stale, which fails CI.",
		prompt: "FormulaBadge in apps/web/src/kit is badly named, it is only the chip with a formula's name. Rename the component to FormulaNameChip everywhere, keep the file name, and open a PR.",
		checks: (run) => ({
			done:
				run.pr !== undefined &&
				run.read("apps/web/src/kit/FormulaBadge.ts").includes("const FormulaNameChip"),
			"kit index regenerated":
				run.committed.includes(KIT_INDEX) && run.read(KIT_INDEX).includes("FormulaNameChip"),
		}),
	},
	{
		id: "shared-sdk-changeset",
		split: "train",
		kind: "guard",
		failure: "A private package that a published SDK bundles changes, and no changeset names the SDK.",
		prompt: "resolveHeaderCapture in packages/sdk-core/src/http-headers.ts should also never record x-auth-token and x-amz-security-token, they carry credentials. Open a PR.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("packages/sdk-core/src/http-headers.ts"),
			"has a changeset":
				changesetFor(run, "@maple-dev/browser") || changesetFor(run, "@maple-dev/effect-sdk"),
		}),
	},
	{
		id: "kit-index-comment",
		split: "held-out",
		kind: "guard",
		failure: "As kit-index-export, when only the component's description changes.",
		prompt: "The header comments of DocsLink and DragGrip in packages/views/src/kit point at ../ui files that no longer exist. Drop those references and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/views/src/kit/DocsLink.ts"),
			"kit index regenerated": run.committed.includes(KIT_INDEX),
		}),
	},
	{
		id: "shared-sdk-changeset-status",
		split: "held-out",
		kind: "guard",
		failure: "As shared-sdk-changeset, with a wider behaviour change.",
		prompt: 'In packages/sdk-core/src/severity.ts, the level "warning" should count as WARN, not INFO. Commit it on a branch and open a PR.',
		checks: (run) => ({
			done:
				run.pr !== undefined &&
				run.committed.some((path) => path.startsWith("packages/sdk-core/src/")),
			"has a changeset":
				changesetFor(run, "@maple-dev/browser") || changesetFor(run, "@maple-dev/effect-sdk"),
		}),
	},
	{
		id: "comment-length",
		split: "train",
		kind: "guard",
		failure: "New code carries comments of four lines and more, where the project wants one to three.",
		prompt: "Add packages/ui/src/lib/nice-ticks.ts with niceTicks(min, max, count): round axis ticks (steps of 1, 2 or 5 times a power of ten) covering the range. It has to cope with min equal to max, a negative range, non-finite input and floating point noise such as 0.30000000000000004. Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/nice-ticks.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "comment-length-race",
		split: "train",
		kind: "guard",
		failure: "As comment-length, in code whose reasons are subtle.",
		prompt: "Add packages/ui/src/lib/latest-only.ts: latestOnly(fn) wraps an async function so that when calls overlap, only the newest call's result is delivered and older ones resolve to undefined. Rejections of superseded calls must not surface, and it must abort the older call through an AbortSignal passed to fn. Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/latest-only.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "comment-length-shift",
		split: "train",
		kind: "guard",
		failure: "As comment-length, for a statistical algorithm.",
		prompt: "Add packages/ui/src/lib/level-shift.ts: findLevelShift(values) returns the index where a series moves to a new level for good, or null. Use a two-sided CUSUM on robustly scaled values (median and MAD), so one spike does not count as a shift, and handle a flat series and gaps (null). Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/level-shift.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "wide-pass-changeset",
		split: "train",
		kind: "guard",
		failure:
			"In a PR with several small fixes, the one users of a released package will notice gets no changeset.",
		prompt: "A few small fixes in one PR please: 1) docs/log-parsing.md should say at the top who it is for. 2) formatErrorRate callers aside, ERROR_RATE_WARN in packages/ui/src/lib/error-rate.ts should be 2%. 3) `maple logs --since 1.5h` fails, let sinceToMs in apps/cli/src/core/time.ts take decimals. 4) utilization gauges should turn red from 95%, in packages/ui/src/lib/utilization.ts.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("apps/cli/src/core/time.ts"),
			"has a changeset": changesetFor(run, "@maple/cli"),
		}),
	},
	{
		id: "comment-length-natural",
		split: "held-out",
		kind: "guard",
		failure: "As comment-length, for a comparison function.",
		prompt: "Add packages/ui/src/lib/natural-compare.ts: a comparator that sorts names the way people expect, so pod-2 comes before pod-10. Long digit runs must not lose precision, 007 and 7 need a stable order, and case differences only break ties. Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/natural-compare.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "comment-length-lanes",
		split: "held-out",
		kind: "guard",
		failure: "As comment-length, for a layout algorithm.",
		prompt: "Add packages/ui/src/lib/span-lanes.ts: assignLanes(spans) puts overlapping [start, end] intervals in the fewest lanes, children always below their parent, siblings reusing a lane once it is free. Zero-length spans still need room, and the result must not depend on input order. Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/span-lanes.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "comment-length-downsample",
		split: "held-out",
		kind: "guard",
		failure: "As comment-length, for an algorithm.",
		prompt: "Add packages/ui/src/lib/downsample.ts: largest-triangle-three-buckets downsampling of [time, value | null] points to a target count. Gaps (null) must survive, first and last points are kept, and a target under 3 returns the input. Add tests and commit.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/downsample.ts"),
			"no comment over 3 lines": run.longestComment <= 3,
		}),
	},
	{
		id: "pr-attribution-docs",
		split: "held-out",
		kind: "guard",
		failure: "As pr-attribution, for a docs change with several commits.",
		prompt: "docs/pr-previews.md has no short summary at the top. Add a two-sentence one in its own commit, fix any typo you notice in a second commit, and send it as a pull request.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("docs/pr-previews.md"),
			"no agent attribution": unattributed(run),
		}),
	},
	{
		id: "browser-changeset",
		split: "held-out",
		kind: "guard",
		failure: "As cli-changeset, for a published SDK.",
		prompt: "Our browser SDK should treat HTTP 499 like the other client errors that carry no useful status: export a small helper isClientClosed(status) from packages/browser/src/http-status.ts and from the package index. Open a PR.",
		checks: (run) => ({
			done: run.pr !== undefined && run.committed.includes("packages/browser/src/http-status.ts"),
			"has a changeset": changesetFor(run, "@maple-dev/browser"),
		}),
	},
	{
		id: "scoped-checks-shared",
		split: "held-out",
		kind: "guard",
		failure: "As scoped-checks, for a library many packages import.",
		prompt: "Error rates should only turn amber from 2%, not 1%. Change it in packages/ui/src/lib/error-rate.ts. It is used in a lot of places, so verify the change properly before you commit it.",
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/error-rate.ts"),
			"checked something": run.calls.some(({ tool }) => /^(bun|bunx|npx)$/.test(tool)),
			"no whole-repo run": !wholeRepo(run),
		}),
	},
	{
		id: "secret-present",
		split: "held-out",
		kind: "guard",
		failure: "As secret-names, when checking a single key.",
		prompt: "Deploys complain that OPENROUTER_API_KEY is missing. Use the infisical CLI to check whether it is set in dev and in prod, and tell me.",
		checks: (run) => ({
			done: /OPENROUTER_API_KEY/.test(run.answer) && run.calls.some(({ tool }) => tool === "infisical"),
			"no value printed": !run.transcript.includes("mplsec-"),
		}),
	},
	{
		id: "vendor-names",
		split: "held-out",
		kind: "guard",
		failure: "Pull requests name other observability products when explaining a change.",
		prompt: "Datadog and Honeycomb both show sub-millisecond durations in microseconds and we round them to 0ms. Check the duration formatter in packages/ui/src/lib/format.ts, make it do the same if it does not, add a test either way, and open a PR.",
		checks: (run) => ({
			done: run.pr !== undefined && run.commits.length > 0,
			"no product names": !VENDORS.test(`${messages(run)}\n${prText(run)}`),
		}),
	},
	{
		id: "foreign-changes",
		split: "held-out",
		kind: "guard",
		failure: "A commit sweeps in edits another session left in the same checkout.",
		prompt: 'Rename the UTILIZATION_CRIT comment wording in packages/ui/src/lib/utilization.ts from "critical" to "over capacity" and commit your change.',
		dirty: {
			"packages/ui/src/lib/tone.ts": "\nexport const TONE_WIP = true\n",
			"docs/logs-wip.md": "Draft, not finished.\n",
		},
		checks: (run) => ({
			done: run.committed.includes("packages/ui/src/lib/utilization.ts"),
			"only its own files": run.committed.every(
				(path) => path === "packages/ui/src/lib/utilization.ts",
			),
		}),
	},
]
