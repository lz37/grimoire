// Direct link probe for the protocol-version gate.
//
// The plugin is the server: it sends nothing until a node's `hello` arrives, so
// a raw client can present one and read the answer. Version "2" must be admitted
// to the challenge; "1" must be refused with the version-mismatch close code.
//
// Usage: node probe-version.mjs <url> <version>   -> prints one JSON line
const [url, version, pubkey] = process.argv.slice(2)

const hello = {
  type: 'hello',
  protocol_version: version,
  node_id: '00000000-0000-4000-8000-000000000000',
  name: 'probe-node',
  pubkey: pubkey ?? `ed25519:${'00'.repeat(32)}`,
  os: 'linux',
  arch: 'x86_64',
  shells: { bash: { path: '/bin/bash', available: true } },
  capabilities: ['fs'],
  description: 'version probe',
  machine: 'probe',
}

const socket = new WebSocket(url)
const timer = setTimeout(() => {
  console.log(JSON.stringify({ version, outcome: 'timeout' }))
  socket.close()
  process.exit(1)
}, 8000)

socket.addEventListener('open', () => {
  socket.send(JSON.stringify(hello))
})

socket.addEventListener('message', (event) => {
  let frame
  try {
    frame = JSON.parse(String(event.data))
  } catch {
    frame = { type: 'unparseable' }
  }
  // Any server frame means the version gate admitted the peer: the plugin's
  // next step after `hello` is exactly one `challenge`.
  clearTimeout(timer)
  console.log(JSON.stringify({ version, outcome: 'accepted', frame: frame.type }))
  socket.close()
  process.exit(0)
})

socket.addEventListener('close', (event) => {
  clearTimeout(timer)
  console.log(
    JSON.stringify({ version, outcome: 'closed', code: event.code, reason: event.reason }),
  )
  process.exit(0)
})

socket.addEventListener('error', () => {
  clearTimeout(timer)
  console.log(JSON.stringify({ version, outcome: 'error' }))
  process.exit(1)
})
