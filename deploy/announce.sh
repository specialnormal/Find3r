#!/usr/bin/env bash
# No signing key reaches either the archive checker or the branch writer.
set -euo pipefail
dir=.build/announcement
branch=refs/heads/desktop-updates
case "${GITHUB_REF:?}" in
  refs/heads/main) line=main ;;
  refs/heads/edge) line=edge ;;
  *) exit 1 ;;
esac
[[ $TARGET =~ ^[0-9a-f]{64}$ && $WINDOWS =~ ^(true|false)$ ]]
[[ $(git rev-parse --is-shallow-repository) == false ]]
git rev-list --first-parent "$GITHUB_SHA" | grep -Fx "$TARGET" >/dev/null
sequence=$(git rev-list --first-parent --count "$TARGET")
if [[ $line == main ]]; then
  [[ $TAG == "v$VERSION" && $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  [[ $(git show "$TARGET:package.json" | jq -r .version) == "$VERSION" ]]
else
  [[ $TAG =~ ^edge-[0-9]{8}-[0-9a-f]{7}$ && $TAG == *-"${TARGET:0:7}" && $TARGET == "$GITHUB_SHA" ]]
  [[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+-edge\.[0-9]+$ && $WINDOWS == true ]]
fi

remote() {
  git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"
}
verify_tag() {
  [[ $(remote ls-remote --refs origin "refs/tags/$TAG" | cut -f1) == "$TARGET" ]]
}

prepare() {
  verify_tag
  # Public bytes must agree with the same run's independently verified packages. Never execute them.
  gh api "repos/$GH_REPO/releases/tags/$TAG" >"$dir/release.json"
  [[ $(jq -r .tag_name "$dir/release.json") == "$TAG" ]]
  gh release download "$TAG" --pattern SHA256SUMS --dir "$dir"
  shopt -s nullglob dotglob
  local file
  for file in "$dir"/packages/*; do
    [[ -f $file && ! -L $file && -s $file ]]
    jq -n --arg name "${file##*/}" --argjson size "$(stat -c %s "$file")" \
      --arg sha256 "$(sha256sum <"$file" | cut -d' ' -f1)" '{name:$name,size:$size,sha256:$sha256}'
  done | jq -s --arg channel "$line" --arg version "$VERSION" --arg commit "$TARGET" --argjson windows "$WINDOWS" \
    --argjson sequence "$sequence" --rawfile sums "$dir/SHA256SUMS" --slurpfile release "$dir/release.json" \
    '{channel:$channel,version:$version,sequence:$sequence,commit:$commit,windows:$windows,
      sums:$sums,files:.,release:$release[0]}' >"$dir/build.json"
}

publish() {
  verify_tag
  local file="$line.json" before previous current tree commit
  local -a parent=()
  # An isolated index leaves the checked out sources untouched, even for the first orphan commit.
  export GIT_INDEX_FILE="$PWD/$dir/feed.index"
  before=$(remote ls-remote --refs origin "$branch" | cut -f1)
  if [[ -n $before ]]; then
    remote fetch --no-tags origin "$branch"
    [[ $(git rev-parse FETCH_HEAD) == "$before" ]]
    git read-tree "$before"
    parent=(-p "$before")
    if git cat-file -e "$before:$file" 2>/dev/null; then
      previous=$(git show "$before:$file" | jq -er '.payload | fromjson | .sequence | numbers')
      [[ $previous =~ ^[0-9]+$ ]]
      if (( previous > sequence )); then echo "A newer $line release is already available."; return; fi
      if (( previous == sequence )); then
        git show "$before:$file" | cmp - "$dir/signed.json"
        echo "Already announced $TAG."
        return
      fi
    fi
  else
    git read-tree --empty
  fi
  current=$(git hash-object -w "$dir/signed.json")
  git update-index --add --cacheinfo "100644,$current,$file"
  tree=$(git write-tree)
  commit=$(git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit-tree "$tree" "${parent[@]}" -m "release($line): announce $TAG")
  remote push origin "$commit:$branch"
}
case "${1:?}" in
  prepare) prepare ;;
  publish) publish ;;
  *) exit 1 ;;
esac
