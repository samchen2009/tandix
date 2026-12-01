export const SCHEDULED_SKILLS_KEY = 'tandix.scheduled-skills.v1'
export const SCHEDULED_SKILL_ALARM = 'tandix-scheduled-skill:'

export const SCHEDULED_CHAT_KEY = 'tandix.scheduled-chat.v1'
export const MAX_SCHEDULE_MINUTES = 1440
export const MAX_SCHEDULE_INSTRUCTIONS = 12000

export interface ScheduledChatReceipt {
  id: string
  sessionId: string
  afterRows: number
  prompt: string
  result: string
}

export type ScheduledInstruction = { minutes: number; skillName: string } | { minutes: number; instructions: string }
export type ScheduledSkillKind = 'browser' | 'managed' | 'prompt'

export interface ScheduledSkillTarget {
  url: string
  title: string
  tabId: number
}

export type ScheduledSkillStatus = 'completed' | 'no-update' | 'failed' | 'needs-attention'

export interface ScheduledSkillResult {
  id: string
  startedAt: number
  finishedAt: number
  status: ScheduledSkillStatus
  text: string
  unread: boolean
}

export interface ScheduledSkill {
  id: string
  skillId: string
  skillKind?: ScheduledSkillKind
  instructions?: string
  skillName: string
  target: ScheduledSkillTarget
  minutes: number
  locale: 'zh' | 'en'
  enabled: boolean
  running: { id: string; startedAt: number } | null
  results: ScheduledSkillResult[]
}

type SchedulePage = { tabId?: number; windowId?: number; locale: 'zh' | 'en' }
export type ScheduledSkillRequest = ({ type: 'tandix.schedule'; command: 'create'; skillId: string; skillKind?: 'browser' | 'managed'; minutes: number } & SchedulePage)
  | ({ type: 'tandix.schedule'; command: 'create-from-chat'; sessionId: string; afterRows: number; prompt: string } & SchedulePage)
  | { type: 'tandix.schedule'; command: 'edit'; id: string; minutes: number; instructions: string }
  | { type: 'tandix.schedule'; command: 'toggle'; id: string; enabled: boolean }
  | { type: 'tandix.schedule'; command: 'read'; id: string; resultId: string }
  | { type: 'tandix.schedule'; command: 'remove'; id: string }

export async function loadScheduledSkills(): Promise<ScheduledSkill[]> {
  const stored = await chrome.storage.local.get(SCHEDULED_SKILLS_KEY)
  return stored[SCHEDULED_SKILLS_KEY] ?? []
}

export function scheduledSkillUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000) return null
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === ''
      ? url.href : null
  } catch { return null }
}

export function parseScheduledSkillCommand(text: string): ScheduledInstruction | null {
  const input = text.trim().replace(/[。.!！]$/u, '')
  if (/[?？]$/u.test(input) || /(?:吗|么)$/u.test(input)) return null
  const command = input.replace(/^(?:请\s*)?(?:帮我\s*)?(?:创建(?:一个)?定时任务[\s，,：:]*)?/u, '')
    .replace(/^please\s+/iu, '')
  const zh = /^每(?:隔)?\s*(\d+)\s*(分钟|小时)[\s，,：:]*([\s\S]+)$/u.exec(command)
  const en = /^((?:run|execute|check|monitor|read|summarize|scan|review|refresh|collect)\b[\s\S]*?)\s+every\s+(\d+)\s+(minutes?|hours?)$/iu.exec(command)
  if (zh === null && en === null) return null
  const hours = zh?.[2] === '小时' || /^hours?$/iu.test(en?.[3] ?? '')
  const minutes = Number(zh?.[1] ?? en?.[2]) * (hours ? 60 : 1)
  const instructions = (zh?.[3] ?? en?.[1] ?? '').trim()
  if (instructions === '' || /^(?:能否|可否|可以(?:吗|么)|怎么|如何)/u.test(instructions)) return null
  const skill = /^(?:在当前(?:聊天室|页面|网页|标签页)\s*)?(?:执行|运行)\s*(?:(?:一下|一次)\s*)?(?:技能\s*(.+)|(.+?)\s*技能)$/u.exec(instructions)
    ?? /^(?:run|execute)\s+(?:the\s+)?skill\s+(.+)$/iu.exec(instructions)
    ?? /^(?:在当前(?:聊天室|页面|网页|标签页)\s*)?(?:执行|运行)\s*(?:一次\s*)?([「『“"][^」』”"]+[」』”"])$/u.exec(instructions)
  const skillName = (skill?.[1] ?? skill?.[2])?.trim().replace(/^[「『“"'\s]+|[」』”"'\s]+$/gu, '')
  return skillName === undefined || /[\n，,。；;]/u.test(skillName) ? { minutes, instructions } : { minutes, skillName }
}

export function chooseScheduledTab<T extends { id?: number; url?: string }>(tabs: T[], url: string, preferredId: number): T | undefined {
  const matches = tabs.filter(tab => tab.id !== undefined && scheduledSkillUrl(tab.url) === url)
  return matches.find(tab => tab.id === preferredId) ?? (matches.length === 1 ? matches[0] : undefined)
}
