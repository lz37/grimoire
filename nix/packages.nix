inputs: {
  pkgs,
  system,
}: let
  tools = import ./toolchain.nix inputs {inherit pkgs system;};
  inherit
    (tools)
    node
    pnpm
    rustToolchainFile
    wasmBindgen
    ;
  # dsh otherwise warns on a failed plugin and runs with its native tools.
  # Only the packaged controller requires Grimoire. Drop the substitution
  # when dsh supports declaring required entries per profile.
  dsh = tools.dsh.override {
    runtime = tools.dsh.runtime.overrideAttrs (old: {
      postInstall =
        (old.postInstall or "")
        + ''
          substituteInPlace "$out/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js" \
            --replace-fail 'const requiredStartupEntryIds = new Set([' \
                           'const requiredStartupEntryIds = new Set(["dsh-grimoire",'
        '';
    });
  };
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
