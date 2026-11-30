#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
version=$(node -p 'require("./package.json").version')
output="$PWD/.build/release-assets/v$version"
mkdir -p "$output"

for platform in mac-arm64 mac-x64 win-arm64 win-x64 mac-lite win-lite; do
  python3 scripts/release/codex.py "$output/tandix-codex-$platform-v$version.zip" --platform "$platform"
done

node --input-type=module - "$output" "$version" "${RELEASE_REPOSITORY:-samchen2009/tandix}" <<'JS'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [output, version, repo] = process.argv.slice(2)
const platforms = ['mac-arm64', 'mac-x64', 'win-arm64', 'win-x64', 'mac-lite', 'win-lite']
const catalog = Object.fromEntries(platforms.map(platform => {
  const filename = `tandix-codex-${platform}-v${version}.zip`
  const local = join(output, filename)
  return [platform, {
    local,
    url: `https://github.com/${repo}/releases/download/v${version}/${filename}`,
    sha256: createHash('sha256').update(readFileSync(local)).digest('hex'),
  }]
}))
writeFileSync('.build/release-catalog.json', JSON.stringify(catalog))
JS

python3 scripts/release/codex-bootstrap.py .build/release-catalog.json .build --version "${version##*.}"
cp ".build/安装网页助手-Mac_v${version##*.}.sh" "$output/install.sh"
cp ".build/安装网页助手-Windows_v${version##*.}.ps1" "$output/install.ps1"

(
  cd extensions/dsh-browser/dist
  zip -qr "$output/tandix-chrome-dist-v$version.zip" .
)

(
  cd "$output"
  for archive in ./*.zip; do
    unzip -tq "$archive"
  done
  shasum -a 256 ./*.zip ./install.sh ./install.ps1 > SHA256SUMS.txt
  shasum -a 256 -c SHA256SUMS.txt
)
