/**
 * 方案卡与「三处一致」的单测。
 *
 * 本任务的核心纪律：**序列级条目在方案卡、CSV 导出、界面三处都必须显示证据粒度，
 * 不得只存字段不显示**。所以这里不只测方案卡本身，还测三处用的是同一份文案——
 * 术前讨论底稿写着序列级、CSV 里写着序列级、屏幕徽标也得写着序列级。
 *
 * 断言口径：
 * - 方案卡每行都带 granularity_label（中文）与证据引用（序列 UID + 层号）；
 * - CSV 导出列头含 granularity，每行给出中文标签；
 * - 界面方案条目列的徽标文案与服务器端唯一真源逐字相等。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { GRANULARITY_LABELS } from '../measurements/granularity.ts';
import type { CaseRecord, PlanEntry } from './types.ts';
import { buildPlanCard, renderPlanCardHtml } from './planCard.ts';
import { toCsv } from './planEntry.ts';

const SERIES = '1.2.840.113619.2.55.3.604688435.782.1750010001';
const SOP = '1.2.840.113619.2.55.3.604688435.782.1750010001.12';

const caseRecord: CaseRecord = {
  case_id: 'TK20261124001',
  encounter_no: 'ZY20261124001',
  patient_id: 'P0001',
  dept_code: 'GK',
  operation_level: 'IV',
  body_part: 'L_FEMUR_NECK',
  scheduled_at: '2026-11-25T08:30:00+08:00',
  surgeon_code: 'D0017',
  surgeon_name: '示例术者',
  status: 'scheduled',
};

/** R1 依据引用（与依据登记表同一份指针）。 */
function r1Basis(verdict: 'satisfied' | 'degraded' | 'rejected', detail: string) {
  return [
    {
      rule_id: 'R1',
      title: '方案条目必须绑定到具体影像序列或实例',
      operator:
        'reference_series_uid ∪ sop_instance_uid 必填其一；UID 经 QIDO-RS 存在性校验；缺 → 拒判并入待补清单',
      decidability: '可判定',
      empirical: false,
      verdict,
      detail,
      basis: [
        {
          basis_file:
            'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html',
          basis_doc_number: '国卫医发〔2018〕8号',
          basis_clause: '十五、病历管理制度第 4 条',
          basis_text: '医疗机构应当保障病历资料安全，病历内容记录与修改信息可追溯。',
          pointer:
            'domain/corpus/records/core_systems_18_医疗质量安全核心制度要点18项全文.html · 国卫医发〔2018〕8号 · 十五、病历管理制度第 4 条',
        },
      ],
    },
  ];
}

const entries: PlanEntry[] = [
  {
    param_name: '病灶长径',
    value: 88,
    unit: 'mm',
    tool_name: 'length',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES,
    sop_instance_uid: SOP,
    frame_number: 12,
    granularity: 'instance',
    note: '',
    measurement_id: 'M001',
    revision: 1,
    geometry: { length: 88 },
    basis_refs: r1Basis('satisfied', `已绑定到实例 ${SOP}（序列 ${SERIES} · 层 12），可点回归档`),
  },
  {
    param_name: '入钉角',
    value: 65.2,
    unit: '°',
    tool_name: 'bidirectional',
    study_instance_uid: '1.2.840.113619.2.55.3.604688435.782.1750000001',
    series_instance_uid: SERIES,
    sop_instance_uid: SOP,
    frame_number: null,
    granularity: 'series',
    note: '缺层号，证据粒度降为序列级（所引实例已知，层号待补）',
    measurement_id: 'M003',
    revision: 2,
    geometry: { angle_deg: 65.2 },
    basis_refs: r1Basis(
      'degraded',
      `已绑定到序列 ${SERIES}，但未定位到具体层：缺层号，证据粒度降为序列级（所引实例已知，层号待补）`,
    ),
  },
  {
    param_name: '病灶 ROI 长径',
    value: null,
    unit: 'mm',
    tool_name: 'elliptical_roi',
    study_instance_uid: '',
    series_instance_uid: '',
    sop_instance_uid: '',
    frame_number: null,
    granularity: 'unbound',
    note: '缺绑定键：既无 reference_series_uid 也无 sop_instance_uid（依据 R1）',
    measurement_id: 'M004',
    revision: 1,
    geometry: {},
    basis_refs: r1Basis(
      'rejected',
      '未绑定到具体影像序列或实例：缺绑定键：既无 reference_series_uid 也无 sop_instance_uid（依据 R1）',
    ),
  },
];

test('方案卡：每行都带证据粒度中文标签与可点回的证据引用', () => {
  const card = buildPlanCard({ caseRecord, entries, planVersion: 2, generatedAt: '2026-11-24T10:00:00+08:00' });

  assert.equal(card.header.case_id, 'TK20261124001');
  assert.equal(card.header.plan_version, 2);
  assert.equal(card.rows.length, 3);
  assert.equal(card.counts.total, 3);
  assert.equal(card.counts.instance, 1);
  assert.equal(card.counts.series, 1);
  assert.equal(card.counts.unbound, 1);

  const seriesRow = card.rows[1];
  assert.ok(seriesRow);
  assert.equal(seriesRow.granularity, 'series');
  assert.equal(seriesRow.granularity_label, '序列级');
  assert.equal(seriesRow.granularity_tone, 'warn');
  assert.match(seriesRow.evidence_ref, /序列级/);
  assert.match(seriesRow.evidence_ref, new RegExp(SERIES));

  const instanceRow = card.rows[0];
  assert.ok(instanceRow);
  assert.equal(instanceRow.granularity_label, '实例级');
  assert.match(instanceRow.evidence_ref, /· 层 12/);

  const pendingRow = card.rows[2];
  assert.ok(pendingRow);
  assert.equal(pendingRow.granularity_label, '待补');
  assert.equal(pendingRow.granularity_tone, 'error');
});

test('方案卡 HTML：表头有「证据粒度」列，每行都能看到中文粒度', () => {
  const card = buildPlanCard({ caseRecord, entries, planVersion: 1 });
  const html = renderPlanCardHtml(card);

  assert.match(html, /证据粒度/);
  assert.match(html, /实例级/);
  assert.match(html, /序列级/);
  assert.match(html, /待补/);
  assert.match(html, /data-granularity="series"/);
  assert.match(html, new RegExp(SERIES));
  // 三方签名字段位齐备（方案卡是术者带走的产物）。
  assert.match(html, /术者/);
  assert.match(html, /器械护士/);
  assert.match(html, /巡回护士/);
  // 依据列与几何快照列齐备：每行都要能回溯判定来源、复现测量方式。
  assert.match(html, /依据/);
  assert.match(html, /十五、病历管理制度第 4 条/);
  assert.match(html, /长 88mm/);
});

test('CSV 导出：列头含 granularity，每行给出中文粒度标签', () => {
  const csv = toCsv(entries);
  const lines = csv.trim().split('\n');

  assert.match(lines[0] ?? '', /granularity/);
  const seriesLine = lines.find((line) => line.startsWith('入钉角'));
  assert.ok(seriesLine, 'CSV 里应当有入钉角这一行');
  assert.match(seriesLine, /序列级/);
  assert.match(seriesLine, /,series,/);

  const instanceLine = lines.find((line) => line.startsWith('病灶长径'));
  assert.ok(instanceLine);
  assert.match(instanceLine, /实例级/);
});

test('三处一致：界面不另存粒度文案，徽标文案一律由服务端下发', () => {
  // 界面侧**不得**再有一份粒度文案副本：
  // T45 起台次板与方案条目列的徽标文案全部由服务端载荷下发（label / tone 一并下发），
  // 界面只负责原样渲染。留一份本地副本就等于留一个会与服务端漂移的说法。
  const webFiles = ['app.ts', 'case-board.ts', 'vdom.ts', 'icons.ts', 'dom.ts'];
  for (const name of webFiles) {
    const source = readFileSync(new URL(`../../../web/src/${name}`, import.meta.url), 'utf8');
    for (const label of Object.values(GRANULARITY_LABELS)) {
      assert.ok(
        !source.includes(`'${label}'`),
        `界面 ${name} 里出现了粒度文案「${label}」的本地副本，徽标文案应由服务端下发`,
      );
    }
  }

  // 服务端唯一真源仍然是三档，且文案逐字写死。
  assert.equal(GRANULARITY_LABELS.instance, '实例级');
  assert.equal(GRANULARITY_LABELS.series, '序列级');
  assert.equal(GRANULARITY_LABELS.unbound, '待补');

  // 界面确实把徽标渲染出来（文案来自载荷，不是界面自己编的）。
  const boardSource = readFileSync(new URL('../../../web/src/case-board.ts', import.meta.url), 'utf8');
  assert.match(boardSource, /badgeClass\(row\.badge\.tone\)/, '徽标类名由服务端下发的 tone 决定');
  assert.match(boardSource, /row\.badge\.label/, '徽标文案直接用服务端下发的 label');
});
