# 첫 작업 단위

이 안내는 설치된 패키지와 작업할 Git 프로젝트를 분리한다. `PLUGIN_ROOT`는 플러그인 설치 디렉터리이고 모든 명령의 cwd는 **사용자의 프로젝트**다. 스킬은 자기 설치 위치 두 단계 위에서 패키지 루트를 찾는다. 호스트 캐시 경로를 고정해 두지 않는다.

## 전체 목표의 연속 실행

여러 단위를 새 컨텍스트로 이어서 수행할 때는 목표를 등록한 뒤 `goal run`을 실행한다. 아래의 `STATE_ROOT`는 모든 단위가 공유하는 상태 저장 경로다. 목표 감독기는 작업 세션 밖에서 계속 실행되므로 첫 worker의 턴이 끝나도 후속 작업을 기동한다. `unit` 명령으로 하나의 단위를 직접 다루는 것만으로는 이 감독 루프가 시작되지 않는다.

`goal.json`은 `id`, `objective`, `criteria: [{id,text}]`, `work`, `approval`, `policy`를 포함한다. 각 작업에는 고유한 `unit`, 절대 `cwd`, `request`·`packet`의 `{path,digest}` 참조, 목표 기준과 단위 수용 기준의 `criteria: [{goalCriterion,acceptanceRef}]` 연결을 지정한다. 참조의 digest는 실제 파일 바이트의 SHA256이며 파일이 바뀌면 기동이 거부된다. 선행 작업은 `dependsOn`에 단위 ID로 지정한다. `approval`에는 실제 사용자 지시의 `userInputRef`와 승인 이유 `reason`을 둔다.

```sh
node "$PLUGIN_ROOT/scripts/goal.mjs" create product-goal --state-root "$STATE_ROOT" --request goal.json --adapters runtime.mjs
node "$PLUGIN_ROOT/scripts/goal.mjs" run product-goal --state-root "$STATE_ROOT" --adapters runtime.mjs
```

`runtime.mjs`의 `provider.verifyUserInput`이 정확한 목표 변경 요청과 실제 사용자 권한을 검증해야 등록된다. 요청 파일에 사용자 지시 참조를 적는 것만으로 승인이 되지 않는다. `policy.session`은 provider·계정·모델·effort를 고정한다. Codex의 캡처된 실행 연결은 `provider: "codex"`, 현재 호스트가 제공하는 `model`·`effort`, 선택적 `account`와 `command`를 사용한다. 모델 이름을 예제 상수로 복사하지 않고 현재 정책과 네이티브 모델 목록으로 선택한다. [런타임 연결](runtime-adapters.md)의 감독기 기능과 출력 소유권을 충족해야 실제 worker가 기동된다.

```sh
node "$PLUGIN_ROOT/scripts/goal.mjs" show product-goal --state-root "$STATE_ROOT"
node "$PLUGIN_ROOT/scripts/goal.mjs" add-work product-goal --state-root "$STATE_ROOT" --request added-work.json --adapters runtime.mjs
node "$PLUGIN_ROOT/scripts/goal.mjs" resume product-goal --state-root "$STATE_ROOT" --request resolution.json --adapters runtime.mjs
node "$PLUGIN_ROOT/scripts/goal.mjs" run product-goal --state-root "$STATE_ROOT" --adapters runtime.mjs
```

작업 추가 요청에는 조회한 `expectedRevision`, 추가 `work`, `approval`을 담는다. 기존 작업·기준·실패 이력을 지우지 않는다. 재개 요청에는 해결된 조건의 `reason`과 그 근거를 검증할 `approval`을 담으며, 목표 재개 뒤 `run`으로 감독을 이어 간다. 사용자 중지는 `stop`에 `reason`, `resumeCondition`, `approval`을 담은 `--request`를 전달한다. `advance`는 서비스 통합용 한 번의 상태 전이이며 지속 실행을 대신하지 않는다.

작업의 `criteria`는 변경 작업이면 `{goalCriterion,acceptanceRef}`, 관찰 ops이면 `{goalCriterion,evidenceRef:{kind:"observation",id}}`, 독립 review이면 `{goalCriterion,evidenceRef:{kind:"review",targetUnit}}`로 연결한다. ops는 승인 요청에 고정한 파일·digest를 실제로 읽은 근거를 만들고, review는 정확한 대상의 입력·출력·반영 영수증을 사용한다. `fix` 판정도 리뷰 수행은 완료하지만 대상 제품의 완료를 뜻하지 않는다. 두 프로필은 구현 게이트를 가장하지 않으며 목표 감독기가 검증된 인계 또는 전체 완료 후에 닫는다.

ops 시작 요청은 `observations: [{id,path,digest}]`에 읽을 파일의 정규화된 절대 경로와 실제 바이트 SHA256을 고정한다. `unit effect <unit> --effect file.read --args read.json`의 `read.json`에는 승인된 `id`만 담고 경로·digest를 덮어쓰지 않는다. 모든 읽기 후 `unit finish`에 `resultFields`를 제출한다. 관리 목표에서는 successor·goalComplete를 지정하지 않고 감독기가 다음 작업과 완료를 판단하게 한다.

worker는 기존 공개 `unit` 명령으로 범위·구현·검증·수용·전달을 수행한다. 관리 단위의 finish는 결과를 감독기에 넘기고, 후속 목표·인계 수신·착수가 확인되기 전에는 단위 종료를 발표하지 않는다. 감독기의 `EVENT`는 안정된 이벤트 ID를 가지며 외부 소비자는 같은 ID를 중복 처리하지 않는다. 전체 기준의 증거와 남은 작업 부재가 확인된 경우에만 전체 목표 완료 `RESULT`가 나온다. 차단·중지는 원인과 재개 조건을 가진 별도 결과다.

## 정책 확인과 저장

```sh
node "$PLUGIN_ROOT/scripts/policy.mjs" policy detect --json
node "$PLUGIN_ROOT/scripts/policy.mjs" policy resolve --json
```

정책이 없으면 `POLICY_UNSET`(exit 3)을 반환한다. 정책 설정 스킬은 목표 유형·저장 수준·전달 상한·리뷰/재시도를 사용자에게 확인한다. 사용자 답을 초안 JSON으로 만든 뒤 CLI에 넘긴다. 예제의 `task`/`none`은 데모 값이므로 사용자 확인 없이 실제 정책으로 적용하지 않는다.

```sh
node "$PLUGIN_ROOT/scripts/policy.mjs" policy set --level project --draft policy-draft.json
```

초안의 최소 형태는 [examples/policy.json](../examples/policy.json)이다. `goal.class`는 `task`, `product-prelaunch`, `product-live`; `delivery`는 `none`, `commit`, `push`, `pr`, `merge`다. goal 유형의 권한과 delivery 상한은 별개다. `review.mode`, `review.by`, `retry.maxPerSignature`, `retry.maxResolver`를 명시적으로 조정할 수 있다. 전체 필드는 [명세 §5](spec.md#5-process-profile-과-work-policy)에 있다.

project 정책은 `<git-common-dir>/work-state/policy.json`에 저장된다. workspace 저장은 `--level workspace --workspace-root <실제-조상-경로>`, global 저장은 `--level global --global-root <provider-config>`를 쓴다. 단위 CLI에도 필요한 검색 루트를 전달한다. 값의 우선순위는 사용자 → 단위 → project → workspace → global이며 필드별 출처를 기록한다.

Git 밖에서는 정책·단위 명령 모두 `--state-root <절대-상태-경로> --project-root <절대-프로젝트-경로>`가 필요하다. scope 단계의 체크포인트는 Git이 필요하므로 이 첫 실행은 초기 commit이 있는 Git 프로젝트에서 한다.

## 시작과 첫 단계

요청 JSON은 [examples/request.json](../examples/request.json) 형태다. `request.userInputRef`는 실제 사용자 요청의 참조이며, `canon`은 `{path,digest}` 배열이다. 예제 참조는 데모에서만 쓴다. `kind`는 `impl`, `design`, `review`, `chore`, `ops`이며 프로필이 단계와 필수 게이트를 정한다.

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit start greeting --request request.json
node "$PLUGIN_ROOT/scripts/unit.mjs" unit stage open greeting scope
```

`RESULT` JSON의 `input` 경로를 scope 스킬에 전달한다. 스킬은 StageInput과 패키지의 `skills/scope/contract.json`을 읽고 별도 StageOutput JSON을 반환한다. input 봉투나 Unit Record를 편집하지 않는다. output은 다음 구조이며 digest·attempt는 **이번 input의 값**으로 바꾼다.

```json
{
  "inputDigest": "<input.inputDigest>",
  "attempt": 1,
  "submissionId": "greeting-scope-1",
  "status": "done",
  "summary": "Scope the greeting change",
  "acceptance": [{"id": "AC-1", "text": "greeting.txt contains Hello world."}],
  "scopePaths": ["greeting.txt"],
  "assumptions": [],
  "openDecisions": []
}
```

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit stage submit greeting scope --output scope-output.json
node "$PLUGIN_ROOT/scripts/unit.mjs" unit stage open greeting implement
node "$PLUGIN_ROOT/scripts/unit.mjs" unit progress greeting
```

제출 후 Implementing으로 전이하고 implement StageInput에 확정 기준과 허용 경로가 담긴다. [실행 가능한 데모](../examples/first-run.mjs)는 이 경계를 임시 Git 프로젝트에서 검사하고 삭제한다. [기록된 요약](../examples/first-run.txt)은 그 CLI 출력이며 모델 실행·완료된 제품 수용을 뜻하지 않는다.

## 구현 이후

implement 스킬이 계약에 맞는 출력을 반환하면 같은 `stage submit` 경로로 제출한다. SelfGated에서 `unit accept <unit> --adapters <module>`가 게이트를 실행하고 증거·커버리지·정책을 판정한다. gates는 LLM 출력 단계가 아니다.

기본 패키지는 환경별 게이트·원격·작업관리·세션을 임의로 선택하지 않는다. [런타임 연결](runtime-adapters.md)을 먼저 구성한다. 리뷰가 필요하면 exit 20/InReview가 반환된다. 새 독립 세션에서 `kind: review`, `targetUnit`을 지정한 요청으로 리뷰 단위를 시작하고 review 계약을 제출한다. 사람 리뷰 정책이면 `stage submit ... review --by user`를 사용한다.

리뷰 입력은 제어면이 실제 단위 diff와 구현 요약·증거로 준비한다. `input.data.diff.path`의 JSON에는 patch가 있고 `digest`는 그 파일 바이트의 SHA256이다. StageInput 검증은 체크포인트 생성보다 먼저 수행한다. ref 생성 뒤 기록 저장이 중단되면 같은 단위·같은 입력으로 원 `stage open` 명령을 다시 실행한다.

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit stage open greeting review --adapters runtime-adapters.mjs
```

이 경로는 구버전의 입력 검증 실패로 남은 원 단위의 미기록 `review.1`도 검사한다. 저장된 리뷰 결속과 현재 head·필터링된 tree·ref 출처가 일치할 때 기존 ref를 보존해 사용한다. 이미 기록된 열린 시도는 `STAGE_ALREADY_OPEN`이며 새로 열지 않고 기존 input을 사용한다. `STAGE_STALE`, `CHECKPOINT_STALE`, `CHECKPOINT_CONFLICT`는 입력·내용·출처가 달라 안전하게 재사용할 수 없다는 뜻이다. 상태 파일이나 ref를 편집해 우회하지 않는다. [재시작 결정](adr/0008-review-input-and-checkpoint-restart.md)에 검증 범위가 있다.

수용 후 `unit finish <unit> --request finish.json --adapters <module>`가 전달과 후속 처리를 수행한다. finish 요청·세션 identity 계약은 [명세 §7](spec.md#7-스킬-구성과-계약)에 있다. 결과만 쓰고 종료·전달을 가장하지 않는다. `unit fail`, `unit retry`, `unit resume`는 저장된 실패와 시도 상한을 사용하며 상태 파일을 수동 수정하지 않는다.

범위를 잘못 기록했다면 원 단위의 활성 단계를 먼저 제출한 뒤 `unit progress` 결과의 `revision`을 읽는다. `agents`는 정확한 이름이며 하위 파일은 `agents/**`로 명시한다. 실제 정본·소유자가 승인한 경로만 요청한다.

```json
{"id":"scope-correction-1","expectedRevision":11,"addPaths":["agents/**"],"reason":"정본에서 승인한 agent 하위 파일의 범위 기록 정정"}
```

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit scope amend greeting --request scope-correction.json --user-input actual-approval-reference --adapters runtime-adapters.mjs
```

신뢰된 provider는 [정확한 요청 digest와 승인 출처](spec.md#73-단계-계약-공통-봉투)를 검증해야 한다. 요청 파일 자체가 승인은 아니다. 원 단위가 Implementing이면 다음 구현 시도를 계속하고, SelfGated·InReview이면 기존 수용 경로로 새 리뷰를 받는다. 정정 전에 열린 별도 리뷰는 오래된 제출이 거부되며 같은 리뷰 단위의 `stage open ... review`로 새 시도를 연다. 부분 커버·다른 지적은 계속 차단한다. 동일 ID·동일 요청은 멱등이고, stale revision은 최신 진행을 읽어 새 승인 요청으로 갱신한다. 기존 input·ref·상태 파일을 편집하지 않는다.

기존 정정의 승인 출처 검증만 보완할 때는 `scope supplement`를 사용한다. `unit progress`에서 현재 revision을 읽는다. 원 정정 명령이 반환한 `amendment` 객체 또는 Unit Record를 읽기 전용으로 조회한 원 객체를 `scripts/lib/approvals.mjs`의 `effectArgsDigest`로 계산해 대상 digest를 얻는다. 요청은 `{id,expectedRevision,amendmentId,amendmentDigest,reason}`이며 경로를 넣지 않는다.

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit scope supplement greeting --request scope-provenance.json --user-input original-user-reference --adapters runtime-adapters.mjs
```

provider는 `scope.supplement`와 새 `{request,userInputRef}` digest를 정확히 결속하고 실제 원 사용자·정본·위임 관계를 검증한다. 이전 `scope.amend` 승인이나 transport role만으로 대체하지 않는다. 결과의 `supplement`와 `scopeAmendmentSupplements`가 새 기록이며 원 amendment·범위·지적은 그대로 남는다. 기존 리뷰는 무효화하므로 새 리뷰로 수용을 확인한다. 동일 보완 요청의 재호출은 영수증 반환이며 새 승인이 아니다.

## 기존 지적의 명시적 해소

prelaunch의 공개 scope도 `scopePaths`를 권한 경계로 사용한다. 별도로 기록된 `productPaths`가 있을 때만 그 경계를 사용하며, 명시적인 빈 배열은 모든 경로를 거부한다. `unit scope recheck <unit> --adapters <module>`는 경로를 추가하지 않고 기존 자동 생성 범위 지적을 다시 검사한다. 현재 승인 경로에 모두 포함되는 지적만 해소하고 원문·인덱스·digest·검사 범위를 `scopeRechecks`에 보존한다. 실제 범위 이탈과 리뷰어 지적은 남으며 재호출은 새 해소가 없으면 빈 resolved 배열을 반환한다.

수정한 과거 리뷰 지적은 현재 소스의 독립 ship 리뷰와 검증 보고서를 준비한 뒤 공개 해결 명령으로 처리한다. 원 단위의 같은 review stage 또는 별도 review 단위의 최신 완료 시도를 지정한다. 원 StageOutput 파일과 해당 Unit Record의 outputDigest·inputDigest가 일치해야 한다.

```json
{"id":"fix-1","expectedRevision":25,"head":"current-head","contentFingerprint":"current-fingerprint","findings":[{"index":0,"digest":"sha256:original-finding-digest"}],"review":{"unit":"greeting","attempt":2,"outputPath":"review-output.json","outputDigest":"sha256:recorded-output-digest"},"reviewer":"actual-independent-reviewer","evidence":{"path":"verification.json","digest":"sha256:report-byte-digest"},"reason":"독립 경계 검증이 원 지적의 수정을 입증한다"}
```

digest 자리에는 실제 64자리 SHA256을 넣는다. finding과 output은 `effectArgsDigest`로 원 객체 전체를 계산하고, 보고서는 원 바이트로 계산한다. provider는 [명세의 finding.resolve 계약](spec.md#73-단계-계약-공통-봉투)에 따라 정확한 요청 승인·리뷰어와 구현자의 실제 독립성·지적 출처·수정 증거를 확인한다. 요청이나 reviewer 이름을 그대로 승인으로 되돌려 주는 adapter는 신뢰 검증기가 아니다.

```sh
node "$PLUGIN_ROOT/scripts/unit.mjs" unit finding resolve greeting --request finding-fixes.json --user-input actual-approval-reference --adapters runtime-adapters.mjs
node "$PLUGIN_ROOT/scripts/unit.mjs" unit accept greeting --adapters runtime-adapters.mjs
```

생성된 scope/coverage/shared-path 차단 지적은 이 명령의 대상이 아니다. 원 본문은 유지되고 resolvedAt/resolutionRef와 findingResolutions 영수증이 추가된다. 현재 ship은 보존되며 수용은 기존 검사로 별도 수행한다. 다른 미해결 must-fix가 있으면 수용되지 않는다. 동일 요청 재호출은 저장된 영수증 반환이고, 다른 payload·오래된 revision·출처나 증거 불일치는 거부한다.

완료된 리뷰와 현재 대상·수용 기준·게이트 증거가 일치해야 한다. 후속 구현이나 리뷰가 있으면 이전 리뷰로 해소할 수 없다. 구버전 accept가 ship 필드를 지운 경우에도 이 검증을 통과한 원본 ship만 복원하며 영수증에 이전 필드를 보존한다. 기존 단계·지적·실패·게이트 증거는 삭제하지 않으며 마지막 accept가 수용을 별도로 판정한다.

각 CLI는 사람이 읽는 요약 뒤 한 줄 `RESULT { ... }`를 출력한다. 키는 RESULT 최상위에 있다. exit 0은 해당 명령의 성공, 1은 검사 실패, 2는 입력/계약 오류, 3은 정책/권한/결정 대기, 4는 필수 어댑터 부재, 20은 리뷰 필요다.
