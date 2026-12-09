const text = (values, key) => String(values?.[key] ?? '').trim()

export function buildAdminRequest(command, values = {}) {
  const post = (path, body = {}) => ({ method: 'POST', path, body })
  const enabled = command.id.endsWith('-on')
  switch (command.id) {
    case 'help': case 'pause': case 'resume': case 'digest': case 'stats': case 'context': return post(`/cmd/${command.id}`)
    case 'learning-on': case 'learning-off': return post('/cmd/learning', { on: enabled })
    case 'debug-on': case 'debug-off': return post('/cmd/debug', { on: enabled })
    case 'dryrun-on': case 'dryrun-off': return post('/cmd/dryrun', { on: enabled })
    case 'quiet-on': case 'quiet-off': return post('/cmd/quiet', { on: enabled })
    case 'dnd-off': return post('/cmd/dnd_off')
    case 'dnd-set': return post('/cmd/dnd', { start: text(values, 'start'), end: text(values, 'end') })
    case 'changet': return post('/cmd/changet', { target: text(values, 'scope'), seconds: Number(text(values, 'seconds')) })
    case 'misses': {
      const limit = text(values, 'count')
      return post('/cmd/misses', limit ? { limit: Number(limit) } : {})
    }
    case 'misses-clear': return post('/misses/clear', { confirm: text(values, 'confirm') })
    case 'train': return post('/kb/train', { q: text(values, 'question'), a: text(values, 'answer') })
    case 'forget': return post('/kb/forget', { q: text(values, 'question') })
    case 'correct': return post('/kb/correct', { old: text(values, 'question'), new: text(values, 'answer') })
    case 'export-kb': return post('/kb/export')
    case 'backup': return post('/kb/backup')
    case 'clean-knowledge': return post('/kb/clean', { confirm: text(values, 'confirm') })
    case 'blacklist': return post('/lists/blacklist', { target: text(values, 'target'), action: 'add' })
    case 'whitelist': return post('/lists/blacklist', { target: text(values, 'target'), action: 'remove' })
    case 'learn-block': return post('/lists/learnblock', { target: text(values, 'target'), action: 'add' })
    case 'learn-allow': return post('/lists/learnblock', { target: text(values, 'target'), action: 'remove' })
    case 'group-allow': return post('/lists/groups', { id: text(values, 'group'), action: 'allow' })
    case 'group-block': return post('/lists/groups', { id: text(values, 'group'), action: 'block' })
    case 'sendmedia': return post('/media/send', { chatId: text(values, 'target'), filePath: text(values, 'path'), caption: text(values, 'caption') })
    default: throw new Error('Unknown admin form.')
  }
}
