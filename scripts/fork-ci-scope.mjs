/**
 * Classify a Fork CI pull-request diff using only Node built-ins (runs before `pnpm install`).
 *
 * `push` to `custom` and `workflow_dispatch` always emit `mode=full` so trunk verification remains
 * exhaustive. Pull requests are classified into:
 *   - `docs`: only documentation, website, Agent Notes, Markdown, or `.i18n.yaml` files changed.
 *   - `scoped`: only files under `packages/<group>/<pkg>/` or `apps/<app>/` changed (no root config,
 *     lockfile, `scripts/`, `vendor/`, `native/`, or `.github/` changes). Computes transitive
 *     workspace dependents from `package.json` manifests so Vitest can target affected directories
 *     directly without paying `vitest --changed`'s full-monorepo module-graph parse.
 *   - `full`: everything else.
 */

import { execFileSync } from 'node:child_process'
import { appendFileSync, globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const MAX_SCOPED_UNIT_TARGETS = 35
const DOC_ONLY_PATH = /^(?:docs\/|website\/|\.agents\/notes\/|[^/]+\.(?:md|i18n\.yaml)$|.*\/[^/]+\.(?:md|i18n\.yaml)$)/
const SCOPED_PACKAGE_PATH = /^(?:packages\/[^/]+\/[^/]+\/|apps\/[^/]+\/)/
const MANIFEST_OR_DOC_IN_PACKAGE = /(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|[^/]+\.(?:md|i18n\.yaml))$/

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function tryGit(args) {
  try {
    return git(args)
  } catch {
    return undefined
  }
}

function resolveBaseRef(explicitBase) {
  if (explicitBase) return explicitBase
  // On GitHub Actions `pull_request`, HEAD is refs/pull/<n>/merge and HEAD^1 is the base branch tip.
  if (tryGit(['rev-parse', '--verify', '-q', 'HEAD^2'])) return 'HEAD^1'
  const baseBranch = process.env.GITHUB_BASE_REF || 'custom'
  if (tryGit(['rev-parse', '--verify', '-q', `origin/${baseBranch}`])) return `origin/${baseBranch}`
  return undefined
}

function collectTransitiveWorkspaceTargets(root, seedDirs) {
  const manifestPaths = globSync(['packages/*/*/package.json', 'apps/*/package.json', 'vendor/*/package.json'], { cwd: root })
  const dirByName = new Map()
  const nameByDir = new Map()
  const reverseDeps = new Map()
  const manifests = []

  for (const rel of manifestPaths) {
    const normalized = rel.replaceAll('\\', '/')
    const dir = dirname(normalized)
    const pkg = JSON.parse(readFileSync(resolve(root, normalized), 'utf8'))
    if (typeof pkg.name !== 'string') continue
    dirByName.set(pkg.name, dir)
    nameByDir.set(dir, pkg.name)
    manifests.push({ name: pkg.name, pkg })
  }

  const directDevDependents = new Map()
  for (const { name, pkg } of manifests) {
    const runtimeDeps = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ])
    for (const dep of runtimeDeps) {
      if (!dirByName.has(dep)) continue
      let set = reverseDeps.get(dep)
      if (!set) {
        set = new Set()
        reverseDeps.set(dep, set)
      }
      set.add(name)
    }
    for (const dep of Object.keys(pkg.devDependencies ?? {})) {
      if (!dirByName.has(dep)) continue
      let set = directDevDependents.get(dep)
      if (!set) {
        set = new Set()
        directDevDependents.set(dep, set)
      }
      set.add(name)
    }
  }

  const visitedNames = new Set()
  const queue = []
  const resultDirs = new Set()
  for (const dir of seedDirs) {
    resultDirs.add(dir)
    const name = nameByDir.get(dir)
    if (name && !visitedNames.has(name)) {
      visitedNames.add(name)
      queue.push(name)
      for (const devDep of directDevDependents.get(name) ?? []) {
        const devDir = dirByName.get(devDep)
        if (devDir && !devDir.startsWith('vendor/')) resultDirs.add(devDir)
      }
    }
  }

  while (queue.length > 0) {
    const current = queue.shift()
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (visitedNames.has(dependent)) continue
      visitedNames.add(dependent)
      queue.push(dependent)
      const depDir = dirByName.get(dependent)
      if (depDir && !depDir.startsWith('vendor/')) resultDirs.add(depDir)
    }
  }

  return [...resultDirs].sort()
}

export function classifyScope(options = {}) {
  const root = options.root ?? process.cwd()
  const eventName = options.eventName ?? process.env.GITHUB_EVENT_NAME ?? 'push'
  if (eventName !== 'pull_request' && !options.changedFiles && !options.range) {
    return { mode: 'full', fastStatic: false, unitTargets: '' }
  }

  let files = options.changedFiles
  let diffRange = options.range
  if (!files) {
    if (!diffRange) {
      const baseRef = resolveBaseRef(options.baseRef)
      if (!baseRef) return { mode: 'full', fastStatic: false, unitTargets: '' }
      diffRange = `${baseRef}...HEAD`
      if (baseRef === 'HEAD^1') diffRange = 'HEAD^1..HEAD'
    }
    const raw = tryGit(['diff', '--name-only', diffRange])
    if (raw === undefined) return { mode: 'full', fastStatic: false, unitTargets: '' }
    files = raw.split('\n').map(line => line.trim()).filter(Boolean)
  }

  if (files.length === 0) {
    return { mode: 'full', fastStatic: false, unitTargets: '' }
  }

  if (files.every(file => DOC_ONLY_PATH.test(file))) {
    return { mode: 'docs', fastStatic: false, unitTargets: '' }
  }

  if (files.every(file => SCOPED_PACKAGE_PATH.test(file))) {
    const seedDirs = new Set()
    for (const file of files) {
      const parts = file.split('/')
      seedDirs.add(parts[0] === 'apps' ? `${parts[0]}/${parts[1]}` : `${parts[0]}/${parts[1]}/${parts[2]}`)
    }
    const affected = collectTransitiveWorkspaceTargets(root, seedDirs)
    const unitTargets = affected.length > 0 && affected.length <= MAX_SCOPED_UNIT_TARGETS
      ? affected.join(' ')
      : ''

    let fastStatic = !files.some(file => MANIFEST_OR_DOC_IN_PACKAGE.test(file))
    if (fastStatic && diffRange) {
      const codeDiff = tryGit(['diff', '-U0', diffRange, '--', '*.ts', '*.tsx', '*.mts', '*.cts']) ?? ''
      const touchesSurface = codeDiff
        .split('\n')
        .some(line => (line.startsWith('+') || line.startsWith('-'))
          && !line.startsWith('+++')
          && !line.startsWith('---')
          && (/^[+-]\s*(?:export|import)\b/.test(line) || /\b(?:import|require)\s*\(/.test(line)))
      if (touchesSurface) fastStatic = false
    }

    return { mode: 'scoped', fastStatic, unitTargets }
  }

  return { mode: 'full', fastStatic: false, unitTargets: '' }
}

if (import.meta.main) {
  const rangeArg = process.argv[2]
  const result = classifyScope(rangeArg ? { eventName: 'pull_request', range: rangeArg } : {})
  console.log(`fork-ci-scope: mode=${result.mode} fastStatic=${String(result.fastStatic)} unitTargets=${JSON.stringify(result.unitTargets)}`)
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `mode=${result.mode}\nfast_static=${String(result.fastStatic)}\nunit_targets=${result.unitTargets}\n`,
    )
  }
}
