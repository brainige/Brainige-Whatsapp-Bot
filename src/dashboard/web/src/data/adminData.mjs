const textField = (key, label, options = {}) => ({
  key,
  label,
  defaultValue: '',
  type: 'text',
  required: true,
  singleToken: true,
  ...options,
})

const targetField = (options = {}) => textField('target', 'Chat or user ID', {
  hint: 'Enter one existing bot chat or user identifier.',
  ...options,
})

const groupField = () => textField('group', 'Group JID', {
  jid: 'group',
  hint: 'Required explicit group JID ending in @g.us.',
})

const simple = (id, name, command, description, options = {}) => ({
  id,
  name,
  command,
  syntax: command,
  description,
  fields: [],
  dangerous: false,
  ...options,
})

export const ADMIN_GROUPS = [
  {
    id: 'operation',
    label: 'Bot operation',
    description: 'Pause, inspect and change the running bot.',
    commands: [
      simple('help', 'Command help', '!help', 'Read the current self-chat command reference.'),
      simple('pause', 'Pause replies', '!pause', 'Pause bot replies globally using the configured duration.'),
      simple('resume', 'Resume replies', '!resume', 'Clear the global reply pause.'),
      simple('learning-on', 'Enable learning', '!learning on', 'Turn learned-answer collection on.'),
      simple('learning-off', 'Disable learning', '!learning off', 'Turn learned-answer collection off.'),
      simple('debug-on', 'Enable debug detail', '!debug on', 'Enable additional terminal diagnostics.'),
      simple('debug-off', 'Disable debug detail', '!debug off', 'Return to standard terminal diagnostics.'),
      simple('dryrun-on', 'Enable dry-run', '!dryrun on', 'Log decisions without sending live bot replies.', {
        dangerous: true,
        confirmation: 'This changes live reply behavior: the bot will log decisions without sending live replies.',
      }),
      simple('dryrun-off', 'Disable dry-run', '!dryrun off', 'Restore normal live replies.'),
      simple('quiet-on', 'Enable quiet terminal', '!quiet on', 'Hide per-message terminal decisions.'),
      simple('quiet-off', 'Disable quiet terminal', '!quiet off', 'Show per-message terminal decisions.'),
      simple('digest', 'Daily digest', '!digest', 'Read the current daily activity summary.'),
      simple('stats', 'Bot statistics', '!stats', 'Read current operational statistics.'),
      simple('context', 'Active contexts', '!context', 'Read active conversation contexts.'),
    ],
  },
  {
    id: 'knowledge',
    label: 'Knowledge',
    description: 'Train, correct, export and maintain live knowledge entries.',
    commands: [
      simple('train', 'Train a pair', '!train', 'Submit one question and answer to the learning quality filters.', {
        syntax: '!train question|answer',
        fields: [
          textField('question', 'Question', { singleToken: false, forbidPipe: true }),
          textField('answer', 'Answer', { singleToken: false, type: 'textarea' }),
        ],
      }),
      simple('forget', 'Forget a question', '!forget', 'Remove the matching knowledge question.', {
        syntax: '!forget question',
        dangerous: true,
        confirmation: 'This removes matching knowledge from the running bot. This action cannot be undone from the dashboard.',
        fields: [textField('question', 'Question to forget', { singleToken: false })],
      }),
      simple('correct', 'Correct an answer', '!correct', 'Replace the answer for an existing knowledge question.', {
        syntax: '!correct existing question|new answer',
        dangerous: true,
        confirmation: 'This replaces an existing answer in the live knowledge base.',
        fields: [
          textField('question', 'Existing question', { singleToken: false, forbidPipe: true }),
          textField('answer', 'New answer', { singleToken: false, type: 'textarea' }),
        ],
      }),
      simple('export-kb', 'Export knowledge', '!export_kb', 'Write a knowledge export through the bot’s existing backup path.'),
      simple('backup', 'Back up bot data', '!backup', 'Run the bot’s existing data backup routine.'),
      simple('clean-knowledge', 'Clean knowledge', '!clean_knowledge', 'Run quality-filter cleanup across live knowledge entries.', {
        dangerous: true,
        confirmation: 'Cleanup can remove several live knowledge entries. Confirm only after reviewing the current knowledge base.',
        confirmationPhrase: 'CLEAN',
      }),
    ],
  },
  {
    id: 'access',
    label: 'Access and groups',
    description: 'Change reply and learning permissions for real bot IDs.',
    commands: [
      simple('blacklist', 'Blacklist a user', '!blacklist', 'Block replies and learning for the entered ID.', {
        syntax: '!blacklist chat or user ID',
        dangerous: true,
        confirmation: 'This changes live reply behavior for the entered ID.',
        fields: [targetField()],
      }),
      simple('whitelist', 'Remove a blacklist entry', '!whitelist', 'Restore normal handling for the entered ID.', {
        syntax: '!whitelist chat or user ID',
        fields: [targetField()],
      }),
      simple('learn-block', 'Block learning from a user', '!learn_block', 'Block learning while replies continue.', {
        syntax: '!learn_block chat or user ID',
        fields: [targetField()],
      }),
      simple('learn-allow', 'Allow learning from a user', '!learn_allow', 'Re-enable learning for the entered ID.', {
        syntax: '!learn_allow chat or user ID',
        fields: [targetField()],
      }),
      simple('group-allow', 'Allow a group', '!group_allow', 'Allow replies in the specified group JID.', {
        syntax: '!group_allow group JID',
        fields: [groupField()],
      }),
      simple('group-block', 'Block a group', '!group_block', 'Block replies in the specified group JID.', {
        syntax: '!group_block group JID',
        dangerous: true,
        confirmation: 'This changes live reply behavior for the specified group.',
        fields: [groupField()],
      }),
    ],
  },
  {
    id: 'timing',
    label: 'Timing and quiet hours',
    description: 'Change pause durations and the quiet-hours schedule.',
    commands: [
      simple('changet', 'Change pause duration', '!changet', 'Set a global or per-chat pause duration.', {
        syntax: '!changet global or chat ID seconds',
        fields: [
          textField('scope', 'Global or chat ID', { pauseTarget: true, hint: 'Enter global or one explicit chat JID.' }),
          { key: 'seconds', label: 'Duration in seconds', defaultValue: '', type: 'number', required: true, min: 0, integer: true, hint: 'Zero or a positive whole number.' },
        ],
      }),
      simple('dnd-set', 'Set quiet hours', '!dnd_set', 'Set the 24-hour quiet-hours window in IST.', {
        syntax: '!dnd_set start end',
        fields: [
          { key: 'start', label: 'Start time in IST', defaultValue: '', type: 'time', required: true, hint: 'Use a 24-hour time.' },
          { key: 'end', label: 'End time in IST', defaultValue: '', type: 'time', required: true, hint: 'An overnight window is allowed.' },
        ],
      }),
      simple('dnd-off', 'Disable quiet hours', '!dnd_off', 'Turn the quiet-hours schedule off.'),
    ],
  },
  {
    id: 'records',
    label: 'Records and media',
    description: 'Inspect missed questions and use the existing media command.',
    commands: [
      simple('misses', 'List missed questions', '!misses', 'Read a bounded list of unanswered questions.', {
        syntax: '!misses [1 to 25]',
        fields: [{ key: 'count', label: 'Number of rows', defaultValue: '', type: 'number', required: false, min: 1, max: 25, integer: true, hint: 'Optional. Choose 1 to 25 rows.' }],
      }),
      simple('misses-clear', 'Clear missed questions', '!misses clear', 'Clear the unanswered-question record.', {
        dangerous: true,
        confirmation: 'This permanently clears the bot’s missed-question record.',
        confirmationPhrase: 'CLEAR',
      }),
      simple('sendmedia', 'Send a media file', '!sendmedia', 'Send an existing local file to an explicit real chat JID.', {
        syntax: '!sendmedia chat JID file path caption',
        dangerous: true,
        confirmation: 'This asks the running bot to send the specified local file to the specified real chat. Verify both before continuing.',
        fields: [
          targetField({ label: 'Destination chat JID', jid: 'chat', hint: 'Required real JID ending in @c.us or @g.us.' }),
          textField('path', 'Existing local file path', { hint: 'The bot host must already have access to this single-token path.' }),
          textField('caption', 'Optional caption', { required: false, singleToken: false }),
        ],
      }),
    ],
  },
]

export const ADMIN_COMMANDS = ADMIN_GROUPS.flatMap((group) => (
  group.commands.map((command) => ({ ...command, groupId: group.id, groupLabel: group.label }))
))
