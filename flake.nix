{
  description = "grimoire";

  inputs = {
    devenv-root = {
      url = "file+file:///dev/null";
      flake = false;
    };
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    flake-parts = {
      url = "github:hercules-ci/flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };
    devenv.url = "github:cachix/devenv";
    nix2container = {
      url = "github:nlewo/nix2container";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    mk-shell-bin.url = "github:rrbutani/nix-mk-shell-bin";
    # 保持上游依赖锁定以命中其 Cachix；不要 follows 根 nixpkgs。
    deepseek-harness.url = "github:moraxyc/deepseek-harness.nix/3d42237d00ce624a154331c6ce80a1c3d06c7c3b";
    # 固定 pnpm、Node 和 wasm-bindgen CLI 版本，不受根 nixpkgs 更新影响。
    nixpkgs-multiverse.url = "github:fzakaria/nixpkgs-multiverse";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  nixConfig = {
    extra-trusted-public-keys = [
      "devenv.cachix.org-1:w1cLUi8dv3hnoSPGAuibQv+f9TZLr6cv/Hm9XgU50cw="
      "deepseek-harness-nix.cachix.org-1:5NrkwLN9veNMhiINtU5ZeV4isXFhFsOwn6Ms7J1M+TA="
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "zerozawa.cachix.org-1:9jPl+Xq6S4va32gPNJXTApDafDUwa5zjgFX65QfJ1CQ="
    ];
    extra-substituters = [
      "https://devenv.cachix.org"
      "https://deepseek-harness-nix.cachix.org"
      "https://nix-community.cachix.org"
      "https://zerozawa.cachix.org"
    ];
  };

  outputs = inputs @ {
    flake-parts,
    self,
    ...
  }:
    flake-parts.lib.mkFlake {inherit inputs;} {
      imports = [
        inputs.devenv.flakeModule
      ];
      systems = [
        "x86_64-linux"
        "x86_64-darwin"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      flake.nixosModules.weaved = {
        lib,
        pkgs,
        ...
      }: let
        system = pkgs.stdenv.hostPlatform.system;
      in {
        imports = [./nix/service.nix];
        services.weaved.package = lib.mkIf (system == "x86_64-linux") (
          lib.mkDefault self.packages.${system}.weaved
        );
      };

      perSystem = {
        lib,
        pkgs,
        system,
        ...
      }: {
        imports = [(import ./nix/devshells.nix inputs)];
        packages = lib.optionalAttrs (system == "x86_64-linux") (
          import ./nix/packages.nix inputs {inherit pkgs system;}
        );
        checks = lib.optionalAttrs (system == "x86_64-linux") (
          (import ./nix/tests.nix {inherit pkgs self;}) // (import ./nix/ci.nix {inherit pkgs self;})
        );
      };
    };
}
