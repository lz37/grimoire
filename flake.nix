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
    # 固定 pnpm 版本，不受 nixpkgs 更新影响。
    nixpkgs-multiverse.url = "github:fzakaria/nixpkgs-multiverse";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  nixConfig = {
    extra-trusted-public-keys = [
      "devenv.cachix.org-1:w1cLUi8dv3hnoSPGAuibQv+f9TZLr6cv/Hm9XgU50cw="
    ];
    extra-substituters = [
      "https://devenv.cachix.org"
    ];
  };

  outputs =
    inputs@{ flake-parts, devenv-root, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      imports = [
        inputs.devenv.flakeModule
      ];
      systems = [
        "x86_64-linux"
        "x86_64-darwin"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      perSystem =
        {
          config,
          self',
          inputs',
          pkgs,
          system,
          ...
        }:
        let
          # 版本号只写在 package.json；flake 直接读，避免两处维护。
          manifest = builtins.fromJSON (builtins.readFile ./package.json);
          pnpmVersion = manifest.devEngines.packageManager.version;
          nodeVersion = manifest.engines.node;
        in
        {
          devenv.shells.default = { config, lib, ... }: {
            name = "grimoire";

            # pnpm 由 multiverse 钉在 package.json 声明的版本：
            # overlay 改写 pkgs.pnpm，languages.javascript.pnpm 的默认 package 跟着走。
            _module.args.pkgs = lib.mkForce (
              if builtins.hasAttr system inputs.nixpkgs-multiverse.legacyPackages then
                pkgs.extend (
                  inputs.nixpkgs-multiverse.lib.pinOverlay {
                    pins = {
                      pnpm = pnpmVersion;
                      nodejs-slim = nodeVersion;
                    };
                  }
                )
              else
                pkgs
            );

            languages = {
              javascript = {
                enable = true;
                nodejs.enable = true; # dsh 插件运行在 Node 24
                pnpm.enable = true; # profile 侧仍以 `dsh plugin`（自带 pnpm）为准
              };
              nix = {
                enable = true;
                lsp.enable = true;
              };
              rust = {
                enable = true;
                toolchainFile = ./rust-toolchain.toml;
              };
            };

            # 开发期与 ~/.dsh 完全隔离；目录在 .gitignore 里。
            env.DSH_HOME = "${config.devenv.root}/.dsh-dev";
          };

        };
    };
}
