import React, { useState, useEffect, useCallback } from 'react';

interface Rule {
  id: string;
  name: string;
  description?: string;
  category: string;
  detection_method: string;
  pattern?: string;
  source_file?: string;
  enabled: number;
}

type CorrectionRuleStatus = 'proposed' | 'active' | 'muted';

interface CorrectionRule {
  id: string;
  scope: 'workspace' | 'session';
  text: string;
  why?: string;
  source_session_id: string;
  source_transcript?: string;
  source_turn_index: number;
  verbatim_correction: string;
  trigger_kind: 'phrase' | 'question' | 'action-class';
  status: CorrectionRuleStatus;
  answer_text?: string;
  hit_count: number;
  created_at: string;
  updated_at: string;
}

interface NotificationConfig {
  classification: string;
  notify_enabled: number;
  sound_enabled: number;
  min_severity: string;
}

// All classification types the supervisor can produce
const CLASSIFICATIONS = [
  { id: 'DEBUG_LOOP', label: 'Debug Loop', desc: 'Repeated test failures or error cycles' },
  { id: 'DRIFTING', label: 'Drifting', desc: 'Agent veering off the intended task' },
  { id: 'PLAN_ABANDON', label: 'Plan Abandon', desc: 'Stopped following the established plan' },
  { id: 'RULE_BREAK', label: 'Rule Break', desc: 'Violated a configured rule' },
  { id: 'BLOCKED', label: 'Blocked', desc: 'Agent is stuck and not making progress' },
  { id: 'SCOPE_CREEP', label: 'Scope Creep', desc: 'Expanding beyond original scope' },
  { id: 'CONTEXT_DECAY', label: 'Context Decay', desc: 'Lost context after compaction' },
];

const SEVERITY_OPTIONS = ['low', 'medium', 'high', 'critical'];

const CATEGORY_OPTIONS = ['quality', 'workflow', 'architecture', 'behavioral', 'scope', 'general'];

interface RulesPageProps {
  onClose: () => void;
}

type Tab = 'rules' | 'corrections' | 'notifications' | 'editor';

export function RulesPage({ onClose }: RulesPageProps) {
  const [tab, setTab] = useState<Tab>('rules');
  const [rules, setRules] = useState<Rule[]>([]);
  const [correctionRules, setCorrectionRules] = useState<CorrectionRule[]>([]);
  const [configs, setConfigs] = useState<Map<string, NotificationConfig>>(new Map());
  const [editorContent, setEditorContent] = useState('');
  const [editorPreview, setEditorPreview] = useState<Rule[]>([]);
  const [filterCategory, setFilterCategory] = useState<string>('all');
  const [editingRule, setEditingRule] = useState<Rule | null>(null);

  // Load data on mount
  useEffect(() => {
    window.singularity.rules.list().then((data) => {
      if (Array.isArray(data)) setRules(data as Rule[]);
    });
    window.singularity.rules.correctionRules().then((data) => {
      if (Array.isArray(data)) setCorrectionRules(data as CorrectionRule[]);
    });
    window.singularity.notifications.getConfigs().then((data) => {
      if (!Array.isArray(data)) return;
      const map = new Map<string, NotificationConfig>();
      for (const c of data as NotificationConfig[]) {
        map.set(c.classification, c);
      }
      setConfigs(map);
    });
  }, []);

  const refreshRules = useCallback(async () => {
    const data = await window.singularity.rules.list();
    if (Array.isArray(data)) setRules(data as Rule[]);
  }, []);

  const refreshCorrectionRules = useCallback(async () => {
    const data = await window.singularity.rules.correctionRules();
    if (Array.isArray(data)) setCorrectionRules(data as CorrectionRule[]);
  }, []);

  const handleToggleRule = useCallback(async (ruleId: string, enabled: boolean) => {
    await window.singularity.rules.toggle(ruleId, enabled);
    setRules((prev) => prev.map((r) => r.id === ruleId ? { ...r, enabled: enabled ? 1 : 0 } : r));
  }, []);

  const handleDeleteRule = useCallback(async (ruleId: string) => {
    await window.singularity.rules.delete(ruleId);
    setRules((prev) => prev.filter((r) => r.id !== ruleId));
  }, []);

  const handleSaveNotificationConfig = useCallback(async (classification: string, update: Partial<NotificationConfig>) => {
    const existing = configs.get(classification) || {
      classification,
      notify_enabled: 1,
      sound_enabled: 1,
      min_severity: 'medium',
    };
    const updated = { ...existing, ...update };
    await window.singularity.notifications.saveConfig(updated);
    setConfigs((prev) => {
      const next = new Map(prev);
      next.set(classification, updated);
      return next;
    });
  }, [configs]);

  const handleParsePreview = useCallback(async () => {
    if (!editorContent.trim()) {
      setEditorPreview([]);
      return;
    }
    const parsed = await window.singularity.rules.parseMarkdown(editorContent);
    setEditorPreview(parsed as Rule[]);
  }, [editorContent]);

  const handleSaveFromEditor = useCallback(async () => {
    if (editorPreview.length === 0) return;
    for (const rule of editorPreview) {
      // parseMarkdownRules returns core Rule (camelCase) — map to DB format
      const r = rule as unknown as Record<string, unknown>;
      await window.singularity.rules.save({
        id: rule.id,
        name: rule.name,
        description: rule.description || null,
        category: rule.category,
        detection_method: r.detectionMethod || rule.detection_method || 'heuristic',
        pattern: rule.pattern || null,
        source_file: 'editor',
        enabled: 1,
      });
    }
    await refreshRules();
    setEditorContent('');
    setEditorPreview([]);
    setTab('rules');
  }, [editorPreview, refreshRules]);

  const handleImportFile = useCallback(async () => {
    try {
      const paths = await window.singularity.onboarding.pickFiles();
      if (paths.length > 0) {
        await window.singularity.onboarding.loadRulesFiles(paths);
        await refreshRules();
      }
    } catch { /* user cancelled */ }
  }, [refreshRules]);

  const handleSaveEditedRule = useCallback(async (rule: Rule) => {
    await window.singularity.rules.save({
      id: rule.id,
      name: rule.name,
      description: rule.description || null,
      category: rule.category,
      detection_method: rule.detection_method,
      pattern: rule.pattern || null,
      source_file: rule.source_file || null,
      enabled: rule.enabled,
    });
    setEditingRule(null);
    await refreshRules();
  }, [refreshRules]);

  const handleSetCorrectionRuleStatus = useCallback(async (ruleId: string, status: CorrectionRuleStatus) => {
    await window.singularity.rules.setCorrectionRuleStatus(ruleId, status);
    await refreshCorrectionRules();
  }, [refreshCorrectionRules]);

  const filteredRules = filterCategory === 'all'
    ? rules
    : rules.filter((r) => r.category === filterCategory);

  const categoryCounts = rules.reduce((acc, r) => {
    acc[r.category] = (acc[r.category] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  const proposedCorrectionCount = correctionRules.filter((rule) => rule.status === 'proposed').length;

  return (
    <div className="rules-page">
      <div className="rules-page__header">
        <h2 className="rules-page__title">Rules & Notifications</h2>
        <button className="btn btn-sm btn-secondary" onClick={onClose}>Close</button>
      </div>

      {/* Tabs */}
      <div className="rules-page__tabs">
        <button
          className={`rules-page__tab ${tab === 'rules' ? 'rules-page__tab--active' : ''}`}
          onClick={() => setTab('rules')}
        >
          Rules ({rules.length})
        </button>
        <button
          className={`rules-page__tab ${tab === 'corrections' ? 'rules-page__tab--active' : ''}`}
          onClick={() => setTab('corrections')}
        >
          Corrections ({proposedCorrectionCount})
        </button>
        <button
          className={`rules-page__tab ${tab === 'notifications' ? 'rules-page__tab--active' : ''}`}
          onClick={() => setTab('notifications')}
        >
          Notifications
        </button>
        <button
          className={`rules-page__tab ${tab === 'editor' ? 'rules-page__tab--active' : ''}`}
          onClick={() => setTab('editor')}
        >
          Add Rules
        </button>
      </div>

      <div className="rules-page__content">
        {/* ====================== Rules Tab ====================== */}
        {tab === 'rules' && (
          <div className="rules-tab">
            {/* Actions bar */}
            <div className="rules-tab__actions">
              <select
                className="rules-tab__filter"
                value={filterCategory}
                onChange={(e) => setFilterCategory(e.target.value)}
              >
                <option value="all">All categories ({rules.length})</option>
                {Object.entries(categoryCounts).sort().map(([cat, count]) => (
                  <option key={cat} value={cat}>{cat} ({count})</option>
                ))}
              </select>
              <button className="btn btn-sm btn-primary" onClick={handleImportFile}>
                Import File
              </button>
              <button
                className="btn btn-sm btn-secondary"
                onClick={() => setTab('editor')}
              >
                Write Rules
              </button>
            </div>

            {/* Rules list */}
            {filteredRules.length === 0 ? (
              <div className="rules-tab__empty">
                <div className="rules-tab__empty-icon">&#9881;</div>
                <div>No rules configured</div>
                <div className="rules-tab__empty-hint">
                  Import a CLAUDE.md file or write rules in markdown to get started.
                  Rules help the supervisor detect when Claude Code is deviating from your guidelines.
                </div>
                <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
                  <button className="btn btn-sm btn-primary" onClick={handleImportFile}>Import File</button>
                  <button className="btn btn-sm btn-secondary" onClick={() => setTab('editor')}>Write Rules</button>
                </div>
              </div>
            ) : (
              <div className="rules-tab__list">
                {filteredRules.map((rule) => (
                  <div key={rule.id} className={`rule-card ${rule.enabled ? '' : 'rule-card--disabled'}`}>
                    <div className="rule-card__header">
                      <label className="rule-card__toggle">
                        <input
                          type="checkbox"
                          checked={rule.enabled === 1}
                          onChange={(e) => handleToggleRule(rule.id, e.target.checked)}
                        />
                      </label>
                      <div className="rule-card__info">
                        <div className="rule-card__name">{rule.name}</div>
                        {rule.description && rule.description !== rule.name && (
                          <div className="rule-card__desc">{rule.description}</div>
                        )}
                      </div>
                      <div className="rule-card__actions">
                        <span className="rule-card__badge">{rule.category}</span>
                        <span className="rule-card__badge rule-card__badge--method">{rule.detection_method}</span>
                        <button
                          className="rule-card__btn"
                          onClick={() => setEditingRule({ ...rule })}
                          title="Edit"
                        >
                          &#9998;
                        </button>
                        <button
                          className="rule-card__btn rule-card__btn--danger"
                          onClick={() => handleDeleteRule(rule.id)}
                          title="Delete"
                        >
                          &#10005;
                        </button>
                      </div>
                    </div>
                    {rule.pattern && (
                      <div className="rule-card__pattern">
                        Pattern: <code>{rule.pattern}</code>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ====================== Corrections Tab ====================== */}
        {tab === 'corrections' && (
          <div className="rules-tab">
            {correctionRules.length === 0 ? (
              <div className="rules-tab__empty">
                <div className="rules-tab__empty-icon">&#9881;</div>
                <div>No correction rules captured</div>
                <div className="rules-tab__empty-hint">
                  Durable user corrections will appear here for review before they become active.
                </div>
              </div>
            ) : (
              <div className="rules-tab__list">
                {correctionRules.map((rule) => (
                  <div key={rule.id} className={`rule-card ${rule.status === 'muted' ? 'rule-card--disabled' : ''}`}>
                    <div className="rule-card__header">
                      <div className="rule-card__info">
                        <div className="rule-card__name">{rule.text}</div>
                        {rule.why && <div className="rule-card__desc">{rule.why}</div>}
                      </div>
                      <div className="rule-card__actions">
                        <span className="rule-card__badge">{rule.status}</span>
                        <span className="rule-card__badge rule-card__badge--method">{rule.trigger_kind}</span>
                        {rule.status !== 'active' && (
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => handleSetCorrectionRuleStatus(rule.id, 'active')}
                          >
                            Activate
                          </button>
                        )}
                        {rule.status !== 'muted' && (
                          <button
                            className="btn btn-sm btn-secondary"
                            onClick={() => handleSetCorrectionRuleStatus(rule.id, 'muted')}
                          >
                            Mute
                          </button>
                        )}
                        {rule.status === 'muted' && (
                          <button
                            className="btn btn-sm btn-secondary"
                            onClick={() => handleSetCorrectionRuleStatus(rule.id, 'proposed')}
                          >
                            Restore
                          </button>
                        )}
                      </div>
                    </div>
                    {rule.answer_text && (
                      <div className="rule-card__pattern">
                        Answer: <code>{rule.answer_text}</code>
                      </div>
                    )}
                    <div className="rule-card__pattern">
                      Source turn {rule.source_turn_index}: <code>{rule.verbatim_correction}</code>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ====================== Notifications Tab ====================== */}
        {tab === 'notifications' && (
          <div className="notifications-tab">
            <div className="notifications-tab__intro">
              Configure notifications for each classification type. Disable notifications for
              classifications you don't care about, or adjust severity thresholds per type.
            </div>

            <div className="notifications-tab__list">
              {CLASSIFICATIONS.map(({ id, label, desc }) => {
                const config = configs.get(id) || {
                  classification: id,
                  notify_enabled: 1,
                  sound_enabled: 1,
                  min_severity: 'medium',
                };

                return (
                  <div key={id} className={`notif-card ${config.notify_enabled ? '' : 'notif-card--disabled'}`}>
                    <div className="notif-card__header">
                      <div className="notif-card__info">
                        <div className="notif-card__label">{label}</div>
                        <div className="notif-card__desc">{desc}</div>
                      </div>
                      <label className="notif-card__toggle" title="Enable notifications">
                        <input
                          type="checkbox"
                          checked={!!config.notify_enabled}
                          onChange={(e) => handleSaveNotificationConfig(id, {
                            notify_enabled: e.target.checked ? 1 : 0,
                          })}
                        />
                        <span className="notif-card__toggle-label">Notify</span>
                      </label>
                    </div>
                    {!!config.notify_enabled && (
                      <div className="notif-card__options">
                        <label className="notif-card__option">
                          <input
                            type="checkbox"
                            checked={!!config.sound_enabled}
                            onChange={(e) => handleSaveNotificationConfig(id, {
                              sound_enabled: e.target.checked ? 1 : 0,
                            })}
                          />
                          <span>Sound</span>
                        </label>
                        <label className="notif-card__option">
                          <span>Min severity:</span>
                          <select
                            value={config.min_severity}
                            onChange={(e) => handleSaveNotificationConfig(id, {
                              min_severity: e.target.value,
                            })}
                          >
                            {SEVERITY_OPTIONS.map((s) => (
                              <option key={s} value={s}>{s}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ====================== Editor Tab ====================== */}
        {tab === 'editor' && (
          <div className="editor-tab">
            <div className="editor-tab__intro">
              Write rules in markdown. Use headers for categories and bullet points for rules.
              The parser supports CLAUDE.md format, codex-style, and plain markdown.
            </div>

            <div className="editor-tab__example">
              <details>
                <summary>Example format</summary>
                <pre>{`# Quality
- Always run tests before committing
- Never use console.log in production code

# Workflow
- Must create a plan before implementing features
- Always review changes with git diff before committing

# Architecture
- Keep components under 200 lines
- Use TypeScript strict mode`}</pre>
              </details>
            </div>

            <textarea
              className="editor-tab__textarea"
              value={editorContent}
              onChange={(e) => setEditorContent(e.target.value)}
              placeholder="# Category Name&#10;- Your rule here&#10;- Another rule&#10;&#10;# Another Category&#10;- More rules..."
              spellCheck={false}
            />

            <div className="editor-tab__actions">
              <button
                className="btn btn-sm btn-secondary"
                onClick={handleParsePreview}
                disabled={!editorContent.trim()}
              >
                Preview ({editorPreview.length} rules)
              </button>
              <button
                className="btn btn-sm btn-primary"
                onClick={handleSaveFromEditor}
                disabled={editorPreview.length === 0}
              >
                Save {editorPreview.length} Rules
              </button>
              <button
                className="btn btn-sm btn-secondary"
                onClick={handleImportFile}
              >
                Import from File
              </button>
            </div>

            {/* Preview */}
            {editorPreview.length > 0 && (
              <div className="editor-tab__preview">
                <div className="editor-tab__preview-title">
                  Preview: {editorPreview.length} rule{editorPreview.length !== 1 ? 's' : ''} parsed
                </div>
                {editorPreview.map((rule, i) => {
                  const r = rule as unknown as Record<string, unknown>;
                  const method = (r.detectionMethod || rule.detection_method || 'heuristic') as string;
                  return (
                    <div key={i} className="editor-tab__preview-rule">
                      <span className="rule-card__badge">{rule.category}</span>
                      <span className="editor-tab__preview-name">{rule.name}</span>
                      <span className="rule-card__badge rule-card__badge--method">{method}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Edit Rule Modal */}
      {editingRule && (
        <div className="rule-edit-overlay" onClick={() => setEditingRule(null)}>
          <div className="rule-edit-modal" onClick={(e) => e.stopPropagation()}>
            <h3>Edit Rule</h3>
            <label className="rule-edit__field">
              <span>Name</span>
              <input
                type="text"
                value={editingRule.name}
                onChange={(e) => setEditingRule({ ...editingRule, name: e.target.value })}
              />
            </label>
            <label className="rule-edit__field">
              <span>Description</span>
              <textarea
                value={editingRule.description || ''}
                onChange={(e) => setEditingRule({ ...editingRule, description: e.target.value })}
                rows={3}
              />
            </label>
            <label className="rule-edit__field">
              <span>Category</span>
              <select
                value={editingRule.category}
                onChange={(e) => setEditingRule({ ...editingRule, category: e.target.value })}
              >
                {CATEGORY_OPTIONS.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </label>
            <label className="rule-edit__field">
              <span>Detection method</span>
              <select
                value={editingRule.detection_method}
                onChange={(e) => setEditingRule({ ...editingRule, detection_method: e.target.value })}
              >
                <option value="heuristic">Heuristic</option>
                <option value="pattern">Pattern</option>
                <option value="llm">LLM</option>
                <option value="composite">Composite</option>
              </select>
            </label>
            <label className="rule-edit__field">
              <span>Pattern (optional)</span>
              <input
                type="text"
                value={editingRule.pattern || ''}
                onChange={(e) => setEditingRule({ ...editingRule, pattern: e.target.value })}
                placeholder="/regex/ or substring"
              />
            </label>
            <div className="rule-edit__actions">
              <button className="btn btn-sm btn-secondary" onClick={() => setEditingRule(null)}>Cancel</button>
              <button className="btn btn-sm btn-primary" onClick={() => handleSaveEditedRule(editingRule)}>Save</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
