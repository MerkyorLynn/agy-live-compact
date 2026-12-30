#!/bin/sh
# An already running MCP server can handle a small hook without Node startup.
# Only Bash provides the bounded FIFO read used by this optional path.
unset AGY_LIVE_COMPACT_HOOK_NONCE AGY_LIVE_COMPACT_PIPE_NONCE
if [ "$#" = 1 ] && [ "$1" = ./src/hook-cli.js ] && [ -n "$BASH_VERSION" ]; then
  root=${PLUGIN_DATA:-"$HOME/.gemini/antigravity/plugin_data/agy-live-compact"}
  for lane in "$root"/.hook-v5-*; do
    [ -d "$lane" ] && [ -O "$lane" ] && [ ! -L "$lane" ] || continue
    [ -p "$lane/in" ] && [ -p "$lane/out" ] || continue
    pid=${lane##*-}
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    kill -0 "$pid" 2>/dev/null || continue
    # Match hook-pipe.js. A null field explicitly clears a worker default.
    # Unusual strings requiring JSON escapes take the ordinary Node path.
    policy='{'
    for key in AGY_LIVE_COMPACT_CEILING AGY_CLI_AUTO_COMPACT_OVERRIDE \
        AGY_LIVE_COMPACT_MIN_TOKENS AGY_LIVE_COMPACT_WARN_TOKENS \
        AGY_LIVE_COMPACT_USER_BADGE AGY_LIVE_COMPACT_PRESET PENRO_PRESET \
        AGY_LIVE_COMPACT_BILLING_MODE AGY_LIVE_COMPACT_SKIP_COMMANDS; do
      value=null
      if [ "${!key+x}" = x ]; then
        case "${!key}" in *[[:cntrl:]]*|*'"'*|*'\'*) break 2 ;; esac
        value='"'${!key}'"'
      fi
      policy=$policy'"'$key'":'$value,
    done
    policy=${policy%,}'}'
    IFS= read -r -d '' payload || :
    payload=${payload%'
'}
    # Reserve one lane exclusively. Keep overlong or multiline payloads local.
    if [ "$((${#payload} + ${#policy}))" -lt 3000 ] && [ "${payload#*'
'}" = "$payload" ]; then
      set -C
      if printf '' 2>/dev/null > "$lane/busy"; then
        set +C
        nonce=$$-$RANDOM$RANDOM
        reply=''
        sent=''
        if {
          printf '%s\t%s\t%s\n' "$nonce" "$policy" "$payload" 1<>"$lane/in" &&
          sent=1 && IFS= read -r -t 1 reply <&3 &&
          [ "${reply%% *}" = "$nonce" ] && [ "${reply#* }" != "$reply" ] && [ -n "${reply#* }" ]
        } 3<>"$lane/out"; then
          reply=${reply#* }
          printf 'done %s\n' "$nonce" 1<>"$lane/in"
          if [ "$reply" != cold ]; then
            printf '%s\n' "$reply"
            exit 0
          fi
        elif [ -n "$sent" ]; then
          # Only a lost reply is ambiguous. Explicit cold discarded the draft.
          export AGY_LIVE_COMPACT_PIPE_NONCE="$nonce"
        else
          /bin/rm -f "$lane/busy"
        fi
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
