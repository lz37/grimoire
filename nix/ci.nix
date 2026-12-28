{
  pkgs,
  self,
}: let
  system = "x86_64-linux";
  weaved = self.packages.${system}.weaved;
  controller = self.packages.${system}.grimoire-controller;
  image = self.packages.${system}.grimoire-image;

  moduleEval = import (pkgs.path + "/nixos/lib/eval-config.nix") {
    inherit system;
    modules = [self.nixosModules.weaved];
  };

  imageHasExporters =
    builtins.isAttrs image && image ? copyTo && image ? copyToPodman && image ? imageRefUnsafe;
in {
  ci-artifacts = assert moduleEval.config.services.weaved.enable == false;
  assert imageHasExporters;
    pkgs.runCommand "ci-artifacts"
    {
      nativeBuildInputs = [
        pkgs.bash
        pkgs.jq
      ];
    }
    ''
      set -euo pipefail
      bash ${../scripts/ci/check-artifacts.sh} \
        --weaved ${weaved} \
        --controller ${controller} \
        --image ${image} > "$out"
    '';

  ci-workflows =
    pkgs.runCommand "ci-workflows"
    {
      nativeBuildInputs = [
        pkgs.actionlint
        pkgs.shellcheck
      ];
    }
    ''
      actionlint \
        ${../.github/workflows/ci.yml} \
        ${../.github/workflows/deliver.yml}
      echo "workflows checked" > "$out"
    '';

  ci-scripts =
    pkgs.runCommand "ci-scripts"
    {
      nativeBuildInputs = [
        pkgs.bash
        pkgs.shellcheck
      ];
    }
    ''
      for script in ${../scripts/ci}/*.sh; do
        bash -n "$script"
        shellcheck "$script"
      done
      echo "CI scripts checked" > "$out"
    '';
}
