import { Schema } from "effect"

export const AttributeScope = Schema.Literals(["span", "resource"])
export type AttributeScope = typeof AttributeScope.Type
