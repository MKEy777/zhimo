import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

// Keep the same order as modelSettings().catalog(): explicit default, primary,
// then the oldest profile. A saved primary supersedes its legacy row.
export function selectedProfile(db) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'")
  const profiles = hasTable.get('agent_model_profile')
    ? db.prepare('SELECT * FROM agent_model_profile ORDER BY rowid').all() : []
  const preferred = hasTable.get('agent_default_profile') &&
    db.prepare('SELECT profile_id FROM agent_default_profile WHERE singleton=1').get()?.profile_id
  return profiles.find(row => row.id === preferred) ?? profiles.find(row => row.id === 'primary') ??
    (hasTable.get('agent_model') ? db.prepare('SELECT * FROM agent_model WHERE singleton=1').get() : undefined) ??
    profiles[0]
}

// The first-use form saves named profiles. Older installations have only
// agent_model. Read just the selected profile and its endpoint-bound record.
export function liveModel() {
  if (!process.argv.includes('--live')) throw Error('Reading the configured model requires --live')
  const db = new DatabaseSync(fileURLToPath(new URL('../../.local/studio.sqlite3', import.meta.url)), { readOnly: true })
  try {
    db.exec('BEGIN')
    const selected = selectedProfile(db)
    if (!selected) throw Error('请先在知墨中配置默认主模型。')
    if (selected.options) {
      const { extraModels, defaultIndex, ...primary } = JSON.parse(selected.options)
      const choice = extraModels?.[defaultIndex - 1]
      if (choice) {
        const { id, model, ...options } = choice
        selected.model = model
        selected.options = JSON.stringify({ ...options, name: model })
      }
    }
    const keyId = selected.id && selected.id !== 'primary'
      ? 'profile:' + selected.id + ':' + selected.endpoint : selected.endpoint
    const encrypted = db.prepare('SELECT ciphertext FROM agent_credential WHERE endpoint=?').get(keyId)
    return { selected, keyId, ciphertext: encrypted?.ciphertext }
  } finally { db.close() }
}
