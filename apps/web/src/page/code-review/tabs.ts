import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as CiModel from "./ci/model"
import { Retained } from "./kit/retained"

// The Code Review CI tab, the last tab still on Foldkit (the others are native): its Model and what it hands on.

export const Tab = Schema.Union([Schema.TaggedStruct("Ci", { model: CiModel.Model })])
export type Tab = typeof Tab.Type

export const Model = Schema.Struct({
	tab: Tab,
	/** Answers the tabs left behind, carried into the next tab. */
	retained: Retained,
	/** The last clock a tab read, which judges whether a carried answer is still fresh. */
	nowMs: Schema.Number,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotCiMessage: { message: CiModel.Message },
})
export type Message = typeof Message.Type
