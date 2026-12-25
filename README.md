# Karaoke Key Template

自分が歌いやすいキーと音域を記録するための、個人用カラオケキー管理Webアプリのテンプレートです。Webアプリに加えて、ローカルPCで動かす原曲音域の解析ワーカーも含みます。

> これは個人利用を前提にしたテンプレートです。初期データはサンプル曲だけが入っています。自分の曲・キー・ステータスは、デプロイ後にアプリから登録してください。

## できること

- 楽曲の追加・編集・削除
- 曲名・アーティスト名・読み仮名による検索
- 五十音、ステータス、アーティストによる絞り込み
- 曲ごとのキー設定、オク下設定、メモ、参考歌唱URLの記録
- 「歌える」「微妙」「分からん」のステータス管理
- JSONによる一括インポート
- 原曲の最低音・最高音の記録
- 自分の音域に合うかどうかの判定と推奨キーの表示
- マイ音域の集計・分析
- 曲ガチャ
- Firebase Firestoreを使ったクラウド同期
- 音域が未登録の曲に対する解析リクエストと、ローカルPCでの自動解析

## 構成

```text
.
├── index.html              # Webアプリ本体
├── css/                    # スタイル
├── js/                     # 画面、状態管理、保存、音域計算
├── data/initialSongs.js    # サンプル初期データ
├── api/request-range.js    # 音域解析リクエスト受付API
├── analyzer/               # ローカルPCで動かす音域解析ワーカー
├── firestore.rules         # Firestoreセキュリティルール例
├── tests/                  # 回帰テスト
└── vercel.json             # Vercel設定
```

Webアプリはビルドツールを使わず、HTML、Tailwind CSS CDN、Vanilla JavaScript（ES Modules）で構成しています。データはブラウザのIndexedDBに保存し、Firebaseを設定した場合はFirestoreとも同期します。

## セットアップ

### 1. Firebaseプロジェクトを作る

1. Firebaseコンソールでプロジェクトを作成する
2. Authenticationで「匿名」ログインを有効にする
3. Firestore Databaseを作成する
4. Webアプリを追加し、表示されるFirebase設定を `js/config.js` のプレースホルダへ置き換える
5. `firestore.rules` の `YOUR_OWNER_UID` を自分のUIDに置き換えて、Firestoreのルールへ反映する

FirebaseのWeb APIキーはブラウザに配信される識別子であり、それ自体でアクセス制御はできません。実際の保護はFirestoreのセキュリティルールと、Google Cloud側のAPIキー制限で行ってください。

現在のアプリは匿名認証を使う個人用構成です。ルール例では、曲データの読み書きを所有者UIDだけに制限し、解析リクエストは作成だけを許可しています。複数端末で使う場合は、匿名UIDが端末ごとに変わる点に注意してください。本格的に共有する場合は、Googleログインなどへ認証方式を変更してください。

Firebaseを使わない場合は、`js/config.js` の `apiKey` を `YOUR_API_KEY` のままにすると、IndexedDBのみで利用できます。その場合、クラウド同期と解析リクエストは使えません。

### 2. ローカルで動かす

```bash
python -m http.server 3000
```

ブラウザで `http://localhost:3000` を開きます。

### 3. Vercelへデプロイする

このリポジトリをVercelへインポートしてください。ビルドコマンドは不要です。

解析リクエストAPIを使う場合は、Vercelの環境変数へ次を設定します。

```text
FIREBASE_API_KEY=あなたのFirebase Web APIキー
FIREBASE_PROJECT_ID=あなたのFirebaseプロジェクトID
```

`.env.example` も参照してください。`analyzer/` は `.vercelignore` によりデプロイ対象から除外されます。

## テスト

```bash
node --test tests/regressions.test.js
```

## 音域解析ワーカー

解析はクラウドではなく、自分のPCで実行します。

```text
Webアプリ / POST /api/request-range
        ↓ Firestore: analysis_requests
analyzer/worker.py
        ↓ 音源取得 → ボーカル分離 → ピッチ解析
Firestore: appData/karaoke の曲データへ音域を反映
```

### 必要なもの

- Python 3.10以降を推奨
- ffmpeg
- Firebaseサービスアカウント鍵
- [openvpi/SOME](https://github.com/openvpi/SOME) 本体と学習済みモデル
- 任意: RMVPEモデル（精度補助）

モデルファイルとサービスアカウント鍵は、このリポジトリには含まれていません。

### インストール

```powershell
cd analyzer
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

macOS / Linuxでは、仮想環境の有効化コマンドを環境に合わせて読み替えてください。

### SOMEを配置する

```bash
git clone https://github.com/openvpi/SOME.git analyzer/some_repo
pip install -r analyzer/some_repo/requirements.txt
```

SOMEのReleasesから学習済みモデルをダウンロードし、チェックポイント（`.ckpt`）と同梱の `config.yaml` を次の場所へ置きます。

```text
analyzer/models/some/
├── config.yaml
└── *.ckpt
```

ボーカル分離モデルの `Kim_Vocal_2.onnx` は、`audio-separator` が初回実行時に `analyzer/models/` へ取得します。

RMVPEを使う場合は、モデルを次の場所へ置きます。置かなくても動作しますが、精度が変わる場合があります。

```text
analyzer/models/rmvpe/rmvpe.pt
```

### Firebaseサービスアカウント鍵を配置する

Firebaseコンソールの「プロジェクトの設定 → サービス アカウント」から秘密鍵を生成し、次の場所へ置きます。

```text
analyzer/serviceAccountKey.json
```

このファイルは `.gitignore` 済みです。絶対にコミットしたり、公開したりしないでください。環境変数 `GOOGLE_APPLICATION_CREDENTIALS` や `FIREBASE_SERVICE_ACCOUNT_JSON` でも指定できます。

### ワーカーを実行する

```powershell
cd analyzer
python worker.py --once   # 未処理リクエストを1回だけ処理
python worker.py          # 常駐して定期的に確認
```

Windowsでは `.\start_worker.ps1` も使えます。

曲名を指定して単体で解析することもできます。

```powershell
python add_song.py "曲名" --artist "アーティスト名"
python add_song.py "曲名" --artist "アーティスト名" --save
```

`--save` を付けると、結果を `data/initialSongs.js` へ書き込みます。

## 解析リクエストAPI

```bash
curl -X POST "https://あなたのドメイン/api/request-range" \
  -H "Content-Type: application/json" \
  -d '{"title":"曲名","artist":"アーティスト名","vocalType":"auto"}'
```

- `title` は必須、200文字まで
- `artist` は任意、200文字まで
- `youtubeUrl` は任意。YouTubeのURLだけを受け付けます
- `vocalType` は `auto` / `human` / `vocaloid`
- 同じ曲の待機中リクエストがある場合は重複登録しません
- 待機中リクエストが50件に達すると `429` を返します

このエンドポイント自体には利用者認証がありません。公開URLで運用する場合は、Firestoreルール、APIキー制限、必要に応じてレート制限や共有シークレットを追加してください。

## 注意

- 音域データには、調査で確認した値と解析による推定値が含まれます。推定値は目安です。
- 音源の取得・解析は、権利者の権利と各サービスの利用規約を守って行ってください。取得した音源を再配布するためのものではありません。
- 解析精度は音源、ボーカル分離、モデルによって変わります。結果は必要に応じて手動で修正してください。
- 外部モデルやライブラリのライセンスは `THIRD_PARTY_NOTICES.md` を参照してください。

## ライセンス

MIT License（`LICENSE` を参照）。外部モデルや依存ライブラリには、それぞれのライセンスが適用されます。
