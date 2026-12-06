const textField = (key, label, defaultValue, options = {}) => ({
  key,
  label,
  defaultValue,
  type: 'text',
  required: true,
  singleToken: true,
  ...options,
})

const targetField = (key = 'target', label = 'Sample chat or user ID') => (
  textField(key, label, 'sample-dm-rina', { hint: 'Text is used only in the local command preview.' })
)

const groupField = (required = false) => (
  textField('group', 'Sample group ID', 'sample-group-design', {
    required,
    hint: required ? 'A synthetic group identifier; no chat is contacted.' : 'Leave blank to preview the in-group form.',
  })
)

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
    description: 'Pause, inspect and change the sample runtime posture.',
    commands: [
      simple('help', 'Command help', '!help', 'Preview the self-chat command reference.'),
      simple('pause', 'Pause replies', '!pause', 'Preview the global pause command.'),
      simple('resume', 'Resume replies', '!resume', 'Preview the global resume command.'),
      simple('learning-on', 'Enable learning', '!learning on', 'Preview turning learned-answer collection on.'),
      simple('learning-off', 'Disable learning', '!learning off', 'Preview turning learned-answer collection off.'),
      simple('debug-on', 'Enable debug detail', '!debug on', 'Preview additional terminal diagnostics.'),
      simple('debug-off', 'Disable debug detail', '!debug off', 'Preview standard terminal diagnostics.'),
      simple('dryrun-on', 'Enable dry-run', '!dryrun on', 'Preview decision logging without live replies.'),
      simple('dryrun-off', 'Disable dry-run', '!dryrun off', 'Preview the normal live-reply posture.'),
      simple('quiet-on', 'Enable quiet terminal', '!quiet on', 'Preview hiding per-message terminal decisions.'),
      simple('quiet-off', 'Disable quiet terminal', '!quiet off', 'Preview showing per-message terminal decisions.'),
      simple('digest', 'Daily digest', '!digest', 'Preview the daily activity summary request.'),
      simple('stats', 'Bot statistics', '!stats', 'Preview the operational statistics request.'),
      simple('context', 'Active contexts', '!context', 'Preview the active conversation-context request.'),
    ],
  },
  {
    id: 'knowledge',
    label: 'Knowledge',
    description: 'Train, correct, export and maintain sample knowledge entries.',
    commands: [
      simple('train', 'Train a pair', '!train', 'Preview adding one question and answer.', {
        syntax: '!train question|answer',
        fields: [
          textField('question', 'Sample question', 'What are the sample weekend hours?', { singleToken: false, forbidPipe: true }),
          textField('answer', 'Sample answer', 'Sample weekend hours are ten until four.', { singleToken: false, type: 'textarea' }),
        ],
      }),
      simple('forget', 'Forget a question', '!forget', 'Preview removing one matching knowledge question.', {
        syntax: '!forget question',
        dangerous: true,
        confirmation: 'A live forget command removes matching knowledge. This demo only shows the command text.',
        fields: [textField('question', 'Question to forget', 'What are the sample weekend hours?', { singleToken: false })],
      }),
      simple('correct', 'Correct an answer', '!correct', 'Preview replacing the answer for an existing question.', {
        syntax: '!correct existing question|new answer',
        dangerous: true,
        confirmation: 'A live correction replaces an existing answer. No knowledge entry is changed in this demo.',
        fields: [
          textField('question', 'Existing sample question', 'What are the sample weekend hours?', { singleToken: false, forbidPipe: true }),
          textField('answer', 'New sample answer', 'The corrected sample answer is shown here.', { singleToken: false, type: 'textarea' }),
        ],
      }),
      simple('export-kb', 'Export knowledge', '!export_kb', 'Preview the knowledge-export request. No file is created.'),
      simple('backup', 'Back up bot data', '!backup', 'Preview the backup request. No files are copied.'),
      simple('clean-knowledge', 'Clean knowledge', '!clean_knowledge', 'Preview the quality-filter cleanup request.', {
        dangerous: true,
        confirmation: 'A live cleanup can remove several knowledge entries. This demo cannot touch the knowledge base.',
      }),
    ],
  },
  {
    id: 'access',
    label: 'Access and groups',
    description: 'Preview reply and learning permissions with synthetic IDs.',
    commands: [
      simple('blacklist', 'Blacklist a user', '!blacklist', 'Preview blocking replies and learning for a sample ID.', {
        syntax: '!blacklist chat or user ID',
        dangerous: true,
        confirmation: 'A live blacklist changes reply behavior. No sample ID is added anywhere in this demo.',
        fields: [targetField()],
      }),
      simple('whitelist', 'Remove a blacklist entry', '!whitelist', 'Preview restoring normal handling for a sample ID.', {
        syntax: '!whitelist chat or user ID',
        fields: [targetField()],
      }),
      simple('learn-block', 'Block learning from a user', '!learn_block', 'Preview blocking learning while replies continue.', {
        syntax: '!learn_block chat or user ID',
        fields: [targetField()],
      }),
      simple('learn-allow', 'Allow learning from a user', '!learn_allow', 'Preview re-enabling learning for a sample ID.', {
        syntax: '!learn_allow chat or user ID',
        fields: [targetField()],
      }),
      simple('group-allow', 'Allow a group', '!group_allow', 'Preview allowing a synthetic group ID.', {
        syntax: '!group_allow [group ID]',
        fields: [groupField(false)],
      }),
      simple('group-block', 'Block a group', '!group_block', 'Preview blocking a synthetic group ID.', {
        syntax: '!group_block [group ID]',
        dangerous: true,
        confirmation: 'A live group block changes reply behavior. This demo leaves every group setting unchanged.',
        fields: [groupField(false)],
      }),
    ],
  },
  {
    id: 'timing',
    label: 'Timing and quiet hours',
    description: 'Preview pause durations and the quiet-hours schedule.',
    commands: [
      simple('changet', 'Change pause duration', '!changet', 'Preview a global or per-chat pause duration.', {
        syntax: '!changet global or chat ID seconds',
        fields: [
          {
            key: 'scope', label: 'Scope', defaultValue: 'global', type: 'select', required: true,
            options: [
              { value: 'global', label: 'Global pause' },
              { value: 'sample-dm-rina', label: 'Sample DM · Rina' },
              { value: 'sample-group-design', label: 'Sample group · Design club' },
            ],
            hint: 'All choices are local sample labels.',
          },
          { key: 'seconds', label: 'Duration in seconds', defaultValue: '300', type: 'number', required: true, min: 0, integer: true, hint: 'Zero or a positive whole number.' },
        ],
      }),
      simple('dnd-set', 'Set quiet hours', '!dnd_set', 'Preview a 24-hour quiet-hours window in IST.', {
        syntax: '!dnd_set start end',
        fields: [
          { key: 'start', label: 'Start time in IST', defaultValue: '23:00', type: 'time', required: true, hint: 'Use a 24-hour time.' },
          { key: 'end', label: 'End time in IST', defaultValue: '07:00', type: 'time', required: true, hint: 'An overnight window is allowed.' },
        ],
      }),
      simple('dnd-off', 'Disable quiet hours', '!dnd_off', 'Preview turning the quiet-hours schedule off.'),
    ],
  },
  {
    id: 'records',
    label: 'Records and media',
    description: 'Preview unanswered-question records and the media command.',
    commands: [
      simple('misses', 'List missed questions', '!misses', 'Preview a bounded list of unanswered questions.', {
        syntax: '!misses [1 to 25]',
        fields: [{ key: 'count', label: 'Number of sample rows', defaultValue: '', type: 'number', required: false, min: 1, max: 25, integer: true, hint: 'Optional. Choose 1 to 25 rows, or leave blank to preview !misses.' }],
      }),
      simple('misses-clear', 'Clear missed questions', '!misses clear', 'Preview clearing the unanswered-question log.', {
        dangerous: true,
        confirmation: 'A live clear removes the miss record. The demo does not open or change that record.',
      }),
      simple('sendmedia', 'Send a media file', '!sendmedia', 'Preview the full media command with a synthetic target and path.', {
        syntax: '!sendmedia chat ID file path caption',
        dangerous: true,
        confirmation: 'A live media command sends a file to a chat. This demo reads no file and contacts nobody.',
        fields: [
          targetField(),
          textField('path', 'Sample file path', 'sample-media.pdf', { hint: 'The path is never opened or checked.' }),
          textField('caption', 'Optional sample caption', 'Sample caption only', { required: false, singleToken: false }),
        ],
      }),
    ],
  },
]

export const ADMIN_COMMANDS = ADMIN_GROUPS.flatMap((group) => (
  group.commands.map((command) => ({ ...command, groupId: group.id, groupLabel: group.label }))
))
