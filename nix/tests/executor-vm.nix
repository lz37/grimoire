# A dedicated engine and a packaged controller. No host socket, kubeconfig,
# image registry, checkout, development PATH or real model is available here.
{
  pkgs,
  self,
  backend,
}: let
  inherit (pkgs) lib;
  packages = self.packages.${pkgs.stdenv.hostPlatform.system};
  docker = backend == "docker";
  image = packages.grimoire-kernel-image;
  controller = packages."grimoire-controller-${backend}";
  variant = packages."grimoire-image-${backend}";
  copy = "${image.copyTo}/bin/copy-to";
  ref = image.imageRefUnsafe;
  variantCopy = "${variant.copyTo}/bin/copy-to";
  variantRef = variant.imageRefUnsafe;
  variantPort = 43122;
  providerRows = port: displayName: [
    {
      id = "llm-pi-ai";
      config.providers.local = {
        inherit displayName;
        api = "openai-completions";
        baseURL = "http://10.89.50.1:${toString port}/v1";
        apiKeyEnv = "DSH_LOCAL_API_KEY";
        compat = {
          supportsUsageInStreaming = false;
          maxTokensField = "max_tokens";
        };
        models = [
          {
            id = "grimoire-smoke";
            name = "VM smoke";
            contextWindow = 32768;
            maxTokens = 2048;
            input = ["text"];
          }
        ];
      };
    }
    {
      id = "agent-default-model";
      config = {
        provider = "local";
        model = "grimoire-smoke";
      };
    }
    {
      id = "auxiliary-model-session-title";
      config.model = "primary";
    }
  ];
  # Test the independently packaged Scribe profile on the Kubernetes arm.
  mode =
    if docker
    then "headless"
    else "scribe-headless";
  storage = lib.optionals (!docker) [
    {
      id = "dsh-scribe";
      config = {
        deployment = "external-test";
        kv = true;
        sessions = true;
        redisUrlEnv = "SCRIBE_REDIS_URL";
      };
    }
    {
      id = "session-persistence-jsonl";
      disabled = true;
    }
    {
      id = "storage-domain";
      config = {
        backend = "json";
        routes = {
          grimoire_agents = "scribe";
          grimoire_releases = "scribe";
          grimoire_files = "scribe";
        };
      };
    }
  ];
  kernelLimits = {
    enabled = true;
    isolation = "stdio";
    startupTimeoutMs = 60000;
    memoryMiB = 256;
    totalMiB = 2048;
    timeoutMs = 120000;
    concurrency = 16;
  };
  codeMode =
    kernelLimits
    // {
      inherit backend;
      deployment = "external-test";
      ${backend} =
        {
          image = ref;
        }
        // (
          if docker
          then {host = "unix:///run/docker.sock";}
          else {
            kubeconfig = "/run/familiar/client.json";
            context = "executor";
            namespace = "familiar";
          }
        );
    };
  patch = pkgs.writeText "executor.patch.yml" (
    builtins.toJSON (
      [
        {
          id = "dsh-grimoire";
          config = {
            trusted = [];
            inherit codeMode;
          };
        }
      ]
      ++ storage
      ++ providerRows 43120 "Disposable VM provider"
    )
  );
  mkVariantPatch = name: variantCodeMode:
    pkgs.writeText name (
      builtins.toJSON (
        [
          {
            id = "dsh-grimoire";
            config = {
              trusted = [];
              codeMode = variantCodeMode;
            };
          }
        ]
        ++ providerRows variantPort "Packaged variant image provider"
      )
    );
  variantPatch = mkVariantPatch "executor-variant.patch.yml" codeMode;
  variantRefusalPatch = mkVariantPatch "executor-variant-refusal.patch.yml" (
    codeMode
    // {
      ${backend} =
        codeMode.${backend}
        // (
          if docker
          then {host = "unix:///run/grimoire-unavailable.sock";}
          else {namespace = "other";}
        );
    }
  );
  # Only the variant's job_kill needs arguments supplied after its barrier.
  provider = pkgs.runCommand "executor-provider.py" {} ''
    substitute ${./executor-provider.py} "$out" \
      --replace-fail '            args = step.get("args", {})' \
        '            args = step.get("args", {})
                if "args_file" in step:
                    with open(step["args_file"], encoding="utf-8") as handle:
                        args = json.load(handle)'
  '';
  localPatch = pkgs.writeText "executor-local.patch.yml" (
    builtins.toJSON (
      [
        {
          id = "dsh-grimoire";
          config = {
            trusted = [];
            codeMode =
              kernelLimits
              // {
                backend = "local";
              };
          };
        }
      ]
      ++ providerRows 43121 "Disposable local VM provider"
    )
  );
  # A fresh activation has no session marker and creates a session. The driver
  # writes the id after the first run so a later activation resumes that same
  # durable session with the same DSH_HOME and namespace.
  operatorEntry = pkgs.writeShellScript "grimoire-operator-entry" ''
    if [ -s "$DSH_HOME/.session-id" ]; then
      exec ${lib.getExe controller} ${mode} --json \
        --session-id "$(${pkgs.coreutils}/bin/cat "$DSH_HOME/.session-id")" executor-proof-resume
    fi
    exec ${lib.getExe controller} ${mode} --json executor-proof
  '';
in
  pkgs.testers.nixosTest {
    name = "grimoire-executor-${backend}";
    nodes.machine = {
      virtualisation = {
        memorySize =
          if docker
          then 3072
          else 5120;
        cores = 4;
        diskSize = 10240;
        docker.enable = docker;
      };
      services.k3s = lib.mkIf (!docker) {
        enable = true;
        role = "server";
        images = [pkgs.k3s.airgap-images];
        extraFlags = [
          "--disable=traefik,servicelb,metrics-server"
          "--write-kubeconfig-mode=600"
        ];
      };
      services.postgresql = lib.mkIf (!docker) {
        enable = true;
        package = pkgs.postgresql_17;
        ensureDatabases = ["operator"];
        ensureUsers = [
          {
            name = "operator";
            ensureDBOwnership = true;
          }
        ];
      };
      environment.systemPackages = [
        pkgs.jq
        pkgs.python3
        pkgs.kubectl
        pkgs.valkey
      ];
      environment.etc."executor-provider.py".source = provider;
      users.groups.operator = {};
      users.users.operator = {
        isSystemUser = true;
        group = "operator";
        extraGroups = lib.optional docker "docker";
      };
      systemd.services = {
        history-cache = lib.mkIf (!docker) {
          serviceConfig = {
            DynamicUser = true;
            ExecStart = "${pkgs.valkey}/bin/valkey-server --bind 127.0.0.1 --save '' --appendonly no";
          };
        };
        operator = {
          serviceConfig = {
            User = "operator";
            StateDirectory = "operator";
            ExecStart = "${operatorEntry}";
          };
          environment =
            {
              DSH_HOME = "/var/lib/operator";
              GRIMOIRE_CONFIG = "${patch}";
              DSH_LOCAL_API_KEY = "vm-only";
            }
            // lib.optionalAttrs (!docker) {
              SCRIBE_POSTGRES_URL = "postgresql://operator@localhost/operator?host=/run/postgresql";
              SCRIBE_REDIS_URL = "redis://127.0.0.1:6379/0";
            };
        };
        # A second activation on the same state directory must fail the state lock.
        operator-second = {
          serviceConfig = {
            Type = "oneshot";
            User = "operator";
            ExecStart = "${lib.getExe controller} headless --json executor-second";
          };
          environment = {
            DSH_HOME = "/var/lib/operator";
            GRIMOIRE_CONFIG = "${patch}";
            DSH_LOCAL_API_KEY = "vm-only";
          };
        };
        operator-local = {
          serviceConfig = {
            User = "operator";
            StateDirectory = "operator-local";
            ExecStart = "${lib.getExe controller} headless --json executor-local";
          };
          environment = {
            DSH_HOME = "/var/lib/operator-local";
            GRIMOIRE_CONFIG = "${localPatch}";
            DSH_LOCAL_API_KEY = "vm-local";
          };
        };
      };
    };
    testScript =
      ''
        backend = "${backend}"
        image_ref = "${ref}"
        variant_ref = "${variantRef}"
        variant_port = ${toString variantPort}
        variant_patch = "${variantPatch}"
        variant_refusal_patch = "${variantRefusalPatch}"
        machine.wait_for_unit("multi-user.target")
        machine.succeed("ip address add 10.89.50.1/32 dev lo")
        machine.succeed("${copy} docker-archive:/tmp/kernel.tar:${ref}")
        machine.succeed("${variantCopy} docker-archive:/tmp/controller.tar:${variantRef}")
      ''
      + builtins.readFile ./executor.py
      + lib.optionalString (!docker) (
        import ./joint.nix {
          inherit
            pkgs
            self
            controller
            codeMode
            ;
        }
      )
      + builtins.readFile ./executor-variant.py;
  }
