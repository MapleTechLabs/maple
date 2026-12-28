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

# This checkout's own build first, then the newest. The folder may also be one build's own
# -derivedDataPath, as measure-latency.sh makes.
module_path=Build/Products/Debug-iphonesimulator/MapleAPI.swiftmodule
own=() others=()
while IFS= read -r module; do
	[[ -n "$module" ]] || continue
	build="${module%/Build/Products/*}"
	workspace="$(plutil -extract WorkspacePath raw "$build/info.plist" 2>/dev/null || true)"
	if [[ "$workspace" == "$PWD/Maple.xcodeproj" ]]; then own+=("$build"); else others+=("$build"); fi
done < <(ls -td "$derived/$module_path" "$derived"/Maple-*/"$module_path" 2>/dev/null || true)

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
from_own=0
for build in ${own[@]+"${own[@]}"}; do [[ "$build" == "$found" ]] && from_own=1; done
if [[ "$from_own" -eq 0 ]]; then
	echo "Built from another checkout: an error about a package's API can mean that build is out of date." >&2
fi

# The Swift files of a target, from its `sources` in project.yml.
sources_of() {
	local path
	awk -v target="    $1:" '$0 == target { on = 1; next } /^ ? ? ? ?[A-Za-z]/ { on = 0 } on && $1 == "-" && $2 == "path:" { print $3 }' project.yml |
		while IFS= read -r path; do find "$path" -name '*.swift' || exit 1; done
}

check() {
	local target="$1" module="$2" files=() file list
	shift 2
	if ! list="$(sources_of "$target")" || [[ -z "$list" ]]; then
		echo "Could not list the Swift sources of $target from project.yml." >&2
		return 1
	fi
	while IFS= read -r file; do files+=("$file"); done <<<"$list"
	xcrun swiftc "${common[@]}" "${flags[@]}" -module-name "$module" "$@" "${files[@]}"
}

check Maple MapleApp &
app=$!
check MapleWidgets MapleWidgets -application-extension &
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
