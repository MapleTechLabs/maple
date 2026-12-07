// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, UiSchema } from "effect/ui"
import { WorldDocument, WorldEntityRecord } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Result, Schema } from "effect"
import * as Scene3d from "../../native/model/service-map/scene3d"
import { applyInMemory } from "./memory-world"

// `/lab/service-map-3d`: the 3D viewport (Effect UI) over the sample topology, with the inventory
// and inspector rail beside it. The world loads from and saves to memory.

export const Lab3dProps = Schema.Struct({
	/** `useReducedMotion()`, read once before mount. */
	reducedMotion: Schema.Boolean,
	/** `?failSaves=1`: every save fails in transport, to show the retry state. */
	failSaves: Schema.Boolean,
})
export type Lab3dProps = typeof Lab3dProps.Type

export const Lab3dModel = Schema.Struct({
	scene: Scene3d.Model,
	selectedId: Schema.NullOr(Schema.String),
	query: Schema.String,
	/** The in-memory world the viewport loads and saves to. */
	store: Schema.Array(WorldEntityRecord),
})
export type Lab3dModel = typeof Lab3dModel.Type

export const Lab3dMessage = UiSchema.TaggedEnum({
	GotSceneMessage: { message: Scene3d.Message },
	ClickedNode: { nodeId: Schema.NullOr(Schema.String) },
	ChangedQuery: { value: Schema.String },
})
export type Lab3dMessage = typeof Lab3dMessage.Type

/** Hands the viewport its answer on the next tick, as a round trip to the API would. */
export const AnswerScene = Command.make(
	"AnswerServiceMap3dLabWorld",
	{ args: { message: Scene3d.Message } },
	({ message }) => Effect.succeed(Lab3dMessage.GotSceneMessage({ message })),
)

export const initLab3d = (): Lab3dModel => ({ scene: Scene3d.init(), selectedId: null, query: "", store: [] })

type Step = Readonly<{ model: Lab3dModel; answer: Scene3d.Message | null }>

/** One scene step; the lab answers the viewport's world requests from memory. */
export const sceneStep = (model: Lab3dModel, message: Scene3d.Message, failSaves: boolean): Step => {
	const next = Scene3d.update(model.scene, message)
	const lifted = { ...model, scene: next.model }
	if (next.outMessage === undefined) return { model: lifted, answer: null }
	return Scene3d.OutMessage.match<Step>(next.outMessage, {
		Selected: ({ nodeId }) => ({ model: { ...lifted, selectedId: nodeId }, answer: null }),
		RequestedWorld: () => ({
			model: lifted,
			answer: Scene3d.Message.LoadedWorld({
				result: Result.succeed(new WorldDocument({ schemaVersion: 1, entities: model.store })),
			}),
		}),
		SavedWorldOps: ({ batch, ops }) => {
			if (failSaves)
				return {
					model: lifted,
					answer: Scene3d.Message.SettledWorldOps({
						batch,
						result: Result.fail(toLoadFailure("The lab fails every save.")),
					}),
				}
			const applied = applyInMemory(model.store, ops, 0)
			return {
				model: { ...lifted, store: applied.records },
				answer: Scene3d.Message.SettledWorldOps({ batch, result: Result.succeed(applied.outcome) }),
			}
		},
	})
}
