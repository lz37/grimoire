# The same scripted workload as e2e:mode. Only the driver sees fixtures;
# the profile loads the built bundles, never a workspace plugin or debug node.
{
  pkgs,
  self,
  controller,
  codeMode,
}: let
  inherit (pkgs) lib;
  system = pkgs.stdenv.hostPlatform.system;
  tools = import ../toolchain.nix self.inputs {inherit pkgs system;};
  suite = pkgs.runCommand "joint-scenario" {} ''
    mkdir -p "$out/e2e/node_modules" "$out/conformance" "$out/packages"
    for package in arcanist sigil; do
      ln -s "${controller.plugin}/lib/node_modules/$package" "$out/e2e/node_modules/$package"
    done
    cp -r ${../../e2e/src} "$out/e2e/src"
    cp ${../../e2e/package.json} "$out/e2e/package.json"
    ln -s ${../../e2e/fixtures} "$out/e2e/fixtures"
    ln -s ${../../conformance/tools} "$out/conformance/tools"
    ln -s ${controller.plugin}/lib/node_modules/dsh-grimoire "$out/packages/dsh-grimoire"
    ln -s ${controller.scribe}/lib/node_modules/dsh-scribe "$out/packages/dsh-scribe"
  '';
  settings = pkgs.writeText "joint-kernels.json" (
    builtins.toJSON (codeMode // {deployment = "joint-test";})
  );
  run = pkgs.writeShellScript "run-joint" ''
    set -euo pipefail
    export PATH=${
      lib.makeBinPath [
        tools.node
        pkgs.bash
        pkgs.coreutils
        pkgs.gnugrep
        pkgs.gnused
        pkgs.kubectl
        pkgs.jq
        pkgs.postgresql_17
      ]
    }:$PATH
    export HOME=/var/lib/joint
    cd "$HOME"
    export GRIMOIRE_E2E_OUT="$HOME/results" GRIMOIRE_E2E_RUN_ID="$1"
    export DSH_BIN=${lib.getExe tools.dsh} WEAVED_BIN=${lib.getExe self.packages.${system}.weaved}
    export E2E_BASH=${pkgs.bash}/bin/bash E2E_JOINT_SETTINGS=${settings} E2E_JOINT_STORAGE=scribe
    export SCRIBE_POSTGRES_URL='postgresql://operator@localhost/operator?host=/run/postgresql'
    if [[ $1 == cached ]]; then export SCRIBE_REDIS_URL=redis://127.0.0.1:6379/0; fi
    logs="$GRIMOIRE_E2E_OUT/mode/$1/s21-joint"
    node ${suite}/e2e/src/bin/mode.ts s21-joint || {
      tail -n 25 "$logs"/{dsh,provider}.stderr.log
      exit 1
    }
    deployment=$(jq -er 'select(.kernelBackend=="kubernetes" and .storage=="scribe") | .deployment' "$logs/joint-meta.json")
    psql -XAt -v ON_ERROR_STOP=1 -v deployment="$deployment" <<'SQL' | grep -qx t
    SELECT count(*) >= 4 FROM dsh_scribe.sessions
    WHERE deployment = :'deployment' AND event_count > 0;
    SQL
  '';
in ''
  machine.succeed("install -d -m 0700 -o operator /var/lib/joint")
  for arm in ("cached", "uncached"):
      machine.succeed(f"systemctl {'start' if arm == 'cached' else 'stop'} history-cache")
      if arm == "cached":
          machine.wait_until_succeeds("valkey-cli ping | grep -qx PONG")
      unit = f"joint-{arm}"
      machine.succeed(f"systemd-run -u {unit} --uid=operator --remain-after-exit ${run} {arm}")
      def observed(last):
          if 'Running' in machine.succeed(f"{ns} get pods -l grimoire.deployment=joint-test"):
              return True
          if last or machine.execute(f"systemctl show {unit} -p SubState --value | grep -qx running")[0] != 0:
              raise AssertionError(machine.succeed(f"journalctl -u {unit} -o cat"))
          return False
      retry(observed, timeout_seconds=90)
      machine.wait_until_succeeds(f"! systemctl is-active -q {unit} || systemctl show {unit} -p SubState --value | grep -qx exited", timeout=120)
      print(machine.succeed(f"journalctl -u {unit} -o cat"))
      machine.succeed(f"systemctl is-active -q {unit}")
      machine.wait_until_succeeds(f"test -z \"$({ns} get pods -l grimoire.deployment=joint-test -o name)\"", timeout=30)
''
