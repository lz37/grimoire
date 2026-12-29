{
  inputs,
  pkgs,
  dsh,
  node,
  pnpm,
  pnpmDeps,
}: let
  inherit (pkgs.lib) fileset;
  inherit (import ./workspace.nix {inherit (pkgs) lib;}) manifests packageSource;
  package = builtins.fromJSON (builtins.readFile ../packages/dsh-scribe/package.json);
  src = fileset.toSource {
    root = ../.;
    fileset = fileset.unions [
      manifests
      ../tsconfig.base.json
      ../packages/dsh-scribe/cordis.patch.yml
      (packageSource ../packages/dsh-scribe)
    ];
  };

  # Use the pinned host's bundler so peers resolve from the installation
  # instead of shipping another copy of Cordis and host services.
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
      nativeBuildInputs = [pkgs.jq];
      env = {
        PNPM_CONFIG_OFFLINE = "true";
        PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = "false";
      };
      buildPhase = ''
        runHook preBuild
        pnpm --filter dsh-scribe run build
        runHook postBuild
      '';
      # Keep the declared peer contract even if deploy strips peer metadata.
      postNormalizeDeploy = ''
        jq --slurpfile source packages/dsh-scribe/package.json \
          '.peerDependencies = $source[0].peerDependencies' "$deployPackagePath/package.json" > manifest.json
        mv manifest.json "$deployPackagePath/package.json"
      '';
      meta.description = package.description;
    }
