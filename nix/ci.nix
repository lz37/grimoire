{
  pkgs,
  self,
}: let
  system = "x86_64-linux";
  products = builtins.fromJSON (builtins.readFile ../scripts/ci/products.json);
  weaved = self.packages.${system}.weaved;
  controller = self.packages.${system}.grimoire-controller;
  imageNames = builtins.attrNames products.images;
  imagePackages = map (name: self.packages.${system}.${products.images.${name}}) imageNames;
  imageArgs = builtins.concatStringsSep " " (
    map (name: "--product ${name}=${self.packages.${system}.${products.images.${name}}}") imageNames
  );

  moduleEval = import (pkgs.path + "/nixos/lib/eval-config.nix") {
    inherit system;
    modules = [self.nixosModules.weaved];
  };

  hasImageExporters = pkg: builtins.isAttrs pkg && pkg ? copyTo && pkg ? copyToPodman && pkg ? imageRefUnsafe;
in {
  ci-artifacts = assert moduleEval.config.services.weaved.enable == false;
  assert builtins.all hasImageExporters imagePackages;
    pkgs.runCommand "ci-artifacts"
    {
      nativeBuildInputs = [
        pkgs.bash
        pkgs.jq
      ];
    }
    ''
      set -euo pipefail
      bash ${../scripts/ci}/check-artifacts.sh \
        --weaved ${weaved} \
        --controller ${controller} \
        ${imageArgs} > "$out"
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
        ${../.github/workflows/nightly.yml} \
        ${../.github/workflows/deliver.yml}
      echo "workflows checked" > "$out"
    '';

  ci-scripts =
    pkgs.runCommand "ci-scripts"
    {
      nativeBuildInputs = [
        pkgs.bash
        pkgs.shellcheck
        pkgs.nodejs
        pkgs.powershell
      ];
    }
    ''
      for script in ${../scripts/ci}/*.sh; do
        bash -n "$script"
        shellcheck "$script"
      done
      for script in ${../scripts/ci}/*.mjs ${../scripts/ci/nightly}/*.mjs ${../scripts/portable}/*.mjs; do
        node --check "$script"
      done
      export HOME=$(mktemp -d)
      pwsh -NoLogo -NoProfile -NonInteractive -Command '
        $failed = $false
        foreach ($file in Get-ChildItem -Path "${../scripts/ci}", "${../scripts/windows}" -Filter *.ps1) {
          $tokens = $null
          $errors = $null
          $null = [System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
          if ($errors.Count -gt 0) {
            Write-Error "$($file.Name): $($errors[0].Message)"
            $failed = $true
          }
        }
        if ($failed) { exit 1 }
      '
      echo "CI scripts checked" > "$out"
    '';
}
