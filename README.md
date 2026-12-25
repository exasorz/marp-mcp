# marp-mcp

Marp 形式の Markdown から、外部リソースを必要としない HTML スライドを生成する stdio MCP サーバーです。Node.js 20 以降と npm が必要です。Docker やブラウザーのインストールは不要です。

## MCP クライアントへの登録

クライアントの設定ファイルに次の `mcpServers` を追加します。`MARP_OUTPUT_DIR` はクライアントからアクセス可能な絶対パスに変更してください。

```json
{
  "mcpServers": {
    "marp": {
      "command": "npx",
      "args": ["-y", "github:exasorz/marp-mcp"],
      "env": {
        "MARP_OUTPUT_DIR": "/absolute/path/to/slides",
        "MARP_DEFAULT_THEME": "default",
        "MARP_BASE_URL": "http://localhost:8080/slides"
      }
    }
  }
}
```

Windows では `MARP_OUTPUT_DIR` の例は `C:\slides` です（JSON では `C:\\slides`）。`MARP_BASE_URL` は任意のため、不要な場合は項目を削除してください。このサーバーは HTTP 配信を行いません。URL を使用するには、別途そのディレクトリを Web サーバーで配信してください。

## 環境変数

| 変数 | 説明 |
| --- | --- |
| `MARP_OUTPUT_DIR` | HTML の保存先。未設定時はプロセスの作業ディレクトリを基準とする `./output`。存在しなければ作成します。 |
| `MARP_BASE_URL` | 任意の公開先 HTTP(S) URL。設定時はファイル名を連結して応答します。クエリ・フラグメント・認証情報は指定できません。 |
| `MARP_DEFAULT_THEME` | デフォルトテーマ。`default`、`gaia`、`uncover` のいずれか。未設定時は `default`。 |

## ツール

`create_marp_slide` は次の引数を受け取ります。

- `markdown`（必須）: Marp 形式の Markdown。フロントマターがない場合は `marp: true` を追加します。既存のフロントマターは保持し、`marp` を `true` に設定します。
- `filename`（任意）: 拡張子なしまたは `.html` 付きの出力名。未指定時は一意な名前を生成します。パス区切りなどは無害化され、既存ファイルは上書きされます。
- `theme`（任意）: `default`、`gaia`、`uncover`。指定した値は `MARP_DEFAULT_THEME` を上書きし、いずれの場合も Markdown 内のテーマより優先します。

成功時は保存先の絶対パスと、設定されていれば URL を返します。外部画像・外部 CSS・スクリプトなど、単独 HTML の条件を満たさない入力はエラーになります。通常のリンクと PNG/JPEG/GIF/WebP/AVIF の data URI 画像は使用できます。組み込み `default`・`gaia`・`uncover` テーマのオフライン出力を検証し、外部参照を含むテーマや任意のスクリプトを拒否します。Gaia の外部フォント読み込みは除去するため、表示にはローカルの代替フォントが使われます。スライドは `bare` テンプレートで生成され、Bespoke のナビゲーション機能は含みません。HTML タグを許可するため、信頼できる入力だけを使用してください。生成された HTML を公開する場合は、別途公開先の安全性を確認してください。

## 開発

```bash
npm install
npm test
```

`prepare` により GitHub からの取得時にも TypeScript をコンパイルします。`dist/index.js` と `dist/validate.js` は Git で管理するため、ソースを変更した場合は `npm run build` で更新してください。
