import { useState } from 'react'
import { MAX_SCHEDULE_INSTRUCTIONS, MAX_SCHEDULE_MINUTES,
  type ScheduledSkill, type ScheduledSkillRequest, type ScheduledSkillResult, type ScheduledSkillTarget } from '../scheduled-skills.ts'

export async function sendScheduledSkillRequest(request: ScheduledSkillRequest): Promise<void> {
  if ((request.command === 'create' || request.command === 'create-from-chat') && request.tabId === undefined) {
    const currentWindow = await chrome.windows.getCurrent().catch(() => undefined)
    request = { ...request, windowId: currentWindow?.id }
  }
  const response = await chrome.runtime.sendMessage(request) as { ok?: boolean; message?: string } | undefined
  if (!response?.ok) throw new Error(response?.message ?? 'Tandix scheduling is unavailable')
}

export function ScheduledSkillsPanel({ jobs, skills, target, locale }: {
  jobs: ScheduledSkill[]
  skills: Array<{ id: string; name: string; kind: 'browser' | 'managed' }>
  target: ScheduledSkillTarget | null
  locale: 'zh' | 'en'
}): React.JSX.Element {
  const zh = locale === 'zh'
  const [skillKey, setSkillKey] = useState('')
  const [minutes, setMinutes] = useState('5')
  const [creating, setCreating] = useState(false)
  const selectedSkill = skills.find(skill => `${skill.kind}:${skill.id}` === skillKey)
  const [selectedJob, setSelectedJob] = useState<string | null>(null)
  const [selectedResult, setSelectedResult] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState<{ jobId: string; minutes: string; instructions: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const job = jobs.find(item => item.id === selectedJob)
  const result = job?.results.find(item => item.id === selectedResult)
  const editing = editDraft !== null && editDraft.jobId === job?.id ? editDraft : null
  const fromPrompt = job?.skillKind === 'prompt'
  const formatTime = (time: number): string => new Date(time).toLocaleString(zh ? 'zh-CN' : 'en', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  const statuses: Record<ScheduledSkillResult['status'], string> = {
    completed: zh ? '已完成' : 'Completed',
    'no-update': zh ? '无新结果' : 'No update',
    failed: zh ? '失败' : 'Failed',
    'needs-attention': zh ? '需处理' : 'Needs attention',
  }

  async function request(command: ScheduledSkillRequest, after?: () => void): Promise<void> {
    setBusy(true)
    setError('')
    try {
      await sendScheduledSkillRequest(command)
      after?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  function openResult(jobId: string, item: ScheduledSkillResult): void {
    setSelectedResult(item.id)
    if (item.unread) void request({ type: 'tandix.schedule', command: 'read', id: jobId, resultId: item.id })
  }

  return <main className="chat-skill-workspace run-skills-workspace scheduled-skills">
    <div className="chat-skill-heading">
      <h1>{zh ? '定时任务' : 'Scheduled tasks'}</h1>
    </div>
    {error !== '' && <p className="chat-skill-error" role="alert">{error}</p>}
    <div className="run-skills-layout">
      <section className="run-skills-browser" aria-label={zh ? '任务列表' : 'Task list'}>
        <div className="run-skills-browser-heading">
          <strong>{zh ? '任务列表' : 'Task list'}</strong>
          <button type="button" className="secondary" disabled={creating}
            onClick={() => { setCreating(true); setEditDraft(null); setError('') }}>{zh ? '新建任务' : 'New task'}</button>
        </div>
        {jobs.length === 0
          ? <p className="run-skills-empty">{zh ? '暂无定时任务。' : 'No scheduled tasks yet.'}</p>
          : <div className="run-skills-list">
            {jobs.map(item => {
              const last = item.results[0]
              const unread = item.results.some(entry => entry.unread)
              const selected = !creating && job?.id === item.id
              const status = item.running !== null ? (zh ? '执行中' : 'Running') : !item.enabled ? (zh ? '已暂停' : 'Paused')
                : last === undefined ? (zh ? '等待首次运行' : 'Awaiting first run') : statuses[last.status]
              const interval = zh ? `每 ${item.minutes} 分钟` : `Every ${item.minutes} min`
              return <button key={item.id} type="button" className={selected ? 'selected' : ''} aria-pressed={selected}
                onClick={() => {
                  setCreating(false)
                  if (job?.id !== item.id) setEditDraft(null)
                  setError('')
                  setSelectedJob(item.id)
                  setSelectedResult(null)
                  const latest = item.results.find(entry => entry.unread) ?? last
                  if (latest !== undefined) openResult(item.id, latest)
                }}>
                <span className="run-skill-list-copy">
                  <strong>{item.skillName}</strong>
                  <small>{last === undefined ? interval : `${interval} · ${formatTime(last.finishedAt)}`}</small>
                </span>
                <span className="run-skill-list-meta scheduled-row-status">
                  {status}
                  {unread && <span className="schedule-unread" role="img" aria-label={zh ? '有未读结果' : 'Unread results'} />}
                </span>
              </button>
            })}
          </div>}
      </section>
      {creating && <form className="run-skill-detail scheduled-form" onSubmit={event => {
        event.preventDefault()
        if (busy || selectedSkill === undefined) return
        void request({ type: 'tandix.schedule', command: 'create', skillId: selectedSkill.id, skillKind: selectedSkill.kind,
          tabId: target?.tabId, minutes: Number(minutes), locale }, () => setCreating(false))
      }}>
        <h2>{zh ? '新建任务' : 'New task'}</h2>
        <label>{zh ? '技能' : 'Skill'}
          <select value={skillKey} required onChange={event => setSkillKey(event.target.value)}>
            <option value="">{zh ? '选择已保存的技能' : 'Select a saved skill'}</option>
            {(['managed', 'browser'] as const).map(kind => <optgroup key={kind} label={kind === 'managed'
              ? (zh ? '网页助手技能' : 'Tandix skills') : (zh ? '浏览器技能' : 'Browser skills')}>
              {skills.filter(skill => skill.kind === kind).map(skill => {
                const key = `${kind}:${skill.id}`
                return <option key={key} value={key}>{skill.name}</option>
              })}
            </optgroup>)}
          </select>
        </label>
        <label>{zh ? '间隔（分钟）' : 'Interval (minutes)'}
          <input type="number" min="1" max={MAX_SCHEDULE_MINUTES} step="1" required value={minutes} onChange={event => setMinutes(event.target.value)} />
        </label>
        <div className="scheduled-target">
          <strong>{zh ? '目标网页' : 'Target page'}</strong>
          <span title={target?.url}>{target?.title || target?.url || (zh ? '当前标签页' : 'Current tab')}</span>
        </div>
        <small className="scheduled-target">{zh ? '由 Codex 后台执行，使用技能的默认输入。' : 'Runs in the background with Codex and uses the skill defaults.'}</small>
        <div className="scheduled-actions">
          <button type="submit" className="primary" disabled={busy || selectedSkill === undefined}>{zh ? '启用任务' : 'Enable task'}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { setCreating(false); setError('') }}>
            {zh ? '取消' : 'Cancel'}
          </button>
        </div>
      </form>}
      {!creating && job !== undefined && <section className="run-skill-detail scheduled-details" aria-label={zh ? `「${job.skillName}」的执行结果` : `Results for ${job.skillName}`}>
        <h2>{job.skillName}</h2>
        <div className="scheduled-target"><span title={job.target.url}>{job.target.title}</span>
          <small>{zh ? `每 ${job.minutes} 分钟` : `Every ${job.minutes} min`}</small></div>
        {editing === null ? <div className="scheduled-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => {
            setError('')
            setEditDraft({ jobId: job.id, minutes: String(job.minutes), instructions: job.instructions ?? '' })
          }}>{zh ? '编辑' : 'Edit'}</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void request({
            type: 'tandix.schedule', command: 'toggle', id: job.id, enabled: !job.enabled,
          })}>{job.enabled ? (zh ? '暂停' : 'Pause') : (zh ? '恢复' : 'Resume')}</button>
          <button type="button" className="secondary" disabled={busy || job.running !== null} onClick={() => {
            if (!window.confirm(zh ? '删除该任务及其执行历史？' : 'Delete this task and its run history?')) return
            void request({ type: 'tandix.schedule', command: 'remove', id: job.id }, () => { setSelectedJob(null); setSelectedResult(null) })
          }}>{zh ? '删除' : 'Delete'}</button>
        </div> : <form className="scheduled-form scheduled-edit" onSubmit={event => {
          event.preventDefault()
          if (busy) return
          void request({ type: 'tandix.schedule', command: 'edit', id: job.id, minutes: Number(editing.minutes),
            instructions: editing.instructions }, () => setEditDraft(current => current?.jobId === job.id ? null : current))
        }}>
          <label>{zh ? '间隔（分钟）' : 'Interval (minutes)'}
            <input type="number" min="1" max={MAX_SCHEDULE_MINUTES} step="1" required value={editing.minutes}
              onChange={event => setEditDraft({ ...editing, minutes: event.target.value })} />
          </label>
          <label>{fromPrompt ? (zh ? '提示词' : 'Prompt') : (zh ? '附加提示词（选填）' : 'Additional prompt (optional)')}
            <textarea required={fromPrompt} maxLength={MAX_SCHEDULE_INSTRUCTIONS} rows={5} value={editing.instructions}
              onChange={event => setEditDraft({ ...editing, instructions: event.target.value })} />
          </label>
          <div className="scheduled-actions">
            <button type="submit" className="primary" disabled={busy || (fromPrompt && editing.instructions.trim() === '')}>
              {zh ? '保存修改' : 'Save changes'}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => { setEditDraft(null); setError('') }}>
              {zh ? '取消' : 'Cancel'}
            </button>
          </div>
        </form>}
        {result === undefined
          ? <p className="chat-skill-note">{zh ? '暂无执行结果。' : 'No results yet.'}</p>
          : <div className="scheduled-result">
            <strong>{statuses[result.status]} · {formatTime(result.finishedAt)}</strong>
            {result.text !== '' && <div className="scheduled-result-text">{result.text}</div>}
          </div>}
        {job.results.length > 0 && <div className="scheduled-history">
          <h3>{zh ? '执行历史' : 'Run history'}</h3>
          {job.results.map(item => <button key={item.id} type="button" aria-pressed={result?.id === item.id}
            onClick={() => openResult(job.id, item)}>
            <span>{formatTime(item.finishedAt)} · {statuses[item.status]}</span>
            {item.unread && <span className="schedule-unread" role="img" aria-label={zh ? '未读' : 'Unread'} />}
          </button>)}
        </div>}
      </section>}
    </div>
  </main>
}
