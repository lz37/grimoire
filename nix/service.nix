# NixOS service module for one weaved node instance.
#
# The module wires process, user, PATH and persistent state only. The node's
# weaved.toml stays an operator-owned runtime file: its full schema is not
# duplicated here, and neither the config nor the node identity passes through
# the Nix store.
{
  config,
  lib,
  pkgs,
  utils,
  ...
}: let
  cfg = config.services.weaved;

  isAbsolute = path: lib.hasPrefix "/" path;
  inStore = path: path == builtins.storeDir || lib.hasPrefix "${builtins.storeDir}/" path;
in {
  options.services.weaved = {
    enable = lib.mkEnableOption "the weaved node agent";

    package = lib.mkOption {
      type = lib.types.package;
      default =
        pkgs.weaved
          or (throw "services.weaved.package must be set: import the flake's nixosModules.weaved or assign services.weaved.package");
      defaultText = lib.literalExpression "pkgs.weaved";
      description = ''
        The weaved package providing `bin/weaved`. The flake's
        `nixosModules.weaved` defaults this to the matching repository build;
        importing this plain module requires the package explicitly.
      '';
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "weaved";
      description = ''
        Non-root account that runs the node and therefore owns every file and
        process action the node's Shell and filesystem tools perform. Root is
        refused. Use an existing development account with `createUser = false`
        when the node should share that account's access; that is an account
        boundary, not process isolation from the account's other files.
      '';
    };

    group = lib.mkOption {
      type = lib.types.str;
      default = "weaved";
      description = "Primary group of the service account.";
    };

    createUser = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        Declare the service user and group as system accounts. Set to false
        when `user` already exists (for example a development user); the module
        then leaves that account and its HOME untouched.
      '';
    };

    home = lib.mkOption {
      type = lib.types.str;
      default = cfg.stateDir;
      defaultText = lib.literalExpression "config.services.weaved.stateDir";
      description = ''
        HOME of the service process. It must be a directory owned by `user`,
        because the node's default working directory resolver trusts HOME only
        when it belongs to the execution user. The default is the private state
        directory. For an existing account pass its real home explicitly.
      '';
    };

    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "/var/lib/weaved";
      description = ''
        Persistent private state directory passed as `--state-dir`. It holds
        `identity.toml` (0600) and stored results; the module creates it with
        mode 0700 owned by `user`. It must not be a Nix store path.
      '';
    };

    configFile = lib.mkOption {
      type = lib.types.str;
      default = "/etc/weaved/weaved.toml";
      description = ''
        Runtime path of `weaved.toml`, passed as `--config`. The node only reads
        it, so it can be read-only to the service account. Write it on the
        target machine (or generate it at runtime); it must not point into the
        Nix store because production configuration and secrets stay out of the
        store. Its schema belongs to weaved (see docs/nodes.md).
      '';
    };

    shell = lib.mkOption {
      type = lib.types.package;
      default = pkgs.bashInteractive;
      description = ''
        Bash package exposed as `SHELL` and on the service PATH. The node's
        runtime `weaved.toml` still chooses its shell executables under
        `[shells]`; configure that file with absolute paths available on the
        target (for example `${cfg.shell}/bin/bash`). A missing or non-executable
        configured shell is advertised as unavailable by weaved, never replaced.
      '';
    };

    path = lib.mkOption {
      type = lib.types.listOf lib.types.package;
      default = with pkgs; [
        coreutils
        findutils
        gnugrep
        gnused
      ];
      defaultText = lib.literalExpression "[ coreutils findutils gnugrep gnused ]";
      description = ''
        Packages on the service PATH, inherited by node Shell commands and used
        by weaved for program lookup (including `direnv`). Add project toolchains
        or language runtimes here; the module installs no personal tools.
      '';
    };

    direnv = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = ''
        Optional direnv package added to the service PATH. The node still decides
        whether to run direnv from `[environment] direnv = true` in its runtime
        config; leave it null to keep direnv unavailable.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.user != "root";
        message = "services.weaved.user must be a non-root account.";
      }
      {
        assertion = isAbsolute cfg.configFile && !(inStore cfg.configFile);
        message = "services.weaved.configFile must be an absolute runtime path outside the Nix store.";
      }
      {
        assertion = isAbsolute cfg.stateDir && !(inStore cfg.stateDir);
        message = "services.weaved.stateDir must be an absolute runtime path outside the Nix store.";
      }
      {
        assertion = isAbsolute cfg.home;
        message = "services.weaved.home must be an absolute path.";
      }
    ];

    users.users = lib.mkIf cfg.createUser {
      ${cfg.user} = {
        isSystemUser = true;
        inherit (cfg) group home;
      };
    };

    users.groups = lib.mkIf cfg.createUser {
      ${cfg.group} = {};
    };

    systemd.tmpfiles.rules =
      [
        "d '${cfg.stateDir}' 0700 ${cfg.user} ${cfg.group} - -"
      ]
      ++ lib.optional (
        cfg.createUser && cfg.home != cfg.stateDir
      ) "d '${cfg.home}' 0700 ${cfg.user} ${cfg.group} - -";

    systemd.services.weaved = {
      description = "weaved node agent";
      wantedBy = ["multi-user.target"];
      after = ["network-online.target"];
      wants = ["network-online.target"];
      restartTriggers = [cfg.package];

      path = [cfg.shell] ++ cfg.path ++ lib.optional (cfg.direnv != null) cfg.direnv;

      environment = {
        HOME = cfg.home;
        SHELL = lib.getExe cfg.shell;
      };

      # Start limits live in the [Unit] section; putting them under [Service]
      # leaves systemd restarting forever.
      unitConfig = {
        StartLimitBurst = 3;
        StartLimitIntervalSec = 60;
      };

      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.group;
        ExecStart = utils.escapeSystemdExecArgs [
          "${cfg.package}/bin/weaved"
          "--config"
          cfg.configFile
          "--state-dir"
          cfg.stateDir
        ];
        # weaved retries transient link failures internally. A non-zero exit is
        # a startup failure (config, identity, state or endpoint), so bounded
        # restarts leave the unit failed instead of flapping forever. A refused
        # node key closes terminally with success, leaving the unit inactive until
        # the operator fixes trust and starts it again.
        Restart = "on-failure";
        RestartSec = 5;
        TimeoutStopSec = 30;
      };
    };
  };
}
