import path from 'node:path'

export const questions = path.resolve(import.meta.dirname, '..', '..', 'questions')
export const tasks = ['code', 'cli', 'computer', 'repair', 'drift', 'impact', 'memory'] as const
export type Task = (typeof tasks)[number]

export interface GradeVerdict {
  pass: boolean
  output?: string | undefined
  criterion: string
  detail?: string | undefined
  resultBytes?: number | undefined
}
