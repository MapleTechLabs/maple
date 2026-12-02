// The framework-free part of `./compact-search-input`: what Effect UI code takes from it.

export const COMPACT_SEARCH_FRAME =
	"flex h-6 items-center gap-1.5 rounded-sm border border-border-subtle bg-surface-well px-2 focus-within:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-ring/24"

export const COMPACT_SEARCH_INPUT =
	"min-w-0 flex-1 bg-transparent font-mono text-2xs text-foreground placeholder:text-foreground-subtle focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"

export const COMPACT_SEARCH_CLEAR =
	"relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground active:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:size-3"
