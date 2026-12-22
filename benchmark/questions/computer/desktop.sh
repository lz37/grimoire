#!/bin/bash
set -eu
if [[ ${1-} == mcp ]]; then
  # A new transport spawns a new server. Keep the log outside the node.
  echo "$$" >> /submit/desktop-pids
  exec computer-use-linux mcp
fi
source /runtime/paths
export PATH="$DESKTOP_PATH:$PATH" DISPLAY=:82 XDG_SESSION_TYPE=x11 GDK_BACKEND=x11
export XDG_RUNTIME_DIR=/tmp/run GSETTINGS_BACKEND=keyfile NO_AT_BRIDGE=0
if [[ ${1-} != session ]]; then
  mkdir -m700 -p "$XDG_RUNTIME_DIR" "$HOME" /etc /var/lib/dbus /tmp/.X11-unix
  dbus-uuidgen --ensure=/etc/machine-id
  echo 'root:x:0:0:root:/root:/bin/sh' > /etc/passwd
  echo "bench:x:$(id -u):$(id -g):Lab:$HOME:/bin/bash" >> /etc/passwd
  echo "bench:x:$(id -g):" > /etc/group
  policy="$(dirname "$(command -v dbus-daemon)")/../share/dbus-1/session.conf"
  ln -s /etc/machine-id /var/lib/dbus/machine-id
  Xvfb "$DISPLAY" -screen 0 640x360x24 -nolisten tcp -ac &
  for i in {1..80}; do xdpyinfo >/dev/null 2>&1 && break; sleep .05; done
  xdpyinfo >/dev/null
  exec dbus-run-session --config-file="$policy" -- /bin/bash /desktop session
fi
gsettings set org.gnome.desktop.interface toolkit-accessibility true
at-spi-bus-launcher --launch-immediately --a11y=1 &
openbox &
# The node receives only the MCP socket, never this display or the verdict directory.
(
  status=0
  yad --center --width=390 --title=Dispatch --text='Parcel 184: requested locker is Fern.' \
    --button=Alder:10 --button=Fern:11 --button=Pine:12 || status=$?
  case "$status" in
    10) echo Alder ;;
    11) echo Fern ;;
    12) echo Pine ;;
    *) echo Dismissed ;;
  esac > /submit/locker
) &
# Wait for the window manager to publish the ticket, not just for GTK to start.
for i in {1..100}; do
  if wmctrl -l -p -G -x 2>/dev/null | grep -q ' Dispatch$'; then break; fi
  sleep .05
done
wmctrl -l -p -G -x | grep ' Dispatch$'
exec socat UNIX-LISTEN:/bus/desktop,fork,mode=0600 EXEC:'/bin/bash /desktop mcp'
