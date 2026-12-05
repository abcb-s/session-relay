import { expect, mock, test } from 'claude-code/testing'

const NOW = 1_000_000_000

const PANE = {
  plugin: 'session-relay',
  component: 'Pane',
  requestId: 'session-relay',
  surface: 'terminal',
  props: {
    title: '세션 릴레이',
    isFocused: true,
    bodyColumns: 50,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

// 엔진 대역: 세션 시작에 필요한 호출들
const engine = (on: Parameters<Parameters<typeof test>[1]>[1], extra: [string, string][] = []) => {
  const clock = mock.clock(on, { now: NOW })
  // 현재 세션 ID: /resume, /clear 흉내로 바꿀 수 있다
  const session = { id: 'mine' }
  mock.store(on)
  // 메모리 파일 시스템: 세션 신호 폴더 대역
  const dir = '/h/.claude/session-relay/peers'
  const files = new Map<string, string>([
    [`${dir}/other.json`, JSON.stringify({ id: 'other', name: '결제 API 디버깅', cwd: '/w/api', seen: NOW - 5_000, startedAt: NOW - 60_000 })],
    [`${dir}/stale.json`, JSON.stringify({ id: 'stale', name: '오래된 세션', cwd: '/w/old', seen: NOW - 120_000, startedAt: NOW - 300_000 })],
    ...extra.map(([name, text]) => [`${dir}/${name}`, text] as [string, string]),
  ])
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/h' : undefined }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)

    return { value: undefined }
  })
  on('fs.read', (_, e) => ({ value: files.get(e.path) ?? '' }))
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined }
  })
  on('fs.list', (_, e) => ({
    value: [...files.keys()]
      .filter(k => k.startsWith(`${e.path}/`))
      .map(k => ({ name: k.slice(e.path.length + 1), kind: 'file' as const, size: 1, mtimeMs: NOW })),
  }))
  on('session.id', () => ({ value: session.id }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__session-relay__${e.name}` } }))
  // 패널을 연 크기 기록
  const opens: { rows?: number; columns?: number }[] = []
  on('ui.open', (_, e) => {
    opens.push({ rows: e.rows, columns: e.columns })

    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))

  return { clock, session, files, dir, opens }
}

test('번호는 시작 순서이고 내 번호가 보이며, 패널에서 골라 보낸다', async ($, on) => {
  engine(on)
  const sent: { to: string; text: string }[] = []
  on('session.send', (_, e) => {
    sent.push({ to: e.to, text: e.text })

    return { isDelivered: true }
  })

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /결제 API 디버깅/ }))?.text).toContain('#1')
  expect((await ui.find({ type: 'Text', text: /^나: / }))?.text).toContain('#2')
  expect(await ui.find({ type: 'Text', text: /^(  |> )#2/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /오래된 세션/ })).toBeUndefined()

  await ui.press({ plugin: 'session-relay', key: 'other' })
  await ui.input({ plugin: 'session-relay', key: 'msg', text: '테스트 돌려줘' })

  expect(sent.length).toBe(1)
  expect(sent[0]?.text).toContain('"from":"mine"')
  expect(sent[0]?.text).toContain('"num":2')
  expect(sent[0]?.text).toContain('"run":true')
  expect(sent[0]?.text.endsWith('\n테스트 돌려줘')).toBe(true)
  await ui.unmount()
})

test('입력창에 #번호 메시지로 바로 보낸다', async ($, on) => {
  engine(on)
  const sent: string[] = []
  on('session.send', (_, e) => {
    sent.push(e.text)

    return { isDelivered: true }
  })

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await ui.input({ plugin: 'session-relay', key: 'msg', text: '#1 빌드해줘' })

  expect(sent.length).toBe(1)
  expect(sent[0]?.endsWith('\n빌드해줘')).toBe(true)
  expect((await ui.find({ type: 'Text', text: /> #1/ }))?.text).toBeDefined()
  await ui.unmount()
})

const incoming = (run: boolean, text: string) =>
  `[session-relay] ${JSON.stringify({ from: 'other', name: '결제 API 디버깅', num: 1, run })}\n${text}`

test('실행 요청은 이 세션의 프롬프트로 실행되고 대기열에는 들어가지 않는다', async ($, on) => {
  engine(on)
  const prompts: string[] = []
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)

    return { text: e.text }
  })
  on('session.receive', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const got = await $.session.receive({ origin: { kind: 'peer' }, text: incoming(true, '린트 돌려줘') })

  expect(got.consumed).toBeDefined()
  expect(prompts.length).toBe(1)
  expect(prompts[0]).toContain('#1 결제 API 디버깅')
  expect(prompts[0]).toContain('린트 돌려줘')

  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /린트 돌려줘/ }))?.text).toBeDefined()
  await ui.unmount()
})

test('답장(실행 아님)은 알림으로만 모델에게 전달된다', async ($, on) => {
  engine(on)
  const prompts: string[] = []
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)

    return { text: e.text }
  })
  on('session.receive', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const got = await $.session.receive({ origin: { kind: 'peer' }, text: incoming(false, '린트 통과') })

  expect(got.text).toContain('알림')
  expect(got.text).toContain('린트 통과')
  expect(prompts.length).toBe(0)
})

test('resume으로 다시 열어도 신호 파일의 시작 시각을 이어 써서 번호가 유지된다', async ($, on) => {
  engine(on, [['mine.json', JSON.stringify({ id: 'mine', name: '예전 이름', cwd: '/w/web', seen: NOW - 20_000, startedAt: NOW - 600_000 })]])

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)

  expect((await ui.find({ type: 'Text', text: /^나: / }))?.text).toContain('#1')
  expect((await ui.find({ type: 'Text', text: /결제 API 디버깅/ }))?.text).toContain('#2')
  await ui.unmount()
})

test('/resume으로 세션 ID가 바뀌어도 신호를 이어 보내 목록에 잡힌다', async ($, on) => {
  const { clock, session, files, dir } = engine(on)

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  expect(files.has(`${dir}/mine.json`)).toBe(true)

  session.id = 'next'
  await $.session.end({ reason: 'resume', sessionId: 'mine', resume: { id: 'mine' } })
  await clock.advance(1_000)

  expect(files.has(`${dir}/mine.json`)).toBe(false)
  expect(files.has(`${dir}/next.json`)).toBe(true)
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /^나: / }))?.text).toContain('next')
  expect((await ui.find({ type: 'Text', text: /결제 API 디버깅/ }))?.text).toContain('#1')
  await ui.unmount()
})

test('세션을 종료하면 신호를 멈추고 목록에서 빠진다', async ($, on) => {
  const { clock, files, dir } = engine(on)

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  await $.session.end({ reason: 'prompt_input_exit', sessionId: 'mine', resume: { id: 'mine' } })
  await clock.advance(60_000)

  expect(files.has(`${dir}/mine.json`)).toBe(false)
})

test('크기 단축키 버튼으로 패널 높이와 폭을 바꾸고 저장한다', async ($, on) => {
  const { opens } = engine(on)

  await $.session.start({ cwd: '/w/web', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await ui.press({ plugin: 'session-relay', key: 'size-rows-up' })
  await ui.press({ plugin: 'session-relay', key: 'size-cols-down' })

  expect(opens.at(-2)).toEqual({ rows: 23, columns: 50 })
  expect(opens.at(-1)).toEqual({ rows: 23, columns: 46 })
  await ui.unmount()
})
