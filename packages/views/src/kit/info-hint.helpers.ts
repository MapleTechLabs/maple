// Framework-free state, ids and helpers the Effect UI kit reads.

// `InfoHint`: a small question mark beside a label that explains it in the app's tooltip, on hover
// or keyboard focus. The label itself stays plain text; the cursor stays the default.

export type InfoHintOptions = Readonly<{
	/** `warning` draws a warning triangle in the warn tone, for something the reader should check. */
	variant?: "info" | "warning"
}>
