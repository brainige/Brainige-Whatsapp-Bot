import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import {
  DEMO_CONVERSATIONS,
  INCOMING_SAMPLE_TEXT,
  LOG_ENTRIES,
  LOG_FILES,
  LOG_ROW_LIMIT,
  LOG_TAIL_TEMPLATES,
  ROUTE_DEFINITIONS,
  ROUTE_NODES,
  STATUS_SERVICES,
} from '../src/dashboard/web/src/data/demoData.mjs'
import { ADMIN_COMMANDS, ADMIN_GROUPS } from '../src/dashboard/web/src/data/adminData.mjs'
import { DEMO_REVIEW_ENTRIES } from '../src/dashboard/web/src/data/reviewData.mjs'
import {
  advancePointerFrame,
  appendIncomingMessage,
  appendLogLine,
  filterAdminCommands,
  filterConversations,
  filterLogEntries,
  filterReviewEntries,
  formatAdminCommand,
  getCanvasLayout,
  getMotionPlan,
  getReviewFlags,
  getRouteNodes,
  normalizeHash,
  recoverPreviewState,
  resolvePreviewState,
  resolveReviewBatch,
  resolveRouteCurve,
  resolveSelectedConversation,
  setVisibleSelection,
  stepSpring,
  syncSelectedConversationId,
  toggleSelection,
  validateAdminCommand,
} from '../src/dashboard/web/src/data/demoLogic.mjs'
import { drawRouteScene } from '../src/dashboard/web/src/components/routeRenderer.mjs'

let checks = 0
function test(name, run) {
  run()
  checks += 1
  console.log(`ok ${checks} - ${name}`)
}

test('all five requested routes and the fallback resolve safely', () => {
  for (const route of ['status', 'console', 'messages', 'admin', 'review']) {
    assert.equal(normalizeHash(`#/${route}`).id, route)
    assert.equal(normalizeHash(`#/${route}`).known, true)
  }
  assert.equal(normalizeHash('').id, 'status')
  assert.equal(normalizeHash('#/does-not-exist').id, 'not-found')
  assert.equal(normalizeHash('#/does-not-exist').known, false)
})

test('route map has six product-specific nodes and only valid links', () => {
  assert.equal(ROUTE_NODES.length, 6)
  const ids = new Set(ROUTE_NODES.map((node) => node.id))
  assert.equal(ids.size, ROUTE_NODES.length)
  for (const route of ROUTE_DEFINITIONS) {
    assert.equal(ids.has(route.from), true)
    assert.equal(ids.has(route.to), true)
    assert.notEqual(route.from, route.to)
  }
})

test('desktop region nodes stay bounded and clear the health rail', () => {
  const nodes = getRouteNodes(700, 460, { viewportWidth: 1440 })
  assert.equal(nodes.length, 6)
  for (const node of nodes) {
    assert.equal(node.x >= 0 && node.x <= 700, true)
    assert.equal(node.y >= 0 && node.y + 22 <= 438, true, `${node.id} enters the health-rail clearance zone`)
  }
})

test('compact and short-screen region nodes remain bounded and separated', () => {
  const cases = [
    [288, 320, 320], [358, 320, 390], [692, 320, 740],
    [720, 360, 768], [852, 360, 900], [852, 460, 901],
  ]
  for (const [width, height, viewportWidth] of cases) {
    const nodes = getRouteNodes(width, height, { viewportWidth })
    for (const node of nodes) {
      assert.equal(node.x >= 0 && node.x <= width, true, `${viewportWidth}: ${node.id} x`)
      assert.equal(node.y >= 0 && node.y <= height, true, `${viewportWidth}: ${node.id} y`)
    }
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const distance = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y)
        assert.equal(distance >= 48, true, `${viewportWidth}: ${nodes[i].id} overlaps ${nodes[j].id}`)
      }
    }
  }
})

test('the route layout changes at the same 900px breakpoint as CSS', () => {
  const compact = getRouteNodes(852, 460, { viewportWidth: 900 })
  const desktop = getRouteNodes(852, 460, { viewportWidth: 901 })
  assert.equal(compact.find((node) => node.id === 'bot').y, compact.find((node) => node.id === 'dm').y)
  assert.equal(desktop.find((node) => node.id === 'bot').y > desktop.find((node) => node.id === 'dm').y, true)
  assert.equal(desktop.find((node) => node.id === 'bot').y < desktop.find((node) => node.id === 'logs').y, true)
})

test('canvas backing store caps DPR at two and rounds safely', () => {
  assert.deepEqual(getCanvasLayout(390, 844, 3), { width: 780, height: 1688, dpr: 2 })
  assert.deepEqual(getCanvasLayout(1440, 900, 1), { width: 1440, height: 900, dpr: 1 })
  assert.deepEqual(getCanvasLayout(0, 0, 2), { width: 1, height: 1, dpr: 2 })
})

// Internal contract change (deliberate): the plan no longer reports an fps number.
// Live draws are owned solely by the rAF loop and static draws are event-coalesced,
// so an exported fps field had no consumer. The contract is now mode + pointer only.
test('motion plan honours reduced motion, pause, visibility and subpages', () => {
  assert.deepEqual(getMotionPlan({ live: true, paused: false, hidden: false, reduced: false, heroVisible: true }), { mode: 'live', pointer: true })
  for (const flags of [
    { live: false, paused: false, hidden: false, reduced: false, heroVisible: true },
    { live: true, paused: false, hidden: false, reduced: false, heroVisible: false },
    { live: true, paused: true, hidden: false, reduced: false, heroVisible: true },
    { live: true, paused: false, hidden: true, reduced: false, heroVisible: true },
    { live: true, paused: false, hidden: false, reduced: true, heroVisible: true },
  ]) {
    assert.deepEqual(getMotionPlan(flags), { mode: 'static', pointer: false })
  }
  const plan = getMotionPlan({ live: true, paused: false, hidden: false, reduced: false, heroVisible: true })
  assert.equal('fps' in plan, false)
})

test('pointer frame maps X and Y springs to the correct render coordinates', () => {
  const result = advancePointerFrame({ x: 120, y: 640 }, { x: 0, v: 0 }, { x: 0, v: 0 }, 50)
  assert.equal(result.renderX, result.springX.x)
  assert.equal(result.renderY, result.springY.x)
  assert.equal(result.renderX > 0, true)
  assert.equal(result.renderY > result.renderX, true)
})

test('spring integration clamps long frames and settles without NaN', () => {
  let spring = { x: 0, v: 0 }
  for (let i = 0; i < 600; i += 1) spring = stepSpring(spring, 320, 10)
  assert.equal(Number.isFinite(spring.x), true)
  assert.equal(Number.isFinite(spring.v), true)
  assert.equal(Math.abs(spring.x - 320) < 0.5, true)
  const clamped = stepSpring({ x: 0, v: 0 }, 100, 1000)
  assert.equal(clamped.x < 100, true)
})

test('route bends are bounded at the canvas edges', () => {
  const curve = resolveRouteCurve({ x: 40, y: 40 }, { x: 300, y: 300 }, { x: 10000, y: -10000, active: true })
  assert.equal(Number.isFinite(curve.cx), true)
  assert.equal(Number.isFinite(curve.cy), true)
  assert.equal(curve.cx >= -80 && curve.cx <= 380, true)
  assert.equal(curve.cy >= -80 && curve.cy <= 380, true)
})

test('route bends and the pointer marker share smoothed coordinates and fade', () => {
  const from = { x: 40, y: 40 }
  const to = { x: 300, y: 300 }
  const pointer = { x: 900, y: -200, renderX: 100, renderY: 120, influence: 1, active: true }
  assert.deepEqual(
    resolveRouteCurve(from, to, pointer),
    resolveRouteCurve(from, to, { x: 100, y: 120, influence: 1, active: true }),
  )
  assert.deepEqual(
    resolveRouteCurve(from, to, { ...pointer, influence: 0 }),
    resolveRouteCurve(from, to, { active: false }),
  )
})

test('sample status data is internally consistent and contains no private identifiers', () => {
  assert.equal(STATUS_SERVICES.length, 4)
  const serialized = JSON.stringify({ ROUTE_NODES, ROUTE_DEFINITIONS, STATUS_SERVICES })
  assert.equal(/knowledge\.json|review\.db|conversations\.db/.test(serialized), false)
  assert.equal(/\+?[1-9]\d{9,14}/.test(serialized), false)
  assert.equal(/\b\d{5,15}@(c|g)\.us\b/.test(serialized), false)
  assert.equal(/\b\d{5,15}@s\.whatsapp\.net\b/.test(serialized), false)
})

test('console exposes exactly the five approved synthetic log files', () => {
  assert.deepEqual(LOG_FILES.map((file) => file.fileName), [
    'errors.txt',
    'errors.old.txt',
    'admin.txt',
    'human_needed.txt',
    'misses.txt',
  ])
  assert.equal(new Set(LOG_FILES.map((file) => file.id)).size, 5)
  for (const entry of LOG_ENTRIES) {
    assert.equal(LOG_FILES.some((file) => file.id === entry.fileId), true)
    assert.equal(['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(entry.level), true)
    assert.equal(entry.synthetic, true)
    assert.equal(typeof entry.time, 'string')
    assert.equal(entry.message.length > 0, true)
  }
})

test('log filtering combines file, case-insensitive search and level', () => {
  const rows = [
    { id: 'a', fileId: 'errors', time: '10:00:00', level: 'ERROR', message: 'Sample model unavailable' },
    { id: 'b', fileId: 'errors', time: '10:00:01', level: 'INFO', message: 'Sample MODEL recovered' },
    { id: 'c', fileId: 'admin', time: '10:00:02', level: 'INFO', message: 'Sample model status requested' },
  ]
  assert.deepEqual(filterLogEntries(rows, { fileId: 'errors', query: 'model', level: 'all' }).map((row) => row.id), ['a', 'b'])
  assert.deepEqual(filterLogEntries(rows, { fileId: 'errors', query: 'RECOVERED', level: 'INFO' }).map((row) => row.id), ['b'])
  assert.deepEqual(filterLogEntries(rows, { fileId: 'errors', query: 'missing', level: 'all' }), [])
})

test('log tail pause, deterministic append and retention cap are pure', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const paused = appendLogLine(rows, { id: 'paused' }, { live: false, limit: 3 })
  assert.equal(paused, rows)
  const next = appendLogLine(rows, { id: 'new' }, { live: true, limit: 3 })
  assert.deepEqual(next.map((row) => row.id), ['new', 'a', 'b'])
  assert.deepEqual(rows.map((row) => row.id), ['a', 'b', 'c'])
  assert.equal(Number.isInteger(LOG_ROW_LIMIT) && LOG_ROW_LIMIT > 0, true)
  assert.equal(appendLogLine([], { id: 'default-cap' }).length <= LOG_ROW_LIMIT, true)
})

test('conversation filtering handles DMs, groups and message-body search', () => {
  assert.equal(DEMO_CONVERSATIONS.some((conversation) => conversation.kind === 'dm'), true)
  assert.equal(DEMO_CONVERSATIONS.some((conversation) => conversation.kind === 'group'), true)
  assert.equal(filterConversations(DEMO_CONVERSATIONS, { kind: 'dm', query: '' }).every((conversation) => conversation.kind === 'dm'), true)
  assert.equal(filterConversations(DEMO_CONVERSATIONS, { kind: 'group', query: '' }).every((conversation) => conversation.kind === 'group'), true)
  const expected = DEMO_CONVERSATIONS[0]
  const bodyNeedle = expected.messages[0].body.split(' ').slice(0, 3).join(' ')
  assert.deepEqual(filterConversations(DEMO_CONVERSATIONS, { kind: 'all', query: bodyNeedle.toUpperCase() }).map((conversation) => conversation.id), [expected.id])
  assert.deepEqual(filterConversations(DEMO_CONVERSATIONS, { kind: 'all', query: 'no such sample conversation' }), [])
})

test('conversation selection falls back to the first visible result or null', () => {
  const selected = DEMO_CONVERSATIONS[1]
  assert.equal(resolveSelectedConversation(DEMO_CONVERSATIONS, selected.id).id, selected.id)
  assert.equal(resolveSelectedConversation(DEMO_CONVERSATIONS, 'not-visible').id, DEMO_CONVERSATIONS[0].id)
  assert.equal(resolveSelectedConversation([], 'anything'), null)
})

test('zero-result filters preserve the previous conversation selection', () => {
  assert.equal(syncSelectedConversationId('sample-dm-arjun', null), 'sample-dm-arjun')
  assert.equal(syncSelectedConversationId(null, null), null)
  assert.equal(syncSelectedConversationId('hidden-id', 'sample-group-design'), 'sample-group-design')
})

test('incoming append preserves other conversations and never mutates history', () => {
  const target = DEMO_CONVERSATIONS[0]
  const beforeCount = target.messages.length
  const incoming = { id: 'sample-new', direction: 'them', time: '12:00', body: 'Sample incoming test message' }
  const next = appendIncomingMessage(DEMO_CONVERSATIONS, target.id, incoming)
  assert.equal(next.find((conversation) => conversation.id === target.id).messages.length, beforeCount + 1)
  assert.equal(next.find((conversation) => conversation.id === target.id).messages.at(-1), incoming)
  assert.equal(next.find((conversation) => conversation.id === target.id).preview, incoming.body)
  assert.equal(DEMO_CONVERSATIONS[0].messages.length, beforeCount)
  assert.equal(next[1], DEMO_CONVERSATIONS[1])
})

test('every sample conversation uses explicit THEM, BOT and YOU directions', () => {
  for (const conversation of DEMO_CONVERSATIONS) {
    assert.equal(conversation.synthetic, true)
    assert.equal(conversation.name.toLowerCase().includes('sample'), true)
    assert.deepEqual(new Set(conversation.messages.map((message) => message.direction)), new Set(['them', 'bot', 'you']))
    for (const message of conversation.messages) {
      assert.equal(message.body.length > 0, true)
      if (message.media) {
        assert.equal(typeof message.media, 'string')
        assert.equal(/https?:|www\.|href|\.jpe?g\b|\.png\b|\.mp4\b/i.test(message.media), false)
      }
    }
  }
})

test('demo fixtures contain no private identifiers, real files or media links', () => {
  const serialized = JSON.stringify({ LOG_FILES, LOG_ENTRIES, LOG_TAIL_TEMPLATES, DEMO_CONVERSATIONS, INCOMING_SAMPLE_TEXT })
  assert.equal(/knowledge\.json|review\.db|conversations\.db|processed_ids|chat_memory|settings\.json|\.env/i.test(serialized), false)
  assert.equal(/\+?[1-9]\d{9,14}/.test(serialized), false)
  assert.equal(/\b\d{5,15}@(c|g)\.us\b/.test(serialized), false)
  assert.equal(/\b\d{5,15}@s\.whatsapp\.net\b/.test(serialized), false)
  assert.equal(/https?:\/\/|www\./i.test(serialized), false)
})

test('preview states expose loading, empty and error distinctly and retry recovers', () => {
  assert.equal(resolvePreviewState('ready', 3), 'ready')
  assert.equal(resolvePreviewState('ready', 0), 'empty')
  assert.equal(resolvePreviewState('empty', 3), 'empty')
  assert.equal(resolvePreviewState('loading', 3), 'loading')
  assert.equal(resolvePreviewState('error', 3), 'error')
  assert.equal(resolvePreviewState('unknown', 3), 'ready')
  assert.equal(recoverPreviewState(), 'ready')
})

test('log retention caps each file without erasing other files', () => {
  const seed = [
    { id: 'admin-kept', fileId: 'admin', time: '10:00:00', level: 'INFO', message: 'Keep this admin row.' },
    { id: 'error-old', fileId: 'errors', time: '10:01:00', level: 'ERROR', message: 'Old error row.' },
  ]
  const result = appendLogLine(seed, { id: 'error-new', fileId: 'errors', time: '10:02:00', level: 'ERROR', message: 'New error row.' }, { limit: 1 })
  assert.deepEqual(result.filter((entry) => entry.fileId === 'errors').map((entry) => entry.id), ['error-new'])
  assert.equal(result.some((entry) => entry.id === 'admin-kept'), true)
})

test('incoming history has a per-conversation retention boundary', () => {
  const result = appendIncomingMessage(DEMO_CONVERSATIONS, 'sample-dm-rina', {
    id: 'capped-incoming', direction: 'them', time: '23:59', body: 'Newest synthetic question.',
  }, { limit: 2 })
  const changed = result.find((conversation) => conversation.id === 'sample-dm-rina')
  assert.equal(changed.messages.length, 2)
  assert.equal(changed.messages.at(-1).id, 'capped-incoming')
  assert.equal(result.find((conversation) => conversation.id === 'sample-dm-arjun'), DEMO_CONVERSATIONS.find((conversation) => conversation.id === 'sample-dm-arjun'))
})

test('initial log fixtures are displayed newest first in every file', () => {
  for (const file of LOG_FILES) {
    const times = filterLogEntries(LOG_ENTRIES, { fileId: file.id }).map((entry) => entry.time)
    assert.deepEqual(times, [...times].sort().reverse(), file.fileName)
  }
})

test('admin exposes every non-review command exactly once in five groups', () => {
  const expected = [
    '!help', '!pause', '!resume', '!learning on', '!learning off', '!debug on', '!debug off',
    '!dryrun on', '!dryrun off', '!quiet on', '!quiet off', '!digest', '!stats', '!context',
    '!train', '!forget', '!correct', '!export_kb', '!backup', '!clean_knowledge',
    '!blacklist', '!whitelist', '!learn_block', '!learn_allow', '!group_allow', '!group_block',
    '!changet', '!dnd_set', '!dnd_off', '!misses', '!misses clear', '!sendmedia',
  ]
  assert.equal(ADMIN_GROUPS.length, 5)
  assert.equal(ADMIN_COMMANDS.length, 32)
  assert.deepEqual(ADMIN_COMMANDS.map((command) => command.command).sort(), expected.sort())
  assert.equal(new Set(ADMIN_COMMANDS.map((command) => command.id)).size, ADMIN_COMMANDS.length)
  assert.equal(ADMIN_COMMANDS.some((command) => /review|approve|reject/.test(command.command)), false)
})

test('every admin default form validates and formats its expected command', () => {
  for (const command of ADMIN_COMMANDS) {
    const values = Object.fromEntries(command.fields.map((field) => [field.key, field.defaultValue ?? '']))
    assert.deepEqual(validateAdminCommand(command, values), {}, command.id)
    const formatted = formatAdminCommand(command, values)
    assert.equal(formatted.startsWith(command.command), true, command.id)
    assert.equal(formatted.includes(String.fromCharCode(10)), false, command.id)
    assert.equal(formatted.includes(String.fromCharCode(13)), false, command.id)
  }
})

test('admin validation catches missing, malformed and ambiguous inputs', () => {
  const train = ADMIN_COMMANDS.find((command) => command.id === 'train')
  assert.equal(validateAdminCommand(train, { question: '', answer: 'Sample answer' }).question.includes('required'), true)
  assert.equal(validateAdminCommand(train, { question: 'Bad | question', answer: 'Sample answer' }).question.includes('separator'), true)
  const blacklist = ADMIN_COMMANDS.find((command) => command.id === 'blacklist')
  assert.equal(validateAdminCommand(blacklist, { target: 'two tokens' }).target.includes('one token'), true)
  const misses = ADMIN_COMMANDS.find((command) => command.id === 'misses')
  assert.equal(validateAdminCommand(misses, { count: '26' }).count.includes('at most 25'), true)
  assert.equal(validateAdminCommand(misses, { count: '1.5' }).count.includes('whole number'), true)
  const dnd = ADMIN_COMMANDS.find((command) => command.id === 'dnd-set')
  assert.equal(validateAdminCommand(dnd, { start: '24:00', end: '07:00' }).start.includes('24-hour'), true)
})

test('command formatting flattens line breaks and preserves optional forms', () => {
  const train = ADMIN_COMMANDS.find((command) => command.id === 'train')
  const formatted = formatAdminCommand(train, { question: 'Sample question', answer: `First${String.fromCharCode(10)}Second` })
  assert.equal(formatted, '!train Sample question|First Second')
  const group = ADMIN_COMMANDS.find((command) => command.id === 'group-allow')
  assert.equal(formatAdminCommand(group, { group: '' }), '!group_allow')
  const media = ADMIN_COMMANDS.find((command) => command.id === 'sendmedia')
  assert.equal(formatAdminCommand(media, { target: 'sample-chat', path: 'sample.pdf', caption: '' }), '!sendmedia sample-chat sample.pdf')
})

test('bare !misses is optional and has no trailing space', () => {
  const misses = ADMIN_COMMANDS.find((command) => command.id === 'misses')
  assert.deepEqual(validateAdminCommand(misses, { count: '' }), {})
  assert.equal(formatAdminCommand(misses, { count: '' }), '!misses')
})

test('admin search covers names, syntax and group labels', () => {
  assert.deepEqual(filterAdminCommands(ADMIN_COMMANDS, 'DRYRUN').map((command) => command.id), ['dryrun-on', 'dryrun-off'])
  assert.equal(filterAdminCommands(ADMIN_COMMANDS, 'quiet hours').length > 0, true)
  assert.equal(filterAdminCommands(ADMIN_COMMANDS, 'Knowledge').length, 6)
  assert.deepEqual(filterAdminCommands(ADMIN_COMMANDS, 'not-a-command'), [])
})

test('review fixtures match the six pending samples and are explicitly synthetic', () => {
  assert.equal(DEMO_REVIEW_ENTRIES.length, 6)
  assert.equal(STATUS_SERVICES.find((service) => service.id === 'review').value, '6 pending')
  assert.equal(new Set(DEMO_REVIEW_ENTRIES.map((entry) => entry.id)).size, 6)
  for (const entry of DEMO_REVIEW_ENTRIES) {
    assert.equal(entry.synthetic, true)
    assert.equal(entry.question.length > 0 && entry.answer.length > 0 && entry.context.length > 0, true)
  }
})

test('review warnings identify link, payment and long-number cases only', () => {
  assert.deepEqual(getReviewFlags(DEMO_REVIEW_ENTRIES[0]), [])
  assert.deepEqual(getReviewFlags(DEMO_REVIEW_ENTRIES[2]), ['Link'])
  assert.deepEqual(getReviewFlags(DEMO_REVIEW_ENTRIES[3]), ['Payment'])
  assert.deepEqual(getReviewFlags(DEMO_REVIEW_ENTRIES[4]), ['Long number'])
  assert.deepEqual(getReviewFlags({ question: 'Sample short 1234 reference', answer: 'No warning here.' }), [])
  assert.deepEqual(getReviewFlags({ question: 'Is this stupid?', answer: 'example.coming is text; 1        2 is short.' }), [])
  assert.deepEqual(getReviewFlags({ question: 'Open bit.ly/abc and pay via UPI', answer: 'Call +91 98765 43210.' }), ['Link', 'Payment', 'Long number'])
})

test('review filtering searches full content and warning state', () => {
  assert.deepEqual(filterReviewEntries(DEMO_REVIEW_ENTRIES, { query: 'GUIDE.INVALID' }).map((entry) => entry.id), [103])
  assert.deepEqual(filterReviewEntries(DEMO_REVIEW_ENTRIES, { flag: 'attention' }).map((entry) => entry.id), [103, 104, 105])
  assert.deepEqual(filterReviewEntries(DEMO_REVIEW_ENTRIES, { flag: 'clear' }).map((entry) => entry.id), [101, 102, 106])
  assert.deepEqual(filterReviewEntries(DEMO_REVIEW_ENTRIES, { query: 'nothing matches this' }), [])
})

test('selection toggles without duplicates and visible selection preserves hidden choices', () => {
  assert.deepEqual(toggleSelection([], 101), [101])
  assert.deepEqual(toggleSelection([101], 101), [])
  assert.deepEqual(toggleSelection([101], 102).sort(), [101, 102])
  const visible = DEMO_REVIEW_ENTRIES.filter((entry) => [102, 103].includes(entry.id))
  assert.deepEqual(setVisibleSelection([101], visible, true).sort(), [101, 102, 103])
  assert.deepEqual(setVisibleSelection([101, 102, 103], visible, false), [101])
})

test('batch preview removes only selected samples and never mutates the input', () => {
  const result = resolveReviewBatch(DEMO_REVIEW_ENTRIES, [102, 104], 'approve')
  assert.deepEqual(result.affected, [102, 104])
  assert.deepEqual(result.rows.map((entry) => entry.id), [101, 103, 105, 106])
  assert.equal(DEMO_REVIEW_ENTRIES.length, 6)
  const unchanged = resolveReviewBatch(DEMO_REVIEW_ENTRIES, [], 'reject')
  assert.equal(unchanged.rows, DEMO_REVIEW_ENTRIES)
  assert.deepEqual(unchanged.affected, [])
  assert.equal(resolveReviewBatch(DEMO_REVIEW_ENTRIES, [101], 'unknown').rows, DEMO_REVIEW_ENTRIES)
})

test('admin and review samples avoid private identifiers and real storage paths', () => {
  const serialized = JSON.stringify({ ADMIN_COMMANDS, DEMO_REVIEW_ENTRIES })
  assert.equal(serialized.includes('.env'), false)
  assert.equal(serialized.includes('knowledge.json'), false)
  assert.equal(serialized.includes('review.db'), false)
  assert.equal(serialized.includes('conversations.db'), false)
  assert.equal(serialized.includes('@c.us'), false)
  assert.equal(serialized.includes('@g.us'), false)
  assert.equal(serialized.includes('@s.whatsapp.net'), false)
  assert.equal(serialized.includes('guide.invalid'), true)
})

test('Hairline previews and their source references are fully removed', () => {
  const webRoot = new URL('../src/dashboard/web/', import.meta.url)
  const removedFiles = [
    'src/components/HairlineGallery.jsx',
    'src/data/hairlineData.mjs',
    'src/styles/hairline.css',
    'public/hairline/hairline-review-deck.html',
    'public/hairline/hairline-service-circuit.html',
    'public/hairline/hairline-miss-ledger.html',
  ]
  for (const file of removedFiles) assert.equal(existsSync(new URL(file, webRoot)), false, file)
  const statusSource = readFileSync(new URL('src/pages/StatusPage.jsx', webRoot), 'utf8')
  const styleSource = readFileSync(new URL('src/styles/app.css', webRoot), 'utf8')
  assert.equal(statusSource.includes('HairlineGallery'), false)
  assert.equal(styleSource.includes('hairline.css'), false)
})

test('route renderer reuses a caller-supplied node index and only rebuilds when none is given', () => {
  const created = []
  const ctx = {
    clearRect() {}, beginPath() {}, moveTo(x, y) { created.push([x, y]) },
    quadraticCurveTo() {}, stroke() {}, arc() {}, fill() {},
  }
  for (const key of ['lineCap', 'lineJoin', 'lineWidth', 'strokeStyle', 'fillStyle', 'globalAlpha']) {
    Object.defineProperty(ctx, key, { get: () => ctx[`_${key}`], set: (value) => { ctx[`_${key}`] = value }, configurable: true })
  }
  const nodes = [
    { id: 'bot', x: 0, y: 0 },
    { id: 'dm', x: 100, y: 100 },
  ]
  const palette = { accent: '#111', accentSoft: '#222', surface: '#333', ruleStrong: '#444' }
  const options = {
    width: 500, height: 500, nodes, routes: [{ id: 'r', from: 'bot', to: 'dm', bend: 0 }],
    activeNodeId: 'bot', pointer: { active: false }, time: 0, mode: 'static', palette,
  }
  drawRouteScene(ctx, options)
  assert.equal(created.some(([x, y]) => x === 0 && y === 0), true)

  created.length = 0
  const byId = new Map()
  byId.set('bot', { id: 'bot', x: 400, y: 400 })
  byId.set('dm', nodes[1])
  drawRouteScene(ctx, { ...options, byId })
  // Cached index wins: the route now starts from the coordinate the caller moved.
  assert.equal(created.some(([x, y]) => x === 400 && y === 400), true)
  assert.equal(created.some(([x, y]) => x === 0 && y === 0), false)
})

test('route field draws live only from rAF and coalesces scroll into one static redraw', () => {
  const source = readFileSync(new URL('../src/dashboard/web/src/components/RouteField.jsx', import.meta.url), 'utf8')
  assert.equal(source.includes('ROUTE_SCROLL_EVENT'), false)
  assert.equal((source.match(/draw\('live'\)/g) || []).length, 1)
  assert.equal(source.includes("if (getPlan().mode === 'live') draw('live')"), false)
  assert.equal(source.includes('byId: sceneIndex'), true)
  assert.equal(source.includes('sceneOffsetLeft'), true)
  // exactly one region geometry read per rendered frame
  assert.equal((source.match(/getBoundingClientRect\(/g) || []).length, 1)
  // host size is read only by the resize-driven measure, never inside the frame
  assert.equal((source.match(/host\.clientWidth/g) || []).length, 1)
  assert.equal((source.match(/host\.clientHeight/g) || []).length, 1)
  assert.equal(source.includes('sceneLayout.width = width'), true)
  // DPR listener is re-armed onto a query for the new ratio and fully cleaned up
  assert.equal(source.includes('(resolution: ${window.devicePixelRatio}dppx)'), true)
  assert.equal(source.includes('armDprListener'), true)
  assert.equal(source.includes("dprQuery?.removeEventListener('change', onDprChange)"), true)
  assert.equal(source.includes('cancelAnimationFrame(scrollFrameId)'), true)
  // keyboard and pointer node affordances are intact
  for (const token of ['onKeyDown', 'aria-pressed', 'ArrowRight', 'Home', 'End', 'onPointerEnter', 'onFocus', 'route-node-']) {
    assert.equal(source.includes(token), true, token)
  }
})

test('smooth scroll keeps native wheel smoothing and runs its rAF driver only while needed', () => {
  const source = readFileSync(new URL('../src/dashboard/web/src/components/SmoothScroll.jsx', import.meta.url), 'utf8')
  for (const token of ['ROUTE_SCROLL_EVENT', 'brainige:route-scroll', 'notifyRouteField', 'dispatchEvent']) {
    assert.equal(source.includes(token), false, token)
  }
  assert.equal(source.includes('smoothWheel: true'), true)
  assert.equal(source.includes('syncTouch: false'), true)
  assert.equal(source.includes('respectReducedMotion: true'), true)
  assert.equal(source.includes('stopInertiaOnNavigate: true'), true)
  assert.equal(source.includes('node?.closest?.(NATIVE_SCROLL_SELECTOR)'), true)
  assert.equal(source.includes('autoRaf: false'), true)
  assert.equal(source.includes("lenis.on('virtual-scroll', startSmoothing)"), true)
  assert.equal(source.includes("lenis.isScrolling === 'smooth'"), true)
  assert.equal(source.includes('cancelAnimationFrame(frameId)'), true)
  assert.equal(source.includes('lenis.destroy()'), true)
})

test('input guidance and responsive focus offsets stay consistent with their CSS contracts', () => {
  const routeField = readFileSync(new URL('../src/dashboard/web/src/components/RouteField.jsx', import.meta.url), 'utf8')
  assert.equal(routeField.includes('Move your pointer or focus a node'), false)
  assert.equal(routeField.includes('Choose a node to inspect its sample paths'), true)

  const messages = readFileSync(new URL('../src/dashboard/web/src/pages/MessagesPage.jsx', import.meta.url), 'utf8')
  assert.equal(messages.includes("matchMedia('(max-width: 56.25rem)')"), true)
  assert.equal(messages.includes("matchMedia('(max-width: 900px)')"), false)

  const base = readFileSync(new URL('../src/dashboard/web/src/styles/base.css', import.meta.url), 'utf8')
  assert.equal(base.includes('scroll-padding-top: var(--header-total)'), true)
})

test('final visual polish keeps the signature headline, semantic selection and compact mobile review controls', () => {
  const status = readFileSync(new URL('../src/dashboard/web/src/pages/StatusPage.jsx', import.meta.url), 'utf8')
  assert.equal(status.includes('Every reply. One clear route.'), true)
  assert.equal(status.includes('Bot status at a glance.'), false)

  const shell = readFileSync(new URL('../src/dashboard/web/src/styles/shell.css', import.meta.url), 'utf8')
  assert.equal(shell.includes('.route-node.is-active { border-color: var(--color-cool); background: var(--color-cool-soft); color: var(--color-ink); }'), true)

  const review = readFileSync(new URL('../src/dashboard/web/src/styles/review.css', import.meta.url), 'utf8')
  assert.equal(review.includes('.review-toolbar { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); padding-block: var(--space-2xs); }'), true)
})

test('dead ambient and fps code is deleted from the renderer and helper', () => {
  const renderer = readFileSync(new URL('../src/dashboard/web/src/components/routeRenderer.mjs', import.meta.url), 'utf8')
  assert.equal(renderer.includes('ambient'), false)
  assert.equal(renderer.includes('options.byId instanceof Map ? options.byId : buildNodeIndex(nodes)'), true)
  const logic = readFileSync(new URL('../src/dashboard/web/src/data/demoLogic.mjs', import.meta.url), 'utf8')
  assert.equal(/\bfps\b/.test(logic), false)
})

test('the magnetic hero interaction is gone and the hero action is plain markup', () => {
  const webRoot = new URL('../src/dashboard/web/', import.meta.url)
  assert.equal(existsSync(new URL('src/components/MagneticLink.jsx', webRoot)), false)
  const hero = readFileSync(new URL('src/components/HeroActionLink.jsx', webRoot), 'utf8')
  assert.equal(existsSync(new URL('src/components/HeroActionLink.jsx', webRoot)), true)
  for (const forbidden of ['gsap', 'pointerdown', 'pointermove', 'pointerenter', 'quickTo', 'getBoundingClientRect', 'requestAnimationFrame', 'useRef', 'ResizeObserver']) {
    assert.equal(hero.includes(forbidden), false, forbidden)
  }
  assert.equal(hero.includes('className="button button--primary hero-action"'), true)
  assert.equal(hero.includes('className="button-label"'), true)
  assert.equal(hero.includes('className="button-icon"'), true)
  assert.equal(hero.includes('<a '), true)

  const walk = (dirUrl, out = []) => {
    for (const entry of readdirSync(dirUrl, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dirUrl)
      if (entry.isDirectory()) walk(url, out)
      else out.push(url)
    }
    return out
  }
  for (const url of walk(new URL('src/', webRoot))) {
    if (!url.pathname.endsWith('.jsx') && !url.pathname.endsWith('.mjs') && !url.pathname.endsWith('.js')) continue
    const text = readFileSync(url, 'utf8')
    assert.equal(text.includes("from '../components/MagneticLink.jsx'"), false, url.pathname)
    assert.equal(text.includes('ROUTE_SCROLL_EVENT'), false, url.pathname)
  }
})

test('status page wires the hero action and marks the route region as a group', () => {
  const source = readFileSync(new URL('../src/dashboard/web/src/pages/StatusPage.jsx', import.meta.url), 'utf8')
  assert.equal(source.includes('HeroActionLink'), true)
  assert.equal(source.includes('MagneticLink'), false)
  assert.equal(/route-map-region"[^>]*role="group"|role="group"[^>]*route-map-region/.test(source), true)
  assert.equal(source.includes('aria-label="Interactive sample message routes"'), true)
})

test('safe areas, semantic selection, measurements and disabled states stay aligned', () => {
  const read = (path) => readFileSync(new URL(`../src/dashboard/web/src/${path}`, import.meta.url), 'utf8')
  const tokens = read('styles/tokens.css')
  const base = read('styles/base.css')
  const shell = read('styles/shell.css')
  const app = read('styles/app.css')
  const messages = read('styles/messages.css')
  const review = read('styles/review.css')
  const status = read('styles/status.css')
  const smooth = read('components/SmoothScroll.jsx')

  assert.equal(tokens.includes('--header-total: calc(var(--header-height) + env(safe-area-inset-top, 0px))'), true)
  assert.equal(base.includes('scroll-padding-top: var(--header-total)'), true)
  assert.equal(base.includes('::selection { background: color-mix(in oklab, var(--color-cool)'), true)
  assert.equal(base.includes('padding-right: max(var(--gutter), env(safe-area-inset-right, 0px))'), true)
  assert.equal(shell.includes('min-height: var(--header-total)'), true)
  assert.equal(shell.includes('padding-top: env(safe-area-inset-top, 0px)'), true)
  assert.equal(shell.includes('padding-bottom: env(safe-area-inset-bottom, 0px)'), true)
  assert.equal(shell.includes('.primary-nav a[aria-current="page"] { color: var(--color-ink); background: var(--color-cool-soft); }'), true)
  assert.equal(app.includes('cursor: not-allowed; transform: none; transition: none;'), true)
  assert.equal(app.includes('.button:disabled .icon, .button:disabled .button-icon { transform: none; transition: none; }'), true)
  assert.equal(app.includes('.button--primary:not(:disabled):hover'), true)
  assert.equal(messages.includes('.conversation-item-topline time { flex: 0 0 auto; color: var(--color-muted); font-family: var(--font-mono);'), true)
  assert.equal(messages.includes('.message-meta time { color: var(--color-muted); font-family: var(--font-mono);'), true)
  assert.equal(review.includes('.review-entry-topline time { margin-left: auto; font-family: var(--font-mono);'), true)
  assert.equal(status.includes('.service-item dd { margin: var(--space-2xs) 0 0; font-family: var(--font-display);'), true)
  assert.equal(smooth.includes("event?.type !== 'wheel' || !deltaY || shouldPrevent(event.target)"), true)
})

console.log(`\n${checks} dashboard frontend checks passed.`)
