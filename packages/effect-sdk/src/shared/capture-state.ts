/**
 * Whether a span or log buffer takes new items. `Off` (no consent) and `Closed` (disposed) hold
 * nothing; `Sealed` refuses new items but keeps what it holds for the final drain.
 */
export type CaptureState = "Open" | "Off" | "Sealed" | "Closed"

export type CaptureEvent = "enable" | "disable" | "seal"

/** The one transition function: a sealed or closed buffer never opens again. */
export const nextCapture = (state: CaptureState, event: CaptureEvent): CaptureState => {
	switch (event) {
		case "enable":
			return state === "Off" ? "Open" : state
		case "disable":
			return state === "Open" || state === "Off" ? "Off" : "Closed"
		case "seal":
			return state === "Closed" ? "Closed" : "Sealed"
	}
}

/** Whether the buffer keeps items it already holds (and takes back failed ones). */
export const holdsItems = (state: CaptureState): boolean => state === "Open" || state === "Sealed"
