import type { NodeId } from './contract.js';

export type NodeVisualMode = 'current' | 'complete' | 'available' | 'locked' | 'fault';

export type ArtId = 'harness' | 'adapter' | 'target' | 'trace' | 'bench' | 'core' | 'gate';

export type EdgeId =
  | 'source'
  | 'receipt'
  | 'collect'
  | 'samples'
  | 'direct'
  | 'benchmark'
  | 'get'
  | 'bind'
  | 'candidate'
  | 'deliver';

export interface WireLiveState {
  source: boolean;
  receipt: boolean;
  collect: boolean;
  samples: boolean;
  direct: boolean;
  benchmark: boolean;
  get: boolean;
  bind: boolean;
  candidate: boolean;
  deliver: boolean;
  working: boolean;
  applied?: boolean;
  blocked?: boolean;
}

export interface WirePill {
  text: string;
  tx: number;
  ty: number;
  width: number;
  tone: '' | 'hot' | 'bad';
}

export interface WireSpec {
  id: EdgeId;
  from: NodeId;
  to: NodeId;
  d: string;
  arrowX: number;
  arrowY: number;
  angle: number;
  description: string;
  live: boolean;
  flowTone: '' | 'graphite' | 'signal';
  nextBench: boolean;
  pill?: WirePill;
}

export const NODE_ORDER: readonly NodeId[] = [
  'agent',
  'adapter',
  'skill',
  'sessions',
  'bench',
  'engine',
  'delivery',
];

export const NODE_ART_ID: Record<NodeId, ArtId> = {
  agent: 'harness',
  adapter: 'adapter',
  skill: 'target',
  sessions: 'trace',
  bench: 'bench',
  engine: 'core',
  delivery: 'gate',
};

export const NODE_LABELS: Record<NodeId, string> = {
  agent: '连接 Agent',
  adapter: '连接检查',
  skill: '优化目标',
  sessions: '历史会话',
  bench: '测试题库',
  engine: '自进化引擎',
  delivery: '验证与应用',
};

export const NODE_HINTS: Record<NodeId, string> = {
  agent: '选择或接入 Agent 来源',
  adapter: '查看连接器与运行环境能力',
  skill: '选择要改进的 Skill 或 Target',
  sessions: '从历史会话提取题目或补充归因证据',
  bench: '选择或配置训练集与独立测试集',
  engine: '预览进化计划、监控进度与切换轮次',
  delivery: '查看独立测试结论并确认应用候选版本',
};

export const PHASES: readonly string[] = ['连接环境', '准备实验', '自动进化', '验证结果'];

export const wideLayout: Record<NodeId, readonly [number, number, number, number]> = {
  agent: [120, 316, 212, 166],
  adapter: [382, 316, 198, 152],
  sessions: [658, 108, 224, 128],
  bench: [962, 108, 236, 128],
  skill: [658, 316, 212, 152],
  engine: [962, 316, 260, 184],
  delivery: [1244, 316, 212, 156],
};

export const tallLayout: Record<NodeId, readonly [number, number, number, number]> = {
  agent: [103, 102, 179, 188],
  adapter: [319, 102, 150, 143],
  sessions: [319, 321, 149, 127],
  bench: [319, 514, 149, 127],
  skill: [103, 321, 180, 127],
  engine: [103, 514, 180, 158],
  delivery: [103, 713, 160, 127],
};

const EDGE_ENDPOINTS: Record<EdgeId, readonly [NodeId, NodeId]> = {
  source: ['agent', 'adapter'],
  collect: ['adapter', 'sessions'],
  samples: ['sessions', 'bench'],
  direct: ['skill', 'bench'],
  benchmark: ['bench', 'engine'],
  get: ['adapter', 'skill'],
  bind: ['skill', 'engine'],
  candidate: ['engine', 'delivery'],
  deliver: ['delivery', 'adapter'],
  receipt: ['adapter', 'agent'],
};

const EDGE_DESCRIPTIONS: Record<EdgeId, string> = {
  source: '连接 Adapter',
  collect: '获取会话',
  samples: '从会话创建题库',
  direct: '为所选 Skill 选择已有题库',
  benchmark: '绑定题库',
  get: '获取目标',
  bind: '绑定目标',
  candidate: '查看候选',
  deliver: '审核写回',
  receipt: '查看目标环境',
};

function pillWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += /[^\x00-\xff]/.test(ch) ? 10 : 6.1;
  }
  return Math.max(36, Math.round(w + 14));
}

export function computeNodeHeights(
  states: Record<NodeId, NodeVisualMode>,
  portrait: boolean,
  mini: boolean,
  short = false,
): Record<NodeId, number> {
  const result = {} as Record<NodeId, number>;
  for (const id of NODE_ORDER) {
    if (id === 'engine') {
      if (mini) {
        result[id] = 174;
      } else if (states.engine === 'current') {
        result[id] = short ? 135 : portrait ? 158 : 182;
      } else {
        result[id] = short ? 95 : portrait ? 115 : 136;
      }
      continue;
    }
    const mode = states[id];
    const height = mini
      ? 146
      : mode === 'locked'
        ? portrait
          ? 79
          : 86
        : mode === 'complete'
          ? portrait
            ? 93
            : 100
          : mode === 'available'
            ? portrait
              ? 103
              : 112
            : id === 'adapter'
              ? 130
              : portrait
                ? 148
                : 164;
    const compact =
      mode === 'locked'
        ? 55
        : mode === 'complete'
          ? 73
          : mode === 'available'
            ? 79
            : id === 'adapter'
              ? 104
              : 116;
    result[id] = short ? compact : height;
  }
  return result;
}

export function computeWires(
  states: WireLiveState,
  portrait: boolean,
  heights: Record<NodeId, number>,
  mini = false,
): WireSpec[] {
  const adapterH = heights.adapter;
  const sessionsH = heights.sessions;
  const skillH = heights.skill;
  const benchH = heights.bench;
  const engineH = heights.engine;
  const deliveryH = heights.delivery;

  type RawLine = {
    id: EdgeId;
    d: string;
    arrowX: number;
    arrowY: number;
    angle: number;
    pillText?: string;
    tx?: number;
    ty?: number;
  };

  const lines: RawLine[] = portrait
    ? [
        { id: 'source', d: 'M193 83H244', arrowX: 218, arrowY: 83, angle: 0 },
        { id: 'receipt', d: 'M244 126H193', arrowX: 218, arrowY: 126, angle: 180 },
        {
          id: 'collect',
          d: `M319 ${102 + adapterH / 2}V${321 - sessionsH / 2}`,
          arrowX: 319,
          arrowY: 217,
          angle: 90,
        },
        {
          id: 'get',
          d: `M278 ${102 + adapterH / 2}V202Q278 215 265 215H116Q103 215 103 228V${321 - skillH / 2}`,
          arrowX: 197,
          arrowY: 215,
          angle: 180,
        },
        {
          id: 'samples',
          d: `M319 ${321 + sessionsH / 2}V${514 - benchH / 2}`,
          arrowX: 319,
          arrowY: 418,
          angle: 90,
        },
        { id: 'benchmark', d: 'M244 514H193', arrowX: 218.5, arrowY: 514, angle: 180 },
        {
          id: 'bind',
          d: `M103 ${321 + skillH / 2}V${514 - engineH / 2}`,
          arrowX: 103,
          arrowY: 413,
          angle: 90,
        },
        {
          id: 'candidate',
          d: `M103 ${514 + engineH / 2}V${713 - deliveryH / 2}`,
          arrowX: 103,
          arrowY: 618,
          angle: 90,
        },
        {
          id: 'deliver',
          d: 'M183 713H389Q408 713 408 694V123Q408 110 394 110',
          arrowX: 278,
          arrowY: 713,
          angle: 0,
          pillText: states.applied ? '已应用' : '写回',
          tx: 278,
          ty: 713,
        },
      ]
    : [
        { id: 'source', d: 'M226 298H283', arrowX: 255, arrowY: 298, angle: 0 },
        { id: 'receipt', d: 'M283 334H226', arrowX: 255, arrowY: 334, angle: 180 },
        {
          id: 'collect',
          d: `M382 ${316 - adapterH / 2}V126Q382 108 400 108H546`,
          arrowX: 468,
          arrowY: 108,
          angle: 0,
        },
        { id: 'samples', d: 'M770 108H844', arrowX: 807, arrowY: 108, angle: 0 },
        {
          id: 'benchmark',
          d: `M962 ${108 + benchH / 2}V${316 - engineH / 2}`,
          arrowX: 962,
          arrowY: 202,
          angle: 90,
        },
        { id: 'get', d: 'M481 316H552', arrowX: 517, arrowY: 316, angle: 0 },
        { id: 'bind', d: 'M764 316H832', arrowX: 798, arrowY: 316, angle: 0 },
        { id: 'candidate', d: 'M1092 316H1138', arrowX: 1115, arrowY: 316, angle: 0 },
        {
          id: 'deliver',
          d: `M1244 ${316 + deliveryH / 2}V494Q1244 512 1226 512H400Q382 512 382 494V${316 + adapterH / 2}`,
          arrowX: 792,
          arrowY: 512,
          angle: 180,
          pillText: states.applied ? '已应用' : '待审核写回',
          tx: 813,
          ty: 512,
        },
      ];

  if (states.direct) {
    if (portrait) {
      const top = 514 - benchH / 2;
      lines.push({
        id: 'direct',
        d: `M193 321H203Q218 321 218 336V${top - 42}Q218 ${top - 27} 233 ${top - 27}H265Q280 ${top - 27} 280 ${top - 12}V${top}`,
        arrowX: 218,
        arrowY: (321 + top - 27) / 2,
        angle: 90,
      });
    } else {
      const start = 316 - skillH / 2;
      const end = 108 + benchH / 2;
      const y = (start + end) / 2;
      lines.push({
        id: 'direct',
        d: `M706 ${start}V${y + 13}Q706 ${y} 719 ${y}H875Q888 ${y} 888 ${y - 13}V${end}`,
        arrowX: 797,
        arrowY: y,
        angle: 0,
      });
    }
  }

  return lines.map((line) => {
    const [from, to] = EDGE_ENDPOINTS[line.id];
    const live = states[line.id];
    const flowTone: WireSpec['flowTone'] =
      line.id === 'candidate'
        ? states.working
          ? 'signal'
          : 'graphite'
        : line.id === 'source' || line.id === 'receipt' || line.id === 'deliver'
          ? 'graphite'
          : '';
    let pill: WirePill | undefined;
    if (line.pillText && live && !mini && line.id === 'deliver' && line.tx !== undefined && line.ty !== undefined) {
      pill = {
        text: line.pillText,
        tx: line.tx,
        ty: line.ty,
        width: pillWidth(line.pillText),
        tone: states.blocked ? 'bad' : 'hot',
      };
    }
    return {
      id: line.id,
      from,
      to,
      d: line.d,
      arrowX: line.arrowX,
      arrowY: line.arrowY,
      angle: line.angle,
      description: EDGE_DESCRIPTIONS[line.id],
      live,
      flowTone,
      nextBench: line.id === 'direct' && !states.benchmark,
      pill,
    };
  });
}

export function computeCameraFit(width: number, height: number): {
  portrait: boolean;
  short: boolean;
  boardW: number;
  boardH: number;
  fit: number;
} {
  const portrait = width < 810 || (width < 890 && height > width * 0.91);
  const short = portrait && height < 692;
  const boardW = portrait ? 420 : 1360;
  const boardH = portrait ? (short ? 500 : 800) : 576;
  const fit = Math.max(
    0.28,
    Math.min(
      (width - (portrait ? 14 : 48)) / boardW,
      (height - (portrait ? 8 : 48)) / boardH,
      portrait ? 1.16 : 1.07,
    ),
  );
  return { portrait, short, boardW, boardH, fit };
}

export function clampCameraMove(
  x: number,
  y: number,
  zoom: number,
  fit: number,
  boardW: number,
  boardH: number,
  viewW: number,
  viewH: number,
): { x: number; y: number; zoom: number } {
  const safeW = Math.max(1, viewW);
  const safeH = Math.max(1, viewH);
  const clampedZoom = Math.min(2.5, Math.max(0.55, zoom));
  const bx = Math.max(0.16, ((boardW * fit * clampedZoom) / safeW - 0.35) / 2);
  const by = Math.max(0.16, ((boardH * fit * clampedZoom) / safeH - 0.35) / 2);
  return {
    x: Math.max(-bx, Math.min(bx, x)),
    y: Math.max(-by, Math.min(by, y)),
    zoom: clampedZoom,
  };
}
