import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { KnowledgeToolService } from './service.js';
import { SERVER_NAME, SERVER_VERSION } from './runtime.js';

const scopeProperties = {
  project_id: { type: 'string', description: 'Exact stable Singularity project ID' },
  project_root: { type: 'string', description: 'Exact absolute project root; use instead of project_id when the ID is unknown' },
  repo_id: { type: 'string', description: 'Exact stable repository ID' },
  repo_root: { type: 'string', description: 'Exact absolute repository root; use instead of repo_id when the ID is unknown' },
  traversal_scope: { type: 'string', enum: ['repo', 'project'], description: 'Project traversal must be explicit and may cross repositories. Repo traversal includes project notes plus only that repository.' },
  include_historical: { type: 'boolean', description: 'Include stale, archived, and superseded nodes (default false)' },
} as const;

const tools = [
  {
    name: 'knowledge_prepare',
    description: 'Prepare bounded, evidence-backed context for a development stage. Call at discovery and again when moving into planning, coding, testing, verification, git, or release. Scope is fail-closed.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...scopeProperties,
        stage: { type: 'string', enum: ['discovery', 'planning', 'coding', 'testing', 'verification', 'git', 'release'] },
        task: { type: 'string', description: 'The current task or decision' },
        files: { type: 'array', items: { type: 'string' }, description: 'Relevant repository-relative or absolute file paths' },
        branch: { type: 'string' },
        head: { type: 'string', description: 'Current git HEAD SHA' },
        session_id: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 30 },
      },
      required: ['stage', 'task'],
    },
  },
  {
    name: 'knowledge_search',
    description: 'Search the local knowledge graph inside one explicit project or repository boundary. Historical nodes are excluded by default.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        ...scopeProperties,
        query: { type: 'string' },
        stage: { type: 'string', enum: ['discovery', 'planning', 'coding', 'testing', 'verification', 'git', 'release'] },
        files: { type: 'array', items: { type: 'string' } },
        kinds: { type: 'array', items: { type: 'string' } },
        limit: { type: 'number', minimum: 1, maximum: 30 },
      },
      required: ['query'],
    },
  },
  {
    name: 'knowledge_read',
    description: 'Read one knowledge node and its evidence citations after applying the requested project or repository boundary.',
    inputSchema: { type: 'object' as const, properties: { ...scopeProperties, id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'knowledge_neighbors',
    description: 'Traverse incoming and outgoing typed relationships without leaving the requested project or repository boundary.',
    inputSchema: { type: 'object' as const, properties: { ...scopeProperties, id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 30 } }, required: ['id'] },
  },
  {
    name: 'knowledge_session',
    description: 'Return the session dossier and knowledge derived from one session inside the requested scope.',
    inputSchema: { type: 'object' as const, properties: { ...scopeProperties, session_id: { type: 'string' }, limit: { type: 'number', minimum: 1, maximum: 30 } }, required: ['session_id'] },
  },
  {
    name: 'knowledge_status',
    description: 'Report vault health and coverage. With no scope, returns project metadata only; content queries always require explicit scope.',
    inputSchema: { type: 'object' as const, properties: scopeProperties },
  },
];

export function createKnowledgeServer(service = new KnowledgeToolService()): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: 'Singularity provides read-only, evidence-backed development knowledge. Call knowledge_prepare at discovery and stage transitions. Always pass exact project/repository scope and verify drift-prone claims against the working tree.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    try {
      let output: Record<string, unknown>;
      switch (request.params.name) {
        case 'knowledge_prepare': output = service.prepare(args as never); break;
        case 'knowledge_search': output = service.search(args as never); break;
        case 'knowledge_read': output = service.read(args as never); break;
        case 'knowledge_neighbors': output = service.neighbors(args as never); break;
        case 'knowledge_session': output = service.session(args as never); break;
        case 'knowledge_status': output = service.status(args); break;
        default: throw new Error(`Unknown tool: ${request.params.name}`);
      }
      return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }) }],
        isError: true,
      };
    }
  });
  return server;
}

export async function runStdioServer(service = new KnowledgeToolService()): Promise<void> {
  const server = createKnowledgeServer(service);
  await server.connect(new StdioServerTransport());
}
