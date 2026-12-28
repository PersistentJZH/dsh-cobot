// DSH serves the browser plugin as one script. Keep React and the host's
// colour tokens external, and include the offline dictionaries and styles.
import { readFileSync, writeFileSync } from 'node:fs'
import './check-avatars.mjs'
import { loadMemoryClient } from '../client/index.js'
import { createHub } from '../client/settings.js'
import { relayURL } from '../dist/mobile/protocol/link.js'
import { createMobile } from '../client/mobile.js'
import { createChat, createReplyText } from '../client/chat.js'
import { createApprovals } from '../client/approvals.js'
import { createCrew } from '../client/crew.js'
import { createCrewForms } from '../client/crew-forms.js'
import { crewTargets } from '../dist/cobot-crew-chat.js'
import { createTaskCenter } from '../client/task-center.js'
import { parseReviewDiff } from '../client/review-diff.js'
import { createComposer, createComposerMenus } from '../client/composer.js'
import { createTimeline } from '../client/timeline.js'
import { createLibrary } from '../client/library.js'
import { createSkills } from '../client/skills.js'
import { createDashboard } from '../client/dashboard.js'
import { createActivity } from '../client/activity.js'
import { createAutomations } from '../client/automations.js'
import { createReports } from '../client/reports.js'
import { createRunLog } from '../client/run-log.js'
import { createUsageReport } from '../client/usage-report.js'
import { createUsage } from '../client/usage.js'
import { createReceipts } from '../client/receipts.js'
import { registerAssignments } from '../client/assignments.js'
import { createMentions } from '../client/mentions.js'
import { createAvatars } from '../client/avatars.js'
import { createCatalog } from '../client/avatar-catalog.js'
import { hasFileMention } from '../dist/cobot-mentions.js'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const logo = 'data:image/svg+xml;base64,' + readFileSync(new URL('../client/cobot-icon.svg', import.meta.url), 'base64')
const version = JSON.parse(read('package.json')).version
const dictionaries = Object.fromEntries(['en', 'zh'].map(language => [
  language, JSON.parse(read('locale/' + language + '.json')).ui,
]))
// Portrait IDs are persisted. Keep the original SVGs (1–5) and both comic rows in the same animal order.
const portrait = name => 'data:image/webp;base64,' +
  readFileSync(new URL('../client/crew-avatars/' + name + '.webp', import.meta.url), 'base64')
const comicPortraits = Object.fromEntries(['fox', 'cat', 'owl', 'puppy', 'rabbit'].flatMap((name, i) => [
  [6 + i, portrait(name)], [11 + i, portrait(name + '-dark')],
]))
const styles = read('client/memory.css') + read('client/library.css') + read('client/settings.css') +
  read('client/mobile.css') + read('client/usage.css') + read('client/activity.css') + read('client/avatars.css') +
  read('client/avatar-catalog.css') + read('client/chat.css') + read('client/task-center.css') + read('client/composer.css') +
  read('client/reports.css') + read('client/usage-report.css') + read('client/run-log.css') +
  read('client/dashboard.css') + read('client/skills.css') + read('client/crew.css') + read('client/crew-access.css') + read('client/automations.css')
const args = [JSON.stringify(dictionaries), JSON.stringify(styles), createHub, createChat, createLibrary, createReceipts, registerAssignments,
  createMentions, hasFileMention, createAvatars, createCatalog, createComposer, createComposerMenus, createTimeline, createUsage, createActivity,
  createDashboard, parseReviewDiff, createSkills, createMobile, relayURL, createTaskCenter,
  createCrew, createCrewForms, crewTargets, createAutomations, JSON.stringify(comicPortraits), createReplyText, JSON.stringify(logo), JSON.stringify(version),
  createReports, createUsageReport, createRunLog, createApprovals]
writeFileSync(new URL('../dist/client.js', import.meta.url), '(' + loadMemoryClient + ')(' + args.join(',\n') + ')\n')
