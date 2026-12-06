<p align="center">
  <img src="apps/web/app/icon.png" alt="Owl-Agent" width="120">
</p>

<h1 align="center">Owl-Agent</h1>

<p align="center">
  <b>AIエージェントを「チーム」として動かす。あなたは判断するだけ。</b>
</p>

<p align="center">
  <a href="https://github.com/riry521/owl-agents/actions/workflows/ci.yml"><img src="https://github.com/riry521/owl-agents/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.17-339933.svg" alt="Node.js 22.17+">
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux-lightgrey.svg" alt="macOS | Linux">
</p>

<p align="center">
  <a href="README.md">English</a> | 日本語
</p>

![Owl-Agent のボード画面](docs/images/ja/board.jpg)

Owl-Agent は、役割の違う AI エージェントがチームとして仕事を進める、ローカルで動くオーケストレーションツールです。

やりたいことを Advisor に話すと、Manager が計画を立て、Worker が並行で実装し、Reviewer が検証して、完了したらプロジェクトにマージします。
あなたが呼ばれるのは、方針を決めるときや問題が起きたときの「判断待ち」だけで、その判断はスマホからでもできます。

AI の実行には、手元の **Claude Code** や **Codex** の CLI をそのまま使います。

## 特長

- **話すだけで仕事になる**：Advisor とチャットで相談すると、方針を整理してそのまま Work（仕事）として発行します。Web 画面のほか、[Slack や Discord](#slack-や-discord-から話しかける) からも話しかけられ、通知や判断待ちへの回答もそこでできます。
- **AI が役割分担して進める**：計画・設計・実装・レビューを別の AI が担当します。Worker はタスクごとに Git の worktree を分けて並行で作業します。
- **人間は判断待ちだけ見ればいい**：方針の選択が必要なときや、テストが通らなかったときだけ質問が届きます。ボードでは判断待ちが一番上に並びます。
- **外出先からスマホで使える**：Tailscale を入れて `owl serve` を1回実行するだけで、自分専用の `ts.net` の URL からスマホで Owl を開けます。ポート開放もログインも不要で、つながるのは自分の端末だけです。手順は[スマホや別の PC から使う](#スマホや別の-pc-から使うtailscale)を見てください。
- **止まっても続きから**：状態はすべて SQLite に保存します。プロセスが落ちても、レート制限で止まっても、あとから自動で再開します。
- **使うほど育つ**：仕事で見つかった手順は「スキル」として残り、Curator が改善します。知識は Obsidian 互換の Markdown に、ルールは承認制で蓄積されます。
- **ローカルで安全に**：既定では自分の PC からしかアクセスできません。エージェントのコマンドは権限フックでチェックします。この中の Outbound Guard は、`WebFetch`・`curl`・`wget`（`sh -c` の中で実行されるものを含む）の送信先だけを見る簡易な見張りです。`python` や `node` などのプログラムからの通信をふさぐ壁ではありません。

## 仕組み

「**DB が記憶し、Core が進行し、AI が思考する**」が Owl-Agent の設計の考え方です。
AI に長い会話で状態を覚えさせるのではなく、状態は DB に、次に誰が何をするかはプログラム（Core）に任せます。
AI には毎回、今のタスクに必要な情報だけを渡します。

```mermaid
flowchart LR
  Owner([あなた]) -- 相談 --> Advisor
  Advisor -- Work を発行 --> Manager
  Manager -- タスクに分解 --> W1[Worker]
  Manager --> W2[Worker]
  W1 --> Reviewer
  W2 --> Reviewer
  Reviewer -- 検証結果 --> Manager
  Manager -- 完了・マージ --> Project[(プロジェクト)]
  Manager -. 判断待ち .-> Owner
```

| 役割 | やること |
|---|---|
| Advisor | あなたの相談相手。方針を整理して Work を発行する |
| Manager | Work をタスクに分けて計画し、最後に完了を判定する |
| Worker | タスクを実装する。複数の Worker が並行で動く |
| Reviewer | Worker の結果を検証する |
| Fixer | Reviewer に2回差し戻されたタスクを、より強いモデルで引き継いで直す |
| Designer / Lead Designer | 設計を担当する。アーキテクチャ・データモデル・API・実装方針などを決める |
| Librarian / Curator | 仕事で得た知識やスキルを整理・改善する |

## スクリーンショット

<table>
  <tr>
    <td width="50%"><img src="docs/images/ja/advisor.jpg" alt="Advisor とのチャット"><br><b>Advisor</b>：相談すると、そのまま仕事として発行します</td>
    <td width="50%"><img src="docs/images/ja/work-detail.jpg" alt="Work の詳細"><br><b>Work の詳細</b>：タスクの進み具合とレビューの結果</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/ja/decision.jpg" alt="判断待ち"><br><b>判断待ち</b>：選択肢と、選ぶとどうなるかを示して質問します</td>
    <td width="50%"><img src="docs/images/ja/skills.jpg" alt="スキル"><br><b>スキル</b>：仕事から育った手順を Curator が改善します</td>
  </tr>
</table>

<p align="center">
  <img src="docs/images/ja/mobile-board.jpg" alt="スマホでのボード画面" width="280"><br>
  Tailscale を使えば、外出先のスマホからも確認・判断できます
</p>

## クイックスタート

```bash
# 前提条件: macOS 14+ または Linux、Node.js ≥ 22.17.0 かつ < 23、pnpm 10.15.0
git clone https://github.com/riry521/owl-agents.git
cd owl-agents
./setup.sh

# 設定
# setup.shは、.envが存在しない場合に.env.exampleから.envを作成します。編集してください。
# セットアップ前に設定する場合は次を使用します: cp .env.example .env && chmod 600 .env
# .env.exampleのデフォルトはオフラインのstub providerです。
# 実際に動かす場合は、OWL_PROVIDER=real を設定し、インストール済みのCLIを
# OWL_PROVIDER_ADAPTER=claude-cli/v1 または codex-cli/v1 で選択してください。
# .envは自動的にロードされます。明示的なプロセス環境変数の値が優先されます。

# 新しいターミナルを開き、Owlを起動してWeb UIを開く
owl open

# ヘルスチェック
owl status
owl doctor
```

### claude・codexの自動検出

`./setup.sh`は、`claude`と`codex`のCLIを、`PATH`、`scripts/provider-search.json`の`dirs`に書かれたディレクトリ、ログインシェルの順に探します。見つかると、`.env`に`OWL_PROVIDER=real`、`OWL_PROVIDER_ADAPTER`（最初に見つかったCLI）、`OWL_CLAUDE_EXECUTABLE`・`OWL_CODEX_EXECUTABLE`を書きます。

- 空の値と`OWL_PROVIDER=stub`は書き換えます。ほかの値が入っているキーは、確認で`y`と答えない限り変えません。端末がない場合は、`scripts/setup-provider-discovery.mjs`に`--approve-overwrite`を付けると承認したことになります。
- 探す場所を変えるには、`scripts/provider-search.json`の`dirs`を編集します（`~`はホームディレクトリ、`*`は1階層のワイルドカードです）。別のファイルを使う場合は`OWL_PROVIDER_SEARCH_CONFIG=/path/to/file.json`を指定します。

`owl doctor`は次の場合に警告を出します。

- `stub` providerが選ばれていて、AIが使われない。
- 選んでいない側のCLI（`claude-cli`または`codex-cli`）が見つからない。
- 選んだCLIにログインしていない。

### 自動で見つからないとき

1. `claude`または`codex`をインストールします。
2. 置き場所のディレクトリを`scripts/provider-search.json`の`dirs`に足して`./setup.sh`をもう一度実行するか、`.env`にフルパスを書きます。例: `OWL_CLAUDE_EXECUTABLE=/path/to/claude`、`OWL_CODEX_EXECUTABLE=/path/to/codex`。あわせて`OWL_PROVIDER=real`と、`OWL_PROVIDER_ADAPTER=claude-cli/v1`または`codex-cli/v1`を設定します。
3. ログインします: `claude auth login`または`codex login`。
4. `owl doctor`を実行し、警告が出ないことを確かめます。

`setup.sh`は、リポジトリの`bin/`をシェルの起動ファイルで`PATH`に追加します。
これで、どのディレクトリからでも`owl`コマンドが使えます。

| シェル | ファイル |
|---|---|
| zsh | `~/.zshrc` |
| bash | `~/.bash_profile`（macOS）または`~/.bashrc`（Linux） |
| fish | `~/.config/fish/config.fish` |
| その他 | `~/.profile` |

追加されるのは末尾が`# owl-agent`の1行だけです。すでにある場合は追加しません。
`owl`を使う前に、新しいターミナルを開くか、そのファイルを`source`してください。
リポジトリを移動した場合は、`./setup.sh`をもう一度実行してください。それまでは、
リポジトリのルートで`./bin/owl`が使えます。

### 埋め込みモデル

`./setup.sh`は、ビルドと`owl doctor`のあとに`owl embeddings`を実行します。初回は多言語の
埋め込みモデル（約130 MB）を`data/models`にダウンロードします。この場所は git が無視します。
ダウンロードに失敗しても、setupは警告を出して先へ進みます。その間のメモリ検索は言葉の一致だけで
答えます。あとで`owl embeddings`をもう一度実行してください。オフラインなどでダウンロードを省くには、
setupの前に`.env`へ`OWL_MEMORY_EMBEDDINGS_ENABLED=false`を書きます。詳しくは
[メモリ検索の埋め込み](#メモリ検索の埋め込み)を見てください。

CLIとセットアップの表示言語は`OWL_LANG=ja`または`OWL_LANG=en`で指定できます。
未設定なら`LC_ALL`、`LC_MESSAGES`、`LANG`の順でOSロケールを参照します。

workspace packageやnative buildの要件、任意のprovider CLI、lockfileポリシーを含む
完全な依存関係一覧は[`docs/dependencies.md`](docs/dependencies.md)にあります。

## Git のpushガードと自動push

pre-pushガードは、pushするコミットに非公開語が含まれていないか確認します。
引数を省略すると、Owlのチェックアウトにガードを導入します。
別のリポジトリを保護するには、Owlのチェックアウトで次を実行し、引数に保護したいリポジトリを指定します。
`sh scripts/git-hooks/install.sh /path/to/target-repo`
`OWL_PRIVATE_WORDS_FILE`が設定されているか、`data/private-words.txt`がある場合、
`./setup.sh`もガードを導入します。導入に失敗しても警告を表示してセットアップを続けます。
この節の例では、`/path/to/owl`はOwlのチェックアウト、`/path/to/target-repo`は保護したいリポジトリを指します。
対象リポジトリの`core.hooksPath`がリポジトリ外の共有ディレクトリを指す場合は、Owlのチェックアウトで次を実行します。
`--use-hooks-path`はその共有ディレクトリに導入する指定です。インストーラは`core.hooksPath`の設定を変更せず、
`.git/hooks/pre-commit`など他のフックにも触れません。
`sh scripts/git-hooks/install.sh --use-hooks-path /path/to/target-repo`

既存の`pre-push`が導入対象のフックと内容が完全一致すれば、導入済みとして扱います。
実行権限がない場合はインストーラが付与します。異なる既存フックは上書きせず、エラーにして
手動でガードを連結する方法を表示します。連結する場合は入力を保存して両方に渡します。

```sh
input=$(mktemp) || exit 1
cat >"$input"
"/path/to/owl/scripts/git-hooks/pre-push" "$@" <"$input" || { rm -f "$input"; exit 1; }
# 既存フックでは元の入力を "$input" から読みます。
rm -f "$input"
```

語のリストは、保護するリポジトリの`data/private-words.txt`か、複数のリポジトリで
共用する場合はOwlのチェックアウトの`data/private-words.txt`に置きます。
別の場所に置く場合は`OWL_PRIVATE_WORDS_FILE`で指定します。自動pushでも使うには、
Owlサーバーのプロセス環境にこの変数を設定してください。フックは環境変数のファイル、
対象リポジトリの`data/private-words.txt`、Owlのチェックアウトの
`data/private-words.txt`の順で探します。既定の`data/`はGitの対象外です。
UTF-8のテキストで1行に1語または語句を書きます。空行と`#`で始まる行は無視します。
照合は固定文字列の部分一致で、検出した語そのものは表示しません。有効なリストが
見つからない場合は警告を出してpushを許可しますが、検査は行いません。

```text
# ローカルだけで使い、コミットしないでください。
PRIVATE_WORD_EXAMPLE
```

自動pushはProjectごとのオプトイン設定です。Projects画面でProjectを編集し、
**Work完了時に自動でpush**をオンにします。初期状態はオフです。有効にすると、Workを
マージした後にベースブランチを設定済みの上流へpushします（例: `main`が`origin/main`を
追跡）。ベースブランチに上流の設定が必要で、force pushは行いません。pushに失敗しても
Workは完了のままになり、理由が通知されます。

## Workの作成

```bash
# APIでWorkを新規作成
curl -X POST http://localhost:3787/api/v1/works \
  -H "Content-Type: application/json" \
  -d '{"request_id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","idempotency_key":"01ARZ3NDEKTSV4RRFFQ69G5FAW","expected_version":0,"payload":{"title":"Build a login page","summary":"Email/password auth","size":"small","project_id":null}}'

# ステータス確認
curl http://localhost:3787/api/v1/works
```

サーバーはWorkをTaskに分解し、Workerをディスパッチし、Reviewを実行し、最終的な判定を
すべて自動的に報告します。

## Workの運用

詳細は [docs/operations.md](docs/operations.md) を参照してください。

### Workの作成と操作

- **下書きのWork**：Advisorに「下書き」「登録だけ」と伝えると、起動せずメモとしてWorkを作ります。後でWork詳細ページのStartボタンで開始します。
- **Lead Designer**：`design_mode: "lead"`（既定は`auto`）で作ったWorkは、先に設計Taskを計画し、設計が終わってから実装Taskを追加します。
- **Backlog**：`/backlog`ページにProjectごとのレビュー指摘の持ち越しが並びます。項目をWorkに紐づけたり、そこからWorkを発行したり、破棄したりできます。
- **添付**：Advisorのチャット欄とWorkの指示欄に、ドラッグ＆ドロップ、貼り付け、クリップのボタンでファイルを添付できます。1ファイルは50 MiBまで、1メッセージに20ファイルまでです。実行できるファイルは隔離され、エージェントには渡りません。添付だけでも送れます。
- **Advisorのセッション**：Advisorのセッションはターンが完了したあとにだけ再開し、失敗したときは1回だけメッセージを送り直します。`owl-action`が失敗したときは、Advisorがもう1ターン動いて対処します。
- **Advisorからの操作**：AdvisorはWorkへの指示の送信（`send_work_instruction`）、タイトルや要約の編集（`update_work`）、一時停止・再開・キャンセル・削除（`pause_work`、`resume_work`、`cancel_work`、`delete_work`）ができます。
- **キャンセルと削除の違い**：キャンセルはエージェントを止めてWorkの作業ファイル（worktree）を片付け、Workはキャンセル済みとして残します。削除はWorkをDBから消し、番号を空けます。
- **一時停止と指示**：Workを一時停止すると、実行中のエージェントを止め、新しいTaskを始めません。再開すると、止めたTaskをやり直します。Workへ指示を送ったときも実行中のエージェントを止め、Managerが新しい状態から計画を立て直します。
- **BoardとArchiveのProject別表示**：BoardとArchiveでは、WorkをProjectごとの見出しにまとめて表示します。Boardの見出しには区切り線とProjectごとの件数が付きます。
- **最終報告**：完了したWorkの詳細ページの先頭に、Managerが書いた最終報告（要約、テスト結果、残った課題）を表示します。
- **Markdownビュアー**：Workの成果物や最終報告に出るMarkdownのファイルを、目次付きのビュアーで読めます。読めるのは、そのWorkのプロジェクトとmaterialsフォルダにある`.md`ファイルだけです（2 MiBまで。シークレットを含みうるファイルは開けません）。Workが統合される前は、Workのブランチの内容を表示し、内容が変わる可能性があると画面に出します。
- **必須と目標**：受け入れ条件は「必須」か「目標」のどちらかです。目標を満たせなくても、必須をすべて満たせばWorkは完了できます。満たせなかった目標は、理由と一緒にWork詳細ページに並びます。

### 動かし続ける仕組み

- **レート制限**：providerがレート制限（429など）を返すと、そのproviderを一時停止し、リセット時刻の後に自動で再開します。時刻が分からないときは15分、30分、60分と間隔を延ばして再開します。エラーコードも使用量上限のメッセージもない429は一時的な上限として扱い、まず同じ実行の中で数回やり直します（`OWL_PROVIDER_RATE_LIMIT_RETRY_MAX`、`OWL_PROVIDER_RATE_LIMIT_RETRY_DELAY_MS`、`.env.example`を参照）。providerが返した生のエラーは実行と一緒に記録します。agyは、利用枠切れとログイン切れのときも一時停止します。
- **Core自身の処理の表示**：Coreが統合検証、テスト、マージ前の再検証、Gitの順番待ち、ベースの取り込みを行っている間、Work詳細ページに処理の種類と経過時間が出ます。
- **マージ後のビルド**：Workがマージされると、Projectのマージ後コマンド（ビルド）を実行します。`package.json`や`pnpm-lock.yaml`など依存ファイルが変わっていれば、先にインストールコマンドを実行します。どちらかが失敗するとOwnerに通知します。どちらもProjectごとの設定です。
- **Fixer**：設計以外のタスクが検証の不合格と Reviewer の差し戻しを合わせて2回（`after_review_rejections`、既定は2）に達すると、Fixer 役が次の修正を担当し、タスクが完了するまで続けます。モデルは設定画面の`fixer`役で選びます。詳しくは[docs/operations.md](docs/operations.md#fixer-escalation)を見てください。
- **Projectごとのテスト方法**：テストの既定のモードは`per_file`です。準備の手順は、依存するファイルが変わっておらず、手順が作ったものが残っている間は飛ばします。Projectの登録時・変更時、または環境の問題でテストが落ちたときに、エージェントがそのProjectのテストの動かし方を調べ、Coreが動くことを確かめて、結果をProjectに保存します。Projects画面でProjectを編集し、再調査ボタンを押すと手動でやり直せます。
- **テストの実行単位**：`per_file`モードでは、準備したディレクトリ（`cwd`）から`file`・`folder`・`package`のどれを1回のコマンドの対象にするかを、Projectごとに選べます（`test_run`の`unit`、`unit_argv`、`unit_markers`）。調査はこの順に試し、動いた最も細かい単位を保存します。
- **全件テスト**：テストを`whole`モードで動かすProjectでは、Coreは各Taskの検証で全件テストを動かしません。Taskにはテストの確認を先送りしたと記録し、全件テストはWorkの検証で1回動かします。
- **cloneの置き場**：Workerは、外部リポジトリのcloneをProjectの外に置きます。OwlはどのProjectの中にもない置き場（gitの`ghq.root`、なければcloneが最も多いホームのフォルダ、それもなければデータディレクトリの下の`clones`）を選んでWorkerに伝えます。cloneをProjectの中に置いたTask、またはcloneに手を加えたTaskは、検証で失敗になります。
- **テスト実行をoffにする**：Projectのテスト実行を「テストを実行しない」（`test_run`の`mode`を`off`）にすると、Taskの検証でもCoreはテストランナーを動かしません。
- **コミットメッセージの言語**：Projectに`commit_language`（`ja`または`en`）を設定できます。`en`のProjectでは、Workの完了コミットを英語で書きます。

### Workが止まったとき

- **Decision**：Workが先へ進めないとき、Decisionの画面が開きます。説明は「ネックになっている部分」（なぜ止まったか）と「選択肢」（どうすればよいか）の二つに分かれます。選択肢を一つ選ぶか、自由記述で答えます。選択肢には「Managerに直させる」と「計画を立て直す」があり、後者ではManagerが計画そのものを直します。未確認の停止を示すDecisionは、止まった作業が終わると自動で閉じます。説明文を自前のコマンドで検査するには、[docs/operations.md](docs/operations.md#checking-the-texts-of-decision-explanations-decision_text_checks)を見てください。
- **ファイルの送信**：Advisorは`owl-action`の`send_file`ツールで、ファイルをSlackやDiscordへ送れます。送れるフォルダとサイズの上限は`app-settings.json`で決めます。設定は[Slack や Discord から話しかける](#slack-や-discord-から話しかける)を見てください。Web UIからは、会話の窓に紐づいたSlackまたはDiscordのチャンネルへ送ります。窓に両方のチャンネルがあるときは、優先するプラットフォームへ送ります。優先を決めていないときは、何も送らず、理由を返します。窓にチャンネルがない会話は、既定の送信先へ送ります。優先するプラットフォームと既定の送信先は、**設定 → ファイルの送信先**で決めます。
- **返答からファイルを開く**：返答に出るmaterialsフォルダとAdvisorの共有フォルダのパスは、リンクになります。押すと、そのファイルやフォルダを新しいタブで開きます。この2つのフォルダの外と、シークレットを含みうるファイルは開けません。

### メモリとルール

- **owl-memory**：エージェントは読み取り専用の`owl-memory` MCPサーバー（`index`、`page`、`search`）で知識ページを読みます。司書（Librarian）がページを整理します。
- **ルールのGit追跡**：ルールファイルは`rules/`にありますが、Gitが追跡するのは同梱の既定値（`rules/system/defaults.yaml`、`safety.yaml`、`owl-defaults.yaml`と`rules/role/advisor-defaults.yaml`、自動Work作成用の`rules/auto-work/defaults.json`）だけです。追加・承認したルールはローカルに残ります。Projectのルール（`rules/project/{project_id}.yaml`、`level: project`）も同じです。書けるのは`instruction`だけで、そのProjectのWorkの全役割と、そのProjectのウィンドウのAdvisorにだけ渡ります。編集はホットリロードされます。

## 自動でWorkを作る

対応が必要なことが起きたとき、OwlがWorkを自動で作れます。既定ではオフです。作られるWorkは、ルールに `start` とない限り下書き（メモ）で、概要の末尾に由来が付きます。

きっかけは3種類です。

- **失敗や停止の知らせ。** 見張っているプロセスの失敗や停止、ログのエラー行（`watch.logs`、`watch.commands`）、または `POST /api/v1/auto-work/notices` に送られた知らせ。
- **定期の見回り。** Projectごとに1日1回（`scheduled_check.times`）、夜間テストの失敗と、たまった未着手のバックログを調べます。
- **GitHub。** Projectのリポジトリにできた新しいIssue、Issueのコメント、PRのコメント。`gh` CLIで読みます（先に `gh auth login` でログインします）。コメントは、`mention` の文字列（既定は `@owl`）を含むものだけが対象です。

どのきっかけも2段階で判定します。1段目は機械的なルール（有効か、許可された作者か、重複、回数、1日の上限）、2段目は `judge_role` の役割（既定は `manager`）によるAI判定です。モデルはモデル設定から選ばれます。

### オンにする手順

1. 設定 → 自動 Work 作成を開き、全体と、使いたいProjectをオンにします。このスイッチはデータベースに保存され、ファイルより優先されます。ファイルの `local.json` や `projects/<project_id>.json` に `"enabled": true` と書いても構いません。
2. 下の設定ファイルを書きます（`<project_id>` はProjectのULIDです）。
3. 同じ画面の「今すぐ見回る」（または `POST /api/v1/auto-work/projects/<project_id>/run`）でProjectを1回確かめます。履歴タブに、何が起きたかとその理由が出ます。

### 設定ファイル

`rules/auto-work/defaults.json` はgitで管理する共通の既定値です（オフで、個人の値は入っていません）。自分の値は、gitが無視する次の2つに書きます。`rules/auto-work/local.json`（全Project共通）と `rules/auto-work/projects/<project_id>.json`（1つのProject）です。優先順位は、データベースのスイッチ > `projects/<id>.json` > `local.json` > `defaults.json` です。ファイルを変えると自動で読み直します。重ね方の詳細は [docs/operations.md](docs/operations.md#automatic-work-creation) にあります。

`projects/<project_id>.json` の例:

```json
{
  "enabled": true,
  "scheduled_check": { "times": ["08:30"] },
  "limits": { "max_works_per_day": 2 },
  "watch": {
    "logs": [{ "path": "/path/to/app.log", "pattern": "ERROR|FATAL", "kind": "log_error" }],
    "commands": [{ "argv": ["systemctl", "--user", "is-active", "app"], "interval_minutes": 5, "kind": "process_stopped" }]
  },
  "github": {
    "repo": "owner/name",
    "allowed_users": ["@me", "collaborator-login"],
    "require_labels": ["owl"]
  },
  "rules": [
    { "id": "failure-notice", "min_occurrences": 1 },
    { "id": "github-issue", "action": "start" },
    { "id": "deploy-failed", "source": "failure_notice", "kinds": ["process_failed"], "min_occurrences": 1, "window_minutes": 0, "action": "draft", "size": "small", "intent": "デプロイのコマンドが失敗したら直す。" }
  ]
}
```

`local.json` には `github.repo` 以外の同じキーを書けます（例: `{ "limits": { "cooldown_hours": 12 } }`）。

### GitHubからWorkを作れる人

`github.allowed_users` にあるloginだけです。`require_labels` を書くと、そのラベルがすべて付いた件だけになります。既定は `["@me"]` で、`@me` は `gh` にログインしているアカウント本人を指します。実行時に解決するので、ファイルに名前は残りません。Botは常に拒否します。ほかの人の件は、本文を残さず `unauthorized` として記録します。`@me` を解決できないときは、その回の取得を行いません。

### 上限と下書き

- 1日に作るWorkは、Projectごとに最大3件（`limits.max_works_per_day`）、全体で最大10件（`limits.max_works_per_day_all`）です。日の区切りは `limits.day_start_time`（既定 `00:00`）です。同じ問題は、`limits.cooldown_hours`（既定24）の間、またはそのWorkが終わるまで、もう一度作りません。
- ルールは既定で下書きを作ります（`"action": "draft"`）。すぐ始めたいルールには `"action": "start"` を書きます。
- 設定ファイルには `token`、`secret`、`password`、`api_key`、`model`、`provider` を含むキーを置けません。

## Web UI

```bash
owl open
# 必要ならOwlを起動し、ブラウザで http://127.0.0.1:3787/owl/ を開きます
```

ページ: Board（work概要）、Archive、Work detail、Settings（モデル設定とプリセット）、Projects、Advisor（chat。窓ごとに表示します。[Advisor の窓](#advisor-の窓)を参照）、Backlog、Decision、Activity、Agents、Knowledge、Rules（ルール承認を含む）、Skills、Tokens。

### Advisor の窓

Advisor の画面は窓に分かれていて、窓ごとに別の会話を持ちます。

- **全体の窓**の名前は **Owl** です。いつでも使え、Owl 全体についての相談に使います。Slack・Discord のチャンネルは **設定 → 連携** で決めます。
- **プロジェクト専用の窓**は、1つのプロジェクトのための窓です。初期状態ではオフです。この窓で出す Work は、指定しなければそのプロジェクトに入ります。ほかのプロジェクトの Work も出せます。

画面が広いときは、窓の一覧が左のサイドバーに出ます。狭いときは、Advisor 画面の上にある窓の名前を押すと、一覧がシートで開くので、窓を選びます。上にある **チャンネル** ボタンは、窓ごとのチャンネルの操作用です。プロジェクト専用の窓では、連携した Slack・Discord のチャンネルを確かめ、作成、既存のチャンネル ID の連携、名前の変更ができます。全体の窓（Owl）では、これらの操作はなく、チャンネルを **設定 → 連携** で決めるという案内と、設定画面へのリンクが出ます。

プロジェクトの窓は、窓の一覧でドラッグして並べ替えられます。並びは保存されます。

一覧の窓に点が付いているときは、まだ読んでいない Advisor のメッセージがあります。既読の状態はサーバーが持つので、どの端末でも同じ点が出て、その窓を開くと消えます。Advisor がターンを処理している間は、表示に状態（考え中、ツールの実行中、サブエージェントの実行中、バックグラウンドの実行中とその数）が出ます。送信ボタンの代わりに停止ボタンも出ます。押すとそのターンを中断できます（Claude と Codex のどちらでも使えます）。停止ボタンは送信ボタンと同じく赤いグラデーションです。窓のメニューの隣にあるゴミ箱ボタンで、その窓の会話を1回の操作で消せます。

プロジェクトの窓をオン・オフにするには、**Projects** を開き、そのプロジェクトの **編集** を押して、**Advisorの窓を使う** のスイッチを切り替え、**保存** を押します。チャンネルを連携したプロジェクトは、スイッチがオフでも一覧に残ります。

窓をオンにすると、連携中の Slack・Discord のうちチャンネルがまだ無いものに、Owl がその窓用のチャンネルを作ります（[Slack や Discord から話しかける](#slack-や-discord-から話しかける)を参照）。チャンネルを作れなくても窓はオンのままで、理由が画面に出ます。すでにある Slack のチャンネルには、チャンネルのパネルと **設定 → 連携** のボタンで、Owner（**Owner の Slack ユーザー ID**）を招待できます。

## CLIコマンド

```bash
owl start          # サーバーを起動（バックグラウンド）
owl open           # ブラウザでWeb UIを開く（必要ならOwlを起動）
owl stop           # Owlとそのプロジェクト管理下のヘルパープロセスを停止
owl stop --force   # 通常の停止に応答しないサーバーを止める
owl restart        # サーバーを再起動（必要なら強制停止に切り替える）
owl status         # サーバーステータスを表示
owl doctor         # ヘルスチェックを実行 (--json, --strict)
owl cleanup        # 古いworkspaceを削除
owl serve          # Tailscale Serveで自分のtailnetに公開
owl serve --off    # Tailscale Serveでの公開をやめる
owl advisor        # 端末でAdvisorと会話（Ctrl+Dで終了。サーバーの起動が必要）

# Tailscaleを使わずにネットワークへ直接公開する場合は、bearer tokenが必須です。
OWL_BIND=0.0.0.0 OWL_API_TOKEN='use-a-long-random-value' owl start
```

## メモリ検索の埋め込み

埋め込みは、モデルを用意する `./setup.sh` を実行すると使えるようになります。モデルがないときは
無効のままです。`@huggingface/transformers`、`sqlite-vec`、`onnxruntime-node` は任意依存です。
依存がない場合や読み込みに失敗した場合（nativeバイナリの破損を含む）も、メモリ検索は
SQLite FTS5 の trigram 検索と `LIKE` で動作します。`/api/v1/memory/health` は埋め込みが
使えない理由と有効化手順を warning に表示します。検索のときにはモデルをダウンロードしません。
ダウンロードするのは `./setup.sh` と `owl embeddings` だけです。
`--no-optional` を付けてインストールした場合は、先にそのオプションを外して
`pnpm install` を実行し、任意依存を追加してください。

setup のあとに実行するコマンドは `owl embeddings` です。次の設定を読んで、次の順に動きます。

1. モデルを `<dataDir>/models/<org>/<name>` にダウンロードします（既定のモデルで約 130 MB）。
   すでにあるファイルは取り直しません。
2. `enabled` がどこにも書かれていなければ、`<dataDir>/memory-embedder.json` に
   `{ "enabled": true }` を書きます。ほかのキーはそのまま残します。`false` にしてある場合
   （ファイル、または `OWL_MEMORY_EMBEDDINGS_ENABLED=false`）は、無効になっていると表示して何もしません。
3. `<dataDir>/memory-index.sqlite` があれば、ベクトルのない記事だけを埋め込み、件数と
   かかった時間を表示します。やることがなければ 0 件で終わります。索引がまだないときは、
   サーバーの初回起動で索引が作られ、そのあと裏でベクトルが作られます。

```bash
owl embeddings
```

モデル名か区切り方（chunking の profile）が変わったときは、全件を作り直します。`pageTypes` に
種類を足したときは足した種類だけを埋め込み、減らしたときは外れた種類のベクトルを消します。
サーバーが動いていても実行できます。このコマンドが埋め込みを有効にした場合は、検索に反映する
ために `owl restart` を実行するよう表示します。

設定は `<dataDir>/memory-embedder.json` か環境変数で行います（環境変数が優先されます）。

| キー | 環境変数 | 意味 |
|---|---|---|
| `enabled` | `OWL_MEMORY_EMBEDDINGS_ENABLED` | `true`/`1` または `false`/`0` |
| `model` | `OWL_MEMORY_EMBED_MODEL` | Hugging Face の id（`org/name`）。既定は `Xenova/multilingual-e5-small` |
| `pageTypes` | | 埋め込む記事の種類。既定は `clipping` と `material` |
| `modelHost` | `OWL_MEMORY_MODEL_HOST` | ダウンロード元。既定は `https://huggingface.co` |
| `modelsDirs` | `OWL_MEMORY_MODELS_DIR` | 追加の models ディレクトリ。最初に探し、ダウンロード先にもなります |

モデルファイルはこのリポジトリには含めず、git でも追跡しません（`data/` は無視されます）。
依存とモデルのライセンス、出典は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を確認してください。
`node scripts/memory-models.mjs`（`pull`、`enable`、`list`）も使えます。ダウンロードの処理は同じです。
`/api/v1/memory/health` でembedderの状態とwarningを確認できます。

オフラインの PC でダウンロードを省くには、`./setup.sh` の前に `.env` へ
`OWL_MEMORY_EMBEDDINGS_ENABLED=false` を書きます。あとから使うときは、ネットワークにつながる別の PC で
モデルを取得し、モデルのディレクトリ全体をオフライン側の `<dataDir>/models` または
`~/.owl/models` にコピーします。

```bash
# ネットワークにつながる PC で実行。--dir はモデルを取得する models ディレクトリです。
node scripts/memory-models.mjs pull Xenova/multilingual-e5-small --dir /path/to/models
# /path/to/models/Xenova/multilingual-e5-small を、オフライン側の
# <dataDir>/models/Xenova/multilingual-e5-small にコピーします。
```

別の models ディレクトリを使う場合は `OWL_MEMORY_MODELS_DIR` で指定できます。オフライン側では
`enabled` を `true` にしてサーバーを再起動してください。`list` でmodelsディレクトリ内のモデルを
確認できます。ローカルのembedderの実行にネットワーク接続は必要ありません。

次の表は、量子化 ONNX（`q8`）embedderが使う設定・tokenizerファイルと
`onnx/model_quantized.onnx` を取得して測定した値です。ディスク容量は `du -sh` の出力、
メモリは一時環境の `@huggingface/transformers` 4.3.0 で、リモートモデルを無効にし、
embedderと同じ ONNX オプションで短い推論を行ったときの `/usr/bin/time -l` の最大 RSS
（maximum resident set size）です。測定環境は macOS 27.0、Apple M4 Pro（arm64）、
Node.js 22.22.2 です。

| モデル | ディスク容量（`du -sh`） | 推論時の最大 RSS |
|---|---:|---:|
| `Xenova/multilingual-e5-small`（既定） | 129M | 746,536,960 bytes（約712 MiB） |
| `Xenova/multilingual-e5-base` | 282M | 1,237,352,448 bytes（約1.15 GiB） |
| `Xenova/multilingual-e5-large` | 552M | 1,965,228,032 bytes（約1.83 GiB） |

## スマホや別の PC から使う（Tailscale）

[Tailscale](https://tailscale.com/) を使うと、外出先のスマホからでも Owl を開けます。

1. Owl を動かす PC と、使いたい端末（スマホなど）の両方に Tailscale を入れて、同じアカウントでログインします。
2. PC で Owl を起動した状態で、次を1回だけ実行します。

   ```bash
   owl serve
   ```

3. 表示された `https://<マシン名>.<tailnet名>.ts.net/owl/` を、端末のブラウザで開きます。

設定は Tailscale 側に残るので、次からは `owl start` するだけで同じ URL で開けます。
`owl start` のたびに確実に公開したい場合は、`.env` に `OWL_TAILSCALE_SERVE=1` を設定します。
公開をやめるときは `owl serve --off` を実行します。

この URL は、自分の Tailscale ネットワーク（tailnet）の端末からしか開けないので、ログインやトークンは要りません。
インターネット全体に公開する Tailscale Funnel 経由のアクセスは、Owl が拒否します。
tailnet を他の人と共有している場合は、その人も Owl を操作できる点に注意してください。

## Slack や Discord から話しかける

Slack や Discord とつなぐと、ふだん使っているチャットアプリから Owl を使えます。

- **チャンネルで Advisor に話しかけられる**：Web 画面と同じように相談できます。送った画像やファイルは Advisor の共有フォルダに入るので、「さっき送ったスクショを見て」がそのまま通じます。
- **通知が届く**：タスクの完了・失敗や、判断待ちが発生したときに知らせます。
- **ボタンで判断できる**：判断待ちの通知についているボタンを押すだけで答えられます。

連携ごとに、会話用のチャンネル（あなたのメッセージと Advisor の返信）と、通知用のチャンネルを決めます。同じチャンネルにしてもかまいません。DM や他のチャンネルのメッセージは無視します。
どちらの連携も任意で、設定を保存するとすぐにつながります。Owl の再起動は要りません。

プロジェクトの Advisor の窓（[Advisor の窓](#advisor-の窓)）をオンにすると、連携中の Slack・Discord に、そのプロジェクト用の**チャンネルが自動で作られます**。そのチャンネルで話すと、プロジェクトの窓で話すのと同じです。Slack ではパブリックチャンネルを作り、**設定 → 連携 → Slack** の **オーナーの Slack ユーザーID**（例: `U0123456789`）が入っていれば、Owner をそのチャンネルに招待します。未設定のときは、チャンネルは作られますが誰も招待されません。Discord には招待の手順はありません。窓にすでに連携したチャンネルがあるときは、それをそのまま使います。

### Slack

1. [api.slack.com/apps](https://api.slack.com/apps) で **Create New App → From a manifest** を選び、[`docs/slack-manifest.yaml`](docs/slack-manifest.yaml) の中身を貼り付けます。Owl の設定画面にもコピー用のボタンがありますが、画面に埋め込まれたマニフェストには `channels:manage` と `channels:join` がありません。チャンネルの自動作成を使うなら、こちらではなく `docs/slack-manifest.yaml` を使うか、画面からコピーしたときは下の2スコープを足してください。
2. アプリをワークスペースにインストールし、**Bot Token**（`xoxb-...`）をコピーします。
3. **Basic Information → App-Level Tokens** で、`connections:write` のスコープを付けたトークンを作ってコピーします（`xapp-...`）。
4. 使うチャンネルに Bot を招待し（`/invite @owl-agent`）、チャンネル詳細の一番下にあるチャンネル ID をコピーします。
5. Owl の **設定 → 連携 → Slack** に、トークンとチャンネル ID を入れて保存します。Owl が作るチャンネルに自分を招待したいときは、**オーナーの Slack ユーザーID** にも自分のユーザー ID を入れます。

v0.7.0 で、マニフェストに Bot Token Scopes を3つ足しました。`channels:manage` と `channels:join`（プロジェクトのチャンネルを作って入り、Owner を招待する）と、`files:write`（Advisor がファイルを送る）です。**古いマニフェストでアプリを作った場合は、入れ直しが必要です。** **OAuth & Permissions → Bot Token Scopes** にこの3つを足し、**Reinstall to Workspace** で入れ直します。Bot Token が変わったら、Owl にも保存し直します。足りないままだとチャンネルを作れず、Projects 画面に足りない権限が出ます。今のマニフェストで新しく作ったアプリは、何もしなくて大丈夫です。送れるフォルダと 1 ファイルの上限は、`app-settings.json` の `advisor_send_file_dirs`・`advisor_send_file_slack_max_bytes`・`advisor_send_file_discord_max_bytes` で変えられます。

### Discord

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリケーションを作り、**Bot** のページでトークンをコピーします。同じページで **Message Content Intent** をオンにします。
2. **OAuth2 → URL Generator** で、スコープに `bot`、権限に **Send Messages**・**Read Message History**・**Embed Links**・**Attach Files** を選びます。スレッドにファイルを送るには **Send Messages in Threads** も付けます。Owl にプロジェクトのチャンネルを作らせるには **Manage Channels** も付けます。すでに Bot がサーバーにいる場合は、サーバーのロールかチャンネルの権限で与えます。できた URL を開いて、Bot を自分のサーバーに追加します。
3. Discord の開発者モードをオンにし（**ユーザー設定 → 詳細設定**）、チャンネルを右クリックして **チャンネル ID をコピー** を選びます。
4. Owl の **設定 → 連携 → Discord** に、トークンとチャンネル ID を入れて保存します。

`owl setup` や `.env` の変数（`.env.example` を参照）でも設定できます。トークンは権限 `600` の `.env` に保存されます。

サーバーの終了処理には期限があります（`OWL_SHUTDOWN_TIMEOUT_MS`、既定は 25000 ミリ秒）。期限を過ぎると、残った子プロセスを止めて終了します。サーバーが生きているのに応答しないときは、`owl status` が `unresponsive` と表示します。`owl stop --force` か `owl restart` で復旧できます。`server.log` の各行の先頭には、ISO 8601 形式の時刻が付きます。

## コネクタを別プロセスで動かす（上級者向け）

設定済みのコネクタは Owl のサーバーの中で自動的に動くので、ふつうはこの節の設定は要りません。
既存の`SLACK_CHANNEL_ID` / `DISCORD_CHANNEL_ID`設定は、引き続き会話用と通知用の両方に使われます。
Slack/Discordを別プロセスとして動かしたい場合は、単体の`apps/connectors`コマンドも
利用できます。これは同じ完全なconnector実装を再利用しており、設定済みの通知チャンネル、
Advisorの返信、対話的なDecisionボタンを含みます。Owlサーバーが起動している必要があり、
`OWL_API_BASE`/`OWL_WS_URL`がそれを指している必要があります。単一providerのプロセスでは、
`OWL_CONNECTOR_ACCOUNT_ID`が引き続きサポートされます。provider固有の
`OWL_SLACK_CONNECTOR_ACCOUNT_ID`と`OWL_DISCORD_CONNECTOR_ACCOUNT_ID`はそれより優先されます。
`--all`にはprovider固有の変数が両方必要で、共有変数のみでは拒否されます。

```bash
# 環境変数を設定（.env.example参照）してから:
node apps/connectors/dist/cli.js --slack
node apps/connectors/dist/cli.js --discord

# --allには、2つのprovider所有のConnector Account IDを使用します:
OWL_SLACK_CONNECTOR_ACCOUNT_ID=01... \
OWL_DISCORD_CONNECTOR_ACCOUNT_ID=01... \
node apps/connectors/dist/cli.js --all
```

`owl stop`は、サーバーを停止する前に、このチェックアウトから起動された単体の
connectorやsupervisorプロセスも停止します。別のOwlチェックアウトのプロセスは
別インスタンスとして扱われます。

## 外部プラグイン

Owlは外部プラグインを子プロセスとして起動できます。`OWL_PLUGINS_FILE`に
JSONファイルの絶対パスを指定します。未設定の場合、外部プラグインは読み込まれません。

### 設定

ファイルにはトップレベルの`plugins`配列を置きます。たとえば、
`plugins.json`がリポジトリのルートにある場合、次の設定でサンプルを起動できます。

```json
{
  "plugins": [
    {
      "name": "log-notify",
      "command": "node",
      "args": ["dist/index.js"],
      "cwd": "examples/plugins/log-notify",
      "enabled": true,
      "env": {}
    }
  ]
}
```

トップレベルまたはプラグイン項目に未知のキーがあるとエラーになります。
検証に失敗すると、そのファイルのプラグインは1つも起動しません。各項目のルールは次のとおりです。

- `name`は`^[a-z0-9][a-z0-9-]{0,39}$`に一致し、重複しないこと。
- `command`は空でない文字列であること。
- `args`は文字列の配列。省略時は`[]`です。
- `cwd`は存在するディレクトリであること。絶対パス、または
  `OWL_PLUGINS_FILE`があるディレクトリからの相対パスを指定できます。
- `enabled`はboolean。省略時は`true`です。
- `env`の値は文字列であること。キーは`^[A-Z_][A-Z0-9_]*$`に一致し、
  `OWL_`で始まるキーは予約済みのため指定できません。

設定ファイルが見つからない場合や無効な場合、サーバーは
`[owl-server] plugins: ...`をログに出し、プラグインなしで起動を続けます。

### 子プロセスの環境変数

プラグインプロセスに渡される環境変数は次のものだけです。

- サーバープロセスからコピーした`PATH`、`HOME`、`LANG`（存在する場合）。
- そのプラグイン項目の`env`に指定した値。
- Owlが設定する予約変数：`OWL_API_BASE=http://127.0.0.1:<port>/api/v1`、
  設定されている場合の`OWL_API_TOKEN`、項目のnameを表す`OWL_PLUGIN_NAME`、
  起動前に作られる`OWL_PLUGIN_STATE_DIR=<dataDir>/plugins/<name>`。

サーバーの`process.env`にあるその他の変数は引き継ぎません。
プラグイン固有の秘密は、プラグインプロセス自身が自分の`cwd`にある
`.env`から読み込んでください。

### 起動・再起動・停止

サーバーのlisten後、`connectorManager.startAll()`の直後にプラグインを起動します。
プラグインのstdoutとstderrは1行ずつ`[plugin:<name>]`を付けてサーバーログに流します。

予期しない終了後は、1秒・2秒・4秒・8秒・16秒後に、最大5回まで再起動します。
10分間安定して動いた場合は再起動回数を数え直します。上限に達すると
エラーログを出して再起動をやめます。サーバー停止時はコネクタと同じタイミングで
プラグインを停止し、SIGTERMを送ります。既定の5秒以内に停止しなければSIGKILLを送り、
停止中は再起動しません。

### plugin-sdkの利用

`runPluginFromEnv`は環境変数から`PluginConfig`を作り、プラグインを起動します。

```ts
export async function runPluginFromEnv(factory: (config: PluginConfig) => OwlPlugin, env?: NodeJS.ProcessEnv): Promise<OwlPlugin>;
```

`OWL_API_BASE`は必須で、`core_api_base`になります。ない場合は分かりやすいエラーを出して
終了コード1で終了します。`OWL_API_TOKEN`は任意の`api_token`、
`OWL_WS_URL`は任意の`core_ws_url`になります。`OWL_PLUGIN_NAME`が`plugin_name`になります。
`OWL_PLUGIN_STATE_DIR`が設定されていれば、
`<OWL_PLUGIN_STATE_DIR>/state.json`を使う`FileConnectorStateStore`を設定します。
`start()`の後にSIGTERMまたはSIGINTを受けると、`stop()`を呼んで終了コード0で終了します。

```ts
import {
  BasePlugin,
  runPluginFromEnv,
  type OwlEvent,
  type PluginConfig,
} from '@owl/plugin-sdk';

class LogPlugin extends BasePlugin {
  readonly name: string;

  constructor(config: PluginConfig) {
    super(config);
    this.name = config.plugin_name;
  }

  async onEvent(event: OwlEvent): Promise<void> {
    console.log(JSON.stringify(event));
  }
}

void runPluginFromEnv((config) => new LogPlugin(config));
```

### 別リポジトリからSDKを使う

`owl-agents`と同じ親ディレクトリにある`my-private-plugins`から使う場合は、
まずowl-agents側でSDKをビルドします。

```sh
# owl-agents内で実行
pnpm --filter @owl/plugin-sdk build
```

次にプラグインリポジトリの`package.json`からローカルSDKを参照します
（パスはそのpackageのディレクトリからの相対パスです）。

```json
{
  "dependencies": {
    "@owl/plugin-sdk": "file:../owl-agents/packages/plugin-sdk"
  }
}
```

プラグインをビルドする前に、そのリポジトリで`npm install`を実行します。

### log-notifyサンプルのビルドと起動

サンプルはpnpmワークスペース外にあるため、ルートの`pnpm install`や
`pnpm build`には含まれません。`owl-agents`リポジトリのルートでSDKをビルドし、
サンプルのディレクトリ内で依存関係のインストールとビルドを行います。

```sh
pnpm --filter @owl/plugin-sdk build
cd examples/plugins/log-notify
npm install
npm run build
```

生成された`dist/index.js`は、設定ファイルがリポジトリのルートにある場合、
`command: "node"`、`args: ["dist/index.js"]`、`cwd: "examples/plugins/log-notify"`
として登録します。`OWL_PLUGINS_FILE`にそのファイルの絶対パスを指定してOwlを起動すると、
サーバーがプラグインを起動し、受信したイベントを1行ずつJSONでstdoutに出力します。

## Supervisor（任意）

クラッシュ時にサーバーを再起動するプロセスモニターです。

```bash
node apps/supervisor/dist/supervisor.js
```

## Workspace構成

| パス | パッケージ | 用途 |
|------|---------|---------|
| `packages/shared` | `@owl/shared` | 共有の型とcontract |
| `packages/db` | `@owl/db` | SQLiteデータベース層 |
| `packages/core` | `@owl/core` | ワークフローエンジンと状態管理 |
| `packages/agent-runtime` | `@owl/agent-runtime` | AIロールの実行（prompt builder、response parser、CLI provider（Claude・Codex・OpenCode・agy）の呼び出し） |
| `packages/connector-slack` | `@owl/connector-slack` | Slackコネクタ |
| `packages/connector-discord` | `@owl/connector-discord` | Discordコネクタ |
| `packages/plugin-sdk` | `@owl/plugin-sdk` | 外部プラグイン用SDK |
| `apps/server` | `@owl/server` | HTTP/WSサーバーとCLI |
| `apps/web` | `web` | Next.jsダッシュボード |
| `apps/supervisor` | `@owl-agent/supervisor` | プロセスモニター |
| `apps/connectors` | `@owl-agent/connectors` | SlackとDiscordのブリッジ |

## Providerモード

- **stub**: 開発/テスト用の固定レスポンス（AI呼び出しやprovider CLIは不要）
- **real**: 実際のAI実行のために、選択したProviderのCLI（`claude`、`codex`、`agy`など）をサブプロセスとして起動

決定論的なオフライン利用には`OWL_PROVIDER=stub`を設定します。real modeの場合は、
選択した`OWL_PROVIDER_ADAPTER`、モデル、実行ファイルを設定してください。Owlは起動時に
選択されたadapterのみをチェックします。provider CLIは外部依存であり、自動的には
インストールされません。両方の実行ファイルが利用可能な場合、既存のロールごとの
Claude/Codex設定は引き続きサポートされます。

### agy（Antigravity CLI）

agyは役割ごとのProviderとして選べます（**設定**で「Antigravity (agy)」を選びます）。起動時の
既定Providerにする場合は、`OWL_PROVIDER=real`、`OWL_PROVIDER_ADAPTER=agy-cli/v1`、
`OWL_PROVIDER_ID=agy`、`OWL_PROVIDER_MODEL`を設定します。agyに既定のモデルはありません。

- **実行ファイル**: `OWL_AGY_EXECUTABLE`に絶対パスを指定します。未設定なら`PATH`の`agy`を
  使います。
- **モデル**: 一覧は`agy models`の出力と、設定で追加したモデルです。`agy models`はサーバーの
  起動時に取ります。出力にないモデルは、**設定**の**プロバイダー**にある`agy`の「モデルリスト」へ
  足すと、選んで保存できます。agyが受け付けないIDは、実行時に失敗します。
- **Effort**: 努力の段階はモデルIDに含まれるため、選べません。
- **ログインと認証情報**: Owlは改造していないagyをヘッドレスで起動するだけで、agyの認証情報を
  読みません。ログインはOwnerがagyで行います。
- **Owner自身の設定**: agy全体の設定と指示ファイル（`AGENTS.md`、`GEMINI.md`、
  `settings.json`）は、OwlのTask実行にも適用されます。
- **ガードの確認**: Owlはagyを起動するたびに、本来の作業の前に確認のやりとりを1回行い、
  Owlのガードが効いていることを確かめます。確認が通らない場合、その実行は失敗になり、理由が
  表示されます。確認の分だけ、agyの実行ごとにモデルの呼び出しが1回増えます。実行中にフックが
  外れたことが実行後の照合で分かった場合も、失敗になります。
- **残るすき間**: 上の確認では防げない場合が2つあります。フックが読み込まれていないと、確認の
  コマンド（Owlの一時ディレクトリに空のファイルを作るだけ）や、同時に呼ばれたツールが、Owlが
  止める前に動くおそれがあります。実行の途中でフックが外れた場合は、実行後に見つけられますが、
  そのツールはすでに動いています。
- **agyを更新したら**: 使う前に、本物のagyでの確認テストを実行してください。
  `pnpm run test:prepare`のあと、
  `OWL_AGY_SMOKE_MODEL=<モデルID> node --test tests/agent/agy-harness.test.mjs`を実行します。
- **使えない機能**: OwlのMCPツール（memory、owl-api、design-mock、dispatch）と研究用
  サブエージェントは使えません。
- **使用量**: Coreの再起動直後に再開した1回は、使用量が多めに数えられます。

利用枠切れとログイン切れによる一時停止の設定は、[docs/operations.md](docs/operations.md)の
「Provider rate limits」を参照してください。

## サポート対象システムとデータ

macOS 14+とLinuxがサポートされています。Windowsは未サポート/実験的であり、
ここではWindows固有のプロセス、native依存、サービス統合は一切保証していません。

`OWL_DATA_DIR`は、SQLite、ログ、PID/stateファイル、アップロード、connectorの
メタデータ、settingsのための共通の永続データルートです。デフォルトは`OWL_ROOT`配下の
`./data`です。Connector Tokenは、カスタムのProvider API keyとともに、mode 600の
プロジェクト`.env`に保管されます。旧`.owl-data`ファイルは、正本のファイルが存在しない
場合にのみコピーされます。旧ディレクトリは削除も上書きもされません。既存の暗号化された
connector Vaultは、`OWL_SECRET_PASSPHRASE`が明示的に指定された場合に限り、一度だけの
マイグレーション用として受け付けられます。通常の起動でそれを尋ねられることはありません。

Owlが停止している間に、完全な`OWL_DATA_DIR`（`owl.sqlite`、settings、アップロードを
含む）と、connectorアクセスの復元が必要な場合はプロジェクトの`.env`をバックアップして
ください。secretsや`.env`はソースコード管理にコピーしないでください。

既知の制限: Typesafe API keyのsettings UIはマスクされた値を返し、keyはmode 0600の
settingsファイルに保存されます。Connector Tokenとカスタムのprovider API keyはmode 0600の
`.env`に保管されます。プロジェクトディレクトリへのアクセスを制限し、専用アカウントを
使用してください。

## ライセンス

[MIT](LICENSE)
