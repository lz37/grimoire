{
  pkgs,
  dsh,
  plugin,
  modifyMemory,
  scribe ? null,
  familiarKernel,
  extraRuntimeInputs ? [],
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
    const isObject = (value) =>
      value !== null && typeof value === "object" && !Array.isArray(value);
    let patches;
    try {
      patches = loadOverlayPatches("grimoire-controller", file);
    } catch (error) {
      fail(error);
    }
    const rows = [];
    const collect = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) collect(item);
        return;
      }
      if (!isObject(value)) return;
      if (typeof value.id === "string") rows.push(value);
      if (Array.isArray(value.insert)) collect(value.insert);
      if (value.group === true && Array.isArray(value.config)) collect(value.config);
    };
    try {
      collect(patches);
    } catch (error) {
      fail(error);
    }
    for (const row of rows) {
      if (row.id !== "dsh-grimoire" || !isObject(row.config)) continue;
      const config = row.config;
      if (Object.prototype.hasOwnProperty.call(config, "trusted")) {
        if (!Array.isArray(config.trusted)) fail("dsh-grimoire trusted must be a list");
        try {
          parseTrustedKeys(config.trusted);
        } catch (error) {
          fail(error);
        }
      }
    }
  '';
  bubblewrap =
    lib.findFirst (
      pkg: lib.getName pkg == "bubblewrap"
    ) (throw "the locked dsh runtime does not provide bubblewrap")
    dsh.runtime.runtimeDeps;

  # A missing bundle is skippable in stock dsh. Keep the required injection
  # in the selecting profile so boot still fails before any session can run.
  scribeGate =
    map
    (id: {
      inherit id;
      inject = ["scribeReady"];
    })
    [
      "agent-loop"
      "session-data-persisted"
    ];
  headlessPatch = [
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

  # Keep the official bundles in the same installation used by the launcher.
  # Dsh seeds the separately built Grimoire and Scribe bundles from the
  # immutable store into the profile's module resolution root, without a
  # workspace or install.
  configured = dsh.override (previous: {
    dsh-profile-smoke = import ./tests/scribe-profile-smoke.nix {
      inherit pkgs;
      smoke = previous.dsh-profile-smoke;
    };
    inherit (dsh) runtime;
    bundles =
      dsh.bundles
      // lib.genAttrs ["base" "headless" "web-app"] (
        name: dsh.bundles.${name}.override {dsh-runtime = dsh.runtime;}
      );
    profiles =
      {
        grimoire-web = {
          requiresWeb = true;
          bundles = [
            plugin
            modifyMemory
          ];
        };
        grimoire-headless = {
          bundles = [
            plugin
            modifyMemory
          ];
          patch = headlessPatch;
        };
      }
      // lib.optionalAttrs (scribe != null) {
        dsh-scribe = {
          requiresWeb = true;
          patch = scribeGate;
          bundles = [
            plugin
            modifyMemory
            scribe
          ];
        };
        dsh-scribe-headless = {
          bundles = [
            plugin
            modifyMemory
            scribe
          ];
          patch = headlessPatch ++ scribeGate;
        };
      };
  });
in
  pkgs.writeShellApplication {
    name = "grimoire-controller";
    runtimeInputs =
      [
        pkgs.coreutils
        pkgs.util-linux
        bubblewrap
      ]
      ++ extraRuntimeInputs;
    inheritPath = false;
    passthru =
      {
        inherit
          bubblewrap
          familiarKernel
          plugin
          extraRuntimeInputs
          ;
      }
      // lib.optionalAttrs (scribe != null) {inherit scribe;};
    meta.description = "Standalone Grimoire controller with Web, headless and optional Scribe profiles";
    text = ''
      fail() { printf 'grimoire-controller: %s\n' "$1" >&2; exit 1; }

      mode=web
      if (( $# )); then
        mode=$1
        shift
      fi
      scribe_mode=0
      web_mode=0
      case "$mode" in
        web)
          profile=nix-grimoire-web
          web_mode=1
          ;;
        headless)
          profile=nix-grimoire-headless
          ;;
        scribe)
          profile=nix-dsh-scribe
          scribe_mode=1
          web_mode=1
          ;;
        scribe-headless)
          profile=nix-dsh-scribe-headless
          scribe_mode=1
          ;;
        -h|--help)
          printf '%s\n' 'Usage: grimoire-controller [web|headless|scribe|scribe-headless] [dsh options]' \
            'Set DSH_HOME to a private absolute state directory.' \
            'Set GRIMOIRE_CONFIG to an optional absolute Cordis patch path.' \
            'scribe and scribe-headless require GRIMOIRE_CONFIG with dsh-scribe settings.'
          exit 0 ;;
        *) fail "unknown mode: $mode (expected web, headless, scribe or scribe-headless)" ;;
      esac
      if (( scribe_mode )) && [[ -z ''${GRIMOIRE_CONFIG:-} ]]; then
        fail 'scribe modes require GRIMOIRE_CONFIG'
      fi
      [[ $EUID != 0 ]] || fail 'run as a non-root user'
      [[ ''${DSH_HOME:-} == /* ]] || fail 'DSH_HOME must be an absolute state directory'
      unset NODE_OPTIONS NODE_PATH

      umask 077
      mkdir -p "$DSH_HOME"
      exec 9>>"$DSH_HOME/.grimoire-controller.lock"
      flock --nonblock 9 || fail "state directory is already in use: $DSH_HOME"
      cd "$DSH_HOME"
      export HOME="$DSH_HOME"
      export XDG_CONFIG_HOME="$DSH_HOME/config" XDG_DATA_HOME="$DSH_HOME/data"
      export XDG_STATE_HOME="$DSH_HOME/state" XDG_CACHE_HOME="$DSH_HOME/cache"
      export DSH_NIX_EXTERNAL_INSTALL=0 DSH_TELEMETRY_DISABLED=1

      overlays=()
      if [[ -n ''${GRIMOIRE_CONFIG:-} ]]; then
        [[ $GRIMOIRE_CONFIG == /* && -f $GRIMOIRE_CONFIG && -r $GRIMOIRE_CONFIG ]] \
          || fail 'GRIMOIRE_CONFIG must name an absolute readable patch file'
        "${pkgs.nodejs-slim}/bin/node" "${preflight}" "$GRIMOIRE_CONFIG" || exit 1
        overlays=(--patch "$GRIMOIRE_CONFIG")
      fi

      if (( web_mode )); then
        set -- "$@" --no-open
      fi
      exec ${lib.getExe configured} --profile "$profile" "''${overlays[@]}" "$@"
    '';
  }
