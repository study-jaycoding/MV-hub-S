"""그래프 노트 주인 — 노트 라우터·첫 uid 학습 합치기·서버 이름 반영이 같이 쓰는 한 곳.

repo 밖에 둔다: repo 안에서 repo 패키지(get_my_uid)를 부르면 identity → asset_graph_notes 와 import 순환이 된다.
"""

from .. import active_account, config, repo


def owner_for(key):
    return repo.get_my_uid() or active_account.active_uid() or (f'acct:{key}' if key else config.DEFAULT_WORKER_ID)
