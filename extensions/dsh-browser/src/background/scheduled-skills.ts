import {
  loadScheduledSkills, parseScheduledSkillCommand, scheduledSkillUrl, SCHEDULED_CHAT_KEY, SCHEDULED_SKILL_ALARM, SCHEDULED_SKILLS_KEY,
  MAX_SCHEDULE_MINUTES, MAX_SCHEDULE_INSTRUCTIONS, type ScheduledChatReceipt, type ScheduledSkill, type ScheduledSkillRequest, type ScheduledSkillResult,
} from '../scheduled-skills.ts'
import { loadChatSkills, supportsScheduledSkillInputs, type ChatSkill } from '../skill/chat-skill.ts'

import { loadManagedSkills, type ManagedSkill } from '../skill/managed-skill.ts'

export type ScheduledSource = { kind: 'browser'; skill: ChatSkill }
  | { kind: 'managed'; skill: ManagedSkill } | { kind: 'prompt'; instructions: string }

type RunResult = Pick<ScheduledSkillResult, 'status' | 'text'>

export class ScheduledSkills {
  private queue = Promise.resolve()
  private readonly ready = this.restore()

  constructor(private readonly execute: (job: ScheduledSkill, source: ScheduledSource) => Promise<RunResult>) {}

  private alarm(job: ScheduledSkill): Promise<void> | void {
    return chrome.alarms.create(SCHEDULED_SKILL_ALARM + job.id, { periodInMinutes: job.minutes })
  }

  private async restore(): Promise<void> {
    const jobs = await loadScheduledSkills()
    if (jobs.some(job => job.running !== null)) {
      for (const job of jobs) {
        if (job.running !== null) this.finish(job, {
          status: 'needs-attention',
          text: job.locale === 'zh' ? '浏览器后台在执行期间重启，请检查上一次的执行结果。'
            : 'The browser background restarted during this run. Check the previous execution outcome.',
        })
      }
      await this.save(jobs)
    }
    for (const job of jobs) {
      if (!job.enabled) continue
      const alarm = await chrome.alarms.get(SCHEDULED_SKILL_ALARM + job.id)
      if (alarm?.periodInMinutes !== job.minutes) await this.alarm(job)
    }
  }

  private save(jobs: ScheduledSkill[]): Promise<void> {
    return chrome.storage.local.set({ [SCHEDULED_SKILLS_KEY]: jobs })
  }

  private update<T>(change: (jobs: ScheduledSkill[]) => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      await this.ready
      return change(await loadScheduledSkills())
    })
    this.queue = result.then(() => {}, () => {})
    return result
  }

  private finish(job: ScheduledSkill, result: RunResult): void {
    if (job.running === null) return
    job.results = [{
      ...job.running, ...result, finishedAt: Date.now(), unread: result.status !== 'no-update',
      text: result.text.slice(0, 6000),
    }, ...job.results].slice(0, 12)
    job.running = null
  }

  private async sources(): Promise<Array<Exclude<ScheduledSource, { kind: 'prompt' }>>> {
    const [browser, managed] = await Promise.all([loadChatSkills(), loadManagedSkills()])
    return [
      ...browser.map(skill => ({ kind: 'browser' as const, skill })),
      ...managed.map(skill => ({ kind: 'managed' as const, skill })),
    ]
  }

  private async prepareJob(jobs: ScheduledSkill[], request: Extract<ScheduledSkillRequest, { command: 'create' | 'create-from-chat' }>): Promise<ScheduledSkill> {
    const zh = request.locale === 'zh'
    const parsed = request.command === 'create-from-chat' ? parseScheduledSkillCommand(request.prompt) : null
    const minutes = request.command === 'create' ? request.minutes : parsed?.minutes
    if (jobs.length >= 20) throw new Error(zh ? '最多可保存 20 个定时任务。' : 'You can save up to 20 scheduled tasks.')
    this.validateInterval(minutes, zh)
    // A panel may still display the previous URL after an in-page navigation.
    // Pin the current committed URL of the tab associated with the request.
    let tab: chrome.tabs.Tab | undefined
    if (request.tabId !== undefined) {
      tab = await chrome.tabs.get(request.tabId).catch(() => undefined)
    } else if (request.windowId !== undefined) {
      const tabs = await chrome.tabs.query({ active: true, windowId: request.windowId }).catch(() => [])
      tab = tabs[0]
    }
    if (tab?.id === undefined) throw new Error(zh ? '请先打开目标网页。' : 'Open the target web page first.')
    const url = scheduledSkillUrl(tab.url)
    if (url === null) {
      throw new Error(zh ? '定时任务需要绑定到当前标签页中的 HTTP 或 HTTPS 网页。'
        : 'Scheduled tasks require an HTTP or HTTPS page in the current tab.')
    }
    let source: ScheduledSource | undefined
    if (parsed !== null && 'instructions' in parsed) {
      this.validateInstructions(parsed.instructions, zh, true)
      source = { kind: 'prompt', instructions: parsed.instructions }
    } else {
      const sources = await this.sources()
      if (request.command === 'create') {
        source = sources.find(item => item.kind === (request.skillKind ?? 'browser') && item.skill.id === request.skillId)
      } else if (parsed !== null && 'skillName' in parsed) {
        const requestedName = parsed.skillName.toLocaleLowerCase()
        const matches = sources.filter(item => item.skill.name.toLocaleLowerCase() === requestedName)
        if (matches.length > 1) throw new Error(zh ? '有同名技能，请在「定时」页选择具体技能。' : 'More than one skill has that name. Select the intended skill in Schedule.')
        source = matches[0]
      }
      if (source === undefined) throw new Error(zh ? '找不到所选技能。' : 'The selected skill is unavailable.')
    }
    if (source.kind === 'browser' && source.skill.allowedOrigins.length > 0 && !source.skill.allowedOrigins.includes(new URL(url).origin)) {
      throw new Error(zh ? '所选技能不适用于当前网页。请打开该技能支持的网页。'
        : 'This skill does not apply to the current page. Open a page supported by the skill.')
    }
    if (source.kind === 'browser' && !supportsScheduledSkillInputs(source.skill)) {
      throw new Error(zh ? '请先为浏览器技能的必填项设置默认值。' : 'Set defaults for required browser skill inputs first.')
    }
    return {
      id: crypto.randomUUID(), skillId: source.kind === 'prompt' ? '' : source.skill.id,
      skillKind: source.kind, skillName: source.kind === 'prompt' ? this.promptTitle(source.instructions) : source.skill.name,
      ...(source.kind === 'prompt' ? { instructions: source.instructions } : {}),
      locale: zh ? 'zh' : 'en', target: { url, tabId: tab.id, title: (tab.title || new URL(url).hostname).slice(0, 180) },
      minutes, enabled: true, running: null, results: [],
    }
  }

  private async create(jobs: ScheduledSkill[], request: Extract<ScheduledSkillRequest, { command: 'create' | 'create-from-chat' }>): Promise<void> {
    let job: ScheduledSkill | undefined
    let result: string
    try {
      job = await this.prepareJob(jobs, request)
      await this.alarm(job)
      result = request.locale === 'zh'
        ? `已创建定时任务「${job.skillName}」，每 ${job.minutes} 分钟在「${job.target.title}」运行。结果会保存在「定时」。`
        : `Scheduled “${job.skillName}” every ${job.minutes} minutes on “${job.target.title}”. Results appear in Schedule.`
    } catch (error) {
      if (request.command === 'create') throw error
      job = undefined
      const reason = error instanceof Error ? error.message : String(error)
      result = request.locale === 'zh' ? `创建定时任务失败。 ${reason}` : `Could not create the task. ${reason}`
    }
    try {
      if (request.command === 'create-from-chat') {
        const stored = await chrome.storage.local.get(SCHEDULED_CHAT_KEY)
        const receipts: ScheduledChatReceipt[] = stored[SCHEDULED_CHAT_KEY] ?? []
        const receipt: ScheduledChatReceipt = {
          id: crypto.randomUUID(), sessionId: request.sessionId, afterRows: request.afterRows,
          prompt: request.prompt, result,
        }
        await chrome.storage.local.set({
          [SCHEDULED_CHAT_KEY]: [...receipts, receipt].slice(-80),
          ...(job === undefined ? {} : { [SCHEDULED_SKILLS_KEY]: [job, ...jobs] }),
        })
      } else if (job !== undefined) {
        await this.save([job, ...jobs])
      }
    } catch (error) {
      if (job !== undefined) await chrome.alarms.clear(SCHEDULED_SKILL_ALARM + job.id)
      throw error
    }
  }

  private promptTitle(instructions: string): string {
    return instructions.split('\n', 1)[0]!.slice(0, 80)
  }

  private validateInterval(minutes: number | undefined, zh: boolean): asserts minutes is number {
    if (minutes === undefined || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_SCHEDULE_MINUTES) {
      throw new Error(zh ? '间隔须为 1 至 1440 分钟的整数。' : 'Choose a whole-minute interval from 1 to 1440.')
    }
  }

  private validateInstructions(instructions: string, zh: boolean, required: boolean): void {
    if (required && instructions === '') throw new Error(zh ? '请填写提示词。' : 'Enter the task prompt.')
    if (instructions.length > MAX_SCHEDULE_INSTRUCTIONS) {
      throw new Error(zh ? '定时任务提示词最多 12000 字符。' : 'Scheduled prompts may contain up to 12,000 characters.')
    }
  }

  private async edit(jobs: ScheduledSkill[], job: ScheduledSkill, minutes: number, text: string): Promise<void> {
    const zh = job.locale === 'zh'
    const instructions = text.trim()
    const fromPrompt = job.skillKind === 'prompt'
    this.validateInterval(minutes, zh)
    this.validateInstructions(instructions, zh, fromPrompt)
    const edited: ScheduledSkill = {
      ...job, minutes, instructions: instructions || undefined,
      skillName: fromPrompt ? this.promptTitle(instructions) : job.skillName,
    }
    const reschedule = job.enabled && minutes !== job.minutes
    if (reschedule) await this.alarm(edited)
    try {
      await this.save(jobs.map(item => item.id === job.id ? edited : item))
    } catch (error) {
      if (reschedule) await Promise.resolve(this.alarm(job)).catch(() => {})
      throw error
    }
  }

  request(request: ScheduledSkillRequest): Promise<void> {
    return this.update(async jobs => {
      if (request.command === 'create' || request.command === 'create-from-chat') {
        await this.create(jobs, request)
        return
      }
      const job = jobs.find(item => item.id === request.id)
      if (job === undefined) {
        if (request.command === 'edit') throw new Error('Scheduled task no longer exists')
        return
      }
      switch (request.command) {
        case 'edit':
          await this.edit(jobs, job, request.minutes, request.instructions)
          return
        case 'toggle':
          if (request.enabled) await this.alarm(job)
          job.enabled = request.enabled
          await this.save(jobs)
          if (!job.enabled) await chrome.alarms.clear(SCHEDULED_SKILL_ALARM + job.id)
          return
        case 'read': {
          const result = job.results.find(item => item.id === request.resultId)
          if (result?.unread) {
            result.unread = false
            await this.save(jobs)
          }
          return
        }
        case 'remove':
          if (job.running !== null) throw new Error(job.locale === 'zh' ? '当前正在执行，请稍后删除。' : 'Wait for the current run before deleting.')
          await this.save(jobs.filter(item => item.id !== job.id))
          await chrome.alarms.clear(SCHEDULED_SKILL_ALARM + job.id)
      }
    })
  }

  async tick(id: string, periodInMinutes?: number): Promise<void> {
    const job = await this.update(async jobs => {
      const current = jobs.find(item => item.id === id)
      if (current === undefined || !current.enabled || current.running !== null
        || (periodInMinutes !== undefined && current.minutes !== periodInMinutes)) return
      current.running = { id: crypto.randomUUID(), startedAt: Date.now() }
      await this.save(jobs)
      return current
    })
    if (job === undefined) return

    let result: RunResult
    try {
      const kind = job.skillKind ?? 'browser'
      let source: ScheduledSource | undefined
      if (kind === 'prompt') {
        if (job.instructions !== undefined) source = { kind, instructions: job.instructions }
      } else if (kind === 'managed') {
        const skill = (await loadManagedSkills()).find(item => item.id === job.skillId)
        if (skill !== undefined) source = { kind, skill }
      } else {
        const skill = (await loadChatSkills()).find(item => item.id === job.skillId)
        if (skill !== undefined) source = { kind, skill }
      }
      if (source === undefined) throw new Error(job.locale === 'zh' ? '技能已删除。' : 'The skill has been deleted.')
      result = await this.execute(job, source)
    } catch (error) {
      result = { status: 'failed', text: error instanceof Error ? error.message : String(error) }
    }
    await this.update(async jobs => {
      const current = jobs.find(item => item.id === id)
      if (current === undefined) return
      this.finish(current, result)
      await this.save(jobs)
    })
  }
}
