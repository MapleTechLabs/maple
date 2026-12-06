// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connect flow's progress (Effect UI), as `page/sources/new/view-trail`: one line under the
 * title. A finished step shows its answer, or its ticked name when it has none.
 */
import type { Html } from "effect/ui/html"
import type { PushSourcePlatform } from "@maple/primitives"
import { AnswerTrail } from "@maple/views/kit/AnswerTrail"
import { Array as Arr } from "effect"
import { platformMeta } from "../../../model/sources/kit/platforms"
import type { DataIntegration } from "../../../../route/data-integrations"
import type { FlowSpec, FlowStage } from "./flow"
import type { Created } from "./messages"
import { integrationMeta } from "./PickerView"

export type TrailItem = Readonly<{
	label: string
	state: "done" | "current" | "next" | "blocked"
	answer?: string | null
}>

/** A finished step, with its answer when it has one; without, it is just ticked. */
const done = (label: string, answer: string | null = null): TrailItem => ({ label, state: "done", answer })
const current = (label: string): TrailItem => ({ label, state: "current" })
const next = (label: string): TrailItem => ({ label, state: "next" })

const STAGE_LABEL = { connect: "Connect", choose: "Choose data", live: "Go live" } satisfies Record<
	FlowStage,
	string
>

export type TrailInputs = Readonly<{
	platform: PushSourcePlatform | null
	integration: DataIntegration | null
	created: Created | null
	receiving: boolean
	spec: FlowSpec | null
	stage: FlowStage
}>

export const trailOf = (inputs: TrailInputs): ReadonlyArray<TrailItem> => {
	// A created source stays on screen, even if the route moved on.
	if (inputs.created !== null) {
		const { source } = inputs.created
		const platform = platformMeta(source.platform).label
		return [
			done("Source", platform),
			// The default name is the platform's label: the step is ticked, not the label twice.
			done("Name", source.name === platform ? null : source.name),
			inputs.receiving ? done("Send data", "Receiving data") : current("Send data"),
		]
	}
	if (inputs.platform !== null)
		return [done("Source", platformMeta(inputs.platform).label), current("Name"), next("Send data")]
	const spec = inputs.spec
	if (inputs.integration !== null && spec !== null) {
		const at = spec.stages.indexOf(inputs.stage)
		return [
			done("Source", integrationMeta(inputs.integration).label),
			...Arr.map(spec.stages, (stage, index): TrailItem => {
				if (index > at) return next(STAGE_LABEL[stage])
				if (stage === "live")
					return spec.live === "healthy"
						? done(STAGE_LABEL.live)
						: spec.live === "attention"
							? { label: "Go live: needs attention", state: "blocked" }
							: current("Go live")
				const answer = stage === "connect" ? spec.connected : spec.chosen
				if (index === at) return current(STAGE_LABEL[stage])
				// A passed step is only ticked while it still has its answer; a poll can take it back.
				return answer === null ? next(STAGE_LABEL[stage]) : done(STAGE_LABEL[stage], answer)
			}),
		]
	}
	return [current("Source"), next("Connect"), next("Go live")]
}

export const Trail = <M>(h: Html.H<M>, inputs: TrailInputs) =>
	AnswerTrail(h, { label: "Setup progress", steps: trailOf(inputs) })
