export const durationMinutes = 120
export const sampleIntervalMs = 30_000
const minute = 60_000

export const operations = {
  scroll: 600, contents: 60, term: 100, source: 100, graph: 60, search: 80,
  highlight: 40, note: 30, switchGroup: 20, reopenWorkbench: 20, rewrite: 20,
}

const latencyLimits = { term: 200, source: 300, selection: 100, search: 300, note: 200,
  apply: 300, undo: 300, saved: 500 }

export function plan(minutes) {
  const actions = []
  const totalMs = minutes * minute
  const targets = {}
  const distribution = Object.entries(operations)
  for (const [index, [name, count]] of distribution.entries()) {
    const target = targets[name] = Math.max(1, Math.ceil(count * minutes / durationMinutes))
    for (let i = 0; i < target; i++) {
      const offset = (index + 1) / (distribution.length + 1)
      actions.push({ name, index: i, atMs: (i + offset) * totalMs / target })
    }
  }
  return { totalMs, targets, actions: actions.sort((a, b) => a.atMs - b.atMs) }
}

export function percentile(values, fraction) {
  if (!values.length) return null
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]
}

function windowed(entries, start, end) {
  return entries.filter(row => row.elapsedMs >= start * minute && row.elapsedMs <= end * minute)
}

function latencyStats(entries) {
  return { count: entries.length, p95Ms: percentile(entries.map(row => row.ms), .95) }
}

export function summarize({ fullRun, targets, events, samples, issues, elapsedMs, persistence, totalMs }) {
  const checks = []
  const counts = {}
  for (const [name, target] of Object.entries(targets)) {
    const actual = events.filter(row => row.operation === name).length
    counts[name] = { target, actual }
    checks.push({ name: `count.${name}`, passed: actual >= target })
  }
  const names = new Set([...Object.keys(latencyLimits), ...events.flatMap(row => Object.keys(row.latency))])
  const latency = {}
  for (const name of names) {
    const series = events.filter(row => name in row.latency).map(row => ({ elapsedMs: row.elapsedMs, ms: row.latency[name] }))
    const all = latencyStats(series)
    const early = latencyStats(windowed(series, 15, 30))
    const late = latencyStats(windowed(series, 105, 120))
    const degradation = early.p95Ms > 0 && late.count ? late.p95Ms / early.p95Ms - 1 : null
    const limitMs = latencyLimits[name] ?? null
    latency[name] = { all, early, late, degradation, limitMs }
    if (fullRun) {
      checks.push({ name: `latency.${name}.degradation`, passed: degradation !== null && degradation <= .30 })
      if (limitMs !== null) checks.push({ name: `latency.${name}.limit`, passed: all.count > 0 && all.p95Ms <= limitMs })
    }
  }
  const memory = {}
  for (const [role, limitMiB] of [['node', 150], ['browser', 250]]) {
    const median = rows => percentile(rows.map(row => row[role].workingSetBytes / 2 ** 20), .5)
    // Use the sample's scheduled boundary only if the capture itself started near it.
    const onTime = samples.filter(row => row[role] && row.elapsedMs - row.scheduledMs < 3000)
      .map(row => ({ ...row, elapsedMs: row.scheduledMs }))
    const early = windowed(onTime, 15, 30)
    const late = windowed(onTime, 105, 120)
    const earlyMiB = median(early)
    const lateMiB = median(late)
    const growthMiB = earlyMiB === null || lateMiB === null ? null : lateMiB - earlyMiB
    memory[role] = { earlySamples: early.length, lateSamples: late.length, earlyMiB, lateMiB, growthMiB, limitMiB }
    if (fullRun) checks.push({ name: `memory.${role}`, passed: growthMiB !== null && growthMiB <= limitMiB })
  }
  if (fullRun) checks.push({ name: 'duration', passed: elapsedMs >= durationMinutes * minute })
  const expectedSamples = Math.floor(totalMs / sampleIntervalMs) + 1
  const slots = new Set(samples.filter(row => row.node && row.browser &&
    row.elapsedMs >= row.scheduledMs - 10 && row.elapsedMs - row.scheduledMs < 3000).map(row => row.scheduledMs))
  checks.push({ name: 'resources', passed: Array.from({ length: expectedSamples }, (_, i) => slots.has(i * sampleIntervalMs)).every(Boolean) })
  checks.push({ name: 'persistence', passed: persistence === true }, { name: 'issues', passed: issues.length === 0 })
  const passed = checks.every(row => row.passed)
  return { status: passed ? fullRun ? 'passed' : 'short-run' : 'failed', counts, latency, memory, checks }
}
