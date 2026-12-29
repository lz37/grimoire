{pkgs}: let
  tools = with pkgs; [
    bash
    coreutils
    findutils
    gawk
    gnugrep
    gnused
    iproute2
    jq
    kubectl
    k3d
    openssl
    postgresql_17
    podman
    procps
    rootlesskit
    util-linux
    valkey
    docker
  ];
  binPath = pkgs.lib.makeBinPath tools;
  scripts = pkgs.runCommand "grimoire-infra-scripts" {} ''
    mkdir -p "$out/libexec"
    cp -R ${../../scripts/infra}/. "$out/libexec/"
    chmod -R u+w "$out/libexec"
  '';
  cli = pkgs.writeShellScriptBin "infra" ''
    export PATH="${binPath}''${PATH:+:$PATH}"
    export SSL_CERT_FILE="${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
    exec ${pkgs.bash}/bin/bash ${scripts}/libexec/cli.sh "$@"
  '';
in {
  inherit cli scripts tools;
}
