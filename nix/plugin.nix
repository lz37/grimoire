{
  inputs,
  pkgs,
  dsh,
  node,
  pnpm,
  wasmBindgen,
  rust,
  pnpmDeps,
}: let
  inherit (pkgs.lib) fileset;
  inherit (import ./workspace.nix {inherit (pkgs) lib;}) pluginSources;
  package = builtins.fromJSON (builtins.readFile ../packages/dsh-grimoire/package.json);
  src = fileset.toSource {
    root = ../.;
    fileset = fileset.union rust.rustFiles pluginSources;
  };

  # Use the pinned host's bundler to share its SDK module instances instead of
  # shipping another copy of Cordis and host services with the plugin.
  buildDshBundle =
    (pkgs.extend (
      pkgs.lib.composeManyExtensions [
        (_: _: {nodejs-slim = node;})
        inputs.deepseek-harness.overlays.default
      ]
    )).dsh.buildDshBundle;
in
  assert package.engines.dsh == dsh.version;
    buildDshBundle.fromPnpmWorkspace {
      pname = package.name;
      inherit (package) version;
      inherit src pnpm pnpmDeps;
      deployPackage = package.name;
      installation = dsh.runtime;
      npmDeps = null;
      npmConfigHook = pkgs.pnpmConfigHook;
      dontNpmInstall = true;
      inherit (rust) cargoDeps;
      nativeBuildInputs = [
        rust.rustWasm
        rust.cargoSetupHook
        wasmBindgen
        pkgs.glibc.bin
        pkgs.jq
      ];
      env = {
        CARGO_NET_OFFLINE = "true";
        PNPM_CONFIG_OFFLINE = "true";
        PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = "false";
        GRIMOIRE_BUILD_KERNEL = pkgs.lib.getExe rust.familiarKernel;
      };
      buildPhase = ''
        runHook preBuild
        pnpm --filter 'dsh-grimoire...' run build
        runHook postBuild
      '';
      # Keep the declared peer contract even if deploy strips peer metadata.
      postNormalizeDeploy = ''
        jq --slurpfile source packages/dsh-grimoire/package.json \
          '.peerDependencies = $source[0].peerDependencies' "$deployPackagePath/package.json" > manifest.json
        mv manifest.json "$deployPackagePath/package.json"
      '';
      disallowedReferences = [
        rust.cargoDeps
        rust.rustWasm
        wasmBindgen
      ];
      meta.description = package.description;
    }
