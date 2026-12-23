# Evaluated separately from the devshell: no GUI dependencies in ordinary builds.
let
  # Only the pinned nixpkgs is needed. The local checkout may contain live sockets.
  lock = builtins.fromJSON (builtins.readFile ../flake.lock);
  pinned = lock.nodes.${lock.nodes.${lock.root}.inputs.nixpkgs}.locked;
  pkgs = import (builtins.fetchTree pinned) {
    system = builtins.currentSystem;
    config = {};
    overlays = [];
  };
  mcp = builtins.fetchurl {
    name = "computer-use-linux-0.7.73";
    url = "https://github.com/agent-sh/computer-use-linux/releases/download/v0.7.73/computer-use-linux-x86_64-unknown-linux-musl";
    sha256 = "c1127389f76f963de1f34417b98354f4dbf36db90586ebe7d73b72f6a8580231";
  };
  tools = with pkgs; [
    bash
    coreutils
    findutils
    gnugrep
    gnused
    gawk
    socat
  ];
  desktop = with pkgs; [
    xorg-server
    xdpyinfo
    xdotool
    wmctrl
    xprop
    yad
    dbus
    glib
    at-spi2-core
    openbox
  ];
in
  assert pkgs.stdenv.hostPlatform.system == "x86_64-linux";
    pkgs.runCommand "grimoire-bench" {} ''
      mkdir -p $out/bin
      install -m755 ${mcp} $out/bin/computer-use-linux
      cat > $out/paths <<'EOF'
      export PATH=/bin:${pkgs.lib.makeBinPath tools}
      export DESKTOP_PATH=${pkgs.lib.makeBinPath desktop}:/runtime/bin
      export XDG_DATA_DIRS=${pkgs.lib.makeSearchPath "share" desktop}
      export FONTCONFIG_FILE=/runtime/fonts.conf
      export GSETTINGS_SCHEMA_DIR=${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}/glib-2.0/schemas
      EOF
      cat > $out/fonts.conf <<'EOF'
      <fontconfig><dir>${pkgs.dejavu_fonts}/share/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>
      EOF
      ln -s ${pkgs.bash}/bin/bash $out/bin/bash
      ln -s ${pkgs.socat}/bin/socat $out/bin/socat
      ln -s ${pkgs.at-spi2-core}/libexec/at-spi-bus-launcher $out/bin/at-spi-bus-launcher
    ''
