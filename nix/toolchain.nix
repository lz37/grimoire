inputs: {
  pkgs,
  system,
}: let
  manifest = builtins.fromJSON (builtins.readFile ../package.json);
  cargoManifest = builtins.fromTOML (builtins.readFile ../Cargo.toml);
  nodeVersion = manifest.engines.node;
  wasmBindgenVersion = pkgs.lib.removePrefix "=" cargoManifest.workspace.dependencies.wasm-bindgen;

  # Reuse the locked nixpkgs if it supplies the exact release.
  pinned = package: version:
    if package.version == version
    then package
    else inputs.nixpkgs-multiverse.multiverse.${system}.version package.pname version;
  node = pinned pkgs."nodejs-slim_${pkgs.lib.versions.major nodeVersion}" nodeVersion;
in {
  inherit node;
  dsh = import ./dsh.nix inputs.deepseek-harness.packages.${system};
  pnpm = (pinned pkgs.pnpm manifest.devEngines.packageManager.version).override {
    nodejs-slim = node;
  };
  wasmBindgen = pinned pkgs.wasm-bindgen-cli wasmBindgenVersion;
  rustToolchainFile = ../rust-toolchain.toml;
}
