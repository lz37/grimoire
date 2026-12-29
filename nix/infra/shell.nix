{pkgs}: let
  infra = import ./default.nix {inherit pkgs;};
in {
  name = "grimoire-infra";

  # Entering this shell never creates or starts databases, containers, or
  # clusters. Only the explicit `infra` CLI does that.
  packages = infra.tools;

  scripts.infra.exec = ''
    exec ${infra.cli}/bin/infra "$@"
  '';
}
