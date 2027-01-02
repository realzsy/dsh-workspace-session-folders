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

当会话的标题到达后（DSH 的确定性回退标题、LLM 自动生成的语义标题，或你手动为
会话改名），文件夹会自动重命名为「日期 + 对话主题」形式：

When the conversation's title lands (DSH's deterministic fallback, the
LLM-generated semantic title, or your own session rename), the folder is
renamed to match:

```
<工作区 / workspace>/<YYYY-MM-DD>-<对话主题 topic title>/
    e.g.  2026-12-03-墨水屏阅读器定制系统/
```

- 标题通过 DSH 的 `session/title` 事件获得。确定性 fallback（首条消息截断）
  先生效，让文件夹立刻有可读名称——即使后台的标题 LLM 请求失败、超时或未返回，
  文件夹也不会一直停留在「日期-会话ID」。
- 语义标题（LLM 生成或手动改名）稍后到达时，会再升级一次为最终主题名。
  语义标题命名后即固定：之后的标题变化不会再移动正在使用的路径；旧版本写下的
  最终标记同样保持不动。
- 恢复会话时，如果会话已有标题、但文件夹仍是「日期-会话ID」（例如此前被旧版
  跳过的 fallback 标题，或改名时目录被占用），插件会自动补做这次命名。
- 文件夹内的 `.session-folder.json` 标记文件记录归属会话；它同时让
  clear/compact 折叠掉目录事件后、以及重命名被中断后，会话能找回自己的
  真实文件夹，而不是重建一个副本。
- 会话 ID 决定初始文件夹名，确定性生成；目录切换通过
  `working-directory/change` 事件持久化。
- 子代理（subagent）继承父会话的实时工作目录，自动落在同一会话文件夹内。
- 共用的工具、素材等非会话专属文件仍可放在工作区根目录。
- 已存在的旧会话不会被重新分配或重命名文件夹。

Titles arrive through DSH's durable `session/title` events. The deterministic
fallback (truncated first message) names the folder provisionally, so it is
readable immediately even if the asynchronous title-LLM request fails, times
out, or never answers. When a semantic title (LLM-generated or a user rename)
lands later, the folder is upgraded once to that final topic. After a semantic
title has named the folder, later title changes never move an in-use path;
final markers written by earlier versions keep that same guarantee. On resume,
a session that already has a title but still sits in its `date-session id`
folder (for example a fallback title skipped by an older version, or a rename
blocked by a busy directory) is healed automatically. The `.session-folder.json`
marker inside each folder records its owning session; it also lets a
cleared/compacted session (whose working-directory event was folded away) or
an interrupted rename recover the real folder instead of creating a duplicate.
Subagents inherit the parent's live working directory and land inside the same
session folder. Shared, reusable assets can still live in the workspace root.
Existing conversations are never reassigned to new folders.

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
    titleNaming: true         # 标题到达后把文件夹重命名为「日期-主题」；
                              #  fallback 先命名，语义标题到达后再升级为最终名
                              #  (rename on title; fallback first, semantic final)
    maxTitleLength: 64        # 主题段的码点长度上限 (code-point cap)
    workspaces: []            # 可选白名单：仅这些工作区或其子目录启用（空/省略 = 全部）
                              #  optional allowlist of workspace roots (empty/omitted = all)
    excludeWorkspaces: []     # 可选排除名单：优先级高于白名单（空/省略 = 不排除）
                              #  optional exclusion roots; wins over the allowlist
```

### 限定工作区范围 / Scoping workspaces

`workspaces` 与 `excludeWorkspaces` 可填写绝对路径，字符串或字符串数组均可（单个字符串视为一项）。
匹配按路径段进行：`C:\a` 匹配自身及 `C:\a\sub`，不会匹配 `C:\ab`。
Windows 与 macOS 默认按大小写不敏感比较，Linux 按大小写敏感比较；已存在的路径同时以真实路径
（解析符号链接 / junction 后）比较，因此白名单写符号链接或其目标路径都能匹配。

- 省略、`null` 或空数组 `[]`：保持原有行为（白名单不限制；排除名单不排除任何工作区）。
- 非空白名单：仅允许与列表相等或位于其下的工作区获得会话文件夹、标题改名和系统提示指引；
  范围外会话静默留在工作区根目录，不创建任何文件夹。
- 非空排除名单：与列表相等或位于其下的工作区不启用，且排除优先于白名单。
- 非空白名单若没有任何可用绝对路径会 **fail closed**（不匹配任何工作区）并记录告警；
  排除名单无可用项时只告警、不排除。部分条目无效时会忽略无效项并对剩余可用项生效，
  同时记录告警。配置项类型完全错误（既非字符串也非数组）会告警并忽略该配置项。

`workspaces` and `excludeWorkspaces` accept absolute paths as a string or an array of strings
(a single string is one entry). Matching is on path-segment boundaries: `C:\a` matches itself
and `C:\a\sub`, not `C:\ab`. Windows and macOS compare case-insensitively; Linux compares
case-sensitively. Existing paths are also compared by their canonical real path (after resolving
symlinks/junctions), so an allowlist entry matches either the link or its target.

- Omitted, `null`, or `[]` keeps the previous unrestricted behavior.
- A non-empty allowlist limits assignment, title rename, and prompt guidance to listed workspaces
  and their descendants. Out-of-scope sessions silently stay in the workspace root.
- A non-empty exclusion list skips listed workspaces and their descendants; exclusions win over
  the allowlist.
- A non-empty allowlist with no usable absolute paths fails closed and logs a warning; an
  exclusion list with no usable paths warns and excludes nothing. Partially invalid lists ignore
  the invalid entries and log a warning. A completely wrong config type (neither string nor
  array) warns and is ignored (unrestricted for `workspaces`, nothing excluded for
  `excludeWorkspaces`).

## 限制 / Limitations

- 仅对「新建的顶层会话」生效；旧会话（插件 1.1 及更早创建的文件夹没有
  标记文件）不会被重命名，需要时可手动改名。
- 还没有收到任何标题（恢复时也无标题快照）的会话保持「日期-会话ID」形式，
  标题到达后会自动改名。
- 文件夹被占用（如某个终端仍在该目录内）时重命名会失败并告警，
  下一个标题事件或下次 resume 会自动恢复。
- 会话文件夹不会被自动清理；不需要时手动删除即可。
- 关闭插件后，新会话回到默认工作区根目录；已切换的会话目录保持不变。
- 配置了工作区白名单/排除名单后，范围外的会话（以及缩小名单后的旧会话）不会改变已有目录，
  也不会再执行标题改名或注入文件夹指引。

Only fresh top-level conversations are assigned. Folders created by plugin
1.1 and earlier carry no marker and are never renamed (rename them manually
if you want). Sessions that have not received any title yet (and have no
title snapshot on resume) keep the `date-session id` form until one arrives.
A rename blocked by a busy folder (e.g. a shell still cd'd inside) warns and
retries on the next title event or resume. Session folders are never cleaned
up automatically. Disabling the plugin leaves already-assigned directories in
place; new conversations return to the workspace root.
With a workspace allowlist or exclusion list, out-of-scope sessions (including
existing folders after narrowing the list) are left untouched: no reassignment,
no title rename, and no folder guidance.

## License

[MIT](LICENSE) © 2026 Sawyer Cheung
