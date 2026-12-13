// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2SetupAuditCheck } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { inlineCodeClassName } from "@maple/views/kit/inline-code.helpers"
import { Number as Num, Array as Arr } from "effect"

// `AffectedChips` (Effect UI), as `page/kit/affected-chips`.

type Entity = V2SetupAuditCheck["affected"][number]

const chipClassName = "text-2xs leading-4"

const AffectedChip = <M>(h: Html.H<M>, entity: Entity, index: number) => {
	const key = entity.id === null ? `index:${index}` : `id:${entity.kind}:${entity.id}`
	const title = entity.note ?? undefined
	if (entity.kind === "service")
		return h.a
			.key(key)
			.attrs({ href: `/services/${encodeURIComponent(entity.name)}`, title })
			.children(
				InlineCode(h, {
					className: cn(
						chipClassName,
						"text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground active:decoration-foreground",
					),
				}).children(entity.name),
			)
	return h.code
		.key(key)
		.attrs({
			title,
			class: inlineCodeClassName("chip", cn(chipClassName, "text-muted-foreground")),
			"data-slot": "inline-code",
		})
		.children(entity.name)
}

/** The entities a setup-health check names, as chips with a "+N more" for the rest past the cap.
 * Renders nothing when the check names none; `className` is the caller's spacing. */
export const AffectedChips = <M>(
	h: Html.H<M>,
	check: Pick<V2SetupAuditCheck, "affected" | "affected_count">,
	options: Readonly<{ className?: string }> = {},
): ReadonlyArray<View.Content<M>> =>
	check.affected.length === 0
		? []
		: [
				HStack(h, { gap: "1.5", wrap: true, className: options.className }).children(
					...Arr.map(check.affected, (entity, index) => AffectedChip(h, entity, index)),
					check.affected_count > check.affected.length &&
						Typography(h, { size: "2xs", tone: "subtle" }).children(
							`+${Num.subtract(check.affected_count, check.affected.length)} more`,
						),
				),
			]
