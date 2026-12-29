import { childReadyCheckShell, childTerminationShell } from './child-proof.ts'

export const NODE_ALIAS = 'lifecycle-a'
export const TARGET = `node:${NODE_ALIAS}`
export const WORKSPACE = 'ws:proj'
export const task = 'Record lifecycle facts.'
export const childTask = 'Child lease probe lifecycle-child-only'
export const DISCONNECT_PROBE = 'lifecycle-offline-probe'
export const FOREGROUND_TIMEOUT_MS = 2000

export const parentSteps = [
  { tool: 'ws_open', args: { target: TARGET, path: 'PROJECT_DIR', name: 'proj' } },
  { tool: 'ws_stat', args: { target: WORKSPACE } },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout_ms: 10000,
      command:
        `printf 'fg-cwd=%s project=%s daemon=%s spoof=%s\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"\n` +
        `cd sub\n` +
        `export LIFECYCLE_EXPORTED=shell-only\n` +
        `(\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/fg-observed && break; sleep 0.05; done\n` +
        `  if test -e ROOT_SH/fg-observed; then printf 'child-cwd=%s project=%s daemon=%s exported=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${LIFECYCLE_EXPORTED:-}" > child-marker.txt; fi\n` +
        `) </dev/null >/dev/null 2>&1 &`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout_ms: 10000,
      command:
        `printf 'observed\\n' > ROOT_SH/fg-observed\n` +
        `for i in $(seq 1 160); do test -f sub/child-marker.txt && break; sleep 0.05; done\n` +
        `printf 'new-cwd=%s exported=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_EXPORTED:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `cat sub/child-marker.txt 2>/dev/null || true`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 15000,
      command:
        `seq 1 12000\n` +
        `printf 'node-abs-cwd=%s project=%s daemon=%s spoof=%s\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"`,
    },
  },
  {
    tool: 'read',
    args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'OUTSIDE_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: `printf 'outside-cwd=%s project=%s daemon=%s spoof=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" "\${GRIMOIRE_TARGET:-}"`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: WORKSPACE,
      workdir: '.',
      shell: 'bash',
      timeout_ms: 10000,
      run_in_background: true,
      command:
        `printf 'bg cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `printf ready > ROOT_SH/close-job-output-ready\n` +
        `(\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/close-observed && break; sleep 0.05; done\n` +
        `  if test -e ROOT_SH/close-observed; then printf 'bg-survived-close\\n' > bg-marker.txt; fi\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `sleep 30`,
    },
  },
  {
    transform: 'awaitReady',
    input: {
      file: 'ROOT_DIR/close-job-output-ready',
      timeoutMs: 5000,
      call: { tool: 'read', args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] } },
    },
  },
  { tool: 'ws_close', args: { target: WORKSPACE, timeout_ms: 10000 } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command:
        `printf 'observed\\n' > ROOT_SH/close-observed\n` +
        `for i in $(seq 1 160); do test -f bg-marker.txt && break; sleep 0.05; done\n` +
        `printf 'after-close-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"\n` +
        `cat bg-marker.txt 2>/dev/null || true`,
    },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  { tool: 'job_kill', args: { target: TARGET, id: '$JOB_ID' } },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  {
    tool: 'read',
    args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: FOREGROUND_TIMEOUT_MS,
      command:
        `printf 'timeout-started\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > timeout-child.pid\n` +
        `  printf ready > timeout-child.ready\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/timeout-observed && break; sleep 0.05; done\n` +
        `  printf 'timeout-late-child\\n' > timeout-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `for i in $(seq 1 30); do test -s timeout-child.ready && break; sleep 0.05; done\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: childTerminationShell({
        label: 'timeout-child',
        trigger: 'ROOT_SH/timeout-observed',
        pidFile: 'timeout-child.pid',
        readyFile: 'timeout-child.ready',
        markerFile: 'timeout-late.txt',
      }),
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      run_in_background: true,
      command:
        `printf 'job-cancel-started\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > job-late.pid\n` +
        `  printf ready > job-ready.txt\n` +
        `  for i in $(seq 1 200); do test -e ROOT_SH/cancel-observed && break; sleep 0.05; done\n` +
        `  printf 'job-late-child\\n' > job-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: childReadyCheckShell({
        label: 'job-ready',
        missing: 'job-not-ready',
        readyFile: 'job-ready.txt',
        pidFile: 'job-late.pid',
      }),
    },
  },
  { tool: 'job_kill', args: { target: TARGET, id: '$JOB_ID' } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: childTerminationShell({
        label: 'job-late',
        trigger: 'ROOT_SH/cancel-observed',
        pidFile: 'job-late.pid',
        readyFile: 'job-ready.txt',
        markerFile: 'job-late.txt',
      }),
    },
  },
  {
    tool: 'read',
    args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 200,
      run_in_background: true,
      command:
        `printf 'wait-timeout-started\\n'\n` +
        `printf '%s\\n' "$BASHPID" > wait-job.pid\n` +
        `printf ready > wait-job-ready.txt\n` +
        `for i in $(seq 1 400); do test -e ROOT_SH/wait-release && break; sleep 0.05; done\n` +
        `if test -e ROOT_SH/wait-release; then\n` +
        `  printf 'wait-job-completed\\n'\n` +
        `  printf 'done\\n' > wait-job-done.txt\n` +
        `fi`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: childReadyCheckShell({
        label: 'wait-job-ready',
        missing: 'wait-job-not-ready',
        readyFile: 'wait-job-ready.txt',
        pidFile: 'wait-job.pid',
      }),
    },
  },
  {
    tool: 'wait',
    args: { jobs: [{ target: TARGET, id: '$JOB_ID' }], mode: 'all', timeout_ms: 300 },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command:
        `printf 'wait-release\\n' > ROOT_SH/wait-release\n` +
        `for i in $(seq 1 160); do test -f wait-job-done.txt && break; sleep 0.05; done\n` +
        `printf 'wait-release-written\\n'\n` +
        `cat wait-job-done.txt 2>/dev/null || true`,
    },
  },
  {
    tool: 'wait',
    args: { jobs: [{ target: TARGET, id: '$JOB_ID' }], mode: 'all', timeout_ms: 5000 },
  },
  {
    tool: 'read',
    args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      run_in_background: true,
      command:
        `printf '%s\\n' "$BASHPID" > disconnect-bg-group.pid\n` +
        `printf 'bg-disconnect-start\\n'\n` +
        `printf ready > disconnect-bg-ready.txt\n` +
        `for i in $(seq 1 200); do test -e ROOT_SH/disconnect-observed && break; sleep 0.05; done\n` +
        `if test -e ROOT_SH/disconnect-observed; then\n` +
        `  printf 'bg-disconnect-child\\n'\n` +
        `  printf 'bg-disconnect-done\\n'\n` +
        `  printf 'bg-disconnect-done\\n' > disconnect-bg-done.txt\n` +
        `fi`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 30000,
      command:
        `printf '%s\\n' "$BASHPID" > disconnect-fg-group.pid\n` +
        `for i in $(seq 1 200); do test -f disconnect-bg-ready.txt && break; sleep 0.05; done\n` +
        `printf 'fg-disconnect-start\\n'\n` +
        `( printf '%s\\n' "$BASHPID" > disconnect-fg.pid\n` +
        `  for i in $(seq 1 800); do test -e ROOT_SH/disconnect-observed && break; sleep 0.05; done\n` +
        `  printf 'fg-disconnect-late\\n' > disconnect-fg-late.txt\n` +
        `) </dev/null >/dev/null 2>&1 &\n` +
        `ready=no\n` +
        `for i in $(seq 1 200); do\n` +
        `  if test -s disconnect-fg.pid; then\n` +
        `    pid=$(cat disconnect-fg.pid 2>/dev/null || true)\n` +
        `    case "$pid" in\n` +
        `      ''|*[!0-9]*) ;;\n` +
        `      *) state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)\n` +
        `         case "$state" in ""|Z) ;; *) ready=yes ;; esac ;;\n` +
        `    esac\n` +
        `  fi\n` +
        `  test "$ready" = yes && break\n` +
        `  sleep 0.05\n` +
        `done\n` +
        `if test "$ready" = yes; then printf 'ready\\n' > disconnect-ready.tmp; else printf 'missing-child\\n' > disconnect-ready.tmp; fi\n` +
        `mv disconnect-ready.tmp disconnect-ready.txt\n` +
        `sleep 30`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'PROJECT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command: `printf '${DISCONNECT_PROBE}\\n'`,
    },
  },
  {
    transform: 'awaitReady',
    input: {
      file: 'ROOT_DIR/reconnect-ready',
      timeoutMs: 30_000,
      call: {
        tool: 'shell',
        args: {
          target: TARGET,
          workdir: 'PROJECT_DIR',
          shell: 'bash',
          timeout_ms: 15000,
          command:
            `for i in $(seq 1 100); do test -f disconnect-bg-done.txt && break; sleep 0.1; done\n` +
            `printf 'reconnect-cwd=%s\\n' "$PWD"\n` +
            `if test -e disconnect-fg-late.txt; then echo fg-child-present; else echo fg-child-absent; fi\n` +
            `cat disconnect-bg-done.txt 2>/dev/null || true`,
        },
      },
    },
  },
  {
    tool: 'wait',
    args: { jobs: [{ target: TARGET, id: '$JOB_ID' }], mode: 'all', timeout_ms: 10000 },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  {
    tool: 'read',
    args: { target: 'result', path: '$RESULT_PATH', selector: ['-20'] },
  },
  {
    tool: 'subagent',
    args: {
      description: 'Child lease probe',
      prompt: childTask,
      permissions: { allow: [TARGET] },
    },
  },
  { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 20000 } },
  {
    tool: 'shell',
    args: {
      target: TARGET,
      workdir: 'ROOT_DIR',
      shell: 'bash',
      timeout_ms: 10000,
      command:
        `printf 'disposed\\n' > ROOT_SH/child-disposal-observed\n` +
        `for i in $(seq 1 160); do test -f childws/child-job.txt && break; sleep 0.05; done\n` +
        `cat childws/child-job.txt 2>/dev/null || true`,
    },
  },
  { tool: 'job_ls', args: { targets: [TARGET], selector: ['1-', 'raw'] } },
  {
    transform: 'awaitChildTerminal',
    input: { target: TARGET, marker: 'child-disposal-observed', timeoutMs: 5000 },
  },
  { tool: 'job_ls', args: { targets: [TARGET] } },
  { tool: 'ws_ls', args: { target: TARGET } },
  { tool: 'ws_open', args: { target: TARGET, path: 'CHILD_PROJECT_DIR', name: 'childws' } },
  { tool: 'ws_close', args: { target: 'ws:childws', timeout_ms: 10000 } },
  { text: 'lifecycle complete' },
]

export const childSteps = [
  { tool: 'ws_open', args: { target: TARGET, path: 'CHILD_PROJECT_DIR', name: 'childws' } },
  {
    tool: 'shell',
    args: {
      target: 'ws:childws',
      workdir: '.',
      shell: 'bash',
      timeout_ms: 10000,
      command: `printf 'child-shell-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}"`,
    },
  },
  {
    tool: 'shell',
    args: {
      target: 'ws:childws',
      workdir: '.',
      shell: 'bash',
      timeout_ms: 10000,
      run_in_background: true,
      command:
        `printf '%s\\n' "$BASHPID" > child-bg.pid\n` +
        `printf 'child-bg-start\\n'\n` +
        `for i in $(seq 1 160); do test -e ROOT_SH/child-disposal-observed && break; sleep 0.05; done\n` +
        `if test -e ROOT_SH/child-disposal-observed; then printf 'child-bg-cwd=%s project=%s daemon=%s end\\n' "$PWD" "\${LIFECYCLE_PROJECT_MARKER:-}" "\${LIFECYCLE_DAEMON_ONLY:-}" > child-job.txt; fi`,
    },
  },
  { text: 'child lease probe done' },
]
