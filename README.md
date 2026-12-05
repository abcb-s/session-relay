# session-relay

같은 기기에서 실행 중인 **Claude Code 세션끼리 요청을 주고받고, 받은 세션에서 그 요청을 실행**하는 Claude Code 플러그인입니다.

한 세션에서 "백엔드 테스트 돌려줘"라고 보내면, 백엔드 폴더에서 열려 있는 다른 세션이 그 요청을 자기 작업으로 실행하고 결과를 보낸 세션에 알려 줍니다.

> English summary: session-relay is a Claude Code plugin that lets running Claude Code sessions on the same machine see each other, send requests, and have the receiving session execute them and report back.

## 주요 기능

- **세션 목록 패널**: 지금 살아있는 세션을 번호, 작업 요약, ID 앞 4자리와 함께 보여 줍니다. 번호는 시작 순서이며 **모든 세션에서 같습니다.**
- **요청 실행**: 받은 세션은 메시지를 사용자가 직접 입력한 요청처럼 실행하고, 끝나면 결과를 보낸 세션에 회신합니다.
- **핑퐁 방지**: 요청을 처리하던 중에 보내는 회신은 상대 세션에서 실행되지 않고 **알림으로만** 전달됩니다.
- **작업 요약 이름**: 세션마다 마지막 요청을 짧은 명사구로 요약해 목록에 표시합니다.
- **여러 입력 방법**: 패널, 슬래시 명령, 모델이 호출하는 MCP 도구를 모두 지원합니다.

## 요구 사항

- 플러그인 훅 모듈(mod)을 지원하는 Claude Code. **2.1.337에서 동작을 확인했습니다.**
- 같은 컴퓨터, 같은 OS 사용자 계정에서 실행 중인 세션끼리만 통신합니다.

## 설치

```bash
claude plugin marketplace add abcb-s/session-relay
claude plugin install session-relay@session-relay
```

설치 후 열려 있는 Claude Code 세션을 다시 시작하면 패널이 열립니다.

## 사용법

### 패널

세션을 시작하면 **세션 릴레이** 패널이 열립니다.

```
나: #2 결제 API 디버깅 · b4a7
다른 세션 2개 · 선택하거나 #번호 메시지로 입력
  #1 프론트 빌드 오류 수정 · 3d11
> #3 ChrismasTree · 9702
────────────────────────────
19:12 나 → #3 ChrismasTree: 테스트 돌려줘
19:13 #3 ChrismasTree: 테스트 7개 모두 통과했습니다
```

- 목록에서 세션을 고른 뒤 입력창에 요청을 쓰면 그 세션으로 보냅니다.
- 입력창에 `#번호 메시지` 형식으로 쓰면 고르지 않고 바로 보냅니다. 예: `#3 git status 알려줘`
- 패널의 **크기** 버튼이나 단축키로 크기를 바꿉니다. 바꾼 크기는 저장되어 다음에도 그 크기로 열립니다.

| 단축키 | 동작 |
|---|---|
| `-` / `=` | 높이를 3줄 줄이기 / 늘리기 |
| `[` / `]` | 폭을 4칸 줄이기 / 늘리기 |

단축키는 패널에 포커스가 있을 때(패널 클릭 또는 `ctrl+x tab`) 동작합니다. 폭은 화면 오른쪽에 붙은 패널에만 적용되며, 마우스로 직접 조절한 폭이 있으면 그 값이 우선합니다.

### 슬래시 명령

| 명령 | 설명 |
|---|---|
| `/chat` | 패널을 엽니다. |
| `/chat <행> [열]` | 패널 크기를 정해 엽니다. 크기는 저장됩니다. |
| `/chat full` | 패널을 전체 화면으로 엽니다. `Esc`로 돌아갑니다. |
| `/chat reset` | 저장한 패널 크기를 지웁니다. |
| `/send <번호\|이름> <메시지>` | 다른 세션에 요청을 보냅니다. |

### MCP 도구

모델이 직접 다른 세션과 협업할 수 있도록 두 도구를 등록합니다.

| 도구 | 설명 |
|---|---|
| `chat_sessions` | 살아있는 세션 목록(번호, ID, 작업 요약, 폴더)을 돌려줍니다. 현재 세션은 `(나)`로 표시됩니다. |
| `chat_send` | `to`(번호, ID, 이름 일부)와 `text`를 받아 다른 세션에 보냅니다. |

예를 들어 "3번 세션한테 API 스펙 바뀐 거 알려 줘"라고 요청하면 모델이 `chat_send`로 전달합니다.

## 주의 사항

- **받은 요청은 실제로 실행됩니다.** 받은 세션의 작업 폴더와 대화 맥락에서 파일 수정, 명령 실행, 빌드가 일어납니다. 요청은 구체적으로 작성하십시오.
- **권한 확인은 받은 세션에서 뜹니다.** 그 세션의 권한 설정이 허용하지 않는 작업은 사용자가 그 창에서 승인할 때까지 기다립니다.
- 받은 세션이 작업 중이면 **현재 턴이 끝난 뒤에** 요청을 실행합니다.
- **같은 대화를 여러 창에서 동시에 `--resume`하면 세션 ID가 겹쳐** 목록에 하나로만 보입니다. 이전 대화를 이어서 여러 창을 열려면 `claude --resume <ID> --fork-session`을 사용하십시오.
- 작업 요약 이름은 `haiku` 모델로 만들기 때문에 요청마다 **소량의 사용량이 추가로 발생합니다.**

## 동작 원리

1. 각 세션은 15초마다 `~/.claude/session-relay/peers/<세션 ID>.json`에 신호(이름, 폴더, 시작 시각, 마지막 신호 시각)를 기록합니다.
2. 최근 45초 안에 신호를 보낸 세션을 살아있는 세션으로 보고, 시작 시각 순으로 번호를 매깁니다. 10분 넘게 신호가 없는 파일은 지웁니다.
3. 시작 시각은 신호 파일에 남기 때문에 **같은 세션을 resume해도 번호가 유지됩니다.**
4. 메시지는 Claude Code의 세션 간 전송(`$.session.send`)으로 보내며, 본문 앞에 보낸 세션 정보를 담은 머리표(`[session-relay] {...}`)를 붙입니다.
5. 받은 세션은 머리표를 읽어 실행 요청이면 프롬프트로 제출하고, 회신이면 알림으로만 모델에게 전달합니다.

## 개발

```
plugins/session-relay/
├── .claude-plugin/plugin.json   플러그인 정보
├── hooks/hooks.json             훅 모듈 목록
├── hooks/register.tsx           플러그인 본체
├── types/index.d.ts             상태 타입
└── tests/session-relay.test.tsx 테스트
```

```bash
# 테스트
claude plugin test plugins/session-relay

# 플러그인과 마켓플레이스 검사
claude plugin validate plugins/session-relay
claude plugin validate .
```

로컬에서 고친 내용을 바로 써 보려면 저장소 폴더를 마켓플레이스로 추가합니다.

```bash
claude plugin marketplace add ./
claude plugin install session-relay@session-relay
```

## 라이선스

[MIT](LICENSE)
