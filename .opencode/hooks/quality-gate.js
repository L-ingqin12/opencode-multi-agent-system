/**
 * Quality Gate Hook — 子智能体输出质量门控
 *
 * 在子智能体返回后自动执行质量检查，不通过则携带反馈重试。
 *
 * 安装: 在 opencode.json 中配置:
 * {
 *   "hooks": {
 *     "tool.execute.after": [".opencode/hooks/quality-gate.js"]
 *   }
 * }
 */

// 质量门控规则
const GATES = {
  // 代码生成类子智能体
  code_generators: {
    agents: ['test-writer', 'refactor-specialist', 'debugger', 'doc-writer'],
    checks: [
      {
        id: 'syntax',
        severity: 'BLOCKER',
        description: '代码语法检查',
        check(output) {
          // 检查是否有明显的语法错误标记
          const codeBlocks = extractCodeBlocks(output);
          if (codeBlocks.length === 0 && expectsCode(output)) {
            return { pass: false, reason: '输出中没有找到代码块' };
          }
          return { pass: true };
        }
      },
      {
        id: 'completeness',
        severity: 'BLOCKER',
        description: '输出完整性检查',
        check(output) {
          const issues = [];
          // 检查是否有说明但没有实际代码
          if (hasDescription(output) && !hasCodeOrContent(output)) {
            issues.push('只包含文字描述，缺少实际代码/文档内容');
          }
          // 检查是否有明显的 TODO/占位符
          if (output.includes('TODO') && countCodeLines(output) < 3) {
            issues.push('包含 TODO 占位符但缺少实际实现');
          }
          return issues.length === 0
            ? { pass: true }
            : { pass: false, reason: issues.join('; ') };
        }
      },
      {
        id: 'no_hallucination',
        severity: 'BLOCKER',
        description: '防止幻觉引用',
        check(output) {
          // 提取 require/import 语句中的模块名
          const imports = extractImports(output);
          const nonExistent = imports.filter(mod => {
            if (mod.startsWith('/') || mod.startsWith('./') || mod.startsWith('../')) {
              // 本地文件路径 — 不做静态检查 (运行时 by orchestrator)
              return false;
            }
            // 外部模块 — 可以在这里检查 npm registry
            return false; // 占位: 实际实现可以查询 npm registry
          });
          return nonExistent.length === 0
            ? { pass: true }
            : { pass: false, reason: `可能不存在的模块: ${nonExistent.join(', ')}` };
        }
      }
    ]
  },

  // 分析类子智能体
  analyzers: {
    agents: ['code-reviewer', 'security-auditor'],
    checks: [
      {
        id: 'specificity',
        severity: 'BLOCKER',
        description: '发现必须引用具体行号',
        check(output) {
          // 检查是否包含 file:line 格式的引用
          const hasSpecificRefs = /\S+:\d+/.test(output);
          const hasFindings = /\[S-\d+\]|\[CRIT-\d+\]|\[W-\d+\]/.test(output);
          if (hasFindings && !hasSpecificRefs) {
            return { pass: false, reason: '发现问题但未引用具体文件路径和行号' };
          }
          return { pass: true };
        }
      },
      {
        id: 'actionable',
        severity: 'WARNING',
        description: '每个问题应有修复建议',
        check(output) {
          // 检查修复建议块
          const fixBlocks = (output.match(/```diff[\s\S]*?```/g) || []).length;
          const findings = (output.match(/\[S-\d+\]|\[CRIT-\d+\]/g) || []).length;
          if (findings > 0 && fixBlocks < findings * 0.5) {
            return { pass: false, reason: `${findings} 个问题但只有 ${fixBlocks} 个修复建议` };
          }
          return { pass: true };
        }
      }
    ]
  }
};

// 状态追踪
const taskStates = new Map();

const MAX_RETRIES = 3;
const SAME_FAILURE_THRESHOLD = 2;

function extractCodeBlocks(output) {
  return (output.match(/```[\s\S]*?```/g) || []);
}

function expectsCode(output) {
  // 如果输出中提到"生成"、"编写"、"实现"则期望有代码
  return /生成|编写|实现|创建|添加|修改/.test(output);
}

function hasDescription(output) {
  return output.length > 100;
}

function hasCodeOrContent(output) {
  return extractCodeBlocks(output).length > 0;
}

function countCodeLines(output) {
  const blocks = extractCodeBlocks(output);
  return blocks.reduce((sum, block) => sum + block.split('\n').length, 0);
}

function extractImports(output) {
  const requireRe = /require\(['"]([^'"]+)['"]\)/g;
  const importRe = /import .* from ['"]([^'"]+)['"]/g;
  const modules = [];
  let match;
  while ((match = requireRe.exec(output)) !== null) modules.push(match[1]);
  while ((match = importRe.exec(output)) !== null) modules.push(match[1]);
  return modules;
}

/**
 * 运行质量门控
 * @param {string} agentName — 子智能体名称
 * @param {string} output — 子智能体输出
 * @param {number} retryCount — 当前重试次数
 * @param {string[]} previousFailures — 上轮失败的门控 ID
 * @returns {{ pass: boolean, failures: object[], action: 'ACCEPT'|'RETRY'|'ESCALATE' }}
 */
function runQualityGates(agentName, output, retryCount, previousFailures) {
  // 找到适用的规则集
  let rules;
  if (GATES.code_generators.agents.includes(agentName)) {
    rules = GATES.code_generators.checks;
  } else if (GATES.analyzers.agents.includes(agentName)) {
    rules = GATES.analyzers.checks;
  } else {
    return { pass: true, failures: [], action: 'ACCEPT' };
  }

  const failures = [];
  for (const rule of rules) {
    const result = rule.check(output);
    if (!result.pass) {
      failures.push({
        gate: rule.id,
        severity: rule.severity,
        reason: result.reason
      });
    }
  }

  const blockers = failures.filter(f => f.severity === 'BLOCKER');

  if (blockers.length === 0) {
    return { pass: true, failures, action: 'ACCEPT' };
  }

  // 死循环检测: 同一门控连续失败
  const currentGateIds = blockers.map(f => f.gate).sort().join(',');
  const previousGateIds = (previousFailures || []).sort().join(',');

  if (currentGateIds === previousGateIds && retryCount >= SAME_FAILURE_THRESHOLD - 1) {
    return {
      pass: false,
      failures: blockers,
      action: 'ESCALATE',
      reason: `连续 ${retryCount + 1} 次失败于相同门控: ${currentGateIds}`
    };
  }

  if (retryCount >= MAX_RETRIES) {
    return {
      pass: false,
      failures: blockers,
      action: 'ESCALATE',
      reason: `超过最大重试次数 (${MAX_RETRIES})`
    };
  }

  return {
    pass: false,
    failures: blockers,
    action: 'RETRY',
    feedback: blockers.map(b => `[GATE:${b.gate}] ${b.reason}`).join('\n')
  };
}

/**
 * 构建 RETRY 反馈文本，追加到子智能体的 prompt 中
 */
function buildRetryFeedback(failures) {
  const blockers = failures.filter(f => f.severity === 'BLOCKER');
  const warnings = failures.filter(f => f.severity === 'WARNING');

  let feedback = '\n## ⚠️ 上一轮未通过质量检查\n';

  if (blockers.length > 0) {
    feedback += '### 阻塞问题 (必须修复):\n';
    blockers.forEach(f => {
      feedback += `- [GATE:${f.gate}] ${f.reason}\n`;
    });
  }

  if (warnings.length > 0) {
    feedback += '### 改进建议:\n';
    warnings.forEach(f => {
      feedback += `- [GATE:${f.gate}] ${f.reason}\n`;
    });
  }

  feedback += '\n### 本轮要求:\n请基于以上反馈修正输出，确保所有阻塞问题已解决。\n';

  return feedback;
}

// 导出给 OpenCode hook 系统使用
module.exports = {
  GATES,
  runQualityGates,
  buildRetryFeedback,
  taskStates,
  MAX_RETRIES,
  SAME_FAILURE_THRESHOLD
};
