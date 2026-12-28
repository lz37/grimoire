import { runWeb } from '../web/runner.ts'

const usage = `Usage: node e2e/src/bin/web.ts <empty private scratch directory>

Build the plugin and weaved first and use the pinned project devshell (Linux
with bubblewrap and the local curl executable). Use a fresh mktemp -d directory
for each run. dsh Web and the offline model use 127.0.0.1:23781 and :23782.

W0: Open ready.json's browserUrl privately in a clean browser. If asked for a
local dsh workspace, use hostHome from ready.json. Start a new Session, open
the Standard preset picker in the conversation composer, and choose Grimoire.
Use /skill:review, choose the node:web-b review, and submit W0 follow-up.
Compare model request bodies for WEB_B_NODE_SKILL only; no workspace was opened.

W1: Use Grimoire's resource panel to browse web-b's unregistered beta, edit a
review definition, and register beta and alpha. Use the synthetic paths in
ready.json. Try file and directory references and verify their contents were
not uploaded. Set alpha as the default explicitly. Start another Root with
Grimoire for separate leases; use a fresh blank Session to select Standard.

W2: Send W2 LIST in either Root to observe each Root's workspace/default view.
Send W2 INFERENCE, wait for gates.ndjson to show release-inference, register
unopened gamma in this Root, then write 'go' plus a newline to the gate file
in control/. W2 CLOSE GAMMA and W2 OPEN GAMMA drive Agent-side changes. Use
W2 HOLD ALPHA in the other Root, then try closing alpha in the original Root
to check the other holder blocks it. Touch control/web-b.offline to stop
that real node, and remove it to reconnect the same node identity.

With alpha open, gamma held only by this Root, and the child gate files absent,
send W2 HANDOFF. Once wait is pending, close gamma in the resource panel.
Look for resume-parent in gates.ndjson (parent left wait) before writing 'go'
plus a newline to control/resume-parent and control/release-child. Check the
actual wait tool result, child denial/completion, answer.txt, receiver.ndjson,
and the large Result tail. Response text alone is not a pass.

control/turns.json may be replaced atomically before a new turn. Keys match
whole prompt lines; each step is {tool,args}, {calls}, or {text}, optionally
with a named gate holding that reply. Captured request bodies (not headers),
MCP receipts and process logs remain in the private evidence/ directory.
Stop with Ctrl-C or SIGTERM. Do not share ready.json or raw evidence.
`

const args = process.argv.slice(2)
if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(usage)
} else if (args.length !== 1 || args[0].startsWith('-')) {
  console.error(usage)
  process.exitCode = 2
} else if (process.platform !== 'linux') {
  console.error('The Web fixture needs Linux for isolated weaved nodes')
  process.exitCode = 2
} else {
  process.umask(0o077)
  const cancellation = new AbortController()
  // The shared harness installs immediate-exit handlers. This interactive CLI
  // owns its signals so it can reap every group before returning to the operator.
  process.removeAllListeners('SIGINT')
  process.removeAllListeners('SIGTERM')
  process.on('SIGINT', () => cancellation.abort())
  process.on('SIGTERM', () => cancellation.abort())
  process.on('SIGHUP', () => cancellation.abort())
  try {
    await runWeb(args[0], cancellation.signal)
  } catch (error) {
    if (!cancellation.signal.aborted || error !== cancellation.signal.reason) {
      console.error(error instanceof Error ? error.message : 'Web fixture failed')
      process.exitCode = 1
    }
  }
}
