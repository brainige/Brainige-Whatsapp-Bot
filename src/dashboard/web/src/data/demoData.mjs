export const NAV_ITEMS = [
  { id: 'status', label: 'Status', title: 'Bot status', icon: 'status' },
  { id: 'console', label: 'Console', title: 'Console and operation logs', icon: 'console' },
  { id: 'messages', label: 'Messages', title: 'Incoming messages', icon: 'messages' },
  { id: 'admin', label: 'Admin', title: 'Admin commands', icon: 'admin' },
  { id: 'review', label: 'Review', title: 'Review queue', icon: 'review' },
]

export const ROUTE_NODES = [
  { id: 'dm', label: 'Direct messages', shortLabel: 'DMs', icon: 'messages', description: 'Incoming direct chats' },
  { id: 'groups', label: 'Groups', shortLabel: 'Groups', icon: 'groups', description: 'Incoming group chats' },
  { id: 'bot', label: 'Brainige bot', shortLabel: 'Bot', icon: 'status', description: 'Reply and decision path' },
  { id: 'model', label: 'Local model', shortLabel: 'Model', icon: 'model', description: 'Local fallback service' },
  { id: 'review', label: 'Review queue', shortLabel: 'Review', icon: 'review', description: 'Human approval gate' },
  { id: 'logs', label: 'Operation logs', shortLabel: 'Logs', icon: 'console', description: 'Local decision records' },
]

export const ROUTE_DEFINITIONS = [
  { id: 'dm-bot', from: 'dm', to: 'bot', label: 'Direct messages to bot', bend: 1 },
  { id: 'groups-bot', from: 'groups', to: 'bot', label: 'Groups to bot', bend: -1 },
  { id: 'bot-model', from: 'bot', to: 'model', label: 'Bot to local model', bend: -1 },
  { id: 'model-review', from: 'model', to: 'review', label: 'Local model to review queue', bend: 1 },
  { id: 'bot-review', from: 'bot', to: 'review', label: 'Bot to review queue', bend: 1 },
  { id: 'bot-logs', from: 'bot', to: 'logs', label: 'Bot to operation logs', bend: -1 },
  { id: 'groups-logs', from: 'groups', to: 'logs', label: 'Groups to operation logs', bend: 1 },
]

export const LOG_ROW_LIMIT = 120
export const MESSAGE_HISTORY_LIMIT = 80

export const LOG_FILES = [
  { id: 'errors', fileName: 'errors.txt', label: 'Errors' },
  { id: 'errors-old', fileName: 'errors.old.txt', label: 'Previous errors' },
  { id: 'admin', fileName: 'admin.txt', label: 'Admin' },
  { id: 'human-needed', fileName: 'human_needed.txt', label: 'Human needed' },
  { id: 'misses', fileName: 'misses.txt', label: 'Misses' },
]
