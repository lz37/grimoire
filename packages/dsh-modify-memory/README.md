# ModifyMemory for dsh

ModifyMemory manages the model's **conversation window**, not long-term memory. It needs neither Grimoire nor a database. The original dsh Session events remain in your session store. A reduced projection changes what is sent next, not what the user typed, and does not revoke tool side effects.

## Choose one installation

For a standalone **Headless** profile on [dsh 0.4.0-rc.1](../../docs/deployment.md#host-constraints-and-registration), put `pnpm` on `PATH` and install from public npm after the base bundle:

```sh
dsh plugin --profile headless add @grimoire-lab/dsh-modify-memory@nightly --ignore-scripts
```

If you use a [verified Release tarball](../../docs/deployment.md#anonymous-release-tarballs) instead, use `@lz37/dsh-modify-memory/native` for the optional native adapter below.

Use a dedicated single-agent profile with the base compaction group. The bundle replaces the basic engine, tool-result pruner and `/compact` command. If composing the plugins by hand, disable `command-compact` alongside `compaction-basic` and `tool-result-pruner`. Do not add the standalone bundle to a Web preset host: Web selects independent engines per preset. No script or model summary is required. In a profile patch, use the entry ID (not the package scope):

```yaml
- id: dsh-modify-memory
  config:
    trigger: 0.84
    target: 0.62
    coldTarget: 0.48
    coldAfterMs: 300000
    headroomTokens: 2048
    maxResultTokens: 4096
    allowSummary: false
```

For **Grimoire only**, use the managed controller, or install both packages from the same registry into the same profile but leave the standalone ModifyMemory bundle out of the profile's `dsh.profile.bundles`. Do not apply its top-level patch to Standard. Enable the replacement only in Grimoire:

```yaml
- id: dsh-grimoire
  config:
    preset:
      modifyMemory: { method: auto, allowSummary: false }
```

Leave preset groups on. Omit `modifyMemory` to keep the existing engine and delegated agents. A deployment must supply the selected package; a load error is not a successful activation. The standalone Nix bundle is `dsh-modify-memory`. The managed controller ships its module without activating that bundle globally.

## Manual compaction

Run `/compact help` to see the current route's default method and availability. Run the other commands while the Agent is idle. They work even when automatic maintenance is off and never change the saved policy.

Use the dsh Web command interface for the full syntax below. The dsh 0.4.0-rc.1 stdio SDK recognizes only bare `/compact` via `session/query`. It sends `/shake` and `/compact` with arguments as ordinary prompts. Clients with access to the Web API can use `commands/execute` instead.

| Command                      | Effect                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| `/compact`                   | Use the configured method for this model.                                                               |
| `/compact auto`              | Prefer explicit Native, then Snap, then a permitted model summary. If no summary is enabled, try Shake. |
| `/compact native`            | Ask the configured provider to compact the whole window. Requires `allowExplicitCompaction`.            |
| `/compact snap`              | Render a visual checkpoint on a route with priced PNG input.                                            |
| `/compact shake` or `/shake` | Shorten eligible tool results in place without a model request.                                         |
| `/compact summary [focus]`   | Ask the model for a text summary, optionally specifying what to preserve. Requires `allowSummary`.      |

For example, `/compact keep the migration decisions` is shorthand for `/compact summary keep the migration decisions`. Only summaries take focus text. Use `summary` explicitly if the first word is a method name or `help`. A named method never silently switches to another. An active native window cannot be replaced with a local method.

The reply distinguishes a checkpoint, Shake replacements and no gain. Token counts and savings are estimates; a provider may omit the usage needed to price an opaque window.

## Policy and costs

- `auto: false` disables automatic maintenance by this scheduler, not manual commands or an upstream's configured server-side behavior. `method` selects `auto`, `native`, `shake`, `snap` or `summary`. A named method is not silently replaced with another. Per-route overrides match the exact provider and model. Set `routes: [{ provider: local, model: vision, method: snap }]` to opt a specific route into images only.
- The budget reserves the larger of output allowance and headroom. It prices the next input, images and request header before entering a step. Pressure triggers at a fraction of the remaining window; the lower target avoids repeated work. Cold recovery is checked when a user returns, not by waking an idle agent.
- Pruning removes redundant results. Shake shortens eligible large results and can fold a complete call group. It makes no model call. Standalone `read_history` pages original visible tool text and arguments in this branch, not reasoning, other sessions or a second archive. Set `archive: false` to omit it. Grimoire disables this archive and uses actual stored Result receipts. A job ID is not a Result ID. A receipt does not grant access, extend expiry or bring an offline owner back.
- Snap trades text for PNG input only when a route can price images and the replacement saves context. The default ceilings are four pages and 4194304 image bytes, subject to tighter host limits. Original text and images, rendered attachments, and native replay data can remain in storage. Protect the store and backups. See [font, license and renderer credits](THIRD_PARTY_NOTICES.md).
- `allowSummary: true` permits the host's model-based summarizer, which sends history and can incur additional inference charges. `summaryTokens` defaults to 4096. `retainTokens` protects a recent tail during automatic reductions. A successful full checkpoint is different from a prune. A no-op is not evidence of successful compression. Insufficient safe space requires smaller input or a larger compatible model.

An optional `!!js` callback belongs **only in trusted operator YAML**. It receives the tool name and available failure, receipt, resource, version, selector and completeness evidence. Prefer built-in identities. Override `identity` and `covers` only when the tool contract proves equivalence; `disposable` can discard text. `excerpt` receives actual text. A callback error stops that maintenance step, so do not perform network I/O, authorization or persistent work here.

```yaml
- id: dsh-modify-memory
  config:
    classify: !!js "(e) => e.name === 'project_rules' ? { protect: true } : undefined"
```

## Native Responses or Codex

The optional `/native` export registers a separate provider. Select that provider explicitly; this does not intercept other adapters, log into an account or probe a paid endpoint. Use the actual installed package scope (unscoped in the controller), a unique provider name, your authorized endpoint and a stable, non-secret tenant identifier. For example:

```yaml
- insert:
    - id: workspace-responses
      name: '@grimoire-lab/dsh-modify-memory/native'
      config:
        provider: workspace-responses
        protocol: responses
        baseURL: https://api.openai.com/v1
        apiKeyEnv: RESPONSES_API_KEY
        authorizationDomain: workspace-account-a
        models:
          - { id: configured-model, contextWindow: 128000, maxOutputTokens: 8192 }
        compactThreshold: 92000
        allowExplicitCompaction: true
```

Replace the example model and limits with the actual route's values. `compactThreshold` requests [server-managed compaction](https://developers.openai.com/api/docs/guides/compaction) on normal Responses requests. It is not evidence that the server returned a compaction. `allowExplicitCompaction` allows a separate, potentially billable `/responses/compact` request for a whole window. Without an automatic threshold the explicit route can also run under pressure. Partial ranges are not broadened. A proxy must preserve request options, ordered output items and replay inputs, not just return HTTP 200.

For Codex use `protocol: codex`, the approved Codex base endpoint, `allowExplicitCompaction: true` and `codexAuthEnv` instead of `apiKeyEnv`. The latter credential reference for Codex must resolve to a host-managed JSON snapshot with `accessToken` and `accountId`. Omit `compactThreshold` and `maxOutputTokens`. This protocol uses `compaction_trigger`, not the standalone Responses endpoint. [dsh-codex-connect's lifecycle experiment](https://github.com/franksong2702/dsh-codex-connect/blob/main/docs/experiments/native-compaction-lifecycle.md) is a protocol reference, not a bundled login plugin.

Native output can contain opaque provider state, messages and tools. The Session owns ordered replay. Use a different authorization domain when the tenant changes. Incompatible state is never sent as normal text. Set `mode: strict` to stop rather than downgrade when native compression is required. `auto` can use permitted local methods on confirmed lack of support without a pinned window. Authentication errors, partial streams, ambiguous failures and cancellation do not authorize a second generation or summary.

## Stop or change policy

To stop creating native checkpoints while keeping replay, remove the threshold and set `allowExplicitCompaction: false`, retaining the adapter and the same account, endpoint and model. To remove the plugin, first back up the Session store and attachments and retire or move sessions needing its adapter. Restore the original bundle set or remove the Grimoire override, then remove the standalone plugin from that profile and restart. Do not delete history to switch engines. A different engine cannot promise the same provider reasoning continuity or recover unavailable attachments.
