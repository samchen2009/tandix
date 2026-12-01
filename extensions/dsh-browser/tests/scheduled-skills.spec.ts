// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduledSkills } from '../src/background/scheduled-skills.ts'
import { loadScheduledSkills, parseScheduledSkillCommand, SCHEDULED_SKILL_ALARM, SCHEDULED_SKILLS_KEY, SCHEDULED_CHAT_KEY } from '../src/scheduled-skills.ts'

vi.mock('../src/skill/chat-skill.ts', () => ({
  supportsScheduledSkillInputs: () => true,
  loadChatSkills: async () => [{ id: 'summary', name: '问题摘要', allowedOrigins: ['https://example.test'], parameters: [] }],
}))

vi.mock('../src/skill/managed-skill.ts', () => ({
  loadManagedSkills: async () => [{ id: 'managed', name: '网页助手任务', instructions: '记录页面结果' }],
}))

const roomUrl = 'https://example.test/room#one'
const create = {
  type: 'tandix.schedule', command: 'create', skillId: 'summary', locale: 'zh',
  minutes: 5, tabId: 1,
} as const

let stored: Record<string, unknown>
const alarms = {
  create: vi.fn(),
  get: vi.fn(),
  clear: vi.fn(async () => true),
}

beforeEach(() => {
  stored = {}
  vi.clearAllMocks()
  vi.stubGlobal('chrome', {
    alarms,
    storage: { local: {
      get: async (key: string) => ({ [key]: structuredClone(stored[key]) }),
      set: async (value: Record<string, unknown>) => { Object.assign(stored, structuredClone(value)) },
    } },
    tabs: { get: async () => ({ id: 1, title: '聊天室', url: roomUrl }) },
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('scheduled skills', () => {
  it('recognizes a chat command and keeps the room identifier', async () => {
    expect(parseScheduledSkillCommand('每 5 分钟在当前聊天室运行一次「问题摘要」技能。')).toEqual({
      minutes: 5, skillName: '问题摘要',
    })
    expect(parseScheduledSkillCommand('每 5 分钟执行一下技能问题摘要')).toEqual({ minutes: 5, skillName: '问题摘要' })
    expect(parseScheduledSkillCommand('Run skill “Summary” every 5 minutes')).toEqual({ minutes: 5, skillName: 'Summary' })
    expect(parseScheduledSkillCommand('帮我看一下消息')).toBeNull()
    const scheduler = new ScheduledSkills(vi.fn())
    await scheduler.request(create)
    const [job] = await loadScheduledSkills()
    expect(job?.target.url).toBe(roomUrl)
    expect(alarms.create).toHaveBeenCalledWith(SCHEDULED_SKILL_ALARM + job?.id, { periodInMinutes: 5 })
  })

  it('schedules a managed skill or explicit instructions and preserves the original chat text', async () => {
    const run = vi.fn().mockResolvedValue({ status: 'completed', text: '处理完成' })
    const scheduler = new ScheduledSkills(run)
    const page = { type: 'tandix.schedule', command: 'create-from-chat', sessionId: 'session-a',
      afterRows: 2, locale: 'zh', tabId: 1 } as const
    const prompt = '  请帮我创建一个定时任务，每 5 分钟检查当前聊天室。\n发现新问题就生成摘要。  '
    await scheduler.request({ ...page, prompt })
    await scheduler.request({ ...page, prompt: '每 5 分钟运行「网页助手任务」技能' })
    const [managed, task] = await loadScheduledSkills()
    expect(managed).toMatchObject({ skillKind: 'managed', skillId: 'managed' })
    expect(task).toMatchObject({ skillKind: 'prompt', instructions: '检查当前聊天室。\n发现新问题就生成摘要' })
    expect(stored[SCHEDULED_CHAT_KEY]).toMatchObject([
      { prompt, sessionId: 'session-a', afterRows: 2, result: expect.stringContaining('已创建定时任务') },
      { result: expect.stringContaining('网页助手任务') },
    ])
    await scheduler.tick(managed!.id)
    await scheduler.tick(task!.id)
    expect(run).toHaveBeenCalledWith(expect.anything(), { kind: 'managed', skill: expect.objectContaining({ instructions: '记录页面结果' }) })
    expect(run).toHaveBeenCalledWith(expect.anything(), { kind: 'prompt', instructions: task!.instructions })
    expect(parseScheduledSkillCommand('每 5 分钟运行一次吗？')).toBeNull()
    expect(parseScheduledSkillCommand('Should it run every 5 minutes')).toBeNull()
  })

  it('resolves the active page within the panel window and checks the live origin', async () => {
    const scheduler = new ScheduledSkills(vi.fn())
    const query = vi.fn(async () => [{ id: 4, title: '新页面', url: 'https://example.test/new-room#latest' } as chrome.tabs.Tab])
    Object.assign(chrome.tabs, { query })
    await scheduler.request({ ...create, tabId: undefined, windowId: 7 })
    expect(query).toHaveBeenCalledWith({ active: true, windowId: 7 })
    expect((await loadScheduledSkills())[0]?.target).toMatchObject({ tabId: 4, url: 'https://example.test/new-room#latest' })
    query.mockResolvedValueOnce([{ id: 4, url: 'https://other.test/' } as chrome.tabs.Tab])
    await expect(scheduler.request({ ...create, tabId: undefined, windowId: 7 })).rejects.toThrow('所选技能不适用于当前网页')
  })

  it('skips overlaps, persists individual unread results, and pauses later ticks', async () => {
    type Completion = { status: 'completed'; text: string }
    let complete!: (value: Completion) => void
    const pending = new Promise<Completion>(resolve => { complete = resolve })
    const execute = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce({ status: 'no-update', text: '' })
    const scheduler = new ScheduledSkills(execute)
    await scheduler.request(create)
    const id = (await loadScheduledSkills())[0]!.id
    const running = scheduler.tick(id)
    await scheduler.tick(id)
    expect(execute).toHaveBeenCalledTimes(1)
    expect((await loadScheduledSkills())[0]?.running).not.toBeNull()
    complete({ status: 'completed', text: '有 3 条新问题' })
    await running
    await scheduler.tick(id)
    const [job] = await loadScheduledSkills()
    expect(job?.results.map(item => [item.status, item.unread])).toEqual([['no-update', false], ['completed', true]])
    await scheduler.request({ type: 'tandix.schedule', command: 'read', id, resultId: job!.results[1]!.id })
    await scheduler.request({ type: 'tandix.schedule', command: 'toggle', id, enabled: false })
    await scheduler.tick(id)
    expect((await loadScheduledSkills())[0]?.results[1]?.unread).toBe(false)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('edits the next run without losing results or resuming a paused task', async () => {
    const execute = vi.fn().mockResolvedValue({ status: 'completed', text: 'Existing result' })
    const scheduler = new ScheduledSkills(execute)
    const promptJob = { type: 'tandix.schedule', command: 'create-from-chat', sessionId: 'session-a',
      afterRows: 0, locale: 'zh', tabId: 1, prompt: '每 5 分钟检查当前聊天室' } as const
    await scheduler.request(promptJob)
    const id = (await loadScheduledSkills())[0]!.id
    const alarm = SCHEDULED_SKILL_ALARM + id
    await scheduler.tick(id, 5)
    const [before] = await loadScheduledSkills()
    const edit = { type: 'tandix.schedule', command: 'edit', id, minutes: 10, instructions: '汇总新消息' } as const

    await scheduler.request(edit)
    expect(alarms.create).toHaveBeenLastCalledWith(alarm, { periodInMinutes: 10 })
    expect((await loadScheduledSkills())[0]).toMatchObject({
      id, minutes: 10, skillName: '汇总新消息', instructions: '汇总新消息', results: before!.results,
    })
    await scheduler.tick(id, 5)
    expect(execute).toHaveBeenCalledTimes(1)
    await scheduler.tick(id, 10)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ minutes: 10 }), { kind: 'prompt', instructions: '汇总新消息' })

    alarms.create.mockClear()
    await scheduler.request({ ...edit, instructions: '仅汇总文字消息' })
    await expect(scheduler.request({ ...edit, instructions: '  ' })).rejects.toThrow('请填写提示词')
    expect(alarms.create).not.toHaveBeenCalled()
    await scheduler.request({ type: 'tandix.schedule', command: 'toggle', id, enabled: false })
    await scheduler.request({ ...edit, minutes: 15 })
    expect((await loadScheduledSkills())[0]).toMatchObject({ minutes: 15, enabled: false })
    expect(alarms.create).not.toHaveBeenCalled()
    await scheduler.request({ type: 'tandix.schedule', command: 'toggle', id, enabled: true })
    expect(alarms.create).toHaveBeenCalledWith(alarm, { periodInMinutes: 15 })
  })

  it('recovers a pending run as an unread record without rerunning it', async () => {
    const first = new ScheduledSkills(vi.fn())
    await first.request(create)
    const [job] = await loadScheduledSkills()
    stored[SCHEDULED_SKILLS_KEY] = [{ ...job, running: { id: 'interrupted', startedAt: 123 } }]
    const execute = vi.fn()
    const restarted = new ScheduledSkills(execute)
    await restarted.request({ type: 'tandix.schedule', command: 'read', id: job!.id, resultId: 'other' })
    expect((await loadScheduledSkills())[0]?.results[0]).toMatchObject({
      id: 'interrupted', status: 'needs-attention', unread: true,
    })
    expect(execute).not.toHaveBeenCalled()
    expect(alarms.get).toHaveBeenCalledWith(SCHEDULED_SKILL_ALARM + job!.id)
  })
})
