# Disposable engines only; no host container daemon is required.
{
  pkgs,
  self,
  ...
}: {
  executor-docker-vm = import ./tests/executor-vm.nix {
    inherit pkgs self;
    backend = "docker";
  };
  executor-kubernetes-vm = import ./tests/executor-vm.nix {
    inherit pkgs self;
    backend = "kubernetes";
  };
  weaved-vm = import ./tests/weaved-service.nix {inherit pkgs self;};
  weaved-image-vm = import ./tests/d2-image-vm.nix {inherit pkgs self;};
  weaved-docker-vm = import ./tests/d2-image-vm.nix {
    inherit pkgs self;
    engine = "docker";
  };
}
