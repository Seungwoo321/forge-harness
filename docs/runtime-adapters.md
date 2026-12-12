# 런타임 연결

패키지의 Node CLI가 결정적 처리를 소유한다. Git 체크포인트와 명령 실행은 내장되어 있고, 환경별 Git 수용 관찰·게이트·전달·작업관리·세션은 명시적인 모듈로 등록한다. 호스트에서 선택한 신뢰할 수 있는 모듈만 실행한다.

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit accept greeting --adapters ./runtime.mjs
```

모듈은 아래 named export를 제공한다. `cwd`는 사용자 프로젝트, `adapters`는 불변 내장 명령·체크포인트·clock·ID 서비스다. 모듈 경로는 cwd 기준이고 매 명령에 전달한다.

```js
export async function createRuntimeAdapters({ cwd, adapters }) {
  return {
    git: projectGit,
    gates: projectGates,
    // tracker, sessionRunner, repository, provider, effect, effectContext
  };
}
```

이 코드는 등록 형태다. `projectGit`·`projectGates`는 사용 환경에서 구현한 제공자이며 예제만 복사해서 실행할 수는 없다. 외부 명령은 `adapters.command(binary, argv, {cwd})`로 호출한다. 반환값은 `{exitCode,stdout,stderr}`이고 셸 문자열을 조합하지 않는다.

터미널 세션의 설정 모듈은 `scripts/lib/session-runtime.mjs`의 `createSessionRunner`로 `sessionRunner`를 구성하고 프로젝트의 `git`, `gates` 제공자와 함께 반환한다. 명령에는 `--state-root`를 명시한다. 시작·종료 요청의 `parentRuntime`은 정확한 sessionId, incarnationId, 절대 cwd를 포함하며, runtime·workerExecutable·자동 종료 허용 여부는 신뢰된 runner 설정에서 지정한다. finalizer는 저장된 owner를 다시 관찰한다. 설정에 전달되는 인자는 `{cwd, adapters, options, argv}`다.

| 제공자 | 필수 메서드와 책임 |
|---|---|
| `git` | `inspectUnit({unit})`: 현재 `head`, `contentFingerprint`, `changedPaths` 등 수용 관찰. 전달 시 `deliveryContext`, `execute`, `verify` 추가 |
| `gates` | `describe(id,{unit,record})`: 실행 명령과 전체 입력·설정·도구 버전·출력 형식을 기술 |
| `tracker` | `read`, `project`: 외부 작업관리 읽기·멱등 투영. tracker가 없는 단위는 등록 불필요 |
| `sessionRunner` | 계약 `harness.session-adapter/1`, 기능 목록, `observe`, `execute`, `verify`: 신원·cwd 관찰, 기동/종료, 실제 효과 검증 |
| `repository` | PR 생성·머지의 `deliveryContext`, `execute`, `verify` |
| `provider` | `verifyUserInput`: 사용자 승인 입력의 실제 출처 확인 |
| `effect` + `effectContext` | 일반 외부 효과의 `execute`, `verify` 및 신뢰 경계 boolean 문맥. 두 제공자는 함께 등록 |

`contentFingerprint`는 검증 경로·바이트·파일 모드와 포함/제외 규칙의 정렬된 해시다. `head`만으로 변경된 작업트리의 검증을 대체하지 않는다. delivery를 사용하는 관찰에는 `repo`, `branch`, `tree`, `indexTree`, `headTree`, `base`를 추가한다. 요청이 관찰 결과나 승인 대상을 덮어쓸 수 없다.

게이트의 `describe`는 id, 실행할 `command` 배열, `config`, 모든 입력 파일의 상대 경로·내용·실행 모드, 도구 버전과 보고서 형식을 담는다. 제어면은 입력을 원본과 대조해 격리된 사본으로 만들고 그 사본에서 명령을 직접 실행한다. 원본 작업 트리는 실행 프로세스에 노출하지 않는다. 실행 전후의 사본과 현재 대상·게이트 입력을 확인하고 실제 stdout을 내용 주소형 보고서로 보존한다. 입력 파일에는 실행에 필요한 프로젝트 소스·설정·의존성을 포함한다. 내부 상대 심볼릭 링크는 `mode: "120000"`과 링크 대상 문자열로 기술하며 외부 탈출은 거부한다. 격리 실행 영수증이 없는 예전 통과 증거는 보존하되 새 수용에서 재사용하지 않는다.

실행 중 생성할 디렉터리는 `outputDirectories`에 상대 경로로 선언한다. 제어면은 입력과 겹치지 않는 디렉터리만 쓰기 가능하게 만들고 이 목록을 fingerprint에 포함한다. pnpm이 `node_modules`를 생성해야 한다면 해당 경로를 선언하고 `package.json`과 `pnpm-lock.yaml`을 입력에 포함한다. 이미 캡처한 입력 파일을 산출 디렉터리 아래에 둘 수 없다.

격리 명령은 사본·시스템·실행 도구 경로만 읽는다. 별도로 설치한 pnpm 등의 도구는 `config.runtimePaths`에 절대 경로로 선언하며 이 구성도 fingerprint에 포함한다. 실행 도구 경로는 신뢰하는 설치 위치여야 하고 원본 프로젝트를 포함할 수 없다. 외부 하드링크가 있는 입력은 거부한다. 임시 파일은 사본 안의 예약 디렉터리 `.forge-gate-tmp`를 사용하고 `OPENSSL_CONF`는 `/dev/null`로 고정해 사용자 전역 설정을 입력으로 읽지 않는다. Linux는 호스트 전체를 연결하지 않고 시스템 도구·명시한 실행 도구와 사본만 연결한다.

`format: "tap"`은 stdout을 TAP으로 해석한다. `format: "exec"` 또는 `"module"`의 기본 텍스트 출력은 종료 상태를 판정하며 수용 기준을 자동으로 주장하지 않는다. `resultFormat: "json"`이면 stdout에 `{ "ok": true, "covers": ["AC-1"] }` 형태의 결과를 출력한다. 종료 상태는 항상 제어면이 관찰한 실제 프로세스 상태를 사용한다. macOS는 시스템 sandbox, Linux는 Bubblewrap을 사용하며 격리 수단이 없거나 사본을 검증할 수 없으면 통과로 기록하지 않는다. 실행·보고 계약은 [증거 모듈](../scripts/lib/evidence.mjs)에 있다.

프로젝트에 `typecheck` 또는 `build` package script가 없으면 `describe`는 fingerprint 입력에 `package.json`을 포함하고 `applicability: {state: 'not-applicable', reason, evidencePath: 'package.json'}`을 제공할 수 있다. 제어면은 설명된 설정이 실제 프로젝트의 `package.json`과 일치하는지 확인하고 캡처한 설정에서 script 부재를 직접 판단한다. 실제 설정 파일을 근거로 `not-applicable`을 기록하며 어댑터의 성공 주장을 사용하지 않는다. 이는 통과 증거가 아니고 수용 기준을 커버하지 않으며 정확한 대상의 독립 리뷰가 있어야 수용된다. 그 밖의 게이트, 설정된 명령, 실패한 적용 여부 검사 및 미충족 기준은 이 경로로 면제되지 않는다.

세션 연결에는 패키지의 `scripts/lib/session-runtime.mjs`가 `createSessionRunner({runtime,command,parent,launch,runtimeRpc,taskTransport,taskPrompt})`를 제공한다. `runtime`은 `cmux` 또는 `orca`; `parent`는 실제 `sessionId`, `incarnationId`, `cwd`; `launch`는 승인된 후속 실행 argv를 만든다. Orca는 설치된 CLI와 함께 제공되는 런타임 클라이언트의 `terminal.inspectProcess`를 사용한다. 명시적 `runtimeRpc`가 있으면 대신 사용한다. 제공자는 기본 클라이언트의 발견·호환성·수명을 소유하며 번들 클라이언트는 각 요청의 연결을 호출 후 해제한다. 번들 클라이언트가 없거나 관찰 계약이 달라지면 실행은 실패 상태로 남는다. 호스트 화면이나 입력 전송만으로 실제 착수를 선언하지 않는다.

Orca가 자동 생성한 제목으로 터미널 이름을 바꾸더라도 Claude는 정확한 native session ID로, Codex는 native 대화의 정확한 초기 요청으로 기존 worker를 찾는다. 화면 탭에 연결되지 않은 터미널은 연결·쓰기 가능 상태와 native incarnation, 프로세스·cwd 및 요청 영수증이 일치할 때만 인정한다. 관찰 중 탭 연결 상태가 바뀌거나 후보가 중복되면 재기동하지 않고 미확정으로 남긴다.

목표의 공개 진입점은 `scripts/goal.mjs`다. `goal-register` Driver는 `create`, `goal-add-work`는 `add-work`, `goal-run`은 `run`, `goal-advance`는 `advance`, `goal-resume`는 `resume` 연산을 호출한다. 등록·변경·재개·사용자 중지에는 `--request`와 검증 가능한 승인 출처가 필요하고, 모든 연산에는 `--state-root`를 명시한다. `goal-block`의 기술적 차단 기록은 감독기의 진행 판정에서 생성되며 사용자의 중지인 `stop`과 구분한다. 실행 예와 요청 필드는 [전체 목표의 연속 실행](getting-started.md#전체-목표의-연속-실행)을 따른다.

네이티브 thread 생성 응답이 불확실하면 `goal recover <id> --request <file> --state-root <path> --adapters <module>`로 정확한 기존 thread를 채택한다. 요청은 `{intentId,threadId,expectedRevision?,approval:{userInputRef,reason}}`이며 provider가 `goal.recover`의 전체 요청 digest와 사용자 권한을 검증한다. 배타 감독 소유권 아래 현재 Stopped 목표의 원 intent·revision을 대조하고, 정확한 cwd·모델의 idle thread에 목표·턴이 없음을 확인한다. 복구는 멱등 감사 기록을 남기며 목표는 Stopped를 유지한다. 별도의 승인된 `goal resume` 후 같은 목표를 실행하며 불확실한 생성만으로 새 thread를 만들지 않는다.

정책의 `session`은 provider, account 설정 디렉터리, model, effort와 실행 명령을 지정한다. 기본 캡처된 Codex 연결은 `policy.session.provider: "codex"`로 선택하고 별도 app-server 프로세스의 공개 네이티브 목표 API와 턴 사건을 사용한다. 목표는 영속 thread에 설정하며 supervisor가 모델 출력의 전달을 소유한다. `model`과 `effort`는 현재 모델 목록에서 지원 여부를 확인한다. 해당 연결의 `command`는 실행 파일이며 생략하면 `codex`다.

다른 호스트 연결은 설정 모듈의 `createGoalAdapter({stateRoot,goal,store,adaptersForWork})`로 등록한다. 계약은 `harness.goal-supervisor-adapter/1`이며 `native-goal`, `exact-receipt`, `fresh-context`, `observe-turn-end`, `idempotent-launch`, `owned-terminal-output` 기능을 요구한다. `start`·`observe`는 저장된 intent와 네이티브 요청을 결속하고, `inspectUnit`·`verifyCompletion`은 실제 단위 정본과 최신 증거에서 진행·전체 완료를 판정한다. `suspend`는 기존 worker가 더 이상 변경하지 않음을 확인하며, `finalizeUnit`은 후속 수신 또는 전체 완료 근거를 확인한 뒤 이전 단위의 결과·종료를 확정한다. `wait`는 다음 관찰 사건이나 사용자 중지를 기다린다. 이름만 선언한 기능이나 어댑터가 되돌린 자기 신고는 호스트 실행 증거를 대신하지 않는다.

ops·review도 같은 감독기를 사용한다. `inspectUnit`은 ops의 승인 파일·digest에 결속한 실제 읽기 원장과 불변 관찰, review의 검증된 입력·출력과 정확한 대상 반영 영수증을 확인한다. 결과는 `profileCompletion`으로 보존하며 해당 단위는 Scoped·InReview에서 종료 조건을 기다린다. `verifyCompletion`은 승인된 기준의 `acceptanceRef` 또는 typed `evidenceRef`와 같은 종류의 근거만 인정한다. 리뷰 수행 근거는 `ship`·`fix` 어느 판정이든 정확한 수행을 증명하지만 대상 수용·제품 AC·게이트 통과의 근거로 변환하지 않는다.

네이티브 목표에는 전체 목적, 현재 단위, 승인 요청과 불변 인계가 포함된다. worker의 `unit finish`는 결과를 감독기로 넘기며 감독기는 후속 인수·착수 확인 전에는 종료 결과를 발표하지 않는다. 기동 전에 현재 수용·게이트·전달을 검증해 이전 단위의 결과를 불변 봉인하고, 수신 후 종료는 그 봉인과 정확한 release를 대조한다. 후속 작업이 같은 checkout을 변경해도 이전 결과를 새 입력으로 덮어쓰지 않는다. 실제 외부 차단과 사용자 중지는 목표의 원인·재개 조건을 남기고, 효과가 불확실하면 기존 식별자로 재관찰한다. 목표의 최종 완료에는 모든 명시적 기준의 유효한 근거가 필요하다. 제품 acceptanceRef 연결의 관련 입력 변경에는 실제 새 검증을 요구하며 typed evidenceRef는 정확한 승인 스냅샷의 과거 수행 사실을 검증한다.

터미널 입력으로 세션을 연결할 때는 신뢰 가능한 세션 어댑터 설정을 사용한다. Claude의 기존 cmux 수신자는 빈 입력란과 프로세스 신원을 다시 확인한 후 짧은 결과 참조를 제출하며, 네이티브 기록에서 각 인계 파일의 읽기 결과가 일치해야 수신을 확정한다. 참조가 화면 한 줄에 들어가지 않거나 입력란을 안전하게 식별하지 못하면 대기 상태를 유지한다. 관리 세션의 Stop 훅은 미완료 작업과 미확인 인계를 확인해 계속 진행하도록 요청한다. 호스트의 훅 사용·신뢰 설정이 적용되어야 실행되며 사용자 중단을 가로채지 않는다. 반복 방지를 위해 이미 훅으로 재개된 응답에서는 재차 중단을 차단하지 않고 미완료 상태를 알린다.

터미널 기반 transport는 `/goal` 명령을 별도 제출하거나 호스트의 공개 목표 API로 네이티브 목표를 설정한다. 일반 초기 prompt나 입력 전송만으로 목표 활성이나 작업 착수를 판정하지 않는다. 기본 Codex transport는 worker PID의 열린 native writer lock으로 thread를 결속한다. 같은 프로세스에 여러 lock이 있으면 native metadata의 source가 cli 또는 exec이고 cwd가 일치하는 유일한 주 thread를 선택하며 subAgent는 제외한다. 별도 `codex app-server --stdio`의 `thread/read`, `thread/turns/list`, `thread/queue/list`로 실제 기록을 읽는다. 지원 프로토콜은 설치된 CLI가 제공해야 하며 누락 시 차단된다. cmux의 기존 owner 결과 전달은 짧은 불변 packet 참조를 인식된 빈 composer에 붙여 넣고, 두 번의 동일한 settled 관찰과 worker/thread 재확인 뒤 별도 Return으로 제출·steer한다. 다른 초안·modal·미지원 화면에는 입력하지 않는다. 의미 있는 공백은 보존하고 복원할 수 없는 줄바꿈 composer는 거부한다. 짧은 결과 참조를 사용하며, 화면 폭이 부족하면 미완료로 남는다. 이미 정확한 composer가 있으면 재붙여넣지 않는다. native exact userMessage와 그 뒤 실제 packet 읽기·실행 항목으로만 수신을 확인한다. 읽기 증거는 native read action 또는 일치하는 파일 경로·digest의 checksum 출력과 실제 packet 본문이다. cmux 이외의 기본 경로는 native queue를 사용하며 대기만으로 완료되지 않는다. 이전 버전의 전체 본문 전달 prompt는 먼저 읽기 전용으로 관찰하여 이미 접수된 요청을 재제출하지 않는다. 앱 서버 기록을 읽는 프로세스는 기존 thread를 resume하거나 탈취하지 않는다.

Codex 네이티브 목표는 호스트가 지원하는 공개 목표 인터페이스로 관찰한다. 제어면은 정확한 목표 내용과 상태를 확인하고, 목표가 없거나 상태를 검증할 수 없으면 수신을 완료로 처리하지 않는다. 목표가 완료 상태이면 완료 전 실제 작업 착수와 요청 수신 근거도 확인한다. 불변 패킷은 실제 읽기와 결속하며, 참조 경로는 검증된 worker cwd를 기준으로 해석한다. cmux 새 수신 창은 tty와 입력 화면이 관찰 가능한 활성 상태로 연다. 긴 목표는 작은 입력 묶음 사이에 처리 시간을 두며 화면과 입력이 일치하기 전에는 제출하지 않는다.

다른 worker는 명시적 `taskTransport`를 등록한다. `observe({observed,input,prompt,packets})`는 `startup|modal|ready|prefilled|queued|accepted|started`와 네이티브 근거를 반환한다. `started`에는 promptDigest·threadId·requestId·turnId·activityId·packets가 필요하다. `submit({...request,fence})`는 같은 native readiness fence에서 정확한 입력만 조건부 제출한다. interactive pending 입력의 Enter와 busy 입력의 steering/queue는 이 transport가 처리한다. 화면은 composer 준비 관찰에만 쓰고 승인·수신 증거로 쓰지 않는다. cmux는 원자적 composer API가 없으므로 native identity와 정확한 화면을 입력 전 재검사하며 receipt를 별도로 검증한다. `identity(observed)`는 실제 worker의 threadId를 반환한다. `taskPrompt(args,argv)`는 초기 prompt 형식이 다른 worker에만 필요하다.

네이티브 목표 입력은 원장의 `native-goal-submission` checkpoint에 정확한 sessionId·incarnationId·cwd·threadId·promptDigest를 첫 입력 전에 저장한다. 효과 어댑터의 execute·verify는 같은 unit/key/seq의 `checkpoints`와 `recordCheckpoint(step,value)`를 사용한다. worker 생성 뒤 입력 전 중단된 intent는 해당 marker가 없고 공개 native 목표가 null이며 실제 턴·큐가 비어 있고 정확한 thread·안정된 빈 composer가 확인될 때만 기존 worker에 조건부 제출한다. marker가 있으면 불확실한 입력을 포함해 재관찰만 한다. 이미 접수된 입력·다른 초안·변경된 worker는 재기동이나 재입력을 허용하지 않는다.

`goal run`은 모델 턴 밖에서 감독기를 시작·재개한다. 단위가 Delivered이고 승인된 다음 작업이 남으면 감독기가 새 컨텍스트의 기동 의도를 먼저 저장하고 실제 네이티브 목표·인계 수신·작업 착수를 확인한다. 후속 세션이 확인되기 전에는 인계 완료를 출력하거나 이전 단위를 닫지 않는다. 같은 세션에서 다음 단위를 수행한다는 요청은 이 인계 조건을 면제하지 않는다. 전체 목표 완료 기준을 충족한 마지막 단위는 수신자 없이 닫으며, 실제 차단·사용자 중지는 Stopped와 재개 조건을 보존한다.

엄격한 감독 실행을 시작하기 전에 호스트 어댑터는 턴 종료 관찰과 최종 응답 전달 제어 기능을 증명한다. 감독기가 소유하는 캡처된 출력 채널은 후속 세션 확인까지 최종 응답을 보류한다. 직접 열린 cmux·Orca 터미널의 임의 모델 출력은 이미 화면에 표시되므로 이 채널로 간주할 수 없다. 해당 실행기가 캡처된 출력 채널을 제공하지 않으면 엄격한 감독 실행의 기동을 차단하고 필요한 기능을 보고한다. 화면에 나타난 `단위 종료` 문구는 권위 있는 완료 근거가 아니다. 훅은 감독기에 사건을 알릴 수 있지만 지속 감독과 실제 수신 확인을 대체하지 않는다.

자동 종료에는 `parent.workerExecutable`과 `parent.closable: true`가 필요하다. incarnation은 해당 worker의 실제 관찰값이며 wrapper 셸의 PID로 대체하지 않는다. 실제 이전이나 허용된 worker 종료를 위한 finalizer가 필요하면 결과/인계를 고정한 뒤 분리된 finalizer를 기동한다. 그 로그는 `<stateRoot>/units/<unit>/finalization.log`다. finalizer만 결과 수신·착수, close intent, 정확한 worker 신원, 종료 뒤 부재를 확인하며 단위의 보류 해소·최종 tracker 투영 조건도 유지한다. `returnTo: {sessionId,incarnationId,cwd,executable}`를 주면 기존 parent로 결과를 돌려보낸다. 수신이 지연되거나 종료가 불확실하면 같은 `unit finalize <unit> --adapters <module>` 또는 원래 finish를 재호출한다. 전체 목표 완료 또는 수신자 없는 차단·일시중지는 successor를 만들지 않고 결과와 재개 조건을 기록해 사용자에게 보고한다. 차단된 단위는 worker가 종료돼도 Stopped로 남는다. 초기 session.start의 unit·role·attempt·args·key는 변경하지 않는다. 기존 원장·결과 파일을 새 필드에 맞춰 직접 수정하지 않는다.

목표 감독기에 연결되지 않은 Stopped 단위는 `unit stop <unit> --request <file> --state-root <path> --adapters <module>`로 수신자 없는 중지 결과를 기록한다. 요청은 `resultFields`와 선택적 `parentRuntime: {sessionId,incarnationId,cwd}`를 담는다. 원인·재개 조건은 기존 불변 실패나 미해결 필수 행동에서 가져오며 이 명령으로 활동 단위를 임의 중지하지 않는다. 정확히 관찰한 owner가 자동 종료 허용 worker인 경우에만 분리된 finalizer가 종료를 확인한다. 관리 목표의 단위는 이 명령을 우회 경로로 사용하지 않고 목표 감독기의 중지 처리를 따른다.

반환 의무는 tracker 투영 전에 저장되며 public close/reconcile도 이를 우회하지 못한다. 구버전 process-only result는 같은 seq/key의 실제 native 재관찰로 보강하고 원 행을 남긴다. cmux의 마지막 surface 종료에는 종료된 빈 placeholder surface를 먼저 만든다. workspace 전체 종료는 사용하지 않으므로 동시에 추가된 다른 surface는 유지된다. 종료 뒤 해당 workspace에는 빈 surface가 남을 수 있다.

활성 단위의 전달 또는 리뷰 정책 변경은 `unit policy change <unit> --request <file> --user-input <ref>`를 사용한다. 요청은 `id`, `expectedRevision`, `reason`과 `delivery` 또는 전체 `review: {mode, by, triggers}` 중 하나를 포함한다. 신뢰된 `provider.verifyUserInput`은 정확한 요청 digest와 이전·새 정책 값, 사용자 입력 출처를 검증한다. provider에 전달하는 이전·새 review 값은 JSON 문자열이다. 제출된 SelfGated 또는 Accepted 단위만 변경할 수 있으며 진행 중 단계·전달 계획·세션 종료나 불확실한 효과가 있으면 차단한다. 변경 이력에는 이전 정책·수용·리뷰와 승인 출처가 남고 기존 작업·증거·효과는 유지된다. 이전 수용은 무효화되므로 같은 단위를 다시 수용해야 한다. 동일 요청의 재시도는 기존 결과를 반환한다. 전달 정책을 변경한 단위의 finish는 변경된 전달 수준을 기본으로 사용하며, 다른 수준은 먼저 명시적 정책 변경을 거쳐야 한다. 이미 시작된 finish와 효과는 실행 직전 단위 잠금 안에서 현재 정책과 수용 대상 또는 작업 상태를 다시 검사하며 이전 권한으로 진행하지 않는다.

merge 전달은 시작할 때 원장의 기존 intent 경계를 고정한다. 중단 후에는 해당 전달에서 기록한 정확한 PR과 merge intent를 원격 상태 및 원장 결과와 대조해 재개한다. 이미 병합된 대상의 PR 생성이나 merge를 다시 실행하지 않는다. 이전 형식의 진행 중 전달처럼 경계를 증명할 수 없거나 원래 merge intent가 없는 병합은 새 효과를 만들지 않고 확인을 요구한다.

전달 문맥은 `resourceOwned`, `productOwned`, `inScope`, `operational`, `irreversible`, `containsSecret`, `forbiddenCommand`의 boolean을 제공한다. 사용자 지시는 신뢰된 제공자가 검증하며 요청 파일의 자기 신고로 승격하지 않는다. 등록 실패는 구조화된 RESULT로 나오고 필수 제공자가 없는 연산은 차단된다.

전체 계약: [명세 §7·§8](spec.md#7-스킬-구성과-계약). 런타임 경계: [runtime-adapters.mjs](../scripts/lib/runtime-adapters.mjs). 외부 호출 진입점: [adapters.mjs](../scripts/lib/adapters.mjs).

미수신 재시도는 native history/queue에 요청이 없고 정확한 입력이 composer에 남아 있을 때만 정책 상한 안에서 같은 intent로 Enter를 재개한다. 빈 composer나 단순 조회 실패로는 미제출을 추정하지 않는다.
