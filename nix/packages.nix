inputs: {
  pkgs,
  system,
}: let
  inherit
    (import ./toolchain.nix inputs {inherit pkgs system;})
    dsh
    node
    pnpm
    rustToolchainFile
    wasmBindgen
    ;
  rust = import ./rust.nix {inherit inputs pkgs rustToolchainFile;};
  pnpmDeps = import ./pnpm-deps.nix {
    inherit pkgs pnpm;
    hash = pkgs.lib.removeSuffix "\n" (builtins.readFile ./pnpm-deps.sha256);
  };
  plugin = import ./plugin.nix {
    inherit
      inputs
      pkgs
      dsh
      node
      pnpm
      wasmBindgen
      rust
      pnpmDeps
      ;
  };
  controller = import ./controller.nix {
    inherit pkgs dsh plugin;
    inherit (rust) familiarKernel;
  };
in {
  inherit (rust) weaved;
  grimoire-controller = controller;
  grimoire-image = import ./image.nix {
    inherit pkgs controller;
    inherit (inputs.nix2container.packages.${system}) nix2container;
  };
}
