{
  pkgs,
  dsh,
  plugin,
  familiarKernel,
}: let
  inherit (pkgs) lib;
  preflight = pkgs.writeText "grimoire-controller-preflight.mjs" ''
    import { loadOverlayPatches } from "${dsh.runtime}/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js";
    import { parseTrustedKeys } from "${plugin}/lib/node_modules/sigil/lib/sigil/auth.js";

    const file = process.argv[2];
    const fail = (error) => {
      const message = error && error.message ? error.message : String(error);
      process.stderr.write("grimoire-controller: invalid configuration: " + message + "\n");
      process.exit(1);
    };
    let patches;
    try {
      patches = loadOverlayPatches("grimoire-controller", file);
    } catch (error) {
      fail(error);
    }
    const visit = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (value === null || typeof value !== "object") return;
      if (value.id === "dsh-grimoire" && value.config && typeof value.config === "object") {
        const config = value.config;
        if (Object.prototype.hasOwnProperty.call(config, "trusted")) {
          if (!Array.isArray(config.trusted)) fail("dsh-grimoire trusted must be a list");
          try {
            parseTrustedKeys(config.trusted);
          } catch (error) {
            fail(error);
          }
        }
      }
      for (const child of Object.values(value)) visit(child);
    };
    try {
      visit(patches);
    } catch (error) {
      fail(error);
    }
  '';
  bubblewrap =
    lib.findFirst (
      pkg: lib.getName pkg == "bubblewrap"
    ) (throw "the locked dsh runtime does not provide bubblewrap")
    dsh.runtime.runtimeDeps;

  # Keep the official bundles in the same installation used by the launcher.
  # Dsh seeds the separately built Grimoire bundle from the immutable store
  # into the profile's module resolution root, without a workspace or install.
  configured = dsh.override {
    inherit (dsh) runtime;
    bundles =
      dsh.bundles
      // lib.genAttrs ["base" "headless" "web-app"] (
        name: dsh.bundles.${name}.override {dsh-runtime = dsh.runtime;}
      );
    profiles = {
      grimoire-web = {
        requiresWeb = true;
        bundles = [plugin];
      };
      grimoire-headless = {
        bundles = [plugin];
        patch = [
          {
            insert = [
              {
                id = "host-webserver";
                name = "@deepseek-ai/dsh-host-webserver";
                config = {
                  host = "127.0.0.1";
                  port = 3000;
                };
              }
              {
                id = "grimoire-mode";
                name = "dsh-grimoire/mode";
                config.preset = "*";
              }
            ];
          }
        ];
      };
    };
  };
in
  pkgs.writeShellApplication {
    name = "grimoire-controller";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.util-linux
      bubblewrap
    ];
    inheritPath = false;
    passthru = {inherit bubblewrap familiarKernel plugin;};
    meta.description = "Standalone Grimoire controller with Web and headless profiles";
    text = ''
      fail() { printf 'grimoire-controller: %s\n' "$1" >&2; exit 1; }

      mode=web
      if (( $# )); then
        mode=$1
        shift
      fi
      case "$mode" in
        web|headless) ;;
        -h|--help)
          printf '%s\n' 'Usage: grimoire-controller [web|headless] [dsh options]' \
            'Set DSH_HOME to a private absolute state directory.' \
            'Set GRIMOIRE_CONFIG to an optional absolute Cordis patch path.'
          exit 0 ;;
        *) fail "unknown mode: $mode (expected web or headless)" ;;
      esac
      [[ $EUID != 0 ]] || fail 'run as a non-root user'
      [[ ''${DSH_HOME:-} == /* ]] || fail 'DSH_HOME must be an absolute state directory'
      unset NODE_OPTIONS NODE_PATH
      overlays=()
      if [[ -n ''${GRIMOIRE_CONFIG:-} ]]; then
        [[ $GRIMOIRE_CONFIG == /* && -f $GRIMOIRE_CONFIG && -r $GRIMOIRE_CONFIG ]] \
          || fail 'GRIMOIRE_CONFIG must name an absolute readable patch file'
        "${pkgs.nodejs-slim}/bin/node" "${preflight}" "$GRIMOIRE_CONFIG" || exit 1
        overlays=(--patch "$GRIMOIRE_CONFIG")
      fi

      umask 077
      mkdir -p "$DSH_HOME"
      exec 9>>"$DSH_HOME/.grimoire-controller.lock"
      flock --nonblock 9 || fail "state directory is already in use: $DSH_HOME"
      cd "$DSH_HOME"
      export HOME="$DSH_HOME"
      export XDG_CONFIG_HOME="$DSH_HOME/config" XDG_DATA_HOME="$DSH_HOME/data"
      export XDG_STATE_HOME="$DSH_HOME/state" XDG_CACHE_HOME="$DSH_HOME/cache"
      export DSH_NIX_EXTERNAL_INSTALL=0 DSH_TELEMETRY_DISABLED=1

      if [[ $mode == web ]]; then
        set -- "$@" --no-open
      fi
      exec ${lib.getExe configured} --profile "nix-grimoire-$mode" "''${overlays[@]}" "$@"
    '';
  }
