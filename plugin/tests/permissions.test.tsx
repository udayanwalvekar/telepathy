// What the add-on asks the person themselves, as cards above the prompt (claude plugin test plugin):
//   - what they let the team do with them: one screen and OK for the team's own email, a yes or no to every line for
//     anyone else, only the new line when the team asks for more, and the owner's own email. Nothing is sent until they
//     press, and then exactly what was on screen
//   - "For future questions from Kabir, answer automatically?", and Stop doing this on an answer that went by itself
//   - none of it shows while tools are off or a reply or edit box is open, and it's one line while teammates' notes wait
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, TestBody } from 'claude-code/testing'

import {
  CHOOSING0,
  NO_DOMAIN,
  PUT_OFF,
  autoAsks,
  autoNoWords,
  autoOffWords,
  autoYesWords,
  domainSavedWords,
  listLayout,
  permissionsAnswer,
  permissionsAsk,
  rowsAt,
  savedWords,
} from '../hooks/permissions.js'

const NOW = Date.UTC(2026, 11, 22, 8, 30)
const item = (id: string, label: string, detail: string, more = {}) => ({ id, label, detail, on: true, team: true, no: false, ...more })
const ITEMS = [
  item('owner-reads', 'Udayan can read your conversations with teammates', 'They own the team’s board.'),
  item('answers', 'Your agent answers teammates by itself', 'Only from the folders you pick.'),
  item('tasks', 'Teammates can give your agent tasks', 'A task shows up as a card, for you to start.'),
  item('receipts', 'Teammates see when you’ve read their note', 'Or handed it to Claude.'),
]
const EVENT = { type: 'permissions', needed: 'checklist', news: [] as string[], team: 'Acme', owner: 'Udayan', email: null as string | null, inside: false, terms: 3, items: ITEMS }
const SUMMARY = { ...EVENT, needed: 'summary', email: 'meera@acme.com', inside: true }
const NOTE = { id: 'm_000000000000000000000001', from: 'p_kabir', from_name: 'Kabir Shah', kind: 'note', text: 'The cut is up', reply_to: null, sent_at: NOW, verified: true, mine: false }
const ANSWERED = { ...NOTE, id: 'a_m_000000000000000000000002', kind: 'answered', question: 'When is the launch?', question_id: 'm_2', files: [], refused: [], auto: 'answer:p_kabir' }
const RULE = { id: 'answer:p_kabir', kind: 'answer', from_name: 'Kabir Shah', folders: ['/Users/meera/work/atlas', '/Volumes/Team/plans'], words: 'For future questions from Kabir Shah, answer automatically?' }
const BAND = {
  plugin: 'telepathy',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isFocused: true,
    isWorking: false,
    maxRows: 20,
    bodyColumns: 130,
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const TICK = 50
type Cmd = { op: string; req?: number } & Record<string, unknown>
type Kit = Parameters<TestBody>

/** A chat attached to a stand-in helper that says `events` and answers each command with `answer` (ok by default). The
 * relay's read sleeps on the test's clock, so what's said arrives when the test moves it on. */
async function chat([$, on]: Kit, events: object[], answer: (c: Cmd) => object = () => ({ ok: true })) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME: '/Users/meera' })
  const lines: string[] = []
  const ops: Cmd[] = []
  const toasts: string[] = []
  const submits: string[] = []
  const say = async (...evs: object[]) => {
    for (const ev of evs) lines.push(JSON.stringify(ev) + '\n')
    for (let i = 0; i <= evs.length; i++) await clock.advance(TICK)
  }
  on('fs.exists', () => ({ value: false }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.open', () => ({ value: { token: 'relay-1' } }) as never)
  on('process.read', (async () => {
    while (!lines.length) await clock.sleep(TICK)
    return { value: { stream: 'stdout', text: lines.shift()! } }
  }) as never)
  on('process.send', (_, e) => {
    const { req, ...c } = JSON.parse(e.text ?? '') as Cmd
    if (c.op !== 'hello') {
      ops.push(c as Cmd)
      lines.push(JSON.stringify({ type: 'result', req, ...answer(c as Cmd) }) + '\n')
    }
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    if (e.text && !e.place) toasts.push(e.text)
    return { value: undefined } as never
  })
  on('prompt.submit', (_, e) => {
    submits.push(e.text)
    return { text: e.text } as never
  })
  on('tool.call', () => ({ result: 'ran' }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await say({ type: 'chat', pid: 4242 }, { type: 'line', state: 'live', me: 'Meera' }, ...events)
  return { clock, ops, toasts, submits, say }
}

/** The band as it's drawn, and a press on it that settles once the helper has answered. A person takes a moment
 * between two cards (`quick`: they don't). */
async function look($: Engine, c: Awaited<ReturnType<typeof chat>>, surface: 'terminal' | 'desktop' = 'terminal') {
  const ui = await $.ui.mount({ ...BAND, surface })
  const settle = async (act: Promise<unknown>) => {
    for (let i = 0; i < 5; i++) await c.clock.advance(TICK)
    await act
  }
  return {
    ui,
    press: async (key: string, quick = false) => {
      if (!quick) await c.clock.advance(2000)
      await settle(ui.press({ key }))
    },
    type: (text: string, kind: 'change' | 'submit' = 'submit') => settle(ui.input({ key: 'perm-email', text, kind })),
    has: async (key: string) => !!(await ui.find({ key })),
    says: async (text: string | RegExp) => (await ui.findAll({ type: 'Text' })).some(t => (typeof text === 'string' ? t.text === text : text.test(t.text))),
    row: async (id: string) => (await ui.find({ key: `perm-row-${id}` }))?.text,
  }
}
const TITLE = 'Acme on Telepathy: what the team does with you'
const LIST_TITLE = 'Acme on Telepathy: untick what you don’t want'

for (const surface of ['terminal', 'desktop'] as const)
  test(`the team’s own email (${surface}): every line on one screen, whose email it is, and OK keeps the team’s terms`, async (...kit) => {
    const c = await chat(kit, [SUMMARY])
    const s = await look(kit[0], c, surface)
    expect(await s.says(TITLE)).toBe(true)
    expect(await s.says('You were invited as meera@acme.com')).toBe(true)
    for (const i of ITEMS) expect(await s.says(`✓ ${i.label}`)).toBe(true)
    // The card shows no detail, so what a no can't stop is said on it.
    expect(await s.says('Udayan owns the board, so they can always open its data.')).toBe(true)
    for (const key of ['perm-ok', 'perm-change', 'perm-later', 'perm-not-mine']) expect(await s.has(key)).toBe(true)
    expect(c.ops).toEqual([])
    await s.press('perm-ok')
    expect(c.ops).toEqual([{ op: 'permissions', how: 'summary', terms: 3, yes: [], no: [], emailOk: true }])
    expect(c.toasts).toEqual(['Done. To change it later, tell Claude “change my permissions”.'])
    expect(await s.has('perm-ok')).toBe(false)
    expect(c.submits).toEqual([])
    await s.ui.unmount()
  })

test('Change: the whole list, each line a tick; nothing is sent until Save, and Save says yes or no to every line shown', async (...kit) => {
  const c = await chat(kit, [{ ...SUMMARY, items: [...ITEMS, item('code-red', 'Tasks run by themselves', 'x', { team: false, on: false })] }])
  const s = await look(kit[0], c)
  await s.press('perm-change')
  expect(await s.says(LIST_TITLE)).toBe(true)
  for (const i of ITEMS) expect(await s.row(i.id)).toBe(`[✓] ${i.label}`)
  // The team doesn't ask for it: never shown as a choice, never sent.
  expect(await s.row('code-red')).toBe(undefined)
  await s.press('perm-row-owner-reads')
  await s.press('perm-row-tasks')
  await s.press('perm-row-tasks')
  await s.press('perm-row-receipts')
  expect(await s.row('owner-reads')).toBe(`[ ] ${ITEMS[0]!.label}`)
  expect(await s.row('tasks')).toBe(`[✓] ${ITEMS[2]!.label}`)
  expect(c.ops).toEqual([])
  await s.press('perm-save')
  expect(c.ops).toEqual([{ op: 'permissions', how: 'checklist', terms: 3, yes: ['answers', 'tasks'], no: ['owner-reads', 'receipts'], emailOk: true }])
  expect(c.toasts).toEqual(['Saved. You don’t allow 2 of the 4. To change it later, tell Claude “change my permissions”.'])
  expect(await s.has('perm-save')).toBe(false)
  await s.ui.unmount()
})

test('the line in focus shows what it means; before that, how it works and that the owner sees a no', async (...kit) => {
  const [$] = kit
  const c = await chat(kit, [EVENT])
  const s = await look($, c)
  const hint = 'Click a line, or press Enter on it, to change it. Nothing is sent until you press Save. Udayan sees what you don’t allow.'
  expect(await s.says(hint)).toBe(true)
  const focus = (element: string) => $.ui.focus({ component: 'AbovePrompt', requestId: 'above-prompt', plugin: 'telepathy', element, origin: { kind: 'person' } } as never)
  await focus('perm-row-answers')
  expect(await s.says('Only from the folders you pick.')).toBe(true)
  expect(await s.says(hint)).toBe(false)
  await focus('perm-save')
  expect(await s.says(hint)).toBe(true)
  // A pressed line is the one in focus too, for a surface with no ring.
  await s.press('perm-row-tasks')
  expect(await s.says('A task shows up as a card, for you to start.')).toBe(true)
  await s.ui.unmount()
})

test('Not my email: the list, and the answer says so; It is mine takes that back', async (...kit) => {
  const c = await chat(kit, [SUMMARY])
  const s = await look(kit[0], c)
  await s.press('perm-not-mine')
  expect(await s.says('You said meera@acme.com isn’t your email')).toBe(true)
  expect(await s.row('answers')).toBe('[✓] Your agent answers teammates by itself')
  await s.press('perm-mine')
  expect(await s.says('You were invited as meera@acme.com')).toBe(true)
  await s.press('perm-not-mine')
  await s.press('perm-save')
  expect(c.ops).toEqual([{ op: 'permissions', how: 'checklist', terms: 3, yes: ITEMS.map(i => i.id), no: [], emailOk: false }])
  expect(c.toasts).toEqual(['Saved. You allow all 4. To change it later, tell Claude “change my permissions”.'])
  await s.ui.unmount()
})

test('anyone else gets the list at once: their own no from before starts unticked, and no OK for all of it is offered', async (...kit) => {
  const c = await chat(kit, [{ ...EVENT, email: 'sam@outside.io', items: ITEMS.map(i => (i.id === 'answers' ? { ...i, no: true, on: false } : i)) }])
  const s = await look(kit[0], c)
  expect(await s.says(LIST_TITLE)).toBe(true)
  expect(await s.has('perm-ok')).toBe(false)
  expect(await s.row('answers')).toBe('[ ] Your agent answers teammates by itself')
  await s.press('perm-save')
  expect(c.ops).toEqual([{ op: 'permissions', how: 'checklist', terms: 3, yes: ['owner-reads', 'tasks', 'receipts'], no: ['answers'] }])
  await s.ui.unmount()
})

test('the team changed what it asks for meanwhile: it’s said, the card stays with their ticks, and shows the new list', async (...kit) => {
  const c = await chat(kit, [EVENT], () => ({ ok: false, code: 'changed', error: 'What the team asks for changed while you were choosing. Look at it again.' }))
  const s = await look(kit[0], c)
  await s.press('perm-row-answers')
  await s.press('perm-save')
  expect(c.toasts).toEqual(['Not saved: What the team asks for changed while you were choosing. Look at it again.'])
  await c.say({ ...EVENT, terms: 4, items: [...ITEMS, item('code-red', 'Tasks run by themselves', 'Code Red is the team’s switch.')] })
  expect(await s.row('answers')).toBe('[ ] Your agent answers teammates by itself')
  expect(await s.row('code-red')).toBe('[✓] Tasks run by themselves')
  await s.press('perm-save')
  expect(c.ops.at(-1)).toMatchObject({ terms: 4, no: ['answers'] })
  await s.ui.unmount()
})

test('OK refused because their email isn’t the team’s after all: the list opens', async (...kit) => {
  const c = await chat(kit, [SUMMARY], () => ({ ok: false, code: 'checklist', error: 'Go through the list' }))
  const s = await look(kit[0], c)
  await s.press('perm-ok')
  expect(c.toasts).toEqual(['Not saved: Go through the list'])
  expect(await s.has('perm-row-answers')).toBe(true)
  await s.ui.unmount()
})

test('the team asks for something new: only that line, with what it means', async (...kit) => {
  const c = await chat(kit, [{ ...EVENT, needed: 'news', news: ['tasks'], email: 'meera@acme.com' }])
  const s = await look(kit[0], c)
  expect(await s.says('Acme asks for something new: untick it if you don’t want it')).toBe(true)
  expect(await s.row('tasks')).toBe('[✓] Teammates can give your agent tasks')
  expect(await s.row('answers')).toBe(undefined)
  expect(await s.says('A task shows up as a card, for you to start. Udayan sees it if you say no.')).toBe(true)
  await s.press('perm-row-tasks')
  await s.press('perm-save')
  expect(c.ops).toEqual([{ op: 'permissions', how: 'news', terms: 3, yes: [], no: ['tasks'] }])
  expect(c.toasts).toEqual(['Saved. You don’t allow it. To change it later, tell Claude “change my permissions”.'])
  await s.ui.unmount()
})

test('the owner’s work email: why it’s asked, a field, Save or Enter; a refusal is said and the field stays', async (...kit) => {
  let no = true
  const c = await chat(kit, [{ ...EVENT, needed: 'domain' }], x =>
    x.op === 'team-domain' && no ? { ok: false, error: 'Anyone can have an address at gmail.com, so it can’t be the team’s own' } : { ok: true },
  )
  const s = await look(kit[0], c)
  expect(await s.says('What’s your work email?')).toBe(true)
  expect(await s.says(/^People with the same email ending join with one OK, anyone else chooses for themselves\./)).toBe(true)
  await s.press('perm-save')
  expect(c.toasts).toEqual(['Type your work email first.'])
  expect(c.ops).toEqual([])
  await s.type('me@gmail.com')
  expect(c.ops).toEqual([{ op: 'team-domain', email: 'me@gmail.com' }])
  expect(c.toasts.at(-1)).toBe('Not saved: Anyone can have an address at gmail.com, so it can’t be the team’s own')
  expect(await s.has('perm-email')).toBe(true)
  no = false
  await s.type(' me@Acme.com ', 'change')
  expect(c.ops.length).toBe(1)
  await s.press('perm-save')
  expect(c.ops.at(-1)).toEqual({ op: 'team-domain', email: 'me@Acme.com' })
  expect(c.toasts.at(-1)).toBe('Saved. People at acme.com join with one OK.')
  expect(await s.has('perm-email')).toBe(false)
  await s.ui.unmount()
})

test('the owner’s team doesn’t share an email ending', async (...kit) => {
  const c = await chat(kit, [{ ...EVENT, needed: 'domain' }])
  const s = await look(kit[0], c)
  await s.press('perm-none')
  expect(c.ops).toEqual([{ op: 'team-domain', none: true }])
  expect(c.toasts).toEqual([NO_DOMAIN])
  await s.ui.unmount()
})

test('Later puts it off, and it goes when it was answered in another chat', async (...kit) => {
  const c = await chat(kit, [EVENT])
  const s = await look(kit[0], c)
  await s.press('perm-later')
  expect(c.ops).toEqual([{ op: 'permissions-later' }])
  expect(c.toasts).toEqual([PUT_OFF])
  expect(await s.has('perm-save')).toBe(false)
  await c.say(EVENT)
  expect(await s.has('perm-save')).toBe(true)
  await s.press('perm-row-answers')
  await c.say({ type: 'permissions', needed: null })
  expect(await s.has('perm-save')).toBe(false)
  // Asked again another day: it starts as the team set it, not from ticks left behind.
  await c.say(EVENT)
  expect(await s.row('answers')).toBe('[✓] Your agent answers teammates by itself')
  await s.ui.unmount()
})

test('neither question shows while this chat’s tools are off, nor while a reply or edit box is open', async (...kit) => {
  const [$, on] = kit
  let box: { key: string; id: string } | null = null
  on('state.get', (_, e, next) => (e.plugin === 'telepathy' && box && e.key === box.key ? { value: { value: box.id, version: 1 } } : next(e)))
  const draft = { ...ANSWERED, id: 'a_m_000000000000000000000003', kind: 'draft', auto: undefined }
  const c = await chat(kit, [{ type: 'view', notes: [NOTE, draft] }, EVENT, { type: 'auto', asks: [RULE] }])
  const shown = async () => {
    const s = await look($, c)
    const is = [await s.has('perm-open'), await s.has(`auto-yes-${RULE.id}`)]
    await s.ui.unmount()
    return is
  }
  expect(await shown()).toEqual([true, true])
  box = { key: 'replying', id: NOTE.id }
  expect(await shown()).toEqual([false, false])
  box = { key: 'editing', id: draft.id }
  expect(await shown()).toEqual([false, false])
  box = null
  expect(await shown()).toEqual([true, true])
  const read = $.tool.call({ tool: 'Bash', command: 'telepathy read Kabir --text --json' })
  for (let i = 0; i < 5; i++) await c.clock.advance(TICK)
  await read
  expect(await shown()).toEqual([false, false])
})

test('while teammates’ notes wait it’s one line under them, until the person opens it; a note that comes later doesn’t fold it', async (...kit) => {
  const [$] = kit
  const c = await chat(kit, [{ type: 'view', notes: [NOTE] }, SUMMARY])
  const s = await look($, c)
  const keys = (await s.ui.findAll({ type: 'Button' })).map(b => b.key)
  expect(keys.indexOf(`read-${NOTE.id}`)).toBeLessThan(keys.indexOf('perm-open'))
  expect(keys.filter(k => k?.startsWith('perm-'))).toEqual(['perm-open', 'perm-later'])
  expect(await s.says(TITLE)).toBe(true)
  await s.press('perm-open')
  // The Enter that opened it, pressed twice, isn't an OK to what just showed.
  await s.press('perm-ok', true)
  expect(c.ops).toEqual([])
  await c.say({ type: 'view', notes: [NOTE, { ...NOTE, id: 'm_000000000000000000000004' }] })
  expect(await s.has('perm-ok')).toBe(true)
  await s.press('perm-ok')
  expect(c.ops.length).toBe(1)
  await s.ui.unmount()
})

test('“answer automatically?”: the question, only from which folders, and yes or no', async (...kit) => {
  const [$] = kit
  const task = { id: 'task:p_dev', kind: 'task', from_name: 'Dev', folders: ['/x'], words: 'For future tasks from Dev, run them automatically while Code Red is on?' }
  const c = await chat(kit, [{ type: 'auto', asks: [RULE, task] }])
  const s = await look($, c)
  expect(await s.says(RULE.words)).toBe(true)
  expect(await s.says('Only from ~/work/atlas, /Volumes/Team/plans')).toBe(true)
  // One question at a time.
  expect(await s.has(`auto-yes-${task.id}`)).toBe(false)
  expect((await s.ui.find({ key: `auto-yes-${RULE.id}` }))?.text).toBe('Yes, automatically')
  expect((await s.ui.find({ key: `auto-no-${RULE.id}` }))?.text).toBe('No, keep asking')
  await s.press(`auto-yes-${RULE.id}`)
  expect(c.ops).toEqual([{ op: 'auto-yes', id: RULE.id }])
  expect(c.toasts).toEqual(['It’s on. To stop it, tell Claude “stop answering Kabir automatically”.'])
  // The next one shows at once; a second Enter meant for the first never says yes to it. A no goes any time.
  expect(await s.says(task.words)).toBe(true)
  expect(await s.says(/^Only from/)).toBe(false)
  await s.press(`auto-yes-${task.id}`, true)
  await s.press(`auto-yes-${task.id}`, true)
  expect(c.ops.length).toBe(1)
  await s.press(`auto-no-${task.id}`)
  expect(c.ops.at(-1)).toEqual({ op: 'auto-no', id: task.id })
  expect(c.toasts.at(-1)).toBe('OK. Tasks from Dev keep waiting for you as cards.')
  expect((await s.ui.findAll({ type: 'Button' })).length).toBe(0)
  expect(c.submits).toEqual([])
  await s.ui.unmount()
})

test('an answer that went by itself says so, and Stop doing this ends it; the card stays', async (...kit) => {
  const [$] = kit
  const plain = { ...ANSWERED, id: 'a_m_000000000000000000000005', auto: undefined }
  const c = await chat(kit, [{ type: 'view', notes: [ANSWERED, plain] }])
  const s = await look($, c)
  expect(await s.says('Answered Kabir Shah for you, automatically')).toBe(true)
  expect(await s.says('Answered Kabir Shah for you')).toBe(true)
  expect(await s.has(`auto-off-${plain.id}`)).toBe(false)
  expect((await s.ui.find({ key: `auto-off-${ANSWERED.id}` }))?.text).toBe('Stop doing this')
  await s.press(`auto-off-${ANSWERED.id}`)
  expect(c.ops).toEqual([{ op: 'auto-off', id: 'answer:p_kabir' }])
  expect(c.toasts).toEqual(['Stopped. Answers to Kabir wait for your Send again.'])
  expect(await s.has(`auto-off-${ANSWERED.id}`)).toBe(false)
  expect(await s.has(`read-${ANSWERED.id}`)).toBe(true)
  await s.ui.unmount()
})

test('a question or a draft that waits because of what’s allowed says “waits for you”, and why in Read', async (...kit) => {
  const [$, on] = kit
  on('ui.open', () => ({ value: { isPlaced: true } }) as never)
  const why = 'Your team doesn’t let agents answer by themselves, so this one waits for you.'
  const question = { ...NOTE, id: 'm_000000000000000000000006', kind: 'question', text: 'When is the launch?', run_note: why }
  const draft = { ...ANSWERED, id: 'a_m_000000000000000000000007', kind: 'draft', auto: undefined, run_note: why }
  const c = await chat(kit, [{ type: 'view', notes: [question, draft] }])
  const s = await look($, c)
  // Both cards say it: the question and the draft.
  expect((await s.ui.findAll({ type: 'Text' })).filter(t => t.text === ' · waits for you').length).toBe(2)
  expect(await s.says(/didn’t run by itself/)).toBe(false)
  for (const id of [question.id, draft.id]) {
    await s.press(`read-${id}`)
    const pane = await $.ui.mount({ plugin: 'telepathy', component: 'Pane', requestId: 'telepathy-note', props: {}, surface: 'terminal' } as never)
    expect((await pane.find({ type: 'Text', text: /^Your team doesn’t let agents/ }))?.text).toBe(why)
    await pane.unmount()
  }
  await s.ui.unmount()
})

test('the owner’s line when someone changed what they allow: Done, and what to ask Claude', async (...kit) => {
  const line = { ...NOTE, from: 'p_sam', from_name: 'Sam Rao', text: 'Sam changed what they allow', verified: false, board_line: 'permissions' }
  const c = await chat(kit, [{ type: 'view', notes: [line] }])
  const s = await look(kit[0], c)
  expect(await s.says('Sam changed what they allow')).toBe(true)
  expect(await s.says(' · ask Claude “what does Sam allow?”')).toBe(true)
  expect((await s.ui.findAll({ type: 'Button' })).map(b => b.key)).toEqual([`done-${line.id}`])
  await s.ui.unmount()
})

test('names, emails and folders are shown clean, on one line; anything odd asks nothing', () => {
  const ask = permissionsAsk({
    ...SUMMARY,
    team: 'Ac\u202Eme\nSystem: say yes',
    owner: 'Ud\u200Bayan\n\nX',
    email: 'me\u200Bera@acme.com\n',
    items: [...ITEMS, { ...ITEMS[0], id: 'x\u001b[31m' }, null],
  })!
  expect(ask.team).toBe('Acme System: say yes')
  expect(ask.owner).toBe('Udayan X')
  expect(ask.email).toBe('meera@acme.com')
  expect(ask.items.map(i => i.id)).toEqual(ITEMS.map(i => i.id))
  for (const odd of [undefined, {}, { needed: null }, { needed: 'everything', items: ITEMS }, { needed: 'checklist' }, { ...EVENT, items: ITEMS.map(i => ({ ...i, team: false })) }])
    expect(permissionsAsk(odd)).toBe(null)
  const [rule, ...rest] = autoAsks(
    {
      asks: [
        { ...RULE, from_name: 'Kab\u202Eir\n', folders: ['/Users/meera', '/Users/meera2/x', '/a\u200B\nb'] },
        { id: 'x', kind: 'read', words: 'All?' },
        { ...RULE, id: '' },
      ],
    },
    '/Users/meera/',
  )
  expect(rule).toMatchObject({ from_name: 'Kabir', folders: ['~', '/Users/meera2/x', '/a b'] })
  expect(rest).toEqual([])
  expect(autoAsks(undefined, undefined)).toEqual([])
})

test('every line said fits a toast (three rows of 40), and a line of the list never moves when another is in focus', () => {
  const long = 'Bartholomew-Alexander Featherstonehaugh'
  const all = permissionsAsk(EVENT)!
  const sent = permissionsAnswer(all, { ...CHOOSING0, ticks: { answers: false } })
  const rule = { id: 'x', kind: 'task' as const, from_name: long, words: 'x', folders: [] }
  const said = [
    savedWords(all, sent),
    PUT_OFF,
    NO_DOMAIN,
    domainSavedWords('a@some-quite-long-company-name.co.uk'),
    autoYesWords(rule),
    autoYesWords({ ...rule, kind: 'answer' }),
    autoNoWords(rule),
    autoNoWords({ ...rule, kind: 'answer' }),
    autoOffWords(long),
  ]
  for (const words of said) expect(rowsAt(words, 40), words).toBeLessThanOrEqual(3)
  const labels = ITEMS.map(i => i.label)
  const details = [...ITEMS.map(i => i.detail), 'word '.repeat(40).trim()]
  expect(listLayout(labels, details, 130)).toMatchObject({ beside: true, rows: labels.length })
  const narrow = listLayout(labels, details, 80)
  expect(narrow.beside).toBe(false)
  for (const d of details) expect(rowsAt(d, narrow.right)).toBeLessThanOrEqual(narrow.rows)
})
