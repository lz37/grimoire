import { expect, it } from 'vitest'

import { webRequest } from '#dsh-grimoire/web/contract'

import { claimedDraft, referenceChip } from './reference-draft.ts'
import { REFERENCES_TOKEN } from './slash.ts'

import type { WebDirectoryEntry, WebReference } from '#dsh-grimoire/web/contract'

const signal = new AbortController().signal

it('sends only actual chips as references and retains cross-node bindings in draft order', async () => {
  const first = {
    target: 'node:a',
    path: '/project',
    type: 'directory',
    binding: 'a-project',
  } satisfies WebReference
  const second = {
    target: 'node:b',
    path: '/project/readme',
    type: 'file',
    binding: 'b-readme',
  } satisfies WebReference
  const listed = { ...first, name: 'project' } satisfies WebDirectoryEntry
  const left = referenceChip(listed)
  const right = referenceChip(second)
  const token = REFERENCES_TOKEN
  const beforeLeft = `${left.clipboardText} is the literal label; compare `
  const beforeRight = ' against '
  const args = `${beforeLeft}${left.clipboardText}${beforeRight}${right.clipboardText}`
  const draft = `${token}${args}`
  const offsets = token.length + beforeLeft.length
  const answer = await claimedDraft(
    {
      draft,
      occurrences: [
        { ...left, occurrenceId: 1, offset: offsets, length: left.clipboardText.length },
        {
          ...right,
          occurrenceId: 2,
          offset: offsets + left.clipboardText.length + beforeRight.length,
          length: right.clipboardText.length,
        },
      ],
    },
    args,
    async () => {
      throw new Error('Structured Grimoire chips cannot use an unrelated serializer.')
    },
    signal,
  )
  const submission = webRequest.parse({ op: 'submit', sessionId: 'root', ...answer })
  expect(submission).toMatchObject({
    text: `${beforeLeft}${beforeRight}`,
    references: [first, second],
  })
})

it('serializes native chips into text without changing the order of bound paths', async () => {
  const directory = {
    target: 'node:a',
    path: '/project',
    type: 'directory',
    binding: 'a-project',
  } satisfies WebReference
  const chip = referenceChip(directory)
  const label = '[native file]'
  const sentence = 'Compare '
  const conjunction = ' with '
  const args = `${sentence}${label}${conjunction}${chip.clipboardText}.`
  const offset = REFERENCES_TOKEN.length + sentence.length
  const answer = await claimedDraft(
    {
      draft: `${REFERENCES_TOKEN}${args}`,
      occurrences: [
        {
          source: 'native',
          ref: 'file-a',
          label,
          appearance: 'file',
          clipboardText: label,
          occurrenceId: 1,
          offset,
          length: label.length,
        },
        {
          ...chip,
          occurrenceId: 2,
          offset: offset + label.length + conjunction.length,
          length: chip.clipboardText.length,
        },
      ],
    },
    args,
    async (source, reference) => `<${source}:${reference}>`,
    signal,
  )
  expect(answer).toEqual({ text: 'Compare <native:file-a> with .', references: [directory] })
})

it('refuses a malformed restored chip rather than sending its human-readable label', async () => {
  const removed = referenceChip({
    target: 'ws:old',
    path: 'review',
    type: 'file',
    binding: 'original',
  })
  const args = `Review ${removed.clipboardText}`
  await expect(
    claimedDraft(
      {
        draft: `${REFERENCES_TOKEN}${args}`,
        occurrences: [
          {
            ...removed,
            ref: '{"target":"ws:old","path":"review","type":"file"}',
            occurrenceId: 1,
            offset: REFERENCES_TOKEN.length + 'Review '.length,
            length: removed.clipboardText.length,
          },
        ],
      },
      args,
      async () => {
        throw new Error('Only the complete bound chip is valid.')
      },
      signal,
    ),
  ).rejects.toThrow('Remove it and select the path again')
})
