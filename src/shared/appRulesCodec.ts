import { randomBytes } from 'node:crypto';
import type { AppRouteRule, ProxyNode } from './types';
import { extractCountryCode, resolveTargetNode } from './countryGroups';

export const APP_RULES_SCHEMA = 'prismx-app-rules/v1';

export interface SerializedAppRule {
  label: string;
  matchType: 'process_name' | 'process_path';
  matchValue: string;
  enabled: boolean;
  targetNodeId: string;
  targetNodeName?: string;
  bypassCn?: boolean;
}

interface SerializedAppRulesFile {
  schema: string;
  exportedAt: string;
  rules: SerializedAppRule[];
}

const COUNTRY_TARGET_RE = /^country:[A-Za-z]{2,}$/;

function freshRuleId(): string {
  return `rule_${randomBytes(5).toString('hex')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serializeRule(rule: AppRouteRule, nodes: ProxyNode[]): SerializedAppRule {
  const serialized: SerializedAppRule = {
    label: rule.label,
    matchType: rule.matchType,
    matchValue: rule.matchValue,
    enabled: rule.enabled,
    targetNodeId: rule.targetNodeId,
    ...(rule.bypassCn ? { bypassCn: true } : {}),
  };

  const target = rule.targetNodeId;
  // Only concrete node targets carry a human-readable node name. `direct`,
  // `block` and `country:XX` targets are left without one on purpose: country
  // groups resolve to a different node on every machine.
  if (target && target !== 'direct' && target !== 'block' && !extractCountryCode(target)) {
    const node = nodes.find((n) => n.id === target) ?? resolveTargetNode(nodes, target);
    if (node && node.name.trim()) {
      serialized.targetNodeName = node.name.trim();
    }
  }

  return serialized;
}

export function serializeAppRules(rules: AppRouteRule[], nodes: ProxyNode[]): string {
  const payload: SerializedAppRulesFile = {
    schema: APP_RULES_SCHEMA,
    exportedAt: new Date().toISOString(),
    rules: rules.map((rule) => serializeRule(rule, nodes)),
  };
  return JSON.stringify(payload, null, 2);
}

interface ParsedImportItem {
  key: string;
  label: string;
  matchType: 'process_name' | 'process_path';
  matchValue: string;
  enabled: boolean;
  targetNodeId: string;
  bypassCn?: boolean;
}

function resolveImportedTarget(
  rawTargetId: unknown,
  rawTargetName: unknown,
  nodes: ProxyNode[],
): { targetNodeId: string; warning?: string } {
  const rawTarget = typeof rawTargetId === 'string' ? rawTargetId.trim() : '';
  const targetName = typeof rawTargetName === 'string' ? rawTargetName.trim() : '';

  // 1. Sentinel targets are always valid.
  if (rawTarget === 'direct' || rawTarget === 'block') {
    return { targetNodeId: rawTarget };
  }

  // 2. Keep any well-formed country group target, even if the group currently
  //    has no nodes — nodes may come back on the next subscription refresh.
  if (extractCountryCode(rawTarget) && COUNTRY_TARGET_RE.test(rawTarget)) {
    return { targetNodeId: rawTarget };
  }

  // 3. Concrete node id that still exists.
  if (rawTarget && nodes.some((n) => n.id === rawTarget)) {
    return { targetNodeId: rawTarget };
  }

  // 4. Fall back to an exact (case-insensitive) node name match. This keeps
  //    exports portable across machines where node ids differ.
  if (targetName) {
    const wanted = targetName.toLowerCase();
    const byName = nodes.find((n) => n.name.trim().toLowerCase() === wanted);
    if (byName) {
      return { targetNodeId: byName.id };
    }
  }

  // 5. Nothing matched: route direct and tell the user why.
  const missing = rawTarget || targetName || '(空)';
  return {
    targetNodeId: 'direct',
    warning: `目标节点 "${missing}" 不存在，已回退为直连`,
  };
}

function readImportItems(rawJson: string): unknown[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw new Error('应用规则导入失败：内容为空');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`应用规则导入失败：JSON 解析错误 (${reason})`);
  }

  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (isPlainObject(parsed) && Array.isArray(parsed.rules)) {
    return parsed.rules;
  }
  throw new Error('应用规则导入失败：期望 { rules: [...] } 或 [...] 格式');
}

export function parseAndMergeAppRules(
  rawJson: string,
  existingRules: AppRouteRule[],
  nodes: ProxyNode[],
  mode: 'merge' | 'replace' = 'merge',
): { rules: AppRouteRule[]; added: number; updated: number; skipped: number; warnings: string[] } {
  const items = readImportItems(rawJson);
  const warnings: string[] = [];
  const parsedItems: ParsedImportItem[] = [];
  let skipped = 0;

  items.forEach((item, index) => {
    if (!isPlainObject(item)) {
      skipped += 1;
      warnings.push(`第 ${index + 1} 条规则无效：不是对象，已跳过`);
      return;
    }

    const matchType = item.matchType;
    if (matchType !== 'process_name' && matchType !== 'process_path') {
      skipped += 1;
      warnings.push(`第 ${index + 1} 条规则无效：matchType 必须为 process_name 或 process_path`);
      return;
    }

    const matchValue = typeof item.matchValue === 'string' ? item.matchValue.trim() : '';
    if (!matchValue) {
      skipped += 1;
      warnings.push(`第 ${index + 1} 条规则无效：matchValue 不能为空`);
      return;
    }

    const { targetNodeId, warning } = resolveImportedTarget(
      item.targetNodeId,
      item.targetNodeName,
      nodes,
    );
    if (warning) {
      warnings.push(`第 ${index + 1} 条规则：${warning}`);
    }

    const label =
      typeof item.label === 'string' && item.label.trim() ? item.label.trim() : matchValue;
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
    const bypassCn = typeof item.bypassCn === 'boolean' ? item.bypassCn : undefined;

    parsedItems.push({
      key: `${matchType}:${matchValue.toLowerCase()}`,
      label,
      matchType,
      matchValue,
      enabled,
      targetNodeId,
      ...(bypassCn ? { bypassCn: true } : {}),
    });
  });

  if (mode === 'replace') {
    const byKey = new Map<string, ParsedImportItem>();
    for (const item of parsedItems) {
      // Keep the last occurrence of a duplicated key.
      byKey.delete(item.key);
      byKey.set(item.key, item);
    }
    const rules: AppRouteRule[] = [];
    for (const item of byKey.values()) {
      rules.push({
        id: freshRuleId(),
        enabled: item.enabled,
        label: item.label,
        matchType: item.matchType,
        matchValue: item.matchValue,
        targetNodeId: item.targetNodeId,
        ...(item.bypassCn ? { bypassCn: true } : {}),
      });
    }
    return { rules, added: rules.length, updated: 0, skipped, warnings };
  }

  const rules: AppRouteRule[] = existingRules.map((rule) => ({ ...rule }));
  const indexByKey = new Map<string, number>();
  rules.forEach((rule, index) => {
    indexByKey.set(`${rule.matchType}:${rule.matchValue.trim().toLowerCase()}`, index);
  });

  let added = 0;
  let updated = 0;

  for (const item of parsedItems) {
    const existingIndex = indexByKey.get(item.key);

    if (existingIndex === undefined) {
      const rule: AppRouteRule = {
        id: freshRuleId(),
        enabled: item.enabled,
        label: item.label,
        matchType: item.matchType,
        matchValue: item.matchValue,
        targetNodeId: item.targetNodeId,
        ...(item.bypassCn ? { bypassCn: true } : {}),
      };
      rules.push(rule);
      indexByKey.set(item.key, rules.length - 1);
      added += 1;
      continue;
    }

    const existing = rules[existingIndex];
    const changed =
      existing.targetNodeId !== item.targetNodeId ||
      existing.enabled !== item.enabled ||
      existing.label !== item.label ||
      Boolean(existing.bypassCn) !== Boolean(item.bypassCn);

    if (changed) {
      // Preserve the existing rule id so UI selections / history references
      // keep pointing at the same rule.
      const nextRule: AppRouteRule = {
        ...existing,
        label: item.label,
        matchType: item.matchType,
        matchValue: item.matchValue,
        enabled: item.enabled,
        targetNodeId: item.targetNodeId,
      };
      if (item.bypassCn) {
        nextRule.bypassCn = true;
      } else {
        delete nextRule.bypassCn;
      }
      rules[existingIndex] = nextRule;
      updated += 1;
    } else {
      skipped += 1;
    }
  }

  return { rules, added, updated, skipped, warnings };
}
