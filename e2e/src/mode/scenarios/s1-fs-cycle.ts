import fs from 'node:fs'
import path from 'node:path'

import { NODES, ROOT_A } from '../config.ts'
import {
  BLIND_FILE,
  CROSS_FILE,
  PUNCT_FILE,
  RECREATE_FILE,
  SAME_NOTE,
  SAME_SOURCE,
  SHARED_FILE,
  SYMLINK_LINK,
  SYMLINK_TARGET_B,
} from '../fixtures.ts'

import type { Check, Scenario } from '../scenario.ts'

const CHILD_TASK = 'Share the workspace observation for two files.'

export const s1FsCycle: Scenario = {
  id: 's1-fs-cycle',
  task: 'file cycle',
  nodes: ['a'],
  steps: [
    { tool: 'node_ls', args: {} },
    { tool: 'ws_open', args: { target: '$NODE_TARGET', path: ROOT_A } },
    { tool: 'set_default_target', args: { target: '$OPEN_TARGET' } },
    { tool: 'ws_ls', args: {} },
    { tool: 'ws_stat', args: { target: '$WORKSPACE_TARGET', selector: ['folded:1-3'] } },
    { tool: 'ws_stat', args: { selector: ['folded:4-6'] } },
    { tool: 'read', args: { path: 'hello.txt' } },
    { tool: 'write', args: { path: 'cycle.rs', content: 'alpha\n' } },
    { tool: 'edit', args: { path: 'cycle.rs', old_string: 'alpha', new_string: 'beta' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    { tool: 'glob', args: { path: '.', pattern: '*.rs' } },
    { tool: 'grep', args: { path: '.', pattern: 'beta' } },
    // A search under a subdirectory answers every path relative to the workspace
    // root, so the row copies straight back into `read`.
    { tool: 'glob', args: { path: 'src', pattern: '*.rs' } },
    { tool: 'read', args: { path: 'src/lib.rs' } },
    { tool: 'grep', args: { path: 'src', pattern: 'fn ' } },
    { tool: 'delete', args: { path: 'cycle.rs' } },
    { tool: 'read', args: { path: 'cycle.rs' } },
    // The same copy-back on a node target: no workspace, so the row and the
    // argument it round-trips into are the target's own absolute spelling.
    {
      tool: 'glob',
      args: { target: `node:${NODES.a.alias}`, path: ROOT_A, pattern: '*.rs' },
    },
    {
      tool: 'read',
      args: { target: `node:${NODES.a.alias}`, path: path.join(ROOT_A, 'src/lib.rs') },
    },
    // A search page is not a file read: the same basename appears in two
    // directories, the excerpt keeps the literal punctuation path, and CRLF's
    // CR is absent from the excerpt.
    { tool: 'glob', args: { path: '.', pattern: '同名.txt' } },
    { tool: 'glob', args: { path: 'notes', pattern: '中文*' } },
    { tool: 'grep', args: { path: '.', pattern: 'needle' } },
    { tool: 'grep', args: { path: '.', pattern: 'needle', selector: ['3-3'] } },
    { tool: 'grep', args: { path: '.', pattern: 'needle', selector: ['99-99'] } },
    { tool: 'read', args: { path: PUNCT_FILE } },
    {
      tool: 'edit',
      args: { path: PUNCT_FILE, old_string: 'second needle', new_string: 'edited needle' },
    },
    { tool: 'read', args: { path: PUNCT_FILE } },
    // The grep hit above did not observe this file for mutation.
    {
      tool: 'edit',
      args: { path: SAME_NOTE, old_string: 'needle notes', new_string: 'edited notes' },
    },
    { tool: 'read', args: { path: SAME_NOTE } },
    {
      tool: 'edit',
      args: { path: SAME_NOTE, old_string: 'needle notes', new_string: 'edited notes' },
    },
    { tool: 'read', args: { path: SAME_NOTE } },
    // An external on-disk change after the read makes the edit stale.
    { tool: 'read', args: { path: SAME_SOURCE } },
    {
      tool: 'shell',
      args: {
        workdir: '.',
        command: `printf 'external\\n' > '${SAME_SOURCE}'`,
        timeout_ms: 30000,
      },
    },
    {
      tool: 'edit',
      args: { path: SAME_SOURCE, old_string: 'needle src', new_string: 'edited src' },
    },
    { tool: 'read', args: { path: SAME_SOURCE } },
    // Truly blind edit and write on an unread existing file.
    {
      tool: 'edit',
      args: { path: BLIND_FILE, old_string: 'blind-v1', new_string: 'blind-v2' },
    },
    { tool: 'read', args: { path: BLIND_FILE } },
    // Delete forgets the old version so a recreate is a guarded create.
    { tool: 'read', args: { path: RECREATE_FILE } },
    { tool: 'delete', args: { path: RECREATE_FILE } },
    { tool: 'write', args: { path: RECREATE_FILE, content: 'recreate-v2\n' } },
    { tool: 'read', args: { path: RECREATE_FILE } },
    // Two Agents on the same node link share read observations.
    { tool: 'read', args: { path: CROSS_FILE } },
    {
      tool: 'subagent',
      args: {
        description: 'Share workspace observations',
        prompt: CHILD_TASK,
        default_target: 'ws:root',
        permissions: { allow: ['ws:root'] },
      },
    },
    { tool: 'wait', args: { subagents: ['$CHILD_ID'], timeout_ms: 15000 } },
    {
      tool: 'edit',
      args: { path: CROSS_FILE, old_string: 'cross-v1', new_string: 'cross-parent' },
    },
    {
      tool: 'edit',
      args: { path: SHARED_FILE, old_string: 'shared-v1', new_string: 'shared-parent' },
    },
    // Read B first, then a link to A. Retargeting the link to B must not let a
    // write through the link borrow B's earlier observation: the link keeps
    // A's requested-path version guard, so the node refuses stale_version.
    { tool: 'read', args: { path: SYMLINK_TARGET_B } },
    { tool: 'read', args: { path: SYMLINK_LINK } },
    {
      tool: 'shell',
      args: {
        workdir: '.',
        command: `ln -sfn '${SYMLINK_TARGET_B}' '${SYMLINK_LINK}'`,
        timeout_ms: 30000,
      },
    },
    { tool: 'write', args: { path: SYMLINK_LINK, content: 'overwrite-through-link\n' } },
    { tool: 'read', args: { path: SYMLINK_TARGET_B } },
    { text: 'fs cycle complete' },
  ],
  child: {
    task: CHILD_TASK,
    steps: [
      // The parent read this file; the child can edit it on the same link.
      {
        tool: 'edit',
        args: { path: CROSS_FILE, old_string: 'cross-v1', new_string: 'cross-child' },
      },
      { tool: 'read', args: { path: SHARED_FILE } },
      { text: 'Child shared-file work complete.' },
    ],
  },
  check({ rows }) {
    const [
      list,
      open,
      set,
      workspaces,
      stat,
      statNext,
      read1,
      write,
      edit,
      read2,
      glob,
      grep,
      globScoped,
      readScoped,
      grepScoped,
      del,
      read3,
      nodeGlob,
      nodeRead,
      globSame,
      globPunct,
      grepAll,
      grepPage,
      grepEmpty,
      readPunct,
      editPunct,
      readPunct2,
      blindSearchEdit,
      readNote,
      editNote,
      readNote2,
      readSource,
      shellChange,
      staleEdit,
      readSourceAfter,
      blindEdit,
      readBlind,
      readRecreate,
      delRecreate,
      writeRecreate,
      readRecreate2,
      readCross,
      spawn,
      waitChild,
      crossParentEdit,
      sharedParentEdit,
      aliasReadB,
      aliasReadLink,
      aliasRetarget,
      aliasWrite,
      aliasReadBAfter,
    ] = rows
    const checks: Check[] = []
    checks.push([
      workspaces.result.includes('- ws:root ') &&
        stat.status === 'completed' &&
        typeof stat.input === 'object' &&
        stat.input !== null &&
        'target' in stat.input &&
        stat.input.target === /- (ws:[^ ]+) /u.exec(workspaces.result)?.[1],
      'ws_stat accepts the listed target verbatim',
    ])
    checks.push([
      list.tool === 'node_ls' &&
        list.result.includes(`| node:${NODES.a.alias} | ${NODES.a.alias} | online |`),
      `node list sees ${NODES.a.alias} online: ${list.result.slice(0, 200)}`,
    ])
    checks.push([
      open.result.includes(`node=${NODES.a.alias} workspace=root`) && open.result.includes(ROOT_A),
      `ws_open returns the alias and its real path: ${open.result.slice(0, 200)}`,
    ])
    checks.push([
      set.result.includes('default target: ws:root'),
      `set_default_target pins the workspace: ${set.result}`,
    ])
    checks.push([
      stat.result.startsWith('1:| Workspace | Root | Status |') &&
        stat.result.includes(`| root | ${ROOT_A} |`) &&
        stat.result.includes('next: ws_stat { target: "ws:root", selector: ["folded:4-6"] }') &&
        !stat.result.includes('| Kind | Server | Status |'),
      `ws_stat pages the native Markdown observation: ${stat.result}`,
    ])
    checks.push([
      statNext.result.includes('| Kind | Server | Status |') &&
        !statNext.result.includes('| Workspace | Root | Status |'),
      `ws_stat continuation stays in the same document: ${statNext.result}`,
    ])
    checks.push([read1.result.includes('hello from node a'), `read hello.txt: ${read1.result}`])
    checks.push([
      write.result.startsWith('wrote cycle.rs\n\nLSP DIAGNOSTICS'),
      `write names the workspace-relative path, advisory separated: ${write.result.slice(0, 300)}`,
    ])
    checks.push([
      edit.result.startsWith('edited cycle.rs (1 replacements)\n\nLSP DIAGNOSTICS'),
      `edit names the workspace-relative path, advisory separated: ${edit.result.slice(0, 300)}`,
    ])
    const diagnosticMessages = ['未知标识符 café', 'warning 警告', 'information 信息', 'hint 提示']
    for (const [name, outcome] of [
      ['write', write],
      ['edit', edit],
    ] as const) {
      checks.push([
        diagnosticMessages.every((message) => outcome.result.includes(message)),
        `${name} carries all four same-version diagnostic severities: ${outcome.result}`,
      ])
    }
    checks.push([
      diagnosticMessages.every((message) => !del.result.includes(message)),
      `delete never emits file diagnostics: ${del.result}`,
    ])
    checks.push([read2.result.includes('1:beta'), `read after edit: ${read2.result}`])
    checks.push([
      /^\d+:\| cycle\.rs \| file \|$/mu.test(glob.result) &&
        /^\d+:\| src\/lib\.rs \| file \|$/mu.test(glob.result),
      `glob names the written file and the fixture as path rows: ${glob.result.slice(0, 300)}`,
    ])
    checks.push([
      /^\d+:    cycle\.rs:1: beta$/mu.test(grep.result),
      `grep finds the edited line in a code block: ${grep.result.slice(0, 300)}`,
    ])
    checks.push([
      globScoped.result ===
        '1:| Path | Kind |\n2:| --- | --- |\n3:| src/lib.rs | file |\n4:| src/sample.rs | file |',
      `a search under src answers workspace-root-relative paths: ${globScoped.result.slice(0, 300)}`,
    ])
    checks.push([
      readScoped.result === '1:// 😀x',
      `the glob row copies back into read verbatim: ${readScoped.result.slice(0, 200)}`,
    ])
    checks.push([
      grepScoped.result === '1:    src/sample.rs:2: fn main() {}',
      `grep under src names the same root-relative path: ${grepScoped.result.slice(0, 300)}`,
    ])
    checks.push([
      del.result.startsWith('deleted 1 entries under cycle.rs'),
      `delete names the workspace-relative path: ${del.result}`,
    ])
    checks.push([
      /path_invalid|not_found/u.test(read3.result),
      `read after delete fails: ${read3.status} ${read3.result.slice(0, 200)}`,
    ])
    checks.push([
      nodeGlob.result ===
        `1:| Path | Kind |\n2:| --- | --- |\n3:| ${path.join(ROOT_A, 'src/lib.rs')} | file |\n4:| ${path.join(ROOT_A, 'src/sample.rs')} | file |`,
      `a node glob answers the target's absolute spelling: ${nodeGlob.result.slice(0, 400)}`,
    ])
    checks.push([
      nodeRead.result === '1:// 😀x',
      `the absolute row copies back into read on the node target: ${nodeRead.result.slice(0, 200)}`,
    ])
    checks.push([
      !fs.existsSync(path.join(ROOT_A, 'cycle.rs')),
      'node-side: cycle.rs is gone from disk',
    ])
    checks.push([
      globSame.result ===
        '1:| Path | Kind |\n2:| --- | --- |\n3:| notes/同名.txt | file |\n4:| src/同名.txt | file |',
      `glob keeps same-basename files distinct at workspace-relative paths: ${globSame.result.slice(0, 300)}`,
    ])
    checks.push([
      globPunct.result.includes('notes/中文 空:星*&#124;.txt') &&
        globPunct.result.includes('| file |'),
      `the glob table escapes the pipe in its Markdown cell: ${globPunct.result.slice(0, 300)}`,
    ])
    checks.push([
      /grep|read/.test(grepAll.tool) &&
        grepAll.result ===
          '1:    notes/中文 空:星*|.txt:1: needle: 中文 alpha\n' +
            '2:    notes/中文 空:星*|.txt:2: second needle\n' +
            '3:    notes/同名.txt:1: needle notes\n' +
            '4:    src/同名.txt:1: needle src' &&
        !grepAll.result.includes('\r'),
      `grep rows keep raw punctuation paths, line numbers, and no CR: ${grepAll.result.slice(0, 400)}`,
    ])
    checks.push([
      grepPage.result ===
        '3:    notes/同名.txt:1: needle notes\nnext: grep { target: "ws:root", path: ".", pattern: "needle", selector: ["4-4"] }',
      `a grep selector serves only its row plus continuation: ${grepPage.result.slice(0, 300)}`,
    ])
    checks.push([
      grepEmpty.status === 'completed' && grepEmpty.result === '',
      `a grep selector past EOF is an empty completed page: ${grepEmpty.status} ${JSON.stringify(grepEmpty.result)}`,
    ])
    checks.push([
      readPunct.result === '1:needle: 中文 alpha\n2:second needle',
      `the punctuation path reads through CRLF without its CR: ${readPunct.result}`,
    ])
    checks.push([
      editPunct.result.includes('edited notes/中文 空:星*|.txt (1 replacements)') &&
        readPunct2.result === '1:needle: 中文 alpha\n2:edited needle',
      `grep -> read -> edit keeps the literal path and version: ${editPunct.result} / ${readPunct2.result}`,
    ])
    checks.push([
      blindSearchEdit.result.includes('precondition_failed') &&
        blindSearchEdit.result.includes('not_observed'),
      `a grep hit does not authorize an edit before a read: ${blindSearchEdit.result.slice(0, 300)}`,
    ])
    checks.push([
      editNote.result.includes('edited notes/同名.txt (1 replacements)') &&
        readNote.result === '1:needle notes' &&
        readNote2.result === '1:edited notes',
      `read then edit observes the file: ${editNote.result} / ${readNote2.result}`,
    ])
    checks.push([
      readSource.result === '1:needle src' &&
        shellChange.result.includes('[exit 0]') &&
        staleEdit.result.includes('precondition_failed') &&
        staleEdit.result.includes('stale_version') &&
        readSourceAfter.result === '1:external',
      `an external change after read yields stale_version and keeps the new bytes: ${staleEdit.result.slice(0, 300)} / ${readSourceAfter.result}`,
    ])
    checks.push([
      blindEdit.result.includes('precondition_failed') &&
        blindEdit.result.includes('not_observed') &&
        readBlind.result === '1:blind-v1',
      `blind edit of an unread file is refused: ${blindEdit.result.slice(0, 300)}`,
    ])
    checks.push([
      readRecreate.result === '1:recreate-v1' &&
        delRecreate.result.startsWith('deleted 1 entries under recreate.txt') &&
        writeRecreate.result.startsWith('wrote recreate.txt') &&
        readRecreate2.result === '1:recreate-v2',
      `delete forgets the old version and the next write is a guarded create: ${delRecreate.result} / ${writeRecreate.result} / ${readRecreate2.result}`,
    ])
    checks.push([
      readCross.result === '1:cross-v1' &&
        spawn.result.includes('started subagent') &&
        /^\[(ready|message)\]/u.test(waitChild.result) &&
        crossParentEdit.result.includes('edit_no_match') &&
        !crossParentEdit.result.includes('stale_version'),
      `cross-Agent write refreshes the shared observation before the parent edits: ${waitChild.result} / ${crossParentEdit.result.slice(0, 300)}`,
    ])
    checks.push([
      sharedParentEdit.result.startsWith('edited shared.txt (1 replacements)') &&
        fs.readFileSync(path.join(ROOT_A, CROSS_FILE), 'utf8') === 'cross-child\n' &&
        fs.readFileSync(path.join(ROOT_A, SHARED_FILE), 'utf8') === 'shared-parent\n',
      `a child's read authorizes the parent's edit on the shared link: ${sharedParentEdit.result}`,
    ])
    checks.push([
      aliasReadB.result === '1:alias-b-v1' &&
        aliasReadLink.result === '1:alias-a-v1' &&
        aliasRetarget.result.includes('[exit 0]') &&
        aliasWrite.result.includes('precondition_failed') &&
        aliasWrite.result.includes('stale_version') &&
        aliasReadBAfter.result === '1:alias-b-v1' &&
        fs.readFileSync(path.join(ROOT_A, SYMLINK_TARGET_B), 'utf8') === 'alias-b-v1\n' &&
        fs.readlinkSync(path.join(ROOT_A, SYMLINK_LINK)) === SYMLINK_TARGET_B,
      `a retargeted symlink rejects the stale requested-path guard and keeps B: ${aliasWrite.result.slice(0, 300)} / ${aliasReadBAfter.result}`,
    ])
    return checks
  },
}
