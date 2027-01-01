import type { DatabaseSync } from 'node:sqlite'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { readingWidth, type BrowserSettingsSnapshot } from '../../shared/backup.js'

export const browserSettingsSchema = z.object({
  version: z.literal(1),
  readingPreferences: z.object({
    size: z.number().int().min(15).max(28),
    widthPercent: z.number().int().min(readingWidth.min).max(readingWidth.max).multipleOf(readingWidth.step).optional(),
    theme: z.enum(['paper', 'white', 'night']),
  }).strict().optional(),
  recentGroup: z.string().max(200).optional(),
}).strict()

export function readReadingPreferences(db: DatabaseSync): BrowserSettingsSnapshot | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reading_preferences'").get()) return null
  const row = db.prepare('SELECT value FROM reading_preferences WHERE singleton=1').get()
  if (!row) return null
  const result = browserSettingsSchema.safeParse(JSON.parse(String(row.value)))
  if (!result.success) throw new Error('阅读偏好记录格式无效。')
  return result.data
}

export function writeReadingPreferences(db: DatabaseSync, settings: BrowserSettingsSnapshot) {
  db.prepare(`
    INSERT INTO reading_preferences (singleton, value) VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET value=excluded.value
  `).run(JSON.stringify(settings))
}

export function registerReadingPreferences(app: FastifyInstance, db: DatabaseSync): void {
  app.get('/api/reading-preferences', async (): Promise<BrowserSettingsSnapshot> =>
    readReadingPreferences(db) ?? { version: 1 })

  app.put('/api/reading-preferences', async (request, reply) => {
    const input = browserSettingsSchema.safeParse(request.body)
    if (!input.success) return reply.code(422).send({ error: '请检查阅读偏好格式。' })
    const current = readReadingPreferences(db)
    // A source-mode browser can seed its old settings once, even with several tabs open.
    if (request.headers['if-none-match'] === '*' && current) return current
    const next = { ...current, ...input.data }
    writeReadingPreferences(db, next)
    return next
  })
}
