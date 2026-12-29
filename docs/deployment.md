# Standalone deployment

The `x86_64-linux` flake builds `weaved`, `grimoire-controller`, and `grimoire-image`.
The image runs the same controller package as the native install. Build both sides from the same
candidate. A build can fetch locked dependencies; an installed controller does not install plugins
or download Web assets on first launch. Model providers and remote nodes still need their configured
network routes.

## Build and pair

```sh
source=path:/absolute/path/to/candidate
node=$(nix build --no-write-lock-file --no-link --print-out-paths "$source#weaved")
controller=$(nix build --no-write-lock-file --no-link --print-out-paths "$source#grimoire-controller")
```

Use a clean source checkout for `candidate`. To build untracked changes locally, use a separate
candidate tree with the changes and their build inputs, not a copy of local caches, `.dsh-dev`,
credentials, `node_modules`, `target`, or test logs. Do not stage files just to make them visible
to a build.

See [Nodes](nodes.md#nixos-service) for the default-off `nixosModules.weaved` service, explicit
non-root user, runtime configuration, and pairing. `weaved init` creates the private identity in
the node state directory and prints the node configuration skeleton and controller trust entry.
Set `sigil` to the controller's `/sigil` endpoint and `[shells]` to the node's actual shell paths.
Paste only the public trust entry into the controller's operator patch. The private node state,
controller state, and credentials do not belong in a Nix expression, store file, or image layer.

## Launch the installed controller

Use a private, dedicated state directory and a separate Cordis patch file. Set `GRIMOIRE_CONFIG`
to its absolute path to layer that configuration over the bundled profile at launch. The launcher
reads the patch in place and does not modify it. Use it for the `dsh-grimoire` trusted-node list,
provider and optional memory settings. An empty trusted list admits no nodes. The `/sigil` upgrade
still requires node key authentication; browser and API routes retain dsh's own authentication.

```sh
export DSH_HOME=$(mktemp -d)
export GRIMOIRE_CONFIG=/absolute/path/to/controller.patch.yml
"$controller/bin/grimoire-controller" web --port 3000
```

Web starts without opening a browser. Choose Grimoire or Standard when creating a session. Pass a
concrete `--host` address to listen on a non-loopback interface; wildcard binds are not accepted.
`headless` uses a separate profile with Grimoire tools and a loopback Sigil listener on port 3000:

```sh
"$controller/bin/grimoire-controller" headless --json 'List my connected nodes'
```

The headless `host-webserver` row can be configured in the operator patch when its Sigil endpoint
needs a different address or port. The Web profile uses dsh's `--host` and `--port` options. Do
not run both profiles on the same state directory at once; the launcher holds an exclusive lock
until the controller stops. `--dump-config` after `web` or `headless` shows the composed profile;
inspect it privately since it may contain configured values. Run outside the development shell to
verify that no development package or source-tree link is in use.

## Export and run the OCI image locally

```sh
image=$(nix eval --no-write-lock-file --raw "$source#grimoire-image.imageRefUnsafe")
archive=$PWD/grimoire-image.tar
nix run --no-write-lock-file "$source#grimoire-image.copyTo" -- "docker-archive:$archive:$image"
podman load -i "$archive"
```

The image runs as UID/GID `10001:10001`. Keep one writable state volume at `/var/lib/grimoire` and
mount the operator patch read-only. For this rootless Podman example, choose an unused private
subnet and a dedicated state directory. The user mapping gives the container's Grimoire user
access to that directory without making it world-writable:

```sh
state=$(mktemp -d)
patch=/absolute/path/to/controller.patch.yml
podman network create --subnet 10.89.50.0/24 grimoire-local
podman run --pull=never --rm --name grimoire-local \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,mode=1777 \
  --userns=keep-id:uid=10001,gid=10001 \
  --network grimoire-local --ip 10.89.50.2 \
  --publish 127.0.0.1:3000:3000 \
  --volume "$state:/var/lib/grimoire:rw" \
  --volume "$patch:/etc/grimoire/controller.patch.yml:ro" \
  --env GRIMOIRE_CONFIG=/etc/grimoire/controller.patch.yml \
  "$image" web --host 10.89.50.2 --port 3000 \
  --public-url http://127.0.0.1:3000 --trusted-host 127.0.0.1:3000
```

The published listener in this example is local only. The browser uses `http://127.0.0.1:3000`;
local nodes pair with `ws://127.0.0.1:3000/sigil`. Supply provider credentials at runtime according
to the trusted dsh config; never bake them into the image. Do not mount the project, host store,
personal home, or container engine socket. Use `podman stop grimoire-local` for shutdown, then
`podman network rm grimoire-local` if the network is no longer needed. Keep the state directory for
recreation with the same identity and sessions. A different empty volume starts a separate
instance; do not reuse a live instance's volume or try an untrusted candidate on the only copy.

`code_mode` requires the container's runtime policy to permit the packaged sandbox to start.
By default, if the startup probe fails, the host logs the reason and omits the tool and its
instructions. Ordinary Grimoire tools remain available. The same image accepts
[`codeMode.enabled`](code-mode.md#host-configuration-and-requirements) in the operator patch:
use `false` to skip the probe or `true` to stop the packaged controller before any model
request if isolation is unavailable. Check stderr or the container log for the reason.
Do not add privileges, share host namespaces, or disable a security policy to run the executor. See
[Code Mode isolation](development/decisions/0005-code-mode-isolation.md) for the execution boundary.
