import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { CODEX_PROJECT_MIGRATION, CORE_MIGRATIONS, runMigrations } from '../server/backup/migrate.js'

function oldLibrary() {
  const db = new DatabaseSync(':memory:')
  runMigrations(db, CORE_MIGRATIONS.filter(step => step.version < 6))
  db.exec("INSERT INTO agent_thread VALUES ('learning','api-1','保留这条旧会话',1)")
  return db
}

test('v6 在旧库建出六张空表，重开保留 API 会话和已有项目', t => {
  const db = oldLibrary()
  t.after(() => db.close())
  assert.deepEqual(runMigrations(db).appliedVersions, [6])
  for (const suffix of ['', '_session', '_turn', '_writer', '_delivery', '_operation']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM agent_project' + suffix).get()?.total, 0)
  }
  db.exec("INSERT INTO agent_project(id, environment, account) VALUES ('p','env','account')")
  CODEX_PROJECT_MIGRATION.apply(db)
  assert.deepEqual(runMigrations(db).appliedVersions, [])
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM schema_migration WHERE version=6').get()?.total, 1)
  assert.equal(db.prepare('SELECT title FROM agent_thread').get()?.title, '保留这条旧会话')
  assert.equal(db.prepare('SELECT id FROM agent_project').get()?.id, 'p')
})

test('v6 建表失败回滚后旧库可读，修复冲突可再次迁移', t => {
  const db = oldLibrary()
  t.after(() => db.close())
  db.exec('CREATE TABLE agent_project_session(id TEXT)')
  assert.throws(() => runMigrations(db), /v6 codex-project-records.*回滚/)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_project'").get(), undefined)
  assert.equal(db.prepare('SELECT max(version) AS v FROM schema_migration').get()?.v, 5)
  assert.equal(db.prepare('SELECT title FROM agent_thread').get()?.title, '保留这条旧会话')
  db.exec('DROP TABLE agent_project_session')
  assert.deepEqual(runMigrations(db).appliedVersions, [6])
})
