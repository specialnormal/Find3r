#!/usr/bin/env bash
# Run after any version trial. The build may be older than the workflow SHA.
set -euo pipefail
[[ $(git rev-parse --is-shallow-repository) == false ]]
version=$(bun --print 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
case ${1:?} in
  main) ;;
  edge)
    [[ ${FIND3R_EDGE_VERSION:?} == "$version"-edge.* && $FIND3R_EDGE_VERSION =~ -edge\.[1-9][0-9]*$ ]]
    version=$FIND3R_EDGE_VERSION
    ;;
  *) exit 1 ;;
esac
commit=$(git rev-parse HEAD)
[[ $commit =~ ^[a-f0-9]{64}$ ]]
{
  echo "FIND3R_BUILD_COMMIT=$commit"
  echo "FIND3R_BUILD_SEQUENCE=$(git rev-list --count --first-parent HEAD)"
  echo "FIND3R_BUILD_VERSION=$version"
  echo "FIND3R_BUILD_CHANNEL=$1"
} >>"${GITHUB_ENV:?}"
