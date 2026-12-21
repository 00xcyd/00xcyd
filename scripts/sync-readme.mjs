/**
 * Keep the profile README in sync with GitHub and with the portfolio.
 *
 * Every block is rewritten only between its markers, in one of two kinds:
 *
 *  - fed by the portfolio (writing, recent) or by the repo and shipped-project lists
 *    (projects): always regenerated from the source;
 *  - facts-driven (stack, now, upstream, shipped): the narrative lives in
 *    data/facts.json, and every state (merged or open, latest release, repo
 *    visibility, branch existence) and every badge is read live from GitHub.
 *
 * Card images are cache-busted by a content hash, so GitHub's image proxy serves
 * a fresh card as soon as the stats change. A failed fetch keeps the committed
 * block, so one flaky request never blanks the profile.
 */
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'

const USER = process.env.GITHUB_USER || '00xcyd'
const SITE = process.env.PORTFOLIO_URL || 'https://00xcyd.github.io'
const README = 'README.md'
const FACTS = 'data/facts.json'
const PROJECTS = ['<!-- projects:start -->', '<!-- projects:end -->']
const WRITING = ['<!-- writing:start -->', '<!-- writing:end -->']
const ACTIVITY = ['<!-- activity:start -->', '<!-- activity:end -->']
const STACK = ['<!-- stack:start -->', '<!-- stack:end -->']
const ABOUT = ['<!-- about:start -->', '<!-- about:end -->']
const EXPERIENCE = ['<!-- experience:start -->', '<!-- experience:end -->']
const EDUCATION = ['<!-- education:start -->', '<!-- education:end -->']
const NOW = ['<!-- now:start -->', '<!-- now:end -->']
const UPSTREAM = ['<!-- upstream:start -->', '<!-- upstream:end -->']
const SHIPPED = ['<!-- shipped:start -->', '<!-- shipped:end -->']
const EXCLUDE = new Set([USER, `${USER}.github.io`])
const PROJECT_LIMIT = 11
const WRITING_LIMIT = 4
const ACTIVITY_LIMIT = 4
const DISCOVER_DAYS = 180
const DISCOVER_LIMIT = 8
const GROUPS = ['languages', 'frameworks & runtime', 'infrastructure & data']

// Badges for what GitHub reports. A language or topic without an entry here still
// gets a plain badge (languages) or is skipped (topics), never a guessed logo.
const LANGUAGE_BADGES = {
  TypeScript: { group: 'languages', logo: 'typescript', color: '3178C6' },
  JavaScript: { group: 'languages', logo: 'javascript', color: 'F7DF1E', text: 'black' },
  Python: { group: 'languages', logo: 'python', color: '3776AB' },
  Rust: { group: 'languages', logo: 'rust', color: '000000' },
  C: { group: 'languages', logo: 'c', color: '555555' },
  Shell: { group: 'languages', logo: 'gnubash', color: '4EAA25' },
  Ruby: { group: 'languages', logo: 'ruby', color: 'CC342D' },
}
const TOPIC_BADGES = {
  fastapi: { label: 'FastAPI', group: 'frameworks & runtime', logo: 'fastapi', color: '009688' },
  stripe: { label: 'Stripe', group: 'infrastructure & data', logo: 'stripe', color: '635BFF' },
  homebrew: { label: 'Homebrew', group: 'infrastructure & data', logo: 'homebrew', color: 'FBB040', text: 'black' },
  nextjs: { label: 'Next.js', group: 'frameworks & runtime', logo: 'next.js', color: '000000' },
  react: { label: 'React', group: 'frameworks & runtime', logo: 'react', color: '61DAFB', text: 'black' },
  tailwindcss: { label: 'Tailwind CSS', group: 'frameworks & runtime', logo: 'tailwindcss', color: '06B6D4' },
  docker: { label: 'Docker', group: 'infrastructure & data', logo: 'docker', color: '2496ED' },
  kubernetes: { label: 'Kubernetes', group: 'infrastructure & data', logo: 'kubernetes', color: '326CE5' },
  terraform: { label: 'Terraform', group: 'infrastructure & data', logo: 'terraform', color: '7B42BC' },
  postgresql: { label: 'PostgreSQL', group: 'infrastructure & data', logo: 'postgresql', color: '4169E1' },
  vagrant: { label: 'Vagrant', group: 'infrastructure & data', logo: 'vagrant', color: '1563FF' },
  ollama: { label: 'Ollama', group: 'frameworks & runtime', logo: 'ollama', color: '000000' },
}
// Markup and config files are not a stack: they would badge every site and README.
const IGNORED_LANGUAGES = new Set(['HTML', 'CSS', 'Markdown', 'JSON', 'YAML', 'Makefile', 'Dockerfile', 'Batchfile', 'TeX', 'SCSS'])
const LANGUAGE_SHARE_MIN = 0.01

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
const headers = {
  Accept: 'application/vnd.github+json',
  'User-Agent': `${USER}-profile-readme`,
  'X-GitHub-Api-Version': '2022-11-28',
}
if (token) headers.Authorization = `Bearer ${token}`

const today = () => new Date().toISOString().slice(0, 10)

function cell(text) {
  return String(text || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

function absolute(url) {
  return url.startsWith('http') ? url : `${SITE}${url}`
}

/** GET a JSON resource. A 404 is a normal answer here (null); other failures throw. */
async function get(url) {
  const res = await fetch(url, { headers })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  return res.json()
}

async function required(url) {
  const data = await get(url)
  if (data === null) throw new Error(`not found: ${url}`)
  return data
}

async function fetchRepos() {
  const raw = await required(`https://api.github.com/users/${USER}/repos?per_page=100&sort=pushed`)
  return raw.filter(repo => !repo.fork && !repo.archived && !EXCLUDE.has(repo.name))
}

/** The repos pinned on the profile, in pin order. The pins are the account owner's own curation. */
async function fetchPinned() {
  if (!token) return []
  const query = `query($login: String!) {
    user(login: $login) {
      pinnedItems(first: 6, types: REPOSITORY) { nodes { ... on Repository { name } } }
    }
  }`
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { login: USER } }),
  })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for graphql pinnedItems`)
  const json = await res.json()
  return (json.data?.user?.pinnedItems?.nodes || []).map(node => node?.name).filter(Boolean)
}

async function fetchProjects(facts) {
  const [repos, pinned] = await Promise.all([fetchRepos(), fetchPinned().catch(() => [])])
  const settings = facts?.projects || {}
  const ignore = new Set([...EXCLUDE, ...(settings.ignore || [])])
  const curated = (settings.include || []).filter(item => item?.name && item?.url)
  const curatedNames = new Set(curated.map(item => item.name))
  const stackOverrides = settings.stack || {}
  const rank = new Map(pinned.map((name, index) => [name, index]))

  const row = ({ name, url, description, stack, stars }) => {
    const stackCell = stack ? `\`${cell(stack)}\`` : ''
    return `| **[${cell(name)}](${url})** | ${cell(description) || '—'} | ${stackCell} | ${stars || ''} |`
  }
  const usable = repos.filter(repo => !ignore.has(repo.name) && !curatedNames.has(repo.name))

  // Pinned flagships keep their pin order, curated shipped products follow, and
  // the newest public pushes fill whatever room is left.
  const pinnedRows = usable
    .filter(repo => rank.has(repo.name))
    .sort((a, b) => rank.get(a.name) - rank.get(b.name))
    .map(repo =>
      row({
        name: repo.name,
        url: repo.html_url,
        description: repo.description,
        stack: stackOverrides[repo.name] || repo.language,
        stars: repo.stargazers_count > 0 ? `★ ${repo.stargazers_count}` : '',
      }),
    )
  const curatedRows = curated.map(item =>
    row({
      name: item.name,
      url: item.url,
      description: item.description,
      stack: item.stack,
      stars: item.stars ? `★ ${item.stars}` : '',
    }),
  )
  const newestRows = usable
    .filter(repo => !rank.has(repo.name))
    .sort((a, b) => b.pushed_at.localeCompare(a.pushed_at))
    .map(repo =>
      row({
        name: repo.name,
        url: repo.html_url,
        description: repo.description,
        stack: stackOverrides[repo.name] || repo.language,
        stars: repo.stargazers_count > 0 ? `★ ${repo.stargazers_count}` : '',
      }),
    )

  return [...pinnedRows, ...curatedRows, ...newestRows].slice(0, PROJECT_LIMIT)
}

async function fetchActivity() {
  const res = await fetch(`${SITE}/activity.json`, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} fetching ${SITE}/activity.json`)
  const { activity } = await res.json()

  return (activity || []).slice(0, ACTIVITY_LIMIT).map(event => {
    const day = String(event.at).slice(0, 10)
    return `- [${cell(event.title)}](${event.url}) · \`${day}\``
  })
}

async function fetchWriting() {
  const res = await fetch(`${SITE}/blog.json`, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} fetching ${SITE}/blog.json`)
  const { posts } = await res.json()

  return (posts || [])
    // First-party articles only; external posts stay linked from the site itself.
    .filter(post => !post.external)
    .slice(0, WRITING_LIMIT)
    .map(post => `- **[${cell(post.title)}](${absolute(post.url)})** — ${cell(post.excerpt)}`)
}

/** Bytes per language across the public repos: the same data the top-languages card uses. */
async function languageShares(repos) {
  const shares = new Map()
  const rows = await Promise.all(
    repos.map(repo => get(`https://api.github.com/repos/${USER}/${repo.name}/languages`).catch(() => null)),
  )
  for (const row of rows) {
    for (const [language, bytes] of Object.entries(row || {})) {
      shares.set(language, (shares.get(language) || 0) + bytes)
    }
  }
  return shares
}

function buildStack({ repos, shares, extras }) {
  const entries = []
  const seen = new Set()
  const add = entry => {
    const key = entry.label.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    entries.push(entry)
  }

  // a language counts when a public repo is written in it, or when it is a real share of the bytes
  const primary = new Set(repos.map(repo => repo.language).filter(Boolean))
  const total = [...shares.values()].reduce((sum, bytes) => sum + bytes, 0) || 1
  for (const [language, bytes] of [...shares.entries()].sort((a, b) => b[1] - a[1])) {
    if (IGNORED_LANGUAGES.has(language)) continue
    if (!primary.has(language) && bytes / total < LANGUAGE_SHARE_MIN) continue
    add({ label: language, group: 'languages', color: '555555', ...LANGUAGE_BADGES[language] })
  }
  for (const repo of repos) {
    for (const topic of repo.topics || []) {
      if (TOPIC_BADGES[topic]) add({ ...TOPIC_BADGES[topic] })
    }
  }
  for (const extra of extras) add({ ...extra })
  return entries
}

function badge({ label, logo, color, text }) {
  const shield = encodeURIComponent(label).replace(/-/g, '--')
  const query = ['style=flat-square']
  if (logo) query.push(`logo=${encodeURIComponent(logo)}`, `logoColor=${text === 'black' ? 'black' : 'white'}`)
  return `<img alt="${label}" src="https://img.shields.io/badge/-${shield}-${color}?${query.join('&')}" />`
}

function renderStack(entries) {
  const out = []
  for (const group of GROUPS) {
    const items = entries.filter(entry => entry.group === group)
    if (items.length === 0) continue
    out.push(`<p><strong>${group.replace(/&/g, '&amp;')}</strong></p>`, '', `<p>${items.map(badge).join(' ')}</p>`, '')
  }
  return out.join('\n').trimEnd()
}

function upstreamStatus(item, data) {
  if (item.kind === 'pull') {
    if (data.merged_at) return '**merged**'
    return data.state === 'open' ? 'open' : 'closed without merge'
  }
  if (data.state === 'open') return data.state_reason === 'reopened' ? 'reopened' : 'open'
  return data.state_reason === 'not_planned' ? 'closed as not planned' : '**closed**'
}

async function resolveUpstream(items) {
  return Promise.all(
    items.map(async item => {
      const url = `https://github.com/${item.repo}/${item.kind === 'pull' ? 'pull' : 'issues'}/${item.number}`
      try {
        const path = item.kind === 'pull' ? 'pulls' : 'issues'
        const data = await required(`https://api.github.com/repos/${item.repo}/${path}/${item.number}`)
        return { ...item, url, status: upstreamStatus(item, data) }
      } catch (err) {
        console.warn(`[readme] upstream ${item.repo}#${item.number}: ${err.message}`)
        return { ...item, url, status: 'state unavailable' }
      }
    }),
  )
}

/**
 * Every public PR and issue the account opened outside its own repos, found by search,
 * so new upstream work appears without a manual edit. Curated rows win; this list
 * only adds what is not already in the table, and facts.upstreamIgnore hides the rest.
 */
async function discoverUpstream(curated, ignore) {
  const since = new Date(Date.now() - DISCOVER_DAYS * 864e5).toISOString().slice(0, 10)
  const query = encodeURIComponent(`author:${USER} -user:${USER} is:public created:>=${since}`)
  const data = await required(`https://api.github.com/search/issues?q=${query}&sort=updated&order=desc&per_page=50`)
  const skip = new Set([...curated.map(item => `${item.repo}#${item.number}`), ...ignore].map(key => key.toLowerCase()))
  return data.items
    .map(item => ({
      repo: item.repository_url.replace('https://api.github.com/repos/', ''),
      number: item.number,
      url: item.html_url,
      title: item.title,
      status: discoveredStatus(item),
    }))
    .filter(item => !skip.has(`${item.repo}#${item.number}`.toLowerCase()))
    .slice(0, DISCOVER_LIMIT)
}

function discoveredStatus(item) {
  if (item.pull_request) {
    if (item.pull_request.merged_at) return '**merged**'
    return item.state === 'open' ? 'open' : 'closed without merge'
  }
  if (item.state === 'open') return item.state_reason === 'reopened' ? 'reopened' : 'open'
  return item.state_reason === 'not_planned' ? 'closed as not planned' : '**closed**'
}

function renderUpstream(items, reviewed, discovered) {
  const lines = [
    '| repo | report | outcome |',
    '|---|---|---|',
    ...items.map(item => `| **[${item.repo} #${item.number}](${item.url})** | ${cell(item.report)} | ${item.status} — ${cell(item.outcome)} |`),
  ]
  if (discovered.length) {
    lines.push(
      '',
      `**also opened upstream** · found by search in the last ${DISCOVER_DAYS} days`,
      '',
      ...discovered.map(item => {
        const title = cell(item.title)
        const short = title.length > 110 ? `${title.slice(0, 107).trimEnd()}…` : title
        return `- [${item.repo} #${item.number}](${item.url}) — ${short} · ${item.status}`
      }),
    )
  }
  lines.push('', `<sub>states read live from GitHub on ${today()} · narrative last reviewed ${reviewed || 'never'}.</sub>`)
  return lines.join('\n')
}

async function resolveShipped(items) {
  return Promise.all(
    items.map(async item => {
      const release = await get(`https://api.github.com/repos/${item.repo}/releases/latest`).catch(() => null)
      return {
        ...item,
        tag: release?.tag_name || '',
        date: (release?.published_at || '').slice(0, 10),
        releaseUrl: release?.html_url || '',
      }
    }),
  )
}

function renderShipped(items) {
  const blocks = []
  for (const item of items) {
    const release = item.tag ? `released ${item.date} · [release notes](${item.releaseUrl})` : 'no release yet'
    const demo = item.demo ? ` · [live demo](${item.demo})` : ''
    const write = item.writeup ? ` · [write-up](${item.writeup})` : ''
    blocks.push(
      `**${item.label}${item.tag ? ` ${item.tag}` : ''}** — ${item.summary} · ${release} · [source](https://github.com/${item.repo})${demo}${write}`,
    )
    if (item.detail) blocks.push(item.detail)
  }
  return blocks.join('\n\n')
}

function renderAbout(text) {
  return String(text || '').trim()
}

function renderExperience(items, earlier) {
  const blocks = items.map(item => {
    const head = [
      `**${cell(item.role)}**`,
      item.org ? ` — ${cell(item.org)}` : '',
      item.date ? ` · ${cell(item.date)}` : '',
      item.meta ? ` · ${cell(item.meta)}` : '',
    ].join('')
    const points = (item.points || []).map(point => `- ${cell(point)}`).join('\n')
    return points ? `${head}\n\n${points}` : head
  })
  if (earlier) blocks.push(`<sub>${cell(earlier)}</sub>`)
  return blocks.join('\n\n')
}

function renderEducation(items) {
  return items
    .map(item => {
      const where = [item.school, item.date].filter(Boolean).map(cell).join(' · ')
      return `- **${cell(item.degree)}**${where ? ` — ${where}` : ''}`
    })
    .join('\n')
}

async function resolveNow(items) {
  return Promise.all(
    items.map(async item => {
      if (!item.repo) return { ...item }
      const repo = await get(`https://api.github.com/repos/${item.repo}`).catch(() => null)
      const branch = item.branch
        ? await get(`https://api.github.com/repos/${item.repo}/branches/${item.branch}`).catch(() => null)
        : true
      return {
        ...item,
        // a repo that does not answer publicly is treated as private: no link to it
        isPrivate: repo ? repo.private : true,
        url: repo?.html_url || `https://github.com/${item.repo}`,
        branchOk: Boolean(branch),
      }
    }),
  )
}

function renderNow(items) {
  return items
    .map(item => {
      const named = item.repo && !item.isPrivate ? `**[${item.title}](${item.url})**` : `**${item.title}**`
      const notes = []
      if (item.repo && item.isPrivate) notes.push('private repo')
      if (item.status && item.branchOk !== false) notes.push(item.status)
      const tail = notes.length ? ` (${notes.join(', ')})` : ''
      const link = item.link ? ` [${item.linkLabel}](${item.link})` : ''
      return `${named}${tail} — ${item.text}${link}`
    })
    .join('\n\n')
}

/**
 * Replace the block between two markers. Returns null when the markers are absent,
 * or the unchanged text when the block already matches.
 */
function replaceBlock(readme, [startMarker, endMarker], body) {
  const start = readme.indexOf(startMarker)
  const end = readme.indexOf(endMarker)
  if (start === -1 || end === -1 || end < start) return null

  const block = [startMarker, body, endMarker].join('\n')
  const updated = `${readme.slice(0, start)}${block}${readme.slice(end + endMarker.length)}`
  return { updated, changed: updated !== readme }
}

/** Card images carry a hash of their content, so a changed card gets a fresh URL. */
async function refreshCardStamps(readme) {
  const names = [...new Set([...readme.matchAll(/assets\/[\w.-]+\.svg/g)].map(match => match[0]))]
  let out = readme
  for (const name of names) {
    const hash = createHash('sha1').update(await fs.readFile(name)).digest('hex').slice(0, 10)
    // Replace the whole query chain, not just the first token: older syncs left
    // `?v=a?v=b` behind, and matching only one token kept growing the URL.
    out = out.replace(new RegExp(`${name.replace(/\./g, '\\.')}(?:\\?v=[^"\\s>]+)?`, 'g'), `${name}?v=${hash}`)
  }
  return out
}

async function main() {
  let readme = await fs.readFile(README, 'utf8')
  let changed = false

  const facts = await fs
    .readFile(FACTS, 'utf8')
    .then(text => JSON.parse(text))
    .catch(err => {
      console.warn(`[readme] facts unavailable, facts-driven blocks kept: ${err.message}`)
      return null
    })

  // Each block is independent: a failed fetch keeps the committed section rather
  // than failing the whole sync.
  const section = async (name, markers, build) => {
    try {
      const { body, log } = await build()
      const result = replaceBlock(readme, markers, body)
      if (!result) throw new Error(`markers ${markers.join(' / ')} not found`)
      readme = result.updated
      changed = changed || result.changed
      console.log(`[readme] ${name}: ${log}`)
    } catch (err) {
      console.warn(`[readme] ${name} skipped: ${err.message}`)
    }
  }

  await section('projects', PROJECTS, async () => {
    const rows = await fetchProjects(facts)
    const body = [
      '| project | what it does | stack | |',
      '|---|---|---|---|',
      ...rows,
      '',
      `<sub>auto-synced from GitHub on ${today()} — pinned and shipped projects first, then the newest pushes. Pins and descriptions live on GitHub; shipped links live in data/facts.json.</sub>`,
    ].join('\n')
    return { body, log: `${rows.length} projects` }
  })

  await section('writing', WRITING, async () => {
    const bullets = await fetchWriting()
    return { body: bullets.join('\n'), log: `${bullets.length} posts` }
  })

  await section('activity', ACTIVITY, async () => {
    const bullets = await fetchActivity()
    return { body: bullets.join('\n'), log: `${bullets.length} events` }
  })

  if (facts) {
    await section('stack', STACK, async () => {
      const repos = await fetchRepos()
      const shares = await languageShares(repos)
      const entries = buildStack({ repos, shares, extras: facts.stack?.extra || [] })
      return { body: renderStack(entries), log: `${entries.length} badges` }
    })

    await section('about', ABOUT, async () => {
      return { body: renderAbout(facts.about), log: facts.about ? 'bio' : 'empty' }
    })

    await section('experience', EXPERIENCE, async () => {
      const items = facts.experience || []
      return { body: renderExperience(items, facts.earlier), log: `${items.length} roles` }
    })

    await section('education', EDUCATION, async () => {
      const items = facts.education || []
      return { body: renderEducation(items), log: `${items.length} entries` }
    })

    await section('now', NOW, async () => {
      const items = await resolveNow(facts.now || [])
      return { body: renderNow(items), log: `${items.length} entries` }
    })

    await section('upstream', UPSTREAM, async () => {
      const items = await resolveUpstream(facts.upstream || [])
      // a failed search skips the whole block (the committed rows stay) rather than
      // rewriting it without its discovered list
      const discovered = await discoverUpstream(facts.upstream || [], facts.upstreamIgnore || [])
      return {
        body: renderUpstream(items, facts.reviewed, discovered),
        log: `${items.length} curated, ${discovered.length} discovered`,
      }
    })

    await section('shipped', SHIPPED, async () => {
      const items = await resolveShipped(facts.shipped || [])
      return { body: renderShipped(items), log: `${items.length} entries` }
    })
  }

  const stamped = await refreshCardStamps(readme).catch(err => {
    console.warn(`[readme] card stamps skipped: ${err.message}`)
    return readme
  })
  if (stamped !== readme) {
    readme = stamped
    changed = true
  }

  if (!changed) {
    console.log('[readme] already current')
    return
  }

  await fs.writeFile(README, readme)
  console.log('[readme] updated')
}

main().catch(err => {
  console.error(`[readme] sync failed: ${err.message}`)
  process.exit(1)
})
