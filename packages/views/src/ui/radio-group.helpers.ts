import { Option, Schema } from "effect"

// The framework-free part of `./radio-group`: what Effect UI code takes from it.

export type RadioItem = Readonly<{ value: string; id: string; inputId: string; isDisabled?: boolean }>

export const Model = Schema.Struct({ maybeValue: Schema.Option(Schema.String) })
export type Model = typeof Model.Type

export const init = (value?: string): Model => ({ maybeValue: Option.fromNullishOr(value) })
