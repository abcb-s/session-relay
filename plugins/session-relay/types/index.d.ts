// 다른 세션 한 개
export type Peer = { id: string; name: string; cwd: string; seen: number; startedAt: number }

// 채팅 한 줄
export type ChatLine = {
  at: number
  dir: 'in' | 'out' | 'sys'
  peerId: string
  peerName: string
  text: string
}

declare module 'claude-code' {
  interface PluginState {
    'session-relay': {
      peers: Shaped<Peer[]>
      log: Shaped<ChatLine[]>
      target: string
      draft: string
      me: string
      myId: string
      started: number
    }
  }
}
