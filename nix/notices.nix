{
  pkgs,
  rust,
  node,
}: let
  inherit (pkgs.lib) fileset optionals;
  target = pkgs.stdenv.hostPlatform.rust.rustcTarget;
  mkNotices = product: let
    controller = product == "controller";
    toolchain =
      if controller
      then rust.rustWasm
      else rust.rustNative;
  in
    pkgs.stdenvNoCC.mkDerivation {
      name = "grimoire-${product}-notices";
      src = fileset.toSource {
        root = ../.;
        fileset = fileset.unions (
          [
            rust.rustFiles
            ../scripts/portable/notices.mjs
            ../scripts/portable/licenses
          ]
          ++ optionals controller [
            ../THIRD_PARTY_NOTICES.md
            ../scripts/ci/products.json
            ../scripts/portable/workspace.mjs
            (fileset.fileFilter (file: file.name == "package.json") ../packages)
          ]
        );
      };
      inherit (rust) cargoDeps;
      strictDeps = true;
      nativeBuildInputs = [
        node
        toolchain
        rust.cargoSetupHook
      ];
      dontConfigure = true;
      dontBuild = true;
      dontFixup = true;
      disallowedReferences = [
        node
        toolchain
        rust.cargoDeps
      ];
      installPhase = ''
        runHook preInstall
        node --input-type=module - "$out" <<'JS'
        import { writeImageNotices } from './scripts/portable/notices.mjs'
        await writeImageNotices(process.argv[2], {
          target: ${builtins.toJSON target},
          controller: ${builtins.toJSON controller},
        })
        JS
        runHook postInstall
      '';
    };
in {
  controller = mkNotices "controller";
  kernel = mkNotices "kernel";
}
