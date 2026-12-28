{
  pkgs,
  pnpm,
  hash,
}: let
  inherit (import ./workspace.nix {inherit (pkgs) lib;}) manifests;
in
  pkgs.fetchPnpmDeps {
    pname = "grimoire-workspace";
    inherit hash pnpm;
    fetcherVersion = 5;
    src = pkgs.lib.fileset.toSource {
      root = ../.;
      fileset = manifests;
    };
  }
