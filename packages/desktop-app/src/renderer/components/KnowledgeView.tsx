import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  KnowledgeAskResult,
  KnowledgeChatTurn,
  KnowledgeClient,
  KnowledgeDashboardData,
  KnowledgeNodeSummary,
  KnowledgeProjectSummary,
} from '../../shared/types';

const EMPTY: KnowledgeDashboardData = {
  vaultPath: '~/.singularity/knowledge',
  totalSessions: 0,
  capturedSessions: 0,
  failedSessions: 0,
  unresolvedSessions: 0,
  redactionCount: 0,
  totalNodes: 0,
  activeNodes: 0,
  staleNodes: 0,
  contestedNodes: 0,
  archivedNodes: 0,
  running: false,
  projects: [],
  candidates: [],
  clients: [],
  recentNodes: [],
};

const CLIENT_MARKS: Record<KnowledgeClient, string> = {
  codex: 'CX',
  claude: 'CL',
  opencode: 'OC',
  vscode: 'VS',
};

const KIND_PRESENTATION: Record<string, { label: string; mark: string; priority: number }> = {
  decision: { label: 'Decisions', mark: 'DE', priority: 0 },
  architecture: { label: 'Architecture', mark: 'AR', priority: 1 },
  constraint: { label: 'Constraints', mark: 'CO', priority: 2 },
  procedure: { label: 'Procedures', mark: 'PR', priority: 3 },
  failure_fix: { label: 'Fixes & learnings', mark: 'FX', priority: 4 },
  verification: { label: 'Verification', mark: 'VE', priority: 5 },
  pattern: { label: 'Patterns', mark: 'PA', priority: 6 },
  release: { label: 'Releases', mark: 'RE', priority: 7 },
  file_structure: { label: 'Files mapped', mark: 'FI', priority: 8 },
  session: { label: 'Session dossiers', mark: 'SE', priority: 9 },
};

const STARTER_QUESTIONS = [
  'What architecture decisions should I know before changing this project?',
  'What failures have repeated here, and how were they fixed?',
  'How is this project tested and verified?',
  'What release constraints should the next agent follow?',
];

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  result?: KnowledgeAskResult;
}

function compact(value: number): string {
  return new Intl.NumberFormat('en', { notation: value > 999 ? 'compact' : 'standard' }).format(value);
}

function timeAgo(value?: string): string {
  if (!value) return 'not built yet';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

function projectName(project: KnowledgeProjectSummary): string {
  return project.name || project.root.split('/').filter(Boolean).at(-1) || 'Project';
}

function sourceMarker(index: number): string {
  return `K${index + 1}`;
}

function inlineAnswer(text: string): React.ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={`${part}-${index}`}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={`${part}-${index}`}>{part.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={`${part}-${index}`}>{part}</React.Fragment>;
  });
}

function AnswerText({ content }: { content: string }) {
  const blocks = content.trim().split(/\n\s*\n/).filter(Boolean);
  return (
    <div className="knowledge-chat__answer">
      {blocks.map((block, blockIndex) => {
        const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
        const list = lines.every((line) => /^[-*]\s+/.test(line));
        if (list) {
          return (
            <ul key={`${block}-${blockIndex}`}>
              {lines.map((line, lineIndex) => (
                <li key={`${line}-${lineIndex}`}>{inlineAnswer(line.replace(/^[-*]\s+/, ''))}</li>
              ))}
            </ul>
          );
        }
        return <p key={`${block}-${blockIndex}`}>{inlineAnswer(lines.join(' '))}</p>;
      })}
    </div>
  );
}

function citedSources(result: KnowledgeAskResult): Array<{ source: KnowledgeNodeSummary; index: number }> {
  const cited = new Set<number>();
  for (const match of result.answer.matchAll(/\[K(\d+)\]/g)) {
    const index = Number(match[1]) - 1;
    if (index >= 0 && index < result.sources.length) cited.add(index);
  }
  const indexes = cited.size > 0 ? [...cited].sort((left, right) => left - right) : result.sources.map((_, index) => index);
  return indexes.map((index) => ({ source: result.sources[index], index }));
}

export function KnowledgeView() {
  const [data, setData] = useState<KnowledgeDashboardData>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [selectedProject, setSelectedProject] = useState<string>();
  const [selectedRepo, setSelectedRepo] = useState<string>();
  const [question, setQuestion] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [asking, setAsking] = useState(false);
  const [busyClient, setBusyClient] = useState<KnowledgeClient>();
  const [instructions, setInstructions] = useState<string[]>();
  const transcriptRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await window.singularity.knowledge.dashboard();
      setData(next);
      setError(undefined);
      setSelectedProject((current) => current ?? next.projects[0]?.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Knowledge service is unavailable');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.singularity.knowledge.onProgress((next) => {
      setData(next);
      setSelectedProject((current) => current ?? next.projects[0]?.id);
    });
  }, [refresh]);

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight, behavior: 'smooth' });
  }, [asking, messages]);

  const project = useMemo(
    () => data.projects.find((item) => item.id === selectedProject) ?? data.projects[0],
    [data.projects, selectedProject],
  );
  const repo = useMemo(
    () => project?.repos.find((item) => item.id === selectedRepo),
    [project, selectedRepo],
  );
  const scopeLabel = project ? `${projectName(project)}${repo ? ` / ${repo.name}` : ''}` : 'your workspace';
  const scopeCounts = repo?.kindCounts ?? project?.kindCounts ?? {};
  const categories = Object.entries(scopeCounts)
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => (KIND_PRESENTATION[left]?.priority ?? 99) - (KIND_PRESENTATION[right]?.priority ?? 99));
  const scopeNodeCount = repo?.nodeCount ?? project?.nodeCount ?? 0;
  const capturePercent = data.totalSessions > 0
    ? Math.round((data.capturedSessions / data.totalSessions) * 100)
    : 0;
  const maintainedNodes = data.activeNodes + data.staleNodes + data.contestedNodes;
  const currentPercent = maintainedNodes > 0
    ? Math.round((data.activeNodes / maintainedNodes) * 100)
    : 100;

  function chooseScope(projectId: string, repoId?: string) {
    setSelectedProject(projectId);
    setSelectedRepo(repoId);
    setMessages([]);
    setQuestion('');
    setError(undefined);
  }

  async function rebuild() {
    setError(undefined);
    try {
      await window.singularity.knowledge.rebuild();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh knowledge');
    }
  }

  async function askKnowledge(rawQuestion = question) {
    const nextQuestion = rawQuestion.trim();
    if (!nextQuestion || !project || asking) return;
    const userMessage: ChatMessage = { id: `user-${Date.now()}`, role: 'user', content: nextQuestion };
    const history: KnowledgeChatTurn[] = messages.slice(-6).map(({ role, content }) => ({ role, content }));
    setMessages((current) => [...current, userMessage]);
    setQuestion('');
    setAsking(true);
    setError(undefined);
    try {
      const result = await window.singularity.knowledge.ask({
        question: nextQuestion,
        projectId: project.id,
        repoId: repo?.id,
        traversalScope: repo ? 'repo' : 'project',
        history,
      });
      setMessages((current) => [...current, {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: result.answer,
        result,
      }]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Qwen could not answer from this knowledge scope');
    } finally {
      setAsking(false);
    }
  }

  async function toggleClient(client: KnowledgeClient, installed: boolean) {
    setBusyClient(client);
    setInstructions(undefined);
    setError(undefined);
    try {
      const result = installed
        ? await window.singularity.knowledge.uninstallClient(client)
        : await window.singularity.knowledge.installClient(client);
      if (result.instructions?.length) setInstructions(result.instructions);
      if (result.error) setError(result.error);
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `Could not update ${client}`);
    } finally {
      setBusyClient(undefined);
    }
  }

  return (
    <main className="knowledge-page">
      <header className="knowledge-hero">
        <div>
          <span className="knowledge-eyebrow"><i /> Local knowledge</span>
          <h1>Ask what your agents know.</h1>
          <p>Talk to local Qwen over evidence-backed knowledge, inside the exact project or repository boundary you choose.</p>
        </div>
        <div className="knowledge-hero__actions">
          <span>{data.running ? `${data.currentSession ?? 'Processing sessions'}…` : `Reconciled ${timeAgo(data.lastRebuiltAt)}`}</span>
          <button className="knowledge-primary" type="button" onClick={() => void rebuild()} disabled={data.running}>
            {data.running ? 'Processing…' : 'Refresh knowledge'}
          </button>
        </div>
      </header>

      <section className="knowledge-truth" aria-label="Knowledge capture status">
        <div><strong>{capturePercent}%</strong><span>sessions captured</span><small>{compact(data.capturedSessions)} of {compact(data.totalSessions)}</small></div>
        <div><strong>{compact(data.activeNodes)}</strong><span>working entries</span><small>{compact(data.archivedNodes)} retired history</small></div>
        <div><strong>{compact(data.projects.length)}</strong><span>projects mapped</span><small>{compact(data.projects.reduce((sum, item) => sum + item.repos.length, 0))} repositories</small></div>
        <div><strong>{currentPercent}%</strong><span>current knowledge</span><small>{compact(data.archivedNodes)} obsolete entries retired automatically</small></div>
      </section>

      {error && <div className="knowledge-notice knowledge-notice--error">{error}</div>}
      {instructions && (
        <div className="knowledge-notice">
          <strong>One secure step remains</strong>
          <ol>{instructions.map((step) => <li key={step}>{step}</li>)}</ol>
        </div>
      )}

      <div className="knowledge-workbench">
        <aside className="knowledge-scope">
          <div className="knowledge-section-heading">
            <div><span>Workspace map</span><small>Choose the retrieval boundary</small></div>
            <b>{data.projects.length}</b>
          </div>
          {loading ? <div className="knowledge-skeleton" /> : data.projects.length === 0 ? (
            <div className="knowledge-empty-copy">Refresh knowledge to map projects from your agent sessions.</div>
          ) : data.projects.map((item) => (
            <div className="knowledge-tree" key={item.id}>
              <button
                type="button"
                className={project?.id === item.id && !repo ? 'knowledge-tree__project knowledge-tree__project--active' : 'knowledge-tree__project'}
                onClick={() => chooseScope(item.id)}
              >
                <span className="knowledge-tree__glyph">P</span>
                <span><strong>{projectName(item)}</strong><small>{item.sessionCount} sessions · {item.nodeCount} entries</small></span>
              </button>
              {item.repos.map((itemRepo) => (
                <button
                  type="button"
                  key={itemRepo.id}
                  className={repo?.id === itemRepo.id ? 'knowledge-tree__repo knowledge-tree__repo--active' : 'knowledge-tree__repo'}
                  onClick={() => chooseScope(item.id, itemRepo.id)}
                >
                  <span className="knowledge-tree__branch" />
                  <span><strong>{itemRepo.name}</strong><small>{itemRepo.nodeCount} entries</small></span>
                </button>
              ))}
            </div>
          ))}
        </aside>

        <section className="knowledge-chat" aria-label={`Chat with ${scopeLabel} knowledge`}>
          <header className="knowledge-chat__header">
            <div className="knowledge-chat__aperture" aria-hidden="true"><span /></div>
            <div><span>Ask Qwen</span><strong>{scopeLabel}</strong></div>
            <small><i /> Local · {compact(scopeNodeCount)} entries</small>
          </header>

          <div className="knowledge-chat__transcript" ref={transcriptRef}>
            {messages.length === 0 ? (
              <div className="knowledge-chat__empty">
                <div className="knowledge-chat__empty-mark" aria-hidden="true"><span /></div>
                <h2>Start with the context, not from scratch.</h2>
                <p>Qwen will answer from active knowledge in {scopeLabel} and show the captured records behind its answer.</p>
                <div className="knowledge-chat__starters">
                  {STARTER_QUESTIONS.map((starter) => (
                    <button type="button" key={starter} onClick={() => void askKnowledge(starter)} disabled={!project || asking}>{starter}</button>
                  ))}
                </div>
              </div>
            ) : messages.map((message) => (
              <article key={message.id} className={`knowledge-chat__message knowledge-chat__message--${message.role}`}>
                <span>{message.role === 'user' ? 'You' : 'Qwen · local knowledge'}</span>
                {message.role === 'assistant' ? <AnswerText content={message.content} /> : <div>{message.content}</div>}
                {message.result && message.result.sources.length > 0 && (
                  <details className="knowledge-chat__sources">
                    <summary className="knowledge-chat__sources-summary">
                      <span>{citedSources(message.result).length} cited records</span>
                      <small>{message.result.sources.length} consulted · View proof</small>
                    </summary>
                    <div className="knowledge-chat__source-list">
                      {citedSources(message.result).map(({ source, index }) => (
                        <details key={source.id}>
                          <summary><b>[{sourceMarker(index)}]</b><span>{source.title}</span><i>{source.kind.replaceAll('_', ' ')}</i></summary>
                          <p>{source.summary}</p>
                          <small>{source.evidenceCount} evidence links · {source.stages.join(' · ')}</small>
                        </details>
                      ))}
                    </div>
                  </details>
                )}
              </article>
            ))}
            {asking && (
              <div className="knowledge-chat__thinking"><span /><span /><span /><em>Qwen is reading {scopeLabel}…</em></div>
            )}
          </div>

          <form className="knowledge-chat__composer" onSubmit={(event) => { event.preventDefault(); void askKnowledge(); }}>
            <textarea
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void askKnowledge();
                }
              }}
              rows={2}
              placeholder={project ? `Ask about ${scopeLabel}…` : 'Refresh knowledge to begin…'}
              disabled={!project || asking}
              aria-label="Ask Qwen about this knowledge scope"
            />
            <div><span>Enter to ask · Shift+Enter for a new line</span><button type="submit" disabled={!project || !question.trim() || asking}>{asking ? 'Reading…' : 'Ask'}</button></div>
          </form>
        </section>

        <aside className="knowledge-connect">
          <div className="knowledge-section-heading">
            <div><span>Use in every agent</span><small>Local, read-only MCP</small></div>
          </div>
          {data.clients.map((client) => (
            <div className="knowledge-client" key={client.client}>
              <span className="knowledge-client__mark">{CLIENT_MARKS[client.client]}</span>
              <div><strong>{client.label}</strong><small>{client.installed ? client.healthy ? 'Connected' : 'Needs repair' : client.detected ? 'Ready to connect' : 'Not detected'}</small></div>
              <button
                type="button"
                disabled={busyClient === client.client || (!client.detected && !client.installed)}
                onClick={() => void toggleClient(client.client, client.installed)}
              >
                {busyClient === client.client ? '…' : client.installed ? 'Remove' : client.installMode === 'guided' ? 'Guide' : 'Connect'}
              </button>
            </div>
          ))}
          <p className="knowledge-connect__privacy">Agents receive only the scoped records returned by the MCP. The Markdown vault stays on this Mac.</p>
        </aside>

        <section className="knowledge-capture">
          <div className="knowledge-section-heading">
            <div><span>What was captured</span><small>{scopeLabel} · processed into queryable categories</small></div>
            <b>{compact(scopeNodeCount)}</b>
          </div>
          <div className="knowledge-capture__grid">
            {categories.map(([kind, count]) => {
              const presentation = KIND_PRESENTATION[kind] ?? { label: kind.replaceAll('_', ' '), mark: kind.slice(0, 2).toUpperCase(), priority: 99 };
              const share = scopeNodeCount > 0 ? Math.max(3, Math.round((count / scopeNodeCount) * 100)) : 0;
              return (
                <article key={kind} style={{ '--capture-share': `${share}%` } as React.CSSProperties}>
                  <div><span>{presentation.mark}</span><strong>{compact(count)}</strong></div>
                  <h3>{presentation.label}</h3>
                  <i><span /></i>
                </article>
              );
            })}
          </div>
        </section>

        <section className="knowledge-vault-status">
          <span>Automatically maintained</span>
          <strong>{compact(data.redactionCount)} secrets removed</strong>
          <p>Entries not reaffirmed by current sessions leave active retrieval and retire into reversible history automatically.</p>
          <code>{data.vaultPath}</code>
        </section>
      </div>
    </main>
  );
}
