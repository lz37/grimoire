{
  pkgs,
  nix2container,
  kernel,
  name ? "grimoire-kernel",
}: let
  uid = 10001;
  gid = 10001;
  root = pkgs.runCommand "${name}-image-root" {} ''
    mkdir -p "$out/etc" "$out/tmp"
    echo 'grimoire:x:${toString uid}:${toString gid}:Familiar Kernel:/tmp:/sbin/nologin' > "$out/etc/passwd"
    echo 'grimoire:x:${toString gid}:' > "$out/etc/group"
  '';
in
  nix2container.buildImage {
    inherit name;
    # The kernel output lands at /bin/familiar-kernel; its Nix closure
    # supplies the loader and shared libraries inside the image.
    copyToRoot = [
      root
      kernel
    ];
    perms = [
      {
        path = root;
        regex = "/tmp$";
        mode = "1777";
      }
    ];
    config = {
      User = "${toString uid}:${toString gid}";
      WorkingDir = "/tmp";
      Entrypoint = ["/bin/familiar-kernel"];
      Cmd = [];
      Env = ["LANG=C.UTF-8"];
    };
    meta.description = "OCI image of the unprivileged Familiar Kernel stdio executor";
  }
