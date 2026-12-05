import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, Register } from 'claude-code'

import type { ChatLine, Peer } from '../types'

const PANE = 'session-relay'
const TITLE = '세션 릴레이'
// 다른 세션이 이 시간 안에 신호를 보냈으면 살아있는 것으로 본다
const ALIVE_MS = 45_000
// 이 시간 넘게 신호가 없으면 신호 파일을 지운다
const PRUNE_MS = 10 * 60_000
const BEAT_MS = 15_000
// 단축키 한 번에 바뀌는 칸 수와 최소 크기(열 최소값은 엔진의 도킹 최소 폭)
const STEP_ROWS = 3
const STEP_COLUMNS = 4
const MIN_ROWS = 6
const MIN_COLUMNS = 24
// 메시지 본문 앞에 붙이는 머리표: 보낸 세션의 고정 ID, 번호, 표시 이름, 실행 여부
const HEADER = /^\[session-relay\] (\{[^\n]*\})\n([\s\S]*)$/

// 머리표에 담는 보낸 쪽 정보
type From = { from: string; name: string; num: number; run: boolean }

// 살아있는 세션 전체(나 포함): 시작 시각 순이라 모든 세션에서 번호가 같다
const peers = atom({ plugin: 'session-relay', key: 'peers' } as const, [], {
  shape: 'peers-2',
})
const log = atom({ plugin: 'session-relay', key: 'log' } as const, [], {
  shape: 'log-1',
})
const target = atom({ plugin: 'session-relay', key: 'target' } as const, '')
const draft = atom({ plugin: 'session-relay', key: 'draft' } as const, '')
const me = atom({ plugin: 'session-relay', key: 'me' } as const, '')
const myId = atom({ plugin: 'session-relay', key: 'myId' } as const, '')
const started = atom({ plugin: 'session-relay', key: 'started' } as const, 0)

// 표시 이름 기본값
const fallbackName = (cwd: string) => cwd.split('/').filter(Boolean).pop() ?? '새 세션'

// 한 줄로 자르기
const clip = (text: string, max: number) => {
  const one = text.replace(/\s+/g, ' ').trim()

  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

const hhmm = (at: number) => {
  const d = new Date(at)

  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// 목록 안 번호(1부터), 없으면 0
const numberOf = (list: readonly Peer[], id: string) => list.findIndex(p => p.id === id) + 1

let cwd = ''
let beat: { cancel: () => void } | undefined
// 마지막으로 신호를 보낸 세션 ID: /resume, /clear로 같은 프로세스에서 ID가 바뀌면 시작 시각을 다시 정한다
let lastId = ''
// 세션이 완전히 끝났는지: 끝난 뒤 늦게 도착한 신호가 신호 파일을 다시 만들지 않게 막는다
let stopped = false
// 다른 세션이 보낸 요청을 실행 중인 턴: 이 턴에서 보내는 답장은 상대에서 실행하지 않는다(핑퐁 방지)
let remoteTurn = false

// 채팅 로그에 한 줄 추가
function addLine(api: Engine, line: ChatLine) {
  return update(api, log, list => [...list, line].slice(-300))
}

// 세션 신호 파일 폴더: 플러그인을 어디서 불러오든 같은 곳을 본다
async function peersDir(api: Engine) {
  const home = (await api.env.get('HOME')) ?? ''

  return `${home}/.claude/session-relay/peers`
}

// 내 신호 기록 + 살아있는 세션 목록 갱신
async function heartbeat(api: Engine) {
  if (stopped) return
  const dir = await peersDir(api)
  const id = await api.session.id()
  const name = (await read(api, me)) || fallbackName(cwd)
  const now = await api.clock.now()
  const minePath = `${dir}/${id}.json`
  // 시작 시각은 세션마다 한 번만 정한다: resume으로 다시 열어도 신호 파일의 값을 이어 써서 번호를 유지한다
  let startedAt = lastId === id ? await read(api, started) : 0
  lastId = id
  if (!startedAt) {
    try {
      const prev = JSON.parse(await api.fs.read(minePath)) as Partial<Peer>
      if (typeof prev.startedAt === 'number' && prev.startedAt > 0) startedAt = prev.startedAt
    } catch {
      // 신호 파일이 없으면 새 세션
    }
    startedAt = startedAt || now
    const fixed = startedAt
    await update(api, started, () => fixed)
  }
  if ((await read(api, myId)) !== id) await update(api, myId, () => id)
  const mine: Peer = { id, name, cwd, seen: now, startedAt }
  // 앞의 대기 중에 세션이 끝났거나 /resume, /clear로 ID가 바뀌었으면 쓰지 않는다(옛 ID 유령 방지)
  if (stopped || (await api.session.id()) !== id) return
  await api.fs.write(minePath, JSON.stringify(mine))

  const alive: Peer[] = [mine]
  for (const entry of await api.fs.list(dir)) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    const path = `${dir}/${entry.name}`
    let peer: Peer | undefined
    try {
      peer = JSON.parse(await api.fs.read(path)) as Peer
    } catch {
      // 다른 세션이 쓰는 중이면 다음 신호 때 다시 읽는다
      continue
    }
    if (now - peer.seen > PRUNE_MS) {
      await api.fs.remove(path).catch(() => undefined)
      continue
    }
    if (peer.id !== id && now - peer.seen <= ALIVE_MS) {
      alive.push({ ...peer, startedAt: peer.startedAt ?? peer.seen })
    }
  }
  alive.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
  await update(api, peers, () => alive)

  // 고른 상대가 사라졌으면 선택 해제
  const picked = await read(api, target)
  if (picked && !alive.some(p => p.id === picked)) await update(api, target, () => '')
}

// 번호, 고정 ID, 이름 일부로 상대 찾기(나는 제외)
async function resolvePeer(api: Engine, query: string) {
  const list = await read(api, peers)
  const self = await api.session.id()
  const q = query.trim().replace(/^#/, '')
  const n = Number(q)
  const found =
    Number.isInteger(n) && n >= 1 && n <= list.length
      ? list[n - 1]
      : (list.find(p => p.id === q) ?? list.find(p => p.id !== self && p.name.includes(q)))

  return found && found.id !== self ? found : undefined
}

// 메시지 보내기: 결과 문장을 돌려준다
async function sendTo(api: Engine, peer: Peer, text: string) {
  const list = await read(api, peers)
  const id = await api.session.id()
  const name = (await read(api, me)) || fallbackName(cwd)
  const from: From = { from: id, name, num: numberOf(list, id), run: !remoteTurn }
  const body = `[session-relay] ${JSON.stringify(from)}\n${text}`
  const sent = await api.session.send({ to: { sessionId: peer.id }, text: body })
  const at = await api.clock.now()
  const label = `#${numberOf(list, peer.id)} ${peer.name}`
  if (sent.isDelivered) {
    await addLine(api, { at, dir: 'out', peerId: peer.id, peerName: label, text })

    return `${label} 세션에 보냈습니다.${from.run ? ' 그 세션에서 요청으로 실행됩니다.' : ''}`
  }
  await addLine(api, { at, dir: 'sys', peerId: peer.id, peerName: label, text: `전송 실패: ${sent.reason}` })

  return `전송 실패: ${sent.reason}`
}

// 저장한 크기로 패널 열기: 행은 프롬프트 위 영역 높이, 열은 옆 도킹 너비
async function openPane(api: Engine, placement?: 'full') {
  const size = ((await api.store.get('size')) ?? {}) as { rows?: number; columns?: number }

  return api.ui.open({
    id: PANE,
    title: TITLE,
    ...(size.rows ? { rows: size.rows } : {}),
    ...(size.columns ? { columns: size.columns } : {}),
    ...(placement ? { placement, focus: true as const } : {}),
  })
}

// 단축키로 패널 크기 바꾸기: 저장한 크기(없으면 지금 크기)에서 칸 단위로 늘리고 줄인 뒤 다시 연다
async function resizePane(api: Engine, now: { rows: number; columns: number }, dRows: number, dCols: number) {
  const size = ((await api.store.get('size')) ?? {}) as { rows?: number; columns?: number }
  const rows = Math.max(MIN_ROWS, (size.rows ?? now.rows) + dRows)
  const columns = Math.max(MIN_COLUMNS, (size.columns ?? now.columns) + dCols)
  await api.store.set('size', { rows, columns })
  await openPane(api)
}

// 마지막 작업 내용을 짧은 표시 이름으로 요약
async function summarize(api: Engine, prompt: string) {
  await update(api, me, () => clip(prompt, 24))
  const reply = await api.model.complete({
    model: 'haiku',
    system:
      '사용자가 개발 도구에 보낸 요청을 보고, 지금 하고 있는 작업을 한국어 명사구 하나로 요약한다. 20자 이내, 따옴표와 마침표 없이 요약만 출력한다.',
    prompt: prompt.slice(0, 2000),
    maxTokens: 40,
  })
  if (reply.isAnswered && reply.text.trim()) await update(api, me, () => clip(reply.text, 24))
  await heartbeat(api)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    stopped = false
    await $.command.register({
      name: 'chat',
      description: '세션 릴레이 패널 열기: /chat [행 열] | full | reset',
    })
    await $.command.register({
      name: 'send',
      description: '다른 세션에 요청 보내기(받은 세션에서 실행): /send <번호|이름> <메시지>',
    })
    await $.tool.register({
      name: 'chat_sessions',
      description:
        '지금 살아있는 Claude Code 세션 목록(번호, 고정 ID, 마지막 작업 요약, 폴더)을 돌려준다. 번호는 모든 세션에서 같고, 이 세션은 (나)로 표시된다.',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
    })
    await $.tool.register({
      name: 'chat_send',
      description:
        '다른 Claude Code 세션에 메시지를 보낸다. to에는 chat_sessions의 번호, 고정 ID, 또는 이름 일부를 넣는다. 받은 세션은 이 메시지를 요청으로 실행한다. 단, 다른 세션의 요청을 처리하는 중에 보내는 답장은 실행되지 않고 알림으로만 전달된다.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: '받는 세션: 번호, 고정 ID, 이름 일부' },
          text: { type: 'string', description: '보낼 메시지' },
        },
        required: ['to', 'text'],
      },
    })

    beat?.cancel()
    beat = $.clock.every(BEAT_MS, () => heartbeat($).catch(() => undefined))
    // 첫 신호로 목록과 내 번호를 채운 뒤 패널을 연다
    void heartbeat($)
      .catch(() => undefined)
      .then(() => openPane($))
      .catch(() => undefined)

    return next(e)
  })

  // 세션이 끝나면 목록에서 빠진다
  // - /resume, /clear: 프로세스는 새 세션 ID로 계속되고 session.start는 다시 오지 않으므로 신호를 멈추지 않는다
  on('session.end', async ($, e, next) => {
    const goesOn = e.reason === 'resume' || e.reason === 'clear'
    if (!goesOn) {
      stopped = true
      beat?.cancel()
    }
    await $.fs.remove(`${await peersDir($)}/${e.sessionId}.json`).catch(() => undefined)
    const ended = await next(e)
    // 새 세션 ID가 정해진 뒤 바로 신호를 보내 목록에 다시 잡히게 한다
    if (goesOn) $.clock.after(500, () => void heartbeat($).catch(() => undefined))

    return ended
  })

  // /chat, /chat <행> [열], /chat full, /chat reset
  on('command.run', { command: 'chat' }, async ($, e) => {
    const args = e.args.trim()
    if (args === 'full') {
      await openPane($, 'full')
      await heartbeat($)

      return { text: '세션 릴레이 패널을 전체 화면으로 열었습니다. Esc로 돌아갑니다.' }
    }
    if (args === 'reset') {
      await $.store.delete('size')
      await openPane($)

      return { text: '패널 크기 설정을 지웠습니다.' }
    }
    const nums = args.split(/\s+/).filter(Boolean).map(Number)
    if (nums.length && nums.every(n => Number.isInteger(n) && n > 0)) {
      const [rows, columns] = nums
      await $.store.set('size', { rows, ...(columns ? { columns } : {}) })
    } else if (args) {
      return { text: '사용법: /chat, /chat <행> [열], /chat full, /chat reset' }
    }
    await openPane($)
    await heartbeat($)

    return { text: args ? `패널 크기를 ${args}로 요청했습니다.` : '세션 릴레이 패널을 열었습니다.' }
  })

  on('command.run', { command: 'send' }, async ($, e) => {
    await heartbeat($)
    const [who = '', ...rest] = e.args.trim().split(/\s+/)
    const text = e.args.trim().slice(who.length).trim()
    if (!who || !rest.length) return { text: '사용법: /send <번호|이름> <메시지>' }
    const peer = await resolvePeer($, who)
    if (!peer) return { text: `"${who}" 세션을 찾지 못했습니다. /chat 으로 목록을 확인하십시오.` }

    return { text: await sendTo($, peer, text) }
  })

  on('tool.run', { tool: 'mcp__session-relay__chat_sessions' }, async $ => {
    await heartbeat($)
    const list = await read($, peers)
    const self = await $.session.id()
    if (list.length <= 1) return { result: '살아있는 다른 세션이 없습니다.' }

    return {
      result: list
        .map((p, i) => `#${i + 1} ${p.name}${p.id === self ? ' (나)' : ''} (id: ${p.id}, 폴더: ${p.cwd})`)
        .join('\n'),
    }
  })

  on('tool.run', { tool: 'mcp__session-relay__chat_send' }, async ($, e) => {
    const to = String(e.to ?? '')
    const text = String(e.text ?? '').trim()
    if (!text) return { result: '보낼 메시지가 비어 있습니다.', isError: true }
    await heartbeat($)
    const peer = await resolvePeer($, to)
    if (!peer) return { result: `"${to}" 세션을 찾지 못했습니다.`, isError: true }

    return { result: await sendTo($, peer, text) }
  })

  // 받은 메시지: 패널에 기록하고, 실행 요청이면 이 세션의 프롬프트로 실행
  on('session.receive', async ($, e, next) => {
    const m = HEADER.exec(e.text)
    if (!m) return next(e)
    const [, head = '{}', body = ''] = m
    let from: From = { from: '', name: '알 수 없는 세션', num: 0, run: false }
    try {
      from = { ...from, ...(JSON.parse(head) as Partial<From>) }
    } catch {
      return next(e)
    }
    const label = from.num ? `#${from.num} ${from.name}` : from.name
    await addLine($, { at: await $.clock.now(), dir: 'in', peerId: from.from, peerName: label, text: body })
    $.ui.toast(`${clip(label, 20)}: ${clip(body, 40)}`)

    if (from.run) {
      // 대기열 대신 이 세션의 요청으로 실행: 지금 턴이 끝나면 시작된다
      void $.prompt.submit({
        text: `[세션 릴레이] ${label} 세션(id: ${from.from})이 보낸 요청입니다.\n\n${body}\n\n끝나면 결과를 chat_send 도구로 to="${from.from}"에 짧게 알려 준다.`,
        asUser: true,
      }).catch(() => undefined)

      return { consumed: 'session-relay: 요청으로 실행' }
    }

    return next({
      ...e,
      text: `[세션 릴레이] ${label} 세션(id: ${from.from})에서 온 알림:\n${body}`,
    })
  })

  // 프롬프트로 표시 이름 갱신 + 다른 세션 요청 턴 표시
  on('prompt.submit', async ($, e, next) => {
    const fromChat = e.origin.kind === 'plugin' && e.origin.name === 'session-relay'
    if (fromChat) remoteTurn = true
    const entered = await next(e)
    if ((e.origin.kind === 'composer' || fromChat) && !e.command && e.text.trim()) {
      void summarize($, e.text.replace(/^\[세션 릴레이\][^\n]*\n+/, '')).catch(() => undefined)
    }

    return entered
  })

  // 턴이 끝나면 요청 턴 표시를 푼다
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId) remoteTurn = false

    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const list = await read($, peers)
    const lines = await read($, log)
    const picked = await read($, target)
    const typed = await read($, draft)
    // 내 ID는 저장값 대신 엔진에 직접 묻는다: 첫 신호 전이나 신호 실패에도 '#?'가 되지 않게
    const self = await $.session.id()
    const myName = (await read($, me)) || fallbackName(cwd)
    const myNum = numberOf(list, self)
    const width = Math.max(20, (e.props.bodyColumns ?? 40) - 2)
    const pickedPeer = list.find(p => p.id === picked)
    const current = { rows: e.props.scroll?.bodyRows ?? 20, columns: e.props.bodyColumns ?? 40 }
    const sizeBy = (dRows: number, dCols: number) => () => void resizePane($, current, dRows, dCols).catch(() => undefined)

    // 입력 처리: '#번호 메시지'면 그 세션으로, 아니면 고른 세션으로 보낸다
    const submit = async (value: string) => {
      let text = value.trim()
      if (!text) return
      let peer = list.find(p => p.id === picked)
      const direct = /^#(\d+)\s+([\s\S]+)$/.exec(text)
      if (direct) {
        const found = list[Number(direct[1]) - 1]
        if (!found || found.id === self) {
          $.ui.toast(`#${direct[1]} 세션이 없습니다.`)

          return
        }
        peer = found
        text = direct[2] ?? ''
        await update($, target, () => found.id)
      }
      if (!peer) {
        $.ui.toast('세션을 고르거나 #번호 메시지 형식으로 입력하십시오.')

        return
      }
      await update($, draft, () => '')
      await sendTo($, peer, text)
    }

    return (
      <Box flexDirection="column">
        <Text bold color="yellow">
          나: {myNum ? `#${myNum}` : '#(확인 중)'} {clip(myName, width - 16)} · {self.slice(0, 4)}
        </Text>
        <Text dimColor>다른 세션 {Math.max(0, list.length - 1)}개 · 선택하거나 #번호 메시지로 입력</Text>
        {list.length <= 1 && <Text dimColor>다른 세션이 없습니다.</Text>}
        {list.map((p, i) =>
          p.id === self ? null : (
            <Button key={p.id} plain onPress={() => update($, target, () => (picked === p.id ? '' : p.id))}>
              <Text color={p.id === picked ? 'cyan' : undefined} bold={p.id === picked}>
                {p.id === picked ? '> ' : '  '}#{i + 1} {clip(p.name, width - 15)} · {p.id.slice(0, 4)}
              </Text>
            </Button>
          ),
        )}
        <Box flexDirection="row" gap={1}>
          <Text dimColor>크기</Text>
          <Button key="size-rows-down" plain hotkey="-" dimColor onPress={sizeBy(-STEP_ROWS, 0)}>
            높이-
          </Button>
          <Button key="size-rows-up" plain hotkey="=" dimColor onPress={sizeBy(STEP_ROWS, 0)}>
            높이+
          </Button>
          <Button key="size-cols-down" plain hotkey="[" dimColor onPress={sizeBy(0, -STEP_COLUMNS)}>
            폭-
          </Button>
          <Button key="size-cols-up" plain hotkey="]" dimColor onPress={sizeBy(0, STEP_COLUMNS)}>
            폭+
          </Button>
        </Box>
        <Text dimColor>{'─'.repeat(Math.min(width, 40))}</Text>
        <Box overflowY="scroll" flexDirection="column">
          {lines.length === 0 && <Text dimColor>아직 메시지가 없습니다.</Text>}
          {lines.map(line =>
            line.dir === 'sys' ? (
              <Text color="red">
                {hhmm(line.at)} {line.text}
              </Text>
            ) : (
              <Text>
                <Text dimColor>{hhmm(line.at)} </Text>
                <Text color={line.dir === 'in' ? 'green' : 'blue'} bold>
                  {line.dir === 'in' ? clip(line.peerName, 18) : `나 → ${clip(line.peerName, 14)}`}
                </Text>
                <Text>: {line.text}</Text>
              </Text>
            ),
          )}
        </Box>
        <Input
          key="msg"
          value={typed}
          placeholder={
            pickedPeer ? `#${numberOf(list, pickedPeer.id)} ${clip(pickedPeer.name, 14)}에서 실행할 요청` : '#번호 메시지'
          }
          submitLabel="보내기"
          onInput={value => void update($, draft, () => value)}
          onSubmit={value => void submit(value)}
        />
      </Box>
    )
  })
}
