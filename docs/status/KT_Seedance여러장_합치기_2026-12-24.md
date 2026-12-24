---
status: active
updated: 2026-12-24
---

# KT Seedance 이미지 여러 장 — dev 합치기 기록 (2026-12-24)

owner: Claude(세션 46356923, 설계 초안·실제 폼 확인·합치기) · 구현: Codex · reviewer: Claude 새 세션 · Codex(합치기용) · status: 완료

설계와 리뷰 판정의 정본은 [KT 카드 Seedance 에 이미지 여러 장](KT_Seedance여러장_2026-12-24.md)이다. 이 문서는 dev 합치기의 계약과 시험 기록만 남긴다.

## 경과
- Jay(2026-12-24): "여러 장 되게 해야 된다."
- 실제 KT 폼에 가짜 보관함 번호로 입력만 해 네 가지(이미지 3 · 2, 이미지 2+영상 2, 이미지 3+영상 1)가 맞게 들어갔다. 올리기와 생성은 하지 않았다.
- 독립 리뷰 1회차: Claude 3d3e507b CHANGES(중간 4·낮음 4), Codex 01a2a5d1 CHANGES(높음 3) → 10건 고침, 30장일 때 시한은 실제 시간을 잰 뒤 정한다.
- 재확인: Claude 3d3e507b PASS(낮음 3), Codex 01a2a5d1 CHANGES(높음 2) → 총괄이 고침.
- 같은 리뷰어 재확인 PASS(Codex 01a2a5d1, 도구 없이 변경 전체를 읽음), 합의 둘 다 받음.

## 남은 위험
- 실제 올리기의 응답 모양·걸리는 시간·원본 되읽기와 실제 생성은 확인하지 못했다. 다르면 누르지 않고 멈춘다.

```vibe-intent
{
  "schema": 1,
  "id": "kt-seedance-1224",
  "root": "D:/ClaudeCode/MV-hub-S-dev",
  "owner": {
    "host": "claude",
    "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"
  },
  "risk": {
    "level": "major",
    "reason": "그림을 KT 공용 보관함에 올리고, 유료 생성 요청에 들어가는 이미지와 차례를 바꾼다"
  },
  "goal": "캔버스 KT 카드의 Seedance 가 참고 이미지를 여러 장(2.5 는 30, 2.0 은 9) KT 공용 보관함에 올려 차례대로 넣는다",
  "touched_paths": [
    "backend/app/routers/auth.py",
    "backend/app/routers/kt.py",
    "backend/app/services/kt_catalog.py",
    "backend/app/services/kt_library.py",
    "backend/app/services/kt_screens.py",
    "backend/app/services/kt_submit.py",
    "backend/app/services/kt_window.py",
    "backend/tests/test_kt_fill.py",
    "backend/tests/test_kt_library.py",
    "backend/tests/test_kt_models.py",
    "docs/CODE_MAP.md",
    "docs/status/KT_Seedance여러장_2026-12-24.md",
    "frontend/src/components/scene/cards/KtCard.tsx",
    "frontend/src/lib/hubFeatures.ts",
    "frontend/src/lib/i18n.ts",
    "frontend/src/lib/ktApi.ts",
    "frontend/src/lib/sceneKt.ts",
    "frontend/tests/sceneKtImage.test.tsx",
    "frontend/tests/sceneKtSubmit.test.tsx"
  ],
  "criteria": [
    {
      "id": "many",
      "success": "이미지 2장 이상이 카드의 차례대로 【Image 1..N】 에 들어가고 영상과 섞어도 맞다. 개수·차례·번호·ID·역할·프로젝트·상태가 다르면 누르기 전에 멈춘다. 상한을 넘으면 카드와 허브가 막는다. 첫 프레임은 한 장이다. 한 요청에 내용이 같은 이미지가 둘이면 KT 가 거절하므로 올리기 전에 막는다. KT 가 받지 않는 크기·비율이면 한 장도 올리기 전에 몇 번째 그림인지 알린다",
      "failure": "하나라도 실패",
      "required": true,
      "verification": [
        "5fb4d3a221c34f9d8f8c5e7aa750c33a",
        "2b21152805de480eb64e3ff1e05df877"
      ]
    },
    {
      "id": "library",
      "success": "KT 의 정한 주소로만 올린다. 같은 프로젝트·그룹에서 지문으로 만든 이름과 원본 바이트가 모두 같을 때만 다시 올리지 않는다(내용이 같아도 이름이 다르거나, 원본을 못 읽거나, 목록 반영이 늦거나, 여러 허브가 동시에 올리면 중복 등록될 수 있다). 새로 올린 그림은 되읽어 다르면 멈추고, 되읽지 못하면 KT 가 준 번호와 상세를 믿는다. 올리기 실패·검수 실패·시한 초과·모르는 응답은 어느 그림인지 알리고 누르지 않는다. 이미 접수한 같은 요청은 사람이 다시 승인하지 않으면 올리지도 누르지도 않는다(다시 승인은 [KT 생성]에만 있다). 올리는 사이 계정이 바뀌면 멈춘다",
      "failure": "하나라도 실패",
      "required": true,
      "verification": [
        "b23bd04262494242b1f3e0a26a981b96",
        "a304cd98e689422b8787323fdb93c486"
      ]
    },
    {
      "id": "told",
      "success": "[KT 입력]과 [KT 생성]을 누르기 전에 이미지 N장이 KT 공용 보관함에 등록된다는 것이 보이고, 실패하면 남은 그림이 있을 수 있음을 알린다",
      "failure": "하나라도 실패",
      "required": true,
      "verification": [
        "e6cfbae794144e9b9100c585e6d4144a"
      ]
    },
    {
      "id": "old",
      "success": "이미지 0~1장·첫 프레임·다른 모델·영상만 넣는 요청의 동작과 지문이 전과 같다. 다만 다른 KT 입력이 진행 중일 때 이미 접수가 확인된 요청을 다시 보내면 거절 대신 접수 기록을 바로 보여 준다(누르지 않는다). kt_library_v1 이 없는 허브에서는 한 장으로 막는다",
      "failure": "하나라도 실패",
      "required": true,
      "verification": [
        "e5bc11d801a24c9e80dc55b5591c8774",
        "7f0a38884a53452ab9266c4aa792ee4a"
      ]
    },
    {
      "id": "suite",
      "success": "백엔드 전체·프런트 전체 시험, 빌드, lint:architecture, gen_inventory --check, check_code_map 통과",
      "failure": "하나라도 실패",
      "required": true,
      "verification": [
        "b4f3d1d70f3946209a8597e0e8743751",
        "7435cb3a53cc402ea99811e123bdf1ff",
        "4e31f15ad524463a8dbace73bbb6bf24",
        "e50fbc4f5e3743199ea538503aaf774f",
        "d10bb0deaf87404cbe1452e97a79c988",
        "edae07dc6f7e4e0faba020ddc24e5d4d",
        "090684ee36e546df825580b1dd53a639",
        "2f079f7f32834704b572af6a7e1d7341",
        "59408996389d44d599fd0c31ba966709",
        "1282a85cd84c4bcd8310a3eee26cd4cb",
        "a26602079fc249da91940f6f243ffa35",
        "658e096fcef841f795afaf8dca5d405b",
        "c3dda05bc81e4ea7bf27e6ffa0d9078c",
        "df9b0540b6ce4938896ceef4e8cd5e8e",
        "e0bb5363438f41d6b9d007eb3d4f08de",
        "17042a39879b4f5180cf514f6997a6e1",
        "bfbec69e163a4f3fb2f925f5baf06739",
        "8a6b4c50ea814941872686e2894e6829",
        "048813a9ecc04edb828310470ea48e5f",
        "b6df9a5a5327477bac27c2d461ed9907",
        "c2554a288829496498e89ce4c2a4fcec",
        "fe76b8937f68457ea5ea9c3aa73878f1",
        "2745a6b643e246a78e4df4cdd962980b",
        "7abed13611e74d10a236c7082c9db046",
        "8a3aaeb03df9476fbdcb9a4225845083",
        "41ae6dcbf7c34b69baa8fcb9e009b697",
        "052467a9a88e44189877b097863a5cf8",
        "5d8bd035905943c497f876aeb74400bd",
        "e2c27d2877f342b8bf69e94ba79625bb",
        "37830e28b5184618903bf4180658da7a",
        "8fcb6b7ddd074ecabd091db3d200266e",
        "789fe4f2bcd04943a8e16e6097ccbd1c",
        "3e0d59e38a404710a31611b2a9ed6324",
        "0fb6711619784ab38b188014f6f49232",
        "7702ca95018349a098d512e16f18bade",
        "84bcc335b73242d3b115462208ce2469",
        "02a7f206a8684fedb198af978edcd514",
        "db7b19c81ad8451d9c6d4d92a3679650",
        "d8885e9391c94a8c87647f048450e83b",
        "0792bc5e75594f369909ee9b4eb1bf41",
        "f0821e7ddcd04c8db7af3ee55c9ffd89",
        "449e0f51ff73477da9d2fd339868c1c6",
        "aa992f3f3dea43d1923f2fc5ed77ec56",
        "02425a12a31e442b823296fccee7f9bc",
        "6062833617b94c3686350f47d149ccc8",
        "b9da9125ef03474f825fb94d60b5dc6d",
        "f4a9a07b5f7041f898a56fc225e7dea2",
        "3c757e4f1fca4fe1aaa2d3c38d6427ab",
        "d92f5219f37743d3b263178f4ed1ee68",
        "be9b721b5cfd4c859bafccfccb919038",
        "a898bf783c9946a9908656ec36812393",
        "63b765ed5b4e4f67870b33d4040d0cc2",
        "acd9d09f86664629b877208515481aa3",
        "3743553e350d49d2bae82b560d9e26b8",
        "768fba2a0bf34fe3a996889330a39e51",
        "841892d889654204b5d77f99adfc5e4e",
        "611eccdef1984c5dace0bd3505685c40",
        "966386fa8eb643a19a634944abfae97f",
        "b230964f9b554c8fa3eff84d09ce7be3",
        "d2decf5c4b4f4b79b22f7169cd366dca",
        "44ea500943f842b19173f5cc9604aa7c",
        "5264e81a98744b11ab00cdf7d16f2dd5",
        "9c3abbf8929846ae86c1d3a9528621f4",
        "ef1e7ae8b9b049f2b249fc7be4b40db4",
        "0a87ce4c6ff741e5b67abb365340329e",
        "612c37c2abc342d8af489dffc1b41ddf",
        "0cc979f3fa8d4fe69b8530301c0497ed",
        "d432db5e45d84e6a982d3507fd86d311",
        "fe8e71af81ae42d29a31b06d20f37b79",
        "78747c9d66bb451e8e53505dbc2c21ae",
        "b44a67a00e404220a3eec6d6519e6b26",
        "d3c829c5b4ae4763a65017f4704992f1",
        "826c537f075243b1b9a847378ae51c85",
        "256f14096dea48199514a56e3496f048",
        "eb3a580ffdf64c709ca2f09ab57dd696",
        "e71756e511dc4338b1acb37e2a1ddfd4",
        "4259208d122345e8a8695a355fc80c92",
        "06b47f47cded4da7a0db5c7c817164cb",
        "54d2e6ebaf7d4470bcf646e3f68c37ea",
        "1c8bebb6cc464c55961aa9dc0eed0e17",
        "1d5cfb9931e542c285cb2dcbb840a044",
        "7e50ab53b7064cb6bcd4f5e936e63454",
        "52b1d3a1e1ca459d9145b91124311b31",
        "98991622baa940deaf94c9abd6db8a6f",
        "5432463edf1441cb9bb282b0779be939",
        "139a5a42dfd34218ba11091c502f635f",
        "c0bb2387f1134c488de7c6ed13592556",
        "bead7904063d4c9bb519663bec81cbd4",
        "178809ba692443ac87be8047b88d632b",
        "be6db83d03f0442c949f03fbe9ff83be",
        "666538f4c02048c79f5611410f55ffc9",
        "114956ef06f54eec8a613ab6ea5997bc",
        "0f565cbbc7a84f8db31bb624f27ff4d9",
        "663f901e99144fa5b3c62cbdc7ae0814",
        "f519055181b040099e722cb1478a50c4",
        "098b311635da4062a5a33c86db83b4d1",
        "cefd5747153348939bf062461558dc7b",
        "0333419b821248aca68b26afd91d8805",
        "41c216863a8d48a5b24995c020270519",
        "02ed823c07ae434aafce133923dd8f01",
        "5c184d278af848cebe9193943cd085d0",
        "b5713efbd7f4425e8a60fe162279963b",
        "74ddefeab09b4891a59ade961574fa93",
        "608967cacbb5475395bb9f433b486e71",
        "5b7f4ec37d244f1db4194700ed3f9546",
        "c4af17278a5143ba937cc3bd6736a72f",
        "105d20ffa2c34f2b8d6e4705666d2c95",
        "823c48a620c24e808297b710a4f37726",
        "28916f4ae13c456987c1acae6a761a08",
        "6b382685f2404b309db3bb756bc4d881",
        "e39c525b5b2f49b8aaf0f083e4bfb54f",
        "ee90507a2f8e4b18951189ba2ba528ca",
        "db6c9d97cc74463faf2398c2bc92b802",
        "dfda5a294cf1443aa3ceafb9fa2b233c",
        "279d88fbb6214af98902b9549f04520f",
        "d1987f6b2f4c41fb9f6516c5c488b01c",
        "9b1bb8025cb541ea96c09e586d6a3f6f",
        "29a4d4b1082a4315919a1e498ca19442",
        "3a9275a220134957ad4898852422323b",
        "59dc5aaec1da4173b2e192455d9a69e2",
        "a2c2a83c54844e278695cb8c8d9251a7",
        "180e3e5768cb4da6b39b79694e0eea25",
        "e7a63fb7f8fa4b238863c7bb391779f5",
        "615c7a56a606431680b5e2fa5e5dc7d4",
        "73caa8f7abad4c2e831485a49b060652",
        "c1f0cb2aa9cb48b5a42646f63c775416",
        "4ea44e754ce6421bbbe14b76373ea421",
        "b5e8c6b061a24c8c96543943ea6fabb2",
        "9641f8cb65024794a19aeaf76782092a",
        "5f990c677b0640528d784fec57cd2937"
      ]
    }
  ],
  "decisions": [
    {
      "choice": "Seedance 이미지가 둘 이상이면 KT 공용 보관함에 올린다",
      "why": "KT 의 Seedance 화면은 PC 이미지를 한 장만 받는다. 그림이 KT 에 남고 다른 사람에게 보일 수 있음을 알린 뒤 Jay 가 '여러 장 되게 해야 된다'고 정했다",
      "alternative": "한 장으로 둔다",
      "revisit": "KT 가 PC 이미지를 여러 장 받으면"
    },
    {
      "choice": "둘 이상이면 모든 이미지를 보관함으로 넣고 PC 칸과 섞지 않는다",
      "why": "번호가 카드의 차례와 같아진다",
      "alternative": "첫 장만 PC 칸에 넣는다",
      "revisit": "없음"
    },
    {
      "choice": "검수 방식은 KT 화면의 기본값 Skip 을 그대로 쓴다",
      "why": "사람이 KT 화면에서 올릴 때와 같다",
      "alternative": "검수를 켠다",
      "revisit": "KT 가 기본값을 바꾸면"
    },
    {
      "choice": "실제 올리기는 Jay 가 시험 그림을 허락한 뒤 확인한다",
      "why": "공용 보관함에 남는다. 응답이 예상과 다르면 누르지 않고 멈춘다",
      "alternative": "합치기 전에 올려 본다",
      "revisit": "Jay 가 답하면"
    },
    {
      "choice": "보관함의 그림을 지우거나 숨기는 기능은 만들지 않는다",
      "why": "요청에 없고 다른 요청이 쓰는 그림일 수 있다",
      "alternative": "생성 뒤 숨긴다",
      "revisit": "Jay 가 요청하면"
    }
  ],
  "evidence": {
    "design_sessions": [
      {
        "host": "claude",
        "session": "46356923-b93c-41d7-8cae-e4f4ac5ae43a"
      },
      {
        "host": "codex",
        "session": "01a29ba1-5e69-7893-9a53-3f5ebcc8e120"
      }
    ],
    "consensus": [
      {
        "host": "codex",
        "session": "01a29ba1-5e69-7893-9a53-3f5ebcc8e120",
        "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/22/rollout-2026-12-22T11-42-54-01a29ba1-5e69-7893-9a53-3f5ebcc8e120.jsonl"
      },
      {
        "host": "claude",
        "session": "7a185a30-b2ce-4fde-9cd4-c74870fd401d",
        "transcript": "C:/Users/FX-PC06/.claude/projects/C--Users-FX-PC06-AppData-Local-Temp-claude-ee6837cddcdd404e-46356923-b93c-41d7-8cae-e4f4ac5ae43a-scratchpad-resolve-read/7a185a30-b2ce-4fde-9cd4-c74870fd401d.jsonl"
      }
    ],
    "target": {
      "kind": "revision",
      "revision": "4161248798f7c362e00105446698827d95930181"
    },
    "review": {
      "host": "codex",
      "session": "01a2a5d1-3cd2-7640-ad0e-afb70bf2300b",
      "transcript": "C:/Users/FX-PC06/.codex/sessions/2026/12/24/rollout-2026-12-24T11-11-23-01a2a5d1-3cd2-7640-ad0e-afb70bf2300b.jsonl"
    }
  }
}
```
