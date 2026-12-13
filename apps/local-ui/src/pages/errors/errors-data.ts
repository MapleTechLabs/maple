import { Number as Num, DateTime } from "effect"
import { TEST_NOW_MS } from "../../testing/context"

const at = (agoMs: number) => DateTime.makeUnsafe(Num.subtract(TEST_NOW_MS, agoMs))

export const FIXTURE_TYPE_ERROR = {
	fingerprintHash: "fp-1",
	errorLabel: "TypeError",
	sampleMessage: "Cannot read properties of undefined (reading 'id')",
	count: 812,
	affectedServicesCount: 4,
	serviceNames: ["checkout", "web"],
	lastSeen: at(45_000),
}

export const FIXTURE_ERROR_TRACES = [
	{
		traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
		startTime: at(50_000),
		durationMicros: 812_400,
		spanCount: 14,
		rootSpanName: "POST /api/pay",
		errorSpanId: "00f067aa0ba902b7",
		errorSpanName: "charge card",
		errorServiceName: "payments",
	},
	{
		traceId: "0af7651916cd43dd8448eb211c80319c",
		startTime: at(400_000),
		durationMicros: 1_200,
		spanCount: 1,
		rootSpanName: "GET /",
		errorSpanId: "",
		errorSpanName: "",
		errorServiceName: "",
	},
]
