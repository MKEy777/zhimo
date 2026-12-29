import { DatabaseSync } from 'node:sqlite'

// QMD 2.9 uses the synchronous better-sqlite3 subset below. SQLite's vec0
// virtual table requires INTEGER values for rowid and partition keys.
function bind(value) {
  if (Number.isSafeInteger(value)) return BigInt(value)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, bind(entry)]))
  }
  return value
}

export default class QmdDatabase extends DatabaseSync {
  #savepoint = 0

  constructor(path) {
    super(path, { allowExtension: true })
    this.enableLoadExtension(false)
  }

  get inTransaction() { return this.isTransaction }

  loadExtension(path) {
    this.enableLoadExtension(true)
    try {
      super.loadExtension(path)
    } finally {
      this.enableLoadExtension(false)
    }
  }

  prepare(sql) {
    const statement = super.prepare(sql)
    return {
      get: (...params) => statement.get(...params.map(bind)),
      all: (...params) => statement.all(...params.map(bind)),
      run: (...params) => statement.run(...params.map(bind)),
      iterate: (...params) => statement.iterate(...params.map(bind)),
    }
  }

  transaction(task) {
    const run = (mode, args) => {
      const savepoint = this.isTransaction ? 'qmd_savepoint_' + ++this.#savepoint : undefined
      this.exec(savepoint ? 'SAVEPOINT ' + savepoint : 'BEGIN ' + mode)
      try {
        const result = task(...args)
        this.exec(savepoint ? 'RELEASE ' + savepoint : 'COMMIT')
        return result
      } catch (error) {
        if (this.isTransaction) {
          this.exec(savepoint ? 'ROLLBACK TO ' + savepoint + '; RELEASE ' + savepoint : 'ROLLBACK')
        }
        throw error
      }
    }
    const deferred = (...args) => run('DEFERRED', args)
    deferred.immediate = (...args) => run('IMMEDIATE', args)
    return deferred
  }
}
