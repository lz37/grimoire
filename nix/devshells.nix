inputs: {
  pkgs,
  system,
  ...
}: let
  inherit
    (import ./toolchain.nix inputs {inherit pkgs system;})
    dsh
    node
    pnpm
    rustToolchainFile
    wasmBindgen
    ;
in {
  devenv.shells = {
    ${
      if system == "x86_64-linux"
      then "memory"
      else null
    } = let
      cudaPkgs = import inputs.nixpkgs {
        inherit system;
        config = {
          allowUnfree = true;
          cudaSupport = true;
        };
      };
      postgres = pkgs.postgresql_17.withPackages (extensions: [extensions.pgvector]);
      tools = with pkgs; [
        bash
        bubblewrap
        coreutils
        curl
        findutils
        git
        glibc.bin
        gnugrep
        gnused
        jq
        nix
        python313
        stdenv.cc.cc.lib
        uv
        zlib
        postgres
        cudaPkgs.llama-cpp
        dsh
        node
      ];
      closure = pkgs.closureInfo {rootPaths = tools;};
    in {
      name = "grimoire-memory";
      packages = tools;
      scripts.memory-lab.exec = ''
        exec ${pkgs.coreutils}/bin/env -i \
          PATH=${pkgs.lib.makeBinPath tools} \
          LAB_CA=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt \
          LAB_PY_LIBS=${
          pkgs.lib.makeLibraryPath [
            pkgs.stdenv.cc.cc.lib
            pkgs.zlib
          ]
        } \
          LAB_STORE_PATHS=${closure}/store-paths \
          ${pkgs.python313}/bin/python3.13 -E -s -B ./scripts/memory-lab/lab.py "$@"
      '';
    };

    ${
      if system == "x86_64-linux"
      then "infra"
      else null
    } = import ./infra/shell.nix {
      inherit pkgs;
    };

    # Plugin checks install stock dsh; the Nix host and compilers are not inputs.
    ${
      if system == "x86_64-linux"
      then "plugins"
      else null
    } = {
      name = "grimoire-plugins";
      packages = [
        node
        pnpm
        pkgs.bubblewrap
        pkgs.gnutar
        pkgs.gzip
        pkgs.postgresql_17
        pkgs.unzip
      ];
    };

    default = {config, ...}: {
      name = "grimoire";

      packages =
        (with pkgs; [
          jq
          alejandra
          deadnix
          statix
          osv-scanner
          # hk 由 nixpkgs 提供（有缓存，不再从上游 flake 源码构建）。
          hk
        ])
        ++ pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.bubblewrap
        ++ pkgs.lib.optionals (system == "x86_64-linux") (
          with pkgs; [
            binutils
            cargo-zigbuild
            curl
            glibc.bin
            patchelf
            postgresql_17
            unzip
            xz
            zig
            zip
          ]
        )
        ++ [
          wasmBindgen
          dsh
        ];

      languages = {
        pkl = {
          enable = true;
          lsp.enable = true;
        };
        javascript = {
          enable = true;
          package = node;
          nodejs.enable = true;
          pnpm = {
            enable = true;
            package = pnpm;
          };
        };
        nix = {
          enable = true;
          lsp.enable = true;
        };
        rust = {
          enable = true;
          toolchainFile = rustToolchainFile;
        };
      };

      # Pkl 包缓存：解析项目并下载所有声明的依赖。
      # 只有 manifest 比 lock 新时才 resolve，避免每次进 shell 重写被 watch 的 lock。
      enterShell =
        /*
        bash
        */
        ''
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

          if [ -e "$DEVENV_ROOT/.git" ] && [ -f "$DEVENV_ROOT/hk.pkl" ]; then
            hk install --cd "$DEVENV_ROOT" || echo "warning: hk install failed" >&2
          fi
        '';

      # 开发期与 ~/.dsh 完全隔离；目录在 .gitignore 里。
      env.DSH_HOME = "${config.devenv.root}/.dsh-dev";
    };
  };
}
