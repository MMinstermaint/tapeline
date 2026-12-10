#!/bin/bash
# Builds Tapeline.exe (Windows single-file app) using Node's single executable application feature.
# Run from this folder on Linux or Mac with the same Node version as NODE_VER.
set -e
NODE_VER=22.23.5
B=$(mktemp -d)
cp -r server package.json "$B/"; mkdir -p "$B/node_modules"; cp -r node_modules/ws "$B/node_modules/"
(cd "$B" && npm init -y >/dev/null && npm install --no-save --force esbuild postject "node-win-x64@$NODE_VER" >/dev/null && rm -f node_modules/.bin/node)
(cd "$B" && npx esbuild server/index.js --bundle --platform=node --target=node22 --format=cjs --outfile=bundle.js --external:bufferutil --external:utf-8-validate)
cat > "$B/sea-config.json" <<JSON
{ "main": "bundle.js", "output": "sea-prep.blob", "disableExperimentalSEAWarning": true,
  "assets": { "index.html": "$PWD/public/index.html", "journal.html": "$PWD/public/journal.html", "bot.html": "$PWD/public/bot.html", "ross.html": "$PWD/public/ross.html", "vendor/lightweight-charts.standalone.production.js": "$PWD/public/vendor/lightweight-charts.standalone.production.js", "vendor/dockview-core.min.js": "$PWD/public/vendor/dockview-core.min.js" } }
JSON
(cd "$B" && node --experimental-sea-config sea-config.json && cp node_modules/node-win-x64/bin/node.exe Tapeline.exe && chmod u+w Tapeline.exe \
  && ./node_modules/.bin/postject Tapeline.exe NODE_SEA_BLOB sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2)
cp "$B/Tapeline.exe" ./Tapeline.exe && echo "Built Tapeline.exe"
