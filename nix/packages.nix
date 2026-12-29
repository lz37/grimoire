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
  inherit (pkgs) lib;
  nix2container = inputs.nix2container.packages.${system}.nix2container;
  # dsh otherwise warns on a failed plugin and runs with its native tools.
  # Only the packaged controller requires Grimoire or a selected Scribe entry;
  # absent required ids are ignored.
  dsh = tools.dsh.override {
    runtime = tools.dsh.runtime.overrideAttrs (old: {
      postInstall =
        (old.postInstall or "")
        + ''
          substituteInPlace "$out/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js" \
            --replace-fail 'const requiredStartupEntryIds = new Set([' \
                           'const requiredStartupEntryIds = new Set(["dsh-grimoire", "dsh-scribe",'
        '';
    });
  };
  rust = import ./rust.nix {inherit inputs pkgs rustToolchainFile;};
  pnpmDeps = import ./pnpm-deps.nix {
    inherit pkgs pnpm;
    hash = lib.removeSuffix "\n" (builtins.readFile ./pnpm-deps.sha256);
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
  scribe = import ./scribe.nix {
    inherit
      inputs
      pkgs
      dsh
      node
      pnpm
      pnpmDeps
      ;
  };
  mkController = extraRuntimeInputs:
    import ./controller.nix {
      inherit
        pkgs
        dsh
        plugin
        scribe
        extraRuntimeInputs
        ;
      inherit (rust) familiarKernel;
    };
  controller = mkController [];
  controllerDocker = mkController [pkgs.docker-client];
  controllerKubernetes = mkController [pkgs.kubectl];
  mkImage = args:
    import ./image.nix (
      {
        inherit pkgs nix2container;
        description = "OCI image of the standalone Grimoire controller";
      }
      // args
    );
in {
  inherit (rust) weaved;
  dsh-scribe = scribe;
  grimoire-controller = controller;
  grimoire-controller-docker = controllerDocker;
  grimoire-controller-kubernetes = controllerKubernetes;
  grimoire-image = mkImage {inherit controller;};
  grimoire-image-docker = mkImage {
    name = "grimoire-docker";
    controller = controllerDocker;
    description = "OCI image of the Grimoire controller with the Docker CLI";
  };
  grimoire-image-kubernetes = mkImage {
    name = "grimoire-kubernetes";
    controller = controllerKubernetes;
    description = "OCI image of the Grimoire controller with the kubectl CLI";
  };
  grimoire-kernel-image = import ./kernel-image.nix {
    inherit pkgs nix2container;
    kernel = rust.familiarKernel;
  };
}
