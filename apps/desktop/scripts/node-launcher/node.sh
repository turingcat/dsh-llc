#!/bin/sh
set -e
launcher=$0
while [ -L "$launcher" ]; do
  directory=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd -P)
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$directory/$target ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$launcher")" && pwd -P)
electron=

if [ -n "${DSH_DESKTOP_NODE_EXECUTABLE:-}" ] && [ -x "$DSH_DESKTOP_NODE_EXECUTABLE" ]; then
  electron=$DSH_DESKTOP_NODE_EXECUTABLE
elif [ -f "$dir/electron-executable.path" ]; then
  candidate=$(tr -d '\r\n' < "$dir/electron-executable.path")
  if [ -n "$candidate" ]; then
    case "$candidate" in
      /*) ;;
      *) candidate=$dir/$candidate ;;
    esac
    if [ -x "$candidate" ]; then
      electron=$candidate
    fi
  fi
fi

if [ -z "$electron" ]; then
  for rel in \
    "../../../../../../HeyBuddy" \
    "../../../../../../heybuddy" \
    "../../../../../../electron" \
    "../../../../../../MacOS/HeyBuddy" \
    "../../../../../../MacOS/DeepSeek Harness" \
    "../../../../../../MacOS/Electron" \
    "../../../../../electron/electron" \
    "../../../../../electron/Electron.app/Contents/MacOS/Electron"
  do
    if [ -x "$dir/$rel" ]; then
      electron=$dir/$rel
      break
    fi
  done
fi

if [ -z "$electron" ]; then
  echo "desktop node launcher: could not locate Electron executable" >&2
  exit 127
fi

export ELECTRON_RUN_AS_NODE=1
exec "$electron" "$@"
