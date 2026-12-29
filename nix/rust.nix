{
  inputs,
  pkgs,
  rustToolchainFile,
}: let
  inherit (pkgs.lib) fileset;
  inherit ((builtins.fromTOML (builtins.readFile rustToolchainFile)).toolchain) channel;
  rustPkgs = pkgs.extend inputs.rust-overlay.overlays.default;
  toolchain = targets:
    rustPkgs.rust-bin.fromRustupToolchain {
      inherit channel targets;
      profile = "minimal";
    };
  rustNative = toolchain [];
  rustWasm = toolchain ["wasm32-unknown-unknown"];
  rustPlatform = pkgs.makeRustPlatform {
    cargo = rustNative;
    rustc = rustNative;
  };
  cargoDeps = rustPlatform.importCargoLock {lockFile = ../Cargo.lock;};
  rustFiles = fileset.unions [
    ../Cargo.toml
    ../Cargo.lock
    ../LICENSE
    ../crates
  ];
  mkBinary = name: let
    manifest = builtins.fromTOML (builtins.readFile (../crates + "/${name}/Cargo.toml"));
  in
    rustPlatform.buildRustPackage {
      pname = name;
      inherit (manifest.package) version;
      src = fileset.toSource {
        root = ../.;
        fileset = rustFiles;
      };
      inherit cargoDeps;
      cargoBuildFlags = [
        "--package"
        name
        "--bin"
        name
      ];
      auditable = false;
      doCheck = false;
      meta = {
        inherit (manifest.package) description;
        mainProgram = name;
      };
    };
in {
  inherit
    cargoDeps
    rustFiles
    rustNative
    rustWasm
    ;
  inherit (rustPlatform) cargoSetupHook;
  familiarKernel = mkBinary "familiar-kernel";
  weaved = mkBinary "weaved";
}
