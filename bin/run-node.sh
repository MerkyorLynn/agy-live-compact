#!/bin/sh
# An already running MCP server can handle a small hook without Node startup.
# Only Bash provides the bounded FIFO read used by this optional path.
if [ "$#" = 1 ] && [ "$1" = ./src/hook-cli.js ] && [ -n "$BASH_VERSION" ]; then
  root=${PLUGIN_DATA:-"$HOME/.gemini/antigravity/plugin_data/agy-live-compact"}
  for lane in "$root"/.hook-v1-*; do
    [ -d "$lane" ] && [ -O "$lane" ] && [ ! -L "$lane" ] || continue
    [ -p "$lane/in" ] && [ -p "$lane/out" ] || continue
    pid=${lane##*-}
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    kill -0 "$pid" 2>/dev/null || continue
    IFS= read -r -d '' payload || :
    payload=${payload%'
'}
    # Reserve one lane exclusively. Keep overlong or multiline payloads local.
    if [ "${#payload}" -lt 3000 ] && [ "${payload#*'
'}" = "$payload" ]; then
      set -C
      if printf '' 2>/dev/null > "$lane/busy"; then
        set +C
        nonce=$$-$RANDOM
        reply=''
        if printf '%s %s\n' "$nonce" "$payload" 1<>"$lane/in" &&
           IFS= read -r -t 1 reply <>"$lane/out" &&
           [ "${reply%% *}" = "$nonce" ]; then
          printf 'done %s\n' "$nonce" 1<>"$lane/in"
          printf '%s\n' "${reply#* }"
        else
          printf '{}\n'
        fi
        exit 0
      fi
      set +C
    fi
    exec 0<<JSON
$payload
JSON
    break
  done
fi

# A GUI launch may have only the system PATH. Check the version, not just existence.
try_node() {
  candidate=$1
  shift
  [ -x "$candidate" ] || return 1
  version=$("$candidate" --version 2>/dev/null) || return 1
  major=${version%%.*}
  [ "${major#v}" -ge 22 ] 2>/dev/null || return 1
  exec "$candidate" "$@"
}

try_node "$(command -v node)" "$@"
try_node /opt/homebrew/bin/node "$@"
try_node /usr/local/bin/node "$@"
latest=$(
  for file in "$HOME"/.nvm/versions/node/*/bin/node \
              "$HOME"/.fnm/node-versions/*/installation/bin/node \
              "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node \
              "$HOME"/Library/Application\ Support/fnm/node-versions/*/installation/bin/node
  do
    [ -x "$file" ] || continue
    v=$("$file" --version 2>/dev/null) || continue
    printf '%s %s\n' "${v#v}" "$file"
  done | sort -t. -k1,1nr -k2,2nr -k3,3nr | head -n 1 | cut -d' ' -f2-
)
try_node "$latest" "$@"
try_node "$HOME/.volta/bin/node" "$@"
echo 'Live Compact requires Node.js 22 or newer.' >&2
exit 127
