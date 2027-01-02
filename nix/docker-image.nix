pkgs: {
  name = "grimoire-docker";
  extraRuntimeInputs = [pkgs.docker-client];
  description = "OCI image of the Grimoire controller with the Docker CLI";
}
