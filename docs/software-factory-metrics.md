# Software Factory 計測

リリース／障害の観測記録を入力にして集計する。GitHub、OpenAI API、ネットワーク、認証情報は不要。値が取得できなかったときは、推定のゼロではなく `null` を使う。

```bash
python3 scripts/factory-metrics.py evidence.json
python3 scripts/factory-metrics.py evidence.json --format markdown
python3 -m unittest discover -s tests -p test_factory_metrics.py
```

## 入力

時刻はタイムゾーン付き ISO 8601。以下は形式を示す**架空の例**であり、本番での観測結果ではない。

```json
{
  "window_start": "2026-12-01T00:00:00Z",
  "window_end": "2026-12-08T00:00:00Z",
  "deployment_coverage_complete": false,
  "deployments": [
    {
      "id": "deploy-example",
      "kind": "change",
      "requested_at": "2026-12-02T12:00:00Z",
      "deployed_at": "2026-12-02T12:20:00Z",
      "human_interventions": null
    }
  ],
  "incidents": [
    {
      "id": "incident-example",
      "impact_started_at": null,
      "detected_at": "2026-12-02T12:22:00Z",
      "restored_at": "2026-12-02T12:29:00Z",
      "human_interventions": 0,
      "autonomous": true
    }
  ]
}
```

- `id` は各リスト内で一意。複数の証跡が同じ公開や障害を示す場合は重複させない。
- `deployed_at` は、本番公開を確認した実時刻。`kind` は通常変更なら `change`、ロールバックであれば `rollback`。失敗したデプロイ開始は公開として数えない。
- `requested_at` は自然言語の依頼受理、または依存更新 PR を処理対象にした時刻。PR の作成時刻で機械的に代用せず、観測できなければ `null`。
- `detected_at` と `restored_at` は失敗と復旧を確認した時刻。障害発生時刻がわからない場合は `impact_started_at: null`。
- `human_interventions` は依頼入力を除く、作業を進めるための人による追加修正、承認、復旧操作の件数。GitHub のイベントに見えないため、記録なしをゼロ扱いしない。
- `autonomous: true` は復旧確認済みかつ人手ゼロと明示できる場合だけ。単に自動の成功ログが見つかった場合は `null`。
- `deployment_coverage_complete` は対象期間の本番公開をすべて観測したと確認できた場合だけ `true`。サンプルや欠損がある期間の頻度は `null` とし、観測できた件数だけ示す。

## 集計の読み方

期間は開始を含み、終了を含まない。リードタイムは依頼から公開までの中央値で、通常変更だけが対象。デプロイ頻度は実際のロールバックも含む日当たり件数を示し、内訳も別に出す。

障害は検知時刻で対象期間を割り当てる。検知時間は影響開始から検知まで、復旧時間は検知から復旧までの中央値。期末時点の未復旧、時刻なし、判定不能は既知サンプルに混ぜない。復旧時刻が期間外であれば、その期間の復旧サンプルには入れない。

人手の件数は公開と障害で別集計し、二重計上を避けるため足し合わせない。自律解決率は復旧済み・人手有無を判定できた障害だけを分母にし、未判定件数と期末未復旧件数を併記する。

## GitHub Actions の公開証跡を使う

Actions の本番リリースからダウンロードした `pages-release-evidence-*` 内の `pages-events.ndjson` を追加の入力にできる。複数回を指定する場合はオプションを繰り返す。同じ記録の再読込による二重計上はしない。

```bash
python3 scripts/factory-metrics.py evidence.json \
  --release-events run-1/pages-events.ndjson \
  --release-events run-2/pages-events.ndjson \
  --format markdown
```

`published` は Pages ブランチ更新のみで、本番公開には数えない。同じ実行・試行の `production_verified` または `recovered` によりライブ応答が確認されたものだけを数える。`detected` はリリース検証失敗の検知時刻として扱うが、利用者への影響開始時刻は推定しない。入力 JSON のレコード ID を `pages-<Pages SHA>` または `pages-run-<run_id>-<run_attempt>` にすると、同じ公開・障害に依頼時刻や人手回数を追記できる。証跡と矛盾する時刻や種別は集計せずエラーにする。
