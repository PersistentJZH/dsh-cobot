// DSH serves the browser plugin as one script. Keep React and the host's
// colour tokens external, and include the offline dictionaries and styles.
import { readFileSync, writeFileSync } from 'node:fs'
import './check-avatars.mjs'
import { loadMemoryClient } from '../client/index.js'
import { createHub } from '../client/settings.js'
import { createChat } from '../client/chat.js'
import { createTaskCenter } from '../client/task-center.js'
import { parseReviewDiff } from '../client/review-diff.js'
import { createComposer } from '../client/composer.js'
import { createTimeline } from '../client/timeline.js'
import { createLibrary } from '../client/library.js'
import { createSkills } from '../client/skills.js'
import { createDashboard } from '../client/dashboard.js'
import { createActivity } from '../client/activity.js'
import { createUsage } from '../client/usage.js'
import { createReceipts } from '../client/receipts.js'
import { registerAssignments } from '../client/assignments.js'
import { createMentions } from '../client/mentions.js'
import { createAvatars } from '../client/avatars.js'
import { createCatalog } from '../client/avatar-catalog.js'
import { hasFileMention } from '../dist/bond-mentions.js'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const dictionaries = Object.fromEntries(['en', 'zh'].map(language => [
  language, JSON.parse(read('locale/' + language + '.json')).ui,
]))
const styles = read('client/memory.css') + read('client/library.css') + read('client/settings.css') +
  read('client/usage.css') + read('client/activity.css') + read('client/avatars.css') +
  read('client/avatar-catalog.css') + read('client/chat.css') + read('client/task-center.css') + read('client/composer.css') +
  read('client/dashboard.css') + read('client/skills.css')
const args = [JSON.stringify(dictionaries), JSON.stringify(styles), createHub, createChat, createLibrary, createReceipts, registerAssignments,
  createMentions, hasFileMention, createAvatars, createCatalog, createComposer, createTimeline, createUsage, createActivity,
  createDashboard, parseReviewDiff, createSkills, createTaskCenter]
writeFileSync(new URL('../dist/client.js', import.meta.url), '(' + loadMemoryClient + ')(' + args.join(',\n') + ')\n')
