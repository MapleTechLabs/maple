import { Array as Arr, Option, String as Str } from "effect"
import { expect, it } from "vitest"
import { TEMPLATES } from "./templates"

const PATTERN = Option.getOrThrow(
	Arr.findFirst(TEMPLATES["drop-health-checks"].draft.conditions, (condition) => condition.op === "regex"),
).value

// The gateway's inline (?i) is the RegExp flag here.
const matches = (name: string) => new RegExp(Str.replace("(?i)", "")(PATTERN), "i").test(name)

it.each([
	"GET /health",
	"GET /healthz",
	"/api/health-check",
	"healthCheck",
	"grpc.health.v1.Health/Check",
	"/readyz",
])("the health-check template drops %s", (name) => expect(matches(name)).toBe(true))

it.each(["GET /healthcare/plans", "POST /api/healthy-recipes", "GET /patients/healthrecords"])(
	"the health-check template keeps %s",
	(name) => expect(matches(name)).toBe(false),
)
