{lib}: let
  inherit (lib) fileset;
  packages = lib.mapAttrsToList (name: _: ../packages + "/${name}") (
    lib.filterAttrs (_: type: type == "directory") (builtins.readDir ../packages)
  );
  manifests = fileset.unions (
    [
      ../.npmrc
      ../package.json
      ../pnpm-lock.yaml
      ../pnpm-workspace.yaml
      ../benchmark/package.json
      ../e2e/package.json
      ../patches
    ]
    ++ map (dir: dir + "/package.json") packages
  );

  packageSource = dir:
    fileset.unions [
      (dir + "/src")
      (dir + "/tsconfig.build.json")
      (fileset.maybeMissing (dir + "/scripts"))
    ];
in {
  inherit manifests packageSource;
  pluginSources = fileset.unions (
    [
      manifests
      ../tsconfig.base.json
      ../conformance/build-wasm.ts
      ../conformance/check-wasm-toolchain.ts
      ../conformance/tools
      ../packages/dsh-grimoire/client
      ../packages/dsh-grimoire/cordis.patch.yml
    ]
    ++ map packageSource packages
  );
}
