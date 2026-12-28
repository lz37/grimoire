# Both VM tests use the flake's own module and package outputs.
{
  pkgs,
  self,
  ...
}: {
  weaved-vm = import ./tests/weaved-service.nix {inherit pkgs self;};
  weaved-image-vm = import ./tests/d2-image-vm.nix {inherit pkgs self;};
}
