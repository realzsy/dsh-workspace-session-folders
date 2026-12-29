# dsh-workspace-session-folders

[![awesome · DSH plugin](https://awesome-dsh-plugin.com/badge.svg)](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)

每个新会话一个独立工作区文件夹（日期 + 对话主题命名）—— DeepSeek Harness (DSH) host 插件。

One private workspace folder per new conversation, named by date and topic — a DeepSeek Harness (DSH) host plugin.

## 功能 / What it does

新建对话时，插件会在该会话的工作区根目录下直接创建一个专属文件夹，并把会话的
工作目录切换到该文件夹（模型会在系统提示中看到新目录，并在会话内收到一条
工作目录变更通知）：

When a conversation is created, the plugin creates a private folder directly
inside that session's workspace root and switches the session's working
directory to it (the system prompt reports the new directory, and the
conversation receives a working-directory change notice):

```
<工作区 / workspace>/<YYYY-MM-DD>-<会话ID session id>/
├── process/   过程文件与中间产物 (process files, intermediates)
└── output/    最终产物 (final deliverables)
```

当会话的主题标题生成后（LLM 自动生成的标题，或你手动为会话改名），文件夹会自动
重命名为「日期 + 对话主题」形式：

Once the conversation's topic title lands (the LLM-generated title, or your
own rename of the session), the folder is renamed to match:

```
<工作区 / workspace>/<YYYY-MM-DD>-<对话主题 topic title>/
    e.g.  2026-12-03-墨水屏阅读器定制系统/
```

- 标题通过 DSH 的 `session/title` 事件获得；首个「非 fallback」标题生效——
  确定性 fallback（首条消息截断）不会触发重命名，真正的主题标题才会。
- 每个会话最多重命名一次：之后的标题变化不会再移动正在使用的路径。
- 文件夹内的 `.session-folder.json` 标记文件记录归属会话；它同时让
  clear/compact 折叠掉目录事件后、以及重命名被中断后，会话能找回自己的
  真实文件夹，而不是重建一个副本。
- 会话 ID 决定初始文件夹名，确定性生成；目录切换通过
  `working-directory/change` 事件持久化。
- 子代理（subagent）继承父会话的实时工作目录，自动落在同一会话文件夹内。
- 共用的工具、素材等非会话专属文件仍可放在工作区根目录。
- 已存在的旧会话不会被重新分配或重命名文件夹。
- 可用 `workspaces` 配置把插件限定在指定工作区，也可用 `excludeWorkspaces`
  排除个别工作区（见下「配置」）：白名单外、或被排除的会话留在工作区根目录、
  也不注入文件归放指引。

Titles arrive through DSH's durable `session/title` events; the first
non-fallback title wins — the deterministic fallback (truncated first
message) is skipped, the semantic title is not. Each session renames at most
once, so later title changes never move an in-use path. The
`.session-folder.json` marker inside each folder records its owning session;
it also lets a cleared/compacted session (whose working-directory event was
folded away) or an interrupted rename recover the real folder instead of
creating a duplicate. Subagents inherit the parent's live working directory
and land inside the same session folder. Shared, reusable assets can still
live in the workspace root. Existing conversations are left untouched. The
optional `workspaces` allowlist (see Configuration) scopes all of this to
chosen workspaces: only sessions in a listed workspace (or nested under
one) get a folder, a title rename, and the file-placement guidance.

## 安装 / Install

```sh
# 从 GitHub / from GitHub
dsh plugin --profile <profile> add https://github.com/realzsy/dsh-workspace-session-folders

# 从 npm / from npm
dsh plugin --profile <profile> add dsh-workspace-session-folders
```

`<profile>` 是你的 DSH profile 名（桌面版为 `desktop`）；安装后重启 DSH
或等待 HMR 生效即可。`<profile>` is your DSH profile name (`desktop` for
the desktop client); restart DSH or let HMR apply the install.

## 配置 / Configuration

配置写在用户自己的 profile 补丁层（`cordis.patch.yml`），升级不会丢失：

Override in your profile's `cordis.patch.yml` layer (survives upgrades):

```yaml
- id: workspace-session-folders
  config:
    enabled: true            # 总开关 (master switch)
    rootName: ''              # '' (默认) = 文件夹直接放工作区根目录；
                              #  填名字如 'sessions' 则在该子目录下嵌套
    subfolders: [process, output]  # 子目录 (subfolder names; [] = none)
    readme: true              # 在会话文件夹写 README.md 存根 (write README stub)
    promptSection: true       # 注入文件归放指引到系统提示 (model guidance)
    titleNaming: true         # 标题到达后把文件夹重命名为「日期-主题」
                              #  (rename folder to date-topic form)
    maxTitleLength: 64        # 主题段的码点长度上限 (code-point cap)
    workspaces: []            # 工作区白名单 (workspace allowlist; 见下)
    excludeWorkspaces: []     # 工作区排除名单 (workspace exclusions; 见下)
```

`workspaces` 是可选的工作区白名单，填绝对路径列表（单个字符串也可以），例如：

```yaml
    workspaces:
      - 'C:\Users\me\OneDrive\Documents\deepseek-harness\scratch'  # 该工作区及其嵌套工作区
      - '/home/me/notes'
```

省略或 `[]` 表示不限制（所有工作区，默认行为）。非空时，只有工作区根目录
等于列表中某项、或位于某项之下的会话才会得到专属文件夹、标题重命名与提示
指引；其余会话保持在工作区根目录工作。比较会先标准化路径（`resolve`、去尾
分隔符；Windows 下不区分大小写）。相对路径、空项等不可用条目会被忽略；若
列表非空但没有任何可用绝对路径，则插件不匹配任何工作区并在启动时告警
（fail closed，避免拼写错误静默失效为「全部生效」）。

`workspaces` is an optional workspace allowlist of absolute paths (a single
string works too), e.g. the snippet above. Omitted or `[]` means
unrestricted — every workspace, the previous default behavior. When
non-empty, only sessions whose workspace root equals a listed path or sits
nested under one get a session folder, the topic-title rename, and the
file-placement prompt guidance; other sessions stay in their workspace
root. Paths are compared after normalization (`resolve`, trailing
separators stripped, case-insensitive on Windows). Unusable entries
(relative paths, blanks, non-strings) are ignored; a non-empty list with
no usable absolute path at all matches no workspace and warns at startup
(fail closed, so a typo cannot silently widen back to “everywhere”).

`excludeWorkspaces` 用相同的匹配规则列出要跳过的工作区：命中的会话不会
得到专属文件夹、标题重命名和提示指引（排除优先于白名单）。省略或 `[]` 表示
不排除。它适合「默认全开、只对个别工作区关闭」的用法，比如某个已有自有
目录约定的项目工作区。非空但没有可用绝对路径的列表会告警且不排除任何
工作区。

`excludeWorkspaces` uses the same matching to list workspaces to skip: a
matching session gets no folder, no title rename, and no prompt guidance
(an exclusion wins over the allowlist). Omitted or `[]` excludes nothing.
Use it for “on everywhere except these workspaces” setups, e.g. a project
workspace that already has its own folder convention. A non-empty list
with no usable absolute path warns and excludes nothing.

## 限制 / Limitations

- 仅对「新建的顶层会话」生效；旧会话（插件 1.1 及更早创建的文件夹没有
  标记文件）不会被重命名，需要时可手动改名。
- `workspaces` / `excludeWorkspaces` 在插件启动时读取；修改后需重启 DSH 或等 HMR 重新加载。
  白名单收窄后，已有会话文件夹不会被删除或改名，只是不再重命名。
- 没有 LLM 标题且从未改名的会话保持「日期-会话ID」形式。
- 文件夹被占用（如某个终端仍在该目录内）时重命名会失败并告警，
  下一个标题事件或下次 resume 会自动恢复。
- 会话文件夹不会被自动清理；不需要时手动删除即可。
- 关闭插件后，新会话回到默认工作区根目录；已切换的会话目录保持不变。

Only fresh top-level conversations are assigned. Folders created by plugin
1.1 and earlier carry no marker and are never renamed (rename them manually
if you want). Sessions without an LLM title that were never renamed keep the
`date-session id` form. `workspaces`/`excludeWorkspaces` are read at plugin startup; changing them
needs a restart or HMR reload. Narrowing the allowlist later never deletes
or renames existing folders — it only stops further renames. A rename
blocked by a busy folder (e.g. a shell still
cd'd inside) warns and retries on the next title event or resume. Session
folders are never cleaned up automatically. Disabling the plugin leaves
already-assigned directories in place; new conversations return to the
workspace root.

## License

[MIT](LICENSE) © 2026 Sawyer Cheung
