{
  inputs,
  pkgs,
  dsh,
  node,
  pnpm,
  pnpmDeps,
  dir,
  # Managed profiles select this service inside a preset, never in Standard.
  presetOnly ? false,
}: let
  inherit (pkgs.lib) fileset;
  inherit (import ./workspace.nix {inherit (pkgs) lib;}) manifests packageSource;
  package = builtins.fromJSON (builtins.readFile (dir + "/package.json"));
  src = fileset.toSource {
    root = ../.;
    fileset = fileset.unions [
      manifests
      ../tsconfig.base.json
      (dir + "/cordis.patch.yml")
      (fileset.maybeMissing (dir + "/assets"))
      (fileset.maybeMissing (dir + "/THIRD_PARTY_NOTICES.md"))
      (packageSource dir)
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
        pnpm --filter ${package.name} run build
        runHook postBuild
      '';
      # Keep the declared peer contract even if deploy strips peer metadata.
      postNormalizeDeploy = ''
        jq --slurpfile source packages/${package.name}/package.json \
          '.peerDependencies = $source[0].peerDependencies' "$deployPackagePath/package.json" > manifest.json
        mv manifest.json "$deployPackagePath/package.json"
        ${pkgs.lib.optionalString presetOnly ''
          printf '[]\n' > "$deployPackagePath/cordis.patch.yml"
        ''}
      '';
      meta.description = package.description;
    }
