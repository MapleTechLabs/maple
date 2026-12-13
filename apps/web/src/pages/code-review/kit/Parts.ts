// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Code Review's small shared parts (Effect UI). */
import { floor } from "@maple/math"
import type { CodeReviewCiRun } from "@maple/domain/http"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { LinkButton } from "@maple/views/kit/Button"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Badge } from "@maple/views/kit/Display"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, DateTime, Array as Arr } from "effect"
import { ciResultLabel, ciResultTone } from "../model/kit/ci-format"
import { AppRoute, hrefOf } from "../../../route"
import { SectionHeading } from "../../../kit/SectionHeading"

/** A titled block of a sheet or tab. */
export const Section = <M>(h: Html.H<M>, title: string, children: ReadonlyArray<View.Content<M> | null>) =>
	VStack(h, { gap: "2.5", as: "section" }).children(SectionHeading(h, { title, as: "h3" }), ...children)

export const BulletList = <M>(h: Html.H<M>, items: ReadonlyArray<string>) =>
	VStack(h, {
		gap: "1",
		as: "ul",
		className: "list-disc pl-5 text-sm text-muted-foreground marker:text-foreground-faint",
	}).children(Arr.map(items, (item) => h.li.children(item)))

/** A run's result; a rerun says which attempt it was. */
export const CiResultBadge = <M>(h: Html.H<M>, result: string, attempt = 1, className?: string) => {
	const tone = ciResultTone(result)
	return h.span
		.class(cn(hstackClass({ gap: "1.5", inline: true }), className))
		.children(
			Badge(h, { size: "sm", variant: tone === "neutral" ? "muted" : tone }).children(
				ciResultLabel(result),
			),
			attempt > 1 ? Typography(h, { size: "xs", tone: "muted" }).children(`attempt ${attempt}`) : null,
		)
}

const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

/** `traces` drops a span 30 days after its UTC day; `ci_runs` keeps a year, so older runs have no trace. */
export const traceKept = (startedAtMs: number, nowMs: number): boolean =>
	nowMs <
	Num.sum(Num.multiply(floor(Num.divideUnsafe(startedAtMs, DAY_MS)), DAY_MS), Num.multiply(30, DAY_MS))

/** The trace page, narrowed to the run's start so the lookup prunes partitions; none once expired. */
export const TraceLink = <M>(h: Html.H<M>, run: CodeReviewCiRun, nowMs: number, className?: string) =>
	traceKept(run.startedAt, nowMs)
		? LinkButton(
				h,
				{
					variant: "ghost",
					size: "xs",
					className,
					href: hrefOf(
						AppRoute.Trace({
							traceId: run.traceId,
							search: { t: DateTime.formatIso(DateTime.makeUnsafe(run.startedAt)) },
						}),
					),
				},
				["View trace"],
			)
		: null

/** The Pull requests and Issues search box: typing is debounced into the URL's `q` by the tab. */
export const SearchBox = <M>(
	h: Html.H<M>,
	options: Readonly<{ id: string; value: string; placeholder: string; onInput: (value: string) => M }>,
) =>
	SearchInput(h, {
		id: options.id,
		size: "sm",
		className: "w-64 min-w-0",
		placeholder: options.placeholder,
		ariaLabel: options.placeholder,
		value: options.value,
		onInput: options.onInput,
		onClear: options.onInput(""),
	})
