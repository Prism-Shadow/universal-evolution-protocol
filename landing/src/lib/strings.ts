/**
 * Bilingual copy for the standalone RSI API landing page: Chinese dictionary `zh` plus the live
 * mutable `S` binding swapped by `SiteLocaleProvider`.
 */
import type { SiteLocale } from "../ui";
import { en } from "./strings-en";

export const zh = {
  nav: {
    architecture: "架构闭环",
    contract: "协议契约",
    quickstart: "快速接入",
    readOn: "延伸阅读",
    spec: "规范文档",
    github: "GitHub 仓库",
  },
  theme: {
    label: "主题",
    light: "浅色",
    dark: "深色",
    system: "跟随系统",
  },
  lang: {
    label: "语言",
    zh: "中文",
    en: "English",
    system: "跟随系统",
  },
  copy: {
    copy: "复制",
    copied: "已复制到剪贴板",
  },
  hero: {
    externalLink: {
      title: "即将前往外部链接",
      body: "该链接将打开以下外部地址：",
      cancel: "取消",
      open: "继续打开",
    },
  },
  footer: {
    tagline: "RSI API v1 — 跨 Agent Harness 的可验证自进化协议",
    spec: "PRFC-0028 规范",
    penguin: "PenguinHarness",
    github: "GitHub",
  },

  rsiApi: {
    title: "RSI API：跨 Harness 可验证自进化协议",
    description:
      "采集真实交互、诚实表达信息缺口、在隔离基准上证明更好后再原子写回：让任何外部 Agent 安全接入同一套自进化闭环。",
    markName: "Recursive Self-Improvement API",
    headline: "跨 Harness 的可验证自进化协议",
    subline: "采集真实交互、诚实标注信息缺口，在隔离基准上证明更好后再原子写回。",
    lineage: {
      lead: "基于 ",
      link: "AMSP",
      tail: " 记录，内置 Codex CLI 和 Penguin 驱动。其他来源可通过只读 SDK 接入。",
    },
    browseContract: "浏览协议契约",
    copyPrompt: "复制 Adapter 提示词",
    copied: "已复制",
    agentPrompt: (specUrl: string) =>
      `请先阅读 PRFC-0028（RSI API v1 规范）：${specUrl}，然后为目标 Agent Harness 实现一个符合 /v1 协议的薄 Adapter。\n\n接入与实现要求：\n1. 先实现只读接入，使用 @prismshadow/rsi-adapter/sdk 提供 GET /v1/info、GET /v1/traces 和 GET /v1/traces/{session_id}。仅声明实际支持的能力。按需扩展 traces.push、hooks、skills、targets/1 和异步评测。\n2. 仅使用 Bearer Token + JSON（按 control 与 ingest scope 分权）。L3 接收端绑定 127.0.0.1:7373，L2 Adapter 绑定 127.0.0.1:7374。\n3. 使用跨重启稳定的 source_id（严禁使用 cwd），由单实例单调递增分配 revision 并计算 content_sha256 与 metadata_sha256。\n4. 严格区分五域四态 visibility（available / partial / unavailable / unknown）；unknown 或 unavailable 必须省略对应字段并附 Gap，严禁派生为 0 或 []。\n5. 如需写回，skills.push 仅允许 mode="merge" 且 backup_before_write=true，先执行 VerificationProof 8 步校验与 base_hashes 乐观锁校验，再通过 staging 备份与原子 rename 写入。`,

    player: {
      label: "协议闭环回放",
      scenarios: {
        verified_push: "验证写回",
        partial_gaps: "不完整数据",
        conflict_rollback: "冲突与回滚",
      },
      pause: "暂停",
      play: "播放",
      wireLabel: "协议通信 (/v1)",
      stateLabel: "实时状态与门禁判定",
      sourceLabel: "来源能力",
      accessLevels: {
        white_box: "白盒",
        gray_box: "灰盒",
        black_box: "黑盒",
      },
      domainsLabel: "轨迹数据完整度",
      domains: {
        messages: "对话消息",
        tool_calls: "工具调用",
        skill_usage: "Skill 证据",
        subagents: "子会话",
        raw_log: "原始日志",
      },
      visibility: {
        available: "可用",
        partial: "部分",
        unavailable: "不可用",
        unknown: "未知",
      },
      unknownRule: "未知项直接省略字段，不把「没读到」伪造成 0 或空数组 []",
      omittedLabel: "已省略字段",
      gapsLabel: "内容缺口 (Gap)",
      syncLabel: "同步与 Hook 队列",
      syncStates: {
        synced: "已同步",
        pending: "待送达",
        stale: "已过期",
      },
      pendingLabel: (count: number) => `待确认积压 ${count} 条`,
      proofLabel: "VerificationProof 门禁",
      proofStepsCount: (passed: number, total: number) => `8 步校验 ${passed}/${total}`,
      scoreCompare: (v0: number, v1: number, delta: number) =>
        `v0 ${v0.toFixed(1)} -> v1 ${v1.toFixed(1)} (+${delta.toFixed(1)})`,
      conflictLabel: "乐观锁冲突拦截",
      conflictDetail: (expected: string, actual: string) =>
        `基线期望 ${expected}，当前实际 ${actual}`,
      refreshedLabel: (hash: string) => `已拉取最新基线 ${hash}`,
      receiptLabel: "原子写回与回滚回执",
      backupLabel: "备份标识",
      restoredLabel: "已原子恢复",
      legend: {
        discovery: "能力发现",
        traces: "轨迹同步",
        hooks: "Hook 队列",
        skills: "门禁与写回",
        error: "冲突拦截",
      },
    },

    architecture: {
      title: "三层解耦架构与 6 步闭环",
      subtitle:
        "外部 Harness 保持零阻塞运行，由薄 Adapter 翻译为统一的 /v1 契约，平台在物理隔离的 rsi_* 表空间与隔离 Runner 内完成基准冻结、离线优化与 VerificationProof 签发。切换接入层级查看各步可用性与轨迹数据完整度。",
      perspectiveLabel: "接入层级视角",
      accessLevels: {
        white_box: "白盒 white_box",
        gray_box: "灰盒 gray_box",
        black_box: "黑盒 black_box",
      },
      lanes: {
        harness: {
          title: "L1 外部 Harness",
          subtitle: "Codex CLI / Penguin / 自定义",
          note: "观察型 Hook 空 stdout 且 exit 0，主流程零阻塞",
        },
        adapter: {
          title: "L2 薄 Adapter 边界",
          subtitle: "暴露 /v1 契约",
          note: "持久化本地队列、分配单调 revision、执行 8 步 Proof 校验",
        },
        platform: {
          title: "L3 RSI 内部平台",
          subtitle: "rsi_* 独立表空间与隔离评测",
          note: "冻结 Benchmark、离线迭代 v1、签发 VerificationProof",
        },
      },
      steps: {
        1: { title: "1. 能力发现", detail: "探测 source_id、连接方向、能力位与默认五域可见性" },
        2: {
          title: "2. 历史拉取",
          detail: "按分页发现会话并读取 SessionSnapshot，进程内走共用合并逻辑",
        },
        3: {
          title: "3. 增量推送与 Hook",
          detail: "运行中写入本地持久队列并推送 delta 或 snapshot，显式区分信任四态",
        },
        4: {
          title: "4. Benchmark 冻结 Pin",
          detail: "按 (source_id, session_id, revision, content_sha256) 锁定评测尺子",
        },
        5: {
          title: "5. 拉取基线与隔离迭代",
          detail: "完整拉取目录包锁定 v0，在隔离环境基于同一 Benchmark 迭代 v1",
        },
        6: {
          title: "6. 先验后写与回滚",
          detail: "通过 8 步 Proof 与 base_hashes 校验后备份替换，异常时原子恢复",
        },
      },
      availability: {
        available: "可用",
        conditional: "按能力位开放",
        unsupported_501: "501 不支持",
      },
      domainsLabel: "轨迹数据完整度",
      domains: {
        messages: "对话消息",
        tool_calls: "工具调用",
        skill_usage: "Skill 证据",
        subagents: "子会话",
        raw_log: "原始日志",
      },
      visibility: {
        available: "available",
        partial: "partial",
        unavailable: "unavailable",
        unknown: "unknown",
      },
      boxNotes: {
        white_box: "全方法可用，五域通常为 available，支持完整轨迹归因与自动化闭环写回。",
        gray_box:
          "harness.info 与 traces.* 必备，hooks/skills 按能力位开放；partial 域携带 Gap，写回仍强制要求 VerificationProof。",
        black_box:
          "Hook 与 Skill 写回返回 501 unsupported_capability；仅做输入输出评分，严禁声称 Skill 归因。",
      },
      attributionLabel: "Skill 归因",
      attributionAllowed: "允许（基于确定性或标注启发式证据）",
      attributionBlocked: "禁止（仅做输入输出黑盒评分）",
      writebackLabel: "Skill 自动写回",
      writebackAllowed: "允许（须通过 VerificationProof 与基线校验）",
      writebackBlocked: "不可写（返回 501）",
      focusStepHint: "点击任意步骤高亮对应架构链路",
      clearFocus: "显示全部链路",
      diagram: {
        ariaLabel: "RSI API v1 三层解耦与 6 步闭环动态架构图",
        pause: "暂停流动",
        play: "播放流动",
        l1Title: "L1 外部 Harness",
        l1Badge: "照常运行，零阻塞采集",
        l2Title: "L2 Adapter 翻译层",
        l2Badge: "薄适配：只翻译，不改写",
        l3Title: "L3 内部自进化平台",
        l3Badge: "采集、冻结、优化、验证",
        harnessRuntime: {
          title: "Harness 运行",
          line: "Codex CLI / Penguin / HTTP",
        },
        observerHook: {
          title: "观察型 Hook",
          line: "空 stdout / exit 0，不改行为",
        },
        sessionsLogs: {
          title: "会话与日志",
          line: "消息、工具、子会话与 Skill 证据",
        },
        liveSkills: {
          title: "线上 Skill 目录",
          line: "SKILL.md + scripts + references",
        },
        unifiedReader: {
          title: "统一读取器 + 本地队列",
          line: "单调 revision，断网缓冲重推",
        },
        tracesPush: {
          title: "3. traces.push",
          line: "delta / snapshot，ingest token",
        },
        tracesPull: {
          title: "1. harness.info / 2. traces.pull",
          line: "发现会话并按 ID 拉完整快照",
        },
        skillsOps: {
          title: "5. skills.pull / 6. push & rollback",
          line: "整包备份与原子目录替换",
        },
        receiver: {
          title: "3. 接收端",
          line: "revision + 双摘要仲裁后 ack",
        },
        historyImport: {
          title: "1 & 2. 历史导入",
          line: "按 ID 拉取后走同一合并规则",
        },
        rsiStore: {
          title: "rsi_* 独立存储",
          line: "rsi_sources / sessions / revisions",
        },
        frozenBenchmark: {
          title: "4. 冻结 Benchmark",
          line: "revision + sha256 pin 锁定尺子",
        },
        offlineOpt: {
          title: "隔离优化区",
          line: "v0 基线迭代 v1，同配置 runs >= 2",
        },
        proofGate: {
          title: "6. VerificationProof 闸门",
          line: "8 步校验，regressions = []",
        },
        realtimeEvents: "实时事件",
        historyRead: "历史会话",
        pushEdge: "3. 推送",
        pullEdge: "1 & 2. 拉取",
        ackEdge: "ack",
        sameMerge: "同一合并规则",
        freezeEdge: "4. 冻结",
        optimizeEdge: "同基准迭代",
        candidateEdge: "v1 + 指标",
        proofEdge: "6. Proof + base_hashes",
        skillIoEdge: "5. 读 v0 / 6. 写回 v1",
        redlinesTitle: "五条架构红线",
        redlines: [
          "非阻塞采集",
          "单源版本仲裁",
          "缺口显式不造假",
          "先验后写可回滚",
          "评测隔离防泄题",
        ],
        collectFlow: "采集与推送",
        optimizeFlow: "冻结与离线优化",
        writebackFlow: "验证与安全写回",
        inboundPull: "平台入站拉取",
        pulseNote: "流动光点表示数据方向",
      },
    },

    contract: {
      title: "协议契约与核心模型",
      subtitle:
        "浏览 18 个 HTTP 操作与 4 个核心模型。多个权限满足其一即可。调用前请通过 /v1/info 确认能力。",
      choose: "选择契约条目",
      families: {
        discovery: "能力发现",
        hooks: "Hook 管理",
        traces: "轨迹同步",
        skills: "Skill 管理",
        extension: "可选扩展",
        model: "核心数据模型",
      },
      kinds: {
        method: "协议方法",
        model: "数据模型",
      },
      providers: {
        adapter: "Adapter 提供",
        rsi_receiver: "RSI 接收端提供",
        shared: "双端共享模型",
      },
      meta: {
        provider: "提供方",
        idempotency: "幂等性",
        scope: "凭据 Scope",
      },
      exampleLabel: "JSON 示例节选",
      fieldsLabel: "字段说明",
      head: {
        field: "字段",
        type: "类型",
        required: "必填",
        meaning: "说明",
        example: "示例值",
      },
      required: "必填",
      optional: "可选",
      items: {
        "harness.info": {
          summary:
            "探测外部 Harness 身份、稳定 source_id、连接方向、接入层级、能力位与五域默认可见性。",
          fields: {
            protocol_version: '协议版本，固定为 "v1"，须与路径 /v1 一致。',
            source_id: "Adapter 实例稳定标识（机器 + home + profile），跨重启不变，严禁使用 cwd。",
            harness_type: "闭合来源枚举：codex、claude_code、opencode、penguin 或 custom。",
            harness_version: "外部 Harness 自身版本号（与 Adapter 版本分离）。",
            connection_modes: '支持的连接方向；仅出站部署声明为 ["push"]。',
            access_level: "接入层级摘要：white_box、gray_box 或 black_box。",
            capabilities: "逐项布尔或数组能力声明，实际可调方法由连接方向与能力位共同决定。",
            default_visibility: "五域默认可见性基线；单次快照只可比默认值更弱，不可更强。",
          },
        },
        "hooks.install": {
          summary: "按 hook_id 备份原配置后增量挂载运行中观察型 Hook，支持 dry_run 预览。",
          fields: {
            "request.hook_id": "Hook 唯一标识，用于幂等重装与精准卸载。",
            "request.event": "订阅的原生事件：Stop 或 SessionEnd。",
            "request.delivery": "投递模式；当前实现仅支持 local_buffer。",
            "request.dry_run": "为 true 时仅校验并返回预期改动，不实际写入配置文件。",
            "response.changed": "本次调用是否实际改变了宿主机配置。",
            "response.dry_run": "该响应是否为 dry_run 预览。",
            "response.hook.hook_id": "被安装 Hook 的标识。",
            "response.hook.status":
              "RSI 协议层运行态：not_installed、pending_trust、active 或 broken。",
            "response.hook.trust_status":
              "Adapter 如实上报的原生信任态：managed、trusted、untrusted、modified 或 unknown。",
            "response.hook.delivery":
              "Adapter 侧队列进度（source_revision、pending_count、buffer_bytes）。",
            "response.changes": "被修改的配置字段摘要列表。",
          },
        },
        "hooks.status": {
          summary: "返回 Hook 协议运行态、外部原生信任态、hash 比对与本地缓冲积压状态。",
          fields: {
            "hooks[].hook_id": "Hook 唯一标识。",
            "hooks[].status": "协议层运行态；来源未信任或 hash 变更时自动进入 pending_trust。",
            "hooks[].trust_status":
              "Adapter 如实上报的原生信任态：managed、trusted、untrusted、modified 或 unknown。",
            "hooks[].current_hash": "当前磁盘上 Hook 定义的内容摘要。",
            "hooks[].trusted_hash": "用户或托管策略最近一次确认信任的摘要。",
            "hooks[].is_managed": "是否由系统或企业策略托管免人工确认。",
            "hooks[].delivery":
              "Adapter 侧队列进度（source_revision、pending_count、buffer_bytes）。",
            "hooks[].action_required": "当需要用户操作时给出明确动作标识（如 trust_hook）。",
          },
        },
        "hooks.uninstall": {
          summary:
            "hook_id 由 DELETE 路径参数给出，请求体仅含 purge_buffer；摘除 Hook 并恢复备份配置，默认保留未送达的本地缓冲。",
          fields: {
            "request.purge_buffer": "是否清空未送达缓冲；默认 false，设为 true 需显式确认。",
            "response.hook_id": "被摘除 Hook 的标识，与路径参数一致。",
            "response.removed": "是否已成功摘除目标 Hook。",
            "response.purged_count": "随本次卸载清除的未送达缓冲条数。",
          },
        },
        "traces.list": {
          summary:
            "按来源活跃时间倒序与页码翻页发现外部会话摘要，可按 workspace 过滤，不设公开 cursor。",
          fields: {
            "request.page": "页码，从 1 开始。",
            "request.page_size": "每页条目数（1..200，默认 50）。",
            "request.workspace": "按工作区路径过滤会话。",
            "response.sessions":
              "按 (source_updated_at DESC, source_id ASC, session_id ASC) 排序的摘要列表。",
            "response.sessions[].session_id": "来源原生 opaque 会话 ID。",
            "response.sessions[].source_id": "Adapter 跨重启稳定标识。",
            "response.sessions[].harness_type": "来源 Harness 枚举。",
            "response.sessions[].status":
              "会话运行态：running、idle、completed、interrupted 或 unknown。",
            "response.sessions[].started_at": "开始时间的来源，如 rollout 或 session_index。",
            "response.sessions[].source_updated_at": "来源侧最后更新时间（UTC ISO 8601）。",
            "response.sessions[].workspace": "会话工作区路径，仅在来源上报时出现。",
            "response.sessions[].parent_session_id": "父会话 ID；无分叉或子会话时为 null 或省略。",
            "response.page": "当前页码。",
            "response.page_size": "当前页条目数。",
            "response.has_more": "是否还有下一页。",
          },
        },
        "traces.pull": {
          summary:
            "按 session_id 纯读完整 SessionSnapshot，平台取回后在进程内走与 traces.push 共用的合并入库逻辑。",
          fields: {
            "request.session_id": "目标外部会话原生 ID。",
            "request.include_raw_path":
              "是否在 raw_log 可见时返回 raw_path（平台不直接打开原文件）。",
            "response.snapshot": "完整版本化 SessionSnapshot 对象。",
          },
        },
        "traces.push": {
          summary:
            "由 RSI 接收端暴露，按单调 revision 与双摘要接收 delta 或 snapshot，事务提交后返回 ack。",
          fields: {
            "request.mode":
              "推送模式：严格前缀追加用 delta，turn 变化、压缩或可见性升降级必发 snapshot。",
            "request.source_id": "来源 Adapter 的稳定 source_id，须与凭证绑定来源一致。",
            "request.strict": "为 true 时收到旧版返回 409 snapshot_stale 而非 stale_ignored。",
            "request.snapshot": "snapshot 模式下的完整 SessionSnapshot。",
            "request.base_revision": "delta 模式下必填，须等于接收端当前 stored_revision。",
            "request.header": "delta 模式下的 SnapshotHeader（身份、revision 与可见性）。",
            "request.append_records": "delta 模式下追加的 AmspRecord 列表。",
            "request.connection": "可选的连接能力摘要（ConnectionSummary）。",
            "response.accepted": "仲裁结果：stored、duplicate 或 stale_ignored。",
            "response.stored_revision": "接收端当前持久化保存的最高 revision。",
            "response.sync":
              "接收端返回的交付同步态（synced、pending 或 stale 及 stored_revision）。",
          },
        },
        "skills.pull": {
          summary: "按名称或默认作用域拉取完整目录包 SkillBundle[]，用于锁定离线优化基线 v0。",
          fields: {
            "request.agent_id": "可选目标 Agent 标识。",
            "request.names": "指定拉取的 Skill 名称列表；省略时拉取全部可读作用域下的 Skill。",
            "response.pulled_at": "拉取快照的 UTC ISO 8601 时间戳。",
            "response.skills": "完整目录包数组，每个包内含规范化排序计算出的 content_sha256。",
          },
        },
        "skills.push": {
          summary:
            "v1 每次限推 1 个包、强制集合级 merge 与 backup_before_write=true；先校验 Proof 与基线再原子替换。",
          fields: {
            "request.agent_id": "可选目标 Agent 标识。",
            "request.mode": '固定为 "merge"：只增改本次提交的 Skill，不动宿主机其他目录。',
            "request.skills": "长度固定为 1 的 SkillBundle 数组，单目录内部整包原子替换。",
            "request.base_hashes":
              '拉取 v0 时锁定的摘要映射，新增时对应值为 "absent"；不匹配报 409。',
            "request.request_id":
              "写回幂等键，同 key 同 payload 重放返回原回执，异 payload 报 409。",
            "request.verification": "平台签发的 VerificationProof，Adapter 执行 8 步确定性校验。",
            "request.rollout_stage": "本次上线观测阶段标签（如 canary）。",
            "request.backup_before_write": "v1 强制为 true，写入前须 staging 备份原目录。",
            "request.dry_run": "为 true 时仅预演 diff，不写入磁盘或消费 request_id。",
            "response.backup_id": "生成的备份 ID，供 skills.rollback 原子恢复。",
            "response.applied": "本次成功原子写入的 Skill 名称列表。",
            "response.skipped": "因无需变更或策略跳过而未写入的 Skill 名称列表。",
            "response.conflicts":
              "与当前磁盘状态冲突的 Skill 列表（name、base_hash、current_hash）。",
            "response.diffs": "每个 Skill 的文件级变更明细列表。",
            "response.diffs[].name": "变更明细对应的 Skill 名称。",
            "response.diffs[].added": "新增的相对文件路径列表。",
            "response.diffs[].modified": "修改的相对文件路径列表。",
            "response.diffs[].removed": "删除的相对文件路径列表。",
            "response.bundle_hashes": "写入后各 Skill 名称到整包摘要的映射。",
            "response.trust_state":
              "外部来源对新 Skill 的生效态：active、pending_trust 或 rejected。",
            "response.already_applied": "同 request_id 重放命中既有回执时为 true。",
          },
        },
        "skills.rollback": {
          summary:
            "校验 expected_current_hashes 防覆盖后续人工改动后，按 backup_id 原子恢复旧版 Skill 目录。",
          fields: {
            "request.backup_id": "待恢复的备份标识。",
            "request.names": "可选指定恢复的 Skill 子集。",
            "request.expected_current_hashes": "当前线上目录预期摘要，防止覆盖他人并发修改。",
            "response.restored": "已原子恢复的 Skill 名称列表。",
            "response.removed": "因备份中不存在而被移除的 Skill 名称列表。",
            "response.current_hashes": "回滚后各 Skill 名称到当前整包摘要的映射。",
            "response.trust_state":
              "回滚后外部来源对 Skill 的生效态：active、pending_trust 或 rejected。",
            "response.already_restored": "当前已等于目标备份时幂等返回 true。",
          },
        },
        "eval.run": {
          summary:
            "可选扩展接口：在隔离真机环境运行单个测试用例并返回 session_id，完整轨迹通过 traces.pull 读取。",
          fields: {
            "request.case_id": "Benchmark 用例标识。",
            "request.prompt": "本次用例输入提示词。",
            "request.candidate_skills": "本轮注入隔离 Runner 的完整候选 SkillBundle 数组。",
            "request.timeout_s": "单用例超时秒数。",
            "request.run_id": "支持去重时，相同请求复用同一标识。",
            "request.async": "为 true 时立即返回 202 与 job_id，后台执行并可通过 eval.jobs.get 查询。",
            "response.status": "执行状态：completed、failed 或 timeout。",
            "response.session_id": "生成的隔离会话 ID，平台据此调用 traces.pull。",
            "response.duration_ms": "用例运行耗时（毫秒）。",
            "response.cost_usd": "可选估算费用（美元）。",
            "response.artifacts": "评测工作区留下的文件清单及摘要。",
            "response.artifacts[].rel_path": "产物相对路径。",
            "response.artifacts[].bytes": "产物字节数。",
            "response.artifacts[].sha256": "产物内容摘要。",
            "response.candidate_hashes": "已应用的候选 Skill 名称到整包摘要的映射。",
            "response.job_id": "异步受理（202）时返回的任务标识。",
            "response.state": "异步受理时的初始状态 queued 或 running。",
          },
        },
        "project.catalog": {
          summary: "列出项目适配器中的本地 Skill 和会话元数据。",
          fields: {
            "request.cwd": "工作树内的相对目录。",
            "request.range": "仅当前目录或整个工作树的会话。",
            "request.page": "从 1 开始的页码。",
            "response.targets": "Skill 路径和绑定版本。",
            "response.sessions": "仅会话元数据。",
            "response.has_more": "是否还有下一页。",
          },
        },
        "project.excerpts": {
          summary: "预览用户消息需要单独权限，完整会话保留在本地。",
          fields: {
            "request.cwd": "工作树内的相对目录。",
            "request.range": "仅当前目录或整个工作树的会话。",
            "request.session_id": "从项目目录选择会话。",
            "response.excerpts": "可选择的用户消息片段。",
          },
        },
        "targets.list": {
          summary: "分页列出当前作用域内的目标。使用返回的能力决定能否评测或发布。",
          fields: {
            "request.kind": "按目标类型筛选。",
            "response.targets": "本页的目标描述。",
            "response.has_more": "是否还有下一页。",
          },
        },
        "targets.pull": {
          summary: "按目标 ID 读取资产。生成候选时保留返回的绑定版本。",
          fields: {
            "request.target_id": "从 targets.list 获取。",
            "response.binding_version": "绑定标识、摘要和代次。",
          },
        },
        "targets.push": {
          summary: "提交候选与签名证明。按策略附上 grant_ref。示例省略签名和资产内容。",
          fields: {
            "request.request_id": "相同请求重试时复用。",
            "request.candidate": "基线绑定、变更和候选摘要。",
            "request.verification": "签名的目标证明。",
            "response.restore_ref": "保留以供回滚。",
          },
        },
        "targets.rollback": {
          summary: "回滚前核对当前绑定。按策略提供独立的回滚授权。",
          fields: {
            "request.request_id": "回滚请求标识。",
            "request.binding_id": "待恢复的绑定。",
            "request.expected_current": "须与当前版本匹配。",
            "request.restore_ref": "写入回执中的恢复引用。",
            "request.reason": "回滚原因。",
          },
        },
        "eval.jobs.get": {
          summary: "用异步 eval.run 返回的 job_id 查询。终态为 completed、failed 或 timeout，检查 result 或 error。",
          fields: {
            "response.job_id": "路径参数中的任务标识。",
            "response.state": "排队、运行或终态。",
            "response.created_at": "创建时间。",
            "response.updated_at": "最近更新时间。",
          },
        },
        SessionSnapshot: {
          summary:
            "版本化会话快照与五域四态可见性模型，以 (source_id, session_id) 与单调 revision 仲裁乱序。",
          fields: {
            session_id: "来源原生 opaque 会话 ID。",
            source_id: "Adapter 跨重启稳定标识。",
            harness_type: "来源 Harness 枚举。",
            harness_version: "外部 Harness 自身版本号（与 Adapter 版本分离）。",
            workspace: "会话工作区路径，仅在来源上报时出现。",
            forked_from_id: "分叉来源会话 ID。无分叉时为 null 或省略。",
            started_at_source: "开始时间的来源，如 rollout 或 session_index。",
            child_sessions: "子会话引用列表。unknown 或 unavailable 时省略本字段并记 Gap。",
            "child_sessions[].source_id": "子会话所在 Adapter 的 source_id。跨来源时填写。",
            "child_sessions[].relation": "与父会话的关系，例如 subagent。",
            normalization: "native（Penguin 原生）或 normalized（外部转换，未知省略并记 gap）。",
            status: "会话运行态：running、idle、completed、interrupted 或 unknown（不设 failed）。",
            revision: "Adapter 持久化单调版本号（>= 1）。",
            content_sha256: "覆盖五域过滤后有效 records 的内容摘要。",
            metadata_sha256: "覆盖身份、时间边界、状态、父子关系与 visibility/gaps 的元数据摘要。",
            records: "按分片索引与行序排列的 AmspRecord[]，严禁按时间戳重排。",
            visibility: "messages、tool_calls、skill_usage、subagents、raw_log 五域四态对象。",
            gaps: "partial/unavailable/unknown 域对应的结构化缺口列表，严禁含脱敏原文。",
            active_skills: "仅收录层 2/3 证据支撑的 Skill 名称，与 skill_evidence 去重集合一致。",
            skill_evidence: "Skill 加载与显式调用的确定性或启发式证据链。",
            sync: "仅由 RSI 接收端填写的交付同步态（synced/pending/stale），不覆盖内容可见性。",
            integrity: "读取完整性计数（如 dropped_lines、torn_tail）。",
          },
        },
        SkillBundle: {
          summary: "自包含 Skill 目录传输包，按 NFC 排序的 rel_path 计算整包 content_sha256。",
          fields: {
            name: "Skill 目录名（^[A-Za-z0-9_-]+$）。",
            kind: '资产类型，v1 仅支持 "skill"。',
            description: "人类可读描述。",
            version: "自报版本号，不作为内容身份。",
            content_sha256: "按规范化 rel_path UTF-8 排序重算的整包摘要。",
            files:
              "完整普通文件清单（必含根 SKILL.md，拒绝绝对路径、.. 与符号链接；<= 14 MB / 200 文件）。",
            "files[].rel_path": "统一 / 分隔的相对路径（Unicode NFC）。",
            "files[].encoding": "内容编码：utf8 或 base64。",
            "files[].content": "文件原始内容或 base64 字节串。",
          },
        },
        VerificationProof: {
          summary:
            "先验后写的强制准入凭证，证明候选 v1 在同一 Benchmark 上优于基线 v0，由 Adapter 执行 8 步确定性校验。",
          fields: {
            proof_version: '凭证结构版本，固定为 "1"。',
            proof_sha256: "去掉 proof_sha256 和 signature 后按 RFC 8785 JCS 规范化重算的整块摘要。",
            target: "目标连接三元组 { agent_id, source_id, harness_type }，须与当前连接一致。",
            benchmark_id: "所依据的 Benchmark 标识。",
            benchmark_content_sha256: "冻结 Benchmark 的内容摘要，须与基线和候选两侧一致。",
            benchmark_status: '只接受已发布的 "published" Benchmark。',
            comparison_basis: '固定为 "same_model_same_runs"，锁定同模型同运行次数口径。',
            runtime: "评测模型运行时配置（provider、model_id、thinking）。",
            eval_environment: "评测运行环境：target_harness 或 platform_mirror。",
            evaluator: "执行 Runner 类型、版本与隔离策略。",
            baseline: "基线 v0 评测侧摘要、指标、runs_per_case（>= 2）与五域覆盖度。",
            candidate: "候选 v1 评测侧摘要、指标、runs_per_case（须与基线对称）与五域覆盖度。",
            "baseline.bundle_sha256": "基线 Skill 整包摘要；Skill 尚不存在时为 null。",
            "candidate.bundle_sha256": "候选 Skill 整包摘要。",
            "baseline.metrics.tokens":
              "基线评测的 input 与 output token 计数，计入 evaluation_id 指纹。",
            "candidate.metrics.tokens":
              "候选评测的 input 与 output token 计数，计入 evaluation_id 指纹。",
            "baseline.data_coverage.sessions":
              "基线覆盖的 Benchmark 会话数。自动放行要求各域 available 等于 sessions。",
            "candidate.data_coverage.sessions": "候选覆盖的 Benchmark 会话数，须与基线对称。",
            delta: "候选相对基线的各维度指标差值。",
            pareto_improved: "所有可比维度不退化且至少一维严格更好时为 true。",
            regressions: "逐题回归列表；自动放行时必须为空数组 []。",
            gate_policy: "门禁策略：score_strict 或 pareto。",
            gate_decision: "放行结论：approved（自动）或 override_by_user（人工确认）。",
            override: "人工放行审批记录（审批人、时间、原因与已确认回归），自动放行时为 null。",
            candidate_hashes: "候选 Skill 名称到摘要映射，须与 skills[] 一一对应。",
            signature: "可选的 L3 Ed25519 签名块；提供了受信公钥时 Adapter 必须验签。",
            "signature.key_id": "签名所用 L3 公钥的稳定标识。",
            "signature.value":
              '对 "rsi-proof-sig-v1\\0" || proof_sha256 的 base64url Ed25519 签名。',
          },
        },
        RsiError: {
          summary:
            "统一错误信封，按 code、phase、retryable 与脱敏 repair_hint 驱动用户与修复 Agent 恢复，严禁泄露评分细则。",
          fields: {
            "error.code": "闭合 snake_case 错误码。",
            "error.message": "脱敏后的人类可读错误说明。",
            "error.phase":
              "错误阶段：discovery、pull_traces、push_traces、hook、skills、push、rollback、eval 或 internal。",
            "error.retryable": "是否允许原样或补拉后重试。",
            "error.repair_hint": "给用户或修复 Agent 的确定性恢复指引（不含私有评分规则）。",
            "error.details": "脱敏上下文（如预期与实际 hash），严禁包含 Benchmark 私有细则。",
          },
        },
      },

      proofChecklist: {
        title: "Adapter 8 步确定性校验清单",
        subtitle:
          "Adapter 不重跑评测，但写入前必须逐项验证通过，任一不符返回 422 verification_gate_failed。",
        steps: {
          version_compatible: {
            title: "版本兼容",
            detail: "校验 proof_version 与结构受当前 Adapter 支持",
          },
          proof_integrity: {
            title: "整块防篡改",
            detail: "剔除 proof_sha256 和 signature 后按 RFC 8785 JCS 规范化重算并比对摘要",
          },
          benchmark_locked: {
            title: "尺子锁定",
            detail: "benchmark_status 为 published，且两侧 benchmark_content_sha256 与顶层一致",
          },
          gate_satisfied: {
            title: "门禁达标",
            detail: "满足 score_strict 或 pareto 且 regressions 为空，或人工 override 字段齐全",
          },
          coverage_and_symmetry: {
            title: "覆盖与对称",
            detail:
              "自动放行须 excluded_sessions=0、messages/tool_calls 的 available 等于 sessions，且 runs_per_case>=2 对称",
          },
          target_matched: {
            title: "目标匹配",
            detail: "target 的 agent_id、source_id、harness_type 与当前连接完全一致",
          },
          assets_aligned: {
            title: "资产对齐",
            detail: "candidate_hashes 与请求 skills[] 摘要及基线配对一一吻合",
          },
          evaluation_ids_consistent: {
            title: "结果自洽",
            detail: "重算并核对 baseline 与 candidate 两侧的 evaluation_id 指纹",
          },
        },
      },

      revisionMerge: {
        title: "traces.push 与内部导入的 revision 三分支仲裁",
        subtitle: "仅由来源侧单实例单调分配 revision，消除跨机时钟偏差与网络乱序覆盖。",
        head: {
          relation: "版本关系",
          snapshot: "snapshot 模式",
          delta: "delta 模式",
          note: "错误码",
        },
        branches: {
          revision_lt_stored:
            "收到旧版默认返回 stale_ignored（strict 模式报 409 snapshot_stale），旧快照永不覆写新版。",
          revision_eq_stored:
            "同版本号须校验 content_sha256 与 metadata_sha256；全同幂等返回 duplicate，任一不同报 409 revision_conflict。",
          revision_gt_stored:
            "snapshot 直接原子替换（可见性升降级必走此路径）；delta 须满足 base_revision == stored 且拼接摘要一致。",
        },
      },

      errorRecovery: {
        title: "RsiError 六类确定性恢复动作",
        subtitle: "根据错误码与 phase 收敛为固定恢复路径，打通人工处置与 Agent 自动续跑。",
        actors: { agent: "修复 Agent 自动处理", user: "用户人工处置", shared: "双方协同确认" },
        head: { action: "恢复动作", actor: "执行方", codes: "覆盖错误码", guidance: "恢复说明" },
        actions: {
          pull_backfill: {
            label: "补拉历史",
            guidance: "重连后从 last_acked_revision 补拉或按 ID 调用 traces.pull。",
          },
          repush_rebuild: {
            label: "重推或重建",
            guidance: "拉取 stored_revision，改用完整 snapshot 推进更高 revision。",
          },
          reauthorize: {
            label: "重新授权",
            guidance: "检查并更新 control 或 ingest Bearer Token 与对应 scope。",
          },
          manual_handle: {
            label: "人工处置",
            guidance: "在宿主确认 /hooks 信任、处理 pin 引用或人工审批 override。",
          },
          accept_degradation: {
            label: "接受降级",
            guidance: "记录不可用能力或策略限制并停止自动重试，转为只读或人工导出。",
          },
          manual_merge: {
            label: "人工合并",
            guidance: "调用 skills.pull 刷新最新 v0 基线，核对 diff 后重新生成请求或协商覆盖。",
          },
        },
      },
    },

    quickstart: {
      title: "两步接入外部 Adapter",
      step1: {
        title: "选择连接拓扑并声明能力",
        subtitle:
          "L3 RSI Server 绑定 127.0.0.1:7373，L2 Adapter 绑定 127.0.0.1:7374，使用 Bearer Token + JSON 通信；跨机部署必须走 TLS 反向代理或 SSH 隧道，禁止裸露公网。",
        modesLabel: "连接方向",
        bindLabel: "默认地址",
        securityNote: "L3 推送使用 ingest 令牌，L2 访问使用 control 令牌。只读 SDK 仅支持 pull。请为示例单独设置 RSI_CONTROL_TOKEN，并确保 7374 端口空闲。",
        topologies: {
          bidirectional: {
            name: "双向可达（push + pull）",
            summary:
              "日常增量走 traces.push，历史补拉、Skill 拉写与可选 eval.run 由平台主动调用 Adapter。",
          },
          outbound_only: {
            name: "仅出站（push-only，穿透 NAT）",
            summary:
              "仅向平台推送会话快照（首次 push 携带 connection 摘要）；平台主动拉写不可用，界面仅支持人工导入导出。",
          },
        },
      },
      step2: {
        title: "探测现有服务或用 SDK 启动只读来源",
        label: "选择验证方式",
        curl: "HTTP curl",
        typescript: "只读 SDK",
        response: "完整驱动响应节选",
      },
    },

    links: {
      title: "延伸阅读",
      items: {
        spec: {
          name: "PRFC-0028",
          text: "独立服务路由、目标扩展、异步评测与写回凭证",
        },
        cli: { name: "CLI", text: "启动本地服务、导入题库与选择 Harbor 子集" },
        sdk: { name: "Adapter SDK", text: "用只读示例接入自定义会话来源" },
        workbench: { name: "RSI Workbench", text: "从会话提题，运行、暂停和回放实验" },
        amsp: { name: "AMSP 协议页", text: "SessionSnapshot 复用的底层事件流与记录信封协议" },
        prfc18: { name: "PRFC-0018", text: "AMSP：标准化 Agent 消息与轨迹流协议" },
        prfc19: { name: "PRFC-0019", text: "RSI Toolkits：PenguinHarness 自进化优化工具箱设计" },
        repo: { name: "UEP 源码仓库", text: "在 GitHub 上查看完整协议文档与实现进展" },
      },
    },
  },
};

export type Strings = typeof zh;

/** Active dictionary for the current locale; swapped synchronously by `SiteLocaleProvider`. */
export let S: Strings = zh;

export function setStringsLocale(locale: SiteLocale): void {
  S = locale === "en" ? en : zh;
}
