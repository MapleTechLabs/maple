// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The two model pickers both code audit dialogs show (Effect UI), as `page/security/kit/model-picker`. */
import {
	SECURITY_AUDIT_RATING_LEVELS,
	securityAuditIntelligenceLevel,
	securityAuditModelOption,
	securityAuditPriceLevel,
} from "@maple/domain/security-audit"
import type { Html } from "@effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { LevelMeter } from "@maple/views/kit/Meter"
import { Select, type SelectEntry, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { LevelRamp } from "@maple/views/ui/meter"
import { Array as Arr } from "effect"
import { modelLabel } from "../../../../page/security/kit/format"
import { SECURITY_AUDIT_INTELLIGENCE_SOURCE, SECURITY_AUDIT_MODELS } from "@maple/domain/security-audit"

export type ModelStage = "discovery" | "validation"

export const STAGE_LABEL = {
	discovery: "Hunts for bugs",
	validation: "Verifies findings",
} satisfies Record<ModelStage, string>

const ratingTitle = (model: (typeof SECURITY_AUDIT_MODELS)[number]): string =>
	`Intelligence ${model.intelligenceIndex} (${SECURITY_AUDIT_INTELLIGENCE_SOURCE}) · ` +
	`$${model.inputUsd} in, $${model.outputUsd} out per million tokens (list price)`

/** Every listed model hunts; only the ones that answered verifier prompts in the eval verify. */
const entriesFor = (stage: ModelStage): ReadonlyArray<SelectEntry> =>
	Arr.map(
		Arr.filter(SECURITY_AUDIT_MODELS, (model) => stage === "discovery" || model.verifies),
		(model) => ({
			_tag: "Item" as const,
			item: { value: model.id, label: model.label, title: ratingTitle(model) },
		}),
	)

const Rating = <M>(
	h: Html.H<M>,
	options: Readonly<{
		name: string
		glyph: "SquareSparkleIcon" | "CircleDollarIcon"
		level: number
		ramp: LevelRamp
	}>,
) =>
	HStack(h, { gap: "1", align: "center" }).children(
		Icon(h, options.glyph, { size: 12, className: "text-muted-foreground" }).attr("aria-hidden", "true"),
		LevelMeter(h, {
			value: options.level,
			max: SECURITY_AUDIT_RATING_LEVELS,
			ramp: options.ramp,
			label: `${options.name} ${options.level} of ${SECURITY_AUDIT_RATING_LEVELS} (${
				options.ramp === "low-is-good" ? "lower is better" : "higher is better"
			})`,
		}),
	)

/** A picker row: the model and its provider, then its intelligence and price as pips. */
const ModelRow = <M>(h: Html.H<M>, option: SelectOption) => {
	const model = securityAuditModelOption(option.value)
	if (model === undefined) return [Typography(h, {}).children(option.label)]
	return [
		HStack(h, { gap: "4", align: "center", justify: "between" }).children(
			HStack(h, { gap: "2", align: "baseline" }).children(
				Typography(h, {}).children(model.label),
				Typography(h, { size: "xs", tone: "muted" }).children(model.provider),
			),
			HStack(h, { gap: "3", align: "center" }).children(
				Rating(h, {
					name: "Intelligence",
					glyph: "SquareSparkleIcon",
					level: securityAuditIntelligenceLevel(model),
					ramp: "high-is-good",
				}),
				Rating(h, {
					name: "Price",
					glyph: "CircleDollarIcon",
					level: securityAuditPriceLevel(model),
					ramp: "low-is-good",
				}),
			),
		),
	]
}

/** One labelled picker; the parent owns the value and hears each pick through `onPick`. */
export const ModelPicker = <M>(
	h: Html.H<M>,
	options: Readonly<{
		stage: ModelStage
		/** The Select's id stem, as the Foldkit Select model's id. */
		id: string
		value: string
		idPrefix: string
		onPick: (value: string) => M
	}>,
) => {
	const labelId = `${options.idPrefix}-${options.stage}-label`
	const entries = entriesFor(options.stage)
	return VStack(h, { gap: "1.5", shrink: true }).children(
		Typography(h, { size: "xs", tone: "muted" }).attr("id", labelId).children(STAGE_LABEL[options.stage]),
		Select(h, {
			key: options.id,
			props: { id: options.id, value: options.value, entries },
			onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
			view: (select) =>
				h.div.class("contents").children(
					...SelectView(h, select, {
						entries,
						labelledBy: labelId,
						className: "w-full",
						renderValue: (value) => [modelLabel(value)],
						renderItem: (option) => ModelRow(h, option),
					}),
				),
		}),
	)
}
