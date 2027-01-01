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
  nativeMaterials = lib.fileset.toSource {
    root = ../scripts/portable;
    fileset = lib.fileset.unions [
      ../scripts/portable/native-notices.mjs
      ../scripts/portable/licenses/libvips
    ];
  };
  # dsh otherwise warns on a failed plugin and runs with its native tools.
  # Only the packaged controller requires Grimoire or a selected Scribe entry;
  # absent required ids are ignored.
  dsh = tools.dsh.override {
    runtime = tools.dsh.runtime.overrideAttrs (old: {
      postInstall =
        (old.postInstall or "")
        + ''
            ${lib.getExe node} --input-type=module - "$out" <<'JS'
            import { writeFileSync } from 'node:fs';
            import { pruneRuntime } from '${../scripts/portable/prune-runtime.mjs}';
            import { vipsNotices } from '${nativeMaterials}/native-notices.mjs';
            const runtime = process.argv[2];
            pruneRuntime(runtime + '/node_modules');
            writeFileSync(runtime + '/libvips-notices.md', vipsNotices(runtime).join('\n') + '\n');
          JS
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
  hostBundle = options:
    import ./host-bundle.nix (
      {
        inherit
          inputs
          pkgs
          dsh
          node
          pnpm
          pnpmDeps
          ;
      }
      // options
    );
  scribe = hostBundle {dir = ../packages/dsh-scribe;};
  modifyMemory = presetOnly:
    hostBundle {
      dir = ../packages/dsh-modify-memory;
      inherit presetOnly;
    };
  mkController = extraRuntimeInputs:
    import ./controller.nix {
      modifyMemory = modifyMemory true;
      inherit
        pkgs
        dsh
        plugin
        scribe
        extraRuntimeInputs
        ;
      inherit (rust) familiarKernel;
    };
  notices = import ./notices.nix {inherit pkgs rust node;};
  controller = mkController [];
  controllerDocker = mkController [pkgs.docker-client];
  controllerKubernetes = mkController [pkgs.kubectl];
  mkImage = args:
    import ./image.nix (
      {
        inherit pkgs nix2container;
        notices = notices.controller;
        description = "OCI image of the standalone Grimoire controller";
      }
      // args
    );
in {
  inherit (rust) weaved;
  dsh-scribe = scribe;
  dsh-modify-memory = modifyMemory false;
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
    notices = notices.kernel;
  };
}
