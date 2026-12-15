#!/usr/bin/env bash
set -m   # enable job control so each background job gets its own process group,
         # which lets us kill each one's whole subtree cleanly on exit

WASM_DIR="../hledger-lib-wasm"
WASM_PORT=5001
CLEANED_UP=0

cleanup() {
  if [[ "$CLEANED_UP" -eq 1 ]]; then return; fi
  CLEANED_UP=1
  echo -e "\nStopping dev servers..."
  [[ -n "${JEKYLL_PID:-}" ]]  && kill -- -"$JEKYLL_PID"  2>/dev/null
  [[ -n "${WASM_PID:-}" ]]    && kill -- -"$WASM_PID"    2>/dev/null
  wait 2>/dev/null
}
trap 'cleanup; exit 0' INT TERM
trap cleanup EXIT

# Bind Jekyll to 0.0.0.0 so it is exposed to the local network
if [ -f Gemfile ]; then
  JEKYLL_CMD=(bundle exec jekyll serve --livereload --host 0.0.0.0)
else
  JEKYLL_CMD=(jekyll serve --livereload --host 0.0.0.0)
fi

echo "Starting Jekyll (wedger)          -> http://0.0.0.0:4000"
"${JEKYLL_CMD[@]}" &
JEKYLL_PID=$!

# Bind live-server to 0.0.0.0 if a local hledger-lib-wasm checkout exists
if [ -d "$WASM_DIR" ]; then
  echo "Starting file server (hledger-lib-wasm) -> http://0.0.0.0:$WASM_PORT"
  npx --yes live-server "$WASM_DIR" --port="$WASM_PORT" --cors --no-browser --host=0.0.0.0 &
  WASM_PID=$!
else
  echo "Note: $WASM_DIR not found; skipping local hledger-lib-wasm server (Wedger will load WASM from CDN)."
fi

wait
