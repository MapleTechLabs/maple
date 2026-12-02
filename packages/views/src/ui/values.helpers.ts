import { LATENCY_TEXT_TONE } from "@maple/ui/lib/latency-tone"

// The framework-free part of `./values`: what Effect UI code takes from it.

// Small value components: latency, error rate and the service dot.

/** A zero, a missing value and the `—` placeholder all read in this one quiet grey. */
export const NIL_VALUE = "text-foreground-subtle"

/** A unit straight after a digit (any letter, so the Greek mu of `397μs` too): the `ms` of `29ms`, the ` KB` of `9.2 KB`, the `h` and `m` of `1h 5m`. */
export const UNIT_AFTER_DIGIT = /(?<=\d)(\s?[\p{L}%]+)/u

// A unit under a neutral latency drops one grey step; under a warn or error tone it keeps the tone.
export const LATENCY_UNIT = {
	quiet: "text-foreground-subtle",
	nominal: "text-muted-foreground",
	elevated: "text-muted-foreground",
	slow: null,
	critical: null,
} satisfies Record<keyof typeof LATENCY_TEXT_TONE, string | null>

export type ServiceDotSize = "sm" | "default" | "md" | "lg"

export const SERVICE_DOT_SIZE = {
	sm: "size-1.5",
	default: "size-2",
	md: "size-2.5",
	lg: "size-3",
} as const satisfies Record<ServiceDotSize, string>
