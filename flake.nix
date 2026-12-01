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
    # hk 自带 flake，直接用它的 packages.hk（从源码构建）。
    # 跟随根 nixpkgs：hk 自己锁的 nixpkgs 太旧，rustc 不满足 MSRV。
    hk = {
      url = "github:jdx/hk/v2.8.1";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # 保持上游依赖锁定以命中其 Cachix；不要 follows 根 nixpkgs。
    deepseek-harness.url = "github:moraxyc/deepseek-harness.nix/90b9616d8f1488a95a060e1469260ea4501707ae";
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
    ];
    extra-substituters = [
      "https://devenv.cachix.org"
      "https://deepseek-harness-nix.cachix.org"
    ];
  };

  outputs = inputs @ {flake-parts, ...}:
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

      perSystem = {
        pkgs,
        system,
        ...
      }: let
        # JS 工具链的版本只写在 package.json。
        manifest = builtins.fromJSON (builtins.readFile ./package.json);
        pnpmVersion = manifest.devEngines.packageManager.version;
        nodeVersion = manifest.engines.node;
        cargoManifest = builtins.fromTOML (builtins.readFile ./Cargo.toml);
        wasmBindgenVersion = pkgs.lib.removePrefix "=" cargoManifest.workspace.dependencies.wasm-bindgen;
      in {
        devenv.shells.default = {
          config,
          lib,
          ...
        }: {
          name = "grimoire";

          packages =
            (with pkgs; [
              jq
              bubblewrap
              alejandra
              deadnix
              statix
              osv-scanner
            ])
            ++ [
              (inputs.nixpkgs-multiverse.multiverse.${system}.version "wasm-bindgen-cli" wasmBindgenVersion)
              inputs.deepseek-harness.packages.${system}.dsh
            ]
            ++ lib.optional (builtins.hasAttr system inputs.hk.packages) (
              inputs.hk.packages.${system}.hk.overrideAttrs (_: {
                # 上游测试依赖真实 git/网络，Nix sandbox 里会挂；只取二进制。
                doCheck = false;
              })
            );

          # pnpm 由 multiverse 钉在 package.json 声明的版本：
          # overlay 改写 pkgs.pnpm，languages.javascript.pnpm 的默认 package 跟着走。
          _module.args.pkgs = lib.mkForce (
            if builtins.hasAttr system inputs.nixpkgs-multiverse.legacyPackages
            then
              pkgs.extend (
                inputs.nixpkgs-multiverse.lib.pinOverlay {
                  pins = {
                    pnpm = pnpmVersion;
                    nodejs-slim = nodeVersion;
                  };
                }
              )
            else pkgs
          );

          languages = {
            pkl = {
              enable = true;
              lsp.enable = true;
            };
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

          # Pkl 包缓存：解析项目并下载所有声明的依赖。
          # 只有 manifest 比 lock 新时才 resolve，避免每次进 shell 重写被 watch 的 lock。
          enterShell = ''
            if [ -f PklProject ]; then
              if [ ! -f PklProject.deps.json ] || [ PklProject -nt PklProject.deps.json ]; then
                pkl project resolve >/dev/null || echo "warning: pkl project resolve failed" >&2
              fi
              if [ -f PklProject.deps.json ]; then
                jq -r '.resolvedDependencies[].uri' PklProject.deps.json \
                  | sed 's#^projectpackage://#package://#' \
                  | xargs -r pkl download-package >/dev/null \
                  || echo "warning: failed to warm Pkl package cache" >&2
              fi
            fi
          '';

          # 开发期与 ~/.dsh 完全隔离；目录在 .gitignore 里。
          env.DSH_HOME = "${config.devenv.root}/.dsh-dev";
        };
      };
    };
}
