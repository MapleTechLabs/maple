#!/usr/bin/env bash
# Typecheck the app and widget sources in seconds, without a build. The packages' modules come from
# an earlier simulator build in DerivedData; edits under Packages/ need `swift build` or Xcode.
set -euo pipefail
cd "$(dirname "$0")/.."

derived="${MAPLE_IOS_DERIVED_DATA:-$HOME/Library/Developer/Xcode/DerivedData}"
sdk="$(xcrun --sdk iphonesimulator --show-sdk-path)"
common=(-typecheck -parse-as-library -swift-version 6 -strict-concurrency=complete -D DEBUG
	-sdk "$sdk" -target "$(uname -m)-apple-ios18.0-simulator")

# A module only loads with the SDK that built it, so a build from before an Xcode update is no use.
loads() {
	printf 'import ClerkKitUI\nimport Maple\nimport MapleAPI\nimport MapleWidgetData\n' |
		xcrun swiftc "${common[@]}" "${flags[@]}" - >/dev/null 2>&1
}

flags_of() {
	local products="$1/Build/Products/Debug-iphonesimulator" map
	flags=(-I "$products" -F "$products")
	for map in "$1"/Build/Intermediates.noindex/GeneratedModuleMaps-iphonesimulator/*.modulemap; do
		[[ -f "$map" ]] && flags+=(-Xcc "-fmodule-map-file=$map")
	done
	return 0
}

# This checkout's own build first, then the newest.
own=() others=()
while IFS= read -r module; do
	[[ -n "$module" ]] || continue
	build="${module%/Build/Products/*}"
	workspace="$(plutil -extract WorkspacePath raw "$build/info.plist" 2>/dev/null || true)"
	if [[ "$workspace" == "$PWD/Maple.xcodeproj" ]]; then own+=("$build"); else others+=("$build"); fi
done < <(ls -td "$derived"/Maple-*/Build/Products/Debug-iphonesimulator/MapleAPI.swiftmodule 2>/dev/null || true)

found=""
for build in ${own[@]+"${own[@]}"} ${others[@]+"${others[@]}"}; do
	flags_of "$build"
	if loads; then
		found="$build"
		break
	fi
done
if [[ -z "$found" ]]; then
	echo "No earlier simulator build in $derived works with $(basename "$sdk")." >&2
	echo "Build the Maple scheme once for a simulator (./scripts/bootstrap.sh, then Cmd-B), and run this again." >&2
	exit 2
fi
echo "Package modules: $found"
if [[ ${#own[@]} -eq 0 || "$found" != "${own[0]}" ]]; then
	echo "Built from another checkout: an error about a package's API can mean that build is out of date." >&2
fi

check() {
	local module="$1" files=() file
	shift
	while IFS= read -r file; do files+=("$file"); done
	xcrun swiftc "${common[@]}" "${flags[@]}" -module-name "$module" "$@" "${files[@]}"
}

# The same sources as each target in project.yml.
find Maple -name '*.swift' | check MapleApp &
app=$!
{
	find Widgets -name '*.swift'
	printf '%s\n' Maple/DesignSystem/{Tokens,Typography,ServiceColor}.swift Maple/Components/Sparkline.swift
} | check MapleWidgets -application-extension &
widgets=$!

status=0
report() {
	if wait "$2"; then
		echo "ok   $1"
	else
		echo "FAIL $1" >&2
		status=1
	fi
}
report Maple "$app"
report MapleWidgets "$widgets"
exit "$status"
