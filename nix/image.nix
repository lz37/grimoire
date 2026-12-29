{
  pkgs,
  nix2container,
  controller,
  notices,
  name ? "grimoire",
  description ? "OCI image of the standalone Grimoire controller",
}: let
  source = "https://github.com/lz37/grimoire";
  uid = 10001;
  gid = 10001;
  state = "/var/lib/grimoire";
  root = pkgs.runCommand "${name}-image-root" {} ''
    mkdir -p "$out/etc/grimoire" "$out/bin" "$out${state}" "$out/tmp"
    mkdir -p "$out/usr/share/licenses"
    cp -R ${notices}/. "$out/usr/share/licenses/grimoire"
    install -m 0444 ${../scripts/portable/licenses/hindsight.txt} "$out/usr/share/licenses/hindsight-client.txt"
    echo 'grimoire:x:${toString uid}:${toString gid}:Grimoire:${state}:/bin/sh' > "$out/etc/passwd"
    echo 'grimoire:x:${toString gid}:' > "$out/etc/group"
    ln -s ${pkgs.bash}/bin/bash "$out/bin/bash"
    ln -s ${pkgs.bash}/bin/sh "$out/bin/sh"
  '';
in
  nix2container.buildImage {
    inherit name;
    copyToRoot = root;
    perms = [
      {
        path = root;
        regex = "${state}$";
        mode = "0700";
        inherit uid gid;
      }
      {
        path = root;
        regex = "/tmp$";
        mode = "1777";
      }
    ];
    config = {
      User = "${toString uid}:${toString gid}";
      WorkingDir = state;
      Entrypoint = [
        "${pkgs.tini}/bin/tini"
        "-g"
        "--"
        "${pkgs.lib.getExe controller}"
      ];
      Cmd = [
        "web"
        "--port"
        "3000"
      ];
      Labels = {
        "org.opencontainers.image.source" = source;
        "org.opencontainers.image.title" = name;
        "org.opencontainers.image.description" = description;
      };
      Env = [
        "DSH_HOME=${state}"
        "HOME=${state}"
        "TMPDIR=/tmp"
        "GRIMOIRE_KERNEL_ISOLATION=stdio"
        "LANG=C.UTF-8"
        "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      ];
      ExposedPorts."3000/tcp" = {};
      Volumes.${state} = {};
    };
    meta.description = description;
  }
