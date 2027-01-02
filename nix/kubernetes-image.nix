pkgs: {
  name = "grimoire-kubernetes";
  extraRuntimeInputs = [pkgs.kubectl];
  description = "OCI image of the Grimoire controller with the kubectl CLI";
}
