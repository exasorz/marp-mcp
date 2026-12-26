# marp-mcp

Generate standalone HTML slides from Marp Markdown using a stdio MCP server. Requires Node.js 20 or later and npm. Docker and a browser installation are not required.

## Configure an MCP client

Add this `mcpServers` entry to your client's configuration. Set `MARP_OUTPUT_DIR` to an absolute path accessible to the client.

```json
{
  "mcpServers": {
    "marp": {
      "command": "npx",
      "args": ["-y", "github:exasorz/marp-mcp"],
      "env": {
        "MARP_OUTPUT_DIR": "/absolute/path/to/slides",
        "MARP_DEFAULT_THEME": "default",
        "MARP_BASE_URI": "http://localhost:8080/slides"
      }
    }
  }
}
```

On Windows, an example `MARP_OUTPUT_DIR` is `C:\\slides` in JSON. `MARP_BASE_URI` is optional; when omitted, the server returns root-relative public paths such as `/GUID/slide.html`. Set it to an HTTP(S) URL (for example `http://localhost:8080/slides`), an absolute local path (for example `C:\\published\\slides` in JSON), or an absolute UNC path (for example `\\\\server\\share\\slides` in JSON). The server only constructs public paths: it does not copy files or provide HTTP hosting. Configure the mapping or HTTP server separately so the agent can read the Markdown. The old `MARP_BASE_URL` variable is no longer used.

## Environment variables

| Variable | Description |
| --- | --- |
| `MARP_OUTPUT_DIR` | Directory for generated HTML. Defaults to `./output`, resolved relative to the process working directory. The directory is created if it does not exist. |
| `MARP_BASE_URI` | Optional public HTTP(S) URL, absolute local directory, or UNC directory. The GUID and filename are appended. When unset, public paths are root-relative (for example, `/GUID/slide.html`) rather than filesystem paths. URL query strings, fragments, and credentials are not allowed. |
| `MARP_DEFAULT_THEME` | Default theme: a built-in theme or a custom theme registered with `MARP_THEME_DIR`. Defaults to `default`. |
| `MARP_THEME_DIR` | Optional directory of custom Marp theme `.css` files. Relative paths are resolved against the process working directory. |

## Custom themes

`default`, `gaia`, and `uncover` are built into Marp Core. To add themes, place CSS files directly in a directory and set `MARP_THEME_DIR` in the MCP server environment. For example, set it to `C:\\marp-themes` in JSON and put this CSS in that directory:

```css
/* @theme corporate */
section { background: #f5f7fa; color: #123456; }
h1 { color: #0067b8; }
```

Specify `corporate` as the tool's `theme`, or set `MARP_DEFAULT_THEME` to `corporate`. The server loads files at startup; restart it after changes. Each `.css` file must be a regular file of at most 1 MiB, with exactly one unique `@theme` name (letters, digits, underscores and hyphens, starting with a letter). Built-in names cannot be reused. Invalid directories, duplicate names, invalid CSS, and unregistered defaults prevent startup. Removed themes must be registered again to revise slides that use them, or an explicit replacement theme must be selected.

Theme CSS and final HTML are checked under the existing offline policy: external resources, imports other than Marp Core's built-in `@import 'default'`, scripts, and unsupported CSS constructs are rejected. Use trusted, locally managed theme files; this validation is not a sandbox.

## Tools

`create_marp_slide` creates a slide, and `revise_marp_slide` updates one. Both accept:

- `filename` (required): Output filename, with or without `.html`. Path separators and unsafe characters are sanitized.
- `markdown` (required): Full Marp Markdown. The saved Markdown is the original input; the conversion inserts or updates `marp: true` as necessary.
- `theme` (optional): `default`, `gaia`, `uncover`, or a custom theme registered with `MARP_THEME_DIR`. On creation, it defaults to `MARP_DEFAULT_THEME`; on revision, it overrides the saved theme, then falls back to `MARP_DEFAULT_THEME` for older slides without metadata. The default is `default`.
- `workDir` (required only for revision): Root-relative path `/GUID` returned by the creation tool. Bare GUIDs are also accepted for compatibility.

Creation writes the HTML, Markdown, and internal metadata to a new GUID folder. Both tools return `workDir`, `htmlPath`, and `markdownPath`; the latter two are public paths resolved using `MARP_BASE_URI`. Without `MARP_BASE_URI`, they are root-relative paths such as `/GUID/slide.html` and do not expose the server's filesystem location. To revise, the agent reads `markdownPath`, edits the Markdown, and sends the full revised text with the same `workDir`. A changed filename renames the pair and removes the old files after success. Unexpected name collisions are rejected. Existing folders without metadata can be revised if they contain exactly one matching HTML/Markdown pair. Conversion and validation occur before replacement; on failure, the server attempts to restore the previous files. Multiple files cannot be replaced atomically, and a crash or failed rollback may require manual recovery from the backup path reported in the error.
 If creation fails after the work directory can be created, the input Markdown is saved and the error response includes `workDir` and `markdownPath`; use them to correct the Markdown with `revise_marp_slide`. If revision fails, the existing slide remains unchanged and the attempted Markdown is saved separately in the same work directory. Invalid tool arguments, an invalid work directory, or storage failures can prevent saving; the error reports when that happens. On failure, the MCP response includes the reason and a suggested fix. It also returns `code`, `reason`, and `details`—for example, the rejected CSS value or attribute—in `structuredContent` for programmatic diagnostics. Markdown and HTML images follow the imgproxy policy described below; external CSS and scripts are rejected. Ordinary links are allowed. Output from the built-in `default`, `gaia`, and `uncover` themes is validated; themes with external resources and user-provided scripts are rejected. Gaia's external font import is removed, so a local fallback font is used. Slides use the `bare` template and do not include Bespoke navigation. HTML is enabled: only process Markdown from sources you trust. Review the destination's security separately before publishing generated files.

### Image conversion tool

`convert_image` accepts an HTTP(S) image `source`, integer `width` and `height` in pixels (1–4096, with a combined output limit of 64 megapixels), and an optional `resizeType`: `fit` (default, preserves aspect ratio) or `force` (uses both dimensions). Images are enlarged when needed. It requires `MARP_ENABLE_IMAGES=true` and imgproxy. The successful response contains only the raw Base64 string (no data-URI prefix). Base64 input and local files are not supported. The returned Base64 can be consumed by the agent; slide Markdown accepts HTTP(S) image sources only.

### Images

Set `MARP_ENABLE_IMAGES=true` to enable HTTP(S) images in Markdown, Marp backgrounds, and HTML, for example `<img src="https://example.com/image.png" alt="alt text" width="300" height="200">`. Relative paths, local paths, data URIs, and URLs with credentials are not supported. All image URLs are fetched through a separately operated [imgproxy](https://imgproxy.net/); the server never fetches images directly. When the flag is `false` or unset, images are omitted and slide generation continues with warnings. The original Markdown is preserved.

| Variable | Description |
| --- | --- |
| `MARP_ENABLE_IMAGES` | Exactly `true` to enable images; `false` or unset disables them. Other values are invalid. |
| `MARP_IMAGE_PROXY_URI` | Required when images are enabled; HTTP(S) imgproxy base URI, optionally with a path prefix. |
| `MARP_IMAGE_PROXY_KEY` | Hex-encoded imgproxy signing key matching `IMGPROXY_KEY`. |
| `MARP_IMAGE_PROXY_SALT` | Hex-encoded imgproxy signing salt matching `IMGPROXY_SALT`. |

When enabled, startup validates the proxy configuration and checks `GET /health`. Proxy requests use HMAC-SHA256 signatures, a 30-second timeout, a 10 MiB per-image limit, and a 20 MiB total limit. Proxy redirects are rejected; imgproxy converts images to PNG. Failed fetches omit the image and produce a warning. CSS image URLs and HTML `srcset` are not supported.

**Security:** Signing does not limit image destinations or redirects. Restrict imgproxy's network access and protect its logs; signed paths contain the source URL in reversible Base64. Use HTTPS or a trusted private channel. The proxy is deployed and operated separately.

## Development

```bash
npm install
npm test
```

The `prepare` script compiles TypeScript after GitHub installation. `dist/index.js` and `dist/validate.js` are tracked in Git; run `npm run build` after changing their corresponding source files.

---

# marp-mcp（日本語）

Marp 形式の Markdown から、単独で表示できる HTML スライドを生成する stdio MCP サーバーです。Node.js 20 以降と npm が必要です。Docker やブラウザーのインストールは不要です。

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
        "MARP_BASE_URI": "http://localhost:8080/slides"
      }
    }
  }
}
```

Windows の場合、JSON 内の `MARP_OUTPUT_DIR` は `C:\\slides` のように指定します。`MARP_BASE_URI` は任意で、未指定時は `/GUID/slide.html` のようなルート起点の公開パスを返します。HTTP(S) URL（例: `http://localhost:8080/slides`）、絶対ローカルパス（JSON 例: `C:\\published\\slides`）、UNC パス（JSON 例: `\\\\server\\share\\slides`）を設定できます。この設定は公開パスの組み立てのみを行い、ファイルのコピーや HTTP 配信は行いません。エージェントが Markdown を読めるよう、パスマッピングや Web サーバーを別途設定してください。旧変数 `MARP_BASE_URL` は使用しません。

## 環境変数

| 変数 | 説明 |
| --- | --- |
| `MARP_OUTPUT_DIR` | HTML の保存先。未設定時はプロセスの作業ディレクトリを基準とする `./output` です。存在しない場合は作成します。 |
| `MARP_BASE_URI` | 任意の公開先 HTTP(S) URL、絶対ローカルディレクトリ、または UNC ディレクトリ。GUID とファイル名を連結します。未設定時はファイルシステムパスではなく、`/GUID/slide.html` のようなルート起点の公開パスを返します。URL のクエリ、フラグメント、認証情報は指定できません。 |
| `MARP_DEFAULT_THEME` | デフォルトテーマ。組み込みテーマまたは `MARP_THEME_DIR` で登録した名前を指定します。未設定時は `default` です。 |
| `MARP_THEME_DIR` | カスタムテーマの `.css` ファイルを置くフォルダ。省略可能。相対パスはプロセスの作業ディレクトリを基準に解決します。 |

## カスタムテーマ

`default`、`gaia`、`uncover` は Marp Core の組み込みテーマです。独自テーマはフォルダ直下に CSS ファイルを置き、MCP サーバーの環境変数 `MARP_THEME_DIR` でそのフォルダを指定します。例えば、JSON で `C:\\marp-themes` を指定し、以下の CSS を配置します。

```css
/* @theme corporate */
section { background: #f5f7fa; color: #123456; }
h1 { color: #0067b8; }
```

ツールの `theme` または `MARP_DEFAULT_THEME` に `corporate` を指定できます。起動時に読み込むため、追加・変更後はサーバーを再起動してください。各 `.css` は 1 MiB 以下の通常ファイルで、重複しない `@theme` 名を1つ記載します。名前は英字で始まり、英数字、`_`、`-` を使用できます。組み込み名との重複、不正な CSS やフォルダ、未登録のデフォルトテーマは起動エラーになります。登録を削除したテーマのスライドを修正するには、再登録するか別のテーマを明示します。

テーマ CSS と生成後の HTML は既存のオフライン検証に従い、外部リソース、Marp Core 組み込みの `@import 'default'` 以外のインポート、スクリプト、未対応の CSS 構文は拒否します。検証はサンドボックスではないため、信頼できるローカルのテーマを使用してください。

## ツール

`create_marp_slide` はスライドを新規作成し、`revise_marp_slide` は既存のスライドを修正します。どちらも次の引数を受け取ります。

- `filename`（必須）: `.html` の有無を問わない出力ファイル名です。パス区切り文字などは無害化されます。
- `markdown`（必須）: Marp 形式の Markdown 全文です。保存する Markdown は入力をそのまま保持し、変換時には必要に応じて `marp: true` を設定します。
- `theme`（任意）: `default`、`gaia`、`uncover`、または `MARP_THEME_DIR` で登録した名前。生成時は `MARP_DEFAULT_THEME`、修正時は保存されたテーマがデフォルトになります。メタデータがない旧形式では環境変数を使い、未設定の場合は `default` です。
- `workDir`（修正時のみ必須）: 作成ツールが返した `/GUID` 形式のパスです。互換性のため GUID のみも指定できます。

作成時は GUID フォルダに HTML、Markdown、内部メタデータを保存します。両ツールは `workDir`、`htmlPath`、`markdownPath` を返し、後者2つは `MARP_BASE_URI` に基づく公開パスです。`MARP_BASE_URI` が未設定の場合は `/GUID/slide.html` のようなルート起点の絶対パスを返し、サーバー内部のファイルシステムパスは公開しません。修正するには、エージェントが `markdownPath` を読み取って編集し、同じ `workDir` と修正版 Markdown 全文を渡します。ファイル名を変更した場合は、更新成功後に旧ファイルを削除します。予期しない同名ファイルとの衝突は拒否します。メタデータがない既存フォルダも、同名の HTML・Markdown が1組だけ存在すれば修正できます。変換と検証を済ませてから差し替え、失敗時は旧ファイルの復元を試みます。複数ファイルを同時に原子的に置換することはできず、強制終了や復元失敗時はエラーに表示されるバックアップの手動復旧が必要な場合があります。
作業フォルダを作成できた後に生成が失敗した場合は入力 Markdown を保存し、エラー応答に `workDir` と `markdownPath` を返します。その Markdown を修正し、`revise_marp_slide` で再生成できます。修正に失敗した場合は既存スライドを保持し、修正しようとした Markdown を同じ作業フォルダに別ファイルとして保存します。不正な引数、無効な作業フォルダ、ストレージ障害などでは保存できない場合があり、その場合はエラーで通知します。失敗時は MCP 応答に原因と修正ヒントを含めます。また、呼び出し側で扱えるよう `code`、`reason`、拒否された CSS 値や属性などの `details` を `structuredContent` にも返します。Markdown と HTML の画像は後述の imgproxy のポリシーに従って取得し、外部 CSS とスクリプトなどは拒否します。通常のリンクは利用できます。組み込みの `default`、`gaia`、`uncover` テーマは生成後に検証し、外部リソースを含むテーマや利用者指定のスクリプトは拒否します。Gaia の外部フォント読み込みは削除されるため、ローカルの代替フォントを使います。`bare` テンプレートで生成するため、Bespoke のナビゲーション機能は含まれません。HTML タグを許可するため、信頼できる入力だけを使用してください。生成したファイルを公開する場合は、公開先の安全性を別途確認してください。

### 画像変換ツール

`convert_image` は HTTP(S) 画像の `source`、ピクセル単位の整数 `width` と `height`（各1〜16384、出力合計は64メガピクセル以下）、任意の `resizeType` を受け取ります。`fit`（デフォルト）は縦横比を維持し、`force` は指定した幅・高さに変形します。必要に応じて拡大します。`MARP_ENABLE_IMAGES=true` と imgproxy が必要です。成功時の応答は PNG の Base64 文字列のみで、data URI プレフィックスは付けません。入力の Base64 とローカルファイルは対象外です。返却された Base64 は呼び出し側で利用できますが、スライドの Markdown では HTTP(S) 画像 URL のみ使用できます。

### 画像

`MARP_ENABLE_IMAGES=true` で Markdown 画像、Marp 背景画像、HTML 画像を有効にします。例えば `<img src="https://example.com/image.png" alt="alt text" width="300" height="200">` のようにサイズを指定できます。HTTP(S) URL のみ対応し、相対パス、ローカルパス、data URI、認証情報を含む URL は使用できません。すべての画像は別途運用する [imgproxy](https://imgproxy.net/) 経由で取得し、直接取得しません。`false` または未設定の場合は画像を省略し、警告を返してスライド生成を続けます。保存する Markdown は変更しません。

| 変数 | 説明 |
| --- | --- |
| `MARP_ENABLE_IMAGES` | 正確に `true` を指定すると画像を有効化します。`false` または未設定は無効です。それ以外の値は不正です。 |
| `MARP_IMAGE_PROXY_URI` | 画像が有効な場合に必須の imgproxy HTTP(S) ベース URI。パスプレフィックスを含められます。 |
| `MARP_IMAGE_PROXY_KEY` | imgproxy の `IMGPROXY_KEY` と同じ16進数の署名鍵。 |
| `MARP_IMAGE_PROXY_SALT` | imgproxy の `IMGPROXY_SALT` と同じ16進数の salt。 |

画像が有効な場合、起動時にプロキシ設定と `GET /health` を確認します。プロキシ要求には HMAC-SHA256 署名を使用し、30秒、画像1枚10 MiB、合計20 MiBに制限します。プロキシのリダイレクトは拒否し、画像は imgproxy で PNG に変換します。取得失敗時は画像を省略して警告を返します。CSS の画像 URL と HTML の `srcset` は使用できません。

**セキュリティ:** 署名だけでは画像の取得先やリダイレクト先を制限できません。imgproxy のネットワークアクセスを制限し、ログを保護してください。署名付きパスには元 URL が復元可能な Base64 で含まれるため、HTTPS または信頼できる閉域通信を利用してください。imgproxy は別途運用します。

## 開発

```bash
npm install
npm test
```

GitHub からのインストール時は `prepare` スクリプトが TypeScript をコンパイルします。`dist/index.js` と `dist/validate.js` は Git 管理対象です。対応するソースを変更した後は `npm run build` で更新してください。
