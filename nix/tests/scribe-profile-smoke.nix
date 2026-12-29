# Preserve the upstream readiness check for every managed profile. Scribe
# profiles additionally need an operator patch and a live store at check time.
{
  pkgs,
  smoke,
}: let
  postgres = pkgs.postgresql_17;
  patch = pkgs.writeText "scribe-smoke.yml" ''
    - id: dsh-scribe
      config: { deployment: package-check, kv: true, sessions: true }
    - id: session-persistence-jsonl
      disabled: true
    - id: storage-domain
      config:
        backend: json
        routes: { grimoire_agents: scribe, grimoire_files: scribe, grimoire_releases: scribe }
  '';
in
  pkgs.writeShellApplication {
    name = "dsh-profile-smoke";
    runtimeInputs = [
      postgres
      pkgs.coreutils
    ];
    text = ''
      smoke=${pkgs.lib.getExe smoke}
      args=()
      while (( $# )); do
        if [[ $1 == nix-dsh-scribe || $1 == nix-dsh-scribe-headless ]]; then
          args+=("$1" "$2" -- --patch ${patch})
          shift 2
          if [[ ''${1:-} == -- ]]; then shift; fi
          dir=$(mktemp -d "$TMPDIR/pg.XXXXXXXX")
          initdb -D "$dir/data" --encoding=UTF8 --locale=C -U postgres --auth-local=trust --auth-host=reject >/dev/null
          pg_ctl -D "$dir/data" -o "-k $dir -c listen_addresses=" -l "$dir/log" -w start
          trap 'pg_ctl -D "$dir/data" -m fast -w stop' EXIT
          export SCRIBE_POSTGRES_URL="postgresql://postgres@localhost/postgres?host=$dir"
          "$smoke" "''${args[@]}" "$@"
          exit
        fi
        args+=("$1")
        shift
      done
      exec "$smoke" "''${args[@]}"
    '';
  }
