#!/bin/sh
set -eu

worker_home="${HOME}/Library/Application Support/CBTeD Studio Worker"
config="${worker_home}/worker.env"
label="com.cbted.studio.editorial-worker"
agent="${HOME}/Library/LaunchAgents/${label}.plist"
node_bin="$(command -v node || true)"
source_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
user_agent="gui/$(id -u)"

if [ -z "$node_bin" ] || [ ! -f "$config" ]; then
  printf '%s\n' "Install Node.js 22 or later and configure worker.env in CBTeD Studio Worker before enabling this service." >&2
  exit 1
fi
if [ "$(stat -f %Mp%Lp "$config")" != 0600 ] || [ -L "$config" ]; then
  printf '%s\n' "worker.env must be a regular file with mode 0600." >&2
  exit 1
fi

install -d -m 700 "$worker_home"
install -m 600 "$source_dir/editorial-worker.mjs" "$worker_home/editorial-worker.mjs"
"$node_bin" "--env-file=$config" "$worker_home/editorial-worker.mjs" --check

mkdir -p "${HOME}/Library/LaunchAgents"
umask 077
/usr/bin/python3 - "$agent" "$node_bin" "$config" "$worker_home" "$label" <<'PY'
import os
import plistlib
import sys
from pathlib import Path

agent, node, config, base, label = sys.argv[1:]
path = Path(agent)
temporary = path.with_suffix(".tmp")
with temporary.open("wb") as stream:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [node, "--env-file=" + config, base + "/editorial-worker.mjs"],
        "KeepAlive": True,
        "RunAtLoad": True,
        "ThrottleInterval": 30,
        "StandardErrorPath": base + "/worker.log",
    }, stream)
os.replace(temporary, path)
PY
if launchctl print "$user_agent/$label" >/dev/null 2>&1; then
  launchctl bootout "$user_agent/$label"
fi
launchctl bootstrap "$user_agent" "$agent"
launchctl print "$user_agent/$label" >/dev/null
printf '%s\n' "The CBTeD Studio private editorial worker is installed for this Mac login."
