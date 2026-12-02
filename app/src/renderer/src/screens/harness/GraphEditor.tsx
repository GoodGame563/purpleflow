import { useMemo, useState } from 'react';
import type { HarnessEdge } from '@purpleflow/core';
import { Plus, Trash2 } from 'lucide-react';
import { Button, Field, Input } from '../../components/ui';
import { Select } from '../../components/Dropdown';
import { addGraphEdge, graphLayers, graphRunBounds, removeGraphEdge, updateGraphEdge, type WorkflowDraft } from './draft';

const CONDITIONS = [
  { value: 'pass', label: 'Успех' },
  { value: 'fail', label: 'Отказ' },
  { value: 'return', label: 'Возврат после отказа' },
];

function condition(edge: HarnessEdge) {
  return 'maxReturns' in edge ? `Возврат · отказ · до ${edge.maxReturns} раз` : edge.on === 'pass' ? 'Успех' : 'Отказ';
}

export function GraphEditor({
  draft,
  order,
  selectedId,
  invalidIds = [],
  invalidLayout = false,
  onSelect,
  onChange,
}: {
  draft: WorkflowDraft;
  order: string[];
  selectedId: string;
  invalidIds?: string[];
  invalidLayout?: boolean;
  onSelect: (id: string) => void;
  onChange: (edges: HarnessEdge[]) => void;
}) {
  const [from, setFrom] = useState(draft.stages[0]?.id ?? '');
  const [to, setTo] = useState(draft.stages[1]?.id ?? draft.stages[0]?.id ?? '');
  const [kind, setKind] = useState('pass');
  const [limit, setLimit] = useState('1');
  const stageIds = useMemo(() => draft.stages.map((stage) => stage.id), [draft.stages]);
  const layers = useMemo(() => (invalidLayout ? [stageIds] : graphLayers(draft, order)), [draft, invalidLayout, order, stageIds]);
  const bounds = useMemo(() => graphRunBounds(draft), [draft]);
  const labels = new Map(draft.stages.map((stage) => [stage.id, stage.title || stage.id]));
  const options = draft.stages.map((stage) => ({ value: stage.id, label: stage.title || stage.id }));
  const direct = (draft.edges ?? []).filter((edge) => !('maxReturns' in edge));
  const returns = (draft.edges ?? []).filter((edge) => 'maxReturns' in edge);
  const nodeWidth = 192;
  const nodeHeight = 92;
  const edgeLaneGap = 88;
  const positions = new Map<string, { x: number; y: number }>();
  layers.forEach((ids, column) =>
    ids.forEach((id, row) =>
      positions.set(id, {
        x: 24 + column * 248,
        y: invalidLayout ? 24 + row * 112 : 28 + row * 100,
      }),
    ),
  );
  const outerRouteWidth = invalidLayout ? 24 + nodeWidth + 32 + direct.length * edgeLaneGap + 48 : 0;
  const canvasWidth = Math.max(320, 48 + layers.length * 248, outerRouteWidth);
  const canvasHeight = Math.max(
    100,
    invalidLayout ? 48 + Math.max(1, stageIds.length) * 112 : 56 + Math.max(0, ...layers.map((layer) => layer.length)) * 100,
  );
  const outgoing = new Map<string, number[]>();
  const incoming = new Map<string, number[]>();
  direct.forEach((edge, index) => {
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), index]);
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), index]);
  });
  const portY = (stageId: string, edgeIndex: number, direction: 'out' | 'in') => {
    const point = positions.get(stageId)!;
    const edges = (direction === 'out' ? outgoing : incoming).get(stageId) ?? [];
    const slot = edges.indexOf(edgeIndex);
    const count = Math.max(1, edges.length);
    const low = direction === 'out' ? 18 : 54;
    const high = direction === 'out' ? 38 : 74;
    const offset = count === 1 ? (low + high) / 2 : low + ((high - low) * slot) / (count - 1);
    return point.y + offset;
  };
  const append = () => {
    if (!from || !to) return;
    const edge: HarnessEdge =
      kind === 'return' ? { from, to, on: 'fail', maxReturns: Number(limit) } : { from, to, on: kind as 'pass' | 'fail' };
    onChange(addGraphEdge(draft.edges ?? [], edge));
  };
  const edit = (index: number, patch: Partial<HarnessEdge>) => {
    const current = draft.edges?.[index];
    if (!current) return;
    onChange(updateGraphEdge(draft.edges ?? [], index, { ...current, ...patch } as HarnessEdge));
  };
  const edgeFields = (edge: HarnessEdge, index: number) => (
    <div className="harness-edge-row" role="group" aria-label={`Связь ${index + 1}`}>
      <Field label="Из этапа">
        <Select
          ariaLabel={`Связь ${index + 1}: из этапа`}
          value={edge.from}
          options={options}
          onChange={(value) => edit(index, { from: value })}
        />
      </Field>
      <Field label="В этап">
        <Select
          ariaLabel={`Связь ${index + 1}: в этап`}
          value={edge.to}
          options={options}
          onChange={(value) => edit(index, { to: value })}
        />
      </Field>
      <Field label="Условие">
        <Select
          ariaLabel={`Связь ${index + 1}: условие`}
          value={'maxReturns' in edge ? 'return' : edge.on}
          options={CONDITIONS}
          onChange={(value) => {
            const edges = [...(draft.edges ?? [])];
            const { from, to } = edge;
            edges[index] =
              value === 'return' ? { from, to, on: 'fail', maxReturns: Number(limit) } : { from, to, on: value as 'pass' | 'fail' };
            onChange(edges);
          }}
        />
      </Field>
      {'maxReturns' in edge && (
        <Field label="Предел возвратов">
          <Input
            aria-label={`Связь ${index + 1}: предел возвратов`}
            type="number"
            min="1"
            step="1"
            value={edge.maxReturns}
            onChange={(event) => edit(index, { maxReturns: Number(event.target.value) } as Partial<HarnessEdge>)}
          />
        </Field>
      )}
      <Button
        title={`Удалить связь ${index + 1}`}
        aria-label={`Удалить связь ${index + 1}`}
        icon={<Trash2 size={15} />}
        onClick={() => onChange(removeGraphEdge(draft.edges ?? [], index))}
      />
    </div>
  );

  return (
    <section className="harness-graph-panel" aria-label="Граф этапов">
      <div className="harness-graph-heading">
        <div>
          <h3>Маршрут проверок</h3>
          <p className="harness-note">Нажмите блок, чтобы открыть его параметры. Связи запускают этап при совпадении результата</p>
        </div>
        <span className="harness-meta mono">
          {draft.stages.length} блоков · {draft.edges?.length ?? 0} связей
        </span>
      </div>
      <div
        className={`harness-graph-scroller ${invalidLayout ? 'is-invalid-layout' : ''}`}
        tabIndex={0}
        aria-label="Схема графа, прокручиваемая по горизонтали"
        data-layout={invalidLayout ? 'invalid-route' : 'dag'}
      >
        <div className="harness-graph-canvas" style={{ width: canvasWidth, minHeight: canvasHeight }}>
          <svg className="harness-graph-lines" width={canvasWidth} height={canvasHeight} aria-hidden="true">
            <defs>
              <marker id="harness-edge-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
                <path d="M0,0 L7,3.5 L0,7 Z" />
              </marker>
            </defs>
            {direct.map((edge, index) => {
              const a = positions.get(edge.from);
              const b = positions.get(edge.to);
              if (!a || !b) return null;
              if (invalidLayout) {
                const startX = a.x + nodeWidth;
                const endX = b.x + nodeWidth + 2;
                const startY = portY(edge.from, index, 'out');
                const endY = portY(edge.to, index, 'in');
                const laneX = 24 + nodeWidth + 32 + (index + 1) * edgeLaneGap;
                const labelY = (startY + endY) / 2;
                const label = edge.on === 'pass' ? 'Успех' : 'Отказ';
                const labelWidth = label.length * 7.5 + 16;
                return (
                  <g className={`harness-edge-line is-${edge.on} is-invalid-route`} key={`${edge.from}:${edge.to}:${index}`}>
                    <path
                      d={`M ${startX} ${startY} C ${startX + 16} ${startY}, ${laneX - 18} ${startY}, ${laneX} ${startY} L ${laneX} ${endY} C ${laneX - 18} ${endY}, ${endX + 16} ${endY}, ${endX} ${endY}`}
                      markerEnd="url(#harness-edge-arrow)"
                      data-edge-route={`${edge.from}:${edge.to}:${edge.on}`}
                    />
                    <g className="harness-edge-label" data-edge-label={`${edge.from}:${edge.to}:${edge.on}`}>
                      <rect x={laneX - labelWidth / 2} y={labelY - 12} width={labelWidth} height={22} rx="4" />
                      <text x={laneX} y={labelY + 4}>
                        {label}
                      </text>
                    </g>
                  </g>
                );
              }
              const x1 = a.x + 192;
              const y1 = a.y + 40;
              const x2 = b.x;
              const y2 = b.y + 40;
              const mid = (x1 + x2) / 2;
              return (
                <g className={`harness-edge-line is-${edge.on}`} key={`${edge.from}:${edge.to}:${index}`}>
                  <path d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`} markerEnd="url(#harness-edge-arrow)" />
                  <text x={mid} y={(y1 + y2) / 2 - 6}>
                    {condition(edge)}
                  </text>
                </g>
              );
            })}
          </svg>
          {layers
            .flatMap((layer) => layer)
            .map((id) => {
              const point = positions.get(id)!;
              return (
                <button
                  key={id}
                  type="button"
                  className={`harness-graph-node ${selectedId === id ? 'is-selected' : ''} ${invalidIds.includes(id) ? 'is-invalid' : ''}`}
                  style={{ left: point.x, top: point.y, ...(invalidLayout ? { height: nodeHeight } : {}) }}
                  aria-pressed={selectedId === id}
                  aria-label={`Блок ${labels.get(id) ?? id}, ID ${id}${invalidIds.includes(id) ? ', ошибка графа' : ''}`}
                  onClick={() => onSelect(id)}
                >
                  <span className="harness-graph-node-index mono">{order.indexOf(id) >= 0 ? order.indexOf(id) + 1 : '·'}</span>
                  <span>
                    <strong>{labels.get(id) ?? id}</strong>
                    <small>До {bounds.get(id) ?? '6'} запусков за прогон</small>
                    <small className="mono">{id}</small>
                  </span>
                </button>
              );
            })}
        </div>
      </div>
      {returns.length > 0 && (
        <div className="harness-return-band" aria-label="Возвраты после отказа">
          <span className="harness-meta">Возвраты</span>
          {returns.map((edge) => (
            <span className="harness-return-lane" key={`${edge.from}:${edge.to}`}>
              {labels.get(edge.from)} <span aria-hidden="true">↶</span> {labels.get(edge.to)} · до {edge.maxReturns} раз
            </span>
          ))}
        </div>
      )}
      <section className="harness-edge-editor" aria-label="Список связей">
        <div className="harness-section-head">
          <h3>Связи</h3>
        </div>
        {draft.edges?.length ? (
          <ol className="harness-edge-list" aria-label="Связи графа">
            {draft.edges.map((edge, index) => (
              <li key={index}>{edgeFields(edge, index)}</li>
            ))}
          </ol>
        ) : (
          <p className="harness-note">Связей нет. Все блоки начинают работу независимо</p>
        )}
        <div className="harness-add-edge">
          <Field label="Из этапа">
            <Select ariaLabel="Новая связь: из этапа" value={from || undefined} options={options} onChange={setFrom} />
          </Field>
          <Field label="В этап">
            <Select ariaLabel="Новая связь: в этап" value={to || undefined} options={options} onChange={setTo} />
          </Field>
          <Field label="Условие">
            <Select ariaLabel="Новая связь: условие" value={kind} options={CONDITIONS} onChange={setKind} />
          </Field>
          {kind === 'return' && (
            <Field label="Предел возвратов">
              <Input
                aria-label="Новый предел возвратов"
                type="number"
                min="1"
                step="1"
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
              />
            </Field>
          )}
          <Button icon={<Plus size={15} />} disabled={!from || !to} onClick={append}>
            Добавить связь
          </Button>
        </div>
      </section>
    </section>
  );
}
