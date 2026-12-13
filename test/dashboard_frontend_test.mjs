import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import {
  LOG_FILES,
  LOG_ROW_LIMIT,
  MESSAGE_HISTORY_LIMIT,
  ROUTE_DEFINITIONS,
  ROUTE_NODES,
} from '../src/dashboard/web/src/data/demoData.mjs'
import { ADMIN_COMMANDS, ADMIN_GROUPS } from '../src/dashboard/web/src/data/adminData.mjs'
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
  resolveRouteCurve,
  resolveSelectedConversation,
  setVisibleSelection,
  stepSpring,
  syncSelectedConversationId,
  toggleSelection,
  validateAdminCommand,
} from '../src/dashboard/web/src/data/demoLogic.mjs'
import { drawRouteScene } from '../src/dashboard/web/src/components/routeRenderer.mjs'
import * as apiClient from '../src/dashboard/web/src/lib/api.mjs'
import * as authClient from '../src/dashboard/web/src/lib/auth.mjs'
import * as eventClient from '../src/dashboard/web/src/lib/events.mjs'
import * as adminRequests from '../src/dashboard/web/src/data/adminRequests.mjs'
import * as liveLogic from '../src/dashboard/web/src/data/liveLogic.mjs'

const TEST_LOG_ENTRIES = LOG_FILES.flatMap((file, fileIndex) => [3, 2, 1].map((sequence) => ({
  id: `${file.id}-${sequence}`,
  fileId: file.id,
  time: `10:0${fileIndex}:0${sequence}`,
  level: sequence === 3 ? 'WARN' : sequence === 2 ? 'INFO' : 'ERROR',
  message: `Unit-test log row ${sequence}.`,
})))

const TEST_CONVERSATIONS = [
  {
    id: 'unit-dm-one', kind: 'dm', name: 'DM One', preview: 'Owner follow-up', time: '09:16',
    messages: [
      { id: 'one-them', direction: 'them', time: '09:12', body: 'Question about opening hours' },
      { id: 'one-bot', direction: 'bot', time: '09:13', body: 'Answer about opening hours' },
      { id: 'one-you', direction: 'you', time: '09:16', body: 'Owner follow-up' },
    ],
  },
  {
    id: 'unit-dm-two', kind: 'dm', name: 'DM Two', preview: 'Image attachment', time: '09:34',
    messages: [
      { id: 'two-them', direction: 'them', time: '09:28', body: 'Price question' },
      { id: 'two-bot', direction: 'bot', time: '09:29', body: 'Price answer' },
      { id: 'two-you', direction: 'you', time: '09:31', body: 'Owner note' },
      { id: 'two-media', direction: 'them', time: '09:34', body: 'Image attachment', media: 'Image attachment note' },
    ],
  },
  {
    id: 'sample-group-design', kind: 'group', name: 'Group One', preview: 'Owner announcement', time: '09:48',
    messages: [
      { id: 'group-them', direction: 'them', time: '09:43', body: 'Workshop question' },
      { id: 'group-bot', direction: 'bot', time: '09:45', body: 'Workshop answer' },
      { id: 'group-you', direction: 'you', time: '09:48', body: 'Owner announcement' },
    ],
  },
  {
    id: 'sample-dm-rina', kind: 'dm', name: 'DM Three', preview: 'Checklist reply', time: '10:06',
    messages: [
      { id: 'three-them', direction: 'them', time: '10:01', body: 'Checklist question' },
      { id: 'three-bot', direction: 'bot', time: '10:03', body: 'Checklist answer' },
      { id: 'three-you', direction: 'you', time: '10:06', body: 'Checklist reply' },
    ],
  },
]

const TEST_REVIEW_ENTRIES = [
  { id: 101, question: 'Weekend hours?', answer: 'Ten until four.', context: 'Hours', source: 'Unit test' },
  { id: 102, question: 'Where is the office?', answer: 'The office address.', context: 'Location', source: 'Unit test' },
  { id: 103, question: 'Read GUIDE.INVALID', answer: 'Open guide.invalid/path', context: 'Link case', source: 'Unit test' },
  { id: 104, question: 'Can I pay by UPI?', answer: 'Payment details follow.', context: 'Payment case', source: 'Unit test' },
  { id: 105, question: 'Call +91 98765 43210', answer: 'A long contact number.', context: 'Number case', source: 'Unit test' },
  { id: 106, question: 'Is parking available?', answer: 'Parking is available.', context: 'Facilities', source: 'Unit test' },
]

let checks = 0
const tests = []
function test(name, run) {
  tests.push({ name, run })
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

test('route metadata contains no private identifiers or storage paths', () => {
  const serialized = JSON.stringify({ ROUTE_NODES, ROUTE_DEFINITIONS })
  assert.equal(/knowledge\.json|review\.db|conversations\.db/.test(serialized), false)
  assert.equal(/\+?[1-9]\d{9,14}/.test(serialized), false)
  assert.equal(/\b\d{5,15}@(c|g)\.us\b/.test(serialized), false)
  assert.equal(/\b\d{5,15}@s\.whatsapp\.net\b/.test(serialized), false)
})

test('console exposes exactly the five backend log files', () => {
  assert.deepEqual(LOG_FILES.map((file) => file.fileName), [
    'errors.txt',
    'errors.old.txt',
    'admin.txt',
    'human_needed.txt',
    'misses.txt',
  ])
  assert.equal(new Set(LOG_FILES.map((file) => file.id)).size, 5)
  for (const entry of TEST_LOG_ENTRIES) {
    assert.equal(LOG_FILES.some((file) => file.id === entry.fileId), true)
    assert.equal(['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(entry.level), true)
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
  assert.equal(TEST_CONVERSATIONS.some((conversation) => conversation.kind === 'dm'), true)
  assert.equal(TEST_CONVERSATIONS.some((conversation) => conversation.kind === 'group'), true)
  assert.equal(filterConversations(TEST_CONVERSATIONS, { kind: 'dm', query: '' }).every((conversation) => conversation.kind === 'dm'), true)
  assert.equal(filterConversations(TEST_CONVERSATIONS, { kind: 'group', query: '' }).every((conversation) => conversation.kind === 'group'), true)
  const expected = TEST_CONVERSATIONS[0]
  const bodyNeedle = expected.messages[0].body.split(' ').slice(0, 3).join(' ')
  assert.deepEqual(filterConversations(TEST_CONVERSATIONS, { kind: 'all', query: bodyNeedle.toUpperCase() }).map((conversation) => conversation.id), [expected.id])
  assert.deepEqual(filterConversations(TEST_CONVERSATIONS, { kind: 'all', query: 'no such sample conversation' }), [])
})

test('conversation selection falls back to the first visible result or null', () => {
  const selected = TEST_CONVERSATIONS[1]
  assert.equal(resolveSelectedConversation(TEST_CONVERSATIONS, selected.id).id, selected.id)
  assert.equal(resolveSelectedConversation(TEST_CONVERSATIONS, 'not-visible').id, TEST_CONVERSATIONS[0].id)
  assert.equal(resolveSelectedConversation([], 'anything'), null)
})

test('zero-result filters preserve the previous conversation selection', () => {
  assert.equal(syncSelectedConversationId('sample-dm-arjun', null), 'sample-dm-arjun')
  assert.equal(syncSelectedConversationId(null, null), null)
  assert.equal(syncSelectedConversationId('hidden-id', 'sample-group-design'), 'sample-group-design')
})

test('incoming append preserves other conversations and never mutates history', () => {
  const target = TEST_CONVERSATIONS[0]
  const beforeCount = target.messages.length
  const incoming = { id: 'sample-new', direction: 'them', time: '12:00', body: 'Sample incoming test message' }
  const next = appendIncomingMessage(TEST_CONVERSATIONS, target.id, incoming)
  assert.equal(next.find((conversation) => conversation.id === target.id).messages.length, beforeCount + 1)
  assert.equal(next.find((conversation) => conversation.id === target.id).messages.at(-1), incoming)
  assert.equal(next.find((conversation) => conversation.id === target.id).preview, incoming.body)
  assert.equal(TEST_CONVERSATIONS[0].messages.length, beforeCount)
  assert.equal(next[1], TEST_CONVERSATIONS[1])
})

test('conversation fixtures cover explicit THEM, BOT and YOU directions with text-only media', () => {
  for (const conversation of TEST_CONVERSATIONS) {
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

test('helper fixtures contain no private identifiers, real files or media links', () => {
  const serialized = JSON.stringify({ LOG_FILES, TEST_LOG_ENTRIES, TEST_CONVERSATIONS })
  assert.equal(/knowledge\.json|review\.db|conversations\.db|processed_ids|chat_memory|settings\.json|\.env/i.test(serialized), false)
  assert.equal(/\+?[1-9]\d{9,14}/.test(serialized), false)
  assert.equal(/\b\d{5,15}@(c|g)\.us\b/.test(serialized), false)
  assert.equal(/\b\d{5,15}@s\.whatsapp\.net\b/.test(serialized), false)
  assert.equal(/https?:\/\/|www\./i.test(serialized), false)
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
  const result = appendIncomingMessage(TEST_CONVERSATIONS, 'sample-dm-rina', {
    id: 'capped-incoming', direction: 'them', time: '23:59', body: 'Newest synthetic question.',
  }, { limit: 2 })
  const changed = result.find((conversation) => conversation.id === 'sample-dm-rina')
  assert.equal(changed.messages.length, 2)
  assert.equal(changed.messages.at(-1).id, 'capped-incoming')
  assert.equal(result.find((conversation) => conversation.id === 'unit-dm-two'), TEST_CONVERSATIONS.find((conversation) => conversation.id === 'unit-dm-two'))
})

test('initial log fixtures are displayed newest first in every file', () => {
  for (const file of LOG_FILES) {
    const times = filterLogEntries(TEST_LOG_ENTRIES, { fileId: file.id }).map((entry) => entry.time)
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

test('fieldless commands accept empty values and every required field starts invalid', () => {
  for (const command of ADMIN_COMMANDS) {
    const values = Object.fromEntries(command.fields.map((field) => [field.key, field.defaultValue ?? '']))
    const errors = validateAdminCommand(command, values)
    const requiredFields = command.fields.filter((field) => field.required)
    assert.deepEqual(Object.keys(errors).sort(), requiredFields.map((field) => field.key).sort(), command.id)
    if (!requiredFields.length) {
      const formatted = formatAdminCommand(command, values)
      assert.equal(formatted.startsWith(command.command), true, command.id)
    }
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
  assert.equal(formatAdminCommand(group, { group: '12345@g.us' }), '!group_allow 12345@g.us')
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

test('review helper fixtures have unique IDs and complete full-text fields', () => {
  assert.equal(TEST_REVIEW_ENTRIES.length, 6)
  assert.equal(new Set(TEST_REVIEW_ENTRIES.map((entry) => entry.id)).size, 6)
  for (const entry of TEST_REVIEW_ENTRIES) assert.equal(entry.question.length > 0 && entry.answer.length > 0 && entry.context.length > 0, true)
})

test('review warnings identify link, payment and long-number cases only', () => {
  assert.deepEqual(getReviewFlags(TEST_REVIEW_ENTRIES[0]), [])
  assert.deepEqual(getReviewFlags(TEST_REVIEW_ENTRIES[2]), ['Link'])
  assert.deepEqual(getReviewFlags(TEST_REVIEW_ENTRIES[3]), ['Payment'])
  assert.deepEqual(getReviewFlags(TEST_REVIEW_ENTRIES[4]), ['Long number'])
  assert.deepEqual(getReviewFlags({ question: 'Sample short 1234 reference', answer: 'No warning here.' }), [])
  assert.deepEqual(getReviewFlags({ question: 'Is this stupid?', answer: 'example.coming is text; 1        2 is short.' }), [])
  assert.deepEqual(getReviewFlags({ question: 'Open bit.ly/abc and pay via UPI', answer: 'Call +91 98765 43210.' }), ['Link', 'Payment', 'Long number'])
})

test('review filtering searches full content and warning state', () => {
  assert.deepEqual(filterReviewEntries(TEST_REVIEW_ENTRIES, { query: 'GUIDE.INVALID' }).map((entry) => entry.id), [103])
  assert.deepEqual(filterReviewEntries(TEST_REVIEW_ENTRIES, { flag: 'attention' }).map((entry) => entry.id), [103, 104, 105])
  assert.deepEqual(filterReviewEntries(TEST_REVIEW_ENTRIES, { flag: 'clear' }).map((entry) => entry.id), [101, 102, 106])
  assert.deepEqual(filterReviewEntries(TEST_REVIEW_ENTRIES, { query: 'nothing matches this' }), [])
})

test('selection toggles without duplicates and visible selection preserves hidden choices', () => {
  assert.deepEqual(toggleSelection([], 101), [101])
  assert.deepEqual(toggleSelection([101], 101), [])
  assert.deepEqual(toggleSelection([101], 102).sort(), [101, 102])
  const visible = TEST_REVIEW_ENTRIES.filter((entry) => [102, 103].includes(entry.id))
  assert.deepEqual(setVisibleSelection([101], visible, true).sort(), [101, 102, 103])
  assert.deepEqual(setVisibleSelection([101, 102, 103], visible, false), [101])
})

test('admin metadata and review fixtures avoid private identifiers and real storage paths', () => {
  const serialized = JSON.stringify({ ADMIN_COMMANDS, TEST_REVIEW_ENTRIES })
  assert.equal(serialized.includes('.env'), false)
  assert.equal(serialized.includes('knowledge.json'), false)
  assert.equal(serialized.includes('review.db'), false)
  assert.equal(serialized.includes('conversations.db'), false)
  assert.equal(/\b\d{5,15}@(c|g)\.us\b/.test(serialized), false)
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
  assert.equal(routeField.includes('Choose a node to inspect its message routes'), true)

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
  assert.equal(source.includes('aria-label="Interactive message routes"'), true)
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

/* ------------------------------------------------------------------ */
/* Deliberate live-contract coverage                                   */
/* ------------------------------------------------------------------ */

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload },
  }
}

test('session token storage uses only sessionStorage and survives storage failures', () => {
  const values = new Map()
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
  assert.equal(authClient.readSessionToken(storage), null)
  authClient.storeSessionToken(storage, 'synthetic-token')
  assert.equal(authClient.readSessionToken(storage), 'synthetic-token')
  assert.equal(values.size, 1)
  assert.match([...values.keys()][0], /session|token/i)
  authClient.clearSessionToken(storage)
  assert.equal(authClient.readSessionToken(storage), null)
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() { throw new Error('blocked') } }
  assert.equal(authClient.readSessionToken(broken), null)
  assert.doesNotThrow(() => authClient.storeSessionToken(broken, 'synthetic-token'))
  assert.doesNotThrow(() => authClient.clearSessionToken(broken))
})

test('session token clearing verifies removal, tries an empty fallback, and reports failure', () => {
  const normal = new Map([[authClient.SESSION_TOKEN_KEY, 'synthetic-token']])
  const normalStorage = {
    getItem: (key) => normal.get(key) ?? null,
    setItem: (key, value) => normal.set(key, value),
    removeItem: (key) => normal.delete(key),
  }
  assert.equal(authClient.clearSessionToken(normalStorage), true)
  assert.equal(normal.has(authClient.SESSION_TOKEN_KEY), false)

  const fallback = new Map([[authClient.SESSION_TOKEN_KEY, 'synthetic-token']])
  const fallbackStorage = {
    getItem: (key) => fallback.get(key) ?? null,
    setItem: (key, value) => fallback.set(key, value),
    removeItem() { throw new Error('remove blocked') },
  }
  assert.equal(authClient.clearSessionToken(fallbackStorage), true)
  assert.equal(fallback.get(authClient.SESSION_TOKEN_KEY), '')
  assert.equal(authClient.readSessionToken(fallbackStorage), null)

  const blocked = new Map([[authClient.SESSION_TOKEN_KEY, 'synthetic-token']])
  const blockedStorage = {
    getItem: (key) => blocked.get(key) ?? null,
    setItem() { throw new Error('write blocked') },
    removeItem() { throw new Error('remove blocked') },
  }
  assert.equal(authClient.clearSessionToken(blockedStorage), false)
  assert.equal(blocked.get(authClient.SESSION_TOKEN_KEY), 'synthetic-token')

  const unreadable = {
    getItem() { throw new Error('read blocked') },
    setItem() { },
    removeItem() { },
  }
  assert.equal(authClient.clearSessionToken(unreadable), false)
})

test('API requests send Bearer auth, bounded query params and exact JSON without retrying mutations', async () => {
  const calls = []
  const api = apiClient.createDashboardApi({
    getToken: () => 'synthetic-token',
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      return jsonResponse({ ok: true, rows: [] })
    },
  })
  await api.get('/chats', { query: { limit: 100 } })
  await api.post('/kb/train', { q: 'Question', a: 'Answer' })
  assert.equal(calls.length, 2, 'a mutation must execute exactly once')
  assert.equal(calls[0].url, '/chats?limit=100')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer synthetic-token')
  assert.equal(calls[1].options.method, 'POST')
  assert.equal(calls[1].options.body, JSON.stringify({ q: 'Question', a: 'Answer' }))
  assert.equal(calls[1].options.headers['Content-Type'], 'application/json')
  assert.equal(calls.some((call) => call.url.includes('synthetic-token')), false)
})

test('API 401 logs out once and every surfaced string redacts the active token', async () => {
  let unauthorized = 0
  const api = apiClient.createDashboardApi({
    getToken: () => 'synthetic-token',
    onUnauthorized: () => { unauthorized += 1 },
    fetchImpl: async () => jsonResponse({ ok: false, error: 'unauthorized synthetic-token' }, 401),
  })
  await assert.rejects(() => api.get('/stats'), (error) => {
    assert.equal(error.status, 401)
    assert.equal(error.message.includes('synthetic-token'), false)
    return true
  })
  await assert.rejects(() => api.get('/stats'))
  assert.equal(unauthorized, 2, 'each rejected request notifies the auth boundary')
  const redacted = apiClient.redactPayload({ nested: ['synthetic-token', 'safe'] }, 'synthetic-token')
  assert.deepEqual(redacted, { nested: ['[redacted]', 'safe'] })
})

test('conversation API encodes opaque IDs instead of trusting them as paths', async () => {
  const calls = []
  const api = apiClient.createDashboardApi({
    getToken: () => 'token',
    fetchImpl: async (url) => { calls.push(url); return jsonResponse({ ok: true, conversation: {} }) },
  })
  await api.chatHistory('opaque_id-with/slash?and#hash', 200)
  assert.equal(calls[0], '/chats/opaque_id-with%2Fslash%3Fand%23hash?limit=200')
})

test('SSE obtains a fresh ticket after errors, emits named events and closes timers on cleanup', async () => {
  const tickets = []
  const sources = []
  const scheduled = []
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closed = false
      sources.push(this)
    }
    addEventListener(type, listener) { this.listeners.set(type, listener) }
    close() { this.closed = true }
  }
  const statuses = []
  const events = []
  const connection = eventClient.connectDashboardEvents({
    api: { eventsTicket: async () => ({ ticket: `ticket-${tickets.length + 1}` }) },
    EventSourceImpl: FakeEventSource,
    onEvent: (type, data) => events.push({ type, data }),
    onStatus: (status) => statuses.push(status),
    setTimeoutImpl: (callback, delay) => { scheduled.push({ callback, delay }); return scheduled.length },
    clearTimeoutImpl: () => {},
    retryDelayImpl: () => 5000,
  })
  await Promise.resolve()
  await Promise.resolve()
  tickets.push('ticket-1')
  assert.equal(sources[0].url, '/events?ticket=ticket-1')
  sources[0].listeners.get('log:errors')({ data: JSON.stringify({ id: 'row-1' }) })
  assert.deepEqual(events.at(-1), { type: 'log:errors', data: { id: 'row-1' } })
  sources[0].listeners.get('error')()
  assert.equal(sources[0].closed, true)
  assert.equal(events.some((event) => event.type === 'resync'), false)
  assert.equal(scheduled.at(-1).delay, 5000)
  await scheduled.at(-1).callback()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(sources[1].url, '/events?ticket=ticket-2')
  sources[1].listeners.get('open')()
  assert.equal(events.some((event) => event.type === 'resync'), true)
  connection.close()
  assert.equal(sources[1].closed, true)
  assert.equal(statuses.includes('reconnecting'), true)
})

test('all 32 admin forms map to allowlisted live routes and typed payloads', () => {
  assert.equal(ADMIN_COMMANDS.length, 32)
  const seen = new Set()
  for (const command of ADMIN_COMMANDS) {
    const values = Object.fromEntries(command.fields.map((field) => [field.key, ({
      question: 'Existing question', answer: 'Corrected answer', target: '12345@c.us', group: '12345@g.us',
      scope: 'global', seconds: '0', start: '23:00', end: '07:00', count: '5', path: 'H:/synthetic.pdf', caption: '',
    })[field.key] ?? '']))
    assert.deepEqual(validateAdminCommand(command, values), {}, command.id)
    const request = adminRequests.buildAdminRequest(command, values)
    assert.equal(typeof request.path, 'string', command.id)
    assert.equal(request.path.startsWith('/'), true, command.id)
    assert.equal(request.method, 'POST', command.id)
    assert.equal(request.body && typeof request.body === 'object' && !Array.isArray(request.body), true, command.id)
    seen.add(`${command.id}:${request.path}`)
  }
  assert.equal(seen.size, 32)
  assert.deepEqual(adminRequests.buildAdminRequest(ADMIN_COMMANDS.find((row) => row.id === 'clean-knowledge'), { confirm: 'CLEAN' }), {
    method: 'POST', path: '/kb/clean', body: { confirm: 'CLEAN' },
  })
  assert.deepEqual(adminRequests.buildAdminRequest(ADMIN_COMMANDS.find((row) => row.id === 'misses-clear'), { confirm: 'CLEAR' }), {
    method: 'POST', path: '/misses/clear', body: { confirm: 'CLEAR' },
  })
  assert.deepEqual(adminRequests.buildAdminRequest(ADMIN_COMMANDS.find((row) => row.id === 'misses'), { count: '' }), {
    method: 'POST', path: '/cmd/misses', body: {},
  })
})

test('live admin fields have safe empty defaults and reject newlines and non-JID group/media targets', () => {
  for (const command of ADMIN_COMMANDS) {
    for (const field of command.fields) assert.equal(field.defaultValue ?? '', '', `${command.id}.${field.key}`)
  }
  const train = ADMIN_COMMANDS.find((row) => row.id === 'train')
  assert.match(validateAdminCommand(train, { question: 'Question', answer: 'two\nlines' }).answer, /single line/i)
  const group = ADMIN_COMMANDS.find((row) => row.id === 'group-allow')
  assert.match(validateAdminCommand(group, { group: 'not-a-group' }).group, /@g\.us/)
  assert.deepEqual(validateAdminCommand(group, { group: '12345@g.us' }), {})
  const media = ADMIN_COMMANDS.find((row) => row.id === 'sendmedia')
  assert.match(validateAdminCommand(media, { target: 'opaque-id', path: 'H:/synthetic.pdf', caption: '' }).target, /@c\.us|@g\.us/)
})

test('live chat merge inserts new chats, appends all directions and caps only the target history', () => {
  const existing = [{ id: 'one', kind: 'dm', name: 'DM', preview: 'Old', time: '1', timestamp: 1, messages: [{ id: 'old', direction: 'you', body: 'Old' }], historyLoaded: true }]
  const incoming = { conversationId: 'two', id: 'two', kind: 'group', name: 'Group', preview: 'Hello', timestamp: 2, message: { id: 'new', direction: 'bot', body: 'Hello', time: '2' } }
  const added = liveLogic.mergeChatEvent(existing, incoming)
  assert.equal(added[0].id, 'two')
  assert.equal(added[0].historyLoaded, false)
  assert.equal(added[1], existing[0])
  const updated = liveLogic.mergeChatEvent(existing, { ...incoming, conversationId: 'one', id: 'one' }, { limit: 1 })
  assert.equal(updated[0].messages.length, 1)
  assert.equal(updated[0].messages[0].id, 'new')
  assert.equal(updated[0].preview, 'Hello')
})

test('VT filters combine verdict and DM/group type without hiding zero-result states', () => {
  const rows = [
    { id: 'safe', verdict: 'safe', chat: 'dm' },
    { id: 'bad', verdict: 'malicious', chat: 'group' },
    { id: 'unknown', verdict: 'not_checked', chat: 'dm' },
  ]
  assert.deepEqual(liveLogic.filterVtRows(rows, { verdict: 'malicious', chat: 'all' }).map((row) => row.id), ['bad'])
  assert.deepEqual(liveLogic.filterVtRows(rows, { verdict: 'all', chat: 'dm' }).map((row) => row.id), ['safe', 'unknown'])
  assert.deepEqual(liveLogic.filterVtRows(rows, { verdict: 'safe', chat: 'group' }), [])
})

test('review result formatting preserves every per-ID outcome including conflicts', () => {
  const text = liveLogic.formatReviewResults({ committed: 1, remaining: 2, results: [{ id: 4, ok: true }, { id: 7, ok: false, reason: 'commit_failed_duplicate' }] }, 'approve')
  assert.match(text, /#4.*approved/i)
  assert.match(text, /#7.*commit_failed_duplicate/)
  assert.match(text, /1.*succeeded/i)
  assert.match(text, /2.*remaining/i)
})

test('F-15 review storage failures never render as zero remaining', () => {
  const text = liveLogic.formatReviewResults({
    committed: 1, remaining: null, remaining_error: 'review_store_unavailable',
    results: [{ id: 4, ok: true }],
  }, 'approve')
  assert.match(text, /unavailable/i)
  assert.doesNotMatch(text, /0 remaining/i)
  const statusSource = readFileSync(new URL('../src/dashboard/web/src/pages/StatusPage.jsx', import.meta.url), 'utf8')
  assert.match(statusSource, /review_store_available/)
})

test('successful API payloads preserve short tokens, tickets and exact user content', async () => {
  const payload = { ok: true, ticket: 'x-ticket', rows: [{ message: 'x marks the exact content', nested: 'xx' }] }
  const api = apiClient.createDashboardApi({ getToken: () => 'x', fetchImpl: async () => jsonResponse(payload) })
  const result = await api.eventsTicket()
  assert.deepEqual(result, payload)
  assert.equal(result.ticket, 'x-ticket')
  assert.equal(result.rows[0].message, 'x marks the exact content')
  const reviewApi = apiClient.createDashboardApi({ getToken: () => 'token', fetchImpl: async (url) => { assert.equal(url, '/review?cursor=100&limit=50'); return jsonResponse({ ok: true, pending: [], count: 0 }) } })
  await reviewApi.review({ cursor: 100, limit: 50 })
})

test('stable-ID snapshot merge retains arrivals received while HTTP was in flight', () => {
  const snapshot = [{ id: 'file-offset-100', body: 'disk row' }]
  const current = [{ id: 'file-offset-200', body: 'SSE arrival' }, { id: 'file-offset-100', body: 'older duplicate' }]
  assert.deepEqual(liveLogic.mergeStableRows(snapshot, current, { limit: 2 }).map((row) => row.id), ['file-offset-200', 'file-offset-100'])
  assert.deepEqual(liveLogic.mergeStableRows(snapshot, current, { limit: 2, oldestFirst: true }).map((row) => row.id), ['file-offset-100', 'file-offset-200'])
  assert.equal(liveLogic.mergeStableRows(snapshot, current, { limit: 1 }).length, 1)
  assert.deepEqual(snapshot, [{ id: 'file-offset-100', body: 'disk row' }])
})

test('review selection is capped explicitly without dropping earlier page selections', () => {
  assert.deepEqual(liveLogic.capReviewSelection([101, 102, 103], 100), { ids: [101, 102, 103], limited: false })
  assert.deepEqual(liveLogic.capReviewSelection([101, 102, 103], 2), { ids: [101, 102], limited: true })
})

test('SSE emits resync only after replacement open so gap records are refetched', async () => {
  const sources = []
  const scheduled = []
  const serverRows = [{ id: 'before-gap' }]
  const events = []
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = new Map(); this.closed = false; sources.push(this) }
    addEventListener(type, listener) { this.listeners.set(type, listener) }
    close() { this.closed = true }
  }
  const connection = eventClient.connectDashboardEvents({
    api: { eventsTicket: async () => ({ ticket: `ticket-${sources.length + 1}` }) },
    EventSourceImpl: FakeEventSource,
    onEvent: (type, data) => {
      events.push({ type, data })
      if (type === 'resync') events.push({ type: 'refetched', data: [...serverRows] })
    },
    setTimeoutImpl: (callback, delay) => { scheduled.push({ callback, delay }); return scheduled.length },
    clearTimeoutImpl: () => {},
    retryDelayImpl: () => 100,
  })
  await Promise.resolve(); await Promise.resolve()
  sources[0].listeners.get('open')()
  const initialResyncCount = events.filter((event) => event.type === 'resync').length
  sources[0].listeners.get('error')()
  serverRows.push({ id: 'arrived-during-disconnected-gap' })
  assert.equal(events.filter((event) => event.type === 'resync').length, initialResyncCount)
  await scheduled.at(-1).callback()
  assert.equal(events.filter((event) => event.type === 'resync').length, initialResyncCount)
  sources[1].listeners.get('open')()
  assert.equal(events.filter((event) => event.type === 'resync').length, initialResyncCount + 1)
  const refetch = events.filter((event) => event.type === 'refetched').at(-1)
  assert.equal(refetch.data.some((row) => row.id === 'arrived-during-disconnected-gap'), true)
  assert.ok(events.findIndex((event) => event.type === 'resync') < events.findIndex((event) => event.type === 'refetched'))
  connection.close()
})

test('first SSE open resyncs records written between initial HTTP and stream open', async () => {
  const sources = []
  const serverRows = [{ id: 'initial-http' }]
  const refetches = []
  class FakeEventSource {
    constructor() { this.listeners = new Map(); sources.push(this) }
    addEventListener(type, listener) { this.listeners.set(type, listener) }
    close() {}
  }
  const connection = eventClient.connectDashboardEvents({
    api: { eventsTicket: async () => ({ ticket: 'first-ticket' }) },
    EventSourceImpl: FakeEventSource,
    onEvent: (type) => { if (type === 'resync') refetches.push([...serverRows]) },
    setTimeoutImpl: () => 1, clearTimeoutImpl: () => {},
  })
  await Promise.resolve(); await Promise.resolve()
  serverRows.push({ id: 'written-before-first-open' })
  assert.equal(refetches.length, 0)
  sources[0].listeners.get('open')()
  assert.equal(refetches.length, 1)
  assert.equal(refetches[0].some((row) => row.id === 'written-before-first-open'), true)
  connection.close()
})

test('request arrival tracker drops old rows on clear/rotation and preserves only that request’s arrivals', () => {
  const tracker = liveLogic.createArrivalTracker()
  tracker.add({ id: 'outside-request-old-row' })
  tracker.begin()
  assert.deepEqual(tracker.finish([]), [])
  tracker.begin()
  tracker.add({ id: 'true-in-flight-arrival' })
  assert.deepEqual(tracker.finish([]).map((row) => row.id), ['true-in-flight-arrival'])
  tracker.begin()
  assert.deepEqual(tracker.finish([{ id: 'rotated-current-row' }]).map((row) => row.id), ['rotated-current-row'])
})

test('live conversation cap keeps the selected chat and evicts oldest non-selected rows beyond 100', () => {
  let rows = [{ id: 'selected', kind: 'dm', name: 'Selected', preview: '', timestamp: 0, messages: [], historyLoaded: true }]
  for (let index = 0; index < 105; index += 1) {
    rows = liveLogic.mergeChatEvent(rows, {
      conversationId: `chat-${index}`, kind: 'dm', name: `Chat ${index}`, preview: 'new', timestamp: index + 1,
      message: { id: `message-${index}`, direction: 'them', body: 'new', time: String(index) },
    }, { selectedId: 'selected' })
  }
  assert.equal(rows.length, 100)
  assert.equal(new Set(rows.map((row) => row.id)).size, 100)
  assert.equal(rows.some((row) => row.id === 'selected'), true)
  assert.equal(rows[0].id, 'chat-104')
  const capped = liveLogic.capConversationRows(Array.from({ length: 101 }, (_, id) => ({ id: `row-${id}` })), { selectedId: 'row-100' })
  assert.equal(capped.rows.length, 100)
  assert.equal(capped.evictedIds.includes('row-100'), false)
})

test('history reconciliation trusts authoritative messageCount and adds only new request arrivals', () => {
  const snapshot = { id: 'old-chat', messageCount: 42, timestamp: 4, messages: [{ id: 'disk-1', body: 'disk' }] }
  const result = liveLogic.reconcileConversationHistory(snapshot, [{ id: 'live-1', body: 'live', direction: 'them' }], { limit: 200 })
  assert.equal(result.messageCount, 43)
  assert.deepEqual(result.messages.map((row) => row.id), ['disk-1', 'live-1'])
  const cleared = liveLogic.reconcileConversationHistory({ ...snapshot, messageCount: 0, messages: [] }, [])
  assert.equal(cleared.messageCount, 0)
  assert.deepEqual(cleared.messages, [])
})

test('F-23 history reconciliation dedupes arrivals and never double-counts a live arrival', () => {
  const snapshot = { id: 'old-chat', messageCount: 43, timestamp: 4, messages: [{ id: 'disk-1', body: 'disk' }] }
  const duplicate = liveLogic.reconcileConversationHistory(snapshot, [
    { id: 'live-1', body: 'first', direction: 'them', timestamp: 5 },
    { id: 'live-1', body: 'duplicate delivery', direction: 'them', timestamp: 5 },
  ], { limit: 200 })
  assert.deepEqual(duplicate.messages.map((row) => row.id), ['disk-1', 'live-1'])
  assert.equal(duplicate.messageCount, 44)

  const alreadyCounted = liveLogic.reconcileConversationHistory(snapshot, [
    { id: 'live-1', body: 'counted in DB total but absent from tail', direction: 'them', timestamp: 5 },
  ], { limit: 200, currentMessageCount: 43 })
  assert.equal(alreadyCounted.messageCount, 43)
  assert.deepEqual(alreadyCounted.messages.map((row) => row.id), ['disk-1', 'live-1'])

  const fileNewerThanCount = liveLogic.reconcileConversationHistory({
    ...snapshot,
    messageCount: 42,
    messages: [{ id: 'live-1', body: 'file includes the arrival', direction: 'them', timestamp: 5 }],
  }, [{ id: 'live-1', body: 'duplicate live delivery', direction: 'them', timestamp: 5 }], { currentMessageCount: 43 })
  assert.equal(fileNewerThanCount.messageCount, 43)
  assert.deepEqual(fileNewerThanCount.messages.map((row) => row.id), ['live-1'])

  const equalTimestamps = liveLogic.reconcileConversationHistory(snapshot, [
    { id: 'live-a', body: 'first distinct arrival', direction: 'them', timestamp: 5 },
    { id: 'live-b', body: 'second distinct arrival', direction: 'bot', timestamp: 5 },
  ], { limit: 200, currentMessageCount: 45 })
  assert.deepEqual(equalTimestamps.messages.map((row) => row.id), ['disk-1', 'live-a', 'live-b'])
  assert.equal(equalTimestamps.messageCount, 45)

  const cappedSnapshot = {
    ...snapshot,
    messageCount: 201,
    messages: Array.from({ length: 200 }, (_, index) => ({ id: `disk-${index}`, body: 'disk' })),
  }
  const capped = liveLogic.reconcileConversationHistory(cappedSnapshot, [
    { id: 'live-counted-outside-tail', body: 'counted outside tail', direction: 'them', timestamp: 5 },
  ], { limit: 200, currentMessageCount: 201 })
  assert.equal(capped.messageCount, 201)
  assert.equal(capped.messages.length, 200)
  const empty = liveLogic.reconcileConversationHistory({ ...snapshot, messageCount: 0, messages: [] }, [], { currentMessageCount: 0 })
  assert.equal(empty.messageCount, 0)
  assert.equal(empty.messages.length, 0)
})

test('F-23 history tracker preserves exact newest-tail order beyond 200 and 500 arrivals', () => {
  for (const total of [201, 501, 650]) {
    const arrivals = Array.from({ length: total }, (_, index) => ({
      id: `ordered-${index + 1}`,
      body: `Ordered arrival ${index + 1}`,
      preview: `Ordered arrival ${index + 1}`,
      direction: 'them',
      timestamp: index + 1,
    }))
    const preRequestCount = Math.min(250, total)
    const tracker = liveLogic.createHistoryArrivalTracker(arrivals.slice(preRequestCount - 200, preRequestCount))
    for (const row of arrivals.slice(preRequestCount)) tracker.add(row)
    const result = liveLogic.reconcileConversationHistory(
      { id: 'ordered-chat', messageCount: total, messages: [], timestamp: 0 },
      tracker.finish(),
      { limit: 200, currentMessageCount: total },
    )
    assert.equal(result.messages.length, 200)
    assert.deepEqual(result.messages.map((row) => row.id), arrivals.slice(-200).map((row) => row.id))
    assert.equal(result.messageCount, total)
    assert.equal(result.preview, `Ordered arrival ${total}`)
    assert.equal(result.timestamp, total)
  }
})

test('F-24 displayed uptime uses a monotonic observation without another health request', () => {
  const original = { ok: true, service: 'dashboard', uptime_s: 42 }
  const observed = liveLogic.observeHealth(original, 1000)
  assert.equal(original.observed_at_ms, undefined)
  assert.equal(liveLogic.getDisplayedUptimeSeconds(observed, 1000), 42)
  assert.equal(liveLogic.getDisplayedUptimeSeconds(observed, 6500), 47)
  assert.equal(liveLogic.getDisplayedUptimeSeconds(observed, 500), 42)
})

test('API unauthorized callbacks carry the captured auth epoch even when token text is unchanged', async () => {
  let current = { token: 'same-token', generation: 1 }
  const seen = []
  const api = apiClient.createDashboardApi({
    getAuthContext: () => ({ ...current }),
    onUnauthorized: (context) => seen.push(context),
    fetchImpl: async () => {
      const status = 401
      const payload = { ok: false, error: 'unauthorized' }
      const response = jsonResponse(payload, status)
      if (current.generation === 1) current = { token: 'same-token', generation: 2 }
      return response
    },
  })
  await assert.rejects(() => api.get('/stats'))
  await assert.rejects(() => api.get('/stats'))
  assert.equal(seen[0].generation, 1)
  assert.equal(seen[1].generation, 2)
  assert.equal(authClient.isAuthContextCurrent(seen[0], current), false)
  assert.equal(authClient.isAuthContextCurrent(seen[1], current), true)
})

test('partial review commits are loud outcomes with separately blocked approval IDs', () => {
  const payload = { committed: 2, remaining: 1, results: [
    { id: 4, ok: true }, { id: 7, ok: false, committed: true, reason: 'committed_delete_failed' },
  ] }
  const ids = liveLogic.classifyReviewResults(payload)
  assert.deepEqual(ids.partial, [7])
  const text = liveLogic.formatReviewResults(payload, 'approve')
  assert.match(text, /partial/i)
  assert.match(text, /#7.*deletion failed/i)
  assert.match(text, /2.*committed/i)
})

test('single-row partial API failures keep the committed marker for approval blocking', async () => {
  const api = apiClient.createDashboardApi({
    getToken: () => 'token',
    fetchImpl: async () => jsonResponse({ ok: false, error: 'committed_delete_failed', committed: true, remaining: 1 }, 500),
  })
  await assert.rejects(() => api.post('/review/approve/7', {}), (error) => {
    assert.equal(error.status, 500)
    assert.equal(error.payload.committed, true)
    assert.equal(liveLogic.isPartialCommitError(error), true)
    return true
  })
})

test('dangerous admin metadata and requests require typed phrases and dry-run confirmation', () => {
  assert.equal(ADMIN_COMMANDS.find((row) => row.id === 'dryrun-on').dangerous, true)
  assert.equal(ADMIN_COMMANDS.find((row) => row.id === 'clean-knowledge').confirmationPhrase, 'CLEAN')
  assert.equal(ADMIN_COMMANDS.find((row) => row.id === 'misses-clear').confirmationPhrase, 'CLEAR')
  assert.deepEqual(adminRequests.buildAdminRequest(ADMIN_COMMANDS.find((row) => row.id === 'clean-knowledge'), {}).body, { confirm: '' })
  assert.deepEqual(adminRequests.buildAdminRequest(ADMIN_COMMANDS.find((row) => row.id === 'misses-clear'), {}).body, { confirm: '' })
})

test('VT ordering is malicious-first then newest within each verdict after live merges', () => {
  const rows = [
    { id: 'safe-new', verdict: 'safe', ts: '2026-12-07T12:00:00Z' },
    { id: 'bad-old', verdict: 'malicious', ts: '2026-12-07T10:00:00Z' },
    { id: 'bad-new', verdict: 'malicious', ts: '2026-12-07T11:00:00Z' },
    { id: 'unknown', verdict: 'not_checked', ts: '2026-12-07T13:00:00Z' },
  ]
  assert.deepEqual(liveLogic.sortVtRows(rows).map((row) => row.id), ['bad-new', 'bad-old', 'safe-new', 'unknown'])
})

test('trailing runner coalesces dirty notifications into exactly one deferred refresh', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const calls = []
  const runner = liveLogic.createTrailingRunner(async () => {
    calls.push(calls.length)
    if (calls.length === 1) await gate
  })
  const first = runner.run()
  await Promise.resolve()
  const second = runner.run()
  const third = runner.run()
  release()
  await Promise.all([first, second, third])
  assert.equal(calls.length, 2)
})

test('production screens contain no simulated-data controls or demo-success language', () => {
  const webRoot = new URL('../src/dashboard/web/src/', import.meta.url)
  const files = []
  const walk = (url) => {
    for (const entry of readdirSync(url, { withFileTypes: true })) {
      const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), url)
      if (entry.isDirectory()) walk(child)
      else if (/\.(?:jsx|mjs|html)$/.test(entry.name)) files.push(child)
    }
  }
  walk(webRoot)
  for (const file of files) {
    const source = readFileSync(file, 'utf8')
    assert.equal(/Synthetic demo|sample tail|sample incoming|Preview command|Demo preview|Restore six samples|No command ran/i.test(source), false, file.pathname)
    assert.equal(/dangerouslySetInnerHTML|\beval\s*\(/.test(source), false, file.pathname)
  }
})

for (const { name, run } of tests) {
  try {
    await run()
    checks += 1
    console.log(`ok ${checks} - ${name}`)
  } catch (error) {
    checks += 1
    console.log(`not ok ${checks} - ${name}`)
    console.error(error)
    process.exitCode = 1
    break
  }
}
if (process.exitCode !== 1) console.log(`\n${checks} dashboard frontend checks passed.`)
