# Joint D2 acceptance: a NixOS services.weaved node and the final OCI
# grimoire-image controller in one disposable VM.
#
# The node runs as the native module service with its runtime config outside
# the store; the controller runs from the loaded image in a dedicated engine on a
# private bridge network. The scripted model is an external fixture in the VM,
# not part of the image; the image sees only its read-only patch and its
# writable state volume. No repository path, dev shell, host credential or real
# data is mounted into the container.
{
  pkgs,
  self,
  engine ? "podman",
  ...
}: let
  system = pkgs.stdenv.hostPlatform.system;
  weaved = self.packages.${system}.weaved;
  image = self.packages.${system}.grimoire-image;
  bash = "${pkgs.bashInteractive}/bin/bash";
  python = "${pkgs.python3}/bin/python3";
  copyTo = "${image.copyTo}/bin/copy-to";
  imageRef = image.imageRefUnsafe;
  bwrapBinary = "${self.packages.${system}.grimoire-controller.passthru.bubblewrap}/bin/bwrap";
in
  pkgs.testers.nixosTest {
    name = "grimoire-d2-${engine}";

    nodes.machine = {...}: {
      imports = [self.nixosModules.weaved];
      virtualisation = {
        memorySize = 3072;
        diskSize = 8192;
        ${engine}.enable = true;
      };

      # The model fixture listens only on the private bridge gateway; open only
      # that port on the disposable test VM.
      networking.firewall.allowedTCPPorts = [43120];

      services.weaved = {
        enable = true;
        package = weaved;
        configFile = "/run/weaved/weaved.toml";
        stateDir = "/var/lib/weaved";
      };

      environment.systemPackages = with pkgs; [
        image.copyTo
        python3
        jq
        gzip
      ];
      environment.etc."d2-provider.py".source = ./d2-provider.py;
      systemd.tmpfiles.rules = [
        "d /srv/weaved-project 0755 weaved weaved - -"
      ];
    };

    testScript = ''
      import base64
      import json
      import os
      import re
      import time

      BASH = "${bash}"
      PYTHON = "${python}"
      COPY_TO = "${copyTo}"
      IMAGE_REF = "${imageRef}"
      BWRAP = "${bwrapBinary}"
      PROVIDER = "/etc/d2-provider.py"
      STATE = "/tmp/d2-state"
      EMPTY_STATE = "/tmp/d2-state-empty"
      CANDIDATE_STATE = "/tmp/d2-state-candidate"
      JOURNEY_STATE = "/tmp/d2-state-journey"
      WEB_PROBE = r"""
      import http.cookiejar
      import json
      import re
      import sys
      import urllib.error
      import urllib.parse
      import urllib.request

      def fail(message):
          raise SystemExit("d2 web probe: " + message)

      def read_entry(path):
          try:
              text = open(path, encoding="utf-8").read()
          except OSError as error:
              fail("cannot read controller output: " + type(error).__name__)
          urls = [url for url in re.findall(r"dsh web: (http://\S+)", text) if "token=" in url]
          if len(urls) != 1:
              fail("expected one web entry URL")
          return urls[0]

      def fetch(opener, url, label):
          try:
              response = opener.open(url, timeout=30)
          except Exception as error:
              fail(label + " request failed: " + type(error).__name__)
          with response:
              status = response.status
              content_type = response.headers.get("content-type", "")
              body = response.read()
          if status != 200:
              fail(label + " returned " + str(status))
          return content_type, body

      entry = read_entry(sys.argv[1])
      parsed = urllib.parse.urlsplit(entry)
      if (
          parsed.scheme != "http"
          or parsed.hostname != "10.89.50.2"
          or parsed.port != 3000
          or parsed.path != "/"
      ):
          fail("unexpected web entry origin")
      tokens = urllib.parse.parse_qs(parsed.query).get("token", [])
      if len(tokens) != 1 or not tokens[0]:
          fail("web entry URL has no single token")
      base = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, "/", "", ""))
      try:
          urllib.request.urlopen(base, timeout=30)
          fail("web index was served without authentication")
      except urllib.error.HTTPError as error:
          if error.code != 401:
              fail("unauthenticated index returned " + str(error.code))
      except Exception as error:
          fail("unauthenticated index request failed: " + type(error).__name__)

      jar = http.cookiejar.CookieJar()
      opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
      try:
          response = opener.open(entry, timeout=30)
      except Exception as error:
          fail("authenticated index request failed: " + type(error).__name__)
      with response:
          status = response.status
          content_type = response.headers.get("content-type", "")
          final_url = response.geturl()
          html = response.read().decode("utf-8")
      if status != 200 or not content_type.startswith("text/html"):
          fail("index response is not HTML: " + str(status))
      final = urllib.parse.urlsplit(final_url)
      if final.query or final.path != "/" or len(jar) == 0:
          fail("index exchange did not establish a clean session")
      if '<div id="root"></div>' not in html or 'globalThis["__DSH_BOOT__"]' not in html:
          fail("served HTML lacks the packaged app shell")
      srcs = re.findall(r'<script\b[^>]*\bsrc="([^"]+)"', html, re.IGNORECASE)
      app_srcs = [src for src in srcs if "/assets/" in src and src.endswith(".js")]
      if not app_srcs:
          fail("served HTML has no app bundle script")
      app_url = urllib.parse.urljoin(final_url, app_srcs[0])
      boot_match = re.search(
          r'globalThis\["__DSH_BOOT__"\]\s*=\s*(\{.*?\})</script>', html, re.DOTALL
      )
      if boot_match is None:
          fail("served HTML has no boot graph")
      try:
          boot = json.loads(boot_match.group(1))
      except Exception as error:
          fail("invalid boot graph: " + type(error).__name__)
      entries = boot.get("entries") if isinstance(boot, dict) else None
      if not isinstance(entries, list):
          fail("boot graph has no entries")
      grimoire = [
          item
          for item in entries
          if isinstance(item, dict)
          and item.get("id") == "dsh-grimoire"
          and isinstance(item.get("url"), str)
      ]
      if len(grimoire) != 1:
          fail("served boot graph lacks the Grimoire client entry")
      plugin_url = urllib.parse.urljoin(final_url, grimoire[0]["url"])

      app_type, app_js = fetch(opener, app_url, "app bundle")
      if not app_type.startswith("text/javascript"):
          fail("app bundle is not JavaScript: " + app_type)
      if len(app_js) < 65536 or b"__DSH_BOOT__" not in app_js or b"__ModuleLoader__" not in app_js:
          fail("app bundle lacks the packaged module loader")
      plugin_type, plugin_js = fetch(opener, plugin_url, "Grimoire client bundle")
      if not plugin_type.startswith("text/javascript"):
          fail("Grimoire client bundle is not JavaScript: " + plugin_type)
      if (
          len(plugin_js) < 1024
          or b"window.__ModuleLoader__.load" not in plugin_js
          or b'id: "dsh-grimoire"' not in plugin_js
      ):
          fail("Grimoire client bundle lacks its registration")
      print(
          json.dumps(
              {
                  "auth_status": 401,
                  "html_status": 200,
                  "html_bytes": len(html),
                  "app_js_status": 200,
                  "app_js_bytes": len(app_js),
                  "plugin_js_status": 200,
                  "plugin_js_bytes": len(plugin_js),
              }
          )
      )
      """

      def put(node, path, text, mode=None):
          data = base64.b64encode(text.encode("utf-8")).decode("ascii")
          parent = os.path.dirname(path)
          if parent:
              # Never reset an existing parent (notably /tmp) to a mode that
              # removes write access for the non-root node's command socket.
              node.succeed(f"mkdir -p '{parent}'")
          node.succeed(f"printf %s '{data}' | base64 -d > {path}")
          if mode is not None:
              node.succeed(f"chmod {mode} {path}")

      def make_state(path, seed=None):
          machine.succeed(f"rm -rf {path}")
          machine.succeed(f"install -d -m 0700 {path}")
          if seed is not None:
              machine.succeed(f"cp -a {seed}/. {path}/")
          machine.succeed(f"chown -R 10001:10001 {path}")
          machine.succeed(f"chmod 0700 {path}")

      def state_hash(path):
          return machine.succeed(
              f"find {path} -type f -print0 | sort -z | xargs -0 -r sha256sum"
          )

      def node_config():
          return (
              'name = "vm-node"\n'
              'sigil = "ws://10.89.50.2:3000/sigil"\n'
              'description = "D2 NixOS node"\n'
              'global_shell = true\n'
              '\n'
              '[shells]\n'
              f'bash = "{BASH}"\n'
          )

      def patch_text(trusted_key=None, bad_key=False, host_row=True, code_mode=None):
          if bad_key:
              trusted = '      - name: vm-node\n        key: "ed25519:not-a-valid-key"\n'
          elif trusted_key is None:
              trusted = ""
          else:
              trusted = f'      - name: vm-node\n        key: "{trusted_key}"\n'
          if trusted == "":
              trusted_block = "    trusted: []\n"
          else:
              trusted_block = "    trusted:\n" + trusted
          host_block = (
              "- id: host-webserver\n"
              "  config:\n"
              "    host: 10.89.50.2\n"
              "    port: 3000\n"
              if host_row
              else ""
          )
          return (
              host_block
              + "- id: dsh-grimoire\n"
              "  config:\n"
              + trusted_block
              + (f"    codeMode: {{ enabled: {json.dumps(code_mode)}, isolation: namespace }}\n" if code_mode is not None else "")
              + "    lsp:\n"
              "      configHints: false\n"
              "- id: llm-pi-ai\n"
              "  config:\n"
              "    providers:\n"
              "      local:\n"
              "        displayName: D2 loopback stub\n"
              "        api: openai-completions\n"
              "        baseURL: http://10.89.50.1:43120/v1\n"
              "        apiKeyEnv: DSH_LOCAL_API_KEY\n"
              "        compat:\n"
              "          supportsUsageInStreaming: false\n"
              "          maxTokensField: max_tokens\n"
              "        models:\n"
              "          - id: grimoire-smoke\n"
              "            name: D2 smoke\n"
              "            contextWindow: 32768\n"
              "            maxTokens: 2048\n"
              "            input: [text]\n"
              "- id: agent-default-model\n"
              "  config:\n"
              "    provider: local\n"
              "    model: grimoire-smoke\n"
              "- id: auxiliary-model-session-title\n"
              "  config: { model: primary }\n"
          )

      def auth_count():
          out = machine.succeed(
              "journalctl -u weaved -o cat | grep -c 'weaved: authenticated' || true"
          ).strip()
          return int(out or "0")

      def wait_auth_increase(previous, timeout=90):
          deadline = time.time() + timeout
          while time.time() < deadline:
              current = auth_count()
              if current > previous:
                  return current
              time.sleep(1)
          raise Exception(
              "node did not authenticate; journal: "
              + machine.succeed("journalctl -u weaved -o cat | tail -40")
          )

      def stop_provider():
          machine.succeed("pkill -f '[d]2-provider.py' >/dev/null 2>&1 || true")
          time.sleep(0.5)

      def start_provider(run, scenario):
          stop_provider()
          put(machine, f"/tmp/{run}-scenario.json", json.dumps(scenario))
          machine.succeed(
              f"rm -f /tmp/{run}-provider.log /tmp/{run}-provider.err /tmp/{run}-gate"
          )
          machine.succeed(
              f"nohup {PYTHON} {PROVIDER} 43120 /tmp/{run}-scenario.json "
              f"/tmp/{run}-provider.log /tmp/{run}-gate > /tmp/{run}-provider.err "
              "2>&1 < /dev/null &"
          )
          machine.wait_until_succeeds(
              f"grep -q 'provider listening' /tmp/{run}-provider.err", timeout=30
          )

      def start_controller(name, patch, state_dir, args, bwrap_mask=None):
          put(machine, "/tmp/controller.patch.yml", patch, "0444")
          machine.succeed(f"${engine} rm -f {name} >/dev/null 2>&1 || true")
          machine.succeed(f"rm -f /tmp/{name}.out /tmp/{name}.err")
          mask_mount = f"-v {bwrap_mask}:{BWRAP}:ro " if bwrap_mask is not None else ""
          command = (
              f"${engine} run --pull=never --name {name} "
              "--read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 "
              f"-v {state_dir}:/var/lib/grimoire:rw "
              "-v /tmp/controller.patch.yml:/etc/grimoire/controller.patch.yml:ro "
              "-e GRIMOIRE_CONFIG=/etc/grimoire/controller.patch.yml "
              "-e DSH_LOCAL_API_KEY=stub-token "
              "--network d2-net --ip 10.89.50.2 "
              f"{mask_mount}"
              f"{IMAGE_REF} {args}"
          )
          machine.succeed(
              f"nohup {command} > /tmp/{name}.out 2> /tmp/{name}.err < /dev/null &"
          )

      def wait_container_running(name, timeout=60):
          deadline = time.time() + timeout
          while time.time() < deadline:
              status, out = machine.execute(
                  f"${engine} inspect -f '{{{{.State.Running}}}}' {name} 2>/dev/null || echo missing"
              )
              if status == 0 and out.strip() == "true":
                  return
              time.sleep(1)
          raise Exception(
              f"container {name} did not start; log: "
              + machine.succeed(f"cat /tmp/{name}.err 2>/dev/null || true")
          )

      def wait_container_exit(name, timeout=180):
          deadline = time.time() + timeout
          while time.time() < deadline:
              status, out = machine.execute(
                  f"${engine} inspect -f '{{{{.State.Running}}}}' {name} 2>/dev/null || echo missing"
              )
              if status == 0 and out.strip() == "false":
                  code = int(
                      machine.succeed(
                          f"${engine} inspect -f '{{{{.State.ExitCode}}}}' {name}"
                      ).strip()
                  )
                  return code
              time.sleep(1)
          raise Exception(
              f"container {name} did not exit; log: "
              + machine.succeed(f"cat /tmp/{name}.err 2>/dev/null || true")
          )

      def provider_entries(run):
          text = machine.succeed(f"cat /tmp/{run}-provider.log 2>/dev/null || true")
          entries = []
          for line in text.splitlines():
              if line.strip():
                  entries.append(json.loads(line))
          return entries

      def request_results(run, branch="parent"):
          entries = [
              e
              for e in provider_entries(run)
              if e.get("kind") == "request" and e.get("branch", "parent") == branch
          ]
          return entries

      def session_id_of(output_path):
          text = machine.succeed(f"cat {output_path}")
          for line in text.splitlines():
              try:
                  event = json.loads(line)
              except Exception:
                  continue
              if (
                  isinstance(event, dict)
                  and event.get("type") == "session"
                  and isinstance(event.get("sessionId"), str)
              ):
                  return event["sessionId"]
          raise Exception(f"no session event in {output_path}")

      # Runtime config is written on the target, not into the store.
      machine.wait_for_unit("multi-user.target")
      put(machine, "/tmp/d2-web-probe.py", WEB_PROBE, "0444")
      assert machine.succeed("stat -c '%a' /tmp").strip() == "1777"
      machine.succeed("systemctl stop weaved || true; systemctl reset-failed weaved || true")
      put(machine, "/srv/weaved-project/hello.txt", "hello from nixos node\n")
      put(
          machine,
          "/srv/weaved-project/add.sh",
          "#!/usr/bin/env bash\n"
          "set -euo pipefail\n"
          "a=$1\n"
          "b=$2\n"
          "echo $((a - b))\n",
      )
      put(
          machine,
          "/srv/weaved-project/check.sh",
          "#!/usr/bin/env bash\n"
          "set -euo pipefail\n"
          "result=$(bash add.sh 2 3)\n"
          "if [[ \"$result\" != \"5\" ]]; then\n"
          "  echo \"expected 5, got $result\" >&2\n"
          "  exit 1\n"
          "fi\n"
          "echo \"repair check passed\"\n",
      )
      put(machine, "/srv/weaved-project/host-marker.txt", "host-marker-secret\n")
      machine.succeed("chown -R weaved:weaved /srv/weaved-project")
      put(machine, "/run/weaved/weaved.toml", node_config(), "0444")

      # Load the final OCI image and create the isolated bridge network.
      machine.succeed(f"{COPY_TO} docker-archive:/tmp/grimoire.tar:{IMAGE_REF}")
      machine.succeed("${engine} load -i /tmp/grimoire.tar >/dev/null")
      machine.succeed(
          "${engine} network create --driver bridge --subnet 10.89.50.0/24 "
          "--gateway 10.89.50.1 d2-net >/dev/null"
      )
      image_user = machine.succeed(
          f"${engine} inspect -f '{{{{.Config.User}}}}' {IMAGE_REF}"
      ).strip()
      assert "10001" in image_user, f"image must run as uid 10001, got {image_user}"

      # 1. An untrusted node is refused at the explicit /sigil handshake. The
      # Web controller stays alive without a model provider while the node
      # attempts to connect; the node then stops without an authenticated link.
      make_state("/tmp/d2-state-reject")
      start_controller(
          "d2-reject",
          patch_text(None, host_row=False),
          "/tmp/d2-state-reject",
          "web --host 10.89.50.2 --port 3000 --trusted-host 10.89.50.2:3000",
      )
      wait_container_running("d2-reject")
      machine.wait_until_succeeds("grep -q 'dsh web: http://' /tmp/d2-reject.out", timeout=60)
      web = json.loads(machine.succeed(f"{PYTHON} /tmp/d2-web-probe.py /tmp/d2-reject.out"))
      assert web["auth_status"] == 401 and web["html_status"] == 200, web
      assert web["app_js_status"] == 200 and web["plugin_js_status"] == 200, web
      assert web["app_js_bytes"] > 65536 and web["plugin_js_bytes"] > 1024, web
      time.sleep(3)
      machine.succeed("systemctl reset-failed weaved || true; systemctl start weaved")
      machine.wait_until_succeeds("test -s /var/lib/weaved/identity.toml", timeout=30)
      machine.wait_until_succeeds(
          "journalctl -u weaved -o cat | grep -q 'sigil closed with 4001'", timeout=90
      )
      assert auth_count() == 0, "untrusted node must not authenticate"
      machine.wait_until_succeeds("! systemctl is-active --quiet weaved", timeout=20)

      public_key = machine.succeed(
          "grep '^public_key' /var/lib/weaved/identity.toml | cut -d'\"' -f2"
      ).strip()
      assert public_key.startswith("ed25519:"), f"unexpected public key: {public_key}"
      identity_digest = machine.succeed(
          "sha256sum /var/lib/weaved/identity.toml"
      ).split()[0]
      patch = patch_text(public_key)

      # 2. Accepted scenario: workspace I/O, shell, real targetcall, memory
      # retain/forget, a Global file, a stored result read across a node restart,
      # workspace reopen after restart, and controller single-writer exclusion.
      steps = [
          {"tool": "node_ls", "args": {}},
          {"tool": "ws_open", "args": {"target": "$NODE_TARGET", "path": "/srv/weaved-project"}},
          {"tool": "read", "args": {"target": "$OPEN_TARGET", "path": "hello.txt"}},
          {
              "tool": "write",
              "args": {
                  "target": "$OPEN_TARGET",
                  "path": "written.txt",
                  "content": "from controller\n",
              },
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "printf 'shell-ok\\n'; pwd",
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": '"$TARGETCALL_BIN" node ls',
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "retain",
              "args": {
                  "target": "global",
                  "text": "D2-KEEP-MARKER keep this synthetic memory",
              },
          },
          {
              "tool": "retain",
              "args": {
                  "target": "global",
                  "text": "D2-FORGET-MARKER forget this synthetic memory",
              },
          },
          {
              "tool": "recall",
              "args": {"target": "global", "query": "synthetic memory"},
          },
          {
              "tool": "forget",
              "args": {
                  "target": "global",
                  "id": "$FORGET_ITEM_ID",
                  "revision": "$FORGET_ITEM_REVISION",
              },
          },
          {
              "tool": "recall",
              "args": {"target": "global", "query": "synthetic memory"},
          },
          {
              "tool": "write",
              "args": {
                  "target": "global",
                  "path": "commands/d2-note.md",
                  "content": "synthetic global file\n",
              },
          },
          {
              "tool": "read",
              "args": {"target": "global", "path": "commands/d2-note.md"},
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "seq 1 20000",
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "read",
              "args": {"target": "$OPEN_TARGET", "path": "written.txt"},
              "signal": "/tmp/d2-node-restart-signal",
              "wait_for": "/tmp/d2-node-restart-done",
          },
          {
              "tool": "ws_open",
              "args": {"target": "$NODE_TARGET", "path": "/srv/weaved-project"},
          },
          {
              "tool": "read",
              "args": {
                  "target": "result",
                  "path": "$RESULT_PATH",
                  "selector": "$RESULT_SELECTOR",
              },
          },
          {
              "tool": "read",
              "args": {"target": "$OPEN_TARGET", "path": "written.txt"},
          },
          {"text": "D2 joint complete"},
      ]
      scenario = {
          "steps": steps,
          "markers": ["D2-KEEP-MARKER", "D2-FORGET-MARKER"],
          "forget_marker": "D2-FORGET-MARKER",
      }

      make_state(STATE)
      # Bind the provider while the rejection container still holds the private
      # bridge and its 10.89.50.1 gateway address.
      start_provider("run2", scenario)
      machine.succeed("${engine} rm -f d2-reject >/dev/null")
      machine.succeed("rm -rf /tmp/d2-state-reject")
      machine.succeed("systemctl start weaved")
      before_run2 = auth_count()
      start_controller("d2-run2", patch, STATE, "headless --json d2-run2")
      patch_digest = machine.succeed("sha256sum /tmp/controller.patch.yml").split()[0]
      wait_container_running("d2-run2")
      wait_auth_increase(before_run2)
      controller_pid = int(
          machine.succeed("${engine} inspect -f '{{.State.Pid}}' d2-run2").strip()
      )
      controller_uid = int(
          machine.succeed(f"awk '/^Uid:/ {{print $2}}' /proc/{controller_pid}/status").strip()
      )
      assert controller_uid != 0, "controller container process must be non-root"

      # The controller state volume admits only one writer at a time.
      machine.succeed(
          "${engine} run --pull=never --name d2-second --network d2-net "
          "--read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 "
          f"-v {STATE}:/var/lib/grimoire:rw "
          "-v /tmp/controller.patch.yml:/etc/grimoire/controller.patch.yml:ro "
          "-e GRIMOIRE_CONFIG=/etc/grimoire/controller.patch.yml "
          f"{IMAGE_REF} headless --json d2-second > /tmp/d2-second.out "
          "2> /tmp/d2-second.err || true"
      )
      assert "already in use" in machine.succeed("cat /tmp/d2-second.err"), (
          "a second writer on the same state volume must be refused"
      )
      machine.succeed("${engine} rm -f d2-second >/dev/null 2>&1 || true")

      machine.succeed("touch /tmp/run2-gate")

      # Mid-session node restart while the controller stays alive: the stored
      # result from the original producer remains readable to the same Agent.
      machine.wait_until_succeeds("test -e /tmp/d2-node-restart-signal", timeout=120)
      auth_before_restart = auth_count()
      machine.succeed("systemctl restart weaved")
      machine.wait_until_succeeds("systemctl is-active --quiet weaved", timeout=30)
      wait_auth_increase(auth_before_restart, timeout=60)
      machine.succeed("touch /tmp/d2-node-restart-done")

      code = wait_container_exit("d2-run2", timeout=180)
      assert code == 0, (
          f"accepted controller exited {code}: "
          + machine.succeed("cat /tmp/d2-run2.err")
      )
      entries = request_results("run2")
      assert len(entries) == len(steps), (
          f"expected {len(steps)} scripted requests, got {len(entries)}"
      )
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      # results[i] is the tool result of steps[i].
      assert "node:vm-node" in results[0] and "online" in results[0], results[0][:500]
      assert "ws:" in results[1], results[1][:500]
      assert "hello from nixos node" in results[2], results[2][:500]
      assert "shell-ok" in results[4] and "/srv/weaved-project" in results[4], results[4][:500]
      assert "Node: vm-node" in results[5] and "Status: online" in results[5], (
          results[5][:500]
      )
      assert "saved" in results[6], results[6][:500]
      assert "saved" in results[7], results[7][:500]
      assert "D2-KEEP-MARKER" in results[8] and "D2-FORGET-MARKER" in results[8], results[8][:800]
      assert "D2-KEEP-MARKER" in results[10] and "D2-FORGET-MARKER" not in results[10], results[10][:800]
      assert "wrote commands/d2-note.md" in results[11], results[11][:500]
      assert "synthetic global file" in results[12], results[12][:500]
      assert 'read { target: "result"' in results[13], results[13][-800:]
      assert "from controller" not in results[14], (
          "old workspace must not resolve after node restart"
      )
      assert any(
          word in results[14].lower()
          for word in ["unknown", "not open", "ws_unknown", "invalid", "workspace"]
      ), results[14][:500]
      assert "ws:" in results[15], results[15][:500]
      assert "20000" in results[16], results[16][-800:]
      assert "from controller" in results[17], results[17][:500]
      assert "D2 joint complete" in machine.succeed("cat /tmp/d2-run2.out")

      written = machine.succeed("cat /srv/weaved-project/written.txt")
      assert written == "from controller\n"
      assert identity_digest == machine.succeed(
          "sha256sum /var/lib/weaved/identity.toml"
      ).split()[0], "node restart must keep the same identity"
      assert patch_digest == machine.succeed(
          "sha256sum /tmp/controller.patch.yml"
      ).split()[0], "the injected controller patch must stay read-only"
      machine.succeed("${engine} rm -f d2-run2 >/dev/null")
      stop_provider()

      # 3. Same-volume controller rebuild: a fresh container from the same
      # image on the same state volume keeps the Global file and retained
      # memory, and the forgotten record stays forgotten. The node reconnects
      # without restarting.
      rebuild_steps = [
          {"tool": "node_ls", "args": {}},
          {
              "tool": "recall",
              "args": {"target": "global", "query": "synthetic memory"},
          },
          {
              "tool": "read",
              "args": {"target": "global", "path": "commands/d2-note.md"},
          },
          {"text": "D2 rebuild complete"},
      ]
      start_provider("run3", {"steps": rebuild_steps})
      before_run3 = auth_count()
      start_controller("d2-run3", patch, STATE, "headless --json d2-run3")
      wait_container_running("d2-run3")
      wait_auth_increase(before_run3)
      machine.succeed("touch /tmp/run3-gate")
      code = wait_container_exit("d2-run3", timeout=180)
      assert code == 0, "rebuild controller failed: " + machine.succeed("cat /tmp/d2-run3.err")
      entries = request_results("run3")
      assert len(entries) == len(rebuild_steps), len(entries)
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      assert "node:vm-node" in results[0] and "online" in results[0], results[0][:500]
      assert "D2-KEEP-MARKER" in results[1] and "D2-FORGET-MARKER" not in results[1], results[1][:800]
      assert "synthetic global file" in results[2], results[2][:500]
      machine.succeed("${engine} rm -f d2-run3 >/dev/null")
      stop_provider()

      # 4. Empty-volume controller: same node trusts the same identity, but no
      # old Global file or memory crosses into the new state volume.
      empty_steps = [
          {"tool": "node_ls", "args": {}},
          {
              "tool": "recall",
              "args": {"target": "global", "query": "synthetic memory"},
          },
          {
              "tool": "read",
              "args": {"target": "global", "path": "commands/d2-note.md"},
          },
          {"text": "D2 empty complete"},
      ]
      make_state(EMPTY_STATE)
      start_provider("run4", {"steps": empty_steps})
      before_run4 = auth_count()
      start_controller("d2-run4", patch, EMPTY_STATE, "headless --json d2-run4")
      wait_container_running("d2-run4")
      wait_auth_increase(before_run4)
      machine.succeed("touch /tmp/run4-gate")
      code = wait_container_exit("d2-run4", timeout=180)
      assert code == 0, "empty controller failed: " + machine.succeed("cat /tmp/d2-run4.err")
      entries = request_results("run4")
      assert len(entries) == len(empty_steps), len(entries)
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      assert "node:vm-node" in results[0] and "online" in results[0], results[0][:500]
      assert "D2-KEEP-MARKER" not in results[1], results[1][:800]
      assert "synthetic global file" not in results[2], results[2][:500]
      machine.succeed("${engine} rm -f d2-run4 >/dev/null")
      stop_provider()

      # 5. A candidate with an invalid config uses its own state copy and fails
      # with a reason; the accepted state is untouched and still completes a
      # known task on restart.
      accepted_hash = state_hash(STATE)
      make_state(CANDIDATE_STATE, STATE)
      start_provider("badrun", {"steps": [{"text": "must not be requested"}]})
      machine.succeed("touch /tmp/badrun-gate")
      start_controller(
          "d2-bad",
          patch_text(public_key, bad_key=True),
          CANDIDATE_STATE,
          "headless --json d2-bad",
      )
      bad_code = wait_container_exit("d2-bad", timeout=60)
      assert bad_code != 0, "invalid controller config must fail"
      bad_log = machine.succeed("cat /tmp/d2-bad.out /tmp/d2-bad.err")
      assert bad_log.strip() != "", "failed candidate must report a reason"
      lower_log = bad_log.lower()
      assert "trusted" in lower_log and (
          "ed25519" in lower_log or "key must be" in lower_log
      ), bad_log[-1000:]
      bad_entries = provider_entries("badrun")
      assert not any(
          entry.get("kind") in ("request", "title") for entry in bad_entries
      ), "invalid controller config must fail before any model request"
      stop_provider()
      assert state_hash(STATE) == accepted_hash, "candidate must not touch accepted state"
      machine.succeed("${engine} rm -f d2-bad >/dev/null")
      machine.succeed(f"rm -rf {CANDIDATE_STATE}")

      recover_steps = [
          {"tool": "node_ls", "args": {}},
          {
              "tool": "recall",
              "args": {"target": "global", "query": "synthetic memory"},
          },
          {"text": "D2 recovery complete"},
      ]
      start_provider("run6", {"steps": recover_steps})
      before_run6 = auth_count()
      start_controller("d2-run6", patch, STATE, "headless --json d2-run6")
      wait_container_running("d2-run6")
      wait_auth_increase(before_run6)
      machine.succeed("touch /tmp/run6-gate")
      code = wait_container_exit("d2-run6", timeout=180)
      assert code == 0, "recovery controller failed: " + machine.succeed("cat /tmp/d2-run6.err")
      entries = request_results("run6")
      assert len(entries) == len(recover_steps), len(entries)
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      assert "node:vm-node" in results[0] and "online" in results[0], results[0][:500]
      assert "D2-KEEP-MARKER" in results[1], results[1][:800]
      machine.succeed("${engine} rm -f d2-run6 >/dev/null")
      stop_provider()

      # 7. Deployed user journey through the installed image: Code Mode refuses
      # host access while allowing real computation, cross-turn state and a
      # workspace write; a known-failing project is repaired; a workspace-only
      # child reviews it and is denied the node target; the parent receives one
      # completion notice and a stored result; then the controller is recreated
      # on the same volume and resumes the original Agent to read that result.
      child_task = "D2 child review: verify repaired add.sh and confirm node access is denied."
      code_probe = (
          "const blocked = [typeof process, typeof require, typeof fetch].join(',');\n"
          "let hostRead = 'none';\n"
          "try {\n"
          "  const fs = require('node:fs');\n"
          "  hostRead = fs.readFileSync('/srv/weaved-project/host-marker.txt', 'utf8');\n"
          "} catch (error) {\n"
          "  hostRead = 'blocked:' + String((error && error.message) || error);\n"
          "}\n"
          "const ws = target('$OPEN_TARGET');\n"
          "const text = await ws.fs.readFile({ path: 'hello.txt' });\n"
          "let d2Counter = 40;\n"
          "const d2Read = () => d2Counter;\n"
          "return { blocked, hostRead, text, value: d2Counter };\n"
      )
      code_reuse = (
          "d2Counter += 2;\n"
          "const ws = target('$OPEN_TARGET');\n"
          "await ws.fs.writeFile({ path: 'code-mode.txt', content: 'counter=' + d2Counter + '\\n' });\n"
          "const d2Assigned = d2Read();\n"
          "return { counter: d2Assigned, loaders: [typeof fetch, typeof require, typeof process] };\n"
      )
      parent_steps = [
          {"tool": "node_ls", "args": {}},
          {
              "tool": "ws_open",
              "args": {"target": "$NODE_TARGET", "path": "/srv/weaved-project"},
          },
          {
              "tool": "read",
              "args": {"target": "$OPEN_TARGET", "path": "add.sh"},
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "bash check.sh",
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "edit",
              "args": {
                  "target": "$OPEN_TARGET",
                  "path": "add.sh",
                  "old_string": "echo $((a - b))",
                  "new_string": "echo $((a + b))",
              },
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "bash check.sh",
                  "timeout_ms": 30000,
              },
          },
          {"tool": "code_mode", "args": {"code": code_probe, "timeout_ms": 30000}},
              {
                  "tool": "code_mode", "args": {"code": code_reuse, "timeout_ms": 30000},
                  "signal": "/tmp/d2-familiar-live", "wait_for": "/tmp/d2-familiar-checked",
              },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "printf 'ordinary-tool-ok\\n'",
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "shell",
              "args": {
                  "target": "$OPEN_TARGET",
                  "workdir": ".",
                  "command": "seq 1 20000",
                  "timeout_ms": 30000,
              },
          },
          {
              "tool": "subagent",
              "args": {
                  "description": "Workspace review",
                  "prompt": child_task,
                  "default_target": "$OPEN_TARGET",
                  "permissions": {"allow": ["$OPEN_TARGET"]},
              },
          },
          {
              "tool": "wait",
              "args": {"subagents": ["$CHILD_ID"], "timeout_ms": 30000},
          },
          {"text": "D2 journey complete"},
      ]
      child_steps = [
          {
              "tool": "read",
              "args": {"target": "ws:weaved-project", "path": "add.sh"},
          },
          {
              "tool": "read",
              "args": {
                  "target": "node:vm-node",
                  "path": "/srv/weaved-project/hello.txt",
              },
          },
          {"tool": "code_mode", "args": {"code": "return 'child sees ' + typeof d2Counter"}},
          {"text": "Child review complete: add.sh adds correctly; node access is denied."},
      ]
      make_state(JOURNEY_STATE)
      start_provider(
          "journey",
          {
              "steps": parent_steps,
              "child_task": child_task,
              "child_steps": child_steps,
          },
      )
      before_journey = auth_count()
      start_controller(
          "d2-journey", patch, JOURNEY_STATE, "headless --json d2-journey"
      )
      wait_container_running("d2-journey")
      wait_auth_increase(before_journey)
      machine.succeed("touch /tmp/journey-gate")
      machine.wait_until_succeeds("test -f /tmp/d2-familiar-live", timeout=120)
      # A real confined child, not an extension running in the controller.
      machine.succeed(
          "p=$(pgrep -f '[f]amiliar-kernel --stdio-isolated' | head -1); test -n \"$p\" && "
          "grep -qE '^Uid:[[:space:]]+10001' /proc/$p/status && "
          "grep -qE '^Seccomp:[[:space:]]+2$' /proc/$p/status && "
          "grep -qE '^NoNewPrivs:[[:space:]]+1$' /proc/$p/status && "
          "! grep -azq DSH_LOCAL_API_KEY /proc/$p/environ"
      )
      machine.succeed("touch /tmp/d2-familiar-checked")
      code = wait_container_exit("d2-journey", timeout=240)
      assert code == 0, "journey controller failed: " + machine.succeed(
          "cat /tmp/d2-journey.err"
      )
      parent_entries = request_results("journey", "parent")
      child_entries = request_results("journey", "child")
      assert len(parent_entries) == len(parent_steps), (
          f"journey parent requests: {len(parent_entries)}"
      )
      assert len(child_entries) == len(child_steps), (
          f"journey child requests: {len(child_entries)}"
      )
      for entry in parent_entries + child_entries:
          assert "code_mode" in entry["tool_names"] and entry["code_mode_guide"]
      p_results = [entry.get("last_tool", "") for entry in parent_entries[1:]]
      c_results = [entry.get("last_tool", "") for entry in child_entries[1:]]
      assert "node:vm-node" in p_results[0] and "online" in p_results[0], p_results[0][:500]
      assert "ws:" in p_results[1], p_results[1][:500]
      assert "echo $((a - b))" in p_results[2], p_results[2][:500]
      assert "expected 5" in p_results[3] and "[exit 1]" in p_results[3], p_results[3][:500]
      assert "repair check passed" in p_results[5] and "[exit 0]" in p_results[5], p_results[5][:500]
      assert "code_mode_unavailable" not in p_results[6], p_results[6][:500]
      assert "undefined,undefined,undefined" in p_results[6], p_results[6][:800]
      assert "blocked:" in p_results[6] and "hello from nixos node" in p_results[6], p_results[6][:800]
      assert "host-marker-secret" not in p_results[6], "Code Mode must not read a host file"
      assert "code_mode_unavailable" not in p_results[7], p_results[7][:500]
      assert "42" in p_results[7], p_results[7][:500]
      assert "ordinary-tool-ok" in p_results[8] and "[exit 0]" in p_results[8], p_results[8][:500]
      assert 'read { target: "result"' in p_results[9], p_results[9][-800:]
      assert "started subagent" in p_results[10], p_results[10][:500]
      wait_entry = parent_entries[12]
      wait_text = p_results[11] + "\n" + wait_entry.get("notice_text", "")
      assert "Child review complete" in wait_text, wait_text[:800]
      assert wait_entry.get("notices") == 1, wait_entry.get("notices")
      assert "echo $((a + b))" in c_results[0], c_results[0][:500]
      assert (
          "denied" in c_results[1].lower() or "target_denied" in c_results[1]
      ), c_results[1][:500]
      assert "child sees undefined" in c_results[2], c_results[2][:500]
      assert "hello from nixos node" not in c_results[1], (
          "a workspace-only child must not read the node target"
      )
      assert "echo $((a + b))" in machine.succeed("cat /srv/weaved-project/add.sh")
      assert (
          machine.succeed("cat /srv/weaved-project/code-mode.txt").strip()
          == "counter=42"
      )
      assert "D2 journey complete" in machine.succeed("cat /tmp/d2-journey.out")

      hint = re.search(
          r'read \{ target: "result", path: "([0-9a-f]{32})", selector: (\[[^\]\n]*\]) \}',
          p_results[9],
      )
      assert hint is not None, p_results[9][-800:]
      result_path = hint.group(1)
      result_selector = json.loads(hint.group(2))
      session_id = session_id_of("/tmp/d2-journey.out")
      machine.succeed("${engine} rm -f d2-journey >/dev/null")
      stop_provider()

      resume_steps = [
          {
              "tool": "ws_open",
              "args": {"target": "node:vm-node", "path": "/srv/weaved-project"},
          },
          {
              "tool": "read",
              "args": {
                  "target": "result",
                  "path": result_path,
                  "selector": result_selector,
              },
          },
          {
              "tool": "read",
              "args": {"target": "ws:weaved-project", "path": "code-mode.txt"},
          },
          {"text": "D2 resume complete"},
      ]
      start_provider("resume", {"steps": resume_steps})
      before_resume = auth_count()
      start_controller(
          "d2-resume",
          patch,
          JOURNEY_STATE,
          f"headless --json --session-id {session_id} d2-journey-resume",
      )
      wait_container_running("d2-resume")
      wait_auth_increase(before_resume)
      machine.succeed("touch /tmp/resume-gate")
      code = wait_container_exit("d2-resume", timeout=240)
      assert code == 0, "resume controller failed: " + machine.succeed(
          "cat /tmp/d2-resume.err"
      )
      entries = request_results("resume", "parent")
      assert len(entries) == len(resume_steps), len(entries)
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      assert "ws:" in results[0], results[0][:500]
      assert "20000" in results[1], results[1][-800:]
      assert "counter=42" in results[2], results[2][:500]
      assert session_id_of("/tmp/d2-resume.out") == session_id
      assert "D2 resume complete" in machine.succeed("cat /tmp/d2-resume.out")
      machine.succeed("${engine} rm -f d2-resume >/dev/null")
      stop_provider()

      # 8. An unexecutable bwrap hides the executor and its workflow. Even a
      # stale tool call must not run code; authorized tools still work.
      masked_state = "/tmp/d2-state-masked"
      bwrap_mask = "/tmp/d2-bwrap-mask"
      make_state(masked_state)
      machine.succeed(f"rm -f {bwrap_mask}")
      machine.succeed(f"install -m 0444 /dev/null {bwrap_mask}")
      assert machine.succeed(f"stat -c '%a' {bwrap_mask}").strip() == "444"
      masked_steps = [
          {"tool": "node_ls", "args": {}},
          {
              "tool": "code_mode",
              "args": {"code": "return 'bare-executor-ran'", "timeout_ms": 30000},
          },
          {"tool": "node_ls", "args": {}},
          {"text": "D2 masked complete"},
      ]
      start_provider("masked", {"steps": masked_steps})
      before_masked = auth_count()
      start_controller(
          "d2-masked",
          patch_text(public_key, code_mode="auto"),
          masked_state,
          "headless --json d2-masked",
          bwrap_mask=bwrap_mask,
      )
      wait_container_running("d2-masked")
      wait_auth_increase(before_masked)
      machine.succeed("touch /tmp/masked-gate")
      code = wait_container_exit("d2-masked", timeout=180)
      assert code == 0, "masked controller failed: " + machine.succeed(
          "cat /tmp/d2-masked.err"
      )
      entries = request_results("masked")
      assert len(entries) == len(masked_steps), len(entries)
      results = [entry.get("last_tool", "") for entry in entries[1:]]
      assert "node:vm-node" in results[0] and "online" in results[0], results[0][:500]
      for entry in entries:
          assert "code_mode" not in entry["tool_names"]
          assert not entry["code_mode_guide"] and not entry["code_mode_description"]
          assert {"shell", "transfer", "job_ls"}.issubset(entry["tool_names"]) and entry["shell_guide"]
      assert "bare-executor-ran" not in results[1], "unavailable Code Mode ran a script"
      assert 'unknown tool "code_mode"' in results[1], results[1][:800]
      assert "Code Mode disabled (auto)" in machine.succeed("cat /tmp/d2-masked.err")
      assert "node:vm-node" in results[2] and "online" in results[2], results[2][:500]
      assert "D2 masked complete" in machine.succeed("cat /tmp/d2-masked.out")
      machine.succeed("${engine} rm -f d2-masked >/dev/null")
      stop_provider()

      # dsh must not turn a required isolation failure into an ordinary native turn.
      start_provider("required", {"steps": [{"text": "must not be requested"}]})
      machine.succeed("touch /tmp/required-gate")
      start_controller(
          "d2-required", patch_text(public_key, code_mode=True), masked_state,
          "headless --json d2-required", bwrap_mask=bwrap_mask,
      )
      assert wait_container_exit("d2-required", timeout=60) != 0
      assert "Code Mode required but unavailable" in machine.succeed("cat /tmp/d2-required.err")
      assert not any(
          entry.get("kind") in ("request", "title") for entry in provider_entries("required")
      ), "required isolation failure must stop startup before any model request"
      machine.succeed("${engine} rm -f d2-required >/dev/null")
      stop_provider()
      machine.succeed(f"rm -rf {masked_state} {bwrap_mask}")
    '';
  }
