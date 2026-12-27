# Moraxyc #1089: tsrs ships a glibc executable with an FHS interpreter.
# Drop this override once the upstream workspace patches it before build:official.
packages: let
  inherit (packages) dsh dsh-workspace;
  inherit (dsh-workspace) stdenv;
  workspace = dsh-workspace.overrideAttrs (old: {
    preBuild =
      (old.preBuild or "")
      + ''
        patchelf --set-interpreter ${stdenv.cc.bintools.dynamicLinker} \
          --set-rpath ${stdenv.cc.cc.lib}/lib \
          node_modules/tsrs/../@tsrs/linux-${stdenv.hostPlatform.node.arch}-gnu/tsrs
      '';
  });
in
  if stdenv.hostPlatform.isLinux && dsh.version == "0.4.0-rc.1"
  then dsh.override {runtime = dsh.runtime.override {dsh-workspace = workspace;};}
  else dsh
